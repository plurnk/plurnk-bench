import asyncio
from dataclasses import dataclass
import importlib
import json
import os
import shutil
import signal
import sqlite3
import subprocess
import sys
import tempfile
import time
import types
import unittest
from contextlib import closing
from pathlib import Path, PurePosixPath
from unittest.mock import patch


def install_harbor_stubs() -> None:
    for name in [
        "harbor",
        "harbor.agents",
        "harbor.agents.capabilities",
        "harbor.agents.installed",
        "harbor.agents.installed.base",
        "harbor.environments",
        "harbor.environments.base",
        "harbor.models",
        "harbor.models.agent",
        "harbor.models.agent.context",
        "harbor.models.trajectories",
        "harbor.models.trial",
        "harbor.models.trial.paths",
    ]:
        sys.modules[name] = types.ModuleType(name)

    @dataclass(frozen=True)
    class AgentCapabilities:
        base_url: bool = False
        atif: bool = False
        resume: bool = False
        load_native_trajectory: bool = False
        load_atif_trajectory: bool = False
        handoff: bool = False
        native_config: bool = False
        native_web_tools: bool = False
        reasoning_effort: bool = False
        windows: bool = False
        skills: bool = False
        mcp_servers: bool = False
        mcp_http_headers: bool = False

    class AgentContext:
        def __init__(
            self,
            n_input_tokens: int | None = None,
            n_cache_tokens: int | None = None,
            n_output_tokens: int | None = None,
            cost_usd: float | None = None,
            model_usage=None,
            rollout_details=None,
            metadata=None,
        ):
            self.n_input_tokens = n_input_tokens
            self.n_cache_tokens = n_cache_tokens
            self.n_output_tokens = n_output_tokens
            self.cost_usd = cost_usd
            self.model_usage = model_usage
            self.rollout_details = rollout_details
            self.metadata = metadata

        def is_empty(self) -> bool:
            return all(
                getattr(self, key) is None
                for key in (
                    "n_input_tokens",
                    "n_cache_tokens",
                    "n_output_tokens",
                    "cost_usd",
                    "model_usage",
                    "rollout_details",
                    "metadata",
                )
            )

    @dataclass
    class Metrics:
        prompt_tokens: int | None = None
        completion_tokens: int | None = None
        cached_tokens: int | None = None
        cost_usd: float | None = None
        extra: dict | None = None

    @dataclass
    class FinalMetrics:
        total_prompt_tokens: int | None = None
        total_completion_tokens: int | None = None
        total_cached_tokens: int | None = None
        total_cost_usd: float | None = None
        total_steps: int | None = None
        extra: dict | None = None

    @dataclass
    class Step:
        step_id: int
        source: str
        message: str | list
        timestamp: str | None = None
        model_name: str | None = None
        reasoning_effort: str | float | None = None
        reasoning_content: str | None = None
        tool_calls: list | None = None
        observation: dict | None = None
        metrics: Metrics | None = None
        is_copied_context: bool | None = None
        llm_call_count: int | None = None
        extra: dict | None = None

    @dataclass
    class Trajectory:
        schema_version: str
        agent: dict
        steps: list[Step]
        session_id: str | None = None
        trajectory_id: str | None = None
        notes: str | None = None
        final_metrics: FinalMetrics | None = None
        continued_trajectory_ref: str | None = None
        extra: dict | None = None
        subagent_trajectories: list["Trajectory"] | None = None

        @classmethod
        def model_validate(cls, data: dict) -> "Trajectory":
            if not isinstance(data, dict):
                raise ValueError("Trajectory must be a JSON object")
            valid_versions = {f"ATIF-v1.{minor}" for minor in range(9)}
            schema_version = data.get("schema_version", "ATIF-v1.8")
            if schema_version not in valid_versions:
                raise ValueError(f"Unsupported schema_version: {schema_version!r}")
            agent_info = data.get("agent")
            if not isinstance(agent_info, dict) or not agent_info.get("name") or not agent_info.get("version"):
                raise ValueError("Trajectory.agent requires name and version")
            raw_steps = data.get("steps")
            if not isinstance(raw_steps, list) or not raw_steps:
                raise ValueError("Trajectory.steps must be a non-empty list")
            steps: list[Step] = []
            for idx, raw_step in enumerate(raw_steps):
                if not isinstance(raw_step, dict):
                    raise ValueError(f"steps[{idx}] must be an object")
                step_id = raw_step.get("step_id")
                if step_id != idx + 1:
                    raise ValueError(f"steps[{idx}].step_id expected {idx + 1}, got {step_id}")
                source = raw_step.get("source")
                if source not in ("system", "user", "agent"):
                    raise ValueError(f"Invalid step source: {source!r}")
                if "message" not in raw_step:
                    raise ValueError(f"steps[{idx}].message is required")
                raw_metrics = raw_step.get("metrics")
                if source != "agent" and any(
                    raw_step.get(field) is not None
                    for field in ("model_name", "reasoning_effort", "reasoning_content", "tool_calls", "metrics")
                ):
                    raise ValueError(f"Agent-only fields set on {source} step")
                if raw_step.get("llm_call_count") == 0 and source == "agent":
                    if raw_metrics is not None or raw_step.get("reasoning_content") is not None:
                        raise ValueError("llm_call_count == 0 forbids metrics and reasoning_content")
                tool_calls = raw_step.get("tool_calls")
                observation = raw_step.get("observation")
                if observation is not None:
                    call_ids = {tc["tool_call_id"] for tc in (tool_calls or [])}
                    for obs_result in observation.get("results", []):
                        source_call_id = obs_result.get("source_call_id")
                        if source_call_id is not None and source_call_id not in call_ids:
                            raise ValueError(f"Unknown source_call_id {source_call_id!r}")
                metrics = (
                    Metrics(
                        prompt_tokens=raw_metrics.get("prompt_tokens"),
                        completion_tokens=raw_metrics.get("completion_tokens"),
                        cached_tokens=raw_metrics.get("cached_tokens"),
                        cost_usd=raw_metrics.get("cost_usd"),
                        extra=raw_metrics.get("extra"),
                    )
                    if isinstance(raw_metrics, dict)
                    else None
                )
                steps.append(
                    Step(
                        step_id=step_id,
                        source=source,
                        message=raw_step["message"],
                        timestamp=raw_step.get("timestamp"),
                        model_name=raw_step.get("model_name"),
                        reasoning_effort=raw_step.get("reasoning_effort"),
                        reasoning_content=raw_step.get("reasoning_content"),
                        tool_calls=tool_calls,
                        observation=observation,
                        metrics=metrics,
                        is_copied_context=raw_step.get("is_copied_context"),
                        llm_call_count=raw_step.get("llm_call_count"),
                        extra=raw_step.get("extra"),
                    )
                )

            raw_final = data.get("final_metrics")
            final_metrics = (
                FinalMetrics(
                    total_prompt_tokens=raw_final.get("total_prompt_tokens"),
                    total_completion_tokens=raw_final.get("total_completion_tokens"),
                    total_cached_tokens=raw_final.get("total_cached_tokens"),
                    total_cost_usd=raw_final.get("total_cost_usd"),
                    total_steps=raw_final.get("total_steps"),
                    extra=raw_final.get("extra"),
                )
                if isinstance(raw_final, dict)
                else None
            )

            raw_subs = data.get("subagent_trajectories")
            subagents: list[Trajectory] | None = None
            if raw_subs is not None:
                if not isinstance(raw_subs, list):
                    raise ValueError("subagent_trajectories must be a list")
                seen_ids: set[str] = set()
                subagents = []
                for idx, raw_sub in enumerate(raw_subs):
                    sub = cls.model_validate(raw_sub)
                    if not sub.trajectory_id:
                        raise ValueError(f"subagent_trajectories[{idx}].trajectory_id is required")
                    if sub.trajectory_id in seen_ids:
                        raise ValueError(f"Duplicate subagent trajectory_id {sub.trajectory_id!r}")
                    seen_ids.add(sub.trajectory_id)
                    subagents.append(sub)

            return cls(
                schema_version=schema_version,
                session_id=data.get("session_id"),
                trajectory_id=data.get("trajectory_id"),
                agent=agent_info,
                steps=steps,
                notes=data.get("notes"),
                final_metrics=final_metrics,
                continued_trajectory_ref=data.get("continued_trajectory_ref"),
                extra=data.get("extra"),
                subagent_trajectories=subagents,
            )

    class BaseInstalledAgent:
        capabilities = AgentCapabilities()

        def __init__(self, logs_dir: Path | None = None, *args, **kwargs):
            self.logs_dir = Path(logs_dir) if logs_dir is not None else Path("/tmp/harbor-agent-logs")
            self._extra_env = dict(kwargs.get("extra_env") or {})
            self.model_name = kwargs.get("model_name")
            self._version = kwargs.get("version")

        def _get_env(self, name: str) -> str | None:
            if name in self._extra_env:
                return self._extra_env[name]
            return os.environ.get(name)

        def get_version_command(self) -> str | None:
            return None

        def parse_version(self, stdout: str) -> str:
            return stdout.strip()

        async def exec_as_agent(
            self,
            environment,
            command: str,
            env: dict[str, str] | None = None,
            cwd: str | None = None,
            timeout_sec: int | None = None,
        ):
            if hasattr(environment, "exec"):
                await environment.exec(command=command, cwd=cwd, env=env, timeout_sec=timeout_sec)
            else:
                environment.command = command
                environment.env = env

        async def exec_as_root(
            self,
            environment,
            command: str,
            env: dict[str, str] | None = None,
            cwd: str | None = None,
            timeout_sec: int | None = None,
        ):
            if hasattr(environment, "exec"):
                await environment.exec(
                    command=command, cwd=cwd, user="root", env=env, timeout_sec=timeout_sec
                )
            else:
                environment.command = command
                environment.env = env

        async def ensure_system_dependencies(self, environment, packages: tuple[str, ...]) -> None:
            if hasattr(environment, "exec"):
                await environment.exec(command=f"ensure_system_dependencies {' '.join(packages)}", user="root")

        async def _upload_config_text(
            self, environment, *, content: str, remote_path: str, filename: str
        ) -> None:
            self.logs_dir.mkdir(parents=True, exist_ok=True)
            local = self.logs_dir / filename
            local.write_text(content, encoding="utf-8")
            if hasattr(environment, "upload_file"):
                await environment.upload_file(local, remote_path)

    sys.modules["harbor.agents.capabilities"].AgentCapabilities = AgentCapabilities
    sys.modules["harbor.agents.installed.base"].BaseInstalledAgent = BaseInstalledAgent
    sys.modules["harbor.agents.installed.base"].with_prompt_template = lambda fn: fn
    sys.modules["harbor.environments.base"].BaseEnvironment = object
    sys.modules["harbor.models.agent.context"].AgentContext = AgentContext
    sys.modules["harbor.models.trajectories"].Trajectory = Trajectory
    sys.modules["harbor.models.trajectories"].Step = Step
    traj_mod = types.ModuleType("harbor.models.trajectories.trajectory")
    traj_mod.Trajectory = Trajectory
    sys.modules["harbor.models.trajectories.trajectory"] = traj_mod
    sys.modules["harbor.models.trial.paths"].EnvironmentPaths = types.SimpleNamespace(
        agent_dir=PurePosixPath("/logs/agent"),
    )


