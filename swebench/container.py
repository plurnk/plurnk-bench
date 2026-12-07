"""Run one candidate inside Harbor's airgapped task environment; no agent loop or oracle."""

import asyncio
import importlib.metadata
import json
import logging
import shlex
import signal
import sys
from pathlib import Path

# {§swebench-evaluator} — the account the model's commands run as inside the task container. Every name the
# model can list is an ordinary plurnk host's: the account, its home, the install at /opt/plurnk, the state at
# /var/lib/plurnk; nothing says harness, agent or model.
MODEL_ACCOUNT = "plurnk"
MODEL_UID = 60007
MODEL_HOME = "/home/plurnk"


def redacted(message, env):
    for value in sorted(set(env.values()), key=len, reverse=True):
        if len(value) >= 8:
            message = message.replace(value, "[redacted]")
    return message


class EnvironmentFormatter(logging.Formatter):
    def __init__(self, env):
        super().__init__("Harbor %(levelname)s: %(message)s")
        self.env = env

    def format(self, record):
        return redacted(super().format(record), self.env)


def configuration(request):
    """Candidate data mounts never expose the benchmark checkout, and every container runs with no-network."""
    loopback = request.get("loopbackPorts", [])
    if not isinstance(loopback, list) or any(type(port) is not int or not (1 <= port <= 65535) for port in loopback):
        raise ValueError("loopbackPorts must be a list of TCP ports")
    proxy_origins = request.get("modelProxyOrigins", [])
    if not isinstance(proxy_origins, list) or any(not isinstance(origin, str) or not origin for origin in proxy_origins):
        raise ValueError("modelProxyOrigins must be a list of nonempty origin strings")
    if not loopback and not proxy_origins and not request.get("preflight", False):
        raise ValueError("a model run requires a loopback port or host Unix-socket model proxy")
    mounts = []
    for name, target, readonly in [
        ("runtime", "/opt/plurnk", True),
        ("repository", "/testbed", False),
        ("agent", "/var/lib/plurnk", False),
    ]:
        source = Path(request[name]).resolve(strict=True)
        if not source.is_dir():
            raise ValueError(f"{name} is not a directory")
        mounts.append({"type": "bind", "source": str(source), "target": target, "read_only": readonly})
    # {§swebench-evaluator} — the bundle is closed to the model's account; its node alone is exposed at an
    # ordinary path, so the node runtime and the model's shell find it without the bundle on PATH.
    node = Path(request["runtime"]).resolve(strict=True) / "bin" / "node"
    if not node.is_file():
        raise ValueError("runtime bundle has no bin/node")
    mounts.append({"type": "bind", "source": str(node), "target": "/usr/local/bin/node", "read_only": True})
    return mounts, {"network_mode": "no-network", "allowed_hosts": []}


def provisioning_command(request):
    owner = "$(id -u):$(id -g)" if request.get("argv", [])[:1] == ["pi"] else f"{MODEL_ACCOUNT}:{MODEL_ACCOUNT}"
    return (
        f'useradd --system --uid {MODEL_UID} --user-group --home-dir {MODEL_HOME} --shell /bin/bash {MODEL_ACCOUNT} 2>/dev/null; '
        f'getent passwd {MODEL_ACCOUNT} >/dev/null && mkdir -p {MODEL_HOME} && chown {MODEL_ACCOUNT}:{MODEL_ACCOUNT} {MODEL_HOME} && chmod 700 {MODEL_HOME} '
        f'&& chown -R {owner} /testbed && chmod -R g+w /testbed && find /testbed -type d -exec chmod g+s {{}} + '
        '&& chmod 700 /var/lib/plurnk && rm -rf /root/.cache'
    )


def candidate_argv(request):
    return [
        "/opt/plurnk/bin/node",
        *(["--import=/var/lib/plurnk/loopback.mjs"] if request.get("loopbackPorts") else []),
        *(["--import=/var/lib/plurnk/model-proxy.mjs"] if request.get("modelProxyOrigins") else []),
        "/opt/plurnk/runner.mjs",
        *request["argv"],
    ]


