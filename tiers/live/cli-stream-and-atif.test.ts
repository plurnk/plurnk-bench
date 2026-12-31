// {§tier-corpus} {§cli-invocation} {§cli-output-channels} {§atif-trajectory-export} {§share-packet-names} {§digest-evidence-reader}
// Real-daemon (`plurnk-service start`) headless CLI `-p` + `--output-format stream-json` NDJSON streaming
// and Harbor `ATIF-v1.7` trajectory export (`agent.tool_definitions`, `bare` subagent `FinalMetrics` rollup,
// settled `ObservationResult.extra.proposal` metadata, and best-effort `--share` export on timeout failure).

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRecord } from "@plurnk/plurnk-contracts";
import {
    assertZeroDigestFriction,
    initializeGitRepo,
    liveTest as test,
    runPlurnkCli,
    startServiceDaemon,
} from "../driver.ts";

interface AtifObservationResult {
    readonly source_call_id?: string;
    readonly content?: string;
    readonly subagent_trajectory_ref?: unknown;
    readonly extra?: {
        readonly proposal?: {
            readonly decision?: string;
            readonly resolver?: string;
            readonly decided_at?: string;
            readonly body_overridden?: boolean;
        };
    };
}

interface AtifTrajectoryDoc {
    readonly schema_version: string;
    readonly agent?: {
        readonly name?: string;
        readonly tool_definitions?: ReadonlyArray<{
            readonly type: string;
            readonly function?: { readonly name?: string };
        }>;
    };
    readonly steps: ReadonlyArray<{
        readonly step_id: number;
        readonly source: string;
        readonly observation?: {
            readonly results?: readonly AtifObservationResult[];
        };
    }>;
    readonly subagent_trajectories?: ReadonlyArray<{
        readonly trajectory_id: string;
        readonly steps: readonly unknown[];
        readonly final_metrics?: {
            readonly total_prompt_tokens?: number;
            readonly total_completion_tokens?: number;
        };
    }>;
    readonly final_metrics?: {
        readonly total_steps: number;
        readonly total_prompt_tokens?: number;
        readonly total_completion_tokens?: number;
        readonly extra?: {
            readonly own_prompt_tokens?: number;
            readonly subagent_prompt_tokens?: number;
            readonly own_completion_tokens?: number;
            readonly subagent_completion_tokens?: number;
        };
    };
    readonly extra?: {
        readonly partial?: boolean;
    };
}

