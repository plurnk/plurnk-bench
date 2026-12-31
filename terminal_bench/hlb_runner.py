"""Declarative HF Leaderboard Lite `manifest.json` Harbor runner (`hlb_runner.py`).

Executes a community harness strictly from its rendered declarative `manifest.json`
(`install` -> `files` -> `env` -> `run` -> `after_run`) inside Harbor containers with zero
harness-specific Python runtime helpers — matching `hlb/harbor_ext/agents.py:_CommunityRun`:
- Validates `manifest.json` offline (`hlb_manifest.validate_folder`) before container boot.
- Supports `$0.00` `--preflight` and Harbor `--install-only` verification on glibc & musl images.
- Supports pre-release candidate tarball overlays (`candidate_tarballs_dir` / `--candidate-service-root`
  + `--candidate-client-root`) so unpublished release candidates can be rehearsed end-to-end.
- Routes model calls through `MeterShimServer` on the host with a zero-secret container loopback
  relay on `127.0.0.1:8787`, keeping real upstream credentials strictly on the host while the
  container sees only `HLB_PLURNK_API_KEY=<sandbox_dummy>` and `http://127.0.0.1:8787/reasoning-content/v1`.
- Validates `/logs/agent/trajectory.json` and `hlb-meter.jsonl` post-run via `hlb_atif_audit`,
  populating Harbor `AgentContext` token and cost counters recursively across root and subagents.
"""

from __future__ import annotations

import argparse
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor, as_completed
import contextlib
import json
import os
from pathlib import Path
import posixpath
import re
import secrets
import shlex
import shutil
import socket
import subprocess
import sys
import threading
import time
from typing import Any, override

try:
    from harbor.agents.capabilities import AgentCapabilities
    from harbor.agents.installed.base import BaseInstalledAgent, with_prompt_template
    from harbor.environments.base import BaseEnvironment
    from harbor.models.agent.context import AgentContext
    from harbor.models.trajectories import Step, Trajectory

    HAS_HARBOR = True
except ModuleNotFoundError:
    HAS_HARBOR = False

    class _StubAgentCapabilities:
        def __init__(self, *, atif: bool = False) -> None:
            self.atif = atif

    AgentCapabilities = _StubAgentCapabilities  # type: ignore[assignment,misc]
    BaseEnvironment = Any  # type: ignore[assignment,misc]
    AgentContext = Any  # type: ignore[assignment,misc]
    Step = Any  # type: ignore[assignment,misc]
    Trajectory = Any  # type: ignore[assignment,misc]

    class BaseInstalledAgent:  # type: ignore[no-redef]
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            raise ModuleNotFoundError("harbor is required to instantiate HlbCommunityAgent")

    def with_prompt_template(fn: Any) -> Any:
        return fn

from terminal_bench import hlb_atif_audit, hlb_manifest
from terminal_bench.meter_shim import MeterShimConfig, MeterShimServer

_BENCH_ROOT = Path(__file__).resolve().parent.parent
_THIS_DIR = Path(__file__).resolve().parent
COMMUNITY_LIGHT_MANIFEST = _THIS_DIR / "community-light.manifest.json"
CANARY_12_MANIFEST = _THIS_DIR / "canary-12.manifest.json"

SETUP_PRESETS: dict[str, dict[str, Any]] = {
    "glm": {
        "name": "GLM low",
        "route_model": "zai-org/GLM-5.3-Flash",
        "effort": "low",
        "context_window": 1_048_576,
        "max_output_tokens": 131_072,
        "strict_window": False,
        "input_modalities": ["text", "image"],
    },
    "deepseek": {
        "name": "DeepSeek low",
        "route_model": "deepseek-ai/DeepSeek-V4.1-Flash",
        "effort": "low",
        "context_window": 1_048_576,
        "max_output_tokens": 393_216,
        "strict_window": False,
        "input_modalities": ["text", "image"],
    },
    "inkling": {
        "name": "Inkling 2 Mini (DeepInfra) max",
        "route_model": "thinkingmachines/Inkling-2-Mini@deepinfra",
        "effort": "max",
        "context_window": 1_048_576,
        "max_output_tokens": 943_718,
        "strict_window": False,
        "input_modalities": ["text", "image"],
    },
}

_NATIVE_DEFAULT_URLS: dict[str, str] = {
    "openai": "https://api.openai.com/v1",
    "deepseek": "https://api.deepseek.com/v1",
    "openrouter": "https://openrouter.ai/api/v1",
    "deepinfra": "https://api.deepinfra.com/v1/openai",
    "togetherai": "https://api.together.xyz/v1",
    "fireworks-ai": "https://api.fireworks.ai/inference/v1",
    "groq": "https://api.groq.com/openai/v1",
    "cerebras": "https://api.cerebras.ai/v1",
    "mistral": "https://api.mistral.ai/v1",
}


def _iter_trajectory_steps(trajectory: Trajectory) -> Iterator[Step]:
    yield from trajectory.steps
    for subagent in trajectory.subagent_trajectories or ():
        yield from _iter_trajectory_steps(subagent)


def _host_lan_ip() -> str:
    """Resolve an IPv4 address reachable from Docker bridge containers."""
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.connect(("10.255.255.255", 1))
            ip = sock.getsockname()[0]
            if ip and not ip.startswith("127."):
                return ip
    except OSError:
        pass
    return "172.17.0.1"


def _parse_env_file(path: Path) -> dict[str, str]:
    if not path.is_file():
        return {}
    out = subprocess.run(
        [
            "node",
            "-e",
            'const { parseEnv } = require("node:util");'
            "process.stdout.write(JSON.stringify(parseEnv("
            'require("node:fs").readFileSync(process.argv[1], "utf8"))));',
            str(path),
        ],
        cwd=_BENCH_ROOT,
        capture_output=True,
        text=True,
        check=True,
    )
    return json.loads(out.stdout)


def _parse_positive_int(raw: Any) -> int | None:
    if isinstance(raw, bool) or raw is None:
        return None
    if isinstance(raw, int):
        return raw if raw > 0 else None
    text = str(raw).strip()
    if not text or not text.isdigit():
        return None
    val = int(text)
    return val if val > 0 else None


