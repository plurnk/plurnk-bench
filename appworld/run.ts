// SPEC {§appworld} {§verdicts} {§publish} {§accounting-cost-completeness}.
// Pure-MCP AppWorld evaluation runner: mounts all 10 non-admin AppWorld applications
// (469 live tools simultaneously, or 1 monolithic server under --topology monolithic)
// as normal Streamable-HTTP MCP servers with `sh` and web schemes disabled, grades
// resulting SQLite state with AppWorld's deterministic unit-test oracle, and emits
// both `run<N>-appworld-*` forensic runs and self-publishable campaign bundles.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
    closeSync,
    cpSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    openSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { aliasConfiguration, environmentKeyNames, resolveFrom, writeJson } from "../src/benchlet-runtime.ts";
import { candidateIsolation } from "../src/candidate-isolation.ts";
import { requiredClientCheckout } from "../src/client-checkout.ts";
import { benchmarksHome, jobsRoot, loadBenchmarkEnvironment, selectedModel } from "../src/host-paths.ts";
import type { RewardJson } from "../src/ingest.ts";
import { publishTrial, runLabelsFor } from "../src/publish.ts";
import type { BenchRecord } from "../src/record.ts";
import { allocateRunDirectory } from "../src/run-directory.ts";
import { assertCleanSources, sourceProvenance } from "../src/source-provenance.ts";
import { candidateArgv, exceptionInfo, extractPlurnkDoc, type CandidateExit } from "../swebench/run.ts";
import { plurnkEnvironment, prepareRuntime, resolveRouteModelTransport } from "../swebench/runtime.ts";
import { acquireLoopbackSlotLeases } from "../swebench/slot-lease.ts";
import {
    loadTrialTelemetryFromRecord,
    renderAppWorldReportMarkdown,
    summarizeAppWorldCampaign,
    verifyPublishableBundle,
} from "./report.ts";

const moduleDir = dirname(fileURLToPath(import.meta.url));
const benchRoot = resolve(moduleDir, "..");
const bridgePath = resolve(moduleDir, "bridge.py");

export type AppWorldTopology = "per-app" | "monolithic";

export interface SupervisorProfile {
    readonly firstName: string;
    readonly lastName: string;
    readonly email: string;
    readonly phoneNumber: string;
}

export interface AppWorldTaskMeta {
    readonly taskId: string;
    readonly scenarioId: string;
    readonly instruction: string;
    readonly datetime: string;
    readonly supervisor: SupervisorProfile;
}

export interface BridgeReadyPayload {
    readonly ready: true;
    readonly port: number;
    readonly topology: AppWorldTopology;
    readonly outputType: string;
    readonly servers: Readonly<Record<string, string>>;
    readonly toolCounts: Readonly<Record<string, number>>;
    readonly totalTools: number;
    readonly task: AppWorldTaskMeta;
}

export interface BridgeGradePayload {
    readonly taskId: string;
    readonly scenarioId: string;
    readonly experimentName: string;
    readonly taskCompleted: boolean;
    readonly reward: RewardJson;
    readonly evaluation: Record<string, unknown>;
}

// {§appworld}: general, split-agnostic onboarding mirroring AppWorld's minimal_agent
// and terminal-agent MCP guide — zero few-shot demos, zero hardcoded API calls, and
// zero APIPredictor pre-filtering.
export const buildAppWorldPrompt = (task: AppWorldTaskMeta): string => [
    `You are an autonomous AI assistant acting on behalf of ${task.supervisor.firstName} ${task.supervisor.lastName} (email: ${task.supervisor.email}, phone: ${task.supervisor.phoneNumber}).`,
    "",
    "<task>",
    task.instruction.trim(),
    "</task>",
    "",
    "Environment rules:",
    "- Solve the task completely autonomously through the connected MCP application servers without asking for clarification or confirmation. No shell or external web access is available.",
    "- Any reference to a file system in the task refers to the `filesystem` MCP server, not the local scratch directory.",
    "- Retrieve personal profile details, app account credentials (`supervisor__show_account_passwords`), physical addresses, and payment cards from the `supervisor` MCP server.",
    "- Any reference to friends, family, roommates, coworkers, or other relationships refers to contacts in the `phone` MCP server.",
    "- Obtain the simulated world's current date and time from `phone__get_current_date_and_time` (never assume a real-world calendar date), and use full day boundaries (`00:00:00` to `23:59:59`) in the single default timezone for temporal queries.",
    "- For paginated APIs (`page_index` / `page_limit`), iterate through all pages rather than stopping after the first page.",
    "- Avoid unintended mutations to unrelated records.",
    "- When finished, invoke `supervisor__complete_task`: omit `answer` when the task asks for an action only; when an answer is requested, pass only the bare entity, value, or numeric digits (for example `\"10\"`, never a full sentence and never number words like `\"ten\"`).",
].join("\n");

