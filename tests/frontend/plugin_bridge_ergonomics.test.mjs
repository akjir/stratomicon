// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import { renderBinaryUnsupportedView } from "../../frontend/plugin-host/file_views.js";
import { ByteBoundedLruMap } from "../../frontend/plugin-host/helpers.js";
import {
    MAX_PLUGIN_ASSET_TEXT_CACHE_BYTES,
    MAX_PLUGIN_REWRITTEN_MODULE_CACHE_BYTES,
    createPluginModuleFetcher,
    evictPluginAssetCaches,
    getPluginModuleRewriteCache,
    trimPluginAssetCaches,
} from "../../frontend/plugin-host/iframe_assets.js";
import {
    mountSandboxedPluginIframe,
} from "../../frontend/plugin-host/iframe_host.js";
import { disposeLazyPluginRuntime } from "../../frontend/plugin-host/lazy_runtime.js";
import {
    PLUGIN_BRIDGE_PROTOCOL,
    buildSandboxBootstrapScriptSource,
} from "../../frontend/plugin-host/sandbox_bootstrap.js";
import { loadPluginModuleGraph } from "../../frontend/plugin-host/sandbox_modules.js";
import { createSandboxWindowController } from "../../frontend/plugin-host/sandbox_window_shell.js";
import {
    MAX_ANIMATED_PASSTHROUGH_FRAMES,
    createSandboxThumbnailRpcHandler,
} from "../../frontend/plugin-host/thumbnails.js";
import { createClipboardItemFromSpec } from "../../frontend/shared/clipboard_model.js";
import { budgetContextMenuItems } from "../../frontend/shared/context_menu.js";
import { createShellClipboardController } from "../../frontend/shell/clipboard.js";
import { createShellHost } from "../../frontend/shell/host.js";
import { STRATOMICON_UI } from "../../frontend/stratomicon-ui/index.js";
import {
    createMockDocument,
    createMockDocumentFromIndexHtml,
    flushMicrotasks,
} from "./helpers/mock_dom.mjs";
import {
    createSandboxTestHarness,
    settleSandboxMessages,
    waitForSandboxCondition,
} from "./helpers/sandbox_bridge.mjs";
import { createSkeletonTransport } from "./helpers/shell_harness.mjs";

