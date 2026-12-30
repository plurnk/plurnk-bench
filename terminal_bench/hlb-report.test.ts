import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
    buildHlbCampaignReport,
    exportHlbEvidenceBundle,
    parseAtifSettledTokens,
    priceAtifTokensUsd,
    renderHlbReportMarkdown,
    resolveHlbBoardRateCard,
} from "./hlb_report.ts";

const writeTrialFixture = (
    jobsDir: string,
    runRoot: string,
    opts: {
        task: string;
        benchmark: "terminal-bench-2.1" | "deep-swe";
        reward: number;
        costUsd: string | null;
        unknownDbCost?: boolean;
        unsettledInFlightRequest?: boolean;
        refusal400?: boolean;
        atif?: {
            rootSteps: ReadonlyArray<{ prompt: number; cached: number; completion: number }>;
            subagentSteps?: ReadonlyArray<{ prompt: number; cached: number; completion: number }>;
        };
    },
): void => {
    const trialDir = join(jobsDir, opts.task, "2026-12-30__07-00-00", `${opts.task}__abc123`);
    mkdirSync(join(trialDir, "agent"), { recursive: true });
    mkdirSync(join(trialDir, "verifier"), { recursive: true });

    const runDir = join(runRoot, `run900-${opts.task}`);
    mkdirSync(join(runDir, "digest"), { recursive: true });

    writeFileSync(join(trialDir, "result.json"), JSON.stringify({
        task_name: `${opts.benchmark}/${opts.task}`,
        trial_name: `${opts.task}__abc123`,
        started_at: "2026-12-30T12:00:00Z",
        finished_at: "2026-12-30T12:01:00Z",
        config: { agent: { model_name: "deepseek-ai/DeepSeek-V4.1-Flash" } },
        exception_info: null,
    }));
    writeFileSync(join(trialDir, "verifier", "reward.txt"), `${opts.reward}\n`);
    writeFileSync(join(trialDir, "agent", "hlb-audit.json"), JSON.stringify({
        ok: true,
        trajectory_status: "valid",
        flags: [],
        info: [],
        meter: { present: true, ok: true, calls: 4, refused: [], violations: [] },
    }));
    writeFileSync(join(trialDir, ".plurnk-bench-published"), `${runDir}\n`);

    if (opts.atif !== undefined) {
        const rootSteps = [
            { step_id: 1, source: "user", message: "Solve the task." },
            ...opts.atif.rootSteps.map((m, idx) => ({
                step_id: idx + 2,
                source: "agent",
                message: "working",
                metrics: {
                    prompt_tokens: m.prompt,
                    cached_tokens: m.cached,
                    completion_tokens: m.completion,
                },
            })),
        ];
        const subagent_trajectories = opts.atif.subagentSteps
            ? [
                {
                    schema_version: "ATIF-v1.7",
                    trajectory_id: "sub-1",
                    session_id: "sess-sub-1",
                    agent: { name: "plurnk", version: "14.6.0", model_name: "deepseek-ai/DeepSeek-V4.1-Flash" },
                    steps: [
                        { step_id: 1, source: "user", message: "Subtask" },
                        ...opts.atif.subagentSteps.map((m, idx) => ({
                            step_id: idx + 2,
                            source: "agent",
                            message: "subagent done",
                            metrics: {
                                prompt_tokens: m.prompt,
                                cached_tokens: m.cached,
                                completion_tokens: m.completion,
                            },
                        })),
                    ],
                    extra: { partial: false },
                },
            ]
            : undefined;
        writeFileSync(join(trialDir, "agent", "trajectory.json"), JSON.stringify({
            schema_version: "ATIF-v1.7",
            session_id: `sess-${opts.task}`,
            agent: { name: "plurnk", version: "14.6.0", model_name: "deepseek-ai/DeepSeek-V4.1-Flash" },
            steps: rootSteps,
            ...(subagent_trajectories ? { subagent_trajectories } : {}),
            extra: { partial: false },
        }));
    }

    const reqAccounting = {
        model: "hlb/deepseek-ai/DeepSeek-V4.1-Flash",
        purpose: "emission",
        usage: {
            inputTokens: 1000,
            outputTokens: 100,
            totalTokens: 1100,
            inputTokenDetails: { noCacheTokens: 200, cacheReadTokens: 800 },
        },
        cost: opts.unknownDbCost || opts.costUsd === null
            ? { kind: "unknown" }
            : { kind: "estimated", amount: { currency: "USD", value: opts.costUsd } },
    };

    const workspaceAccounting = opts.unsettledInFlightRequest
        ? null
        : {
            requests: [reqAccounting],
            usage: reqAccounting.usage,
            costUsd: opts.unknownDbCost ? null : opts.costUsd,
            knownCostUsd: opts.unknownDbCost ? null : opts.costUsd,
        };

    writeFileSync(join(runDir, "plurnk.db"), "sqlite-placeholder");
    writeFileSync(join(runDir, "record.json"), JSON.stringify({
        harness: "hlb-lite",
        taskId: `${opts.benchmark}/${opts.task}`,
        model: "deepseek-ai/DeepSeek-V4.1-Flash",
        durationMs: 45_000,
        status: opts.unsettledInFlightRequest ? 499 : 200,
        outcome: opts.reward === 1 ? "pass" : (opts.unsettledInFlightRequest ? "cancelled" : "fail"),
        reward: opts.reward,
        turns: 3,
        run: { dbPath: join(runDir, "plurnk.db"), digestDir: join(runDir, "digest") },
        ...(workspaceAccounting !== null
            ? {
                usage: {
                    accounting: workspaceAccounting,
                    curationWeight: null,
                    curationBudget: null,
                    contextTokens: null,
                    contextCapacity: null,
                    meta: {},
                },
            }
            : {}),
    }));

    const logEntries = opts.refusal400
        ? [
            {
                turn_id: 1,
                origin: "model",
                inherited_history: false,
                ambient_event_id: null,
                op: "edit",
                target: "file:///app/server.py",
                status_rx: 400,
                problem: {
                    type: "https://problems.plurnk.xyz/parser/invalid-edit",
                    detail: "Missing replacement payload.",
                },
            },
        ]
        : [];

    const providerRequests = opts.unsettledInFlightRequest
        ? [
            { kind: "emission", accounting: reqAccounting },
            { kind: "emission", accounting: null },
        ]
        : [
            { kind: "emission", accounting: reqAccounting },
        ];

    writeFileSync(join(runDir, "digest", "digest.json"), JSON.stringify({
        workspaces: [{ accounting: workspaceAccounting }],
        provider_requests: providerRequests,
        turns: [{ id: 1, producer: "model", program: "plurnk.done({})" }],
        turn_attempts: [{ turn_id: 1, accepted: true }],
        log_entries: logEntries,
    }));
};

