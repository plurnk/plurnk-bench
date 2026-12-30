// SPEC {§hf-lite-preflight} {§accounting-cost-completeness} {§swebench-comparison} {§verdicts}.
// Aggregate an HF Leaderboard Lite (`hlb_runner.py`) Harbor campaign into
// `<jobs-dir>/report.json` and `REPORT.md` — combining official HLB Lite macro solve rate,
// ATIF/meter/anti-leak audit compliance, accounting telemetry, Plurnk friction views, and
// authored `status >= 400` Problem/RENO census — and optionally export a database-free,
// secret-checked (`verifyPublishableBundle`) public evidence bundle.

import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { verifyPublishableBundle } from "../appworld/report.ts";
import { addSettledUsd, summarizeDigestAccounting, type AccountingSummary, type DigestAccountingInput } from "../src/accounting.ts";
import { readDigest } from "../src/digest.ts";
import { isTrialDir, readTrialDir } from "../src/ingest.ts";
import { PUBLISHED_MARKER } from "../src/publish.ts";
import type { BenchRecord } from "../src/record.ts";
import { median } from "../src/statistics.ts";
import { frictionOf, summarizeFriction, type DigestLogEntry, type Friction, type FrictionInput, type FrictionSummary } from "../swebench/friction.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const COMMUNITY_LIGHT_MANIFEST = join(HERE, "community-light.manifest.json");
const CANARY_12_MANIFEST = join(HERE, "canary-12.manifest.json");
const DEFAULT_COMMUNITY_DIR = join(HERE, "community", "plurnk");

export type HlbBenchmarkId = "terminal-bench-2.1" | "deep-swe";

export interface PlannedHlbTask {
    readonly benchmark: HlbBenchmarkId;
    readonly task: string;
}

export interface HlbAuditSummary {
    readonly ok: boolean;
    readonly trajectoryStatus: string;
    readonly flags: ReadonlyArray<readonly [string, string]>;
    readonly info: ReadonlyArray<{ readonly id: string; readonly detail?: string }>;
    readonly chatCalls: number;
    readonly refusedCalls: number;
    readonly complianceViolations: number;
}

export interface HlbCampaignProvenance {
    readonly schemaVersion?: number;
    readonly corpus?: string;
    readonly corpusVersion?: string;
    readonly setupName?: string;
    readonly setup?: Record<string, unknown>;
    readonly upstreamAlias?: string | null;
    readonly manifestVersion?: string;
    readonly packageDependencies?: Record<string, string>;
    readonly candidateOverlay?: boolean;
    readonly benchHead?: string;
    readonly jobs?: number;
    readonly startedAt?: string;
    readonly plannedTasks?: readonly PlannedHlbTask[];
}

export interface ProblemCensusExample {
    readonly benchmark: HlbBenchmarkId;
    readonly task: string;
    readonly runDirName: string | null;
    readonly target: string | null;
    readonly detail: string | null;
}

export interface ProblemCensusRow {
    readonly key: string;
    readonly op: string;
    readonly status: number;
    readonly problemType: string;
    readonly count: number;
    readonly trialCount: number;
    readonly examples: readonly ProblemCensusExample[];
}

export interface RequiemCandidate {
    readonly benchmark: HlbBenchmarkId;
    readonly task: string;
    readonly outcome: string;
    readonly reward: number | null;
    readonly turns: number;
    readonly authoredRefusals400: number;
    readonly authoredErrorsTotal: number;
    readonly noOperationTurns: number;
    readonly runDirName: string | null;
}

export interface HlbBenchmarkSliceSummary {
    readonly benchmark: HlbBenchmarkId;
    readonly planned: number;
    readonly started: number;
    readonly scored: number;
    readonly passed: number;
    readonly failed: number;
    readonly timedOut: number;
    readonly errored: number;
    readonly cancelled: number;
    readonly unstarted: number;
    readonly solveRatePlanned: number | null;
    readonly solveRateScored: number | null;
}

export interface MetricWithCoverage {
    readonly value: number | null;
    readonly reported: number;
    readonly eligible: number;
}

export interface HlbTrialObserved {
    readonly benchmark: HlbBenchmarkId;
    readonly task: string;
    readonly trialDir: string | null;
    readonly publishedRunDir: string | null;
    readonly record: BenchRecord | null;
    readonly audit: HlbAuditSummary | null;
    readonly accounting: AccountingSummary | null;
    readonly friction: Friction | null;
    readonly authoredProblemEntries: ReadonlyArray<DigestLogEntry & { readonly problem?: { readonly type?: string; readonly detail?: string } | null }>;
}