def lookup_plurnk_catalog(
    provider_id: str,
    model_id: str,
    *,
    cache_home: str | None = None,
) -> dict[str, Any]:
    """Query `@plurnk/plurnk-models` (with XDG `models.db` cache overlay when present) for provider & model limits."""
    resolved_cache_home = cache_home or os.environ.get("XDG_CACHE_HOME") or str(Path.home() / ".cache")
    cache_db = str(Path(resolved_cache_home) / "plurnk" / "models.db")
    out = subprocess.run(
        [
            "node",
            "-e",
            'const fs = require("node:fs");'
            'const { loadCatalogCache, lookupProvider, resolveModel } = require("@plurnk/plurnk-models");'
            "const [providerId, modelId, cacheDb] = process.argv.slice(1);"
            "if (cacheDb && fs.existsSync(cacheDb)) loadCatalogCache(cacheDb);"
            "const provider = lookupProvider(providerId);"
            "const resolved = resolveModel(providerId, modelId);"
            "process.stdout.write(JSON.stringify({"
            "  provider: provider || null,"
            "  modelId: resolved ? resolved.id : null,"
            "  model: resolved ? resolved.info : null,"
            "}));",
            provider_id,
            model_id,
            cache_db,
        ],
        cwd=_BENCH_ROOT,
        capture_output=True,
        text=True,
        check=True,
    )
    doc = json.loads(out.stdout)
    model_info = doc.get("model") if isinstance(doc, dict) and isinstance(doc.get("model"), dict) else None
    return {
        "provider": doc.get("provider") if isinstance(doc, dict) and isinstance(doc.get("provider"), dict) else None,
        "model_id": doc.get("modelId") if isinstance(doc, dict) and isinstance(doc.get("modelId"), str) else None,
        "context_window": _parse_positive_int(model_info.get("contextWindow")) if model_info else None,
        "max_output_tokens": _parse_positive_int(model_info.get("maxOutputTokens")) if model_info else None,
    }


def resolve_host_upstream_alias(
    alias: str,
    extra_env: dict[str, str] | None = None,
    *,
    upstream_model_override: str | None = None,
) -> dict[str, Any]:
    """Resolve a host Plurnk model alias (e.g. `rtx5070` or `deepdumb`) to an OpenAI-compatible upstream."""
    config_home = os.environ.get("XDG_CONFIG_HOME") or str(Path.home() / ".config")
    merged = {
        **_parse_env_file(_BENCH_ROOT / ".env.defaults"),
        **_parse_env_file(Path(config_home) / "plurnk" / ".env"),
        **os.environ,
        **(extra_env or {}),
    }
    route = merged.get(f"PLURNK_MODEL_{alias}") or (alias if "/" in alias else None)
    if not route or "/" not in route:
        raise ValueError(f"cannot resolve host Plurnk model alias {alias!r} (PLURNK_MODEL_{alias} unset)")
    provider_id, route_upstream_model = route.split("/", 1)
    upstream_model = upstream_model_override or route_upstream_model
    prefix = re.sub(r"[^A-Za-z0-9]", "_", provider_id).upper()

    catalog = lookup_plurnk_catalog(
        provider_id,
        upstream_model,
        cache_home=merged.get("XDG_CACHE_HOME"),
    )
    provider_info = catalog["provider"]

    base_url = (
        merged.get(f"PLURNK_BASEURL_{alias}")
        or merged.get(f"PLURNK_PROVIDERS_PROVIDER_{prefix}_BASE_URL")
        or merged.get(f"{prefix}_BASE_URL")
        or _NATIVE_DEFAULT_URLS.get(provider_id)
        or (provider_info.get("api") if isinstance(provider_info, dict) and isinstance(provider_info.get("api"), str) else None)
    )
    if not base_url:
        raise ValueError(f"cannot resolve upstream base URL for alias {alias!r} (provider {provider_id!r})")

    key_env_name = merged.get(f"PLURNK_PROVIDERS_PROVIDER_{prefix}_API_KEY_ENV")
    api_key: str | None = None
    if key_env_name:
        api_key = merged.get(key_env_name)
    elif isinstance(provider_info, dict) and isinstance(provider_info.get("env"), list):
        for candidate_name in provider_info["env"]:
            if isinstance(candidate_name, str) and merged.get(candidate_name):
                api_key = merged[candidate_name]
                break

    adapter = merged.get(f"PLURNK_PROVIDERS_PROVIDER_{prefix}_ADAPTER", "")
    is_llama_server = (
        adapter == "llama-server"
        or merged.get(f"PLURNK_PROVIDERS_LLAMA_SERVER_{alias}") == "1"
        or merged.get("PLURNK_PROVIDERS_LLAMA_SERVER") == "1"
    )
    if not is_llama_server and base_url.startswith(("http://127.0.0.1:", "http://localhost:")):
        probe_base = base_url.rstrip("/")
        models_url = f"{probe_base}/models" if probe_base.endswith("/v1") else f"{probe_base}/v1/models"
        with contextlib.suppress(Exception):
            import urllib.request

            with urllib.request.urlopen(models_url, timeout=2.0) as resp:
                probe_doc = json.loads(resp.read().decode("utf-8"))
                data_list = probe_doc.get("data") if isinstance(probe_doc, dict) else None
                if isinstance(data_list, list) and any(
                    isinstance(item, dict) and item.get("owned_by") == "llamacpp"
                    for item in data_list
                ):
                    is_llama_server = True

    catalog_cw = catalog["context_window"]
    catalog_max_out = catalog["max_output_tokens"]
    alias_cw = _parse_positive_int(merged.get(f"PLURNK_PROVIDERS_CONTEXT_WINDOW_{alias}"))
    alias_max_out = _parse_positive_int(merged.get(f"PLURNK_PROVIDERS_MAX_OUTPUT_TOKENS_{alias}"))

    upstream_cw = (
        min(catalog_cw, alias_cw)
        if (catalog_cw is not None and alias_cw is not None)
        else (catalog_cw if catalog_cw is not None else alias_cw)
    )
    upstream_max_out = (
        min(catalog_max_out, alias_max_out)
        if (catalog_max_out is not None and alias_max_out is not None)
        else (catalog_max_out if catalog_max_out is not None else alias_max_out)
    )

    return {
        "alias": alias,
        "provider_id": provider_id,
        "upstream_model": upstream_model,
        "upstream_base_url": base_url,
        "upstream_api_key": api_key,
        "is_llama_server": is_llama_server,
        "catalog_context_window": catalog_cw,
        "catalog_max_output_tokens": catalog_max_out,
        "upstream_context_window": upstream_cw,
        "upstream_max_output_tokens": upstream_max_out,
    }


def _parse_bool_override(val: bool | str | None, default: bool) -> bool:
    if val is None:
        return default
    if isinstance(val, bool):
        return val
    lowered = str(val).strip().lower()
    if lowered in ("1", "true", "yes"):
        return True
    if lowered in ("0", "false", "no"):
        return False
    raise ValueError(f"invalid boolean override: {val!r}")


