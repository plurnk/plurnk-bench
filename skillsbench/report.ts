// SPEC {§skillsbench} {§accounting-cost-completeness} {§verdicts}.
// Aggregate a paired (no_skills vs with_skills) or single-arm SkillsBench campaign
// into a self-publishable report with Skill Lift overall, by category, and by difficulty.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { addSettledUsd, summarizeDigestAccounting, type AccountingSummary } from "../src/accounting.ts";
import { readDigest } from "../src/digest.ts";
import type { BenchRecord } from "../src/record.ts";
import { medianOf, verifyPublishableBundle } from "../appworld/report.ts";

export { verifyPublishableBundle };

export type SkillsBenchCondition = "no_skills" | "with_skills";

export interface SkillsBenchTaskRef {
    readonly taskId: string;
    readonly taskDigest: string;
    readonly category: string;
    readonly difficulty: string;
    readonly tags: readonly string[];
    readonly skillNames: readonly string[];
}

export interface SkillsBenchTrialRow {
    readonly taskId: string;
    readonly condition: SkillsBenchCondition;
    readonly category: string;
    readonly difficulty: string;
    readonly skillNames: readonly string[];
    readonly record: BenchRecord;
    readonly accounting: AccountingSummary | null;
    readonly skillReads: number | null;
    readonly skillExecs: number | null;
}

export interface SkillsBenchArmSummary {
    readonly condition: SkillsBenchCondition;
    readonly plannedTasks: number;
    readonly gradedTasks: number;
    readonly ungradedTasks: number;
    readonly passedTasks: number;
    readonly failedTasks: number;
    readonly passRate: number | null;
    readonly meanPartialReward: number | null;
    readonly skillAdoptionRate: number | null;
    readonly medians: {
        readonly durationMs: number | null;
        readonly turns: number | null;
        readonly providerRequests: number | null;
        readonly cacheReadTokenRatio: number | null;
        readonly costUsd: number | null;
    };
    readonly totals: {
        readonly providerRequests: number;
        readonly skillReads: number;
        readonly skillExecs: number;
        readonly inputTokens: number | null;
        readonly outputTokens: number | null;
        readonly cacheReadTokens: number | null;
        readonly costUsd: string | null;
        readonly knownCostUsd: string | null;
        readonly costPerSolveUsd: number | null;
    };
    readonly outcomes: Readonly<Record<string, number>>;
}

export interface PairedBucketSummary {
    readonly key: string;
    readonly planned: number;
    readonly noSkillsPassed: number;
    readonly noSkillsGraded: number;
    readonly withSkillsPassed: number;
    readonly withSkillsGraded: number;
    readonly skillLiftPp: number | null;
}

export interface SkillsBenchCampaignSummary {
    readonly schemaVersion: 1;
    readonly taskSet: string;
    readonly model: string;
    readonly plannedTasks: number;
    readonly arms: Partial<Record<SkillsBenchCondition, SkillsBenchArmSummary>>;
    readonly paired: {
        readonly bothGraded: number;
        readonly bothPassed: number;
        readonly bothFailed: number;
        readonly gainedWithSkills: number;
        readonly regressedWithSkills: number;
        readonly skillLiftPp: number | null;
        readonly meanRewardLift: number | null;
        readonly byCategory: readonly PairedBucketSummary[];
        readonly byDifficulty: readonly PairedBucketSummary[];
    } | null;
}

interface SkillDigestEntry {
    readonly origin: string;
    readonly op: string;
    readonly target?: string | null;
    readonly status_rx?: number;
}

interface SkillDigestShape {
    readonly workspaces: Array<{ readonly accounting: import("../src/accounting.ts").ProviderAccountingProjection | null }>;
    readonly provider_requests: Array<{
        readonly kind: string;
        readonly accounting: { readonly model: string; readonly usage?: import("../src/accounting.ts").ProviderUsageProjection } | null;
    }>;
    readonly turn_attempts: Array<{ readonly accepted: boolean | null }>;
    readonly log_entries?: readonly SkillDigestEntry[];
}

