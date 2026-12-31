// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Regression tests for Shell clipboard, vaultEpoch guards, Android back handling, popover scroll
 * rAF coalescing, and startup / resync / session-restore concurrency optimizations:
 * - Task 3: `clipboardPasteAs` vaultEpoch guard before/after await and in `onSelect`
 * - Task 6: `clipboard.writeText()` synchronous `activeItem` update and accurate superseded `false`
 * - Task 7: `createAndroidBackHandler` cancels drag/transfer first & closes any visible tile overlay drawer
 * - Task 9: Wave 2 RPC overlap, single `getSettings()`, non-blocking `refreshServerStatus`,
 *           parallel `reconcileCoreResync`, and `Promise.allSettled` session restores
 * - Task 10c: `showPopover` rAF-coalesced `handleCaptureScroll` with single anchor rect read
 */

import assert from "node:assert/strict";
import test from "node:test";

import { mountApp } from "../../frontend/app.js";
import { createShellClipboardController } from "../../frontend/shell/clipboard.js";
import { createShellCommandRegistry } from "../../frontend/shell/command_registry.js";
import { createInitialShellState, createShellEventBus } from "../../frontend/shell/dom.js";
import { createShellEventController } from "../../frontend/shell/events.js";
import { createShellHostActions } from "../../frontend/shell/host_actions.js";
import {
    createAndroidBackHandler,
    createShellOverlayController,
} from "../../frontend/shell/overlays.js";
import { restoreAllPendingSessionPlugins } from "../../frontend/shell/session_restore.js";
import { createWorkspaceStore } from "../../frontend/tiling/workspace_store.js";
import {
    createMockDocument,
    createMockDocumentFromIndexHtml,
    createMockGlobalObject,
    flushMicrotasks,
} from "./helpers/mock_dom.mjs";
import { createSkeletonTransport } from "./helpers/shell_harness.mjs";

test("clipboardPasteAs aborts on vaultEpoch change across await and inside menu item onSelect", async () => {
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject();
    const state = createInitialShellState(documentObject);
    state.activeVaultEpoch = 1;

    /** @type {Array<{ items: Array<{ label: string, onSelect: () => void }> }>} */
    const openedMenus = [];
    let resolveMenu = null;
    let actionRunCalls = 0;

    const commandRegistry = createShellCommandRegistry();
    createShellHostActions({
        clipboardController: /** @type {any} */ ({
            getInfo: () => ({ hasContent: true }),
            resolvePasteMenu: () =>
                new Promise((resolve) => {
                    resolveMenu = resolve;
                }),
        }),
        closeShortcutsModal() {},
        commandRegistry,
        contextMenu: /** @type {any} */ ({
            open(_x, _y, items) {
                openedMenus.push({ items });
            },
        }),
        documentObject,
        emit() {},
        getFastSwitcher: () => null,
        getLatestPolicy: () => null,
        getPluginManager: () => null,
        getSettingsController: () => null,
        getStageRect: () => ({ height: 600, width: 800, x: 0, y: 0 }),
        getTilingStage: () => null,
        globalObject,
        isModalOpen: () => false,
        isShortcutsModalOpen: () => false,
        notify() {},
        openShortcutsModal() {},
        overlayController: /** @type {any} */ ({}),
        reconcileShellView() {},
        renderTopBar() {},
        state,
        workspaceStore: createWorkspaceStore(),
    });

    // 1. Epoch advances while resolvePasteMenu is in flight -> menu must NOT open.
    commandRegistry.executeCommand("shell:clipboard-paste-as");
    await flushMicrotasks();
    state.activeVaultEpoch = 2;
    resolveMenu?.([{ icon: "copy", label: "Paste stale", run: async () => (actionRunCalls += 1) }]);
    await flushMicrotasks();
    assert.equal(openedMenus.length, 0, "clipboardPasteAs must abort when epoch changes during await");

    // 2. Menu opens at epoch 2, then epoch advances to 3 before user clicks item -> onSelect must abort.
    commandRegistry.executeCommand("shell:clipboard-paste-as");
    await flushMicrotasks();
    resolveMenu?.([{ icon: "copy", label: "Paste epoch 2", run: async () => (actionRunCalls += 1) }]);
    await flushMicrotasks();
    assert.equal(openedMenus.length, 1);

    state.activeVaultEpoch = 3;
    openedMenus[0].items[0].onSelect();
    await flushMicrotasks();
    assert.equal(actionRunCalls, 0, "menu item onSelect must re-check vaultEpoch and refuse stale paste");
});

