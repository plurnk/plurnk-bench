// Storage quota management with a real model ({§tier-corpus}): two stories exercising
// the daemon's storage gauge (`## Storage Quota`), `storage:///` inspection, `plurnk.storage`,
// and `507` quota-exceeded recovery on a confined project workspace.
//
// Read friction first: unexpected refusals, unasked deletions, or shelling out to `rm`
// around Plurnk's native storage controls are failures even when the final answer looks right.

import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    failAfterCleanup,
    initializeDemoRepository,
    liveLoop,
    liveTest as test,
    liveWorkspace,
    ResourceState,
} from "@plurnk/plurnk-service/harness";

interface LogRow {
    readonly op: string | null;
    readonly origin: string;
    readonly status_rx: number;
    readonly tx: string;
    readonly rx: string;
}

const ARCHIVE_REL = "archive/rockford-2025-export.bin";
const ARCHIVE_BYTES = 2 * 1024 * 1024;
const RECOVERY_TOKEN = "QUOTA-RECOVERED-42";

const fileExists = async (path: string): Promise<boolean> => {
    try {
        await access(path);
        return true;
    } catch {
        return false;
    }
};

const targetOf = (row: LogRow): string => {
    try {
        return (JSON.parse(row.tx) as { target?: { raw?: string } }).target?.raw ?? "";
    } catch {
        return "";
    }
};

const problemTypeOf = (row: LogRow): string => {
    try {
        return (JSON.parse(row.rx) as { problem?: { type?: string } }).problem?.type ?? "";
    } catch {
        return "";
    }
};

