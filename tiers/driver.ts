// {§tier-corpus} — Public-surface real-daemon tier driver for `tiers/{live,demo}`.
// Launches real `plurnk-service start` subprocesses (direct TCP, `LISTEN_FDS=1` socket activation,
// `--socket` `AF_UNIX`, and `@plurnk/plurnk-web` module hosting) over public package boundaries:
// `@plurnk/plurnk-service/launch`, `@plurnk/plurnk-acp/client` (`globalThis.WebSocket`),
// `@plurnk/plurnk-client-kit`, `@plurnk/plurnk-contracts/port`, `@plurnk/plurnk-service/evidence`,
// and `@plurnk/plurnk-digest` (`Share.snapshot`, `Digest.run`).

import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { type TestContext, type TestOptions } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseEnv } from "node:util";
import type { UpdateSessionNotification } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { PlurnkAcpClient } from "@plurnk/plurnk-acp/client";
import { Digest, Share } from "@plurnk/plurnk-digest";
import EvidenceReader from "@plurnk/plurnk-service/evidence";
import Launch, { type LaunchedDaemon } from "@plurnk/plurnk-service/launch";

const moduleDir = dirname(fileURLToPath(import.meta.url));
const benchRoot = resolve(moduleDir, "..");

export type DriverRequirement = "checkout:client" | "checkout:web";

export interface DriverSpecimen {
    readonly name: string;
    readonly requires: readonly DriverRequirement[];
    readonly timeoutMs?: number;
}

export interface DriverTestOptions extends TestOptions {
    readonly requires?: readonly DriverRequirement[];
}

type DriverTestBody = (context: TestContext) => void | Promise<void>;

export interface DriverTestFn {
    (name: string, body: DriverTestBody): Promise<void>;
    (name: string, options: DriverTestOptions, body: DriverTestBody): Promise<void>;
}

let driverCollecting = false;
const collectedDriverNames: string[] = [];
const activeSpecimen = new AsyncLocalStorage<DriverSpecimen>();

export const setDriverCollectionMode = (collecting: boolean): void => {
    driverCollecting = collecting;
    if (collecting) {
        collectedDriverNames.length = 0;
    }
};

export const getCollectedDriverTestNames = (): readonly string[] =>
    Object.freeze([...collectedDriverNames]);

export const currentDriverSpecimen = (): DriverSpecimen | undefined => activeSpecimen.getStore();

export const driverTimeoutMs = (): number => {
    const raw = Number(process.env.PLURNK_SERVICE_LIVE_TIMEOUT_MS ?? 600_000);
    if (!Number.isSafeInteger(raw) || raw <= 0) {
        throw new Error("PLURNK_SERVICE_LIVE_TIMEOUT_MS must be a positive integer in milliseconds");
    }
    return raw;
};

export const resolveCandidateServiceRoot = (): string =>
    resolve(
        benchRoot,
        process.env.PLURNK_SERVICE_CHECKOUT
            ?? process.env.PLURNK_BENCHLET_SERVICE_ROOT
            ?? "../plurnk-service",
    );

export const resolveCandidateClientRoot = (): string =>
    resolve(
        benchRoot,
        process.env.PLURNK_CLIENT_CHECKOUT
            ?? process.env.PLURNK_BENCHLET_CLIENT_ROOT
            ?? resolve(resolveCandidateServiceRoot(), "../plurnk"),
    );

export const resolveCandidateWebRoot = (): string =>
    resolve(
        benchRoot,
        process.env.PLURNK_WEB_CHECKOUT
            ?? resolve(resolveCandidateServiceRoot(), "../plurnk-web"),
    );

const checkRequirements = (requires: readonly DriverRequirement[]): readonly string[] => {
    const unmet: string[] = [];
    for (const req of requires) {
        if (req === "checkout:client" && !existsSync(join(resolveCandidateClientRoot(), "package.json"))) {
            unmet.push(`missing client checkout at ${resolveCandidateClientRoot()}`);
        } else if (req === "checkout:web" && !existsSync(join(resolveCandidateWebRoot(), "package.json"))) {
            unmet.push(`missing web checkout at ${resolveCandidateWebRoot()}`);
        }
    }
    return unmet;
};

