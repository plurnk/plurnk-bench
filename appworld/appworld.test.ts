import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { parseEnv } from "node:util";
import type { BenchRecord } from "../src/record.ts";
import { candidateArgv } from "../swebench/run.ts";
import {
    computeScenarioVerdicts,
    countMcpDigestCalls,
    renderAppWorldReportMarkdown,
    summarizeAppWorldCampaign,
    verifyPublishableBundle,
    type AppWorldTrialTelemetry,
} from "./report.ts";
import {
    DEFAULT_APPWORLD_IMAGE,
    LOCAL_STOCK_EXECUTORS,
    buildAppWorldCandidateEnv,
    buildAppWorldPreflightScript,
    buildAppWorldPrompt,
    verifyContainerPreflightCatalog,
    type AppWorldTaskMeta,
} from "./run.ts";

const sampleTask: AppWorldTaskMeta = {
    taskId: "50e1ac9_1",
    scenarioId: "50e1ac9",
    instruction: "Give me a comma-separated list of top 4 most played r&b song titles.",
    datetime: "2023-05-18T12:00:00",
    supervisor: {
        firstName: "Glenn",
        lastName: "Burton",
        email: "glenn.burton@gmail.com",
        phoneNumber: "8638518861",
    },
};

test("{§appworld} buildAppWorldPrompt states persona, verbatim task, container MCP boundary, and official complete_task output contract without pagination or few-shot coaching", () => {
    const prompt = buildAppWorldPrompt(sampleTask);
    assert.match(prompt, /Supervisor: Glenn Burton/);
    assert.match(prompt, /<task>\nGive me a comma-separated list of top 4 most played r&b song titles\.\n<\/task>/);
    assert.match(prompt, /no external network access/);
    assert.match(prompt, /local files are an empty scratchpad/);
    assert.match(prompt, /simulated world clock on phone/);
    assert.match(prompt, /supervisor__complete_task/);
    assert.match(prompt, /minimal requested value in `answer`.*not a full sentence/);
    assert.match(prompt, /omit `answer` \(or pass `null`\)/);
    assert.match(prompt, /status="fail"/);
    assert.doesNotMatch(prompt, /no shell/i);
    assert.doesNotMatch(prompt, /page_index|page_limit|iterate through all pages/i);
    assert.doesNotMatch(prompt, /worked-out examples|tutorial/i);
});

test("{§appworld} {§benchlet-diagnostic} buildAppWorldCandidateEnv keeps stock sh/js/python3 enabled while enforcing loopback MCP confinement and masking ambient tools", () => {
    const servers = {
        supervisor: "http://127.0.0.1:41001/mcp/supervisor",
        spotify: "http://127.0.0.1:41001/mcp/spotify",
        simplenote: "http://127.0.0.1:41001/mcp/simplenote",
    };
    const { env, masked, aliases } = buildAppWorldCandidateEnv({
        routeEnv: {
            PLURNK_MODEL: "flash",
            GEMINI_API_KEY: "test-placeholder",
            PLURNK_EXECS_ONLY: "sh",
            PLURNK_EXECS_PYTHON3: "0",
        },
        ambientKeys: [
            "PLURNK_MCP_github",
            "PLURNK_SKILLS_browser",
            "BRAVE_API_KEY",
        ],
        servers,
    });

    assert.deepEqual(LOCAL_STOCK_EXECUTORS, ["sh", "js", "python3"]);
    assert.deepEqual(aliases, ["supervisor", "spotify", "simplenote"]);
    assert.deepEqual(masked, ["PLURNK_MCP_github", "PLURNK_SKILLS_browser"]);
    assert.equal(env.PLURNK_MCP_github_ENABLED, "0");
    assert.equal(env.PLURNK_SKILLS_browser_ENABLED, "0");
    assert.equal(env.PLURNK_MCP_ENABLED, "1");
    assert.equal(env.PLURNK_MCP_PUBLIC_ONLY, "0");
    assert.equal(env.PLURNK_MCP_HTTPS_ONLY, "0");
    assert.equal(env.PLURNK_MCP_HOSTS, JSON.stringify(["127.0.0.1"]));
    assert.equal(env.PLURNK_MCP_WORKSPACE_TRANSPORTS, "");
    assert.equal(env.PLURNK_EXECS_ONLY, undefined, "PLURNK_EXECS_ONLY must stay unset so stock sh, js, and python3 remain active");
    assert.equal(env.PLURNK_EXECS_PYTHON3, undefined, "ambient per-executor disables must not strip stock executors");
    assert.equal(env.PLURNK_EXECS_PLURNK_QUESTION, "0");
    assert.equal(env.PLURNK_SCHEMES_HTTP_ENABLED, "0");
    assert.equal(env.PLURNK_SCHEMES_HTTP_HOSTS, "[]");
    assert.equal(env.PLURNK_SERVICE_ROOTS, "project");
    assert.equal(env.PLURNK_MEMBERS_workspace, "**");
    assert.equal(env.PLURNK_MEMBERS_ENABLED, "1");
    assert.deepEqual(JSON.parse(env.PLURNK_MCP_spotify!), {
        type: "streamable-http",
        url: "http://127.0.0.1:41001/mcp/spotify",
    });
});

