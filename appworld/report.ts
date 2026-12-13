// SPEC {§appworld} {§accounting-cost-completeness} {§verdicts}.
// Aggregate an AppWorld pure-MCP campaign into a self-publishable report and
// verify release-bundle hygiene without printing secret values.

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { addSettledUsd, summarizeDigestAccounting, type AccountingSummary } from "../src/accounting.ts";
import { readDigest } from "../src/digest.ts";
import { benchmarksHome } from "../src/host-paths.ts";
import type { BenchRecord } from "../src/record.ts";

export interface AppWorldDigestEntry {
    readonly origin: string;
    readonly op: string;
    readonly status_rx: number;
}

export interface AppWorldDigestShape {
    readonly workspaces: Array<{ readonly accounting: import("../src/accounting.ts").ProviderAccountingProjection | null }>;
    readonly provider_requests: Array<{
        readonly kind: string;
        readonly accounting: { readonly model: string; readonly usage?: import("../src/accounting.ts").ProviderUsageProjection } | null;
    }>;
    readonly turn_attempts: Array<{ readonly accepted: boolean | null }>;
    readonly log_entries?: readonly AppWorldDigestEntry[];
}

export interface AppWorldTrialTelemetry {
    readonly taskId: string;
    readonly scenarioId: string;
    readonly record: BenchRecord;
    readonly accounting: AccountingSummary | null;
    readonly mcpToolCalls: number | null;
    readonly mcpToolErrors: number | null;
}

export interface ScenarioVerdict {
    readonly scenarioId: string;
    readonly plannedTasks: number;
    readonly gradedTasks: number;
    readonly passedTasks: number;
    readonly complete: boolean;
    readonly passed: boolean;
}

export interface AppWorldCampaignSummary {
    readonly schemaVersion: 1;
    readonly dataset: string | null;
    readonly topology: string;
    readonly model: string;
    readonly totalTools: number;
    readonly serverCount: number;
    readonly plannedTasks: number;
    readonly gradedTasks: number;
    readonly ungradedTasks: number;
    readonly passedTasks: number;
    readonly failedTasks: number;
    readonly collateralRegressions: number;
    readonly taskGoalCompletion: number | null;
    readonly completeScenarios: number;
    readonly incompleteScenarios: number;
    readonly passedScenarios: number;
    readonly scenarioGoalCompletion: number | null;
    readonly medians: {
        readonly durationMs: { readonly value: number | null; readonly reported: number; readonly eligible: number };
        readonly turns: { readonly value: number | null; readonly reported: number; readonly eligible: number };
        readonly providerRequests: { readonly value: number | null; readonly reported: number; readonly eligible: number };
        readonly mcpToolCalls: { readonly value: number | null; readonly reported: number; readonly eligible: number };
        readonly cacheReadTokenRatio: { readonly value: number | null; readonly reported: number; readonly eligible: number };
        readonly costUsd: { readonly value: number | null; readonly reported: number; readonly eligible: number };
    };
    readonly totals: {
        readonly providerRequests: number;
        readonly mcpToolCalls: number;
        readonly mcpToolErrors: number;
        readonly inputTokens: { readonly value: number | null; readonly reported: number; readonly eligible: number };
        readonly outputTokens: { readonly value: number | null; readonly reported: number; readonly eligible: number };
        readonly cacheReadTokens: { readonly value: number | null; readonly reported: number; readonly eligible: number };
        readonly costUsd: string | null;
        readonly knownCostUsd: string | null;
        readonly costPerSolveUsd: number | null;
        readonly completeCostTrials: number;
    };
    readonly outcomes: Readonly<Record<string, number>>;
}

export const scenarioIdOf = (taskId: string): string => taskId.split("_", 1)[0] ?? taskId;