export interface HlbCampaignReport {
    readonly schemaVersion: 1;
    readonly provenance: HlbCampaignProvenance;
    readonly complete: boolean;
    readonly macroSolveRatePlanned: number | null;
    readonly macroSolveRateScored: number | null;
    readonly microSolveRatePlanned: number | null;
    readonly microSolveRateScored: number | null;
    readonly benchmarks: Readonly<Record<HlbBenchmarkId, HlbBenchmarkSliceSummary>>;
    readonly audit: {
        readonly auditedTrials: number;
        readonly cleanTrials: number;
        readonly validTrajectories: number;
        readonly partialTrajectories: number;
        readonly invalidOrMissingTrajectories: number;
        readonly flaggedTrials: ReadonlyArray<{ readonly benchmark: HlbBenchmarkId; readonly task: string; readonly flags: ReadonlyArray<readonly [string, string]> }>;
        readonly totalChatCalls: number;
        readonly totalRefusedCalls: number;
        readonly totalComplianceViolations: number;
    };
    readonly telemetry: {
        readonly medianDurationMs: MetricWithCoverage;
        readonly medianSuccessfulDurationMs: MetricWithCoverage;
        readonly medianModelTurns: MetricWithCoverage;
        readonly medianProviderRequests: MetricWithCoverage;
        readonly medianCacheReadRatio: MetricWithCoverage;
        readonly totalProviderRequests: number;
        readonly totalRejectedEmissions: number;
        readonly inputTokens: MetricWithCoverage;
        readonly outputTokens: MetricWithCoverage;
        readonly cacheReadTokens: MetricWithCoverage;
        readonly completeCostUsd: string | null;
        readonly knownCostUsd: string | null;
        readonly completeCostTrials: number;
        readonly costPerSolveUsd: number | null;
    };
    readonly friction: FrictionSummary;
    readonly authoredProblemCensus: readonly ProblemCensusRow[];
    readonly requiemShortlist: readonly RequiemCandidate[];
    readonly tasks: ReadonlyArray<{
        readonly benchmark: HlbBenchmarkId;
        readonly task: string;
        readonly state: string;
        readonly outcome: string;
        readonly reward: number | null;
        readonly status: number | null;
        readonly turns: number | null;
        readonly durationMs: number | null;
        readonly costUsd: string | null;
        readonly knownCostUsd: string | null;
        readonly auditOk: boolean | null;
        readonly trajectoryStatus: string | null;
        readonly authoredRefusals400: number;
        readonly runDirName: string | null;
    }>;
}

type DigestWithProblems = DigestAccountingInput & FrictionInput & {
    readonly log_entries?: ReadonlyArray<DigestLogEntry & { readonly problem?: { readonly type?: string; readonly detail?: string } | null }>;
};

const readJsonIfPresent = <T>(path: string): T | null => {
    if (!existsSync(path) || statSync(path).size === 0) return null;
    return JSON.parse(readFileSync(path, "utf8")) as T;
};

export const loadCorpusPlan = (corpus = "community-light"): { readonly corpusVersion: string; readonly plannedTasks: PlannedHlbTask[] } => {
    const manifestPath = corpus === "community-light"
        ? COMMUNITY_LIGHT_MANIFEST
        : corpus === "canary-12"
            ? CANARY_12_MANIFEST
            : resolve(corpus);
    const doc = JSON.parse(readFileSync(manifestPath, "utf8")) as {
        version?: string;
        tasks: Partial<Record<HlbBenchmarkId, string[]>>;
    };
    const plannedTasks: PlannedHlbTask[] = [];
    for (const benchmark of ["terminal-bench-2.1", "deep-swe"] as const) {
        for (const task of doc.tasks[benchmark] ?? []) {
            plannedTasks.push({ benchmark, task });
        }
    }
    return { corpusVersion: doc.version ?? corpus, plannedTasks };
};

export const findLatestTrialDirForTask = (taskJobsDir: string): string | null => {
    if (!existsSync(taskJobsDir)) return null;
    const candidates: Array<{ dir: string; scored: boolean; mtimeMs: number }> = [];
    for (const runEntry of readdirSync(taskJobsDir, { withFileTypes: true })) {
        if (!runEntry.isDirectory()) continue;
        const runPath = join(taskJobsDir, runEntry.name);
        if (isTrialDir(runPath)) {
            const scored = existsSync(join(runPath, "verifier", "reward.txt")) || existsSync(join(runPath, "verifier", "reward.json"));
            candidates.push({ dir: runPath, scored, mtimeMs: statSync(join(runPath, "result.json")).mtimeMs });
            continue;
        }
        for (const child of readdirSync(runPath, { withFileTypes: true })) {
            if (!child.isDirectory()) continue;
            const trialPath = join(runPath, child.name);
            if (!isTrialDir(trialPath)) continue;
            const scored = existsSync(join(trialPath, "verifier", "reward.txt")) || existsSync(join(trialPath, "verifier", "reward.json"));
            candidates.push({ dir: trialPath, scored, mtimeMs: statSync(join(trialPath, "result.json")).mtimeMs });
        }
    }
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => Number(b.scored) - Number(a.scored) || b.mtimeMs - a.mtimeMs || b.dir.localeCompare(a.dir));
    return candidates[0]!.dir;
};

