import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { evaluateDepsPolicy, runDepsCheck } from "./deps-check.mjs";
import { evaluateDriftAge } from "./deps-drift.mjs";

test("{§digest-boundary} deps:check enforces caret range grammar, watched MCP pins, and allowScripts", async () => {
    assert.deepEqual(await runDepsCheck(), []);

    const [policyRaw, manifestRaw, lockfileRaw] = await Promise.all([
        readFile(new URL("../deps-waivers.json", import.meta.url), "utf8"),
        readFile(new URL("../package.json", import.meta.url), "utf8"),
        readFile(new URL("../package-lock.json", import.meta.url), "utf8"),
    ]);
    const policy = JSON.parse(policyRaw);
    const manifest = JSON.parse(manifestRaw);
    const lockfile = JSON.parse(lockfileRaw);

    const expectedClientPin = manifest.dependencies["@modelcontextprotocol/client"];
    const caretMcp = structuredClone(manifest);
    caretMcp.dependencies["@modelcontextprotocol/client"] = `^${expectedClientPin}`;
    assert.ok(
        evaluateDepsPolicy({ policy, manifest: caretMcp, lockfile })
            .some((v) => v.includes(`@modelcontextprotocol/client requires exact pin '${expectedClientPin}'`)),
    );

    const exactContracts = structuredClone(manifest);
    exactContracts.dependencies["@plurnk/plurnk-contracts"] = "12.0.0";
    assert.ok(
        evaluateDepsPolicy({ policy, manifest: exactContracts, lockfile })
            .some((v) => v.includes("dependencies.@plurnk/plurnk-contracts requires caret range '^x.y.z'")),
    );

    const unreviewedScript = structuredClone(lockfile);
    unreviewedScript.packages["node_modules/native-addon"] = { version: "1.0.0", hasInstallScript: true };
    assert.ok(
        evaluateDepsPolicy({ policy, manifest, lockfile: unreviewedScript })
            .some((v) => v.includes("allowScripts does not review install script for native-addon@1.0.0")),
    );

    assert.equal(evaluateDriftAge(policy, Date.parse("2027-02-01T00:00:00Z")).length, 2);
});
