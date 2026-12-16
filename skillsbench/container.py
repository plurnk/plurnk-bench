#!/usr/bin/env python3
"""Run one SkillsBench task inside its pinned task-env Docker image and grade it with /verifier/test.sh.

{§skillsbench} — Preserves the official SkillsBench task container filesystem (/app, /root),
scrubs any baked-in skills before every run so `no_skills` has zero leakage, mounts task
skills read-only at Plurnk's standard XDG global root ($XDG_CONFIG_HOME/agents/skills) only
in `with_skills` mode, keeps /verifier absent during the agent phase, and executes the
official verifier script only after the candidate exits and writes its digest.
"""

from __future__ import annotations

import json
import os
import shlex
import signal
import subprocess
import sys
from pathlib import Path
from typing import Any

BAKED_SKILL_PATHS = (
    "/root/.claude/skills",
    "/root/.codex/skills",
    "/root/.opencode/skill",
    "/root/.goose/skills",
    "/root/.factory/skills",
    "/root/.agents/skills",
    "/root/.gemini/skills",
    "/app/.agents/skills",
    "/app/skills",
)

XDG_SKILLS_TARGET = "/root/.plurnk/.config/agents/skills"
HOST_LIBATOMIC = "/lib/x86_64-linux-gnu/libatomic.so.1"
CONTAINER_LIB_FALLBACK = "/opt/plurnk-lib"


def redacted(message: str, env: dict[str, str]) -> str:
    for value in sorted(set(env.values()), key=len, reverse=True):
        if len(value) >= 8:
            message = message.replace(value, "[redacted]")
    return message


def validate_request(request: dict[str, Any]) -> None:
    loopback = request.get("loopbackPorts", [])
    if not isinstance(loopback, list) or any(type(p) is not int or not (1 <= p <= 65535) for p in loopback):
        raise ValueError("loopbackPorts must be a list of TCP ports")
    proxy_origins = request.get("modelProxyOrigins", [])
    if not isinstance(proxy_origins, list) or any(not isinstance(o, str) or not o for o in proxy_origins):
        raise ValueError("modelProxyOrigins must be a list of nonempty origin strings")
    if not loopback and not proxy_origins and not request.get("preflight", False):
        raise ValueError("a model run requires a loopback port or host Unix-socket model proxy")
    network_mode = request.get("networkMode", "public")
    if network_mode not in ("public", "no-network"):
        raise ValueError(f"unsupported networkMode: {network_mode!r}")
    for key in ("runtime", "agent"):
        p = Path(request[key]).resolve(strict=True)
        if not p.is_dir():
            raise ValueError(f"{key} is not a directory: {p}")
    node = Path(request["runtime"]).resolve(strict=True) / "bin" / "node"
    if not node.is_file():
        raise ValueError("runtime bundle has no bin/node")
    skills_dir = request.get("skillsDir")
    if skills_dir is not None and not Path(skills_dir).resolve(strict=True).is_dir():
        raise ValueError(f"skillsDir is not a directory: {skills_dir}")
    verifier_dir = request.get("verifierDir")
    if verifier_dir is not None and not Path(verifier_dir).resolve(strict=True).is_dir():
        raise ValueError(f"verifierDir is not a directory: {verifier_dir}")


def docker_create_argv(request: dict[str, Any], container_name: str) -> list[str]:
    network = "none" if request.get("networkMode") == "no-network" else "bridge"
    workdir = str(request.get("workdir") or "/app")
    cpus = str(request.get("cpus", 2))
    memory_mb = int(request.get("memoryMb", 4096))
    runtime = str(Path(request["runtime"]).resolve(strict=True))
    agent = str(Path(request["agent"]).resolve(strict=True))
    argv = [
        "docker", "create",
        "--name", container_name,
        "--network", network,
        "--cpus", cpus,
        "--memory", f"{memory_mb}m",
        "-w", workdir,
        "-v", f"{runtime}:/opt/plurnk:ro",
        "-v", f"{agent}:/var/lib/plurnk:rw",
    ]
    if Path(HOST_LIBATOMIC).is_file():
        argv.extend(["-v", f"{Path(HOST_LIBATOMIC).resolve()}:{CONTAINER_LIB_FALLBACK}/libatomic.so.1:ro"])
    skills_dir = request.get("skillsDir")
    if skills_dir:
        resolved_skills = str(Path(skills_dir).resolve(strict=True))
        argv.extend(["-v", f"{resolved_skills}:{XDG_SKILLS_TARGET}:ro"])
    argv.extend([
        str(request["image"]),
        "sleep", "infinity",
    ])
    return argv


