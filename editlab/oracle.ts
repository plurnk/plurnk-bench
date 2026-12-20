// {§editlab} — Independent pure-JS reference edit oracle, Latin-square interleaver,
// Wilson intervals, paired sign-flip + Holm tests, and Pareto decision rules.
// Shares zero editing or parsing code with `@plurnk/plurnk-service` or `@plurnk/plurnk-parser`.

import { holm, median, seededUniform, signFlipP } from "../src/statistics.ts";
import type { EditlabArm } from "./arms.ts";

export type LineEnding = "\n" | "\r\n";

export interface SplitDocument {
    readonly lines: string[];
    readonly eol: LineEnding;
    readonly trailingNewline: boolean;
}

export const splitDocument = (raw: string): SplitDocument => {
    const eol: LineEnding = raw.includes("\r\n") ? "\r\n" : "\n";
    if (raw.length === 0) return { lines: [], eol, trailingNewline: false };
    const trailingNewline = raw.endsWith(eol);
    const body = trailingNewline ? raw.slice(0, -eol.length) : raw;
    const lines = body.split(eol);
    return { lines, eol, trailingNewline };
};

export const joinDocument = (
    lines: readonly string[],
    eol: LineEnding,
    trailingNewline: boolean,
): string => {
    if (lines.length === 0) return "";
    return `${lines.join(eol)}${trailingNewline ? eol : ""}`;
};

const assertLineInRange = (lineNo: number, total: number, label: string): void => {
    if (!Number.isInteger(lineNo) || lineNo < 1 || lineNo > total) {
        throw new RangeError(`${label} ${lineNo} out of range 1..${total}`);
    }
};

export const oracleReplaceLine = (raw: string, lineNo: number, replacementLines: readonly string[]): string =>
    oracleReplaceSpan(raw, lineNo, lineNo, replacementLines);

export const oracleReplaceSpan = (
    raw: string,
    startLine: number,
    endLine: number,
    replacementLines: readonly string[],
): string => {
    const doc = splitDocument(raw);
    assertLineInRange(startLine, doc.lines.length, "startLine");
    assertLineInRange(endLine, doc.lines.length, "endLine");
    if (startLine > endLine) {
        throw new RangeError(`startLine ${startLine} exceeds endLine ${endLine}`);
    }
    const next = [
        ...doc.lines.slice(0, startLine - 1),
        ...replacementLines,
        ...doc.lines.slice(endLine),
    ];
    return joinDocument(next, doc.eol, doc.trailingNewline);
};

export const oracleInsertBefore = (
    raw: string,
    lineNo: number,
    insertedLines: readonly string[],
): string => {
    const doc = splitDocument(raw);
    assertLineInRange(lineNo, doc.lines.length, "lineNo");
    const next = [
        ...doc.lines.slice(0, lineNo - 1),
        ...insertedLines,
        ...doc.lines.slice(lineNo - 1),
    ];
    return joinDocument(next, doc.eol, doc.trailingNewline);
};

export const oracleInsertAfter = (
    raw: string,
    lineNo: number,
    insertedLines: readonly string[],
): string => {
    const doc = splitDocument(raw);
    assertLineInRange(lineNo, doc.lines.length, "lineNo");
    const next = [
        ...doc.lines.slice(0, lineNo),
        ...insertedLines,
        ...doc.lines.slice(lineNo),
    ];
    return joinDocument(next, doc.eol, doc.trailingNewline);
};

export const oraclePrepend = (raw: string, insertedLines: readonly string[]): string => {
    const doc = splitDocument(raw);
    const next = [...insertedLines, ...doc.lines];
    return joinDocument(next, doc.eol, doc.lines.length === 0 ? true : doc.trailingNewline);
};

export const oracleAppend = (raw: string, insertedLines: readonly string[]): string => {
    const doc = splitDocument(raw);
    const next = [...doc.lines, ...insertedLines];
    return joinDocument(next, doc.eol, doc.lines.length === 0 ? true : doc.trailingNewline);
};

