// {§swebench-evaluator} Host orchestration runs every container in no-network mode,
// bridging host-loopback ports and proxying remote model origins over owner-only Unix sockets in /var/lib/plurnk.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { closeSync, constants, createWriteStream, existsSync, openSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, request as httpRequest, type IncomingMessage, type Server as HttpServer } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect, createServer as createNetServer, type Server as NetServer, type Socket } from "node:net";
import { join } from "node:path";
import { finished } from "node:stream/promises";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import type { CandidateExit } from "./run.ts";
import { acquireLoopbackSlotLeases, type SlotLeaseSet } from "./slot-lease.ts";

export interface ModelProxyRoute {
    readonly upstreamOrigin: string;
    readonly credentialEnv?: string;
    readonly credentialValue?: string;
}

export interface ContainerRequest {
    trial: string;
    runtime: string;
    repository: string;
    agent: string;
    image: string;
    cpus: number;
    memoryMb: number;
    loopbackPorts?: number[];
    modelProxies?: readonly ModelProxyRoute[];
    preflight: boolean;
    argv: string[];
    env: NodeJS.ProcessEnv;
}

export const isLoopbackHost = (hostname: string): boolean =>
    hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]";

export function loopbackPorts(env: NodeJS.ProcessEnv, urls: (string | undefined)[] = []): number[] {
    const model = env.PLURNK_MODEL?.toLowerCase();
    const child = env.PLURNK_MODEL_CHILD?.toLowerCase();
    const candidates = [...urls];
    for (const [key, value] of Object.entries(env)) {
        if (!value) continue;
        if (key.startsWith("PLURNK_BASEURL_")) {
            const alias = key.slice("PLURNK_BASEURL_".length).toLowerCase();
            if (!model || alias === model || alias === child) candidates.push(value);
        } else if (/^(?:PLURNK_PROVIDERS_PROVIDER_[A-Z0-9_]+|[A-Z0-9_]+)_BASE_URL$/.test(key)) {
            candidates.push(value);
        }
    }
    const ports = new Set<number>();
    for (const candidate of candidates) {
        if (!candidate) continue;
        let url: URL;
        try { url = new URL(candidate); } catch { continue; }
        if ((url.protocol === "http:" || url.protocol === "https:") && isLoopbackHost(url.hostname)) {
            const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
            if (Number.isInteger(port) && port >= 1 && port <= 65535) ports.add(port);
        }
    }
    return [...ports].sort((a, b) => a - b);
}

export function remoteModelProxies(
    urls: readonly (string | undefined)[],
    credentialEnv?: string,
    credentialValue?: string,
): ModelProxyRoute[] {
    const seen = new Set<string>();
    const out: ModelProxyRoute[] = [];
    for (const candidate of urls) {
        if (!candidate) continue;
        let url: URL;
        try { url = new URL(candidate); } catch { continue; }
        if ((url.protocol !== "http:" && url.protocol !== "https:") || isLoopbackHost(url.hostname)) continue;
        if (seen.has(url.origin)) continue;
        seen.add(url.origin);
        out.push({
            upstreamOrigin: url.origin,
            ...(credentialEnv ? { credentialEnv } : {}),
            ...(credentialValue ? { credentialValue } : {}),
        });
    }
    return out;
}

const HOP_BY_HOP = new Set([
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "host",
]);

const AUTH_HEADERS = ["authorization", "x-api-key", "x-goog-api-key", "api-key"] as const;

const defaultHarborPython = (): string => {
    const configured = process.env.PLURNK_SWEBENCH_HARBOR_PYTHON;
    if (configured && configured !== "python") return configured;
    const cached = join(import.meta.dirname, "..", ".cache", "swebench", "venv", "bin", "python");
    return existsSync(cached) ? cached : (configured ?? "python");
};

const replaceToken = (value: string | string[], token: string, secret: string): string | string[] =>
    Array.isArray(value)
        ? value.map((entry) => entry.replaceAll(token, secret))
        : value.replaceAll(token, secret);

const hasCapabilityToken = (req: IncomingMessage, parsedUrl: URL, token: string): boolean => {
    if (parsedUrl.searchParams.get("key") === token) return true;
    for (const name of AUTH_HEADERS) {
        const header = req.headers[name];
        if (typeof header === "string" && header.includes(token)) return true;
        if (Array.isArray(header) && header.some((item) => item.includes(token))) return true;
    }
    return false;
};

