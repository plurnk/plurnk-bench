import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { candidateArgv } from "../swebench/run.ts";
import type { BenchRecord } from "../src/record.ts";
import {
    countSkillDigestUsage,
    renderSkillsBenchReportMarkdown,
    summarizeSkillsBenchCampaign,
    type SkillsBenchTaskRef,
    type SkillsBenchTrialRow,
} from "./report.ts";
import {
    buildSkillsBenchCandidateEnv,
    parseTaskMarkdown,
    taskContainerResources,
    verifySkillsBenchPreflight,
} from "./run.ts";

test("{§skillsbench} parseTaskMarkdown extracts frontmatter config and prompt body", () => {
    const parsed = parseTaskMarkdown([
        "---",
        "agent:",
        "  timeout_sec: 1200.0",
        "verifier:",
        "  timeout_sec: 600.0",
        "sandbox:",
        "  network_mode: no-network",
        "  workdir: /app",
        "  cpus: 2",
        "  memory_mb: 8192",
        "---",
        "",
        "Implement solution.py in /app.",
    ].join("\n"));
    assert.equal(parsed.prompt, "Implement solution.py in /app.");
    assert.equal(parsed.workdir, "/app");
    assert.equal(parsed.networkMode, "no-network");
    assert.equal(parsed.cpus, 2);
    assert.equal(parsed.memoryMb, 8192);
    assert.equal(parsed.agentTimeoutSec, 1200);
    assert.equal(parsed.verifierTimeoutSec, 600);
});

test("{§skillsbench} buildSkillsBenchCandidateEnv toggles discovery roots cleanly across arms", () => {
    const noSkills = buildSkillsBenchCandidateEnv({
        routeEnv: { PLURNK_MODEL: "rtx5070", PLURNK_EXECS_ONLY: "foo" },
        ambientKeys: ["PLURNK_MCP_browser", "PLURNK_SKILLS_custom"],
        condition: "no_skills",
    });
    assert.equal(noSkills.env.PLURNK_SERVICE_ROOTS, "");
    assert.equal(noSkills.env.PLURNK_SKILLS_ENABLED, "1");
    assert.equal(noSkills.env.PLURNK_MCP_ENABLED, "0");
    assert.equal(noSkills.env.PLURNK_EXECS_ONLY, undefined);
    assert.equal(noSkills.env.PLURNK_SKILLS_custom_ENABLED, "0");

    const withSkills = buildSkillsBenchCandidateEnv({
        routeEnv: { PLURNK_MODEL: "rtx5070" },
        ambientKeys: ["PLURNK_SKILLS_custom"],
        condition: "with_skills",
        networkMode: "public",
    });
    assert.equal(withSkills.env.PLURNK_SERVICE_ROOTS, "global");
    assert.equal(withSkills.env.PLURNK_SKILLS_ENABLED, "1");
    assert.equal(withSkills.env.PLURNK_SERVICE_FILE_CREATE_SCOPE, "anywhere");
    assert.equal(withSkills.env.PLURNK_SCHEMES_HTTP_ENABLED, "1");

    const offline = buildSkillsBenchCandidateEnv({
        routeEnv: { PLURNK_MODEL: "rtx5070" },
        ambientKeys: [],
        condition: "no_skills",
        networkMode: "no-network",
    });
    assert.equal(offline.env.PLURNK_SERVICE_FILE_CREATE_SCOPE, "anywhere");
    assert.equal(offline.env.PLURNK_SCHEMES_HTTP_ENABLED, "0");
});

test("{§skillsbench} verifySkillsBenchPreflight enforces zero leak in no_skills and full discovery in with_skills", () => {
    const plurnkCatalog = JSON.stringify({
        tools: [{ name: "sh" }, { name: "js" }, { name: "python3" }],
    });
    const noSkillsOut = JSON.stringify({
        results: [
            { status: 200, content: plurnkCatalog },
            { status: 200, content: "skill://plurnk/SKILL.md\n" },
        ],
    });
    const okNo = verifySkillsBenchPreflight(noSkillsOut, ["dialogue-graph"], "no_skills");
    assert.deepEqual(okNo.discoveredSkills, ["plurnk"]);

    const leakedNo = JSON.stringify({
        results: [
            { status: 200, content: plurnkCatalog },
            { status: 200, content: "skill://plurnk/SKILL.md\nskill://dialogue-graph/SKILL.md\n" },
        ],
    });
    assert.throws(() => verifySkillsBenchPreflight(leakedNo, ["dialogue-graph"], "no_skills"), /leaked/);

    const withSkillsOut = JSON.stringify({
        results: [
            { status: 200, content: plurnkCatalog },
            { status: 200, content: "skill://plurnk/SKILL.md\nskill://dialogue-graph/SKILL.md\n" },
            { status: 200, content: "---\nname: dialogue-graph\n---" },
        ],
    });
    const okYes = verifySkillsBenchPreflight(withSkillsOut, ["dialogue-graph"], "with_skills");
    assert.deepEqual(okYes.discoveredSkills, ["dialogue-graph", "plurnk"]);
});

