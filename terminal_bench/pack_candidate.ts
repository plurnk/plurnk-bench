// Pack immutable projected @plurnk/*.tgz tarballs from clean detached worktrees of
// (serviceRoot, clientRoot) into a destination directory for HLB Gate 1 / Gate 2
// pre-release candidate rehearsals without mutating either checkout.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { buildCandidateClient } from "../src/candidate-client.ts";
import { packRecords } from "../src/npm-pack.ts";
import { withBuildWorktree } from "../swebench/runtime.ts";

const execute = promisify(execFile);
const run = async (command: string, args: string[], cwd: string) =>
    (await execute(command, args, { cwd, maxBuffer: 32 * 1024 * 1024 })).stdout;

export async function packCandidateTarballs({
    serviceRoot,
    clientRoot,
    outDir,
    serviceRef,
    clientRef,
}: {
    serviceRoot: string;
    clientRoot: string;
    outDir: string;
    serviceRef?: string;
    clientRef?: string;
}): Promise<{
    outDir: string;
    serviceHead: string;
    clientHead: string;
    tarballs: { name: string; version: string; filename: string }[];
}> {
    const resolvedService = resolve(serviceRoot);
    const resolvedClient = resolve(clientRoot);
    const resolvedOut = resolve(outDir);
    await mkdir(resolvedOut, { recursive: true });

    const serviceHead = (
        serviceRef?.trim() || (await run("git", ["rev-parse", "HEAD"], resolvedService)).trim()
    );
    const clientHead = (
        clientRef?.trim() || (await run("git", ["rev-parse", "HEAD"], resolvedClient)).trim()
    );

    const stage = await mkdtemp(join(tmpdir(), "plurnk-hlb-pack-"));
    const tarballs: { name: string; version: string; filename: string }[] = [];
    try {
        await withBuildWorktree(resolvedService, serviceHead, join(stage, "service-wt"), async (serviceWt) => {
            await run("npm", ["run", "build"], serviceWt);
            await withBuildWorktree(resolvedClient, clientHead, join(stage, "client-wt"), async (clientWt) => {
                await buildCandidateClient(serviceWt, clientWt);
                const serviceRecords = packRecords(
                    await run(
                        "npm",
                        ["pack", "--workspaces", "--ignore-scripts", "--json", "--pack-destination", resolvedOut],
                        serviceWt,
                    ),
                );
                const projectionScript = existsSync(join(serviceWt, "scripts/lib/package-projection.mjs"))
                    ? join(serviceWt, "scripts/lib/package-projection.mjs")
                    : join(serviceWt, "scripts/package-projection.mjs");
                const { projectTarball } = await import(pathToFileURL(projectionScript).href);
                for (const rec of serviceRecords) {
                    await projectTarball(join(resolvedOut, rec.filename));
                    tarballs.push({ name: rec.name, version: rec.version, filename: rec.filename });
                }
                const clientRecords = packRecords(
                    await run(
                        "npm",
                        ["pack", "--ignore-scripts", "--json", "--pack-destination", resolvedOut],
                        clientWt,
                    ),
                );
                for (const rec of clientRecords) {
                    await projectTarball(join(resolvedOut, rec.filename));
                    tarballs.push({ name: rec.name, version: rec.version, filename: rec.filename });
                }
            });
        });
        const metadata = { serviceHead, clientHead, tarballs };
        await writeFile(join(resolvedOut, "candidate-tarballs.json"), `${JSON.stringify(metadata, null, 2)}\n`);
        return { outDir: resolvedOut, serviceHead, clientHead, tarballs };
    } finally {
        await rm(stage, { recursive: true, force: true });
    }
}

if (import.meta.main) {
    const { values } = parseArgs({
        options: {
            "service-root": { type: "string" },
            "client-root": { type: "string" },
            "out-dir": { type: "string" },
            "service-ref": { type: "string" },
            "client-ref": { type: "string" },
        },
        strict: true,
    });
    if (!values["service-root"] || !values["client-root"] || !values["out-dir"]) {
        process.stderr.write(
            "usage: node --conditions=plurnk-dev terminal_bench/pack_candidate.ts --service-root <dir> --client-root <dir> --out-dir <dir>\n",
        );
        process.exit(64);
    }
    const result = await packCandidateTarballs({
        serviceRoot: values["service-root"],
        clientRoot: values["client-root"],
        outDir: values["out-dir"],
        serviceRef: values["service-ref"],
        clientRef: values["client-ref"],
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
}