const createHostModelProxyServer = (
    upstreamOrigin: string,
    token: string | undefined,
    secret: string | undefined,
    sockets: Set<Socket>,
): HttpServer => {
    const originUrl = new URL(upstreamOrigin);
    if (originUrl.protocol !== "http:" && originUrl.protocol !== "https:" || isLoopbackHost(originUrl.hostname)) {
        throw new Error(`Model proxy upstreamOrigin must be a non-loopback http(s) origin: ${upstreamOrigin}`);
    }
    const server = createHttpServer((req, res) => {
        const targetUrl = new URL(req.url ?? "/", originUrl);
        if (token !== undefined && secret !== undefined) {
            if (!hasCapabilityToken(req, targetUrl, token)) {
                res.writeHead(403, { "content-type": "application/json" });
                res.end(JSON.stringify({ error: { message: "Model proxy capability token required" } }));
                return;
            }
            if (targetUrl.searchParams.get("key") === token) {
                targetUrl.searchParams.set("key", secret);
            }
        }
        const headers: Record<string, string | string[]> = {};
        for (const [key, value] of Object.entries(req.headers)) {
            const lower = key.toLowerCase();
            if (HOP_BY_HOP.has(lower) || value === undefined) continue;
            headers[key] = token !== undefined && secret !== undefined
                ? replaceToken(value, token, secret)
                : value;
        }
        headers["accept-encoding"] = "identity";
        const requestFn = targetUrl.protocol === "https:" ? httpsRequest : httpRequest;
        const upstreamReq = requestFn(targetUrl, { method: req.method, headers }, (upstreamRes) => {
            const outHeaders: Record<string, string | string[]> = {};
            const encoding = upstreamRes.headers["content-encoding"]?.toLowerCase();
            for (const [key, value] of Object.entries(upstreamRes.headers)) {
                const lower = key.toLowerCase();
                if (HOP_BY_HOP.has(lower) || lower === "content-encoding" || lower === "content-length" || value === undefined) {
                    if (lower === "content-length" && !encoding && value !== undefined) outHeaders[key] = value;
                    continue;
                }
                outHeaders[key] = value;
            }
            res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.statusMessage, outHeaders);
            res.flushHeaders();
            const source = encoding === "gzip"
                ? upstreamRes.pipe(createGunzip())
                : encoding === "br"
                    ? upstreamRes.pipe(createBrotliDecompress())
                    : encoding === "deflate"
                        ? upstreamRes.pipe(createInflate())
                        : upstreamRes;
            source.on("error", () => res.destroy());
            source.pipe(res);
        });
        upstreamReq.on("socket", (socket) => {
            if (!sockets.has(socket)) {
                socket.setNoDelay(true);
                sockets.add(socket);
                socket.once("close", () => sockets.delete(socket));
            }
        });
        upstreamReq.on("error", (error) => {
            if (!res.headersSent) {
                res.writeHead(502, { "content-type": "application/json" });
                res.end(JSON.stringify({ error: { message: error.message } }));
            } else {
                res.destroy();
            }
        });
        req.on("aborted", () => upstreamReq.destroy());
        res.on("close", () => {
            if (!res.writableEnded) upstreamReq.destroy();
        });
        req.pipe(upstreamReq);
    });
    server.on("connection", (socket) => {
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
    });
    return server;
};

