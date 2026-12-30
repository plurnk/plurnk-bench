"""Pier agent driver for plurnk — registered via ``import_path``, no Pier fork.

Bundles the plurnk daemon (@plurnk/plurnk-service) and client (@plurnk/plurnk) into
the task image as a unit. ``run()`` starts the daemon, points the client at the
cloned repo at ``/app`` with the task instruction as the prompt, lets the model
EDIT/EXEC, commits the result, and persists the client's ``--json`` record + the
daemon DB for later ingest. Pier extracts the committed patch and grades it.

Run it (deepswe/smoke.sh is the carry-manifest runner):
    deepswe/smoke.sh <task-glob> <env-file>

Config reaches the in-container daemon via ``--agent-env`` (Pier does NOT interpolate
``${VAR}`` in ``--config`` — that resolver is dead code). Proven end-to-end against a
live task: the daemon boots, drives a real multi-turn loop, commits, and grades.
"""

from __future__ import annotations

import os
import shlex
from pathlib import Path
from urllib.parse import urlparse

from pier.agents.installed.base import BaseInstalledAgent, with_prompt_template
from pier.environments.base import BaseEnvironment
from pier.models.agent.context import AgentContext
from pier.models.agent.install import AgentInstallSpec, InstallStep
from pier.models.agent.network import NetworkAllowlist
from pier.models.trial.paths import EnvironmentPaths

# @plurnk/* require Node >= 26 (package.json engines). Installed from verified
# official nodejs.org/dist tarballs (glibc and musl) on the BUILD network,
# which is available even for allow_internet=false tasks.
NODE_MAJOR = "26"
DEFAULT_NODE_DIST_URL = f"https://nodejs.org/dist/latest-v{NODE_MAJOR}.x"
ALPINE_RELEASE_PATH = Path("/etc/alpine-release")
NODE_INSTALL_DIR = Path("/opt/plurnk-node")
LOCAL_PREFIX_DIR = Path("/usr/local")
# Seconds to wait for the daemon's WebSocket to accept client calls before driving.
DAEMON_READY_TIMEOUT_S = 60
# Default client wall-clock budget per task; override via the `client_timeout_sec` kwarg.
DEFAULT_CLIENT_TIMEOUT_S = 1800


