// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Integration tests for App Shell plugin viewport scoping, settings navigation, and implicit slots.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { mountApp } from "../../frontend/app.js";
import { createShellApiForPlugin } from "../../frontend/shell_plugin_api.js";
import { createMockDocumentFromIndexHtml, flushMicrotasks } from "./helpers/mock_dom.mjs";
import { createSandboxTestHarness, settleSandboxMessages } from "./helpers/sandbox_bridge.mjs";
import { createSkeletonTransport } from "./helpers/shell_harness.mjs";

test("per-window drawers and headers stay strictly isolated per tiled window without global panel leakage", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const pluginModules = new Map();
    const windowShells = new Map();

    pluginModules.set("mock-plugin://plugin-a/ui/a.js", {
        activate(context) {
            const dispose = context.shell.registerWindowType({
                default: true,
                id: "plugin-a:win-a",
                mount({ container, windowId, windowShell }) {
                    windowShells.set(windowId, windowShell);
                    const node = container.ownerDocument.createElement("div");
                    node.textContent = "Window A surface";
                    container.replaceChildren(node);
                    const disposers = [
                        windowShell.registerDrawerView("left", {
                            icon: "folder",
                            id: "a-files",
                            mount(drawerContainer) {
                                const el = drawerContainer.ownerDocument.createElement("div");
                                el.textContent = "Plugin A files";
                                drawerContainer.replaceChildren(el);
                            },
                            title: "A files",
                        }),
                        windowShell.registerDrawerView("left", {
                            icon: "search",
                            id: "a-search",
                            mount(drawerContainer) {
                                const el = drawerContainer.ownerDocument.createElement("div");
                                el.textContent = "Plugin A search";
                                drawerContainer.replaceChildren(el);
                            },
                            title: "A search",
                        }),
                        windowShell.registerDrawerView("right", {
                            icon: "outline",
                            id: "a-outline",
                            mount(drawerContainer) {
                                const el = drawerContainer.ownerDocument.createElement("div");
                                el.textContent = "Plugin A outline";
                                drawerContainer.replaceChildren(el);
                            },
                            title: "A outline",
                        }),
                    ];
                    windowShell.setDrawerOpen("left", true);
                    windowShell.setHeaderBadge("Badge A", "info");
                    return () => disposers.forEach((fn) => fn());
                },
                order: 10,
                title: "Plugin A",
                windowMode: "multi",
            });
            return { dispose };
        },
    });

    pluginModules.set("mock-plugin://plugin-b/ui/b.js", {
        activate(context) {
            const dispose = context.shell.registerWindowType({
                id: "plugin-b:win-b",
                mount({ container, windowId, windowShell }) {
                    windowShells.set(windowId, windowShell);
                    const node = container.ownerDocument.createElement("div");
                    node.textContent = "Window B surface";
                    container.replaceChildren(node);
                    const d = windowShell.registerDrawerView("left", {
                        icon: "folder",
                        id: "b-filters",
                        mount(drawerContainer) {
                            const el = drawerContainer.ownerDocument.createElement("div");
                            el.textContent = "Plugin B filters";
                            drawerContainer.replaceChildren(el);
                        },
                        title: "B filters",
                    });
                    windowShell.setDrawerOpen("left", true);
                    windowShell.setHeaderBadge("Badge B", "success");
                    return d;
                },
                order: 20,
                title: "Plugin B",
                windowMode: "multi",
            });
            return { dispose };
        },
    });

    pluginModules.set("mock-plugin://plugin-c/ui/c.js", {
        activate(context) {
            const dispose = context.shell.registerWindowType({
                id: "plugin-c:win-c",
                mount({ container, windowId, windowShell }) {
                    windowShells.set(windowId, windowShell);
                    const node = container.ownerDocument.createElement("div");
                    node.textContent = "Window C minimal surface";
                    container.replaceChildren(node);
                },
                order: 30,
                title: "Plugin C",
                windowMode: "multi",
            });
            return { dispose };
        },
    });

    const transport = createSkeletonTransport({
        async listPlugins() {
            return [
                {
                    id: "plugin-a",
                    name: "Plugin A",
                    origin: "core",
                    required: true,
                    riskLevel: "medium",
                    status: "active",
                    ui: { entry: "ui/a.js", styles: null, tagName: null },
                    uiSlots: [
                        {
                            default: true,
                            id: "win-a",
                            placement: "top",
                            region: "window",
                            title: "Plugin A",
                            windowMode: "multi",
                        },
                    ],
                },
                {
                    id: "plugin-b",
                    name: "Plugin B",
                    origin: "core",
                    required: false,
                    riskLevel: "medium",
                    status: "active",
                    ui: { entry: "ui/b.js", styles: null, tagName: null },
                    uiSlots: [
                        {
                            default: false,
                            id: "win-b",
                            placement: "top",
                            region: "window",
                            title: "Plugin B",
                            windowMode: "multi",
                        },
                    ],
                },
                {
                    id: "plugin-c",
                    name: "Plugin C",
                    origin: "core",
                    required: false,
                    riskLevel: "medium",
                    status: "active",
                    ui: { entry: "ui/c.js", styles: null, tagName: null },
                    uiSlots: [
                        {
                            default: false,
                            id: "win-c",
                            placement: "top",
                            region: "window",
                            title: "Plugin C",
                            windowMode: "multi",
                        },
                    ],
                },
            ];
        },
    });

    const app = mountApp({
        documentObject: doc,
        globalObject: { addEventListener() {}, innerHeight: 860, innerWidth: 1344, removeEventListener() {} },
        importPluginModule: async (url) => pluginModules.get(url),
        transport,
    });

    try {
        await app.ready;

        // Spawn Plugin B and Plugin C side-by-side with default Plugin A.
        doc.querySelector('.tile-ribbon-btn[data-type-id="plugin-b:win-b"]').click();
        doc.querySelector('.tile-ribbon-btn[data-type-id="plugin-c:win-c"]').click();
        await flushMicrotasks();

        const winA = doc.querySelector('.tile-window[data-type-id="plugin-a:win-a"]');
        const winB = doc.querySelector('.tile-window[data-type-id="plugin-b:win-b"]');
        const winC = doc.querySelector('.tile-window[data-type-id="plugin-c:win-c"]');
        assert.ok(winA && winB && winC);

        // Plugin A owns both Left (2 tabs) and Right drawers; Plugin B owns Left only; Plugin C owns zero drawers.
        assert.equal(winA.querySelector(".tile-window-left-toggle").hidden, false);
        assert.equal(winA.querySelector(".tile-window-right-toggle").hidden, false);
        assert.ok(winA.querySelector(".tile-drawer-left").textContent.includes("Plugin A files"));
        assert.equal(winA.querySelector(".tile-drawer-left").textContent.includes("Plugin B filters"), false);
        assert.equal(winA.querySelector(".tile-window-header-badge").textContent, "Badge A");

        assert.equal(winB.querySelector(".tile-window-left-toggle").hidden, false);
        assert.equal(winB.querySelector(".tile-window-right-toggle").hidden, true);
        assert.ok(winB.querySelector(".tile-drawer-left").textContent.includes("Plugin B filters"));
        assert.equal(winB.querySelector(".tile-window-header-badge").textContent, "Badge B");

        assert.equal(winC.querySelector(".tile-window-left-toggle").hidden, true);
        assert.equal(winC.querySelector(".tile-window-right-toggle").hidden, true);
        assert.equal(winC.querySelector(".tile-window-bottom-toggle").hidden, true);

        // Switching Plugin A's Left drawer tab to a-search updates only Window A.
        winA.querySelector('.tile-drawer-tab[data-drawer-view-id="a-search"]').click();
        assert.ok(winA.querySelector(".tile-drawer-left").textContent.includes("Plugin A search"));
        assert.ok(winB.querySelector(".tile-drawer-left").textContent.includes("Plugin B filters"));
    } finally {
        app.dispose();
    }
});

