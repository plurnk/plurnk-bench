// {§bench-relock} The client consumes the selected platform's public client SDK projection.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { packedClientPackages } from "./npm-pack.ts";

const execute = promisify(execFile);
const run = async (args: string[], cwd: string) => (await execute("npm", args, { cwd, maxBuffer: 64 * 1024 * 1024 })).stdout;

export async function buildCandidateClient(serviceRoot: string, clientRoot: string) {
    const manifest = JSON.parse(await readFile(join(clientRoot, "package.json"), "utf8")) as {
        readonly dependencies?: Readonly<Record<string, string>>;
    };
    const expectedNames = "@plurnk/plurnk-acp" in (manifest.dependencies ?? {})
        ? ["@plurnk/plurnk-contracts", "@plurnk/plurnk-parser", "@plurnk/plurnk-acp"]
        : ["@plurnk/plurnk-contracts"];
    const workspaceArgs = expectedNames.map((name) => `--workspace=${name}`);
    const archives = await mkdtemp(join(tmpdir(), "plurnk-candidate-contracts-"));
    try {
        const packed = packedClientPackages(
            await run(["pack", ...workspaceArgs, "--ignore-scripts", "--json", "--pack-destination", archives], serviceRoot),
            expectedNames,
        );
        const archivePaths = packed.map((record) => join(archives, record.filename));
        const projectionScript = existsSync(join(serviceRoot, "scripts/lib/package-projection.mjs"))
            ? join(serviceRoot, "scripts/lib/package-projection.mjs")
            : join(serviceRoot, "scripts/package-projection.mjs");
        const { projectTarball } = await import(pathToFileURL(projectionScript).href);
        for (const archivePath of archivePaths) {
            await projectTarball(archivePath);
        }
        await run(["install", "--ignore-scripts", "--no-audit", "--no-fund", "--package-lock=false", "--no-save", ...archivePaths], clientRoot);
        await run(["rebuild", "node-pty"], clientRoot);
        await run(["run", "build"], clientRoot);
    } finally {
        await rm(archives, { recursive: true, force: true });
    }
}

if (import.meta.main) {
    const [serviceRoot, clientRoot] = process.argv.slice(2);
    if (!serviceRoot || !clientRoot) throw new Error("usage: candidate-client.ts <built-service-root> <client-root>");
    await buildCandidateClient(resolve(serviceRoot), resolve(clientRoot));
}
