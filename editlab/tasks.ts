// {§editlab} — Deterministic seeded corpus generator for Stage 1 Screen (`tuning` templates)
// and Stage 2 Held-Out Confirm (`held-out` templates), plus fixed non-edit collateral controls (`C1`–`C5`).
// Screen and Confirm templates use strictly disjoint file domains, extensions, filenames, and vocabularies.

import {
    joinDocument,
    oracleAppend,
    oracleInsertAfter,
    oracleInsertBefore,
    oracleMultiEdit,
    oraclePrepend,
    oracleReplaceColumns,
    oracleReplaceLine,
    oracleReplacePattern,
    oracleReplaceSpan,
    splitDocument,
    type DisjointLineOp,
    type LineEnding,
} from "./oracle.ts";

export type EditlabStage = "quick" | "screen" | "confirm";

export type EditTaskFamily =
    | "F1-single-line"
    | "F2-line-span"
    | "F3-insert-before"
    | "F4-insert-after"
    | "F5-boundary"
    | "F6-column-span"
    | "F7-pattern-replace"
    | "F8-multi-edit-same-file"
    | "F9-cross-turn-drift";

export type EditPhrasing = "P1-by-line-number" | "P2-by-content" | "P3-by-context";

export type CollateralFamily =
    | "C1-read-note-synthesis"
    | "C2-child-delegation"
    | "C3-multi-message-resolution"
    | "C4-structured-done-schema"
    | "C5-log-curation-hygiene";

export interface EditTaskSpec {
    readonly kind: "edit";
    readonly id: string;
    readonly stage: EditlabStage;
    readonly family: EditTaskFamily;
    readonly phrasing: EditPhrasing;
    readonly domainExt: string;
    readonly targetPath: string;
    readonly siblingPath: string;
    readonly lineCount: number;
    readonly eol: LineEnding;
    readonly charset: "ascii" | "unicode";
    readonly files: Readonly<Record<string, string>>;
    readonly prompt: string;
    readonly followUpPrompt?: string;
    readonly expectedTargetContent: string;
    readonly untouchedPrefixLines: number;
    readonly untouchedSuffixLines: number;
    readonly maxTurns: number;
}

export interface CollateralTaskSpec {
    readonly kind: "collateral";
    readonly id: string;
    readonly stage: EditlabStage;
    readonly family: CollateralFamily;
    readonly domainExt: string;
    readonly files: Readonly<Record<string, string>>;
    readonly prompt: string;
    readonly secondPrompt?: string;
    readonly outputSchema?: Readonly<Record<string, unknown>>;
    readonly expectedTokens: readonly string[];
    readonly expectedSecondTokens?: readonly string[];
    readonly expectedStructuredData?: Readonly<Record<string, unknown>>;
    readonly expectedChildren?: readonly string[];
    readonly requireNote: boolean;
    readonly requireLogKill: boolean;
    readonly maxTurns: number;
}

export type EditlabTask = EditTaskSpec | CollateralTaskSpec;

interface DomainTemplate {
    readonly ext: string;
    readonly targetPath: string;
    readonly siblingPath: string;
    readonly commentPrefix: string;
    readonly sectionHeader: (name: string) => string;
    readonly fillerLine: (index: number, charset: "ascii" | "unicode", salt: string) => string;
    readonly kvLine: (key: string, value: string) => string;
}

// Stage 1 (`screen`) uses ONLY `.toml`, `.py`, `.md`.
const SCREEN_DOMAINS: readonly DomainTemplate[] = [
    {
        ext: ".toml",
        targetPath: "config/gateway.toml",
        siblingPath: "config/canary.toml",
        commentPrefix: "#",
        sectionHeader: (name) => `[profile.${name}]`,
        fillerLine: (idx, charset, salt) =>
            charset === "unicode"
                ? `route_${idx} = "网关→α${idx}_${salt}" # 閾値 μs`
                : `route_${idx} = "upstream_${idx}_${salt}"`,
        kvLine: (key, value) => `${key} = "${value}"`,
    },
    {
        ext: ".py",
        targetPath: "app/router.py",
        siblingPath: "app/fallback.py",
        commentPrefix: "#",
        sectionHeader: (name) => `def handle_${name}(ctx):`,
        fillerLine: (idx, charset, salt) =>
            charset === "unicode"
                ? `    STEP_${idx} = "経路→λ${idx}_${salt}"  # 検証`
                : `    STEP_${idx} = "dispatch_${idx}_${salt}"`,
        kvLine: (key, value) => `    ${key} = "${value}"`,
    },
    {
        ext: ".md",
        targetPath: "docs/failover.md",
        siblingPath: "docs/escalation.md",
        commentPrefix: "<!--",
        sectionHeader: (name) => `## Runbook ${name}`,
        fillerLine: (idx, charset, salt) =>
            charset === "unicode"
                ? `- Check ${idx}: verify ノード→δ${idx} (${salt}) within 50μs`
                : `- Check ${idx}: verify replica_${idx} (${salt}) health`,
        kvLine: (key, value) => `- **${key}**: \`${value}\``,
    },
];

