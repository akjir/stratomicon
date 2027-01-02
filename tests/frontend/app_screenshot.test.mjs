// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Unit and DOM integration tests for Stratomicon's optional Core `app-screenshot` plugin (`0.1.0`):
 * - Pure model helpers (`screenshot_model.js`)
 * - Omasnap-style selection overlay (`screenshot_overlay.js`)
 * - Bottom-right floating timed preview card (`screenshot_preview_card.js`)
 * - Full `activate(context)` integration (`app-screenshot.js`, `screenshot_settings_view.js`)
 * - Core-only `ScopedPluginTransport.captureWindowScreenshot` security boundary
 */

import assert from "node:assert/strict";
import test from "node:test";

import { createScopedPluginTransport } from "../../frontend/plugin-host/sandbox.js";
import { STRATOMICON_UI } from "../../frontend/stratomicon-ui/index.js";
import {
    APP_SCREENSHOT_COMMAND_ID,
    APP_SCREENSHOT_RIBBON_ACTION_ID,
    APP_SCREENSHOT_SETTINGS_SECTION_ID,
    activate as activateAppScreenshot,
} from "../../plugins/core/app-screenshot/ui/app-screenshot.js";
import {
    DEFAULT_SCREENSHOT_PREFERENCES,
    applyAspectConstraint,
    buildScreenshotVaultPath,
    cycleAspectMode,
    decodeBase64ToBytes,
    encodeUint8ArrayToBase64,
    findHoveredTileRect,
    normalizeFilenamePattern,
    normalizePreviewDurationSeconds,
    normalizeSaveFolder,
    normalizeScreenshotPreferences,
    projectSelectionToImageCrop,
} from "../../plugins/core/app-screenshot/ui/screenshot_model.js";
import {
    openScreenshotSelectionOverlay,
    renderStructuralViewportSnapshot,
} from "../../plugins/core/app-screenshot/ui/screenshot_overlay.js";
import { showScreenshotPreviewCard } from "../../plugins/core/app-screenshot/ui/screenshot_preview_card.js";
import { createMockDocument } from "./helpers/mock_dom.mjs";

const SYNTHETIC_PNG_BYTES = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const SYNTHETIC_PNG_BASE64 = Buffer.from(SYNTHETIC_PNG_BYTES).toString("base64");

function createCanvasMockDocument() {
    const documentObject = createMockDocument();
    const originalCreateElement = documentObject.createElement.bind(documentObject);
    /** @type {Array<{ element: any, ops: Array<string> }>} */
    const canvases = [];
    documentObject.createElement = (tagName) => {
        const element = originalCreateElement(tagName);
        if (String(tagName).toLowerCase() === "canvas") {
            /** @type {Array<string>} */
            const ops = [];
            element.width = 0;
            element.height = 0;
            element.getContext = (kind) =>
                kind === "2d"
                    ? {
                          drawImage() {
                              ops.push("drawImage");
                          },
                          fillRect() {
                              ops.push("fillRect");
                          },
                          fillStyle: "",
                          fillText() {
                              ops.push("fillText");
                          },
                          font: "",
                          lineWidth: 1,
                          strokeRect() {
                              ops.push("strokeRect");
                          },
                          strokeStyle: "",
                      }
                    : null;
            element.toBlob = (callback) => {
                callback(new Blob([SYNTHETIC_PNG_BYTES], { type: "image/png" }));
            };
            element.toDataURL = () => `data:image/png;base64,${SYNTHETIC_PNG_BASE64}`;
            canvases.push({ element, ops });
        }
        return element;
    };
    return { canvases, documentObject };
}

function createFakeClock() {
    let nextId = 1;
    /** @type {Map<number, { callback: () => void, intervalMs: number }>} */
    const intervals = new Map();
    return {
        clearInterval(id) {
            intervals.delete(id);
        },
        count: () => intervals.size,
        setInterval(callback, intervalMs) {
            const id = nextId;
            nextId += 1;
            intervals.set(id, { callback, intervalMs });
            return id;
        },
        tick(steps = 1) {
            for (let step = 0; step < steps; step += 1) {
                for (const entry of [...intervals.values()]) {
                    entry.callback();
                }
            }
        },
    };
}