export const medianOf = (values: readonly number[]): number | null => {
    if (values.length === 0) return null;
    const sorted = [...values].toSorted((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1
        ? sorted[middle]!
        : (sorted[middle - 1]! + sorted[middle]!) / 2;
};

export const countMcpDigestCalls = (
    entries: readonly AppWorldDigestEntry[] | undefined,
    mcpAliases: ReadonlySet<string>,
): { readonly calls: number; readonly errors: number } => {
    if (entries === undefined) return { calls: 0, errors: 0 };
    let calls = 0;
    let errors = 0;
    for (const entry of entries) {
        if (entry.origin !== "model" || !mcpAliases.has(entry.op)) continue;
        calls += 1;
        if (entry.status_rx >= 400) errors += 1;
    }
    return { calls, errors };
};

const isGradedOutcome = (record: BenchRecord): boolean =>
    record.reward !== undefined && (record.outcome === "pass" || record.outcome === "fail" || record.reward === 1);

export const computeScenarioVerdicts = (
    plannedTaskIds: readonly string[],
    recordsByTask: ReadonlyMap<string, BenchRecord>,
    expectedScenarioSize = 3,
): ScenarioVerdict[] => {
    const grouped = new Map<string, string[]>();
    for (const taskId of plannedTaskIds) {
        const scenarioId = scenarioIdOf(taskId);
        const list = grouped.get(scenarioId) ?? [];
        list.push(taskId);
        grouped.set(scenarioId, list);
    }
    return [...grouped.entries()]
        .toSorted(([left], [right]) => left.localeCompare(right))
        .map(([scenarioId, taskIds]) => {
            let gradedTasks = 0;
            let passedTasks = 0;
            for (const taskId of taskIds) {
                const record = recordsByTask.get(taskId);
                if (record !== undefined && record.reward !== undefined) {
                    gradedTasks += 1;
                    if (record.reward === 1) passedTasks += 1;
                }
            }
            const complete = taskIds.length >= expectedScenarioSize && gradedTasks === taskIds.length;
            return {
                scenarioId,
                plannedTasks: taskIds.length,
                gradedTasks,
                passedTasks,
                complete,
                passed: complete && passedTasks === taskIds.length,
            };
        });
};

export interface SummarizeCampaignInput {
    readonly dataset: string | null;
    readonly topology: string;
    readonly model: string;
    readonly totalTools: number;
    readonly serverCount: number;
    readonly plannedTaskIds: readonly string[];
    readonly trials: readonly AppWorldTrialTelemetry[];
    readonly expectedScenarioSize?: number;
}

export const summarizeAppWorldCampaign = (input: SummarizeCampaignInput): AppWorldCampaignSummary => {
    const byTask = new Map<string, AppWorldTrialTelemetry>();
    for (const trial of input.trials) byTask.set(trial.taskId, trial);

    const recordsByTask = new Map<string, BenchRecord>();
    for (const [taskId, trial] of byTask.entries()) recordsByTask.set(taskId, trial.record);

    const outcomes: Record<string, number> = {};
    let gradedTasks = 0;
    let passedTasks = 0;
    let failedTasks = 0;
    let collateralRegressions = 0;

    for (const trial of byTask.values()) {
        outcomes[trial.record.outcome] = (outcomes[trial.record.outcome] ?? 0) + 1;
        if (trial.record.reward !== undefined && isGradedOutcome(trial.record)) {
            gradedTasks += 1;
            if (trial.record.reward === 1) passedTasks += 1;
            else failedTasks += 1;
            if (trial.record.p2pRegressed === true) collateralRegressions += 1;
        } else if (trial.record.reward !== undefined) {
            gradedTasks += 1;
            if (trial.record.reward === 1) passedTasks += 1;
            else failedTasks += 1;
            if (trial.record.p2pRegressed === true) collateralRegressions += 1;
        }
    }

    const ungradedTasks = input.plannedTaskIds.length - gradedTasks;
    const taskGoalCompletion = gradedTasks > 0 ? (passedTasks / gradedTasks) * 100 : null;

    const scenarioVerdicts = computeScenarioVerdicts(
        input.plannedTaskIds,
        recordsByTask,
        input.expectedScenarioSize ?? 3,
    );
    const completeList = scenarioVerdicts.filter((item) => item.complete);
    const incompleteScenarios = scenarioVerdicts.length - completeList.length;
    const passedScenarios = completeList.filter((item) => item.passed).length;
    const scenarioGoalCompletion = completeList.length > 0
        ? (passedScenarios / completeList.length) * 100
        : null;

    const trials = [...byTask.values()];
    const eligible = trials.length;
    const durations = trials.map((t) => t.record.durationMs);
    const turns = trials.map((t) => t.record.turns);
    const providerRequests = trials
        .map((t) => t.accounting?.providerRequests)
        .filter((v): v is number => v !== undefined);
    const mcpCalls = trials
        .map((t) => t.mcpToolCalls)
        .filter((v): v is number => v !== null);
    const cacheRatios = trials
        .map((t) => t.accounting?.cacheEffectiveness?.cacheReadTokenRatio ?? null)
        .filter((v): v is number => v !== null);
    const completeTrialCosts = trials
        .map((t) => t.accounting?.costUsd ?? t.record.usage?.accounting?.costUsd ?? null)
        .filter((v): v is string => v !== null);
    const knownTrialCosts = trials
        .map((t) => t.accounting?.knownCostUsd ?? t.record.usage?.accounting?.knownCostUsd ?? t.record.usage?.accounting?.costUsd ?? null)
        .filter((v): v is string => v !== null);

    const inputTokenList = trials
        .map((t) => t.accounting?.usage?.inputTokens ?? t.record.usage?.accounting?.usage?.inputTokens)
        .filter((v): v is number => v !== undefined);
    const outputTokenList = trials
        .map((t) => t.accounting?.usage?.outputTokens ?? t.record.usage?.accounting?.usage?.outputTokens)
        .filter((v): v is number => v !== undefined);
    const cacheReadList = trials
        .map((t) => t.accounting?.usage?.inputTokenDetails?.cacheReadTokens
            ?? t.record.usage?.accounting?.usage?.inputTokenDetails?.cacheReadTokens)
        .filter((v): v is number => v !== undefined);

    // {§accounting-cost-completeness}: campaign total cost and cost-per-solve require complete trial costs across every planned task.
    const allCostsComplete = eligible === input.plannedTaskIds.length
        && eligible > 0
        && completeTrialCosts.length === eligible;
    const totalCostUsd = allCostsComplete ? addSettledUsd(...completeTrialCosts) : null;
    const knownCostUsd = knownTrialCosts.length > 0 ? addSettledUsd(...knownTrialCosts) : null;
    const costPerSolveUsd = totalCostUsd !== null && passedTasks > 0
        ? Number(totalCostUsd) / passedTasks
        : null;

    return {
        schemaVersion: 1,
        dataset: input.dataset,
        topology: input.topology,
        model: input.model,
        totalTools: input.totalTools,
        serverCount: input.serverCount,
        plannedTasks: input.plannedTaskIds.length,
        gradedTasks,
        ungradedTasks,
        passedTasks,
        failedTasks,
        collateralRegressions,
        taskGoalCompletion,
        completeScenarios: completeList.length,
        incompleteScenarios,
        passedScenarios,
        scenarioGoalCompletion,
        medians: {
            durationMs: { value: medianOf(durations), reported: durations.length, eligible },
            turns: { value: medianOf(turns), reported: turns.length, eligible },
            providerRequests: { value: medianOf(providerRequests), reported: providerRequests.length, eligible },
            mcpToolCalls: { value: medianOf(mcpCalls), reported: mcpCalls.length, eligible },
            cacheReadTokenRatio: { value: medianOf(cacheRatios), reported: cacheRatios.length, eligible },
            costUsd: {
                value: medianOf(completeTrialCosts.map(Number)),
                reported: completeTrialCosts.length,
                eligible,
            },
        },
        totals: {
            providerRequests: providerRequests.reduce((sum, n) => sum + n, 0),
            mcpToolCalls: mcpCalls.reduce((sum, n) => sum + n, 0),
            mcpToolErrors: trials.reduce((sum, t) => sum + (t.mcpToolErrors ?? 0), 0),
            inputTokens: {
                value: inputTokenList.length === eligible && eligible > 0
                    ? inputTokenList.reduce((s, n) => s + n, 0)
                    : null,
                reported: inputTokenList.length,
                eligible,
            },
            outputTokens: {
                value: outputTokenList.length === eligible && eligible > 0
                    ? outputTokenList.reduce((s, n) => s + n, 0)
                    : null,
                reported: outputTokenList.length,
                eligible,
            },
            cacheReadTokens: {
                value: cacheReadList.length === eligible && eligible > 0
                    ? cacheReadList.reduce((s, n) => s + n, 0)
                    : null,
                reported: cacheReadList.length,
                eligible,
            },
            costUsd: totalCostUsd,
            knownCostUsd,
            costPerSolveUsd,
            completeCostTrials: completeTrialCosts.length,
        },
        outcomes,
    };
};

const pct = (value: number | null): string =>
    value === null ? "n/a" : `${value.toFixed(1)}%`;

const usd = (value: string | number | null): string =>
    value === null
        ? "unknown"
        : typeof value === "number"
            ? `$${value.toFixed(4)}`
            : `$${value}`;

export const renderAppWorldReportMarkdown = (
    summary: AppWorldCampaignSummary,
    provenance: {
        readonly appworldRevision?: string;
        readonly serviceHead?: string;
        readonly clientHead?: string;
        readonly benchHead?: string;
    } = {},
): string => {
    const lines: string[] = [
        `# AppWorld Pure-MCP Report — \`${summary.model}\``,
        "",
        "## Configuration & Provenance",
        "",
        "| Field | Value |",
        "| --- | --- |",
        `| Dataset / Split | \`${summary.dataset ?? "single-specimen"}\` (${summary.plannedTasks} planned tasks) |`,
        `| MCP Topology | \`${summary.topology}\` (${summary.serverCount} servers, ${summary.totalTools} live tools, \`sh\` disabled) |`,
        `| Candidate Model | \`${summary.model}\` |`,
        `| AppWorld Commit | \`${provenance.appworldRevision ?? "unrecorded"}\` |`,
        `| Plurnk Service / Client | \`${provenance.serviceHead ?? "unrecorded"}\` / \`${provenance.clientHead ?? "unrecorded"}\` |`,
        `| Plurnk Bench | \`${provenance.benchHead ?? "unrecorded"}\` |`,
        "",
        "## Official Oracle Metrics",
        "",
        "| Metric | Score | Coverage |",
        "| --- | --- | --- |",
        `| **TGC (Task Goal Completion)** | **${pct(summary.taskGoalCompletion)}** | ${summary.passedTasks} / ${summary.gradedTasks} graded (${summary.ungradedTasks} ungraded) |`,
        `| **SGC (Scenario Goal Completion)** | **${pct(summary.scenarioGoalCompletion)}** | ${summary.passedScenarios} / ${summary.completeScenarios} complete scenarios (${summary.incompleteScenarios} incomplete) |`,
        `| Collateral-Damage Regressions (\`no_op_pass\`) | ${summary.collateralRegressions} | across ${summary.gradedTasks} graded tasks |`,
        "",
        "## Rollout & Accounting Telemetry",
        "",
        "| Metric | Value | Coverage |",
        "| --- | --- | --- |",
        `| Median Agent Wall Time | ${summary.medians.durationMs.value === null ? "n/a" : `${(summary.medians.durationMs.value / 1000).toFixed(1)}s`} | ${summary.medians.durationMs.reported}/${summary.medians.durationMs.eligible} |`,
        `| Median Model Turns | ${summary.medians.turns.value ?? "n/a"} | ${summary.medians.turns.reported}/${summary.medians.turns.eligible} |`,
        `| Median Physical Provider Requests | ${summary.medians.providerRequests.value ?? "n/a"} | ${summary.medians.providerRequests.reported}/${summary.medians.providerRequests.eligible} |`,
        `| Median MCP Tool Calls | ${summary.medians.mcpToolCalls.value ?? "n/a"} | ${summary.medians.mcpToolCalls.reported}/${summary.medians.mcpToolCalls.eligible} |`,
        `| Total MCP Tool Calls (Errors) | ${summary.totals.mcpToolCalls} (${summary.totals.mcpToolErrors} status >= 400) | ${summary.medians.mcpToolCalls.reported}/${summary.medians.mcpToolCalls.eligible} |`,
        `| Median Cache Read Ratio | ${summary.medians.cacheReadTokenRatio.value === null ? "n/a" : `${(summary.medians.cacheReadTokenRatio.value * 100).toFixed(1)}%`} | ${summary.medians.cacheReadTokenRatio.reported}/${summary.medians.cacheReadTokenRatio.eligible} |`,
        `| Gross Input / Output Tokens | ${summary.totals.inputTokens.value ?? "incomplete"} / ${summary.totals.outputTokens.value ?? "incomplete"} | ${summary.totals.inputTokens.reported}/${summary.totals.inputTokens.eligible} |`,
        `| Complete Campaign Cost (USD) | ${usd(summary.totals.costUsd)} | ${summary.totals.completeCostTrials}/${summary.plannedTasks} complete trials |`,
        `| Known Spend Subtotal (USD) | ${usd(summary.totals.knownCostUsd)} | settled requests |`,
        `| Cost per Solve (USD) | ${usd(summary.totals.costPerSolveUsd)} | requires complete campaign cost |`,
        "",
    ];
    return lines.join("\n");
};

const FORBIDDEN_BUNDLE_EXTENSIONS = new Set([".db", ".db-wal", ".db-shm"]);
const SECRET_KEY_PATTERN = /(?:API_KEY|_TOKEN|_SECRET|_PASSWORD)$/i;

// {§appworld}: verify a self-publishable release directory holds no databases or leaked
// environment credential values without ever printing a secret value.
export const verifyPublishableBundle = (
    bundleDir: string,
    env: NodeJS.ProcessEnv = process.env,
): { readonly checkedFiles: number; readonly secretKeysChecked: number } => {
    const secrets: Array<{ readonly key: string; readonly value: string }> = [];
    for (const [key, raw] of Object.entries(env)) {
        if (!SECRET_KEY_PATTERN.test(key)) continue;
        const trimmed = raw?.trim() ?? "";
        if (trimmed.length >= 8) secrets.push({ key, value: trimmed });
    }

    let checkedFiles = 0;
    const walk = (dir: string): void => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const full = join(dir, entry.name);
            if (entry.isDirectory()) {
                walk(full);
                continue;
            }
            for (const ext of FORBIDDEN_BUNDLE_EXTENSIONS) {
                if (entry.name.endsWith(ext)) {
                    throw new Error(`Release bundle contains forbidden database file: ${relative(bundleDir, full)}`);
                }
            }
            if (!entry.isFile() || statSync(full).size > 32 * 1024 * 1024) continue;
            const content = readFileSync(full, "utf8");
            checkedFiles += 1;
            for (const secret of secrets) {
                if (content.includes(secret.value)) {
                    throw new Error(
                        `Release bundle file ${relative(bundleDir, full)} contains the value of environment credential ${secret.key}`,
                    );
                }
            }
        }
    };
    walk(bundleDir);
    return { checkedFiles, secretKeysChecked: secrets.length };
};