def candidate_shell_command(argv):
    return (
        "ulimit -c 0; umask 002; export SHELL=/bin/bash HOME=/root/.plurnk "
        "XDG_CONFIG_HOME=/root/.plurnk/.config "
        "XDG_DATA_HOME=/root/.plurnk/.local/share "
        "XDG_STATE_HOME=/root/.plurnk/.local/state "
        "XDG_CACHE_HOME=/root/.plurnk/.cache; exec " + shlex.join(argv)
    )


async def run(request):
    from harbor.environments.docker.docker import DockerEnvironment
    from harbor.models.task.config import EnvironmentConfig, NetworkPolicy
    from harbor.models.trial.paths import TrialPaths

    mounts, policy = configuration(request)
    root = Path(request["trial"])
    paths = TrialPaths(root / "harbor")
    paths.mkdir()
    environment_dir = root / "environment"
    environment_dir.mkdir()
    # Backend errors may include exec environment arguments. Preserve failures,
    # including best-effort teardown warnings, without their credential values.
    logger = logging.getLogger(root.name)
    handler = logging.StreamHandler(sys.stderr)
    handler.setFormatter(EnvironmentFormatter(request["env"]))
    logger.addHandler(handler)
    logger.setLevel(logging.WARNING)
    logger.propagate = False
    environment = DockerEnvironment(
        environment_dir=environment_dir, environment_name="swebench-candidate",
        session_id=root.name, trial_paths=paths, logger=logger,
        task_env_config=EnvironmentConfig(
            docker_image=request["image"], cpus=request["cpus"],
            memory_mb=request["memoryMb"], workdir="/testbed",
        ), mounts=mounts, network_policy=NetworkPolicy(**policy),
    )
    task = asyncio.current_task()
    loop = asyncio.get_running_loop()
    for name in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(name, task.cancel)
    started = False
    try:
        await environment.start(force_build=False)
        started = True
        ownership = await environment.exec(command=provisioning_command(request))
        if ownership.return_code != 0:
            raise RuntimeError(f"Cannot provision the model account over the candidate repository: {ownership.stdout or ownership.stderr}")
        loopback = request.get("loopbackPorts", [])
        proxy_origins = request.get("modelProxyOrigins", [])
        record = {
            "adapter": "container-native", "harbor": importlib.metadata.version("harbor"),
            "image": request["image"], "projectRoot": "/testbed", "network": policy,
            "mounts": mounts, "cpus": request["cpus"], "memoryMb": request["memoryMb"],
            **({"loopbackPorts": loopback} if loopback else {}),
            **({"modelProxyOrigins": proxy_origins} if proxy_origins else {}),
        }
        (root / "candidate-execution.json").write_text(json.dumps(record, indent=2) + "\n")
        argv = candidate_argv(request)
        command = candidate_shell_command(argv)
        env = {
            **request["env"], "LANG": "C.UTF-8", "LC_ALL": "C.UTF-8",
            "NODE_OPTIONS": "",
            "PLURNK_EXECS_SPAWN_USER": MODEL_ACCOUNT,  # {§swebench-evaluator}
        }
        result = await environment.exec(command="bash -lc " + shlex.quote(command), cwd="/testbed", env=env)
        (Path(request["agent"]) / "runtime.log").write_text(result.stdout or result.stderr or "")
        if result.return_code != 0:
            # Runner diagnostics contain no credential-bearing command line.
            sys.stderr.write(result.stdout or result.stderr or "candidate exited without diagnostics\n")
        return result.return_code
    except asyncio.CancelledError:
        for name in (signal.SIGINT, signal.SIGTERM):
            loop.remove_signal_handler(name)
        if started:
            await environment.exec(command=(
                "if test -f /var/lib/plurnk/runner.pid; then "
                "kill -TERM $(cat /var/lib/plurnk/runner.pid); "
                "for i in $(seq 1 60); do test ! -f /var/lib/plurnk/runner.pid && exit 0; sleep 1; done; fi"
            ), timeout_sec=65)
        return 143
    finally:
        for name in (signal.SIGINT, signal.SIGTERM):
            loop.remove_signal_handler(name)
        await environment.stop(delete=True)


def main():
    request = json.load(sys.stdin)
    try:
        return asyncio.run(run(request))
    except Exception as error:
        # Preserve the failure cause without exposing env values in backend errors.
        message = redacted(str(error), request.get("env", {}))
        sys.stderr.write(f"{type(error).__name__}: {message}\n")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