function dispatchKey(target, key, modifiers = {}) {
    target.dispatchEvent({
        altKey: Boolean(modifiers.altKey),
        ctrlKey: Boolean(modifiers.ctrlKey),
        key,
        metaKey: Boolean(modifiers.metaKey),
        shiftKey: Boolean(modifiers.shiftKey),
        target: modifiers.target ?? target,
        type: "keydown",
    });
}

function dispatchPointer(target, type, options = {}) {
    target.dispatchEvent({
        button: options.button ?? 0,
        clientX: options.clientX ?? 0,
        clientY: options.clientY ?? 0,
        pointerId: options.pointerId ?? 1,
        shiftKey: Boolean(options.shiftKey),
        target,
        type,
    });
}

async function flushMicrotasks() {
    await new Promise((resolve) => setTimeout(resolve, 0));
}

test("screenshot_model validates folders, patterns, collisions, aspect ratios, and DPR crop projection", () => {
    const fixedDate = new Date(2026, 11, 31, 9, 5, 3);
    assert.equal(
        buildScreenshotVaultPath([], DEFAULT_SCREENSHOT_PREFERENCES, fixedDate),
        "Screenshots/screenshot-2026-12-31_09-05-03.png"
    );
    assert.equal(
        buildScreenshotVaultPath(
            ["screenshots/screenshot-2026-12-31_09-05-03.PNG"],
            DEFAULT_SCREENSHOT_PREFERENCES,
            fixedDate
        ),
        "Screenshots/screenshot-2026-12-31_09-05-03-2.png"
    );
    assert.equal(
        buildScreenshotVaultPath([], { filenamePattern: "snap-{date}", saveFolder: "" }, fixedDate),
        "snap-2026-12-31.png"
    );

    assert.equal(normalizeSaveFolder("../escape", null), null);
    assert.equal(normalizeSaveFolder("Screens\\bad", null), null);
    assert.equal(normalizeSaveFolder("CON/shots", null), null);
    assert.equal(normalizeSaveFolder("/Captures/Work/", null), "Captures/Work");
    assert.equal(normalizeSaveFolder("   ", null), "");

    assert.equal(normalizeFilenamePattern("shot-{date}.png", null), "shot-{date}");
    assert.equal(normalizeFilenamePattern("bad/name", null), null);
    assert.equal(normalizeFilenamePattern("AUX", null), null);

    assert.equal(normalizePreviewDurationSeconds(1), 3);
    assert.equal(normalizePreviewDurationSeconds(99), 30);
    assert.equal(normalizePreviewDurationSeconds("12"), 12);

    const normalized = normalizeScreenshotPreferences({
        auto_copy: true,
        filename_pattern: "cap-{time}",
        preview_duration_seconds: 10,
        save_folder: "Media/Captures",
    });
    assert.equal(normalized.autoCopy, true);
    assert.equal(normalized.filenamePattern, "cap-{time}");
    assert.equal(normalized.previewDurationSeconds, 10);
    assert.equal(normalized.saveFolder, "Media/Captures");

    assert.equal(cycleAspectMode("free"), "1:1");
    assert.equal(cycleAspectMode("16:9"), "free");
    assert.equal(cycleAspectMode("free", true), "16:9");

    const square = applyAspectConstraint(100, 100, 150, 220, "free", true);
    assert.equal(square.width, 120);
    assert.equal(square.height, 120);

    const ratio16x9 = applyAspectConstraint(0, 0, 160, 40, "16:9", false);
    assert.equal(ratio16x9.width, 160);
    assert.equal(ratio16x9.height, 90);

    const crop = projectSelectionToImageCrop(
        { height: 200, width: 300, x: 50, y: 100 },
        1000,
        500,
        2000,
        1000
    );
    assert.deepEqual(crop, { height: 400, width: 600, x: 100, y: 200 });

    const hovered = findHoveredTileRect(
        [
            { height: 300, title: "Docs", width: 400, windowId: "w1", x: 10, y: 20 },
            { height: 300, title: "Graph", width: 400, windowId: "w2", x: 450, y: 20 },
        ],
        500,
        100
    );
    assert.equal(hovered?.windowId, "w2");

    const roundTrip = decodeBase64ToBytes(encodeUint8ArrayToBase64(SYNTHETIC_PNG_BYTES));
    assert.deepEqual(roundTrip, SYNTHETIC_PNG_BYTES);
});

