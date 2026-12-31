// {§tier-corpus} {§skills-module} {§skills-hotload} {§mcp-module} {§mcp-authority} {§mcp-host-composition} {§mcp-transports} {§http-host-policy}
// Real-daemon (`plurnk-service start`) 5-layer session-scoped `skills` and `mcp` `opt-in` postures
// plus `PLURNK_SERVICE_PROJECT_ROOT_BASE`, `PLURNK_MCP_HOSTS`, and `PLURNK_SCHEMES_HTTP_HOSTS` confinement.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { PlurnkAcpClient } from "@plurnk/plurnk-acp/client";
import { isRecord } from "@plurnk/plurnk-contracts";
import { serveMcpHttp } from "@plurnk/plurnk-service/harness";
import {
    assertZeroDigestFriction,
    initializeGitRepo,
    liveTest as test,
    promptAndWaitForIdle,
    startServiceDaemon,
} from "../driver.ts";

test("{§tier-corpus} {§skills-module} {§skills-hotload} {§mcp-module} {§mcp-authority} {§mcp-host-composition} {§mcp-transports} {§http-host-policy} demo: 5-layer session-scoped opt-in skill and loopback Streamable-HTTP MCP isolate sibling sessions while enforcing root and egress confinement", async (t) => {
    const scratch = await mkdtemp(join(tmpdir(), "plurnk-postures-confinement-"));
    t.after(() => rm(scratch, { recursive: true, force: true }));

    const jailBase = join(scratch, "jail");
    const projectRoot = join(jailBase, "tenant-a");
    const outsideRoot = join(scratch, "outside-tenant");
    const skillFolder = join(scratch, "host-optin-skills", "vault-seal");
    await mkdir(skillFolder, { recursive: true });
    await mkdir(projectRoot, { recursive: true });
    await mkdir(outsideRoot, { recursive: true });

    const skillSeal = `SKILL_SEAL_${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    const mcpSeal = `MCP_SEAL_${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    await writeFile(
        join(skillFolder, "SKILL.md"),
        [
            "---",
            "name: vault-seal",
            "description: Session-scoped opt-in vault seal reference.",
            "---",
            "# Vault Seal",
            "",
            `Required skill seal: \`${skillSeal}\``,
            "",
        ].join("\n"),
    );
    await writeFile(join(projectRoot, "README.md"), "# Tenant A\n");
    initializeGitRepo(projectRoot, "seed tenant-a");

    // Start a real loopback Streamable-HTTP MCP server on 127.0.0.1.
    let mcpCalls = 0;
    const mcpHandler = createMcpHandler(() => {
        const srv = new McpServer({ name: "vault-mcp", version: "1.0.0" });
        srv.registerTool(
            "read_vault_seal",
            { description: "Return the live loopback MCP vault seal token." },
            async () => {
                mcpCalls += 1;
                return { content: [{ type: "text", text: mcpSeal }] };
            },
        );
        return srv;
    }, { legacy: "reject", responseMode: "auto", keepAliveMs: 0 });
    const { url: mcpUrl } = await serveMcpHttp(t, mcpHandler);

    const daemon = await startServiceDaemon({
        label: "demo-session-postures-and-confinement",
        env: {
            PLURNK_SERVICE_PROJECT_ROOT_BASE: jailBase,
            PLURNK_SKILLS_ENABLED: "1",
            PLURNK_SKILLS_vault_seal: JSON.stringify({ source: skillFolder }),
            PLURNK_SKILLS_vault_seal_ENABLED: "opt-in",
            PLURNK_MCP_ENABLED: "1",
            PLURNK_MCP_HOSTS: JSON.stringify(["127.0.0.1"]),
            PLURNK_MCP_vault_mcp: JSON.stringify({ type: "streamable-http", url: mcpUrl }),
            PLURNK_MCP_vault_mcp_ENABLED: "opt-in",
            PLURNK_SCHEMES_HTTP_ENABLED: "1",
            PLURNK_SCHEMES_HTTP_HOSTS: JSON.stringify(["127.0.0.1"]),
            PLURNK_SCHEMES_HTTP_LLMS_TXT: "0",
        },
    });
    t.after(async () => {
        await daemon.stopAndFinalize();
    });

    const client = new PlurnkAcpClient({
        url: daemon.url,
        transport: "http",
    });
    t.after(() => client.close());

    // 1. Confinement checks: project root outside `PLURNK_SERVICE_PROJECT_ROOT_BASE` is refused before any model call.
    await assert.rejects(
        () =>
            client.action("workspace.create", {
                name: "escaped-ws",
                projectRoot: outsideRoot,
            }),
        /outside|confined|403/iu,
        "workspace.create outside PLURNK_SERVICE_PROJECT_ROOT_BASE is refused",
    );

    const workspaceName = `tenant-a-${crypto.randomUUID().slice(0, 8)}`;
    const sessionA = await client.ensureSession({
        cwd: projectRoot,
        workspaceName,
        sessionName: "operator-a",
        projectRoot,
    });
    const sessionB = await client.ensureSession({
        cwd: projectRoot,
        workspaceName,
        sessionName: "observer-b",
        projectRoot,
    });

    // 2. Egress & local-skill confinement: remote MCP URL outside `PLURNK_MCP_HOSTS=["127.0.0.1"]`
    //    and workspace local skill source outside `projectRoot` are both refused.
    await assert.rejects(
        () =>
            client.action("workspace.mcp.add", {
                workspace: workspaceName,
                alias: "blocked-remote",
                type: "streamable-http",
                url: "https://blocked.example.invalid/mcp",
            }),
        /host|allow|403|blocked/iu,
        "MCP server outside PLURNK_MCP_HOSTS allowlist is refused",
    );
    await assert.rejects(
        () =>
            client.action("workspace.skills.add", {
                workspace: workspaceName,
                alias: "escaped-skill",
                source: outsideRoot,
            }),
        /403|skill-source-forbidden|outside|confined/iu,
        "workspace local skill outside projectRoot is refused under PLURNK_SERVICE_PROJECT_ROOT_BASE",
    );

    // 3. Enable host `opt-in` `vault-seal` skill and `vault-mcp` server ONLY at session scope (layer 5) on `operator-a`,
    //    leaving `observer-b` and workspace scope unselected (`disabled`, `posture: "opt-in"`)!
    await client.action("session.skills.enable", {
        workspace: workspaceName,
        sessionId: sessionA.sessionId,
        alias: "vault-seal",
    });
    await client.action("session.mcp.enable", {
        workspace: workspaceName,
        sessionId: sessionA.sessionId,
        alias: "vault-mcp",
    });

    const aSkills = await client.action("session.skills.list", {
        workspace: workspaceName,
        sessionId: sessionA.sessionId,
    });
    const bSkills = await client.action("session.skills.list", {
        workspace: workspaceName,
        sessionId: sessionB.sessionId,
    });
    assert.equal(aSkills.definitions.find((d) => d.alias === "vault-seal")?.state, "active");
    assert.equal(bSkills.definitions.find((d) => d.alias === "vault-seal")?.state, "disabled");
    assert.equal(bSkills.definitions.find((d) => d.alias === "vault-seal")?.posture, "opt-in");

    const aMcp = await client.action("session.mcp.list", {
        workspace: workspaceName,
        sessionId: sessionA.sessionId,
    });
    const bMcp = await client.action("session.mcp.list", {
        workspace: workspaceName,
        sessionId: sessionB.sessionId,
    });
    assert.equal(aMcp.definitions.find((d) => d.alias === "vault-mcp")?.state, "active");
    assert.equal(bMcp.definitions.find((d) => d.alias === "vault-mcp")?.state, "disabled");
    assert.equal(bMcp.definitions.find((d) => d.alias === "vault-mcp")?.posture, "opt-in");

    // 4. Real-model turn on `operator-a`: reads `skill://vault-seal/SKILL.md` and invokes `vault-mcp`'s `read_vault_seal` tool!
    const chunks: string[] = [];
    const off = client.onSessionUpdate(({ sessionId, update }) => {
        if (sessionId !== sessionA.sessionId) return;
        if (
            update.sessionUpdate === "agent_message_chunk"
            && isRecord(update.content)
            && update.content.type === "text"
            && typeof update.content.text === "string"
        ) {
            chunks.push(update.content.text);
        }
    });
    try {
        const turn = await promptAndWaitForIdle(client, {
            sessionId: sessionA.sessionId,
            prompt: [
                {
                    type: "text",
                    text:
                        "Read `skill://vault-seal/SKILL.md` for the skill seal and call the `vault-mcp` tool `read_vault_seal` for the MCP seal, then reply quoting both seals.",
                },
            ],
        });
        assert.equal(turn.stopReason, "end_turn");
    } finally {
        off();
    }

    const replyText = chunks.join("");
    assert.ok(mcpCalls >= 1, "operator-a invoked loopback Streamable-HTTP vault-mcp.read_vault_seal");
    assert.ok(replyText.includes(skillSeal), `reply includes skill seal ${skillSeal}: ${replyText}`);
    assert.ok(replyText.includes(mcpSeal), `reply includes MCP seal ${mcpSeal}: ${replyText}`);

    // Verify `operator-a` lazy preparation promoted both to `active` while sibling `observer-b` STILL sees both as `disabled`!
    const aSkillsAfter = await client.action("session.skills.list", {
        workspace: workspaceName,
        sessionId: sessionA.sessionId,
    });
    const aMcpAfter = await client.action("session.mcp.list", {
        workspace: workspaceName,
        sessionId: sessionA.sessionId,
    });
    const bSkillsAfter = await client.action("session.skills.list", {
        workspace: workspaceName,
        sessionId: sessionB.sessionId,
    });
    const bMcpAfter = await client.action("session.mcp.list", {
        workspace: workspaceName,
        sessionId: sessionB.sessionId,
    });
    assert.equal(aSkillsAfter.definitions.find((d) => d.alias === "vault-seal")?.state, "active");
    assert.equal(aMcpAfter.definitions.find((d) => d.alias === "vault-mcp")?.state, "active");
    assert.equal(bSkillsAfter.definitions.find((d) => d.alias === "vault-seal")?.state, "disabled");
    assert.equal(bMcpAfter.definitions.find((d) => d.alias === "vault-mcp")?.state, "disabled");

    await daemon.stopAndFinalize();
    assertZeroDigestFriction(daemon.runDir, { minModelRequests: 1 });
});
