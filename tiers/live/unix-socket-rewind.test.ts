// {§tier-corpus} {§http-host} {§acp-topology-scope} {§cli-subcommands} {§client-config-and-entry-commands}
// Real-daemon (`plurnk-service start`) `AF_UNIX` `PLURNK_SOCKET`, point-in-time `session/fork` (`before:<L>/<T>/<S>`),
// `session/rewind`, and zero-token `@plurnk/plurnk` CLI inspection (`plurnk version`, `plurnk config`, `plurnk read`, `plurnk find`).

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PlurnkAcpClient } from "@plurnk/plurnk-acp/client";
import { createUnixSocketFetch, parseUnixSocketUrl } from "@plurnk/plurnk-contracts/port";
import {
    assertZeroDigestFriction,
    initializeGitRepo,
    liveTest as test,
    promptAndWaitForIdle,
    runPlurnkCli,
    startServiceDaemon,
} from "../driver.ts";

test("{§tier-corpus} {§http-host} {§acp-topology-scope} {§cli-subcommands} {§client-config-and-entry-commands} live: AF_UNIX PLURNK_SOCKET daemon serves point-in-time session/fork, session/rewind, and zero-token CLI config, read, find, and version", {
    requires: ["checkout:client"],
}, async (t) => {
    const scratch = await mkdtemp(join(tmpdir(), "plurnk-uds-tier-"));
    t.after(() => rm(scratch, { recursive: true, force: true }));

    const socketPath = join(scratch, "plurnk.sock");
    const projectRoot = join(scratch, "project");
    await mkdtemp(join(scratch, "init-"));
    const { mkdir } = await import("node:fs/promises");
    await mkdir(projectRoot, { recursive: true });
    await writeFile(join(projectRoot, "stage.txt"), "PHASE-1\n");
    initializeGitRepo(projectRoot, "seed stage.txt");

    const daemon = await startServiceDaemon({
        label: "live-unix-socket-rewind",
        socketPath,
    });
    t.after(async () => {
        await daemon.stopAndFinalize();
    });

    const parsedUds = parseUnixSocketUrl(daemon.url);
    assert.ok(parsedUds !== null, `expected http+unix:// readiness URL, got ${daemon.url}`);
    assert.equal(parsedUds.socketPath, socketPath);

    const cursors: string[] = [];
    const rewoundCursors: string[] = [];
    const client = new PlurnkAcpClient({
        url: `${parsedUds.origin}${parsedUds.path}`,
        transport: "http",
        fetch: createUnixSocketFetch(socketPath),
        onSessionUpdate: ({ update }) => {
            const cursorId = (update as { readonly cursorId?: unknown }).cursorId;
            if (update.sessionUpdate === "cursor_update" && typeof cursorId === "string") {
                cursors.push(cursorId);
            } else if (update.sessionUpdate === "session_rewound" && typeof cursorId === "string") {
                rewoundCursors.push(cursorId);
            }
        },
    });
    t.after(() => client.close());

    const workspaceName = `uds-${crypto.randomUUID().slice(0, 8)}`;
    const session = await client.ensureSession({
        cwd: projectRoot,
        workspaceName,
        sessionName: "main",
        projectRoot,
    });

    // Loop 1: read `./stage.txt` (PHASE-1) and write `workspace:///memo.md` so both `file://` and `workspace:///` hold state.
    const loop1 = await promptAndWaitForIdle(client, {
        sessionId: session.sessionId,
        prompt: [
            {
                type: "text",
                text: "Read project file `./stage.txt`, write `MEMO=ALPHA-1` to Extended Storage entry `workspace:///memo.md`, and reply confirming `PHASE-1`.",
            },
        ],
    });
    assert.equal(loop1.stopReason, "end_turn");

    const cursorsAfterLoop1 = [...cursors];
    assert.ok(cursorsAfterLoop1.length >= 1, "recorded ACP cursor_update checkpoints during loop 1");

    // Loop 2: mutate `stage.txt` on disk to `PHASE-2` so we capture a `before:<L>/<T>/<S>` cursor on loop 2 that we can both fork before AND rewind to!
    const loop2 = await promptAndWaitForIdle(client, {
        sessionId: session.sessionId,
        prompt: [
            {
                type: "text",
                text: "Overwrite `stage.txt` so its entire content is exactly `PHASE-2` (with a trailing newline), then confirm.",
            },
        ],
    });
    assert.equal(loop2.stopReason, "end_turn");
    assert.equal((await readFile(join(projectRoot, "stage.txt"), "utf8")).trim(), "PHASE-2");

    const loop2BeforeCursor = cursors
        .slice(cursorsAfterLoop1.length)
        .find((c) => c.startsWith("before:"));
    assert.ok(
        loop2BeforeCursor !== undefined,
        `expected a before:<L>/<T>/<S> cursor from loop 2, saw ${JSON.stringify(cursors)}`,
    );

    // 1. Point-in-time `session/fork` at `loop2BeforeCursor` (`before:` loop 2): forked branch inherits loop 1 (`ALPHA-1` / `PHASE-1`), NOT loop 2!
    const forked = await client.forkSession({
        cwd: projectRoot,
        sessionId: session.sessionId,
        cursorId: loop2BeforeCursor,
    });
    assert.notEqual(forked.sessionId, session.sessionId);

    // 2. `session/rewind` on `main` back to `loop2BeforeCursor`: restores `stage.txt` on disk back to `PHASE-1`!
    const rewindRes = await client.rewindSession({
        sessionId: session.sessionId,
        cursorId: loop2BeforeCursor,
    });
    assert.ok(rewindRes._meta !== undefined, "session/rewind returned RewindReport metadata");
    assert.equal(
        (await readFile(join(projectRoot, "stage.txt"), "utf8")).trim(),
        "PHASE-1",
        "session/rewind restored stage.txt to its pre-loop-2 snapshot",
    );
    assert.ok(rewoundCursors.includes(loop2BeforeCursor), "bound client received session_rewound notification");

    // 3. Measure model-request count BEFORE zero-token `@plurnk/plurnk` CLI subcommands over `PLURNK_SOCKET`!
    const statusBeforeCli = await client.action("session.loops", {
        workspace: workspaceName,
        session: session.sessionId,
    });
    const loopsBeforeCli = statusBeforeCli.items.length;

    const cliEnv = {
        PLURNK_SOCKET: socketPath,
    };

    const verCli = await runPlurnkCli(["version", "--json"], { cwd: projectRoot, env: cliEnv });
    assert.equal(verCli.status, 0, `plurnk version failed: ${verCli.stderr}`);
    const verDoc = JSON.parse(verCli.stdout) as {
        client: { name: string; version: string };
        daemon: { name: string; version: string; protocolVersion: number };
    };
    assert.equal(verDoc.client.name, "@plurnk/plurnk");
    assert.equal(verDoc.daemon.name, "@plurnk/plurnk-service");
    assert.equal(typeof verDoc.daemon.protocolVersion, "number");

    const cfgSet = await runPlurnkCli(
        ["config", "--scope", "workspace", "--workspace", workspaceName, "set", "PLURNK_SERVICE_MAX_TURNS", "19"],
        { cwd: projectRoot, env: cliEnv },
    );
    assert.equal(cfgSet.status, 0, `plurnk config set failed: ${cfgSet.stderr}`);

    const cfgGet = await runPlurnkCli(
        ["config", "--scope", "workspace", "--workspace", workspaceName, "get", "PLURNK_SERVICE_MAX_TURNS"],
        { cwd: projectRoot, env: cliEnv },
    );
    assert.equal(cfgGet.status, 0, `plurnk config get failed: ${cfgGet.stderr}`);
    assert.match(cfgGet.stdout, /19/u);

    const readCli = await runPlurnkCli(
        ["read", "workspace:///memo.md", "--workspace", workspaceName, "--session", "main"],
        { cwd: projectRoot, env: cliEnv },
    );
    assert.equal(readCli.status, 0, `plurnk read failed: ${readCli.stderr}`);
    assert.match(readCli.stdout, /MEMO=ALPHA-1/u);

    const findCli = await runPlurnkCli(
        ["find", "workspace:///*", "--pattern", "ALPHA-1", "--workspace", workspaceName, "--session", "main"],
        { cwd: projectRoot, env: cliEnv },
    );
    assert.equal(findCli.status, 0, `plurnk find failed: ${findCli.stderr}`);
    assert.match(findCli.stdout, /memo\.md/u);

    const statusAfterCli = await client.action("session.loops", {
        workspace: workspaceName,
        session: session.sessionId,
    });
    assert.equal(
        statusAfterCli.items.length,
        1,
        "rewound loop 2 was pruned cleanly, leaving loop 1 in active main history",
    );
    assert.equal(
        statusAfterCli.items.length,
        loopsBeforeCli,
        "zero-token CLI version/config/read/find burned 0 model loops over AF_UNIX PLURNK_SOCKET",
    );

    const census = await daemon.stopAndFinalize();
    assert.equal(census.loops, 3, "database holds 1 main loop + 1 forked loop + 1 _plurnk rewind edit loop");
    assertZeroDigestFriction(daemon.runDir, { minModelRequests: 2 });
});
