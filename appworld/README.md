# AppWorld (Pure-MCP Traffic Jam)

Drive [AppWorld](https://appworld.dev) (`StonyBrookNLP/appworld`) tasks through
Plurnk with **all 10 application MCP servers mounted simultaneously** (`supervisor`,
`amazon`, `phone`, `filesystem`, `spotify`, `venmo`, `gmail`, `splitwise`,
`simplenote`, `todoist` — **469 unfiltered live tools**, zero `sh`, zero web access,
zero `APIPredictor` pre-filtering, and zero few-shot demonstrations) and grade the
resulting SQLite state offline with AppWorld's deterministic unit-test evaluator.
See [SPEC.md](../SPEC.md#appworld-14-appworld-pure-mcp-traffic-jam-harness-and-official-state-oracle) (`{§appworld}`).

## Prerequisites

`uv` and Python 3.13 on a Linux x64 host alongside clean `../plurnk-service` and
`../plurnk` checkouts (or frozen lanes via `PLURNK_BENCH_APPWORLD_SERVICE_ROOT` and
`PLURNK_BENCH_APPWORLD_CLIENT_ROOT`). The first invocation bootstraps the pinned
AppWorld commit, verifies its Git LFS bundles by SHA-256, and downloads the task
database into `.cache/appworld/` automatically.

Verify the full runtime bundle, daemon startup, and all 10 live MCP servers (469
tools) with **zero inference calls**:

```sh
npm run appworld -- --preflight
```

## One specimen

Use `train` (90 tasks) or `dev` (57 tasks) specimens when inspecting digests or
diagnosing behavior. Per AppWorld's benchmark rules, never inspect per-task failures
or tune prompts/configuration against `test_normal` or `test_challenge`:

```sh
npm run appworld -- --task 50e1ac9_1 --model <alias>
```

Each specimen allocates `~/benchmarks/run<N>-appworld-<task>-<model>/` containing
`record.json`, `plurnk.db`, `digest/`, `provenance.json`, and `verifier/appworld-grade.json`
(`no_op_fail` goal assertions mapped to `f2p`; `no_op_pass` collateral-damage
invariants mapped to `p2p` / `p2pRegressed`).

To stress-test all 469 tools collapsed onto a single MCP server instead of 10
domain servers, pass `--topology monolithic`.

## Official splits & self-publishable release bundles

Run an official AppWorld split (`train`, `dev`, `test_normal` [168 tasks / 56
scenarios], or `test_challenge` [417 tasks / 139 scenarios]) across isolated
per-worker AppWorld stacks:

```sh
npm run appworld -- --dataset dev --model <alias> --jobs 4
npm run appworld -- --dataset test_normal --model <alias> --jobs 6
```

Resume an interrupted split in place with `--resume <campaign-dir>`, or re-render
its report with:

```sh
node appworld/report.ts <campaign-dir>
```

Each campaign writes a self-publishable release directory under
`~/benchmarks/jobs/appworld-campaigns/` (or `--out <dir>`) holding:

- `campaign.json` — pinned commits (`bench`, `service`, `client`, `appworld`),
  model alias settings, MCP topology, and task list
- `evaluations/<split>.json` & `<split>.txt` — AppWorld's own official evaluator
  output (`TGC`, `SGC`, per-difficulty breakdown)
- `records.jsonl`, `report.json`, & `REPORT.md` — numeric request/token/cache/USD
  ledger alongside `TGC`, scenario-complete `SGC`, and collateral-damage counts

`verifyPublishableBundle` automatically checks that the campaign folder contains no
SQLite databases and no credential values from the invoking environment.