export const liveTest: DriverTestFn = ((name: string, ...args: unknown[]) => {
    const options = (typeof args[0] === "function" ? {} : args[0]) as DriverTestOptions;
    const { requires = [], ...testOptions } = options;
    const specimen: DriverSpecimen = Object.freeze({
        name,
        requires: Object.freeze([...requires]),
        ...(testOptions.timeout !== undefined ? { timeoutMs: testOptions.timeout } : {}),
    });
    if (driverCollecting) {
        collectedDriverNames.push(name);
        return undefined;
    }
    const body = args.at(-1) as DriverTestBody;
    return test(name, { timeout: driverTimeoutMs(), ...testOptions }, async (context) => {
        const unmet = checkRequirements(specimen.requires);
        if (unmet.length > 0) {
            context.skip(unmet.join("; "));
            return;
        }
        await activeSpecimen.run(specimen, () => body(context));
    });
}) as DriverTestFn;

export { liveTest as tierTest };

export const resolveTierBenchmarksHome = (): string => {
    const tierRunDir = process.env.PLURNK_TIER_RUN_DIR?.trim();
    if (tierRunDir !== undefined && tierRunDir.length > 0) {
        return tierRunDir;
    }
    const benchmarks = process.env.PLURNK_BENCHMARKS?.trim() || process.env.PLURNK_BENCH_HOME?.trim();
    if (benchmarks !== undefined && benchmarks.length > 0) {
        return resolve(benchmarks);
    }
    return resolve(homedir(), "benchmarks");
};

export const claimTierSessionDir = async (label: string): Promise<string> => {
    const home = resolveTierBenchmarksHome();
    await mkdir(home, { recursive: true });
    const sanitized = label
        .replace(/-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu, "")
        .replace(/[^a-zA-Z0-9._-]+/gu, "-")
        .slice(0, 80) || "session";
    const dir = await mkdtemp(join(home, `${sanitized}-`));
    await writeFile(join(dir, "workspace"), `${label}\n`);
    return dir;
};

export interface DriverSessionCensus {
    readonly specimen: string | null;
    readonly label: string;
    readonly runDir: string;
    readonly loops: number;
    readonly turns: number;
    readonly requests: number;
    readonly tokens: { readonly input: number; readonly output: number };
    readonly cost: { readonly usd: number; readonly kinds: readonly string[] };
}

const computeSessionCensus = (
    runDir: string,
    label: string,
    specimenName: string | null,
): DriverSessionCensus => {
    type RequestEntry = {
        readonly accounting?: {
            readonly usage?: { readonly inputTokens?: number; readonly outputTokens?: number };
            readonly cost?: {
                readonly kind?: string;
                readonly amount?: { readonly amount?: string; readonly currency?: string };
            };
        };
    };
    const digestPath = join(runDir, "digest", "digest.json");
    const digest = (existsSync(digestPath) ? JSON.parse(readFileSync(digestPath, "utf8")) : {}) as {
        readonly loops?: readonly unknown[];
        readonly turns?: readonly unknown[];
        readonly provider_requests?: readonly RequestEntry[];
    };
    const requests = digest.provider_requests ?? [];
    let input = 0;
    let output = 0;
    let usd = 0;
    const kinds = new Set<string>();
    for (const { accounting } of requests) {
        input += accounting?.usage?.inputTokens ?? 0;
        output += accounting?.usage?.outputTokens ?? 0;
        const cost = accounting?.cost;
        if (cost?.amount?.currency === "USD" && cost.amount.amount !== undefined) {
            usd += Number(cost.amount.amount);
            if (cost.kind !== undefined) kinds.add(cost.kind);
        }
    }
    return {
        specimen: specimenName,
        label,
        runDir,
        loops: digest.loops?.length ?? 0,
        turns: digest.turns?.length ?? 0,
        requests: requests.length,
        tokens: { input, output },
        cost: { usd, kinds: [...kinds].toSorted() },
    };
};

export const finalizeTierSessionEvidence = ({
    runDir,
    sourceDbPath,
    label,
    specimenName = currentDriverSpecimen()?.name ?? null,
}: {
    readonly runDir: string;
    readonly sourceDbPath: string | null;
    readonly label: string;
    readonly specimenName?: string | null;
}): DriverSessionCensus => {
    const destDbPath = join(runDir, "plurnk.db");
    if (sourceDbPath !== null && existsSync(sourceDbPath)) {
        if (resolve(sourceDbPath) === resolve(destDbPath)) {
            const snapTemp = join(runDir, "plurnk.snapshot.db");
            Share.snapshot(sourceDbPath, snapTemp);
            renameSync(snapTemp, destDbPath);
        } else {
            Share.snapshot(sourceDbPath, destDbPath);
        }
        Digest.run({
            openEvidence: EvidenceReader.open,
            dbPath: destDbPath,
            digestDir: join(runDir, "digest"),
        });
    }
    const census = computeSessionCensus(runDir, label, specimenName);
    writeFileSync(join(runDir, "census.json"), `${JSON.stringify(census, null, 2)}\n`);
    return census;
};