const renderModelProxyScript = (routes: ReadonlyArray<readonly [string, string]>): string => [
    'import { request as httpRequest } from "node:http";',
    'import { Readable } from "node:stream";',
    `const routes = new Map(${JSON.stringify(routes)});`,
    "const originalFetch = globalThis.fetch.bind(globalThis);",
    "const NULL_BODY_STATUS = new Set([101, 204, 205, 304]);",
    "globalThis.fetch = async (input, init) => {",
    '    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url;',
    "    let url;",
    "    try { url = new URL(rawUrl); } catch { return originalFetch(input, init); }",
    "    const socketPath = routes.get(url.origin);",
    "    if (!socketPath) return originalFetch(input, init);",
    "    const req = new Request(input, init);",
    "    req.signal?.throwIfAborted();",
    "    const body = req.body ? Buffer.from(await req.arrayBuffer()) : undefined;",
    "    const headers = Object.fromEntries(req.headers.entries());",
    '    if (body !== undefined) headers["content-length"] = String(body.byteLength);',
    "    return await new Promise((resolve, reject) => {",
    "        const clientReq = httpRequest({",
    "            socketPath,",
    "            path: url.pathname + url.search,",
    "            method: req.method,",
    "            headers,",
    "        }, (res) => {",
    "            const status = res.statusCode ?? 502;",
    "            const resHeaders = new Headers();",
    "            for (const [k, v] of Object.entries(res.headers)) {",
    "                if (Array.isArray(v)) for (const item of v) resHeaders.append(k, item);",
    "                else if (v !== undefined) resHeaders.set(k, v);",
    "            }",
    "            const stream = NULL_BODY_STATUS.has(status) ? null : Readable.toWeb(res);",
    "            resolve(new Response(stream, {",
    "                status,",
    '                statusText: res.statusMessage ?? "",',
    "                headers: resHeaders,",
    "            }));",
    "        });",
    "        const onAbort = () => {",
    '            clientReq.destroy(req.signal?.reason instanceof Error ? req.signal.reason : new DOMException("The operation was aborted.", "AbortError"));',
    "        };",
    '        req.signal?.addEventListener("abort", onAbort, { once: true });',
    '        clientReq.once("close", () => req.signal?.removeEventListener("abort", onAbort));',
    '        clientReq.once("error", reject);',
    "        if (body !== undefined) clientReq.end(body);",
    "        else clientReq.end();",
    "    });",
    "};",
].join("\n") + "\n";

