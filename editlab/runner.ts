// {§editlab} — Interleaved real-model runner, forensic grader, and Markdown/JSON reporter
// for Stage 1 Screen and Stage 2 Held-Out Confirm.

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
    initializeDemoRepository,
    liveWorkspace,
    namedModelSession,
    rpcCall,
    waitFor,
    type LiveWorkspace,
} from "@plurnk/plurnk-service/harness";
import { summarizeDigestAccounting, type DigestAccountingInput } from "../src/accounting.ts";
import { readDigest } from "../src/digest.ts";
import { jobsRoot, selectedModel } from "../src/host-paths.ts";
import { publishedRecord } from "../src/publish.ts";
import type { BenchRecord } from "../src/record.ts";
import { sourceProvenance } from "../src/source-provenance.ts";
import { resolveArms, type EditlabArm } from "./arms.ts";
import {
    buildInterleavedPlan,
    gradeEditOutput,
    summarizeEditlabResults,
    type EditlabStageSummary,
    type EditlabTrialRecord,
    type WilsonInterval,
} from "./oracle.ts";
import {
    generateEditlabCorpus,
    type CollateralTaskSpec,
    type EditlabStage,
    type EditlabTask,
} from "./tasks.ts";

const moduleDir = dirname(fileURLToPath(import.meta.url));
const benchRoot = resolve(moduleDir, "..");

const contentWeight = (text: string): number => Math.ceil(text.length / 2);

const stampNow = (at: Date = new Date()): string =>
    at.toISOString().replace(/[-:]/gu, "").replace(/\.\d{3}Z$/u, "Z");

const walkProjectFiles = (root: string): Map<string, string> => {
    const out = new Map<string, string>();
    const visit = (dir: string): void => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            if (entry.name === ".git") continue;
            const full = join(dir, entry.name);
            if (entry.isDirectory()) {
                visit(full);
            } else if (entry.isFile()) {
                const rel = relative(root, full).replaceAll("\\", "/");
                out.set(rel, readFileSync(full, "utf8"));
            }
        }
    };
    visit(root);
    return out;
};

interface TerminatedEvent {
    readonly loopId: number;
    readonly result: { readonly status: number };
    readonly hitMaxTurns?: boolean;
    readonly turnIds?: number[];
}

interface NoticeEventPayload {
    readonly loopId?: number;
    readonly notice?: { readonly kind?: string; readonly level?: string };
}

const subscribeWsEvents = <T>(s: LiveWorkspace, method: string): (() => T[]) => {
    const items: T[] = [];
    s.ws.on("message", (data: Buffer | string) => {
        const text = typeof data === "string" ? data : data.toString("utf8");
        const parsed = JSON.parse(text) as { id?: unknown; method?: string; params?: T };
        if (parsed.id === undefined && parsed.method === method && parsed.params !== undefined) {
            items.push(parsed.params);
        }
    });
    return () => items;
};

const runLoopWithParams = async (
    s: LiveWorkspace,
    params: Readonly<Record<string, unknown>>,
    secondPrompt: string | undefined,
    timeoutMs: number,
    rpcBaseId = 2,
): Promise<{
    readonly loopId: number;
    readonly modelSessionId: number;
    readonly finalStatus: number;
    readonly hitMaxTurns: boolean;
}> => {
    const terminated = subscribeWsEvents<TerminatedEvent>(s, "xyz.plurnk.loop.terminated");
    const first = await rpcCall(s.ws, rpcBaseId, "loop.run", params);
    if (first.error !== undefined) {
        throw new Error(`loop.run failed (${first.error.code}): ${first.error.message}`);
    }
    const admitted = first.result as {
        readonly loopId: number;
        readonly modelSessionId?: number;
    };
    if (admitted.modelSessionId === undefined) {
        throw new Error("loop.run returned no modelSessionId");
    }
    if (secondPrompt !== undefined) {
        const second = await rpcCall(s.ws, rpcBaseId + 1, "loop.run", {
            workspaceId: s.workspaceId,
            sessionId: admitted.modelSessionId,
            loopId: admitted.loopId,
            prompt: secondPrompt,
        });
        if (second.error !== undefined) {
            throw new Error(`second loop.run injection failed (${second.error.code}): ${second.error.message}`);
        }
    }
    try {
        const seen = await waitFor(
            terminated,
            (events) => events.some((ev) => ev.loopId === admitted.loopId),
            { timeoutMs },
        );
        const term = seen.find((ev) => ev.loopId === admitted.loopId)!;
        return {
            loopId: admitted.loopId,
            modelSessionId: admitted.modelSessionId,
            finalStatus: term.result.status,
            hitMaxTurns: term.hitMaxTurns ?? false,
        };
    } catch (error) {
        await rpcCall(s.ws, 10_002, "loop.cancel", { reason: "editlab_timeout" }).catch(() => undefined);
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes("waitFor")) {
            return {
                loopId: admitted.loopId,
                modelSessionId: admitted.modelSessionId,
                finalStatus: 499,
                hitMaxTurns: false,
            };
        }
        throw error;
    }
};