export interface DigestFrictionAuditOptions {
    readonly allowStatuses?: readonly number[];
    readonly minModelRequests?: number;
}

export const assertZeroDigestFriction = (
    runDir: string,
    options: DigestFrictionAuditOptions = {},
): void => {
    const digestPath = join(runDir, "digest", "digest.json");
    assert.equal(existsSync(digestPath), true, `expected digest.json at ${digestPath}`);
    const digest = JSON.parse(readFileSync(digestPath, "utf8")) as {
        readonly loops?: ReadonlyArray<{ readonly id?: number; readonly status?: number }>;
        readonly provider_requests?: ReadonlyArray<{ readonly state?: string }>;
        readonly log_entries?: ReadonlyArray<{
            readonly origin?: string;
            readonly op?: string | null;
            readonly status_rx?: number;
            readonly problem_type?: string | null;
            readonly rx?: unknown;
        }>;
    };
    const minRequests = options.minModelRequests ?? 1;
    const requests = digest.provider_requests ?? [];
    assert.ok(
        requests.length >= minRequests,
        `expected >= ${minRequests} physical model request(s), observed ${requests.length}`,
    );
    const allowed = new Set(options.allowStatuses ?? []);
    const friction: string[] = [];
    for (const loop of digest.loops ?? []) {
        const status = loop.status ?? 200;
        if (status >= 400 && !allowed.has(status)) {
            friction.push(`loop:${loop.id ?? "?"} status=${status}`);
        }
    }
    for (const entry of digest.log_entries ?? []) {
        const status = entry.status_rx ?? 200;
        if (status < 400 || allowed.has(status)) continue;
        const rxStr = typeof entry.rx === "string" ? entry.rx : JSON.stringify(entry.rx ?? {});
        if (entry.origin === "model" || rxStr.includes("engine/rail/")) {
            friction.push(`${entry.origin ?? "?"}:${entry.op ?? "rail"} status=${status} ${rxStr.slice(0, 180)}`);
        }
    }
    assert.deepEqual(friction, [], `dogfood friction audit failed in ${runDir}:\n${friction.join("\n")}`);
};

const SCRUBBED_HOST_ENV_KEYS = [
    "HOME",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_STATE_HOME",
    "XDG_CACHE_HOME",
    "XDG_RUNTIME_DIR",
    "NODE_TEST_CONTEXT",
    "PLURNK_HOST",
    "PLURNK_PORT",
    "PLURNK_SOCKET",
    "PLURNK_ACP_URL",
    "PLURNK_SERVICE_STATE_ROOT",
    "PLURNK_SERVICE_POLICY",
    "PLURNK_AUTH_ISSUER",
    "PLURNK_AUTH_CLIENT_ID",
    "PLURNK_AUTH_AUDIENCE",
    "PLURNK_AUTH_USERS",
    "PLURNK_CLIENT_YOLO",
    "LISTEN_FDS",
    "LISTEN_PID",
] as const;

export const buildIsolatedHomeEnv = (
    homeDir: string,
    overrides: Readonly<Record<string, string | undefined>> = {},
): Record<string, string> => {
    mkdirSync(homeDir, { recursive: true, mode: 0o700 });
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
        if (typeof v === "string") {
            env[k] = v;
        }
    }
    for (const scrubbed of SCRUBBED_HOST_ENV_KEYS) {
        delete env[scrubbed];
    }
    env.HOME = homeDir;
    env.XDG_CONFIG_HOME = join(homeDir, ".config");
    env.XDG_DATA_HOME = join(homeDir, ".local", "share");
    env.XDG_STATE_HOME = join(homeDir, ".local", "state");
    env.XDG_CACHE_HOME = join(homeDir, ".cache");
    env.XDG_RUNTIME_DIR = join(homeDir, "run");
    mkdirSync(env.XDG_RUNTIME_DIR, { recursive: true, mode: 0o700 });
    env.PLURNK_SERVICE_PROPOSALS = "accept";
    for (const [k, v] of Object.entries(overrides)) {
        if (v === undefined) delete env[k];
        else env[k] = v;
    }
    return env;
};

export interface StartServiceDaemonOptions {
    readonly label: string;
    readonly args?: readonly string[];
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly host?: string;
    readonly port?: number;
    readonly socketPath?: string;
    readonly withWebModule?: boolean;
    readonly readyTimeoutMs?: number;
    readonly stopGraceMs?: number;
}