test("{§appworld} buildAppWorldCandidateEnv rejects non-loopback MCP server URLs and invalid aliases", () => {
    assert.throws(
        () =>
            buildAppWorldCandidateEnv({
                routeEnv: {},
                ambientKeys: [],
                servers: { amazon: "http://0.0.0.0:10000/mcp/amazon" },
            }),
        /must bind 127\.0\.0\.1/,
    );
    assert.throws(
        () =>
            buildAppWorldCandidateEnv({
                routeEnv: {},
                ambientKeys: [],
                servers: { "simple_note": "http://127.0.0.1:10000/mcp/simple_note" },
            }),
        /Invalid AppWorld MCP alias/,
    );
});

test("{§appworld} verifyContainerPreflightCatalog requires stock sh/js/python3, omits question, and verifies in-container MCP tool counts", () => {
    const script = buildAppWorldPreflightScript(["supervisor", "phone"]);
    assert.match(script, /mcp:\/\/\/plurnk\.json.*range: "1,-1"/);
    assert.match(script, /mcp:\/\/\/supervisor\.json.*range: "1,-1"/);
    assert.match(script, /mcp:\/\/\/phone\.json.*range: "1,-1"/);

    const validPayload = JSON.stringify({
        results: [
            {
                status: 200,
                content: JSON.stringify({
                    tools: [{ name: "read" }, { name: "edit" }, { name: "sh" }, { name: "js" }, { name: "python3" }],
                }),
            },
            {
                status: 200,
                content: JSON.stringify({ tools: [{ name: "supervisor__complete_task" }, { name: "supervisor__show_profile" }] }),
            },
            {
                status: 200,
                content: JSON.stringify({ tools: [{ name: "phone__get_current_date_and_time" }] }),
            },
        ],
    });
    const verified = verifyContainerPreflightCatalog(validPayload, ["supervisor", "phone"], 3);
    assert.deepEqual(verified.serverToolCounts, { supervisor: 2, phone: 1 });
    assert.equal(verified.totalTools, 3);

    // Missing a stock executor fails closed
    const missingSh = JSON.stringify({
        results: [
            { status: 200, content: JSON.stringify({ tools: [{ name: "js" }, { name: "python3" }] }) },
            { status: 200, content: JSON.stringify({ tools: [{ name: "a" }] }) },
        ],
    });
    assert.throws(
        () => verifyContainerPreflightCatalog(missingSh, ["supervisor"], 1),
        /Stock executor 'sh' is missing/,
    );

    // Leaked interactive question tool fails closed
    const leakedQuestion = JSON.stringify({
        results: [
            { status: 200, content: JSON.stringify({ tools: [{ name: "sh" }, { name: "js" }, { name: "python3" }, { name: "question" }] }) },
            { status: 200, content: JSON.stringify({ tools: [{ name: "a" }] }) },
        ],
    });
    assert.throws(
        () => verifyContainerPreflightCatalog(leakedQuestion, ["supervisor"], 1),
        /unexpectedly exposed 'question'/,
    );
});