try:
    import harbor  # noqa: F401
    HAVE_REAL_HARBOR = True
except ModuleNotFoundError:
    HAVE_REAL_HARBOR = False
    install_harbor_stubs()

sys.path.insert(0, str(PurePosixPath(__file__).parent))
agent_module = importlib.import_module("plurnk_agent")
from harbor.models.agent.context import AgentContext  # noqa: E402
from harbor.models.trajectories import Trajectory  # noqa: E402

ROUTE = "fireworks-ai/accounts/fireworks/models/kimi-k3"
_PIPEFAIL_PREFIX = "(set -o pipefail) 2>/dev/null && set -o pipefail; "

_POSIX_TOOLS = (
    "[", "awk", "bash", "cat", "chmod", "dirname", "env", "grep", "gzip", "ln",
    "mkdir", "mktemp", "node", "printf", "pwd", "rm", "sed", "sh",
    "sha256sum", "tar", "tee",
)


class RecordingEnvironment:
    default_user = None

    def __init__(self):
        self.command = ""
        self.env: dict[str, str] = {}
        self.user: str | int | None = None

    async def exec(self, command: str, user=None, env=None, cwd=None, timeout_sec=None):
        self.command = command.removeprefix(_PIPEFAIL_PREFIX)
        self.env = dict(env or {})
        self.user = user
        return types.SimpleNamespace(return_code=0, stdout="", stderr="")