test("sandbox bootstrap appends sanitized //# sourceURL=plugin://<id>/<path> to module graph and single-file blobs", async (t) => {
    const capturedBlobs = [];
    const importedUrls = [];
    let blobSeq = 0;

    const channel = new MessageChannel();
    t.after(() => {
        channel.port1.close();
        channel.port2.close();
    });

    const doc = createMockDocument();
    const root = doc.createElement("div");
    root.id = "plugin-root";
    doc.body.appendChild(root);

    const frameListeners = new Map();
    const nonce = "0123456789abcdef0123456789abcdef";
    const frameWindow = {
        AbortController,
        Blob: class MockBlob {
            constructor(parts, opts) {
                this.parts = parts;
                this.type = opts?.type ?? "";
            }
        },
        Map,
        Object,
        Promise,
        Set,
        URL: {
            createObjectURL(blob) {
                blobSeq += 1;
                const url = `blob:null/mod-${blobSeq}`;
                capturedBlobs.push({
                    source: Array.isArray(blob?.parts) ? blob.parts.join("") : "",
                    type: blob?.type ?? "",
                    url,
                });
                return url;
            },
            revokeObjectURL() {},
        },
        addEventListener(type, fn) {
            if (!frameListeners.has(type)) {
                frameListeners.set(type, new Set());
            }
            frameListeners.get(type).add(fn);
        },
        clearTimeout,
        document: doc,
        location: { hash: `#nonce=${nonce}` },
        parent: {
            postMessage() {},
        },
        removeEventListener(type, fn) {
            frameListeners.get(type)?.delete(fn);
        },
        setTimeout,
    };
    frameWindow.window = frameWindow;
    doc.defaultView = frameWindow;

    const bootstrapSource = buildSandboxBootstrapScriptSource();
    // Replace dynamic import(expr) inside the test VM copy so we can observe materialized Blob sources
    // without asking Node ESM to fetch mock blob: URLs.
    const testableSource = bootstrapSource.replace(
        /\bimport\(/g,
        "__captureImport("
    );
    const context = vm.createContext({
        ...frameWindow,
        __captureImport: async (specifier) => {
            importedUrls.push(specifier);
            return { activate() {} };
        },
        console,
        window: frameWindow,
    });
    vm.runInContext(testableSource, context);

    const hostMessages = [];
    channel.port1.onmessage = (event) => {
        hostMessages.push(event.data);
    };

    const messageListeners = frameListeners.get("message") ?? new Set();
    assert.equal(messageListeners.size > 0, true, "bootstrap should register message listener");
    for (const listener of messageListeners) {
        listener({
            data: {
                entryModules: [
                    {
                        path: "ui/dep\n.js",
                        source: "export const value = 1;",
                        staticReplacements: [],
                    },
                    {
                        path: "ui/main.js",
                        source: "import { value } from './dep.js';\nexport function activate() {}",
                        staticReplacements: [[22, 32, "ui/dep\n.js"]],
                    },
                ],
                entryPath: "ui/main.js",
                entrySource: null,
                hasShellApi: false,
                nonce,
                plugin: { id: "demo\r\n-plugin", name: "Demo", origin: "external", permissions: [], version: "0.1.0" },
                protocol: PLUGIN_BRIDGE_PROTOCOL,
                slotId: null,
                stylesSource: null,
                surface: "background",
                systemFsMethods: [],
                themeSnapshot: { cssVars: {}, motion: "system", theme: "dark", tokens: {} },
                type: "host:init",
                uiKitStylesSource: null,
                vaultEpoch: 1,
                windowId: null,
                workspaceId: 1,
            },
            ports: [channel.port2],
            source: frameWindow.parent,
        });
    }

    await waitForSandboxCondition(() => importedUrls.length > 0, { timeoutMs: 500 });
    assert.equal(capturedBlobs.length, 2, "both dependency and entry modules should materialize");
    assert.equal(
        capturedBlobs[0].source.endsWith("\n//# sourceURL=plugin://demo-plugin/ui/dep.js\n"),
        true,
        `dependency blob should end with sanitized sourceURL, got: ${JSON.stringify(capturedBlobs[0].source)}`
    );
    assert.equal(
        capturedBlobs[1].source.endsWith("\n//# sourceURL=plugin://demo-plugin/ui/main.js\n"),
        true,
        `entry blob should end with sanitized sourceURL, got: ${JSON.stringify(capturedBlobs[1].source)}`
    );
    assert.equal(
        capturedBlobs[1].source.includes('"blob:null/mod-1"'),
        true,
        "static import rewrite offset should remain intact before appending sourceURL"
    );
});

test("sandbox windowShell deduplicates identical header RPCs, coalesces bursts, keeps latest action handlers, and recovers after RPC error", async () => {
    const doc = createMockDocument();
    const root = doc.createElement("div");
    doc.body.appendChild(root);

    const sentRpcs = [];
    let failNextTitle = false;
    const sendRpcRequest = async (method, params) => {
        sentRpcs.push({ method, params });
        if (method === "windowShell.setTitle" && failNextTitle) {
            failNextTitle = false;
            throw new Error("transient_rate_limit");
        }
        return true;
    };

    const controller = createSandboxWindowController({
        documentObject: doc,
        getDimensions: () => ({ height: 480, width: 640 }),
        initialDrawerState: null,
        mountedCleanups: [],
        rootElement: root,
        sendRpcRequest,
        windowObject: doc.defaultView ?? globalThis,
    });
    const api = controller.windowShellApi;

    // 1. Burst calls in the same synchronous turn coalesce into 1 RPC with the final value.
    const p1 = api.setTitle("Alpha");
    const p2 = api.setTitle("Beta");
    await Promise.all([p1, p2]);
    assert.equal(
        sentRpcs.filter((entry) => entry.method === "windowShell.setTitle").length,
        1,
        "burst setTitle calls should coalesce into a single RPC"
    );
    assert.equal(sentRpcs[0].params.title, "Beta");

    // 2. Identical repeated calls emit 0 additional RPCs across all header setters.
    await api.setTitle("Beta");
    await api.setSubtitle("Sub");
    await api.setSubtitle("Sub");
    await api.setIcon("folder");
    await api.setIcon("folder");
    await api.setDirty(true);
    await api.setDirty(true);
    await api.setHeaderBadge("3", "info");
    await api.setHeaderBadge("3", "info");

    assert.equal(sentRpcs.filter((entry) => entry.method === "windowShell.setTitle").length, 1);
    assert.equal(sentRpcs.filter((entry) => entry.method === "windowShell.setSubtitle").length, 1);
    assert.equal(sentRpcs.filter((entry) => entry.method === "windowShell.setIcon").length, 1);
    assert.equal(sentRpcs.filter((entry) => entry.method === "windowShell.setDirty").length, 1);
    assert.equal(sentRpcs.filter((entry) => entry.method === "windowShell.setHeaderBadge").length, 1);

    // 3. setHeaderActions deduplicates identical descriptors while updating onClick closure immediately.
    let clickVersion = 0;
    await api.setHeaderActions([{ icon: "refresh", id: "reload", label: "Reload", onClick: () => { clickVersion = 1; } }]);
    await api.setHeaderActions([{ icon: "refresh", id: "reload", label: "Reload", onClick: () => { clickVersion = 2; } }]);
    assert.equal(
        sentRpcs.filter((entry) => entry.method === "windowShell.setHeaderActions").length,
        1,
        "identical header action descriptors should not send a duplicate RPC"
    );
    controller.triggerHeaderAction("reload");
    assert.equal(clickVersion, 2, "header action click should invoke latest closure");

    // 4. Failed RPC must not poison dedup cache so retry succeeds.
    failNextTitle = true;
    await assert.rejects(() => api.setTitle("Gamma"), /transient_rate_limit/);
    await api.setTitle("Gamma");
    assert.equal(
        sentRpcs.filter((entry) => entry.method === "windowShell.setTitle" && entry.params.title === "Gamma").length,
        2,
        "retrying after failed RPC must transmit again"
    );
});

test("createShortcutManager enforces built-in visibility, modal, and context-menu guards on Core and Sandbox parity", async (t) => {
    const doc = createMockDocument();
    doc.visibilityState = "visible";
    let modalOpen = false;
    let menuOpen = false;
    let triggerCount = 0;

    const manager = STRATOMICON_UI.shortcuts.createShortcutManager({
        bindings: [
            {
                action: () => {
                    triggerCount += 1;
                },
                combo: "Mod+K",
                description: "Quick action",
            },
        ],
        shell: {
            isContextMenuOpen: () => menuOpen,
            isModalOpen: () => modalOpen,
        },
    });

    const controller = new AbortController();
    t.after(() => controller.abort());
    manager.attach(doc, controller.signal);

    const makeKeyEvent = () => ({
        altKey: false,
        ctrlKey: true,
        defaultPrevented: false,
        isComposing: false,
        key: "k",
        metaKey: false,
        preventDefault() {
            this.defaultPrevented = true;
        },
        shiftKey: false,
        stopPropagation() {},
        target: doc.body,
    });

    assert.equal(manager.handleKeyDown(makeKeyEvent()), true, "fires when visible and no overlays open");
    assert.equal(triggerCount, 1);

    modalOpen = true;
    assert.equal(manager.handleKeyDown(makeKeyEvent()), false, "skips when shell modal is open");
    assert.equal(triggerCount, 1);

    modalOpen = false;
    menuOpen = true;
    assert.equal(manager.handleKeyDown(makeKeyEvent()), false, "skips when context menu is open");
    assert.equal(triggerCount, 1);

    menuOpen = false;
    doc.visibilityState = "hidden";
    assert.equal(manager.handleKeyDown(makeKeyEvent()), false, "skips when document is hidden");
    assert.equal(triggerCount, 1);

    // Verify sandbox external plugin auto-guards via host overlay-state push and exposes shell.isModalOpen/isContextMenuOpen.
    const hostDoc = createMockDocument();
    const container = hostDoc.createElement("div");
    hostDoc.body.appendChild(container);
    let sandboxContext = null;
    let sandboxHandleKey = null;
    let sandboxCount = 0;
    const shellListeners = new Map();
    let hostModal = false;
    let hostContextMenu = false;

    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "shortcut-guard-ext": {
                activate(ctx) {
                    sandboxContext = ctx;
                    const sandboxManager = ctx.ui.shortcuts.createShortcutManager({
                        bindings: [
                            {
                                action: () => {
                                    sandboxCount += 1;
                                },
                                combo: "Mod+J",
                                description: "Sandbox guarded shortcut",
                            },
                        ],
                    });
                    sandboxHandleKey = sandboxManager.handleKeyDown;
                },
            },
        },
        testContext: t,
    });

    const handle = mountSandboxedPluginIframe(container, {
        documentObject: hostDoc,
        fetchAssetText: harness.fetchPluginAssetText,
        globalObject: harness.globalObject,
        isModalOpen: () => hostModal,
        onIframeMounted: harness.onSandboxIframeMounted,
        onShellEvent: (eventName, handler) => {
            if (!shellListeners.has(eventName)) {
                shellListeners.set(eventName, new Set());
            }
            shellListeners.get(eventName).add(handler);
            return () => shellListeners.get(eventName)?.delete(handler);
        },
        plugin: {
            id: "shortcut-guard-ext",
            name: "Shortcut Guard Ext",
            origin: "external",
            permissions: [],
            ui: { entry: "ui/index.js" },
            version: "0.1.0",
        },
        shellApi: {
            isContextMenuOpen: () => hostContextMenu,
            isModalOpen: () => hostModal,
        },
        surface: "window",
        transport: {
            resolvePluginAssetUrl: (id, assetPath) => `http://127.0.0.1:3847/api/plugins/${id}/assets/${assetPath}`,
        },
        windowId: "win-1",
    });
    t.after(() => handle.dispose());

    await waitForSandboxCondition(() => sandboxContext !== null);
    assert.equal(sandboxContext.shell.isModalOpen(), false);
    assert.equal(sandboxContext.shell.isContextMenuOpen(), false);

    const frameDoc = harness.frames[0].frameDocument;
    frameDoc.visibilityState = "visible";
    const sandboxEvent = () => ({
        altKey: false,
        ctrlKey: true,
        defaultPrevented: false,
        isComposing: false,
        key: "j",
        metaKey: false,
        preventDefault() {
            this.defaultPrevented = true;
        },
        shiftKey: false,
        stopPropagation() {},
        target: frameDoc.body,
    });

    assert.equal(sandboxHandleKey(sandboxEvent()), true);
    assert.equal(sandboxCount, 1);

    // Push host modal state to sandbox iframe.
    hostModal = true;
    handle.sendEvent("shell:overlay-state", { contextMenuOpen: false, modalOpen: true });
    await settleSandboxMessages();
    assert.equal(sandboxContext.shell.isModalOpen(), true);
    assert.equal(sandboxHandleKey(sandboxEvent()), false, "sandbox shortcut auto-skips on host modal");

    // Push host context-menu open state.
    hostModal = false;
    hostContextMenu = true;
    handle.sendEvent("shell:overlay-state", { contextMenuOpen: true, modalOpen: false });
    await settleSandboxMessages();
    assert.equal(sandboxContext.shell.isModalOpen(), false);
    assert.equal(sandboxContext.shell.isContextMenuOpen(), true);
    assert.equal(sandboxHandleKey(sandboxEvent()), false, "sandbox shortcut auto-skips on host context menu");

    // Hidden iframe visibility skips shortcut.
    hostContextMenu = false;
    handle.sendEvent("shell:overlay-state", { contextMenuOpen: false, modalOpen: false });
    await settleSandboxMessages();
    frameDoc.visibilityState = "hidden";
    assert.equal(sandboxHandleKey(sandboxEvent()), false, "sandbox shortcut auto-skips when hidden");
    assert.equal(sandboxCount, 1);
});

