// {§tier-corpus} Mechanical transport-authenticity and live-witness specification gate for `tiers/{live,demo}`:
// 1. Forbids `npm:ws` imports (`from "ws"`, `import("ws")`, `require("ws")`) and `Mock` / fake provider/transport doubles in `tiers/{live,demo}`.
// 2. Runs `plurnk-spec-check --include-live --test-witness '*'` across `plurnk-service`, `plurnk`, and `plurnk-web` `SPEC.md`s
//    under the shrinking `tiers/spec-witness-allowance.json` ratchet.

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_BENCH_ROOT = fileURLToPath(new URL("..", import.meta.url));

const WS_IMPORT_RE =
    /\b(?:from\s*["']ws["']|import\s*\(\s*["']ws["']\s*\)|require\s*\(\s*["']ws["']\s*\))/u;
const MOCK_DOUBLE_RE = /\b(?:Mock|PacketCapturingMock|makeMockResponse|startMock[A-Za-z0-9_]*)\b/u;

const stripComments = (source) =>
    source
        .replace(/\/\*[\s\S]*?\*\//gu, (m) => m.replace(/[^\n]/gu, " "))
        .replace(/\/\/[^\n]*/gu, "");

const walkTierSourceFiles = (dir, rootDir = dir) => {
    if (!existsSync(dir)) return [];
    const results = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            results.push(...walkTierSourceFiles(full, rootDir));
        } else if (/\.(?:[cm]?[jt]sx?)$/iu.test(entry.name)) {
            results.push({
                relPath: path.relative(rootDir, full).replaceAll(path.sep, "/"),
                content: readFileSync(full, "utf8"),
            });
        }
    }
    return results.toSorted((a, b) => a.relPath.localeCompare(b.relPath));
};

export const evaluateTiersSourcePolicy = (files) => {
    const violations = [];
    for (const { relPath, content } of files) {
        const code = stripComments(content);
        const lines = code.split("\n");
        for (let idx = 0; idx < lines.length; idx += 1) {
            const line = lines[idx] ?? "";
            if (WS_IMPORT_RE.test(line)) {
                violations.push(
                    `${relPath}:${idx + 1}: forbidden npm:ws import in real-model tier; use native globalThis.WebSocket / @plurnk/plurnk-acp/client`,
                );
            }
            if (MOCK_DOUBLE_RE.test(line)) {
                violations.push(
                    `${relPath}:${idx + 1}: forbidden Mock/fake double in real-model tier`,
                );
            }
        }
    }
    return violations;
};

export const discoverExternalSpecs = (benchRoot = DEFAULT_BENCH_ROOT) => {
    const serviceRoot = path.resolve(
        benchRoot,
        process.env.PLURNK_BENCHLET_SERVICE_ROOT ?? "../plurnk-service",
    );
    const clientRoot = path.resolve(
        benchRoot,
        process.env.PLURNK_BENCHLET_CLIENT_ROOT ?? path.resolve(serviceRoot, "../plurnk"),
    );
    const webRoot = path.resolve(
        benchRoot,
        process.env.PLURNK_WEB_CHECKOUT ?? path.resolve(serviceRoot, "../plurnk-web"),
    );

    const imports = [];
    if (existsSync(serviceRoot)) {
        for (const entry of readdirSync(serviceRoot, { withFileTypes: true })) {
            if (!entry.isDirectory() || !entry.name.startsWith("plurnk-")) continue;
            const specPath = path.join(serviceRoot, entry.name, "SPEC.md");
            if (existsSync(specPath)) imports.push(specPath);
        }
        const scriptsSpec = path.join(serviceRoot, "scripts", "SPEC.md");
        if (existsSync(scriptsSpec)) imports.push(scriptsSpec);
    }
    for (const sibling of [clientRoot, webRoot]) {
        const specPath = path.join(sibling, "SPEC.md");
        if (existsSync(specPath)) imports.push(specPath);
    }
    return {
        serviceRoot,
        imports: imports.toSorted(),
    };
};

export const runTiersPolicy = (benchRoot = DEFAULT_BENCH_ROOT, { write = false } = {}) => {
    const tierFiles = [
        ...walkTierSourceFiles(path.join(benchRoot, "tiers", "live"), benchRoot),
        ...walkTierSourceFiles(path.join(benchRoot, "tiers", "demo"), benchRoot),
    ];
    const sourceViolations = evaluateTiersSourcePolicy(tierFiles);
    if (sourceViolations.length > 0) {
        throw new Error(`tiers transport/mock policy failed:\n  ${sourceViolations.join("\n  ")}`);
    }

    const { serviceRoot, imports } = discoverExternalSpecs(benchRoot);
    const specCheckBin = path.join(serviceRoot, "plurnk-spec-check", "check.mjs");
    if (!existsSync(specCheckBin)) {
        throw new Error(`missing plurnk-spec-check at ${specCheckBin}`);
    }
    const allowancePath = path.join(benchRoot, "tiers", "spec-witness-allowance.json");
    const args = [
        specCheckBin,
        benchRoot,
        "--include-live",
        ...imports.flatMap((spec) => ["--import", spec]),
        ...(imports.length > 0 ? ["--test-witness", "*"] : []),
        ...(write || existsSync(allowancePath) ? ["--allowance", allowancePath] : []),
        ...(write ? ["--write"] : []),
    ];
    execFileSync(process.execPath, args, {
        cwd: benchRoot,
        stdio: "inherit",
    });
};

if (import.meta.main) {
    try {
        runTiersPolicy(DEFAULT_BENCH_ROOT, { write: process.argv.includes("--write") });
        console.log("tiers-policy OK — zero ws/Mock doubles in tiers/{live,demo}, spec witnesses aligned");
    } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
}
