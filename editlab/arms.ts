// {§editlab} — Pre-registered edit teaching arms (`A0`–`A7`) and lean `mcp:///plurnk/edit.json` variant.

import type { EditTeachingOverride } from "@plurnk/plurnk-service/harness";

export interface EditlabArm {
    readonly id:
        | "A0-main-anchor"
        | "A1-numeric-terse"
        | "A2-progressive-pointer"
        | "A3-paired-arity-680"
        | "A4-paired-terse"
        | "A5-no-4tuple-turn0"
        | "A6-anchor-lean-schema"
        | "A7-all-arities-turn0";
    readonly shortId: "A0" | "A1" | "A2" | "A3" | "A4" | "A5" | "A6" | "A7";
    readonly factor: string;
    readonly turn0Weight: number;
    readonly editJsonWeight: number;
    readonly override?: EditTeachingOverride;
}

export const LEAN_EDIT_SCHEMA: Omit<EditTeachingOverride, "summary"> = Object.freeze({
    rangeDescription:
        "1-based inclusive line or Unicode code-point column scope: `@a1b2c` or `10` (single line); `@a1b2c,@d3e4f` or `10,20` (inclusive line span; `1,-1` whole entry); `@a1b2c,5,@a1b2c,8` or `10,5,10,8` (column span [SC, EC)); `@a1b2c,1,@a1b2c,1` or `10,1,10,1` (insert before line); `0` / `-1` (prepend / append line(s)).",
    details:
        "Read prefixes editable lines with N<@a1b2c> (line/column 1 starts right after >). @hash anchors track edits live; same-turn numeric ranges on one resource apply bottom-up from turn-start.",
    examples: [
        { path: "example.py", range: "@a1b2c,@d3e4f", text: "return value" },
        { path: "example.py", range: "@a1b2c,1,@a1b2c,1", text: "    guard(value)" },
        { path: "example.py", range: "@a1b2c,5,@a1b2c,8", text: "baz" },
        { path: "example.py", range: "-1", text: "export default main;" },
        { path: "src/**/*.js", pattern: "/foo/", text: "bar" },
    ],
});

export const SCREENING_ARMS: readonly EditlabArm[] = Object.freeze([
    {
        id: "A0-main-anchor",
        shortId: "A0",
        factor: "Control (main): anchor-first Turn 0 + current edit.json",
        turn0Weight: 184,
        editJsonWeight: 1113,
    },
    {
        id: "A1-numeric-terse",
        shortId: "A1",
        factor: "Numeric-only Turn 0; @hash & column forms deferred to edit.json",
        turn0Weight: 153,
        editJsonWeight: 1111,
        override: {
            summary:
                'Create a file or entry, or edit existing text by pattern or 1-based range ("10" or "10,20" to replace; "1,-1" whole entry; "0" prepend; "-1" append; "10,1,10,1" insert before line 10; see mcp:///plurnk/edit.json).',
        },
    },
    {
        id: "A2-progressive-pointer",
        shortId: "A2",
        factor: "Minimal progressive-disclosure floor on Turn 0 + lean edit.json",
        turn0Weight: 112,
        editJsonWeight: 946,
        override: {
            ...LEAN_EDIT_SCHEMA,
            summary:
                "Create a file or entry, or edit existing text by pattern or 1-based line/@hash range (read mcp:///plurnk/edit.json for range forms).",
        },
    },
    {
        id: "A3-paired-arity-680",
        shortId: "A3",
        factor: "Parked #680: verbose @hash + numeric pairing per arity on Turn 0",
        turn0Weight: 223,
        editJsonWeight: 1111,
        override: {
            summary:
                'Create a file or entry, or edit existing text by pattern or 1-based range ("@a1b2c" from read\'s N<@hash> gutter or "42" replaces one line; "@a1b2c,@d3e4f" or "42,50" replaces a line span, "1,-1" whole entry; "0" prepends line(s); "-1" appends line(s); "@a1b2c,1,@a1b2c,1" or "42,1,42,1" inserts before that line; column spans in mcp:///plurnk/edit.json).',
        },
    },
    {
        id: "A4-paired-terse",
        shortId: "A4",
        factor: "Compact @hash + numeric pairing on Turn 0 + lean edit.json",
        turn0Weight: 161,
        editJsonWeight: 946,
        override: {
            ...LEAN_EDIT_SCHEMA,
            summary:
                'Create or edit text by pattern or 1-based range ("@a1b2c" or "10" line; "@a1b2c,@d3e4f" or "10,20" span; "1,-1" all; "0" prepend; "-1" append; "@a1b2c,1,@a1b2c,1" or "10,1,10,1" insert before; columns in mcp:///plurnk/edit.json).',
        },
    },
    {
        id: "A5-no-4tuple-turn0",
        shortId: "A5",
        factor: "Omit 4-tuples from Turn 0 (inserts & columns in edit.json; RENO guards near-misses)",
        turn0Weight: 142,
        editJsonWeight: 946,
        override: {
            ...LEAN_EDIT_SCHEMA,
            summary:
                'Create or edit text by pattern or 1-based range ("@a1b2c" or "10" line; "@a1b2c,@d3e4f" or "10,20" span; "1,-1" all; "0" prepend; "-1" append; inserts and columns in mcp:///plurnk/edit.json).',
        },
    },
    {
        id: "A6-anchor-lean-schema",
        shortId: "A6",
        factor: "Anchor-first Turn 0 + lean edit.json (isolates edit.json brevity vs A0)",
        turn0Weight: 155,
        editJsonWeight: 946,
        override: {
            ...LEAN_EDIT_SCHEMA,
            summary:
                'Create or edit text by pattern or 1-based range ("@a1b2c" from read\'s N<@hash> gutter or "@a1b2c,@d3e4f" span; "1,-1" all; "0" prepend; "-1" append; "@a1b2c,1,@a1b2c,1" insert before; more in mcp:///plurnk/edit.json).',
        },
    },
    {
        id: "A7-all-arities-turn0",
        shortId: "A7",
        factor: "All 4 arities (including [SC, EC) column span) on Turn 0 + lean edit.json",
        turn0Weight: 153,
        editJsonWeight: 946,
        override: {
            ...LEAN_EDIT_SCHEMA,
            summary:
                'Create or edit text by pattern or 1-based range ("@a1b2c" or "10" line; "@a1b2c,@d3e4f" or "10,20" span; "1,-1" all; "0" prepend; "-1" append; "@a1b2c,1,@a1b2c,1" insert before; "@a1b2c,5,@a1b2c,8" columns [5,8)).',
        },
    },
]);

export const resolveArms = (spec?: string): readonly EditlabArm[] => {
    if (spec === undefined || spec.trim() === "") return SCREENING_ARMS;
    const tokens = spec
        .split(",")
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
    if (tokens.length === 0) return SCREENING_ARMS;
    const selected: EditlabArm[] = [];
    const seen = new Set<string>();
    for (const token of tokens) {
        const lower = token.toLowerCase();
        const match = SCREENING_ARMS.find(
            (arm) => arm.id.toLowerCase() === lower || arm.shortId.toLowerCase() === lower,
        );
        if (match === undefined) {
            throw new Error(
                `unknown editlab arm ${JSON.stringify(token)}; available arms: ${SCREENING_ARMS.map((a) => a.id).join(", ")}`,
            );
        }
        if (!seen.has(match.id)) {
            seen.add(match.id);
            selected.push(match);
        }
    }
    return selected;
};