def resolve_setup_limits(
    setup: str | None = None,
    *,
    context_window: int | str | None = None,
    max_output_tokens: int | str | None = None,
    strict_window: bool | str | None = None,
    input_modalities: str | list[str] | None = None,
    upstream_resolved: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Resolve effective HLB setup limits, clamping to explicit overrides and upstream catalog hard ceilings."""
    preset = SETUP_PRESETS.get((setup or "").lower(), {})
    if isinstance(input_modalities, str):
        resolved_modalities = [m.strip() for m in input_modalities.split(",") if m.strip()]
    elif isinstance(input_modalities, list):
        resolved_modalities = list(input_modalities)
    else:
        resolved_modalities = list(preset.get("input_modalities") or ["text", "image"])

    cw = int(context_window) if context_window is not None else int(preset.get("context_window", 262_144))
    max_out = int(max_output_tokens) if max_output_tokens is not None else int(preset.get("max_output_tokens", 32_768))
    if cw < 1:
        raise ValueError(f"context_window must be a positive integer (got {cw})")
    if max_out < 1:
        raise ValueError(f"max_output_tokens must be a positive integer (got {max_out})")

    if upstream_resolved is not None:
        upstream_cw = upstream_resolved.get("upstream_context_window")
        if upstream_cw is None:
            upstream_cw = upstream_resolved.get("catalog_context_window")
        if isinstance(upstream_cw, int) and upstream_cw > 0:
            cw = min(cw, upstream_cw)

        upstream_max_out = upstream_resolved.get("upstream_max_output_tokens")
        if upstream_max_out is None:
            upstream_max_out = upstream_resolved.get("catalog_max_output_tokens")
        if isinstance(upstream_max_out, int) and upstream_max_out > 0:
            max_out = min(max_out, upstream_max_out)

    max_out = min(max_out, cw)
    return {
        "context_window": cw,
        "max_output_tokens": max_out,
        "strict_window": _parse_bool_override(strict_window, bool(preset.get("strict_window", False))),
        "input_modalities": resolved_modalities,
    }


def _container_runtime_libs_snippet() -> str:
    """Ensure Node 26 runtime shared libraries (`libatomic.so.1` and musl `libstdc++`/`libgcc`) exist."""
    return (
        "if [ -f /etc/alpine-release ] || { ldd --version 2>&1 || true; } | grep -qi musl; then "
        "  if command -v apk >/dev/null 2>&1; then "
        "    missing=''; "
        "    [ -e /usr/lib/libatomic.so.1 ] || missing=\"$missing libatomic\"; "
        "    [ -e /usr/lib/libstdc++.so.6 ] || missing=\"$missing libstdc++\"; "
        "    [ -e /usr/lib/libgcc_s.so.1 ] || missing=\"$missing libgcc\"; "
        "    [ -z \"$missing\" ] || apk add --no-cache $missing >/dev/null; "
        "  fi; "
        "elif command -v apt-get >/dev/null 2>&1; then "
        "  libs=\"$(ldconfig -p 2>/dev/null || true)\"; "
        "  case \"$libs\" in *libatomic.so.1*) ;; *) "
        "    for source in /etc/apt/sources.list /etc/apt/sources.list.d/*.list /etc/apt/sources.list.d/*.sources; do "
        "      [ -f \"$source\" ] || continue; "
        "      sed -E -i 's@http://(archive\\.ubuntu\\.com|security\\.ubuntu\\.com|ports\\.ubuntu\\.com|deb\\.debian\\.org|security\\.debian\\.org)/@https://\\1/@g' \"$source\"; "
        "    done; "
        "    DEBIAN_FRONTEND=noninteractive apt-get update -qq && "
        "    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends libatomic1 >/dev/null ;; "
        "  esac; "
        "elif command -v dnf >/dev/null 2>&1; then "
        "  libs=\"$(ldconfig -p 2>/dev/null || true)\"; "
        "  case \"$libs\" in *libatomic.so.1*) ;; *) dnf install -y -q libatomic >/dev/null ;; esac; "
        "elif command -v microdnf >/dev/null 2>&1; then "
        "  libs=\"$(ldconfig -p 2>/dev/null || true)\"; "
        "  case \"$libs\" in *libatomic.so.1*) ;; *) microdnf install -y libatomic >/dev/null ;; esac; "
        "elif command -v yum >/dev/null 2>&1; then "
        "  libs=\"$(ldconfig -p 2>/dev/null || true)\"; "
        "  case \"$libs\" in *libatomic.so.1*) ;; *) yum install -y -q libatomic >/dev/null ;; esac; "
        "fi"
    )


_MUX_TUNNEL_JS = """
const net = require("node:net");
const mode = process.argv[2];
const port = Number(process.argv[3]);
const host = process.argv[4] || "127.0.0.1";
const OPEN = 1, DATA = 2, END = 3, RST = 4, READY = 5;
const conns = new Map();
let nextId = 1;

function sendFrame(id, op, payload) {
  const body = payload || Buffer.alloc(0);
  const hdr = Buffer.allocUnsafe(9);
  hdr.writeUInt32BE(id >>> 0, 0);
  hdr.writeUInt8(op, 4);
  hdr.writeUInt32BE(body.length >>> 0, 5);
  process.stdout.write(hdr);
  if (body.length > 0) process.stdout.write(body);
}

function wireSocket(id, sock) {
  conns.set(id, sock);
  sock.setNoDelay(true);
  sock.on("data", (chunk) => sendFrame(id, DATA, chunk));
  sock.on("end", () => sendFrame(id, END));
  sock.on("error", () => {
    if (conns.delete(id)) sendFrame(id, RST);
  });
  sock.on("close", () => {
    if (conns.delete(id)) sendFrame(id, RST);
  });
}

let rx = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  rx = rx.length === 0 ? chunk : Buffer.concat([rx, chunk]);
  while (rx.length >= 9) {
    const id = rx.readUInt32BE(0);
    const op = rx.readUInt8(4);
    const len = rx.readUInt32BE(5);
    if (rx.length < 9 + len) break;
    const body = len > 0 ? Buffer.from(rx.subarray(9, 9 + len)) : Buffer.alloc(0);
    rx = rx.subarray(9 + len);
    if (op === READY) {
      process.stderr.write("HLB_TUNNEL_READY\\n");
    } else if (op === OPEN && mode === "connect") {
      const sock = net.connect({ port, host, allowHalfOpen: true });
      wireSocket(id, sock);
    } else {
      const sock = conns.get(id);
      if (!sock) continue;
      if (op === DATA) sock.write(body);
      else if (op === END) sock.end();
      else if (op === RST) {
        conns.delete(id);
        sock.destroy();
      }
    }
  }
});
process.stdin.on("end", () => {
  for (const sock of conns.values()) sock.destroy();
  process.exit(0);
});