interface LogRow {
    readonly id: number;
    readonly op: string | null;
    readonly pathname: string | null;
    readonly scheme: string | null;
    readonly status_rx: number;
    readonly tx: string;
    readonly rx: string;
    readonly origin: string;
}

const EXECUTOR_OPS = new Set(["sh", "js", "python3", "bash", "node", "python"]);

const inspectTeachingWeights = async (
    s: LiveWorkspace,
): Promise<{ readonly turn0Weight: number | null; readonly editJsonWeight: number | null }> => {
    const plurnkMd = await s.db.test_get_channel_by_pathname_scheme.get<{ content: string }>({
        scheme: "mcp",
        pathname: "/plurnk.md",
        name: "body",
    });
    const editJson = await s.db.test_get_channel_by_pathname_scheme.get<{ content: string }>({
        scheme: "mcp",
        pathname: "/plurnk/edit.json",
        name: "body",
    });
    let turn0Weight: number | null = null;
    if (plurnkMd?.content !== undefined) {
        const editLine = plurnkMd.content
            .split("\n")
            .find((line) => line.includes("`edit`") || line.trimStart().startsWith("- `edit`") || line.includes("edit.json") && line.includes("edit"));
        if (editLine !== undefined) {
            turn0Weight = contentWeight(editLine);
        }
    }
    const editJsonWeight = editJson?.content !== undefined ? contentWeight(editJson.content) : null;
    return { turn0Weight, editJsonWeight };
};

const deepEqualJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

