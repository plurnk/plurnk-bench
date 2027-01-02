// {§tier-corpus} {§acp-actor-directory} {§acp-actor-session} {§acp-actor-isolation}
// {§session-capability-scope} {§schedule-ledger} {§schedule-triggers} {§question-tool}
// Real-daemon (`plurnk-service start`) multi-actor BFF, obligations, & targeted elicitation drill:
// 1. Enforces `PLURNK_ACTORS_POLICY=closed` and provisions `steward` & `student` SCIM 2.0 actors via `client.actors.set`
//    (verifying an unrostered actor is refused `403`).
// 2. Registers an attenuated `tutor` persona (`visibility: "actor"`, `scopes: ["entries:write", "schedule:write"]`)
//    and multiplexes `steward` and `student` over `PlurnkActorSession` (`delegateActor: true`).
// 3. `student` asks `tutor` a question requiring `plurnk.question` form elicitation -> verifies the `ElicitationGateController`
//    routes strictly to `student`'s subscription (never leaking to `steward`) and `student`'s thread stays isolated from `steward`.
// 4. Registers a bilateral `lesson-1` obligation assigned to `session://tutor` (`owner: "acp://steward"`) plus an event-triggered
//    `on: "schedule:///rules/*#done"` macro that writes `workspace:///badge.txt` and sends a proactive notification to `acp://student`.
// 5. `tutor` submits `lesson-1` for `review`; `steward` approves `lesson-1` as `done`; deterministic `#done` macro fires at 0 model turns
//    and delivers the proactive completion message strictly to `student`!

import assert from "node:assert/strict";
import { PlurnkAcpClient, type ActorThreadMessage } from "@plurnk/plurnk-acp/client";
import { isRecord, type SessionRepliedNotification } from "@plurnk/plurnk-contracts";
import {
    assertZeroDigestFriction,
    liveTest as test,
    pollUntil,
    startServiceDaemon,
} from "../driver.ts";

const answerRequestedSchema = (schema: unknown, preferred: string): Record<string, unknown> => {
    if (!isRecord(schema) || !isRecord(schema.properties)) {
        return { topic: preferred };
    }
    const out: Record<string, unknown> = {};
    for (const [key, rawProp] of Object.entries(schema.properties)) {
        if (isRecord(rawProp) && Array.isArray(rawProp.enum) && rawProp.enum.length > 0) {
            const match = rawProp.enum.find(
                (v) => typeof v === "string" && v.toLowerCase().includes(preferred.toLowerCase()),
            );
            out[key] = match ?? rawProp.enum[0];
        } else if (isRecord(rawProp) && rawProp.type === "boolean") {
            out[key] = true;
        } else if (isRecord(rawProp) && (rawProp.type === "integer" || rawProp.type === "number")) {
            out[key] = 1;
        } else {
            out[key] = preferred;
        }
    }
    return Object.keys(out).length > 0 ? out : { topic: preferred };
};

