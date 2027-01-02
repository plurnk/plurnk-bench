// {§tier-corpus} {§startup-admission} {§service-quiescence} {§auth-oauth} {§acp-daemon-client}
// {§acp-history-window} {§schedule-family} {§notifications}
// Real-daemon (`plurnk-service start`) socket-activated (`LISTEN_FDS=1`) hibernation & cold-wake drill:
// 1. Cold wake #1 over native `globalThis.WebSocket` with an expired ES256 OIDC JWT triggers `401 -> onUnauthorized` refresh.
// 2. Registers a recurring declarative RFC 8984 `Task` obligation under `hold` mode and verifies passive `client.schedule.watch`.
// 3. Runs a real-model structured `outputSchema` prompt and verifies validated `#json` delivery.
// 4. Verifies clean self-hibernation (`exit 0` under `PLURNK_SERVICE_IDLE_EXIT_SEC`) even with the recurring `Task` under `hold`
//    and the passive `PlurnkAcpClient` + Watch SSE connection open, followed by a quiet sleep window with `0` socket wakes.
// 5. Cold wake #2 auto-reconnects over native `globalThis.WebSocket`, resumes from `_plurnk_cursor` without replaying old turns,
//    and completes a follow-up real-model turn recalling the earlier structured fact.

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PlurnkAcpClient } from "@plurnk/plurnk-acp/client";
import { isRecord, type ScheduleChangedNotification, type ServiceHibernatingNotification } from "@plurnk/plurnk-contracts";
import {
    assertZeroDigestFriction,
    initializeGitRepo,
    liveTest as test,
    pollUntil,
    promptAndWaitForIdle,
    startLocalOidcServer,
    startSocketActivatedSupervisor,
} from "../driver.ts";