test("Core plugin settings merge alphabetically into Settings while non-Core plugins appear under Plugin options", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const pluginConfigWrites = [];
    let activateCount = 0;
    let disposeCoreSettings = null;
    let pushCoreEvent = null;
    let customOptionsActive = true;

    const pluginModules = new Map([
        [
            "mock-plugin://core-backups/ui/backups.js",
            {
                activate(context) {
                    disposeCoreSettings = context.shell.registerSettingsSection({
                        id: "core-backups",
                        mount(container) {
                            const note = container.ownerDocument.createElement("p");
                            note.textContent = "Core backup options";
                            container.replaceChildren(note);
                        },
                        order: 99,
                        paneElementId: "settings-pane-core-backups",
                        tabElementId: "settings-tab-core-backups",
                        title: "Backups",
                    });
                    return {
                        dispose() {
                            disposeCoreSettings?.();
                        },
                    };
                },
            },
        ],
    ]);

    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "custom-options": {
                activate(context) {
                    const disposeCustomSettings = context.shell.registerSettingsSection({
                        id: "custom-options",
                        mount(container) {
                            const row = container.ownerDocument.createElement("div");
                            row.className = "settings-row";
                            const button = container.ownerDocument.createElement("button");
                            button.id = "custom-option-save";
                            button.type = "button";
                            button.textContent = "Save custom option";
                            button.addEventListener("click", () => {
                                void context.config.setOption("density", "compact");
                            });
                            row.appendChild(button);
                            container.replaceChildren(row);
                        },
                        onActivate() {
                            activateCount += 1;
                        },
                        order: 20,
                        title: "Custom options",
                    });
                    return {
                        dispose() {
                            disposeCustomSettings?.();
                        },
                    };
                },
            },
        },
    });

    const transport = createSkeletonTransport({
        async listPlugins() {
            return [
                {
                    active: true,
                    enabled: true,
                    id: "core-backups",
                    name: "Core backups",
                    origin: "core",
                    permissions: ["config:read"],
                    required: false,
                    riskLevel: "medium",
                    status: "active",
                    ui: { entry: "ui/backups.js", styles: null, tagName: null },
                    uiSlots: [{ id: "backups", order: 99, region: "settings", title: "Backups" }],
                },
                {
                    active: customOptionsActive,
                    enabled: customOptionsActive,
                    id: "custom-options",
                    name: "Custom options plugin",
                    origin: "external",
                    permissions: ["config:read", "config:write"],
                    required: false,
                    riskLevel: "medium",
                    status: customOptionsActive ? "active" : "disabled",
                    ui: { entry: "ui/options.js", styles: null, tagName: null },
                    uiSlots: [{ id: "custom-options", order: 20, region: "settings", title: "Custom options" }],
                },
            ];
        },
        async pluginSetConfigOption(pluginId, key, value) {
            pluginConfigWrites.push({ key, pluginId, value });
            return { [key]: value };
        },
        subscribeEvents(handler) {
            pushCoreEvent = handler;
            return () => {
                pushCoreEvent = null;
            };
        },
    });

    const app = mountApp({
        documentObject: doc,
        fetchPluginAssetText: harness.fetchPluginAssetText,
        globalObject: harness.globalObject,
        importPluginModule: async (url) => pluginModules.get(url),
        onSandboxIframeMounted: harness.onSandboxIframeMounted,
        transport,
    });

    try {
        await app.ready;
        await settleSandboxMessages(25);

        // Core plugin settings merge alphabetically into normal Settings, not Plugin options.
        const coreNavList = doc.getElementById("settings-core-nav-list");
        const pluginNavList = doc.getElementById("settings-plugin-nav-list");
        assert.deepEqual(
            coreNavList.childNodes.map((node) => node.textContent),
            ["Appearance", "Backups", "File handling", "Local server", "Plugins"]
        );
        assert.equal(doc.getElementById("settings-plugin-nav-section").hidden, false);
        assert.deepEqual(
            pluginNavList.childNodes.map((node) => node.textContent),
            ["Custom options"]
        );

        // Selecting the Core plugin tab opens its pane cleanly.
        doc.getElementById("ribbon-settings-button").dispatchEvent({ type: "click" });
        doc.getElementById("settings-tab-core-backups").dispatchEvent({ type: "click" });
        assert.equal(doc.getElementById("settings-active-title").textContent, "Backups");
        assert.equal(doc.getElementById("settings-pane-core-backups").hidden, false);

        // Open Settings -> Plugins and use the external plugin card Options shortcut.
        doc.getElementById("settings-tab-plugins").dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const externalCard = doc
            .getElementById("plugins-list-container")
            .querySelector('[data-plugin-id="custom-options"]');
        const optionsButton = externalCard.querySelector('[data-action="open-plugin-options"]');
        assert.ok(optionsButton, "plugin card with registered settings section must render Options button");
        optionsButton.dispatchEvent({ type: "click" });
        await settleSandboxMessages(20);

        assert.equal(doc.getElementById("settings-active-title").textContent, "Custom options");
        assert.equal(
            doc.getElementById("settings-pane-custom-options"),
            null,
            "external plugins must not claim custom global DOM IDs"
        );
        const externalPane = doc
            .getElementById("settings-plugin-panes")
            .querySelector('[data-plugin-id="custom-options"]');
        assert.ok(externalPane);
        assert.equal(externalPane.hidden, false);
        assert.ok(externalPane.querySelector('iframe[sandbox="allow-scripts"]'));
        assert.equal(activateCount, 1);

        const iframeDoc = harness.frames[0].frameDocument;
        iframeDoc.getElementById("custom-option-save").dispatchEvent({ type: "click" });
        await settleSandboxMessages(25);
        assert.deepEqual(pluginConfigWrites, [
            { key: "density", pluginId: "custom-options", value: "compact" },
        ]);

        // Unloading the only non-Core plugin hides Plugin options even though Core Backups stays active.
        customOptionsActive = false;
        pushCoreEvent?.({
            event: { type: "plugins_changed" },
            seq: 2,
            source: "api",
            vaultEpoch: 1,
        });
        await settleSandboxMessages(25);
        assert.equal(
            doc
                .getElementById("settings-plugin-nav-list")
                .querySelector('[data-settings-tab="custom-options"]'),
            null
        );
        assert.equal(doc.getElementById("settings-plugin-nav-section").hidden, true);
        assert.equal(doc.getElementById("settings-active-title").textContent, "Appearance");
        assert.equal(doc.getElementById("settings-pane-appearance").hidden, false);
        assert.deepEqual(
            coreNavList.childNodes.map((node) => node.textContent),
            ["Appearance", "Backups", "File handling", "Local server", "Plugins"]
        );

        // Disposing Core Backups restores the built-in Settings tabs cleanly.
        disposeCoreSettings();
        assert.deepEqual(
            coreNavList.childNodes.map((node) => node.textContent),
            ["Appearance", "File handling", "Local server", "Plugins"]
        );
    } finally {
        app.dispose();
        await settleSandboxMessages(20);
    }
});

