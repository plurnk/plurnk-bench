import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
    buildHlbCampaignReport,
    exportHlbEvidenceBundle,
} from "./hlb_report.ts";

const writeTrialFixture = (
    jobsDir: string,
    runRoot: string,
    opts: {
        task: string;
        benchmark: "terminal-bench-2.1" | "deep-swe";
        reward: number;
        costUsd: string;
        refusal400?: boolean;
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

    const reqAccounting = {
        model: "hlb/deepseek-ai/DeepSeek-V4.1-Flash",
        purpose: "emission",
        usage: {
            inputTokens: 1000,
            outputTokens: 100,
            totalTokens: 1100,
            inputTokenDetails: { noCacheTokens: 200, cacheReadTokens: 800 },
        },
        cost: { kind: "estimated", amount: { currency: "USD", value: opts.costUsd } },
    };

    const accounting = {
        requests: [reqAccounting],
        usage: reqAccounting.usage,
        costUsd: opts.costUsd,
        knownCostUsd: opts.costUsd,
    };

    writeFileSync(join(runDir, "plurnk.db"), "sqlite-placeholder");
    writeFileSync(join(runDir, "record.json"), JSON.stringify({
        harness: "hlb-lite",
        taskId: `${opts.benchmark}/${opts.task}`,
        model: "deepseek-ai/DeepSeek-V4.1-Flash",
        durationMs: 45_000,
        status: 200,
        outcome: opts.reward === 1 ? "pass" : "fail",
        reward: opts.reward,
        turns: 3,
        run: { dbPath: join(runDir, "plurnk.db"), digestDir: join(runDir, "digest") },
        usage: {
            accounting,
            curationWeight: null,
            curationBudget: null,
            contextTokens: null,
            contextCapacity: null,
            meta: {},
        },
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

    writeFileSync(join(runDir, "digest", "digest.json"), JSON.stringify({
        workspaces: [{ accounting }],
        provider_requests: [
            {
                kind: "emission",
                accounting: reqAccounting,
            },
        ],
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