class PlurnkAgent(BaseInstalledAgent):
    """Drives plurnk (daemon + client) against one Pier task."""

    # We emit plurnk's own `--json` record into /logs/agent, not ATIF — scoring
    # reads that artifact directly rather than Pier's trajectory context.
    SUPPORTS_ATIF: bool = False

    def __init__(
        self,
        client_timeout_sec: int = DEFAULT_CLIENT_TIMEOUT_S,
        client_version: str | None = None,   # npm version spec, e.g. "14.9.1"; None = latest
        service_version: str | None = None,
        egress_domains: str = "",            # comma-separated model-endpoint hosts beyond the forwarded base URLs
        node_dist_url: str | None = None,
        *args,
        **kwargs,
    ):
        super().__init__(*args, **kwargs)
        self._client_timeout_sec = int(client_timeout_sec)
        self._client_version = client_version
        self._service_version = service_version
        self._egress_domains = [d.strip() for d in egress_domains.split(",") if d.strip()]
        self._node_dist_url = str(node_dist_url).strip() if node_dist_url else None

    @staticmethod
    def name() -> str:
        return "plurnk"

    # ---- install: Node + both @plurnk CLIs, baked into the task image ----
    def install_spec(self) -> AgentInstallSpec:
        client = f"@plurnk/plurnk@{self._client_version}" if self._client_version else "@plurnk/plurnk@latest"
        service = f"@plurnk/plurnk-service@{self._service_version}" if self._service_version else "@plurnk/plurnk-service@latest"
        dist_url = (
            self._node_dist_url
            or self._get_env("PLURNK_NODE_DIST_URL")
            or os.environ.get("PLURNK_NODE_DIST_URL")
            or DEFAULT_NODE_DIST_URL
        ).rstrip("/")
        node_dir = shlex.quote(str(NODE_INSTALL_DIR))
        local_dir = shlex.quote(str(LOCAL_PREFIX_DIR))
        local_bin = shlex.quote(str(LOCAL_PREFIX_DIR / "bin"))
        alpine_release = shlex.quote(str(ALPINE_RELEASE_PATH))
        run = (
            "set -euo pipefail\n"
            "tmp_dir=\"\"\n"
            "trap '[ -n \"$tmp_dir\" ] && rm -rf \"$tmp_dir\"' EXIT\n"
            "if command -v apt-get >/dev/null 2>&1; then\n"
            "  export DEBIAN_FRONTEND=noninteractive\n"
            "  apt-get update\n"
            "  apt-get install -y curl ca-certificates git tar libatomic1\n"
            "elif command -v apk >/dev/null 2>&1; then\n"
            "  apk add --no-cache bash curl ca-certificates git tar libstdc++ libgcc libatomic\n"
            "elif command -v dnf >/dev/null 2>&1; then\n"
            "  dnf install -y curl ca-certificates git tar libatomic\n"
            "elif command -v microdnf >/dev/null 2>&1; then\n"
            "  microdnf install -y curl ca-certificates git tar libatomic\n"
            "elif command -v yum >/dev/null 2>&1; then\n"
            "  yum install -y curl ca-certificates git tar libatomic\n"
            "else\n"
            "  for tool in curl git tar sha256sum; do\n"
            "    if ! command -v \"$tool\" >/dev/null 2>&1; then\n"
            "      echo \"plurnk driver: missing prerequisite $tool (no supported package manager found)\" >&2\n"
            "      exit 1\n"
            "    fi\n"
            "  done\n"
            "fi\n"
            f"node_dist_url=\"${{PLURNK_NODE_DIST_URL:-{shlex.quote(dist_url)}}}\"\n"
            "node_dist_url=\"${node_dist_url%/}\"\n"
            "case \"$(uname -m)\" in\n"
            "  x86_64|amd64) node_arch=\"x64\" ;;\n"
            "  aarch64|arm64) node_arch=\"arm64\" ;;\n"
            "  *) echo \"plurnk driver: unsupported architecture $(uname -m)\" >&2; exit 1 ;;\n"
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
            f"  echo \"plurnk driver: no node-v{NODE_MAJOR}.*-linux-${{node_arch}}${{libc_suffix}}.tar.gz entry in $node_dist_url/SHASUMS256.txt\" >&2\n"
            "  exit 1\n"
            "fi\n"
            "expected_sha=\"${shasum_entry%% *}\"\n"
            "node_tarball=\"${shasum_entry#* }\"\n"
            "curl -fsSL \"$node_dist_url/$node_tarball\" -o \"$tmp_dir/$node_tarball\"\n"
            "actual_sha=\"$(sha256sum \"$tmp_dir/$node_tarball\" | awk '{ print tolower($1) }')\"\n"
            "if [ \"$actual_sha\" != \"$expected_sha\" ]; then\n"
            "  echo \"plurnk driver: SHA-256 mismatch for $node_tarball (expected $expected_sha, got $actual_sha)\" >&2\n"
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
            f"  *) echo \"plurnk driver: expected Node v{NODE_MAJOR}.x, got $(node --version)\" >&2; exit 1 ;;\n"
            "esac\n"
            # global install needs root; the agent user runs the bins off PATH at runtime
            f"npm install -g --ignore-scripts --no-audit --no-fund --prefix {local_dir} {shlex.quote(service)} {shlex.quote(client)}\n"
            f"chmod -R a+rX {local_dir}/lib/node_modules 2>/dev/null || true\n"
            # Harness provisioning (#460): the DeepSWE environment ships no git identity
            # (the dataset's own oracle inlines `-c user.name` per commit); the v1.1
            # protocol mandates committing, so a neutral identity is part of our agent
            # provisioning, like the env injection above. System-level so the agent
            # user inherits it.
            "git config --system user.name plurnk-candidate\n"
            "git config --system user.email candidate@plurnk.invalid\n"
            "plurnk --version\n"
            "plurnk-service --version\n"
        )
        return AgentInstallSpec(
            agent_name=self.name(),
            version=self._version,
            steps=[InstallStep(user="root", env={"DEBIAN_FRONTEND": "noninteractive"}, run=run)],
            verification_command="plurnk --version && plurnk-service --version",
        )

    # ---- runtime egress: only the model endpoint(s) the daemon calls ----
    def network_allowlist(self) -> NetworkAllowlist:
        # Air-gap is kept (reproducibility-honest). The daemon's only outbound need
        # is its model endpoint(s): the host of every base URL smoke.sh forwarded
        # (PLURNK_BASEURL_<alias>, <PROVIDER>_BASE_URL), plus the provider-default hosts
        # the runner resolved (a cloud provider like deepseek carries no base URL — its
        # base is implicit in the registry).
        domains = list(self._egress_domains)
        for key, value in sorted(self._extra_env.items()):
            if value and (key.startswith("PLURNK_BASEURL_") or key.endswith("_BASE_URL")):
                host = urlparse(value).hostname
                if host:
                    domains.append(host)
        if not domains:
            raise ValueError(
                "plurnk agent has no model egress: forward PLURNK_BASEURL_<alias> or pass egress_domains"
            )
        return NetworkAllowlist(domains=domains)

    # Scoring ingests /logs/agent/plurnk.json directly; no ATIF context to populate.
    def populate_context_post_run(self, context: AgentContext) -> None:
        return None

    @with_prompt_template
    async def run(self, instruction: str, environment: BaseEnvironment, context: AgentContext) -> None:
        escaped = shlex.quote(instruction)
        agent_dir = EnvironmentPaths.agent_dir          # /logs/agent
        record = agent_dir / "plurnk.json"               # client --json document → ingest
        stderr = agent_dir / "plurnk.client.stderr"
        daemon_log = agent_dir / "plurnk-service.log"
        db_dest = agent_dir / "plurnk.db"                # daemon DB → digest drill-down

        # All PLURNK_* the operator set in the job config's env: flow through here
        # (build_process_env merges self._extra_env), configuring the daemon.
        env = self.build_process_env({
            # Model egress rides Pier's squid sidecar via HTTP(S)_PROXY; Node's
            # fetch ignores proxy env unless told (NODE_USE_ENV_PROXY, Node >= 24).
            # Pier's NO_PROXY keeps the client->daemon loopback direct. No-op in
            # a proxyless (allow_internet) environment.
            "NODE_USE_ENV_PROXY": "1",
            # Disable HTTP schemes so web tools and their teaching are omitted.
            "PLURNK_SCHEMES_HTTP_ENABLED": "0",
        })

        # Client approval is explicit (--yolo); the benchmark's environment owns
        # server approval.

        # One shell exec: start daemon → wait for ACP → drive client at /app → commit
        # so `git diff base..HEAD` (Pier's pre_artifacts.sh) captures the work →
        # persist a WAL-safe DB snapshot. A non-solving loop is a valid 0-reward
        # outcome, so the client's exit is tolerated; snapshot failure is not.
        command = f"""
set -uo pipefail
DB="${{PLURNK_SERVICE_DB_PATH:-${{XDG_DATA_HOME:-$HOME/.local/share}}/plurnk/plurnk.db}}"
snapshot_db() {{
  rm -f "$2" "$2-wal" "$2-shm"
  node -e '
    const {{ backup, DatabaseSync }} = require("node:sqlite");
    const source = new DatabaseSync(process.argv[1], {{ readOnly: true }});
    backup(source, process.argv[2])
      .finally(() => source.close())
      .catch((error) => {{ console.error(error); process.exitCode = 1; }});
  ' "$1" "$2"
}}
plurnk-service start > {shlex.quote(str(daemon_log))} 2>&1 &
for _ in $(seq 1 {DAEMON_READY_TIMEOUT_S}); do
  if plurnk models >/dev/null 2>&1; then break; fi
  sleep 1
done
plurnk --json --yolo --project-root /app --timeout-ms {self._client_timeout_sec * 1000} -- {escaped} \
  > {shlex.quote(str(record))} 2> {shlex.quote(str(stderr))} || true
cd /app
git add -A
git -c user.email=plurnk@bench.local -c user.name=plurnk commit -q -m "plurnk solution" || true
snapshot_db "$DB" {shlex.quote(str(db_dest))}
"""
        await self.exec_as_agent(environment, command=command, env=env)