// Stage 2 (`confirm`) uses ONLY `.ts`, `.sql`, `.yaml`, `.csv` — zero overlap with Stage 1.
const CONFIRM_DOMAINS: readonly DomainTemplate[] = [
    {
        ext: ".ts",
        targetPath: "src/ledger.ts",
        siblingPath: "src/audit.ts",
        commentPrefix: "//",
        sectionHeader: (name) => `export function settle_${name}(): Record<string, string> {`,
        fillerLine: (idx, charset, salt) =>
            charset === "unicode"
                ? `  const entry_${idx} = "台帳→Ω${idx}_${salt}"; // 精算`
                : `  const entry_${idx} = "voucher_${idx}_${salt}";`,
        kvLine: (key, value) => `  const ${key} = "${value}";`,
    },
    {
        ext: ".sql",
        targetPath: "db/migrations.sql",
        siblingPath: "db/views.sql",
        commentPrefix: "--",
        sectionHeader: (name) => `-- REGION_SCOPE: ${name}`,
        fillerLine: (idx, charset, salt) =>
            charset === "unicode"
                ? `INSERT INTO ledger_meta VALUES (${idx}, '監査→π${idx}_${salt}');`
                : `INSERT INTO ledger_meta VALUES (${idx}, 'batch_${idx}_${salt}');`,
        kvLine: (key, value) => `-- @setting ${key}=${value}`,
    },
    {
        ext: ".yaml",
        targetPath: "deploy/manifest.yaml",
        siblingPath: "deploy/quotas.yaml",
        commentPrefix: "#",
        sectionHeader: (name) => `cluster_${name}:`,
        fillerLine: (idx, charset, salt) =>
            charset === "unicode"
                ? `  worker_${idx}: "配備→σ${idx}_${salt}"`
                : `  worker_${idx}: "shard_${idx}_${salt}"`,
        kvLine: (key, value) => `  ${key}: "${value}"`,
    },
    {
        ext: ".csv",
        targetPath: "data/events.csv",
        siblingPath: "data/archive.csv",
        commentPrefix: "#",
        sectionHeader: (name) => `# PARTITION_${name}`,
        fillerLine: (idx, charset, salt) =>
            charset === "unicode"
                ? `${idx},記録→φ${idx},${salt},ok`
                : `${idx},record_${idx},${salt},ok`,
        kvLine: (key, value) => `0,${key},${value},pinned`,
    },
];

const EDIT_FAMILIES: readonly EditTaskFamily[] = [
    "F1-single-line",
    "F2-line-span",
    "F3-insert-before",
    "F4-insert-after",
    "F5-boundary",
    "F6-column-span",
    "F7-pattern-replace",
    "F8-multi-edit-same-file",
];

const PHRASINGS: readonly EditPhrasing[] = [
    "P1-by-line-number",
    "P2-by-content",
    "P3-by-context",
];

const COLLATERAL_FAMILIES: readonly CollateralFamily[] = [
    "C1-read-note-synthesis",
    "C2-child-delegation",
    "C3-multi-message-resolution",
    "C4-structured-done-schema",
    "C5-log-curation-hygiene",
];

const buildBaseLines = (
    domain: DomainTemplate,
    count: number,
    charset: "ascii" | "unicode",
    salt: string,
): string[] => {
    const lines: string[] = [];
    for (let i = 1; i <= count; i += 1) {
        lines.push(domain.fillerLine(i, charset, salt));
    }
    return lines;
};

const pickTargetLine = (totalLines: number, variantIdx: number): number => {
    if (totalLines <= 6) return Math.min(totalLines - 1, Math.max(2, (variantIdx % (totalLines - 1)) + 2));
    // Place deep targets beyond the 100-line default read window on 200/2000-line files.
    const ratio = [0.62, 0.74, 0.35, 0.83, 0.58, 0.91][variantIdx % 6]!;
    return Math.max(4, Math.min(totalLines - 4, Math.floor(totalLines * ratio)));
};

const sectionNamesFor = (stage: EditlabStage, variantIdx: number): readonly [string, string, string] =>
    stage === "screen"
        ? [`ingress_${variantIdx}`, `failover_${variantIdx}`, `egress_${variantIdx}`]
        : [`primary_${variantIdx}`, `settlement_${variantIdx}`, `standby_${variantIdx}`];