const parseAuditFile = (auditPath: string): HlbAuditSummary | null => {
    const raw = readJsonIfPresent<{
        ok?: boolean;
        trajectory_status?: string;
        flags?: Array<[string, string]>;
        info?: Array<{ id: string; detail?: string }>;
        meter?: {
            calls?: number;
            chat_calls?: number;
            refused?: unknown[];
            refused_calls?: number;
            violations?: unknown[];
            compliance_violations?: number;
        } | null;
    }>(auditPath);
    if (raw === null) return null;
    const refusedCount = Array.isArray(raw.meter?.refused)
        ? raw.meter.refused.length
        : Number(raw.meter?.refused_calls ?? 0);
    const violationsCount = Array.isArray(raw.meter?.violations)
        ? raw.meter.violations.length
        : Number(raw.meter?.compliance_violations ?? 0);
    return {
        ok: Boolean(raw.ok),
        trajectoryStatus: String(raw.trajectory_status ?? "unknown"),
        flags: Array.isArray(raw.flags) ? raw.flags : [],
        info: Array.isArray(raw.info) ? raw.info : [],
        chatCalls: Number(raw.meter?.calls ?? raw.meter?.chat_calls ?? 0),
        refusedCalls: refusedCount,
        complianceViolations: violationsCount,
    };
};

export const inspectHlbTaskTrial = (jobsDir: string, planned: PlannedHlbTask): HlbTrialObserved => {
    const taskJobsDir = join(jobsDir, planned.task);
    const trialDir = findLatestTrialDirForTask(taskJobsDir);
    if (trialDir === null) {
        return {
            benchmark: planned.benchmark,
            task: planned.task,
            trialDir: null,
            publishedRunDir: null,
            record: null,
            audit: null,
            accounting: null,
            friction: null,
            authoredProblemEntries: [],
        };
    }

    const markerPath = join(trialDir, PUBLISHED_MARKER);
    const markerTarget = existsSync(markerPath) ? readFileSync(markerPath, "utf8").trim() : "";
    const publishedRunDir = markerTarget.length > 0 && existsSync(markerTarget) ? markerTarget : null;

    const record = (publishedRunDir ? readJsonIfPresent<BenchRecord>(join(publishedRunDir, "record.json")) : null)
        ?? readTrialDir(trialDir, { harness: "hlb-lite" });

    const audit = parseAuditFile(join(trialDir, "agent", "hlb-audit.json"));

    const digestJsonPath = publishedRunDir && existsSync(join(publishedRunDir, "digest", "digest.json"))
        ? join(publishedRunDir, "digest", "digest.json")
        : existsSync(join(trialDir, "agent", "digest", "digest.json"))
            ? join(trialDir, "agent", "digest", "digest.json")
            : null;

    let accounting: AccountingSummary | null = null;
    let friction: Friction | null = null;
    let authoredProblemEntries: Array<DigestLogEntry & { readonly problem?: { readonly type?: string; readonly detail?: string } | null }> = [];

    if (digestJsonPath !== null) {
        const digest = readDigest<DigestWithProblems>(digestJsonPath);
        accounting = summarizeDigestAccounting(digest);
        friction = frictionOf(digest);
        authoredProblemEntries = (digest.log_entries ?? []).filter(
            (entry) => entry.origin === "model"
                && entry.inherited_history === false
                && typeof entry.status_rx === "number"
                && entry.status_rx >= 400,
        );
    }

    return {
        benchmark: planned.benchmark,
        task: planned.task,
        trialDir,
        publishedRunDir,
        record,
        audit,
        accounting,
        friction,
        authoredProblemEntries,
    };
};

const summarizeSlice = (benchmark: HlbBenchmarkId, trials: readonly HlbTrialObserved[]): HlbBenchmarkSliceSummary => {
    const planned = trials.length;
    let started = 0;
    let scored = 0;
    let passed = 0;
    let failed = 0;
    let timedOut = 0;
    let errored = 0;
    let cancelled = 0;
    let unstarted = 0;

    for (const item of trials) {
        if (item.record === null) {
            unstarted += 1;
            continue;
        }
        started += 1;
        if (item.record.reward !== undefined) scored += 1;
        switch (item.record.outcome) {
            case "pass":
                passed += 1;
                break;
            case "fail":
                failed += 1;
                break;
            case "timeout":
                timedOut += 1;
                break;
            case "cancelled":
                cancelled += 1;
                break;
            case "error":
                errored += 1;
                break;
        }
    }

    return {
        benchmark,
        planned,
        started,
        scored,
        passed,
        failed,
        timedOut,
        errored,
        cancelled,
        unstarted,
        solveRatePlanned: planned === 0 ? null : passed / planned,
        solveRateScored: scored === 0 ? null : passed / scored,
    };
};

const metricMedian = (values: readonly number[], eligible: number): MetricWithCoverage => ({
    value: median([...values]),
    reported: values.length,
    eligible,
});

const metricSum = (values: ReadonlyArray<number | undefined>, eligible: number): MetricWithCoverage => {
    const defined = values.filter((v): v is number => typeof v === "number");
    return {
        value: defined.length === eligible && eligible > 0 ? defined.reduce((a, b) => a + b, 0) : null,
        reported: defined.length,
        eligible,
    };
};