const makeRecord = (
    taskId: string,
    reward: number,
    p2pRegressed: boolean,
    costUsd: string | null,
    knownCostUsd: string | null = costUsd,
): BenchRecord => ({
    harness: "appworld",
    taskId,
    model: "flash",
    durationMs: 12_000,
    status: 200,
    outcome: reward === 1 ? "pass" : "fail",
    reward,
    testPassFraction: reward === 1 ? 1 : 0.5,
    p2pRegressed,
    turns: 8,
    usage: {
        accounting: {
            requests: [{}],
            usage: {
                inputTokens: 10_000,
                outputTokens: 1_200,
                inputTokenDetails: { cacheReadTokens: 8_000 },
            },
            costUsd,
            knownCostUsd,
        },
        curationWeight: 4200,
        curationBudget: 21300,
        contextTokens: 5100,
        contextCapacity: 32768,
        meta: {},
    },
});

test("{§appworld} {§accounting-cost-completeness} {§verdicts} summarizeAppWorldCampaign computes TGC, scenario-complete SGC, collateral regressions, and strict cost completeness", () => {
    const plannedTaskIds = [
        "scenA_1", "scenA_2", "scenA_3",
        "scenB_1", "scenB_2", "scenB_3",
        "scenC_1", // partial scenario (e.g. --only subset): excluded from SGC denominator
    ];
    const records: BenchRecord[] = [
        makeRecord("scenA_1", 1, false, "0.01"),
        makeRecord("scenA_2", 1, false, "0.02"),
        makeRecord("scenA_3", 1, false, "0.01"),
        makeRecord("scenB_1", 1, false, "0.02"),
        makeRecord("scenB_2", 0, true, "0.03"),
        makeRecord("scenB_3", 1, false, "0.01"),
        makeRecord("scenC_1", 1, false, "0.02"),
    ];
    const trials: AppWorldTrialTelemetry[] = records.map((record) => ({
        taskId: record.taskId,
        scenarioId: record.taskId.split("_")[0]!,
        record,
        accounting: null,
        mcpToolCalls: 14,
        mcpToolErrors: 1,
    }));

    const verdicts = computeScenarioVerdicts(
        plannedTaskIds,
        new Map(records.map((r) => [r.taskId, r])),
    );
    assert.equal(verdicts.length, 3);
    assert.deepEqual(
        verdicts.map((v) => ({ id: v.scenarioId, complete: v.complete, passed: v.passed })),
        [
            { id: "scenA", complete: true, passed: true },
            { id: "scenB", complete: true, passed: false },
            { id: "scenC", complete: false, passed: false },
        ],
    );

    const summary = summarizeAppWorldCampaign({
        dataset: "dev",
        topology: "per-app",
        model: "flash",
        totalTools: 469,
        serverCount: 10,
        plannedTaskIds,
        trials,
    });

    assert.equal(summary.gradedTasks, 7);
    assert.equal(summary.passedTasks, 6);
    assert.equal(summary.failedTasks, 1);
    assert.equal(summary.collateralRegressions, 1);
    assert.ok(Math.abs((summary.taskGoalCompletion ?? 0) - (6 / 7) * 100) < 1e-9);
    assert.equal(summary.completeScenarios, 2);
    assert.equal(summary.incompleteScenarios, 1);
    assert.equal(summary.passedScenarios, 1);
    assert.equal(summary.scenarioGoalCompletion, 50);
    assert.equal(summary.totals.costUsd, "0.12");
    assert.equal(summary.totals.costPerSolveUsd, 0.02);
    assert.equal(summary.totals.mcpToolCalls, 98);
    assert.equal(summary.totals.mcpToolErrors, 7);

    // One incomplete trial cost leaves campaign costUsd and costPerSolveUsd null while retaining knownCostUsd.
    const partialTrials = [...trials];
    partialTrials[0] = {
        ...partialTrials[0]!,
        record: makeRecord("scenA_1", 1, false, null, "0.005"),
    };
    const incompleteCostSummary = summarizeAppWorldCampaign({
        dataset: "dev",
        topology: "per-app",
        model: "flash",
        totalTools: 469,
        serverCount: 10,
        plannedTaskIds,
        trials: partialTrials,
    });
    assert.equal(incompleteCostSummary.totals.costUsd, null);
    assert.equal(incompleteCostSummary.totals.costPerSolveUsd, null);
    assert.equal(incompleteCostSummary.totals.knownCostUsd, "0.115");

    const markdown = renderAppWorldReportMarkdown(summary, {
        appworldRevision: "42b5bcf3cd334fee33f0c37c02070a9f5807add5",
    });
    assert.match(markdown, /TGC \(Task Goal Completion\)/);
    assert.match(markdown, /SGC \(Scenario Goal Completion\)/);
    assert.match(markdown, /469 live tools/);
});