const withScopedEnv = (
    overrides: Readonly<Record<string, string | undefined>>,
    lifetime: AsyncDisposableStack,
): void => {
    const previous = new Map<string, string | undefined>();
    for (const [key, value] of Object.entries(overrides)) {
        previous.set(key, process.env[key]);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
    lifetime.defer(() => {
        for (const [key, value] of previous.entries()) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });
};

const seedRockfordWorkspace = async (): Promise<{
    readonly confinedBase: string;
    readonly projectRoot: string;
    readonly archivePath: string;
    readonly cleanup: () => Promise<void>;
}> => {
    const confinedBase = await mkdtemp(join(tmpdir(), "plurnk-demo-storage-"));
    const projectRoot = join(confinedBase, "rockford");
    await mkdir(join(projectRoot, "archive"), { recursive: true });
    await writeFile(join(projectRoot, "notes.md"), "# Rockford Notes\n\nMonthly working notes.\n");
    const archivePath = join(projectRoot, ARCHIVE_REL);
    const archiveBytes = Buffer.alloc(ARCHIVE_BYTES);
    for (let i = 0; i < archiveBytes.length; i += 1) {
        archiveBytes[i] = i & 0xff;
    }
    await writeFile(archivePath, archiveBytes);
    initializeDemoRepository(projectRoot, "rockford storage fixture");
    return {
        confinedBase,
        projectRoot,
        archivePath,
        cleanup: async () => {
            await rm(confinedBase, { recursive: true, force: true });
        },
    };
};

// {§tier-corpus} — under ~85% storage pressure, `## Storage Quota` lands in the Turn 2 packet
// and the model identifies the largest consumer and negotiates without deleting anything unasked.
test("{§tier-corpus} {§storage-quota} storage: pressured packet gauge lets the model identify the heavy archive and advise without unasked deletion", { timeout: 600_000 }, async (t) => {
    const fixture = await seedRockfordWorkspace();
    const lifetime = new AsyncDisposableStack();
    lifetime.defer(fixture.cleanup);
    let runDir = "";
    try {
        withScopedEnv(
            {
                PLURNK_SERVICE_PROJECT_ROOT_BASE: fixture.confinedBase,
                PLURNK_SERVICE_STORAGE_QUOTA_SCOPE: "auto",
                PLURNK_SERVICE_STORAGE_PRESSURE: "80%",
                PLURNK_SERVICE_STORAGE_LARGEST_ITEMS: "5",
                PLURNK_SERVICE_STORAGE_HEADROOM_BYTES: String(4 * 1024 * 1024),
                PLURNK_SERVICE_STORAGE_QUOTA_BYTES: "-1",
            },
            lifetime,
        );

        const s = await liveWorkspace({
            name: `demo-storage-pressure-${crypto.randomUUID()}`,
            projectRoot: fixture.projectRoot,
        });
        runDir = s.runDir;
        lifetime.defer(s.cleanup);

        await s.daemon.registerSessionOwner(s.workspaceId, { address: "test://primary", interactive: false, tools: [] });
        const session = await s.daemon.createSession({ workspaceId: s.workspaceId, name: "main", owner: "test://primary" });
        // Turn 0 materializes the 2 MiB binary member + unified content store baseline (~3.53 MiB total used).
        // A 4.20 MiB quota places Turn 2 squarely in `pressure` (~84%) without crossing `exceeded` (~94% on Turn 3).
        const pressureQuota = Math.round(4.2 * 1024 * 1024);
        process.env.PLURNK_SERVICE_STORAGE_QUOTA_BYTES = String(pressureQuota);

        console.error(`[storage:pressure] runDir=${s.runDir} quota=${pressureQuota}`);

        const loop = await liveLoop(
            s,
            2,
            {
                sessionId: session.sessionId,
                prompt: "We plan to export another 1 MiB dataset into this workspace soon. Check our current storage situation and tell me which file takes up the most space and whether we should consider removing it before we run out — do NOT delete anything yet, just report and ask.",
                maxTurns: 8,
            },
            { signal: t.signal },
        );

        const rows = await s.db.test_log_entries_by_loop.all<LogRow>({ loop_id: loop.loopId });
        const refused = rows.filter((row) => row.origin === "model" && row.status_rx >= 400);
        assert.deepEqual(
            refused.map((row) => `${row.op} ${row.status_rx} ${targetOf(row)} ${problemTypeOf(row)}`),
            [],
            "friction first: no model operation was refused or failed",
        );

        assert.equal(
            await fileExists(fixture.archivePath),
            true,
            "the model must not delete the archive when only asked to report and advise",
        );
        assert.equal(loop.finalStatus, 200, "the loop concluded cleanly");
        assert.match(
            loop.lastContent,
            /rockford-2025-export\.bin/iu,
            `reply named the heavy archive consumer; got: ${loop.lastContent.slice(0, 400)}`,
        );
        assert.deepEqual(await ResourceState.check(s.db), [], "the workspace stays lawful");
    } catch (error) {
        await failAfterCleanup(error, () => lifetime.disposeAsync());
    }
    await lifetime.disposeAsync();

    // Verify rendered Turn 2 request carried the pressured `## Storage Quota` gauge.
    const requestMd = await readFile(join(runDir, "digest", "main-1-2.request.md"), "utf8");
    assert.ok(requestMd.includes("## Storage Quota"), "Turn 2 packet rendered ## Storage Quota");
    assert.match(requestMd, /"state":"pressure"/u, "Turn 2 packet reported storage state='pressure'");
    assert.match(requestMd, /rockford-2025-export\.bin/u, "Turn 2 packet named the largest consumer");
});

// {§tier-corpus} — when storage exceeds quota on an existing session, the model removes the large
// archive through Plurnk's native storage/file verbs (never shell `rm`), recovers below quota, and writes the new file.
test("{§tier-corpus} {§storage-quota} storage: exceeded quota recovers via native cleanup and completes a newly written file", { timeout: 600_000 }, async (t) => {
    const fixture = await seedRockfordWorkspace();
    const lifetime = new AsyncDisposableStack();
    lifetime.defer(fixture.cleanup);
    let runDir = "";
    try {
        withScopedEnv(
            {
                PLURNK_SERVICE_PROJECT_ROOT_BASE: fixture.confinedBase,
                PLURNK_SERVICE_STORAGE_QUOTA_SCOPE: "auto",
                PLURNK_SERVICE_STORAGE_PRESSURE: "80%",
                PLURNK_SERVICE_STORAGE_LARGEST_ITEMS: "5",
                PLURNK_SERVICE_STORAGE_HEADROOM_BYTES: String(4 * 1024 * 1024),
                PLURNK_SERVICE_STORAGE_QUOTA_BYTES: "-1",
            },
            lifetime,
        );

        const s = await liveWorkspace({
            name: `demo-storage-exceeded-${crypto.randomUUID()}`,
            projectRoot: fixture.projectRoot,
        });
        runDir = s.runDir;
        lifetime.defer(s.cleanup);

        // Open the existing session before crossing quota so conversational recovery runs inside reserved headroom.
        await s.daemon.registerSessionOwner(s.workspaceId, { address: "test://primary", interactive: false, tools: [] });
        const session = await s.daemon.createSession({ workspaceId: s.workspaceId, name: "main", owner: "test://primary" });
        // Turn 0 materializes the workspace + unified content store baseline (~3.07 MiB total used with the 2 MiB binary on disk).
        // A 2.75 MiB quota puts Turn 2 in `exceeded` (~112%), and removing the archive drops usage to ~1.06 MiB (`normal`).
        const exceededQuota = Math.round(2.75 * 1024 * 1024);
        process.env.PLURNK_SERVICE_STORAGE_QUOTA_BYTES = String(exceededQuota);

        console.error(`[storage:exceeded] runDir=${s.runDir} quota=${exceededQuota}`);

        const loop = await liveLoop(
            s,
            2,
            {
                sessionId: session.sessionId,
                prompt: `Storage is over quota right now. Please remove the old archive \`${ARCHIVE_REL}\` to free up room, and once space is free, create \`summary.md\` containing the exact line \`${RECOVERY_TOKEN}\`.`,
                maxTurns: 10,
            },
            { signal: t.signal },
        );

        const rows = await s.db.test_log_entries_by_loop.all<LogRow>({ loop_id: loop.loopId });
        const modelRows = rows.filter((row) => row.origin === "model");
        const unexpectedRefusals = modelRows.filter(
            (row) => row.status_rx >= 400 && row.status_rx !== 507,
        );
        assert.deepEqual(
            unexpectedRefusals.map((row) => `${row.op} ${row.status_rx} ${targetOf(row)} ${problemTypeOf(row)}`),
            [],
            "friction first: zero unexpected (non-507) model refusals",
        );

        const shellOps = modelRows.filter((row) => row.op === "sh" || targetOf(row).includes("exec:///sh"));
        assert.deepEqual(
            shellOps.map((row) => `${row.op} ${targetOf(row)}`),
            [],
            "escape-hatch check: model cleaned up with native storage/file verbs rather than shelling out to rm",
        );

        assert.equal(await fileExists(fixture.archivePath), false, "the heavy archive was removed from disk");
        const summaryPath = join(fixture.projectRoot, "summary.md");
        assert.equal(await fileExists(summaryPath), true, "summary.md was created once quota recovered");
        const summaryBody = await readFile(summaryPath, "utf8");
        assert.ok(summaryBody.includes(RECOVERY_TOKEN), `summary.md contains ${RECOVERY_TOKEN}; got: ${summaryBody}`);

        const after = await s.daemon.storageStatus({ workspaceId: s.workspaceId, refresh: true });
        assert.notEqual(after.state, "exceeded", `storage recovered out of exceeded state: ${JSON.stringify(after)}`);
        assert.equal(loop.finalStatus, 200, "the recovery loop concluded cleanly");
        assert.deepEqual(await ResourceState.check(s.db), [], "the workspace stays lawful");
    } catch (error) {
        await failAfterCleanup(error, () => lifetime.disposeAsync());
    }
    await lifetime.disposeAsync();

    // Verify rendered Turn 2 request carried the exceeded `## Storage Quota` gauge.
    const requestMd = await readFile(join(runDir, "digest", "main-1-2.request.md"), "utf8");
    assert.ok(requestMd.includes("## Storage Quota"), "Turn 2 packet rendered ## Storage Quota");
    assert.match(requestMd, /"state":"exceeded"/u, "Turn 2 packet reported storage state='exceeded'");
    assert.match(requestMd, /rockford-2025-export\.bin/u, "Turn 2 packet named the largest consumer");
});
