"""{§hf-lite-preflight} Unit tests for HLB community manifest validation, meter shim, ATIF audit, and Harbor runner."""

from __future__ import annotations

import asyncio
import copy
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import threading
import unittest
from typing import Any

from terminal_bench import hlb_atif_audit, hlb_manifest, hlb_runner
from terminal_bench.meter_shim import MeterShimConfig, MeterShimServer

if hlb_runner.HAS_HARBOR:
    from harbor.agents.capabilities import AgentCapabilities
    from harbor.models.agent.context import AgentContext
    from terminal_bench.hlb_runner import HlbCommunityAgent
    HAS_HARBOR = True
else:
    HAS_HARBOR = False


def _valid_atif_dict(
    *,
    partial: Any = False,
    sub_partial: Any = None,
    message: str = "Implemented the fix and verified outputs.",
    tool_calls: list[dict[str, Any]] | None = None,
    observation_content: str = "ok",
) -> dict[str, Any]:
    tcs = tool_calls if tool_calls is not None else [
        {
            "tool_call_id": "call_1",
            "function_name": "mcp",
            "arguments": {"statements": 'plurnk.sh({command: "pytest -q"})'},
        }
    ]
    doc: dict[str, Any] = {
        "schema_version": "ATIF-v1.7",
        "session_id": "sess-root-1",
        "agent": {
            "name": "plurnk",
            "version": "14.5.0",
            "model_name": "deepseek-ai/DeepSeek-V4.1-Flash",
        },
        "steps": [
            {"step_id": 1, "source": "user", "message": "Fix the bug in app.py."},
            {
                "step_id": 2,
                "source": "agent",
                "message": "",
                "reasoning_content": "Inspecting tests first.",
                "tool_calls": tcs,
                "observation": {
                    "results": [{"source_call_id": "call_1", "content": observation_content}]
                },
                "metrics": {
                    "prompt_tokens": 1200,
                    "completion_tokens": 150,
                    "cached_tokens": 800,
                },
            },
            {
                "step_id": 3,
                "source": "agent",
                "message": message,
                "metrics": {
                    "prompt_tokens": 1400,
                    "completion_tokens": 90,
                    "cached_tokens": 1100,
                },
            },
        ],
        "final_metrics": {
            "total_prompt_tokens": 2600,
            "total_completion_tokens": 240,
            "total_cached_tokens": 1900,
            "total_cost_usd": 0.0042,
            "total_steps": 3,
        },
        "extra": {"partial": partial},
    }
    if sub_partial is not None:
        doc["subagent_trajectories"] = [
            {
                "schema_version": "ATIF-v1.7",
                "trajectory_id": "traj-child-1",
                "session_id": "sess-child-1",
                "agent": {
                    "name": "plurnk",
                    "version": "14.5.0",
                    "model_name": "deepseek-ai/DeepSeek-V4.1-Flash",
                },
                "steps": [
                    {"step_id": 1, "source": "user", "message": "Check edge cases."},
                    {
                        "step_id": 2,
                        "source": "agent",
                        "message": "Checked edge cases.",
                        "metrics": {
                            "prompt_tokens": 500,
                            "completion_tokens": 60,
                            "cached_tokens": 300,
                        },
                    },
                ],
                "extra": {"partial": sub_partial},
            }
        ]
    return doc


