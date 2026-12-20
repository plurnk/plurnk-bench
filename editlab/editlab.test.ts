import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { resolveArms, SCREENING_ARMS } from "./arms.ts";
import {
    buildInterleavedPlan,
    expectedTeachingCost,
    gradeEditOutput,
    oracleAppend,
    oracleInsertAfter,
    oracleInsertBefore,
    oracleMultiEdit,
    oraclePrepend,
    oracleReplaceColumns,
    oracleReplaceLine,
    oracleReplacePattern,
    oracleReplaceSpan,
    summarizeEditlabResults,
    wilsonInterval,
    type EditlabTrialRecord,
} from "./oracle.ts";
import { generateEditlabCorpus } from "./tasks.ts";

describe("editlab", () => {
    test("{§editlab} independent oracle preserves LF/CRLF and 1-based Unicode code-point columns", () => {
        const crlf = "alpha = 1\r\n経路→λ: left=OLD | right=OLD\r\nomega = 3\r\n";
        // Code points on line 2: `経`(1)`路`(2)`→`(3)`λ`(4)`:`(5)` `(6)`l`(7)`e`(8)`f`(9)`t`(10)`=`(11)`O`(12)`L`(13)`D`(14)` `(15)`|`(16)` `(17)`r`(18)`i`(19)`g`(20)`h`(21)`t`(22)`=`(23)`O`(24)`L`(25)`D`(26)
        const colEdited = oracleReplaceColumns(crlf, 2, 24, 27, "NEW_値");
        assert.equal(colEdited, "alpha = 1\r\n経路→λ: left=OLD | right=NEW_値\r\nomega = 3\r\n");

        assert.equal(
            oracleReplaceLine(crlf, 1, ["alpha = 10"]),
            "alpha = 10\r\n経路→λ: left=OLD | right=OLD\r\nomega = 3\r\n",
        );
        assert.equal(
            oracleInsertBefore(crlf, 2, ["guard = true"]),
            "alpha = 1\r\nguard = true\r\n経路→λ: left=OLD | right=OLD\r\nomega = 3\r\n",
        );
        assert.equal(
            oracleInsertAfter(crlf, 2, ["post = true"]),
            "alpha = 1\r\n経路→λ: left=OLD | right=OLD\r\npost = true\r\nomega = 3\r\n",
        );
        assert.equal(
            oraclePrepend("a\nb\n", ["top"]),
            "top\na\nb\n",
        );
        assert.equal(
            oracleAppend("a\nb\n", ["bot"]),
            "a\nb\nbot\n",
        );
        assert.equal(
            oracleReplacePattern("x = FOO\ny = FOO_EXT\nz = FOO\n", /\bFOO\b/gu, "BAR"),
            "x = BAR\ny = FOO_EXT\nz = BAR\n",
        );

        const multi = oracleMultiEdit("L1\r\nL2\r\nL3\r\nL4\r\nL5\r\nL6\r\n", [
            { kind: "replace-span", startLine: 1, endLine: 2, lines: ["TOP"] },
            { kind: "insert-before", lineNo: 4, lines: ["INS"] },
            { kind: "replace-span", startLine: 6, endLine: 6, lines: ["END"] },
        ]);
        assert.equal(multi, "TOP\r\nL3\r\nINS\r\nL4\r\nL5\r\nEND\r\n");

        // CRLF grading: rejects whole-file LF rewrite while accepting multi-line JSON `\n` inside edited span
        const origCrlf = "h1\r\nold_a\r\nold_b\r\nt1\r\n";
        const expCrlf = oracleReplaceSpan(origCrlf, 2, 3, ["new_a", "new_b"]);
        assert.equal(
            gradeEditOutput({
                original: origCrlf,
                expected: expCrlf,
                actual: "h1\nnew_a\nnew_b\nt1\n",
                eol: "\r\n",
                untouchedPrefixLines: 1,
                untouchedSuffixLines: 1,
            }).oracleMatch,
            false,
        );
        assert.equal(
            gradeEditOutput({
                original: origCrlf,
                expected: expCrlf,
                actual: "h1\r\nnew_a\nnew_b\r\nt1\r\n",
                eol: "\r\n",
                untouchedPrefixLines: 1,
                untouchedSuffixLines: 1,
            }).oracleMatch,
            true,
        );
    });

    test("{§editlab} quick, screen, and confirm corpora are stratified, self-consistent, and domain-disjoint", () => {
        const quick = generateEditlabCorpus("quick");
        const screen = generateEditlabCorpus("screen");
        const confirm = generateEditlabCorpus("confirm");
        assert.equal(quick.length, 16);
        assert.equal(screen.length, 60);
        assert.equal(confirm.length, 440);

        const quickEdits = quick.filter((t) => t.kind === "edit");
        const quickCollaterals = quick.filter((t) => t.kind === "collateral");
        assert.equal(quickEdits.length, 14);
        assert.equal(quickCollaterals.length, 2);
        assert.equal(
            quickEdits.filter((t) => t.family === "F9-cross-turn-drift" && typeof t.followUpPrompt === "string").length,
            2,
        );

        const screenEdits = screen.filter((t) => t.kind === "edit");
        const screenCollaterals = screen.filter((t) => t.kind === "collateral");
        assert.equal(screenEdits.length, 48);
        assert.equal(screenCollaterals.length, 12);

        const confirmEdits = confirm.filter((t) => t.kind === "edit");
        const confirmCollaterals = confirm.filter((t) => t.kind === "collateral");
        assert.equal(confirmEdits.length, 400);
        assert.equal(confirmCollaterals.length, 40);

        const screenExts = new Set(screen.map((t) => t.domainExt));
        const confirmExts = new Set(confirm.map((t) => t.domainExt));
        for (const ext of screenExts) {
            assert.equal(confirmExts.has(ext), false, `shared domain extension ${ext} violates disjoint split`);
        }

        const screenPaths = new Set(screen.flatMap((t) => Object.keys(t.files)));
        const confirmPaths = new Set(confirm.flatMap((t) => Object.keys(t.files)));
        for (const p of screenPaths) {
            assert.equal(confirmPaths.has(p), false, `shared fixture path ${p} violates disjoint split`);
        }

        for (const task of [...quickEdits, ...screenEdits, ...confirmEdits]) {
            const orig = task.files[task.targetPath];
            assert.ok(typeof orig === "string" && orig.length > 0);
            assert.notEqual(orig, task.expectedTargetContent);
            const selfVerdict = gradeEditOutput({
                original: orig,
                expected: task.expectedTargetContent,
                actual: task.expectedTargetContent,
                eol: task.eol,
                untouchedPrefixLines: task.untouchedPrefixLines,
                untouchedSuffixLines: task.untouchedSuffixLines,
            });
            assert.equal(selfVerdict.oracleMatch, true, `self-oracle check failed on ${task.id}`);
            assert.equal(selfVerdict.exactBytes, true);
        }
    });

    test("{§editlab} arm resolver, Latin-square interleaver, Wilson intervals, and Pareto decision rule", () => {
        assert.equal(SCREENING_ARMS.length, 8);
        assert.deepEqual(
            resolveArms("A0, a4, A5-no-4tuple-turn0").map((a) => a.shortId),
            ["A0", "A4", "A5"],
        );
        assert.throws(() => resolveArms("A99"), /unknown editlab arm/);

        const fourTasks = [{ id: "t0" }, { id: "t1" }, { id: "t2" }, { id: "t3" }];
        const fourArms = SCREENING_ARMS.slice(0, 4);
        const plan = buildInterleavedPlan(fourTasks, fourArms);
        assert.equal(plan.length, 16);
        // First slot of each block rotates through all 4 arms
        assert.deepEqual(
            [0, 4, 8, 12].map((idx) => plan[idx]!.arm.shortId),
            ["A0", "A1", "A2", "A3"],
        );

        const w = wilsonInterval(45, 60);
        assert.equal(w.rate, 0.75);
        assert.ok(w.low > 0.62 && w.low < 0.64);
        assert.ok(w.high > 0.84 && w.high < 0.85);
        assert.equal(expectedTeachingCost(112, 0.25, 946), 112 + 0.25 * 946);

        // Synthetic decision-rule test across A0 (control), A4 (lean high-pass), A2 (degraded quality)
        const testArms = resolveArms("A0,A2,A4");
        const records: EditlabTrialRecord[] = [];
        for (let i = 0; i < 40; i += 1) {
            for (const arm of testArms) {
                const pass = arm.shortId === "A2" ? i < 15 : i < 38;
                records.push({
                    key: `e${i}::${arm.id}`,
                    stage: "screen",
                    taskId: `e${i}`,
                    kind: "edit",
                    family: "F1-single-line",
                    phrasing: "P1-by-line-number",
                    lineCount: 200,
                    eol: "\n",
                    charset: "ascii",
                    armId: arm.id,
                    model: "test",
                    finalStatus: 200,
                    hitMaxTurns: false,
                    turns: 2,
                    durationMs: 1000,
                    inputTokens: 1000,
                    outputTokens: 100,
                    cacheReadTokens: 800,
                    providerRequests: 2,
                    rejectedEmissions: 0,
                    pulledEditJson: arm.shortId === "A2",
                    observedTurn0Weight: arm.turn0Weight,
                    observedEditJsonWeight: arm.editJsonWeight,
                    editTotalCalls: 1,
                    editLandedCalls: pass ? 1 : 0,
                    editRefusedCalls: 0,
                    rereadAfterEdit: false,
                    siblingMutations: 0,
                    executorEscapes: 0,
                    advisories: 0,
                    strikeStreak: 0,
                    oracleMatch: pass,
                    exactBytes: pass,
                    primaryPass: pass,
                    silentCorruption: !pass,
                    collateralPass: false,
                    failureReason: pass ? null : "content_mismatch",
                    sessionDir: "/tmp/x",
                });
            }
        }
        const summary = summarizeEditlabResults("screen", testArms, records);
        const a2Comp = summary.comparisons.find((c) => c.armId === "A2-progressive-pointer")!;
        assert.equal(a2Comp.eliminatedStage1, true, "significantly degraded A2 is eliminated");
        assert.equal(summary.recommendedWinner, "A4-paired-terse", "lower-cost non-inferior A4 wins over A0");
    });
});