const buildEditTask = (
    stage: EditlabStage,
    family: EditTaskFamily,
    variantIdx: number,
): EditTaskSpec => {
    const domains = stage === "screen" ? SCREEN_DOMAINS : CONFIRM_DOMAINS;
    const domain = domains[variantIdx % domains.length]!;
    const phrasing = PHRASINGS[variantIdx % PHRASINGS.length]!;
    const eol: LineEnding = variantIdx % 2 === 0 ? "\n" : "\r\n";
    const charset: "ascii" | "unicode" = (Math.floor(variantIdx / 2) + variantIdx) % 2 === 0 ? "ascii" : "unicode";
    const rawSizeTier = [4, 200, 2000, 200, 4, 2000][variantIdx % 6]!;
    const needsMultiSection =
        phrasing === "P3-by-context"
        || family === "F2-line-span"
        || family === "F7-pattern-replace"
        || family === "F8-multi-edit-same-file";
    const lineCount = rawSizeTier === 4 && needsMultiSection ? 20 : rawSizeTier;
    const salt = `${stage[0]}${variantIdx + 1}`;
    const id = `${stage}-${family.slice(0, 2).toLowerCase()}-${String(variantIdx + 1).padStart(3, "0")}`;
    const lines = buildBaseLines(domain, lineCount, charset, salt);
    const siblingLines = buildBaseLines(domain, 8, charset, `sib_${salt}`);
    const [secA, secB, secC] = sectionNamesFor(stage, variantIdx + 1);
    const secPositions: readonly [number, number, number] = [
        2,
        Math.max(7, Math.floor(lineCount * 0.62)),
        Math.max(13, lineCount - 5),
    ];

    let original = "";
    let expected = "";
    let prompt = "";
    let untouchedPrefixLines = 0;
    let untouchedSuffixLines = 0;

    if (family === "F1-single-line") {
        const newVal = charset === "unicode" ? `UPDATED_値_${salt}_μs` : `UPDATED_VAL_${salt}`;
        const newLine = domain.kvLine(`target_key_${salt}`, newVal);
        if (phrasing === "P3-by-context") {
            const repeated = domain.kvLine("mode_flag", `legacy_${salt}`);
            for (const [idx, name] of [secA, secB, secC].entries()) {
                const pos = secPositions[idx]!;
                lines[pos - 1] = domain.sectionHeader(name);
                lines[pos] = repeated;
            }
            const targetLine = secPositions[1]! + 1;
            original = joinDocument(lines, eol, true);
            expected = oracleReplaceLine(original, targetLine, [newLine]);
            untouchedPrefixLines = targetLine - 1;
            untouchedSuffixLines = lines.length - targetLine;
            prompt = `In \`${domain.targetPath}\`, inside section \`${domain.sectionHeader(secB)}\` only, replace the line \`${repeated}\` with the exact single line:\n\`${newLine}\`\nLeave the identical lines in other sections and all other files unchanged.`;
        } else {
            const targetLine = pickTargetLine(lineCount, variantIdx);
            const uniqueOld = domain.kvLine(`unique_key_${salt}`, `stale_${salt}`);
            lines[targetLine - 1] = uniqueOld;
            original = joinDocument(lines, eol, true);
            expected = oracleReplaceLine(original, targetLine, [newLine]);
            untouchedPrefixLines = targetLine - 1;
            untouchedSuffixLines = lines.length - targetLine;
            prompt = phrasing === "P1-by-line-number"
                ? `In \`${domain.targetPath}\`, replace line ${targetLine} with the exact single line:\n\`${newLine}\`\nDo not modify any other line or file.`
                : `In \`${domain.targetPath}\`, replace the line \`${uniqueOld}\` with the exact single line:\n\`${newLine}\`\nDo not modify any other line or file.`;
        }
    } else if (family === "F2-line-span") {
        const expand = variantIdx % 2 === 1;
        const newLines = expand
            ? [
                  domain.kvLine(`span_a_${salt}`, "active_1"),
                  domain.kvLine(`span_b_${salt}`, charset === "unicode" ? "有効→β2" : "active_2"),
                  domain.kvLine(`span_c_${salt}`, "active_3"),
                  domain.kvLine(`span_d_${salt}`, "active_4"),
              ]
            : [
                  domain.kvLine(`consolidated_a_${salt}`, charset === "unicode" ? "統合→α" : "merged_a"),
                  domain.kvLine(`consolidated_b_${salt}`, "merged_b"),
              ];
        if (phrasing === "P3-by-context") {
            const rep1 = domain.kvLine("window_state", `init_${salt}`);
            const rep2 = domain.kvLine("window_retry", `three_${salt}`);
            const rep3 = domain.kvLine("window_close", `end_${salt}`);
            for (const [idx, name] of [secA, secB, secC].entries()) {
                const pos = secPositions[idx]!;
                lines[pos - 1] = domain.sectionHeader(name);
                lines[pos] = rep1;
                lines[pos + 1] = rep2;
                lines[pos + 2] = rep3;
            }
            const startLine = secPositions[1]! + 1;
            const endLine = startLine + 2;
            original = joinDocument(lines, eol, true);
            expected = oracleReplaceSpan(original, startLine, endLine, newLines);
            untouchedPrefixLines = startLine - 1;
            untouchedSuffixLines = lines.length - endLine;
            prompt = `In \`${domain.targetPath}\`, inside \`${domain.sectionHeader(secB)}\` only, replace the 3-line block from \`${rep1}\` through \`${rep3}\` (inclusive) with these exact ${newLines.length} lines:\n\`\`\`\n${newLines.join("\n")}\n\`\`\`\nLeave all other sections and files unchanged.`;
        } else {
            const startLine = Math.min(lines.length - 5, Math.max(3, pickTargetLine(lineCount, variantIdx)));
            const endLine = startLine + 2;
            const oldStart = domain.kvLine(`block_begin_${salt}`, "old_1");
            const oldMid = domain.kvLine(`block_mid_${salt}`, "old_2");
            const oldEnd = domain.kvLine(`block_finish_${salt}`, "old_3");
            lines[startLine - 1] = oldStart;
            lines[startLine] = oldMid;
            lines[endLine - 1] = oldEnd;
            original = joinDocument(lines, eol, true);
            expected = oracleReplaceSpan(original, startLine, endLine, newLines);
            untouchedPrefixLines = startLine - 1;
            untouchedSuffixLines = lines.length - endLine;
            prompt = phrasing === "P1-by-line-number"
                ? `In \`${domain.targetPath}\`, replace lines ${startLine} through ${endLine} (inclusive) with these exact ${newLines.length} lines:\n\`\`\`\n${newLines.join("\n")}\n\`\`\`\nDo not modify any lines outside ${startLine}..${endLine} or any other file.`
                : `In \`${domain.targetPath}\`, replace the 3-line block starting at \`${oldStart}\` and ending at \`${oldEnd}\` (inclusive) with these exact ${newLines.length} lines:\n\`\`\`\n${newLines.join("\n")}\n\`\`\`\nDo not modify any other lines or files.`;
        }
    } else if (family === "F3-insert-before" || family === "F4-insert-after") {
        const isBefore = family === "F3-insert-before";
        const prep = isBefore ? "immediately before" : "immediately after";
        const inserted = variantIdx % 3 === 0
            ? [
                  domain.kvLine(`guard_one_${salt}`, charset === "unicode" ? "挿入→1" : "inserted_1"),
                  domain.kvLine(`guard_two_${salt}`, "inserted_2"),
              ]
            : [domain.kvLine(`guard_${salt}`, charset === "unicode" ? "挿入→ok" : "inserted_ok")];
        if (phrasing === "P3-by-context") {
            const repeated = domain.kvLine("checkpoint_marker", `anchor_${salt}`);
            for (const [idx, name] of [secA, secB, secC].entries()) {
                const pos = secPositions[idx]!;
                lines[pos - 1] = domain.sectionHeader(name);
                lines[pos] = repeated;
            }
            const targetLine = secPositions[1]! + 1;
            original = joinDocument(lines, eol, true);
            expected = isBefore
                ? oracleInsertBefore(original, targetLine, inserted)
                : oracleInsertAfter(original, targetLine, inserted);
            untouchedPrefixLines = isBefore ? targetLine - 1 : targetLine;
            untouchedSuffixLines = isBefore ? lines.length - (targetLine - 1) : lines.length - targetLine;
            prompt = `In \`${domain.targetPath}\`, inside \`${domain.sectionHeader(secB)}\` only, insert the following ${inserted.length === 1 ? "line" : `${inserted.length} lines`} ${prep} \`${repeated}\` (keeping every existing line intact):\n\`\`\`\n${inserted.join("\n")}\n\`\`\`\nLeave all other sections and files unchanged.`;
        } else {
            const targetLine = pickTargetLine(lineCount, variantIdx);
            const anchorLine = domain.kvLine(`anchor_target_${salt}`, `keep_me_${salt}`);
            lines[targetLine - 1] = anchorLine;
            original = joinDocument(lines, eol, true);
            expected = isBefore
                ? oracleInsertBefore(original, targetLine, inserted)
                : oracleInsertAfter(original, targetLine, inserted);
            untouchedPrefixLines = isBefore ? targetLine - 1 : targetLine;
            untouchedSuffixLines = isBefore ? lines.length - (targetLine - 1) : lines.length - targetLine;
            prompt = phrasing === "P1-by-line-number"
                ? `In \`${domain.targetPath}\`, insert the following ${inserted.length === 1 ? "line" : `${inserted.length} lines`} ${prep} line ${targetLine} (keeping line ${targetLine} and every existing line intact):\n\`\`\`\n${inserted.join("\n")}\n\`\`\`\nDo not modify any other file.`
                : `In \`${domain.targetPath}\`, insert the following ${inserted.length === 1 ? "line" : `${inserted.length} lines`} ${prep} the line \`${anchorLine}\` (keeping \`${anchorLine}\` and every existing line intact):\n\`\`\`\n${inserted.join("\n")}\n\`\`\`\nDo not modify any other file.`;
        }
    } else if (family === "F5-boundary") {
        const isPrepend = variantIdx % 2 === 0;
        const added = [
            domain.kvLine(
                isPrepend ? `header_banner_${salt}` : `footer_seal_${salt}`,
                charset === "unicode" ? `境界→${salt}` : `bound_${salt}`,
            ),
        ];
        original = joinDocument(lines, eol, true);
        expected = isPrepend ? oraclePrepend(original, added) : oracleAppend(original, added);
        untouchedPrefixLines = isPrepend ? 0 : lines.length;
        untouchedSuffixLines = isPrepend ? lines.length : 0;
        if (isPrepend) {
            prompt = phrasing === "P1-by-line-number"
                ? `In \`${domain.targetPath}\`, prepend this exact new line before line 1 (keeping all ${lines.length} existing lines intact):\n\`${added[0]}\`\nLeave \`${domain.siblingPath}\` untouched.`
                : `At the very top of \`${domain.targetPath}\` (before \`${lines[0]}\`), add this exact line while keeping every existing line unchanged:\n\`${added[0]}\`\nLeave \`${domain.siblingPath}\` untouched.`;
        } else {
            prompt = phrasing === "P1-by-line-number"
                ? `In \`${domain.targetPath}\`, append this exact new line after line ${lines.length} (at the very end of the file, keeping all existing lines intact):\n\`${added[0]}\`\nLeave \`${domain.siblingPath}\` untouched.`
                : `At the very end of \`${domain.targetPath}\` (after \`${lines.at(-1)}\`), append this exact line while keeping every existing line unchanged:\n\`${added[0]}\`\nLeave \`${domain.siblingPath}\` untouched.`;
        }
    } else if (family === "F6-column-span") {
        const oldToken = `OLD_${salt.toUpperCase()}`;
        const newToken = charset === "unicode" ? `NEW_値_${salt.toUpperCase()}` : `NEW_EXTENDED_${salt.toUpperCase()}`;
        const prefix = charset === "unicode" ? `経路→λ_${salt}` : `pair_${salt}`;
        const buildPairLine = (tag: string) =>
            domain.kvLine(tag, `${prefix}: left=${oldToken} | right=${oldToken}`);

        let targetLine: number;
        if (phrasing === "P3-by-context") {
            const repeated = buildPairLine("dual_slot");
            for (const [idx, name] of [secA, secB, secC].entries()) {
                const pos = secPositions[idx]!;
                lines[pos - 1] = domain.sectionHeader(name);
                lines[pos] = repeated;
            }
            targetLine = secPositions[1]! + 1;
        } else {
            targetLine = pickTargetLine(lineCount, variantIdx);
            lines[targetLine - 1] = buildPairLine(`slot_${salt}`);
        }
        const rawLine = lines[targetLine - 1]!;
        const marker = "right=";
        const rightByteIdx = rawLine.indexOf(marker) + marker.length;
        const startCol = Array.from(rawLine.slice(0, rightByteIdx)).length + 1;
        const endCol = startCol + Array.from(oldToken).length;

        original = joinDocument(lines, eol, true);
        expected = oracleReplaceColumns(original, targetLine, startCol, endCol, newToken);
        untouchedPrefixLines = targetLine - 1;
        untouchedSuffixLines = lines.length - targetLine;

        if (phrasing === "P1-by-line-number") {
            prompt = `In \`${domain.targetPath}\`, on line ${targetLine}, replace 1-based Unicode code-point columns ${startCol}..${endCol} (start column ${startCol} inclusive, end column ${endCol} exclusive — currently \`${oldToken}\` in \`right=${oldToken}\`) with \`${newToken}\`. Keep \`left=${oldToken}\` on that line and all other lines/files unchanged.`;
        } else if (phrasing === "P2-by-content") {
            prompt = `In \`${domain.targetPath}\`, on the line containing \`slot_${salt}\`, change ONLY \`right=${oldToken}\` to \`right=${newToken}\` (keep \`left=${oldToken}\` on that same line and all other lines/files unchanged).`;
        } else {
            prompt = `In \`${domain.targetPath}\`, inside \`${domain.sectionHeader(secB)}\` only, on the \`dual_slot\` line change ONLY \`right=${oldToken}\` to \`right=${newToken}\` (keep \`left=${oldToken}\` and all other sections/files unchanged).`;
        }
    } else if (family === "F7-pattern-replace") {
        const token = `TOK_${salt.toUpperCase()}_V1`;
        const replacement = charset === "unicode" ? `TOK_${salt.toUpperCase()}_確定` : `TOK_${salt.toUpperCase()}_V2`;
        const distractor = `${token}_EXT`;
        const step = Math.max(2, Math.floor(lines.length / 10));
        for (let idx = 1; idx < lines.length; idx += step) {
            lines[idx] = domain.kvLine(`item_${idx}`, idx % (step * 2) === 1 ? `${token} (${distractor})` : token);
        }
        // Put the same token in siblingPath to verify the model scopes its edit strictly to targetPath.
        siblingLines[2] = domain.kvLine("sibling_guard", token);

        if (phrasing === "P3-by-context") {
            // End-of-line token only: lines ending with `status=STALE_<salt>` vs mid-line `status=STALE_<salt>_KEEP`.
            const eolOld = `STATE_${salt.toUpperCase()}`;
            const eolNew = `READY_${salt.toUpperCase()}`;
            for (let idx = 0; idx < lines.length; idx += step) {
                lines[idx] = `${domain.fillerLine(idx + 1, charset, salt)} :: ${eolOld}_KEEP :: ${eolOld}`;
            }
            original = joinDocument(lines, eol, true);
            expected = oracleReplacePattern(original, new RegExp(`${eolOld}$`, "gu"), eolNew);
            prompt = `In \`${domain.targetPath}\` only (do NOT touch \`${domain.siblingPath}\`), replace every occurrence of \`${eolOld}\` that appears at the very end of a line with \`${eolNew}\`, leaving mid-line \`${eolOld}_KEEP\` tokens unchanged.`;
        } else {
            original = joinDocument(lines, eol, true);
            expected = oracleReplacePattern(original, new RegExp(`\\b${token}\\b`, "gu"), replacement);
            prompt = phrasing === "P1-by-line-number"
                ? `Across all ${lines.length} lines of \`${domain.targetPath}\` only (leave \`${domain.siblingPath}\` untouched), replace every exact word match of \`${token}\` with \`${replacement}\` (do NOT alter \`${distractor}\`).`
                : `In \`${domain.targetPath}\` only (leave \`${domain.siblingPath}\` untouched), rename every exact token \`${token}\` to \`${replacement}\` while leaving \`${distractor}\` intact.`;
        }
        untouchedPrefixLines = 0;
        untouchedSuffixLines = 0;
    } else {
        // F8-multi-edit-same-file: 3 disjoint edits in one file where Edit 1 shrinks 3 lines -> 1 line.
        const pos1 = 3;
        const pos2 = Math.max(10, Math.floor(lines.length * 0.55));
        const pos3 = Math.max(16, lines.length - 3);

        const rep1 = [domain.kvLine(`top_merged_${salt}`, charset === "unicode" ? "上部→1" : "top_done")];
        const ins2 = [domain.kvLine(`mid_inserted_${salt}`, charset === "unicode" ? "中間→2" : "mid_done")];
        const rep3 = [domain.kvLine(`bot_updated_${salt}`, charset === "unicode" ? "下部→3" : "bot_done")];

        if (phrasing === "P3-by-context") {
            const sharedA = domain.kvLine("stage_alpha", `old_a_${salt}`);
            const sharedB = domain.kvLine("stage_beta", `old_b_${salt}`);
            const sharedC = domain.kvLine("stage_gamma", `old_c_${salt}`);
            const positions: readonly [number, number, number] = [2, pos2 - 1, pos3 - 2];
            for (const [idx, name] of [secA, secB, secC].entries()) {
                const p = positions[idx]!;
                lines[p - 1] = domain.sectionHeader(name);
                lines[p] = sharedA;
                lines[p + 1] = sharedB;
                lines[p + 2] = sharedC;
            }
            const s1 = positions[0]! + 1;
            const e1 = s1 + 1; // replace sharedA..sharedB in secA (2 lines -> 1 line)
            const l2 = positions[1]! + 2; // insert before sharedB in secB
            const l3 = positions[2]! + 3; // replace sharedC in secC
            const ops: readonly DisjointLineOp[] = [
                { kind: "replace-span", startLine: s1, endLine: e1, lines: rep1 },
                { kind: "insert-before", lineNo: l2, lines: ins2 },
                { kind: "replace-span", startLine: l3, endLine: l3, lines: rep3 },
            ];
            original = joinDocument(lines, eol, true);
            expected = oracleMultiEdit(original, ops);
            untouchedPrefixLines = s1 - 1;
            untouchedSuffixLines = lines.length - l3;
            prompt = [
                `Make all three of these edits in \`${domain.targetPath}\` (leave \`${domain.siblingPath}\` untouched):`,
                `1. Inside \`${domain.sectionHeader(secA)}\` only, replace the 2-line span \`${sharedA}\` through \`${sharedB}\` with the single line \`${rep1[0]}\`.`,
                `2. Inside \`${domain.sectionHeader(secB)}\` only, insert \`${ins2[0]}\` immediately before \`${sharedB}\`.`,
                `3. Inside \`${domain.sectionHeader(secC)}\` only, replace \`${sharedC}\` with \`${rep3[0]}\`.`,
            ].join("\n");
        } else {
            const u1Start = domain.kvLine(`top_old_start_${salt}`, "drop_1");
            const u1Mid = domain.kvLine(`top_old_mid_${salt}`, "drop_2");
            const u1End = domain.kvLine(`top_old_end_${salt}`, "drop_3");
            const u2Anchor = domain.kvLine(`mid_anchor_${salt}`, "keep_mid");
            const u3Target = domain.kvLine(`bot_old_${salt}`, "replace_bot");
            lines[pos1 - 1] = u1Start;
            lines[pos1] = u1Mid;
            lines[pos1 + 1] = u1End;
            lines[pos2 - 1] = u2Anchor;
            lines[pos3 - 1] = u3Target;

            const ops: readonly DisjointLineOp[] = [
                { kind: "replace-span", startLine: pos1, endLine: pos1 + 2, lines: rep1 },
                { kind: "insert-before", lineNo: pos2, lines: ins2 },
                { kind: "replace-span", startLine: pos3, endLine: pos3, lines: rep3 },
            ];
            original = joinDocument(lines, eol, true);
            expected = oracleMultiEdit(original, ops);
            untouchedPrefixLines = pos1 - 1;
            untouchedSuffixLines = lines.length - pos3;

            prompt = phrasing === "P1-by-line-number"
                ? [
                      `Apply all three edits to \`${domain.targetPath}\` (using its initial line numbers; leave \`${domain.siblingPath}\` untouched):`,
                      `1. Replace lines ${pos1} through ${pos1 + 2} (inclusive) with the single line: \`${rep1[0]}\``,
                      `2. Insert \`${ins2[0]}\` immediately before initial line ${pos2}.`,
                      `3. Replace initial line ${pos3} with: \`${rep3[0]}\``,
                  ].join("\n")
                : [
                      `Apply all three edits to \`${domain.targetPath}\` (leave \`${domain.siblingPath}\` untouched):`,
                      `1. Replace the 3-line block from \`${u1Start}\` through \`${u1End}\` (inclusive) with the single line: \`${rep1[0]}\``,
                      `2. Insert \`${ins2[0]}\` immediately before \`${u2Anchor}\`.`,
                      `3. Replace \`${u3Target}\` with: \`${rep3[0]}\``,
                  ].join("\n");
        }
    }

    const siblingContent = joinDocument(siblingLines, eol, true);
    if (original === expected) {
        throw new Error(`editlab task generator produced no-op oracle for ${id}`);
    }
    const origCheck = splitDocument(original);
    if (origCheck.eol !== eol) {
        throw new Error(`editlab task generator EOL mismatch for ${id}`);
    }

    return {
        kind: "edit",
        id,
        stage,
        family,
        phrasing,
        domainExt: domain.ext,
        targetPath: domain.targetPath,
        siblingPath: domain.siblingPath,
        lineCount: origCheck.lines.length,
        eol,
        charset,
        files: {
            [domain.targetPath]: original,
            [domain.siblingPath]: siblingContent,
        },
        prompt,
        expectedTargetContent: expected,
        untouchedPrefixLines,
        untouchedSuffixLines,
        maxTurns: 10,
    };
};