test("screenshot_overlay supports region drag, tile click, aspect cycle, R restore, E edit toggle, and Esc cancel", async (t) => {
    const { canvases, documentObject } = createCanvasMockDocument();
    /** @type {Array<string>} */
    const revokedUrls = [];
    const globalObject = /** @type {any} */ ({
        Blob,
        URL: {
            createObjectURL: () => "blob:screenshot-frozen",
            revokeObjectURL: (url) => revokedUrls.push(url),
        },
        atob: globalThis.atob,
        btoa: globalThis.btoa,
        innerHeight: 600,
        innerWidth: 1000,
    });

    const tileRects = [
        { height: 300, title: "Documents", width: 400, windowId: "win-docs", x: 60, y: 80 },
    ];

    // Structural fallback produces a valid PNG and zeroes its canvas.
    const fallbackSnap = await renderStructuralViewportSnapshot(
        documentObject,
        globalObject,
        tileRects
    );
    assert.equal(fallbackSnap?.synthetic, true);
    assert.equal(fallbackSnap?.width, 1000);
    assert.equal(canvases[canvases.length - 1]?.element.width, 0);

    // Drag selection with Shift 1:1 and E edit-after-capture toggle.
    /** @type {any} */
    let committedPayload = null;
    const overlay = openScreenshotSelectionOverlay({
        capture: { height: 1200, pngBase64: SYNTHETIC_PNG_BASE64, width: 2000 },
        documentObject,
        globalObject,
        lastRegion: { height: 150, width: 250, x: 20, y: 30 },
        onCancel() {},
        onCommit(result) {
            committedPayload = result;
        },
        tileRects,
    });
    t.after(() => overlay.dispose());

    // Tab cycles aspect ratio; ? opens shortcuts card; E toggles edit-after-capture.
    dispatchKey(documentObject, "Tab");
    assert.equal(
        overlay.root.querySelector('[data-action="aspect"]')?.textContent,
        "Aspect: 1:1"
    );
    dispatchKey(documentObject, "?");
    assert.equal(overlay.root.querySelector(".app-screenshot-help-card")?.hidden, false);
    dispatchKey(documentObject, "e");
    assert.equal(
        overlay.root.querySelector('[data-action="edit-after"]')?.getAttribute("aria-pressed"),
        "true"
    );

    // Restore last region via R and commit with Enter.
    dispatchKey(documentObject, "r");
    dispatchKey(documentObject, "Enter");
    await flushMicrotasks();

    assert.ok(committedPayload !== null);
    assert.equal(committedPayload.editImmediately, true);
    assert.equal(committedPayload.width, 500);
    assert.equal(committedPayload.height, 300);
    assert.equal(revokedUrls.length, 1);

    // Second overlay: clicking inside tile captures that exact Tile Window; third overlay cancels on Escape.
    /** @type {any} */
    let tileCommit = null;
    const tileOverlay = openScreenshotSelectionOverlay({
        capture: { height: 600, pngBase64: SYNTHETIC_PNG_BASE64, width: 1000 },
        documentObject,
        globalObject,
        onCancel() {},
        onCommit(result) {
            tileCommit = result;
        },
        tileRects,
    });
    t.after(() => tileOverlay.dispose());

    dispatchPointer(tileOverlay.root, "pointermove", { clientX: 120, clientY: 140 });
    dispatchPointer(tileOverlay.root, "pointerdown", { clientX: 120, clientY: 140 });
    dispatchPointer(tileOverlay.root, "pointerup", { clientX: 120, clientY: 140 });
    await flushMicrotasks();
    assert.deepEqual(tileCommit?.region, { height: 300, width: 400, x: 60, y: 80 });

    let cancelled = false;
    const cancelOverlay = openScreenshotSelectionOverlay({
        capture: { height: 600, pngBase64: SYNTHETIC_PNG_BASE64, width: 1000 },
        documentObject,
        globalObject,
        onCancel() {
            cancelled = true;
        },
        onCommit() {},
        tileRects,
    });
    t.after(() => cancelOverlay.dispose());
    dispatchKey(documentObject, "Escape");
    assert.equal(cancelled, true);
    assert.equal(documentObject.body.querySelector(".app-screenshot-overlay") === null, true);
});