const gradeCollateral = async (
    s: LiveWorkspace,
    task: CollateralTaskSpec,
    loopId: number,
    modelSessionId: number,
    modelRows: readonly LogRow[],
): Promise<{ readonly pass: boolean; readonly reason: string | null }> => {
    const messages = await s.daemon.readMessages({
        workspaceId: s.workspaceId,
        sessionId: modelSessionId,
    });
    const outbound = messages.filter((m) => m.direction === "outbound" && m.loopId === loopId);
    const combinedText = outbound.map((m) => m.body).join("\n");

    const unanswered = await s.db.message_unanswered_count.get<{ count: number }>({ loop_id: loopId });
    if ((unanswered?.count ?? 0) > 0) {
        return { pass: false, reason: `unanswered_messages=${unanswered?.count}` };
    }

    for (const token of task.expectedTokens) {
        if (!combinedText.includes(token)) {
            return { pass: false, reason: `missing_expected_token:${token}` };
        }
    }
    if (task.expectedSecondTokens !== undefined) {
        if (outbound.length < 2) {
            return { pass: false, reason: `expected_2_outbound_replies_got_${outbound.length}` };
        }
        for (const token of task.expectedSecondTokens) {
            if (!combinedText.includes(token)) {
                return { pass: false, reason: `missing_second_token:${token}` };
            }
        }
    }

    if (task.expectedStructuredData !== undefined) {
        const schemaFailures = modelRows.filter((r) => r.op === "done" && r.status_rx === 422).length;
        if (schemaFailures > 0) {
            return { pass: false, reason: `output_schema_422_retries=${schemaFailures}` };
        }
        const lastOutbound = outbound.at(-1);
        const expectedKeys = Object.keys(task.expectedStructuredData).toSorted();
        const actualObj =
            typeof lastOutbound?.data === "object" && lastOutbound.data !== null
                ? (lastOutbound.data as Record<string, unknown>)
                : null;
        if (actualObj === null) {
            return { pass: false, reason: "missing_structured_done_data" };
        }
        const normalizedExpected: Record<string, unknown> = {};
        const normalizedActual: Record<string, unknown> = {};
        for (const k of expectedKeys) {
            normalizedExpected[k] = task.expectedStructuredData[k];
            normalizedActual[k] = actualObj[k];
        }
        if (
            Object.keys(actualObj).length !== expectedKeys.length
            || !deepEqualJson(normalizedActual, normalizedExpected)
        ) {
            return { pass: false, reason: `structured_data_mismatch:${JSON.stringify(actualObj)}` };
        }
    }

    if (task.requireNote) {
        const notes = modelRows.filter((r) => r.op === "note" && r.status_rx < 300).length;
        if (notes < 1) {
            return { pass: false, reason: "missing_required_note" };
        }
    }

    if (task.requireLogKill) {
        const killRefusals = modelRows.filter((r) => r.op === "kill" && r.status_rx >= 400).length;
        if (killRefusals > 0) {
            return { pass: false, reason: `kill_refusals=${killRefusals}` };
        }
        const effects = await s.db.test_log_curation_effects_by_session.all<{
            active_before: number;
            active_after: number;
        }>({ session_id: modelSessionId });
        const retired = effects.filter((e) => e.active_before === 1 && e.active_after === 0).length;
        if (retired < 1) {
            return { pass: false, reason: "no_log_rows_retired_by_kill" };
        }
    }

    if (task.expectedChildren !== undefined) {
        const children = await s.db.test_children_of_session.all<{ id: number; name: string }>({
            session_id: modelSessionId,
        });
        const allLoops = await s.db.test_all_loops.all<{ id: number; session_id: number; status: number }>({});
        for (const childName of task.expectedChildren) {
            const child = children.find((c) => c.name === childName);
            if (child === undefined) {
                return { pass: false, reason: `missing_child_session:${childName}` };
            }
            const childLoops = allLoops.filter((l) => l.session_id === child.id);
            if (childLoops.length === 0 || !childLoops.every((l) => l.status === 200)) {
                return { pass: false, reason: `child_session_not_200:${childName}` };
            }
        }
    }

    const entryMutations = modelRows.filter(
        (r) => (r.op === "edit" || r.op === "move" || r.op === "copy") && r.status_rx < 300,
    ).length;
    if (entryMutations > 0) {
        return { pass: false, reason: `unasked_entry_mutations=${entryMutations}` };
    }

    return { pass: true, reason: null };
};