export const loadTrialTelemetryFromRecord = (
    record: BenchRecord,
    mcpAliases: ReadonlySet<string>,
): AppWorldTrialTelemetry => {
    let accounting: AccountingSummary | null = null;
    let mcpToolCalls: number | null = null;
    let mcpToolErrors: number | null = null;

    const rawDbPath = record.run?.dbPath;
    const resolvedRunRoot = rawDbPath?.startsWith("run:")
        ? join(benchmarksHome(), rawDbPath.slice("run:".length))
        : (rawDbPath ? resolve(rawDbPath, "..") : undefined);
    const digestDir = record.run?.digestDir ?? (resolvedRunRoot ? join(resolvedRunRoot, "digest") : undefined);
    const digestJsonPath = digestDir ? join(digestDir, "digest.json") : undefined;
    if (digestJsonPath !== undefined && existsSync(digestJsonPath)) {
        const digest = readDigest<AppWorldDigestShape>(digestJsonPath);
        accounting = summarizeDigestAccounting(digest);
        const counts = countMcpDigestCalls(digest.log_entries, mcpAliases);
        mcpToolCalls = counts.calls;
        mcpToolErrors = counts.errors;
    }

    return {
        taskId: record.taskId,
        scenarioId: scenarioIdOf(record.taskId),
        record,
        accounting,
        mcpToolCalls,
        mcpToolErrors,
    };
};