test("{§hf-lite-preflight} summarizeHlbCampaign computes macro vs micro solve rates, authored 400 census, and sanitized publishable bundle", () => {
    const tmp = mkdtempSync(join(tmpdir(), "hlb-report-test-"));
    try {
        const jobsDir = join(tmp, "jobs");
        const runsDir = join(tmp, "runs");
        const bundleDir = join(tmp, "bundle");
        mkdirSync(jobsDir, { recursive: true });
        mkdirSync(runsDir, { recursive: true });

        writeFileSync(join(jobsDir, "campaign.json"), JSON.stringify({
            schemaVersion: 1,
            corpus: "custom-mini",
            corpusVersion: "2026-12-18b",
            setupName: "deepseek",
            setup: { route_model: "deepseek-ai/DeepSeek-V4.1-Flash", effort: "low" },
            upstreamAlias: "deepdumb",
            manifestVersion: "14.6.0",
            packageDependencies: { "@plurnk/plurnk": "14.6.0", "@plurnk/plurnk-service": "14.10.0" },
            candidateOverlay: false,
            plannedTasks: [
                { benchmark: "terminal-bench-2.1", task: "tb-pass-1" },
                { benchmark: "terminal-bench-2.1", task: "tb-pass-2" },
                { benchmark: "deep-swe", task: "ds-fail-1" },
            ],
        }));

        writeTrialFixture(jobsDir, runsDir, {
            task: "tb-pass-1",
            benchmark: "terminal-bench-2.1",
            reward: 1,
            costUsd: "0.015",
        });
        writeTrialFixture(jobsDir, runsDir, {
            task: "tb-pass-2",
            benchmark: "terminal-bench-2.1",
            reward: 1,
            costUsd: "0.025",
        });
        writeTrialFixture(jobsDir, runsDir, {
            task: "ds-fail-1",
            benchmark: "deep-swe",
            reward: 0,
            costUsd: "0.02",
            refusal400: true,
        });

        const { report } = buildHlbCampaignReport(jobsDir);
        assert.equal(report.complete, true);
        // TB: 2/2 = 1.0, DeepSWE: 0/1 = 0.0 -> Official HLB macro mean = 0.5, micro = 2/3
        assert.equal(report.macroSolveRatePlanned, 0.5);
        assert.ok(Math.abs((report.microSolveRatePlanned ?? 0) - 2 / 3) < 1e-9);
        assert.equal(report.audit.cleanTrials, 3);
        assert.equal(report.audit.validTrajectories, 3);
        assert.equal(report.audit.totalChatCalls, 12);
        assert.equal(report.telemetry.completeCostUsd, "0.06");
        assert.equal(report.authoredProblemCensus.length, 1);
        assert.equal(report.authoredProblemCensus[0]?.key, "edit 400 https://problems.plurnk.xyz/parser/invalid-edit");
        assert.equal(report.requiemShortlist.length, 1);
        assert.equal(report.requiemShortlist[0]?.task, "ds-fail-1");

        const exported = exportHlbEvidenceBundle(jobsDir, bundleDir, {
            env: { DEEPSEEK_API_KEY: "super-secret-deepseek-credential" },
        });
        assert.ok(exported.checkedFiles >= 5);
        assert.equal(exported.secretKeysChecked, 1);
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
});

test("{§hf-lite-preflight} {§accounting-cost-completeness} hlb_report computes recursive ATIF settled tokens and HLB board-rate costs across setups while preserving unknown DB cost completeness", () => {
    // 1. Verify all three official HLB board rate cards (coreweave, baseten, deepinfra) and uncached clamping
    const deepseekCard = resolveHlbBoardRateCard({ setupName: "deepseek" });
    assert.ok(deepseekCard !== null);
    assert.equal(deepseekCard.provider, "coreweave");
    assert.equal(deepseekCard.inputPer1M, 0.13);
    assert.equal(deepseekCard.cacheReadPer1M, 0.002);
    assert.equal(deepseekCard.outputPer1M, 0.59);

    const glmCard = resolveHlbBoardRateCard({ setup: { route_model: "zai-org/GLM-5.3-Flash:zai-org" } });
    assert.ok(glmCard !== null);
    assert.equal(glmCard.provider, "baseten");
    assert.equal(glmCard.inputPer1M, 0.15);
    assert.equal(glmCard.cacheReadPer1M, 0.03);
    assert.equal(glmCard.outputPer1M, 0.5);

    const inklingCard = resolveHlbBoardRateCard({ setup: { route_model: "thinkingmachines/Inkling-2-Mini@deepinfra" } });
    assert.ok(inklingCard !== null);
    assert.equal(inklingCard.provider, "deepinfra");
    assert.equal(inklingCard.inputPer1M, 0.075);
    assert.equal(inklingCard.cacheReadPer1M, 0.015);
    assert.equal(inklingCard.outputPer1M, 0.3);

    // 1M uncached + 2M cached + 0.5M output on GLM = 0.15 + 0.06 + 0.25 = $0.46
    assert.ok(
        Math.abs(
            priceAtifTokensUsd(
                {
                    promptTokens: 3_000_000,
                    cachedTokens: 2_000_000,
                    uncachedPromptTokens: 1_000_000,
                    completionTokens: 500_000,
                    cacheReadRatio: 2 / 3,
                },
                glmCard,
            ) - 0.46,
        ) < 1e-12,
    );

    const tmp = mkdtempSync(join(tmpdir(), "hlb-report-board-cost-"));
    try {
        // Check cached > prompt clamping in parseAtifSettledTokens (`max(0, prompt - cached)`)
        const overCachedPath = join(tmp, "overcached.json");
        writeFileSync(overCachedPath, JSON.stringify({
            schema_version: "ATIF-v1.7",
            steps: [{ step_id: 1, source: "agent", metrics: { prompt_tokens: 500, cached_tokens: 700, completion_tokens: 50 } }],
        }));
        const clampedTok = parseAtifSettledTokens(overCachedPath);
        assert.ok(clampedTok !== null);
        assert.equal(clampedTok.uncachedPromptTokens, 0);

        // Check 0-own-step root trajectory with recursive FinalMetrics (https://repo.possumtech.com/plurnk/plurnk-service/issues/1857) never double-counts subagents
        const zeroOwnRootPath = join(tmp, "zero-own-root.json");
        writeFileSync(zeroOwnRootPath, JSON.stringify({
            schema_version: "ATIF-v1.7",
            steps: [{ step_id: 1, source: "system", message: "Delegated only." }],
            final_metrics: {
                total_prompt_tokens: 5_000,
                total_cached_tokens: 4_000,
                total_completion_tokens: 600,
                extra: {
                    subagent_count: 1,
                    subagent_prompt_tokens: 5_000,
                    subagent_cached_tokens: 4_000,
                    subagent_completion_tokens: 600,
                },
            },
            subagent_trajectories: [
                {
                    schema_version: "ATIF-v1.7",
                    trajectory_id: "sub_1",
                    steps: [{ step_id: 1, source: "agent", metrics: { prompt_tokens: 5_000, cached_tokens: 4_000, completion_tokens: 600 } }],
                    final_metrics: { total_prompt_tokens: 5_000, total_cached_tokens: 4_000, total_completion_tokens: 600 },
                },
            ],
        }));
        const zeroOwnTok = parseAtifSettledTokens(zeroOwnRootPath);
        assert.ok(zeroOwnTok !== null);
        assert.equal(zeroOwnTok.promptTokens, 5_000);
        assert.equal(zeroOwnTok.cachedTokens, 4_000);
        assert.equal(zeroOwnTok.uncachedPromptTokens, 1_000);
        assert.equal(zeroOwnTok.completionTokens, 600);

        const jobsDir = join(tmp, "jobs");
        const runsDir = join(tmp, "runs");
        mkdirSync(jobsDir, { recursive: true });
        mkdirSync(runsDir, { recursive: true });

        writeFileSync(join(jobsDir, "campaign.json"), JSON.stringify({
            schemaVersion: 1,
            corpus: "custom-hlb",
            corpusVersion: "2026-12-18b",
            setupName: "deepseek",
            setup: { route_model: "deepseek-ai/DeepSeek-V4.1-Flash", effort: "low" },
            upstreamAlias: "deepdumb",
            plannedTasks: [
                { benchmark: "terminal-bench-2.1", task: "tb-subagent-pass" },
                { benchmark: "deep-swe", task: "ds-timeout-cancelled" },
            ],
        }));

        // Trial 1: root + subagent trajectory, unknown DB cost (hlb/<model> inside container)
        // Root: prompt 1,000,000, cached 800,000, completion 100,000
        // Subagent: prompt 500,000, cached 400,000, completion 50,000
        // Total trial 1: prompt 1,500,000, cached 1,200,000, uncached 300,000, completion 150,000
        // DeepSeek board cost = 0.3 * 0.13 + 1.2 * 0.002 + 0.15 * 0.59 = 0.039 + 0.0024 + 0.0885 = $0.1299
        writeTrialFixture(jobsDir, runsDir, {
            task: "tb-subagent-pass",
            benchmark: "terminal-bench-2.1",
            reward: 1,
            costUsd: null,
            unknownDbCost: true,
            atif: {
                rootSteps: [{ prompt: 1_000_000, cached: 800_000, completion: 100_000 }],
                subagentSteps: [{ prompt: 500_000, cached: 400_000, completion: 50_000 }],
            },
        });

        // Trial 2: timed-out trial with an aborted in-flight request (workspace accounting === null)
        // Settled ATIF steps: prompt 2,000,000, cached 1,500,000, uncached 500,000, completion 200,000
        // DeepSeek board cost = 0.5 * 0.13 + 1.5 * 0.002 + 0.2 * 0.59 = 0.065 + 0.003 + 0.118 = $0.1860
        writeTrialFixture(jobsDir, runsDir, {
            task: "ds-timeout-cancelled",
            benchmark: "deep-swe",
            reward: 0,
            costUsd: null,
            unknownDbCost: true,
            unsettledInFlightRequest: true,
            atif: {
                rootSteps: [{ prompt: 2_000_000, cached: 1_500_000, completion: 200_000 }],
            },
        });

        const { report } = buildHlbCampaignReport(jobsDir);
        // DB {§accounting-cost-completeness} stays strictly incomplete (0/2 complete trials; 1/2 DB usage)
        assert.equal(report.telemetry.completeCostUsd, null);
        assert.equal(report.telemetry.completeCostTrials, 0);
        assert.equal(report.telemetry.inputTokens.value, null);
        assert.equal(report.telemetry.inputTokens.reported, 1);
        assert.equal(report.telemetry.inputTokens.eligible, 2);

        // Recursive ATIF settled tokens and HLB board-rate costs are complete across 2/2 trajectories
        assert.equal(report.hlbBoard.overall.complete, true);
        assert.equal(report.hlbBoard.overall.trajectoryTrials, 2);
        assert.equal(report.hlbBoard.overall.tokens?.promptTokens, 3_500_000);
        assert.equal(report.hlbBoard.overall.tokens?.cachedTokens, 2_700_000);
        assert.equal(report.hlbBoard.overall.tokens?.uncachedPromptTokens, 800_000);
        assert.equal(report.hlbBoard.overall.tokens?.completionTokens, 350_000);

        // Total board cost = 0.1299 + 0.1860 = $0.3159; /2 trials = $0.15795; /1 pass = $0.3159
        assert.ok(Math.abs((report.hlbBoard.overall.totalCostUsd ?? 0) - 0.3159) < 1e-12);
        assert.ok(Math.abs((report.hlbBoard.overall.costPerTrialUsd ?? 0) - 0.15795) < 1e-12);
        assert.ok(Math.abs((report.hlbBoard.overall.costPerPassUsd ?? 0) - 0.3159) < 1e-12);
        assert.ok(Math.abs((report.hlbBoard.benchmarks["terminal-bench-2.1"].totalCostUsd ?? 0) - 0.1299) < 1e-12);
        assert.ok(Math.abs((report.hlbBoard.benchmarks["deep-swe"].totalCostUsd ?? 0) - 0.186) < 1e-12);
        assert.equal(report.hlbBoard.benchmarks["deep-swe"].costPerPassUsd, null);

        const md = renderHlbReportMarkdown(report);
        assert.match(md, /Official HLB Board-Rate Cost & Settled ATIF Token Projection/);
        assert.match(md, /\*\*Terminal-Bench 2\.1\*\*/);
        assert.match(md, /\*\*DeepSWE v1\.1\*\*/);
        assert.match(md, /\*\*Overall Campaign\*\*/);
        assert.match(md, /\*\*\$0\.32\*\* \(`\$0\.3159`\)/);
        assert.match(md, /\*\*\$0\.1580\*\*/);
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
});
