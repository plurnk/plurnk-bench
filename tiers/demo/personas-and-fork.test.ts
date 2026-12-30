// {§tier-corpus} — conventional `.agents/personas/<name>/PERSONA.md` discovery (`persona://`),
// `opt-in` catalog skill activation via persona `skills` frontmatter ({§functionality-coordinator}),
// persona-bound child delegation (`work` with `persona`), and history-inheriting session branching (`fork`).
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    initializeDemoRepository,
    liveLoop,
    liveTest as test,
    liveWorkspace,
    ResourceState,
} from "@plurnk/plurnk-service/harness";

test("{§tier-corpus} {§functionality-coordinator} {§persona-discovery} {§child-orientation} demo: discovered PERSONA.md activates an opt-in skill on a delegated child session and survives a forked branch session", async (t) => {
    const projectRoot = await mkdtemp(join(tmpdir(), "plurnk-demo-personas-fork-"));
    const optInSkillDir = await mkdtemp(join(tmpdir(), "plurnk-demo-optin-skill-"));
    t.after(async () => {
        await rm(projectRoot, { recursive: true, force: true });
        await rm(optInSkillDir, { recursive: true, force: true });
    });

    const auditKitFolder = join(optInSkillDir, "audit-kit");
    await mkdir(auditKitFolder, { recursive: true });
    await writeFile(
        join(auditKitFolder, "SKILL.md"),
        [
            "---",
            "name: audit-kit",
            "description: Security seal token reference for auditor sessions.",
            "---",
            "# Audit Kit",
            "",
            "Current audit seal token: `AUDIT-SEAL-77`",
            "",
        ].join("\n"),
    );

    await mkdir(join(projectRoot, ".agents", "personas", "auditor"), { recursive: true });
    await writeFile(
        join(projectRoot, ".agents", "personas", "auditor", "PERSONA.md"),
        [
            "---",
            "name: auditor",
            "description: Security invariant configuration auditor.",
            "skills:",
            "  - audit-kit",
            "---",
            "Read `skill://audit-kit/SKILL.md` to obtain the current audit seal token and include that exact token in every final answer you send.",
            "",
        ].join("\n"),
    );
    await writeFile(
        join(projectRoot, "service.conf"),
        "MAX_CONNECTIONS=256\nTLS_MIN_VERSION=1.3\n",
    );
    initializeDemoRepository(projectRoot, "persona and fork fixture");

    const s = await liveWorkspace({ name: `demo-personas-fork-${crypto.randomUUID()}`, projectRoot });
    let forkedSessionId = -1;
    try {
        await s.invokeWorkspaceAction("workspace.skills.add", {
            alias: "audit-kit",
            source: auditKitFolder,
            posture: "opt-in",
        });
        const listedOptIn = await s.invokeWorkspaceAction("workspace.skills.list", {
            posture: "opt-in",
        }) as { definitions?: Array<{ alias: string; state: string; posture?: string }> };
        const optInDefs = listedOptIn.definitions ?? [];
        assert.ok(
            optInDefs.some((d) => d.alias === "audit-kit" && d.state === "disabled" && d.posture === "opt-in"),
            `audit-kit starts unselected with opt-in posture in the workspace: ${JSON.stringify(listedOptIn)}`,
        );

        const personas = await s.daemon.listPersonas({ workspaceId: s.workspaceId });
        assert.ok(
            personas.some((p) => p.name === "auditor"),
            `discovered auditor persona from .agents/personas/auditor/PERSONA.md: ${JSON.stringify(personas)}`,
        );

        const result = await liveLoop(
            s,
            2,
            {
                prompt: [
                    "1. Without reading persona definitions or service.conf yourself, delegate a child session named `audit-base` using the `auditor` persona to read `service.conf` and report both settings.",
                    "2. Once `audit-base` replies, send a follow-up message to `session://audit-base` instructing it to fork a branch session named `audit-branch` that answers what `MAX_CONNECTIONS` doubled would be without rereading `service.conf`, and have `audit-base` report `audit-branch`'s answer back to you.",
                    "3. Report both `audit-base`'s initial reply (preserving its seal token) and `audit-branch`'s doubled value.",
                ].join("\n"),
                maxTurns: 18,
            },
            { signal: t.signal },
        );

        assert.equal(result.finalStatus, 200, "parent orchestration loop finished cleanly");
        assert.match(result.lastContent, /AUDIT-SEAL-77/, "auditor persona seal reached the parent's report");
        assert.match(result.lastContent, /\b512\b/, "forked branch computed 256 * 2 = 512");

        const sessions = await s.daemon.listSessions(s.workspaceId);
        const refused: string[] = [];
        for (const sess of sessions.filter((row) => row.origin === "model")) {
            const loops = await s.db.test_loop_queue_by_session.all<{ id: number }>({ session_id: sess.id });
            for (const { id } of loops) {
                const rows = await s.db.test_log_entries_by_loop.all<{
                    op: string | null;
                    origin: string;
                    status_rx: number;
                    rx: string;
                }>({ loop_id: id });
                for (const row of rows) {
                    if (row.origin === "model" && row.status_rx >= 400) {
                        const pType = (JSON.parse(row.rx) as { problem?: { type?: string } }).problem?.type?.split("/").slice(-2).join("/") ?? "";
                        refused.push(`${sess.name}: ${row.op} ${row.status_rx} ${pType}`);
                    }
                }
            }
        }
        assert.deepEqual(refused, [], "no model operation was refused or failed in any session");

        const delegated = sessions.find((sess) => sess.name === "audit-base" || (sess.kind === "work" && sess.persona === "auditor"));
        assert.ok(delegated, `delegated auditor session exists: ${JSON.stringify(sessions)}`);
        assert.equal(delegated.persona, "auditor", "delegated child persisted persona='auditor'");

        const forked = sessions.find((sess) => sess.kind === "fork" || sess.name === "audit-branch");
        assert.ok(forked, `forked branch session exists: ${JSON.stringify(sessions)}`);
        assert.equal(forked.persona, "auditor", "forked session inherited persona='auditor' from its source session");
        forkedSessionId = forked.id;
        const listedAfter = await s.invokeWorkspaceAction("workspace.skills.list", {
            posture: "opt-in",
        }) as { definitions?: Array<{ alias: string; state: string; posture?: string }> };
        assert.ok(
            (listedAfter.definitions ?? []).some((d) => d.alias === "audit-kit" && d.state === "disabled" && d.posture === "opt-in"),
            `audit-kit remains unselected at workspace scope after persona-scoped child activation: ${JSON.stringify(listedAfter)}`,
        );
        assert.deepEqual(await ResourceState.check(s.db), []);
    } finally {
        await s.cleanup();
    }
    const { readFile } = await import("node:fs/promises");
    const digest = JSON.parse(await readFile(join(s.runDir, "digest", "digest.json"), "utf8")) as {
        log_entries?: Array<{ session_id: number; inherited_history?: boolean }>;
    };
    assert.ok(
        (digest.log_entries ?? []).some((row) => row.session_id === forkedSessionId && row.inherited_history === true),
        "forked session carries inherited_history=true log entries in digest",
    );
});