test("clipboard.writeText updates activeItem synchronously and settles superseded writes to false", async (t) => {
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject();
    const workspaceStore = createWorkspaceStore();

    /** @type {Array<() => void>} */
    const osWriteResolvers = [];
    const osWrittenTexts = [];
    const transport = {
        kind: "tauri",
        async readClipboardFingerprint() {
            return { fingerprint: `fp-${osWrittenTexts.length}`, itemCount: 1, kind: "text" };
        },
        writeClipboardText(text) {
            osWrittenTexts.push(text);
            return new Promise((resolve) => {
                osWriteResolvers.push(() => resolve(true));
            });
        },
    };

    const controller = createShellClipboardController({
        documentObject,
        emit() {},
        getTransport: () => /** @type {any} */ (transport),
        getVaultEpoch: () => 1,
        globalObject,
        workspaceStore,
    });
    t.after(() => controller.dispose());

    // 1. activeItem updates synchronously before async OS write finishes.
    const write1 = controller.writeText("first-text", { sourcePluginId: "app-docs" });
    assert.equal(controller.getInfo().hasContent, true, "writeText must update activeItem synchronously");
    assert.equal(controller.getInfo().preview.label, "first-text");

    // 2. Invalid text rejects without clobbering activeItem.
    assert.equal(await controller.writeText("bad\0nul"), false);
    assert.equal(controller.getInfo().preview.label, "first-text");

    // 3. Superseding write updates activeItem synchronously; superseded write1 settles to false.
    const write2 = controller.writeText("second-text", { sourcePluginId: "app-docs" });
    assert.equal(controller.getInfo().preview.label, "second-text");

    // Release OS write 1 -> superseded -> false!
    await flushMicrotasks();
    osWriteResolvers.shift()?.();
    await flushMicrotasks();
    osWriteResolvers.shift()?.();

    assert.equal(await write1, false, "superseded writeText must settle to false");
    assert.equal(await write2, true, "latest winning writeText must settle to true");
});

test("createAndroidBackHandler cancels active drag/transfer first and closes overlay drawers on visible sibling tiles", () => {
    const documentObject = createMockDocument();
    const store = createWorkspaceStore({
        windowTypes: [
            {
                default: true,
                icon: "file-text",
                id: "demo:tile",
                order: 10,
                pluginId: "demo",
                title: "Tile",
                windowMode: "multi",
            },
        ],
    });
    const win1 = store.spawnWindow("demo:tile");
    const win2 = store.spawnWindow("demo:tile");
    assert.ok(win1 && win2);
    store.focusWindow(win1.windowId);

    let transferDragging = true;
    let transferCancelled = 0;
    let tileDragging = true;
    let tileCancelled = 0;
    let contextMenuOpen = true;
    let contextMenuClosed = 0;
    let win2OverlayOpen = true;

    const visibleRoot = documentObject.createElement("section");
    const back = createAndroidBackHandler({
        contextMenu: {
            close() {
                contextMenuOpen = false;
                contextMenuClosed += 1;
            },
            isOpen: () => contextMenuOpen,
        },
        dataTransferController: {
            cancel() {
                transferDragging = false;
                transferCancelled += 1;
            },
            isDragging: () => transferDragging,
        },
        dragController: {
            cancel() {
                tileDragging = false;
                tileCancelled += 1;
            },
            isDragging: () => tileDragging,
        },
        elements: {},
        fastSwitcher: { isOpen: () => false },
        overlayController: { isModalOpen: () => false, isPopoverOpen: () => false },
        settingsController: { closeSettings() {} },
        shortcutsModal: { isOpen: () => false },
        state: { disposed: false, vaultSnapshot: {} },
        syncAppShellInert() {},
        tilingStage: {
            getWindowShell(id) {
                if (id === win1.windowId) {
                    return { closeOverlayDrawers: () => false, root: visibleRoot };
                }
                if (id === win2.windowId) {
                    return {
                        closeOverlayDrawers() {
                            if (!win2OverlayOpen) {
                                return false;
                            }
                            win2OverlayOpen = false;
                            return true;
                        },
                        root: visibleRoot,
                    };
                }
                return null;
            },
            isActionMenuOpen: () => false,
        },
        vaultController: {},
        workspaceStore: store,
    });

    // 1. Active data transfer cancelled first (before tile drag or context menu).
    assert.equal(back(), true);
    assert.equal(transferCancelled, 1);
    assert.equal(tileCancelled, 0);
    assert.equal(contextMenuClosed, 0);

    // 2. Active tile drag cancelled next (before context menu).
    assert.equal(back(), true);
    assert.equal(tileCancelled, 1);
    assert.equal(contextMenuClosed, 0);

    // 3. Context menu closes next.
    assert.equal(back(), true);
    assert.equal(contextMenuClosed, 1);

    // 4. Focused tile has no overlay drawer -> closes open overlay drawer on visible sibling tile win2.
    assert.equal(back(), true);
    assert.equal(win2OverlayOpen, false);

    // 5. Nothing left to dismiss -> returns false.
    assert.equal(back(), false);
});