export interface StartedServiceDaemon {
    readonly label: string;
    readonly runDir: string;
    readonly homeDir: string;
    readonly url: string;
    readonly origin: string;
    readonly host: string;
    readonly port: number;
    readonly socketPath?: string;
    readonly dbPath: string;
    readonly route: string;
    readonly launched: LaunchedDaemon;
    stopAndFinalize(): Promise<DriverSessionCensus>;
    [Symbol.asyncDispose](): Promise<void>;
}

export const startServiceDaemon = async (
    options: StartServiceDaemonOptions,
): Promise<StartedServiceDaemon> => {
    const specimenName = currentDriverSpecimen()?.name ?? null;
    const serviceRoot = resolveCandidateServiceRoot();
    const serviceCore = resolve(serviceRoot, "plurnk-core");
    const serviceEntry = resolve(serviceCore, "src", "service.ts");
    const runDir = await claimTierSessionDir(options.label);
    const homeDir = join(runDir, "home");

    let floorOverrides: Record<string, string> = {};
    const nodeFlags: string[] = ["--conditions=plurnk-dev"];

    if (options.withWebModule === true) {
        const webRoot = resolveCandidateWebRoot();
        const pkgUrl = pathToFileURL(join(webRoot, "package.json")).href;
        const modUrl = pathToFileURL(join(webRoot, "src", "module.js")).href;
        const hookPath = join(runDir, "local-web-hook.mjs");
        await writeFile(
            hookPath,
            [
                'import { registerHooks } from "node:module";',
                "registerHooks({",
                "    resolve(specifier, context, nextResolve) {",
                `        if (specifier === "@plurnk/plurnk-web/package.json") return { url: ${JSON.stringify(pkgUrl)}, shortCircuit: true };`,
                `        if (specifier === "@plurnk/plurnk-web/module") return { url: ${JSON.stringify(modUrl)}, shortCircuit: true };`,
                "        return nextResolve(specifier, context);",
                "    },",
                "});",
                "",
            ].join("\n"),
        );
        const webDefaultsPath = join(webRoot, ".env.defaults");
        if (existsSync(webDefaultsPath)) {
            floorOverrides = parseEnv(await readFile(webDefaultsPath, "utf8")) as Record<string, string>;
        }
        nodeFlags.push(`--import=${pathToFileURL(hookPath).href}`);
    }

    const env = buildIsolatedHomeEnv(homeDir, {
        ...floorOverrides,
        ...(options.socketPath !== undefined ? { PLURNK_SOCKET: options.socketPath } : {}),
        ...(options.env ?? {}),
    });

    const logFd = openSync(join(runDir, "daemon.log"), "a");
    let closedLog = false;
    const closeLog = (): void => {
        if (!closedLog) {
            closedLog = true;
            try {
                closeSync(logFd);
            } catch {
                // ignore
            }
        }
    };

    let launched: LaunchedDaemon;
    try {
        launched = await Launch.start({
            command: [
                process.execPath,
                ...nodeFlags,
                serviceEntry,
                "start",
                ...(options.args ?? []),
            ],
            cwd: serviceCore,
            env,
            ...(options.socketPath === undefined
                ? {
                      host: options.host ?? "127.0.0.1",
                      port: options.port ?? 0,
                  }
                : {}),
            readyTimeoutMs: options.readyTimeoutMs ?? 30_000,
            stopGraceMs: options.stopGraceMs ?? 10_000,
            onOutput: (_stream, chunk) => {
                if (!closedLog) {
                    try {
                        writeFileSync(logFd, chunk);
                    } catch {
                        // ignore
                    }
                }
            },
        });
    } catch (error) {
        closeLog();
        throw error;
    }

    const origin = options.socketPath !== undefined
        ? "http://localhost"
        : `http://${launched.host}:${launched.port}`;

    let finalized: Promise<DriverSessionCensus> | undefined;
    const stopAndFinalize = (): Promise<DriverSessionCensus> => {
        finalized ??= (async () => {
            try {
                const ended = await launched.stop();
                assert.equal(
                    ended.code === 0 || ended.signal === "SIGTERM",
                    true,
                    `daemon exited unexpectedly (code=${ended.code}, signal=${ended.signal}):\n${launched.stderr()}`,
                );
            } finally {
                closeLog();
            }
            return finalizeTierSessionEvidence({
                runDir,
                sourceDbPath: launched.dbPath,
                label: options.label,
                specimenName,
            });
        })();
        return finalized;
    };

    return {
        label: options.label,
        runDir,
        homeDir,
        url: launched.url,
        origin,
        host: launched.host,
        port: launched.port,
        ...(options.socketPath !== undefined ? { socketPath: options.socketPath } : {}),
        dbPath: launched.dbPath,
        route: launched.route,
        launched,
        stopAndFinalize,
        [Symbol.asyncDispose]: async () => {
            await stopAndFinalize();
        },
    };
};