test("{§appworld} countMcpDigestCalls counts only model-authored calls to connected AppWorld MCP aliases", () => {
    const counts = countMcpDigestCalls(
        [
            { origin: "model", op: "spotify", status_rx: 200 },
            { origin: "model", op: "supervisor", status_rx: 422 },
            { origin: "model", op: "read", status_rx: 200 },
            { origin: "runtime", op: "spotify", status_rx: 200 },
        ],
        new Set(["spotify", "supervisor"]),
    );
    assert.deepEqual(counts, { calls: 2, errors: 1 });
});

test("{§appworld} verifyPublishableBundle rejects SQLite databases and leaked environment credentials without echoing secrets", () => {
    const dir = mkdtempSync(join(tmpdir(), "plurnk-appworld-bundle-"));
    try {
        writeFileSync(join(dir, "REPORT.md"), "# Clean report\nTGC: 75.0%\n");
        const clean = verifyPublishableBundle(dir, { TEST_PROVIDER_API_KEY: "super-secret-value-12345" });
        assert.equal(clean.checkedFiles, 1);
        assert.equal(clean.secretKeysChecked, 1);

        writeFileSync(join(dir, "records.jsonl"), '{"note":"leaked super-secret-value-12345"}\n');
        assert.throws(
            () => verifyPublishableBundle(dir, { TEST_PROVIDER_API_KEY: "super-secret-value-12345" }),
            (err: unknown) => {
                assert.ok(err instanceof Error);
                assert.match(err.message, /TEST_PROVIDER_API_KEY/);
                // Must NEVER include the secret value itself in the error message!
                assert.ok(!err.message.includes("super-secret-value-12345"));
                return true;
            },
        );

        writeFileSync(join(dir, "records.jsonl"), '{"note":"clean"}\n');
        writeFileSync(join(dir, "plurnk.db"), "sqlite");
        assert.throws(
            () => verifyPublishableBundle(dir, {}),
            /forbidden database file: plurnk\.db/,
        );
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("{§appworld} committed defaults pin the container image and match AppWorld's official MCP agent protocol (50-turn cap, no artificial wall-clock timeout)", () => {
    const defaults = parseEnv(readFileSync(resolve(import.meta.dirname, "..", ".env.defaults"), "utf8"));
    assert.equal(defaults.PLURNK_BENCH_APPWORLD_IMAGE, DEFAULT_APPWORLD_IMAGE);
    assert.equal(defaults.PLURNK_BENCH_APPWORLD_CPUS, "2");
    assert.equal(defaults.PLURNK_BENCH_APPWORLD_MEMORY_MB, "4096");
    assert.equal(defaults.PLURNK_BENCH_APPWORLD_MAX_TURNS, "50");
    assert.equal(defaults.PLURNK_BENCH_APPWORLD_CANDIDATE_TIMEOUT_SEC, "-1");
    const argv = candidateArgv("/tmp/ws", Number(defaults.PLURNK_BENCH_APPWORLD_CANDIDATE_TIMEOUT_SEC), "prompt", Number(defaults.PLURNK_BENCH_APPWORLD_MAX_TURNS));
    assert.ok(!argv.includes("--timeout-ms"), "official MCP protocol runs without an invented wall-clock cutoff");
    const maxTurnsIdx = argv.indexOf("--max-turns");
    assert.notEqual(maxTurnsIdx, -1);
    assert.equal(argv[maxTurnsIdx + 1], "50");
});
