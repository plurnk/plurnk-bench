# Live & Demo Specimen Tiers

Run the paid real-model `live` and `demo` specimen corpora against candidate
service, terminal client, and web workbench checkouts. Real-daemon drills boot
`plurnk-service start` subprocesses through `tiers/driver.ts` on public package
boundaries (`@plurnk/plurnk-service/launch`, `@plurnk/plurnk-acp/client` over
native `globalThis.WebSocket`, `@plurnk/plurnk-client-kit`, `@plurnk/plurnk`
CLI, `@plurnk/plurnk-web` Playwright, `@plurnk/plurnk-service/evidence`, and
`@plurnk/plurnk-digest`), and every specimen retains a consolidated SQLite
database, forensic `digest/`, and `BenchRecord` under the benchmarks home.

Run commands from the repository root after the [shared setup](../README.md#setup).

## Prerequisites

Select clean, installed candidate checkouts (or a frozen pair prepared by
`deepswe/relock.sh`) and an explicit model alias from
`${XDG_CONFIG_HOME:-$HOME/.config}/plurnk/.env`:

```sh
export PLURNK_BENCHLET_SERVICE_ROOT=/path/to/plurnk-service
export PLURNK_BENCHLET_CLIENT_ROOT=/path/to/plurnk
export PLURNK_WEB_CHECKOUT=/path/to/plurnk-web
export PLURNK_MODEL="your-model-alias"
```

## Run a tier or single specimen

```sh
npm run tier:live -- --specimen "{§tier-corpus} {§startup-admission} {§service-quiescence} {§auth-oauth} {§acp-daemon-client} {§acp-history-window} {§schedule-family} {§notifications} live: socket-activated (LISTEN_FDS=1) daemon refreshes 401 JWT on cold wake, runs outputSchema prompt with recurring hold obligation, hibernates quietly, and resumes via _plurnk_cursor"
npm run tier:demo -- --specimen "{§tier-corpus} {§tokenomics} {§packet-assembly} budget: attachments beyond the room land as receipts; the model retrieves the recovery site"
npm run tier:live
npm run tier:demo
```

Repeat `--specimen <exact-test-name>` to run a subset; passing an unknown
specimen name refuses before invoking a model and lists the available names.
Running without `--specimen` executes the full tier and can incur substantial
inference cost. Zero-model live-network probes (`tiers/network/`) run separately
via `node --conditions=plurnk-dev tiers/runner.ts --tier network`.

## Retained evidence

Each invocation allocates `<benchmarksHome>/tier-<live|demo>-<stamp>/` containing:

| Artifact | Purpose |
|---|---|
| `provenance.json` | Candidate `bench`, `service`, and `client` git revisions, selected model alias, tier, and selected specimens. |
| `census.md` / `census.json` | Per-specimen verdict table and session ledger (`loops`, `turns`, `requests`, `runDir`). |
| `result.json` | Joined tier summary (`passed`, `failed`, `errors`, `ungraded`, and `recordedCost` from `summarizeRecords`). |
| `<label>-<id>/` | Per-session `plurnk.db`, `digest/`, `session.json`, and `record.json` (`BenchRecord`). |