test("plugins add and remove per-window drawers and header chrome dynamically without explicit uiSlots", async () => {
    const doc = createMockDocumentFromIndexHtml();
    let activeWindowShell = null;
    let disposeDynamicLeft = null;

    const pluginModules = new Map([
        [
            "mock-plugin://implicit-plugin/ui/implicit.js",
            {
                activate(context) {
                    const disposeWindow = context.shell.registerWindowType({
                        default: true,
                        id: "implicit-plugin:stage",
                        mount({ container, windowShell }) {
                            activeWindowShell = windowShell;
                            const node = container.ownerDocument.createElement("div");
                            node.textContent = "Implicit plugin stage";
                            container.replaceChildren(node);
                        },
                        title: "Implicit tool",
                        windowMode: "multi",
                    });
                    return {
                        dispose() {
                            disposeDynamicLeft?.();
                            disposeWindow();
                        },
                    };
                },
            },
        ],
    ]);

    const transport = createSkeletonTransport({
        async listPlugins() {
            return [
                {
                    fileHandlers: [],
                    id: "implicit-plugin",
                    name: "Implicit plugin",
                    origin: "core",
                    required: false,
                    riskLevel: "medium",
                    status: "active",
                    ui: { entry: "ui/implicit.js", styles: null, tagName: null },
                    uiSlots: [],
                },
            ];
        },
    });

    const app = mountApp({
        documentObject: doc,
        globalObject: { addEventListener() {}, innerHeight: 860, innerWidth: 1344, removeEventListener() {} },
        importPluginModule: async (url) => pluginModules.get(url),
        transport,
    });

    try {
        await app.ready;
        const winEl = doc.querySelector('.tile-window[data-type-id="implicit-plugin:stage"]');
        assert.ok(winEl);
        const leftToggle = winEl.querySelector(".tile-window-left-toggle");
        const rightToggle = winEl.querySelector(".tile-window-right-toggle");

        // Plugin activated with uiSlots: [] and starts with zero drawers.
        assert.ok(winEl.textContent.includes("Implicit plugin stage"));
        assert.equal(leftToggle.hidden, true);
        assert.equal(rightToggle.hidden, true);

        // Adding a drawer dynamically reveals its toggle and mounts content when opened.
        disposeDynamicLeft = activeWindowShell.registerDrawerView("left", {
            icon: "folder",
            id: "dynamic-left",
            mount(container) {
                const div = container.ownerDocument.createElement("div");
                div.textContent = "Dynamic left content";
                container.replaceChildren(div);
            },
            title: "Dynamic left",
        });
        assert.equal(leftToggle.hidden, false);
        activeWindowShell.setDrawerOpen("left", true);
        assert.ok(winEl.querySelector(".tile-drawer-left").textContent.includes("Dynamic left content"));
        assert.equal(rightToggle.hidden, true);

        // Removing the dynamic left drawer hides its toggle again without mutating config.nom.
        disposeDynamicLeft();
        disposeDynamicLeft = null;
        assert.equal(leftToggle.hidden, true);
        assert.equal(winEl.querySelector(".tile-drawer-left").hidden, true);
        assert.equal(transport.configWrites.length, 0);
    } finally {
        app.dispose();
    }
});