export interface SocketSupervisorExit {
    readonly wake: number;
    readonly code: number;
}

export interface SocketActivatedSupervisor {
    readonly label: string;
    readonly runDir: string;
    readonly homeDir: string;
    readonly port: number;
    readonly origin: string;
    readonly acpUrl: string;
    readonly dbPath: string;
    readonly wakeCount: number;
    readonly activeChildPid: number | null;
    readonly exits: readonly SocketSupervisorExit[];
    waitForExit(wakeNumber: number, timeoutMs?: number): Promise<SocketSupervisorExit>;
    assertQuietWindow(durationMs: number): Promise<void>;
    stopAndFinalize(): Promise<DriverSessionCensus>;
    [Symbol.asyncDispose](): Promise<void>;
}

const SOCKET_SUPERVISOR_PY = `
import os, selectors, signal, socket, subprocess, sys

node_bin = sys.argv[1]
service_entry = sys.argv[2]
service_cwd = sys.argv[3]
log_path = sys.argv[4]

listen_sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
listen_sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
listen_sock.bind(("127.0.0.1", 0))
listen_sock.listen(32)
listen_sock.setblocking(False)
port = listen_sock.getsockname()[1]

sys.stdout.write(f"LISTENING {port}\\n")
sys.stdout.flush()

sel = selectors.DefaultSelector()
sel.register(listen_sock, selectors.EVENT_READ)

child = None
wake = 0
stopping = False

def handle_stop(_sig, _frame):
    global stopping
    stopping = True

signal.signal(signal.SIGTERM, handle_stop)
signal.signal(signal.SIGINT, handle_stop)

wrapper = (
    "import os, sys; "
    "os.environ['LISTEN_PID'] = str(os.getpid()); "
    "os.execv(sys.argv[1], sys.argv[1:])"
)

def pass_fd3():
    fd = listen_sock.fileno()
    if fd != 3:
        os.dup2(fd, 3)
    os.set_inheritable(3, True)

log_fh = open(log_path, "ab", buffering=0)

try:
    while not stopping:
        if child is not None:
            rc = child.poll()
            if rc is not None:
                sys.stdout.write(f"EXIT {wake} {rc}\\n")
                sys.stdout.flush()
                child = None
                sel.register(listen_sock, selectors.EVENT_READ)
            else:
                sel.select(timeout=0.05)
                continue
        events = sel.select(timeout=0.05)
        if stopping:
            break
        if events and child is None:
            sel.unregister(listen_sock)
            wake += 1
            child_env = dict(os.environ)
            child_env["LISTEN_FDS"] = "1"
            child = subprocess.Popen(
                [sys.executable, "-c", wrapper, node_bin, "--conditions=plurnk-dev", service_entry, "start"],
                cwd=service_cwd,
                env=child_env,
                stdin=subprocess.DEVNULL,
                stdout=log_fh,
                stderr=log_fh,
                preexec_fn=pass_fd3,
                close_fds=True,
                pass_fds=(3,),
            )
            sys.stdout.write(f"WAKE {wake} {child.pid}\\n")
            sys.stdout.flush()
finally:
    if child is not None and child.poll() is None:
        child.terminate()
        try:
            child.wait(timeout=10)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait(timeout=5)
    try:
        sel.close()
    except Exception:
        pass
    listen_sock.close()
    log_fh.close()
`;