// 1-based Unicode code-point column replacement `[startCol, endCol)` (endCol exclusive).
export const oracleReplaceColumns = (
    raw: string,
    lineNo: number,
    startCol: number,
    endCol: number,
    replacement: string,
): string => {
    const doc = splitDocument(raw);
    assertLineInRange(lineNo, doc.lines.length, "lineNo");
    const codePoints = Array.from(doc.lines[lineNo - 1]!);
    if (!Number.isInteger(startCol) || startCol < 1 || startCol > codePoints.length + 1) {
        throw new RangeError(`startCol ${startCol} out of range 1..${codePoints.length + 1}`);
    }
    if (!Number.isInteger(endCol) || endCol < startCol || endCol > codePoints.length + 1) {
        throw new RangeError(`endCol ${endCol} out of range ${startCol}..${codePoints.length + 1}`);
    }
    const updatedLine = [
        ...codePoints.slice(0, startCol - 1),
        ...Array.from(replacement),
        ...codePoints.slice(endCol - 1),
    ].join("");
    const next = [...doc.lines];
    next[lineNo - 1] = updatedLine;
    return joinDocument(next, doc.eol, doc.trailingNewline);
};

export const oracleReplacePattern = (
    raw: string,
    matcher: RegExp,
    replacement: string,
): string => {
    if (!matcher.global) {
        throw new Error("oracleReplacePattern requires a global RegExp");
    }
    const doc = splitDocument(raw);
    const next = doc.lines.map((line) => line.replace(matcher, replacement));
    return joinDocument(next, doc.eol, doc.trailingNewline);
};

export type DisjointLineOp =
    | { readonly kind: "replace-span"; readonly startLine: number; readonly endLine: number; readonly lines: readonly string[] }
    | { readonly kind: "insert-before"; readonly lineNo: number; readonly lines: readonly string[] };

export const oracleMultiEdit = (raw: string, ops: readonly DisjointLineOp[]): string => {
    const doc = splitDocument(raw);
    const normalized = ops.map((op, index) => {
        if (op.kind === "replace-span") {
            assertLineInRange(op.startLine, doc.lines.length, "startLine");
            assertLineInRange(op.endLine, doc.lines.length, "endLine");
            if (op.startLine > op.endLine) throw new RangeError("inverted multi-edit span");
            return { startIdx: op.startLine - 1, endIdx: op.endLine, lines: op.lines, index };
        }
        assertLineInRange(op.lineNo, doc.lines.length, "lineNo");
        return { startIdx: op.lineNo - 1, endIdx: op.lineNo - 1, lines: op.lines, index };
    });
    const sortedAsc = normalized.toSorted((a, b) => a.startIdx - b.startIdx || a.endIdx - b.endIdx);
    for (let i = 1; i < sortedAsc.length; i += 1) {
        if (sortedAsc[i]!.startIdx < sortedAsc[i - 1]!.endIdx) {
            throw new Error("oracleMultiEdit requires strictly disjoint line operations");
        }
    }
    const working = [...doc.lines];
    for (const op of sortedAsc.toReversed()) {
        working.splice(op.startIdx, op.endIdx - op.startIdx, ...op.lines);
    }
    return joinDocument(working, doc.eol, doc.trailingNewline);
};

export interface EditGradeInput {
    readonly original: string;
    readonly expected: string;
    readonly actual: string | null;
    readonly eol: LineEnding;
    readonly untouchedPrefixLines: number;
    readonly untouchedSuffixLines: number;
}

export interface EditGradeVerdict {
    readonly oracleMatch: boolean;
    readonly exactBytes: boolean;
    readonly untouchedEolPreserved: boolean;
}

