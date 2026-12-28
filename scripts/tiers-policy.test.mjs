import assert from "node:assert/strict";
import test from "node:test";
import { evaluateTiersSourcePolicy } from "./tiers-policy.mjs";

test("{§tier-corpus} evaluateTiersSourcePolicy forbids npm:ws imports and Mock doubles while allowing comments and native globalThis.WebSocket", () => {
    const clean = evaluateTiersSourcePolicy([
        {
            relPath: "tiers/live/socket-hibernation.test.ts",
            content: [
                '// Historical note: never import from "ws" or use Mock providers here.',
                'import { PlurnkAcpClient } from "@plurnk/plurnk-acp/client";',
                "const Ws = globalThis.WebSocket;",
                "void Ws; void PlurnkAcpClient;",
            ].join("\n"),
        },
    ]);
    assert.deepEqual(clean, []);

    const dirty = evaluateTiersSourcePolicy([
        {
            relPath: "tiers/live/bad-ws.test.ts",
            content: 'import { WebSocket } from "ws";\n',
        },
        {
            relPath: "tiers/demo/bad-mock.test.ts",
            content: 'import { Mock } from "@plurnk/plurnk-providers";\nconst m = makeMockResponse("ok");\n',
        },
    ]);
    assert.equal(dirty.length, 3);
    assert.match(dirty[0] ?? "", /tiers\/live\/bad-ws\.test\.ts:1: forbidden npm:ws import/u);
    assert.match(dirty[1] ?? "", /tiers\/demo\/bad-mock\.test\.ts:1: forbidden Mock\/fake double/u);
    assert.match(dirty[2] ?? "", /tiers\/demo\/bad-mock\.test\.ts:2: forbidden Mock\/fake double/u);
});