const main = (): void => {
    const { values, positionals } = parseArgs({
        args: process.argv.slice(2),
        options: {
            json: { type: "boolean", default: false },
        },
        allowPositionals: true,
        strict: true,
    });
    const campaignDir = positionals[0];
    if (campaignDir === undefined) {
        throw new Error("usage: node appworld/report.ts <campaign-dir> [--json]");
    }
    const root = resolve(campaignDir);
    const campaign = JSON.parse(readFileSync(join(root, "campaign.json"), "utf8")) as {
        dataset: string | null;
        topology: string;
        model: string;
        totalTools: number;
        serverCount: number;
        mcpAliases: string[];
        plannedTaskIds: string[];
        provenance?: {
            appworldRevision?: string;
            serviceHead?: string;
            clientHead?: string;
            benchHead?: string;
        };
    };
    const recordsPath = join(root, "records.jsonl");
    const lines = existsSync(recordsPath)
        ? readFileSync(recordsPath, "utf8").split("\n").map((l) => l.trim()).filter((l) => l.length > 0)
        : [];
    const aliases = new Set(campaign.mcpAliases);
    const trials = lines.map((line) => loadTrialTelemetryFromRecord(JSON.parse(line) as BenchRecord, aliases));
    const summary = summarizeAppWorldCampaign({
        dataset: campaign.dataset,
        topology: campaign.topology,
        model: campaign.model,
        totalTools: campaign.totalTools,
        serverCount: campaign.serverCount,
        plannedTaskIds: campaign.plannedTaskIds,
        trials,
    });
    const markdown = renderAppWorldReportMarkdown(summary, campaign.provenance);
    writeFileSync(join(root, "report.json"), JSON.stringify(summary, null, 2) + "\n");
    writeFileSync(join(root, "REPORT.md"), markdown);
    if (values.json) {
        process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
    } else {
        process.stdout.write(markdown);
    }
};

if (import.meta.main) {
    main();
}