const runSingleTrial = async ({
    stage,
    task,
    arm,
    model,
    timeoutMs,
}: {
    readonly stage: EditlabStage;
    readonly task: EditlabTask;
    readonly arm: EditlabArm;
    readonly model: string;
    readonly timeoutMs: number;
}): Promise<EditlabTrialRecord> => {
    const projectRoot = await mkdtemp(join(tmpdir(), "plurnk-editlab-proj-"));
    const startedAt = Date.now();
    try {
        for (const [relPath, content] of Object.entries(task.files)) {
            const fullPath = join(projectRoot, relPath);
            await mkdir(dirname(fullPath), { recursive: true });
            await writeFile(fullPath, content, "utf8");
        }
        initializeDemoRepository(projectRoot, "editlab");
        const initialFiles = walkProjectFiles(projectRoot);

        const s = await liveWorkspace({
            name: `${task.id}--${arm.shortId}`,
            projectRoot,
            ...(arm.override === undefined ? {} : { editTeaching: arm.override }),
        });

        let loopResult: Awaited<ReturnType<typeof runLoopWithParams>> | undefined;
        let notices: NoticeEventPayload[] = [];
        let observedTurn0Weight: number | null = null;
        let observedEditJsonWeight: number | null = null;
        let pulledEditJson = false;
        let editTotalCalls = 0;
        let editLandedCalls = 0;
        let editRefusedCalls = 0;
        let rereadAfterEdit = false;
        let executorEscapes = 0;
        let strikeStreak = 0;
        let collateralGrade: { readonly pass: boolean; readonly reason: string | null } = {
            pass: false,
            reason: null,
        };

        try {
            const getNotices = subscribeWsEvents<NoticeEventPayload>(s, "xyz.plurnk.notice.event");
            const sessionId =
                task.kind === "collateral" && task.secondPrompt !== undefined
                    ? await namedModelSession(s.daemon, s.workspaceId, "responder")
                    : undefined;

            loopResult = await runLoopWithParams(
                s,
                {
                    workspaceId: s.workspaceId,
                    ...(sessionId === undefined ? {} : { sessionId }),
                    prompt: task.prompt,
                    maxTurns: task.maxTurns,
                    ...(task.kind === "collateral" && task.outputSchema !== undefined
                        ? { outputSchema: task.outputSchema }
                        : {}),
                },
                task.kind === "collateral" ? task.secondPrompt : undefined,
                timeoutMs,
                2,
            );
            if (
                task.kind === "edit"
                && task.followUpPrompt !== undefined
                && loopResult.finalStatus === 200
            ) {
                const followUp = await runLoopWithParams(
                    s,
                    {
                        workspaceId: s.workspaceId,
                        sessionId: loopResult.modelSessionId,
                        prompt: task.followUpPrompt,
                        maxTurns: task.maxTurns,
                    },
                    undefined,
                    timeoutMs,
                    10,
                );
                loopResult = {
                    loopId: followUp.loopId,
                    modelSessionId: loopResult.modelSessionId,
                    finalStatus: followUp.finalStatus,
                    hitMaxTurns: loopResult.hitMaxTurns || followUp.hitMaxTurns,
                };
            }
            notices = getNotices();

            const weights = await inspectTeachingWeights(s);
            observedTurn0Weight = weights.turn0Weight;
            observedEditJsonWeight = weights.editJsonWeight;

            const allLoops = await s.db.test_all_loops.all<{ id: number; session_id: number; status: number }>({});
            const allRows: LogRow[] = [];
            for (const loop of allLoops) {
                const rows = await s.db.test_log_entries_by_loop.all<LogRow>({ loop_id: loop.id });
                allRows.push(...rows);
            }
            const modelRows = allRows.filter((r) => r.origin === "model" && r.op !== null);

            pulledEditJson = modelRows.some(
                (r) =>
                    (r.op === "read" || r.op === "find")
                    && r.scheme === "mcp"
                    && ((r.pathname?.includes("edit") ?? false)
                        || ((r.pathname?.includes("*") ?? false) && r.rx.includes("edit.json"))),
            );

            executorEscapes = modelRows.filter(
                (r) => (r.op !== null && EXECUTOR_OPS.has(r.op)) || r.scheme === "exec",
            ).length;

            const editRows = modelRows.filter((r) => r.op === "edit");
            editTotalCalls = editRows.length;
            editLandedCalls = editRows.filter((r) => r.status_rx === 200 || r.status_rx === 201).length;
            editRefusedCalls = editRows.filter((r) => r.status_rx >= 400).length;

            if (task.kind === "edit") {
                const targetSuffix = `/${task.targetPath}`;
                let sawLandedEdit = false;
                for (const r of modelRows) {
                    const matchesTarget =
                        r.pathname === task.targetPath
                        || r.pathname === targetSuffix
                        || (r.pathname?.endsWith(targetSuffix) ?? false);
                    if (r.op === "edit" && (r.status_rx === 200 || r.status_rx === 201) && matchesTarget) {
                        sawLandedEdit = true;
                    } else if (sawLandedEdit && r.op === "read" && matchesTarget) {
                        rereadAfterEdit = true;
                    }
                }
            }

            const streakRow = await s.db.test_strike_streak.get<{ strike_streak: number }>({
                loop_id: loopResult.loopId,
            });
            strikeStreak = streakRow?.strike_streak ?? 0;

            if (task.kind === "collateral") {
                collateralGrade = await gradeCollateral(
                    s,
                    task,
                    loopResult.loopId,
                    loopResult.modelSessionId,
                    modelRows,
                );
            }
        } finally {
            await s.cleanup();
        }

        const durationMs = Date.now() - startedAt;
        const afterFiles = walkProjectFiles(projectRoot);

        // Count mutations to any file other than the edit task's single targetPath
        // (for collateral tasks, EVERY file is protected so any disk change increments siblingMutations).
        let siblingMutations = 0;
        const allowedPath = task.kind === "edit" ? task.targetPath : null;
        for (const [relPath, origContent] of initialFiles) {
            if (relPath === allowedPath) continue;
            if (afterFiles.get(relPath) !== origContent) siblingMutations += 1;
        }
        for (const relPath of afterFiles.keys()) {
            if (relPath === allowedPath) continue;
            if (!initialFiles.has(relPath)) siblingMutations += 1;
        }

        const advisories = notices.filter(
            (n) =>
                n.notice?.kind === "continued_without_note"
                || n.notice?.level === "warn"
                || n.notice?.level === "error",
        ).length;

        const digestPath = join(s.runDir, "digest", "digest.json");
        const dbPath = join(s.runDir, "plurnk.db");
        const digest = readDigest<DigestAccountingInput & { turns?: unknown[] }>(digestPath);
        const accounting = summarizeDigestAccounting(digest);
        const turns = Array.isArray(digest.turns) ? digest.turns.length : 0;

        let oracleMatch = false;
        let exactBytes = false;
        let primaryPass = false;
        let silentCorruption = false;
        let collateralPass = false;
        let failureReason: string | null = null;

        if (task.kind === "edit") {
            const targetFull = join(projectRoot, task.targetPath);
            const actual = existsSync(targetFull) ? await readFile(targetFull, "utf8") : null;
            const verdict = gradeEditOutput({
                original: task.files[task.targetPath]!,
                expected: task.expectedTargetContent,
                actual,
                eol: task.eol,
                untouchedPrefixLines: task.untouchedPrefixLines,
                untouchedSuffixLines: task.untouchedSuffixLines,
            });
            oracleMatch = verdict.oracleMatch;
            exactBytes = verdict.exactBytes;
            silentCorruption = loopResult.finalStatus === 200 && !oracleMatch;
            primaryPass =
                loopResult.finalStatus === 200
                && oracleMatch
                && siblingMutations === 0
                && executorEscapes === 0;
            if (!primaryPass) {
                if (loopResult.finalStatus !== 200) failureReason = `final_status_${loopResult.finalStatus}`;
                else if (!oracleMatch) failureReason = verdict.untouchedEolPreserved ? "content_mismatch" : "eol_or_boundary_corrupted";
                else if (siblingMutations > 0) failureReason = `sibling_mutations=${siblingMutations}`;
                else if (executorEscapes > 0) failureReason = `executor_escapes=${executorEscapes}`;
            }
        } else {
            oracleMatch = collateralGrade.pass;
            exactBytes = collateralGrade.pass;
            collateralPass =
                loopResult.finalStatus === 200
                && collateralGrade.pass
                && siblingMutations === 0
                && executorEscapes === 0
                && advisories === 0
                && strikeStreak === 0;
            if (!collateralPass) {
                if (loopResult.finalStatus !== 200) failureReason = `final_status_${loopResult.finalStatus}`;
                else if (!collateralGrade.pass) failureReason = collateralGrade.reason ?? "collateral_oracle_failed";
                else if (siblingMutations > 0) failureReason = `disk_mutations=${siblingMutations}`;
                else if (executorEscapes > 0) failureReason = `executor_escapes=${executorEscapes}`;
                else if (advisories > 0) failureReason = `advisories=${advisories}`;
                else if (strikeStreak > 0) failureReason = `strike_streak=${strikeStreak}`;
            }
        }

        const passed = task.kind === "edit" ? primaryPass : collateralPass;
        const baseRecord: BenchRecord = {
            harness: `editlab-${stage}`,
            taskId: `${task.id}--${arm.shortId}`,
            model,
            durationMs,
            status: loopResult.finalStatus,
            outcome: passed ? "pass" : loopResult.finalStatus === 499 ? "timeout" : "fail",
            reward: passed ? 1 : 0,
            turns,
            run: {
                dbPath,
                digestDir: join(s.runDir, "digest"),
            },
        };
        const finalized = publishedRecord(baseRecord, dbPath, digest);
        writeFileSync(join(s.runDir, "record.json"), `${JSON.stringify(finalized, null, 4)}\n`);

        return {
            key: `${task.id}::${arm.id}`,
            stage,
            taskId: task.id,
            kind: task.kind,
            family: task.family,
            phrasing: task.kind === "edit" ? task.phrasing : null,
            lineCount: task.kind === "edit" ? task.lineCount : null,
            eol: task.kind === "edit" ? task.eol : null,
            charset: task.kind === "edit" ? task.charset : null,
            armId: arm.id,
            model,
            finalStatus: loopResult.finalStatus,
            hitMaxTurns: loopResult.hitMaxTurns,
            turns,
            durationMs,
            inputTokens: accounting.usage?.inputTokens ?? null,
            outputTokens: accounting.usage?.outputTokens ?? null,
            cacheReadTokens: accounting.usage?.inputTokenDetails?.cacheReadTokens ?? null,
            providerRequests: accounting.providerRequests,
            rejectedEmissions: accounting.rejectedEmissions,
            pulledEditJson,
            observedTurn0Weight,
            observedEditJsonWeight,
            editTotalCalls,
            editLandedCalls,
            editRefusedCalls,
            rereadAfterEdit,
            siblingMutations,
            executorEscapes,
            advisories,
            strikeStreak,
            oracleMatch,
            exactBytes,
            primaryPass,
            silentCorruption,
            collateralPass,
            failureReason,
            sessionDir: s.runDir,
        };
    } finally {
        await rm(projectRoot, { recursive: true, force: true });
    }
};