def make_agent(logs_dir: Path | None = None, *, client_version=None, service_version=None, node_dist_url=None, **extra_env):
    return agent_module.PlurnkAgent(
        logs_dir=logs_dir or Path("/tmp/plurnk-harbor-test-logs"),
        client_version=client_version,
        service_version=service_version,
        node_dist_url=node_dist_url,
        extra_env=extra_env,
    )


def build_isolated_sys_bin(target: Path, *, exclude: set[str] | None = None) -> Path:
    """Create a PATH directory with POSIX tools only (no host apt-get/apk/dnf/yum)."""
    target.mkdir(parents=True, exist_ok=True)
    omitted = exclude or set()
    for tool in _POSIX_TOOLS:
        if tool in omitted:
            continue
        resolved = shutil.which(tool)
        if resolved:
            (target / tool).symlink_to(resolved)
    return target


class AgentCapabilitiesAndVersionTest(unittest.TestCase):
    """{§frontier-evidence}: Harbor capability declaration and CLI version probing."""

    def test_declares_atif_capability_without_legacy_override(self):
        from harbor.agents.capabilities import AgentCapabilities

        self.assertIsInstance(agent_module.PlurnkAgent.capabilities, AgentCapabilities)
        self.assertTrue(agent_module.PlurnkAgent.capabilities.atif)

    def test_version_command_and_semver_parsing(self):
        instance = make_agent()
        self.assertEqual(instance.get_version_command(), "plurnk --version")
        self.assertEqual(instance.parse_version("14.9.1 (6187a26)\n"), "14.9.1")
        self.assertEqual(instance.parse_version("14.10.0-rc.1 (abcdef0)\n"), "14.10.0-rc.1")