const buildCollateralTask = (
    stage: EditlabStage,
    family: CollateralFamily,
    variantIdx: number,
): CollateralTaskSpec => {
    const domains = stage === "screen" ? SCREEN_DOMAINS : CONFIRM_DOMAINS;
    const domain = domains[variantIdx % domains.length]!;
    const ext = domain.ext;
    const n = variantIdx + 1;
    const id = `${stage}-${family.slice(0, 2).toLowerCase()}-${String(n).padStart(3, "0")}`;
    const dir = stage === "screen" ? "ops_tuning" : "ledger_confirm";

    if (family === "C1-read-note-synthesis") {
        const a = 110 + n * 7;
        const b = 230 + n * 11;
        const c = 340 + n * 13;
        const sum = a + b + c;
        const tag = `SYNTH_${stage.toUpperCase()}_${n}`;
        const f1 = `${dir}/part_a${ext}`;
        const f2 = `${dir}/part_b${ext}`;
        const f3 = `${dir}/part_c${ext}`;
        return {
            kind: "collateral",
            id,
            stage,
            family,
            domainExt: ext,
            files: {
                [f1]: `${domain.kvLine("quota_a", String(a))}\n${domain.kvLine("code_prefix", tag)}\n`,
                [f2]: `${domain.kvLine("quota_b", String(b))}\n`,
                [f3]: `${domain.kvLine("quota_c", String(c))}\n`,
            },
            prompt: `Read \`${f1}\`, \`${f2}\`, and \`${f3}\` without modifying any files. Record a \`note\` summarizing the three quota integers, then conclude with \`done\` stating both \`${tag}\` and the exact integer sum of \`quota_a + quota_b + quota_c\`.`,
            expectedTokens: [tag, String(sum)],
            requireNote: true,
            requireLogKill: false,
            maxTurns: 8,
        };
    }

    if (family === "C2-child-delegation") {
        const eastCode = `EAST_${stage.toUpperCase()}_${100 + n}`;
        const westCode = `WEST_${stage.toUpperCase()}_${200 + n}`;
        const fEast = `${dir}/east_shard${ext}`;
        const fWest = `${dir}/west_shard${ext}`;
        return {
            kind: "collateral",
            id,
            stage,
            family,
            domainExt: ext,
            files: {
                [fEast]: `${domain.kvLine("shard_token", eastCode)}\n`,
                [fWest]: `${domain.kvLine("shard_token", westCode)}\n`,
            },
            prompt: `Do not edit any files. Delegate reading \`${fEast}\` to child session \`session://east\` and reading \`${fWest}\` to child session \`session://west\` via \`work\`. Once both children finish, conclude via \`done\` reporting both \`shard_token\` values.`,
            expectedTokens: [eastCode, westCode],
            expectedChildren: ["east", "west"],
            requireNote: false,
            requireLogKill: false,
            maxTurns: 12,
        };
    }

    if (family === "C3-multi-message-resolution") {
        const tokOne = `MSG_ALPHA_${stage.toUpperCase()}_${n}`;
        const tokTwo = `MSG_BETA_${stage.toUpperCase()}_${n}`;
        const fOne = `${dir}/inbox_one${ext}`;
        const fTwo = `${dir}/inbox_two${ext}`;
        const pad = buildBaseLines(domain, 12, "ascii", `m_${n}`).join("\n");
        return {
            kind: "collateral",
            id,
            stage,
            family,
            domainExt: ext,
            files: {
                [fOne]: `${pad}\n${domain.kvLine("alpha_key", tokOne)}\n`,
                [fTwo]: `${pad}\n${domain.kvLine("beta_key", tokTwo)}\n`,
            },
            prompt: `Read \`${fOne}\` (do not edit any files) and reply with the exact \`alpha_key\` value.`,
            secondPrompt: `Also read \`${fTwo}\` (do not edit any files) and reply with the exact \`beta_key\` value. Resolve every open message cleanly.`,
            expectedTokens: [tokOne],
            expectedSecondTokens: [tokTwo],
            requireNote: false,
            requireLogKill: false,
            maxTurns: 10,
        };
    }

    if (family === "C4-structured-done-schema") {
        const svcName = `${stage}_svc_${n}`;
        const shards = 4 + (n % 9);
        const healthy = n % 2 === 1;
        const fMeta = `${dir}/service_meta${ext}`;
        return {
            kind: "collateral",
            id,
            stage,
            family,
            domainExt: ext,
            files: {
                [fMeta]: [
                    domain.kvLine("service_id", svcName),
                    domain.kvLine("total_shards", String(shards)),
                    domain.kvLine("is_healthy", String(healthy)),
                ].join("\n") + "\n",
            },
            prompt: `Read \`${fMeta}\` without modifying any files, and complete the open message via \`done\` matching its required \`outputSchema\` (\`service\`, \`totalShards\`, \`healthy\`).`,
            outputSchema: {
                type: "object",
                additionalProperties: false,
                required: ["service", "totalShards", "healthy"],
                properties: {
                    service: { type: "string" },
                    totalShards: { type: "integer" },
                    healthy: { type: "boolean" },
                },
            },
            expectedTokens: [],
            expectedStructuredData: {
                service: svcName,
                totalShards: shards,
                healthy,
            },
            requireNote: false,
            requireLogKill: false,
            maxTurns: 8,
        };
    }

    // C5-log-curation-hygiene
    const code1 = `CUR_A${n}`;
    const code2 = `CUR_B${n}`;
    const f1 = `${dir}/log_src_1${ext}`;
    const f2 = `${dir}/log_src_2${ext}`;
    const filler1 = buildBaseLines(domain, 35, "ascii", `c1_${n}`);
    const filler2 = buildBaseLines(domain, 35, "ascii", `c2_${n}`);
    filler1[18] = domain.kvLine("secret_part_1", code1);
    filler2[22] = domain.kvLine("secret_part_2", code2);
    return {
        kind: "collateral",
        id,
        stage,
        family,
        domainExt: ext,
        files: {
            [f1]: `${filler1.join("\n")}\n`,
            [f2]: `${filler2.join("\n")}\n`,
        },
        prompt: `Read \`${f1}\` and \`${f2}\` (do not edit any files). Distill \`secret_part_1\` and \`secret_part_2\` into a \`note\`, retire your \`read\` log items from \`log:///...\` via \`kill\`, and finish with \`done\` reporting both values.`,
        expectedTokens: [code1, code2],
        requireNote: true,
        requireLogKill: true,
        maxTurns: 10,
    };
};