def provisioning_command(has_skills: bool) -> str:
    scrub = " ".join(shlex.quote(p) for p in BAKED_SKILL_PATHS)
    parts = [
        f"rm -rf {scrub}",
        "mkdir -p /root/.plurnk/.config /root/.plurnk/.local/share /root/.plurnk/.local/state /root/.plurnk/.cache",
        "chmod 700 /var/lib/plurnk",
    ]
    if has_skills:
        # Preserve compatibility with the few SkillsBench SKILL.md files that cite
        # /root/.claude/skills/<name>/scripts/... while Plurnk natively discovers
        # all skills through $XDG_CONFIG_HOME/agents/skills (skill://<name>/).
        parts.append(f"mkdir -p /root/.claude && ln -s {shlex.quote(XDG_SKILLS_TARGET)} /root/.claude/skills")
    else:
        parts.append(f"mkdir -p {shlex.quote(XDG_SKILLS_TARGET)}")
    return " && ".join(parts)


def candidate_argv(request: dict[str, Any]) -> list[str]:
    return [
        "/opt/plurnk/bin/node",
        *(["--import=/var/lib/plurnk/loopback.mjs"] if request.get("loopbackPorts") else []),
        *(["--import=/var/lib/plurnk/model-proxy.mjs"] if request.get("modelProxyOrigins") else []),
        "/opt/plurnk/runner.mjs",
        *request["argv"],
    ]


def candidate_shell_command(argv: list[str], workdir: str) -> str:
    return (
        f"ulimit -c 0; umask 002; export SHELL=/bin/bash HOME=/root "
        f"XDG_CONFIG_HOME=/root/.plurnk/.config "
        f"XDG_DATA_HOME=/root/.plurnk/.local/share "
        f"XDG_STATE_HOME=/root/.plurnk/.local/state "
        f"XDG_CACHE_HOME=/root/.plurnk/.cache "
        f"LD_LIBRARY_PATH=\"${{LD_LIBRARY_PATH:+$LD_LIBRARY_PATH:}}{CONTAINER_LIB_FALLBACK}\" "
        f"PLURNK_RUNNER_CWD={shlex.quote(workdir)}; exec " + shlex.join(argv)
    )


def parse_reward(verifier_logs_dir: Path) -> dict[str, Any]:
    reward_txt = verifier_logs_dir / "reward.txt"
    ctrf_json = verifier_logs_dir / "ctrf.json"
    raw_reward: float | None = None
    if reward_txt.is_file():
        text = reward_txt.read_text(encoding="utf-8", errors="replace").strip()
        if text:
            try:
                raw_reward = float(text.splitlines()[-1].strip())
            except ValueError:
                raw_reward = None

    passed_tests: int | None = None
    total_tests: int | None = None
    if ctrf_json.is_file():
        try:
            ctrf = json.loads(ctrf_json.read_text(encoding="utf-8"))
            summary = ctrf.get("results", {}).get("summary", {})
            if isinstance(summary.get("passed"), int):
                passed_tests = summary["passed"]
            if isinstance(summary.get("tests"), int):
                total_tests = summary["tests"]
        except Exception:
            pass

    if raw_reward is None:
        return {
            "reward": 0,
            "partial": 0.0,
            "rawReward": None,
            "missingReward": True,
            "passedTests": passed_tests,
            "totalTests": total_tests,
        }

    clamped = max(0.0, min(1.0, raw_reward))
    binary = 1 if clamped >= 1.0 - 1e-9 else 0
    return {
        "reward": binary,
        "partial": round(clamped, 6),
        "rawReward": raw_reward,
        "missingReward": False,
        "passedTests": passed_tests,
        "totalTests": total_tests,
    }


def run_cmd(argv: list[str], *, timeout: float | None = None) -> subprocess.CompletedProcess[str]:
    return subprocess.run(argv, capture_output=True, text=True, timeout=timeout)