export const countSkillDigestUsage = (
    entries: readonly SkillDigestEntry[] | undefined,
    taskSkillNames: ReadonlySet<string>,
): { readonly reads: number; readonly execs: number } => {
    if (!entries || taskSkillNames.size === 0) return { reads: 0, execs: 0 };
    let reads = 0;
    let execs = 0;
    for (const entry of entries) {
        if (entry.origin !== "model") continue;
        const target = typeof entry.target === "string" ? entry.target : "";
        if (!target.startsWith("skill://")) continue;
        const authority = target.slice("skill://".length).split("/", 1)[0] ?? "";
        if (!taskSkillNames.has(authority)) continue;
        if (entry.op === "read" || entry.op === "find") reads += 1;
        else if (entry.op === "sh" || entry.op === "python3" || entry.op === "js" || entry.op === "exec") execs += 1;
    }
    return { reads, execs };
};

export const loadSkillsBenchTrialTelemetry = (
    record: BenchRecord,
    meta: Pick<SkillsBenchTaskRef, "category" | "difficulty" | "skillNames">,
    condition: SkillsBenchCondition,
): SkillsBenchTrialRow => {
    const digestDir = record.run?.digestDir;
    let accounting: AccountingSummary | null = null;
    let skillReads: number | null = null;
    let skillExecs: number | null = null;
    const digestPath = digestDir ? join(digestDir, "digest.json") : null;
    if (digestPath && existsSync(digestPath)) {
        const digest = readDigest<SkillDigestShape>(digestPath);
        accounting = summarizeDigestAccounting(digest);
        const usage = countSkillDigestUsage(digest.log_entries, new Set(meta.skillNames));
        skillReads = usage.reads;
        skillExecs = usage.execs;
    }
    return {
        taskId: record.taskId,
        condition,
        category: meta.category,
        difficulty: meta.difficulty,
        skillNames: meta.skillNames,
        record,
        accounting,
        skillReads,
        skillExecs,
    };
};

const isGraded = (r: BenchRecord): boolean =>
    r.reward !== undefined && (r.outcome === "pass" || r.outcome === "fail" || r.outcome === "timeout" || r.reward === 1);

