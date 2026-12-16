// SPEC {§mcpmark} {§swebench-evaluator} {§verdicts} {§publish} {§accounting-cost-completeness}.
// Containerized MCPMark local evaluation runner (`filesystem` 30 standard tasks +
// `postgres` 21 standard tasks): runs stock Plurnk (`sh`, `js`, `python3`) inside an
// airgapped `no-network` Docker container with the task's pinned upstream MCP server
// bridged from the host, grades final state with MCPMark's official verify.py, and
// emits forensic runs + self-publishable campaign bundles.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
    appendFileSync,
    closeSync,
    cpSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    openSync,
    readFileSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { aliasConfiguration, environmentKeyNames, resolveFrom, writeJson } from "../src/benchlet-runtime.ts";
import { candidateIsolation } from "../src/candidate-isolation.ts";
import { requiredClientCheckout } from "../src/client-checkout.ts";
import { benchmarksHome, jobsRoot, loadBenchmarkEnvironment, selectedModel } from "../src/host-paths.ts";
import type { RewardJson } from "../src/ingest.ts";
import { publishTrial, runLabelsFor } from "../src/publish.ts";
import type { BenchRecord } from "../src/record.ts";
import { allocateRunDirectory } from "../src/run-directory.ts";
import { assertCleanSources, sourceProvenance } from "../src/source-provenance.ts";
import { runContainer, type ModelProxyRoute } from "../swebench/container.ts";
import { candidateArgv, dockerImageId, exceptionInfo, extractPlurnkDoc } from "../swebench/run.ts";
import { plurnkEnvironment, prepareRuntime, resolveRouteModelTransport } from "../swebench/runtime.ts";
import { acquireLoopbackSlotLeases } from "../swebench/slot-lease.ts";
import {
    loadMcpMarkTrialTelemetry,
    renderMcpMarkReportMarkdown,
    summarizeMcpMarkCampaign,
    verifyPublishableBundle,
    type McpMarkService,
    type McpMarkTaskRef,
    type McpMarkTrialRow,
} from "./report.ts";

const moduleDir = dirname(fileURLToPath(import.meta.url));
const benchRoot = resolve(moduleDir, "..");
const bridgePath = resolve(moduleDir, "bridge.py");

export const DEFAULT_MCPMARK_IMAGE =
    "python:3.13-bookworm@sha256:24350ce1cdf71fde4eb3d42047cb2e822b461d9ec32308138e0fec7d450c4135";
export const LOCAL_STOCK_EXECUTORS = ["sh", "js", "python3"] as const;

export interface McpMarkTaskMeta extends McpMarkTaskRef {
    readonly instruction: string;
}

export interface BridgeReadyPayload {
    readonly ready: true;
    readonly port: number;
    readonly service: McpMarkService;
    readonly servers: Readonly<Record<string, string>>;
    readonly toolCounts: Readonly<Record<string, number>>;
    readonly totalTools: number;
    readonly task: McpMarkTaskMeta;
}

export interface BridgeGradePayload {
    readonly service: McpMarkService;
    readonly categoryId: string;
    readonly taskId: string;
    readonly name: string;
    readonly success: boolean;
    readonly reward: RewardJson;
    readonly verificationOutput?: string | null;
    readonly verificationError?: string | null;
    readonly errorMessage?: string | null;
}

export const buildMcpMarkPrompt = (task: McpMarkTaskMeta): string => [
    "<task>",
    task.instruction.trim(),
    "</task>",
    "",
    `Complete this task autonomously in this airgapped container. Local files under /testbed are an empty scratchpad; the target ${task.service} environment is accessed exclusively through the connected \`${task.service}\` MCP server (\`mcp:///${task.service}.json\`).`,
].join("\n");

