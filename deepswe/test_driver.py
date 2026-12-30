import asyncio
import importlib
import os
import shlex
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import types
import unittest
from pathlib import Path, PurePosixPath
from unittest.mock import patch


def install_pier_stubs() -> None:
    module_names = [
        "pier",
        "pier.agents",
        "pier.agents.installed",
        "pier.agents.installed.base",
        "pier.environments",
        "pier.environments.base",
        "pier.models",
        "pier.models.agent",
        "pier.models.agent.context",
        "pier.models.agent.install",
        "pier.models.agent.network",
        "pier.models.trial",
        "pier.models.trial.paths",
    ]
    for name in module_names:
        sys.modules[name] = types.ModuleType(name)

    class BaseInstalledAgent:
        def __init__(self, *args, **kwargs):
            self._version = "test"
            self._extra_env = dict(kwargs.get("extra_env") or {})

        def build_process_env(self, env):
            return env

        async def exec_as_agent(self, environment, command, env):
            environment.command = command
            environment.env = env

        def _get_env(self, name):
            return self._extra_env.get(name)

    class AgentInstallSpec:
        def __init__(self, **kwargs):
            self.__dict__.update(kwargs)

    class InstallStep:
        def __init__(self, **kwargs):
            self.__dict__.update(kwargs)

    class NetworkAllowlist:
        def __init__(self, domains):
            self.domains = domains

    sys.modules["pier.agents.installed.base"].BaseInstalledAgent = BaseInstalledAgent
    sys.modules["pier.agents.installed.base"].with_prompt_template = lambda fn: fn
    sys.modules["pier.environments.base"].BaseEnvironment = object
    sys.modules["pier.models.agent.context"].AgentContext = object
    sys.modules["pier.models.agent.install"].AgentInstallSpec = AgentInstallSpec
    sys.modules["pier.models.agent.install"].InstallStep = InstallStep
    sys.modules["pier.models.agent.network"].NetworkAllowlist = NetworkAllowlist
    sys.modules["pier.models.trial.paths"].EnvironmentPaths = types.SimpleNamespace(
        agent_dir=PurePosixPath("/logs/agent"),
    )


install_pier_stubs()
sys.path.insert(0, str(PurePosixPath(__file__).parent))
driver = importlib.import_module("driver")

_POSIX_TOOLS = (
    "[", "awk", "bash", "cat", "chmod", "dirname", "env", "grep", "gzip", "ln",
    "mkdir", "mktemp", "node", "printf", "pwd", "rm", "sed", "sh",
    "sha256sum", "tar", "tee",
)


