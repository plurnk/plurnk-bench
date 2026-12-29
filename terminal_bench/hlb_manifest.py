"""{§hf-lite-preflight} Deterministic HF Leaderboard Lite community manifest validator, renderer, and candidate bundler.

Implements the exact declarative manifest contract (`SCHEMA = 1`) used by HF Leaderboard's
trusted community runner (`hlb/community.py` + `hlb/conformity.py`):
- Offline `check_schema(manifest, folder)` validating required/optional keys, SPDX license,
  logo bounds, pinned npm/pypi/release locks (including Node >= 18 `node`/`node_sha256`/
  `node_musl_sha256`), key-env & forbidden-token isolation, no `| tee` exec-buffer hazard,
  and sentinel-rendered `settings` path checks (`SENTINEL`, `reply_room = 30864`, `$if: images`,
  `$if: strict_window`).
- `conformity_problems(bundled)` checking plan shape invariance across public models under
  `CANONICAL_LIMITS` (including router-decorated model IDs with `:provider` and `@provider`).
- `render(...)` & `files_script(...)` turning the declarative manifest into the container
  install, config-file, env, run, and `after_run` plan without contributor Python in the loop,
  plus optional local candidate tarball overlay for pre-release rehearsal (Gate 1 & Gate 2).
"""

from __future__ import annotations

import argparse
import base64
from dataclasses import dataclass
import json
from pathlib import Path
import re
import shlex
import sys
from typing import Any

MANIFEST = "manifest.json"
SCHEMA = 1

METER_URL = "http://127.0.0.1:8787"
SANDBOX_KEY_ENV = "HLB_SANDBOX_KEY"
KEY = f"${{{SANDBOX_KEY_ENV}}}"
KEY_SLOT = "HLB_COMMUNITY_KEY_SLOT"
INSTALL_ROOT = "/opt/hlb/community"
LOGS = "/logs/agent"
DEFAULT_NODE = "v22.23.3"
DEFAULT_NODE_SHA256 = "1084aa36196bba4c3a5e69a1ee388a6e4ff729dad09445fbcd434b28fe3c24af"
DEFAULT_NODE_MUSL_SHA256 = "633f49a4f388c5f9564d56d9c0f5ffa394346d92ca0076fe21cf776ece1988bc"
NODE_DIR = "node"
LOCK_UPLOAD = "/tmp/hlb-community-lock"
CANDIDATE_TARBALL_UPLOAD = "/tmp/hlb-community-candidate"


def wires_for_meter(meter_url: str = METER_URL) -> dict[str, str]:
    base = meter_url.rstrip("/")
    return {
        "openai-chat": f"{base}/v1",
        "openai-chat-reasoning-content": f"{base}/reasoning-content/v1",
        "openai-chat-one-finish": f"{base}/one-finish/v1",
        "anthropic-messages": f"{base}/anthropic",
        "gemini": f"{base}/gemini",
    }


WIRES = wires_for_meter(METER_URL)

TRAJECTORIES = {
    "atif": "trajectory.json",
    "reasonix": "reasonix-trajectory.jsonl",
    "prime-agent": "prime-agent/sessions",
    "vtcode-events": "vtcode-events.jsonl",
    "marionette-events": "marionette-events.jsonl",
    "kilo-events": "kilo-events.jsonl",
    "maki-events": "maki-events.jsonl",
    "domyn-conversations": "domyn-state/conversations.db",
    "a0lite-chat": "a0lite-chats",
    "hermes-sessions": "hermes-sessions.jsonl",
    "dcode-threads": "dcode-threads.jsonl",
    "gemini-cli-chats": "gemini-cli-home",
    "mobius-checkpoints": "mobius-state/checkpoints.sqlite3",
    "codeaf-events": "codeaf-events.jsonl",
    "swival-trace": "swival-traces",
}

SYSTEM_PACKAGES = frozenset({"curl", "coreutils", "tar", "unzip", "git", "bash", "procps", "ripgrep"})
TOOLS = frozenset({"uv"})
FORMATS = ("json", "toml", "yaml", "env", "text")
LICENSES = frozenset({
    "MIT", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC", "MPL-2.0",
    "GPL-2.0-only", "GPL-2.0-or-later", "GPL-3.0-only", "GPL-3.0-or-later",
    "LGPL-3.0-only", "LGPL-3.0-or-later", "AGPL-3.0-only", "AGPL-3.0-or-later",
    "Unlicense", "0BSD", "EPL-2.0", "Zlib",
})
FORBIDDEN_NAMES = (
    "HF_TOKEN",
    "HUGGING_FACE_HUB_TOKEN",
    "HUGGINGFACEHUB_API_TOKEN",
    "HF_INFERENCE_TOKEN",
    "HF_API_TOKEN",
    "HLB_DEPLOY_TOKEN",
)
# Known built-in board harness IDs that community submissions must not collide with.
RESERVED_BOARD_HARNESSES = frozenset({
    "antigravity-cli", "bionic", "claude-code", "claude-code-bare", "cline",
    "codex", "codex-apply-patch", "copilot-cli", "crush", "deepseek-harness",
    "freehand", "fx", "goose", "grok-build", "hermes", "kimi-code", "mcode",
    "mini-swe-agent", "oh-my-pi", "openclaw", "openclaw-reasoning", "opencode",
    "openhands", "pi", "prime-agent", "qwen-code", "reasonix", "rlm", "vibe", "zcode",
})