// {§appworld} {§benchlet-diagnostic}: pure-MCP daemon environment — masks every ambient
// operator MCP server and skill, disables HTTP web schemes and `question`, restricts
// `PLURNK_EXECS_ONLY` exclusively to the connected AppWorld MCP aliases (no `sh`), and
// confines MCP HTTP traffic strictly to `127.0.0.1`.
export const buildAppWorldCandidateEnv = (options: {
    readonly routeEnv: NodeJS.ProcessEnv;
    readonly ambientKeys: Iterable<string>;
    readonly servers: Readonly<Record<string, string>>;
    readonly isolatedHome: string;
    readonly isolatedXdgConfig: string;
    readonly isolatedXdgData: string;
    readonly isolatedXdgState: string;
}): {
    readonly env: NodeJS.ProcessEnv;
    readonly masked: readonly string[];
    readonly aliases: readonly string[];
} => {
    const aliases = Object.keys(options.servers);
    if (aliases.length === 0) {
        throw new Error("AppWorld bridge reported zero MCP servers");
    }
    for (const [alias, url] of Object.entries(options.servers)) {
        if (!/^[a-z][a-z0-9]*$/.test(alias)) {
            throw new Error(`Invalid AppWorld MCP alias '${alias}'`);
        }
        const parsed = new URL(url);
        if (parsed.hostname !== "127.0.0.1") {
            throw new Error(`AppWorld MCP server '${alias}' must bind 127.0.0.1, got '${parsed.hostname}'`);
        }
    }
    const isolation = candidateIsolation(options.ambientKeys);
    const mcpDefinitions: Record<string, string> = {};
    for (const [alias, url] of Object.entries(options.servers)) {
        mcpDefinitions[`PLURNK_MCP_${alias}`] = JSON.stringify({
            type: "streamable-http",
            url,
        });
        mcpDefinitions[`PLURNK_MCP_${alias}_ENABLED`] = "1";
    }
    const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        LANG: process.env.LANG ?? "C.UTF-8",
        HOME: options.isolatedHome,
        XDG_CONFIG_HOME: options.isolatedXdgConfig,
        XDG_DATA_HOME: options.isolatedXdgData,
        XDG_STATE_HOME: options.isolatedXdgState,
        ...options.routeEnv,
        ...isolation.overrides,
        PLURNK_MCP_ENABLED: "1",
        PLURNK_MCP_PUBLIC_ONLY: "0",
        PLURNK_MCP_HTTPS_ONLY: "0",
        PLURNK_MCP_HOSTS: JSON.stringify(["127.0.0.1"]),
        PLURNK_MCP_WORKSPACE_TRANSPORTS: "",
        ...mcpDefinitions,
        PLURNK_EXECS_ONLY: aliases.join(","),
        PLURNK_EXECS_PLURNK_QUESTION: "0",
        PLURNK_SCHEMES_HTTP_ENABLED: "0",
        PLURNK_SCHEMES_HTTP_HOSTS: "[]",
        PLURNK_SERVICE_PROPOSALS: "accept",
        PLURNK_SERVICE_POLICY: "",
        PLURNK_SERVICE_ROOTS: "project",
    };
    return { env, masked: isolation.masked, aliases };
};

interface AppWorldBootstrapConfig {
    readonly sourceDir: string;
    readonly venvDir: string;
    readonly appworldRoot: string;
    readonly repository: string;
    readonly revision: string;
    readonly excludeNewer: string;
    readonly pythonVersion: string;
}

const ensureAppWorldBootstrap = (cfg: AppWorldBootstrapConfig): string => {
    const hostPython = process.env.PLURNK_BENCH_APPWORLD_BOOTSTRAP_PYTHON ?? "python3";
    const result = spawnSync(
        hostPython,
        [
            bridgePath,
            "bootstrap",
            "--source-dir", cfg.sourceDir,
            "--venv-dir", cfg.venvDir,
            "--appworld-root", cfg.appworldRoot,
            "--repository", cfg.repository,
            "--revision", cfg.revision,
            "--exclude-newer", cfg.excludeNewer,
            "--python-version", cfg.pythonVersion,
        ],
        { cwd: benchRoot, encoding: "utf8" },
    );
    if (result.error !== undefined) throw result.error;
    if (result.status !== 0) {
        throw new Error(`AppWorld bootstrap failed (${result.status ?? result.signal}): ${(result.stderr || result.stdout).trim()}`);
    }
    const venvPython = join(cfg.venvDir, "bin", "python");
    if (!existsSync(venvPython)) {
        throw new Error(`AppWorld virtualenv interpreter missing after bootstrap: ${venvPython}`);
    }
    return venvPython;
};

