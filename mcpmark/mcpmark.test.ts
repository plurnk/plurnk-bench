import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { candidateArgv } from "../swebench/run.ts";
import type { BenchRecord } from "../src/record.ts";
import {
    renderMcpMarkReportMarkdown,
    summarizeMcpMarkCampaign,
    type McpMarkTaskRef,
    type McpMarkTrialRow,
} from "./report.ts";
import {
    buildMcpMarkCandidateEnv,
    buildMcpMarkPrompt,
    extractFinalAnswerText,
    verifyMcpMarkPreflight,
} from "./run.ts";

test("{§mcpmark} buildMcpMarkPrompt preserves verbatim task instruction and states MCP boundary", () => {
    const prompt = buildMcpMarkPrompt({
        service: "filesystem",
        categoryId: "file_property",
        taskId: "size_classification",
        name: "file_property/size_classification",
        instruction: "Classify all files by size.",
    });
    assert.match(prompt, /<task>\nClassify all files by size\.\n<\/task>/);
    assert.match(prompt, /mcp:\/\/\/filesystem\.json/);
});

test("{§mcpmark} buildMcpMarkCandidateEnv enforces loopback MCP confinement and stock executors", () => {
    const res = buildMcpMarkCandidateEnv({
        routeEnv: { PLURNK_MODEL: "rtx5070", PLURNK_EXECS_ONLY: "bogus" },
        ambientKeys: ["PLURNK_MCP_browser"],
        servers: { postgres: "http://127.0.0.1:45123/mcp" },
    });
    assert.equal(res.env.PLURNK_MCP_ENABLED, "1");
    assert.equal(res.env.PLURNK_MCP_HOSTS, '["127.0.0.1"]');
    assert.equal(res.env.PLURNK_MCP_postgres_ENABLED, "1");
    assert.equal(res.env.PLURNK_MCP_browser_ENABLED, "0");
    assert.equal(res.env.PLURNK_EXECS_ONLY, undefined);
    assert.throws(
        () => buildMcpMarkCandidateEnv({ routeEnv: {}, ambientKeys: [], servers: { postgres: "https://example.com/mcp" } }),
        /127\.0\.0\.1/,
    );
});

test("{§mcpmark} verifyMcpMarkPreflight validates stock executors, live MCP tool catalog, and live tool call", () => {
    const stdout = JSON.stringify({
        results: [
            { status: 200, content: JSON.stringify({ tools: [{ name: "sh" }, { name: "js" }, { name: "python3" }] }) },
            { status: 200, content: JSON.stringify({ tools: [{ name: "read_file" }, { name: "write_file" }] }) },
            { status: 200, outcome: "started" },
            { status: 202 },
        ],
    });
    const out = verifyMcpMarkPreflight(stdout, "filesystem", 2);
    assert.deepEqual(out.serverTools, ["read_file", "write_file"]);
    assert.equal(out.probeTool, "list_allowed_directories");
    assert.equal(out.probeOutcome, "started");
    assert.equal(extractFinalAnswerText(JSON.stringify({ content: "done" })), "done");
});

test("{§mcpmark} summarizeMcpMarkCampaign aggregates pass rate by service and category", () => {
    const tasks: McpMarkTaskRef[] = [
        { service: "filesystem", categoryId: "desktop", taskId: "t1", name: "desktop/t1" },
        { service: "postgres", categoryId: "chinook", taskId: "t2", name: "chinook/t2" },
    ];
    const mk = (taskId: string, reward: 0 | 1): BenchRecord => ({
        harness: "mcpmark",
        taskId,
        model: "rtx5070",
        durationMs: 12_000,
        status: 200,
        outcome: reward === 1 ? "pass" : "fail",
        reward,
        turns: 6,
    });
    const rows: McpMarkTrialRow[] = [
        { ...tasks[0]!, record: mk("desktop/t1", 1), accounting: null, mcpToolCalls: 8, mcpToolErrors: 1 },
        { ...tasks[1]!, record: { ...mk("chinook/t2", 0), outcome: "timeout" }, accounting: null, mcpToolCalls: 5, mcpToolErrors: 0 },
    ];
    const summary = summarizeMcpMarkCampaign({ serviceFilter: "all", model: "rtx5070", tasks, rows });
    assert.equal(summary.passedTasks, 1);
    assert.equal(summary.gradedTasks, 2);
    assert.equal(summary.passRate, 0.5);
    assert.equal(summary.totals.mcpToolCalls, 13);
    assert.equal(summary.totals.mcpToolErrors, 1);
    assert.equal(summary.byService.length, 2);
    const md = renderMcpMarkReportMarkdown(summary);
    assert.match(md, /By Service/);
    assert.match(md, /`filesystem`/);
    assert.match(md, /`postgres`/);
});

test("{§mcpmark} committed defaults match official MCPMark pipeline bounds (3600s timeout, uncapped turns)", () => {
    const defaults = readFileSync(join(import.meta.dirname, "..", ".env.defaults"), "utf8");
    assert.match(defaults, /^PLURNK_BENCH_MCPMARK_CANDIDATE_TIMEOUT_SEC=3600$/m);
    assert.match(defaults, /^PLURNK_BENCH_MCPMARK_MAX_TURNS=-1$/m);
    const argv = candidateArgv("/testbed", 3600, "solve", -1);
    assert.equal(argv.includes("--max-turns"), false);
    assert.equal(argv[argv.indexOf("--timeout-ms") + 1], "3600000");
});