test("{§skillsbench} paired campaign summary computes Skill Lift, McNemar counts, and skill adoption", () => {
    const tasks: SkillsBenchTaskRef[] = [
        { taskId: "t1", taskDigest: "d1", category: "swe", difficulty: "easy", tags: [], skillNames: ["s1"] },
        { taskId: "t2", taskDigest: "d2", category: "swe", difficulty: "hard", tags: [], skillNames: ["s2"] },
        { taskId: "t3", taskDigest: "d3", category: "ops", difficulty: "hard", tags: [], skillNames: ["s3"] },
    ];
    const mkRecord = (taskId: string, reward: 0 | 1, partial: number): BenchRecord => ({
        harness: "skillsbench",
        taskId,
        model: "rtx5070",
        durationMs: 10_000,
        status: 200,
        outcome: reward === 1 ? "pass" : "fail",
        reward,
        testPassFraction: partial,
        turns: 5,
    });
    const rows: SkillsBenchTrialRow[] = [
        { taskId: "t1", condition: "no_skills", category: "swe", difficulty: "easy", skillNames: ["s1"], record: mkRecord("t1", 1, 1.0), accounting: null, skillReads: 0, skillExecs: 0 },
        { taskId: "t1", condition: "with_skills", category: "swe", difficulty: "easy", skillNames: ["s1"], record: mkRecord("t1", 1, 1.0), accounting: null, skillReads: 1, skillExecs: 0 },
        { taskId: "t2", condition: "no_skills", category: "swe", difficulty: "hard", skillNames: ["s2"], record: mkRecord("t2", 0, 0.2), accounting: null, skillReads: 0, skillExecs: 0 },
        { taskId: "t2", condition: "with_skills", category: "swe", difficulty: "hard", skillNames: ["s2"], record: mkRecord("t2", 1, 1.0), accounting: null, skillReads: 2, skillExecs: 1 },
        { taskId: "t3", condition: "no_skills", category: "ops", difficulty: "hard", skillNames: ["s3"], record: mkRecord("t3", 0, 0.0), accounting: null, skillReads: 0, skillExecs: 0 },
        { taskId: "t3", condition: "with_skills", category: "ops", difficulty: "hard", skillNames: ["s3"], record: { ...mkRecord("t3", 0, 0.5), outcome: "timeout" }, accounting: null, skillReads: 0, skillExecs: 0 },
    ];
    const summary = summarizeSkillsBenchCampaign({ taskSet: "test", model: "rtx5070", tasks, rows });
    assert.equal(summary.arms.no_skills?.passedTasks, 1);
    assert.equal(summary.arms.with_skills?.gradedTasks, 3);
    assert.equal(summary.arms.with_skills?.failedTasks, 1);
    assert.equal(summary.arms.with_skills?.passedTasks, 2);
    assert.equal(summary.arms.with_skills?.skillAdoptionRate, 2 / 3);
    assert.equal(summary.paired?.gainedWithSkills, 1);
    assert.equal(summary.paired?.regressedWithSkills, 0);
    assert.equal(summary.paired?.bothPassed, 1);
    assert.equal(summary.paired?.bothFailed, 1);
    assert.ok(summary.paired && summary.paired.skillLiftPp! > 33);

    const md = renderSkillsBenchReportMarkdown(summary);
    assert.match(md, /Paired Skill Lift/);
    assert.match(md, /By Category/);

    const usage = countSkillDigestUsage(
        [
            { origin: "model", op: "read", target: "skill://s2/SKILL.md" },
            { origin: "model", op: "read", target: "skill://plurnk/pattern.md" },
            { origin: "model", op: "python3", target: "skill://s2/scripts/run.py" },
        ],
        new Set(["s2"]),
    );
    assert.deepEqual(usage, { reads: 1, execs: 1 });
});

test("{§skillsbench} committed defaults match official SkillsBench bounds (no artificial turn cap or lower timeout ceiling)", () => {
    const defaults = readFileSync(join(import.meta.dirname, "..", ".env.defaults"), "utf8");
    assert.match(defaults, /^PLURNK_BENCH_SKILLSBENCH_CANDIDATE_TIMEOUT_SEC=-1$/m);
    assert.match(defaults, /^PLURNK_BENCH_SKILLSBENCH_MAX_TURNS=-1$/m);
    const argv = candidateArgv("/app", 1800, "solve", -1);
    assert.equal(argv.includes("--max-turns"), false);
    assert.ok(argv.includes("--timeout-ms"));
    const heavy = taskContainerResources({ cpus: 8, memoryMb: 24576 });
    assert.equal(heavy.cpus, Math.min(8, heavy.cpus));
    assert.ok(heavy.memoryMb > 8192);
});