const queryTasks = (
    venvPython: string,
    appworldRoot: string,
    selector: { readonly task?: string; readonly dataset?: string },
): {
    readonly dataset: string | null;
    readonly toolCounts: Readonly<Record<string, number>>;
    readonly totalTools: number;
    readonly tasks: readonly AppWorldTaskMeta[];
} => {
    const args = [
        bridgePath,
        "tasks",
        "--appworld-root", appworldRoot,
        ...(selector.task ? ["--task", selector.task] : []),
        ...(selector.dataset ? ["--dataset", selector.dataset] : []),
    ];
    const result = spawnSync(venvPython, args, { cwd: benchRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    if (result.error !== undefined) throw result.error;
    if (result.status !== 0) {
        throw new Error(`AppWorld tasks query failed (${result.status ?? result.signal}): ${(result.stderr || result.stdout).trim()}`);
    }
    const parsed = JSON.parse(result.stdout.trim()) as {
        dataset: string;
        toolCounts: Record<string, number>;
        totalTools: number;
        tasks: AppWorldTaskMeta[];
    };
    return {
        dataset: parsed.dataset || null,
        toolCounts: parsed.toolCounts,
        totalTools: parsed.totalTools,
        tasks: parsed.tasks,
    };
};

interface ActiveBridge {
    readonly ready: BridgeReadyPayload;
    readonly child: ChildProcess;
    stopAndFinish(): Promise<number>;
}

const startTaskBridge = async (options: {
    readonly venvPython: string;
    readonly appworldRoot: string;
    readonly taskId: string;
    readonly experimentName: string;
    readonly topology: AppWorldTopology;
    readonly outputType: string;
    readonly gradeOutPath: string;
    readonly stderrLogPath: string;
    readonly preflight: boolean;
}): Promise<ActiveBridge> => {
    const stderrFd = openSync(options.stderrLogPath, "w");
    const args = [
        bridgePath,
        "serve-task",
        "--appworld-root", options.appworldRoot,
        "--task-id", options.taskId,
        "--experiment-name", options.experimentName,
        "--topology", options.topology,
        "--output-type", options.outputType,
        ...(options.preflight ? ["--preflight"] : ["--grade-out", options.gradeOutPath]),
    ];
    const child = spawn(options.venvPython, args, {
        cwd: benchRoot,
        stdio: ["pipe", "pipe", stderrFd],
    });
    closeSync(stderrFd);
    if (child.stdout === null || child.stdin === null) {
        throw new Error("AppWorld MCP bridge stdio pipes were not opened");
    }
    const bridgeStdin = child.stdin;

    const rl = createInterface({ input: child.stdout });
    const readyLine = await new Promise<string>((accept, reject) => {
        const timer = setTimeout(() => {
            child.kill("SIGKILL");
            reject(new Error(`AppWorld MCP bridge timed out starting task ${options.taskId}`));
        }, 60_000);
        rl.once("line", (line) => {
            clearTimeout(timer);
            accept(line);
        });
        child.once("error", (err) => {
            clearTimeout(timer);
            reject(err);
        });
        child.once("close", (code, sig) => {
            clearTimeout(timer);
            reject(new Error(`AppWorld MCP bridge exited (${code ?? sig}) before ready; see ${options.stderrLogPath}`));
        });
    });
    rl.close();

    const ready = JSON.parse(readyLine) as BridgeReadyPayload;
    let stopPromise: Promise<number> | undefined;

    const stopAndFinish = (): Promise<number> => {
        if (stopPromise !== undefined) return stopPromise;
        stopPromise = new Promise<number>((accept, reject) => {
            if (child.exitCode !== null) {
                accept(child.exitCode);
                return;
            }
            const forceKill = setTimeout(() => {
                if (child.exitCode === null) child.kill("SIGKILL");
            }, 30_000);
            forceKill.unref();
            child.once("error", (err) => {
                clearTimeout(forceKill);
                reject(err);
            });
            child.once("close", (code, sig) => {
                clearTimeout(forceKill);
                if (code === null) reject(new Error(`AppWorld MCP bridge terminated by signal ${sig}`));
                else accept(code);
            });
            try {
                bridgeStdin.end();
            } catch {
                child.kill("SIGTERM");
            }
        });
        return stopPromise;
    };

    return { ready, child, stopAndFinish };
};

const resolveRuntimeBin = (runtimeRequire: NodeRequire, pkgName: string, binName: string): string => {
    const pkgPath = runtimeRequire.resolve(`${pkgName}/package.json`);
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { bin: string | Record<string, string> };
    const rel = typeof pkg.bin === "string" ? pkg.bin : pkg.bin[binName];
    if (!rel) throw new Error(`Package ${pkgName} declares no bin '${binName}'`);
    return resolve(dirname(pkgPath), rel);
};

const verifyMcpServersLive = async (
    servers: Readonly<Record<string, string>>,
    expectedTotalTools: number,
): Promise<{
    readonly serverToolCounts: Record<string, number>;
    readonly totalTools: number;
    readonly simulatedClock: unknown;
    readonly activeTaskInstruction: string | null;
}> => {
    const serverToolCounts: Record<string, number> = {};
    let totalTools = 0;
    let simulatedClock: unknown = null;
    let activeTaskInstruction: string | null = null;

    for (const [alias, url] of Object.entries(servers)) {
        const client = new Client({ name: "plurnk-bench-appworld-preflight", version: "1.0.0" });
        const transport = new StreamableHTTPClientTransport(new URL(url));
        await client.connect(transport);
        try {
            const { tools } = await client.listTools();
            serverToolCounts[alias] = tools.length;
            totalTools += tools.length;
            if (tools.some((tool) => tool.name === "phone__get_current_date_and_time")) {
                const res = await client.callTool({ name: "phone__get_current_date_and_time", arguments: {} });
                const first = (res.content as Array<{ type?: string; text?: string }> | undefined)?.[0];
                if (first?.text) simulatedClock = JSON.parse(first.text);
            }
            if (tools.some((tool) => tool.name === "supervisor__show_active_task")) {
                const res = await client.callTool({ name: "supervisor__show_active_task", arguments: {} });
                const first = (res.content as Array<{ type?: string; text?: string }> | undefined)?.[0];
                if (first?.text) {
                    const parsed = JSON.parse(first.text) as { response?: { instruction?: string } };
                    activeTaskInstruction = parsed.response?.instruction ?? null;
                }
            }
        } finally {
            await client.close();
        }
    }

    if (totalTools !== expectedTotalTools) {
        throw new Error(`Expected ${expectedTotalTools} AppWorld MCP tools across ${Object.keys(servers).length} servers, listed ${totalTools}`);
    }
    return { serverToolCounts, totalTools, simulatedClock, activeTaskInstruction };
};

interface RunSingleTrialOptions {
    readonly taskMeta: AppWorldTaskMeta;
    readonly venvPython: string;
    readonly appworldRoot: string;
    readonly experimentName: string;
    readonly topology: AppWorldTopology;
    readonly outputType: string;
    readonly model: string;
    readonly timeoutSeconds: number;
    readonly overheadSeconds: number;
    readonly maxTurns: number;
    readonly preflight: boolean;
    readonly runtime: { readonly path: string; readonly provenance: unknown };
    readonly routeEnv: NodeJS.ProcessEnv;
    readonly loopbackPorts: readonly number[];
    readonly sources: Readonly<Record<string, ReturnType<typeof sourceProvenance>>>;
    readonly appworldRevision: string;
    readonly dataset: string | null;
    readonly signal?: AbortSignal;
}

interface SingleTrialOutcome {
    readonly taskId: string;
    readonly trialDir: string;
    readonly publishedRunDir: string | null;
    readonly record: BenchRecord | null;
    readonly mcpAliases: readonly string[];
}

const runSingleTrial = async (opts: RunSingleTrialOptions): Promise<SingleTrialOutcome> => {
    opts.signal?.throwIfAborted();
    const scratchRoot = jobsRoot("appworld");
    mkdirSync(scratchRoot, { recursive: true });
    const safeTask = opts.taskMeta.taskId.replaceAll(/[^A-Za-z0-9_.-]+/g, "-");
    const trialDir = mkdtempSync(resolve(scratchRoot, `${safeTask}-`));

    const workspaceDir = join(trialDir, "workspace");
    const isolatedHome = join(trialDir, "home");
    const isolatedXdgConfig = join(trialDir, "xdg-config");
    const isolatedXdgData = join(trialDir, "xdg-data");
    const isolatedXdgState = join(trialDir, "xdg-state");
    for (const dir of [workspaceDir, isolatedHome, isolatedXdgConfig, isolatedXdgData, isolatedXdgState]) {
        mkdirSync(dir, { recursive: true });
    }

    const runDir = opts.preflight
        ? null
        : allocateRunDirectory(benchmarksHome(), runLabelsFor("appworld", opts.taskMeta.taskId, opts.model));
    const agentDir = runDir ?? join(trialDir, "agent");
    if (runDir === null) {
        mkdirSync(agentDir, { recursive: true });
    } else {
        symlinkSync(runDir, join(trialDir, "agent"));
    }

    const gradeOutPath = join(trialDir, "verifier", "appworld-grade.json");
    mkdirSync(join(trialDir, "verifier"), { recursive: true });
    const bridgeStderrPath = join(trialDir, "appworld-bridge.stderr.log");

    const bridge = await startTaskBridge({
        venvPython: opts.venvPython,
        appworldRoot: opts.appworldRoot,
        taskId: opts.taskMeta.taskId,
        experimentName: opts.experimentName,
        topology: opts.topology,
        outputType: opts.outputType,
        gradeOutPath,
        stderrLogPath: bridgeStderrPath,
        preflight: opts.preflight,
    });

    const runtimeRequire = createRequire(join(opts.runtime.path, "package.json"));
    const { default: Launch } = await import(pathToFileURL(runtimeRequire.resolve("@plurnk/plurnk-service/launch")).href) as {
        default: {
            start(config: {
                command: string[];
                cwd: string;
                env: NodeJS.ProcessEnv;
                host: string;
                port: number;
                readyTimeoutMs: number;
                stopGraceMs: number;
                onOutput?: (stream: string, chunk: string | Buffer) => void;
            }): Promise<{ host: string; port: number; stop(): Promise<void> }>;
        };
    };
    const { default: EvidenceReader } = await import(pathToFileURL(runtimeRequire.resolve("@plurnk/plurnk-service/evidence")).href) as {
        default: { open: unknown };
    };
    const { Share } = await import(pathToFileURL(runtimeRequire.resolve("@plurnk/plurnk-digest")).href) as {
        Share: { write(args: { openEvidence: unknown; dbPath: string; folder: string }): Promise<void> };
    };

    const serviceBin = resolveRuntimeBin(runtimeRequire, "@plurnk/plurnk-service", "plurnk-service");
    const clientBin = resolveRuntimeBin(runtimeRequire, "@plurnk/plurnk", "plurnk");
    const envTestPath = join(opts.runtime.path, ".env.test");
    const dbPath = join(agentDir, "plurnk.db");
    const daemonLogPath = join(agentDir, "plurnk-service.log");

    const { env: candidateEnv, masked, aliases } = buildAppWorldCandidateEnv({
        routeEnv: opts.routeEnv,
        ambientKeys: Object.keys(process.env),
        servers: bridge.ready.servers,
        isolatedHome,
        isolatedXdgConfig,
        isolatedXdgData,
        isolatedXdgState,
    });

    writeJson(join(trialDir, "candidate-isolation.json"), {
        masked,
        webHosts: [],
        mcpHosts: ["127.0.0.1"],
        executors: aliases,
        topology: opts.topology,
        totalTools: bridge.ready.totalTools,
    });
    writeJson(join(trialDir, "runtime.json"), opts.runtime.provenance);

    if (opts.preflight) {
        let daemon: { host: string; port: number; stop(): Promise<void> } | undefined;
        try {
            const mcpProbe = await verifyMcpServersLive(bridge.ready.servers, bridge.ready.totalTools);
            const daemonLogFd = openSync(daemonLogPath, "w");
            try {
                daemon = await Launch.start({
                    command: [process.execPath, `--env-file=${envTestPath}`, serviceBin, "start"],
                    cwd: workspaceDir,
                    env: {
                        ...candidateEnv,
                        PLURNK_SERVICE_DB_PATH: dbPath,
                    },
                    host: "127.0.0.1",
                    port: 0,
                    readyTimeoutMs: 60_000,
                    stopGraceMs: 5_000,
                    onOutput: (_stream, chunk) => {
                        writeFileSync(daemonLogFd, chunk);
                    },
                });
            } finally {
                closeSync(daemonLogFd);
            }
            const preflightRecord = {
                ok: true,
                taskId: opts.taskMeta.taskId,
                topology: opts.topology,
                outputType: opts.outputType,
                serverCount: Object.keys(bridge.ready.servers).length,
                totalTools: mcpProbe.totalTools,
                serverToolCounts: mcpProbe.serverToolCounts,
                simulatedClock: mcpProbe.simulatedClock,
                activeTaskInstruction: mcpProbe.activeTaskInstruction,
                daemon: { host: daemon.host, port: daemon.port },
                appworldRevision: opts.appworldRevision,
                sources: opts.sources,
            };
            writeJson(join(trialDir, "preflight.json"), preflightRecord);
            return {
                taskId: opts.taskMeta.taskId,
                trialDir,
                publishedRunDir: null,
                record: null,
                mcpAliases: aliases,
            };
        } finally {
            await daemon?.stop().catch(() => undefined);
            await bridge.stopAndFinish().catch(() => undefined);
        }
    }

    const prompt = buildAppWorldPrompt(bridge.ready.task);
    const provenanceBase = {
        schemaVersion: 1,
        harness: "appworld",
        taskId: opts.taskMeta.taskId,
        scenarioId: opts.taskMeta.scenarioId,
        dataset: opts.dataset,
        topology: opts.topology,
        outputType: opts.outputType,
        serverCount: Object.keys(bridge.ready.servers).length,
        totalTools: bridge.ready.totalTools,
        toolCounts: bridge.ready.toolCounts,
        model: opts.model,
        aliasConfiguration: aliasConfiguration(opts.model, process.env),
        credentialKeys: environmentKeyNames(process.env),
        timeoutSeconds: opts.timeoutSeconds,
        maxTurns: opts.maxTurns,
        appworldRevision: opts.appworldRevision,
        sources: opts.sources,
        prompt,
        runDir,
    };
    writeJson(join(trialDir, "provenance.json"), provenanceBase);

    const slotLease = opts.loopbackPorts.length > 0
        ? await acquireLoopbackSlotLeases(opts.loopbackPorts, { signal: opts.signal })
        : null;

    const startedAt = new Date();
    const stdoutPath = join(agentDir, "plurnk.stdout.log");
    const stderrPath = join(agentDir, "plurnk.stderr.log");
    let daemon: { host: string; port: number; stop(): Promise<void> } | undefined;
    let clientResult: CandidateExit = { status: 1, signal: null, timedOut: false };

    try {
        const daemonLogFd = openSync(daemonLogPath, "w");
        try {
            daemon = await Launch.start({
                command: [process.execPath, `--env-file=${envTestPath}`, serviceBin, "start"],
                cwd: workspaceDir,
                env: {
                    ...candidateEnv,
                    PLURNK_SERVICE_DB_PATH: dbPath,
                },
                host: "127.0.0.1",
                port: 0,
                readyTimeoutMs: 60_000,
                stopGraceMs: 5_000,
                onOutput: (_stream, chunk) => {
                    writeFileSync(daemonLogFd, chunk);
                },
            });

            const argv = candidateArgv(workspaceDir, opts.timeoutSeconds, prompt, opts.maxTurns).slice(1);
            const stdoutFd = openSync(stdoutPath, "w");
            const stderrFd = openSync(stderrPath, "w");
            try {
                const clientChild = spawn(
                    process.execPath,
                    [clientBin, ...argv],
                    {
                        cwd: workspaceDir,
                        env: {
                            ...candidateEnv,
                            PLURNK_HOST: daemon.host,
                            PLURNK_PORT: String(daemon.port),
                        },
                        stdio: ["ignore", stdoutFd, stderrFd],
                    },
                );

                let timedOut = false;
                let cancelled = false;
                let spawnError: Error | undefined;
                const watchdogMs = opts.timeoutSeconds === -1
                    ? undefined
                    : (opts.timeoutSeconds + opts.overheadSeconds) * 1_000;
                const timer = watchdogMs === undefined
                    ? undefined
                    : setTimeout(() => {
                        timedOut = true;
                        clientChild.kill("SIGTERM");
                    }, watchdogMs);
                const onAbort = () => {
                    cancelled = true;
                    clientChild.kill("SIGTERM");
                };
                opts.signal?.addEventListener("abort", onAbort, { once: true });

                clientChild.once("error", (err) => {
                    spawnError = err;
                });
                const closed = await new Promise<{ status: number | null; signal: NodeJS.Signals | null }>((accept) => {
                    clientChild.once("close", (status, sig) => accept({ status, signal: sig }));
                });
                if (timer !== undefined) clearTimeout(timer);
                opts.signal?.removeEventListener("abort", onAbort);

                clientResult = {
                    status: closed.status,
                    signal: closed.signal,
                    timedOut,
                    cancelled,
                    ...(spawnError === undefined ? {} : { error: spawnError }),
                };
            } finally {
                closeSync(stdoutFd);
                closeSync(stderrFd);
            }
        } finally {
            closeSync(daemonLogFd);
        }
    } finally {
        await slotLease?.release().catch(() => undefined);
        if (daemon !== undefined) {
            await daemon.stop().catch(() => undefined);
            if (existsSync(dbPath)) {
                await Share.write({
                    openEvidence: EvidenceReader.open,
                    dbPath,
                    folder: join(agentDir, "digest"),
                }).catch(() => undefined);
            }
        }
        const bridgeExit = await bridge.stopAndFinish();
        if (bridgeExit !== 0) {
            throw new Error(`AppWorld bridge exited ${bridgeExit} during save/evaluation; see ${bridgeStderrPath}`);
        }
    }

    const finishedAt = new Date();
    if (existsSync(stdoutPath)) {
        const docLine = extractPlurnkDoc(readFileSync(stdoutPath, "utf8"));
        if (docLine !== null) {
            writeFileSync(join(agentDir, "plurnk.json"), `${docLine}\n`);
        }
    }

    if (existsSync(gradeOutPath)) {
        const grade = JSON.parse(readFileSync(gradeOutPath, "utf8")) as BridgeGradePayload;
        writeJson(join(trialDir, "verifier", "reward.json"), grade.reward);
        if (runDir !== null) {
            mkdirSync(join(runDir, "verifier"), { recursive: true });
            cpSync(gradeOutPath, join(runDir, "verifier", "appworld-grade.json"));
            writeJson(join(runDir, "verifier", "reward.json"), grade.reward);
        }
    }

    writeJson(join(trialDir, "result.json"), {
        schemaVersion: 2,
        trial_name: `${opts.model}-${opts.taskMeta.taskId}`,
        task_name: opts.taskMeta.taskId,
        config: { agent: { model_name: opts.model } },
        started_at: startedAt.toISOString(),
        finished_at: finishedAt.toISOString(),
        exception_info: exceptionInfo(clientResult, opts.timeoutSeconds),
    });

    const publishedRunDir = await publishTrial(
        trialDir,
        "appworld",
        benchmarksHome(),
        runDir === null ? {} : { runDir },
    );

    writeJson(join(trialDir, "provenance.json"), {
        ...provenanceBase,
        publishedRunDir,
    });
    if (publishedRunDir !== null) {
        writeJson(join(publishedRunDir, "provenance.json"), {
            ...provenanceBase,
            publishedRunDir,
        });
    }

    const recordPath = publishedRunDir !== null ? join(publishedRunDir, "record.json") : null;
    const record = recordPath !== null && existsSync(recordPath)
        ? (JSON.parse(readFileSync(recordPath, "utf8")) as BenchRecord)
        : null;

    return {
        taskId: opts.taskMeta.taskId,
        trialDir,
        publishedRunDir,
        record,
        mcpAliases: aliases,
    };
};

const runDatasetEvaluation = (options: {
    readonly venvPython: string;
    readonly appworldRoot: string;
    readonly experimentName: string;
    readonly dataset: string;
    readonly partialTaskIds: readonly string[] | null;
    readonly outPath: string;
}): void => {
    const args = [
        bridgePath,
        "evaluate-dataset",
        "--appworld-root", options.appworldRoot,
        "--experiment-name", options.experimentName,
        ...(options.partialTaskIds !== null
            ? ["--task-ids-json", JSON.stringify(options.partialTaskIds)]
            : ["--dataset", options.dataset]),
        "--out", options.outPath,
    ];
    const res = spawnSync(options.venvPython, args, { cwd: benchRoot, encoding: "utf8" });
    if (res.error !== undefined) throw res.error;
    if (res.status !== 0) {
        throw new Error(`AppWorld dataset evaluation failed (${res.status ?? res.signal}): ${(res.stderr || res.stdout).trim()}`);
    }
};

const stampNow = (): string =>
    new Date().toISOString().replaceAll(/[:.]/g, "-");

const main = async (): Promise<void> => {
    loadBenchmarkEnvironment(
        process.env.PLURNK_BENCH_APPWORLD_OPERATOR_ENV,
        resolve(benchRoot, ".env.defaults"),
    );

    const { values } = parseArgs({
        args: process.argv.slice(2),
        options: {
            task: { type: "string" },
            dataset: { type: "string" },
            model: { type: "string" },
            topology: { type: "string" },
            "output-type": { type: "string" },
            timeout: { type: "string" },
            "max-turns": { type: "string" },
            jobs: { type: "string" },
            only: { type: "string" },
            limit: { type: "string" },
            resume: { type: "string" },
            out: { type: "string" },
            preflight: { type: "boolean", default: false },
        },
        allowPositionals: false,
        strict: true,
    });

    const resumingDir = values.resume ? resolve(values.resume) : null;
    const savedCampaign = resumingDir !== null
        ? (JSON.parse(readFileSync(join(resumingDir, "campaign.json"), "utf8")) as {
            dataset: string;
            experimentName: string;
            topology: AppWorldTopology;
            outputType: string;
            model: string;
            plannedTaskIds: string[];
        })
        : null;

    const selectedTask = values.task?.trim() || undefined;
    const selectedDataset = values.dataset?.trim() || savedCampaign?.dataset || undefined;
    if (selectedTask !== undefined && selectedDataset !== undefined) {
        throw new Error("AppWorld runner accepts either --task <id> or --dataset <split>, not both");
    }
    if (selectedTask === undefined && selectedDataset === undefined) {
        if (values.preflight) {
            // Default preflight probes the first dev specimen with zero model calls.
        } else {
            throw new Error("AppWorld runner requires --task <task_id> or --dataset <train|dev|test_normal|test_challenge>");
        }
    }

    const topologyRaw = values.topology ?? savedCampaign?.topology ?? process.env.PLURNK_BENCH_APPWORLD_TOPOLOGY ?? "per-app";
    if (topologyRaw !== "per-app" && topologyRaw !== "monolithic") {
        throw new Error(`--topology must be 'per-app' or 'monolithic' (received '${topologyRaw}')`);
    }
    const topology: AppWorldTopology = topologyRaw;
    const outputType = values["output-type"] ?? savedCampaign?.outputType ?? process.env.PLURNK_BENCH_APPWORLD_OUTPUT_TYPE ?? "content_only";
    const model = values.model ?? savedCampaign?.model ?? selectedModel();

    const timeoutSeconds = values.timeout !== undefined
        ? Number(values.timeout)
        : Number(process.env.PLURNK_BENCH_APPWORLD_CANDIDATE_TIMEOUT_SEC ?? 900);
    if (!Number.isSafeInteger(timeoutSeconds) || timeoutSeconds === 0 || timeoutSeconds < -1) {
        throw new Error("--timeout must be a positive integer or -1");
    }
    const overheadSeconds = Number(process.env.PLURNK_BENCH_APPWORLD_CANDIDATE_OVERHEAD_SEC ?? 300);
    if (!Number.isSafeInteger(overheadSeconds) || overheadSeconds <= 0) {
        throw new Error("PLURNK_BENCH_APPWORLD_CANDIDATE_OVERHEAD_SEC must be a positive integer");
    }
    const maxTurns = values["max-turns"] !== undefined
        ? Number(values["max-turns"])
        : Number(process.env.PLURNK_BENCH_APPWORLD_MAX_TURNS ?? 60);
    if (!Number.isSafeInteger(maxTurns) || maxTurns <= 0) {
        throw new Error("--max-turns must be a positive integer");
    }
    const jobs = values.jobs !== undefined
        ? Number(values.jobs)
        : Number(process.env.PLURNK_BENCH_JOBS ?? 1);
    if (!Number.isSafeInteger(jobs) || jobs <= 0) {
        throw new Error("--jobs must be a positive integer");
    }

    const repository = process.env.PLURNK_BENCH_APPWORLD_SOURCE_REPOSITORY ?? "https://github.com/StonyBrookNLP/appworld.git";
    const revision = process.env.PLURNK_BENCH_APPWORLD_SOURCE_REVISION ?? "42b5bcf3cd334fee33f0c37c02070a9f5807add5";
    const excludeNewer = process.env.PLURNK_BENCH_APPWORLD_EXCLUDE_NEWER ?? "2026-09-04T00:00:00Z";
    const pythonVersion = process.env.PLURNK_BENCH_APPWORLD_PYTHON_VERSION ?? "3.13";
    const sourceDir = resolveFrom(benchRoot, process.env.PLURNK_BENCH_APPWORLD_SOURCE_CACHE ?? ".cache/appworld/source");
    const venvDir = resolveFrom(benchRoot, process.env.PLURNK_BENCH_APPWORLD_VENV ?? ".cache/appworld/venv");
    const appworldRoot = resolveFrom(benchRoot, process.env.PLURNK_BENCH_APPWORLD_ROOT ?? ".cache/appworld/root");

    const serviceRoot = resolveFrom(
        benchRoot,
        process.env.PLURNK_BENCH_APPWORLD_SERVICE_ROOT
            ?? process.env.PLURNK_SWEBENCH_SERVICE_ROOT
            ?? "../plurnk-service",
    );
    const clientRoot = requiredClientCheckout(
        benchRoot,
        {
            PLURNK_BENCH_APPWORLD_CLIENT_ROOT: process.env.PLURNK_SWEBENCH_CLIENT_ROOT ?? "../plurnk",
            ...process.env,
        },
        "PLURNK_BENCH_APPWORLD_CLIENT_ROOT",
    );
    const sources = values.preflight
        ? {
            bench: sourceProvenance(benchRoot),
            ...assertCleanSources({ service: serviceRoot, client: clientRoot }),
        }
        : assertCleanSources({
            bench: benchRoot,
            service: serviceRoot,
            client: clientRoot,
        });

    const venvPython = ensureAppWorldBootstrap({
        sourceDir,
        venvDir,
        appworldRoot,
        repository,
        revision,
        excludeNewer,
        pythonVersion,
    });

    const taskQuery = queryTasks(
        venvPython,
        appworldRoot,
        selectedDataset !== undefined
            ? { dataset: selectedDataset }
            : { task: selectedTask ?? (process.env.PLURNK_BENCH_APPWORLD_DEFAULT_TASK ?? "50e1ac9_1") },
    );

    let plannedTasks = [...taskQuery.tasks];
    if (values.only) {
        const allow = new Set(values.only.split(",").map((s) => s.trim()).filter(Boolean));
        plannedTasks = plannedTasks.filter((item) => allow.has(item.taskId) || allow.has(item.scenarioId));
    }
    if (values.limit !== undefined) {
        const limit = Number(values.limit);
        if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error("--limit must be a positive integer");
        plannedTasks = plannedTasks.slice(0, limit);
    }
    if (plannedTasks.length === 0) {
        throw new Error("Task selection matched zero AppWorld tasks");
    }

    const runtime = await prepareRuntime({ kind: "plurnk", serviceRoot, clientRoot, sources });
    const routeEnv = values.preflight ? {} : await plurnkEnvironment(serviceRoot, model, process.env);
    const transport = values.preflight
        ? { loopbackPorts: [], modelProxies: [] }
        : await resolveRouteModelTransport(serviceRoot, model, process.env);

    // Single-specimen or preflight path
    if (selectedDataset === undefined || values.preflight) {
        const target = plannedTasks[0]!;
        const experimentName = values.preflight
            ? `_preflight_${stampNow()}`
            : `plurnk_${model.replaceAll(/[^A-Za-z0-9_.-]+/g, "_")}_${target.taskId}_${stampNow()}`;
        const outcome = await runSingleTrial({
            taskMeta: target,
            venvPython,
            appworldRoot,
            experimentName,
            topology,
            outputType,
            model,
            timeoutSeconds,
            overheadSeconds,
            maxTurns,
            preflight: values.preflight === true,
            runtime,
            routeEnv,
            loopbackPorts: transport.loopbackPorts,
            sources,
            appworldRevision: revision,
            dataset: selectedDataset ?? null,
        });
        process.stdout.write(`artifact=${outcome.trialDir}\n`);
        if (values.preflight) {
            process.stdout.write(`ready=${outcome.trialDir}\n`);
            return;
        }
        if (outcome.publishedRunDir !== null) {
            process.stdout.write(`run=${outcome.publishedRunDir}\n`);
        }
        if (outcome.record?.outcome !== "pass") {
            process.exitCode = 1;
        }
        return;
    }

    // Official dataset campaign path ({§appworld})
    const campaignDir = resumingDir
        ?? (values.out ? resolve(values.out) : resolve(jobsRoot("appworld-campaigns"), `appworld-${selectedDataset}-${model}-${stampNow()}`));
    mkdirSync(campaignDir, { recursive: true });
    const experimentName = savedCampaign?.experimentName
        ?? `plurnk_${selectedDataset}_${model.replaceAll(/[^A-Za-z0-9_.-]+/g, "_")}_${stampNow()}`;

    const mcpAliases = topology === "monolithic"
        ? ["appworld"]
        : Object.keys(taskQuery.toolCounts);
    const serverCount = mcpAliases.length;

    const provenanceSummary = {
        appworldRevision: revision,
        serviceHead: sources.service?.head,
        clientHead: sources.client?.head,
        benchHead: sources.bench?.head,
    };

    const campaignMeta = {
        schemaVersion: 1,
        dataset: selectedDataset,
        experimentName,
        topology,
        outputType,
        model,
        totalTools: taskQuery.totalTools,
        serverCount,
        mcpAliases,
        timeoutSeconds,
        maxTurns,
        jobs,
        plannedTaskIds: plannedTasks.map((t) => t.taskId),
        provenance: provenanceSummary,
        sources,
    };
    writeJson(join(campaignDir, "campaign.json"), campaignMeta);
    process.stdout.write(`campaign=${campaignDir}\n`);

    const recordsPath = join(campaignDir, "records.jsonl");
    const completedRecords = new Map<string, BenchRecord>();
    if (existsSync(recordsPath)) {
        for (const line of readFileSync(recordsPath, "utf8").split("\n")) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            const rec = JSON.parse(trimmed) as BenchRecord;
            if (rec.reward !== undefined) completedRecords.set(rec.taskId, rec);
        }
    }

    const pending = plannedTasks.filter((t) => !completedRecords.has(t.taskId));
    const abortController = new AbortController();
    const onSig = () => abortController.abort(new Error("AppWorld campaign interrupted by operator"));
    process.once("SIGINT", onSig);
    process.once("SIGTERM", onSig);

    let nextIndex = 0;
    const worker = async (): Promise<void> => {
        while (!abortController.signal.aborted) {
            const current = nextIndex;
            nextIndex += 1;
            if (current >= pending.length) return;
            const taskMeta = pending[current]!;
            const outcome = await runSingleTrial({
                taskMeta,
                venvPython,
                appworldRoot,
                experimentName,
                topology,
                outputType,
                model,
                timeoutSeconds,
                overheadSeconds,
                maxTurns,
                preflight: false,
                runtime,
                routeEnv,
                loopbackPorts: transport.loopbackPorts,
                sources,
                appworldRevision: revision,
                dataset: selectedDataset,
                signal: abortController.signal,
            });
            if (outcome.record !== null) {
                // Strip absolute local DB path inside the portable campaign ledger while
                // retaining full numeric request/token/cost evidence; the full run<N>
                // directory keeps its local plurnk.db and digest for private drill-down.
                completedRecords.set(taskMeta.taskId, outcome.record);
                const portableRecord: BenchRecord = {
                    ...outcome.record,
                    ...(outcome.record.run === undefined
                        ? {}
                        : {
                            run: {
                                dbPath: `run:${outcome.publishedRunDir ? resolve(outcome.publishedRunDir).split("/").at(-1) : taskMeta.taskId}`,
                                ...(outcome.record.run.workspaceId === undefined ? {} : { workspaceId: outcome.record.run.workspaceId }),
                                ...(outcome.record.run.sessionId === undefined ? {} : { sessionId: outcome.record.run.sessionId }),
                                ...(outcome.record.run.loopId === undefined ? {} : { loopId: outcome.record.run.loopId }),
                            },
                        }),
                };
                writeFileSync(recordsPath, `${JSON.stringify(portableRecord)}\n`, { flag: "a" });
                process.stdout.write(
                    `[${completedRecords.size}/${plannedTasks.length}] ${taskMeta.taskId}: ${outcome.record.outcome} (turns=${outcome.record.turns}, wall=${(outcome.record.durationMs / 1000).toFixed(1)}s)\n`,
                );
            }
        }
    };

    try {
        await Promise.all(Array.from({ length: Math.min(jobs, Math.max(1, pending.length)) }, () => worker()));
    } finally {
        process.removeListener("SIGINT", onSig);
        process.removeListener("SIGTERM", onSig);
    }

    const gradedTaskIds = plannedTasks
        .map((t) => t.taskId)
        .filter((id) => completedRecords.has(id));
    if (gradedTaskIds.length > 0) {
        const evaluationsDir = join(campaignDir, "evaluations");
        mkdirSync(evaluationsDir, { recursive: true });
        const isFullSplit = gradedTaskIds.length === taskQuery.tasks.length;
        runDatasetEvaluation({
            venvPython,
            appworldRoot,
            experimentName,
            dataset: selectedDataset,
            partialTaskIds: isFullSplit ? null : gradedTaskIds,
            outPath: join(evaluationsDir, `${selectedDataset}.json`),
        });
        const nativeTxt = join(appworldRoot, "experiments", "outputs", experimentName, "evaluations", `${selectedDataset}.txt`);
        if (existsSync(nativeTxt)) {
            cpSync(nativeTxt, join(evaluationsDir, `${selectedDataset}.txt`));
        }
    }

    const aliasSet = new Set(mcpAliases);
    const telemetries = [...completedRecords.values()].map((rec) => loadTrialTelemetryFromRecord(rec, aliasSet));
    const summary = summarizeAppWorldCampaign({
        dataset: selectedDataset,
        topology,
        model,
        totalTools: taskQuery.totalTools,
        serverCount,
        plannedTaskIds: plannedTasks.map((t) => t.taskId),
        trials: telemetries,
    });
    const reportMd = renderAppWorldReportMarkdown(summary, provenanceSummary);
    writeJson(join(campaignDir, "report.json"), summary);
    writeFileSync(join(campaignDir, "REPORT.md"), reportMd);

    // {§appworld}: enforce public release hygiene (zero DB files, zero leaked env secrets).
    verifyPublishableBundle(campaignDir, process.env);
    process.stdout.write(reportMd);
};

if (import.meta.main) {
    void main().catch((error) => {
        const rendered = error instanceof Error ? error.stack ?? error.message : String(error);
        process.stderr.write(`${rendered}\n`);
        process.exitCode = 1;
    });
}