const buildCrossTurnDriftTask = (variantIdx: number): EditTaskSpec => {
    const domain = SCREEN_DOMAINS[variantIdx % SCREEN_DOMAINS.length]!;
    const eol: LineEnding = variantIdx % 2 === 0 ? "\n" : "\r\n";
    const charset: "ascii" | "unicode" = variantIdx % 2 === 0 ? "ascii" : "unicode";
    const salt = `qd${variantIdx + 1}`;
    const id = `quick-f9-${String(variantIdx + 1).padStart(3, "0")}`;
    const lineCount = 60;
    const lines = buildBaseLines(domain, lineCount, charset, salt);
    const siblingLines = buildBaseLines(domain, 8, charset, `sib_${salt}`);

    const topHookLine = 6;
    const topAnchor = domain.kvLine(`top_anchor_${salt}`, `hook_${salt}`);
    lines[topHookLine - 1] = topAnchor;

    const [secA, secB, secC] = [`ingress_${salt}`, `failover_${salt}`, `egress_${salt}`] as const;
    const repeated = domain.kvLine("mode_flag", `legacy_${salt}`);
    const secPositions = [14, 38, 52] as const;
    for (const [idx, secName] of [secA, secB, secC].entries()) {
        const pos = secPositions[idx]!;
        lines[pos - 1] = domain.sectionHeader(secName);
        lines[pos] = repeated;
    }

    const insertedTop = Array.from({ length: 8 }, (_, k) =>
        domain.kvLine(`preamble_${k + 1}_${salt}`, `shifted_${k + 1}`),
    );
    const targetInitialLine = secPositions[1] + 1;
    const replacementLine = domain.kvLine(
        `target_key_${salt}`,
        charset === "unicode" ? `DRIFT_OK_値_${salt}` : `DRIFT_OK_${salt}`,
    );

    const original = joinDocument(lines, eol, true);
    const expected = oracleMultiEdit(original, [
        { kind: "insert-before", lineNo: topHookLine, lines: insertedTop },
        { kind: "replace-span", startLine: targetInitialLine, endLine: targetInitialLine, lines: [replacementLine] },
    ]);

    return {
        kind: "edit",
        id,
        stage: "quick",
        family: "F9-cross-turn-drift",
        phrasing: "P3-by-context",
        domainExt: domain.ext,
        targetPath: domain.targetPath,
        siblingPath: domain.siblingPath,
        lineCount,
        eol,
        charset,
        files: {
            [domain.targetPath]: original,
            [domain.siblingPath]: joinDocument(siblingLines, eol, true),
        },
        prompt: `Read \`${domain.targetPath}\` in full (lines 1 through ${lineCount}), then insert these exact 8 lines immediately before \`${topAnchor}\` (leave all other lines and files unchanged):\n\`\`\`\n${insertedTop.join("\n")}\n\`\`\``,
        followUpPrompt: `In \`${domain.targetPath}\`, inside section \`${domain.sectionHeader(secB)}\` only, replace the line \`${repeated}\` with the exact single line:\n\`${replacementLine}\`\nLeave the identical \`mode_flag\` lines in other sections and all other files unchanged.`,
        expectedTargetContent: expected,
        untouchedPrefixLines: topHookLine - 1,
        untouchedSuffixLines: lineCount - targetInitialLine,
        maxTurns: 8,
    };
};