test("budgetContextMenuItems and sandbox shell.openContextMenu normalize separators, flatten deep items, and fold overflow into More within 32-node cap", async (t) => {
    const rawItems = [
        { type: "separator" },
        { type: "separator" },
        ...Array.from({ length: 30 }, (_, index) => ({
            label: `Action ${index + 1}`,
            onSelect: () => index + 1,
        })),
        { type: "separator" },
        {
            children: [],
            label: "Empty Submenu",
        },
        {
            children: [
                {
                    children: [
                        {
                            children: [
                                {
                                    children: [{ label: "Depth 5 Leaf", onSelect: () => "deep" }],
                                    label: "Level 4",
                                },
                            ],
                            label: "Level 3",
                        },
                    ],
                    label: "Level 2",
                },
            ],
            label: "Level 1",
        },
        { type: "separator" },
    ];

    const budgeted = budgetContextMenuItems(rawItems, {
        maxDepth: 4,
        maxItems: 32,
        maxTopLevelItems: 12,
    });

    const countTree = (nodes, depth = 1) => {
        let total = 0;
        let maxDepth = depth;
        for (const node of nodes) {
            total += 1;
            if (Array.isArray(node.children) && node.children.length > 0) {
                const sub = countTree(node.children, depth + 1);
                total += sub.total;
                if (sub.maxDepth > maxDepth) {
                    maxDepth = sub.maxDepth;
                }
            }
        }
        return { maxDepth, total };
    };

    const stats = countTree(budgeted);
    assert.equal(stats.total <= 32, true, `total budgeted nodes must be <= 32, got ${stats.total}`);
    assert.equal(stats.maxDepth <= 4, true, `max depth must be <= 4, got ${stats.maxDepth}`);
    assert.equal(budgeted[0].type !== "separator", true, "leading separators stripped");
    assert.equal(budgeted[budgeted.length - 1].type !== "separator", true, "trailing separators stripped");
    const moreNode = budgeted.find((entry) => entry.label === "More" && Array.isArray(entry.children));
    assert.equal(Boolean(moreNode), true, "overflow items should fold into a More submenu");
    assert.equal(budgeted.length <= 12, true, "top-level items should respect maxTopLevelItems including More");

    // Verify end-to-end inside sandboxed iframe openContextMenu.
    const hostDoc = createMockDocument();
    const container = hostDoc.createElement("div");
    hostDoc.body.appendChild(container);
    let openedMenuSpec = null;
    let selectedAction = null;
    let exposedShell = null;

    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "menu-budget-ext": {
                activate(ctx) {
                    exposedShell = ctx.shell;
                },
            },
        },
        testContext: t,
    });

    const handle = mountSandboxedPluginIframe(container, {
        documentObject: hostDoc,
        fetchAssetText: harness.fetchPluginAssetText,
        globalObject: harness.globalObject,
        isInteractiveAuthorized: () => true,
        onIframeMounted: harness.onSandboxIframeMounted,
        plugin: {
            id: "menu-budget-ext",
            name: "Menu Budget Ext",
            origin: "external",
            permissions: [],
            ui: { entry: "ui/index.js" },
            version: "0.1.0",
        },
        shellApi: {
            getFocusedWindowId: () => "win-menu",
            openContextMenu: (spec) => {
                openedMenuSpec = spec;
            },
        },
        surface: "window",
        transport: {
            resolvePluginAssetUrl: (id, assetPath) => `http://127.0.0.1:3847/api/plugins/${id}/assets/${assetPath}`,
        },
        windowId: "win-menu",
    });
    t.after(() => handle.dispose());

    await waitForSandboxCondition(() => exposedShell !== null);
    hostDoc.activeElement = harness.frames[0].iframe;

    // 25 actions + 12 separators = 37 raw nodes (> 32). Stripping separators preserves all 25 actions and folds cleanly.
    const pluginItems = [];
    for (let i = 1; i <= 25; i += 1) {
        pluginItems.push({
            label: `Item ${i}`,
            onSelect: () => {
                selectedAction = `Item ${i}`;
            },
        });
        if (i % 2 === 0) {
            pluginItems.push({ type: "separator" });
        }
    }

    await exposedShell.openContextMenu({
        clientX: 40,
        clientY: 60,
        items: pluginItems,
    });

    assert.equal(openedMenuSpec !== null, true, "host openContextMenu should be invoked");
    const hostMore = openedMenuSpec.items.find((entry) => entry.label === "More" && Array.isArray(entry.children));
    assert.equal(Boolean(hostMore), true, "sandbox openContextMenu should fold excess items into More");
    const item25 = hostMore.children.find((entry) => entry.label === "Item 25");
    assert.equal(Boolean(item25), true, "Item 25 should survive inside More submenu after separator stripping");
    item25.onSelect();
    await waitForSandboxCondition(() => selectedAction === "Item 25");
    assert.equal(selectedAction, "Item 25");
});

