// {§tier-corpus} — inbound Streamable HTTP `/mcp/<workspace>/<session>` server surface:
// cold non-mutating AI Catalog (`/.well-known/ai-catalog.json`), SEP-2127 Server Card (`/server-card`),
// `tools/list`, and `resources/list`, singular task-backed `send` delegation,
// lazy workspace/session materialization on first `send`, `resources/subscribe` (`notifications/resources/updated`
// when a real model loop mutates the subscribed resource), and `resources/read`.
import assert from "node:assert/strict";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
    bindListener,
    Daemon,
    DEFAULT_MIMETYPES,
    liveProvider,
    liveRun,
    liveTest as test,
    openMigrated,
    waitFor,
} from "@plurnk/plurnk-service/harness";

test("{§tier-corpus} {§mcp-http-server} {§mcp-server-card} {§mcp-tasks} {§mcp-subscriptions} live: inbound /mcp/<workspace>/<session> serves AI Catalog, Server Cards, tools/call, resources/read, and live resource subscriptions across a model loop", async (t) => {
    const run = await liveRun("live-mcp-inbound");
    const db = await openMigrated(run.dbPath);
    const http = await bindListener();
    const provider = await liveProvider();
    const daemon = new Daemon({
        db,
        dbPath: run.dbPath,
        provider,
        mimetypes: DEFAULT_MIMETYPES,
        http,
        hostPaths: run.hostPaths,
    });

    try {
        await daemon.start();
        const { port } = http.httpAddress();
        const wsName = `inbound-ws-${crypto.randomUUID().slice(0, 8)}`;
        const sessionName = "agent";
        const baseUrl = `http://127.0.0.1:${port}`;
        const endpointUrl = `${baseUrl}/mcp/${wsName}/${sessionName}`;

        const catalogRes = await fetch(`${baseUrl}/.well-known/ai-catalog.json`);
        assert.equal(catalogRes.status, 200);
        assert.match(catalogRes.headers.get("content-type") ?? "", /^application\/ai-catalog\+json\b/);
        const catalogEtag = catalogRes.headers.get("etag");
        assert.ok(catalogEtag, "ai-catalog.json serves strong ETag");
        const catalogBody = (await catalogRes.json()) as {
            specVersion?: string;
            entries?: Array<{ type?: string; url?: string }>;
        };
        assert.equal(catalogBody.specVersion, "1.0");
        assert.equal(
            catalogBody.entries?.some(
                (entry) =>
                    entry.type === "application/mcp-server-card+json" &&
                    entry.url === `${baseUrl}/mcp/server-card`,
            ),
            true,
            "ai-catalog.json advertises root /mcp/server-card",
        );
        const catalog304 = await fetch(`${baseUrl}/.well-known/ai-catalog.json`, {
            headers: { "If-None-Match": catalogEtag },
        });
        assert.equal(catalog304.status, 304);

        const cardUrl = `${endpointUrl}/server-card`;
        const cardRes = await fetch(cardUrl);
        assert.equal(cardRes.status, 200);
        assert.match(cardRes.headers.get("content-type") ?? "", /^application\/mcp-server-card\+json\b/);
        const cardEtag = cardRes.headers.get("etag");
        assert.ok(cardEtag, "scoped /server-card serves strong ETag");
        const cardBody = (await cardRes.json()) as {
            name?: string;
            remotes?: Array<{ type?: string; url?: string; supportedProtocolVersions?: string[] }>;
        };
        assert.equal(cardBody.name, "xyz.plurnk/plurnk");
        assert.equal(
            cardBody.remotes?.some(
                (remote) =>
                    remote.type === "streamable-http" &&
                    remote.url === endpointUrl &&
                    remote.supportedProtocolVersions?.includes("2026-07-28"),
            ),
            true,
            "scoped /server-card advertises exact Streamable HTTP endpoint",
        );
        const card304 = await fetch(cardUrl, { headers: { "If-None-Match": cardEtag } });
        assert.equal(card304.status, 304);

        const mcpClient = new Client(
            { name: "tier-mcp-inbound", version: "1.0.0" },
            { versionNegotiation: { mode: "auto" } },
        );
        const transport = new StreamableHTTPClientTransport(new URL(endpointUrl));
        await mcpClient.connect(transport);
        t.after(() => mcpClient.close());

        const { tools } = await mcpClient.listTools();
        assert.deepEqual(
            tools.map((tool) => tool.name),
            ["send"],
            "inbound /mcp exposes only the singular send delegation tool",
        );
        const sendProps = (tools[0]?.inputSchema as { properties?: Record<string, unknown> } | undefined)?.properties ?? {};
        assert.equal("session" in sendProps, false, "pinned /mcp/<ws>/<session> omits the session parameter");

        const { resources } = await mcpClient.listResources();
        const resourceUris = new Set(resources.map((r) => r.uri));
        assert.equal(resourceUris.has("mcp:///plurnk.md"), false, "retired VM tool catalog resource is absent");
        assert.ok(resourceUris.has("plurnk:///status.json"));
        assert.ok(resourceUris.has("plurnk:///recent.json"));

        // Cold discovery must never auto-create workspaces or sessions.
        const coldWorkspaces = await daemon.listWorkspaces();
        assert.equal(
            coldWorkspaces.some((entry) => entry.name === wsName),
            false,
            "cold discovery does not materialize workspace before first send",
        );

        // Open a 2026-07-28 `subscriptions/listen` stream for `workspace:///state.md`.
        const updatedUris: string[] = [];
        mcpClient.setNotificationHandler("notifications/resources/updated", (notification) => {
            updatedUris.push(notification.params.uri);
        });
        const subscription = await mcpClient.listen({
            resourceSubscriptions: ["workspace:///state.md"],
        });
        t.after(() => subscription.close());

        // Drive one real model loop through inbound MCP `send`, lazily creating workspace and session.
        const sendResult = await mcpClient.callTool({
            name: "send",
            arguments: {
                text: "Write `STAGE=OMEGA` to `workspace:///state.md` and reply confirming it.",
            },
        });
        assert.notEqual(sendResult.isError, true, `send tool succeeded: ${JSON.stringify(sendResult)}`);

        const workspaces = await daemon.listWorkspaces();
        const ws = workspaces.find((entry) => entry.name === wsName);
        assert.ok(ws, "first /mcp send created the named workspace");
        const sessions = await daemon.listSessions(ws.id);
        const session = sessions.find((entry) => entry.name === sessionName);
        assert.ok(session, "first /mcp send created the named session");

        await waitFor(
            () => updatedUris.filter((uri) => uri === "workspace:///state.md"),
            (items) => items.length >= 1,
            { timeoutMs: 10_000 },
        );

        const readBack = await mcpClient.readResource({ uri: "workspace:///state.md" });
        const text = readBack.contents
            .map((item) => ("text" in item && typeof item.text === "string" ? item.text : ""))
            .join("");
        assert.match(text, /STAGE=OMEGA/);

        const statusRead = await mcpClient.readResource({ uri: "plurnk:///status.json" });
        const statusJson = statusRead.contents
            .map((item) => ("text" in item && typeof item.text === "string" ? item.text : ""))
            .join("");
        assert.match(statusJson, new RegExp(`"${sessionName}"`));
    } finally {
        await daemon.stop();
        await http.close();
        await db.close();
        run.finish();
    }
});