test("screenshot_preview_card counts down, pauses on hover/pin, copies, edits, and cleans up", async (t) => {
    const documentObject = createMockDocument();
    const clock = createFakeClock();
    /** @type {Array<string>} */
    const revokedUrls = [];
    const globalObject = /** @type {any} */ ({
        Blob,
        URL: {
            createObjectURL: () => "blob:screenshot-preview",
            revokeObjectURL: (url) => revokedUrls.push(url),
        },
        atob: globalThis.atob,
        clearInterval: clock.clearInterval,
        setInterval: clock.setInterval,
    });

    let copyCount = 0;
    let editCount = 0;
    const preview = showScreenshotPreviewCard({
        documentObject,
        durationSeconds: 3,
        globalObject,
        height: 400,
        onCopy: async () => {
            copyCount += 1;
            return true;
        },
        onEdit: async () => {
            editCount += 1;
            return true;
        },
        pngBase64: SYNTHETIC_PNG_BASE64,
        savedRelativePath: "Screenshots/snap.png",
        width: 800,
    });
    t.after(() => preview.dispose());

    assert.equal(documentObject.activeElement === null, true);
    clock.tick(10);
    assert.equal(preview.getState().remainingMs, 2000);

    // Hovering pauses countdown.
    const card = preview.root.querySelector(".app-screenshot-preview-card");
    card.dispatchEvent({ type: "pointerenter" });
    clock.tick(15);
    assert.equal(preview.getState().paused, true);
    assert.equal(preview.getState().remainingMs, 2000);

    // Copy updates button label without dismissing card.
    preview.root.querySelector('[data-action="copy"]').dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(copyCount, 1);
    assert.equal(preview.root.querySelector('[data-action="copy"]').textContent, "Copied");

    // Pin keeps timer paused after pointer leaves.
    preview.root.querySelector('[data-action="pin"]').dispatchEvent({ type: "click" });
    card.dispatchEvent({ type: "pointerleave" });
    clock.tick(50);
    assert.equal(preview.getState().disposed, false);
    assert.equal(preview.getState().pinned, true);

    // Clicking Edit dismisses card, revokes Blob URL, and invokes edit handoff.
    preview.root.querySelector('[data-action="edit"]').dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(editCount, 1);
    assert.equal(preview.getState().disposed, true);
    assert.equal(clock.count(), 0);
    assert.equal(revokedUrls.length, 1);

    // Card-focused keyboard shortcuts trigger Copy (c), Pin (t), and Close (Escape).
    let shortcutCopied = 0;
    const keyPreview = showScreenshotPreviewCard({
        documentObject,
        durationSeconds: 4,
        globalObject,
        height: 240,
        onCopy: async () => {
            shortcutCopied += 1;
            return true;
        },
        onEdit: async () => true,
        pngBase64: SYNTHETIC_PNG_BASE64,
        savedRelativePath: "Screenshots/key.png",
        width: 320,
    });
    t.after(() => keyPreview.dispose());
    const keyCard = keyPreview.root.querySelector(".app-screenshot-preview-card");
    dispatchKey(keyCard, "c");
    await flushMicrotasks();
    assert.equal(shortcutCopied, 1);
    dispatchKey(keyCard, "t");
    assert.equal(keyPreview.getState().pinned, true);
    dispatchKey(keyCard, "Escape");
    assert.equal(keyPreview.getState().disposed, true);

    // No-vault-open card disables Edit while keeping Copy active and auto-dismissing at 0.
    const noVaultPreview = showScreenshotPreviewCard({
        documentObject,
        durationSeconds: 1,
        globalObject,
        height: 300,
        onCopy: async () => true,
        onEdit: null,
        pngBase64: SYNTHETIC_PNG_BASE64,
        savedRelativePath: null,
        width: 500,
    });
    t.after(() => noVaultPreview.dispose());
    assert.equal(noVaultPreview.root.querySelector('[data-action="edit"]').disabled, true);
    assert.equal(noVaultPreview.root.querySelector('[data-action="copy"]').disabled, false);
    clock.tick(12);
    assert.equal(noVaultPreview.getState().disposed, true);
});