test("showPopover rAF-coalesces handleCaptureScroll and reads anchor rect once per frame", (t) => {
    const documentObject = createMockDocument();
    /** @type {Array<() => void>} */
    const rafQueue = [];
    let rafCounter = 0;
    const globalObject = createMockGlobalObject({
        cancelAnimationFrame() {
            rafQueue.length = 0;
        },
        requestAnimationFrame(cb) {
            rafCounter += 1;
            rafQueue.push(cb);
            return rafCounter;
        },
    });
    const controller = createShellOverlayController({ documentObject, globalObject });
    t.after(() => controller.dispose());

    const anchor = documentObject.createElement("button");
    documentObject.body.appendChild(anchor);
    let anchorRectReads = 0;
    anchor.getBoundingClientRect = () => {
        anchorRectReads += 1;
        return /** @type {any} */ ({
            bottom: 140,
            height: 30,
            left: 50,
            right: 150,
            top: 110,
            width: 100,
        });
    };

    controller.showPopover({
        anchor,
        ariaLabel: "Scroll test",
        mount(host) {
            host.textContent = "Content";
        },
    });
    const readsAfterMount = anchorRectReads;

    // Dispatch 5 capture scroll events -> coalesced into 1 rAF with 0 synchronous reads!
    for (let index = 0; index < 5; index += 1) {
        documentObject.dispatchEvent({ target: documentObject, type: "scroll" });
    }
    assert.equal(rafQueue.length, 1, "multiple scroll events must coalesce into single rAF");
    assert.equal(anchorRectReads, readsAfterMount, "scroll handler must not read anchor rect synchronously");

    // Flushing the single rAF performs exactly ONE anchor rect read (reused for viewport check + positioning).
    const cb = rafQueue.shift();
    cb?.();
    assert.equal(
        anchorRectReads - readsAfterMount,
        1,
        "coalesced scroll frame must read anchor bounding rect once"
    );
});