test("external plugin shell API enforces focus on openSettings(tabId), focus+file:read on openEntity, Core-only nomViews overrides, and alive+epoch isCurrentEpoch", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const openedSettingsTabs = [];
    const openedEntities = [];
    let focusedPluginId = "other-plugin";
    let activeSettingsPluginId = null;

    const extBlockPlugin = {
        active: true,
        blockHandlers: [
            { appliesTo: ["*"], directive: "ext_card", priority: 100, tagName: "ext-card-view" },
        ],
        enabled: true,
        id: "ext-card-plugin",
        name: "Ext card",
        origin: "external",
        permissions: ["file:read"],
        ui: { entry: "ui/card.js", styles: null, tagName: null },
        uiSlots: [],
    };
    const extCallerNoRead = {
        active: true,
        enabled: true,
        id: "ext-no-read",
        name: "Ext no read",
        origin: "external",
        permissions: [],
        ui: { entry: "ui/caller.js", styles: null, tagName: null },
        uiSlots: [],
    };
    const extCallerWithRead = {
        active: true,
        enabled: true,
        id: "ext-with-read",
        name: "Ext with read",
        origin: "external",
        permissions: ["file:read"],
        ui: { entry: "ui/caller-read.js", styles: null, tagName: null },
        uiSlots: [],
    };

    const state = {
        activeVaultEpoch: 3,
        disposed: false,
        pluginDescriptors: new Map([
            [extBlockPlugin.id, extBlockPlugin],
            [extCallerNoRead.id, extCallerNoRead],
            [extCallerWithRead.id, extCallerWithRead],
        ]),
        theme: "dark",
        transport: {
            kind: "http",
            resolvePluginAssetUrl: (pluginId, assetPath) => `mock-plugin://${pluginId}/${assetPath}`,
        },
        vaultSnapshot: { vaultPath: "/tmp/demo" },
    };

    let hostFetchCalled = 0;
    let hostIframeMountedCalled = 0;
    let hostShellEventCalled = 0;
    let callerFetchCalled = 0;
    let callerIframeMountedCalled = 0;
    let callerShellEventCalled = 0;

    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-card-plugin": {
                activate(ctx) {
                    ctx.log.info("mounted");
                    return { dispose() {} };
                },
            },
        },
    });

    const baseContext = {
        closeWindowById: async () => false,
        contextMenu: { containsNode: () => false, isOpen: () => false, open() {} },
        copyText: async () => false,
        documentObject: doc,
        emit() {},
        fetchPluginAssetText: async (url) => {
            hostFetchCalled += 1;
            return harness.fetchPluginAssetText(url);
        },
        focusWindowById: () => false,
        getFocusedPluginId: () => focusedPluginId,
        globalObject: harness.globalObject,
        importPluginModule: async () => ({}),
        isModalOpen: () => false,
        isPluginSettingsTabActive: (pluginId) => activeSettingsPluginId === pluginId,
        notify() {},
        on(topic, handler) {
            hostShellEventCalled += 1;
            return () => {
                void topic;
                void handler;
            };
        },
        onSandboxIframeMounted(info) {
            hostIframeMountedCalled += 1;
            harness.onSandboxIframeMounted(info);
        },
        openEntity(entityId, blockId, openOptions) {
            openedEntities.push({ blockId, entityId, openOptions });
            return true;
        },
        openVaultPath: async () => null,
        overlayController: null,
        reconcileShellView() {},
        renderRibbon() {},
        renderTopBar() {},
        setTheme() {},
        settingsController: {
            closeSettings() {},
            openSettings(tabId) {
                openedSettingsTabs.push(tabId);
            },
            registerPluginSection() {
                return () => {};
            },
        },
        spawnWindowByType: () => null,
        state,
        toggleTheme() {},
        triggerRebuildIndex: async () => null,
        vaultController: { openQuickSwitcher() {} },
        workspaceStore: {
            getActiveWorkspace: () => ({ focusedWindowId: null }),
            getAllWindows: () => [],
            getWindow: () => null,
            getWindowType: () => null,
        },
    };

    const disposersNoRead = new Set();
    const apiNoRead = createShellApiForPlugin(baseContext, extCallerNoRead, disposersNoRead, null);
    apiNoRead.registerSettingsSection({ id: "ext-no-read-tab", mount() {}, title: "Own" });

    // 1. Unfocused external plugin calling openSettings(ownTab) must be blocked.
    focusedPluginId = "other-plugin";
    apiNoRead.openSettings("ext-no-read-tab");
    assert.deepEqual(
        openedSettingsTabs,
        [],
        "unfocused external plugin must not openSettings even for its own section tabId"
    );

    // Focused external plugin can open its own tab, but not foreign tabs.
    focusedPluginId = "ext-no-read";
    apiNoRead.openSettings("plugins");
    assert.deepEqual(openedSettingsTabs, []);
    apiNoRead.openSettings("ext-no-read-tab");
    assert.deepEqual(openedSettingsTabs, ["ext-no-read-tab"]);

    // 2. openEntity requires both interactive focus AND file:read for external plugins.
    assert.equal(
        apiNoRead.openEntity("4wElC0mE1a"),
        false,
        "external plugin without file:read must be denied openEntity even when focused"
    );
    const disposersWithRead = new Set();
    const abortWithRead = new AbortController();
    const apiWithRead = createShellApiForPlugin(
        baseContext,
        extCallerWithRead,
        disposersWithRead,
        abortWithRead.signal
    );
    focusedPluginId = "other-plugin";
    assert.equal(
        apiWithRead.openEntity("4wElC0mE1a"),
        false,
        "unfocused external plugin with file:read must be denied openEntity"
    );
    focusedPluginId = "ext-with-read";
    assert.equal(apiWithRead.openEntity("4wElC0mE1a", "bLk1"), true);
    assert.deepEqual(openedEntities, [{ blockId: "bLk1", entityId: "4wElC0mE1a", openOptions: {} }]);

    // 3. External nomViews.mountBlockView must ignore caller fetchAssetText / onIframeMounted / onShellEvent overrides.
    const hostContainer = doc.createElement("div");
    doc.body.appendChild(hostContainer);
    const mounted = await apiWithRead.nomViews.mountBlockView(
        hostContainer,
        "document",
        "ext_card",
        { theme: "dark", vaultEpoch: 3 },
        {
            fetchAssetText: async () => {
                callerFetchCalled += 1;
                return "export function activate() {}";
            },
            onIframeMounted() {
                callerIframeMountedCalled += 1;
            },
            onShellEvent() {
                callerShellEventCalled += 1;
                return () => {};
            },
        }
    );
    assert.ok(mounted, "focused external plugin may mount external block view");
    await settleSandboxMessages(25);
    assert.equal(callerFetchCalled, 0, "external caller fetchAssetText override must be ignored");
    assert.equal(callerIframeMountedCalled, 0, "external caller onIframeMounted override must be ignored");
    assert.equal(callerShellEventCalled, 0, "external caller onShellEvent override must be ignored");
    assert.ok(hostFetchCalled >= 1 && hostIframeMountedCalled >= 1 && hostShellEventCalled >= 1);

    // 4. Mounted view's isCurrentEpoch must stay valid when another tiled window is focused,
    //    and reject only when vaultEpoch changes or caller plugin unloads.
    focusedPluginId = "another-tiled-window";
    const fileHostContainer = doc.createElement("div");
    doc.body.appendChild(fileHostContainer);
    const filePlugin = {
        active: true,
        enabled: true,
        fileHandlers: [{ extensions: [".bin"], mimeTypes: [], mode: "view", priority: 100 }],
        id: "ext-file-viewer",
        name: "Ext file viewer",
        origin: "external",
        permissions: ["file:read"],
        ui: { entry: "ui/file.js", styles: null, tagName: "ext-file-view" },
        uiSlots: [],
    };
    state.pluginDescriptors.set(filePlugin.id, filePlugin);
    let fileRpcResult = null;
    const fileHarness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-file-viewer": {
                activate(ctx) {
                    return {
                        async dispose() {},
                        ping: () => ctx.transport.getRuntimeStatus(),
                    };
                },
            },
        },
    });
    let statusCalls = 0;
    state.transport.getRuntimeStatus = async () => {
        statusCalls += 1;
        return { health: "ready", vaultEpoch: state.activeVaultEpoch };
    };
    const fileApiContext = {
        ...baseContext,
        fetchPluginAssetText: fileHarness.fetchPluginAssetText,
        globalObject: fileHarness.globalObject,
        onSandboxIframeMounted: fileHarness.onSandboxIframeMounted,
    };
    const fileCallerAbort = new AbortController();
    const fileCallerApi = createShellApiForPlugin(
        fileApiContext,
        extCallerWithRead,
        new Set(),
        fileCallerAbort.signal
    );
    focusedPluginId = "ext-with-read";
    const fileMount = await fileCallerApi.fileViews.mountPluginHostView(
        fileHostContainer,
        {
            fileName: "sample.bin",
            handler: filePlugin.fileHandlers[0],
            kind: "plugin_handled",
            pluginId: filePlugin.id,
            relativePath: "sample.bin",
            sizeBytes: 12,
        },
        {}
    );
    await settleSandboxMessages(25);
    // Shift focus to another tiled window while vaultEpoch stays 3: RPC must still succeed!
    focusedPluginId = "different-window-plugin";
    const frameWindow = fileHarness.frames[0].frameWindow;
    assert.ok(frameWindow, "sandboxed file viewer iframe must mount");
    // Send a bridge RPC from the sandboxed viewer while unfocused: verify via nomViews as well.
    let rpcErrorCode = null;
    const pingPortHarness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-card-plugin": {
                registerNomComponents(winObj) {
                    winObj.customElements?.define?.(
                        "ext-card-view",
                        class {
                            async setPluginContext(ctx) {
                                try {
                                    fileRpcResult = await ctx.log.info("still_valid_when_unfocused");
                                } catch (error) {
                                    rpcErrorCode = error?.code ?? error?.message ?? "err";
                                }
                            }
                        }
                    );
                },
            },
        },
    });
    state.transport.pluginLogEvent = async () => ({ recorded: true });
    const nomContextUnfocused = {
        ...baseContext,
        fetchPluginAssetText: async (url) => {
            // Focus moves away while asset fetch is in flight!
            focusedPluginId = "other-tiled-window";
            return pingPortHarness.fetchPluginAssetText(url);
        },
        globalObject: pingPortHarness.globalObject,
        onSandboxIframeMounted: pingPortHarness.onSandboxIframeMounted,
    };
    const nomCallerApi = createShellApiForPlugin(
        nomContextUnfocused,
        extCallerWithRead,
        new Set(),
        new AbortController().signal
    );
    focusedPluginId = "ext-with-read";
    const unfocusedNomContainer = doc.createElement("div");
    doc.body.appendChild(unfocusedNomContainer);
    let unfocusedNomHandle = null;
    try {
        unfocusedNomHandle = await nomCallerApi.nomViews.mountBlockView(
            unfocusedNomContainer,
            "document",
            "ext_card",
            { theme: "dark", vaultEpoch: 3 },
            {}
        );
        await settleSandboxMessages(35);
        assert.equal(
            rpcErrorCode,
            null,
            `mounted view RPC must not fail with stale_vault_epoch when another tiled window is focused, got: ${rpcErrorCode}`
        );
        assert.deepEqual(fileRpcResult, { recorded: true });
        assert.equal(statusCalls, 0);
    } finally {
        unfocusedNomHandle?.dispose();
        fileMount.dispose();
        mounted.dispose();
        abortWithRead.abort();
        fileCallerAbort.abort();
    }
});