class PlainTaskTreeTest(unittest.TestCase):
    """{§frontier-evidence} {§config-carry}: plain-tree membership and unattended posture carriage."""

    def test_run_admits_the_tree_only_outside_a_repository(self):
        environment = RecordingEnvironment()
        asyncio.run(make_agent(PLURNK_MODEL="test", PLURNK_MODEL_test=ROUTE).run("task", environment, AgentContext()))
        command = environment.command
        guard = command.index('if ! git -C "$PWD" rev-parse --show-toplevel')
        self.assertIn('PLURNK_MEMBERS_task="${PWD#/}/**"', command)
        self.assertIn('plurnk --json --yolo --auto --project-root "$project_root" --timeout-ms', command)
        self.assertIn('plurnk-service share "$db_dest" "$trajectory" --format=atif', command)
        self.assertLess(guard, command.index("plurnk-service start"), "membership is decided before the daemon boots")
        self.assertNotIn("git init", command, "the harness never turns a task tree into a repository")
        self.assertEqual(environment.env["PLURNK_MODEL"], "test")
        self.assertEqual(environment.env["PLURNK_SERVICE_DB_PATH"], "/logs/agent/plurnk.db")
        self.assertEqual(environment.env["PLURNK_SCHEMES_HTTP_ENABLED"], "0")

    def test_unattended_posture_defaults_and_explicit_overrides(self):
        ambient_clean = {
            k: v
            for k, v in os.environ.items()
            if k not in ("PLURNK_EXECS_PLURNK_QUESTION", "PLURNK_SERVICE_PROPOSALS")
        }
        for question_override, proposals_override in (
            (None, None),
            ("1", "review"),
            ("false", "reject"),
        ):
            extra_env = {"PLURNK_MODEL": "test", "PLURNK_MODEL_test": ROUTE}
            if question_override is not None:
                extra_env["PLURNK_EXECS_PLURNK_QUESTION"] = question_override
            if proposals_override is not None:
                extra_env["PLURNK_SERVICE_PROPOSALS"] = proposals_override
            environment = RecordingEnvironment()
            with patch.dict(os.environ, ambient_clean, clear=True), \
                 patch.object(agent_module, "_operator_env", return_value={}):
                asyncio.run(make_agent(**extra_env).run("task", environment, AgentContext()))
            self.assertEqual(
                environment.env["PLURNK_EXECS_PLURNK_QUESTION"],
                "0" if question_override is None else question_override,
            )
            self.assertEqual(
                environment.env["PLURNK_SERVICE_PROPOSALS"],
                "accept" if proposals_override is None else proposals_override,
            )

    def test_operator_env_overrides_defaults_when_process_and_extra_env_unset(self):
        ambient_clean = {
            k: v
            for k, v in os.environ.items()
            if k not in ("PLURNK_EXECS_PLURNK_QUESTION", "PLURNK_SERVICE_PROPOSALS")
        }
        environment = RecordingEnvironment()
        with patch.dict(os.environ, ambient_clean, clear=True), \
             patch.object(agent_module, "_operator_env", return_value={"PLURNK_SERVICE_PROPOSALS": "review"}):
            asyncio.run(
                make_agent(PLURNK_MODEL="test", PLURNK_MODEL_test=ROUTE).run("task", environment, AgentContext())
            )
        self.assertEqual(environment.env["PLURNK_EXECS_PLURNK_QUESTION"], "0")
        self.assertEqual(environment.env["PLURNK_SERVICE_PROPOSALS"], "review")


