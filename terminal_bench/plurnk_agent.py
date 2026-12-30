"""Harbor installed-agent for plurnk — the Terminal-Bench 4.0 family (#13/#16).

Port of the proven DeepSWE Pier driver (deepswe/driver.py) to Harbor's
BaseInstalledAgent: install Node >= 26 from verified official nodejs.org/dist
archives plus the published @plurnk pair into the task container, boot the
daemon, drive one client one-shot with the task instruction as the prompt, and
write the client --json record, daemon SQLite database, and ATIF-v1.7
trajectory.json directly into /logs/agent for forensics, including abrupt
termination.

Config reaches the in-container daemon by explicit forwarding (the #11 lesson):
the model layer for the selected alias — its definition, alias-scoped knobs,
provider-scoped knobs, and the provider's registered credentials — never the
whole host environment.

Run one task:
    harbor run -p .cache/terminal-bench/tasks/<task> \
        -m fireox --agent terminal_bench.plurnk_agent:PlurnkAgent
"""

from __future__ import annotations

from collections.abc import Iterator
import functools
import json
import os
import re
import shlex
import subprocess
from pathlib import Path
from typing import override

from harbor.agents.capabilities import AgentCapabilities
from harbor.agents.installed.base import BaseInstalledAgent, with_prompt_template
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext
from harbor.models.trajectories import Step, Trajectory
from harbor.models.trial.paths import EnvironmentPaths

# @plurnk/* require Node >= 26 (package.json engines — the enterprise-image lesson).
NODE_MAJOR = "26"
DEFAULT_NODE_DIST_URL = f"https://nodejs.org/dist/latest-v{NODE_MAJOR}.x"
APT_DIR = Path("/etc/apt")
ALPINE_RELEASE_PATH = Path("/etc/alpine-release")
NODE_INSTALL_DIR = Path("/opt/plurnk-node")
LOCAL_PREFIX_DIR = Path("/usr/local")
DAEMON_READY_TIMEOUT_S = 60
# TB 4.0 calibrates every task to a FLAT 8h agent budget. {§config-carry}: a shorter
# client timeout starves the model below the benchmark's allowance and understates
# every result — the default matches the calibrated budget minus headroom for
# install/boot/snapshot. Bounded specimens override via the client_timeout_sec kwarg.
DEFAULT_CLIENT_TIMEOUT_S = 28_200

_BENCH_ROOT = Path(__file__).resolve().parent.parent


def _prefix(provider_id: str) -> str:
    """Provider id -> env prefix, the catalog-id sanitization rule (#459)."""
    return re.sub(r"[^A-Za-z0-9]", "_", provider_id).upper()


@functools.cache
def _provider_env_keys(provider_id: str) -> tuple[str, ...] | None:
    """Resolve registered credential env names from @plurnk/plurnk-models."""
    out = subprocess.run(
        ["node", "-e",
         'const { lookupProvider } = require("@plurnk/plurnk-models");'
         'const p = lookupProvider(process.argv[1]);'
         'process.stdout.write(JSON.stringify(p ? p.env : null));',
         provider_id],
        cwd=_BENCH_ROOT,
        capture_output=True, text=True, check=True,
    )
    env = json.loads(out.stdout)
    return None if env is None else tuple(env)


@functools.cache
def _env_file(path: Path) -> dict[str, str]:
    """Read configuration with the daemon's native parseEnv semantics."""
    if not path.is_file():
        return {}
    out = subprocess.run(
        ["node", "-e",
         'const { parseEnv } = require("node:util");'
         'process.stdout.write(JSON.stringify(parseEnv('
         'require("node:fs").readFileSync(process.argv[1], "utf8"))));',
         str(path)],
        capture_output=True, text=True, check=True,
    )
    return json.loads(out.stdout)


@functools.cache
def _operator_env() -> dict[str, str]:
    """Read the authoritative operator model layer without a wrapper step."""
    config_home = os.environ.get("XDG_CONFIG_HOME") or str(Path.home() / ".config")
    return _env_file(Path(config_home) / "plurnk" / ".env")