export const gradeEditOutput = ({
    original,
    expected,
    actual,
    eol,
    untouchedPrefixLines,
    untouchedSuffixLines,
}: EditGradeInput): EditGradeVerdict => {
    if (actual === null) {
        return { oracleMatch: false, exactBytes: false, untouchedEolPreserved: false };
    }
    if (actual === expected) {
        return { oracleMatch: true, exactBytes: true, untouchedEolPreserved: true };
    }
    if (eol === "\n") {
        return { oracleMatch: false, exactBytes: false, untouchedEolPreserved: !actual.includes("\r\n") };
    }
    // For CRLF files: require every untouched leading and trailing line to retain its exact `\r\n` bytes
    // (rejecting whole-file LF rewrites), while allowing `\n` vs `\r\n` inside multi-line JSON replacement text.
    const origDoc = splitDocument(original);
    const prefixBytes = untouchedPrefixLines > 0
        ? `${origDoc.lines.slice(0, untouchedPrefixLines).join("\r\n")}\r\n`
        : "";
    const suffixLines = untouchedSuffixLines > 0
        ? origDoc.lines.slice(origDoc.lines.length - untouchedSuffixLines)
        : [];
    const suffixBytes = suffixLines.length > 0
        ? `${suffixLines.join("\r\n")}${origDoc.trailingNewline ? "\r\n" : ""}`
        : "";
    const prefixOk = actual.startsWith(prefixBytes);
    const suffixOk = suffixBytes.length === 0 || (actual.length >= prefixBytes.length + suffixBytes.length && actual.endsWith(suffixBytes));
    const untouchedEolPreserved = prefixOk && suffixOk;
    const logicalMatch = actual.replaceAll("\r\n", "\n") === expected.replaceAll("\r\n", "\n");
    return {
        oracleMatch: untouchedEolPreserved && logicalMatch,
        exactBytes: false,
        untouchedEolPreserved,
    };
};

export interface WilsonInterval {
    readonly successes: number;
    readonly total: number;
    readonly rate: number;
    readonly low: number;
    readonly high: number;
}

export const wilsonInterval = (
    successes: number,
    total: number,
    z = 1.959963984540054,
): WilsonInterval => {
    if (total <= 0) return { successes: 0, total: 0, rate: 0, low: 0, high: 0 };
    const p = successes / total;
    const z2 = z * z;
    const denom = 1 + z2 / total;
    const center = (p + z2 / (2 * total)) / denom;
    const half = (z * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total)) / denom;
    return {
        successes,
        total,
        rate: p,
        low: Math.max(0, center - half),
        high: Math.min(1, center + half),
    };
};

export const expectedTeachingCost = (
    turn0Weight: number,
    pullRate: number,
    editJsonWeight: number,
): number => turn0Weight + pullRate * editJsonWeight;

export interface ScheduledTrial<TTask extends { readonly id: string }> {
    readonly order: number;
    readonly block: number;
    readonly task: TTask;
    readonly arm: EditlabArm;
    readonly key: string;
}

// Latin-square interleaved schedule: for each task `i`, arm order rotates by `i mod K` so
// every arm experiences server state, slot contention, and wall-clock position symmetrically.
export const buildInterleavedPlan = <TTask extends { readonly id: string }>(
    tasks: readonly TTask[],
    arms: readonly EditlabArm[],
): ScheduledTrial<TTask>[] => {
    const plan: ScheduledTrial<TTask>[] = [];
    let order = 0;
    for (let taskIdx = 0; taskIdx < tasks.length; taskIdx += 1) {
        const task = tasks[taskIdx]!;
        for (let offset = 0; offset < arms.length; offset += 1) {
            const arm = arms[(taskIdx + offset) % arms.length]!;
            plan.push({
                order: order++,
                block: taskIdx,
                task,
                arm,
                key: `${task.id}::${arm.id}`,
            });
        }
    }
    return plan;
};