export async function runContainer(request: ContainerRequest, {
    signal, timeoutMs, python = defaultHarborPython(),
    script = join(import.meta.dirname, "container.py"),
    extra,
    slotRoot,
    disableSlotLease = false,
    onSlotAcquired,
}: {
    signal?: AbortSignal;
    timeoutMs?: number;
    python?: string;
    script?: string;
    extra?: Readonly<Record<string, unknown>>;
    slotRoot?: string;
    disableSlotLease?: boolean;
    onSlotAcquired?: () => void;
} = {}): Promise<CandidateExit> {
    signal?.throwIfAborted();
    const ports = request.preflight ? [] : (request.loopbackPorts ?? loopbackPorts(request.env));
    const proxies = request.preflight ? [] : [...(request.modelProxies ?? [])];
    if (!request.preflight && ports.length === 0 && proxies.length === 0) {
        throw new Error("A non-preflight container run requires a loopback port or model proxy route");
    }
    let agentFd: number | undefined;
    let slotLeases: SlotLeaseSet | undefined;
    const bridges: Array<NetServer | HttpServer> = [];
    const sockets = new Set<Socket>();
    const socketFiles: string[] = [];
    try {
        if (ports.length > 0 && !disableSlotLease) {
            slotLeases = await acquireLoopbackSlotLeases(ports, { signal, slotRoot });
        }
        onSlotAcquired?.();
        const containerEnv: NodeJS.ProcessEnv = { ...request.env };
        if (ports.length > 0 || proxies.length > 0) {
            // Address the trial's agent directory via /proc/self/fd so host path length never hits UNIX_PATH_MAX.
            agentFd = openSync(request.agent, constants.O_RDONLY | constants.O_DIRECTORY);
        }
        if (ports.length > 0 && agentFd !== undefined) {
            for (const port of ports) {
                const sockName = `loopback-${port}.sock`;
                socketFiles.push(sockName);
                rmSync(join(request.agent, sockName), { force: true });
                const server = createNetServer((client) => {
                    const upstream = connect({ host: "127.0.0.1", port });
                    sockets.add(client);
                    sockets.add(upstream);
                    const cleanup = () => {
                        sockets.delete(client);
                        sockets.delete(upstream);
                        client.destroy();
                        upstream.destroy();
                    };
                    client.on("error", cleanup);
                    upstream.on("error", cleanup);
                    client.on("close", () => sockets.delete(client));
                    upstream.on("close", () => sockets.delete(upstream));
                    client.pipe(upstream);
                    upstream.pipe(client);
                });
                bridges.push(server);
                server.listen(`/proc/self/fd/${agentFd}/${sockName}`);
                await once(server, "listening");
            }
            writeFileSync(join(request.agent, "loopback.mjs"), [
                'import { once } from "node:events";',
                'import { connect, createServer } from "node:net";',
                `for (const port of ${JSON.stringify(ports)}) {`,
                '    for (const host of ["127.0.0.1", "::1"]) {',
                "        const server = createServer((client) => {",
                '            const upstream = connect(`/var/lib/plurnk/loopback-${port}.sock`);',
                "            const close = () => { client.destroy(); upstream.destroy(); };",
                '            client.on("error", close);',
                '            upstream.on("error", close);',
                "            client.pipe(upstream);",
                "            upstream.pipe(client);",
                "        });",
                "        server.unref();",
                "        try {",
                '            server.listen({ host, port, ipv6Only: host === "::1" });',
                '            await once(server, "listening");',
                "        } catch (error) {",
                '            if (host === "127.0.0.1") throw error;',
                "        }",
                "    }",
                "}",
            ].join("\n") + "\n");
        }
        const proxyOrigins: string[] = [];
        if (proxies.length > 0 && agentFd !== undefined) {
            const routes: Array<readonly [string, string]> = [];
            const tokensByCredentialEnv = new Map<string, string>();
            for (const [index, proxy] of proxies.entries()) {
                const origin = new URL(proxy.upstreamOrigin).origin;
                proxyOrigins.push(origin);
                const sockName = `model-proxy-${index}.sock`;
                socketFiles.push(sockName);
                rmSync(join(request.agent, sockName), { force: true });
                const credentialEnv = proxy.credentialEnv?.trim();
                const secret = proxy.credentialValue ?? (credentialEnv ? request.env[credentialEnv] : undefined);
                let token: string | undefined;
                if (secret !== undefined && secret.length > 0) {
                    if (credentialEnv) {
                        token = tokensByCredentialEnv.get(credentialEnv) ?? `plurnk-proxy-${randomBytes(24).toString("hex")}`;
                        tokensByCredentialEnv.set(credentialEnv, token);
                        containerEnv[credentialEnv] = token;
                    }
                    // Scrub any accidental duplicate occurrence of the raw host secret from container env.
                    for (const [envKey, envVal] of Object.entries(containerEnv)) {
                        if (envVal === secret && envKey !== credentialEnv) delete containerEnv[envKey];
                    }
                }
                const server = createHostModelProxyServer(origin, token, secret, sockets);
                bridges.push(server);
                server.listen(`/proc/self/fd/${agentFd}/${sockName}`);
                await once(server, "listening");
                routes.push([origin, `/var/lib/plurnk/${sockName}`]);
            }
            writeFileSync(join(request.agent, "model-proxy.mjs"), renderModelProxyScript(routes));
        }
        const stdout = createWriteStream(join(request.trial, "container.stdout.log"));
        const stderr = createWriteStream(join(request.trial, "container.stderr.log"));
        const child = spawn(python, [script], { stdio: ["pipe", "pipe", "pipe"] });
        child.stdout.pipe(stdout);
        child.stderr.pipe(stderr);
        const { modelProxies: _omittedProxies, ...wireRequest } = request;
        child.stdin.end(JSON.stringify({
            ...wireRequest,
            ...(extra ?? {}),
            env: containerEnv,
            ...(ports.length > 0 ? { loopbackPorts: ports } : {}),
            ...(proxyOrigins.length > 0 ? { modelProxyOrigins: proxyOrigins } : {}),
        }));
        let error: Error | undefined;
        let cancelled = false;
        let timedOut = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const stop = (timeout: boolean) => {
            if (cancelled || timedOut) return;
            cancelled = !timeout;
            timedOut = timeout;
            clearTimeout(timer);
            child.kill("SIGTERM");
        };
        const cancel = () => stop(false);
        signal?.addEventListener("abort", cancel, { once: true });
        if (signal?.aborted) cancel();
        if (timeoutMs !== undefined && !cancelled) timer = setTimeout(() => stop(true), timeoutMs);
        child.once("error", (cause) => { error = cause; });
        child.stdin.once("error", (cause) => { error ??= cause; });
        try {
            const result = await new Promise<{ status: number | null; signal: NodeJS.Signals | null }>((accept) => child.once("close", (status, signal) => accept({ status, signal })));
            await Promise.all([finished(stdout), finished(stderr)]);
            return { ...result, error, cancelled, timedOut };
        } finally {
            clearTimeout(timer);
            signal?.removeEventListener("abort", cancel);
        }
    } finally {
        for (const socket of sockets) socket.destroy();
        await Promise.all(bridges.map((server) => new Promise<void>((accept) => server.close(() => accept()))));
        if (agentFd !== undefined) closeSync(agentFd);
        rmSync(join(request.agent, "loopback.mjs"), { force: true });
        rmSync(join(request.agent, "model-proxy.mjs"), { force: true });
        for (const sockName of socketFiles) rmSync(join(request.agent, sockName), { force: true });
        await slotLeases?.release();
    }
}