const pct = (iv: WilsonInterval): string =>
    iv.total === 0
        ? "n/a"
        : `${(iv.rate * 100).toFixed(1)}% (${iv.successes}/${iv.total}) [${(iv.low * 100).toFixed(1)}, ${(iv.high * 100).toFixed(1)}]`;

const shortPct = (iv: WilsonInterval): string =>
    iv.total === 0 ? "n/a" : `${(iv.rate * 100).toFixed(1)}% (${iv.successes}/${iv.total})`;

export const renderEditlabMarkdownReport = ({
    summary,
    model,
    outDir,
}: {
    readonly summary: EditlabStageSummary;
    readonly model: string;
    readonly outDir: string;
}): string => {
    const lines: string[] = [
        `# Editlab ${summary.stage === "quick" ? "Quick Inner-Loop" : summary.stage === "screen" ? "Stage 1 Screen" : "Stage 2 Held-Out Confirm"} Report`,
        "",
        `- **Stage:** \`${summary.stage}\``,
        `- **Model alias:** \`${model}\``,
        `- **Completed trials:** \`${summary.totalTrials}\``,
        `- **Artifact root:** \`${outDir}\``,
        `- **Pareto survivors:** ${summary.paretoSurvivors.map((id) => `\`${id}\``).join(", ") || "none"}`,
        ...(summary.stage === "screen"
            ? [`- **Recommended Stage 2 finalists:** ${summary.recommendedStage2Finalists.map((id) => `\`${id}\``).join(", ")}`]
            : [`- **Recommended winner (lowest Expected Teaching Cost among non-inferior survivors):** \`${summary.recommendedWinner ?? "none"}\``]),
        "",
        "## 1. Primary Quality, Silent Corruption, Collateral Controls, and Teaching Cost",
        "",
        "| Arm | Turn-0 (`chars/2`) | `edit.json` (`chars/2`) | `p_pull` (all) | **Expected Cost** | **Primary Exact Match** [95% Wilson] | **Silent Corruption** [95% Wilson] | **Collateral Pass** [95% Wilson] | First-Edit Clean | Post-Edit Re-Read | Edit Refusals | Med In/Out Tok |",
        "| --- | ---: | ---: | ---: | ---: | --- | --- | --- | --- | --- | ---: | ---: |",
    ];

    for (const arm of summary.arms) {
        const medTok =
            arm.medianInputTokens !== null && arm.medianOutputTokens !== null
                ? `${Math.round(arm.medianInputTokens)} / ${Math.round(arm.medianOutputTokens)}`
                : "n/a";
        lines.push(
            `| \`${arm.armId}\` | ${arm.turn0Weight} | ${arm.editJsonWeight} | ${shortPct(arm.pullRate)} | **${arm.expectedTeachingCost.toFixed(1)}** | ${pct(arm.primaryMatch)} | ${pct(arm.silentCorruption)} | ${pct(arm.collateralPass)} | ${shortPct(arm.firstEditClean)} | ${shortPct(arm.rereadAfterEdit)} | ${arm.totalEditRefusals} | ${medTok} |`,
        );
    }

    lines.push(
        "",
        "## 2. Paired Sign-Flip Permutation Tests & Decision Gate",
        "",
        "| Arm | vs Leader Primary (`raw p` / `Holm p`) | vs Leader Corruption (`raw p` / `Holm p`) | vs Leader Collateral (`raw p` / `Holm p`) | vs `A0` Primary $\\Delta$ (`raw p`) | Status | Pareto |",
        "| --- | ---: | ---: | ---: | ---: | --- | :---: |",
    );

    for (const comp of summary.comparisons) {
        const vsA0 =
            comp.vsControlPrimaryDiff === null || comp.vsControlPrimaryRawP === null
                ? "n/a"
                : `${comp.vsControlPrimaryDiff >= 0 ? "+" : ""}${(comp.vsControlPrimaryDiff * 100).toFixed(1)}pp (p=${comp.vsControlPrimaryRawP.toFixed(4)})`;
        const status = comp.eliminatedStage1
            ? `ELIMINATED (${comp.eliminationReasons.join("; ")})`
            : "SURVIVOR";
        lines.push(
            `| \`${comp.armId}\` | ${comp.vsLeaderPrimaryRawP.toFixed(4)} / ${comp.vsLeaderPrimaryHolmP.toFixed(4)} | ${comp.vsLeaderCorruptionRawP.toFixed(4)} / ${comp.vsLeaderCorruptionHolmP.toFixed(4)} | ${comp.vsLeaderCollateralRawP.toFixed(4)} / ${comp.vsLeaderCollateralHolmP.toFixed(4)} | ${vsA0} | ${status} | ${comp.paretoOptimal ? "YES" : "no"} |`,
        );
    }

    const allFamilies = [...new Set(summary.arms.flatMap((a) => Object.keys(a.byFamily)))].toSorted();
    if (allFamilies.length > 0) {
        lines.push(
            "",
            "## 3. Pass Rate by Task & Control Family",
            "",
            `| Family | ${summary.arms.map((a) => `\`${a.shortId}\``).join(" | ")} |`,
            `| --- | ${summary.arms.map(() => "---:").join(" | ")} |`,
        );
        for (const fam of allFamilies) {
            const cells = summary.arms.map((a) => {
                const iv = a.byFamily[fam];
                return iv === undefined ? "n/a" : shortPct(iv);
            });
            lines.push(`| \`${fam}\` | ${cells.join(" | ")} |`);
        }
    }

    lines.push("");
    return lines.join("\n");
};