test("unified clipboard tracks same-plugin cutKeys with strict cross-plugin isolation and automatic cancellation", async (t) => {
    // 1. Model validation bounds.
    const oversizedKeys = Array.from({ length: 257 }, (_, i) => `k-${i}`);
    const rejectedCount = createClipboardItemFromSpec(
        {
            cutKeys: oversizedKeys,
            effect: "cut",
            payload: "x",
            types: ["text/plain"],
        },
        { id: "c-1", revision: 1, sourcePluginId: "plugin-a" }
    );
    assert.equal(rejectedCount.ok, false, "cutKeys above 256 entries must be rejected");

    const oversizedKey = createClipboardItemFromSpec(
        {
            cutKeys: ["x".repeat(257)],
            effect: "cut",
            payload: "x",
            types: ["text/plain"],
        },
        { id: "c-2", revision: 2, sourcePluginId: "plugin-a" }
    );
    assert.equal(oversizedKey.ok, false, "cutKey above 256 bytes must be rejected");

    // 2. Controller cut-state lifecycle and isolation.
    const doc = createMockDocument();
    const emittedEvents = [];
    let osFingerprint = "fp-initial";
    const controller = createShellClipboardController({
        documentObject: doc,
        emit: (eventName, payload) => {
            emittedEvents.push({ eventName, payload });
        },
        getTransport: () => ({
            kind: "tauri",
            readClipboardFingerprint: async () => ({
                fingerprint: osFingerprint,
                itemCount: 1,
                kind: "text",
            }),
            writeClipboardText: async () => true,
        }),
        getVaultEpoch: () => 1,
        workspaceStore: {
            getActiveWorkspace: () => ({ focusedWindowId: "win-1" }),
            getWindow: () => null,
        },
    });
    t.after(() => controller.dispose());

    await controller.write(
        {
            cutKeys: ["/docs/a.nom", "/docs/b.nom", "/docs/a.nom"],
            effect: "cut",
            payload: "items",
            syncToOs: false,
            types: ["text/plain"],
        },
        { sourcePluginId: "plugin-a", sourceWindowId: "win-1" }
    );

    const ownCut = controller.getCutState("plugin-a");
    assert.equal(ownCut.active, true);
    assert.deepEqual([...ownCut.keys], ["/docs/a.nom", "/docs/b.nom"]);
    assert.equal(ownCut.sourceWindowId, "win-1");

    const otherCut = controller.getCutState("plugin-b");
    assert.equal(otherCut.active, false, "other plugin must never see plugin-a cut keys");
    assert.deepEqual([...otherCut.keys], []);

    const cutEventsAfterWrite = emittedEvents.filter((entry) => entry.eventName === "clipboard:cut-changed");
    assert.equal(cutEventsAfterWrite.length, 1);
    assert.equal(cutEventsAfterWrite[0].payload.sourcePluginId, "plugin-a");
    assert.equal(cutEventsAfterWrite[0].payload.active, true);

    // Overwriting with a copy resets plugin-a's cut state automatically.
    await controller.write(
        {
            effect: "copy",
            payload: "copied",
            syncToOs: false,
            types: ["text/plain"],
        },
        { sourcePluginId: "plugin-b", sourceWindowId: "win-2" }
    );
    assert.equal(controller.getCutState("plugin-a").active, false);
    const resetEvent = emittedEvents.filter((entry) => entry.eventName === "clipboard:cut-changed").at(-1);
    assert.equal(resetEvent?.payload?.sourcePluginId, "plugin-a");
    assert.equal(resetEvent?.payload?.active, false);
    assert.deepEqual([...(resetEvent?.payload?.keys ?? [])], []);

    // External OS sync also cancels active cut state automatically.
    await controller.write(
        {
            cutKeys: ["/docs/c.nom"],
            effect: "cut",
            payload: "cut-c",
            syncToOs: false,
            types: ["text/plain"],
        },
        { sourcePluginId: "plugin-a", sourceWindowId: "win-1" }
    );
    assert.equal(controller.getCutState("plugin-a").active, true);
    osFingerprint = "fp-external-os-change";
    await controller.syncFromOs();
    assert.equal(controller.getCutState("plugin-a").active, false, "external OS copy must clear active cut state");

    // 3. Multi-iframe end-to-end cut-state propagation through full ShellHost.
    const shellDoc = createMockDocumentFromIndexHtml();
    const observedCutStatesA1 = [];
    const observedCutStatesA2 = [];
    const observedCutStatesB = [];
    let ctxA1 = null;
    let ctxA2 = null;
    let ctxB = null;
    let mountCountA = 0;

    const harness = createSandboxTestHarness({
        baseGlobal: {
            navigator: { userActivation: { isActive: true } },
        },
        modulesByPluginId: {
            "cut-plugin-a": {
                activate(ctx) {
                    mountCountA += 1;
                    if (mountCountA === 1) {
                        ctxA1 = ctx;
                        ctx.shell.clipboard.onCutStateChange((state) => {
                            observedCutStatesA1.push(state);
                        });
                    } else {
                        ctxA2 = ctx;
                        ctx.shell.clipboard.onCutStateChange((state) => {
                            observedCutStatesA2.push(state);
                        });
                    }
                    ctx.shell.mountWindowSlot("cut-plugin-a:main", () => () => {});
                },
            },
            "cut-plugin-b": {
                activate(ctx) {
                    ctxB = ctx;
                    ctx.shell.clipboard.onCutStateChange((state) => {
                        observedCutStatesB.push(state);
                    });
                    ctx.shell.mountWindowSlot("cut-plugin-b:main", () => () => {});
                },
            },
        },
        testContext: t,
    });

    const host = createShellHost({
        documentObject: shellDoc,
        fetchPluginAssetText: harness.fetchPluginAssetText,
        globalObject: harness.globalObject,
        onSandboxIframeMounted: harness.onSandboxIframeMounted,
    });
    t.after(() => host.dispose());

    const transport = createSkeletonTransport({
        listPlugins: async () => [
            {
                active: true,
                approvedHostPermissions: ["clipboard:read", "clipboard:write"],
                id: "cut-plugin-a",
                name: "Cut A",
                origin: "external",
                permissions: ["clipboard:read", "clipboard:write"],
                ui: { entry: "ui/a.js" },
                uiSlots: [{ id: "main", region: "window", title: "Cut A", windowMode: "multi" }],
                version: "0.1.0",
            },
            {
                active: true,
                approvedHostPermissions: ["clipboard:read", "clipboard:write"],
                id: "cut-plugin-b",
                name: "Cut B",
                origin: "external",
                permissions: ["clipboard:read", "clipboard:write"],
                ui: { entry: "ui/b.js" },
                uiSlots: [{ id: "main", region: "window", title: "Cut B", windowMode: "multi" }],
                version: "0.1.0",
            },
        ],
    });
    await host.bootstrap(transport);

    const winA1 = host.workspaceStore.spawnWindow("cut-plugin-a:main");
    const winB = host.workspaceStore.spawnWindow("cut-plugin-b:main");
    await waitForSandboxCondition(() => ctxA1 !== null && ctxB !== null);

    host.workspaceStore.focusWindow(winA1.windowId);
    await flushMicrotasks();
    await ctxA1.shell.clipboard.write({
        cutKeys: ["file-1", "file-2"],
        effect: "cut",
        payload: "file-1",
        syncToOs: false,
        types: ["text/plain"],
    });
    await settleSandboxMessages();

    assert.equal(ctxA1.shell.clipboard.getCutState().active, true);
    assert.deepEqual([...ctxA1.shell.clipboard.getCutState().keys], ["file-1", "file-2"]);
    assert.equal(ctxB.shell.clipboard.getCutState().active, false, "plugin B must not see plugin A cut state");
    assert.equal(observedCutStatesB.length, 0, "plugin B must receive zero cut-changed events for plugin A");

    // Newly opened sibling window of plugin A receives initial cut state automatically.
    host.workspaceStore.spawnWindow("cut-plugin-a:main");
    await waitForSandboxCondition(() => ctxA2 !== null);
    assert.equal(ctxA2.shell.clipboard.getCutState().active, true, "new sibling iframe receives initialClipboardCutState");
    assert.deepEqual([...ctxA2.shell.clipboard.getCutState().keys], ["file-1", "file-2"]);

    // Consuming cut clears both sibling iframes automatically.
    await ctxA1.shell.clipboard.consumeCut();
    await settleSandboxMessages();
    assert.equal(ctxA1.shell.clipboard.getCutState().active, false);
    assert.equal(ctxA2.shell.clipboard.getCutState().active, false);
    assert.equal(observedCutStatesA2.at(-1)?.active, false);
    assert.equal(Boolean(winB), true);

    // Spoofing reserved host overlay or cut-state events via shell.emit must fail closed.
    await assert.rejects(
        () => ctxA1.shell.emit("shell:overlay-state", { modalOpen: true }),
        (error) => error?.code === "permission_denied"
    );
    await assert.rejects(
        () => ctxA1.shell.emit("clipboard:cut-changed", { active: true, keys: ["spoof"] }),
        (error) => error?.code === "permission_denied"
    );
});

