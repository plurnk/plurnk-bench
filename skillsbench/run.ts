// SPEC {§skillsbench} {§swebench-evaluator} {§verdicts} {§publish} {§accounting-cost-completeness}.
// Containerized SkillsBench v1.1 evaluation runner: runs stock Plurnk (`sh`, `js`, `python3`)
// inside each task's digest-pinned official Docker image in paired `no_skills` and
// `with_skills` conditions, exposing task skills through Plurnk's standard `skill://`
// discovery root ($XDG_CONFIG_HOME/agents/skills), grades offline with /verifier/test.sh
// copied into the container only after agent exit, and emits forensic runs + publishable bundles.

import { spawnSync } from "node:child_process";
import { availableParallelism, totalmem } from "node:os";
import {
    appendFileSync,
    cpSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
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
import {
    loadSkillsBenchTrialTelemetry,
    renderSkillsBenchReportMarkdown,
    summarizeSkillsBenchCampaign,
    verifyPublishableBundle,
    type SkillsBenchCondition,
    type SkillsBenchTaskRef,
    type SkillsBenchTrialRow,
} from "./report.ts";

const moduleDir = dirname(fileURLToPath(import.meta.url));
const benchRoot = resolve(moduleDir, "..");
const containerScriptPath = resolve(moduleDir, "container.py");

export const LOCAL_STOCK_EXECUTORS = ["sh", "js", "python3"] as const;
export const DEPLOY_SMOKE_TASKS = [
    "citation-check",
    "court-form-filling",
    "dialogue-parser",
    "offer-letter-generator",
    "powerlifting-coef-calc",
] as const;

export interface ParsedSkillsBenchTask extends SkillsBenchTaskRef {
    readonly taskDir: string;
    readonly skillsDir: string;
    readonly verifierDir: string;
    readonly image: string;
    readonly prompt: string;
    readonly workdir: string;
    readonly networkMode: "public" | "no-network";
    readonly cpus: number;
    readonly memoryMb: number;
    readonly agentTimeoutSec: number;
    readonly verifierTimeoutSec: number;
}

export const parseTaskMarkdown = (raw: string): {
    readonly prompt: string;
    readonly workdir: string;
    readonly networkMode: "public" | "no-network";
    readonly cpus: number;
    readonly memoryMb: number;
    readonly agentTimeoutSec: number;
    readonly verifierTimeoutSec: number;
} => {
    const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(raw);
    const fm = match ? match[1]! : "";
    const prompt = (match ? match[2]! : raw).trim();
    const num = (re: RegExp, fallback: number): number => {
        const m = re.exec(fm);
        if (!m) return fallback;
        const v = Number(m[1]);
        return Number.isFinite(v) && v > 0 ? v : fallback;
    };
    const wdMatch = /^\s*workdir:\s*(\S+)/m.exec(fm);
    const nmMatch = /^\s*network_mode:\s*(\S+)/m.exec(fm);
    const networkMode = nmMatch?.[1] === "no-network" ? "no-network" : "public";
    return {
        prompt,
        workdir: wdMatch?.[1] ?? "/app",
        networkMode,
        cpus: num(/^\s*cpus:\s*([0-9.]+)/m, 2),
        memoryMb: num(/^\s*memory_mb:\s*([0-9.]+)/m, 4096),
        agentTimeoutSec: num(/agent:\s*\r?\n(?:[ \t]+[^\r\n]+\r?\n)*?[ \t]+timeout_sec:\s*([0-9.]+)/m, 900),
        verifierTimeoutSec: num(/verifier:\s*\r?\n(?:[ \t]+[^\r\n]+\r?\n)*?[ \t]+timeout_sec:\s*([0-9.]+)/m, 900),
    };
};

export const discoverTaskSkills = (skillsDir: string): readonly string[] => {
    if (!existsSync(skillsDir)) return [];
    return readdirSync(skillsDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && existsSync(join(skillsDir, d.name, "SKILL.md")))
        .map((d) => d.name)
        .toSorted();
};

export const buildSkillsBenchCandidateEnv = (options: {
    readonly routeEnv: NodeJS.ProcessEnv;
    readonly ambientKeys: Iterable<string>;
    readonly condition: SkillsBenchCondition;
    readonly networkMode?: "public" | "no-network";
}): {
    readonly env: NodeJS.ProcessEnv;
    readonly masked: readonly string[];
} => {
    const isolation = candidateIsolation(options.ambientKeys);
    const sanitized: NodeJS.ProcessEnv = { ...options.routeEnv };
    delete sanitized.PLURNK_EXECS_ONLY;
    for (const exec of LOCAL_STOCK_EXECUTORS) {
        delete sanitized[`PLURNK_EXECS_${exec.toUpperCase()}`];
    }
    const env: NodeJS.ProcessEnv = {
        ...sanitized,
        ...isolation.overrides,
        PLURNK_MCP_ENABLED: "0",
        PLURNK_SKILLS_ENABLED: "1",
        PLURNK_SKILLS_WORKSPACE_SOURCES: "",
        PLURNK_SERVICE_ROOTS: options.condition === "with_skills" ? "global" : "",
        PLURNK_EXECS_PLURNK_QUESTION: "0",
        PLURNK_SERVICE_PROPOSALS: "accept",
        PLURNK_SERVICE_FILE_CREATE_SCOPE: "anywhere",
        PLURNK_SCHEMES_HTTP_ENABLED: options.networkMode === "public" ? "1" : "0",
        PLURNK_SERVICE_POLICY: "",
        PLURNK_MEMBERS_workspace: "**",
        PLURNK_MEMBERS_ENABLED: "1",
    };
    return { env, masked: isolation.masked };
};

export const buildSkillsBenchPreflightScript = (skillNames: readonly string[], condition: SkillsBenchCondition): string => [
    'await plurnk.read({ path: "mcp:///plurnk.json", range: "1,-1" });',
    'await plurnk.find({ path: "skill://*/SKILL.md" });',
    ...(condition === "with_skills"
        ? skillNames.map((name) => `await plurnk.read({ path: ${JSON.stringify(`skill://${name}/SKILL.md`)}, range: "1,40" });`)
        : []),
].join("\n") + "\n";

export const verifySkillsBenchPreflight = (
    scriptStdout: string,
    skillNames: readonly string[],
    condition: SkillsBenchCondition,
): {
    readonly plurnkTools: readonly string[];
    readonly discoveredSkills: readonly string[];
} => {
    const parsed = JSON.parse(scriptStdout) as {
        results?: ReadonlyArray<{ readonly status?: number; readonly content?: string }>;
    };
    const results = parsed.results ?? [];
    const expectedLen = 2 + (condition === "with_skills" ? skillNames.length : 0);
    if (results.length !== expectedLen) {
        throw new Error(`Expected ${expectedLen} preflight results (${condition}), got ${results.length}`);
    }
    const plurnkRes = results[0]!;
    if (plurnkRes.status !== 200 || typeof plurnkRes.content !== "string") {
        throw new Error(`mcp:///plurnk.json read failed (${plurnkRes.status ?? "unknown"})`);
    }
    const catalog = JSON.parse(plurnkRes.content) as { tools?: ReadonlyArray<{ readonly name?: string }> };
    const plurnkTools = (catalog.tools ?? [])
        .map((t) => t.name)
        .filter((n): n is string => typeof n === "string");
    for (const exec of LOCAL_STOCK_EXECUTORS) {
        if (!plurnkTools.includes(exec)) {
            throw new Error(`Stock executor '${exec}' missing from mcp:///plurnk.json (${plurnkTools.join(", ")})`);
        }
    }
    if (plurnkTools.includes("question")) {
        throw new Error("Unattended container preflight unexpectedly exposed 'question'");
    }
    const findRes = results[1]!;
    if (findRes.status !== 200 || typeof findRes.content !== "string") {
        throw new Error(`skill://*/SKILL.md find failed (${findRes.status ?? "unknown"})`);
    }
    const discoveredSkills = [...new Set(
        [...findRes.content.matchAll(/skill:\/\/([^/\s]+)\/SKILL\.md/g)].map((m) => m[1]!),
    )].toSorted();

    if (condition === "no_skills") {
        const leaked = skillNames.filter((name) => discoveredSkills.includes(name));
        if (leaked.length > 0) {
            throw new Error(`no_skills preflight leaked task skills: ${leaked.join(", ")}`);
        }
    } else {
        const missing = skillNames.filter((name) => !discoveredSkills.includes(name));
        if (missing.length > 0) {
            throw new Error(`with_skills preflight missed task skills: ${missing.join(", ")} (saw: ${discoveredSkills.join(", ")})`);
        }
        for (const [idx, name] of skillNames.entries()) {
            const readRes = results[2 + idx]!;
            if (readRes.status !== 200 || typeof readRes.content !== "string" || readRes.content.trim().length === 0) {
                throw new Error(`with_skills preflight failed to read skill://${name}/SKILL.md (status ${readRes.status ?? "unknown"})`);
            }
        }
    }
    return { plurnkTools, discoveredSkills };
};

interface RawTaskSetFile {
    readonly task_set: string;
    readonly tasks: ReadonlyArray<{
        readonly task_id: string;
        readonly task_digest: string;
        readonly category: string;
        readonly difficulty: string;
        readonly tags?: readonly string[];
    }>;
}

const loadCatalog = (cacheRoot: string): {
    readonly taskSet: string;
    readonly tasks: readonly ParsedSkillsBenchTask[];
    readonly byId: ReadonlyMap<string, ParsedSkillsBenchTask>;
} => {
    const taskSetPath = join(cacheRoot, "task_set_v1.1.json");
    const imagesPath = join(cacheRoot, "prebuilt_images_v1.1.json");
    const tasksRoot = join(cacheRoot, "source", "tasks");
    if (!existsSync(taskSetPath) || !existsSync(imagesPath) || !existsSync(tasksRoot)) {
        throw new Error(
            `SkillsBench cache incomplete under ${cacheRoot}. Expected task_set_v1.1.json, prebuilt_images_v1.1.json, and source/tasks/.`,
        );
    }
    const rawSet = JSON.parse(readFileSync(taskSetPath, "utf8")) as RawTaskSetFile;
    const rawImages = JSON.parse(readFileSync(imagesPath, "utf8")) as Record<string, string>;
    const tasks: ParsedSkillsBenchTask[] = rawSet.tasks.map((entry) => {
        const taskDir = join(tasksRoot, entry.task_id);
        const image = rawImages[entry.task_id];
        if (!image) throw new Error(`Missing prebuilt image for SkillsBench task '${entry.task_id}'`);
        const md = parseTaskMarkdown(readFileSync(join(taskDir, "task.md"), "utf8"));
        const skillsDir = join(taskDir, "environment", "skills");
        const verifierDir = join(taskDir, "verifier");
        return {
            taskId: entry.task_id,
            taskDigest: entry.task_digest,
            category: entry.category,
            difficulty: entry.difficulty,
            tags: entry.tags ?? [],
            skillNames: discoverTaskSkills(skillsDir),
            taskDir,
            skillsDir,
            verifierDir,
            image,
            ...md,
        };
    });
    return {
        taskSet: rawSet.task_set,
        tasks,
        byId: new Map(tasks.map((t) => [t.taskId, t])),
    };
};

const ensureDockerImage = (imageRef: string): string => {
    const inspect = spawnSync("docker", ["image", "inspect", "--format", "{{.Id}}", imageRef], { encoding: "utf8" });
    if (inspect.status === 0 && inspect.stdout.trim()) {
        return inspect.stdout.trim();
    }
    const pull = spawnSync("docker", ["pull", imageRef], { stdio: "inherit" });
    if (pull.status !== 0) {
        throw new Error(`docker pull failed for ${imageRef}`);
    }
    return dockerImageId(imageRef);
};

export const taskContainerResources = (task: { readonly cpus: number; readonly memoryMb: number }): {
    readonly cpus: number;
    readonly memoryMb: number;
} => ({
    cpus: Math.min(availableParallelism(), Math.max(1, Math.round(task.cpus))),
    memoryMb: Math.min(Math.floor(totalmem() / (1024 * 1024)), Math.max(2048, Math.round(task.memoryMb))),
});

interface RunSingleTrialOptions {
    readonly task: ParsedSkillsBenchTask;
    readonly condition: SkillsBenchCondition;
    readonly model: string;
    readonly maxTimeoutSec: number;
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
    readonly skillsbenchRevision: string;
    readonly taskSet: string;
    readonly signal?: AbortSignal;
}

const runSingleTrial = async (opts: RunSingleTrialOptions): Promise<{
    readonly taskId: string;
    readonly condition: SkillsBenchCondition;
    readonly trialDir: string;
    readonly publishedRunDir: string | null;
    readonly row: SkillsBenchTrialRow | null;
}> => {
    opts.signal?.throwIfAborted();
    const imageId = ensureDockerImage(opts.task.image);
    const scratchRoot = jobsRoot("skillsbench");
    mkdirSync(scratchRoot, { recursive: true });
    const safeTask = opts.task.taskId.replaceAll(/[^A-Za-z0-9_.-]+/g, "-");
    const trialDir = mkdtempSync(resolve(scratchRoot, `${safeTask}-${opts.condition}-`));
    const repoStub = join(trialDir, "empty-repo");
    mkdirSync(repoStub, { recursive: true });

    const runDir = opts.preflight
        ? null
        : allocateRunDirectory(benchmarksHome(), runLabelsFor("skillsbench", `${opts.task.taskId}-${opts.condition}`, opts.model));
    const agentDir = runDir ?? join(trialDir, "agent");
    if (runDir === null) {
        mkdirSync(agentDir, { recursive: true });
    } else {
        symlinkSync(runDir, join(trialDir, "agent"));
    }

    const { env: candidateEnv, masked } = buildSkillsBenchCandidateEnv({
        routeEnv: opts.routeEnv,
        ambientKeys: Object.keys(process.env),
        condition: opts.condition,
        networkMode: opts.task.networkMode,
    });
    writeJson(join(trialDir, "candidate-isolation.json"), {
        condition: opts.condition,
        masked,
        localExecutors: [...LOCAL_STOCK_EXECUTORS],
        skillNames: opts.condition === "with_skills" ? opts.task.skillNames : [],
        networkMode: opts.task.networkMode,
    });
    writeJson(join(trialDir, "runtime.json"), opts.runtime.provenance);

    const { cpus, memoryMb } = taskContainerResources(opts.task);

    if (opts.preflight) {
        const scriptPath = join(agentDir, "preflight.plurnk");
        writeFileSync(scriptPath, buildSkillsBenchPreflightScript(opts.task.skillNames, opts.condition));
        const exit = await runContainer({
            trial: trialDir,
            runtime: opts.runtime.path,
            repository: repoStub,
            agent: agentDir,
            image: imageId,
            cpus,
            memoryMb,
            loopbackPorts: [],
            modelProxies: [],
            preflight: true,
            argv: [
                "plurnk",
                "--json",
                "--yolo",
                "--project-root", opts.task.workdir,
                "script", "/var/lib/plurnk/preflight.plurnk",
            ],
            env: candidateEnv,
        }, {
            python: "python3",
            script: containerScriptPath,
            extra: {
                workdir: opts.task.workdir,
                networkMode: "no-network",
                ...(opts.condition === "with_skills" ? { skillsDir: opts.task.skillsDir } : {}),
            },
            disableSlotLease: true,
            signal: opts.signal,
            timeoutMs: opts.overheadSec * 1_000,
        });
        if (exit.status !== 0) {
            throw new Error(
                `SkillsBench preflight (${opts.condition}) failed (${exit.status ?? exit.signal ?? "unknown"}); see ${trialDir}/container.stderr.log and ${agentDir}/plurnk.stderr.log`,
            );
        }
        const verified = verifySkillsBenchPreflight(
            readFileSync(join(agentDir, "plurnk.stdout.log"), "utf8"),
            opts.task.skillNames,
            opts.condition,
        );
        writeJson(join(trialDir, "preflight.json"), {
            ok: true,
            taskId: opts.task.taskId,
            condition: opts.condition,
            image: opts.task.image,
            ...verified,
        });
        return { taskId: opts.task.taskId, condition: opts.condition, trialDir, publishedRunDir: null, row: null };
    }

    const startedAt = new Date();
    const effectiveAgentTimeoutSec = opts.maxTimeoutSec > 0
        ? Math.min(opts.task.agentTimeoutSec, opts.maxTimeoutSec)
        : opts.task.agentTimeoutSec;
    const totalTimeoutMs = (effectiveAgentTimeoutSec + opts.task.verifierTimeoutSec + opts.overheadSec) * 1_000;
    const argv = candidateArgv(opts.task.workdir, effectiveAgentTimeoutSec, opts.task.prompt, opts.maxTurns);

    const provenanceBase = {
        schemaVersion: 1,
        harness: "skillsbench",
        taskSet: opts.taskSet,
        taskId: opts.task.taskId,
        taskDigest: opts.task.taskDigest,
        condition: opts.condition,
        category: opts.task.category,
        difficulty: opts.task.difficulty,
        skillNames: opts.condition === "with_skills" ? opts.task.skillNames : [],
        model: opts.model,
        aliasConfiguration: aliasConfiguration(opts.model, process.env),
        credentialKeys: environmentKeyNames(process.env),
        timeoutSeconds: effectiveAgentTimeoutSec,
        maxTurns: opts.maxTurns,
        image: opts.task.image,
        imageId,
        skillsbenchRevision: opts.skillsbenchRevision,
        sources: opts.sources,
        runDir,
    };
    writeJson(join(trialDir, "provenance.json"), provenanceBase);

    const containerExit = await runContainer({
        trial: trialDir,
        runtime: opts.runtime.path,
        repository: repoStub,
        agent: agentDir,
        image: imageId,
        cpus,
        memoryMb,
        loopbackPorts: [...opts.modelTransport.loopbackPorts],
        modelProxies: opts.modelTransport.modelProxies,
        preflight: false,
        argv,
        env: candidateEnv,
    }, {
        python: "python3",
        script: containerScriptPath,
        extra: {
            workdir: opts.task.workdir,
            networkMode: opts.task.networkMode,
            verifierDir: opts.task.verifierDir,
            verifierTimeoutSec: opts.task.verifierTimeoutSec,
            ...(opts.condition === "with_skills" ? { skillsDir: opts.task.skillsDir } : {}),
        },
        signal: opts.signal,
        timeoutMs: totalTimeoutMs,
    });

    const finishedAt = new Date();
    const plurnkStdoutPath = join(agentDir, "plurnk.stdout.log");
    if (existsSync(plurnkStdoutPath)) {
        const docLine = extractPlurnkDoc(readFileSync(plurnkStdoutPath, "utf8"));
        if (docLine !== null) {
            writeFileSync(join(agentDir, "plurnk.json"), `${docLine}\n`);
        }
    }

    const rewardPath = join(trialDir, "verifier", "reward.json");
    if (existsSync(rewardPath)) {
        const rawReward = JSON.parse(readFileSync(rewardPath, "utf8")) as {
            reward?: number;
            partial?: number;
            missingReward?: boolean;
        };
        const normalized: RewardJson = {
            reward: rawReward.reward === 1 ? 1 : 0,
            partial: typeof rawReward.partial === "number" ? rawReward.partial : (rawReward.reward === 1 ? 1 : 0),
        };
        if (!rawReward.missingReward) {
            writeJson(rewardPath, normalized);
            if (runDir !== null) {
                mkdirSync(join(runDir, "verifier"), { recursive: true });
                writeJson(join(runDir, "verifier", "reward.json"), normalized);
            }
        }
    }

    writeJson(join(trialDir, "result.json"), {
        schemaVersion: 2,
        trial_name: `${opts.model}-${opts.task.taskId}-${opts.condition}`,
        task_name: opts.task.taskId,
        config: { agent: { model_name: opts.model } },
        started_at: startedAt.toISOString(),
        finished_at: finishedAt.toISOString(),
        exception_info: exceptionInfo(containerExit, effectiveAgentTimeoutSec),
    });

    const publishedRunDir = await publishTrial(
        trialDir,
        "skillsbench",
        benchmarksHome(),
        runDir === null ? {} : { runDir },
    );

    if (publishedRunDir !== null) {
        writeJson(join(publishedRunDir, "provenance.json"), { ...provenanceBase, publishedRunDir });
        const executionJson = join(trialDir, "candidate-execution.json");
        if (existsSync(executionJson)) {
            cpSync(executionJson, join(publishedRunDir, "candidate-execution.json"));
        }
    }

    const recordPath = publishedRunDir !== null ? join(publishedRunDir, "record.json") : null;
    const record = recordPath !== null && existsSync(recordPath)
        ? (JSON.parse(readFileSync(recordPath, "utf8")) as BenchRecord)
        : null;
    const row = record !== null ? loadSkillsBenchTrialTelemetry(record, opts.task, opts.condition) : null;
    return {
        taskId: opts.task.taskId,
        condition: opts.condition,
        trialDir,
        publishedRunDir,
        row,
    };
};

const runWithConcurrency = async <T>(
    items: readonly T[],
    concurrency: number,
    worker: (item: T, index: number) => Promise<void>,
): Promise<void> => {
    let cursor = 0;
    const workers = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
        while (cursor < items.length) {
            const idx = cursor++;
            await worker(items[idx]!, idx);
        }
    });
    await Promise.all(workers);
};