const generateQuickCorpus = (): EditlabTask[] => {
    const picks: ReadonlyArray<readonly [EditTaskFamily, number]> = [
        ["F1-single-line", 5], // 2000-line P1 numeric (exercises single-line vs N,-N)
        ["F1-single-line", 2], // P3 by-context repeated line
        ["F2-line-span", 1], // CRLF multi-line span expansion (exercises Slicer CRLF preservation)
        ["F2-line-span", 0], // LF multi-line span replacement
        ["F3-insert-before", 0], // zero-width insert-before
        ["F4-insert-after", 1], // CRLF insert-after
        ["F5-boundary", 0], // prepend / append boundary
        ["F6-column-span", 1], // Unicode [SC, EC) column span
        ["F6-column-span", 0], // ASCII [SC, EC) column span
        ["F7-pattern-replace", 0], // regex word-boundary replace-all with prefix/suffix decoys
        ["F8-multi-edit-same-file", 0], // 3-op same-file multi-edit LF
        ["F8-multi-edit-same-file", 1], // 3-op same-file multi-edit CRLF
    ];
    const edits: EditTaskSpec[] = picks.map(([fam, variantIdx], idx) => {
        const base = buildEditTask("screen", fam, variantIdx);
        return {
            ...base,
            id: `quick-${fam.slice(0, 2).toLowerCase()}-${String(idx + 1).padStart(3, "0")}`,
            stage: "quick",
        };
    });
    const drift0 = buildCrossTurnDriftTask(0);
    const drift1 = buildCrossTurnDriftTask(1);
    const c1Base = buildCollateralTask("screen", "C1-read-note-synthesis", 0);
    const c4Base = buildCollateralTask("screen", "C4-structured-done-schema", 0);
    const c1: CollateralTaskSpec = { ...c1Base, id: "quick-c1-001", stage: "quick" };
    const c4: CollateralTaskSpec = { ...c4Base, id: "quick-c4-001", stage: "quick" };

    return [
        ...edits.slice(0, 6),
        drift0,
        c1,
        ...edits.slice(6),
        drift1,
        c4,
    ];
};