def _iter_trajectory_steps(trajectory: Trajectory) -> Iterator[Step]:
    """Yield every step across root and embedded subagent trajectories."""
    yield from trajectory.steps
    for subagent in trajectory.subagent_trajectories or ():
        yield from _iter_trajectory_steps(subagent)


class PlurnkAgent(BaseInstalledAgent):
    """Drives plurnk (daemon + client) against one Terminal-Bench task."""

    capabilities = AgentCapabilities(atif=True)

    def __init__(
        self,
        *args,
        client_timeout_sec: int = DEFAULT_CLIENT_TIMEOUT_S,
        client_version: str | None = None,   # npm spec, e.g. "14.9.1"; None = latest
        service_version: str | None = None,  # npm spec, e.g. "14.9.1"; None = latest
        node_dist_url: str | None = None,
        **kwargs,
    ):
        super().__init__(*args, **kwargs)
        self._client_timeout_sec = int(client_timeout_sec)
        self._client_version = client_version
        self._service_version = service_version
        self._node_dist_url = str(node_dist_url).strip() if node_dist_url else None

    @staticmethod
    def name() -> str:
        return "plurnk"

    @override
    def get_version_command(self) -> str | None:
        return "plurnk --version"

    @override
    def parse_version(self, stdout: str) -> str:
        text = stdout.strip()
        match = re.search(r"(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)", text)
        return match.group(1) if match else text

    @override
    async def install(self, environment: BaseEnvironment) -> None:
        client = f"@plurnk/plurnk@{self._client_version or 'latest'}"
        service = f"@plurnk/plurnk-service@{self._service_version or 'latest'}"
        dist_url = (
            self._node_dist_url
            or self._host_env("PLURNK_NODE_DIST_URL")
            or DEFAULT_NODE_DIST_URL
        ).rstrip("/")
        setup_dir = EnvironmentPaths.agent_dir / "setup"
        node_dir = shlex.quote(str(NODE_INSTALL_DIR))
        local_dir = shlex.quote(str(LOCAL_PREFIX_DIR))
        local_bin = shlex.quote(str(LOCAL_PREFIX_DIR / "bin"))
        alpine_release = shlex.quote(str(ALPINE_RELEASE_PATH))
        await self.exec_as_root(
            environment,
            command=(
                "set -euo pipefail\n"
                f"mkdir -p {shlex.quote(str(setup_dir))}\n"
                "(\n"
                "tmp_dir=\"\"\n"
                "trap 'result=$?; [ -n \"$tmp_dir\" ] && rm -rf \"$tmp_dir\"; printf \"plurnk setup: exit %s\\n\" \"$result\"' EXIT\n"
                "if command -v apt-get >/dev/null 2>&1; then\n"
                "  export DEBIAN_FRONTEND=noninteractive\n"
                "  echo 'plurnk setup: official archive HTTPS transport'\n"
                f"  for source in {shlex.quote(str(APT_DIR / 'sources.list'))} "
                f"{shlex.quote(str(APT_DIR / 'sources.list.d'))}/*.list "
                f"{shlex.quote(str(APT_DIR / 'sources.list.d'))}/*.sources; do\n"
                "    [ -f \"$source\" ] || continue\n"
                "    sed -E -i 's@http://(archive\\.ubuntu\\.com|security\\.ubuntu\\.com|ports\\.ubuntu\\.com|deb\\.debian\\.org|security\\.debian\\.org)/@https://\\1/@g' \"$source\"\n"
                "  done\n"
                "  echo 'plurnk setup: package indexes'\n"
                "  apt-get update\n"
                "  echo 'plurnk setup: base dependencies'\n"
                "  apt-get install -y curl ca-certificates git tar libatomic1\n"
                "elif command -v apk >/dev/null 2>&1; then\n"
                "  echo 'plurnk setup: base dependencies'\n"
                "  apk add --no-cache bash curl ca-certificates git tar libstdc++ libgcc libatomic\n"
                "elif command -v dnf >/dev/null 2>&1; then\n"
                "  echo 'plurnk setup: base dependencies'\n"
                "  dnf install -y curl ca-certificates git tar libatomic\n"
                "elif command -v microdnf >/dev/null 2>&1; then\n"
                "  echo 'plurnk setup: base dependencies'\n"
                "  microdnf install -y curl ca-certificates git tar libatomic\n"
                "elif command -v yum >/dev/null 2>&1; then\n"
                "  echo 'plurnk setup: base dependencies'\n"
                "  yum install -y curl ca-certificates git tar libatomic\n"
                "else\n"
                "  echo 'plurnk setup: base dependencies'\n"
                "  for tool in curl git tar sha256sum; do\n"
                "    if ! command -v \"$tool\" >/dev/null 2>&1; then\n"
                "      echo \"plurnk agent: missing prerequisite $tool (no supported package manager found)\" >&2\n"
                "      exit 1\n"
                "    fi\n"
                "  done\n"
                "fi\n"
                "echo 'plurnk setup: Node runtime'\n"
                f"node_dist_url=\"${{PLURNK_NODE_DIST_URL:-{shlex.quote(dist_url)}}}\"\n"
                "node_dist_url=\"${node_dist_url%/}\"\n"
                "case \"$(uname -m)\" in\n"
                "  x86_64|amd64) node_arch=\"x64\" ;;\n"
                "  aarch64|arm64) node_arch=\"arm64\" ;;\n"
                "  *) echo \"plurnk agent: unsupported architecture $(uname -m)\" >&2; exit 1 ;;\n"
                "esac\n"
                "libc_suffix=\"\"\n"
                f"if [ -f {alpine_release} ] || {{ ldd --version 2>&1 || true; }} | grep -qi musl; then\n"
                "  libc_suffix=\"-musl\"\n"
                "fi\n"
                "tmp_dir=\"$(mktemp -d)\"\n"
                "curl -fsSL \"$node_dist_url/SHASUMS256.txt\" -o \"$tmp_dir/SHASUMS256.txt\"\n"
                f"tarball_pattern=\"^node-v{NODE_MAJOR}\\\\.[0-9.]+-linux-${{node_arch}}${{libc_suffix}}\\\\.tar\\\\.gz$\"\n"
                "shasum_entry=\"$(awk -v pat=\"$tarball_pattern\" 'length($1) == 64 && $1 ~ /^[0-9a-fA-F]+$/ && $2 ~ pat { print tolower($1) \" \" $2; exit }' \"$tmp_dir/SHASUMS256.txt\")\"\n"
                "if [ -z \"$shasum_entry\" ]; then\n"
                f"  echo \"plurnk agent: no node-v{NODE_MAJOR}.*-linux-${{node_arch}}${{libc_suffix}}.tar.gz entry in $node_dist_url/SHASUMS256.txt\" >&2\n"
                "  exit 1\n"
                "fi\n"
                "expected_sha=\"${shasum_entry%% *}\"\n"
                "node_tarball=\"${shasum_entry#* }\"\n"
                "curl -fsSL \"$node_dist_url/$node_tarball\" -o \"$tmp_dir/$node_tarball\"\n"
                "actual_sha=\"$(sha256sum \"$tmp_dir/$node_tarball\" | awk '{ print tolower($1) }')\"\n"
                "if [ \"$actual_sha\" != \"$expected_sha\" ]; then\n"
                "  echo \"plurnk agent: SHA-256 mismatch for $node_tarball (expected $expected_sha, got $actual_sha)\" >&2\n"
                "  exit 1\n"
                "fi\n"
                f"rm -rf {node_dir}\n"
                f"mkdir -p {node_dir} {local_bin}\n"
                f"tar -xzf \"$tmp_dir/$node_tarball\" -C {node_dir} --strip-components=1\n"
                f"chmod -R a+rX {node_dir}\n"
                f"chmod a+rx {local_dir} {local_bin}\n"
                "for bin_name in node npm npx; do\n"
                f"  ln -sf {node_dir}/bin/\"$bin_name\" {local_bin}/\"$bin_name\"\n"
                "done\n"
                f"export PATH={local_bin}:\"$PATH\"\n"
                "case \"$(node --version)\" in\n"
                f"  v{NODE_MAJOR}.*) ;;\n"
                f"  *) echo \"plurnk agent: expected Node v{NODE_MAJOR}.x, got $(node --version)\" >&2; exit 1 ;;\n"
                "esac\n"
                "echo 'plurnk setup: published packages'\n"
                f"npm install -g --ignore-scripts --no-audit --no-fund --prefix {local_dir} {shlex.quote(service)} {shlex.quote(client)}\n"
                f"chmod -R a+rX {local_dir}/lib/node_modules 2>/dev/null || true\n"
                # Identity provisioning (#460): tasks may drive git; an identity-less
                # container turns every commit into harness friction.
                "git config --system user.name plurnk-candidate\n"
                "git config --system user.email candidate@plurnk.invalid\n"
                "plurnk --version\n"
                "plurnk-service --version\n"
                f") 2>&1 | tee {shlex.quote(str(setup_dir / 'install.log'))}\n"
            ),
            env={"DEBIAN_FRONTEND": "noninteractive"},
        )

    def _host_env(self, key: str) -> str | None:
        """extra_env > process env > operator XDG file — one resolution order."""
        value = self._get_env(key)
        if value is not None:
            return value
        return _operator_env().get(key)

    def _host_env_by_pattern(self, matcher) -> dict[str, str]:
        merged = {**_operator_env(), **os.environ, **self._extra_env}
        return {k: v for k, v in merged.items() if matcher(k)}

    def _model_env(self) -> dict[str, str]:
        """The minimal manifest (#11): the alias's model layer, nothing else.

        PLURNK_MODEL comes from harbor's -m (an alias or a full provider/model
        route); the alias definition, alias-scoped knobs, provider-scoped knobs,
        and the provider's registered credentials ride with it. Fail-hard on an
        unresolvable provider — a silent boot with no model is a 113x0 rerun.
        """
        model = self.model_name or self._host_env("PLURNK_MODEL")
        if not model:
            raise ValueError("plurnk agent needs -m <alias-or-route> or PLURNK_MODEL")
        env: dict[str, str] = {"PLURNK_MODEL": model}

        definition = self._host_env(f"PLURNK_MODEL_{model}")
        if definition:
            env[f"PLURNK_MODEL_{model}"] = definition
        route = definition or (model if "/" in model else None)
        if route is None:
            raise ValueError(
                f"alias {model!r} has no PLURNK_MODEL_{model} definition on the host"
            )

        alias_re = re.compile(rf"PLURNK_(MODEL|PROVIDERS_[A-Z_]+)_{re.escape(model)}$")
        env.update(self._host_env_by_pattern(lambda k: alias_re.fullmatch(k) is not None))

        provider_id = route.split("/")[0]
        prefix = _prefix(provider_id)
        env.update(self._host_env_by_pattern(
            lambda k: k.startswith(f"PLURNK_PROVIDERS_PROVIDER_{prefix}_")))

        provider_env = _provider_env_keys(provider_id)
        if provider_env is None:
            raise ValueError(f"unknown provider {provider_id!r} in route {route!r}")
        for credential in provider_env:
            value = self._host_env(credential)
            if value:
                env[credential] = value

        base_url = self._host_env(f"PLURNK_BASEURL_{model}")
        if base_url:
            env[f"PLURNK_BASEURL_{model}"] = base_url
        return env

    @override
    def populate_context_post_run(self, context: AgentContext) -> None:
        trajectory_path = self.logs_dir / "trajectory.json"
        if not trajectory_path.is_file():
            return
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

    @with_prompt_template
    async def run(
        self, instruction: str, environment: BaseEnvironment, context: AgentContext
    ) -> None:
        escaped = shlex.quote(instruction)
        agent_dir = EnvironmentPaths.agent_dir
        record = agent_dir / "plurnk.json"
        stderr = agent_dir / "plurnk.client.stderr"
        daemon_log = agent_dir / "plurnk-service.log"
        db_dest = agent_dir / "plurnk.db"
        trajectory = agent_dir / "trajectory.json"

        env = self._model_env()
        env["NODE_USE_ENV_PROXY"] = "1"
        env["PLURNK_SERVICE_DB_PATH"] = str(db_dest)
        # Disable HTTP schemes so web tools and their teaching are omitted
        # (contamination honesty, the DeepSWE posture).
        env["PLURNK_SCHEMES_HTTP_ENABLED"] = "0"
        defaults = _env_file(_BENCH_ROOT / ".env.defaults")
        for key in ("PLURNK_EXECS_PLURNK_QUESTION", "PLURNK_SERVICE_PROPOSALS"):
            value = self._host_env(key)
            env[key] = defaults[key] if value is None else value

        # {§frontier-evidence}: persistence must not depend on reaching an exit hook.
        command = f"""
set -uo pipefail
agent_dir={shlex.quote(str(agent_dir))}
daemon_log={shlex.quote(str(daemon_log))}
db_dest={shlex.quote(str(db_dest))}
trajectory={shlex.quote(str(trajectory))}
mkdir -p "$agent_dir"
project_root="$PWD"
if ! git -C "$PWD" rev-parse --show-toplevel >/dev/null 2>&1; then
  if [ "$PWD" = / ]; then
    echo 'plurnk agent: a plain task needs a working directory below /' >&2
    exit 1
  fi
  project_root=/
  export PLURNK_MEMBERS_task="${{PWD#/}}/**" PLURNK_MEMBERS_agents="${{PWD#/}}/**/AGENTS.md" PLURNK_MEMBERS_agents_local="${{PWD#/}}/**/AGENTS.local.md" PLURNK_MEMBERS_git_ENABLED=0 PLURNK_MEMBERS_ENABLED=1
fi
plurnk-service start > "$daemon_log" 2>&1 &
daemon_pid=$!
cleanup() {{
  result=$?
  trap - EXIT
  if kill -0 "$daemon_pid" 2>/dev/null; then kill -TERM "$daemon_pid"; fi
  wait "$daemon_pid"
  daemon_result=$?
  if [ "$daemon_result" -ne 0 ] && [ "$daemon_result" -ne 143 ]; then
    echo "plurnk agent: daemon exited $daemon_result" >&2
    result=$daemon_result
  fi
  if [ -s "$db_dest" ] && [ ! -e "$trajectory" ]; then
    plurnk-service share "$db_dest" "$trajectory" --format=atif >/dev/null 2>>"$daemon_log" || true
  fi
  exit "$result"
}}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT
ready=0
for _ in $(seq 1 {DAEMON_READY_TIMEOUT_S}); do
  if plurnk models >/dev/null 2>&1; then ready=1; break; fi
  if ! kill -0 "$daemon_pid" 2>/dev/null; then break; fi
  sleep 1
done
if [ "$ready" -ne 1 ]; then
  echo 'plurnk agent: daemon did not become ready' >&2
  exit 1
fi
plurnk --json --yolo --auto --project-root "$project_root" --timeout-ms {self._client_timeout_sec * 1000} -- {escaped} \
  > {shlex.quote(str(record))} 2> {shlex.quote(str(stderr))}
client_result=$?
printf '%s\\n' "$client_result" > {shlex.quote(str(agent_dir / 'client-exit-code.txt'))}
exit 0
"""
        await self.exec_as_agent(environment, command=command, env=env)