export const buildMcpMarkCandidateEnv = (options: {
    readonly routeEnv: NodeJS.ProcessEnv;
    readonly ambientKeys: Iterable<string>;
    readonly servers: Readonly<Record<string, string>>;
}): {
    readonly env: NodeJS.ProcessEnv;
    readonly masked: readonly string[];
    readonly aliases: readonly string[];
} => {
    const aliases = Object.keys(options.servers);
    if (aliases.length === 0) {
        throw new Error("MCPMark bridge reported zero MCP servers");
    }
    for (const [alias, url] of Object.entries(options.servers)) {
        if (!/^[a-z][a-z0-9]*$/.test(alias)) {
            throw new Error(`Invalid MCPMark MCP alias '${alias}'`);
        }
        const parsed = new URL(url);
        if (parsed.hostname !== "127.0.0.1") {
            throw new Error(`MCPMark MCP server '${alias}' must bind 127.0.0.1, got '${parsed.hostname}'`);
        }
    }
    const isolation = candidateIsolation(options.ambientKeys);
    const mcpDefinitions: Record<string, string> = {};
    for (const [alias, url] of Object.entries(options.servers)) {
        mcpDefinitions[`PLURNK_MCP_${alias}`] = JSON.stringify({ type: "streamable-http", url });
        mcpDefinitions[`PLURNK_MCP_${alias}_ENABLED`] = "1";
    }
    const sanitized: NodeJS.ProcessEnv = { ...options.routeEnv };
    delete sanitized.PLURNK_EXECS_ONLY;
    for (const exec of LOCAL_STOCK_EXECUTORS) {
        delete sanitized[`PLURNK_EXECS_${exec.toUpperCase()}`];
    }
    const env: NodeJS.ProcessEnv = {
        ...sanitized,
        ...isolation.overrides,
        PLURNK_MCP_ENABLED: "1",
        PLURNK_MCP_PUBLIC_ONLY: "0",
        PLURNK_MCP_HTTPS_ONLY: "0",
        PLURNK_MCP_HOSTS: JSON.stringify(["127.0.0.1"]),
        PLURNK_MCP_WORKSPACE_TRANSPORTS: "",
        ...mcpDefinitions,
        PLURNK_EXECS_PLURNK_QUESTION: "0",
        PLURNK_SCHEMES_HTTP_ENABLED: "0",
        PLURNK_SCHEMES_HTTP_HOSTS: "[]",
        PLURNK_SERVICE_PROPOSALS: "accept",
        PLURNK_SERVICE_POLICY: "",
        PLURNK_SERVICE_ROOTS: "project",
        PLURNK_MEMBERS_workspace: "**",
        PLURNK_MEMBERS_ENABLED: "1",
    };
    return { env, masked: isolation.masked, aliases };
};

export const PREFLIGHT_PROBE_TOOL: Readonly<Record<McpMarkService, string>> = {
    filesystem: "list_allowed_directories",
    postgres: "list_schemas",
};

export const buildMcpMarkPreflightScript = (alias: McpMarkService): string => [
    'await plurnk.read({ path: "mcp:///plurnk.json", range: "1,-1" });',
    `await plurnk.read({ path: ${JSON.stringify(`mcp:///${alias}.json`)}, range: "1,-1" });`,
    `await ${alias}.${PREFLIGHT_PROBE_TOOL[alias]}({});`,
    "await plurnk.wait({ seconds: 15 });",
].join("\n") + "\n";

export const verifyMcpMarkPreflight = (
    scriptStdout: string,
    alias: McpMarkService,
    expectedToolCount: number,
): {
    readonly plurnkTools: readonly string[];
    readonly serverTools: readonly string[];
    readonly probeTool: string;
    readonly probeOutcome: string;
} => {
    const parsed = JSON.parse(scriptStdout) as {
        results?: ReadonlyArray<{ readonly status?: number; readonly content?: string; readonly outcome?: string }>;
    };
    const results = parsed.results ?? [];
    if (results.length !== 4) {
        throw new Error(`Expected 4 preflight results for ${alias}, got ${results.length}`);
    }
    const plurnkRes = results[0]!;
    if (plurnkRes.status !== 200 || typeof plurnkRes.content !== "string") {
        throw new Error(`mcp:///plurnk.json read failed (${plurnkRes.status ?? "unknown"})`);
    }
    const plurnkCatalog = JSON.parse(plurnkRes.content) as { tools?: ReadonlyArray<{ readonly name?: string }> };
    const plurnkTools = (plurnkCatalog.tools ?? []).map((t) => t.name).filter((n): n is string => typeof n === "string");
    for (const exec of LOCAL_STOCK_EXECUTORS) {
        if (!plurnkTools.includes(exec)) {
            throw new Error(`Stock executor '${exec}' missing from mcp:///plurnk.json`);
        }
    }
    if (plurnkTools.includes("question")) {
        throw new Error("Unattended container preflight unexpectedly exposed 'question'");
    }
    const svcRes = results[1]!;
    if (svcRes.status !== 200 || typeof svcRes.content !== "string") {
        throw new Error(`mcp:///${alias}.json read failed (${svcRes.status ?? "unknown"})`);
    }
    const svcCatalog = JSON.parse(svcRes.content) as { tools?: ReadonlyArray<{ readonly name?: string }> };
    const serverTools = (svcCatalog.tools ?? []).map((t) => t.name).filter((n): n is string => typeof n === "string");
    if (serverTools.length !== expectedToolCount || serverTools.length === 0) {
        throw new Error(`Expected ${expectedToolCount} tools on ${alias}, saw ${serverTools.length}`);
    }
    const probeTool = PREFLIGHT_PROBE_TOOL[alias];
    const probeRes = results[2]!;
    if (probeRes.status !== 200) {
        throw new Error(`${alias}.${probeTool}({}) failed (${probeRes.status ?? "unknown"})`);
    }
    const waitRes = results[3]!;
    if (waitRes.status !== 200 && waitRes.status !== 202) {
        throw new Error(`plurnk.wait after ${alias}.${probeTool}({}) failed (${waitRes.status ?? "unknown"})`);
    }
    return {
        plurnkTools,
        serverTools,
        probeTool,
        probeOutcome: probeRes.outcome ?? "ok",
    };
};

