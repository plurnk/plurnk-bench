#!/usr/bin/env node
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const cmd = process.argv[2];
if (cmd === "--version" || cmd === "version") {
    process.stdout.write("@plurnk/plurnk-service@14.9.1 fixture dist /usr/local/lib/node_modules/@plurnk/plurnk-service\n");
    process.exit(0);
}
if (cmd === "share") {
    const rest = process.argv.slice(3);
    const positionals = [];
    let format = null;
    for (let i = 0; i < rest.length; i += 1) {
        const arg = rest[i];
        if (arg.startsWith("--format=")) {
            format = arg.slice("--format=".length);
        } else if (arg === "--format") {
            format = rest[i + 1] ?? null;
            i += 1;
        } else if (!arg.startsWith("-")) {
            positionals.push(arg);
        }
    }
    const [dbPath, dest] = positionals;
    if (!dbPath || !dest || format !== "atif") {
        process.stderr.write(`usage: plurnk-service share <db> <dest> --format=atif (got ${rest.join(" ")})\n`);
        process.exit(2);
    }
    const source = new DatabaseSync(dbPath, { readOnly: true });
    const rows = source.prepare("SELECT body FROM evidence").all();
    source.close();
    const trajectory = {
        schema_version: "ATIF-v1.7",
        session_id: "plurnk-fixture-session",
        agent: {
            name: "plurnk",
            version: "14.9.1",
            model_name: "fireworks-ai/accounts/fireworks/models/kimi-k3",
        },
        steps: [
            {
                step_id: 1,
                timestamp: "2026-12-29T12:00:00Z",
                source: "user",
                message: "unaltered task",
            },
            {
                step_id: 2,
                timestamp: "2026-12-29T12:00:05Z",
                source: "agent",
                model_name: "fireworks-ai/accounts/fireworks/models/kimi-k3",
                message: String(rows[0]?.body ?? "done"),
                tool_calls: [
                    {
                        tool_call_id: "call_1_2_1",
                        function_name: "plurnk.work",
                        arguments: { prompt: "delegated check" },
                    },
                ],
                observation: {
                    results: [
                        {
                            source_call_id: "call_1_2_1",
                            content: "checked",
                            subagent_trajectory_ref: [
                                {
                                    trajectory_id: "subagent-work-1",
                                    session_id: "plurnk-fixture-session",
                                },
                            ],
                        },
                    ],
                },
                llm_call_count: 1,
                metrics: {
                    prompt_tokens: 1200,
                    completion_tokens: 150,
                    cached_tokens: 800,
                    cost_usd: 0.0125,
                },
            },
        ],
        final_metrics: {
            total_prompt_tokens: 1200,
            total_completion_tokens: 150,
            total_cached_tokens: 800,
            total_cost_usd: 0.02,
            total_steps: 2,
        },
        extra: {
            partial: false,
        },
        subagent_trajectories: [
            {
                schema_version: "ATIF-v1.7",
                session_id: "plurnk-fixture-session",
                trajectory_id: "subagent-work-1",
                agent: {
                    name: "plurnk",
                    version: "14.9.1",
                    model_name: "fireworks-ai/accounts/fireworks/models/kimi-k3",
                },
                steps: [
                    {
                        step_id: 1,
                        timestamp: "2026-12-29T12:00:02Z",
                        source: "user",
                        message: "delegated check",
                    },
                    {
                        step_id: 2,
                        timestamp: "2026-12-29T12:00:04Z",
                        source: "agent",
                        model_name: "fireworks-ai/accounts/fireworks/models/kimi-k3",
                        message: "checked",
                        llm_call_count: 1,
                        metrics: {
                            prompt_tokens: 500,
                            completion_tokens: 50,
                            cached_tokens: 200,
                            cost_usd: 0.0075,
                        },
                    },
                ],
                final_metrics: {
                    total_prompt_tokens: 500,
                    total_completion_tokens: 50,
                    total_cached_tokens: 200,
                    total_cost_usd: 0.0075,
                    total_steps: 2,
                },
                extra: {
                    partial: false,
                },
            },
        ],
    };
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, `${JSON.stringify(trajectory, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    process.exit(0);
}

if (process.env.TEST_BOOT_FAIL === "1") process.exit(7);
const path = process.env.PLURNK_SERVICE_DB_PATH;
const db = new DatabaseSync(path);
db.exec("PRAGMA journal_mode=WAL; CREATE TABLE evidence (body TEXT); INSERT INTO evidence VALUES ('committed before termination');");
writeFileSync(`${path}.ready`, "ready");
setInterval(() => {}, 1000);
const stop = () => { db.close(); process.exit(0); };
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
