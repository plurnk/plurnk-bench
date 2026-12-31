import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, closeSync, openSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { deriveOutcome, joinRecord, readJob, readTrial, readTrialDir, type PlurnkDoc, type RewardJson } from "./ingest.ts";
import { execFileSync } from "node:child_process";
import { readDigest } from "./digest.ts";
import type { BenchRecord } from "./record.ts";
import { assertCleanSources, sourceProvenance } from "./source-provenance.ts";

// ─── ingest.test.ts ───
{
const doc = (overrides: Partial<PlurnkDoc> = {}): PlurnkDoc => ({
    schemaVersion: 6,
    workspace: { id: 1, name: "s" },
    session: { id: 9, name: "root" },
    finalStatus: 200,
    problem: null,
    timedOut: false,
    loopId: 7,
    turnCount: 9,
    wallMs: 4200,
    usage: {
        accounting: {
            requests: [{
                provider: "provider:fixture",
                model: "fixture/model",
                outcome: "response",
                usage: { inputTokens: 800, outputTokens: 200, totalTokens: 1000 },
                cost: { kind: "unknown", reason: "fixture has no charge" },
            }],
            usage: { inputTokens: 800, outputTokens: 200, totalTokens: 1000 },
            costUsd: null,
        },
        curationWeight: 600,
        curationBudget: 24_000,
        contextTokens: 700,
        contextCapacity: 32_768,
        meta: { provider: "fixture" },
    },
    ...overrides,
});

const reward = (r: number, extra: Partial<RewardJson> = {}): RewardJson => ({ reward: r, partial: r, ...extra });

// The oracle is ground truth for PASS — reward===1 wins over any loop ending.
test("{§verdicts} reward 1 is pass even when the loop was cancelled (499)", () => {
    assert.equal(deriveOutcome(doc({ finalStatus: 499 }), reward(1)), "pass");
});

test("{§verdicts} non-pass is classified by the loop's failure mode", () => {
    assert.equal(deriveOutcome({
        schemaVersion: 6,
        problem: {
            type: "https://problems.plurnk.xyz/client/rpc/error",
            title: "Error",
            status: 502,
            detail: "x",
        },
    }, null), "error");
    assert.equal(deriveOutcome(doc({ timedOut: true }), reward(0)), "timeout");
    assert.equal(deriveOutcome(doc({ finalStatus: 499 }), reward(0)), "cancelled");
    assert.equal(deriveOutcome(doc(), null), "error");          // oracle never graded, no pass
    assert.equal(deriveOutcome(doc(), reward(0)), "fail");       // graded, not solved
});

for (const oracle of [null, 0, 1]) {
    test(`{§digest-boundary} external cancellation remains distinct with oracle ${oracle}`, (t) => {
        const dir = mkdtempSync(join(tmpdir(), "bench-cancelled-"));
        t.after(() => rmSync(dir, { recursive: true, force: true }));
        mkdirSync(join(dir, "agent"));
        mkdirSync(join(dir, "verifier"));
        writeFileSync(join(dir, "agent", "plurnk.json"), JSON.stringify(doc()));
        writeFileSync(join(dir, "result.json"), JSON.stringify({ trial_name: "cancelled", task_name: "fixture",
            exception_info: { exception_type: "AgentCancelledError", exception_message: "operator stopped" } }));
        if (oracle !== null) writeFileSync(join(dir, "verifier", "reward.json"), JSON.stringify({ reward: oracle }));
        const record = readTrialDir(dir, { harness: "swebench" });
        assert.equal(record?.status, 499);
        assert.equal(record?.outcome, oracle === 1 ? "pass" : "cancelled");
        assert.equal(record?.reward, oracle ?? undefined);
        assert.equal(record?.problem?.upstreamType, "AgentCancelledError");
    });
}

test("{§verdicts} joinRecord maps loop side from the plurnk doc, oracle side from reward", () => {
    const record = joinRecord({
        harness: "deepswe", taskId: "abs-module-cache-flags", model: "gemma",
        doc: doc(), reward: reward(1, { partial: 0.83 }), dbPath: "/jobs/t1/agent/plurnk.db",
    });
    assert.equal(record.status, 200);            // finalStatus (loop verdict)
    assert.equal(record.outcome, "pass");        // oracle verdict
    assert.equal(record.reward, 1);
    assert.equal(record.testPassFraction, 0.83);
    assert.equal(record.turns, 9);
    assert.equal(record.durationMs, 4200);
    assert.deepEqual(record.usage, {
        accounting: {
            requests: [{
                provider: "provider:fixture",
                model: "fixture/model",
                outcome: "response",
                usage: { inputTokens: 800, outputTokens: 200, totalTokens: 1000 },
                cost: { kind: "unknown", reason: "fixture has no charge" },
            }],
            usage: { inputTokens: 800, outputTokens: 200, totalTokens: 1000 },
            costUsd: null,
        },
        curationWeight: 600,
        curationBudget: 24_000,
        contextTokens: 700,
        contextCapacity: 32_768,
        meta: { provider: "fixture" },
    });
    assert.deepEqual(record.run, { workspaceId: 1, sessionId: 9, loopId: 7, dbPath: "/jobs/t1/agent/plurnk.db" });
});

test("{§digest-boundary} joinRecord rejects superseded client JSON instead of guessing its fields", () => {
    assert.throws(
        () => joinRecord({
            harness: "deepswe",
            taskId: "t",
            model: "m",
            doc: { ...doc(), schemaVersion: 1 as 6 },
            reward: null,
            dbPath: "/jobs/t/agent/plurnk.db",
        }),
        /unsupported plurnk client JSON schema 1; expected 6/,
    );
});

test("{§digest-boundary} joinRecord rejects malformed monetary evidence instead of treating it as unknown", () => {
    assert.throws(
        () => joinRecord({
            harness: "deepswe",
            taskId: "t",
            model: "m",
            doc: doc({
                usage: {
                    ...doc().usage!,
                    accounting: {
                        ...doc().usage!.accounting!,
                        costUsd: undefined as unknown as null,
                    },
                },
            }),
            reward: null,
            dbPath: "/jobs/t/agent/plurnk.db",
        }),
        /usage\.accounting\.costUsd must be a canonical non-negative decimal string or null/,
    );
});

test("{§digest-boundary} joinRecord rejects a terminal status without its matching Problem", () => {
    assert.throws(
        () => joinRecord({
            harness: "deepswe",
            taskId: "t",
            model: "m",
            doc: doc({ finalStatus: 500 }),
            reward: null,
            dbPath: "/jobs/t/agent/plurnk.db",
        }),
        /invalid operation result/,
    );
});

// Turn count comes from the doc's own turns[] array — honest even when turnCount lies (0)
// on abnormal termination — not a raw-DB read (SqlRite owns the DB post-refactor).
test("{§verdicts} readTrial takes the turn count from the doc's turns[] array, not a DB query", () => {
    const trialDir = mkdtempSync(join(tmpdir(), "bench-turns-"));
    try {
        mkdirSync(join(trialDir, "agent"), { recursive: true });
        // turnCount lies (0) though 9 turns really ran; the turns[] array is the honest count.
        writeFileSync(join(trialDir, "agent", "plurnk.json"), JSON.stringify({
            schemaVersion: 6,
            finalStatus: 500,
            problem: {
                type: "https://problems.plurnk.xyz/daemon/drain/loop-threw",
                title: "Loop threw",
                status: 500,
                detail: "The loop failed.",
            },
            turnCount: 0,
            turns: Array.from({ length: 9 }, (_, i) => ({ sequence: i + 1 })),
        }));
        assert.equal(readTrial(trialDir, { harness: "deepswe", taskId: "t", model: "m" }).turns, 9);
    } finally {
        rmSync(trialDir, { recursive: true, force: true });
    }
});

// Harbor's verifier writes reward.txt (Enterprise-Bench's judge); the oracle joins from it
// when no reward.json exists, binary at one.
test("{§enterprise} readTrial joins Harbor's reward.txt as the binary oracle", () => {
    const trialDir = mkdtempSync(join(tmpdir(), "bench-reward-text-"));
    try {
        mkdirSync(join(trialDir, "agent"), { recursive: true });
        mkdirSync(join(trialDir, "verifier"), { recursive: true });
        writeFileSync(join(trialDir, "agent", "plurnk.json"), JSON.stringify(doc()));
        writeFileSync(join(trialDir, "verifier", "reward.txt"), "1.0");
        const passed = readTrial(trialDir, { harness: "enterprise", taskId: "eng-l1-a", model: "m" });
        assert.equal(passed.reward, 1);
        assert.equal(passed.outcome, "pass");
        writeFileSync(join(trialDir, "verifier", "reward.txt"), "0");
        assert.equal(readTrial(trialDir, { harness: "enterprise", taskId: "eng-l1-a", model: "m" }).reward, 0);
        writeFileSync(join(trialDir, "verifier", "reward.txt"), "not a score");
        assert.equal(readTrial(trialDir, { harness: "enterprise", taskId: "eng-l1-a", model: "m" }).reward, undefined);
    } finally {
        rmSync(trialDir, { recursive: true, force: true });
    }
});

// Failure-mode telemetry: a pass-to-pass regression means the patch broke the build.
test("{§verdicts} joinRecord flags p2pRegressed when a base pass-to-pass test fails", () => {
    const broke = joinRecord({
        harness: "deepswe", taskId: "t", model: "m", dbPath: "/x/plurnk.db",
        doc: doc({ finalStatus: 200 }), reward: reward(0, { p2p_total: 3, p2p_passed: 0 }),
    });
    assert.equal(broke.p2pRegressed, true);
    const clean = joinRecord({
        harness: "deepswe", taskId: "t", model: "m", dbPath: "/x/plurnk.db",
        doc: doc({ finalStatus: 200 }), reward: reward(0, { p2p_total: 3, p2p_passed: 3 }),
    });
    assert.equal(clean.p2pRegressed, false, "a counted, fully passing p2p suite is an explicit false");
    const uncounted = joinRecord({
        harness: "deepswe", taskId: "t", model: "m", dbPath: "/x/plurnk.db",
        doc: doc({ finalStatus: 200 }), reward: reward(0, {}),
    });
    assert.equal(uncounted.p2pRegressed, undefined, "an uncounted suite leaves the field absent");
});

// readTrial reads the graded patch: patchLines (size) + filesModified (real source edits).
// A junk dump (new .txt files) is non-empty but modifies 0 existing files → still no-attempt.
test("{§verdicts} readTrial records patchLines + filesModified, distinguishing junk dumps from real edits", () => {
    const trialDir = mkdtempSync(join(tmpdir(), "bench-patch-"));
    const read = () => readTrial(trialDir, { harness: "deepswe", taskId: "t", model: "m" });
    const patch = join(trialDir, "artifacts", "model.patch");
    try {
        mkdirSync(join(trialDir, "agent"), { recursive: true });
        mkdirSync(join(trialDir, "artifacts"), { recursive: true });
        writeFileSync(join(trialDir, "agent", "plurnk.json"), JSON.stringify({ schemaVersion: 6, finalStatus: 200, workspace: { id: 1 }, sessionId: 4, loopId: 2, turnCount: 3 }));

        writeFileSync(patch, "");                                                    // empty → no-attempt
        assert.deepEqual([read().patchLines, read().filesModified], [0, 0]);

        writeFileSync(patch, "diff --git a/dir_tree.txt b/dir_tree.txt\nnew file mode 100644\n+junk\n");
        assert.deepEqual([read().patchLines, read().filesModified], [3, 0]);          // junk dump → 0 modified

        writeFileSync(patch, "diff --git a/src/x.go b/src/x.go\nindex 1..2 100644\n-old\n+new\n");
        assert.deepEqual([read().patchLines, read().filesModified], [4, 1]);          // real source edit

        writeFileSync(patch, [
            "diff --git a/abs b/abs",
            "new file mode 100755",
            "index 0000000..1234567",
            "GIT binary patch",
            "literal 1000000",
            "encoded-payload",
            "",
            "diff --git a/src/x.go b/src/x.go",
            "index 1..2 100644",
            "-old",
            "+new",
            "",
        ].join("\n"));
        assert.deepEqual([read().patchLines, read().filesModified], [8, 1]);          // binary payload does not inflate text size
    } finally {
        rmSync(trialDir, { recursive: true, force: true });
    }
});

// A crashed loop emits an error doc with no workspace/session identity, but the driver still copied
// the daemon DB. Bench does NOT read that DB (digest owns DB→forensics) — it carries
// the dbPath alone as the digest handle so the whole DB stays renderable.
test("{§digest-boundary} readTrial carries a dbPath-only digest handle when the doc dropped the coordinate", () => {
    const trialDir = mkdtempSync(join(tmpdir(), "bench-trial-"));
    try {
        mkdirSync(join(trialDir, "agent"), { recursive: true });
        writeFileSync(join(trialDir, "agent", "plurnk.json"), JSON.stringify({
            schemaVersion: 6,
            problem: {
                type: "https://problems.plurnk.xyz/client/runtime/error",
                title: "Error",
                status: 500,
                detail: "undefined.length",
            },
        }));
        const dbPath = join(trialDir, "agent", "plurnk.db");
        writeFileSync(dbPath, "");   // the copied DB exists; bench never opens it
        const record = readTrial(trialDir, { harness: "deepswe", taskId: "t", model: "m" });
        assert.equal(record.outcome, "error");
        assert.deepEqual(record.run, { dbPath });   // pointer only — no coordinate reconstructed
    } finally {
        rmSync(trialDir, { recursive: true, force: true });
    }
});

// No DB copied (daemon never started) → no handle, honestly absent.
test("{§digest-boundary} readTrial leaves no handle when no DB was copied", () => {
    const trialDir = mkdtempSync(join(tmpdir(), "bench-nodb-"));
    try {
        mkdirSync(join(trialDir, "agent"), { recursive: true });
        writeFileSync(join(trialDir, "agent", "plurnk.json"), "");
        const record = readTrial(trialDir, { harness: "deepswe", taskId: "t", model: "m" });
        assert.equal(record.run, undefined);
    } finally {
        rmSync(trialDir, { recursive: true, force: true });
    }
});

// readJob walks a real Pier `jobs/<job>/` tree: provenance from each trial's
// result.json, the artifact join from agent/+verifier/, deterministic dir order.
test("{§digest-boundary} readJob walks a job tree → one record per trial, provenance from result.json", () => {
    const root = mkdtempSync(join(tmpdir(), "bench-job-"));
    try {
        // A passing trial: full loop doc + reward 1.
        const pass = join(root, "foo__aaa");
        mkdirSync(join(pass, "agent"), { recursive: true });
        mkdirSync(join(pass, "verifier"), { recursive: true });
        writeFileSync(join(pass, "result.json"), JSON.stringify({
            trial_name: "foo__aaa", task_name: "datacurve/foo",
            config: { agent: { model_name: "plurnk/turboderp" } },
            started_at: "2026-06-30T01:00:00Z", finished_at: "2026-06-30T01:05:00Z",
        }));
        writeFileSync(join(pass, "agent", "plurnk.json"), JSON.stringify({
            schemaVersion: 6, workspace: { id: 1, name: "s" }, finalStatus: 200,
            sessionId: 9, loopId: 7, turnCount: 3, wallMs: 1000, usage: null,
        }));
        writeFileSync(join(pass, "verifier", "reward.json"), JSON.stringify({ reward: 1, partial: 1 }));

        // A Pier-cancelled trial: empty loop doc, no reward, exception in result.json.
        const killed = join(root, "bar__bbb");
        mkdirSync(join(killed, "agent"), { recursive: true });
        writeFileSync(join(killed, "result.json"), JSON.stringify({
            trial_name: "bar__bbb", task_name: "datacurve/bar",
            config: { agent: { model_name: "plurnk/turboderp" } },
            exception_info: { exception_type: "AgentTimeoutError", exception_message: "1800s" },
            started_at: "2026-06-30T02:00:00Z", finished_at: "2026-06-30T02:30:00Z",
        }));
        writeFileSync(join(killed, "agent", "plurnk.json"), "");   // killed before the client wrote

        // Non-trial noise: the job-level result.json (no trial_name) + a stray file.
        writeFileSync(join(root, "result.json"), JSON.stringify({ n_total_trials: 2 }));
        writeFileSync(join(root, "job.log"), "noise");

        const records = readJob(root, { harness: "deepswe" });
        assert.equal(records.length, 2);

        // Deterministic dir-name order: bar__bbb before foo__aaa.
        const [bar, foo] = records;
        assert.equal(bar.taskId, "datacurve/bar");
        assert.equal(bar.model, "plurnk/turboderp");
        assert.equal(bar.outcome, "timeout");                       // AgentTimeoutError reclassified
        assert.equal(bar.status, 504);
        assert.equal(bar.problem?.detail, "AgentTimeoutError: 1800s");
        assert.equal(bar.problem?.type, "https://problems.plurnk.xyz/bench/pier/agent-timeout-error");
        assert.equal(bar.problem?.upstreamType, "AgentTimeoutError");
        assert.equal(bar.startedAt, "2026-06-30T02:00:00Z");
        assert.equal(bar.run, undefined);                           // empty doc → no digest handle

        assert.equal(foo.taskId, "datacurve/foo");
        assert.equal(foo.outcome, "pass");
        assert.deepEqual(foo.run, { workspaceId: 1, sessionId: 9, loopId: 7, dbPath: join(pass, "agent", "plurnk.db") });
        assert.equal(foo.finishedAt, "2026-06-30T01:05:00Z");
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("{§verdicts} a client Problem doc yields an error record with no run handle", () => {
    const record = joinRecord({
        harness: "deepswe", taskId: "t", model: "gemma",
        doc: {
            schemaVersion: 6,
            problem: {
                type: "https://problems.plurnk.xyz/client/connection/refused",
                title: "Refused",
                status: 503,
                detail: "refused",
                retryable: true,
            },
        },
        reward: null, dbPath: "/jobs/t/agent/plurnk.db",
    });
    assert.equal(record.outcome, "error");
    assert.equal(record.status, 503);
    assert.equal(record.problem?.type, "https://problems.plurnk.xyz/client/connection/refused");
    assert.equal(record.run, undefined);         // no workspace/session identity -> no scoped digest handle
});

test("{§digest-boundary} legacy client error documents are rejected instead of translated", () => {
    assert.throws(
        () => joinRecord({
            harness: "deepswe",
            taskId: "t",
            model: "gemma",
            doc: {
                schemaVersion: 6,
                error: {
                    type: "https://problems.plurnk.xyz/client/connection/refused",
                    title: "Refused",
                    status: 503,
                    detail: "refused",
                },
            } as unknown as PlurnkDoc,
            reward: null,
            dbPath: "/jobs/t/agent/plurnk.db",
        }),
        /legacy plurnk client error field/,
    );
});

test("{§digest-boundary} {§verdicts} terminal-missing stream cutoff ignores intermediate ACP usage_update and reclassifies Pier timeout (#147)", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "bench-cutoff-timeout-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, "agent"), { recursive: true });
    mkdirSync(join(dir, "verifier"), { recursive: true });
    writeFileSync(join(dir, "agent", "plurnk.db"), "");
    writeFileSync(join(dir, "verifier", "reward.txt"), "0.0\n");
    writeFileSync(join(dir, "result.json"), JSON.stringify({
        trial_name: "train-fasttext__ozrnxn6",
        task_name: "terminal-bench/train-fasttext",
        config: { agent: { model_name: "deepseek-ai/DeepSeek-V4.1-Flash" } },
        exception_info: {
            exception_type: "AgentTimeoutError",
            exception_message: "Agent execution timed out after 3600.0 seconds",
        },
        started_at: "2026-12-31T09:11:44.914595Z",
        finished_at: "2026-12-31T10:14:13.693042Z",
    }));
    writeFileSync(join(dir, "agent", "plurnk.json"), JSON.stringify({
        schemaVersion: 6,
        sessionId: "1#session1",
        loopId: 1,
        stopReason: "error",
        state: "idle",
        finalStatus: 502,
        timedOut: false,
        turnCount: 37,
        wallMs: 3694228,
        workspace: { id: 1, name: "/" },
        session: { id: 1, name: "session1" },
        turns: Array.from({ length: 36 }, (_, idx) => ({ turnId: idx + 1, ops: [] })),
        usage: {
            used: 39891,
            size: 681574,
            totalTokens: 821493,
            inputTokens: 799673,
            outputTokens: 21820,
            thoughtTokens: 11066,
            cachedReadTokens: 752128,
            cachedWriteTokens: 0,
            meta: { plurnk: { budget: { curationWeight: 33801, curationBudget: 675561, contextTokens: 39891, contextCapacity: 681574 } } },
        },
        problem: {
            type: "https://problems.plurnk.xyz/client/transport/terminal-missing",
            title: "Incomplete stream",
            status: 502,
            detail: "The ACP stream closed before the turn reached an idle state.",
        },
    }));
    const record = readTrialDir(dir, { harness: "hlb-lite" });
    assert.ok(record !== null);
    assert.equal(record.outcome, "timeout");
    assert.equal(record.status, 504);
    assert.equal(record.reward, 0);
    assert.equal(record.turns, 36);
    assert.equal(record.usage, undefined);
    assert.deepEqual(record.run, {
        workspaceId: 1,
        sessionId: 1,
        loopId: 1,
        dbPath: join(dir, "agent", "plurnk.db"),
    });
});
}

// ─── digest.test.ts ───
{
test("{§digest-boundary} reporting retains summaries without retaining raw model responses", (t) => {
    const root = mkdtempSync(join(tmpdir(), "bench-digest-reader-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const path = join(root, "digest.json");
    const facts = {
        workspaces: [{ accounting: { costUsd: "0.123", requests: [], usage: null } }],
        sessions: [{ id: 1, name: "日本語" }], loops: [], turns: [{ producer: "model" }],
        provider_requests: [], log_entries: [],
    };
    writeFileSync(path, JSON.stringify({ ...facts, model_calls: [{ response: "opaque" }], turn_attempts: [
        { accepted: false, parse_errors: [{ message: "not admitted" }], response: { assistantRaw: "retained on disk" } },
    ] }));
    assert.deepEqual(readDigest(path), { ...facts, turn_attempts: [{ accepted: false, parse_errors: [{ message: "not admitted" }] }] });
    writeFileSync(path, '{"workspaces":[],"turn_attempts":[]}');
    assert.deepEqual(readDigest(path), { workspaces: [], turn_attempts: [] });
    writeFileSync(path, '{"turns":[');
    assert.throws(() => readDigest(path), /Parser ended in mid-parsing \(state: VALUE\)/);
});

test("{§digest-boundary} a report larger than the reader heap is inspected incrementally", (t) => {
    const root = mkdtempSync(join(tmpdir(), "bench-digest-large-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const path = join(root, "digest.json");
    const descriptor = openSync(path, "w");
    try {
        writeSync(descriptor, '{"turns":[{"producer":"model"}],"model_calls":[');
        const row = JSON.stringify({ response: { reasoning: "😀".repeat(512 * 1024) } });
        for (let index = 0; index < 32; index++) writeSync(descriptor, `${index === 0 ? "" : ","}${row}`);
        writeSync(descriptor, '],"turn_attempts":[{"accepted":true,"response":');
        writeSync(descriptor, row);
        writeSync(descriptor, '}],"workspaces":[]}');
    } finally { closeSync(descriptor); }
    const stdout = execFileSync(process.execPath, ["--max-old-space-size=64", "--input-type=module", "--eval", `
        import { readDigest } from ${JSON.stringify(new URL("./digest.ts", import.meta.url).href)};
        console.log(JSON.stringify(readDigest(${JSON.stringify(path)})));
    `], { encoding: "utf8", timeout: 20000 });
    assert.deepEqual(JSON.parse(stdout), { turns: [{ producer: "model" }], turn_attempts: [{ accepted: true }], workspaces: [] });
});
}

// ─── record.test.ts ───
{
const sample = (overrides: Partial<BenchRecord> = {}): BenchRecord => ({
    harness: "deepswe",
    taskId: "ts-go-001",
    model: "gemma",
    startedAt: "2026-06-21T00:00:00.000Z",
    finishedAt: "2026-06-21T00:05:00.000Z",
    durationMs: 300000,
    status: 200,
    outcome: "pass",
    reward: 1,
    testPassFraction: 1,
    turns: 12,
    run: { workspaceId: 1, sessionId: 2, loopId: 3, dbPath: "/tmp/plurnk-task.db" },
    ...overrides,
});

// The record's documented contract: it serializes 1:1 to a store row / JSONL line.
test("{§digest-boundary} BenchRecord round-trips through JSON without loss", () => {
    const record = sample();
    const restored = JSON.parse(JSON.stringify(record)) as BenchRecord;
    assert.deepEqual(restored, record);
});

// Loop verdict and oracle verdict are independent columns: a clean 200 loop can
// still fail the benchmark oracle. The record must be able to express that.
test("{§verdicts} status (loop verdict) is independent of outcome (oracle verdict)", () => {
    const record = sample({ status: 200, outcome: "fail", reward: 0, testPassFraction: 0.4 });
    assert.equal(record.status, 200);
    assert.equal(record.outcome, "fail");
    assert.equal(record.reward, 0);
});

// The forensic handle survives serialization - a skeptic reads its scope off a
// stored record and runs `digest <dbPath>` to reconstruct the exact run.
test("{§digest-boundary} digest drill-down handle is preserved", () => {
    const restored = JSON.parse(JSON.stringify(sample())) as BenchRecord;
    assert.deepEqual(restored.run, { workspaceId: 1, sessionId: 2, loopId: 3, dbPath: "/tmp/plurnk-task.db" });
});
}

// ─── source-provenance.test.ts ───
{
test("{§benchlet-diagnostic} (#21) untracked paths that touch no tracked directory are inert and recorded; tracked changes and untracked files inside tracked directories are dirt", () => {
    const root = mkdtempSync(resolve(tmpdir(), "plurnk-benchlet-untracked-"));
    // The host may install commit hooks globally; a fixture repository must not run them.
    const git = (...args: string[]): string => execFileSync("git", ["-C", root, "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8" });
    try {
        git("init", "-q");
        git("config", "user.email", "bench@test");
        git("config", "user.name", "bench");
        mkdirSync(resolve(root, "pkg"));
        writeFileSync(resolve(root, "pkg", "a.txt"), "a\n");
        git("add", "pkg/a.txt");
        git("commit", "-q", "-m", "base");
        assert.deepEqual({ clean: sourceProvenance(root).clean, untracked: sourceProvenance(root).untracked }, { clean: true, untracked: [] });

        writeFileSync(resolve(root, "shot.png"), "png");
        mkdirSync(resolve(root, ".tool"));
        writeFileSync(resolve(root, ".tool", "state.json"), "{}");
        const inert = sourceProvenance(root);
        assert.equal(inert.clean, true, "a root file and a directory with no tracked content cannot reach the build");
        assert.deepEqual(inert.untracked.toSorted(), [".tool/", "shot.png"]);

        writeFileSync(resolve(root, "pkg", "b.txt"), "b\n");
        assert.equal(sourceProvenance(root).clean, false, "an untracked file inside a tracked directory is dirt");
        rmSync(resolve(root, "pkg", "b.txt"));

        writeFileSync(resolve(root, "pkg", "a.txt"), "changed\n");
        assert.equal(sourceProvenance(root).clean, false, "a tracked modification is dirt");
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("{§benchlet-diagnostic} a dirty source is refused by name before a run; clean sources are returned for provenance", () => {
    const root = mkdtempSync(resolve(tmpdir(), "plurnk-bench-sources-"));
    const git = (...args: string[]): string => execFileSync("git", ["-C", root, "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8" });
    try {
        git("init", "-q");
        git("config", "user.email", "bench@test");
        git("config", "user.name", "bench");
        writeFileSync(resolve(root, "plurnk.md"), "taught\n");
        git("add", "plurnk.md");
        git("commit", "-q", "-m", "base");
        assert.equal(assertCleanSources({ service: root }).service!.head, git("rev-parse", "HEAD").trim());

        writeFileSync(resolve(root, "plurnk.md"), "uncommitted teaching\n");
        assert.throws(() => assertCleanSources({ service: root }), { message: "service source is dirty; commit the exact source before a diagnostic run" });
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
}