export const extractFinalAnswerText = (docLine: string | null): string => {
    if (!docLine) return "";
    try {
        const parsed = JSON.parse(docLine) as Record<string, unknown>;
        if (typeof parsed.content === "string") return parsed.content;
        if (typeof parsed.message === "string") return parsed.message;
        if (typeof parsed.text === "string") return parsed.text;
        return "";
    } catch {
        return "";
    }
};

interface ActiveBridge {
    readonly child: ChildProcess;
    readonly ready: BridgeReadyPayload;
    readonly stopAndFinish: (finalText: string) => Promise<number>;
}

const ensureMcpMarkBootstrap = (cfg: {
    readonly sourceDir: string;
    readonly venvDir: string;
    readonly repository: string;
    readonly revision: string;
    readonly pythonVersion: string;
    readonly postgresPort: number;
    readonly withPostgres: boolean;
}): string => {
    const argv = [
        bridgePath,
        "bootstrap",
        "--source-dir", cfg.sourceDir,
        "--venv-dir", cfg.venvDir,
        "--repository", cfg.repository,
        "--revision", cfg.revision,
        "--python-version", cfg.pythonVersion,
        "--postgres-port", String(cfg.postgresPort),
        ...(cfg.withPostgres ? ["--with-postgres"] : []),
    ];
    const res = spawnSync("python3", argv, { encoding: "utf8" });
    if (res.status !== 0) {
        throw new Error(`MCPMark bootstrap failed (${res.status}): ${res.stderr || res.stdout}`);
    }
    const lastLine = res.stdout.trim().split("\n").at(-1) ?? "";
    const parsed = JSON.parse(lastLine) as { venvPython: string };
    return parsed.venvPython;
};

const queryTasks = (venvPython: string, sourceDir: string, service: "all" | McpMarkService): readonly McpMarkTaskMeta[] => {
    const res = spawnSync(
        venvPython,
        [bridgePath, "tasks", "--source-dir", sourceDir, "--service", service],
        { encoding: "utf8" },
    );
    if (res.status !== 0) {
        throw new Error(`MCPMark task listing failed (${res.status}): ${res.stderr || res.stdout}`);
    }
    const parsed = JSON.parse(res.stdout.trim().split("\n").at(-1) ?? "{}") as { tasks: McpMarkTaskMeta[] };
    return parsed.tasks;
};

