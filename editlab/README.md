# `editlab` — Edit Teaching Matrix, Independent Oracle, and Collateral Controls

`editlab` ({§editlab}) evaluates `plurnk.edit` Turn-0 (`mcp:///plurnk.md`) and progressive-disclosure (`mcp:///plurnk/edit.json`) teaching arms via `@plurnk/plurnk-service/harness` (`EditTeachingOverride`) under Latin-square interleaved execution, grading every trial against an independent pure-JS reference oracle and fixed non-edit collateral controls.

## Usage

```sh
# Quick inner-loop check (default: 16 high-signal tasks incl. cross-turn @hash drift x A0, ~3-4 min)
npm run editlab

# Quick 2-arm A/B comparison (~6-8 min)
npm run editlab -- --stage quick --arms A0,A1 --jobs 2

# Stage 1 Screen (8 pre-registered arms x 60 tuning tasks = 480 trials)
npm run editlab -- --stage screen --jobs 2

# Stage 2 Held-Out Confirm (selected finalists x 440 held-out tasks)
npm run editlab -- --stage confirm --arms A0,A4,A5 --jobs 2

# Resume an interrupted run directory in place
npm run editlab -- --stage screen --out ~/benchmarks/jobs/editlab/<run-dir>
```

Run `npm run editlab -- --help` for full CLI flags. Artifacts land under `<benchmarksHome>/jobs/editlab/<stage>-<model>-<stamp>/` (`provenance.json`, `plan.json`, `results.jsonl`, `summary.json`, `report.md`, and per-trial `sessions/<trial>/{plurnk.db,digest/,record.json}`).
