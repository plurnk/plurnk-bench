// {§digest-boundary} Live registry freshness, watched verification age budget, and ownerVeto gate.
import { readFile } from "node:fs/promises";
import { hasValidWaiver, runDepsCheck } from "./deps-check.mjs";

const UNREACHABLE_RE = /network timeout|ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN|ERR_SOCKET_TIMEOUT|FETCH_ERROR|fetch failed|socket hang up|timed out/iu;
const SECTIONS = ["dependencies", "devDependencies", "optionalDependencies"];
const DAY_MS = 86_400_000;

export const evaluateDriftAge = (policy, nowMs = Date.now()) => {
    const violations = [];
    for (const entry of policy?.watched ?? []) {
        const verifiedMs = Date.parse(`${String(entry.verifiedAt)}T00:00:00Z`);
        if (Number.isNaN(verifiedMs)) {
            violations.push(`${entry.name}: invalid verifiedAt '${String(entry.verifiedAt)}'`);
            continue;
        }
        const elapsedDays = Math.floor((nowMs - verifiedMs) / DAY_MS);
        if (elapsedDays > entry.budgetDays) {
            violations.push(
                `${entry.name}: verifiedAt ${entry.verifiedAt} is ${elapsedDays}d old (budget: ${entry.budgetDays}d) — ` +
                `inspect 'npm view ${entry.name} version' and bump or refresh verifiedAt in deps-waivers.json`,
            );
        }
    }
    return violations;
};

if (import.meta.main) {
    const hermeticViolations = await runDepsCheck();
    if (hermeticViolations.length > 0) {
        console.error(`deps:drift FAILED — ${hermeticViolations.length} local policy violation(s):`);
        for (const v of hermeticViolations) console.error(`  ${v}`);
        process.exit(1);
    }

    const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
    const lock = JSON.parse(await readFile(new URL("../package-lock.json", import.meta.url), "utf8"));
    const policy = JSON.parse(await readFile(new URL("../deps-waivers.json", import.meta.url), "utf8"));
    const waivers = policy.waivers ?? {};
    const ownerVeto = new Set(Array.isArray(policy.ownerVeto) ? policy.ownerVeto : []);

    const ageViolations = evaluateDriftAge(policy);
    if (ageViolations.length > 0) {
        console.error(`deps:drift FAILED — ${ageViolations.length} watched verification age violation(s):`);
        for (const v of ageViolations) console.error(`  ${v}`);
        process.exit(1);
    }

    const entries = [];
    for (const section of SECTIONS) {
        for (const [name, spec] of Object.entries(manifest[section] ?? {})) {
            entries.push({ section, name, spec: String(spec) });
        }
    }

    let results;
    try {
        results = await Promise.all(entries.map(async ({ section, name, spec }) => {
            const encoded = encodeURIComponent(name).replace("%40", "@");
            const response = await fetch(`https://registry.npmjs.org/${encoded}/latest`);
            if (!response.ok) throw new Error(`registry ${response.status} for ${name}`);
            const { version: latest } = await response.json();
            return { section, name, spec, latest };
        }));
    } catch (cause) {
        const message = cause instanceof Error ? `${cause.message}\n${String(cause.cause ?? "")}` : String(cause);
        if (!UNREACHABLE_RE.test(message)) throw cause;
        console.warn(`deps:drift: registry unreachable — continuing offline.\n${message.trim().slice(0, 240)}`);
        process.exit(0);
    }

    const blockers = [];
    let waivedCount = 0;
    for (const { section, name, spec, latest } of results) {
        const floor = spec.replace(/^\^/u, "");
        const locked = lock.packages?.[`node_modules/${name}`]?.version;
        if (floor === latest && locked === latest) continue;
        if (hasValidWaiver(waivers, ownerVeto, name)) {
            waivedCount += 1;
            const w = waivers[name];
            console.log(`waived  ${name} ${locked ?? floor} -> ${latest}  ${w.issue} (${w.lane})`);
            continue;
        }
        blockers.push(
            `${section}.${name}: spec=${spec} locked=${locked ?? "missing"} latest=${latest}` +
            `${ownerVeto.has(name) ? " [ownerVeto — waiver forbidden]" : ""}`,
        );
    }

    if (blockers.length > 0) {
        console.error(`deps:drift FAILED — ${blockers.length} outdated & unwaived:`);
        for (const line of blockers) console.error(`  ${line}`);
        process.exit(1);
    }

    console.log(`deps:drift OK — ${entries.length} checked, ${waivedCount} waived, 0 blocking`);
}