test("menu budgeter guards cyclic submenu trees and header dedup ignores out-of-order RPC resolution", async () => {
    const cyclic = { label: "Loop", children: [] };
    cyclic.children.push(cyclic);
    const budgeted = budgetContextMenuItems([cyclic, { label: "Safe", onSelect: () => {} }]);
    assert.equal(budgeted.some((entry) => entry.label === "Safe"), true, "cyclic menu must not crash or drop valid siblings");

    const doc = createMockDocument();
    const root = doc.createElement("div");
    doc.body.appendChild(root);
    /** @type {Array<{ method: string, params: any, resolve: (value: boolean) => void }>} */
    const inflight = [];
    const controller = createSandboxWindowController({
        documentObject: doc,
        getDimensions: () => ({ height: 480, width: 640 }),
        initialDrawerState: null,
        mountedCleanups: [],
        rootElement: root,
        sendRpcRequest: (method, params) =>
            new Promise((resolve) => {
                inflight.push({ method, params, resolve });
            }),
        windowObject: doc.defaultView ?? globalThis,
    });
    const api = controller.windowShellApi;

    const firstPromise = api.setTitle("First");
    await flushMicrotasks();
    const secondPromise = api.setTitle("Second");
    await flushMicrotasks();
    assert.equal(inflight.length, 2);
    // Resolve second before first (out-of-order).
    inflight[1].resolve(true);
    await secondPromise;
    inflight[0].resolve(true);
    await firstPromise;
    // Calling setTitle("Second") again must remain deduplicated because "Second" was the latest sent value.
    await api.setTitle("Second");
    assert.equal(inflight.length, 2, "stale out-of-order resolution must not overwrite latest signature");
});