const summarizeArm = (
    condition: SkillsBenchCondition,
    plannedTasks: number,
    rows: readonly SkillsBenchTrialRow[],
): SkillsBenchArmSummary => {
    const outcomes: Record<string, number> = {};
    const durations: number[] = [];
    const turns: number[] = [];
    const requests: number[] = [];
    const cacheRatios: number[] = [];
    const costs: number[] = [];
    let graded = 0;
    let passed = 0;
    let failed = 0;
    let partialSum = 0;
    let partialCount = 0;
    let providerRequests = 0;
    let skillReads = 0;
    let skillExecs = 0;
    let adoptedTasks = 0;
    let adoptionEligible = 0;
    let inputTokens = 0;
    let inputReported = 0;
    let outputTokens = 0;
    let outputReported = 0;
    let cacheReadTokens = 0;
    let cacheReported = 0;
    const settledCosts: string[] = [];

    for (const row of rows) {
        const rec = row.record;
        outcomes[rec.outcome] = (outcomes[rec.outcome] ?? 0) + 1;
        if (isGraded(rec)) {
            graded += 1;
            if (rec.reward === 1) passed += 1;
            else failed += 1;
            const partial = rec.testPassFraction ?? rec.reward ?? 0;
            partialSum += partial;
            partialCount += 1;
        }
        if (rec.durationMs > 0) durations.push(rec.durationMs);
        if (rec.turns > 0) turns.push(rec.turns);
        if (row.skillReads !== null) {
            skillReads += row.skillReads;
            skillExecs += row.skillExecs ?? 0;
            if (condition === "with_skills" && row.skillNames.length > 0) {
                adoptionEligible += 1;
                if (row.skillReads > 0 || (row.skillExecs ?? 0) > 0) adoptedTasks += 1;
            }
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
            const cacheRatio = acc.cacheEffectiveness?.cacheReadTokenRatio ?? null;
            if (cacheRatio !== null) cacheRatios.push(cacheRatio);
            const knownCost = acc.knownCostUsd ?? acc.costUsd ?? rec.usage?.accounting?.knownCostUsd ?? rec.usage?.accounting?.costUsd ?? null;
            if (knownCost !== null) {
                settledCosts.push(knownCost);
                costs.push(Number(knownCost));
            }
        }
    }

    const knownCostUsd = settledCosts.length > 0 ? addSettledUsd(...settledCosts) : null;
    const costUsd = settledCosts.length === rows.length && rows.length > 0 ? knownCostUsd : null;
    const costPerSolveUsd = knownCostUsd !== null && passed > 0 ? Number(knownCostUsd) / passed : null;

    return {
        condition,
        plannedTasks,
        gradedTasks: graded,
        ungradedTasks: Math.max(0, plannedTasks - graded),
        passedTasks: passed,
        failedTasks: failed,
        passRate: graded > 0 ? passed / graded : null,
        meanPartialReward: partialCount > 0 ? partialSum / partialCount : null,
        skillAdoptionRate: adoptionEligible > 0 ? adoptedTasks / adoptionEligible : null,
        medians: {
            durationMs: medianOf(durations),
            turns: medianOf(turns),
            providerRequests: medianOf(requests),
            cacheReadTokenRatio: medianOf(cacheRatios),
            costUsd: medianOf(costs),
        },
        totals: {
            providerRequests,
            skillReads,
            skillExecs,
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

const summarizeBuckets = (
    tasks: readonly SkillsBenchTaskRef[],
    noByTask: ReadonlyMap<string, SkillsBenchTrialRow>,
    withByTask: ReadonlyMap<string, SkillsBenchTrialRow>,
    keyFn: (t: SkillsBenchTaskRef) => string,
): readonly PairedBucketSummary[] => {
    const groups = new Map<string, SkillsBenchTaskRef[]>();
    for (const task of tasks) {
        const k = keyFn(task);
        const list = groups.get(k) ?? [];
        list.push(task);
        groups.set(k, list);
    }
    return [...groups.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, bucket]) => {
            let noGraded = 0;
            let noPassed = 0;
            let withGraded = 0;
            let withPassed = 0;
            for (const task of bucket) {
                const n = noByTask.get(task.taskId);
                if (n && isGraded(n.record)) {
                    noGraded += 1;
                    if (n.record.reward === 1) noPassed += 1;
                }
                const w = withByTask.get(task.taskId);
                if (w && isGraded(w.record)) {
                    withGraded += 1;
                    if (w.record.reward === 1) withPassed += 1;
                }
            }
            const lift = noGraded > 0 && withGraded > 0
                ? ((withPassed / withGraded) - (noPassed / noGraded)) * 100
                : null;
            return {
                key,
                planned: bucket.length,
                noSkillsPassed: noPassed,
                noSkillsGraded: noGraded,
                withSkillsPassed: withPassed,
                withSkillsGraded: withGraded,
                skillLiftPp: lift !== null ? Number(lift.toFixed(2)) : null,
            };
        });
};

export const summarizeSkillsBenchCampaign = (input: {
    readonly taskSet: string;
    readonly model: string;
    readonly tasks: readonly SkillsBenchTaskRef[];
    readonly rows: readonly SkillsBenchTrialRow[];
}): SkillsBenchCampaignSummary => {
    const noRows = input.rows.filter((r) => r.condition === "no_skills");
    const withRows = input.rows.filter((r) => r.condition === "with_skills");
    const arms: Partial<Record<SkillsBenchCondition, SkillsBenchArmSummary>> = {};
    if (noRows.length > 0) arms.no_skills = summarizeArm("no_skills", input.tasks.length, noRows);
    if (withRows.length > 0) arms.with_skills = summarizeArm("with_skills", input.tasks.length, withRows);

    let paired: SkillsBenchCampaignSummary["paired"] = null;
    if (noRows.length > 0 && withRows.length > 0) {
        const noByTask = new Map(noRows.map((r) => [r.taskId, r]));
        const withByTask = new Map(withRows.map((r) => [r.taskId, r]));
        let bothGraded = 0;
        let bothPassed = 0;
        let bothFailed = 0;
        let gained = 0;
        let regressed = 0;
        let rewardDiffSum = 0;
        for (const task of input.tasks) {
            const n = noByTask.get(task.taskId);
            const w = withByTask.get(task.taskId);
            if (!n || !w || !isGraded(n.record) || !isGraded(w.record)) continue;
            bothGraded += 1;
            const np = n.record.reward === 1;
            const wp = w.record.reward === 1;
            if (np && wp) bothPassed += 1;
            else if (!np && !wp) bothFailed += 1;
            else if (!np && wp) gained += 1;
            else regressed += 1;
            const nr = n.record.testPassFraction ?? n.record.reward ?? 0;
            const wr = w.record.testPassFraction ?? w.record.reward ?? 0;
            rewardDiffSum += (wr - nr);
        }
        const skillLiftPp = bothGraded > 0 ? Number((((gained - regressed) / bothGraded) * 100).toFixed(2)) : null;
        paired = {
            bothGraded,
            bothPassed,
            bothFailed,
            gainedWithSkills: gained,
            regressedWithSkills: regressed,
            skillLiftPp,
            meanRewardLift: bothGraded > 0 ? Number((rewardDiffSum / bothGraded).toFixed(4)) : null,
            byCategory: summarizeBuckets(input.tasks, noByTask, withByTask, (t) => t.category),
            byDifficulty: summarizeBuckets(input.tasks, noByTask, withByTask, (t) => t.difficulty),
        };
    }

    return {
        schemaVersion: 1,
        taskSet: input.taskSet,
        model: input.model,
        plannedTasks: input.tasks.length,
        arms,
        paired,
    };
};

const pct = (v: number | null): string => v === null ? "—" : `${(v * 100).toFixed(1)}%`;
const signedPp = (v: number | null): string => v === null ? "—" : `${v >= 0 ? "+" : ""}${v.toFixed(1)} pp`;
const fmtSec = (ms: number | null): string => ms === null ? "—" : `${(ms / 1000).toFixed(1)}s`;

export const renderSkillsBenchReportMarkdown = (
    summary: SkillsBenchCampaignSummary,
    campaignMeta?: Record<string, unknown>,
): string => {
    const lines: string[] = [
        `# SkillsBench Report — \`${summary.taskSet}\` · \`${summary.model}\``,
        "",
    ];
    if (campaignMeta?.startedAt) {
        lines.push(`- **Started:** ${String(campaignMeta.startedAt)}`);
    }
    if (campaignMeta?.skillsbenchRevision) {
        lines.push(`- **SkillsBench revision:** \`${String(campaignMeta.skillsbenchRevision).slice(0, 12)}\``);
    }
    lines.push(`- **Planned tasks:** ${summary.plannedTasks}`, "");

    lines.push(
        "## Arm Summary",
        "",
        "| Condition | Pass Rate | Mean Partial Reward | Graded | Skill Adoption | Med Turns | Med Wall | Cache Hit | Known USD |",
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    );
    for (const cond of ["no_skills", "with_skills"] as const) {
        const arm = summary.arms[cond];
        if (!arm) continue;
        lines.push(
            `| \`${cond}\` | ${pct(arm.passRate)} (${arm.passedTasks}/${arm.gradedTasks}) | ${pct(arm.meanPartialReward)} | ${arm.gradedTasks}/${arm.plannedTasks} | ${pct(arm.skillAdoptionRate)} | ${arm.medians.turns?.toFixed(1) ?? "—"} | ${fmtSec(arm.medians.durationMs)} | ${pct(arm.medians.cacheReadTokenRatio)} | ${arm.totals.knownCostUsd !== null ? `$${arm.totals.knownCostUsd}` : "—"} |`,
        );
    }
    lines.push("");

    if (summary.paired) {
        const p = summary.paired;
        lines.push(
            "## Paired Skill Lift",
            "",
            `- **Paired graded tasks:** ${p.bothGraded}`,
            `- **Skill Lift (pass rate):** **${signedPp(p.skillLiftPp)}** (\`0→1\` gained: **${p.gainedWithSkills}**, \`1→0\` regressed: **${p.regressedWithSkills}**, both pass: ${p.bothPassed}, both fail: ${p.bothFailed})`,
            `- **Mean partial reward lift:** ${p.meanRewardLift !== null ? `${p.meanRewardLift >= 0 ? "+" : ""}${(p.meanRewardLift * 100).toFixed(1)} pp` : "—"}`,
            "",
            "### By Difficulty",
            "",
            "| Difficulty | No Skills | With Skills | Skill Lift |",
            "| --- | ---: | ---: | ---: |",
        );
        for (const b of p.byDifficulty) {
            lines.push(`| ${b.key} | ${b.noSkillsPassed}/${b.noSkillsGraded} | ${b.withSkillsPassed}/${b.withSkillsGraded} | ${signedPp(b.skillLiftPp)} |`);
        }
        lines.push(
            "",
            "### By Category",
            "",
            "| Category | No Skills | With Skills | Skill Lift |",
            "| --- | ---: | ---: | ---: |",
        );
        for (const b of p.byCategory) {
            lines.push(`| ${b.key} | ${b.noSkillsPassed}/${b.noSkillsGraded} | ${b.withSkillsPassed}/${b.withSkillsGraded} | ${signedPp(b.skillLiftPp)} |`);
        }
        lines.push("");
    }
    return lines.join("\n");
};

const main = () => {
    const { positionals } = parseArgs({ allowPositionals: true });
    const dir = positionals[0];
    if (!dir) {
        process.stderr.write("Usage: node skillsbench/report.ts <campaign-dir>\n");
        process.exit(2);
    }
    const campaignDir = resolve(dir);
    const campaign = JSON.parse(readFileSync(join(campaignDir, "campaign.json"), "utf8")) as {
        taskSet: string;
        model: string;
        tasks: SkillsBenchTaskRef[];
        startedAt?: string;
        skillsbenchRevision?: string;
    };
    const recordsPath = join(campaignDir, "records.jsonl");
    const rows: SkillsBenchTrialRow[] = existsSync(recordsPath)
        ? readFileSync(recordsPath, "utf8")
            .split("\n")
            .filter((line) => line.trim().length > 0)
            .map((line) => {
                const parsed = JSON.parse(line) as SkillsBenchTrialRow;
                return parsed.accounting === null && parsed.record.run?.digestDir
                    ? loadSkillsBenchTrialTelemetry(parsed.record, parsed, parsed.condition)
                    : parsed;
            })
        : [];
    const summary = summarizeSkillsBenchCampaign({
        taskSet: campaign.taskSet,
        model: campaign.model,
        tasks: campaign.tasks,
        rows,
    });
    const markdown = renderSkillsBenchReportMarkdown(summary, campaign as unknown as Record<string, unknown>);
    writeFileSync(join(campaignDir, "report.json"), JSON.stringify(summary, null, 2) + "\n");
    writeFileSync(join(campaignDir, "REPORT.md"), markdown);
    process.stdout.write(markdown);
};

if (import.meta.url === `file://${process.argv[1]}`) {
    main();
}