_ID = re.compile(r"^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$")
_VERSION = re.compile(r"^v?\d+(\.\d+){1,3}([-+][0-9A-Za-z.-]+)?$")
_NODE_VERSION = re.compile(r"^v?(?P<major>\d+)\.\d+\.\d+$")
_ENV_NAME = re.compile(r"^[A-Z][A-Z0-9_]{1,63}$")
_FILE_PATH = re.compile(r"^(\$HOME|/tmp|<logs>|<install>)(/[A-Za-z0-9._@+-]+)+$")
_PLACEHOLDER = re.compile(r"<([a-z_]+)>")
_SHA256 = re.compile(r"^[0-9a-f]{64}$")

REQUIRED = (
    "schema", "id", "display", "vendor", "homepage", "license", "logo",
    "version", "install", "version_command", "wire_api", "key_env",
    "run", "trajectory", "settings", "board",
)
OPTIONAL = ("files", "env", "effort_map", "after_run", "notes")
SETTINGS = (
    "context_window", "output_limit", "input_modalities", "compaction",
    "effort", "sampling", "disabled", "tools", "instructions",
    "permissions", "loop",
)
BOARD = ("command", "wire_api", "deviations")

RUN_ONLY = ("task",)
SCALARS = (
    "model", "effort", "base_url", "key_env", "logs", "install",
    "version", "task_file", "context_window", "max_output_tokens", "reply_room",
)
TYPED = ("context_window", "max_output_tokens", "reply_room", "input_modalities", "images")
CONDITIONS = ("images", "strict_window")

SENTINEL = {
    "context_window": 123_457,
    "max_output_tokens": 76_543,
    "strict_window": False,
    "input_modalities": ["text", "image"],
}
SENTINEL_EFFORT = "effortsentinel"
SENTINEL_MODEL = "org/Model-1.0:prov"

CANONICAL_LIMITS = {
    "context_window": 262_144,
    "max_output_tokens": 32_768,
    "strict_window": False,
    "input_modalities": ["text"],
}

# Representative public routes across community-light and the public board (including :provider and @provider).
PUBLIC_CONFORMITY_ROUTES: tuple[tuple[str, str, str], ...] = (
    ("zai-org/GLM-5.3-Flash", "zai-org/GLM-5.3-Flash:zai-org", "low"),
    ("deepseek-ai/DeepSeek-V4.1-Flash", "deepseek-ai/DeepSeek-V4.1-Flash:novita", "low"),
    ("thinkingmachines/Inkling-2-Mini@deepinfra", "thinkingmachines/Inkling-2-Mini:deepinfra", "max"),
    ("Qwen/Qwen4-35B-A3B-FP8", "Qwen/Qwen4-35B-A3B-FP8", "high"),
    ("moonshotai/Kimi-K2.5", "moonshotai/Kimi-K2.5:together", "medium"),
)


@dataclass(frozen=True)
class Problem:
    level: str  # "error" | "note"
    message: str


def default_manifest_folder() -> Path:
    return Path(__file__).resolve().parent / "community" / "plurnk"


