// SPEC {§mcpmark} {§accounting-cost-completeness} {§verdicts}.
// Aggregate an MCPMark local-service campaign (`filesystem` + `postgres`) into
// a self-publishable report and verify bundle hygiene.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { addSettledUsd, summarizeDigestAccounting, type AccountingSummary } from "../src/accounting.ts";
import { readDigest } from "../src/digest.ts";
import type { BenchRecord } from "../src/record.ts";
import { countMcpDigestCalls, medianOf, verifyPublishableBundle, type AppWorldDigestShape } from "../appworld/report.ts";

export { verifyPublishableBundle };

export type McpMarkService = "filesystem" | "postgres";

export interface McpMarkTaskRef {
    readonly service: McpMarkService;
    readonly categoryId: string;
    readonly taskId: string;
    readonly name: string;
}

export interface McpMarkTrialRow {
    readonly service: McpMarkService;
    readonly categoryId: string;
    readonly taskId: string;
    readonly name: string;
    readonly record: BenchRecord;
    readonly accounting: AccountingSummary | null;
    readonly mcpToolCalls: number | null;
    readonly mcpToolErrors: number | null;
}

export interface McpMarkBucketSummary {
    readonly key: string;
    readonly planned: number;
    readonly graded: number;
    readonly passed: number;
    readonly passRate: number | null;
}

export interface McpMarkCampaignSummary {
    readonly schemaVersion: 1;
    readonly serviceFilter: string;
    readonly model: string;
    readonly plannedTasks: number;
    readonly gradedTasks: number;
    readonly ungradedTasks: number;
    readonly passedTasks: number;
    readonly failedTasks: number;
    readonly passRate: number | null;
    readonly byService: readonly McpMarkBucketSummary[];
    readonly byCategory: readonly McpMarkBucketSummary[];
    readonly medians: {
        readonly durationMs: number | null;
        readonly turns: number | null;
        readonly providerRequests: number | null;
        readonly mcpToolCalls: number | null;
        readonly cacheReadTokenRatio: number | null;
        readonly costUsd: number | null;
    };
    readonly totals: {
        readonly providerRequests: number;
        readonly mcpToolCalls: number;
        readonly mcpToolErrors: number;
        readonly inputTokens: number | null;
        readonly outputTokens: number | null;
        readonly cacheReadTokens: number | null;
        readonly costUsd: string | null;
        readonly knownCostUsd: string | null;
        readonly costPerSolveUsd: number | null;
    };
    readonly outcomes: Readonly<Record<string, number>>;
}

export const loadMcpMarkTrialTelemetry = (
    record: BenchRecord,
    task: McpMarkTaskRef,
): McpMarkTrialRow => {
    const digestDir = record.run?.digestDir;
    const digestPath = digestDir ? join(digestDir, "digest.json") : null;
    let accounting: AccountingSummary | null = null;
    let mcpToolCalls: number | null = null;
    let mcpToolErrors: number | null = null;
    if (digestPath && existsSync(digestPath)) {
        const digest = readDigest<AppWorldDigestShape>(digestPath);
        accounting = summarizeDigestAccounting(digest);
        const counts = countMcpDigestCalls(digest.log_entries, new Set([task.service]));
        mcpToolCalls = counts.calls;
        mcpToolErrors = counts.errors;
    }
    return {
        service: task.service,
        categoryId: task.categoryId,
        taskId: task.taskId,
        name: task.name,
        record,
        accounting,
        mcpToolCalls,
        mcpToolErrors,
    };
};

const isGraded = (r: BenchRecord): boolean =>
    r.reward !== undefined && (r.outcome === "pass" || r.outcome === "fail" || r.outcome === "timeout" || r.reward === 1);

const bucketize = (
    tasks: readonly McpMarkTaskRef[],
    byKey: ReadonlyMap<string, McpMarkTrialRow>,
    keyFn: (t: McpMarkTaskRef) => string,
): readonly McpMarkBucketSummary[] => {
    const groups = new Map<string, McpMarkTaskRef[]>();
    for (const t of tasks) {
        const k = keyFn(t);
        const list = groups.get(k) ?? [];
        list.push(t);
        groups.set(k, list);
    }
    return [...groups.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, bucket]) => {
            let graded = 0;
            let passed = 0;
            for (const t of bucket) {
                const row = byKey.get(`${t.service}::${t.name}`);
                if (row && isGraded(row.record)) {
                    graded += 1;
                    if (row.record.reward === 1) passed += 1;
                }
            }
            return {
                key,
                planned: bucket.length,
                graded,
                passed,
                passRate: graded > 0 ? passed / graded : null,
            };
        });
};

