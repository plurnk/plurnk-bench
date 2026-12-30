"""Loopback HF Leaderboard Lite metering & wire-compliance proxy (`meter_shim.py`).

Sits between a declarative community manifest run (`http://127.0.0.1:8787/v1` and
`http://127.0.0.1:8787/reasoning-content/v1`) and an upstream OpenAI-compatible
endpoint (such as local `llama-server` `rtx5070`, `api.deepseek.com` `deepdumb`, or
a deterministic unit-test stub):
- Enforces single-model locking (`404` on any model != `route_model` or unknown POST path).
- Enforces per-trial sandbox dummy bearer key (`401` on mismatch) and swaps in the host's
  real upstream credential so raw API keys never enter the trial container.
- Enforces agent-phase lifecycle (`POST /_hlb/agent_ended` -> `403` on subsequent model calls).
- Audits wire compliance on every Chat Completions request:
  * `max_tokens` / `max_completion_tokens <= max_output_tokens` (`#1838`)
  * `reasoning_content` key presence on replayed assistant tool-call turns (`#1839`)
  * zero `file:` or local-path media URLs (`LOCAL_MEDIA_REFUSAL`)
  * zero image blocks on text-only routes (`"image"` not in `input_modalities`)
- Streams SSE responses through cleanly, rewriting `delta.reasoning` to
  `delta.reasoning_content` on `/reasoning-content/v1/chat/completions`, and writes
  prompt-free request telemetry to `hlb-meter.jsonl`.
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass, field
import hmac
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import ssl
import threading
import time
from typing import Any
import urllib.parse

CHAT_PATHS = {
    "/v1/chat/completions": "chat",
    "/reasoning-content/v1/chat/completions": "reasoning_content",
    "/one-finish/v1/chat/completions": "one_finish",
}
MODELS_PATHS = frozenset({
    "/v1/models",
    "/reasoning-content/v1/models",
    "/one-finish/v1/models",
})
HEALTH_PATH = "/health"
AGENT_ENDED_PATH = "/_hlb/agent_ended"

_HOP_BY_HOP = frozenset({
    "host",
    "content-length",
    "connection",
    "transfer-encoding",
    "accept-encoding",
    "keep-alive",
    "proxy-connection",
    "upgrade",
})


@dataclass(frozen=True)
class MeterShimConfig:
    route_model: str
    sandbox_key: str
    upstream_base_url: str
    upstream_model: str | None = None
    upstream_api_key: str | None = None
    effort: str | None = None
    upstream_effort: str | None = None  # None = keep request/config effort; "omit" = strip before upstream
    is_llama_server: bool = False
    context_window: int = 262_144
    max_output_tokens: int = 32_768
    input_modalities: tuple[str, ...] = ("text", "image")
    require_reasoning_content: bool | None = None  # None => auto-enable for deepseek route models
    strict_wire: bool = True
    timeout_sec: float = 600.0
    log_path: Path | None = None
    extra_headers: dict[str, str] = field(default_factory=dict)

    def effective_require_reasoning_content(self) -> bool:
        if self.require_reasoning_content is not None:
            return self.require_reasoning_content
        return "deepseek" in self.route_model.lower()

    def effective_upstream_model(self) -> str:
        return self.upstream_model or self.route_model


def _is_local_media_url(url: str) -> bool:
    trimmed = url.strip()
    if not trimmed:
        return False
    lowered = trimmed.lower()
    if lowered.startswith(("data:", "http://", "https://")):
        return False
    if lowered.startswith("file:") or trimmed.startswith(("/", "./", "../", "~/")):
        return True
    parsed = urllib.parse.urlsplit(trimmed)
    return parsed.scheme == "" and ("/" in trimmed or "\\" in trimmed)


def inspect_chat_request_violations(
    payload: dict[str, Any],
    *,
    max_output_tokens: int,
    input_modalities: tuple[str, ...],
    require_reasoning_content: bool,
) -> list[dict[str, Any]]:
    violations: list[dict[str, Any]] = []

    for limit_field in ("max_tokens", "max_completion_tokens"):
        raw_limit = payload.get(limit_field)
        if isinstance(raw_limit, int) and not isinstance(raw_limit, bool):
            if raw_limit > max_output_tokens:
                violations.append({
                    "code": "max_tokens_exceeded",
                    "field": limit_field,
                    "asked": raw_limit,
                    "max_output_tokens": max_output_tokens,
                })

    allows_images = "image" in input_modalities
    messages = payload.get("messages")
    if isinstance(messages, list):
        for idx, msg in enumerate(messages):
            if not isinstance(msg, dict):
                continue
            role = msg.get("role")
            tool_calls = msg.get("tool_calls")
            if (
                require_reasoning_content
                and role == "assistant"
                and isinstance(tool_calls, list)
                and len(tool_calls) > 0
                and ("reasoning_content" not in msg or msg.get("reasoning_content") is None)
            ):
                violations.append({
                    "code": "missing_reasoning_content",
                    "message_index": idx,
                })

            content = msg.get("content")
            if isinstance(content, list):
                for part_idx, part in enumerate(content):
                    if not isinstance(part, dict):
                        continue
                    ptype = part.get("type")
                    url_val: str | None = None
                    is_image_block = False
                    if ptype == "image_url":
                        is_image_block = True
                        img = part.get("image_url")
                        if isinstance(img, dict) and isinstance(img.get("url"), str):
                            url_val = img["url"]
                        elif isinstance(img, str):
                            url_val = img
                    elif ptype == "input_image":
                        is_image_block = True
                        if isinstance(part.get("image_url"), str):
                            url_val = part["image_url"]
                    elif ptype in ("file", "input_file"):
                        file_obj = part.get("file") if isinstance(part.get("file"), dict) else part
                        for candidate_key in ("file_data", "file_url", "url"):
                            candidate = file_obj.get(candidate_key) if isinstance(file_obj, dict) else None
                            if isinstance(candidate, str):
                                url_val = candidate
                                break

                    if is_image_block and not allows_images:
                        violations.append({
                            "code": "image_on_text_only_route",
                            "message_index": idx,
                            "part_index": part_idx,
                        })
                    if url_val is not None and _is_local_media_url(url_val):
                        violations.append({
                            "code": "local_media_url",
                            "message_index": idx,
                            "part_index": part_idx,
                        })
    return violations


def _rewrite_sse_chunk_for_route(line: bytes, via: str, seen_finish: set[int]) -> tuple[bytes, dict[str, Any] | None, str | None]:
    """Inspect and optionally normalize one SSE `data: ...` line (`reasoning_content` / `one_finish`)."""
    stripped = line.strip()
    if not stripped.startswith(b"data:"):
        return line, None, None
    body = stripped[5:].strip()
    if body == b"[DONE]" or not body:
        return line, None, None
    try:
        event = json.loads(body.decode("utf-8"))
    except ValueError:
        return line, None, None
    if not isinstance(event, dict):
        return line, None, None

    usage = event.get("usage") if isinstance(event.get("usage"), dict) else None
    finish_reason: str | None = None
    mutated = False
    choices = event.get("choices")
    if isinstance(choices, list):
        for choice in choices:
            if not isinstance(choice, dict):
                continue
            idx = int(choice.get("index", 0)) if isinstance(choice.get("index"), int) else 0
            fr = choice.get("finish_reason")
            if isinstance(fr, str) and fr:
                finish_reason = fr
                if via == "one_finish":
                    if idx in seen_finish:
                        choice["finish_reason"] = None
                        mutated = True
                    else:
                        seen_finish.add(idx)
            delta = choice.get("delta")
            if via == "reasoning_content" and isinstance(delta, dict):
                if "reasoning_content" not in delta and isinstance(delta.get("reasoning"), str):
                    delta["reasoning_content"] = delta.pop("reasoning")
                    mutated = True
                if "reasoning_details" in delta:
                    details = delta.pop("reasoning_details")
                    mutated = True
                    if "reasoning_content" not in delta and isinstance(details, list):
                        pieces = [
                            d.get("text", "")
                            for d in details
                            if isinstance(d, dict) and isinstance(d.get("text"), str)
                        ]
                        if pieces:
                            delta["reasoning_content"] = "".join(pieces)

    if not mutated:
        return line, usage, finish_reason
    ending = b"\r\n" if line.endswith(b"\r\n") else (b"\n" if line.endswith(b"\n") else b"")
    rewritten = b"data: " + json.dumps(event, separators=(",", ":")).encode("utf-8") + ending
    return rewritten, usage, finish_reason


def _normalize_json_response_for_route(raw_body: bytes, via: str) -> tuple[bytes, dict[str, Any] | None, str | None]:
    try:
        doc = json.loads(raw_body.decode("utf-8"))
    except ValueError:
        return raw_body, None, None
    if not isinstance(doc, dict):
        return raw_body, None, None
    usage = doc.get("usage") if isinstance(doc.get("usage"), dict) else None
    finish_reason: str | None = None
    mutated = False
    choices = doc.get("choices")
    if isinstance(choices, list):
        for choice in choices:
            if not isinstance(choice, dict):
                continue
            fr = choice.get("finish_reason")
            if isinstance(fr, str) and fr:
                finish_reason = fr
            msg = choice.get("message")
            if via == "reasoning_content" and isinstance(msg, dict):
                if "reasoning_content" not in msg and isinstance(msg.get("reasoning"), str):
                    msg["reasoning_content"] = msg.pop("reasoning")
                    mutated = True
                if "reasoning_details" in msg:
                    msg.pop("reasoning_details", None)
                    mutated = True
    if not mutated:
        return raw_body, usage, finish_reason
    return json.dumps(doc).encode("utf-8"), usage, finish_reason


class _ThreadingServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


class MeterShimServer:
    """In-process or standalone HLB meter compliance server."""

    def __init__(self, config: MeterShimConfig, host: str = "127.0.0.1", port: int = 0) -> None:
        self.config = config
        self._host = host
        self._requested_port = port
        self._lock = threading.Lock()
        self._agent_ended = False
        self._entries: list[dict[str, Any]] = []
        self._httpd: _ThreadingServer | None = None
        self._thread: threading.Thread | None = None

    @property
    def port(self) -> int:
        if self._httpd is None:
            raise RuntimeError("MeterShimServer has not started")
        return int(self._httpd.server_address[1])

    @property
    def base_url(self) -> str:
        host = "127.0.0.1" if self._host in ("0.0.0.0", "") else self._host
        return f"http://{host}:{self.port}"

    @property
    def entries(self) -> list[dict[str, Any]]:
        with self._lock:
            return list(self._entries)

    def _record(self, row: dict[str, Any]) -> None:
        entry = {"ts": round(time.time(), 4), **row}
        with self._lock:
            self._entries.append(entry)
            if self.config.log_path is not None:
                self.config.log_path.parent.mkdir(parents=True, exist_ok=True)
                with self.config.log_path.open("a", encoding="utf-8") as fh:
                    fh.write(json.dumps(entry, separators=(",", ":")) + "\n")

    def end_agent_phase(self) -> None:
        with self._lock:
            self._agent_ended = True
        self._record({"event": "agent_ended"})

    def is_agent_ended(self) -> bool:
        with self._lock:
            return self._agent_ended

    def start(self) -> MeterShimServer:
        if self._httpd is not None:
            return self
        outer = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, fmt: str, *args: Any) -> None:
                return

            def _send_json(self, status: int, payload: dict[str, Any]) -> None:
                raw = json.dumps(payload).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(raw)
                self.close_connection = True

            def _check_bearer(self) -> bool:
                auth = self.headers.get("Authorization") or ""
                if not auth.startswith("Bearer "):
                    return False
                presented = auth[len("Bearer "):].strip()
                return hmac.compare_digest(presented, outer.config.sandbox_key)

            def do_GET(self) -> None:
                path = urllib.parse.urlsplit(self.path).path
                if path == HEALTH_PATH:
                    self._send_json(
                        200,
                        {
                            "ok": True,
                            "phase": "ended" if outer.is_agent_ended() else "agent",
                            "model": outer.config.route_model,
                        },
                    )
                    return
                if outer.is_agent_ended():
                    outer._record({"method": "GET", "path": path, "status": 403, "refused": "ended"})
                    self._send_json(403, {"error": {"message": "agent phase ended", "type": "permission_error"}})
                    return
                if path in MODELS_PATHS:
                    if not self._check_bearer():
                        outer._record({"method": "GET", "path": path, "status": 401, "refused": "bad_auth"})
                        self._send_json(401, {"error": {"message": "invalid sandbox key", "type": "authentication_error"}})
                        return
                    self._send_json(
                        200,
                        {
                            "object": "list",
                            "data": [
                                {
                                    "id": outer.config.route_model,
                                    "object": "model",
                                    "owned_by": "hlb-meter-shim",
                                }
                            ],
                        },
                    )
                    return
                outer._record({"method": "GET", "path": path, "status": 404, "refused": "unknown_path"})
                self._send_json(404, {"error": {"message": f"unknown path {path}", "type": "invalid_request_error"}})

            def do_POST(self) -> None:
                path = urllib.parse.urlsplit(self.path).path
                content_len = int(self.headers.get("Content-Length") or "0")
                raw_req = self.rfile.read(content_len) if content_len > 0 else b""

                if path == AGENT_ENDED_PATH:
                    outer.end_agent_phase()
                    self._send_json(200, {"ok": True, "phase": "ended"})
                    return

                if outer.is_agent_ended():
                    outer._record({"method": "POST", "path": path, "status": 403, "refused": "ended"})
                    self._send_json(403, {"error": {"message": "agent phase ended", "type": "permission_error"}})
                    return

                if not self._check_bearer():
                    outer._record({"method": "POST", "path": path, "status": 401, "refused": "bad_auth"})
                    self._send_json(401, {"error": {"message": "invalid sandbox key", "type": "authentication_error"}})
                    return

                via = CHAT_PATHS.get(path)
                if via is None:
                    outer._record({"method": "POST", "path": path, "status": 404, "refused": "unknown_path"})
                    self._send_json(404, {"error": {"message": f"unsupported meter path {path}", "type": "invalid_request_error"}})
                    return

                try:
                    payload = json.loads(raw_req.decode("utf-8"))
                except ValueError:
                    outer._record({"method": "POST", "path": path, "status": 400, "refused": "invalid_json"})
                    self._send_json(400, {"error": {"message": "request body is not valid JSON", "type": "invalid_request_error"}})
                    return

                if not isinstance(payload, dict):
                    outer._record({"method": "POST", "path": path, "status": 400, "refused": "invalid_json"})
                    self._send_json(400, {"error": {"message": "request body must be a JSON object", "type": "invalid_request_error"}})
                    return

                requested_model = payload.get("model")
                if requested_model != outer.config.route_model:
                    outer._record({
                        "method": "POST",
                        "path": path,
                        "status": 404,
                        "refused": "wrong_model",
                        "requested_model": requested_model,
                        "expected_model": outer.config.route_model,
                    })
                    self._send_json(
                        404,
                        {
                            "error": {
                                "message": f"model {requested_model!r} is not locked route model {outer.config.route_model!r}",
                                "type": "invalid_request_error",
                            }
                        },
                    )
                    return

                requested_effort = payload.get("reasoning_effort")
                limit_asked = payload.get("max_tokens", payload.get("max_completion_tokens"))
                violations = inspect_chat_request_violations(
                    payload,
                    max_output_tokens=outer.config.max_output_tokens,
                    input_modalities=outer.config.input_modalities,
                    require_reasoning_content=outer.config.effective_require_reasoning_content(),
                )
                if violations and outer.config.strict_wire:
                    first_code = violations[0]["code"]
                    msg = (
                        "Invalid URL: local file:/// media URL refused"
                        if first_code == "local_media_url"
                        else f"hlb wire compliance violation: {violations[0]}"
                    )
                    outer._record({
                        "method": "POST",
                        "path": path,
                        "via": via,
                        "status": 400,
                        "requested_model": requested_model,
                        "requested_effort": requested_effort,
                        "limit_asked": limit_asked,
                        "violations": violations,
                        "error_body": msg[:300],
                    })
                    self._send_json(400, {"error": {"message": msg, "type": "invalid_request_error"}})
                    return

                upstream_payload = dict(payload)
                upstream_payload["model"] = outer.config.effective_upstream_model()
                if outer.config.effort:
                    if outer.config.effort == "default":
                        upstream_payload.pop("reasoning_effort", None)
                    else:
                        upstream_payload["reasoning_effort"] = outer.config.effort
                if outer.config.upstream_effort == "omit":
                    upstream_payload.pop("reasoning_effort", None)
                elif outer.config.upstream_effort:
                    upstream_payload["reasoning_effort"] = outer.config.upstream_effort
                eff_to_send = upstream_payload.get("reasoning_effort")
                if outer.config.is_llama_server and isinstance(eff_to_send, str) and eff_to_send:
                    upstream_payload.pop("reasoning_effort", None)
                    kw = dict(upstream_payload.get("chat_template_kwargs") or {})
                    kw["enable_thinking"] = eff_to_send != "none"
                    if eff_to_send != "none":
                        kw["reasoning_effort"] = eff_to_send
                    upstream_payload["chat_template_kwargs"] = kw
                elif (
                    "api.deepseek.com" in outer.config.upstream_base_url
                    and isinstance(eff_to_send, str)
                    and eff_to_send not in ("", "none", "off")
                ):
                    upstream_payload.setdefault("thinking", {"type": "enabled"})
                if limit_asked is None and not outer.config.max_output_tokens >= outer.config.context_window:
                    upstream_payload["max_tokens"] = outer.config.max_output_tokens

                self._forward_upstream(
                    path=path,
                    via=via,
                    requested_model=str(requested_model),
                    requested_effort=requested_effort,
                    limit_asked=limit_asked,
                    violations=violations,
                    upstream_payload=upstream_payload,
                )

            def _forward_upstream(
                self,
                *,
                path: str,
                via: str,
                requested_model: str,
                requested_effort: Any,
                limit_asked: Any,
                violations: list[dict[str, Any]],
                upstream_payload: dict[str, Any],
            ) -> None:
                started = time.monotonic()
                parsed = urllib.parse.urlsplit(outer.config.upstream_base_url.rstrip("/"))
                base_path = parsed.path.rstrip("/")
                target_path = (
                    base_path
                    if base_path.endswith("/chat/completions")
                    else (f"{base_path}/chat/completions" if base_path.endswith("/v1") else f"{base_path}/v1/chat/completions")
                )
                port = parsed.port or (443 if parsed.scheme == "https" else 80)
                body_bytes = json.dumps(upstream_payload).encode("utf-8")
                headers: dict[str, str] = {
                    "Content-Type": "application/json",
                    "Content-Length": str(len(body_bytes)),
                    "Accept": self.headers.get("Accept") or "text/event-stream, application/json",
                }
                if outer.config.upstream_api_key:
                    headers["Authorization"] = f"Bearer {outer.config.upstream_api_key}"
                headers.update(outer.config.extra_headers)

                conn: http.client.HTTPConnection | None = None
                try:
                    if parsed.scheme == "https":
                        conn = http.client.HTTPSConnection(
                            parsed.hostname or "",
                            port,
                            timeout=outer.config.timeout_sec,
                            context=ssl.create_default_context(),
                        )
                    else:
                        conn = http.client.HTTPConnection(
                            parsed.hostname or "127.0.0.1",
                            port,
                            timeout=outer.config.timeout_sec,
                        )
                    conn.request("POST", target_path, body=body_bytes, headers=headers)
                    resp = conn.getresponse()
                    status = resp.status
                    ctype = resp.getheader("Content-Type") or "application/json"
                    is_sse = "text/event-stream" in ctype.lower()

                    if status == 200 and is_sse:
                        self.send_response(200)
                        for h_key, h_val in resp.getheaders():
                            if h_key.lower() not in _HOP_BY_HOP:
                                self.send_header(h_key, h_val)
                        self.send_header("Connection", "close")
                        self.end_headers()

                        last_usage: dict[str, Any] | None = None
                        last_finish: str | None = None
                        seen_finish: set[int] = set()
                        while True:
                            line = resp.readline()
                            if not line:
                                break
                            out_line, chunk_usage, chunk_finish = _rewrite_sse_chunk_for_route(
                                line, via, seen_finish
                            )
                            if chunk_usage is not None:
                                last_usage = chunk_usage
                            if chunk_finish is not None:
                                last_finish = chunk_finish
                            self.wfile.write(out_line)
                            self.wfile.flush()
                        self.close_connection = True
                        outer._record({
                            "method": "POST",
                            "path": path,
                            "via": via,
                            "status": 200,
                            "elapsed_ms": round((time.monotonic() - started) * 1000, 1),
                            "requested_model": requested_model,
                            "upstream_model": upstream_payload.get("model"),
                            "requested_effort": requested_effort,
                            "sent_effort": upstream_payload.get("reasoning_effort"),
                            "limit_asked": limit_asked,
                            "limit_sent": upstream_payload.get("max_tokens", upstream_payload.get("max_completion_tokens")),
                            "finish_reason": last_finish,
                            "usage": last_usage,
                            "violations": violations,
                        })
                        return

                    raw_resp = resp.read()
                    usage: dict[str, Any] | None = None
                    finish_reason: str | None = None
                    if status == 200:
                        raw_resp, usage, finish_reason = _normalize_json_response_for_route(raw_resp, via)
                    self.send_response(status)
                    for h_key, h_val in resp.getheaders():
                        if h_key.lower() not in _HOP_BY_HOP:
                            self.send_header(h_key, h_val)
                    self.send_header("Content-Length", str(len(raw_resp)))
                    self.send_header("Connection", "close")
                    self.end_headers()
                    self.wfile.write(raw_resp)
                    self.close_connection = True
                    outer._record({
                        "method": "POST",
                        "path": path,
                        "via": via,
                        "status": status,
                        "elapsed_ms": round((time.monotonic() - started) * 1000, 1),
                        "requested_model": requested_model,
                        "upstream_model": upstream_payload.get("model"),
                        "requested_effort": requested_effort,
                        "sent_effort": upstream_payload.get("reasoning_effort"),
                        "limit_asked": limit_asked,
                        "limit_sent": upstream_payload.get("max_tokens", upstream_payload.get("max_completion_tokens")),
                        "finish_reason": finish_reason,
                        "usage": usage,
                        "violations": violations,
                        **(
                            {"error_body": raw_resp.decode("utf-8", errors="replace")[:300]}
                            if status != 200
                            else {}
                        ),
                    })
                except Exception as exc:
                    err_msg = f"upstream connection error: {type(exc).__name__}: {exc}"
                    outer._record({
                        "method": "POST",
                        "path": path,
                        "via": via,
                        "status": 599,
                        "elapsed_ms": round((time.monotonic() - started) * 1000, 1),
                        "requested_model": requested_model,
                        "requested_effort": requested_effort,
                        "limit_asked": limit_asked,
                        "violations": violations,
                        "error_body": err_msg[:300],
                    })
                    with_err = {"error": {"message": err_msg, "type": "upstream_error"}}
                    try:
                        self._send_json(502, with_err)
                    except OSError:
                        pass
                finally:
                    if conn is not None:
                        conn.close()

        self._httpd = _ThreadingServer((self._host, self._requested_port), Handler)
        self._record({
            "event": "start",
            "port": self.port,
            "route_model": self.config.route_model,
            "upstream_model": self.config.effective_upstream_model(),
            "max_output_tokens": self.config.max_output_tokens,
            "context_window": self.config.context_window,
            "input_modalities": list(self.config.input_modalities),
        })
        self._thread = threading.Thread(target=self._httpd.serve_forever, name="hlb-meter-shim", daemon=True)
        self._thread.start()
        return self

    def close(self) -> None:
        if self._httpd is not None:
            self._httpd.shutdown()
            self._httpd.server_close()
            self._httpd = None
        if self._thread is not None:
            self._thread.join(timeout=5.0)
            self._thread = None

    def __enter__(self) -> MeterShimServer:
        return self.start()

    def __exit__(self, *_: Any) -> None:
        self.close()


def _main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run standalone HLB meter compliance shim.")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8787)
    parser.add_argument("--model", required=True, help="Locked HLB route model ID")
    parser.add_argument("--sandbox-key", required=True, help="Expected dummy bearer token from container")
    parser.add_argument("--upstream-url", required=True, help="Upstream OpenAI-compatible base URL")
    parser.add_argument("--upstream-model", help="Upstream model ID override")
    parser.add_argument("--upstream-key-env", help="Host environment variable holding real upstream API key")
    parser.add_argument("--effort", help="Enforced reasoning effort")
    parser.add_argument("--upstream-effort", help="Upstream effort override or 'omit'")
    parser.add_argument("--context-window", type=int, default=262_144)
    parser.add_argument("--max-output-tokens", type=int, default=32_768)
    parser.add_argument("--input-modalities", default="text,image")
    parser.add_argument("--log", type=Path, help="Path to hlb-meter.jsonl")
    parser.add_argument("--no-strict-wire", action="store_true")
    args = parser.parse_args(argv)

    import os

    upstream_key = os.environ.get(args.upstream_key_env) if args.upstream_key_env else None
    modalities = tuple(m.strip() for m in args.input_modalities.split(",") if m.strip())
    cfg = MeterShimConfig(
        route_model=args.model,
        sandbox_key=args.sandbox_key,
        upstream_base_url=args.upstream_url,
        upstream_model=args.upstream_model,
        upstream_api_key=upstream_key,
        effort=args.effort,
        upstream_effort=args.upstream_effort,
        context_window=args.context_window,
        max_output_tokens=args.max_output_tokens,
        input_modalities=modalities,
        strict_wire=not args.no_strict_wire,
        log_path=args.log,
    )
    server = MeterShimServer(cfg, host=args.host, port=args.port).start()
    try:
        while True:
            time.sleep(1.0)
    except KeyboardInterrupt:
        pass
    finally:
        server.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(_main())