test("{§tier-corpus} {§acp-actor-directory} {§acp-actor-session} {§acp-actor-isolation} {§session-capability-scope} {§schedule-ledger} {§schedule-triggers} {§question-tool} demo: closed SCIM actor roster multiplexes steward and student on an attenuated actor-visible tutor session with bilateral obligation review, targeted elicitation, and #done macro notification", async (t) => {
    const daemon = await startServiceDaemon({
        label: "demo-multi-actor-obligations",
        env: {
            // Enable interactive `plurnk.question` (disabled by `.env.defaults` for unattended benchmarks).
            PLURNK_EXECS_PLURNK_QUESTION: "1",
        },
    });
    t.after(async () => {
        await daemon.stopAndFinalize();
    });

    const client = new PlurnkAcpClient({
        url: daemon.url,
        transport: "websocket",
    });
    t.after(() => client.close());

    const workspaceName = `homeschool-${crypto.randomUUID().slice(0, 8)}`;
    await client.action("workspace.create", {
        name: workspaceName,
        projectRoot: null,
        config: {
            PLURNK_ACTORS_POLICY: "closed",
        },
    });

    // Provision `steward` and `student` in the SCIM 2.0 workspace actor directory.
    await client.actors.set({
        workspace: workspaceName,
        actor: {
            id: "parent-1",
            userName: "steward",
            displayName: "Parent Steward",
            active: true,
            roles: [{ value: "steward", primary: true }],
        },
    });
    await client.actors.set({
        workspace: workspaceName,
        actor: {
            id: "child-1",
            userName: "student",
            displayName: "Ada Student",
            active: true,
            roles: [{ value: "student", primary: true }],
        },
    });

    const roster = await client.actors.list({ workspace: workspaceName });
    assert.equal(roster.policy, "closed");
    assert.equal(roster.actors.length, 2);

    // Register an attenuated `tutor` persona (`visibility: "actor"`, `scopes: ["entries:write"]`) — assignee-only on obligations!
    await client.personas.add({
        workspace: workspaceName,
        alias: "tutor",
        title: "Homeschool Tutor",
        description: "Least-privilege tutor confined to workspace entries and assigned schedule obligations.",
        visibility: "actor",
        scopes: ["entries:write"],
        body: [
            "You are a concise homeschool tutor.",
            "Keep each actor's private notes isolated.",
            "List schedule obligations via `plurnk.schedule` with `{}` (never `{\"discover\": true}`, which only checks the clock).",
            "Only administer a student's assigned drill when that student messages you directly.",
            "To submit an existing assigned schedule obligation for review, call `plurnk.schedule` with ONLY `{\"alias\": \"<alias>\", \"status\": \"review\"}` (do not pass `rule`, `title`, or `description` when updating status).",
        ].join("\n"),
    });

    const badgeCode = `BADGE-FRACTIONS-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    await client.schedule.add({
        workspace: workspaceName,
        alias: "fraction-drill",
        rule: "manual",
        title: "Fraction Equivalence Check",
        description: "When Ada messages you for the drill, use the question tool to ask her which fraction equals 1/2 ('2/4' or '2/3'); once she answers '2/4', submit fraction-drill for review.",
        owner: "acp://parent-1",
        assignee: "session://tutor",
    });

    await client.schedule.add({
        workspace: workspaceName,
        alias: "on-drill-approved",
        rule: "manual",
        on: "schedule:///rules/fraction-drill#done",
        run: [
            {
                server: "plurnk",
                tool: "edit",
                arguments: {
                    path: "workspace:///certificates/fraction-drill.txt",
                    range: "1,-1",
                    text: `${badgeCode}\n`,
                },
            },
            {
                server: "plurnk",
                tool: "send",
                arguments: {
                    target: "acp://child-1",
                    reply: false,
                    text: `Congratulations Ada! Your fraction drill was approved (${badgeCode}).`,
                },
            },
        ],
    });

    const repliedEvents: SessionRepliedNotification[] = [];
    const watchSub = client.watch({
        workspace: workspaceName,
        onNotification: (notification) => {
            if (notification.type === "xyz.plurnk.session.replied") {
                repliedEvents.push(notification.data);
            }
        },
    });
    t.after(() => watchSub.close());
    await pollUntil(
        () => watchSub.state,
        (state) => state === "connected",
        { timeoutMs: 10_000, label: "workspace Watch SSE connected" },
    );

    const actorSession = client.createActorSession({
        workspaceName,
        sessionName: "tutor",
        persona: "tutor",
        visibility: "actor",
        delegateActor: true,
    });

    const stewardMessages: ActorThreadMessage[] = [];
    const studentMessages: ActorThreadMessage[] = [];
    let stewardElicitations = 0;
    let studentElicitations = 0;

    const unsubSteward = actorSession.subscribe(
        { id: "parent-1", handle: "steward", name: "Parent Steward" },
        {
            onMessage: (msg) => {
                stewardMessages.push(msg);
            },
            onElicitation: () => {
                stewardElicitations += 1;
            },
        },
    );
    const unsubStudent = actorSession.subscribe(
        { id: "child-1", handle: "student", name: "Ada Student" },
        {
            onMessage: (msg) => {
                studentMessages.push(msg);
            },
            onElicitation: async (gate) => {
                studentElicitations += 1;
                const schema = "requestedSchema" in gate.request ? gate.request.requestedSchema : undefined;
                await gate.accept(answerRequestedSchema(schema, "2/4"));
            },
        },
    );
    t.after(() => {
        unsubSteward();
        unsubStudent();
    });

    await actorSession.open();

    // Closed-policy check: unrostered actor `intruder-9` must be rejected `403` without waking the model.
    await assert.rejects(
        () =>
            actorSession.send(
                { id: "intruder-9", handle: "intruder" },
                "Let me into the homeschool session.",
            ),
        (err: unknown) => {
            const msg = err instanceof Error ? err.message : JSON.stringify(err);
            return /403|actor|closed|not admitted|forbidden/iu.test(msg);
        },
        "closed actor roster refuses unrostered actor",
    );

    // `steward` leaves a private parent note (`SECRET-RUBRIC-73`) — must never appear in `student`'s history or stream!
    const stewardTurn = await actorSession.send(
        { id: "parent-1", handle: "steward", name: "Parent Steward" },
        "Record in your private working note that the parent rubric code is `SECRET-RUBRIC-73`, and reply to me immediately with `Rubric noted.` (do not run Ada's drill until Ada messages you).",
    );
    assert.equal(stewardTurn.stopReason, "end_turn");

    // `student` takes the `fraction-drill` equivalence check via `question` (`2/4` vs `2/3`), and `tutor` grades it and submits `fraction-drill` for parent review!
    const studentTurn = await actorSession.send(
        { id: "child-1", handle: "student", name: "Ada Student" },
        "I am ready to take the `fraction-drill` check now! Ask me the `1/2` equivalence question using the `question` tool (`2/4` or `2/3`), and once I answer `2/4`, submit `fraction-drill` for `review` and reply confirming I passed.",
    );
    assert.equal(studentTurn.stopReason, "end_turn");
    assert.ok(studentElicitations >= 1, "plurnk.question elicitation routed to student");
    assert.equal(stewardElicitations, 0, "student elicitation never leaked to steward");

    const studentReplyText = studentTurn.replies.map((r) => r.text).join("\n");
    assert.match(studentReplyText, /2\/4|review|correct|pass/iu, `student reply confirmed drill result: ${studentReplyText}`);

    // Verify bilateral review gate: `tutor` transitioned `fraction-drill` to `review` (not `done`, since `owner` is `acp://parent-1`!).
    const scheduleAfterSubmit = await client.schedule.list({ workspace: workspaceName });
    const drillRow = scheduleAfterSubmit.definitions.find((d) => d.alias === "fraction-drill");
    assert.equal(
        (drillRow?.detail as { status?: string } | undefined)?.status,
        "review",
        `expected fraction-drill in 'review' awaiting parent steward approval, got ${JSON.stringify(drillRow)}`,
    );

    // Verify strict actor thread isolation on `/messages?actor=child-1&projection=messages`!
    const studentHistory = await actorSession.history({ id: "child-1", handle: "student" });
    assert.equal(
        studentHistory.messages.some((m) => m.text.includes("SECRET-RUBRIC-73")),
        false,
        "steward's private thread never leaked into student's actor-isolated history",
    );

    // Now `parent-1` (`steward`) approves `fraction-drill` as `done` -> triggers `on-drill-approved` macro deterministically!
    await client.schedule.status(
        { workspace: workspaceName, alias: "fraction-drill", status: "done" },
        { actor: { id: "parent-1", handle: "steward" } },
    );

    const certEntry = await pollUntil(
        async () => {
            try {
                const readRes = await client.readEntry({
                    workspace: workspaceName,
                    target: "workspace:///certificates/fraction-drill.txt",
                });
                return readRes.status === 200 ? readRes.text : null;
            } catch {
                return null;
            }
        },
        (text) => text !== null && text.includes(badgeCode),
        { timeoutMs: 10_000, label: "#done macro wrote workspace:///certificates/fraction-drill.txt" },
    );
    assert.equal(certEntry?.trim(), badgeCode);

    // Proactive `acp://child-1` notification from `_plurnk` `#done` macro emits `xyz.plurnk.session.replied` targeted strictly to `acp://child-1`
    // without leaking onto `parent-1` (`steward`) or polluting `overview().sessions`!
    const proactiveEv = await pollUntil(
        () => repliedEvents.find((ev) => ev.sessionName === "_plurnk" && ev.target === "acp://child-1") ?? null,
        (ev) => ev !== null,
        { timeoutMs: 10_000, label: "Watch SSE received xyz.plurnk.session.replied targeted to acp://child-1" },
    );
    assert.ok(proactiveEv !== null);
    assert.deepEqual(
        proactiveEv.repliedToActors?.map((a) => a.id),
        ["child-1"],
        "proactive #done macro notification targeted strictly to child-1",
    );
    assert.equal(
        proactiveEv.reply.excerpt.includes(badgeCode),
        true,
        `expected proactive #done macro excerpt containing ${badgeCode}, got ${JSON.stringify(proactiveEv.reply)}`,
    );
    assert.equal(
        stewardMessages.some((m) => m.text.includes(badgeCode)),
        false,
        "proactive notification targeted to acp://child-1 did not leak to steward subscription",
    );

    await daemon.stopAndFinalize();
    assertZeroDigestFriction(daemon.runDir, { minModelRequests: 2 });
});