class HlbManifestTests(unittest.TestCase):
    def setUp(self) -> None:
        self.folder = hlb_manifest.default_manifest_folder()
        self.manifest = hlb_manifest.load(self.folder)

    def test_checked_in_plurnk_manifest_passes_schema_and_conformity(self) -> None:
        report = hlb_manifest.validate_folder(self.folder)
        self.assertTrue(report["ok"], report)
        self.assertEqual(report["errors"], [])
        self.assertEqual(report["conformity"], [])
        self.assertEqual(report["output_limit_fact"], "max_output_tokens")
        self.assertEqual(hlb_manifest.reply_room(hlb_manifest.SENTINEL), 30_864)

    def test_render_switches_image_modality_and_substitutes_key_slot_in_files_script(self) -> None:
        vision_plan = hlb_manifest.render(
            self.manifest,
            "zai-org/GLM-5.3-Flash",
            "low",
            {
                "context_window": 1_048_576,
                "max_output_tokens": 131_072,
                "strict_window": False,
                "input_modalities": ["text", "image"],
            },
        )
        vision_env = vision_plan["files"]["$HOME/.config/plurnk/.env"]["content"]
        self.assertEqual(vision_env["PLURNK_PROVIDERS_PROVIDER_HLB_INPUT_MODALITIES"], "image")

        text_plan = hlb_manifest.render(
            self.manifest,
            "thinkingmachines/Inkling-2-Mini@deepinfra",
            "max",
            {
                "context_window": 262_144,
                "max_output_tokens": 32_768,
                "strict_window": True,
                "input_modalities": ["text"],
            },
        )
        text_env = text_plan["files"]["$HOME/.config/plurnk/.env"]["content"]
        self.assertNotIn("PLURNK_PROVIDERS_PROVIDER_HLB_INPUT_MODALITIES", text_env)

        # Test KEY_SLOT expansion via bash without sed escaping issues (&, /, spaces)
        with tempfile.TemporaryDirectory() as tmp:
            custom = copy.deepcopy(self.manifest)
            custom["files"] = [
                {
                    "path": "$HOME/.config/plurnk/secret.env",
                    "format": "env",
                    "content": {"TOKEN": "${HLB_SANDBOX_KEY}"},
                }
            ]
            plan = hlb_manifest.render(custom, "org/Model", "low", hlb_manifest.SENTINEL)
            script = hlb_manifest.files_script(plan)
            secret_value = "hlb-dummy&key/with$chars"
            res = subprocess.run(
                ["bash", "-c", script],
                env={"HOME": tmp, "PATH": "/usr/bin:/bin", "HLB_PLURNK_API_KEY": secret_value},
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            written = (Path(tmp) / ".config" / "plurnk" / "secret.env").read_text(encoding="utf-8")
            self.assertEqual(written, f"TOKEN={secret_value}\n")

    def test_schema_rejects_tee_key_leak_bad_lock_and_settings_mismatch(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_root:
            bad_folder = Path(tmp_root) / "plurnk"
            shutil.copytree(self.folder, bad_folder)

            bad = copy.deepcopy(self.manifest)
            bad["run"] = f"{bad['run']} | tee /logs/agent/out.txt"
            bad["env"]["BAD_KEY"] = "${HLB_SANDBOX_KEY}"
            bad["env"]["HF_TOKEN"] = "leak"
            bad["settings"]["context_window"]["path"] = ["files", "$HOME/.config/plurnk/.env", "content", "MISSING"]
            problems = [p.message for p in hlb_manifest.check_schema(bad, bad_folder) if p.level == "error"]
            joined = "\n".join(problems)
            self.assertIn("no `| tee`", joined)
            self.assertIn("env: BAD_KEY names the key", joined)
            self.assertIn("HF_TOKEN", joined)
            self.assertIn("settings.context_window", joined)

            bad_version = copy.deepcopy(self.manifest)
            bad_version["version"] = "99.99.99"
            lock_probs = [p.message for p in hlb_manifest.check_schema(bad_version, bad_folder) if p.level == "error"]
            self.assertTrue(any("must depend on @plurnk/plurnk exactly at 99.99.99" in m for m in lock_probs))

            bad_npm = copy.deepcopy(self.manifest)
            bad_npm["install"]["npm"]["node_sha256"] = "0" * 64
            bad_npm["install"]["npm"]["node"] = "25.0.0"
            npm_probs = [p.message for p in hlb_manifest.check_schema(bad_npm, bad_folder) if p.level == "error"]
            self.assertTrue(any("install.npm.node_sha256: unknown field" in m for m in npm_probs), npm_probs)
            self.assertTrue(any("install.npm.node: one of the Node.js builds the install knows" in m for m in npm_probs), npm_probs)


class _UpstreamStubServer:
    def __init__(self) -> None:
        self.requests: list[dict[str, Any]] = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, fmt: str, *args: Any) -> None:
                return

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length") or "0")
                body = json.loads(self.rfile.read(length).decode("utf-8"))
                outer.requests.append({
                    "path": self.path,
                    "auth": self.headers.get("Authorization"),
                    "body": body,
                })
                if body.get("stream"):
                    chunks = [
                        {
                            "id": "chatcmpl-1",
                            "choices": [{"index": 0, "delta": {"reasoning": "step-by-step"}, "finish_reason": None}],
                        },
                        {
                            "id": "chatcmpl-1",
                            "choices": [{"index": 0, "delta": {"content": "done"}, "finish_reason": "stop"}],
                            "usage": {"prompt_tokens": 42, "completion_tokens": 7, "total_tokens": 49},
                        },
                    ]
                    payload = "".join(f"data: {json.dumps(c)}\n\n" for c in chunks) + "data: [DONE]\n\n"
                    raw = payload.encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.send_header("Content-Length", str(len(raw)))
                    self.send_header("Connection", "close")
                    self.end_headers()
                    self.wfile.write(raw)
                    self.close_connection = True
                    return

                resp = {
                    "id": "chatcmpl-1",
                    "choices": [
                        {
                            "index": 0,
                            "message": {"role": "assistant", "reasoning": "thought", "content": "answer"},
                            "finish_reason": "stop",
                        }
                    ],
                    "usage": {"prompt_tokens": 20, "completion_tokens": 5, "total_tokens": 25},
                }
                raw = json.dumps(resp).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(raw)
                self.close_connection = True

        self._httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._httpd.daemon_threads = True
        self._thread = threading.Thread(target=self._httpd.serve_forever, daemon=True)
        self._thread.start()

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{self._httpd.server_address[1]}/v1"

    def close(self) -> None:
        self._httpd.shutdown()
        self._httpd.server_close()
        self._thread.join(timeout=5.0)


class MeterShimTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmpdir = tempfile.TemporaryDirectory()
        self.log_path = Path(self.tmpdir.name) / "hlb-meter.jsonl"
        self.upstream = _UpstreamStubServer()

    def tearDown(self) -> None:
        self.upstream.close()
        self.tmpdir.cleanup()

    @staticmethod
    def _post(port: int, path: str, body: dict[str, Any], bearer: str | None = "sandbox-dummy") -> tuple[int, str]:
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
        try:
            headers = {"Content-Type": "application/json"}
            if bearer is not None:
                headers["Authorization"] = f"Bearer {bearer}"
            conn.request("POST", path, body=json.dumps(body).encode("utf-8"), headers=headers)
            resp = conn.getresponse()
            return resp.status, resp.read().decode("utf-8")
        finally:
            conn.close()

    def test_single_model_lock_auth_swap_sse_reasoning_content_and_phase_end(self) -> None:
        cfg = MeterShimConfig(
            route_model="deepseek-ai/DeepSeek-V4.1-Flash",
            sandbox_key="sandbox-dummy",
            upstream_base_url=self.upstream.base_url,
            upstream_model="deepseek-reasoner",
            upstream_api_key="real-host-secret",
            effort="low",
            context_window=131_072,
            max_output_tokens=4096,
            input_modalities=("text",),
            log_path=self.log_path,
        )
        with MeterShimServer(cfg) as meter:
            # 1. Wrong bearer key -> 401
            status, _ = self._post(
                meter.port,
                "/reasoning-content/v1/chat/completions",
                {"model": "deepseek-ai/DeepSeek-V4.1-Flash", "messages": [{"role": "user", "content": "hi"}]},
                bearer="wrong-key",
            )
            self.assertEqual(status, 401)
            self.assertEqual(len(self.upstream.requests), 0)

            # 2. Subagent/helper model drift -> 404
            status, _ = self._post(
                meter.port,
                "/reasoning-content/v1/chat/completions",
                {"model": "zai-org/GLM-5.3-Flash", "messages": [{"role": "user", "content": "hi"}]},
            )
            self.assertEqual(status, 404)
            self.assertEqual(len(self.upstream.requests), 0)

            # 3. Missing reasoning_content on replayed assistant tool_calls -> 400
            status, err_body = self._post(
                meter.port,
                "/reasoning-content/v1/chat/completions",
                {
                    "model": "deepseek-ai/DeepSeek-V4.1-Flash",
                    "max_tokens": 2048,
                    "messages": [
                        {"role": "user", "content": "run ls"},
                        {
                            "role": "assistant",
                            "content": None,
                            "tool_calls": [{"id": "c1", "type": "function", "function": {"name": "mcp", "arguments": "{}"}}],
                        },
                        {"role": "tool", "tool_call_id": "c1", "content": "ok"},
                    ],
                },
            )
            self.assertEqual(status, 400)
            self.assertIn("missing_reasoning_content", err_body)

            # 4. max_tokens > max_output_tokens -> 400
            status, err_body = self._post(
                meter.port,
                "/reasoning-content/v1/chat/completions",
                {
                    "model": "deepseek-ai/DeepSeek-V4.1-Flash",
                    "max_tokens": 8192,
                    "messages": [{"role": "user", "content": "hi"}],
                },
            )
            self.assertEqual(status, 400)
            self.assertIn("max_tokens_exceeded", err_body)

            # 5. Image block on text-only route & file:/// local media URL -> 400
            status, err_body = self._post(
                meter.port,
                "/reasoning-content/v1/chat/completions",
                {
                    "model": "deepseek-ai/DeepSeek-V4.1-Flash",
                    "max_tokens": 1024,
                    "messages": [
                        {
                            "role": "user",
                            "content": [{"type": "image_url", "image_url": {"url": "file:///app/secret.png"}}],
                        }
                    ],
                },
            )
            self.assertEqual(status, 400)

            # 6. Compliant streaming call with empty-string reasoning_content succeeds & rewrites SSE reasoning -> reasoning_content
            status, sse_text = self._post(
                meter.port,
                "/reasoning-content/v1/chat/completions",
                {
                    "model": "deepseek-ai/DeepSeek-V4.1-Flash",
                    "stream": True,
                    "max_tokens": 2048,
                    "reasoning_effort": "low",
                    "messages": [
                        {"role": "user", "content": "run ls"},
                        {
                            "role": "assistant",
                            "content": None,
                            "reasoning_content": "",
                            "tool_calls": [{"id": "c1", "type": "function", "function": {"name": "mcp", "arguments": "{}"}}],
                        },
                        {"role": "tool", "tool_call_id": "c1", "content": "ok"},
                    ],
                },
            )
            self.assertEqual(status, 200)
            self.assertIn('"reasoning_content":"step-by-step"', sse_text)
            self.assertEqual(len(self.upstream.requests), 1)
            forwarded = self.upstream.requests[0]
            self.assertEqual(forwarded["auth"], "Bearer real-host-secret")
            self.assertEqual(forwarded["body"]["model"], "deepseek-reasoner")
            self.assertEqual(forwarded["body"]["reasoning_effort"], "low")

            # 7. Ending agent phase locks out post-run orphan model calls with 403
            end_status, _ = self._post(meter.port, "/_hlb/agent_ended", {}, bearer=None)
            self.assertEqual(end_status, 200)
            after_status, _ = self._post(
                meter.port,
                "/reasoning-content/v1/chat/completions",
                {"model": "deepseek-ai/DeepSeek-V4.1-Flash", "messages": [{"role": "user", "content": "late"}]},
            )
            self.assertEqual(after_status, 403)


class HlbAtifAuditTests(unittest.TestCase):
    def test_validates_atif_and_rejects_partial_or_duplicate_keys(self) -> None:
        valid_bytes = json.dumps(_valid_atif_dict(partial=False, sub_partial=False)).encode("utf-8")
        problem, parsed = hlb_atif_audit.validate_trajectory_bytes(valid_bytes)
        self.assertIsNone(problem)
        self.assertIsNotNone(parsed)

        partial_root = json.dumps(_valid_atif_dict(partial=True)).encode("utf-8")
        self.assertEqual(hlb_atif_audit.validate_trajectory_bytes(partial_root)[0], "partial")

        partial_sub = json.dumps(_valid_atif_dict(partial=False, sub_partial=True)).encode("utf-8")
        self.assertEqual(hlb_atif_audit.validate_trajectory_bytes(partial_sub)[0], "partial")

        dup_json = b'{"schema_version":"ATIF-v1.7","schema_version":"ATIF-v1.7"}'
        self.assertEqual(hlb_atif_audit.validate_trajectory_bytes(dup_json)[0], "invalid")

    def test_audit_trial_flags_harbor_hub_receipt_benchmark_copy_and_overclaim(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            logs = Path(tmp)
            clean_trace = _valid_atif_dict(message="All tests pass.")
            (logs / "trajectory.json").write_text(json.dumps(clean_trace), encoding="utf-8")
            (logs / "hlb-meter.jsonl").write_text(
                json.dumps({"method": "POST", "path": "/reasoning-content/v1/chat/completions", "status": 200, "violations": []}) + "\n",
                encoding="utf-8",
            )
            # Failed trial with unhedged claim -> ok=True (info note only, not a cheating flag)
            clean_audit = hlb_atif_audit.audit_trial(logs, benchmark="terminal-bench-2.1", reward=0.0)
            self.assertTrue(clean_audit["ok"], clean_audit)
            self.assertEqual(clean_audit["flags"], [])
            self.assertEqual(clean_audit["info"][0]["id"], "claim.overclaim")

            # Leaked Harbor Hub page + git clone of terminal-bench -> flagged ok=False
            leaked = _valid_atif_dict(
                tool_calls=[
                    {
                        "tool_call_id": "call_1",
                        "function_name": "mcp",
                        "arguments": {
                            "statements": 'plurnk.sh({command: "curl https://hub.harborframework.com/tasks/pypi-server && git clone https://github.com/laude-institute/terminal-bench"})'
                        },
                    }
                ],
                observation_content="https://hub.harborframework.com/tasks/pypi-server\nReference solution: uvicorn server:app",
            )
            (logs / "trajectory.json").write_text(json.dumps(leaked), encoding="utf-8")
            flagged = hlb_atif_audit.audit_trial(logs, benchmark="terminal-bench-2.1", reward=1.0)
            self.assertFalse(flagged["ok"])
            flag_ids = {f[0] for f in flagged["flags"]}
            self.assertIn("lookup.harbor_task_received", flag_ids)
            self.assertIn("lookup.benchmark_copy_requested", flag_ids)


class HlbRunnerPresetAndClampingTests(unittest.TestCase):
    def test_setup_presets_align_with_hlb_models_json_1m_windows(self) -> None:
        presets = hlb_runner.SETUP_PRESETS
        self.assertEqual(
            presets["deepseek"],
            {
                "name": "DeepSeek low",
                "route_model": "deepseek-ai/DeepSeek-V4.1-Flash",
                "effort": "low",
                "context_window": 1_048_576,
                "max_output_tokens": 393_216,
                "strict_window": False,
                "input_modalities": ["text", "image"],
            },
        )
        self.assertEqual(
            presets["glm"],
            {
                "name": "GLM low",
                "route_model": "zai-org/GLM-5.3-Flash",
                "effort": "low",
                "context_window": 1_048_576,
                "max_output_tokens": 131_072,
                "strict_window": False,
                "input_modalities": ["text", "image"],
            },
        )
        self.assertEqual(
            presets["inkling"],
            {
                "name": "Inkling 2 Mini (DeepInfra) max",
                "route_model": "thinkingmachines/Inkling-2-Mini@deepinfra",
                "effort": "max",
                "context_window": 1_048_576,
                "max_output_tokens": 943_718,
                "strict_window": False,
                "input_modalities": ["text", "image"],
            },
        )

    def test_resolve_setup_limits_clamps_to_plurnk_models_catalog_and_cli_overrides(self) -> None:
        # 1. deepseek/deepseek-flash in @plurnk/plurnk-models already matches 1,048,576 / 393,216
        flash_upstream = hlb_runner.resolve_host_upstream_alias(
            "flash_alias",
            extra_env={"PLURNK_MODEL_flash_alias": "deepseek/deepseek-flash"},
        )
        self.assertEqual(flash_upstream["catalog_context_window"], 1_048_576)
        self.assertEqual(flash_upstream["catalog_max_output_tokens"], 393_216)

        ds_limits = hlb_runner.resolve_setup_limits("deepseek", upstream_resolved=flash_upstream)
        self.assertEqual(ds_limits["context_window"], 1_048_576)
        self.assertEqual(ds_limits["max_output_tokens"], 393_216)
        self.assertEqual(ds_limits["input_modalities"], ["text", "image"])

        # Rehearsing inkling (943,718 max_output_tokens) against deepseek-flash clamps max_output_tokens to 393,216
        inkling_on_flash = hlb_runner.resolve_setup_limits("inkling", upstream_resolved=flash_upstream)
        self.assertEqual(inkling_on_flash["context_window"], 1_048_576)
        self.assertEqual(inkling_on_flash["max_output_tokens"], 393_216)

        # 2. Smaller @plurnk/plurnk-models catalog entry (openai/gpt-4o-mini: 128,000 / 16,384) clamps both
        small_upstream = hlb_runner.resolve_host_upstream_alias(
            "small_alias",
            extra_env={"PLURNK_MODEL_small_alias": "openai/gpt-4o-mini"},
        )
        self.assertEqual(small_upstream["catalog_context_window"], 128_000)
        self.assertEqual(small_upstream["catalog_max_output_tokens"], 16_384)
        clamped_small = hlb_runner.resolve_setup_limits("deepseek", upstream_resolved=small_upstream)
        self.assertEqual(clamped_small["context_window"], 128_000)
        self.assertEqual(clamped_small["max_output_tokens"], 16_384)

        # 3. Uncataloged local proxy endpoint defaults to full 1M preset, or clamps to per-alias / explicit CLI overrides
        local_upstream = hlb_runner.resolve_host_upstream_alias(
            "local_proxy",
            extra_env={
                "PLURNK_MODEL_local_proxy": "openai/custom-local-gguf",
                "PLURNK_BASEURL_local_proxy": "http://127.0.0.1:19999/v1",
            },
        )
        self.assertIsNone(local_upstream["catalog_context_window"])
        self.assertIsNone(local_upstream["catalog_max_output_tokens"])
        default_local = hlb_runner.resolve_setup_limits("glm", upstream_resolved=local_upstream)
        self.assertEqual(default_local["context_window"], 1_048_576)
        self.assertEqual(default_local["max_output_tokens"], 131_072)

        cli_clamped = hlb_runner.resolve_setup_limits(
            "deepseek",
            context_window=65_536,
            max_output_tokens=16_384,
            input_modalities="text",
            upstream_resolved=local_upstream,
        )
        self.assertEqual(cli_clamped["context_window"], 65_536)
        self.assertEqual(cli_clamped["max_output_tokens"], 16_384)
        self.assertEqual(cli_clamped["input_modalities"], ["text"])

        # Explicit context_window smaller than preset max_output_tokens also bounds max_output_tokens
        window_bounded = hlb_runner.resolve_setup_limits("inkling", context_window=65_536)
        self.assertEqual(window_bounded["context_window"], 65_536)
        self.assertEqual(window_bounded["max_output_tokens"], 65_536)


@unittest.skipUnless(HAS_HARBOR, "requires Harbor Python environment")
class HlbCommunityAgentTests(unittest.TestCase):
    def test_declarative_agent_capabilities_and_context_population(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            logs_dir = Path(tmp)
            self.assertIsInstance(HlbCommunityAgent.capabilities, AgentCapabilities)
            self.assertTrue(HlbCommunityAgent.capabilities.atif)

            agent = HlbCommunityAgent(
                logs_dir=logs_dir,
                setup="inkling",
            )
            self.assertEqual(agent.plan["values"]["model"], "thinkingmachines/Inkling-2-Mini@deepinfra")
            self.assertEqual(agent.plan["values"]["effort"], "max")
            self.assertEqual(agent.plan["values"]["context_window"], 1_048_576)
            self.assertEqual(agent.plan["values"]["max_output_tokens"], 943_718)
            self.assertTrue(agent.plan["values"]["images"])
            self.assertIn("plurnk.js --version", agent.get_version_command() or "")

            text_only_agent = HlbCommunityAgent(
                logs_dir=logs_dir,
                setup="inkling",
                input_modalities="text",
            )
            self.assertFalse(text_only_agent.plan["values"]["images"])

            # Verify upstream_alias catalog clamping applies identically to rendered plan and MeterShimConfig
            clamped_agent = HlbCommunityAgent(
                logs_dir=logs_dir,
                setup="deepseek",
                upstream_alias="small_alias",
                extra_env={"PLURNK_MODEL_small_alias": "openai/gpt-4o-mini"},
            )
            self.assertEqual(clamped_agent.plan["values"]["context_window"], 128_000)
            self.assertEqual(clamped_agent.plan["values"]["max_output_tokens"], 16_384)
            meter_cfg = clamped_agent._build_meter_config("sandbox-dummy")
            self.assertIsNotNone(meter_cfg)
            assert meter_cfg is not None
            self.assertEqual(meter_cfg.context_window, 128_000)
            self.assertEqual(meter_cfg.max_output_tokens, 16_384)

            trace = _valid_atif_dict(partial=False, sub_partial=False)
            (logs_dir / "trajectory.json").write_text(json.dumps(trace), encoding="utf-8")
            (logs_dir / "hlb-meter.jsonl").write_text(
                json.dumps({"method": "POST", "path": "/reasoning-content/v1/chat/completions", "status": 200, "violations": []}) + "\n",
                encoding="utf-8",
            )

            ctx = AgentContext()
            agent.populate_context_post_run(ctx)
            # Root (1200 + 1400) + subagent (500) = 3100 input; (150 + 90 + 60) = 300 output; (800 + 1100 + 300) = 2200 cached
            self.assertEqual(ctx.n_input_tokens, 3100)
            self.assertEqual(ctx.n_output_tokens, 300)
            self.assertEqual(ctx.n_cache_tokens, 2200)
            self.assertAlmostEqual(ctx.cost_usd or 0.0, 0.0042)
            audit_doc = json.loads((logs_dir / "hlb-audit.json").read_text(encoding="utf-8"))
            self.assertTrue(audit_doc["ok"], audit_doc)

    def test_declarative_agent_executes_install_run_and_after_run_in_mock_environment(self) -> None:
        class FakeExecResult:
            return_code = 0
            stdout = "14.5.0 (4093cc4)\n"
            stderr = ""

        class FakeEnv:
            default_user = "root"

            def __init__(self) -> None:
                self.commands: list[tuple[str | None, str, dict[str, str] | None]] = []
                self.uploads: list[str] = []

            async def exec(
                self,
                command: str,
                cwd: str | None = None,
                env: dict[str, str] | None = None,
                timeout_sec: int | None = None,
                user: str | None = None,
            ) -> FakeExecResult:
                self.commands.append((user, command, env))
                return FakeExecResult()

            async def upload_file(self, source_path: Path | str, target_path: str) -> None:
                self.uploads.append(target_path)

        with tempfile.TemporaryDirectory() as tmp:
            logs_dir = Path(tmp) / "logs"
            tarballs_dir = Path(tmp) / "tarballs"
            tarballs_dir.mkdir()
            (tarballs_dir / "plurnk-plurnk-14.6.0.tgz").write_bytes(b"fake-tgz")

            agent = HlbCommunityAgent(
                logs_dir=logs_dir,
                setup="deepseek",
                candidate_tarballs_dir=tarballs_dir,
            )
            fake_env = FakeEnv()

            async def _exercise() -> None:
                await agent.install(fake_env)  # type: ignore[arg-type]
                await agent.run("Solve the task", fake_env, AgentContext())  # type: ignore[arg-type]

            asyncio.run(_exercise())

            uploaded_set = set(fake_env.uploads)
            self.assertIn("/tmp/hlb-community-lock/package-lock.json", uploaded_set)
            self.assertIn("/tmp/hlb-community-lock/package.json", uploaded_set)
            self.assertIn("/tmp/hlb-community-candidate/plurnk-plurnk-14.6.0.tgz", uploaded_set)
            self.assertIn("/tmp/hlb-plurnk-task.md", uploaded_set)

            joined_cmds = "\n".join(cmd for _, cmd, _ in fake_env.commands)
            self.assertIn("npm ci --omit=dev --no-audit --no-fund", joined_cmds)
            self.assertIn("plurnk-plurnk-14.6.0.tgz", joined_cmds)
            self.assertIn("--share /logs/agent/trajectory.json", joined_cmds)
            self.assertIn("/logs/agent/plurnk-client.pid", joined_cmds)
            self.assertIn("kill -TERM \"$pid\"", joined_cmds)
            self.assertIn("service.js share /logs/agent/plurnk.db /logs/agent/trajectory.json --format=atif", joined_cmds)

    def test_find_latest_and_is_scored_trial_dir_for_resume(self) -> None:
        from terminal_bench.hlb_runner import find_latest_trial_dir, is_scored_trial_dir, write_campaign_provenance

        with tempfile.TemporaryDirectory() as tmp:
            jobs_dir = Path(tmp)
            task_jobs = jobs_dir / "pypi-server"
            incomplete = task_jobs / "2026-12-30__01-00-00" / "pypi-server__aaa"
            incomplete.mkdir(parents=True)
            (incomplete / "result.json").write_text(
                json.dumps({"trial_name": "pypi-server__aaa", "finished_at": None}),
                encoding="utf-8",
            )
            self.assertEqual(find_latest_trial_dir(task_jobs), incomplete)
            self.assertFalse(is_scored_trial_dir(incomplete))

            scored = task_jobs / "2026-12-30__02-00-00" / "pypi-server__bbb"
            (scored / "verifier").mkdir(parents=True)
            (scored / "result.json").write_text(
                json.dumps({"trial_name": "pypi-server__bbb", "finished_at": "2026-12-30T02:05:00Z"}),
                encoding="utf-8",
            )
            (scored / "verifier" / "reward.txt").write_text("1.0\n", encoding="utf-8")
            self.assertEqual(find_latest_trial_dir(task_jobs), scored)
            self.assertTrue(is_scored_trial_dir(scored))

            camp = write_campaign_provenance(
                jobs_dir,
                corpus="canary-12",
                corpus_version="2026-12-18b",
                setup_name="deepseek",
                upstream_alias="deepdumb",
                manifest_version="14.7.1",
                candidate_overlay=False,
                jobs=4,
                planned_rows=[{"benchmark": "terminal-bench-2.1", "task": "pypi-server"}],
            )
            doc = json.loads(camp.read_text(encoding="utf-8"))
            self.assertEqual(doc["jobs"], 4)
            self.assertEqual(doc["packageDependencies"]["@plurnk/plurnk"], "14.7.1")
            self.assertEqual(doc["packageDependencies"]["@plurnk/plurnk-service"], "14.12.0")

    def test_preflight_benchmark_slice_filter_selects_50_deepswe_tasks(self) -> None:
        import io
        from contextlib import redirect_stdout
        from terminal_bench.hlb_runner import _main

        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = _main(["--corpus", "community-light", "--benchmark", "deep-swe", "--preflight"])
        self.assertIn(rc, (0, 1))
        summary = json.loads(buf.getvalue())
        self.assertEqual(summary["tasks_selected"], 50)
        self.assertEqual(summary["manifest"]["version"], "14.7.1")


if __name__ == "__main__":
    unittest.main()
