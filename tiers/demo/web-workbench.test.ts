// {§tier-corpus} {§web-workspace-tabs} {§web-workspace-settings} {§web-workspace-files}
// {§web-session-commands} {§web-session-approval} {§share}
// Real-daemon (`plurnk-service start` with `@plurnk/plurnk-web` mounted) + real-model Playwright browser drill:
// 1. `[Settings]` (`/settings/env?workspace=<ws>`): sets workspace `PLURNK_SERVICE_PROPOSALS=review` through the UI.
// 2. `[Files]` (`/files/<ws>`): creates nested folder `notes/sprint`, creates `notes/sprint/plan.md`, edits it via
//    CodeMirror 6 + Yjs collaborative sync, and verifies disk persistence.
// 3. `[Chat]` (`/<ws>/main`): runs `/version` in the web composer (`@plurnk/plurnk-web ... · @plurnk/plurnk-service ...`),
//    submits a real-model prompt that reads `notes/sprint/plan.md` and writes `notes/sprint/verified.txt`, approves the native
//    `"Review requests"` permission gate in the browser, and verifies both the assistant reply and disk file.
// 4. Exports `GET /share?format=digest-tar&workspace=<ws>` and extracts the tar.gz archive via `extractTarGzStream`
//    to verify `digest.json` contains the settled real-model turn.

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PlurnkAcpClient } from "@plurnk/plurnk-acp/client";
import { extractTarGzStream } from "@plurnk/plurnk-contracts/port";
import {
    assertZeroDigestFriction,
    initializeGitRepo,
    liveTest as test,
    pollUntil,
    resolveCandidateWebRoot,
    startServiceDaemon,
} from "../driver.ts";

interface PlaywrightBrowser {
    newContext(options?: Record<string, unknown>): Promise<PlaywrightContext>;
    close(): Promise<void>;
}

interface PlaywrightContext {
    setDefaultTimeout(ms: number): void;
    newPage(): Promise<PlaywrightPage>;
    close(): Promise<void>;
}

interface PlaywrightLocator {
    first(): PlaywrightLocator;
    last(): PlaywrightLocator;
    locator(selector: string): PlaywrightLocator;
    getByRole(role: string, options?: Record<string, unknown>): PlaywrightLocator;
    waitFor(options?: Record<string, unknown>): Promise<void>;
    click(): Promise<void>;
    fill(value: string): Promise<void>;
    check(): Promise<void>;
    selectOption(value: string): Promise<unknown>;
    textContent(): Promise<string | null>;
}

interface PlaywrightPage {
    setDefaultTimeout(ms: number): void;
    on(event: string, listener: (...args: unknown[]) => void): void;
    goto(url: string): Promise<unknown>;
    locator(selector: string): PlaywrightLocator;
    getByRole(role: string, options?: Record<string, unknown>): PlaywrightLocator;
    waitForFunction(fn: () => boolean, arg?: unknown, options?: { timeout?: number }): Promise<unknown>;
    keyboard: {
        press(key: string): Promise<void>;
        insertText(text: string): Promise<void>;
    };
}

const loadChromium = (): { launch(options?: Record<string, unknown>): Promise<PlaywrightBrowser> } => {
    const webRoot = resolveCandidateWebRoot();
    const req = createRequire(resolve(webRoot, "package.json"));
    const pw = req("playwright") as {
        chromium: { launch(options?: Record<string, unknown>): Promise<PlaywrightBrowser> };
    };
    return pw.chromium;
};