export interface EditlabTrialRecord {
    readonly key: string;
    readonly stage: "quick" | "screen" | "confirm";
    readonly taskId: string;
    readonly kind: "edit" | "collateral";
    readonly family: string;
    readonly phrasing: string | null;
    readonly lineCount: number | null;
    readonly eol: LineEnding | null;
    readonly charset: "ascii" | "unicode" | null;
    readonly armId: EditlabArm["id"];
    readonly model: string;
    readonly finalStatus: number;
    readonly hitMaxTurns: boolean;
    readonly turns: number;
    readonly durationMs: number;
    readonly inputTokens: number | null;
    readonly outputTokens: number | null;
    readonly cacheReadTokens: number | null;
    readonly providerRequests: number;
    readonly rejectedEmissions: number;
    readonly pulledEditJson: boolean;
    readonly observedTurn0Weight: number | null;
    readonly observedEditJsonWeight: number | null;
    readonly editTotalCalls: number;
    readonly editLandedCalls: number;
    readonly editRefusedCalls: number;
    readonly rereadAfterEdit: boolean;
    readonly siblingMutations: number;
    readonly executorEscapes: number;
    readonly advisories: number;
    readonly strikeStreak: number;
    readonly oracleMatch: boolean;
    readonly exactBytes: boolean;
    readonly primaryPass: boolean;
    readonly silentCorruption: boolean;
    readonly collateralPass: boolean;
    readonly failureReason: string | null;
    readonly sessionDir: string;
}

export interface ArmMetricsSummary {
    readonly armId: EditlabArm["id"];
    readonly shortId: EditlabArm["shortId"];
    readonly factor: string;
    readonly turn0Weight: number;
    readonly editJsonWeight: number;
    readonly pullRate: WilsonInterval;
    readonly editPullRate: WilsonInterval;
    readonly expectedTeachingCost: number;
    readonly primaryMatch: WilsonInterval;
    readonly silentCorruption: WilsonInterval;
    readonly firstEditClean: WilsonInterval;
    readonly rereadAfterEdit: WilsonInterval;
    readonly collateralPass: WilsonInterval;
    readonly totalEditRefusals: number;
    readonly totalRejectedEmissions: number;
    readonly medianTurns: number | null;
    readonly medianInputTokens: number | null;
    readonly medianOutputTokens: number | null;
    readonly medianDurationMs: number | null;
    readonly byFamily: Readonly<Record<string, WilsonInterval>>;
}

export interface PairedComparisonRow {
    readonly armId: EditlabArm["id"];
    readonly vsLeaderPrimaryRawP: number;
    readonly vsLeaderPrimaryHolmP: number;
    readonly vsLeaderCorruptionRawP: number;
    readonly vsLeaderCorruptionHolmP: number;
    readonly vsLeaderCollateralRawP: number;
    readonly vsLeaderCollateralHolmP: number;
    readonly vsControlPrimaryDiff: number | null;
    readonly vsControlPrimaryRawP: number | null;
    readonly eliminatedStage1: boolean;
    readonly eliminationReasons: readonly string[];
    readonly paretoOptimal: boolean;
}

export interface EditlabStageSummary {
    readonly stage: "quick" | "screen" | "confirm";
    readonly totalTrials: number;
    readonly arms: readonly ArmMetricsSummary[];
    readonly comparisons: readonly PairedComparisonRow[];
    readonly paretoSurvivors: readonly EditlabArm["id"][];
    readonly recommendedStage2Finalists: readonly EditlabArm["id"][];
    readonly recommendedWinner: EditlabArm["id"] | null;
}