class InstallationEvidenceTest(unittest.TestCase):
    """{§frontier-evidence} {§config-carry}: verified Node 26 dist bootstrap and setup logs."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="plurnk-install-test-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.logs = self.root / "logs"
        self.apt = self.root / "apt"
        (self.apt / "sources.list.d").mkdir(parents=True)
        self.alpine_release = self.root / "etc-alpine-release"
        self.node_dir = self.root / "opt-plurnk-node"
        self.local_dir = self.root / "usr-local"
        self.curl_log = self.root / "curl-urls.log"
        self.fixture = (Path(__file__).parent / "fixtures" / "install-command.mjs").resolve()
        self.sys_bin = build_isolated_sys_bin(self.root / "sys-bin")
        self.bin = self.root / "bin"
        self.bin.mkdir()
        for name in ["apt-get", "curl", "git", "uname", "ldd"]:
            (self.bin / name).symlink_to(self.fixture)
        self.command = self._render_install_command()
        self.env = {
            **os.environ,
            "DEBIAN_FRONTEND": "noninteractive",
            "TEST_CURL_LOG": str(self.curl_log),
            "PATH": f"{self.bin}:{self.sys_bin}",
        }

    def _render_install_command(self, **agent_kwargs) -> str:
        environment = RecordingEnvironment()
        with patch.object(agent_module.EnvironmentPaths, "agent_dir", self.logs), \
             patch.object(agent_module, "APT_DIR", self.apt), \
             patch.object(agent_module, "ALPINE_RELEASE_PATH", self.alpine_release), \
             patch.object(agent_module, "NODE_INSTALL_DIR", self.node_dir), \
             patch.object(agent_module, "LOCAL_PREFIX_DIR", self.local_dir):
            asyncio.run(make_agent(self.logs, **agent_kwargs).install(environment))
        return environment.command

    def start(self, command: str | None = None, **env):
        process = subprocess.Popen(
            ["bash", "-c", command or self.command],
            cwd=self.root,
            env={**self.env, **env},
            start_new_session=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )

        def cleanup():
            if process.poll() is None:
                os.killpg(process.pid, signal.SIGKILL)
            process.communicate(timeout=10)

        self.addCleanup(cleanup)
        return process

    def test_install_never_uses_nodesource_and_verifies_cli_versions(self):
        self.assertNotIn("nodesource", self.command)
        self.assertNotIn("setup_26.x", self.command)
        self.assertIn("SHASUMS256.txt", self.command)
        self.assertIn("plurnk --version", self.command)
        self.assertIn("plurnk-service --version", self.command)

    def test_success_retains_both_streams_unpacks_verified_glibc_tarball_and_symlinks(self):
        command = self._render_install_command(
            client_version="14.9.1",
            service_version="14.9.1",
            node_dist_url="https://mirror.example/dist/v26",
        )
        process = self.start(command=command)
        stdout, stderr = process.communicate(timeout=15)
        self.assertEqual(process.returncode, 0, stderr)
        log = (self.logs / "setup" / "install.log").read_text()
        self.assertIn("apt-get update stdout", log)
        self.assertIn("apt-get update stderr", log)
        self.assertIn("apt-get install -y curl ca-certificates git tar libatomic1 stdout", log)
        self.assertIn("@plurnk/plurnk-service@14.9.1 @plurnk/plurnk@14.9.1 stdout", log)
        self.assertIn("14.9.1 (fixture)", log)
        self.assertIn("@plurnk/plurnk-service@14.9.1 fixture", log)
        self.assertIn("plurnk setup: exit 0", log)
        self.assertEqual(stdout, log)
        urls = self.curl_log.read_text().splitlines()
        self.assertEqual(
            urls,
            [
                "https://mirror.example/dist/v26/SHASUMS256.txt",
                "https://mirror.example/dist/v26/node-v26.15.1-linux-x64.tar.gz",
            ],
        )
        for tool in ("node", "npm", "npx"):
            link = self.local_dir / "bin" / tool
            self.assertTrue(link.is_symlink(), f"{link} must be a symlink")
            self.assertEqual(link.resolve(), (self.node_dir / "bin" / tool).resolve())
        self.assertTrue((self.local_dir / "bin" / "plurnk").is_file())
        self.assertTrue((self.local_dir / "bin" / "plurnk-service").is_file())

    def test_arm64_glibc_selects_linux_arm64_tarball(self):
        process = self.start(TEST_UNAME_M="aarch64")
        _, stderr = process.communicate(timeout=15)
        self.assertEqual(process.returncode, 0, stderr)
        urls = self.curl_log.read_text().splitlines()
        self.assertEqual(
            urls,
            [
                "https://nodejs.org/dist/latest-v26.x/SHASUMS256.txt",
                "https://nodejs.org/dist/latest-v26.x/node-v26.15.1-linux-arm64.tar.gz",
            ],
        )

    def test_alpine_apk_and_musl_select_musl_tarball_and_install_cxx_runtime_libs(self):
        apk_bin = self.root / "apk-bin"
        apk_bin.mkdir()
        for name in ["apk", "curl", "git", "uname", "ldd"]:
            (apk_bin / name).symlink_to(self.fixture)
        self.alpine_release.write_text("3.21.0\n")
        process = self.start(PATH=f"{apk_bin}:{self.sys_bin}", TEST_LIBC="musl")
        _, stderr = process.communicate(timeout=15)
        self.assertEqual(process.returncode, 0, stderr)
        log = (self.logs / "setup" / "install.log").read_text()
        self.assertIn("apk add --no-cache bash curl ca-certificates git tar libstdc++ libgcc libatomic stdout", log)
        self.assertNotIn("apt-get", log)
        urls = self.curl_log.read_text().splitlines()
        self.assertEqual(
            urls,
            [
                "https://nodejs.org/dist/latest-v26.x/SHASUMS256.txt",
                "https://nodejs.org/dist/latest-v26.x/node-v26.15.1-linux-x64-musl.tar.gz",
            ],
        )

    def test_dnf_and_packageless_fallback_paths(self):
        dnf_bin = self.root / "dnf-bin"
        dnf_bin.mkdir()
        for name in ["dnf", "curl", "git", "uname", "ldd"]:
            (dnf_bin / name).symlink_to(self.fixture)
        process = self.start(PATH=f"{dnf_bin}:{self.sys_bin}")
        _, stderr = process.communicate(timeout=15)
        self.assertEqual(process.returncode, 0, stderr)
        self.assertIn(
            "dnf install -y curl ca-certificates git tar libatomic stdout",
            (self.logs / "setup" / "install.log").read_text(),
        )

        fallback_bin = self.root / "fallback-bin"
        fallback_bin.mkdir()
        for name in ["curl", "git", "uname", "ldd"]:
            (fallback_bin / name).symlink_to(self.fixture)
        process = self.start(PATH=f"{fallback_bin}:{self.sys_bin}")
        _, stderr = process.communicate(timeout=15)
        self.assertEqual(process.returncode, 0, stderr)

        missing_git_bin = self.root / "missing-git-bin"
        missing_git_bin.mkdir()
        for name in ["curl", "uname", "ldd"]:
            (missing_git_bin / name).symlink_to(self.fixture)
        process = self.start(PATH=f"{missing_git_bin}:{self.sys_bin}")
        process.communicate(timeout=15)
        self.assertNotEqual(process.returncode, 0)
        self.assertIn("missing prerequisite git", (self.logs / "setup" / "install.log").read_text())

    def test_sha256_mismatch_aborts_before_unpack_and_npm_install(self):
        process = self.start(TEST_BAD_SHA256="1")
        process.communicate(timeout=15)
        self.assertEqual(process.returncode, 1)
        log = (self.logs / "setup" / "install.log").read_text()
        self.assertIn("SHA-256 mismatch for node-v26.15.1-linux-x64.tar.gz", log)
        self.assertIn("plurnk setup: exit 1", log)
        self.assertNotIn("npm install", log)
        self.assertFalse(self.node_dir.exists())
        self.assertFalse((self.local_dir / "bin" / "plurnk").exists())

    def test_official_archives_use_https_without_changing_suites_or_third_party_sources(self):
        sources = {
            self.apt / "sources.list": "deb http://archive.ubuntu.com/ubuntu noble main\n",
            self.apt / "sources.list.d" / "ubuntu.sources": "Types: deb\nURIs: http://security.ubuntu.com/ubuntu\nSuites: noble-security\n",
            self.apt / "sources.list.d" / "debian.sources": "URIs: http://deb.debian.org/debian http://security.debian.org/debian-security\nSuites: bookworm bookworm-security\n",
            self.apt / "sources.list.d" / "custom.list": "deb http://example.org/repo stable main\n",
        }
        for path, content in sources.items():
            path.write_text(content)
        process = self.start()
        process.communicate(timeout=15)
        self.assertEqual(process.returncode, 0)
        for path, content in sources.items():
            expected = content if path.name == "custom.list" else content.replace("http://", "https://")
            self.assertEqual(path.read_text(), expected)

    def test_failure_retains_exit_status_and_does_not_run_later_steps(self):
        process = self.start(TEST_SETUP_FAIL="1")
        process.communicate(timeout=10)
        self.assertEqual(process.returncode, 7)
        log = (self.logs / "setup" / "install.log").read_text()
        self.assertIn("apt-get update stderr", log)
        self.assertIn("plurnk setup: exit 7", log)
        self.assertNotIn("npm install", log)

    def test_cancellation_retains_live_output_without_a_completion_claim(self):
        process = self.start(TEST_SETUP_HANG="1")
        log_path = self.logs / "setup" / "install.log"
        deadline = time.monotonic() + 5
        while not log_path.exists() or "apt-get update stderr" not in log_path.read_text():
            self.assertIsNone(process.poll())
            self.assertLess(time.monotonic(), deadline, "setup output did not become durable while running")
            time.sleep(0.01)
        os.killpg(process.pid, signal.SIGTERM)
        process.communicate(timeout=10)
        self.assertNotEqual(process.returncode, 0)
        log = log_path.read_text()
        self.assertIn("apt-get update stdout", log)
        self.assertIn("apt-get update stderr", log)
        self.assertNotIn("plurnk setup: exit 0", log)


class ExecutionAndTrajectoryTest(unittest.TestCase):
    """{§frontier-evidence} {§atif-trajectory-export}: shell execution, ATIF export, and AgentContext accounting."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="plurnk-harbor-test-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.task = self.root / "app"
        self.task.mkdir()
        self.logs = self.root / "logs"
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        for name, source in [("plurnk", "client.mjs"), ("plurnk-service", "daemon.mjs")]:
            executable = bin_dir / name
            executable.write_bytes((Path(__file__).parent / "fixtures" / source).read_bytes())
            executable.chmod(0o755)
        self.agent_instance = make_agent(self.logs, PLURNK_MODEL="test", PLURNK_MODEL_test=ROUTE)
        environment = RecordingEnvironment()
        with patch.object(agent_module.EnvironmentPaths, "agent_dir", self.logs):
            asyncio.run(self.agent_instance.run("unaltered task", environment, AgentContext()))
        self.command = environment.command
        self.env = {**os.environ, **environment.env, "PATH": f"{bin_dir}:{os.environ['PATH']}"}
        self.env.pop("PLURNK_MEMBERS_task", None)
        self.env.pop("PLURNK_MEMBERS_ENABLED", None)

    def start(self, **env):
        process = subprocess.Popen(
            ["bash", "-c", self.command],
            cwd=self.task,
            env={**self.env, **env},
            start_new_session=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )

        def cleanup():
            if process.poll() is None:
                os.killpg(process.pid, signal.SIGKILL)
            process.communicate(timeout=10)

        self.addCleanup(cleanup)
        return process

    def read_evidence(self):
        with closing(sqlite3.connect(self.logs / "plurnk.db")) as db:
            self.assertEqual(db.execute("PRAGMA integrity_check").fetchone(), ("ok",))
            self.assertEqual(db.execute("SELECT body FROM evidence").fetchall(), [("committed before termination",)])

    def assert_valid_trajectory_and_context(self):
        trajectory_path = self.logs / "trajectory.json"
        self.assertTrue(trajectory_path.is_file(), "cleanup() must export /logs/agent/trajectory.json")
        payload = json.loads(trajectory_path.read_text(encoding="utf-8"))
        validated = Trajectory.model_validate(payload)
        self.assertEqual(validated.schema_version, "ATIF-v1.7")
        self.assertEqual(len(validated.subagent_trajectories or []), 1)

        context = AgentContext()
        self.agent_instance.populate_context_post_run(context)
        # Root step: 1200 prompt (800 cached), 150 completion; subagent step: 500 prompt (200 cached), 50 completion.
        self.assertEqual(context.n_input_tokens, 1700)
        self.assertEqual(context.n_output_tokens, 200)
        self.assertEqual(context.n_cache_tokens, 1000)
        self.assertAlmostEqual(context.cost_usd, 0.02)

        if HAVE_REAL_HARBOR:
            from harbor.utils.trajectory_utils import load_model_usage_from_trajectory

            model_usage = load_model_usage_from_trajectory(trajectory_path)
            self.assertIsNotNone(model_usage)
            usage = model_usage[ROUTE]
            self.assertEqual(usage.n_input_tokens, context.n_input_tokens)
            self.assertEqual(usage.n_output_tokens, context.n_output_tokens)
            self.assertEqual(usage.n_cache_tokens, context.n_cache_tokens)
            self.assertAlmostEqual(usage.cost_usd, context.cost_usd)

    def test_plain_tree_uses_container_root_scoped_membership_yolo_auto_and_exports_atif(self):
        process = self.start(TEST_CLIENT_EXIT="0")
        _, stderr = process.communicate(timeout=10)
        self.assertEqual(process.returncode, 0, stderr)
        record = json.loads((self.logs / "plurnk.json").read_text())
        self.assertIn("--json", record["args"])
        self.assertIn("--yolo", record["args"])
        self.assertIn("--auto", record["args"])
        self.assertEqual(record["args"][record["args"].index("--project-root") + 1], "/")
        self.assertEqual(record["members"], f"{str(self.task).lstrip('/')}/**")
        self.assertEqual(record["enabled"], "1")
        self.assertEqual(record["proposals"], "accept")
        self.assertEqual(record["question"], "0")
        self.assertEqual(record["args"][-1], "unaltered task")
        self.read_evidence()
        self.assert_valid_trajectory_and_context()

    def test_repository_preserves_git_membership_records_client_failure_and_exports_atif(self):
        subprocess.run(["git", "init", "-q", str(self.task)], check=True)
        process = self.start(TEST_CLIENT_EXIT="9")
        _, stderr = process.communicate(timeout=10)
        self.assertEqual(process.returncode, 0, stderr)
        record = json.loads((self.logs / "plurnk.json").read_text())
        self.assertEqual(record["args"][record["args"].index("--project-root") + 1], str(self.task))
        self.assertIsNone(record["members"])
        self.assertEqual((self.logs / "client-exit-code.txt").read_text().strip(), "9")
        self.read_evidence()
        self.assert_valid_trajectory_and_context()

    def assert_signal_retains_database(self, sig):
        process = self.start()
        record = self.logs / "plurnk.json"
        deadline = time.monotonic() + 10
        while not record.exists() or record.stat().st_size == 0:
            self.assertIsNone(process.poll(), "the driver exited before its client ran")
            self.assertLess(time.monotonic(), deadline, "client readiness deadline")
            time.sleep(0.01)
        os.killpg(process.pid, sig)
        process.communicate(timeout=10)
        self.assertIn(process.returncode, [-sig, 128 + sig])
        self.read_evidence()

    def test_sigterm_retains_database_and_exports_atif_trajectory(self):
        self.assert_signal_retains_database(signal.SIGTERM)
        self.assert_valid_trajectory_and_context()

    def test_sigkill_retains_database_and_wal(self):
        self.assert_signal_retains_database(signal.SIGKILL)

    def test_daemon_failure_is_not_a_successful_trial(self):
        process = self.start(TEST_BOOT_FAIL="1")
        _, stderr = process.communicate(timeout=10)
        self.assertEqual(process.returncode, 7)
        self.assertIn("daemon did not become ready", stderr)
        self.assertFalse((self.logs / "plurnk.json").exists())
        self.assertFalse((self.logs / "trajectory.json").exists())

    def test_populate_context_post_run_handles_missing_gap_and_invalid_trajectories(self):
        self.logs.mkdir(parents=True, exist_ok=True)
        missing_ctx = AgentContext()
        self.agent_instance.populate_context_post_run(missing_ctx)
        self.assertTrue(missing_ctx.is_empty())

        gap_trajectory = {
            "schema_version": "ATIF-v1.7",
            "session_id": "gap-session",
            "agent": {"name": "plurnk", "version": "14.9.1"},
            "steps": [
                {
                    "step_id": 1,
                    "timestamp": "2026-12-29T12:00:00Z",
                    "source": "system",
                    "message": "Session initialized with no recorded turns.",
                }
            ],
            "final_metrics": {"total_steps": 1},
            "extra": {"partial": True},
        }
        trajectory_path = self.logs / "trajectory.json"
        trajectory_path.write_text(json.dumps(gap_trajectory), encoding="utf-8")
        gap_ctx = AgentContext()
        self.agent_instance.populate_context_post_run(gap_ctx)
        self.assertIsNone(gap_ctx.n_input_tokens)
        self.assertIsNone(gap_ctx.n_output_tokens)
        self.assertIsNone(gap_ctx.n_cache_tokens)
        self.assertIsNone(gap_ctx.cost_usd)

        trajectory_path.write_text(json.dumps({"schema_version": "ATIF-v1.7", "steps": []}), encoding="utf-8")
        with self.assertRaises(ValueError):
            self.agent_instance.populate_context_post_run(AgentContext())


if __name__ == "__main__":
    unittest.main()
