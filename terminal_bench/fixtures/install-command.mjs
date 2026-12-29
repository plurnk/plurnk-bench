#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
    appendFileSync,
    chmodSync,
    copyFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

const name = basename(process.argv[1]);
const args = process.argv.slice(2);
const command = args.length > 0 ? `${name} ${args.join(" ")}` : name;

const VARIANTS = ["linux-x64", "linux-x64-musl", "linux-arm64", "linux-arm64-musl"];
const NODE_VERSION = "26.15.1";

const findTarBinary = () => {
    for (const candidate of ["/usr/bin/tar", "/bin/tar", "tar"]) {
        if (candidate === "tar" || existsSync(candidate)) return candidate;
    }
    return "tar";
};

const ensureFixtureDist = () => {
    const cacheDir = join(tmpdir(), "plurnk-fixture-node-dist-v2");
    mkdirSync(cacheDir, { recursive: true });
    const entries = [];
    for (const variant of VARIANTS) {
        const stem = `node-v${NODE_VERSION}-${variant}`;
        const filename = `${stem}.tar.gz`;
        const archivePath = join(cacheDir, filename);
        if (!existsSync(archivePath)) {
            const stage = mkdtempSync(join(tmpdir(), "plurnk-node-stage-"));
            try {
                const binDir = join(stage, stem, "bin");
                mkdirSync(binDir, { recursive: true });
                writeFileSync(
                    join(binDir, "node"),
                    [
                        "#!/bin/sh",
                        'if [ "${1:-}" = "--version" ] || [ "${1:-}" = "-v" ]; then',
                        `  echo "v${NODE_VERSION}"`,
                        "  exit 0",
                        "fi",
                        'echo "node $* stdout"',
                        "",
                    ].join("\n"),
                );
                writeFileSync(
                    join(binDir, "npm"),
                    [
                        "#!/bin/sh",
                        'echo "npm $* stdout"',
                        'echo "npm $* stderr" >&2',
                        'prefix=""',
                        'prev=""',
                        'for arg in "$@"; do',
                        '  if [ "$prev" = "--prefix" ]; then',
                        '    prefix="$arg"',
                        '    prev=""',
                        "    continue",
                        "  fi",
                        '  case "$arg" in',
                        '    --prefix=*) prefix="${arg#--prefix=}" ;;',
                        '    --prefix) prev="--prefix" ;;',
                        "  esac",
                        "done",
                        'if [ -z "$prefix" ]; then',
                        '  prefix="$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)"',
                        "fi",
                        'mkdir -p "$prefix/bin" "$prefix/lib/node_modules"',
                        'cat > "$prefix/bin/plurnk" <<\'EOF\'',
                        "#!/bin/sh",
                        'if [ "${1:-}" = "--version" ] || [ "${1:-}" = "version" ]; then',
                        '  echo "14.9.1 (fixture)"',
                        "  exit 0",
                        "fi",
                        'echo "plurnk $* stdout"',
                        "EOF",
                        'cat > "$prefix/bin/plurnk-service" <<\'EOF\'',
                        "#!/bin/sh",
                        'if [ "${1:-}" = "--version" ] || [ "${1:-}" = "version" ]; then',
                        '  echo "@plurnk/plurnk-service@14.9.1 fixture dist $0"',
                        "  exit 0",
                        "fi",
                        'echo "plurnk-service $* stdout"',
                        "EOF",
                        'chmod +x "$prefix/bin/plurnk" "$prefix/bin/plurnk-service"',
                        "",
                    ].join("\n"),
                );
                writeFileSync(join(binDir, "npx"), '#!/bin/sh\necho "npx $*"\n');
                for (const bin of ["node", "npm", "npx"]) {
                    chmodSync(join(binDir, bin), 0o755);
                }
                const stagedArchive = `${archivePath}.${process.pid}.tmp`;
                execFileSync(findTarBinary(), ["-czf", stagedArchive, "-C", stage, stem]);
                copyFileSync(stagedArchive, archivePath);
                rmSync(stagedArchive, { force: true });
            } finally {
                rmSync(stage, { recursive: true, force: true });
            }
        }
        const sha = createHash("sha256").update(readFileSync(archivePath)).digest("hex");
        entries.push({ filename, archivePath, sha });
    }
    return entries;
};

if (name === "uname") {
    if (args[0] === "-m") {
        process.stdout.write(`${process.env.TEST_UNAME_M || "x86_64"}\n`);
        process.exit(0);
    }
}

if (name === "ldd") {
    if (process.env.TEST_LIBC === "musl") {
        process.stdout.write("musl libc (x86_64)\nVersion 1.2.5\n");
    } else {
        process.stdout.write("ldd (Ubuntu GLIBC 2.39-0ubuntu8) 2.39\n");
    }
    process.exit(0);
}

if (name === "curl") {
    const outIndex = args.indexOf("-o");
    const outPath = outIndex >= 0 ? args[outIndex + 1] : null;
    const url = args.find((arg, idx) => !arg.startsWith("-") && idx !== outIndex + 1) ?? "";
    if (process.env.TEST_CURL_LOG) {
        appendFileSync(process.env.TEST_CURL_LOG, `${url}\n`);
    }
    const entries = ensureFixtureDist();
    if (url.endsWith("/SHASUMS256.txt")) {
        const omit = process.env.TEST_OMIT_SHASUM_SUBSTR;
        const filtered = omit ? entries.filter((e) => !e.filename.includes(omit)) : entries;
        const body = filtered
            .map(({ filename, sha }) => `${process.env.TEST_BAD_SHA256 === "1" ? "0".repeat(64) : sha}  ${filename}`)
            .join("\n") + "\n";
        if (outPath) {
            mkdirSync(dirname(outPath), { recursive: true });
            writeFileSync(outPath, body);
        } else {
            process.stdout.write(body);
        }
        process.exit(0);
    }
    const match = entries.find(({ filename }) => url.endsWith(`/${filename}`));
    if (!match) {
        process.stderr.write(`fixture curl: unexpected URL ${url}\n`);
        process.exit(22);
    }
    if (outPath) {
        mkdirSync(dirname(outPath), { recursive: true });
        copyFileSync(match.archivePath, outPath);
    } else {
        process.stdout.write(readFileSync(match.archivePath));
    }
    process.exit(0);
}

process.stdout.write(`${command} stdout\n`);
process.stderr.write(`${command} stderr\n`);
if (
    command === "apt-get update"
    || command.startsWith("apk add ")
    || command.startsWith("dnf install ")
    || command.startsWith("microdnf install ")
    || command.startsWith("yum install ")
) {
    if (process.env.TEST_SETUP_FAIL === "1") process.exitCode = 7;
    if (process.env.TEST_SETUP_HANG === "1") setInterval(() => {}, 1_000);
}