test("ByteBoundedLruMap and plugin asset caches enforce 8 MiB byte cap, per-plugin eviction, and global trim", async () => {
    const lru = new ByteBoundedLruMap({
        maxBytes: 100,
        maxEntries: 10,
        measureBytes: (val) => val.length,
    });
    lru.set("p1\u0000a", "a".repeat(40));
    lru.set("p1\u0000b", "b".repeat(40));
    assert.equal(lru.totalBytes, 80);
    // Touch p1\u0000a so p1\u0000b becomes LRU.
    assert.equal(lru.get("p1\u0000a")?.length, 40);
    lru.set("p2\u0000c", "c".repeat(40));
    assert.equal(lru.has("p1\u0000b"), false, "LRU entry must evict when byte cap exceeded");
    assert.equal(lru.has("p1\u0000a"), true);
    assert.equal(lru.totalBytes, 80);

    // Oversized single entry > maxBytes must not be retained.
    lru.set("p2\u0000huge", "x".repeat(120));
    assert.equal(lru.has("p2\u0000huge"), false);
    assert.equal(lru.deleteByPrefix("p1\u0000"), 1);
    assert.equal(lru.has("p1\u0000a"), false);
    assert.equal(lru.has("p2\u0000c"), true);

    // End-to-end plugin asset text & rewritten module caches enforce 8 MiB cap + evict/trim.
    const shaA = "a".repeat(64);
    const shaB = "b".repeat(64);
    const pluginA = { id: "ext-cache-a", packageSha256: shaA };
    const pluginB = { id: "ext-cache-b", packageSha256: shaB };
    const largeChunk = `export const pad = "${"z".repeat(2 * 1024 * 1024)}";`;
    let fetchCount = 0;
    const mockFetchAsset = async () => {
        fetchCount += 1;
        return largeChunk;
    };
    const transport = /** @type {any} */ ({
        resolvePluginAssetUrl: (id, rel) => `plugin://${id}/${rel}`,
    });
    const fetcherA = createPluginModuleFetcher({
        baseHref: null,
        fetchAsset: mockFetchAsset,
        plugin: pluginA,
        signal: null,
        transport,
    });
    const fetcherB = createPluginModuleFetcher({
        baseHref: null,
        fetchAsset: mockFetchAsset,
        plugin: pluginB,
        signal: null,
        transport,
    });
    const cachesA = getPluginModuleRewriteCache(pluginA, mockFetchAsset);
    const cachesB = getPluginModuleRewriteCache(pluginB, mockFetchAsset);

    // Load 5 x ~2 MiB modules (= 10 MiB > 8 MiB budget) -> byte-bounded LRU must evict oldest!
    for (let index = 0; index < 5; index += 1) {
        await loadPluginModuleGraph({
            entryPath: `ui/mod_${index}.js`,
            fetchModuleText: fetcherA,
            graphCache: cachesA.graphCache,
            rewriteCache: cachesA.rewriteCache,
            rewriteCacheKeyPrefix: cachesA.rewriteCacheKeyPrefix,
        });
    }
    assert.equal(
        /** @type {any} */ (cachesA.rewriteCache).totalBytes <= MAX_PLUGIN_REWRITTEN_MODULE_CACHE_BYTES,
        true,
        "rewritten module cache must strictly obey 8 MiB total-byte cap"
    );
    assert.equal(
        cachesA.rewriteCache.size <= 4,
        true,
        "5 x 2 MiB modules must evict oldest under 8 MiB byte budget"
    );
    assert.equal(MAX_PLUGIN_ASSET_TEXT_CACHE_BYTES, 8 * 1024 * 1024);

    // Load one small module for pluginB, then evict ONLY pluginA.
    await loadPluginModuleGraph({
        entryPath: "ui/small_b.js",
        fetchModuleText: fetcherB,
        graphCache: cachesB.graphCache,
        rewriteCache: cachesB.rewriteCache,
        rewriteCacheKeyPrefix: cachesB.rewriteCacheKeyPrefix,
    });
    const beforeEvictFetches = fetchCount;
    const evictedCount = evictPluginAssetCaches(pluginA.id);
    assert.equal(evictedCount > 0, true, "evictPluginAssetCaches(pluginA) must remove pluginA entries");

    // pluginB remains cached (zero refetch), whereas pluginA refetches.
    await loadPluginModuleGraph({
        entryPath: "ui/small_b.js",
        fetchModuleText: fetcherB,
        graphCache: cachesB.graphCache,
        rewriteCache: cachesB.rewriteCache,
        rewriteCacheKeyPrefix: cachesB.rewriteCacheKeyPrefix,
    });
    assert.equal(fetchCount, beforeEvictFetches, "evicting pluginA must preserve pluginB cache");

    // trimPluginAssetCaches clears remaining entries; disposeLazyPluginRuntime also evicts.
    assert.equal(trimPluginAssetCaches() > 0, true);
    await loadPluginModuleGraph({
        entryPath: "ui/small_b.js",
        fetchModuleText: fetcherB,
        graphCache: cachesB.graphCache,
        rewriteCache: cachesB.rewriteCache,
        rewriteCacheKeyPrefix: cachesB.rewriteCacheKeyPrefix,
    });
    assert.equal(fetchCount, beforeEvictFetches + 1, "trimPluginAssetCaches must clear cached modules");
    disposeLazyPluginRuntime(pluginB.id);
    assert.equal(cachesB.rewriteCache.size, 0, "disposeLazyPluginRuntime must evict plugin asset caches");
});