test("bootstrapShellHost overlaps Wave 2 RPCs, avoids duplicate getSettings/context-menus, and defers refreshServerStatus non-blockingly", async (t) => {
    const documentObject = createMockDocumentFromIndexHtml();
    const globalObject = createMockGlobalObject();

    let getSettingsCalls = 0;
    let settingsGetCalls = 0;
    let getVaultSnapshotCalls = 0;
    let listVaultsCalls = 0;
    let listFileHandlersCalls = 0;
    let inFlightWave2 = 0;
    let maxConcurrentWave2 = 0;
    let resolveServerStatus = null;
    let serverStatusCalls = 0;

    const trackWave2 = async (fn) => {
        inFlightWave2 += 1;
        maxConcurrentWave2 = Math.max(maxConcurrentWave2, inFlightWave2);
        await Promise.resolve();
        try {
            return await fn();
        } finally {
            inFlightWave2 -= 1;
        }
    };

    const baseTransport = createSkeletonTransport({
        async getRuntimeStatus() {
            return {
                coreVersion: "0.10.0",
                eventSeq: 1,
                vaultEpoch: 1,
                vaultPath: "/tmp/preopen-vault",
                vaultState: "open",
            };
        },
        getServerStatus() {
            serverStatusCalls += 1;
            return new Promise((resolve) => {
                resolveServerStatus = () => resolve({ running: false });
            });
        },
        getSettings() {
            getSettingsCalls += 1;
            return trackWave2(async () => ({
                device: {
                    global: {
                        app: { window_header_mode: "pinned" },
                        "context-menus": { profiles: { global: { items: [] } }, version: 1 },
                        global: { theme: "dark" },
                    },
                    plugins: {},
                },
                effective: {
                    global: {
                        app: { window_header_mode: "pinned" },
                        "context-menus": { profiles: { global: { items: [] } }, version: 1 },
                        global: { theme: "dark" },
                    },
                    plugins: {},
                },
            }));
        },
        getVaultSnapshot() {
            getVaultSnapshotCalls += 1;
            return trackWave2(async () => ({
                entities: [],
                files: [],
                folders: [],
                stats: null,
                vaultPath: "/tmp/preopen-vault",
            }));
        },
        listFileHandlers() {
            listFileHandlersCalls += 1;
            return trackWave2(async () => []);
        },
        listPlugins() {
            return trackWave2(async () => []);
        },
        listVaults() {
            listVaultsCalls += 1;
            return trackWave2(async () => ({
                activeVaultId: null,
                activeVaultPath: "/tmp/preopen-vault",
                vaults: [],
            }));
        },
        async settingsGet() {
            settingsGetCalls += 1;
            return { entries: {}, value: null, view: "device" };
        },
    });

    const app = mountApp({
        documentObject,
        globalObject,
        transport: baseTransport,
    });
    t.after(() => {
        resolveServerStatus?.();
        app.dispose();
    });

    // app.ready MUST resolve (and dismiss splash) even while getServerStatus() is still pending!
    await app.ready;
    assert.equal(
        documentObject.getElementById("startup-splash") === null,
        true,
        "splash must dismiss without waiting for server status"
    );
    assert.equal(getSettingsCalls, 1, "bootstrap + open-vault hydration must call getSettings only once");
    assert.equal(settingsGetCalls, 0, "bootstrap must extract context-menus from getSettings without extra settingsGet");
    assert.equal(getVaultSnapshotCalls, 1, "prefetched getVaultSnapshot must not be fetched twice");
    assert.equal(listVaultsCalls, 1);
    assert.equal(listFileHandlersCalls, 1);
    assert.equal(maxConcurrentWave2 >= 4, true, "Wave 2 RPCs must overlap concurrently");

    // Deferred refreshServerStatus fires right after splash dismissal on microtask queue.
    await flushMicrotasks();
    assert.equal(serverStatusCalls, 1, "deferred refreshServerStatus must still execute non-blockingly");
    resolveServerStatus?.();
    await flushMicrotasks();
});

