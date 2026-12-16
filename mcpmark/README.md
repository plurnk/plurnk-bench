# MCPMark Local (`filesystem` + `postgres`)

Drive [MCPMark Verified](https://mcpmark.ai) (`eval-sys/mcpmark`, 51 zero-key, zero-CAPTCHA deterministic local standard tasks: 30 `filesystem` + 21 `postgres`) through stock Plurnk (`sh`, `js`, `python3`) inside an airgapped `no-network` Docker container, bridging each task's exact pinned upstream MCP server (`@modelcontextprotocol/server-filesystem@2025.12.18` or `postgres-mcp==0.3.0`) over host loopback and grading final state with MCPMark's official `verify.py`.
See [SPEC.md](../SPEC.md#mcpmark-16-mcpmark-local-filesystem--postgres-harness-and-official-verifier) (`{§mcpmark}`).

Playwright tasks are excluded because MCPMark's standard Playwright suite includes a Cloudflare Turnstile challenge (`cloudflare_turnstile_challenge`) and live X profile scraping.

## Commands

```sh
# Zero-inference preflight verifying filesystem & postgres MCP bridges inside the airgapped container
npm run mcpmark -- --preflight --service all

# Run a single specimen
npm run mcpmark -- --service filesystem --task file_property/size_classification --model rtx5070

# Run all 51 local tasks (filesystem 30 + postgres 21, resumable in place)
npm run mcpmark -- --service all --model rtx5070 --jobs 1
npm run mcpmark -- --resume ~/benchmarks/jobs/mcpmark-campaigns/<campaign-dir>

# Re-render report
node mcpmark/report.ts <campaign-dir>
```