const startTaskBridge = async (opts: {
    readonly venvPython: string;
    readonly sourceDir: string;
    readonly venvDir: string;
    readonly service: McpMarkService;
    readonly taskName: string;
    readonly postgresPort: number;
    readonly gradeOutPath: string;
    readonly stderrLogPath: string;
    readonly preflight: boolean;
}): Promise<ActiveBridge> => {
    const stderrFd = openSync(opts.stderrLogPath, "w");
    const child = spawn(
        opts.venvPython,
        [
            bridgePath,
            "serve",
            "--source-dir", opts.sourceDir,
            "--venv-dir", opts.venvDir,
            "--service", opts.service,
            "--task", opts.taskName,
            "--postgres-port", String(opts.postgresPort),
            ...(opts.preflight ? ["--preflight"] : ["--grade-out", opts.gradeOutPath]),
        ],
        { stdio: ["pipe", "pipe", stderrFd] },
    );
    closeSync(stderrFd);

    const ready = await new Promise<BridgeReadyPayload>((accept, reject) => {
        const rl = createInterface({ input: child.stdout! });
        let settled = false;
        const fail = (reason: Error) => {
            if (settled) return;
            settled = true;
            rl.close();
            reject(reason);
        };
        rl.on("line", (line) => {
            const trimmed = line.trim();
            if (!trimmed.startsWith("{")) return;
            try {
                const payload = JSON.parse(trimmed) as BridgeReadyPayload;
                if (payload.ready === true) {
                    settled = true;
                    rl.close();
                    accept(payload);
                }
            } catch {
                // Ignore non-JSON log lines.
            }
        });
        child.once("error", fail);
        child.once("exit", (code, sig) => {
            if (!settled) {
                const errLog = existsSync(opts.stderrLogPath) ? readFileSync(opts.stderrLogPath, "utf8").slice(-1500) : "";
                fail(new Error(`MCPMark bridge exited early (${code ?? sig ?? "unknown"}): ${errLog}`));
            }
        });
    });

    const stopAndFinish = async (finalText: string): Promise<number> => {
        if (child.exitCode !== null) return child.exitCode;
        return await new Promise<number>((accept) => {
            child.once("close", (code) => accept(code ?? 1));
            try {
                child.stdin?.end(JSON.stringify({ finalText }) + "\n");
            } catch {
                child.kill("SIGTERM");
            }
        });
    };

    return { child, ready, stopAndFinish };
};

interface RunSingleTrialOptions {
    readonly task: McpMarkTaskMeta;
    readonly venvPython: string;
    readonly sourceDir: string;
    readonly venvDir: string;
    readonly postgresPort: number;
    readonly model: string;
    readonly image: string;
    readonly imageId: string;
    readonly cpus: number;
    readonly memoryMb: number;
    readonly timeoutSec: number;
    readonly overheadSec: number;
    readonly maxTurns: number;
    readonly preflight: boolean;
    readonly runtime: { readonly path: string; readonly provenance: unknown };
    readonly routeEnv: NodeJS.ProcessEnv;
    readonly modelTransport: {
        readonly loopbackPorts: readonly number[];
        readonly modelProxies: readonly ModelProxyRoute[];
    };
    readonly sources: Readonly<Record<string, ReturnType<typeof sourceProvenance>>>;
    readonly mcpmarkRevision: string;
    readonly signal?: AbortSignal;
}