test("createSandboxThumbnailRpcHandler skips redundant Base64 decode when backend supplies validated frameCount", async (t) => {
    const plugin = {
        active: true,
        id: "ext-thumb-fast",
        origin: "external",
        permissions: ["file:read"],
    };
    const origAtob = globalThis.atob;
    let atobCalls = 0;
    globalThis.atob = (input) => {
        atobCalls += 1;
        return origAtob(input);
    };
    t.after(() => {
        globalThis.atob = origAtob;
    });

    let readBase64Calls = 0;
    const rawTransport = /** @type {any} */ ({
        kind: "tauri",
        async pluginGetVaultThumbnail(_id, relativePath) {
            if (relativePath === "validated.gif") {
                return {
                    animated: true,
                    bytesBase64: "c3RhdGlj",
                    cacheHit: true,
                    contentType: "image/png",
                    etag: '"v1"',
                    frameCount: 12,
                    height: 64,
                    providerId: "os:test",
                    sourceHeight: 64,
                    sourceWidth: 64,
                    status: "ready",
                    width: 64,
                };
            }
            if (relativePath === "too-many.gif") {
                return {
                    animated: true,
                    bytesBase64: "c3RhdGlj",
                    cacheHit: true,
                    contentType: "image/png",
                    etag: '"v2"',
                    frameCount: MAX_ANIMATED_PASSTHROUGH_FRAMES + 1,
                    height: 64,
                    providerId: "os:test",
                    sourceHeight: 64,
                    sourceWidth: 64,
                    status: "ready",
                    width: 64,
                };
            }
            return {
                animated: true,
                bytesBase64: "c3RhdGlj",
                cacheHit: false,
                contentType: "image/png",
                etag: '"v3"',
                height: 64,
                providerId: "os:test",
                sourceHeight: 64,
                sourceWidth: 64,
                status: "ready",
                width: 64,
            };
        },
        async pluginReadVaultFileBase64() {
            readBase64Calls += 1;
            return {
                bytesBase64: "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
                mimeType: "image/gif",
                sizeBytes: 42,
            };
        },
    });

    const rpcHandler = createSandboxThumbnailRpcHandler(rawTransport, plugin);
    const fastAnimated = await rpcHandler({
        preserveAnimation: true,
        size: "md",
        target: { kind: "vault", relativePath: "validated.gif" },
    });
    assert.equal(fastAnimated.contentType, "image/gif");
    assert.equal(atobCalls, 0, "validated backend frameCount must skip host Base64 decode");

    const overLimit = await rpcHandler({
        preserveAnimation: true,
        size: "md",
        target: { kind: "vault", relativePath: "too-many.gif" },
    });
    assert.equal(overLimit.contentType, "image/png");
    assert.equal(readBase64Calls, 1, "over-limit backend frameCount must skip readBase64 completely");

    // Without backend frameCount, fallback decode inspects the GIF frames.
    const unvalidated = await rpcHandler({
        preserveAnimation: true,
        size: "md",
        target: { kind: "vault", relativePath: "unknown-frames.gif" },
    });
    assert.equal(unvalidated.contentType, "image/gif");
    assert.equal(atobCalls, 1, "missing backend frameCount must still decode and inspect frame count");
});