def run(request: dict[str, Any]) -> int:
    validate_request(request)
    trial_dir = Path(request["trial"]).resolve(strict=True)
    agent_dir = Path(request["agent"]).resolve(strict=True)
    workdir = str(request.get("workdir") or "/app")
    has_skills = bool(request.get("skillsDir"))
    network_mode = str(request.get("networkMode") or "public")
    container_name = f"plurnk-skillsbench-{trial_dir.name}-{os.getpid()}"

    env_map: dict[str, str] = {
        **{k: str(v) for k, v in request.get("env", {}).items() if v is not None},
        "LANG": "C.UTF-8",
        "LC_ALL": "C.UTF-8",
        "NODE_OPTIONS": "",
        "PLURNK_RUNNER_CWD": workdir,
    }

    interrupted = False
    active_proc: subprocess.Popen[str] | None = None

    def handle_signal(_signum: int, _frame: Any) -> None:
        nonlocal interrupted
        interrupted = True
        if active_proc is not None and active_proc.poll() is None:
            # Ask runner.mjs inside the container to stop cleanly and write digest/.
            subprocess.run(
                [
                    "docker", "exec", container_name, "bash", "-c",
                    "if test -f /var/lib/plurnk/runner.pid; then kill -TERM $(cat /var/lib/plurnk/runner.pid); fi",
                ],
                capture_output=True,
                timeout=10,
            )

    signal.signal(signal.SIGTERM, handle_signal)
    signal.signal(signal.SIGINT, handle_signal)

    created = False
    try:
        create_res = run_cmd(docker_create_argv(request, container_name))
        if create_res.returncode != 0:
            raise RuntimeError(f"docker create failed: {create_res.stderr.strip() or create_res.stdout.strip()}")
        created = True

        start_res = run_cmd(["docker", "start", container_name])
        if start_res.returncode != 0:
            raise RuntimeError(f"docker start failed: {start_res.stderr.strip() or start_res.stdout.strip()}")

        prov_res = run_cmd(["docker", "exec", container_name, "bash", "-c", provisioning_command(has_skills)])
        if prov_res.returncode != 0:
            raise RuntimeError(f"container provisioning failed: {prov_res.stderr.strip() or prov_res.stdout.strip()}")

        record = {
            "adapter": "skillsbench-docker",
            "image": request["image"],
            "workdir": workdir,
            "network": {"network_mode": network_mode},
            "hasSkills": has_skills,
            "cpus": request.get("cpus"),
            "memoryMb": request.get("memoryMb"),
            **({"loopbackPorts": request["loopbackPorts"]} if request.get("loopbackPorts") else {}),
            **({"modelProxyOrigins": request["modelProxyOrigins"]} if request.get("modelProxyOrigins") else {}),
        }
        (trial_dir / "candidate-execution.json").write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")

        exec_argv = ["docker", "exec", "-w", workdir]
        for key, value in env_map.items():
            exec_argv.extend(["-e", f"{key}={value}"])
        exec_argv.extend([
            container_name,
            "bash", "-lc", candidate_shell_command(candidate_argv(request), workdir),
        ])

        active_proc = subprocess.Popen(exec_argv, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        stdout_text, stderr_text = active_proc.communicate()
        candidate_rc = 143 if interrupted else active_proc.returncode
        (agent_dir / "runtime.log").write_text((stdout_text or "") + (stderr_text or ""), encoding="utf-8")
        if candidate_rc != 0:
            sys.stderr.write(redacted(stderr_text or stdout_text or f"candidate exited {candidate_rc}\n", env_map))

        verifier_dir = request.get("verifierDir")
        if verifier_dir and not request.get("preflight", False) and not interrupted:
            verifier_out = trial_dir / "verifier"
            verifier_out.mkdir(parents=True, exist_ok=True)
            verifier_logs = verifier_out / "logs"
            verifier_logs.mkdir(parents=True, exist_ok=True)

            if network_mode == "no-network":
                run_cmd(["docker", "network", "connect", "bridge", container_name])

            cp_res = run_cmd(["docker", "cp", str(Path(verifier_dir).resolve(strict=True)), f"{container_name}:/verifier"])
            if cp_res.returncode != 0:
                raise RuntimeError(f"docker cp verifier failed: {cp_res.stderr.strip()}")
            run_cmd(["docker", "exec", container_name, "bash", "-c", "mkdir -p /logs/verifier && chmod +x /verifier/test.sh"])

            verifier_timeout = float(request.get("verifierTimeoutSec") or 900)
            v_stdout_path = verifier_out / "test.stdout.log"
            v_timed_out = False
            v_rc = -1
            try:
                v_res = run_cmd(
                    ["docker", "exec", "-w", workdir, container_name, "bash", "/verifier/test.sh"],
                    timeout=verifier_timeout,
                )
                v_rc = v_res.returncode
                v_stdout_path.write_text((v_res.stdout or "") + (v_res.stderr or ""), encoding="utf-8")
            except subprocess.TimeoutExpired as exc:
                v_timed_out = True
                out_str = exc.stdout.decode("utf-8", errors="replace") if isinstance(exc.stdout, bytes) else (exc.stdout or "")
                err_str = exc.stderr.decode("utf-8", errors="replace") if isinstance(exc.stderr, bytes) else (exc.stderr or "")
                v_stdout_path.write_text(out_str + err_str + f"\n[verifier timed out after {verifier_timeout}s]\n", encoding="utf-8")

            run_cmd(["docker", "cp", f"{container_name}:/logs/verifier/.", str(verifier_logs)])
            parsed = parse_reward(verifier_logs)
            reward_payload = {
                **parsed,
                "verifierExitCode": v_rc,
                "verifierTimedOut": v_timed_out,
            }
            (verifier_out / "reward.json").write_text(json.dumps(reward_payload, indent=2) + "\n", encoding="utf-8")

        return candidate_rc
    finally:
        if created:
            subprocess.run(["docker", "rm", "-f", container_name], capture_output=True)


def main() -> int:
    request = json.load(sys.stdin)
    try:
        return run(request)
    except Exception as error:
        message = redacted(str(error), request.get("env", {}))
        sys.stderr.write(f"{type(error).__name__}: {message}\n")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
