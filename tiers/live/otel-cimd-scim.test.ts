// {§tier-corpus} {§otel-module} {§observability-boundary} {§observed-span} {§auth-oauth} {§auth-configuration} {§client-oauth-pkce} {§acp-actor-directory}
// Real-daemon (`plurnk-service start`) OpenTelemetry GenAI v1.37+ OTLP HTTP trace & metric export,
// OAuth Client ID Metadata Document (`/auth/client-metadata.json` + `/auth/callback` PKCE shell),
// and RFC 7644 SCIM 2.0 `/acp/<workspace>/scim/v2/Users` `POST` + `PatchOp` `Operations` drill.

import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { gunzipSync } from "node:zlib";
import { PlurnkAcpClient } from "@plurnk/plurnk-acp/client";
import {
    assertZeroDigestFriction,
    liveTest as test,
    promptAndWaitForIdle,
    startLocalOidcServer,
    startServiceDaemon,
} from "../driver.ts";

test("{§tier-corpus} {§otel-module} {§observability-boundary} {§observed-span} {§auth-oauth} {§auth-configuration} {§client-oauth-pkce} {§acp-actor-directory} live: OTLP collector receives GenAI v1.37+ chat spans and histograms alongside OAuth CIMD and SCIM 2.0 PatchOp Operations", async (t) => {
    const idp = await startLocalOidcServer();
    t.after(() => idp.close());

    // Local OTLP/HTTP JSON collector capturing `/v1/traces` and `/v1/metrics` exports.
    const tracePayloads: string[] = [];
    const metricPayloads: string[] = [];
    const otlpServer = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const raw = Buffer.concat(chunks);
        const decoded = req.headers["content-encoding"] === "gzip" ? gunzipSync(raw) : raw;
        const text = decoded.toString("utf8");
        const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
        if (pathname === "/v1/traces") {
            tracePayloads.push(text);
            res.writeHead(200, { "content-type": "application/json" }).end("{}");
            return;
        }
        if (pathname === "/v1/metrics") {
            metricPayloads.push(text);
            res.writeHead(200, { "content-type": "application/json" }).end("{}");
            return;
        }
        res.writeHead(404).end();
    });
    await new Promise<void>((resolveListen) => otlpServer.listen(0, "127.0.0.1", resolveListen));
    t.after(() => new Promise<void>((resolveClose) => otlpServer.close(() => resolveClose())));
    const otlpPort = (otlpServer.address() as AddressInfo).port;
    const otlpEndpoint = `http://127.0.0.1:${otlpPort}`;

    const clientId = "plurnk-otel-cimd-tier";
    const daemon = await startServiceDaemon({
        label: "live-otel-cimd-scim",
        env: {
            PLURNK_AUTH_ISSUER: idp.issuer,
            PLURNK_AUTH_CLIENT_ID: clientId,
            PLURNK_AUTH_AUDIENCE: clientId,
            PLURNK_AUTH_USERS: "operator",
            OTEL_SERVICE_NAME: "plurnk-tier-otel",
            OTEL_TRACES_EXPORTER: "otlp",
            OTEL_METRICS_EXPORTER: "otlp",
            OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
            OTEL_EXPORTER_OTLP_ENDPOINT: otlpEndpoint,
            OTEL_BSP_SCHEDULE_DELAY: "100",
            OTEL_METRIC_EXPORT_INTERVAL: "250",
        },
    });
    t.after(async () => {
        await daemon.stopAndFinalize();
    });

    // 1. OAuth Client ID Metadata Document (CIMD) & zero-inline-script PKCE callback shell.
    const cimdRes = await fetch(`${daemon.origin}/auth/client-metadata.json`);
    assert.equal(cimdRes.status, 200);
    assert.match(cimdRes.headers.get("cache-control") ?? "", /no-store/iu);
    const cimd = (await cimdRes.json()) as {
        client_id: string;
        client_name: string;
        redirect_uris: string[];
        grant_types: string[];
        token_endpoint_auth_method: string;
    };
    assert.equal(cimd.client_id, `${daemon.origin}/auth/client-metadata.json`);
    assert.equal(cimd.client_name, "Plurnk");
    assert.deepEqual(cimd.redirect_uris, [`${daemon.origin}/auth/callback`]);
    assert.equal(cimd.token_endpoint_auth_method, "none");
    assert.ok(cimd.grant_types.includes("authorization_code"));

    const cbRes = await fetch(`${daemon.origin}/auth/callback`);
    assert.equal(cbRes.status, 200);
    assert.match(cbRes.headers.get("content-security-policy") ?? "", /script-src 'self'/iu);
    const cbHtml = await cbRes.text();
    assert.match(cbHtml, /\/auth\/callback\.js/u);

    // 2. Authenticate over ACPv2 and create a workspace, then exercise RFC 7644 SCIM 2.0 `/scim/v2/Users` + `PatchOp` `Operations`.
    const token = idp.signJwt({ sub: "operator", aud: clientId, scope: "openid profile email" });
    const client = new PlurnkAcpClient({
        url: daemon.url,
        transport: "http",
        headers: { authorization: `Bearer ${token}` },
    });
    t.after(() => client.close());

    const workspaceName = `scim-otel-${crypto.randomUUID().slice(0, 8)}`;
    const session = await client.ensureSession({
        cwd: tmpdir(),
        workspaceName,
        sessionName: "main",
        projectRoot: null,
    });

    const scimBase = `${daemon.origin}/acp/${encodeURIComponent(workspaceName)}/scim/v2/Users`;
    const createUserRes = await fetch(scimBase, {
        method: "POST",
        headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/scim+json",
        },
        body: JSON.stringify({
            schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
            id: "reviewer-1",
            userName: "ada",
            displayName: "Ada Reviewer",
            active: true,
            roles: [{ value: "member", primary: true }],
        }),
    });
    assert.equal(createUserRes.status, 201, `SCIM POST failed: ${await createUserRes.clone().text()}`);
    assert.match(createUserRes.headers.get("content-type") ?? "", /application\/scim\+json/iu);

    const patchRes = await fetch(`${scimBase}/reviewer-1`, {
        method: "PATCH",
        headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/scim+json",
        },
        body: JSON.stringify({
            schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
            Operations: [
                { op: "replace", path: "displayName", value: "Ada Lead Steward" },
                { op: "replace", path: "roles", value: [{ value: "steward", primary: true }] },
            ],
        }),
    });
    assert.equal(patchRes.status, 200, `SCIM PatchOp failed: ${await patchRes.clone().text()}`);
    const patchedUser = (await patchRes.json()) as {
        displayName: string;
        roles?: ReadonlyArray<{ value: string }>;
    };
    assert.equal(patchedUser.displayName, "Ada Lead Steward");
    assert.equal(patchedUser.roles?.[0]?.value, "steward");

    // 3. Drive one real-model prompt so GenAI v1.37+ `invoke_agent`, `chat`, and `execute_tool` spans + histograms record.
    const loopRes = await promptAndWaitForIdle(client, {
        sessionId: session.sessionId,
        prompt: [{ type: "text", text: "Reply with the exact word OTEL_VERIFIED." }],
    });
    assert.equal(loopRes.stopReason, "end_turn");

    // Stopping the daemon flushes `TracerProvider.shutdown()` and `MeterProvider.shutdown()` to our OTLP collector.
    await daemon.stopAndFinalize();
    assertZeroDigestFriction(daemon.runDir, { minModelRequests: 1 });

    const allTraces = tracePayloads.join("\n");
    const allMetrics = metricPayloads.join("\n");
    assert.ok(tracePayloads.length >= 1, "OTLP collector received /v1/traces payloads");
    assert.ok(metricPayloads.length >= 1, "OTLP collector received /v1/metrics payloads");
    assert.match(allTraces, /"plurnk-tier-otel"/u, "exported OTLP resource carries OTEL_SERVICE_NAME");
    assert.match(allTraces, /"gen_ai\.operation\.name"/u, "exported OTLP spans carry gen_ai.operation.name");
    assert.match(allTraces, /"chat"/u, "exported OTLP spans include GenAI chat operation");
    assert.match(allTraces, /"gen_ai\.request\.model"/u, "exported OTLP spans carry gen_ai.request.model");
    assert.match(allTraces, /"gen_ai\.usage\.input_tokens"/u, "exported OTLP spans carry gen_ai.usage.input_tokens");
    assert.match(allMetrics, /"gen_ai\.client\.token\.usage"/u, "exported OTLP metrics carry gen_ai.client.token.usage histogram");
    assert.match(allMetrics, /"gen_ai\.client\.operation\.duration"/u, "exported OTLP metrics carry gen_ai.client.operation.duration histogram");
});