class DriverContractTest(unittest.TestCase):
    def test_install_uses_exact_requested_versions_and_verifies_cli_versions(self):
        agent = driver.PlurnkAgent(client_version="14.9.1", service_version="14.9.1")
        spec = agent.install_spec()
        command = spec.steps[0].run

        self.assertIn("@plurnk/plurnk-service@14.9.1", command)
        self.assertIn("@plurnk/plurnk@14.9.1", command)
        self.assertNotIn("@latest", command)
        self.assertNotIn("nodesource", command)
        self.assertNotIn("setup_26.x", command)
        self.assertIn("SHASUMS256.txt", command)
        self.assertIn("plurnk --version", command)
        self.assertIn("plurnk-service --version", command)
        self.assertEqual(spec.verification_command, "plurnk --version && plurnk-service --version")

    def test_install_disables_registry_audit_requests(self):
        command = driver.PlurnkAgent().install_spec().steps[0].run
        self.assertIn("npm install -g --ignore-scripts --no-audit --no-fund ", command)

    def test_install_provisions_git_identity(self):
        # #460: the DeepSWE environment ships no git identity; provisioning a neutral
        # one is harness setup, so models stop hand-configuring before the mandated commit.
        command = driver.PlurnkAgent().install_spec().steps[0].run

        self.assertIn("git config --system user.name plurnk-candidate", command)
        self.assertIn("git config --system user.email candidate@plurnk.invalid", command)

    def test_install_executes_verified_glibc_and_alpine_musl_bootstrap_and_rejects_bad_sha256(self):
        fixture = (Path(__file__).resolve().parent.parent / "terminal_bench" / "fixtures" / "install-command.mjs")
        with tempfile.TemporaryDirectory(prefix="plurnk-pier-install-") as directory:
            root = Path(directory)
            sys_bin = root / "sys-bin"
            sys_bin.mkdir()
            for tool in _POSIX_TOOLS:
                resolved = shutil.which(tool)
                if resolved:
                    (sys_bin / tool).symlink_to(resolved)

            node_dir = root / "opt-node"
            local_dir = root / "usr-local"
            alpine_release = root / "etc-alpine-release"
            curl_log = root / "curl.log"

            with patch.object(driver, "NODE_INSTALL_DIR", node_dir), \
                 patch.object(driver, "LOCAL_PREFIX_DIR", local_dir), \
                 patch.object(driver, "ALPINE_RELEASE_PATH", alpine_release):
                command = driver.PlurnkAgent(
                    client_version="14.9.1",
                    service_version="14.9.1",
                    node_dist_url="https://mirror.example/node26",
                ).install_spec().steps[0].run

            # Glibc + apt-get path
            apt_bin = root / "apt-bin"
            apt_bin.mkdir()
            for name in ("apt-get", "curl", "git", "uname", "ldd"):
                (apt_bin / name).symlink_to(fixture)
            result = subprocess.run(
                ["sh", "-c", command],
                env={**os.environ, "PATH": f"{apt_bin}:{sys_bin}", "TEST_CURL_LOG": str(curl_log)},
                capture_output=True,
                text=True,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(
                curl_log.read_text().splitlines(),
                [
                    "https://mirror.example/node26/SHASUMS256.txt",
                    "https://mirror.example/node26/node-v26.15.1-linux-x64.tar.gz",
                ],
            )
            self.assertTrue((local_dir / "bin" / "node").is_symlink())
            self.assertTrue((local_dir / "bin" / "plurnk").is_file())

            # Alpine/musl + apk path
            curl_log.unlink()
            apk_bin = root / "apk-bin"
            apk_bin.mkdir()
            for name in ("apk", "curl", "git", "uname", "ldd"):
                (apk_bin / name).symlink_to(fixture)
            alpine_release.write_text("3.21.0\n")
            result = subprocess.run(
                ["sh", "-c", command],
                env={
                    **os.environ,
                    "PATH": f"{apk_bin}:{sys_bin}",
                    "TEST_CURL_LOG": str(curl_log),
                    "TEST_LIBC": "musl",
                },
                capture_output=True,
                text=True,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("apk add --no-cache bash curl ca-certificates git tar libstdc++ libgcc libatomic stdout", result.stdout)
            self.assertEqual(
                curl_log.read_text().splitlines(),
                [
                    "https://mirror.example/node26/SHASUMS256.txt",
                    "https://mirror.example/node26/node-v26.15.1-linux-x64-musl.tar.gz",
                ],
            )

            # SHA-256 mismatch failure
            shutil.rmtree(node_dir)
            shutil.rmtree(local_dir)
            bad = subprocess.run(
                ["sh", "-c", command],
                env={
                    **os.environ,
                    "PATH": f"{apk_bin}:{sys_bin}",
                    "TEST_LIBC": "musl",
                    "TEST_BAD_SHA256": "1",
                },
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(bad.returncode, 0)
            self.assertIn("SHA-256 mismatch", bad.stderr)
            self.assertFalse(node_dir.exists())

    def test_snapshot_is_wal_safe_and_has_no_copy_fallback(self):
        agent = driver.PlurnkAgent()
        environment = types.SimpleNamespace()

        asyncio.run(agent.run("task", environment, object()))

        self.assertIn("plurnk --json --yolo ", environment.command)
        self.assertNotIn(" --auto ", environment.command)
        self.assertIn("backup(source, process.argv[2])", environment.command)
        self.assertIn('${XDG_DATA_HOME:-$HOME/.local/share}/plurnk/plurnk.db', environment.command)
        self.assertNotIn("VACUUM INTO", environment.command)
        self.assertIn('snapshot_db "$DB" /logs/agent/plurnk.db', environment.command)
        self.assertNotRegex(environment.command, r"(?m)^cp ")

    def test_snapshot_includes_committed_wal_state(self):
        # Keep the fixture and oracle independent of the Node backup path under test.
        agent = driver.PlurnkAgent()
        environment = types.SimpleNamespace()
        asyncio.run(agent.run("task", environment, object()))
        snapshot_function = environment.command.split("plurnk-service start", 1)[0]

        with tempfile.TemporaryDirectory() as directory:
            source_path = Path(directory, "source.db")
            destination_path = Path(directory, "snapshot.db")
            source = sqlite3.connect(source_path)
            try:
                source.execute("PRAGMA journal_mode=WAL")
                source.execute("PRAGMA wal_autocheckpoint=0")
                source.execute("CREATE TABLE specimen(value TEXT)")
                source.execute("INSERT INTO specimen VALUES ('from-wal')")
                source.commit()
                self.assertTrue(Path(f"{source_path}-wal").exists())

                command = (
                    snapshot_function
                    + f"\nsnapshot_db {shlex.quote(str(source_path))} "
                    + shlex.quote(str(destination_path))
                )
                subprocess.run(["bash", "-c", command], check=True)
            finally:
                source.close()

            snapshot = sqlite3.connect(destination_path)
            try:
                row = snapshot.execute("SELECT value FROM specimen").fetchone()
            finally:
                snapshot.close()

            self.assertEqual(row, ("from-wal",))

    def test_network_allowlist_merges_runner_domains_and_base_url(self):
        agent = driver.PlurnkAgent(egress_domains="api.deepseek.com, openrouter.ai")
        agent._extra_env = {"PLURNK_BASEURL_local": "http://192.168.1.20:8080/v1"}

        self.assertEqual(
            agent.network_allowlist().domains,
            ["api.deepseek.com", "openrouter.ai", "192.168.1.20"],
        )

    def test_network_allowlist_fails_hard_without_model_egress(self):
        agent = driver.PlurnkAgent()

        with self.assertRaisesRegex(ValueError, "no model egress"):
            agent.network_allowlist()

    def test_run_env_enables_proxy_for_node_fetch(self):
        agent = driver.PlurnkAgent()
        environment = types.SimpleNamespace()

        asyncio.run(agent.run("task", environment, object()))

        self.assertEqual(environment.env["NODE_USE_ENV_PROXY"], "1")

    def test_instruction_rides_after_the_option_terminator(self):
        # A task instruction may open with '-' (markdown bullets): strict parseArgs
        # reads a bare dash positional as an unknown option, so the invocation must
        # terminate options with '--' before the prompt (ink-grid-box-layout, run 19-11-33).
        agent = driver.PlurnkAgent()
        environment = types.SimpleNamespace()

        asyncio.run(agent.run("- Update the display style property.", environment, object()))

        self.assertIn(" -- '- Update the display style property.' ", environment.command)

    def test_default_run_disables_web_and_states_an_accepting_disposition(self):
        agent = driver.PlurnkAgent()
        environment = types.SimpleNamespace()

        asyncio.run(agent.run("task", environment, object()))

        self.assertEqual(environment.env["PLURNK_SCHEMES_HTTP_ENABLED"], "0")
        self.assertIn("plurnk --json --yolo --project-root /app ", environment.command)
        self.assertNotIn("--proposals", environment.command)
        self.assertNotIn("--auto", environment.command)
        self.assertNotIn("--flags", environment.command)


if __name__ == "__main__":
    unittest.main()