const main = async () => {
    const { values } = parseArgs({
        options: {
            preflight: { type: "boolean", default: false },
            smoke: { type: "boolean", default: false },
            task: { type: "string" },
            dataset: { type: "string" },
            condition: { type: "string", default: "both" },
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
            "Usage: npm run skillsbench -- [options]",
            "",
            "Options:",
            "  --preflight                     Zero-inference check of no_skills & with_skills containers",
            "  --task <task-id>                Run one SkillsBench task (default dialogue-parser for preflight)",
            "  --smoke                         Run the official 5-task deploy-smoke-v1 subset",
            "  --dataset skillsbench-v1.1      Run the full 87-task skillsbench-v1.1 suite",
            "  --condition <both|with_skills|no_skills>  Default: both",
            "  --model <alias>                 Plurnk model alias (default from PLURNK_MODEL cascade)",
            "  --jobs <n>                      Parallel workers (default 1; GPU slot leases auto-serialize local GPU)",
            "  --max-turns <n>                 Max agent loop turns (default PLURNK_BENCH_SKILLSBENCH_MAX_TURNS)",
            "  --timeout <sec>                 Cap per-task agent timeout in seconds",
            "  --out <dir>                     Campaign output directory",
            "  --resume <dir>                  Resume an interrupted campaign directory in place",
            "",
        ].join("\n"));
        return;
    }

    loadBenchmarkEnvironment(process.env.PLURNK_BENCH_SKILLSBENCH_OPERATOR_ENV, join(benchRoot, ".env.defaults"));
    const cacheRoot = resolveFrom(benchRoot, process.env.PLURNK_BENCH_SKILLSBENCH_CACHE ?? ".cache/skillsbench");
    const catalog = loadCatalog(cacheRoot);
    const revision = spawnSync("git", ["-C", join(cacheRoot, "source"), "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim() || "unknown";

    const serviceRoot = resolveFrom(
        benchRoot,
        process.env.PLURNK_BENCH_SKILLSBENCH_SERVICE_ROOT
            ?? process.env.PLURNK_SWEBENCH_SERVICE_ROOT
            ?? "../plurnk-service",
    );
    const clientRoot = requiredClientCheckout(
        benchRoot,
        {
            PLURNK_BENCH_SKILLSBENCH_CLIENT_ROOT: process.env.PLURNK_SWEBENCH_CLIENT_ROOT ?? "../plurnk",
            ...process.env,
        },
        "PLURNK_BENCH_SKILLSBENCH_CLIENT_ROOT",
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

    const runtime = await prepareRuntime({ kind: "plurnk", serviceRoot, clientRoot, sources });

    const model = values.model ?? selectedModel();
    const maxTurns = Number(values["max-turns"] ?? process.env.PLURNK_BENCH_SKILLSBENCH_MAX_TURNS ?? -1);
    const maxTimeoutSec = Number(values.timeout ?? process.env.PLURNK_BENCH_SKILLSBENCH_CANDIDATE_TIMEOUT_SEC ?? -1);
    const overheadSec = Number(process.env.PLURNK_BENCH_SKILLSBENCH_CANDIDATE_OVERHEAD_SEC ?? 300);
    const jobs = Math.max(1, Number(values.jobs ?? "1"));

    const conditionRaw = values.condition ?? "both";
    const conditions: readonly SkillsBenchCondition[] = conditionRaw === "both"
        ? ["no_skills", "with_skills"]
        : conditionRaw === "no_skills" || conditionRaw === "with_skills"
            ? [conditionRaw]
            : (() => { throw new Error(`Invalid --condition '${conditionRaw}'`); })();

    if (values.preflight) {
        const taskId = values.task ?? "dialogue-parser";
        const task = catalog.byId.get(taskId);
        if (!task) throw new Error(`Unknown SkillsBench task '${taskId}'`);
        const results = [];
        for (const cond of ["no_skills", "with_skills"] as const) {
            const out = await runSingleTrial({
                task,
                condition: cond,
                model,
                maxTimeoutSec,
                overheadSec,
                maxTurns,
                preflight: true,
                runtime,
                routeEnv: {},
                modelTransport: { loopbackPorts: [], modelProxies: [] },
                sources,
                skillsbenchRevision: revision,
                taskSet: catalog.taskSet,
            });
            results.push(JSON.parse(readFileSync(join(out.trialDir, "preflight.json"), "utf8")));
        }
        process.stdout.write(JSON.stringify({ ok: true, taskId, results }, null, 2) + "\n");
        return;
    }

    const routeEnv = await plurnkEnvironment(serviceRoot, model, process.env);
    const modelTransport = await resolveRouteModelTransport(serviceRoot, model, process.env);

    let selectedTasks: readonly ParsedSkillsBenchTask[];
    let taskSetLabel: string;
    if (values.task) {
        const t = catalog.byId.get(values.task);
        if (!t) throw new Error(`Unknown SkillsBench task '${values.task}'`);
        selectedTasks = [t];
        taskSetLabel = `single:${t.taskId}`;
    } else if (values.smoke) {
        selectedTasks = DEPLOY_SMOKE_TASKS.map((id) => {
            const t = catalog.byId.get(id);
            if (!t) throw new Error(`Missing smoke task '${id}'`);
            return t;
        });
        taskSetLabel = "deploy-smoke-v1";
    } else if (values.dataset === "skillsbench-v1.1" || values.resume) {
        selectedTasks = catalog.tasks;
        taskSetLabel = catalog.taskSet;
    } else {
        throw new Error("Specify --preflight, --task <id>, --smoke, --dataset skillsbench-v1.1, or --resume <dir>");
    }

    const stamp = new Date().toISOString().replaceAll(/[:.]/g, "-");
    const campaignDir = values.resume
        ? resolve(values.resume)
        : values.out
            ? resolve(values.out)
            : join(jobsRoot("skillsbench-campaigns"), `${taskSetLabel}-${model}-${stamp}`);
    mkdirSync(campaignDir, { recursive: true });

    const recordsPath = join(campaignDir, "records.jsonl");
    const existingRows: SkillsBenchTrialRow[] = existsSync(recordsPath)
        ? readFileSync(recordsPath, "utf8")
            .split("\n")
            .filter((l) => l.trim().length > 0)
            .map((l) => JSON.parse(l) as SkillsBenchTrialRow)
        : [];
    const completedKeys = new Set(existingRows.map((r) => `${r.taskId}::${r.condition}`));

    const campaignMetaPath = join(campaignDir, "campaign.json");
    const campaignMeta = existsSync(campaignMetaPath)
        ? JSON.parse(readFileSync(campaignMetaPath, "utf8")) as Record<string, unknown>
        : {
            schemaVersion: 1,
            harness: "skillsbench",
            taskSet: taskSetLabel,
            model,
            conditions,
            maxTurns,
            maxTimeoutSec,
            skillsbenchRevision: revision,
            sources,
            startedAt: new Date().toISOString(),
            tasks: selectedTasks.map((t): SkillsBenchTaskRef => ({
                taskId: t.taskId,
                taskDigest: t.taskDigest,
                category: t.category,
                difficulty: t.difficulty,
                tags: t.tags,
                skillNames: t.skillNames,
            })),
        };
    writeJson(campaignMetaPath, campaignMeta);

    const allRows: SkillsBenchTrialRow[] = [...existingRows];
    const workItems: Array<{ readonly task: ParsedSkillsBenchTask; readonly condition: SkillsBenchCondition }> = [];
    for (const task of selectedTasks) {
        for (const condition of conditions) {
            if (!completedKeys.has(`${task.taskId}::${condition}`)) {
                workItems.push({ task, condition });
            }
        }
    }

    process.stderr.write(
        `SkillsBench ${taskSetLabel} (${model}): ${workItems.length} trials queued (${existingRows.length} already completed), jobs=${jobs}\n`,
    );

    await runWithConcurrency(workItems, jobs, async (item, idx) => {
        const res = await runSingleTrial({
            task: item.task,
            condition: item.condition,
            model,
            maxTimeoutSec,
            overheadSec,
            maxTurns,
            preflight: false,
            runtime,
            routeEnv,
            modelTransport,
            sources,
            skillsbenchRevision: revision,
            taskSet: taskSetLabel,
        });
        if (res.row) {
            allRows.push(res.row);
            appendFileSync(recordsPath, JSON.stringify(res.row) + "\n");
            const r = res.row.record;
            process.stderr.write(
                `[${idx + 1}/${workItems.length}] ${item.task.taskId} (${item.condition}) -> ${r.outcome} reward=${r.reward ?? "—"} partial=${r.testPassFraction ?? "—"} turns=${r.turns} wall=${(r.durationMs / 1000).toFixed(1)}s skillsRead=${res.row.skillReads ?? "—"}\n`,
            );
            const partialSummary = summarizeSkillsBenchCampaign({
                taskSet: taskSetLabel,
                model,
                tasks: selectedTasks,
                rows: allRows,
            });
            writeJson(join(campaignDir, "report.json"), partialSummary);
            writeFileSync(join(campaignDir, "REPORT.md"), renderSkillsBenchReportMarkdown(partialSummary, campaignMeta));
        }
    });

    const finalSummary = summarizeSkillsBenchCampaign({
        taskSet: taskSetLabel,
        model,
        tasks: selectedTasks,
        rows: allRows,
    });
    writeJson(join(campaignDir, "report.json"), finalSummary);
    const md = renderSkillsBenchReportMarkdown(finalSummary, campaignMeta);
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
