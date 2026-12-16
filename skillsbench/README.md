# SkillsBench v1.1 (Paired `no_skills` vs `with_skills`)

Drive [SkillsBench](https://www.skillsbench.ai) (`benchflow-ai/skillsbench`, 87 public `skillsbench-v1.1` tasks) through stock Plurnk (`sh`, `js`, `python3`) inside each task's official digest-pinned Docker image (`ghcr.io/benchflow-ai/skillsbench-task-env@sha256:...`), comparing paired `no_skills` and `with_skills` arms and grading offline with each task's official `/verifier/test.sh`.
See [SPEC.md](../SPEC.md#skillsbench-15-skillsbench-v11-paired-agent-skills-harness-and-verifier) (`{§skillsbench}`).

## Isolation & Fairness Guarantees

- Every container scrubs baked-in skill folders (`/root/.claude/skills`, `/root/.agents/skills`, `/app/.agents/skills`, etc.) before candidate boot.
- In `no_skills` mode, `PLURNK_SERVICE_ROOTS=""` leaves only Plurnk's built-in `skill://plurnk/` guides active; zero task skills are mounted or discoverable.
- In `with_skills` mode, `tasks/<task_id>/environment/skills` is mounted read-only at `$XDG_CONFIG_HOME/agents/skills` (`PLURNK_SERVICE_ROOTS=global`), exposing every task skill natively through `skill://<name>/SKILL.md`.
- `/verifier` is never mounted during the agent turn; it is copied into the container only after the candidate exits and writes its digest.
- Provider credentials stay strictly on the host via the Unix-socket loopback/model proxy (`swebench/container.ts`).

## Commands

```sh
# Zero-inference preflight verifying no_skills isolation + with_skills discovery
npm run skillsbench -- --preflight

# Official 5-task deploy-smoke-v1 paired sweep
npm run skillsbench -- --smoke --condition both --model rtx5070

# Full 87-task skillsbench-v1.1 paired sweep (resumable in place)
npm run skillsbench -- --dataset skillsbench-v1.1 --condition both --model rtx5070 --jobs 1
npm run skillsbench -- --resume ~/benchmarks/jobs/skillsbench-campaigns/<campaign-dir>

# Re-render report from a campaign folder
node skillsbench/report.ts <campaign-dir>
```
