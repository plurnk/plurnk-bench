"""Unit tests for skillsbench/container.py ({§skillsbench})."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from skillsbench.container import (
    BAKED_SKILL_PATHS,
    XDG_SKILLS_TARGET,
    candidate_argv,
    docker_create_argv,
    parse_reward,
    provisioning_command,
    validate_request,
)


class SkillsBenchContainerTests(unittest.TestCase):
    def _make_dirs(self, root: Path) -> dict[str, Path]:
        runtime = root / "runtime"
        (runtime / "bin").mkdir(parents=True)
        (runtime / "bin" / "node").write_text("#!/bin/sh\n")
        agent = root / "agent"
        agent.mkdir()
        skills = root / "skills"
        skills.mkdir()
        verifier = root / "verifier"
        verifier.mkdir()
        return {"runtime": runtime, "agent": agent, "skills": skills, "verifier": verifier}

    def test_validate_and_docker_create_argv_mounts_skills_only_in_with_skills(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            dirs = self._make_dirs(Path(td))
            base = {
                "runtime": str(dirs["runtime"]),
                "agent": str(dirs["agent"]),
                "image": "ghcr.io/benchflow-ai/skillsbench-task-env@sha256:deadbeef",
                "cpus": 2,
                "memoryMb": 4096,
                "workdir": "/app",
                "networkMode": "public",
                "loopbackPorts": [11435],
                "argv": ["plurnk", "-p", "task"],
            }
            validate_request(base)
            argv_no = docker_create_argv(base, "cid-no")
            self.assertIn("--network", argv_no)
            self.assertEqual(argv_no[argv_no.index("--network") + 1], "bridge")
            self.assertFalse(any(XDG_SKILLS_TARGET in part for part in argv_no))
            # Verifier is never mounted at create time.
            self.assertFalse(any("/verifier" in part for part in argv_no))

            with_skills = {**base, "skillsDir": str(dirs["skills"]), "networkMode": "no-network"}
            validate_request(with_skills)
            argv_yes = docker_create_argv(with_skills, "cid-yes")
            self.assertEqual(argv_yes[argv_yes.index("--network") + 1], "none")
            self.assertTrue(any(f":{XDG_SKILLS_TARGET}:ro" in part for part in argv_yes))

    def test_provisioning_scrubs_baked_skills_and_links_only_when_enabled(self) -> None:
        cmd_no = provisioning_command(False)
        for p in BAKED_SKILL_PATHS:
            self.assertIn(p, cmd_no)
        self.assertNotIn("ln -s", cmd_no)

        cmd_yes = provisioning_command(True)
        for p in BAKED_SKILL_PATHS:
            self.assertIn(p, cmd_yes)
        self.assertIn(f"ln -s {XDG_SKILLS_TARGET} /root/.claude/skills", cmd_yes)

    def test_candidate_argv_attaches_loopback_and_proxy_imports(self) -> None:
        argv = candidate_argv({
            "loopbackPorts": [11435],
            "modelProxyOrigins": ["https://api.deepseek.com"],
            "argv": ["plurnk", "--json"],
        })
        self.assertEqual(
            argv,
            [
                "/opt/plurnk/bin/node",
                "--import=/var/lib/plurnk/loopback.mjs",
                "--import=/var/lib/plurnk/model-proxy.mjs",
                "/opt/plurnk/runner.mjs",
                "plurnk",
                "--json",
            ],
        )

    def test_parse_reward_handles_binary_partial_and_missing(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            logs = Path(td)
            missing = parse_reward(logs)
            self.assertTrue(missing["missingReward"])
            self.assertEqual(missing["reward"], 0)

            (logs / "reward.txt").write_text("0.75\n")
            (logs / "ctrf.json").write_text(json.dumps({"results": {"summary": {"passed": 3, "tests": 4}}}))
            partial = parse_reward(logs)
            self.assertFalse(partial["missingReward"])
            self.assertEqual(partial["reward"], 0)
            self.assertAlmostEqual(partial["partial"], 0.75)
            self.assertEqual(partial["passedTests"], 3)
            self.assertEqual(partial["totalTests"], 4)

            (logs / "reward.txt").write_text("1.0\n")
            full = parse_reward(logs)
            self.assertEqual(full["reward"], 1)
            self.assertAlmostEqual(full["partial"], 1.0)


if __name__ == "__main__":
    unittest.main()