test("reconcileCoreResync batches independent refreshes in Promise.all and skips duplicate getSettings", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const state = createInitialShellState(documentObject);
    state.activeVaultEpoch = 1;
    state.vaultSnapshot = /** @type {any} */ ({
        entities: [],
        files: [],
        folders: [],
        stats: null,
        vaultPath: "/tmp/vault-old",
    });
    const { emit, emitAsync } = createShellEventBus(state, () => {});

    let getSettingsCalls = 0;
    let inFlight = 0;
    let maxConcurrent = 0;
    const track = async (fn) => {
        inFlight += 1;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        await Promise.resolve();
        try {
            return await fn();
        } finally {
            inFlight -= 1;
        }
    };

    state.transport = /** @type {any} */ ({
        async getRuntimeStatus() {
            return { eventSeq: 5, vaultEpoch: 2, vaultPath: "/tmp/vault-new", vaultState: "open" };
        },
        getSettings() {
            getSettingsCalls += 1;
            return track(async () => ({
                device: { global: { app: {}, global: {} }, plugins: {} },
                effective: { global: { app: {}, global: {} }, plugins: {} },
            }));
        },
        async getVaultSnapshot() {
            return { entities: [], files: [], folders: [], stats: null, vaultPath: "/tmp/vault-new" };
        },
        kind: "http",
        settingsGet() {
            return track(async () => ({ entries: {}, value: null, view: "device" }));
        },
    });

    const controller = createShellEventController({
        emit,
        emitAsync,
        notify() {},
        pluginManager: {
            async reconcileUiPlugins() {},
            unloadExternalUiPlugins() {},
        },
        refreshWindowState: () => track(async () => state.windowState),
        setTheme() {},
        setWindowHeaderMode() {},
        settingsController: /** @type {any} */ ({
            async refreshFileHandlers() {},
            async refreshPluginsList() {
                return [];
            },
            refreshServerStatus: () => track(async () => {}),
            setCustomContextMenus() {},
            setExternalPluginsPath() {},
            setPluginPolicy() {},
            setRestoreWorkspaceState() {},
        }),
        state,
        vaultController: /** @type {any} */ ({
            closeVaultManager() {},
            openVaultManager() {},
            refreshVaults: () => track(async () => {}),
            setLanguage() {},
            setVaultPath() {},
        }),
    });

    await controller.handleCoreResync({
        event: { reason: "lagged", type: "resync_required" },
        seq: 5,
        source: "core",
        vaultEpoch: 2,
    });
    assert.equal(maxConcurrent >= 4, true, "reconcileCoreResync must batch independent refreshes concurrently");
    assert.equal(getSettingsCalls, 1, "reconcileCoreResync must not call getSettings a second time inside hydrateVaultSnapshot");
});

test("restoreAllPendingSessionPlugins restores plugins deterministically and aborts remaining plugins on vault epoch change", async () => {
    /** @type {Array<string>} */
    const restoredOrder = [];
    /** @type {(() => void) | null} */
    let releaseFirst = null;
    const makeProvider = (id, blockFirst) => ({
        isAlive: () => true,
        lastRestoreSucceeded: false,
        resetToDefault() {},
        restore() {
            restoredOrder.push(id);
            if (blockFirst) {
                return new Promise((resolve) => {
                    releaseFirst = () => resolve(true);
                });
            }
            return Promise.resolve(true);
        },
        restoredVaultEpoch: -1,
    });

    const runtime = /** @type {any} */ ({
        activatingVaultEpoch: 1,
        activatingVaultToken: 1,
        cachedSnapshot: {
            enabled: true,
            plugins: {
                "p-a": { data: { a: 1 }, version: 1 },
                "p-b": { data: { b: 2 }, version: 1 },
            },
        },
        cachedVaultEpoch: 1,
        disposed: false,
        enabled: true,
        preparingVaultToken: 0,
        providers: new Map([
            ["p-a", makeProvider("p-a", true)],
            ["p-b", makeProvider("p-b", false)],
        ]),
        restoreDepth: 0,
        windowProviders: new Map(),
    });
    const deps = /** @type {any} */ ({
        ensureDefaultWindowOpen() {},
        logPluginWarning() {},
        reconcileShellView() {},
        state: { activeVaultEpoch: 1, vaultSnapshot: { vaultPath: "/tmp/v" } },
        workspaceStore: { getAllWindows: () => [{ windowId: "w1" }] },
    });

    const promise = restoreAllPendingSessionPlugins(runtime, deps);
    await flushMicrotasks();
    assert.deepEqual(restoredOrder, ["p-a"], "p-b must wait for p-a so epoch switches cancel remaining restores");
    deps.state.activeVaultEpoch = 2;
    releaseFirst?.();
    await promise;
    assert.deepEqual(restoredOrder, ["p-a"], "p-b must not restore after vault epoch advanced");
});