export const summarizeMcpMarkCampaign = (input: {
    readonly serviceFilter: string;
    readonly model: string;
    readonly tasks: readonly McpMarkTaskRef[];
    readonly rows: readonly McpMarkTrialRow[];
}): McpMarkCampaignSummary => {
    const byKey = new Map(input.rows.map((r) => [`${r.service}::${r.name}`, r]));
    const outcomes: Record<string, number> = {};
    const durations: number[] = [];
    const turns: number[] = [];
    const requests: number[] = [];
    const mcpCallsList: number[] = [];
    const cacheRatios: number[] = [];
    const costs: number[] = [];
    const settledCosts: string[] = [];
    let graded = 0;
    let passed = 0;
    let failed = 0;
    let providerRequests = 0;
    let mcpToolCalls = 0;
    let mcpToolErrors = 0;
    let inputTokens = 0;
    let inputReported = 0;
    let outputTokens = 0;
    let outputReported = 0;
    let cacheReadTokens = 0;
    let cacheReported = 0;

    for (const row of byKey.values()) {
        const rec = row.record;
        outcomes[rec.outcome] = (outcomes[rec.outcome] ?? 0) + 1;
        if (isGraded(rec)) {
            graded += 1;
            if (rec.reward === 1) passed += 1;
            else failed += 1;
        }
        if (rec.durationMs > 0) durations.push(rec.durationMs);
        if (rec.turns > 0) turns.push(rec.turns);
        if (row.mcpToolCalls !== null) {
            mcpToolCalls += row.mcpToolCalls;
            mcpToolErrors += row.mcpToolErrors ?? 0;
            mcpCallsList.push(row.mcpToolCalls);
        }
        const acc = row.accounting;
        if (acc) {
            providerRequests += acc.providerRequests;
            if (acc.providerRequests > 0) requests.push(acc.providerRequests);
            const inTok = acc.usage?.inputTokens ?? rec.usage?.accounting?.usage?.inputTokens;
            const outTok = acc.usage?.outputTokens ?? rec.usage?.accounting?.usage?.outputTokens;
            const cacheTok = acc.usage?.inputTokenDetails?.cacheReadTokens
                ?? rec.usage?.accounting?.usage?.inputTokenDetails?.cacheReadTokens;
            if (inTok !== undefined) { inputTokens += inTok; inputReported += 1; }
            if (outTok !== undefined) { outputTokens += outTok; outputReported += 1; }
            if (cacheTok !== undefined) { cacheReadTokens += cacheTok; cacheReported += 1; }
            const ratio = acc.cacheEffectiveness?.cacheReadTokenRatio ?? null;
            if (ratio !== null) cacheRatios.push(ratio);
            const knownCost = acc.knownCostUsd ?? acc.costUsd ?? rec.usage?.accounting?.knownCostUsd ?? rec.usage?.accounting?.costUsd ?? null;
            if (knownCost !== null) {
                settledCosts.push(knownCost);
                costs.push(Number(knownCost));
            }
        }
    }

    const knownCostUsd = settledCosts.length > 0 ? addSettledUsd(...settledCosts) : null;
    const costUsd = settledCosts.length === input.tasks.length && input.tasks.length > 0 ? knownCostUsd : null;
    const costPerSolveUsd = knownCostUsd !== null && passed > 0 ? Number(knownCostUsd) / passed : null;

    return {
        schemaVersion: 1,
        serviceFilter: input.serviceFilter,
        model: input.model,
        plannedTasks: input.tasks.length,
        gradedTasks: graded,
        ungradedTasks: Math.max(0, input.tasks.length - graded),
        passedTasks: passed,
        failedTasks: failed,
        passRate: graded > 0 ? passed / graded : null,
        byService: bucketize(input.tasks, byKey, (t) => t.service),
        byCategory: bucketize(input.tasks, byKey, (t) => `${t.service}/${t.categoryId}`),
        medians: {
            durationMs: medianOf(durations),
            turns: medianOf(turns),
            providerRequests: medianOf(requests),
            mcpToolCalls: medianOf(mcpCallsList),
            cacheReadTokenRatio: medianOf(cacheRatios),
            costUsd: medianOf(costs),
        },
        totals: {
            providerRequests,
            mcpToolCalls,
            mcpToolErrors,
            inputTokens: inputReported > 0 ? inputTokens : null,
            outputTokens: outputReported > 0 ? outputTokens : null,
            cacheReadTokens: cacheReported > 0 ? cacheReadTokens : null,
            costUsd,
            knownCostUsd,
            costPerSolveUsd,
        },
        outcomes,
    };
};

