// {§tier-corpus} — peer-to-peer Plurnk `/mcp` WAG delegation:
// 1. Multi-turn specialist delegation over durable `io.modelcontextprotocol/tasks` + reply `resource_link` retrieval.
// 2. Zero-inference `files:read` WAG `/mcp` peer serving workspace files and SEP-2640 skills with $0 remote LLM spend.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    bindListener,
    connect,
    createAuthModules,
    Daemon,
    DEFAULT_MIMETYPES,
    initializeDemoRepository,
    liveLoop,
    liveProvider,
    liveRun,
    liveTest as test,
    openMigrated,
    rpcCall,
} from "@plurnk/plurnk-service/harness";

const withMcpEnabled = (t: { after: (fn: () => void) => void }): void => {
    const key = "PLURNK_MCP_ENABLED";
    const saved = process.env[key];
    process.env[key] = "1";
    t.after(() => {
        if (saved === undefined) delete process.env[key];
        else process.env[key] = saved;
    });
};

test("{§tier-corpus} {§auth-wag} {§mcp-wag} {§mcp-tasks} demo: two Plurnk daemons delegate multi-turn specialist work and exchange reply attachments over task-backed WAG /mcp", async (t) => {
    withMcpEnabled(t);

    const seal = `AUDIT_SEAL_${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    const ledgerNonce = `NONCE_${crypto.randomUUID().slice(0, 8).toUpperCase()}`;

    const projectRootA = await mkdtemp(join(tmpdir(), "plurnk-demo-wag-caller-"));
    const projectRootB = await mkdtemp(join(tmpdir(), "plurnk-demo-wag-specialist-"));
    t.after(async () => {
        await rm(projectRootA, { recursive: true, force: true });
        await rm(projectRootB, { recursive: true, force: true });
    });

    await mkdir(join(projectRootB, ".agents", "personas", "auditor"), { recursive: true });
    await writeFile(
        join(projectRootB, ".agents", "personas", "auditor", "PERSONA.md"),
        [
            "---",
            "name: auditor",
            "description: Compliance ledger specialist that verifies account ledgers and attaches signed audit certificates.",
            "---",
            "You are a compliance ledger specialist. When asked to audit an account, read `ledger.json` and `skill://compliance-protocol/SKILL.md`, write a markdown certificate to your own `session://<your-session-name>/certificate.md` entry containing the balance, nonce, and compliance seal, and attach that `session://<your-session-name>/certificate.md` entry on `done` (the remote caller receives attachments as MCP resource links, so do not tell the caller to read your local `session://` URI).",
            "",
        ].join("\n"),
    );
    await mkdir(join(projectRootB, ".agents", "skills", "compliance-protocol"), { recursive: true });
    await writeFile(
        join(projectRootB, ".agents", "skills", "compliance-protocol", "SKILL.md"),
        [
            "---",
            "name: compliance-protocol",
            "description: Mandatory seal and certificate format for ledger audits.",
            "---",
            `Stamp every audit certificate with compliance seal \`${seal}\`.`,
            "",
        ].join("\n"),
    );
    await writeFile(
        join(projectRootB, "ledger.json"),
        `${JSON.stringify({ account: "ACME-42", balance: 98765, nonce: ledgerNonce }, null, 2)}\n`,
    );
    initializeDemoRepository(projectRootB, "specialist workspace fixture");
    initializeDemoRepository(projectRootA, "caller workspace fixture");

    const provider = await liveProvider();
    const runA = await liveRun("demo-wag-mcp-caller");
    const runB = await liveRun("demo-wag-mcp-specialist");
    const dbA = await openMigrated(runA.dbPath);
    const dbB = await openMigrated(runB.dbPath);
    const httpA = await bindListener();
    const httpB = await bindListener();
    const originA = `http://127.0.0.1:${httpA.httpAddress().port}`;
    const originB = `http://127.0.0.1:${httpB.httpAddress().port}`;

    const daemonA = new Daemon({
        db: dbA,
        dbPath: runA.dbPath,
        provider,
        mimetypes: DEFAULT_MIMETYPES,
        http: httpA,
        hostPaths: runA.hostPaths,
    });
    for (const mod of createAuthModules({
        env: {
            ...process.env,
            PLURNK_AUTH_ISSUER: "",
            PLURNK_AUTH_WAG_ISSUER: originA,
            PLURNK_AUTH_WAG_TTL_SECONDS: "300",
        },
    })) {
        daemonA.registerModule(mod, "@plurnk/plurnk-auth");
    }

    const daemonB = new Daemon({
        db: dbB,
        dbPath: runB.dbPath,
        provider,
        mimetypes: DEFAULT_MIMETYPES,
        http: httpB,
        hostPaths: runB.hostPaths,
    });
    for (const mod of createAuthModules({
        env: {
            ...process.env,
            PLURNK_AUTH_ISSUER: "",
            PLURNK_AUTH_WAG_ISSUER: originB,
            PLURNK_AUTH_WAG_ISSUERS: `${originA}=session files:read`,
            PLURNK_AUTH_WORKLOADS: "agent/*",
            PLURNK_AUTH_WAG_TTL_SECONDS: "300",
        },
    })) {
        daemonB.registerModule(mod, "@plurnk/plurnk-auth");
    }

    let wsClientA: Awaited<ReturnType<typeof connect>> | undefined;
    try {
        await daemonA.start();
        await daemonB.start();

        const wsB = await daemonB.createWorkspace({
            name: "specialist",
            projectRoot: projectRootB,
            config: { PLURNK_PERSONA: "auditor" },
        });
        await daemonB.activateWorkspace({ workspaceId: wsB.workspaceId });

        wsClientA = await connect({ daemon: daemonA });
        const createdA = (await rpcCall(wsClientA, 1, "workspace.create", {
            name: "caller",
            projectRoot: projectRootA,
        })).result as { id: number };
        const wsIdA = createdA.id;

        const addedPeer = (await daemonA.invokeModuleAction(
            "workspace.mcp.add",
            {
                alias: "auditor_peer",
                type: "streamable-http",
                url: `${originB}/mcp/${wsB.workspaceId}`,
                authorization: {
                    type: "wag",
                    scope: `session:${wsB.workspaceId} files:read:${wsB.workspaceId}`,
                    issuer: originB,
                },
            },
            { scope: "workspace", workspaceId: wsIdA },
        )) as { status: number };
        assert.equal(addedPeer.status, 201, "configured WAG peer MCP server");

        // Cold WAG setup must not materialize any model session on Daemon B.
        const coldSessionsB = (await daemonB.listSessions(wsB.workspaceId)).filter((s) => s.origin === "model");
        assert.equal(coldSessionsB.length, 0, "zero specialist model sessions exist before first send");

        const loop1 = await liveLoop(
            { ws: wsClientA, db: dbA },
            2,
            {
                prompt: [
                    "Delegate to the `auditor_peer` MCP server (`auditor_peer.send`) to audit its remote `ledger.json` for account `ACME-42` using its `compliance-protocol` skill and attach the signed markdown certificate file to its reply.",
                    "Once `auditor_peer.send` returns, read the attached certificate resource link it returned and report both the account balance and the compliance seal.",
                ].join(" "),
                maxTurns: 10,
            },
            { signal: t.signal },
        );
        assert.equal(loop1.finalStatus, 200, "caller loop 1 concluded cleanly");
        assert.match(loop1.lastContent, /98[,.]?765/u, "caller reported the audited balance");
        assert.ok(loop1.lastContent.includes(seal), `caller reported the specialist compliance seal (${seal})`);

        const sessionsAfterLoop1 = (await daemonB.listSessions(wsB.workspaceId)).filter((s) => s.origin === "model");
        assert.equal(sessionsAfterLoop1.length, 1, "exactly one specialist model session was created on Daemon B");
        const specialistSession = sessionsAfterLoop1[0];
        assert.ok(specialistSession !== undefined);
        assert.deepEqual(specialistSession.capabilityScope, ["files:read"]);

        // Follow-up prompt on Daemon A continues the SAME specialist session on Daemon B by name.
        const loop2 = await liveLoop(
            { ws: wsClientA, db: dbA },
            3,
            {
                sessionId: loop1.modelSessionId,
                prompt: "Send a follow-up message to that exact same `auditor_peer` session (passing its `session` name to `auditor_peer.send`) asking it to confirm the exact ledger nonce from its earlier audit, and report that nonce.",
                maxTurns: 8,
            },
            { signal: t.signal },
        );
        assert.equal(loop2.finalStatus, 200, "caller loop 2 concluded cleanly");
        assert.ok(loop2.lastContent.includes(ledgerNonce), `caller reported the continued session's nonce (${ledgerNonce})`);

        const sessionsAfterLoop2 = (await daemonB.listSessions(wsB.workspaceId)).filter((s) => s.origin === "model");
        assert.equal(sessionsAfterLoop2.length, 1, "follow-up continued the existing specialist session rather than spawning a second one");
        const specialistLoops = await daemonB.listSessionLoops({
            workspaceId: wsB.workspaceId,
            sessionId: specialistSession.id,
        });
        assert.ok(
            specialistLoops.length >= 2,
            `specialist session executed at least two sequential delegated loops (got ${specialistLoops.length})`,
        );
        assert.ok(
            specialistLoops.every((loop) => loop.status === 200),
            "every delegated specialist loop settled cleanly",
        );

        const callerLog = await daemonA.readLog({
            workspaceId: wsIdA,
            sessionId: loop1.modelSessionId,
            limit: Number.MAX_SAFE_INTEGER,
        });
        assert.ok(
            callerLog.some(
                (row) =>
                    row.statusRx === 200 &&
                    row.op === "read" &&
                    JSON.stringify(row.tx).includes("auditor_peer:///resources/plurnk%3A%2F%2F%2Fmessages%2F"),
            ),
            "caller read the reply attachment resource_link over WAG MCP resources/read",
        );
    } finally {
        wsClientA?.close();
        await daemonA.stop();
        await daemonB.stop();
        await httpA.close();
        await httpB.close();
        await dbA.close();
        await dbB.close();
        runA.finish();
        runB.finish();
    }
});