export const summarizeHlbCampaign = (
    provenance: HlbCampaignProvenance,
    trials: readonly HlbTrialObserved[],
): HlbCampaignReport => {
    const tbTrials = trials.filter((t) => t.benchmark === "terminal-bench-2.1");
    const dsTrials = trials.filter((t) => t.benchmark === "deep-swe");
    const tbSlice = summarizeSlice("terminal-bench-2.1", tbTrials);
    const dsSlice = summarizeSlice("deep-swe", dsTrials);

    const activePlannedRates = [tbSlice.solveRatePlanned, dsSlice.solveRatePlanned].filter((r): r is number => r !== null);
    const activeScoredRates = [tbSlice.solveRateScored, dsSlice.solveRateScored].filter((r): r is number => r !== null);
    const totalPlanned = trials.length;
    const totalScored = tbSlice.scored + dsSlice.scored;
    const totalPassed = tbSlice.passed + dsSlice.passed;

    const complete = totalPlanned > 0 && tbSlice.unstarted === 0 && dsSlice.unstarted === 0 && totalScored === totalPlanned;

    let auditedTrials = 0;
    let cleanTrials = 0;
    let validTrajectories = 0;
    let partialTrajectories = 0;
    let invalidOrMissingTrajectories = 0;
    let totalChatCalls = 0;
    let totalRefusedCalls = 0;
    let totalComplianceViolations = 0;
    const flaggedTrials: Array<{ benchmark: HlbBenchmarkId; task: string; flags: ReadonlyArray<readonly [string, string]> }> = [];

    for (const item of trials) {
        if (item.audit === null) {
            if (item.trialDir !== null) invalidOrMissingTrajectories += 1;
            continue;
        }
        auditedTrials += 1;
        if (item.audit.ok) cleanTrials += 1;
        if (item.audit.trajectoryStatus === "valid") validTrajectories += 1;
        else if (item.audit.trajectoryStatus === "partial") partialTrajectories += 1;
        else invalidOrMissingTrajectories += 1;
        if (item.audit.flags.length > 0) {
            flaggedTrials.push({ benchmark: item.benchmark, task: item.task, flags: item.audit.flags });
        }
        totalChatCalls += item.audit.chatCalls;
        totalRefusedCalls += item.audit.refusedCalls;
        totalComplianceViolations += item.audit.complianceViolations;
    }

    const startedTrials = trials.filter((t) => t.record !== null);
    const passedTrials = startedTrials.filter((t) => t.record?.outcome === "pass");

    const durations = startedTrials.map((t) => t.record!.durationMs).filter((n) => n > 0);
    const passDurations = passedTrials.map((t) => t.record!.durationMs).filter((n) => n > 0);
    const modelTurns = startedTrials
        .map((t) => t.friction?.turns?.modelTurns ?? (t.record!.turns > 0 ? t.record!.turns : null))
        .filter((n): n is number => n !== null);
    const providerReqs = startedTrials
        .map((t) => t.accounting?.providerRequests ?? t.record?.usage?.accounting?.requests.length ?? null)
        .filter((n): n is number => n !== null);
    const cacheRatios = startedTrials
        .map((t) => {
            if (t.accounting?.cacheEffectiveness?.cacheReadTokenRatio !== undefined) {
                return t.accounting.cacheEffectiveness.cacheReadTokenRatio;
            }
            const inp = t.record?.usage?.accounting?.usage?.inputTokens;
            const cr = t.record?.usage?.accounting?.usage?.inputTokenDetails?.cacheReadTokens;
            return typeof inp === "number" && inp > 0 && typeof cr === "number" ? cr / inp : null;
        })
        .filter((n): n is number => n !== null);

    const totalProviderRequests = startedTrials.reduce(
        (sum, t) => sum + (t.accounting?.providerRequests ?? t.record?.usage?.accounting?.requests.length ?? 0),
        0,
    );
    const totalRejectedEmissions = startedTrials.reduce((sum, t) => sum + (t.accounting?.rejectedEmissions ?? 0), 0);

    const inputTokens = metricSum(
        startedTrials.map((t) => t.accounting?.usage?.inputTokens ?? t.record?.usage?.accounting?.usage?.inputTokens),
        startedTrials.length,
    );
    const outputTokens = metricSum(
        startedTrials.map((t) => t.accounting?.usage?.outputTokens ?? t.record?.usage?.accounting?.usage?.outputTokens),
        startedTrials.length,
    );
    const cacheReadTokens = metricSum(
        startedTrials.map((t) => t.accounting?.usage?.inputTokenDetails?.cacheReadTokens ?? t.record?.usage?.accounting?.usage?.inputTokenDetails?.cacheReadTokens),
        startedTrials.length,
    );

    const allTrialCosts = trials.map((t) => t.accounting?.costUsd ?? t.record?.usage?.accounting?.costUsd ?? null);
    const completeCostTrials = allTrialCosts.filter((c) => c !== null).length;
    const completeCostUsd = totalPlanned > 0 && completeCostTrials === totalPlanned
        ? addSettledUsd(...allTrialCosts)
        : null;

    const settledKnownCosts = trials
        .map((t) => t.accounting?.knownCostUsd ?? t.record?.usage?.accounting?.knownCostUsd ?? t.record?.usage?.accounting?.costUsd ?? null)
        .filter((c): c is string => c !== null);
    const knownCostUsd = settledKnownCosts.length > 0 ? addSettledUsd(...settledKnownCosts) : null;
    const costPerSolveUsd = completeCostUsd !== null && totalPassed > 0
        ? Number(completeCostUsd) / totalPassed
        : null;

    const frictionSummary = summarizeFriction(
        trials.map((t) => t.friction).filter((f): f is Friction => f !== null),
    );

    const censusMap = new Map<string, {
        op: string;
        status: number;
        problemType: string;
        count: number;
        tasks: Set<string>;
        examples: ProblemCensusExample[];
    }>();

    const requiemShortlist: RequiemCandidate[] = [];

    for (const item of trials) {
        const runDirName = item.publishedRunDir ? basename(item.publishedRunDir) : null;
        let authoredRefusals400 = 0;
        for (const entry of item.authoredProblemEntries) {
            const op = entry.op ?? "?";
            const status = entry.status_rx ?? 0;
            if (status === 400) authoredRefusals400 += 1;
            const problemType = entry.problem?.type ?? "unspecified";
            const key = `${op} ${status} ${problemType}`;
            let bucket = censusMap.get(key);
            if (bucket === undefined) {
                bucket = { op, status, problemType, count: 0, tasks: new Set(), examples: [] };
                censusMap.set(key, bucket);
            }
            bucket.count += 1;
            bucket.tasks.add(`${item.benchmark}/${item.task}`);
            if (bucket.examples.length < 3) {
                bucket.examples.push({
                    benchmark: item.benchmark,
                    task: item.task,
                    runDirName,
                    target: entry.target ?? null,
                    detail: typeof entry.problem?.detail === "string" ? entry.problem.detail.slice(0, 180) : null,
                });
            }
        }

        if (item.record !== null) {
            const noOp = item.friction?.turns?.noOperation ?? 0;
            const authoredErrorsTotal = item.authoredProblemEntries.length;
            if (item.record.outcome !== "pass" || authoredRefusals400 > 0 || noOp > 0) {
                requiemShortlist.push({
                    benchmark: item.benchmark,
                    task: item.task,
                    outcome: item.record.outcome,
                    reward: item.record.reward ?? null,
                    turns: item.friction?.turns?.modelTurns ?? item.record.turns,
                    authoredRefusals400,
                    authoredErrorsTotal,
                    noOperationTurns: noOp,
                    runDirName,
                });
            }
        }
    }

    const authoredProblemCensus: ProblemCensusRow[] = [...censusMap.entries()]
        .map(([key, bucket]) => ({
            key,
            op: bucket.op,
            status: bucket.status,
            problemType: bucket.problemType,
            count: bucket.count,
            trialCount: bucket.tasks.size,
            examples: bucket.examples,
        }))
        .toSorted((a, b) => b.count - a.count || a.key.localeCompare(b.key));

    requiemShortlist.sort((a, b) =>
        b.authoredRefusals400 - a.authoredRefusals400
        || Number(a.outcome === "pass") - Number(b.outcome === "pass")
        || b.noOperationTurns - a.noOperationTurns
        || b.authoredErrorsTotal - a.authoredErrorsTotal
        || a.task.localeCompare(b.task),
    );

    const taskRows = trials.map((item) => {
        const runDirName = item.publishedRunDir ? basename(item.publishedRunDir) : null;
        const authoredRefusals400 = item.authoredProblemEntries.filter((e) => e.status_rx === 400).length;
        return {
            benchmark: item.benchmark,
            task: item.task,
            state: item.trialDir === null ? "unstarted" : (item.record === null ? "unfinished" : "finished"),
            outcome: item.record?.outcome ?? "unstarted",
            reward: item.record?.reward ?? null,
            status: item.record?.status ?? null,
            turns: item.friction?.turns?.modelTurns ?? item.record?.turns ?? null,
            durationMs: item.record?.durationMs ?? null,
            costUsd: item.accounting?.costUsd ?? item.record?.usage?.accounting?.costUsd ?? null,
            knownCostUsd: item.accounting?.knownCostUsd ?? item.record?.usage?.accounting?.knownCostUsd ?? null,
            auditOk: item.audit?.ok ?? null,
            trajectoryStatus: item.audit?.trajectoryStatus ?? null,
            authoredRefusals400,
            runDirName,
        };
    });

    return {
        schemaVersion: 1,
        provenance,
        complete,
        macroSolveRatePlanned: activePlannedRates.length === 0
            ? null
            : activePlannedRates.reduce((a, b) => a + b, 0) / activePlannedRates.length,
        macroSolveRateScored: activeScoredRates.length === 0
            ? null
            : activeScoredRates.reduce((a, b) => a + b, 0) / activeScoredRates.length,
        microSolveRatePlanned: totalPlanned === 0 ? null : totalPassed / totalPlanned,
        microSolveRateScored: totalScored === 0 ? null : totalPassed / totalScored,
        benchmarks: {
            "terminal-bench-2.1": tbSlice,
            "deep-swe": dsSlice,
        },
        audit: {
            auditedTrials,
            cleanTrials,
            validTrajectories,
            partialTrajectories,
            invalidOrMissingTrajectories,
            flaggedTrials,
            totalChatCalls,
            totalRefusedCalls,
            totalComplianceViolations,
        },
        telemetry: {
            medianDurationMs: metricMedian(durations, startedTrials.length),
            medianSuccessfulDurationMs: metricMedian(passDurations, passedTrials.length),
            medianModelTurns: metricMedian(modelTurns, startedTrials.length),
            medianProviderRequests: metricMedian(providerReqs, startedTrials.length),
            medianCacheReadRatio: metricMedian(cacheRatios, startedTrials.length),
            totalProviderRequests,
            totalRejectedEmissions,
            inputTokens,
            outputTokens,
            cacheReadTokens,
            completeCostUsd,
            knownCostUsd,
            completeCostTrials,
            costPerSolveUsd,
        },
        friction: frictionSummary,
        authoredProblemCensus,
        requiemShortlist,
        tasks: taskRows,
    };
};

