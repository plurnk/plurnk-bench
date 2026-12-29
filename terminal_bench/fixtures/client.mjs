#!/usr/bin/env node
import { existsSync } from "node:fs";

if (process.argv[2] === "--version" || process.argv[2] === "version") {
    process.stdout.write("14.9.1 (fixture)\n");
    process.exit(0);
}
if (process.argv[2] === "models") {
    process.exit(existsSync(`${process.env.PLURNK_SERVICE_DB_PATH}.ready`) ? 0 : 1);
}
process.stdout.write(JSON.stringify({
    args: process.argv.slice(2),
    members: process.env.PLURNK_MEMBERS_task ?? null,
    enabled: process.env.PLURNK_MEMBERS_ENABLED ?? null,
    proposals: process.env.PLURNK_SERVICE_PROPOSALS ?? null,
    question: process.env.PLURNK_EXECS_PLURNK_QUESTION ?? null,
}));
if (process.env.TEST_CLIENT_EXIT !== undefined) process.exit(Number(process.env.TEST_CLIENT_EXIT));
setInterval(() => {}, 1000);