test("{§tier-corpus} {§cli-invocation} {§cli-output-channels} {§atif-trajectory-export} {§share-packet-names} {§digest-evidence-reader} live: headless CLI -p stream-json exports ATIF-v1.7 tool_definitions, subagent FinalMetrics, proposal metadata, and best-effort --share on timeout", {
    requires: ["checkout:client"],
}, async (t) => {
    const scratch = await mkdtemp(join(tmpdir(), "plurnk-cli-atif-tier-"));
    t.after(() => rm(scratch, { recursive: true, force: true }));

    const socketPath = join(scratch, "plurnk.sock");
    const projectRoot = join(scratch, "project");
    await mkdir(projectRoot, { recursive: true });
    await writeFile(join(projectRoot, "seed.txt"), "SEED_TOKEN=42\n");
    initializeGitRepo(projectRoot, "seed project");

    const daemon = await startServiceDaemon({
        label: "live-cli-stream-and-atif",
        socketPath,
        env: {
            PLURNK_SERVICE_PROPOSALS: "review",
            PLURNK_SERVICE_EFFECT_HOST: "review",
        },
    });
    t.after(async () => {
        await daemon.stopAndFinalize();
    });

    const workspaceName = `cli-atif-${crypto.randomUUID().slice(0, 8)}`;
    const atifSuccessPath = join(scratch, "success-trajectory.json");
    const cliEnv = {
        PLURNK_SOCKET: socketPath,
        PLURNK_CLIENT_ACCEPT_EDIT: "1",
        PLURNK_CLIENT_ACCEPT_BARE: "1",
        PLURNK_CLIENT_ACCEPT_READ: "1",
    };

    // 1. Headless `-p` + `--output-format stream-json` + `PLURNK_CLIENT_ACCEPT_*=1` + `--share`:
    //    - `plurnk.edit` gates as a `202` proposal, auto-accepted via `PLURNK_CLIENT_ACCEPT_EDIT=1`
    //      (emitting `permission_request` + `gate_resolved` frames and writing `proposal_decisions`)
    //    - `plurnk.bare` runs one sub-inference call (populating `subagent_trajectories` and recursive `FinalMetrics`)
    const streamRes = await runPlurnkCli(
        [
            "--workspace",
            workspaceName,
            "--session",
            "main",
            "--project-root",
            projectRoot,
            "--no-yolo",
            "--auto",
            "--output-format",
            "stream-json",
            "--share",
            atifSuccessPath,
            "-p",
            "1) Create a new file `stamped.txt` containing `STAMP_OK_42` using `plurnk.edit`.\n"
                + "2) Call `plurnk.bare` once with prompt `Reply with the single word SUB_OK_42`.\n"
                + "3) Reply confirming both `STAMP_OK_42` and `SUB_OK_42`.",
        ],
        { cwd: projectRoot, env: cliEnv, timeoutMs: 180_000 },
    );
    assert.equal(streamRes.status, 0, `stream-json CLI failed (rc=${streamRes.status}): ${streamRes.stderr}`);
    assert.equal((await readFile(join(projectRoot, "stamped.txt"), "utf8")).trim(), "STAMP_OK_42");

    const ndjsonLines = streamRes.stdout
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.ok(ndjsonLines.length >= 6, `expected live NDJSON frames + summary, got ${ndjsonLines.length}`);
    assert.ok(
        ndjsonLines.some((frame) => frame.sessionUpdate === "session_bound"),
        "stream-json emitted session_bound frame",
    );
    assert.ok(
        ndjsonLines.some((frame) => frame.sessionUpdate === "state_update"),
        "stream-json emitted state_update frame",
    );
    assert.ok(
        ndjsonLines.some((frame) => frame.sessionUpdate === "permission_request"),
        "stream-json emitted permission_request frame",
    );
    assert.ok(
        ndjsonLines.some((frame) => frame.sessionUpdate === "gate_resolved"),
        "stream-json emitted gate_resolved frame",
    );
    assert.ok(
        ndjsonLines.some((frame) => frame.sessionUpdate === "tool_call_update"),
        "stream-json emitted tool_call_update frame",
    );
    const summaryFrame = ndjsonLines.at(-1)!;
    assert.equal(summaryFrame.schemaVersion, 6, "final stream-json frame is schemaVersion 6 summary document");
    assert.equal(summaryFrame.finalStatus, 200);
    assert.equal(summaryFrame.problem, null);

    // Verify exported ATIF-v1.7 trajectory (`tool_definitions`, subagent `FinalMetrics`, `proposal` metadata).
    assert.equal(existsSync(atifSuccessPath), true, "CLI --share exported success-trajectory.json");
    const atif = JSON.parse(await readFile(atifSuccessPath, "utf8")) as AtifTrajectoryDoc;
    assert.equal(atif.schema_version, "ATIF-v1.7");
    assert.equal(atif.extra?.partial, false);
    assert.equal(atif.final_metrics?.total_steps, atif.steps.length);

    const toolNames = (atif.agent?.tool_definitions ?? []).map((td) => td.function?.name ?? "");
    assert.ok(toolNames.includes("plurnk.edit"), `ATIF tool_definitions includes plurnk.edit: ${JSON.stringify(toolNames)}`);
    assert.ok(toolNames.includes("plurnk.bare"), `ATIF tool_definitions includes plurnk.bare: ${JSON.stringify(toolNames)}`);

    assert.ok(
        Array.isArray(atif.subagent_trajectories) && atif.subagent_trajectories.length >= 1,
        "ATIF embeds bare subagent trajectory in subagent_trajectories[]",
    );
    const fmExtra = atif.final_metrics?.extra;
    assert.ok(isRecord(fmExtra), "ATIF final_metrics.extra records own_* and subagent_* breakdowns");
    assert.ok(
        (atif.final_metrics?.total_prompt_tokens ?? 0)
            >= (fmExtra.own_prompt_tokens ?? 0) + (fmExtra.subagent_prompt_tokens ?? 0),
        "FinalMetrics rolls up own + subagent prompt tokens",
    );
    assert.ok((fmExtra.subagent_prompt_tokens ?? 0) > 0, "subagent_prompt_tokens > 0 from bare call");

    const proposalObs = atif.steps
        .flatMap((step) => step.observation?.results ?? [])
        .filter((obs) => obs.extra?.proposal !== undefined);
    assert.ok(proposalObs.length >= 1, "ATIF ObservationResult.extra.proposal records settled proposal decision");
    assert.equal(proposalObs[0]?.extra?.proposal?.decision, "accept");

    // 2. Verify best-effort `--share` on failure (`--timeout-ms` cancels with exit code 3 without masking exit status).
    const atifTimeoutPath = join(scratch, "timeout-trajectory.json");
    const timeoutRes = await runPlurnkCli(
        [
            "--workspace",
            workspaceName,
            "--session",
            "timeout-probe",
            "--yolo",
            "--auto",
            "--timeout-ms",
            "150",
            "--output-format",
            "json",
            "--share",
            atifTimeoutPath,
            "-p",
            "Wait 10 seconds using plurnk.wait before replying.",
        ],
        { cwd: projectRoot, env: cliEnv, timeoutMs: 60_000 },
    );
    assert.equal(timeoutRes.status, 3, `expected exit 3 on --timeout-ms cancellation, got ${timeoutRes.status}`);
    const timeoutSummary = JSON.parse(timeoutRes.stdout) as { timedOut?: boolean; schemaVersion?: number };
    assert.equal(timeoutSummary.schemaVersion, 6);
    assert.equal(timeoutSummary.timedOut, true);
    assert.equal(existsSync(atifTimeoutPath), true, "--share exported ATIF trajectory in finally on non-zero timeout exit");
    const timeoutAtif = JSON.parse(await readFile(atifTimeoutPath, "utf8")) as AtifTrajectoryDoc;
    assert.equal(timeoutAtif.schema_version, "ATIF-v1.7");

    await daemon.stopAndFinalize();
    // Allow 499 cancelled loop from the intentional --timeout-ms probe while requiring 0 model 400/500 friction on main.
    assertZeroDigestFriction(daemon.runDir, { minModelRequests: 2, allowStatuses: [499] });
});