test("renderBinaryUnsupportedView uses createToggle switch without raw checkbox and keeps change/checked compatibility", () => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    const changes = [];
    renderBinaryUnsupportedView(
        container,
        {
            alwaysOpenExternally: false,
            detectedType: "Binary data",
            extension: ".bin",
            fileName: "payload.bin",
            folderPath: "assets",
            isKnownExtension: true,
            relativePath: "assets/payload.bin",
            sizeBytes: 2048,
        },
        {
            onOpenExternally() {},
            onToggleAlwaysOpenExternally(extension, enabled, controlElement) {
                changes.push({
                    ariaChecked: controlElement?.getAttribute?.("aria-checked"),
                    checked: controlElement?.checked,
                    enabled,
                    extension,
                });
            },
        }
    );

    assert.equal(
        container.querySelector('input[type="checkbox"]') === null,
        true,
        "binary fallback card must not render a raw checkbox input"
    );
    const toggleButton = container.querySelector('[data-action="always-open-externally"]');
    assert.ok(toggleButton);
    assert.equal(toggleButton.getAttribute("role"), "switch");
    assert.equal(toggleButton.classList.contains("skit-toggle"), true);
    assert.equal(toggleButton.getAttribute("aria-checked"), "false");
    assert.equal(toggleButton.checked, false);

    // Clicking switch button toggles checked + aria-checked and triggers callback.
    toggleButton.click();
    assert.equal(toggleButton.checked, true);
    assert.equal(toggleButton.getAttribute("aria-checked"), "true");
    assert.deepEqual(changes.at(-1), {
        ariaChecked: "true",
        checked: true,
        enabled: true,
        extension: ".bin",
    });

    // Reverting via .checked setter (error rollback path) syncs aria-checked cleanly.
    toggleButton.checked = false;
    assert.equal(toggleButton.getAttribute("aria-checked"), "false");
    toggleButton.dispatchEvent({ type: "change" });
    assert.deepEqual(changes.at(-1), {
        ariaChecked: "false",
        checked: false,
        enabled: false,
        extension: ".bin",
    });
});