def load(folder: Path) -> dict[str, Any]:
    data = json.loads((Path(folder) / MANIFEST).read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError(f"{folder}/{MANIFEST} is not a mapping")
    return data


def lock_files(manifest: dict[str, Any]) -> list[str]:
    inst = manifest["install"]
    if "npm" in inst:
        return [inst["npm"]["lock"], "package.json"]
    if "pypi" in inst:
        return [inst["pypi"]["lock"]]
    return []


def bundle(folder: Path) -> dict[str, Any]:
    folder_path = Path(folder)
    manifest = load(folder_path)
    return {
        "manifest": manifest,
        "locks": {
            name: (folder_path / name).read_text(encoding="utf-8")
            for name in lock_files(manifest)
        },
    }


def install_dir(manifest: dict[str, Any]) -> str:
    return f"{INSTALL_ROOT}/{manifest['id']}"


def task_file(manifest: dict[str, Any]) -> str:
    return f"/tmp/hlb-{manifest['id']}-task.md"


def release_url(manifest: dict[str, Any]) -> str:
    return manifest["install"]["release"]["url"].replace(
        "<version>", str(manifest["version"]).removeprefix("v")
    )


def reply_room(limits: dict[str, Any]) -> int:
    return min(int(limits["max_output_tokens"]), int(limits["context_window"]) // 4)


def _values(
    manifest: dict[str, Any],
    model_id: str,
    effort: str,
    limits: dict[str, Any],
    install: str | None,
    logs: str | None,
    meter_url: str = METER_URL,
) -> dict[str, Any]:
    native = (manifest.get("effort_map") or {}).get(effort, effort)
    wires = wires_for_meter(meter_url)
    return {
        "model": model_id,
        "effort": native,
        "base_url": wires[manifest["wire_api"]],
        "key_env": manifest["key_env"],
        "logs": logs or LOGS,
        "install": install or install_dir(manifest),
        "version": str(manifest["version"]).removeprefix("v"),
        "task_file": task_file(manifest),
        "context_window": int(limits["context_window"]),
        "max_output_tokens": int(limits["max_output_tokens"]),
        "reply_room": reply_room(limits),
        "input_modalities": list(limits["input_modalities"]),
        "images": "image" in limits["input_modalities"],
        "strict_window": bool(limits.get("strict_window")),
    }


def _text(text: str, values: dict[str, Any], keep: tuple[str, ...] = ()) -> str:
    def sub(match: re.Match[str]) -> str:
        name = match.group(1)
        if name in keep:
            return match.group(0)
        if name not in SCALARS:
            raise ValueError(f"unknown placeholder <{name}>")
        return str(values[name])

    return _PLACEHOLDER.sub(sub, text).replace(KEY, KEY_SLOT)


_OMIT = object()


def _content(node: Any, values: dict[str, Any]) -> Any:
    if isinstance(node, dict):
        if "$if" in node:
            return _content(node["then"], values) if values[node["$if"]] else _OMIT
        out: dict[str, Any] = {}
        for k, v in node.items():
            rendered = _content(v, values)
            if rendered is not _OMIT:
                out[_text(str(k), values)] = rendered
        return out
    if isinstance(node, list):
        return [x for x in (_content(v, values) for v in node) if x is not _OMIT]
    if isinstance(node, str):
        whole = _PLACEHOLDER.fullmatch(node)
        if whole and whole.group(1) in TYPED:
            return values[whole.group(1)]
        return _text(node, values)
    return node


def _download(url: str, out: str, sha256: str) -> str:
    return (
        f"for wait in 0 10 30; do sleep $wait; "
        f"curl -fsSL --retry 2 --connect-timeout 20 --max-time 600 -o {out} {shlex.quote(url)} && break; "
        f"done && echo '{sha256}  {out}' | sha256sum -c - || {{ rm -f {out}; exit 1; }}"
    )


def _npm_node(npm: dict[str, Any]) -> tuple[str, str, str | None]:
    if "node" not in npm:
        return DEFAULT_NODE, DEFAULT_NODE_SHA256, DEFAULT_NODE_MUSL_SHA256
    musl = str(s) if (s := npm.get("node_musl_sha256")) else None
    return f"v{str(npm['node']).removeprefix('v')}", str(npm["node_sha256"]), musl


def install_script(
    manifest: dict[str, Any],
    values: dict[str, Any],
    *,
    node_dist_base_url: str = "https://nodejs.org/dist",
    candidate_tarballs: list[str] | None = None,
) -> str:
    inst, root = manifest["install"], values["install"]
    dist_base = node_dist_base_url.rstrip("/")
    steps = ["set -euo pipefail", f"cd {root}"]
    if "uv" in (inst.get("tools") or []) or "pypi" in inst:
        steps.append(
            'curl -LsSf https://astral.sh/uv/install.sh | sh && '
            'if [ -f "$HOME/.local/bin/env" ]; then source "$HOME/.local/bin/env"; fi'
        )
        steps.append(
            "export UV_NO_CONFIG=1 UV_DEFAULT_INDEX=https://pypi.org/simple "
            "UV_INDEX_URL=https://pypi.org/simple PIP_INDEX_URL=https://pypi.org/simple"
        )
    if "release" in inst:
        rel = inst["release"]
        steps.append(_download(release_url(manifest), f"{root}/artifact", rel["sha256"]))
        members = (
            ""
            if rel.get("unpack", "all") == "all"
            else " " + " ".join(shlex.quote(m) for m in rel["unpack"])
        )
        if rel.get("format", "tar.gz") == "binary":
            binary = shlex.quote(rel["binary"])
            steps.append(f"mv {root}/artifact {root}/{binary} && chmod +x {root}/{binary}")
        elif rel.get("format", "tar.gz") == "zip":
            steps.append(f"unzip -q -o {root}/artifact{members} -d {root} && rm {root}/artifact")
        else:
            steps.append(f"tar -xzf {root}/artifact -C {root}{members} && rm {root}/artifact")
    elif "npm" in inst:
        node = f"{root}/{NODE_DIR}"
        node_ver, node_sha, musl_sha = _npm_node(inst["npm"])
        glibc = _download(
            f"{dist_base}/{node_ver}/node-{node_ver}-linux-x64.tar.gz",
            f"{root}/node.tar.gz",
            node_sha,
        )
        if musl_sha:
            musl = _download(
                f"{dist_base}/{node_ver}/node-{node_ver}-linux-x64-musl.tar.gz",
                f"{root}/node.tar.gz",
                musl_sha,
            )
            steps.append(
                f"if [ -f /etc/alpine-release ] || {{ ldd --version 2>&1 || true; }} | grep -qi musl; then "
                f"build=node-{node_ver}-linux-x64-musl; {musl}; "
                f"else build=node-{node_ver}-linux-x64; {glibc}; fi"
            )
        else:
            steps.append(f"build=node-{node_ver}-linux-x64 && {glibc}")
        steps.append(
            f'tmp=$(mktemp -d) && tar -xzf {root}/node.tar.gz -C "$tmp" && rm {root}/node.tar.gz && '
            f'rm -rf {node} && mv "$tmp/$build" {node} && rm -rf "$tmp"'
        )
        steps.append(
            f"export PATH={node}/bin:$PATH && "
            f"cp {LOCK_UPLOAD}/package-lock.json {root}/package-lock.json && "
            f"cp {LOCK_UPLOAD}/package.json {root}/package.json && "
            "npm ci --omit=dev --no-audit --no-fund"
        )
        if candidate_tarballs:
            quoted_tarballs = " ".join(shlex.quote(t) for t in candidate_tarballs)
            steps.append(
                f"export PATH={node}/bin:$PATH && "
                f"npm install --no-save --omit=dev --ignore-scripts --no-audit --no-fund {quoted_tarballs}"
            )
    elif "pypi" in inst:
        py = inst["pypi"]
        py_ver = shlex.quote(str(py["python"]))
        steps.append(
            f"uv python install {py_ver} && uv venv {root}/venv --python {py_ver} --clear && "
            f"VIRTUAL_ENV={root}/venv uv pip sync --require-hashes {LOCK_UPLOAD}/requirements.txt"
        )
    steps += [_text(c, values) for c in inst.get("setup") or []]
    steps.append(_text(manifest["version_command"], values))
    return "\n".join(steps)


def render(
    manifest: dict[str, Any],
    model_id: str,
    effort: str,
    limits: dict[str, Any],
    locks: dict[str, str] | None = None,
    install: str | None = None,
    logs: str | None = None,
    *,
    meter_url: str = METER_URL,
    node_dist_base_url: str = "https://nodejs.org/dist",
    candidate_tarballs: list[str] | None = None,
) -> dict[str, Any]:
    values = _values(manifest, model_id, effort, limits, install, logs, meter_url=meter_url)
    files = {
        _text(f["path"], values): {
            "format": f["format"],
            "content": _content(f["content"], values),
        }
        for f in manifest.get("files") or []
    }
    env = {manifest["key_env"]: KEY}
    env.update({k: _text(str(v), values) for k, v in (manifest.get("env") or {}).items()})
    return {
        "id": manifest["id"],
        "version": values["version"],
        "install_dir": values["install"],
        "task_file": values["task_file"],
        "root_setup": f"mkdir -p {values['install']} {values['logs']}",
        "install": install_script(
            manifest,
            values,
            node_dist_base_url=node_dist_base_url,
            candidate_tarballs=candidate_tarballs,
        ),
        "version_command": _text(manifest["version_command"], values),
        "locks": dict(locks or {}),
        "key_env": manifest["key_env"],
        "system_packages": list(manifest["install"].get("system_packages") or []),
        "files": files,
        "env": env,
        "run": _text(manifest["run"], values, keep=RUN_ONLY),
        "after_run": [_text(c, values) for c in manifest.get("after_run") or []],
        "trajectory": manifest["trajectory"],
        "values": {
            k: values[k]
            for k in (
                "model",
                "effort",
                "context_window",
                "max_output_tokens",
                "input_modalities",
                "images",
                "reply_room",
            )
        },
    }


def toml_text(table: dict[str, Any]) -> str:
    def value(v: Any) -> str:
        if isinstance(v, dict):
            return "{ " + ", ".join(f"{json.dumps(k)} = {value(x)}" for k, x in v.items()) + " }"
        if isinstance(v, list):
            return "[" + ", ".join(value(x) for x in v) + "]"
        return ("true" if v else "false") if isinstance(v, bool) else json.dumps(v)

    def tables(v: Any) -> list[dict[str, Any]]:
        if isinstance(v, dict):
            return [v]
        if isinstance(v, list) and v and all(isinstance(x, dict) for x in v):
            return v
        return []

    def key(k: str) -> str:
        return k if re.fullmatch(r"[A-Za-z0-9_-]+", k) else json.dumps(k)

    lines = [f"{key(k)} = {value(v)}" for k, v in table.items() if not tables(v)]
    for k, v in table.items():
        for section in tables(v):
            lines += [
                "",
                f"[{key(k)}]" if isinstance(v, dict) else f"[[{key(k)}]]",
                *(f"{key(kk)} = {value(vv)}" for kk, vv in section.items()),
            ]
    return "\n".join(lines) + "\n"


def serialize(file: dict[str, Any]) -> str:
    fmt, content = file["format"], file["content"]
    if fmt == "json":
        return json.dumps(content, indent=1) + "\n"
    if fmt == "toml":
        return toml_text(content)
    if fmt == "yaml":
        import yaml  # Optional unless YAML files are declared in manifest["files"]

        return yaml.safe_dump(content, sort_keys=False)
    if fmt == "env":
        return "".join(f"{k}={v}\n" for k, v in content.items())
    return str(content)


def files_script(plan: dict[str, Any]) -> str:
    steps = ["set -euo pipefail", "umask 077"]
    for path, file in plan["files"].items():
        text = serialize(file)
        data = base64.b64encode(text.encode("utf-8")).decode("ascii")
        steps.append(f'mkdir -p "$(dirname "{path}")"')
        if KEY_SLOT in text:
            steps.append(
                f"t=$(printf '%s' {data} | base64 -d; printf x); t=${{t%x}}; "
                f'printf \'%s\' "${{t//{KEY_SLOT}/"${plan["key_env"]}"}}" > "{path}"'
            )
        else:
            steps.append(f'printf \'%s\' {data} | base64 -d > "{path}" && chmod 644 "{path}"')
    return "\n".join(steps)


def _shape(value: Any, model_id: str) -> Any:
    if isinstance(value, dict):
        return {
            k.replace(model_id, "<model>"): _shape(v, model_id)
            for k, v in sorted(value.items())
        }
    return None if value is None else type(value).__name__


def conformity_problems(
    bundled: dict[str, Any],
    routes: tuple[tuple[str, str, str], ...] = PUBLIC_CONFORMITY_ROUTES,
) -> list[str]:
    shapes: dict[str, Any] = {}
    for model, route, effort in routes:
        plan = render(
            bundled["manifest"],
            route,
            effort,
            CANONICAL_LIMITS,
            bundled.get("locks"),
        )
        shapes[model] = _shape({k: v for k, v in plan.items() if k != "run"}, route)
    first_model = next(iter(shapes), None)
    if first_model is None:
        return []
    first_shape = shapes[first_model]
    return [
        f"conformity: the plan on {m} differs from the plan on {first_model}"
        for m, s in shapes.items()
        if s != first_shape
    ]


def _strings(node: Any) -> list[str]:
    if isinstance(node, dict):
        return [s for k, v in node.items() for s in (*_strings(k), *_strings(v))]
    if isinstance(node, list):
        return [s for v in node for s in _strings(v)]
    return [node] if isinstance(node, str) else []


def _resolve(plan: dict[str, Any], path: list[Any]) -> Any:
    node: Any = plan
    for key in path:
        node = node[key]
    return node


def output_limit_fact(manifest: dict[str, Any]) -> str:
    room = reply_room(SENTINEL)
    try:
        found = _resolve(
            render(manifest, SENTINEL_MODEL, SENTINEL_EFFORT, SENTINEL),
            manifest["settings"]["output_limit"]["path"],
        )
    except (KeyError, IndexError, TypeError, ValueError):
        return "max_output_tokens"
    if isinstance(found, str):
        given = (
            re.search(rf"(?<!\d){room}(?!\d)", found) is not None
            and re.search(rf"(?<!\d){SENTINEL['max_output_tokens']}(?!\d)", found) is None
        )
    else:
        given = type(found) is int and found == room
    return "reply_room" if given else "max_output_tokens"


def _check_npm_lock(npm: dict[str, Any], version: str, folder: Path) -> list[str]:
    errors: list[str] = []
    if "node" in npm:
        m = _NODE_VERSION.match(npm["node"]) if isinstance(npm["node"], str) else None
        if not m or int(m.group("major")) < 18:
            errors.append(
                "install.npm.node: an exact released Node.js >= 18 version such as 24.24.0 (no ranges or tags)"
            )
        if not _SHA256.match(str(npm.get("node_sha256", ""))):
            errors.append(
                "install.npm.node_sha256: sha256 of node-v<node>-linux-x64.tar.gz from nodejs.org SHASUMS256.txt, 64 lower-case hex digits"
            )
        if "node_musl_sha256" in npm and not _SHA256.match(str(npm.get("node_musl_sha256", ""))):
            errors.append(
                "install.npm.node_musl_sha256: sha256 of node-v<node>-linux-x64-musl.tar.gz from nodejs.org SHASUMS256.txt, 64 lower-case hex digits"
            )
    elif "node_sha256" in npm or "node_musl_sha256" in npm:
        errors.append("install.npm.node: required when node_sha256 or node_musl_sha256 is set")

    lock_name = str(npm.get("lock", "package-lock.json"))
    path = folder / lock_name
    if not path.is_file():
        return [
            *errors,
            f"install.npm.lock: {lock_name} (npm's package-lock.json, lockfileVersion 3) must sit next to the manifest",
        ]
    pkg_json_path = folder / "package.json"
    if not pkg_json_path.is_file():
        errors.append("install.npm: package.json must sit next to the manifest")
    try:
        lock = json.loads(path.read_text(encoding="utf-8"))
    except ValueError:
        return [*errors, f"install.npm.lock: {lock_name} is not JSON"]
    if lock.get("lockfileVersion", 0) < 2:
        errors.append(f"install.npm.lock: {lock_name} needs lockfileVersion 2 or 3")
    packages = lock.get("packages") or {}
    pinned = (packages.get("") or {}).get("dependencies", {}).get(npm.get("package"))
    if pinned != version:
        errors.append(
            f"install.npm.lock: the lock must depend on {npm.get('package')} exactly at {version} (found {pinned!r})"
        )
    for name, entry in packages.items():
        if name and not entry.get("link") and not (entry.get("version") and entry.get("integrity")):
            errors.append(f"install.npm.lock: {name} has no exact version and integrity hash")
    return errors


def _check_pypi_lock(pypi: dict[str, Any], version: str, folder: Path) -> list[str]:
    lock_name = str(pypi.get("lock", "requirements.txt"))
    path = folder / lock_name
    if not path.is_file():
        return [
            f"install.pypi.lock: {lock_name} (uv pip compile --generate-hashes output) must sit next to the manifest"
        ]
    errors: list[str] = []
    text = path.read_text(encoding="utf-8").replace("\\\n", " ")
    reqs = [line.split("#")[0].strip() for line in text.splitlines() if line.split("#")[0].strip()]
    names: dict[str, str] = {}
    for req in reqs:
        m = re.match(r"^([A-Za-z0-9._-]+)(\[[^\]]*\])?==([^\s;]+)", req)
        if not m or "--hash=sha256:" not in req:
            errors.append(f"install.pypi.lock: {req.split()[0]} is not pinned with == and a --hash")
            continue
        names[m.group(1).lower().replace("_", "-")] = m.group(3)
    if names.get(str(pypi.get("package", "")).lower().replace("_", "-")) != version:
        errors.append(f"install.pypi.lock: the lock must pin {pypi.get('package')}=={version}")
    if not pypi.get("python"):
        errors.append("install.pypi.python: the Python version its venv runs on, e.g. 3.12")
    return errors


def _check_install(manifest: dict[str, Any], folder: Path) -> list[str]:
    inst = manifest["install"]
    if not isinstance(inst, dict):
        return ["install: a mapping with exactly one of release, npm, pypi"]
    errors: list[str] = []
    kinds = [k for k in ("release", "npm", "pypi") if k in inst]
    if len(kinds) != 1:
        return ["install: exactly one of release, npm, pypi"]
    for key in inst:
        if key not in ("release", "npm", "pypi", "system_packages", "tools", "setup"):
            errors.append(f"install.{key}: unknown field")
    if bad := sorted(set(inst.get("system_packages") or []) - SYSTEM_PACKAGES):
        errors.append(
            f"install.system_packages: {', '.join(bad)} is not a system package the sandbox installs "
            f"(allowed: {', '.join(sorted(SYSTEM_PACKAGES))})"
        )
    if bad := sorted(set(inst.get("tools") or []) - TOOLS):
        errors.append(
            f"install.tools: {', '.join(bad)} is not a tool the install provides "
            f"(allowed: {', '.join(sorted(TOOLS))})"
        )
    allowed = {
        "release": {"url", "sha256", "unpack", "format", "binary"},
        "npm": {"package", "lock", "node", "node_sha256", "node_musl_sha256"},
        "pypi": {"package", "python", "lock"},
    }[kinds[0]]
    if not isinstance(inst[kinds[0]], dict):
        return [*errors, f"install.{kinds[0]}: a mapping"]
    errors += [
        f"install.{kinds[0]}.{k}: unknown field (allowed: {', '.join(sorted(allowed))})"
        for k in inst[kinds[0]]
        if k not in allowed
    ]
    version = str(manifest["version"]).removeprefix("v")
    if "release" in inst:
        rel = inst["release"]
        if not str(rel.get("url", "")).startswith("https://"):
            errors.append("install.release.url: an https:// URL")
        elif "<version>" not in rel["url"] and version not in rel["url"]:
            errors.append("install.release.url: must contain the version (or <version>)")
        if not _SHA256.match(str(rel.get("sha256", ""))):
            errors.append("install.release.sha256: the artifact's sha256, 64 lower-case hex digits")
        if rel.get("format", "tar.gz") not in ("tar.gz", "zip", "binary"):
            errors.append("install.release.format: tar.gz, zip or binary")
        if rel.get("format") == "binary" and not rel.get("binary"):
            errors.append("install.release.binary: the file name for a single-binary download")
    elif "npm" in inst:
        errors += _check_npm_lock(inst["npm"], version, folder)
    else:
        errors += _check_pypi_lock(inst["pypi"], version, folder)
    return errors


def _check_texts(manifest: dict[str, Any]) -> list[str]:
    errors: list[str] = []
    run = str(manifest["run"])
    commands = {"run": run, "version_command": str(manifest["version_command"])}
    commands.update({f"after_run[{i}]": str(c) for i, c in enumerate(manifest.get("after_run") or [])})
    if isinstance(manifest["install"], dict):
        commands.update(
            {f"install.setup[{i}]": str(c) for i, c in enumerate(manifest["install"].get("setup") or [])}
        )
    for where, text in commands.items():
        if KEY in text or SANDBOX_KEY_ENV in text:
            errors.append(
                f"{where}: names the key; the key only reaches the harness through key_env or a config file"
            )
        if re.search(r"\|\s*(stdbuf -oL\s+)?tee\b", text):
            errors.append(
                f"{where}: no `| tee`; write the harness's output to a file in <logs> "
                "(its stream would fill the sandbox's exec capture)"
            )
        for m in _PLACEHOLDER.finditer(text):
            if m.group(1) not in SCALARS + (RUN_ONLY if where == "run" else ()):
                errors.append(f"{where}: unknown placeholder <{m.group(1)}>")
    for text in (*commands.values(), *_strings(manifest.get("files")), *_strings(manifest.get("env"))):
        for name in FORBIDDEN_NAMES:
            if name in text:
                errors.append(f"{name} appears in the manifest; a harness never sees the board's credentials")
    if "<task>" not in run and "<task_file>" not in run:
        errors.append("run: needs <task> (the instruction, shell-quoted) or <task_file> (a file holding it)")
    reach = run + json.dumps(manifest.get("files") or []) + json.dumps(manifest.get("env") or {})
    if "<model>" not in reach:
        errors.append("run/files: the harness must get the route model (<model>) through its own option")
    if "<effort>" not in reach:
        errors.append("run/files: the harness must get the run's reasoning effort (<effort>) through its own option")
    if "<base_url>" not in reach:
        errors.append("run/files: the harness must reach the model at <base_url> (the meter)")
    return sorted(set(errors), key=errors.index)


def _conditions(node: Any) -> list[dict[str, Any]]:
    if isinstance(node, dict):
        return ([node] if "$if" in node else []) + [c for v in node.values() for c in _conditions(v)]
    if isinstance(node, list):
        return [c for v in node for c in _conditions(v)]
    return []


def _check_files(manifest: dict[str, Any]) -> list[str]:
    errors: list[str] = []
    files = manifest.get("files") or []
    if not isinstance(files, list):
        return ["files: a list of {path, format, content}"]
    for i, f in enumerate(files):
        if not isinstance(f, dict) or set(f) != {"path", "format", "content"}:
            errors.append(f"files[{i}]: exactly path, format and content")
            continue
        if not _FILE_PATH.match(str(f["path"])) or "/.." in str(f["path"]) or "/./" in str(f["path"]):
            errors.append(f"files[{i}].path: under $HOME/, /tmp/, <logs>/ or <install>/, plain names only")
        if f["format"] not in FORMATS:
            errors.append(f"files[{i}].format: one of {', '.join(FORMATS)}")
        elif f["format"] in ("json", "toml", "yaml", "env") and not isinstance(f["content"], dict):
            errors.append(f"files[{i}].content: a mapping for {f['format']}")
        elif f["format"] == "text" and not isinstance(f["content"], str):
            errors.append(f"files[{i}].content: a string for text")
        for node in _conditions(f["content"]):
            if node.get("$if") not in CONDITIONS or set(node) != {"$if", "then"}:
                errors.append(f"files[{i}]: a condition is {{$if: {' | '.join(CONDITIONS)}, then: value}}")
    return errors


def _check_settings(manifest: dict[str, Any]) -> list[str]:
    s = manifest["settings"]
    if not isinstance(s, dict):
        return ["settings: the settings record, a mapping"]
    errors = [f"settings.{k}: required (docs/adding-a-harness.md, Settings)" for k in SETTINGS if k not in s]
    for key in SETTINGS:
        entry = s.get(key)
        if key == "disabled":
            if not isinstance(entry, list) or not all(
                isinstance(d, dict) and d.get("feature") and d.get("why") for d in entry
            ):
                errors.append(
                    "settings.disabled: a list of {feature, why, path, value} (an empty list when nothing is switched off)"
                )
        elif isinstance(entry, dict) and not entry.get("source"):
            errors.append(
                f"settings.{key}.source: where this is documented or measured (a file and line, a doc URL, a probe)"
            )
    if errors:
        return errors
    try:
        plan = render(manifest, SENTINEL_MODEL, SENTINEL_EFFORT, SENTINEL)
    except (KeyError, TypeError, ValueError):
        return []
    text = json.dumps({k: v for k, v in plan.items() if k != "values"})
    for key, fact, sentinels in (
        ("context_window", "context_window", (SENTINEL["context_window"],)),
        ("output_limit", "max_output_tokens", (SENTINEL["max_output_tokens"], reply_room(SENTINEL))),
    ):
        entry, sentinel = s[key], sentinels[0]
        if entry.get("given"):
            try:
                found = _resolve(plan, entry["path"])
            except (KeyError, IndexError, TypeError):
                found = None
            if found not in sentinels and not (
                isinstance(found, str) and any(str(v) in found for v in sentinels)
            ):
                errors.append(
                    f"settings.{key}: path {entry.get('path')} does not lead to the model's {fact} (the check's sentinel {sentinel})"
                )
        elif any(str(v) in text for v in sentinels):
            errors.append(f"settings.{key}: given: false, but the harness gets the model's {fact}")
    for d in s["disabled"]:
        if d.get("path"):
            try:
                found = _resolve(plan, d["path"])
            except (KeyError, IndexError, TypeError):
                found = None
            if not (
                found == d.get("value")
                or (isinstance(found, str) and isinstance(d.get("value"), str) and d["value"] in found)
            ):
                errors.append(
                    f"settings.disabled {d['feature']!r}: path {d['path']} does not hold {d.get('value')!r}"
                )
    effort = s["effort"]
    if effort.get("path"):
        try:
            found = _resolve(plan, effort["path"])
        except (KeyError, IndexError, TypeError):
            found = None
        if not (isinstance(found, str) and SENTINEL_EFFORT in found):
            errors.append(f"settings.effort: path {effort['path']} does not lead to the run's effort")
    return errors


def check_schema(manifest: dict[str, Any], folder: Path) -> list[Problem]:
    errors: list[str] = []
    notes: list[str] = []
    folder = Path(folder)
    for key in REQUIRED:
        if key not in manifest or manifest[key] in (None, ""):
            errors.append(f"{key}: required")
    for key in manifest:
        if key not in REQUIRED + OPTIONAL:
            errors.append(f"{key}: unknown field (allowed: {', '.join(REQUIRED + OPTIONAL)})")
    if errors:
        return [Problem("error", e) for e in errors]

    if manifest["schema"] != SCHEMA:
        errors.append(f"schema: this board reads schema {SCHEMA}")
    hid = str(manifest["id"])
    if not _ID.match(hid):
        errors.append("id: lower-case letters, digits and dashes, 3 to 40 characters")
    if hid in RESERVED_BOARD_HARNESSES:
        errors.append(f"id: {hid} is already a board harness")
    if folder.name != hid:
        errors.append(f"id: the folder must be named after the id ({folder.name} != {hid})")
    for key in ("display", "vendor"):
        if not isinstance(manifest[key], str) or len(manifest[key]) > 60:
            errors.append(f"{key}: a string of at most 60 characters")
    if not str(manifest["homepage"]).startswith("https://"):
        errors.append("homepage: an https:// URL of the harness's source or release page")
    version = str(manifest["version"])
    if not _VERSION.match(version):
        errors.append("version: an exact released version such as 1.4.2 (no ranges, tags or 'latest')")
    elif "-" in version:
        errors.append("version: a prerelease; the board runs released versions only")
    if manifest["license"] not in LICENSES:
        errors.append(
            f"license: {manifest['license']!r} is not an OSI licence id the check knows (SPDX: MIT, Apache-2.0, ...); "
            "a closed binary needs a maintainer's reading of its terms first"
        )
    logo = folder / str(manifest["logo"])
    if (
        Path(str(manifest["logo"])).suffix not in (".svg", ".png")
        or not logo.is_file()
        or logo.stat().st_size > 100_000
        or "/" in str(manifest["logo"])
    ):
        errors.append("logo: an .svg or .png file of at most 100 KB next to the manifest")

    errors += _check_install(manifest, folder)
    if manifest["wire_api"] not in WIRES:
        errors.append(f"wire_api: one of {', '.join(WIRES)}")
    if manifest["trajectory"] not in TRAJECTORIES:
        errors.append(f"trajectory: one of {', '.join(TRAJECTORIES)}")
    key_env = str(manifest["key_env"])
    if not _ENV_NAME.match(key_env) or any(n in key_env for n in FORBIDDEN_NAMES) or key_env.startswith("HF_"):
        errors.append(
            "key_env: the variable your harness reads its API key from, upper case, not an HF_ name "
            "(use one of its own, e.g. HLB_<NAME>_API_KEY)"
        )
    for name, value in (manifest.get("env") or {}).items():
        if (
            not _ENV_NAME.match(str(name))
            or any(n in str(name) for n in FORBIDDEN_NAMES)
            or str(name).startswith("HF_")
        ):
            errors.append(
                f"env: {name} is not a name a harness may set (upper case; never HF_TOKEN or another HF_ name)"
            )
        if KEY in str(value):
            errors.append(
                f"env: {name} names the key; the key only reaches the harness through key_env or a config file"
            )

    errors += _check_texts(manifest)
    errors += _check_files(manifest)
    errors += _check_settings(manifest)
    board = manifest["board"]
    for key in BOARD:
        if not isinstance(board, dict) or not isinstance(board.get(key), str) or not board[key].strip():
            errors.append(f"board.{key}: required text")
    if isinstance(board, dict) and isinstance(board.get("command"), str):
        if "\n" in board["command"] or len(board["command"]) > 200:
            errors.append(
                "board.command: one line of at most 200 characters (placeholders <task>, <effort>, <model>; no paths or keys)"
            )
    if not errors:
        try:
            render(manifest, SENTINEL_MODEL, SENTINEL_EFFORT, SENTINEL)
        except (KeyError, TypeError, ValueError) as exc:
            errors.append(f"render: {exc}")
    for line in manifest.get("notes") or []:
        notes.append(f"contributor note: {line}")
    return [Problem("error", e) for e in errors] + [Problem("note", n) for n in notes]


def validate_folder(folder: Path | None = None) -> dict[str, Any]:
    target = Path(folder) if folder is not None else default_manifest_folder()
    bundled = bundle(target)
    problems = check_schema(bundled["manifest"], target)
    errors = [p.message for p in problems if p.level == "error"]
    notes = [p.message for p in problems if p.level == "note"]
    conformity = [] if errors else conformity_problems(bundled)
    return {
        "ok": not errors and not conformity,
        "folder": str(target),
        "id": bundled["manifest"].get("id"),
        "version": bundled["manifest"].get("version"),
        "output_limit_fact": None if errors else output_limit_fact(bundled["manifest"]),
        "errors": errors,
        "conformity": conformity,
        "notes": notes,
    }


def _main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Validate and render an HF Leaderboard Lite community manifest.")
    parser.add_argument(
        "folder",
        nargs="?",
        default=str(default_manifest_folder()),
        help="Path to community/<id> folder containing manifest.json",
    )
    parser.add_argument("--json", action="store_true", help="Print validation report as JSON")
    parser.add_argument("--render-model", help="Render plan for this route model ID")
    parser.add_argument("--render-effort", default="low", help="Effort for --render-model")
    args = parser.parse_args(argv)

    folder = Path(args.folder).resolve()
    report = validate_folder(folder)
    if args.render_model:
        if not report["ok"]:
            sys.stderr.write(json.dumps(report, indent=2) + "\n")
            return 1
        bundled = bundle(folder)
        plan = render(
            bundled["manifest"],
            args.render_model,
            args.render_effort,
            CANONICAL_LIMITS,
            bundled["locks"],
        )
        sys.stdout.write(json.dumps(plan, indent=2) + "\n")
        return 0

    if args.json:
        sys.stdout.write(json.dumps(report, indent=2) + "\n")
    else:
        if report["ok"]:
            sys.stdout.write(
                f"hlb-manifest OK: {report['id']}@{report['version']} "
                f"(output_limit={report['output_limit_fact']}, 0 errors, 0 conformity diffs)\n"
            )
        else:
            sys.stderr.write(f"hlb-manifest FAILED ({report['folder']}):\n")
            for err in [*report["errors"], *report["conformity"]]:
                sys.stderr.write(f"  - {err}\n")
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(_main())