test("app-screenshot activate integrates ribbon, Alt+Shift+S toggle, vault save, dual clipboard Copy, Edit handoff, Settings, and Core-only transport guard", async (t) => {
    const { documentObject } = createCanvasMockDocument();
    const clock = createFakeClock();
    const globalObject = /** @type {any} */ ({
        Blob,
        URL: {
            createObjectURL: () => "blob:app-screenshot",
            revokeObjectURL() {},
        },
        atob: globalThis.atob,
        btoa: globalThis.btoa,
        clearInterval: clock.clearInterval,
        innerHeight: 600,
        innerWidth: 1000,
        setInterval: clock.setInterval,
    });

    /** @type {any} */
    let ribbonSpec = null;
    /** @type {any} */
    let commandSpec = null;
    /** @type {any} */
    let settingsSpec = null;
    /** @type {Array<{ path: string, base64: string }>} */
    const savedFiles = [];
    /** @type {Array<{ kind: string, payload: any }>} */
    const clipboardOps = [];
    /** @type {Array<{ options: any, path: string }>} */
    const openedVaultFiles = [];
    /** @type {Array<{ bucket: string, key: string, value: any }>} */
    const savedSettings = [];
    const settingsEntries = {
        auto_copy: false,
        filename_pattern: "screenshot-{date}_{time}",
        preview_duration_seconds: 5,
        save_folder: "Screenshots",
    };

    const handle = await activateAppScreenshot(
        /** @type {any} */ ({
            documentObject,
            files: {
                async createBinaryVaultFile(relativePath, bytesBase64) {
                    savedFiles.push({ base64: bytesBase64, path: relativePath });
                    return { relativePath };
                },
            },
            globalObject,
            settings: {
                async get() {
                    return { entries: { ...settingsEntries }, value: null, view: "effective" };
                },
                async set(key, value, options) {
                    settingsEntries[key] = value;
                    savedSettings.push({ bucket: options?.bucket ?? "device", key, value });
                    return {
                        bucket: options?.bucket ?? "device",
                        bucketEntries: { ...settingsEntries },
                        effectiveEntries: { ...settingsEntries },
                    };
                },
                watch() {
                    return () => {};
                },
            },
            shell: {
                clipboard: {
                    async write(payload) {
                        clipboardOps.push({ kind: "write", payload });
                        return { id: "clip-1" };
                    },
                    async writeImage(pngBase64) {
                        clipboardOps.push({ kind: "writeImage", payload: pngBase64 });
                        return true;
                    },
                },
                closeSettings() {},
                getVaultEpoch: () => 1,
                getVaultSnapshot: () => ({ fileCount: 1, vaultName: "Demo", vaultPath: "/vault" }),
                isContextMenuOpen: () => false,
                isModalOpen: () => false,
                notify() {},
                on() {
                    return () => {};
                },
                async openVaultFile(relativePath, openOptions) {
                    openedVaultFiles.push({ options: openOptions, path: relativePath });
                    return true;
                },
                refreshRibbon() {},
                registerCommand(spec) {
                    commandSpec = spec;
                    return () => {};
                },
                registerRibbonAction(spec) {
                    ribbonSpec = spec;
                    return () => {};
                },
                registerSettingsSection(spec) {
                    settingsSpec = spec;
                    return () => {};
                },
            },
            transport: {
                async captureWindowScreenshot() {
                    return { height: 600, pngBase64: SYNTHETIC_PNG_BASE64, width: 1000 };
                },
                async listVaultFiles() {
                    return [];
                },
            },
            ui: STRATOMICON_UI,
        })
    );
    t.after(() => handle.dispose());

    assert.equal(ribbonSpec?.id, APP_SCREENSHOT_RIBBON_ACTION_ID);
    assert.equal(ribbonSpec?.icon, "camera");
    assert.equal(commandSpec?.id, APP_SCREENSHOT_COMMAND_ID);
    assert.equal(settingsSpec?.id, APP_SCREENSHOT_SETTINGS_SECTION_ID);

    // Alt+Shift+S opens overlay; pressing Alt+Shift+S again toggles it closed instead of capturing it.
    dispatchKey(documentObject, "S", { altKey: true, shiftKey: true });
    await flushMicrotasks();
    assert.equal(ribbonSpec.isActive(), true);
    assert.ok(documentObject.body.querySelector(".app-screenshot-overlay") !== null);

    dispatchKey(documentObject, "S", { altKey: true, shiftKey: true });
    await flushMicrotasks();
    assert.equal(ribbonSpec.isActive(), false);
    assert.equal(documentObject.body.querySelector(".app-screenshot-overlay") === null, true);

    // Trigger via Ribbon action, commit full window with Enter -> saves to vault and shows preview card.
    ribbonSpec.onClick();
    await flushMicrotasks();
    dispatchKey(documentObject, "Enter");
    await flushMicrotasks();

    assert.equal(savedFiles.length, 1);
    assert.equal(savedFiles[0].path.startsWith("Screenshots/screenshot-"), true);
    assert.equal(savedFiles[0].path.endsWith(".png"), true);
    const previewHost = documentObject.body.querySelector(".app-screenshot-preview-host");
    assert.ok(previewHost !== null);

    // Clicking Copy writes internal vault-file entry (syncToOs: false) BEFORE OS PNG writeImage.
    previewHost.querySelector('[data-action="copy"]').dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(clipboardOps.length, 2);
    assert.equal(clipboardOps[0].kind, "write");
    assert.equal(clipboardOps[0].payload.syncToOs, false);
    assert.equal(clipboardOps[1].kind, "writeImage");
    assert.equal(clipboardOps[1].payload, SYNTHETIC_PNG_BASE64);

    // Clicking Edit opens saved screenshot in app-media:viewer edit mode.
    previewHost.querySelector('[data-action="edit"]').dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(openedVaultFiles.length, 1);
    assert.equal(openedVaultFiles[0].path, savedFiles[0].path);
    assert.equal(openedVaultFiles[0].options?.mode, "edit");

    // Mount Settings -> Screenshot and verify save_folder persists in vault_shared bucket.
    const settingsContainer = documentObject.createElement("div");
    const unmountSettings = settingsSpec.mount(settingsContainer);
    t.after(() => unmountSettings());
    const folderInput = settingsContainer.querySelector("#settings-screenshot-save-folder");
    assert.ok(folderInput !== null);
    folderInput.value = "Captures/Desktop";
    folderInput.dispatchEvent({ type: "change" });
    await flushMicrotasks();
    assert.equal(savedSettings[0]?.key, "save_folder");
    assert.equal(savedSettings[0]?.bucket, "vault_shared");
    assert.equal(savedSettings[0]?.value, "Captures/Desktop");

    // Verify ScopedPluginTransport allows Core plugins to call captureWindowScreenshot and rejects external plugins.
    const rawTransport = /** @type {any} */ ({
        async captureWindowScreenshot() {
            return { height: 100, pngBase64: SYNTHETIC_PNG_BASE64, width: 200 };
        },
        kind: "tauri",
    });
    const coreScoped = createScopedPluginTransport(rawTransport, {
        id: "app-screenshot",
        origin: "core",
        permissions: ["clipboard:write", "file:read", "file:write"],
    });
    const coreShot = await coreScoped.captureWindowScreenshot?.();
    assert.equal(coreShot?.width, 200);

    const externalScoped = createScopedPluginTransport(rawTransport, {
        id: "untrusted-ext",
        origin: "external",
        permissions: ["file:read"],
    });
    await assert.rejects(
        () => externalScoped.captureWindowScreenshot?.(),
        /Only verified Core plugins/
    );
});

