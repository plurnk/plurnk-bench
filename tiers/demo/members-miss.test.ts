// Auto-add and JSONC derivation with a real model ({§tier-corpus}):
// 1. Tracked `tsconfig.app.json` with line comments and trailing commas derives cleanly under
//    `application/jsonc` (`{§json-strictness}`, `{§treesitter-runtime-gate}`, `{§derivation-dedup-parallel}`)
//    with zero derivation warning notices.
// 2. Untracked `build/report.json` is edited directly via `plurnk.edit` (`{§membership-auto-add}`,
//    `{§fs-write-surface}`), auto-admitting it as the model's own definition with one `member_added`
//    notice and zero refused operations or shell detours.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
    failAfterCleanup,
    hermeticGitEnv,
    liveLoop,
    liveTest as test,
    liveWorkspace,
    ResourceState,
    seedDemoFixture,
} from "@plurnk/plurnk-service/harness";

interface LogRow { op: string | null; origin: string; status_rx: number; rx: string; tx: string }
interface Definition { alias: string; origin: string; state: string; definition?: { glob?: string; provenance?: { kind?: string } } }

const REPORT = "build/report.json";
const TSCONFIG = "tsconfig.app.json";

test("{§tier-corpus} {§membership-auto-add} {§fs-write-surface} {§json-strictness} {§treesitter-runtime-gate} {§derivation-dedup-parallel} members: commented tsconfig.app.json derives as JSONC without warnings and scoped EDIT on untracked build/report.json auto-admits and updates it", { timeout: 600_000 }, async (t) => {
    const fixture = await seedDemoFixture("members-miss");
    const lifetime = new AsyncDisposableStack();
    lifetime.defer(fixture.cleanup);
    const cleanup = () => lifetime.disposeAsync();
    try {
        await writeFile(
            join(fixture.workspace, TSCONFIG),
            [
                "{",
                "  // Application compiler profile with comments + trailing comma",
                '  "compilerOptions": {',
                '    "target": "ES2024",',
                '    "strict": true,',
                "  },",
                "}",
                "",
            ].join("\n"),
        );
        const gitEnv = hermeticGitEnv();
        execFileSync("git", ["add", TSCONFIG], { cwd: fixture.workspace, env: gitEnv, stdio: "ignore" });
        execFileSync(
            "git",
            ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-q", "--no-verify", "-m", "chore: add tsconfig.app.json"],
            { cwd: fixture.workspace, env: gitEnv, stdio: "ignore" },
        );

        // Generated after the fixture's commit: on disk, untracked, not ignored, so not yet a member.
        await mkdir(join(fixture.workspace, "build"), { recursive: true });
        await writeFile(join(fixture.workspace, REPORT), JSON.stringify({ coverage: 87, verified: false }, null, 2) + "\n");

        const s = await liveWorkspace({ name: `demo-members-miss-${crypto.randomUUID()}`, projectRoot: fixture.workspace });
        lifetime.defer(s.cleanup);
        const loop = await liveLoop(s, 2, {
            prompt:
                `Read ${TSCONFIG} to check compilerOptions.target, and use plurnk.edit on untracked ${REPORT} `
                + "(without calling members or sh first) to change `\"verified\": false` to `\"verified\": true`. "
                + "Reply with both compilerOptions.target and the coverage percentage from build/report.json.",
            maxTurns: 8,
        }, { signal: t.signal });
        const rows = await s.db.test_log_entries_by_loop.all<LogRow>({ loop_id: loop.loopId });
        const targetOf = (row: LogRow): string => { try { return (JSON.parse(row.tx) as { target?: { raw?: string } }).target?.raw ?? ""; } catch { return ""; } };
        const problemOf = (row: LogRow): { type?: string; recovery?: string } => { try { return (JSON.parse(row.rx) as { problem?: { type?: string; recovery?: string } }).problem ?? {}; } catch { return {}; } };

        // Friction first: nothing is refused, and the untracked file is edited directly through plurnk.edit without shell detours.
        const refused = rows.filter((row) => row.origin === "model" && row.status_rx >= 400);
        assert.deepEqual(refused.map((row) => `${row.op} ${row.status_rx} ${targetOf(row)} ${problemOf(row).type ?? ""}`), [], "no operation was refused");
        const operations = rows.filter((row) => row.origin === "model").map((row) => `${row.op} ${targetOf(row)}`);
        assert.ok(operations.some((op) => op.startsWith("edit ") && op.endsWith(REPORT)), `the model edited ${REPORT}; operations ${JSON.stringify(operations)}`);
        assert.ok(!operations.some((op) => op.startsWith("sh ")), `the model did not detour through the shell; operations ${JSON.stringify(operations)}`);
        assert.deepEqual(await ResourceState.check(s.db), [], "the workspace stays lawful");

        const updatedReport = JSON.parse(await readFile(join(fixture.workspace, REPORT), "utf8")) as { coverage: number; verified: boolean };
        assert.deepEqual(updatedReport, { coverage: 87, verified: true });

        // Verify tsconfig.app.json materialized and derived as application/jsonc without failed disposition or warn notices.
        const tsconfigEntry = await s.db.crud_find_workspace_entry.get<{ id: number }>({
            workspace_id: s.workspaceId,
            scheme: "file",
            authority: "",
            pathname: TSCONFIG,
        });
        assert.ok(tsconfigEntry !== undefined, "tsconfig.app.json is a workspace member");
        const tsconfigDisp = await s.db.test_derivation_disposition.get<{ disposition: string }>({ entry_id: tsconfigEntry.id });
        assert.equal(tsconfigDisp?.disposition, "indexed", "commented tsconfig.app.json indexed cleanly as application/jsonc");

        const { definitions } = await s.invokeWorkspaceAction("workspace.members.list", {}) as { definitions: Definition[] };
        const admitted = definitions.find(({ alias }) => alias === REPORT);
        assert.ok(admitted, `scoped EDIT auto-admitted ${REPORT}; definitions ${JSON.stringify(definitions.map(({ alias }) => alias))}`);
        assert.equal(admitted.origin, "workspace");
        assert.equal(admitted.definition?.provenance?.kind, "model-proposal", "the admission carries the model's provenance");
        assert.equal(admitted.state, "active");
        const packets = await Promise.all(loop.turnIds.map((id) => s.db.test_get_packet.get<{ packet: string }>({ id })));
        assert.ok(packets.some((row) => row?.packet?.includes("member_added") === true), "the member_added notice reached a packet");
        assert.ok(
            !packets.some((row) => row?.packet?.includes("derivations failed") === true),
            "commented JSONC and partial log slices emitted zero derivation failure warnings",
        );

        assert.equal(loop.finalStatus, 200, "the loop concluded");
        assert.match(loop.lastContent, /ES2024/iu, "the reply reports compilerOptions.target");
        assert.match(loop.lastContent, /\b87\b/u, "the reply reports coverage=87");
        await cleanup();
    } catch (error) {
        return await failAfterCleanup(error, cleanup);
    }
});