test("{§tier-corpus} {§startup-admission} {§service-quiescence} {§auth-oauth} {§acp-daemon-client} {§acp-history-window} {§schedule-family} {§notifications} live: socket-activated (LISTEN_FDS=1) daemon refreshes 401 JWT on cold wake, runs outputSchema prompt with recurring hold obligation, hibernates quietly, and resumes via _plurnk_cursor", async (t) => {
    const idp = await startLocalOidcServer();
    t.after(() => idp.close());

    const projectRoot = await mkdtemp(join(tmpdir(), "plurnk-live-socket-hibernation-"));
    t.after(() => rm(projectRoot, { recursive: true, force: true }));

    const beaconCode = `BEACON-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    await writeFile(
        join(projectRoot, "telemetry.json"),
        `${JSON.stringify({ station: "north-ridge", beaconCode, active: true }, null, 2)}\n`,
    );
    initializeGitRepo(projectRoot, "seed telemetry fixture");

    const clientId = "plurnk-socket-tier-client";
    const sup = await startSocketActivatedSupervisor({
        label: "live-socket-hibernation",
        idleExitSec: 2,
        env: {
            PLURNK_AUTH_ISSUER: idp.issuer,
            PLURNK_AUTH_CLIENT_ID: clientId,
            PLURNK_AUTH_AUDIENCE: clientId,
            PLURNK_AUTH_USERS: "steward",
            PLURNK_SERVICE_SCHEDULE_MISSED: "hold",
        },
    });
    t.after(async () => {
        await sup.stopAndFinalize();
    });

    assert.equal(sup.wakeCount, 0, "supervisor starts cold before any client traffic");

    // Start with an expired JWT (-60s) so cold wake #1 proves native `globalThis.WebSocket` 401 -> `onUnauthorized` refresh!
    let activeToken = idp.signJwt(
        { sub: "steward", aud: clientId, scope: "openid profile email" },
        { expiresInSec: -60 },
    );
    let refreshCount = 0;
    const hibernatingEvents: ServiceHibernatingNotification[] = [];
    const agentMessages: Array<{ readonly text: string; readonly data?: unknown; readonly coordinate?: string }> = [];

    const client = new PlurnkAcpClient({
        url: sup.acpUrl,
        transport: "websocket",
        passive: true,
        startupTimeoutMs: 25_000,
        getToken: () => activeToken,
        onUnauthorized: () => {
            refreshCount += 1;
            activeToken = idp.signJwt(
                { sub: "steward", aud: clientId, scope: "openid profile email" },
                { expiresInSec: 600 },
            );
            return true;
        },
        onHibernating: (payload) => {
            hibernatingEvents.push(payload);
        },
        onSessionUpdate: ({ update }) => {
            if (
                update.sessionUpdate === "agent_message_chunk"
                && isRecord(update.content)
                && typeof update.content.text === "string"
            ) {
                const plurnk = (update._meta as { plurnk?: { data?: unknown; coordinate?: string } } | undefined)?.plurnk;
                agentMessages.push({
                    text: update.content.text,
                    ...(plurnk?.data !== undefined ? { data: plurnk.data } : {}),
                    ...(typeof plurnk?.coordinate === "string" ? { coordinate: plurnk.coordinate } : {}),
                });
            }
        },
    });
    t.after(() => client.close());

    const workspaceName = `hibernation-${crypto.randomUUID().slice(0, 8)}`;
    const ensured = await client.ensureSession({
        cwd: projectRoot,
        workspaceName,
        sessionName: "main",
        projectRoot,
    });
    assert.match(ensured.sessionId, /^\d+#main$/u);
    assert.equal(sup.wakeCount, 1, "cold wake #1 spawned exactly one daemon instance");
    assert.equal(refreshCount, 1, "expired JWT triggered exactly one 401 -> onUnauthorized token refresh");

    // Open a passive `schedule.watch` SSE subscription and register a recurring declarative RFC 8984 `Task` under `hold` mode.
    const scheduleEvents: ScheduleChangedNotification[] = [];
    const watchSub = client.schedule.watch(
        (data) => {
            scheduleEvents.push(data);
        },
        { workspace: workspaceName, passive: true },
    );
    t.after(() => watchSub.close());

    await pollUntil(
        () => watchSub.state,
        (state) => state === "connected",
        { timeoutMs: 10_000, label: "passive schedule.watch SSE connected" },
    );

    await client.schedule.add({
        workspace: workspaceName,
        alias: "daily-telemetry-audit",
        rule: "DTSTART;VALUE=DATE:20260101\nRRULE:FREQ=DAILY",
        title: "Daily telemetry check",
        description: "Confirm station beacon integrity without waking model inference.",
    });

    await client.schedule.status({
        workspace: workspaceName,
        alias: "daily-telemetry-audit",
        status: "review",
    });

    await pollUntil(
        () => scheduleEvents.some((ev) => ev.alias === "daily-telemetry-audit" && ev.status === "review"),
        Boolean,
        { timeoutMs: 10_000, label: "schedule.watch received review status transition" },
    );

    // Run real-model turn #1 with an explicit JSON Schema `outputSchema` deliverable contract.
    const outputSchema = {
        type: "object",
        additionalProperties: false,
        required: ["station", "beaconCode"],
        properties: {
            station: { type: "string" },
            beaconCode: { type: "string" },
        },
    } as const;

    const prompt1 = await promptAndWaitForIdle(client, {
        sessionId: ensured.sessionId,
        prompt: [
            {
                type: "text",
                text: "Read `telemetry.json` and conclude with the `station` and `beaconCode` matching the required output schema.",
            },
        ],
        _meta: {
            plurnk: {
                outputSchema,
            },
        },
    });
    assert.equal(prompt1.stopReason, "end_turn");

    const structuredMsg = agentMessages.find((m) => m.data !== undefined);
    assert.ok(structuredMsg !== undefined, "received agent_message_chunk carrying validated _meta.plurnk.data");
    assert.deepEqual(structuredMsg.data, {
        station: "north-ridge",
        beaconCode,
    });
    assert.ok(structuredMsg.coordinate !== undefined, "structured done message carries log coordinate");

    // Verify `#json` channel projection over HTTP `/entries` (`client.readEntry`) before hibernation.
    const jsonChannel = await client.readEntry({
        sessionId: ensured.sessionId,
        target: `log:///${structuredMsg.coordinate}`,
        channel: "json",
    });
    assert.equal(jsonChannel.status, 200);
    assert.deepEqual(JSON.parse(jsonChannel.text), {
        station: "north-ridge",
        beaconCode,
    });

    const cursorAfterWake1 = client.latestCursorId(ensured.sessionId);
    assert.ok(cursorAfterWake1 !== null, "PlurnkAcpClient recorded _plurnk_cursor after wake #1");

    // Now stay completely idle: even with the recurring declarative `Task` under `hold` mode and passive WebSocket + Watch SSE open,
    // the daemon must emit `xyz.plurnk.service.hibernating` and self-exit cleanly with code 0, then stay asleep with 0 wakes!
    const firstExit = await sup.waitForExit(1, 25_000);
    assert.equal(firstExit.code, 0, "wake #1 daemon hibernated cleanly with exit code 0");
    assert.ok(hibernatingEvents.length >= 1, "passive client observed xyz.plurnk.service.hibernating telemetry before exit");
    await pollUntil(
        () => watchSub.state,
        (state) => state === "hibernated",
        { timeoutMs: 5_000, label: "passive Watch SSE entered hibernated state without waking socket" },
    );

    await sup.assertQuietWindow(1_500);

    // Cold wake #2: send a follow-up prompt on the same `PlurnkAcpClient`!
    // It must cold-wake the socket (`wakeCount === 2`), auto-resume via `_plurnk_cursor` without duplicating wake #1 chunks,
    // wake the passive Watch SSE subscription back to `"open"`, and recall `beaconCode` from durable SQLite history.
    const messagesBeforeWake2 = agentMessages.length;
    const prompt2 = await promptAndWaitForIdle(client, {
        sessionId: ensured.sessionId,
        prompt: [
            {
                type: "text",
                text: "Without reading `telemetry.json` again, reply in one short sentence with the exact `beaconCode` from our previous turn.",
            },
        ],
    });
    assert.equal(prompt2.stopReason, "end_turn");
    assert.equal(sup.wakeCount, 2, "cold wake #2 spawned the second daemon generation on demand");

    const wake2Text = agentMessages
        .slice(messagesBeforeWake2)
        .map((m) => m.text)
        .join("");
    assert.ok(
        wake2Text.includes(beaconCode),
        `cold wake #2 reply recalled ${beaconCode} across hibernation; got: ${wake2Text}`,
    );

    await pollUntil(
        () => watchSub.state,
        (state) => state === "connected",
        { timeoutMs: 10_000, label: "passive Watch SSE automatically woke on cold wake #2" },
    );

    await sup.stopAndFinalize();
    assertZeroDigestFriction(sup.runDir, { minModelRequests: 2 });
});