test("Wave 3A [BUG/UI/PERF/MEM/TRACE]: screenshot settings DOM hygiene, folder-scoped pagination, base64 release + re-read, rAF overlay coalescing, and trace spans", async (t) => {
    const { documentObject } = createCanvasMockDocument();
    const clock = createFakeClock();
    /** @type {Array<{ callback: (ts: number) => void, id: number }>} */
    const rafQueue = [];
    let nextRafId = 1;
    let cancelledRafCount = 0;
    const globalObject = /** @type {any} */ ({
        Blob,
        URL: {
            createObjectURL: () => "blob:app-screenshot-wave3a",
            revokeObjectURL() {},
        },
        atob: globalThis.atob,
        btoa: globalThis.btoa,
        cancelAnimationFrame(id) {
            const index = rafQueue.findIndex((entry) => entry.id === id);
            if (index >= 0) {
                rafQueue.splice(index, 1);
                cancelledRafCount += 1;
            }
        },
        clearInterval: clock.clearInterval,
        innerHeight: 600,
        innerWidth: 1000,
        requestAnimationFrame(callback) {
            const id = nextRafId;
            nextRafId += 1;
            rafQueue.push({ callback, id });
            return id;
        },
        setInterval: clock.setInterval,
    });

    // Spy on createButton to ensure no unsupported size="sm" is passed.
    /** @type {Array<string | undefined>} */
    const buttonSizes = [];
    const trackedUi = {
        ...STRATOMICON_UI,
        components: {
            ...STRATOMICON_UI.components,
            createButton(doc, opts) {
                buttonSizes.push(opts?.size);
                return STRATOMICON_UI.components.createButton(doc, opts);
            },
        },
    };

    /** @type {Array<{ event: string, fields: Record<string, unknown>, level: string }>} */
    const logEntries = [];
    /** @type {Array<any>} */
    const pageFilters = [];
    let fullVaultListCalls = 0;
    /** @type {Array<string>} */
    const readBase64Paths = [];
    /** @type {Array<{ path: string, base64: string }>} */
    const savedFiles = [];
    /** @type {Array<{ kind: string, payload: any }>} */
    const clipboardOps = [];
    /** @type {any} */
    let ribbonSpec = null;
    /** @type {any} */
    let settingsSpec = null;

    const handle = await activateAppScreenshot(
        /** @type {any} */ ({
            documentObject,
            files: {
                async createBinaryVaultFile(relativePath, bytesBase64) {
                    savedFiles.push({ base64: bytesBase64, path: relativePath });
                    return { relativePath };
                },
            },
            globalObject,
            log: {
                debug: async (event, fields) => {
                    logEntries.push({ event, fields: fields ?? {}, level: "debug" });
                },
                error: async (event, fields) => {
                    logEntries.push({ event, fields: fields ?? {}, level: "error" });
                },
                info: async (event, fields) => {
                    logEntries.push({ event, fields: fields ?? {}, level: "info" });
                },
                trace: async (event, fields) => {
                    logEntries.push({ event, fields: fields ?? {}, level: "trace" });
                },
                warn: async (event, fields) => {
                    logEntries.push({ event, fields: fields ?? {}, level: "warn" });
                },
            },
            settings: {
                async get() {
                    return {
                        entries: {
                            auto_copy: false,
                            filename_pattern: "shot",
                            preview_duration_seconds: 5,
                            save_folder: "Captures",
                        },
                        value: null,
                        view: "effective",
                    };
                },
                async set(key, value, options) {
                    return {
                        bucket: options?.bucket ?? "device",
                        bucketEntries: { [key]: value },
                        effectiveEntries: { [key]: value },
                    };
                },
                watch() {
                    return () => {};
                },
            },
            shell: {
                clipboard: {
                    async write(payload) {
                        clipboardOps.push({ kind: "write", payload });
                        return { id: "clip-wave3a" };
                    },
                    async writeImage(pngBase64) {
                        clipboardOps.push({ kind: "writeImage", payload: pngBase64 });
                        return true;
                    },
                },
                closeSettings() {},
                getVaultEpoch: () => 1,
                getVaultSnapshot: () => ({ fileCount: 2, vaultName: "Demo", vaultPath: "/vault" }),
                isContextMenuOpen: () => false,
                isModalOpen: () => false,
                notify() {},
                on() {
                    return () => {};
                },
                async openVaultFile() {
                    return true;
                },
                refreshRibbon() {},
                registerCommand() {
                    return () => {};
                },
                registerRibbonAction(spec) {
                    ribbonSpec = spec;
                    return () => {};
                },
                registerSettingsSection(spec) {
                    settingsSpec = spec;
                    return () => {};
                },
            },
            transport: {
                async captureWindowScreenshot() {
                    return { height: 600, pngBase64: SYNTHETIC_PNG_BASE64, width: 1000 };
                },
                async listVaultFiles() {
                    fullVaultListCalls += 1;
                    return [];
                },
                async listVaultFilesPage(filter) {
                    pageFilters.push(filter);
                    if (!filter?.cursor) {
                        return {
                            hasMore: true,
                            items: [{ relativePath: "Captures/shot.png" }],
                            nextCursor: "page-2",
                        };
                    }
                    return {
                        hasMore: false,
                        items: [{ relativePath: "Captures/shot-2.png" }],
                        nextCursor: null,
                    };
                },
                async readVaultFileBase64(relativePath) {
                    readBase64Paths.push(relativePath);
                    return { bytesBase64: SYNTHETIC_PNG_BASE64, relativePath };
                },
            },
            ui: trackedUi,
        })
    );
    t.after(() => handle.dispose());

    // 1. Settings DOM hygiene: unique filename-pattern ID on <input>, mounted autoCopyToggle.root,
    //    zero duplicate <label for>, and valid createButton size (never "sm").
    const settingsContainer = documentObject.createElement("div");
    const unmountSettings = settingsSpec.mount(settingsContainer);
    t.after(() => unmountSettings());

    const patternMatches = settingsContainer.querySelectorAll("#settings-screenshot-filename-pattern");
    assert.equal(patternMatches.length, 1, "must have exactly one #settings-screenshot-filename-pattern");
    assert.equal(patternMatches[0]?.tagName, "INPUT", "#settings-screenshot-filename-pattern must live on the <input>");

    const toggleRow = settingsContainer.querySelector(".skit-toggle-row");
    assert.equal(toggleRow !== null, true, "autoCopyToggle.root (.skit-toggle-row) must be mounted directly");
    const autoCopyBtn = toggleRow.querySelector("#settings-screenshot-auto-copy");
    assert.equal(autoCopyBtn !== null, true);
    assert.equal(autoCopyBtn.getAttribute("role"), "switch");

    const labelForCounts = new Map();
    for (const label of settingsContainer.querySelectorAll("label[for]")) {
        const targetId = label.getAttribute("for");
        labelForCounts.set(targetId, (labelForCounts.get(targetId) ?? 0) + 1);
    }
    for (const [targetId, count] of labelForCounts.entries()) {
        assert.equal(count, 1, `duplicate <label for="${targetId}"> found`);
    }
    assert.equal(buttonSizes.includes("sm"), false, "createButton must not receive unsupported size='sm'");
    assert.equal(buttonSizes.includes("md"), true);

    // 2. Capture & save: uses folder-scoped listVaultFilesPage (never full listVaultFiles),
    //    resolves collision across pages (-> Captures/shot-3.png), releases pngBase64 and re-reads on Copy,
    //    and emits trace spans with duration_ms and zero paths.
    ribbonSpec.onClick();
    await flushMicrotasks();

    // Test rAF coalescing on pointermove inside the open overlay.
    const overlay = documentObject.body.querySelector(".app-screenshot-overlay");
    assert.equal(overlay !== null, true);
    overlay.dispatchEvent({ clientX: 100, clientY: 100, pointerId: 1, type: "pointermove" });
    overlay.dispatchEvent({ clientX: 150, clientY: 160, pointerId: 1, type: "pointermove" });
    overlay.dispatchEvent({ clientX: 200, clientY: 220, pointerId: 1, type: "pointermove" });
    assert.equal(rafQueue.length, 1, "multiple pointermove events must coalesce into a single pending rAF");

    // Pressing Enter commits & disposes overlay (cancelling pending rAF cleanly).
    dispatchKey(documentObject, "Enter");
    await flushMicrotasks();
    assert.equal(cancelledRafCount >= 1, true, "closing overlay must cancel pending rAF");

    assert.equal(fullVaultListCalls, 0, "must not call unpaginated listVaultFiles when listVaultFilesPage exists");
    assert.equal(pageFilters.length, 2, "must paginate folder-scoped listVaultFilesPage");
    assert.equal(pageFilters[0].folderPrefix, "Captures");
    assert.equal(pageFilters[0].recursive, false);
    assert.equal(savedFiles.length, 1);
    assert.equal(savedFiles[0].path, "Captures/shot-3.png");

    // Clicking Copy must re-read bytes from vault via readVaultFileBase64 because committed.pngBase64 was released.
    const previewHost = documentObject.body.querySelector(".app-screenshot-preview-host");
    assert.equal(previewHost !== null, true);
    previewHost.querySelector('[data-action="copy"]').dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.deepEqual(readBase64Paths, ["Captures/shot-3.png"]);
    assert.equal(clipboardOps.length, 2);
    assert.equal(clipboardOps[1].kind, "writeImage");
    assert.equal(clipboardOps[1].payload, SYNTHETIC_PNG_BASE64);

    // Verify trace spans for screenshot.capture and screenshot.save with duration_ms and zero file paths.
    const captureTrace = logEntries.find(
        (entry) => entry.level === "trace" && entry.event === "screenshot.capture"
    );
    const saveTrace = logEntries.find(
        (entry) => entry.level === "trace" && entry.event === "screenshot.save"
    );
    assert.equal(captureTrace !== undefined, true, "must emit screenshot.capture trace span");
    assert.equal(typeof captureTrace?.fields.duration_ms, "number");
    assert.equal(saveTrace !== undefined, true, "must emit screenshot.save trace span");
    assert.equal(typeof saveTrace?.fields.duration_ms, "number");
    assert.equal(
        JSON.stringify(saveTrace?.fields ?? {}).includes("Captures/shot"),
        false,
        "trace spans must never leak vault file paths"
    );
});