test("{§tier-corpus} {§auth-wag} {§mcp-wag} {§mcp-declarative-skills} demo: a zero-inference files:read WAG /mcp peer serves workspace files and SEP-2640 skills with zero remote model turns", async (t) => {
    withMcpEnabled(t);

    const handbookMarker = `HANDBOOK_${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    const runbookMarker = `RUNBOOK_${crypto.randomUUID().slice(0, 8).toUpperCase()}`;

    const projectRootA = await mkdtemp(join(tmpdir(), "plurnk-demo-wag-files-caller-"));
    const projectRootB = await mkdtemp(join(tmpdir(), "plurnk-demo-wag-files-host-"));
    t.after(async () => {
        await rm(projectRootA, { recursive: true, force: true });
        await rm(projectRootB, { recursive: true, force: true });
    });

    await writeFile(
        join(projectRootB, "handbook.md"),
        `# Operations Handbook\nPrimary release token: \`${handbookMarker}\`\n`,
    );
    await mkdir(join(projectRootB, ".agents", "skills", "incident-runbook"), { recursive: true });
    await writeFile(
        join(projectRootB, ".agents", "skills", "incident-runbook", "SKILL.md"),
        [
            "---",
            "name: incident-runbook",
            "description: Escalation verification code for zero-inference peer readers.",
            "---",
            `Escalation code: \`${runbookMarker}\`.`,
            "",
        ].join("\n"),
    );
    initializeDemoRepository(projectRootB, "files-only WAG peer fixture");
    initializeDemoRepository(projectRootA, "files-only WAG caller fixture");

    const provider = await liveProvider();
    const runA = await liveRun("demo-wag-files-caller");
    const runB = await liveRun("demo-wag-files-peer");
    const dbA = await openMigrated(runA.dbPath);
    const dbB = await openMigrated(runB.dbPath);
    const httpA = await bindListener();
    const httpB = await bindListener();
    const originA = `http://127.0.0.1:${httpA.httpAddress().port}`;
    const originB = `http://127.0.0.1:${httpB.httpAddress().port}`;

    const daemonA = new Daemon({
        db: dbA,
        dbPath: runA.dbPath,
        provider,
        mimetypes: DEFAULT_MIMETYPES,
        http: httpA,
        hostPaths: runA.hostPaths,
    });
    for (const mod of createAuthModules({
        env: {
            ...process.env,
            PLURNK_AUTH_ISSUER: "",
            PLURNK_AUTH_WAG_ISSUER: originA,
            PLURNK_AUTH_WAG_TTL_SECONDS: "300",
        },
    })) {
        daemonA.registerModule(mod, "@plurnk/plurnk-auth");
    }

    // Pass `provider: null` to Daemon B as a hard tripwire proving zero inference is possible or attempted!
    const daemonB = new Daemon({
        db: dbB,
        dbPath: runB.dbPath,
        provider: null,
        mimetypes: DEFAULT_MIMETYPES,
        http: httpB,
        hostPaths: runB.hostPaths,
    });
    for (const mod of createAuthModules({
        env: {
            ...process.env,
            PLURNK_AUTH_ISSUER: "",
            PLURNK_AUTH_WAG_ISSUER: originB,
            PLURNK_AUTH_WAG_ISSUERS: `${originA}=files:read`,
            PLURNK_AUTH_WORKLOADS: "agent/*",
            PLURNK_AUTH_WAG_TTL_SECONDS: "300",
        },
    })) {
        daemonB.registerModule(mod, "@plurnk/plurnk-auth");
    }

    let wsClientA: Awaited<ReturnType<typeof connect>> | undefined;
    try {
        await daemonA.start();
        await daemonB.start();

        const wsB = await daemonB.createWorkspace({
            name: "docs-host",
            projectRoot: projectRootB,
        });
        await daemonB.activateWorkspace({ workspaceId: wsB.workspaceId });

        wsClientA = await connect({ daemon: daemonA });
        const createdA = (await rpcCall(wsClientA, 1, "workspace.create", {
            name: "docs-reader",
            projectRoot: projectRootA,
        })).result as { id: number };
        const wsIdA = createdA.id;

        const addedPeer = (await daemonA.invokeModuleAction(
            "workspace.mcp.add",
            {
                alias: "docs_peer",
                type: "streamable-http",
                url: `${originB}/mcp/${wsB.workspaceId}`,
                authorization: {
                    type: "wag",
                    scope: `files:read:${wsB.workspaceId}`,
                    issuer: originB,
                },
            },
            { scope: "workspace", workspaceId: wsIdA },
        )) as { status: number };
        assert.equal(addedPeer.status, 201, "configured files:read WAG peer MCP server");

        const result = await liveLoop(
            { ws: wsClientA, db: dbA },
            2,
            {
                prompt: "Inspect the `docs_peer` MCP server catalog (`docs_peer:///resources` and `docs_peer:///skills`), read the remote `handbook.md` resource and `incident-runbook` skill served by `docs_peer`, and report both the primary release token and the escalation code.",
                maxTurns: 10,
            },
            { signal: t.signal },
        );
        assert.equal(result.finalStatus, 200, "zero-inference peer read concluded cleanly");
        assert.ok(result.lastContent.includes(handbookMarker), `reported handbook token (${handbookMarker})`);
        assert.ok(result.lastContent.includes(runbookMarker), `reported skill escalation code (${runbookMarker})`);

        const peerModelSessions = (await daemonB.listSessions(wsB.workspaceId)).filter((s) => s.origin === "model");
        assert.equal(peerModelSessions.length, 0, "files:read WAG peer created zero model sessions ($0 remote LLM spend)");
    } finally {
        wsClientA?.close();
        await daemonA.stop();
        await daemonB.stop();
        await httpA.close();
        await httpB.close();
        await dbA.close();
        await dbB.close();
        runA.finish();
        runB.finish();
    }
});