export const startSocketActivatedSupervisor = async ({
    label,
    env: envOverrides = {},
    idleExitSec = 2,
}: {
    readonly label: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly idleExitSec?: number;
}): Promise<SocketActivatedSupervisor> => {
    const specimenName = currentDriverSpecimen()?.name ?? null;
    const serviceRoot = resolveCandidateServiceRoot();
    const serviceCore = resolve(serviceRoot, "plurnk-core");
    const serviceEntry = resolve(serviceCore, "src", "service.ts");
    const runDir = await claimTierSessionDir(label);
    const homeDir = join(runDir, "home");
    const dbPath = join(homeDir, ".local", "share", "plurnk", "plurnk.db");
    const logPath = join(runDir, "daemon.log");

    const env = buildIsolatedHomeEnv(homeDir, {
        PLURNK_SERVICE_IDLE_EXIT_SEC: String(idleExitSec),
        ...envOverrides,
    });

    const sup: ChildProcess = spawn(
        "python3",
        ["-u", "-c", SOCKET_SUPERVISOR_PY, process.execPath, serviceEntry, serviceCore, logPath],
        {
            cwd: serviceCore,
            env,
            stdio: ["ignore", "pipe", "pipe"],
        },
    );

    let stderrBuf = "";
    sup.stderr?.setEncoding("utf8");
    sup.stderr?.on("data", (chunk: string) => {
        stderrBuf += chunk;
    });

    let wakeCount = 0;
    let activeChildPid: number | null = null;
    const exits: SocketSupervisorExit[] = [];
    const exitWaiters = new Set<() => void>();
    const ready = Promise.withResolvers<number>();
    let lineBuf = "";

    sup.stdout?.setEncoding("utf8");
    sup.stdout?.on("data", (chunk: string) => {
        lineBuf += chunk;
        const lines = lineBuf.split("\n");
        lineBuf = lines.pop() ?? "";
        for (const rawLine of lines) {
            const line = rawLine.trim();
            if (line.startsWith("LISTENING ")) {
                ready.resolve(Number(line.slice("LISTENING ".length)));
            } else if (line.startsWith("WAKE ")) {
                const parts = line.split(" ");
                wakeCount = Number(parts[1]);
                activeChildPid = Number(parts[2]);
            } else if (line.startsWith("EXIT ")) {
                const parts = line.split(" ");
                exits.push({ wake: Number(parts[1]), code: Number(parts[2]) });
                activeChildPid = null;
                for (const notify of exitWaiters) notify();
            }
        }
    });
    sup.once("exit", (code, signal) => {
        ready.reject(
            new Error(`socket supervisor exited before listening (code=${code}, signal=${signal}): ${stderrBuf}`),
        );
        for (const notify of exitWaiters) notify();
    });

    const port = await ready.promise;
    const origin = `http://127.0.0.1:${port}`;
    const acpUrl = `${origin}/acp`;

    const waitForExit = async (wakeNumber: number, timeoutMs = 30_000): Promise<SocketSupervisorExit> => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            const found = exits.find((e) => e.wake === wakeNumber);
            if (found !== undefined) return found;
            await new Promise<void>((resolveWait) => {
                const timer = setTimeout(() => {
                    exitWaiters.delete(onWake);
                    resolveWait();
                }, 100);
                const onWake = (): void => {
                    clearTimeout(timer);
                    exitWaiters.delete(onWake);
                    resolveWait();
                };
                exitWaiters.add(onWake);
            });
        }
        const daemonLog = existsSync(logPath) ? readFileSync(logPath, "utf8").slice(-2000) : "(no log)";
        throw new Error(
            `timed out after ${timeoutMs}ms waiting for wake #${wakeNumber} to hibernate (activePid=${activeChildPid}, wakes=${wakeCount}, exits=${JSON.stringify(exits)}):\n${daemonLog}`,
        );
    };

    const assertQuietWindow = async (durationMs: number): Promise<void> => {
        const before = wakeCount;
        assert.equal(activeChildPid, null, "expected daemon to be hibernated before quiet window");
        await delay(durationMs);
        assert.equal(
            wakeCount,
            before,
            `expected 0 cold wakes during ${durationMs}ms quiet sleep window (wakes went ${before} -> ${wakeCount})`,
        );
        assert.equal(activeChildPid, null, "expected daemon to remain hibernated after quiet window");
    };

    let finalized: Promise<DriverSessionCensus> | undefined;
    const stopAndFinalize = (): Promise<DriverSessionCensus> => {
        finalized ??= (async () => {
            if (sup.exitCode === null && sup.signalCode === null) {
                sup.kill("SIGTERM");
                await new Promise<void>((resolveExit) => {
                    const killTimer = setTimeout(() => {
                        if (sup.exitCode === null && sup.signalCode === null) sup.kill("SIGKILL");
                    }, 10_000);
                    killTimer.unref();
                    sup.once("exit", () => {
                        clearTimeout(killTimer);
                        resolveExit();
                    });
                });
            }
            return finalizeTierSessionEvidence({
                runDir,
                sourceDbPath: existsSync(dbPath) ? dbPath : null,
                label,
                specimenName,
            });
        })();
        return finalized;
    };

    return {
        label,
        runDir,
        homeDir,
        port,
        origin,
        acpUrl,
        dbPath,
        get wakeCount() {
            return wakeCount;
        },
        get activeChildPid() {
            return activeChildPid;
        },
        get exits() {
            return [...exits];
        },
        waitForExit,
        assertQuietWindow,
        stopAndFinalize,
        [Symbol.asyncDispose]: async () => {
            await stopAndFinalize();
        },
    };
};

export interface CliResult {
    readonly status: number;
    readonly stdout: string;
    readonly stderr: string;
}