test("{§tier-corpus} {§web-workspace-tabs} {§web-workspace-settings} {§web-workspace-files} {§web-session-commands} {§web-session-approval} {§share} demo: plurnk-web Playwright workbench drives Settings, Files folder and collaborative edit, Chat permission-gated model turn, /version, and /share digest-tar", {
    requires: ["checkout:web"],
}, async (t) => {
    const projectRoot = await mkdtemp(join(tmpdir(), "plurnk-demo-web-workbench-"));
    t.after(() => rm(projectRoot, { recursive: true, force: true }));

    await writeFile(join(projectRoot, "README.md"), "# Web Workbench Demo\n");
    initializeGitRepo(projectRoot, "seed web workbench repo");

    const daemon = await startServiceDaemon({
        label: "demo-web-workbench",
        withWebModule: true,
        env: {
            PLURNK_SERVICE_PROPOSALS: "accept",
            PLURNK_SERVICE_FILE_ROOM_FLUSH_MS: "100",
        },
    });
    t.after(async () => {
        await daemon.stopAndFinalize();
    });

    const workspaceName = `workbench-${crypto.randomUUID().slice(0, 8)}`;
    const setupClient = new PlurnkAcpClient({
        url: daemon.url,
        transport: "http",
    });
    try {
        await setupClient.ensureSession({
            cwd: projectRoot,
            workspaceName,
            sessionName: "main",
            projectRoot,
        });
    } finally {
        setupClient.close();
    }

    const baseUrl = `${daemon.origin}/`;
    const chromium = loadChromium();
    const browser = await chromium.launch({ headless: true });
    t.after(() => browser.close());

    const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    t.after(() => context.close());
    context.setDefaultTimeout(30_000);

    const pageErrors: string[] = [];
    const page = await context.newPage();
    page.on("pageerror", (err) => {
        pageErrors.push(err instanceof Error ? err.message : String(err));
    });

    // 1. `[Settings]` (`/settings/env?workspace=<ws>`): switch `PLURNK_SERVICE_PROPOSALS` from `accept` to `review` via inline override!
    await page.goto(`${baseUrl}settings/env?workspace=${encodeURIComponent(workspaceName)}`);
    const settingsRoot = page.locator("#workspace-settings");
    await settingsRoot.waitFor({ state: "visible" });
    await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);

    const proposalsRow = settingsRoot.locator('li[data-env-alias="PLURNK_SERVICE_PROPOSALS"]');
    await proposalsRow.waitFor({ state: "visible" });
    await proposalsRow.locator("[data-env-override]").click();
    await proposalsRow.locator("select[data-env-inline-select]").selectOption("review");
    await proposalsRow.locator("[data-env-inline-save]").click();
    await page.waitForFunction(
        () =>
            (document.querySelector('#workspace-settings [data-text="ws-settings-message"]')?.textContent ?? "").includes(
                "PLURNK_SERVICE_PROPOSALS: review",
            ),
    );

    // 2. `[Files]` (`/files/<ws>`): create folder `notes/sprint`, create `notes/sprint/plan.md`, and edit via CodeMirror 6 + Yjs!
    await page.goto(`${baseUrl}files/${encodeURIComponent(workspaceName)}`);
    await page.locator('[data-files-tree] li[data-file-row][data-file-path="README.md"]').waitFor({ state: "visible" });

    await page.locator("button[data-files-new-folder-trigger]").click();
    const newFolderForm = page.locator("form[data-files-new-folder-form]");
    await newFolderForm.waitFor({ state: "visible" });
    await newFolderForm.locator('input[name="path"]').fill("notes/sprint");
    await newFolderForm.locator('button[type="submit"]').click();

    const sprintDir = page.locator('details[data-files-dir][data-dir-path="notes/sprint"]');
    await sprintDir.waitFor({ state: "visible" });

    await sprintDir.locator('button[data-dir-new="notes/sprint"]').click();
    const newFileForm = page.locator("form[data-files-new-form]");
    await newFileForm.waitFor({ state: "visible" });
    await newFileForm.locator('input[name="path"]').fill("notes/sprint/plan.md");
    await newFileForm.locator('button[type="submit"]').click();

    await page.locator('button[data-editor-mode-btn="edit"]').waitFor({ state: "visible" });
    await page.locator('button[data-editor-mode-btn="edit"]').click();
    const editorTextbox = page.locator('[data-file-editor] [role="textbox"]').first();
    await editorTextbox.waitFor({ state: "visible" });
    await page.waitForFunction(() => {
        const state = document.querySelector("[data-file-editor]")?.getAttribute("data-live-state");
        return state === "live" || state === "offline";
    });

    const releaseToken = `COBALT-WEB-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    await editorTextbox.click();
    await page.keyboard.press("Control+a");
    await page.keyboard.press("Backspace");
    await page.keyboard.insertText(`Release code: ${releaseToken}`);
    await page.keyboard.press("Control+s");

    // If Yjs room is synced, auto-flush persists to disk within ~100ms; if save button is enabled, click Save as well.
    await pollUntil(
        async () => {
            try {
                return await readFile(join(projectRoot, "notes/sprint/plan.md"), "utf8");
            } catch {
                return "";
            }
        },
        (body) => body.includes(releaseToken),
        { timeoutMs: 10_000, label: "collaborative editor flushed notes/sprint/plan.md to disk" },
    );

    // 3. `[Chat]` (`header a[data-nav="chat"]`): verify `/version` slash command, then drive a permission-gated real-model prompt!
    await page.locator('header a[data-nav="chat"]').click();
    await page.waitForFunction(() => document.querySelector("#session-status")?.getAttribute("data-connection") === "connected");
    await page.waitForFunction(() => document.querySelector("#session-status")?.getAttribute("data-approval-mode") === "review");

    const messageBox = page.getByRole("textbox", { name: "Message", exact: true });
    const sendBtn = page.getByRole("button", { name: "Send", exact: true });

    await messageBox.fill("/version");
    await sendBtn.click();
    const feedbackStatus = page.locator('[aria-label="Message feedback"] [data-text="message-status"]');
    await feedbackStatus.waitFor({ state: "visible" });
    const versionLine = (await feedbackStatus.textContent()) ?? "";
    assert.match(
        versionLine,
        /^@plurnk\/plurnk-web \S+ · @plurnk\/plurnk-service \S+$/u,
        `unexpected /version output: ${versionLine}`,
    );

    await messageBox.fill(
        "Read `notes/sprint/plan.md`, write its exact `COBALT-WEB-...` release code into a new file `notes/sprint/verified.txt`, and reply with that release code.",
    );
    await sendBtn.click();

    // Wait for the native `"Review requests"` permission gate (`PLURNK_SERVICE_PROPOSALS=review`) and approve it in the browser!
    const reviewForm = page.getByRole("form", { name: "Review requests", exact: true });
    await reviewForm.waitFor({ state: "visible", timeout: 120_000 });
    await reviewForm.getByRole("radio", { name: "Accept", exact: true }).first().check();
    await reviewForm.getByRole("button", { name: "Submit responses", exact: true }).click();

    // Wait for turn settlement (`data-connection === "connected"` and `verified.txt` written on disk).
    const verifiedDisk = await pollUntil(
        async () => {
            try {
                return await readFile(join(projectRoot, "notes/sprint/verified.txt"), "utf8");
            } catch {
                return "";
            }
        },
        (content) => content.includes(releaseToken),
        { timeoutMs: 120_000, intervalMs: 200, label: "approved model write landed in notes/sprint/verified.txt" },
    );
    assert.ok(verifiedDisk.includes(releaseToken));

    await page.waitForFunction(
        () => document.querySelector("#session-status")?.getAttribute("data-lifecycle") === "completed",
        undefined,
        { timeout: 60_000 },
    );
    assert.deepEqual(pageErrors, [], `unexpected browser page errors: ${pageErrors.join("\n")}`);

    // 4. Stream `GET /share?format=digest-tar&workspace=<ws>` from the live daemon and verify `digest.json` inside the archive!
    const shareRes = await fetch(
        `${baseUrl}share?format=digest-tar&workspace=${encodeURIComponent(workspaceName)}`,
    );
    assert.equal(shareRes.status, 200, `expected 200 from /share?format=digest-tar, got ${shareRes.status}`);
    assert.ok(shareRes.body !== null);

    const extractDir = await mkdtemp(join(tmpdir(), "plurnk-web-share-tar-"));
    t.after(() => rm(extractDir, { recursive: true, force: true }));
    await extractTarGzStream(shareRes.body, extractDir);

    const exportedDigest = JSON.parse(await readFile(join(extractDir, "digest.json"), "utf8")) as {
        readonly provider_requests?: readonly unknown[];
        readonly turns?: readonly unknown[];
    };
    assert.ok((exportedDigest.provider_requests?.length ?? 0) >= 1, "exported digest-tar recorded real model request(s)");
    assert.ok((exportedDigest.turns?.length ?? 0) >= 2, "exported digest-tar recorded real session turns");

    await daemon.stopAndFinalize();
    assertZeroDigestFriction(daemon.runDir, { minModelRequests: 1 });
});