if (mode === "listen") {
  const srv = net.createServer({ allowHalfOpen: true }, (client) => {
    const id = nextId++;
    sendFrame(id, OPEN);
    wireSocket(id, client);
  });
  srv.listen(port, host, () => sendFrame(0, READY));
}
""".strip()


class _StdioMeterTunnel:
    """Zero-port full-duplex `docker exec -i` stdio tunnel (`container 127.0.0.1:8787 -> host 127.0.0.1:<port>`).

    Bypasses host bridge firewall rules and air-gapped `no-network` Docker networks while keeping
    `MeterShimServer` strictly bound to `127.0.0.1` on the host.
    """

    def __init__(self, container_id: str, host_port: int, listen_port: int = 8787) -> None:
        self._container_id = container_id
        self._host_port = int(host_port)
        self._listen_port = int(listen_port)
        self._container_proc: subprocess.Popen[bytes] | None = None
        self._host_proc: subprocess.Popen[bytes] | None = None

    def start(self) -> _StdioMeterTunnel:
        c2h_r, c2h_w = os.pipe()
        h2c_r, h2c_w = os.pipe()
        try:
            self._container_proc = subprocess.Popen(
                [
                    "docker",
                    "exec",
                    "-i",
                    self._container_id,
                    "/opt/hlb/community/plurnk/node/bin/node",
                    "/opt/hlb/meter-tunnel.js",
                    "listen",
                    str(self._listen_port),
                    "127.0.0.1",
                ],
                stdin=h2c_r,
                stdout=c2h_w,
                stderr=subprocess.PIPE,
            )
            self._host_proc = subprocess.Popen(
                [
                    "node",
                    "-e",
                    _MUX_TUNNEL_JS,
                    "_",
                    "connect",
                    str(self._host_port),
                    "127.0.0.1",
                ],
                stdin=c2h_r,
                stdout=h2c_w,
                stderr=subprocess.PIPE,
            )
        finally:
            for fd in (c2h_r, c2h_w, h2c_r, h2c_w):
                with contextlib.suppress(OSError):
                    os.close(fd)

        assert self._host_proc.stderr is not None
        line = self._host_proc.stderr.readline().decode("utf-8", errors="replace").strip()
        if line != "HLB_TUNNEL_READY":
            c_err = (
                self._container_proc.stderr.read().decode("utf-8", errors="replace")
                if self._container_proc and self._container_proc.stderr
                else ""
            )
            self.close()
            raise RuntimeError(f"stdio meter tunnel failed to initialize (host={line!r}, container={c_err!r})")
        return self

    def close(self) -> None:
        for proc in (self._host_proc, self._container_proc):
            if proc is not None and proc.poll() is None:
                with contextlib.suppress(OSError):
                    proc.terminate()
        for proc in (self._host_proc, self._container_proc):
            if proc is not None:
                with contextlib.suppress(Exception):
                    proc.wait(timeout=3)
                if proc.poll() is None:
                    with contextlib.suppress(OSError):
                        proc.kill()
        self._host_proc = None
        self._container_proc = None


async def _resolve_container_id(agent: BaseInstalledAgent, environment: BaseEnvironment) -> str:
    marker = f"/opt/hlb/.cid-{secrets.token_hex(12)}"
    res = await agent.exec_as_root(
        environment,
        command=f"mkdir -p /opt/hlb && : > {shlex.quote(marker)} && cat /etc/hostname",
    )
    hint = (res.stdout or "").strip().splitlines()
    candidates: list[str] = []
    if hint and hint[-1].strip():
        candidates.append(hint[-1].strip())
    ps = subprocess.run(["docker", "ps", "-q"], capture_output=True, text=True, check=True)
    for cid in ps.stdout.splitlines():
        cid = cid.strip()
        if cid and cid not in candidates:
            candidates.append(cid)
    for cid in candidates:
        chk = subprocess.run(
            ["docker", "exec", cid, "sh", "-c", 'test -f "$1" && rm -f "$1"', "_", marker],
            capture_output=True,
            check=False,
        )
        if chk.returncode == 0:
            return cid
    raise RuntimeError(f"could not locate live Docker container holding {marker}")


class HlbCommunityAgent(BaseInstalledAgent):
    """Harbor installed-agent executing a rendered declarative `manifest.json` plan."""

    capabilities = AgentCapabilities(atif=True)

    def __init__(
        self,
        *args: Any,
        manifest_folder: str | Path | None = None,
        setup: str | None = None,
        route_model: str | None = None,
        effort: str | None = None,
        context_window: int | None = None,
        max_output_tokens: int | None = None,
        strict_window: bool | None = None,
        input_modalities: str | list[str] | None = None,
        meter_url: str = hlb_manifest.METER_URL,
        node_dist_base_url: str = "https://nodejs.org/dist",
        candidate_tarballs_dir: str | Path | None = None,
        upstream_alias: str | None = None,
        upstream_url: str | None = None,
        upstream_model: str | None = None,
        upstream_key_env: str | None = None,
        upstream_effort: str | None = None,
        benchmark: str = "terminal-bench-2.1",
        **kwargs: Any,
    ) -> None:
        super().__init__(*args, **kwargs)
        self._folder = Path(manifest_folder) if manifest_folder else hlb_manifest.default_manifest_folder()
        report = hlb_manifest.validate_folder(self._folder)
        if not report["ok"]:
            problems = "; ".join([*report["errors"], *report["conformity"]])
            raise ValueError(f"invalid community manifest at {self._folder}: {problems}")

        preset = SETUP_PRESETS.get((setup or "").lower(), {})
        resolved_route = route_model or preset.get("route_model") or self.model_name or "deepseek-ai/DeepSeek-V4.1-Flash"
        resolved_effort = effort or preset.get("effort") or "low"
        self._upstream_alias = upstream_alias
        self._upstream_url = upstream_url
        self._upstream_model = upstream_model
        self._upstream_key_env = upstream_key_env
        self._upstream_effort = upstream_effort
        self._resolved_upstream = (
            resolve_host_upstream_alias(
                upstream_alias,
                self._extra_env,
                upstream_model_override=upstream_model,
            )
            if upstream_alias
            else None
        )
        self._limits = resolve_setup_limits(
            setup,
            context_window=context_window,
            max_output_tokens=max_output_tokens,
            strict_window=strict_window,
            input_modalities=input_modalities,
            upstream_resolved=self._resolved_upstream,
        )
        self._route_model = str(resolved_route)
        self._effort = str(resolved_effort)
        self._meter_url = str(meter_url)
        self._node_dist_base_url = str(node_dist_base_url)
        self._benchmark = str(benchmark)

        self._candidate_tarballs: list[Path] = []
        container_tarballs: list[str] | None = None
        if candidate_tarballs_dir:
            tdir = Path(candidate_tarballs_dir)
            self._candidate_tarballs = sorted(tdir.glob("*.tgz"))
            if not self._candidate_tarballs:
                raise ValueError(f"no *.tgz candidate tarballs found in {tdir}")
            container_tarballs = [
                f"{hlb_manifest.CANDIDATE_TARBALL_UPLOAD}/{p.name}"
                for p in self._candidate_tarballs
            ]

        bundled = hlb_manifest.bundle(self._folder)
        self._plan = hlb_manifest.render(
            bundled["manifest"],
            self._route_model,
            self._effort,
            self._limits,
            bundled["locks"],
            meter_url=self._meter_url,
            node_dist_base_url=self._node_dist_base_url,
            candidate_tarballs=container_tarballs,
        )

    @staticmethod
    @override
    def name() -> str:
        return "hlb-community"

    @property
    def plan(self) -> dict[str, Any]:
        return self._plan

    @override
    def get_version_command(self) -> str | None:
        return str(self._plan["version_command"])

    @override
    def parse_version(self, stdout: str) -> str:
        lines = stdout.strip().splitlines()
        return lines[-1].strip() if lines else ""

    @override
    async def install(self, environment: BaseEnvironment) -> None:
        plan = self._plan
        await self.ensure_system_dependencies(environment, tuple(plan["system_packages"]))
        user = environment.default_user or "root"
        libs_setup = _container_runtime_libs_snippet()
        await self.exec_as_root(
            environment,
            command=(
                f"{libs_setup} && {plan['root_setup']} && "
                f"chown {shlex.quote(str(user))} {shlex.quote(str(plan['install_dir']))}"
            ),
        )
        for name, text in plan["locks"].items():
            await self._upload_config_text(
                environment,
                content=text,
                remote_path=f"{hlb_manifest.LOCK_UPLOAD}/{name}",
                filename=name,
            )
        if self._candidate_tarballs:
            await self.exec_as_root(
                environment,
                command=f"mkdir -p {shlex.quote(hlb_manifest.CANDIDATE_TARBALL_UPLOAD)}",
            )
            for tarball in self._candidate_tarballs:
                await environment.upload_file(
                    tarball,
                    f"{hlb_manifest.CANDIDATE_TARBALL_UPLOAD}/{tarball.name}",
                )
            await self.exec_as_root(
                environment,
                command=f"chmod -R a+rX {shlex.quote(hlb_manifest.CANDIDATE_TARBALL_UPLOAD)}",
            )
        await self.exec_as_agent(environment, command=plan["install"])

    def _build_meter_config(self, sandbox_key: str) -> MeterShimConfig | None:
        if self._upstream_alias:
            resolved = self._resolved_upstream or resolve_host_upstream_alias(
                self._upstream_alias,
                self._extra_env,
                upstream_model_override=self._upstream_model,
            )
            upstream_effort = self._upstream_effort
            if upstream_effort is None and resolved["is_llama_server"] and self._effort == "max":
                upstream_effort = "high"
            return MeterShimConfig(
                route_model=self._route_model,
                sandbox_key=sandbox_key,
                upstream_base_url=resolved["upstream_base_url"],
                upstream_model=self._upstream_model or resolved["upstream_model"],
                upstream_api_key=resolved["upstream_api_key"],
                effort=self._effort,
                upstream_effort=upstream_effort,
                is_llama_server=bool(resolved["is_llama_server"]),
                context_window=self._limits["context_window"],
                max_output_tokens=self._limits["max_output_tokens"],
                input_modalities=tuple(self._limits["input_modalities"]),
                log_path=self.logs_dir / "hlb-meter.jsonl",
            )
        if self._upstream_url:
            api_key = os.environ.get(self._upstream_key_env) if self._upstream_key_env else None
            return MeterShimConfig(
                route_model=self._route_model,
                sandbox_key=sandbox_key,
                upstream_base_url=self._upstream_url,
                upstream_model=self._upstream_model,
                upstream_api_key=api_key,
                effort=self._effort,
                upstream_effort=self._upstream_effort,
                context_window=self._limits["context_window"],
                max_output_tokens=self._limits["max_output_tokens"],
                input_modalities=tuple(self._limits["input_modalities"]),
                log_path=self.logs_dir / "hlb-meter.jsonl",
            )
        return None

    @override
    @with_prompt_template
    async def run(self, instruction: str, environment: BaseEnvironment, context: AgentContext) -> None:
        plan = self._plan
        self.logs_dir.mkdir(parents=True, exist_ok=True)
        sandbox_key = self._get_env(hlb_manifest.SANDBOX_KEY_ENV) or f"hlb-sandbox-{secrets.token_hex(16)}"
        meter_cfg = self._build_meter_config(sandbox_key)
        meter_server = MeterShimServer(meter_cfg, host="127.0.0.1", port=0).start() if meter_cfg else None
        tunnel: _StdioMeterTunnel | None = None

        try:
            if meter_server is not None:
                await self._upload_config_text(
                    environment,
                    content=_MUX_TUNNEL_JS + "\n",
                    remote_path="/opt/hlb/meter-tunnel.js",
                    filename="meter-tunnel.js",
                )
                container_id = await _resolve_container_id(self, environment)
                tunnel = _StdioMeterTunnel(container_id, meter_server.port, 8787).start()
                health = await self.exec_as_root(
                    environment,
                    command="curl -fsS -m 5 http://127.0.0.1:8787/health >/dev/null",
                )
                if health.return_code != 0:
                    raise RuntimeError(f"container loopback meter tunnel health check failed: {health.stderr}")
            env: dict[str, str] = {}
            for name, val in plan["env"].items():
                if val == hlb_manifest.KEY:
                    env[name] = sandbox_key
                else:
                    env[name] = self._get_env(name) or val
            await self._upload_config_text(
                environment,
                content=instruction,
                remote_path=plan["task_file"],
                filename=posixpath.basename(plan["task_file"]),
            )
            await self.exec_as_agent(
                environment,
                env={plan["key_env"]: env[plan["key_env"]]},
                command=hlb_manifest.files_script(plan),
            )
            try:
                await self.exec_as_agent(
                    environment,
                    env=env,
                    command=plan["run"].replace("<task>", shlex.quote(instruction)),
                )
            finally:
                for command in plan["after_run"]:
                    with contextlib.suppress(Exception):
                        await self.exec_as_agent(environment, timeout_sec=120, command=command)
        finally:
            if meter_server is not None:
                meter_server.end_agent_phase()
                if tunnel is not None:
                    tunnel.close()
                meter_server.close()

    @override
    def populate_context_post_run(self, context: AgentContext) -> None:
        trajectory_path = self.logs_dir / "trajectory.json"
        if trajectory_path.is_file():
            trajectory = Trajectory.model_validate(
                json.loads(trajectory_path.read_text(encoding="utf-8"))
            )
            step_metrics = [
                step.metrics
                for step in _iter_trajectory_steps(trajectory)
                if step.metrics is not None
            ]
            if step_metrics:
                context.n_input_tokens = sum(m.prompt_tokens or 0 for m in step_metrics)
                context.n_output_tokens = sum(m.completion_tokens or 0 for m in step_metrics)
                context.n_cache_tokens = sum(m.cached_tokens or 0 for m in step_metrics)
            elif trajectory.final_metrics is not None:
                if trajectory.final_metrics.total_prompt_tokens is not None:
                    context.n_input_tokens = trajectory.final_metrics.total_prompt_tokens
                if trajectory.final_metrics.total_completion_tokens is not None:
                    context.n_output_tokens = trajectory.final_metrics.total_completion_tokens
                if trajectory.final_metrics.total_cached_tokens is not None:
                    context.n_cache_tokens = trajectory.final_metrics.total_cached_tokens
            if (
                trajectory.final_metrics is not None
                and trajectory.final_metrics.total_cost_usd is not None
            ):
                context.cost_usd = trajectory.final_metrics.total_cost_usd

        audit = hlb_atif_audit.audit_trial(
            self.logs_dir,
            benchmark=self._benchmark,
            expect_calls=(self.logs_dir / "hlb-meter.jsonl").is_file(),
        )
        (self.logs_dir / "hlb-audit.json").write_text(
            json.dumps(audit, indent=2) + "\n",
            encoding="utf-8",
        )


def load_corpus_tasks(corpus: str = "canary-12") -> tuple[dict[str, Any], list[dict[str, Any]]]:
    manifest_path = (
        COMMUNITY_LIGHT_MANIFEST
        if corpus == "community-light"
        else (CANARY_12_MANIFEST if corpus == "canary-12" else Path(corpus))
    )
    doc = json.loads(manifest_path.read_text(encoding="utf-8"))
    caches = doc["caches"]
    rows: list[dict[str, Any]] = []
    for benchmark in ("terminal-bench-2.1", "deep-swe"):
        cache_dir = _BENCH_ROOT / caches[benchmark]
        for task_name in doc["tasks"].get(benchmark, []):
            rows.append({
                "benchmark": benchmark,
                "task": task_name,
                "path": cache_dir / task_name,
            })
    return doc, rows


def find_latest_trial_dir(task_jobs: Path) -> Path | None:
    """Locate the latest Harbor trial directory (`result.json` with `trial_name`) under `<jobs_dir>/<task>`."""
    if not task_jobs.is_dir():
        return None
    candidates: list[tuple[int, float, Path]] = []
    for entry in task_jobs.iterdir():
        if not entry.is_dir():
            continue
        for candidate in (entry, *(c for c in entry.iterdir() if c.is_dir())):
            res_path = candidate / "result.json"
            if not res_path.is_file() or res_path.stat().st_size == 0:
                continue
            with contextlib.suppress(Exception):
                doc = json.loads(res_path.read_text(encoding="utf-8"))
                if isinstance(doc, dict) and doc.get("trial_name"):
                    scored = int(
                        (candidate / "verifier" / "reward.txt").is_file()
                        or (candidate / "verifier" / "reward.json").is_file()
                    )
                    candidates.append((scored, res_path.stat().st_mtime, candidate))
    if not candidates:
        return None
    candidates.sort(key=lambda item: (item[0], item[1], str(item[2])), reverse=True)
    return candidates[0][2]


def is_scored_trial_dir(trial_dir: Path | None) -> bool:
    """Return True iff `trial_dir` has a finished Harbor `result.json` and a verifier reward file."""
    if trial_dir is None or not trial_dir.is_dir():
        return False
    res_path = trial_dir / "result.json"
    if not res_path.is_file() or res_path.stat().st_size == 0:
        return False
    try:
        doc = json.loads(res_path.read_text(encoding="utf-8"))
    except Exception:
        return False
    if not isinstance(doc, dict) or not doc.get("trial_name") or not doc.get("finished_at"):
        return False
    for name in ("reward.txt", "reward.json"):
        reward_path = trial_dir / "verifier" / name
        if reward_path.is_file() and reward_path.stat().st_size > 0:
            return True
    return False


def read_trial_quick_summary(trial_dir: Path | None) -> dict[str, Any]:
    """Read quick reward and HLB ATIF/meter audit flags for progress logging."""
    if trial_dir is None:
        return {"reward": None, "audit_ok": None, "trajectory_status": None}
    reward: float | None = None
    reward_txt = trial_dir / "verifier" / "reward.txt"
    reward_json = trial_dir / "verifier" / "reward.json"
    with contextlib.suppress(Exception):
        if reward_json.is_file():
            reward = float(json.loads(reward_json.read_text(encoding="utf-8")).get("reward"))
        elif reward_txt.is_file():
            reward = float(reward_txt.read_text(encoding="utf-8").strip())
    audit_ok: bool | None = None
    traj_status: str | None = None
    audit_path = trial_dir / "agent" / "hlb-audit.json"
    with contextlib.suppress(Exception):
        if audit_path.is_file():
            audit_doc = json.loads(audit_path.read_text(encoding="utf-8"))
            audit_ok = bool(audit_doc.get("ok"))
            traj_status = str(audit_doc.get("trajectory_status"))
    return {"reward": reward, "audit_ok": audit_ok, "trajectory_status": traj_status}


def publish_trial_dir(trial_dir: Path, bench_home: Path) -> str | None:
    """Publish one finished Harbor trial into `<bench_home>/run<N>-hlb-lite-...` via `src/publish.ts`."""
    env = {**os.environ, "PLURNK_BENCH_HARNESS": "hlb-lite"}
    proc = subprocess.run(
        ["node", str(_BENCH_ROOT / "src" / "publish.ts"), str(trial_dir), str(bench_home)],
        cwd=_BENCH_ROOT,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        sys.stderr.write(f"warning: publish.ts failed for {trial_dir}: {proc.stderr.strip()}\n")
        return None
    marker = trial_dir / ".plurnk-bench-published"
    if marker.is_file():
        target = marker.read_text(encoding="utf-8").strip()
        return target or None
    return None


def _git_head(repo_dir: Path) -> str | None:
    proc = subprocess.run(
        ["git", "-C", str(repo_dir), "rev-parse", "HEAD"],
        capture_output=True,
        text=True,
        check=False,
    )
    return proc.stdout.strip() if proc.returncode == 0 and proc.stdout.strip() else None


def write_campaign_provenance(
    jobs_dir: Path,
    *,
    corpus: str,
    corpus_version: str,
    setup_name: str,
    upstream_alias: str | None,
    manifest_version: str,
    candidate_overlay: bool,
    jobs: int,
    planned_rows: list[dict[str, Any]],
    setup_config: dict[str, Any] | None = None,
) -> Path:
    """Write or refresh `<jobs_dir>/campaign.json` provenance before task dispatch."""
    campaign_path = jobs_dir / "campaign.json"
    existing: dict[str, Any] = {}
    if campaign_path.is_file():
        with contextlib.suppress(Exception):
            existing = json.loads(campaign_path.read_text(encoding="utf-8"))
    pkg_json_path = hlb_manifest.default_manifest_folder() / "package.json"
    pkg_deps: dict[str, str] = {}
    if pkg_json_path.is_file():
        with contextlib.suppress(Exception):
            pkg_deps = dict(json.loads(pkg_json_path.read_text(encoding="utf-8")).get("dependencies") or {})
    now_iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    doc = {
        "schemaVersion": 1,
        "corpus": corpus,
        "corpusVersion": corpus_version,
        "setupName": setup_name,
        "setup": dict(setup_config or SETUP_PRESETS[setup_name]),
        "upstreamAlias": upstream_alias,
        "manifestVersion": manifest_version,
        "packageDependencies": pkg_deps,
        "candidateOverlay": candidate_overlay,
        "benchHead": _git_head(_BENCH_ROOT),
        "jobs": jobs,
        "startedAt": existing.get("startedAt") or now_iso,
        "updatedAt": now_iso,
        "plannedTasks": [{"benchmark": r["benchmark"], "task": r["task"]} for r in planned_rows],
    }
    campaign_path.write_text(json.dumps(doc, indent=2) + "\n", encoding="utf-8")
    return campaign_path


def _pack_candidate_if_requested(
    service_root: str | None,
    client_root: str | None,
    out_dir: Path,
) -> Path | None:
    if not service_root and not client_root:
        return None
    if not service_root or not client_root:
        raise ValueError("--candidate-service-root and --candidate-client-root must be provided together")
    subprocess.run(
        [
            "node",
            "--conditions=plurnk-dev",
            str(_THIS_DIR / "pack_candidate.ts"),
            "--service-root",
            service_root,
            "--client-root",
            client_root,
            "--out-dir",
            str(out_dir),
        ],
        cwd=_BENCH_ROOT,
        check=True,
    )
    return out_dir


def _main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="HF Leaderboard Lite declarative manifest preflight & Harbor runner.")
    parser.add_argument("--corpus", default="canary-12", help="canary-12, community-light, or path to manifest JSON")
    parser.add_argument("--task", action="append", default=[], help="Restrict to named task(s), or direct task directory with --task-path")
    parser.add_argument("--task-path", type=Path, help="Run against an explicit Harbor task directory")
    parser.add_argument("--benchmark", default=None, choices=("terminal-bench-2.1", "deep-swe"))
    parser.add_argument("--setup", default="deepseek", choices=tuple(SETUP_PRESETS.keys()))
    parser.add_argument("--upstream-alias", default=os.environ.get("PLURNK_MODEL"), help="Host Plurnk model alias (e.g. rtx5070, deepdumb)")
    parser.add_argument("--context-window", type=int, default=None, help="Optional explicit context_window override / ceiling")
    parser.add_argument("--max-output-tokens", type=int, default=None, help="Optional explicit max_output_tokens override / ceiling")
    parser.add_argument("--input-modalities", default=None, help="Optional comma-separated input modalities override (e.g. text or text,image)")
    parser.add_argument("--candidate-service-root", default=None, help="Local plurnk-service checkout to pack candidate tarballs from")
    parser.add_argument("--candidate-client-root", default=None, help="Local plurnk client checkout to pack candidate tarballs from")
    parser.add_argument("--candidate-tarballs-dir", type=Path, default=None, help="Pre-packed candidate *.tgz folder")
    parser.add_argument("--jobs-dir", type=Path, default=None, help="Harbor jobs output directory")
    parser.add_argument(
        "--jobs",
        type=int,
        default=int(os.environ.get("PLURNK_BENCH_JOBS", "1")),
        help="Concurrent Harbor tasks in flight (default PLURNK_BENCH_JOBS or 1)",
    )
    parser.add_argument(
        "--resume",
        action="store_true",
        help="Skip tasks under --jobs-dir that already have a completed, verifier-scored trial",
    )
    parser.add_argument(
        "--no-publish",
        action="store_true",
        help="Skip automatic src/publish.ts trial publication and campaign report generation",
    )
    parser.add_argument("--harbor-bin", default=os.environ.get("HARBOR_BIN", "harbor"))
    parser.add_argument("--agent-timeout-multiplier", type=float, default=None, help="Optional Harbor --agent-timeout-multiplier override")
    parser.add_argument("--install-only", action="store_true", help="Run $0.00 container install verification without model inference")
    parser.add_argument("--preflight", action="store_true", help="Validate manifest, conformity, and task corpus paths without Docker/inference")
    args = parser.parse_args(argv)

    validation = hlb_manifest.validate_folder()
    if not validation["ok"]:
        sys.stderr.write(json.dumps(validation, indent=2) + "\n")
        return 1

    if args.task_path:
        selected = [{
            "benchmark": args.benchmark or "terminal-bench-2.1",
            "task": args.task_path.name,
            "path": args.task_path.resolve(),
        }]
        corpus_version = "custom"
    else:
        doc, rows = load_corpus_tasks(args.corpus)
        corpus_version = str(doc.get("version", args.corpus))
        wanted = set(args.task)
        selected = [
            r
            for r in rows
            if (not args.benchmark or r["benchmark"] == args.benchmark)
            and (not wanted or r["task"] in wanted)
        ]
        if wanted and len(selected) != len(wanted):
            found = {r["task"] for r in selected}
            missing = sorted(wanted - found)
            sys.stderr.write(f"unknown task(s) in {args.corpus}: {', '.join(missing)}\n")
            return 2

    missing_paths = [r for r in selected if not (r["path"] / "task.toml").is_file()]
    if args.preflight:
        preflight_upstream: dict[str, Any] | None = None
        if args.upstream_alias:
            with contextlib.suppress(ValueError):
                preflight_upstream = resolve_host_upstream_alias(args.upstream_alias)
        effective_limits = resolve_setup_limits(
            args.setup,
            context_window=args.context_window,
            max_output_tokens=args.max_output_tokens,
            input_modalities=args.input_modalities,
            upstream_resolved=preflight_upstream,
        )
        summary = {
            "ok": len(missing_paths) == 0,
            "manifest": {
                "id": validation["id"],
                "version": validation["version"],
                "output_limit_fact": validation["output_limit_fact"],
            },
            "corpus": args.corpus,
            "corpus_version": corpus_version,
            "setup": {**SETUP_PRESETS[args.setup], **effective_limits},
            "upstream_alias": args.upstream_alias,
            "tasks_selected": len(selected),
            "missing_task_paths": [f"{r['benchmark']}/{r['task']}" for r in missing_paths],
        }
        sys.stdout.write(json.dumps(summary, indent=2) + "\n")
        return 0 if summary["ok"] else 1

    if missing_paths:
        for r in missing_paths:
            sys.stderr.write(f"missing cached task directory: {r['benchmark']}/{r['task']} ({r['path']})\n")
        return 1

    if args.jobs < 1:
        sys.stderr.write("error: --jobs must be a positive integer\n")
        return 2
    if not args.install_only and not args.upstream_alias:
        sys.stderr.write("error: set --upstream-alias (or PLURNK_MODEL) for live Gate 1 / Gate 2 trials\n")
        return 2

    resolved_upstream = (
        resolve_host_upstream_alias(args.upstream_alias)
        if (args.upstream_alias and not args.install_only)
        else None
    )
    effective_limits = resolve_setup_limits(
        args.setup,
        context_window=args.context_window,
        max_output_tokens=args.max_output_tokens,
        input_modalities=args.input_modalities,
        upstream_resolved=resolved_upstream,
    )
    effective_setup = {**SETUP_PRESETS[args.setup], **effective_limits}

    bench_home = Path(os.environ.get("PLURNK_BENCH_HOME") or (_BENCH_ROOT.parent / "benchmarks")).resolve()
    stamp = subprocess.run(["date", "-u", "+%Y%m%dT%H%M%SZ"], capture_output=True, text=True, check=True).stdout.strip()
    jobs_dir = (args.jobs_dir or (bench_home / "jobs" / "hlb-lite" / f"{args.corpus}-{args.setup}-{stamp}")).resolve()
    jobs_dir.mkdir(parents=True, exist_ok=True)

    tarballs_dir = args.candidate_tarballs_dir
    if tarballs_dir is None and (args.candidate_service_root or args.candidate_client_root):
        tarballs_dir = _pack_candidate_if_requested(
            args.candidate_service_root,
            args.candidate_client_root,
            jobs_dir / "_candidate_tarballs",
        )

    write_campaign_provenance(
        jobs_dir,
        corpus=args.corpus,
        corpus_version=corpus_version,
        setup_name=args.setup,
        upstream_alias=args.upstream_alias,
        manifest_version=str(validation["version"]),
        candidate_overlay=tarballs_dir is not None,
        jobs=args.jobs,
        planned_rows=selected,
        setup_config=effective_setup,
    )

    harbor_bin = shutil.which(args.harbor_bin) or args.harbor_bin
    fallback_harbor = Path.home() / ".local" / "share" / "uv" / "tools" / "harbor" / "bin" / "harbor"
    if not shutil.which(harbor_bin) and fallback_harbor.is_file():
        harbor_bin = str(fallback_harbor)

    preset = effective_setup
    total = len(selected)
    print_lock = threading.Lock()
    publish_lock = threading.Lock()
    completed_count = 0

    def _log(msg: str) -> None:
        with print_lock:
            sys.stdout.write(msg + "\n")
            sys.stdout.flush()

    _log(
        f"hlb_runner: jobs_dir={jobs_dir} tasks={total} jobs={args.jobs} "
        f"setup={args.setup} ({preset['route_model']}@{preset['effort']} "
        f"window={preset['context_window']} max_out={preset['max_output_tokens']}) "
        f"upstream={args.upstream_alias} overlay={tarballs_dir is not None}"
    )

    def _run_one(index: int, row: dict[str, Any]) -> int:
        nonlocal completed_count
        task_name = str(row["task"])
        benchmark_name = str(row["benchmark"])
        task_jobs = jobs_dir / task_name
        task_jobs.mkdir(parents=True, exist_ok=True)

        if args.resume:
            existing_trial = find_latest_trial_dir(task_jobs)
            if is_scored_trial_dir(existing_trial):
                assert existing_trial is not None
                pub_name = "-"
                if not args.install_only and not args.no_publish:
                    with publish_lock:
                        pub_dir = publish_trial_dir(existing_trial, bench_home)
                        pub_name = Path(pub_dir).name if pub_dir else "skipped"
                quick = read_trial_quick_summary(existing_trial)
                with print_lock:
                    completed_count += 1
                    done_idx = completed_count
                _log(
                    f"[resume {done_idx}/{total}] {benchmark_name}/{task_name} "
                    f"reward={quick['reward']} audit={quick['audit_ok']} published={pub_name}"
                )
                return 0

        _log(f"[start {index}/{total}] {benchmark_name}/{task_name}")
        t0 = time.monotonic()
        cmd = [
            harbor_bin,
            "run",
            "--yes",
            "-p",
            str(row["path"]),
            "--jobs-dir",
            str(task_jobs),
            "-m",
            preset["route_model"],
            "--agent",
            "terminal_bench.hlb_runner:HlbCommunityAgent",
            "--ak",
            f"setup={args.setup}",
            "--ak",
            f"benchmark={benchmark_name}",
        ]
        if args.upstream_alias and not args.install_only:
            cmd += ["--ak", f"upstream_alias={args.upstream_alias}"]
        if args.context_window is not None:
            cmd += ["--ak", f"context_window={args.context_window}"]
        if args.max_output_tokens is not None:
            cmd += ["--ak", f"max_output_tokens={args.max_output_tokens}"]
        if args.input_modalities is not None:
            cmd += ["--ak", f"input_modalities={args.input_modalities}"]
        if tarballs_dir is not None:
            cmd += ["--ak", f"candidate_tarballs_dir={tarballs_dir}"]
        if args.agent_timeout_multiplier is not None:
            cmd += ["--agent-timeout-multiplier", str(args.agent_timeout_multiplier)]
        if args.install_only:
            cmd.append("--install-only")

        env = {**os.environ, "PYTHONPATH": f"{_BENCH_ROOT}:{os.environ.get('PYTHONPATH', '')}".rstrip(":")}
        launch_log = task_jobs / "launch.log"
        with launch_log.open("a", encoding="utf-8") as log_fp:
            proc = subprocess.run(cmd, cwd=_BENCH_ROOT, env=env, stdout=log_fp, stderr=subprocess.STDOUT, check=False)

        elapsed = time.monotonic() - t0
        task_rc = proc.returncode
        job_results = sorted(task_jobs.glob("*/result.json"))
        if job_results:
            with contextlib.suppress(Exception):
                latest_job = json.loads(job_results[-1].read_text(encoding="utf-8"))
                errored = int((latest_job.get("stats") or {}).get("n_errored_trials") or 0)
                if errored > 0 and task_rc == 0:
                    task_rc = 1

        trial_dir = find_latest_trial_dir(task_jobs)
        pub_name = "-"
        if trial_dir is not None and not args.install_only and not args.no_publish:
            with publish_lock:
                pub_dir = publish_trial_dir(trial_dir, bench_home)
                pub_name = Path(pub_dir).name if pub_dir else "skipped"

        quick = read_trial_quick_summary(trial_dir)
        verdict = (
            "INSTALL-OK"
            if (args.install_only and task_rc == 0)
            else ("PASS" if quick["reward"] == 1.0 else ("FAIL" if quick["reward"] is not None else "ERROR"))
        )
        with print_lock:
            completed_count += 1
            done_idx = completed_count
        _log(
            f"[done {done_idx}/{total}] {verdict} {benchmark_name}/{task_name} "
            f"(rc={task_rc}, reward={quick['reward']}, audit={quick['audit_ok']}, "
            f"traj={quick['trajectory_status']}, wall={elapsed:.1f}s, published={pub_name})"
        )
        return task_rc

    rc = 0
    with ThreadPoolExecutor(max_workers=args.jobs) as pool:
        futures = [pool.submit(_run_one, idx, row) for idx, row in enumerate(selected, start=1)]
        for fut in as_completed(futures):
            task_rc = fut.result()
            if task_rc != 0 and rc == 0:
                rc = task_rc

    if not args.install_only and not args.no_publish:
        report_proc = subprocess.run(
            ["node", str(_THIS_DIR / "hlb_report.ts"), str(jobs_dir), "--corpus", args.corpus],
            cwd=_BENCH_ROOT,
            check=False,
        )
        if report_proc.returncode != 0 and rc == 0:
            rc = report_proc.returncode

    return rc


if __name__ == "__main__":
    raise SystemExit(_main())
