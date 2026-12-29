import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const BENCH_ROOT = dirname(HERE);

test("{§hf-lite-preflight} community-light.manifest.json freezes 2026-12-18b with 87 Terminal-Bench 2.1 and 50 DeepSWE tasks across 3 setups", () => {
    const raw = readFileSync(join(HERE, "community-light.manifest.json"), "utf8");
    const doc = JSON.parse(raw) as {
        version: string;
        attempts: number;
        setups: { name: string; model: string; effort: string }[];
        tasks: { "terminal-bench-2.1": string[]; "deep-swe": string[] };
    };
    assert.equal(doc.version, "2026-12-18b");
    assert.equal(doc.attempts, 1);
    assert.deepEqual(
        doc.setups.map((s) => `${s.model}@${s.effort}`),
        [
            "zai-org/GLM-5.3-Flash@low",
            "deepseek-ai/DeepSeek-V4.1-Flash@low",
            "thinkingmachines/Inkling-2-Mini@deepinfra@max",
        ],
    );
    const tb = doc.tasks["terminal-bench-2.1"];
    const ds = doc.tasks["deep-swe"];
    assert.equal(tb.length, 87);
    assert.equal(ds.length, 50);
    assert.equal(new Set(tb).size, 87, "Terminal-Bench 2.1 task IDs must be unique");
    assert.equal(new Set(ds).size, 50, "DeepSWE task IDs must be unique");
});

test("{§hf-lite-preflight} canary-12.manifest.json selects 12 unique trap tasks drawn strictly from community-light 2026-12-18b", () => {
    const light = JSON.parse(readFileSync(join(HERE, "community-light.manifest.json"), "utf8")) as {
        version: string;
        tasks: { "terminal-bench-2.1": string[]; "deep-swe": string[] };
    };
    const canary = JSON.parse(readFileSync(join(HERE, "canary-12.manifest.json"), "utf8")) as {
        parent_version: string;
        tasks: { "terminal-bench-2.1": string[]; "deep-swe": string[] };
        traps: { benchmark: "terminal-bench-2.1" | "deep-swe"; task: string; category: string; checks: string[] }[];
    };
    assert.equal(canary.parent_version, light.version);
    const tb = canary.tasks["terminal-bench-2.1"];
    const ds = canary.tasks["deep-swe"];
    assert.equal(tb.length, 9);
    assert.equal(ds.length, 3);
    assert.equal(new Set([...tb, ...ds]).size, 12);

    const lightTb = new Set(light.tasks["terminal-bench-2.1"]);
    const lightDs = new Set(light.tasks["deep-swe"]);
    for (const t of tb) assert.ok(lightTb.has(t), `${t} must belong to community-light terminal-bench-2.1`);
    for (const t of ds) assert.ok(lightDs.has(t), `${t} must belong to community-light deep-swe`);

    assert.equal(canary.traps.length, 12);
    const categories = new Set(canary.traps.map((t) => t.category));
    for (const expected of [
        "minimal-userland-bootstrap",
        "background-daemon-survival",
        "multimodal-vision",
        "anti-leak-and-atif-audit",
    ]) {
        assert.ok(categories.has(expected), `missing trap category ${expected}`);
    }
});

test("{§hf-lite-preflight} community/plurnk/manifest.json passes offline HLB schema, sentinel, conformity, and modality rendering checks", () => {
    const out = execFileSync("python3", [join(HERE, "hlb_manifest.py"), "--json"], {
        cwd: BENCH_ROOT,
        encoding: "utf8",
    });
    const report = JSON.parse(out) as {
        ok: boolean;
        id: string;
        version: string;
        output_limit_fact: string;
        errors: string[];
        conformity: string[];
    };
    assert.equal(report.ok, true, JSON.stringify(report));
    assert.equal(report.id, "plurnk");
    assert.equal(report.output_limit_fact, "max_output_tokens");
    assert.deepEqual(report.errors, []);
    assert.deepEqual(report.conformity, []);

    const renderedTextOnly = JSON.parse(
        execFileSync(
            "python3",
            [
                join(HERE, "hlb_manifest.py"),
                "--render-model",
                "thinkingmachines/Inkling-2-Mini@deepinfra",
                "--render-effort",
                "max",
            ],
            { cwd: BENCH_ROOT, encoding: "utf8" },
        ),
    ) as {
        files: Record<string, { content: Record<string, unknown> }>;
        env: Record<string, string>;
        run: string;
        trajectory: string;
    };
    const envContent = renderedTextOnly.files["$HOME/.config/plurnk/.env"]?.content ?? {};
    assert.equal(envContent.PLURNK_MODEL, "hlb/thinkingmachines/Inkling-2-Mini@deepinfra");
    assert.equal(envContent.PLURNK_PROVIDERS_EFFORT, "max");
    assert.equal(envContent.PLURNK_PROVIDERS_CONTEXT_WINDOW, 262_144);
    assert.equal(envContent.PLURNK_PROVIDERS_MAX_OUTPUT_TOKENS, 32_768);
    assert.equal(
        "PLURNK_PROVIDERS_PROVIDER_HLB_INPUT_MODALITIES" in envContent,
        false,
        "text-only CANONICAL_LIMITS must omit image input modality ($if: images)",
    );
    assert.equal(renderedTextOnly.env.HLB_PLURNK_API_KEY, "${HLB_SANDBOX_KEY}");
    assert.equal(renderedTextOnly.env.PLURNK_SERVICE_PROPOSALS, "accept");
    assert.equal(renderedTextOnly.env.PLURNK_EXECS_PLURNK_QUESTION, "0");
    assert.equal(renderedTextOnly.trajectory, "atif");
    assert.match(renderedTextOnly.run, /--json --yolo --auto/);
    assert.match(renderedTextOnly.run, /--share \/logs\/agent\/trajectory\.json/);
});