const pct = (value: number | null): string => value === null ? "n/a" : `${(value * 100).toFixed(2)}%`;
const usd = (value: string | number | null): string => {
    if (value === null) return "incomplete";
    const num = typeof value === "number" ? value : Number(value);
    return Number.isFinite(num) ? `$${num.toFixed(4)}` : String(value);
};

export const renderHlbReportMarkdown = (report: HlbCampaignReport): string => {
    const tb = report.benchmarks["terminal-bench-2.1"];
    const ds = report.benchmarks["deep-swe"];
    const setupModel = String((report.provenance.setup as { route_model?: string } | undefined)?.route_model ?? report.provenance.setupName ?? "unknown");
    const setupEffort = String((report.provenance.setup as { effort?: string } | undefined)?.effort ?? "unknown");
    const deps = report.provenance.packageDependencies ?? {};

    const lines: string[] = [
        `# HF Leaderboard Lite Campaign Report — \`${report.provenance.corpus ?? "community-light"}\` (\`${setupModel}\` @ \`${setupEffort}\`)`,
        "",
        "## Provenance",
        "",
        "| Field | Value |",
        "| --- | --- |",
        `| Corpus | \`${report.provenance.corpus ?? "community-light"}\` (\`${report.provenance.corpusVersion ?? "unknown"}\`) |`,
        `| HLB Route / Effort | \`${setupModel}\` (\`${setupEffort}\`) |`,
        `| Host Upstream Alias | \`${report.provenance.upstreamAlias ?? "unrecorded"}\` |`,
        `| Manifest & Packages | \`plurnk@${deps["@plurnk/plurnk"] ?? report.provenance.manifestVersion ?? "unknown"}\`, \`plurnk-service@${deps["@plurnk/plurnk-service"] ?? "unknown"}\` (overlay: \`${Boolean(report.provenance.candidateOverlay)}\`) |`,
        `| Plurnk Bench Commit | \`${report.provenance.benchHead ?? "unrecorded"}\` |`,
        `| Campaign Complete | \`${report.complete}\` |`,
        "",
        "## Official Oracle & Macro Scores",
        "",
        "| Slice | Passed / Planned | Planned Rate | Scored Rate | Failed | Timeout | Error | Unstarted |",
        "| --- | --- | --- | --- | --- | --- | --- | --- |",
        `| **Terminal-Bench 2.1** | \`${tb.passed} / ${tb.planned}\` | **${pct(tb.solveRatePlanned)}** | ${pct(tb.solveRateScored)} (\`${tb.passed}/${tb.scored}\`) | ${tb.failed} | ${tb.timedOut} | ${tb.errored} | ${tb.unstarted} |`,
        `| **DeepSWE v1.1** | \`${ds.passed} / ${ds.planned}\` | **${pct(ds.solveRatePlanned)}** | ${pct(ds.solveRateScored)} (\`${ds.passed}/${ds.scored}\`) | ${ds.failed} | ${ds.timedOut} | ${ds.errored} | ${ds.unstarted} |`,
        `| **HLB Official Macro Mean** | \`0.5 * TB + 0.5 * DeepSWE\` | **${pct(report.macroSolveRatePlanned)}** | **${pct(report.macroSolveRateScored)}** | — | — | — | — |`,
        `| Micro Task Total | \`${tb.passed + ds.passed} / ${tb.planned + ds.planned}\` | ${pct(report.microSolveRatePlanned)} | ${pct(report.microSolveRateScored)} | ${tb.failed + ds.failed} | ${tb.timedOut + ds.timedOut} | ${tb.errored + ds.errored} | ${tb.unstarted + ds.unstarted} |`,
        "",
        "## HLB ATIF-v1.7, Anti-Leak, & Meter Compliance",
        "",
        "| Check | Count |",
        "| --- | --- |",
        `| Audited Trials (\`audit_ok = true\`) | \`${report.audit.cleanTrials} / ${report.audit.auditedTrials}\` |`,
        `| Valid Non-Partial \`ATIF-v1.7\` Trajectories | \`${report.audit.validTrajectories}\` (partial: \`${report.audit.partialTrajectories}\`, invalid/missing: \`${report.audit.invalidOrMissingTrajectories}\`) |`,
        `| Anti-Leak / Audit Flagged Trials | \`${report.audit.flaggedTrials.length}\` |`,
        `| Meter Proxy Chat Calls | \`${report.audit.totalChatCalls}\` (refusals: \`${report.audit.totalRefusedCalls}\`, wire violations: \`${report.audit.totalComplianceViolations}\`) |`,
        "",
        "## Rollout & Accounting Telemetry",
        "",
        "| Metric | Value | Coverage |",
        "| --- | --- | --- |",
        `| Median Agent Wall Time (All / Pass) | ${report.telemetry.medianDurationMs.value === null ? "n/a" : `${(report.telemetry.medianDurationMs.value / 1000).toFixed(1)}s`} / ${report.telemetry.medianSuccessfulDurationMs.value === null ? "n/a" : `${(report.telemetry.medianSuccessfulDurationMs.value / 1000).toFixed(1)}s`} | ${report.telemetry.medianDurationMs.reported}/${report.telemetry.medianDurationMs.eligible} |`,
        `| Median Model Turns | ${report.telemetry.medianModelTurns.value ?? "n/a"} | ${report.telemetry.medianModelTurns.reported}/${report.telemetry.medianModelTurns.eligible} |`,
        `| Median Physical Provider Requests | ${report.telemetry.medianProviderRequests.value ?? "n/a"} (total: \`${report.telemetry.totalProviderRequests}\`, rejected emissions: \`${report.telemetry.totalRejectedEmissions}\`) | ${report.telemetry.medianProviderRequests.reported}/${report.telemetry.medianProviderRequests.eligible} |`,
        `| Median Cache Read Ratio | ${report.telemetry.medianCacheReadRatio.value === null ? "n/a" : `${(report.telemetry.medianCacheReadRatio.value * 100).toFixed(1)}%`} | ${report.telemetry.medianCacheReadRatio.reported}/${report.telemetry.medianCacheReadRatio.eligible} |`,
        `| Gross Input / Output / Cache-Read Tokens | \`${report.telemetry.inputTokens.value ?? "incomplete"}\` / \`${report.telemetry.outputTokens.value ?? "incomplete"}\` / \`${report.telemetry.cacheReadTokens.value ?? "incomplete"}\` | ${report.telemetry.inputTokens.reported}/${report.telemetry.inputTokens.eligible} |`,
        `| Complete Campaign Cost (USD) | ${usd(report.telemetry.completeCostUsd)} | ${report.telemetry.completeCostTrials}/${tb.planned + ds.planned} complete trials |`,
        `| Known Spend Subtotal (USD) | ${usd(report.telemetry.knownCostUsd)} | settled requests |`,
        `| Cost per Solve (USD) | ${usd(report.telemetry.costPerSolveUsd)} | requires complete campaign cost |`,
        "",
        "## Friction & Authored `status >= 400` Problem / RENO Census",
        "",
        `- Model turns across ${report.friction.turnTrials} digested trials: \`${report.friction.turns?.modelTurns ?? "n/a"}\` (no-operation rail turns: \`${report.friction.turns?.noOperation ?? "n/a"}\`, failed execution streams: \`${report.friction.executionStreams ?? "n/a"}\`).`,
        "",
    ];

    if (report.authoredProblemCensus.length === 0) {
        lines.push("Zero authored `status >= 400` model receipts observed across digested trials.", "");
    } else {
        lines.push(
            "| Verb | Status | Problem Type | Count | Trials | Sample Targets / Details |",
            "| --- | --- | --- | --- | --- | --- |",
        );
        for (const row of report.authoredProblemCensus) {
            const sample = row.examples
                .map((ex) => `\`${ex.task}\`${ex.runDirName ? ` (\`${ex.runDirName}\`)` : ""}${ex.target ? ` target=\`${ex.target.slice(0, 48)}\`` : ""}${ex.detail ? `: ${ex.detail.replaceAll("|", "\\|").replaceAll("\n", " ")}` : ""}`)
                .join("; ");
            lines.push(`| \`${row.op}\` | \`${row.status}\` | \`${row.problemType}\` | \`${row.count}\` | \`${row.trialCount}\` | ${sample} |`);
        }
        lines.push("");
    }

    if (report.requiemShortlist.length > 0) {
        lines.push(
            "## Targeted Investigation / Requiem Shortlist (Top 25)",
            "",
            "| Benchmark | Task | Outcome | Turns | `400` Refusals | Total Errors | No-Op Turns | Published Run |",
            "| --- | --- | --- | --- | --- | --- | --- | --- |",
        );
        for (const cand of report.requiemShortlist.slice(0, 25)) {
            lines.push(`| \`${cand.benchmark}\` | \`${cand.task}\` | \`${cand.outcome}\` | ${cand.turns} | ${cand.authoredRefusals400} | ${cand.authoredErrorsTotal} | ${cand.noOperationTurns} | ${cand.runDirName ? `\`${cand.runDirName}\`` : "—"} |`);
        }
        lines.push("");
    }

    return lines.join("\n");
};

const sanitizeRecordForBundle = (record: BenchRecord, publishedRunDir: string | null): BenchRecord => {
    if (record.run === undefined) return record;
    const { digestDir: _omitDigestDir, dbPath: _rawDbPath, ...restRun } = record.run;
    const runToken = publishedRunDir ? `run:${basename(publishedRunDir)}` : "run:unretained";
    return {
        ...record,
        run: {
            ...restRun,
            dbPath: runToken,
        },
    };
};

export const exportHlbEvidenceBundle = (
    jobsDir: string,
    outDir: string,
    options: { readonly manifestDir?: string; readonly env?: NodeJS.ProcessEnv } = {},
): { readonly report: HlbCampaignReport; readonly checkedFiles: number; readonly secretKeysChecked: number } => {
    const { report, trials } = buildHlbCampaignReport(jobsDir);
    rmSync(outDir, { recursive: true, force: true });
    mkdirSync(outDir, { recursive: true });

    writeFileSync(join(outDir, "campaign.json"), JSON.stringify(report.provenance, null, 2) + "\n");
    writeFileSync(join(outDir, "report.json"), JSON.stringify(report, null, 2) + "\n");
    writeFileSync(join(outDir, "REPORT.md"), renderHlbReportMarkdown(report));

    const manifestSrc = options.manifestDir ?? DEFAULT_COMMUNITY_DIR;
    if (existsSync(manifestSrc)) {
        const manifestDst = join(outDir, "manifest");
        mkdirSync(manifestDst, { recursive: true });
        for (const name of ["manifest.json", "package.json", "package-lock.json", "logo.svg"]) {
            if (existsSync(join(manifestSrc, name))) {
                cpSync(join(manifestSrc, name), join(manifestDst, name));
            }
        }
    }

    const recordLines: string[] = [];
    const auditLines: string[] = [];
    for (const item of trials) {
        if (item.record !== null) {
            recordLines.push(JSON.stringify({
                benchmark: item.benchmark,
                ...sanitizeRecordForBundle(item.record, item.publishedRunDir),
            }));
        }
        if (item.audit !== null) {
            auditLines.push(JSON.stringify({
                benchmark: item.benchmark,
                task: item.task,
                ...item.audit,
            }));
        }
    }
    writeFileSync(join(outDir, "records.jsonl"), recordLines.map((l) => `${l}\n`).join(""));
    writeFileSync(join(outDir, "audits.jsonl"), auditLines.map((l) => `${l}\n`).join(""));

    const verified = verifyPublishableBundle(outDir, options.env ?? process.env);
    return { report, ...verified };
};

export const buildHlbCampaignReport = (
    jobsDir: string,
    corpusOverride?: string,
): { readonly report: HlbCampaignReport; readonly trials: HlbTrialObserved[] } => {
    const resolvedJobsDir = resolve(jobsDir);
    const savedProvenance = readJsonIfPresent<HlbCampaignProvenance>(join(resolvedJobsDir, "campaign.json")) ?? {};
    const corpusName = corpusOverride ?? savedProvenance.corpus ?? "community-light";
    const fallbackPlan = savedProvenance.plannedTasks && savedProvenance.plannedTasks.length > 0
        ? { corpusVersion: savedProvenance.corpusVersion ?? corpusName, plannedTasks: [...savedProvenance.plannedTasks] }
        : loadCorpusPlan(corpusName);

    const provenance: HlbCampaignProvenance = {
        ...savedProvenance,
        corpus: savedProvenance.corpus ?? corpusName,
        corpusVersion: savedProvenance.corpusVersion ?? fallbackPlan.corpusVersion,
        plannedTasks: fallbackPlan.plannedTasks,
    };

    const trials = fallbackPlan.plannedTasks.map((planned) => inspectHlbTaskTrial(resolvedJobsDir, planned));
    const report = summarizeHlbCampaign(provenance, trials);
    writeFileSync(join(resolvedJobsDir, "report.json"), JSON.stringify(report, null, 2) + "\n");
    writeFileSync(join(resolvedJobsDir, "REPORT.md"), renderHlbReportMarkdown(report));
    return { report, trials };
};

const main = (): void => {
    const { values, positionals } = parseArgs({
        args: process.argv.slice(2),
        allowPositionals: true,
        options: {
            corpus: { type: "string" },
            bundle: { type: "string" },
        },
    });
    const jobsDir = positionals[0];
    if (!jobsDir) {
        process.stderr.write("usage: node terminal_bench/hlb_report.ts <jobs-dir> [--corpus <name>] [--bundle <out-dir>]\n");
        process.exit(2);
    }
    if (values.bundle !== undefined) {
        const { report, checkedFiles, secretKeysChecked } = exportHlbEvidenceBundle(resolve(jobsDir), resolve(values.bundle));
        process.stdout.write(renderHlbReportMarkdown(report));
        process.stdout.write(`\nVerified publishable bundle at ${resolve(values.bundle)} (${checkedFiles} files, ${secretKeysChecked} secret keys checked).\n`);
        return;
    }
    const { report } = buildHlbCampaignReport(jobsDir, values.corpus);
    process.stdout.write(renderHlbReportMarkdown(report));
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