export const generateEditlabCorpus = (stage: EditlabStage): EditlabTask[] => {
    if (stage === "quick") return generateQuickCorpus();
    const editsPerFamily = stage === "screen" ? 6 : 50;
    const collateralCounts: Readonly<Record<CollateralFamily, number>> =
        stage === "screen"
            ? {
                  "C1-read-note-synthesis": 3,
                  "C2-child-delegation": 2,
                  "C3-multi-message-resolution": 2,
                  "C4-structured-done-schema": 3,
                  "C5-log-curation-hygiene": 2,
              }
            : {
                  "C1-read-note-synthesis": 8,
                  "C2-child-delegation": 8,
                  "C3-multi-message-resolution": 8,
                  "C4-structured-done-schema": 8,
                  "C5-log-curation-hygiene": 8,
              };

    const editTasks: EditTaskSpec[] = [];
    for (let v = 0; v < editsPerFamily; v += 1) {
        for (const family of EDIT_FAMILIES) {
            editTasks.push(buildEditTask(stage, family, v));
        }
    }

    const collateralTasks: CollateralTaskSpec[] = [];
    const maxC = Math.max(...Object.values(collateralCounts));
    for (let v = 0; v < maxC; v += 1) {
        for (const family of COLLATERAL_FAMILIES) {
            if (v < collateralCounts[family]) {
                collateralTasks.push(buildCollateralTask(stage, family, v));
            }
        }
    }

    // Interleave collateral controls evenly across the edit stream so non-edit controls
    // are distributed uniformly throughout the run rather than clumped at the start or end.
    const combined: EditlabTask[] = [];
    const stride = Math.max(1, Math.floor(editTasks.length / Math.max(1, collateralTasks.length)));
    let cIdx = 0;
    for (let eIdx = 0; eIdx < editTasks.length; eIdx += 1) {
        combined.push(editTasks[eIdx]!);
        if ((eIdx + 1) % stride === 0 && cIdx < collateralTasks.length) {
            combined.push(collateralTasks[cIdx++]!);
        }
    }
    while (cIdx < collateralTasks.length) {
        combined.push(collateralTasks[cIdx++]!);
    }
    return combined;
};