export const runPlurnkCli = async (
    args: readonly string[],
    options: {
        readonly cwd?: string;
        readonly homeDir?: string;
        readonly env?: Readonly<Record<string, string | undefined>>;
        readonly stdin?: string;
        readonly timeoutMs?: number;
    } = {},
): Promise<CliResult> => {
    const clientRoot = resolveCandidateClientRoot();
    const cliEntry = resolve(clientRoot, "bin", "plurnk.js");
    const homeDir = options.homeDir ?? (await mkdtemp(join(tmpdir(), "plurnk-cli-home-")));
    const ownsHome = options.homeDir === undefined;
    const env = buildIsolatedHomeEnv(homeDir, {
        PLURNK_CLIENT_AUTOSTART: "0",
        NO_COLOR: "1",
        ...(options.env ?? {}),
    });
    try {
        const { stdout, stderr } = await new Promise<{ readonly stdout: string; readonly stderr: string }>(
            (resolveExec, rejectExec) => {
                const child = execFile(
                    process.execPath,
                    [cliEntry, ...args],
                    {
                        cwd: options.cwd ?? clientRoot,
                        env,
                        timeout: options.timeoutMs ?? 60_000,
                        maxBuffer: 16 * 1024 * 1024,
                    },
                    (error, out, err) => {
                        if (error !== null) {
                            Object.assign(error, { stdout: out, stderr: err });
                            rejectExec(error);
                            return;
                        }
                        resolveExec({ stdout: out, stderr: err });
                    },
                );
                if (options.stdin !== undefined) {
                    child.stdin?.end(options.stdin);
                } else {
                    child.stdin?.end();
                }
            },
        );
        return { status: 0, stdout, stderr };
    } catch (error) {
        const err = error as {
            readonly code?: number | string;
            readonly stdout?: string;
            readonly stderr?: string;
        };
        if (typeof err.code === "number") {
            return {
                status: err.code,
                stdout: err.stdout ?? "",
                stderr: err.stderr ?? "",
            };
        }
        throw error;
    } finally {
        if (ownsHome) {
            await rm(homeDir, { recursive: true, force: true });
        }
    }
};

export interface LocalOidcServer {
    readonly issuer: string;
    signJwt(claims: Record<string, unknown>, options?: { readonly expiresInSec?: number }): string;
    close(): Promise<void>;
}

const base64url = (input: string | Buffer): string => Buffer.from(input).toString("base64url");

export const startLocalOidcServer = async (): Promise<LocalOidcServer> => {
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const publicJwk = {
        ...publicKey.export({ format: "jwk" }),
        kid: "tier-es256-1",
        alg: "ES256",
        use: "sig",
    };
    let origin = "";
    const prefix = "/realms/plurnk";
    const server = createServer((req, res) => {
        const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
        const issuer = `${origin}${prefix}`;
        const jwksUri = `${issuer}/jwks.json`;
        if (pathname === `${prefix}/.well-known/openid-configuration`) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ issuer, jwks_uri: jwksUri }));
            return;
        }
        if (pathname === `${prefix}/jwks.json`) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ keys: [publicJwk] }));
            return;
        }
        res.writeHead(404).end();
    });
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const { port } = server.address() as AddressInfo;
    origin = `http://127.0.0.1:${port}`;
    const issuer = `${origin}${prefix}`;
    const signJwt = (
        claims: Record<string, unknown>,
        options?: { readonly expiresInSec?: number },
    ): string => {
        const nowSec = Math.floor(Date.now() / 1000);
        const ttl = options?.expiresInSec ?? 300;
        const header = base64url(JSON.stringify({ alg: "ES256", kid: "tier-es256-1", typ: "JWT" }));
        const payload = base64url(
            JSON.stringify({
                iss: issuer,
                iat: nowSec - 60,
                exp: nowSec + ttl,
                ...claims,
            }),
        );
        const signingInput = `${header}.${payload}`;
        const signature = cryptoSign("sha256", Buffer.from(signingInput), {
            key: privateKey,
            dsaEncoding: "ieee-p1363",
        });
        return `${signingInput}.${base64url(signature)}`;
    };
    return {
        issuer,
        signJwt,
        close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
    };
};

export const initializeGitRepo = (dir: string, message = "chore: initial fixture"): void => {
    const gitEnv: NodeJS.ProcessEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: "Plurnk Tier",
        GIT_AUTHOR_EMAIL: "tiers@plurnk.local",
        GIT_COMMITTER_NAME: "Plurnk Tier",
        GIT_COMMITTER_EMAIL: "tiers@plurnk.local",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
    };
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir, env: gitEnv, stdio: "ignore" });
    execFileSync("git", ["add", "-A"], { cwd: dir, env: gitEnv, stdio: "ignore" });
    execFileSync(
        "git",
        ["commit", "-q", "--no-verify", "--allow-empty", "--no-gpg-sign", "-m", message],
        { cwd: dir, env: gitEnv, stdio: "ignore" },
    );
};