const pct = (v: number | null): string => v === null ? "—" : `${(v * 100).toFixed(1)}%`;
const fmtSec = (ms: number | null): string => ms === null ? "—" : `${(ms / 1000).toFixed(1)}s`;

export const renderMcpMarkReportMarkdown = (
    summary: McpMarkCampaignSummary,
    meta?: Record<string, unknown>,
): string => {
    const lines: string[] = [
        `# MCPMark Local Report — \`${summary.serviceFilter}\` · \`${summary.model}\``,
        "",
    ];
    if (meta?.startedAt) lines.push(`- **Started:** ${String(meta.startedAt)}`);
    if (meta?.mcpmarkRevision) lines.push(`- **MCPMark revision:** \`${String(meta.mcpmarkRevision).slice(0, 12)}\``);
    lines.push(
        `- **Pass rate:** **${pct(summary.passRate)}** (${summary.passedTasks}/${summary.gradedTasks} graded; ${summary.plannedTasks} planned)`,
        `- **Medians:** turns=${summary.medians.turns?.toFixed(1) ?? "—"}, wall=${fmtSec(summary.medians.durationMs)}, MCP calls=${summary.medians.mcpToolCalls?.toFixed(1) ?? "—"}, cache hit=${pct(summary.medians.cacheReadTokenRatio)}`,
        `- **MCP totals:** ${summary.totals.mcpToolCalls} calls, ${summary.totals.mcpToolErrors} errors`,
        "",
        "## By Service",
        "",
        "| Service | Pass Rate | Passed / Graded | Planned |",
        "| --- | ---: | ---: | ---: |",
    );
    for (const b of summary.byService) {
        lines.push(`| \`${b.key}\` | ${pct(b.passRate)} | ${b.passed}/${b.graded} | ${b.planned} |`);
    }
    lines.push(
        "",
        "## By Category",
        "",
        "| Category | Pass Rate | Passed / Graded | Planned |",
        "| --- | ---: | ---: | ---: |",
    );
    for (const b of summary.byCategory) {
        lines.push(`| \`${b.key}\` | ${pct(b.passRate)} | ${b.passed}/${b.graded} | ${b.planned} |`);
    }
    lines.push("");
    return lines.join("\n");
};

const main = () => {
    const { positionals } = parseArgs({ allowPositionals: true });
    const dir = positionals[0];
    if (!dir) {
        process.stderr.write("Usage: node mcpmark/report.ts <campaign-dir>\n");
        process.exit(2);
    }
    const campaignDir = resolve(dir);
    const campaign = JSON.parse(readFileSync(join(campaignDir, "campaign.json"), "utf8")) as {
        serviceFilter: string;
        model: string;
        tasks: McpMarkTaskRef[];
        startedAt?: string;
        mcpmarkRevision?: string;
    };
    const recordsPath = join(campaignDir, "records.jsonl");
    const rows: McpMarkTrialRow[] = existsSync(recordsPath)
        ? readFileSync(recordsPath, "utf8")
            .split("\n")
            .filter((l) => l.trim().length > 0)
            .map((l) => {
                const parsed = JSON.parse(l) as McpMarkTrialRow;
                return parsed.accounting === null && parsed.record.run?.digestDir
                    ? loadMcpMarkTrialTelemetry(parsed.record, parsed)
                    : parsed;
            })
        : [];
    const summary = summarizeMcpMarkCampaign({
        serviceFilter: campaign.serviceFilter,
        model: campaign.model,
        tasks: campaign.tasks,
        rows,
    });
    const md = renderMcpMarkReportMarkdown(summary, campaign as unknown as Record<string, unknown>);
    writeFileSync(join(campaignDir, "report.json"), JSON.stringify(summary, null, 2) + "\n");
    writeFileSync(join(campaignDir, "REPORT.md"), md);
    process.stdout.write(md);
};

if (import.meta.url === `file://${process.argv[1]}`) {
    main();
}