export const summarizeEditlabResults = (
    stage: "quick" | "screen" | "confirm",
    arms: readonly EditlabArm[],
    records: readonly EditlabTrialRecord[],
    alpha = 0.05,
): EditlabStageSummary => {
    const byArm = new Map<EditlabArm["id"], Map<string, EditlabTrialRecord>>();
    for (const arm of arms) byArm.set(arm.id, new Map());
    for (const rec of records) {
        byArm.get(rec.armId)?.set(rec.taskId, rec);
    }

    const armSummaries: ArmMetricsSummary[] = arms.map((arm) => {
        const map = byArm.get(arm.id)!;
        const all = [...map.values()];
        const edits = all.filter((r) => r.kind === "edit");
        const collaterals = all.filter((r) => r.kind === "collateral");
        const turn0Weight = all.find((r) => r.observedTurn0Weight !== null)?.observedTurn0Weight ?? arm.turn0Weight;
        const editJsonWeight = all.find((r) => r.observedEditJsonWeight !== null)?.observedEditJsonWeight ?? arm.editJsonWeight;
        const pullRate = wilsonInterval(all.filter((r) => r.pulledEditJson).length, all.length);
        const editPullRate = wilsonInterval(edits.filter((r) => r.pulledEditJson).length, edits.length);
        const cost = expectedTeachingCost(turn0Weight, pullRate.rate, editJsonWeight);

        const families = [...new Set(all.map((r) => r.family))].toSorted();
        const byFamily: Record<string, WilsonInterval> = {};
        for (const fam of families) {
            const rows = all.filter((r) => r.family === fam);
            const passes = rows.filter((r) => (r.kind === "edit" ? r.primaryPass : r.collateralPass)).length;
            byFamily[fam] = wilsonInterval(passes, rows.length);
        }

        return {
            armId: arm.id,
            shortId: arm.shortId,
            factor: arm.factor,
            turn0Weight,
            editJsonWeight,
            pullRate,
            editPullRate,
            expectedTeachingCost: Number(cost.toFixed(2)),
            primaryMatch: wilsonInterval(edits.filter((r) => r.primaryPass).length, edits.length),
            silentCorruption: wilsonInterval(edits.filter((r) => r.silentCorruption).length, edits.length),
            firstEditClean: wilsonInterval(
                edits.filter((r) => r.primaryPass && r.editRefusedCalls === 0 && r.editLandedCalls >= 1).length,
                edits.length,
            ),
            rereadAfterEdit: wilsonInterval(edits.filter((r) => r.rereadAfterEdit).length, edits.length),
            collateralPass: wilsonInterval(collaterals.filter((r) => r.collateralPass).length, collaterals.length),
            totalEditRefusals: all.reduce((sum, r) => sum + r.editRefusedCalls, 0),
            totalRejectedEmissions: all.reduce((sum, r) => sum + r.rejectedEmissions, 0),
            medianTurns: median(edits.map((r) => r.turns)),
            medianInputTokens: median(edits.map((r) => r.inputTokens).filter((v): v is number => v !== null)),
            medianOutputTokens: median(edits.map((r) => r.outputTokens).filter((v): v is number => v !== null)),
            medianDurationMs: median(edits.map((r) => r.durationMs)),
            byFamily,
        };
    });

    if (armSummaries.length === 0) {
        return {
            stage,
            totalTrials: records.length,
            arms: [],
            comparisons: [],
            paretoSurvivors: [],
            recommendedStage2Finalists: [],
            recommendedWinner: null,
        };
    }

    const primaryLeader = armSummaries.toSorted(
        (a, b) => b.primaryMatch.rate - a.primaryMatch.rate || a.expectedTeachingCost - b.expectedTeachingCost,
    )[0]!;
    const corruptionLeader = armSummaries.toSorted(
        (a, b) => a.silentCorruption.rate - b.silentCorruption.rate || b.primaryMatch.rate - a.primaryMatch.rate,
    )[0]!;
    const collateralLeader = armSummaries.toSorted(
        (a, b) => b.collateralPass.rate - a.collateralPass.rate || b.primaryMatch.rate - a.primaryMatch.rate,
    )[0]!;
    const controlMap = byArm.get("A0-main-anchor");

    const pairedDiffs = (
        armA: EditlabArm["id"],
        armB: EditlabArm["id"],
        kind: "edit" | "collateral",
        metric: (r: EditlabTrialRecord) => number,
    ): number[] => {
        const mapA = byArm.get(armA)!;
        const mapB = byArm.get(armB)!;
        const diffs: number[] = [];
        for (const [taskId, recA] of mapA) {
            if (recA.kind !== kind) continue;
            const recB = mapB.get(taskId);
            if (recB === undefined) continue;
            diffs.push(metric(recA) - metric(recB));
        }
        return diffs;
    };

    const resamples = 10_000;
    const rawPrimaryPs = armSummaries.map((s) =>
        s.armId === primaryLeader.armId
            ? 1
            : signFlipP(
                  pairedDiffs(s.armId, primaryLeader.armId, "edit", (r) => (r.primaryPass ? 1 : 0)),
                  resamples,
                  seededUniform(`editlab:${stage}:primary:${s.armId}:${primaryLeader.armId}`),
              ),
    );
    const rawCorruptionPs = armSummaries.map((s) =>
        s.armId === corruptionLeader.armId
            ? 1
            : signFlipP(
                  pairedDiffs(s.armId, corruptionLeader.armId, "edit", (r) => (r.silentCorruption ? 1 : 0)),
                  resamples,
                  seededUniform(`editlab:${stage}:corruption:${s.armId}:${corruptionLeader.armId}`),
              ),
    );
    const rawCollateralPs = armSummaries.map((s) =>
        s.armId === collateralLeader.armId
            ? 1
            : signFlipP(
                  pairedDiffs(s.armId, collateralLeader.armId, "collateral", (r) => (r.collateralPass ? 1 : 0)),
                  resamples,
                  seededUniform(`editlab:${stage}:collateral:${s.armId}:${collateralLeader.armId}`),
              ),
    );

    const holmPrimaryPs = holm(rawPrimaryPs);
    const holmCorruptionPs = holm(rawCorruptionPs);
    const holmCollateralPs = holm(rawCollateralPs);

    const prelim = armSummaries.map((s, idx) => {
        const reasons: string[] = [];
        // Use unadjusted raw p < alpha on Stage 1 screening for conservative quality protection,
        // and Holm-adjusted p < alpha on Stage 2 multi-arm confirmation (flagging both transparently).
        const pGatePrimary = stage === "screen" ? rawPrimaryPs[idx]! : holmPrimaryPs[idx]!;
        const pGateCorruption = stage === "screen" ? rawCorruptionPs[idx]! : holmCorruptionPs[idx]!;
        const pGateCollateral = stage === "screen" ? rawCollateralPs[idx]! : holmCollateralPs[idx]!;

        if (s.primaryMatch.rate < primaryLeader.primaryMatch.rate && pGatePrimary < alpha) {
            reasons.push(`Primary Match worse than ${primaryLeader.shortId} (p=${pGatePrimary.toFixed(4)})`);
        }
        if (s.silentCorruption.rate > corruptionLeader.silentCorruption.rate && pGateCorruption < alpha) {
            reasons.push(`Silent Corruption worse than ${corruptionLeader.shortId} (p=${pGateCorruption.toFixed(4)})`);
        }
        if (s.collateralPass.rate < collateralLeader.collateralPass.rate && pGateCollateral < alpha) {
            reasons.push(`Collateral Pass worse than ${collateralLeader.shortId} (p=${pGateCollateral.toFixed(4)})`);
        }

        let vsControlPrimaryDiff: number | null = null;
        let vsControlPrimaryRawP: number | null = null;
        if (controlMap !== undefined && controlMap.size > 0) {
            if (s.armId === "A0-main-anchor") {
                vsControlPrimaryDiff = 0;
                vsControlPrimaryRawP = 1;
            } else {
                const diffs = pairedDiffs(s.armId, "A0-main-anchor", "edit", (r) => (r.primaryPass ? 1 : 0));
                if (diffs.length > 0) {
                    vsControlPrimaryDiff = diffs.reduce((acc, v) => acc + v, 0) / diffs.length;
                    vsControlPrimaryRawP = signFlipP(
                        diffs,
                        resamples,
                        seededUniform(`editlab:${stage}:vsA0:${s.armId}`),
                    );
                }
            }
        }

        return {
            summary: s,
            vsLeaderPrimaryRawP: rawPrimaryPs[idx]!,
            vsLeaderPrimaryHolmP: holmPrimaryPs[idx]!,
            vsLeaderCorruptionRawP: rawCorruptionPs[idx]!,
            vsLeaderCorruptionHolmP: holmCorruptionPs[idx]!,
            vsLeaderCollateralRawP: rawCollateralPs[idx]!,
            vsLeaderCollateralHolmP: holmCollateralPs[idx]!,
            vsControlPrimaryDiff,
            vsControlPrimaryRawP,
            eliminated: reasons.length > 0,
            reasons,
        };
    });

    const survivors = prelim.filter((item) => !item.eliminated);
    const paretoIds = new Set<EditlabArm["id"]>();
    for (const candidate of survivors) {
        const dominated = survivors.some(
            (other) =>
                other.summary.armId !== candidate.summary.armId
                && other.summary.primaryMatch.rate >= candidate.summary.primaryMatch.rate
                && other.summary.expectedTeachingCost <= candidate.summary.expectedTeachingCost
                && (other.summary.primaryMatch.rate > candidate.summary.primaryMatch.rate
                    || other.summary.expectedTeachingCost < candidate.summary.expectedTeachingCost),
        );
        if (!dominated) paretoIds.add(candidate.summary.armId);
    }

    const comparisons: PairedComparisonRow[] = prelim.map((item) => ({
        armId: item.summary.armId,
        vsLeaderPrimaryRawP: Number(item.vsLeaderPrimaryRawP.toFixed(4)),
        vsLeaderPrimaryHolmP: Number(item.vsLeaderPrimaryHolmP.toFixed(4)),
        vsLeaderCorruptionRawP: Number(item.vsLeaderCorruptionRawP.toFixed(4)),
        vsLeaderCorruptionHolmP: Number(item.vsLeaderCorruptionHolmP.toFixed(4)),
        vsLeaderCollateralRawP: Number(item.vsLeaderCollateralRawP.toFixed(4)),
        vsLeaderCollateralHolmP: Number(item.vsLeaderCollateralHolmP.toFixed(4)),
        vsControlPrimaryDiff: item.vsControlPrimaryDiff === null ? null : Number(item.vsControlPrimaryDiff.toFixed(4)),
        vsControlPrimaryRawP: item.vsControlPrimaryRawP === null ? null : Number(item.vsControlPrimaryRawP.toFixed(4)),
        eliminatedStage1: item.eliminated,
        eliminationReasons: item.reasons,
        paretoOptimal: paretoIds.has(item.summary.armId),
    }));

    const paretoSurvivors = survivors
        .filter((item) => paretoIds.has(item.summary.armId))
        .toSorted(
            (a, b) =>
                a.summary.expectedTeachingCost - b.summary.expectedTeachingCost
                || b.summary.primaryMatch.rate - a.summary.primaryMatch.rate,
        )
        .map((item) => item.summary.armId);

    // Stage 1 -> Stage 2 finalists (2–3 arms): Pareto survivors first, topped up to at least 2 from
    // non-eliminated survivors (and including A0-main-anchor as control reference if <= 2 Pareto arms).
    const finalists: EditlabArm["id"][] = [];
    for (const id of paretoSurvivors.slice(0, 3)) finalists.push(id);
    if (finalists.length < 3 && controlMap !== undefined && (controlMap.size > 0) && !finalists.includes("A0-main-anchor")) {
        finalists.push("A0-main-anchor");
    }
    if (finalists.length < 2) {
        const rankedRest = survivors
            .toSorted(
                (a, b) =>
                    b.summary.primaryMatch.rate - a.summary.primaryMatch.rate
                    || a.summary.expectedTeachingCost - b.summary.expectedTeachingCost,
            )
            .map((s) => s.summary.armId);
        for (const id of rankedRest) {
            if (finalists.length >= 2) break;
            if (!finalists.includes(id)) finalists.push(id);
        }
    }

    // Final Selection Rule: among non-eliminated survivors, pick lowest Expected Teaching Cost
    // (breaking ties by highest Primary Match, then lowest edit refusals).
    const winner = survivors.toSorted(
        (a, b) =>
            a.summary.expectedTeachingCost - b.summary.expectedTeachingCost
            || b.summary.primaryMatch.rate - a.summary.primaryMatch.rate
            || a.summary.totalEditRefusals - b.summary.totalEditRefusals,
    )[0]?.summary.armId ?? null;

    return {
        stage,
        totalTrials: records.length,
        arms: armSummaries,
        comparisons,
        paretoSurvivors,
        recommendedStage2Finalists: finalists.slice(0, 3),
        recommendedWinner: winner,
    };
};