export class NativeWebSocket {
    readonly #inner: WebSocket;

    constructor(
        url: string,
        protocols?: string | string[],
        options?: { readonly headers?: Record<string, string> },
    ) {
        const protoList =
            protocols === undefined
                ? []
                : Array.isArray(protocols)
                  ? [...protocols]
                  : [protocols];
        if (options?.headers !== undefined && Object.keys(options.headers).length > 0) {
            this.#inner = Reflect.construct(globalThis.WebSocket, [
                url,
                {
                    ...(protoList.length > 0 ? { protocols: protoList } : {}),
                    headers: options.headers,
                },
            ]) as WebSocket;
        } else {
            this.#inner = protoList.length > 0 ? new globalThis.WebSocket(url, protoList) : new globalThis.WebSocket(url);
        }
    }

    get readyState(): number {
        return this.#inner.readyState;
    }

    get bufferedAmount(): number {
        return this.#inner.bufferedAmount;
    }

    send(data: string): void {
        this.#inner.send(data);
    }

    close(code?: number, reason?: string): void {
        this.#inner.close(code, reason);
    }

    addEventListener(type: string, listener: (event: unknown) => void): void {
        if (type === "error") {
            this.#inner.addEventListener("error", (ev) => {
                listener(ev instanceof Error ? ev : new Error(`WebSocket connection failed (${urlFromSocket(this.#inner)})`));
            });
            return;
        }
        this.#inner.addEventListener(type, listener as EventListener);
    }

    removeEventListener(type: string, listener: (event: unknown) => void): void {
        this.#inner.removeEventListener(type, listener as EventListener);
    }
}

const urlFromSocket = (ws: WebSocket): string => (typeof ws.url === "string" && ws.url.length > 0 ? ws.url : "ws");

export const pollUntil = async <T>(
    probe: () => T | Promise<T>,
    predicate: (value: T) => boolean,
    options: { readonly timeoutMs?: number; readonly intervalMs?: number; readonly label?: string } = {},
): Promise<T> => {
    const timeoutMs = options.timeoutMs ?? 15_000;
    const intervalMs = options.intervalMs ?? 50;
    const deadline = Date.now() + timeoutMs;
    let lastValue!: T;
    while (true) {
        lastValue = await probe();
        if (predicate(lastValue)) return lastValue;
        if (Date.now() >= deadline) {
            throw new Error(
                `pollUntil timed out after ${timeoutMs}ms${options.label !== undefined ? ` (${options.label})` : ""}: last=${JSON.stringify(lastValue)}`,
            );
        }
        await delay(intervalMs);
    }
};

export const promptAndWaitForIdle = async (
    client: PlurnkAcpClient,
    params: Parameters<PlurnkAcpClient["prompt"]>[0],
    options: { readonly timeoutMs?: number } = {},
): Promise<{
    readonly stopReason: string | null;
    readonly updates: readonly UpdateSessionNotification["update"][];
}> => {
    const updates: UpdateSessionNotification["update"][] = [];
    let sawRunning = false;
    let terminalStopReason: string | null | undefined;
    const settled = Promise.withResolvers<string | null>();
    const timer = setTimeout(() => {
        settled.reject(new Error(`promptAndWaitForIdle timed out after ${options.timeoutMs ?? 180_000}ms`));
    }, options.timeoutMs ?? 180_000);
    timer.unref();

    const off = client.onSessionUpdate(({ sessionId, update }) => {
        if (sessionId !== params.sessionId) return;
        updates.push(update);
        if (update.sessionUpdate === "state_update") {
            const stateRec = update as { readonly state?: string; readonly stopReason?: string | null };
            if (stateRec.state === "running") {
                sawRunning = true;
            } else if (
                stateRec.state === "idle"
                && (sawRunning || typeof stateRec.stopReason === "string")
            ) {
                terminalStopReason = stateRec.stopReason ?? null;
                settled.resolve(terminalStopReason);
            }
        }
    });

    try {
        await client.prompt(params);
        if (terminalStopReason !== undefined) {
            return { stopReason: terminalStopReason, updates };
        }
        const stopReason = await settled.promise;
        return { stopReason, updates };
    } finally {
        clearTimeout(timer);
        off();
    }
};