const runSingleTrial = async (opts: RunSingleTrialOptions): Promise<{
    readonly trialDir: string;
    readonly row: McpMarkTrialRow | null;
}> => {
    opts.signal?.throwIfAborted();
    const scratchRoot = jobsRoot("mcpmark");
    mkdirSync(scratchRoot, { recursive: true });
    const safeName = `${opts.task.service}-${opts.task.name}`.replaceAll(/[^A-Za-z0-9_.-]+/g, "-");
    const trialDir = mkdtempSync(resolve(scratchRoot, `${safeName}-`));
    const workspaceDir = join(trialDir, "workspace");
    mkdirSync(workspaceDir, { recursive: true });

    const runDir = opts.preflight
        ? null
        : allocateRunDirectory(benchmarksHome(), runLabelsFor("mcpmark", safeName, opts.model));
    const agentDir = runDir ?? join(trialDir, "agent");
    if (runDir === null) mkdirSync(agentDir, { recursive: true });
    else symlinkSync(runDir, join(trialDir, "agent"));

    const gradeOutPath = join(trialDir, "verifier", "mcpmark-grade.json");
    mkdirSync(join(trialDir, "verifier"), { recursive: true });
    const bridgeStderrPath = join(trialDir, "mcpmark-bridge.stderr.log");

    const slotLease = !opts.preflight && opts.modelTransport.loopbackPorts.length > 0
        ? await acquireLoopbackSlotLeases(opts.modelTransport.loopbackPorts, { signal: opts.signal })
        : null;

    let bridge: ActiveBridge;
    try {
        bridge = await startTaskBridge({
            venvPython: opts.venvPython,
            sourceDir: opts.sourceDir,
            venvDir: opts.venvDir,
            service: opts.task.service,
            taskName: opts.task.name,
            postgresPort: opts.postgresPort,
            gradeOutPath,
            stderrLogPath: bridgeStderrPath,
            preflight: opts.preflight,
        });
    } catch (err) {
        await slotLease?.release().catch(() => undefined);
        throw err;
    }

    const { env: candidateEnv, masked, aliases } = buildMcpMarkCandidateEnv({
        routeEnv: opts.routeEnv,
        ambientKeys: Object.keys(process.env),
        servers: bridge.ready.servers,
    });
    writeJson(join(trialDir, "candidate-isolation.json"), {
        masked,
        localExecutors: [...LOCAL_STOCK_EXECUTORS],
        mcpServers: aliases,
        totalTools: bridge.ready.totalTools,
    });
    writeJson(join(trialDir, "runtime.json"), opts.runtime.provenance);

    if (opts.preflight) {
        try {
            writeFileSync(join(workspaceDir, ".preflight.plurnk"), buildMcpMarkPreflightScript(opts.task.service));
            const exit = await runContainer({
                trial: trialDir,
                runtime: opts.runtime.path,
                repository: workspaceDir,
                agent: agentDir,
                image: opts.imageId,
                cpus: opts.cpus,
                memoryMb: opts.memoryMb,
                loopbackPorts: [bridge.ready.port],
                modelProxies: [],
                preflight: false,
                argv: ["plurnk", "--json", "--yolo", "--project-root", "/testbed", "script", "/testbed/.preflight.plurnk"],
                env: candidateEnv,
            }, {
                disableSlotLease: true,
                signal: opts.signal,
                timeoutMs: opts.overheadSec * 1_000,
            });
            if (exit.status !== 0) {
                throw new Error(`MCPMark preflight (${opts.task.service}) failed (${exit.status ?? exit.signal ?? "unknown"})`);
            }
            const verified = verifyMcpMarkPreflight(
                readFileSync(join(agentDir, "plurnk.stdout.log"), "utf8"),
                opts.task.service,
                bridge.ready.totalTools,
            );
            writeJson(join(trialDir, "preflight.json"), {
                ok: true,
                service: opts.task.service,
                task: opts.task.name,
                totalTools: bridge.ready.totalTools,
                ...verified,
            });
            return { trialDir, row: null };
        } finally {
            await slotLease?.release().catch(() => undefined);
            await bridge.stopAndFinish("").catch(() => undefined);
        }
    }

    const prompt = buildMcpMarkPrompt(bridge.ready.task);
    const provenanceBase = {
        schemaVersion: 1,
        harness: "mcpmark",
        service: opts.task.service,
        categoryId: opts.task.categoryId,
        taskId: opts.task.taskId,
        taskName: opts.task.name,
        image: opts.image,
        imageId: opts.imageId,
        totalTools: bridge.ready.totalTools,
        model: opts.model,
        aliasConfiguration: aliasConfiguration(opts.model, process.env),
        credentialKeys: environmentKeyNames(process.env),
        timeoutSeconds: opts.timeoutSec,
        maxTurns: opts.maxTurns,
        mcpmarkRevision: opts.mcpmarkRevision,
        sources: opts.sources,
        runDir,
    };
    writeJson(join(trialDir, "provenance.json"), provenanceBase);

    const bridgedPorts = [...new Set([...opts.modelTransport.loopbackPorts, bridge.ready.port])].sort((a, b) => a - b);
    const startedAt = new Date();
    const stdoutPath = join(agentDir, "plurnk.stdout.log");
    let clientResult;
    let docLine: string | null = null;

    try {
        try {
            clientResult = await runContainer({
                trial: trialDir,
                runtime: opts.runtime.path,
                repository: workspaceDir,
                agent: agentDir,
                image: opts.imageId,
                cpus: opts.cpus,
                memoryMb: opts.memoryMb,
                loopbackPorts: bridgedPorts,
                modelProxies: opts.modelTransport.modelProxies,
                preflight: false,
                argv: candidateArgv("/testbed", opts.timeoutSec, prompt, opts.maxTurns),
                env: candidateEnv,
            }, {
                disableSlotLease: true,
                signal: opts.signal,
                ...(opts.timeoutSec > 0 ? { timeoutMs: (opts.timeoutSec + opts.overheadSec) * 1_000 } : {}),
            });
        } finally {
            await slotLease?.release().catch(() => undefined);
        }
        if (existsSync(stdoutPath)) {
            docLine = extractPlurnkDoc(readFileSync(stdoutPath, "utf8"));
            if (docLine !== null) writeFileSync(join(agentDir, "plurnk.json"), `${docLine}\n`);
        }
    } finally {
        const finalText = extractFinalAnswerText(docLine);
        const bridgeExit = await bridge.stopAndFinish(finalText);
        if (bridgeExit !== 0) {
            throw new Error(`MCPMark bridge exited ${bridgeExit} during verification; see ${bridgeStderrPath}`);
        }
    }

    const finishedAt = new Date();
    if (existsSync(gradeOutPath)) {
        const grade = JSON.parse(readFileSync(gradeOutPath, "utf8")) as BridgeGradePayload;
        writeJson(join(trialDir, "verifier", "reward.json"), grade.reward);
        if (runDir !== null) {
            mkdirSync(join(runDir, "verifier"), { recursive: true });
            cpSync(gradeOutPath, join(runDir, "verifier", "mcpmark-grade.json"));
            writeJson(join(runDir, "verifier", "reward.json"), grade.reward);
        }
    }

    writeJson(join(trialDir, "result.json"), {
        schemaVersion: 2,
        trial_name: `${opts.model}-${safeName}`,
        task_name: opts.task.name,
        config: { agent: { model_name: opts.model } },
        started_at: startedAt.toISOString(),
        finished_at: finishedAt.toISOString(),
        exception_info: exceptionInfo(clientResult, opts.timeoutSec),
    });

    const publishedRunDir = await publishTrial(
        trialDir,
        "mcpmark",
        benchmarksHome(),
        runDir === null ? {} : { runDir },
    );
    if (publishedRunDir !== null) {
        writeJson(join(publishedRunDir, "provenance.json"), { ...provenanceBase, publishedRunDir });
        const executionJson = join(trialDir, "candidate-execution.json");
        if (existsSync(executionJson)) cpSync(executionJson, join(publishedRunDir, "candidate-execution.json"));
    }

    const recordPath = publishedRunDir !== null ? join(publishedRunDir, "record.json") : null;
    const record = recordPath !== null && existsSync(recordPath)
        ? (JSON.parse(readFileSync(recordPath, "utf8")) as BenchRecord)
        : null;
    const row = record !== null ? loadMcpMarkTrialTelemetry(record, opts.task) : null;
    return { trialDir, row };
};

