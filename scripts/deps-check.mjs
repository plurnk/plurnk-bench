// {§digest-boundary} Hermetic manifest range grammar, watched ledger, lockfile, and allowScripts policy check.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEFAULT_ROOT = fileURLToPath(new URL("..", import.meta.url));
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
const CARET_SEMVER_RE = /^\^\d+\.\d+\.\d+$/u;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/u;
const DEP_SECTIONS = ["dependencies", "devDependencies", "optionalDependencies"];

export const hasValidWaiver = (waivers, ownerVeto, name) => {
    if (ownerVeto.has(name)) return false;
    const w = waivers?.[name];
    return Boolean(
        w &&
        typeof w === "object" &&
        typeof w.reason === "string" && w.reason.trim().length > 0 &&
        typeof w.issue === "string" && /^https?:\/\/.+\/issues\/\d+$/u.test(w.issue) &&
        typeof w.lane === "string" && w.lane.trim().length > 0,
    );
};

export const evaluateDepsPolicy = ({ policy, manifest, lockfile }) => {
    const violations = [];
    const watched = Array.isArray(policy?.watched) ? policy.watched : [];
    const watchedFamilies = Array.isArray(policy?.watchedFamilies) ? policy.watchedFamilies : [];
    const ownerVeto = new Set(Array.isArray(policy?.ownerVeto) ? policy.ownerVeto : []);
    const waivers = policy?.waivers && typeof policy.waivers === "object" && !Array.isArray(policy.waivers)
        ? policy.waivers
        : {};

    if (watched.length === 0) {
        violations.push("deps-waivers.json: watched list must not be empty");
    }

    for (const [name] of Object.entries(waivers)) {
        if (ownerVeto.has(name)) {
            violations.push(`deps-waivers.json: ${name} is listed in ownerVeto and cannot be waived`);
        }
        if (!hasValidWaiver(waivers, new Set(), name)) {
            violations.push(`deps-waivers.json: waiver for ${name} requires { reason, issue (canonical URL), lane }`);
        }
    }

    const allDeps = new Map();
    for (const section of DEP_SECTIONS) {
        for (const [name, spec] of Object.entries(manifest?.[section] ?? {})) {
            allDeps.set(name, { section, spec: String(spec) });
        }
    }

    const watchedNames = new Set();
    for (const entry of watched) {
        const { name, requirement, resolved, verifiedLatest, verifiedAt, budgetDays, why } = entry ?? {};
        if (typeof name !== "string" || name.length === 0) {
            violations.push("deps-waivers.json: watched entry is missing a package name");
            continue;
        }
        watchedNames.add(name);
        if (!ownerVeto.has(name) && !Object.hasOwn(waivers, name)) {
            violations.push(`deps-waivers.json: unwaived watched dependency ${name} must be listed in ownerVeto`);
        }
        if (typeof why !== "string" || why.trim().length === 0) {
            violations.push(`deps-waivers.json: ${name} is missing a non-empty 'why' rationale`);
        }
        if (!SEMVER_RE.test(String(resolved))) {
            violations.push(`deps-waivers.json: ${name}.resolved '${String(resolved)}' is not an exact semver`);
        }
        if (!SEMVER_RE.test(String(verifiedLatest))) {
            violations.push(`deps-waivers.json: ${name}.verifiedLatest '${String(verifiedLatest)}' is not an exact semver`);
        }
        if (resolved !== verifiedLatest) {
            violations.push(`deps-waivers.json: ${name}.resolved (${String(resolved)}) does not match verifiedLatest (${String(verifiedLatest)})`);
        }
        if (!DATE_RE.test(String(verifiedAt)) || Number.isNaN(Date.parse(`${String(verifiedAt)}T00:00:00Z`))) {
            violations.push(`deps-waivers.json: ${name}.verifiedAt '${String(verifiedAt)}' must be YYYY-MM-DD`);
        }
        if (!Number.isSafeInteger(budgetDays) || budgetDays <= 0 || budgetDays > 30) {
            violations.push(`deps-waivers.json: ${name}.budgetDays must be an integer in 1..30`);
        }

        const dep = allDeps.get(name);
        if (dep === undefined) {
            violations.push(`package.json: watched dependency ${name} is not declared in dependencies/devDependencies/optionalDependencies`);
            continue;
        }
        if (requirement === "exact") {
            if (dep.spec !== resolved) {
                violations.push(`package.json: ${name} requires exact pin '${String(resolved)}', found '${dep.spec}'`);
            }
        } else if (requirement === "caret") {
            const expected = `^${String(resolved)}`;
            if (dep.spec !== expected) {
                violations.push(`package.json: ${name} requires caret range '${expected}', found '${dep.spec}'`);
            }
        } else {
            violations.push(`deps-waivers.json: ${name}.requirement '${String(requirement)}' must be 'exact' or 'caret'`);
        }

        const lockEntry = lockfile?.packages?.[`node_modules/${name}`];
        if (!lockEntry || typeof lockEntry.version !== "string") {
            violations.push(`package-lock.json: missing node_modules/${name} resolution`);
        } else if (lockEntry.version !== resolved) {
            violations.push(`package-lock.json: node_modules/${name} resolves to '${lockEntry.version}', expected '${String(resolved)}' from deps-waivers.json`);
        }
    }

    for (const [name, { section, spec }] of allDeps) {
        if (watchedFamilies.some((prefix) => name.startsWith(prefix)) && !watchedNames.has(name)) {
            violations.push(`package.json: ${name} belongs to a watched family (${watchedFamilies.join(", ")}) and must be listed in deps-waivers.json`);
        }
        if (!watchedNames.has(name) && !CARET_SEMVER_RE.test(spec) && !hasValidWaiver(waivers, ownerVeto, name)) {
            violations.push(`package.json: ${section}.${name} requires caret range '^x.y.z' (found '${spec}') unless watched or waived in deps-waivers.json`);
        }
        const lockEntry = lockfile?.packages?.[`node_modules/${name}`];
        if (!lockEntry || typeof lockEntry.version !== "string" || lockEntry.version.length === 0) {
            violations.push(`package-lock.json: missing resolution for package.json ${section}.${name}`);
        }
    }

    const allowScripts = manifest?.allowScripts ?? {};
    for (const [pkgPath, info] of Object.entries(lockfile?.packages ?? {})) {
        if (!pkgPath.startsWith("node_modules/") || !info?.hasInstallScript) continue;
        const pkgName = pkgPath.replace(/^.*node_modules\//u, "");
        const key = `${pkgName}@${String(info.version)}`;
        if (!Object.hasOwn(allowScripts, key)) {
            violations.push(`package.json: allowScripts does not review install script for ${key}`);
        }
    }

    return violations;
};

export const runDepsCheck = async (rootDir = DEFAULT_ROOT) => {
    const [policyRaw, manifestRaw, lockfileRaw] = await Promise.all([
        readFile(path.join(rootDir, "deps-waivers.json"), "utf8"),
        readFile(path.join(rootDir, "package.json"), "utf8"),
        readFile(path.join(rootDir, "package-lock.json"), "utf8"),
    ]);
    return evaluateDepsPolicy({
        policy: JSON.parse(policyRaw),
        manifest: JSON.parse(manifestRaw),
        lockfile: JSON.parse(lockfileRaw),
    });
};

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
    const violations = await runDepsCheck();
    if (violations.length > 0) {
        console.error("deps:check FAILED:");
        for (const v of violations) console.error(`  - ${v}`);
        process.exit(1);
    }
    console.log("deps:check OK (range grammar, watched ledger, lockfile, and allowScripts aligned)");
}