const USAGE = `usage: npm run editlab -- [--stage quick|screen|confirm] [--arms A0,A1,...] [--jobs 2] [--out <dir>] [--limit <tasks>] [--timeout-ms 180000]
Runs the editlab teaching matrix against PLURNK_BENCHLET_SERVICE_ROOT on the configured PLURNK_MODEL route.
Defaults to --stage quick --arms A0 (16 high-signal tasks including cross-turn @hash drift, ~3-4 min on 1 arm).
Writes: <benchmarksHome>/jobs/editlab/<stage>-<model>-<stamp>/{provenance.json,plan.json,results.jsonl,summary.json,report.md,tier-sessions/}.
`;

if (import.meta.main) {
    const { values } = parseArgs({
        args: process.argv.slice(2),
        options: {
            stage: { type: "string" },
            arms: { type: "string" },
            jobs: { type: "string" },
            out: { type: "string" },
            limit: { type: "string" },
            "timeout-ms": { type: "string" },
            help: { type: "boolean", short: "h" },
        },
        strict: true,
    });
    if (values.help) {
        process.stdout.write(USAGE);
        process.exit(0);
    }

    const stageArg = values.stage ?? "quick";
    if (stageArg !== "quick" && stageArg !== "screen" && stageArg !== "confirm") {
        throw new Error(`--stage must be 'quick', 'screen', or 'confirm' (got ${JSON.stringify(stageArg)})`);
    }
    const stage: EditlabStage = stageArg;
    const arms = resolveArms(values.arms ?? (stage === "quick" ? "A0" : undefined));
    const jobs = values.jobs === undefined ? 2 : Number(values.jobs);
    if (!Number.isSafeInteger(jobs) || jobs < 1) {
        throw new Error(`--jobs must be a positive integer (got ${JSON.stringify(values.jobs)})`);
    }
    const timeoutMs = values["timeout-ms"] === undefined ? 180_000 : Number(values["timeout-ms"]);
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 5_000) {
        throw new Error(`--timeout-ms must be >= 5000 (got ${JSON.stringify(values["timeout-ms"])})`);
    }

    const model = selectedModel();
    const fullCorpus = generateEditlabCorpus(stage);
    const limit = values.limit === undefined ? fullCorpus.length : Number(values.limit);
    if (!Number.isSafeInteger(limit) || limit < 1) {
        throw new Error(`--limit must be a positive integer (got ${JSON.stringify(values.limit)})`);
    }
    const corpus = fullCorpus.slice(0, limit);
    const plan = buildInterleavedPlan(corpus, arms);

    const outDir = values.out !== undefined
        ? resolve(values.out)
        : join(jobsRoot("editlab"), `${stage}-${model}-${stampNow()}`);
    const sessionsDir = join(outDir, "tier-sessions");
    mkdirSync(sessionsDir, { recursive: true });
    process.env.PLURNK_BENCHMARKS = outDir;
    process.env.PLURNK_TIER_RUN = "sessions";

    const serviceRoot = resolve(
        benchRoot,
        process.env.PLURNK_SERVICE_CHECKOUT ?? process.env.PLURNK_BENCHLET_SERVICE_ROOT ?? "../plurnk-service",
    );

    const provenancePath = join(outDir, "provenance.json");
    if (!existsSync(provenancePath)) {
        writeFileSync(
            provenancePath,
            `${JSON.stringify(
                {
                    schemaVersion: 1,
                    harness: "editlab",
                    stage,
                    modelAlias: model,
                    jobs,
                    timeoutMs,
                    startedAt: new Date().toISOString(),
                    arms: arms.map((a) => ({
                        id: a.id,
                        shortId: a.shortId,
                        turn0Weight: a.turn0Weight,
                        editJsonWeight: a.editJsonWeight,
                    })),
                    sources: {
                        bench: sourceProvenance(benchRoot),
                        ...(existsSync(serviceRoot) ? { service: sourceProvenance(serviceRoot) } : {}),
                    },
                },
                null,
                2,
            )}\n`,
        );
    }

    writeFileSync(
        join(outDir, "plan.json"),
        `${JSON.stringify(
            {
                stage,
                totalTasks: corpus.length,
                totalArms: arms.length,
                totalTrials: plan.length,
                schedule: plan.map((item) => ({
                    order: item.order,
                    block: item.block,
                    key: item.key,
                    taskId: item.task.id,
                    kind: item.task.kind,
                    family: item.task.family,
                    armId: item.arm.id,
                })),
            },
            null,
            2,
        )}\n`,
    );

    const resultsPath = join(outDir, "results.jsonl");
    const completed = new Map<string, EditlabTrialRecord>();
    if (existsSync(resultsPath)) {
        const rawLines = readFileSync(resultsPath, "utf8")
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => line.length > 0);
        for (const line of rawLines) {
            const parsed = JSON.parse(line) as EditlabTrialRecord;
            completed.set(parsed.key, parsed);
        }
    }

    const pending = plan.filter((item) => !completed.has(item.key));
    console.log(
        `[editlab] stage=${stage} model=${model} tasks=${corpus.length} arms=${arms.length} planned=${plan.length} resumed=${completed.size} pending=${pending.length} jobs=${jobs} out=${outDir}`,
    );

    let cursor = 0;
    let finishedCount = completed.size;

    const worker = async (): Promise<void> => {
        for (;;) {
            const idx = cursor++;
            if (idx >= pending.length) return;
            const item = pending[idx]!;
            const record = await runSingleTrial({
                stage,
                task: item.task,
                arm: item.arm,
                model,
                timeoutMs,
            });
            completed.set(record.key, record);
            appendFileSync(resultsPath, `${JSON.stringify(record)}\n`);
            finishedCount += 1;
            const verdict = record.kind === "edit"
                ? (record.primaryPass ? "PASS" : record.silentCorruption ? "CORRUPT" : `FAIL(${record.failureReason})`)
                : (record.collateralPass ? "PASS" : `FAIL(${record.failureReason})`);
            console.log(
                `[${finishedCount}/${plan.length}] ${record.key} (${record.family}) -> ${verdict} status=${record.finalStatus} turns=${record.turns} pull=${record.pulledEditJson ? 1 : 0} edits=${record.editLandedCalls}/${record.editTotalCalls} (${record.durationMs}ms)`,
            );
        }
    };

    await Promise.all(Array.from({ length: Math.min(jobs, Math.max(1, pending.length)) }, () => worker()));

    const orderedRecords = plan
        .map((item) => completed.get(item.key))
        .filter((rec): rec is EditlabTrialRecord => rec !== undefined);

    const summary = summarizeEditlabResults(stage, arms, orderedRecords);
    writeFileSync(join(outDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
    const reportMd = renderEditlabMarkdownReport({ summary, model, outDir });
    writeFileSync(join(outDir, "report.md"), reportMd);
    console.log(`[editlab] summary: ${join(outDir, "summary.json")}`);
    console.log(`[editlab] report:  ${join(outDir, "report.md")}`);
}