const main = async () => {
    const { values } = parseArgs({
        options: {
            preflight: { type: "boolean", default: false },
            service: { type: "string", default: "all" },
            task: { type: "string" },
            model: { type: "string" },
            jobs: { type: "string", default: "1" },
            "max-turns": { type: "string" },
            timeout: { type: "string" },
            out: { type: "string" },
            resume: { type: "string" },
            help: { type: "boolean", short: "h", default: false },
        },
        strict: true,
    });

    if (values.help) {
        process.stdout.write([
            "Usage: npm run mcpmark -- [options]",
            "",
            "Options:",
            "  --preflight                       Zero-inference check of filesystem/postgres MCP bridges",
            "  --service <filesystem|postgres|all>  Service suite (default: all)",
            "  --task <category/task_id>         Run one task",
            "  --model <alias>                   Plurnk model alias",
            "  --jobs <n>                        Parallel workers (default 1)",
            "  --max-turns <n>                   Max turns (default PLURNK_BENCH_MCPMARK_MAX_TURNS)",
            "  --timeout <sec>                   Agent timeout in seconds (default 600)",
            "  --out <dir>                       Campaign output directory",
            "  --resume <dir>                    Resume an interrupted campaign directory",
            "",
        ].join("\n"));
        return;
    }

    loadBenchmarkEnvironment(process.env.PLURNK_BENCH_MCPMARK_OPERATOR_ENV, join(benchRoot, ".env.defaults"));
    const serviceFilter = values.service ?? "all";
    if (serviceFilter !== "all" && serviceFilter !== "filesystem" && serviceFilter !== "postgres") {
        throw new Error(`--service must be filesystem, postgres, or all (got '${serviceFilter}')`);
    }

    const sourceDir = resolveFrom(benchRoot, process.env.PLURNK_BENCH_MCPMARK_SOURCE_CACHE ?? ".cache/mcpmark/source");
    const venvDir = resolveFrom(benchRoot, process.env.PLURNK_BENCH_MCPMARK_VENV ?? ".cache/mcpmark/venv");
    const repository = process.env.PLURNK_BENCH_MCPMARK_SOURCE_REPOSITORY ?? "https://github.com/eval-sys/mcpmark.git";
    const revision = process.env.PLURNK_BENCH_MCPMARK_SOURCE_REVISION ?? "cd45b7f57923b9b3985467f5139927575f83141c";
    const pythonVersion = process.env.PLURNK_BENCH_MCPMARK_PYTHON_VERSION ?? "3.12";
    const postgresPort = Number(process.env.PLURNK_BENCH_MCPMARK_POSTGRES_PORT ?? 5439);
    const image = process.env.PLURNK_BENCH_MCPMARK_IMAGE ?? DEFAULT_MCPMARK_IMAGE;
    const cpus = Number(process.env.PLURNK_BENCH_MCPMARK_CPUS ?? 2);
    const memoryMb = Number(process.env.PLURNK_BENCH_MCPMARK_MEMORY_MB ?? 4096);
    const timeoutSec = Number(values.timeout ?? process.env.PLURNK_BENCH_MCPMARK_CANDIDATE_TIMEOUT_SEC ?? 3600);
    const overheadSec = Number(process.env.PLURNK_BENCH_MCPMARK_CANDIDATE_OVERHEAD_SEC ?? 300);
    const maxTurns = Number(values["max-turns"] ?? process.env.PLURNK_BENCH_MCPMARK_MAX_TURNS ?? -1);
    const model = values.model ?? selectedModel();

    const serviceRoot = resolveFrom(
        benchRoot,
        process.env.PLURNK_BENCH_MCPMARK_SERVICE_ROOT ?? process.env.PLURNK_SWEBENCH_SERVICE_ROOT ?? "../plurnk-service",
    );
    const clientRoot = requiredClientCheckout(
        benchRoot,
        { PLURNK_BENCH_MCPMARK_CLIENT_ROOT: process.env.PLURNK_SWEBENCH_CLIENT_ROOT ?? "../plurnk", ...process.env },
        "PLURNK_BENCH_MCPMARK_CLIENT_ROOT",
    );
    const sources = values.preflight
        ? { bench: sourceProvenance(benchRoot), ...assertCleanSources({ service: serviceRoot, client: clientRoot }) }
        : assertCleanSources({ bench: benchRoot, service: serviceRoot, client: clientRoot });

    const withPostgres = serviceFilter === "all" || serviceFilter === "postgres";
    const venvPython = ensureMcpMarkBootstrap({
        sourceDir,
        venvDir,
        repository,
        revision,
        pythonVersion,
        postgresPort,
        withPostgres,
    });
    const imageId = dockerImageId(image);
    const runtime = await prepareRuntime({ kind: "plurnk", serviceRoot, clientRoot, sources });

    const allTasks = queryTasks(venvPython, sourceDir, serviceFilter);

    if (values.preflight) {
        const servicesToProbe: McpMarkService[] = serviceFilter === "all" ? ["filesystem", "postgres"] : [serviceFilter];
        const results = [];
        for (const svc of servicesToProbe) {
            const sample = allTasks.find((t) => t.service === svc);
            if (!sample) throw new Error(`No MCPMark tasks found for service '${svc}'`);
            const out = await runSingleTrial({
                task: sample,
                venvPython,
                sourceDir,
                venvDir,
                postgresPort,
                model,
                image,
                imageId,
                cpus,
                memoryMb,
                timeoutSec,
                overheadSec,
                maxTurns,
                preflight: true,
                runtime,
                routeEnv: {},
                modelTransport: { loopbackPorts: [], modelProxies: [] },
                sources,
                mcpmarkRevision: revision,
            });
            results.push(JSON.parse(readFileSync(join(out.trialDir, "preflight.json"), "utf8")));
        }
        process.stdout.write(JSON.stringify({ ok: true, results }, null, 2) + "\n");
        return;
    }

    const selectedTasks = values.task
        ? allTasks.filter((t) => t.name === values.task || `${t.service}/${t.name}` === values.task)
        : allTasks;
    if (selectedTasks.length === 0) {
        throw new Error(`No MCPMark tasks matched selector '${values.task ?? serviceFilter}'`);
    }

    const routeEnv = await plurnkEnvironment(serviceRoot, model, process.env);
    const modelTransport = await resolveRouteModelTransport(serviceRoot, model, process.env);

    const stamp = new Date().toISOString().replaceAll(/[:.]/g, "-");
    const campaignDir = values.resume
        ? resolve(values.resume)
        : values.out
            ? resolve(values.out)
            : join(jobsRoot("mcpmark-campaigns"), `${serviceFilter}-${model}-${stamp}`);
    mkdirSync(campaignDir, { recursive: true });

    const recordsPath = join(campaignDir, "records.jsonl");
    const existingRows: McpMarkTrialRow[] = existsSync(recordsPath)
        ? readFileSync(recordsPath, "utf8")
            .split("\n")
            .filter((l) => l.trim().length > 0)
            .map((l) => JSON.parse(l) as McpMarkTrialRow)
        : [];
    const doneKeys = new Set(existingRows.map((r) => `${r.service}::${r.name}`));

    const campaignMetaPath = join(campaignDir, "campaign.json");
    const campaignMeta = existsSync(campaignMetaPath)
        ? JSON.parse(readFileSync(campaignMetaPath, "utf8")) as Record<string, unknown>
        : {
            schemaVersion: 1,
            harness: "mcpmark",
            serviceFilter,
            model,
            maxTurns,
            timeoutSec,
            mcpmarkRevision: revision,
            sources,
            startedAt: new Date().toISOString(),
            tasks: selectedTasks.map((t): McpMarkTaskRef => ({
                service: t.service,
                categoryId: t.categoryId,
                taskId: t.taskId,
                name: t.name,
            })),
        };
    writeJson(campaignMetaPath, campaignMeta);

    const jobs = Math.max(1, Number.parseInt(values.jobs ?? "1", 10) || 1);
    const allRows: McpMarkTrialRow[] = [...existingRows];
    const pending = selectedTasks.filter((t) => !doneKeys.has(`${t.service}::${t.name}`));
    process.stderr.write(`MCPMark ${serviceFilter} (${model}): ${pending.length} tasks queued (${existingRows.length} done, jobs=${jobs})\n`);

    let nextIdx = 0;
    let completed = existingRows.length;
    const worker = async (): Promise<void> => {
        while (true) {
            const idx = nextIdx++;
            if (idx >= pending.length) return;
            const task = pending[idx]!;
            const res = await runSingleTrial({
                task,
                venvPython,
                sourceDir,
                venvDir,
                postgresPort,
                model,
                image,
                imageId,
                cpus,
                memoryMb,
                timeoutSec,
                overheadSec,
                maxTurns,
                preflight: false,
                runtime,
                routeEnv,
                modelTransport,
                sources,
                mcpmarkRevision: revision,
            });
            if (res.row) {
                allRows.push(res.row);
                completed += 1;
                appendFileSync(recordsPath, JSON.stringify(res.row) + "\n");
                const r = res.row.record;
                process.stderr.write(
                    `[${completed}/${selectedTasks.length}] ${task.service}/${task.name} -> ${r.outcome} reward=${r.reward ?? "—"} turns=${r.turns} wall=${(r.durationMs / 1000).toFixed(1)}s mcpCalls=${res.row.mcpToolCalls ?? "—"}\n`,
                );
                const summary = summarizeMcpMarkCampaign({ serviceFilter, model, tasks: selectedTasks, rows: allRows });
                writeJson(join(campaignDir, "report.json"), summary);
                writeFileSync(join(campaignDir, "REPORT.md"), renderMcpMarkReportMarkdown(summary, campaignMeta));
            }
        }
    };
    await Promise.all(Array.from({ length: Math.min(jobs, Math.max(1, pending.length)) }, () => worker()));

    const finalSummary = summarizeMcpMarkCampaign({ serviceFilter, model, tasks: selectedTasks, rows: allRows });
    writeJson(join(campaignDir, "report.json"), finalSummary);
    const md = renderMcpMarkReportMarkdown(finalSummary, campaignMeta);
    writeFileSync(join(campaignDir, "REPORT.md"), md);
    verifyPublishableBundle(campaignDir, process.env);
    process.stdout.write(md);
    process.stderr.write(`\nCampaign bundle verified clean at: ${campaignDir}\n`);
};

if (import.meta.url === `file://${process.argv[1]}`) {
    main().catch((err) => {
        process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
        process.exit(1);
    });
}
