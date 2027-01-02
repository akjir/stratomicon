// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Integration tests for App Shell plugin viewport scoping, settings navigation, and implicit slots.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { mountApp } from "../../frontend/app.js";
import { sortPluginsForLoad } from "../../frontend/shell/dom.js";
import { createShellApiForPlugin } from "../../frontend/shell/plugin_api.js";
import {
    createRibbonActionRegistrar,
    createTopBarStatusItemRegistrar,
    createWindowTypeRegistrar,
} from "../../frontend/shell/plugin_registrars.js";
import { renderPluginsOverview } from "../../frontend/views/plugins.js";
import { createMockDocumentFromIndexHtml, flushMicrotasks } from "./helpers/mock_dom.mjs";
import { createSandboxTestHarness, settleSandboxMessages } from "./helpers/sandbox_bridge.mjs";
import { createSkeletonTransport } from "./helpers/shell_harness.mjs";

test("per-window drawers and headers stay strictly isolated per tiled window without global panel leakage", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const pluginModules = new Map();
    const windowShells = new Map();

    pluginModules.set("mock-plugin://plugin-a/ui/a.js", {
        activate(context) {
            const dispose = context.shell.mountWindowSlot("win-a", ({ container, windowId, windowShell }) => {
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
            });
            return { dispose };
        },
    });

    pluginModules.set("mock-plugin://plugin-b/ui/b.js", {
        activate(context) {
            const dispose = context.shell.mountWindowSlot("win-b", ({ container, windowId, windowShell }) => {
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
            });
            return { dispose };
        },
    });

    pluginModules.set("mock-plugin://plugin-c/ui/c.js", {
        activate(context) {
            const dispose = context.shell.mountWindowSlot("win-c", ({ container, windowId, windowShell }) => {
                windowShells.set(windowId, windowShell);
                const node = container.ownerDocument.createElement("div");
                node.textContent = "Window C minimal surface";
                container.replaceChildren(node);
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
                                void context.settings.set("viewMode", "grid", { bucket: "device" });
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
                    permissions: ["settings:read"],
                    required: false,
                    riskLevel: "medium",
                    status: "active",
                    ui: { entry: "ui/backups.js", styles: null, tagName: null },
                    uiSlots: [{ id: "core-backups", order: 99, region: "settings", title: "Backups" }],
                },
                {
                    active: customOptionsActive,
                    enabled: customOptionsActive,
                    id: "custom-options",
                    name: "Custom options plugin",
                    origin: "external",
                    permissions: ["settings:read", "settings:write"],
                    required: false,
                    riskLevel: "medium",
                    status: customOptionsActive ? "active" : "disabled",
                    ui: { entry: "ui/options.js", styles: null, tagName: null },
                    uiSlots: [{ id: "custom-options", order: 20, region: "settings", title: "Custom options" }],
                },
            ];
        },
        async pluginSettingsSet(request) {
            const { bucket, key, pluginId, scope, value } = request;
            pluginConfigWrites.push({ key, pluginId, value });
            return {
                bucket,
                bucketEntries: { [key]: value },
                effectiveEntries: { [key]: value },
                scope,
            };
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

        // Core plugin settings appear under the dedicated Core plugins nav section, separate from Plugin options.
        const coreNavList = doc.getElementById("settings-core-nav-list");
        const corePluginsNavList = doc.getElementById("settings-core-plugins-nav-list");
        const pluginNavList = doc.getElementById("settings-plugin-nav-list");
        assert.deepEqual(
            coreNavList.childNodes.map((node) => node.textContent),
            [
                "Appearance",
                "Vault & storage",
                "Files & links",
                "Context menu",
                "Actions",
                "Local server",
                "Plugins",
            ]
        );
        assert.equal(doc.getElementById("settings-core-plugins-nav-section").hidden, false);
        assert.deepEqual(
            corePluginsNavList.childNodes.map((node) => node.textContent),
            ["Backups"]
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
            { key: "viewMode", pluginId: "custom-options", value: "grid" },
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
            [
                "Appearance",
                "Vault & storage",
                "Files & links",
                "Context menu",
                "Actions",
                "Local server",
                "Plugins",
            ]
        );
        assert.deepEqual(
            corePluginsNavList.childNodes.map((node) => node.textContent),
            ["Backups"]
        );

        // Disposing Core Backups hides the Core plugins section while preserving built-in tabs cleanly.
        disposeCoreSettings();
        assert.equal(doc.getElementById("settings-core-plugins-nav-section").hidden, true);
        assert.deepEqual(
            coreNavList.childNodes.map((node) => node.textContent),
            [
                "Appearance",
                "Vault & storage",
                "Files & links",
                "Context menu",
                "Actions",
                "Local server",
                "Plugins",
            ]
        );
    } finally {
        app.dispose();
        await settleSandboxMessages(20);
    }
});

test("plugins add and remove per-window drawers and header chrome dynamically on manifest window slots", async () => {
    const doc = createMockDocumentFromIndexHtml();
    let activeWindowShell = null;
    let disposeDynamicLeft = null;

    const pluginModules = new Map([
        [
            "mock-plugin://implicit-plugin/ui/implicit.js",
            {
                activate(context) {
                    const disposeWindow = context.shell.mountWindowSlot("stage", ({ container, windowShell }) => {
                        activeWindowShell = windowShell;
                        const node = container.ownerDocument.createElement("div");
                        node.textContent = "Implicit plugin stage";
                        container.replaceChildren(node);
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
                    uiSlots: [
                        {
                            default: true,
                            id: "stage",
                            placement: "top",
                            region: "window",
                            title: "Implicit tool",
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

test("shell_plugin_api enforces modal focus gating, external spawn limits, alive/permission guards, frozen snapshots, and contextMenu ownership", async () => {
    const doc = createMockDocumentFromIndexHtml();
    let focusedPluginId = "ext-alpha";
    let modalOpen = false;
    let activeSettingsPluginId = null;
    let settingsClosedCount = 0;
    const contextMenuOpenCalls = [];
    const notifiedCalls = [];
    const focusedWindowCalls = [];
    const spawnedWindowCalls = [];
    const fileHandlerEvents = [];
    const setFileHandlersCalls = [];

    const openWindows = [
        { dirty: false, icon: "plug", pluginId: "ext-alpha", title: "Own 1", typeId: "ext-alpha:win", windowId: "win-own-1", workspaceId: 1 },
        { dirty: false, icon: "plug", pluginId: "other-plugin", title: "Foreign", typeId: "other-plugin:win", windowId: "win-foreign-1", workspaceId: 1 },
    ];
    const windowTypes = new Map([
        ["ext-alpha:win", { pluginId: "ext-alpha", singleton: false, typeId: "ext-alpha:win" }],
    ]);

    const extPluginWithRead = {
        active: true,
        blockHandlers: [{ appliesTo: ["document"], directive: "alpha_blk", priority: 100, tagName: "alpha-blk-el" }],
        enabled: true,
        fileHandlers: [{ extensions: [".alp"], mimeTypes: ["application/alpha"], mode: "view", priority: 100 }],
        id: "ext-alpha",
        name: "Ext alpha",
        origin: "external",
        permissions: ["file:read"],
        ui: { entry: "ui/alpha.js", styles: null, tagName: "alpha-file-el" },
        uiSlots: [],
    };
    const extPluginNoRead = {
        ...extPluginWithRead,
        id: "ext-noread",
        permissions: [],
    };
    const corePlugin = {
        active: true,
        enabled: true,
        id: "core-host",
        name: "Core host",
        origin: "core",
        permissions: ["file:read", "file:write"],
        ui: { entry: "ui/core.js", styles: null, tagName: null },
        uiSlots: [],
    };

    let resolveSetFileHandler;
    const state = {
        activeVaultEpoch: 5,
        disposed: false,
        pluginDescriptors: new Map([
            [extPluginWithRead.id, extPluginWithRead],
            [extPluginNoRead.id, extPluginNoRead],
            [corePlugin.id, corePlugin],
        ]),
        theme: "dark",
        transport: {
            kind: "tauri",
            resolvePluginAssetUrl: (id, path) => `mock-plugin://${id}/${path}`,
            setFileHandler: () =>
                new Promise((resolve) => {
                    resolveSetFileHandler = resolve;
                }),
        },
        vaultSnapshot: { vaultPath: "/tmp/vault-a" },
    };

    const baseContext = {
        closeWindowById: async () => true,
        contextMenu: {
            containsNode: () => false,
            isOpen: () => false,
            open: (x, y, items, ownerId) => contextMenuOpenCalls.push({ items, ownerId, x, y }),
        },
        copyText: async () => true,
        documentObject: doc,
        emit: (topic, payload) => {
            if (topic === "file-handlers:changed") {
                fileHandlerEvents.push(payload);
            }
        },
        focusWindowById: (windowId) => {
            focusedWindowCalls.push(windowId);
            return true;
        },
        getFocusedPluginId: () => focusedPluginId,
        globalObject: { addEventListener() {}, removeEventListener() {} },
        importPluginModule: async () => ({}),
        isModalOpen: () => modalOpen,
        isPluginSettingsTabActive: (pluginId) => activeSettingsPluginId === pluginId,
        notify: (message, tone, undoHandler) => notifiedCalls.push({ message, tone, undoHandler }),
        on: () => () => {},
        openEntity: () => true,
        openVaultPath: async () => null,
        overlayController: null,
        reconcileShellView() {},
        renderRibbon() {},
        renderTopBar() {},
        setTheme() {},
        settingsController: {
            closeSettings: () => {
                settingsClosedCount += 1;
            },
            openSettings() {},
            registerPluginSection: () => () => {},
            setFileHandlers: (handlers) => setFileHandlersCalls.push(handlers),
        },
        spawnWindowByType: (typeId, options) => {
            spawnedWindowCalls.push({ options, typeId });
            const created = {
                dirty: false,
                icon: "plug",
                pluginId: "ext-alpha",
                title: options?.title ?? "Spawned",
                typeId,
                windowId: `win-spawned-${spawnedWindowCalls.length}`,
                workspaceId: 1,
            };
            openWindows.push(created);
            return created;
        },
        state,
        toggleTheme() {},
        triggerRebuildIndex: async () => null,
        vaultController: { openQuickSwitcher() {} },
        workspaceStore: {
            getActiveWorkspace: () => ({ focusedWindowId: "win-own-1" }),
            getAllWindows: () => [...openWindows],
            getWindow: (id) => openWindows.find((entry) => entry.windowId === id) ?? null,
            getWindowType: (typeId) => windowTypes.get(typeId) ?? null,
        },
    };

    const extDisposers = new Set();
    const extAbort = new AbortController();
    const extApi = createShellApiForPlugin(baseContext, extPluginWithRead, extDisposers, extAbort.signal);
    const noReadApi = createShellApiForPlugin(baseContext, extPluginNoRead, new Set(), null);
    const coreDisposers = new Set();
    const coreApi = createShellApiForPlugin(baseContext, corePlugin, coreDisposers, null);

    // 1. When modal is open, focused plugin behind modal is NOT authorized; only active settings tab is.
    modalOpen = true;
    focusedPluginId = "ext-alpha";
    activeSettingsPluginId = null;
    extApi.notify("blocked behind modal");
    assert.equal(notifiedCalls.length, 0, "non-Core plugin focused behind open modal must be blocked");
    assert.equal(extApi.focusWindow("win-own-1"), false, "non-Core focusWindow must require interactive auth");
    assert.equal(extApi.spawnWindow("ext-alpha:win"), null, "non-Core spawnWindow must require interactive auth");

    // Non-Core closeSettings is strictly restricted to isPluginSettingsTabActive(pluginId).
    modalOpen = false;
    extApi.closeSettings();
    assert.equal(settingsClosedCount, 0, "non-Core closeSettings must be blocked when settings tab is not active");
    modalOpen = true;
    activeSettingsPluginId = "ext-alpha";
    extApi.closeSettings();
    assert.equal(settingsClosedCount, 1, "non-Core closeSettings must succeed when its settings tab is active");

    // 2. showContextMenu passes pluginId as 4th argument.
    modalOpen = false;
    activeSettingsPluginId = null;
    extApi.showContextMenu(10, 20, [{ label: "Act" }]);
    assert.equal(contextMenuOpenCalls.length, 1);
    assert.equal(contextMenuOpenCalls[0].ownerId, "ext-alpha");

    // 3. External spawnWindow strips workspaceId, ignores foreign targetWindowId, allows own targetWindowId, caps at 8.
    const spawnedId = extApi.spawnWindow("ext-alpha:win", {
        targetWindowId: "win-foreign-1",
        workspaceId: 4,
    });
    assert.ok(spawnedId);
    assert.equal(spawnedWindowCalls[0].options.targetWindowId, undefined, "foreign targetWindowId must be ignored");
    assert.equal(spawnedWindowCalls[0].options.workspaceId, undefined, "external workspaceId override must be disallowed");

    extApi.spawnWindow("ext-alpha:win", { targetWindowId: "win-own-1" });
    assert.equal(spawnedWindowCalls[1].options.targetWindowId, "win-own-1", "own targetWindowId must be allowed");

    // Spawn up to 8 total owned windows (already have 1 initial + 2 spawned = 3 -> 5 more succeed, 9th fails).
    for (let index = 0; index < 5; index += 1) {
        assert.ok(extApi.spawnWindow("ext-alpha:win"), `spawn ${index + 4} must succeed within cap`);
    }
    assert.equal(
        extApi.spawnWindow("ext-alpha:win"),
        null,
        "external plugin must be capped at 8 open windows"
    );

    // 4. getOpenWindows returns frozen array; getVaultSnapshot requires file:read and returns frozen clone.
    const openWinList = extApi.getOpenWindows();
    assert.equal(Object.isFrozen(openWinList), true, "getOpenWindows outer array must be frozen");
    assert.equal(noReadApi.getVaultSnapshot(), null, "external plugin without file:read must get null vault snapshot");
    const extSnapshot = extApi.getVaultSnapshot();
    assert.deepEqual(extSnapshot, { vaultPath: "/tmp/vault-a" });
    assert.equal(Object.isFrozen(extSnapshot), true, "vault snapshot clone must be shallow-frozen");
    assert.notEqual(extSnapshot, state.vaultSnapshot, "vault snapshot must be cloned, not raw state ref");

    // 5. nomViews.resolve* returns frozen appliesTo (cannot mutate host pluginDescriptors).
    const resolvedBlock = extApi.nomViews.resolveBlockHandler("document", "alpha_blk");
    assert.ok(resolvedBlock);
    assert.equal(Object.isFrozen(resolvedBlock.handler.appliesTo), true, "appliesTo must be frozen");
    assert.throws(() => {
        resolvedBlock.handler.appliesTo.push("injected");
    });
    assert.deepEqual(extPluginWithRead.blockHandlers[0].appliesTo, ["document"]);

    // 6. notify undoHandler is guarded with try/catch and isAlive().
    let undoRuns = 0;
    extApi.notify("With undo", "info", () => {
        undoRuns += 1;
        throw new Error("Undo exploded");
    });
    assert.equal(notifiedCalls.length, 1);
    assert.doesNotThrow(() => notifiedCalls[0].undoHandler(), "throwing undoHandler must be caught");
    assert.equal(undoRuns, 1);

    // 7. fileViews.renderBinaryUnsupportedView / renderRawTextFileView reject non-host containers and revoked plugins.
    const fakeContainer = { nodeType: 1, ownerDocument: doc, replaceChildren() {} };
    assert.equal(
        extApi.fileViews.renderRawTextFileView(fakeContainer, { content: "x", fileName: "a.txt", relativePath: "a.txt", sizeBytes: 1 }, {}),
        null,
        "spoofed container must be rejected by shell.fileViews.renderRawTextFileView"
    );

    // 8. After revocation (abort), getFocusedWindowId, getOpenWindows, getVaultSnapshot, nomViews.resolve*, undoHandler, render* are inert.
    extAbort.abort();
    assert.equal(extApi.getFocusedWindowId(), null);
    assert.deepEqual(extApi.getOpenWindows(), []);
    assert.equal(extApi.getVaultSnapshot(), null);
    assert.equal(extApi.nomViews.resolveBlockHandler("document", "alpha_blk"), null);
    assert.equal(extApi.nomViews.resolveEntityHandler("document"), null);
    notifiedCalls[0].undoHandler();
    assert.equal(undoRuns, 1, "revoked plugin undoHandler must not execute");
    const hostDiv = doc.createElement("div");
    extApi.fileViews.renderBinaryUnsupportedView(hostDiv, { detectedType: "bin", fileName: "x.bin", relativePath: "x.bin", sizeBytes: 1 }, {});
    assert.equal(hostDiv.childNodes.length, 0, "revoked renderBinaryUnsupportedView must be no-op");

    // 9. setAlwaysOpenExternally guards post-await against stale vaultEpoch.
    const pendingPref = coreApi.fileViews.setAlwaysOpenExternally(".bin", true);
    state.activeVaultEpoch = 6;
    resolveSetFileHandler([{ extension: ".bin" }]);
    await pendingPref;
    assert.deepEqual(
        setFileHandlersCalls,
        [],
        "stale vaultEpoch after await must suppress setFileHandlers update"
    );
    assert.deepEqual(
        fileHandlerEvents,
        [],
        "stale vaultEpoch after await must suppress file-handlers:changed emit"
    );
});

test("shell_plugin_registrars validates specs, enforces per-plugin caps, reserves prefixes, and makes disposers idempotent", () => {
    const doc = createMockDocumentFromIndexHtml();
    let ribbonRenders = 0;
    let topBarRenders = 0;
    const registeredTypes = new Map();
    let unregisterCalls = 0;

    const state = {
        ribbonActions: [],
        ribbonBottomActions: [],
        topBarItems: [],
    };
    const context = {
        documentObject: doc,
        renderRibbon: () => {
            ribbonRenders += 1;
        },
        renderTopBar: () => {
            topBarRenders += 1;
        },
        state,
        workspaceStore: {
            getWindowType: (typeId) => registeredTypes.get(typeId) ?? null,
            registerWindowType: (reg) => registeredTypes.set(reg.typeId, reg),
            unregisterWindowType: (typeId) => {
                unregisterCalls += 1;
                return registeredTypes.delete(typeId);
            },
        },
    };
    const extPlugin = { id: "ext-reg", origin: "external", uiSlots: [] };
    const corePlugin = { id: "core-reg", origin: "core", uiSlots: [] };

    const registerRibbon = createRibbonActionRegistrar(context, extPlugin);
    const registerTopBar = createTopBarStatusItemRegistrar(context, extPlugin.id);
    const registerExtWindow = createWindowTypeRegistrar(context, extPlugin);
    const registerCoreWindow = createWindowTypeRegistrar(context, corePlugin);

    // Invalid specs rejected.
    assert.throws(() => registerRibbon(null));
    assert.throws(() => registerRibbon({ id: "bad\x00id", onClick() {} }));
    assert.throws(() => registerRibbon({ id: "x".repeat(129), onClick() {} }));
    assert.throws(() => registerRibbon({ id: "no-click", onClick: "nope" }));
    assert.throws(() => registerTopBar({ id: "no-mount", mount: null }));
    assert.throws(() => registerExtWindow({ id: "ext-reg:no-mount", mount: null }));

    // Control chars sanitized in title/tooltip; duplicate IDs and > 8 cap rejected.
    const ribbonDisposers = [];
    for (let index = 0; index < 8; index += 1) {
        ribbonDisposers.push(
            registerRibbon({
                id: `act-${index}`,
                onClick() {},
                title: `Action\x07 ${index}`,
                tooltip: `Tip\x1B ${index}`,
            })
        );
    }
    assert.equal(state.ribbonActions[0].title, "Action 0");
    assert.equal(state.ribbonActions[0].tooltip, "Tip 0");
    assert.throws(() => registerRibbon({ id: "act-0", onClick() {} }), /Duplicate/i);
    assert.throws(() => registerRibbon({ id: "act-overflow", onClick() {} }), /maximum/i);

    // Idempotent ribbon disposer: calling twice renders only once.
    const rendersBeforeRibbonDispose = ribbonRenders;
    ribbonDisposers[0]();
    ribbonDisposers[0]();
    assert.equal(ribbonRenders, rendersBeforeRibbonDispose + 1);

    // Top bar duplicate & > 8 cap & idempotent disposer.
    let topBarCleanups = 0;
    const topBarDisposers = [];
    for (let index = 0; index < 8; index += 1) {
        topBarDisposers.push(
            registerTopBar({
                id: `pill-${index}`,
                mount() {
                    return () => {
                        topBarCleanups += 1;
                    };
                },
            })
        );
    }
    assert.throws(() => registerTopBar({ id: "pill-0", mount() {} }), /Duplicate/i);
    assert.throws(() => registerTopBar({ id: "pill-overflow", mount() {} }), /maximum/i);
    const rendersBeforeTopBarDispose = topBarRenders;
    topBarDisposers[0]();
    topBarDisposers[0]();
    assert.equal(topBarCleanups, 1, "top bar disposer must be idempotent");
    assert.equal(topBarRenders, rendersBeforeTopBarDispose + 1);

    // Window type prefix rules: declarative-view: reserved; non-Core requires `${pluginId}:`.
    assert.throws(() => registerCoreWindow({ id: "declarative-view:spoof:v1", mount() {} }));
    assert.throws(() => registerExtWindow({ id: "declarative-view:ext-reg:v1", mount() {} }));
    assert.throws(() => registerExtWindow({ id: "other-plugin:hijack", mount() {} }));
    assert.throws(() => registerExtWindow({ id: "unprefixed", mount() {} }));

    const disposeWin = registerExtWindow({ id: "ext-reg:panel", mount() {}, title: "Panel" });
    disposeWin();
    disposeWin();
    assert.equal(unregisterCalls, 1, "window type disposer must be idempotent");
});

test("sortPluginsForLoad topologically orders dependencies before dependents and Plugins view renders disabled_by_dependency state cleanly", () => {
    // app-gallery sorts alphabetically before app-media, yet requires app-media.
    const ordered = sortPluginsForLoad([
        { id: "app-gallery", origin: "core", required: false, requires: ["app-media"] },
        { id: "app-media", origin: "core", required: false, requires: [] },
        { id: "app-docs", origin: "core", required: true, requires: [] },
    ]);
    assert.deepEqual(
        ordered.map((plugin) => plugin.id),
        ["app-docs", "app-media", "app-gallery"],
        "mandatory Core loads first, followed by prerequisites before dependents"
    );

    // Plugins Settings UI renders disabled_by_dependency badge, locked switch tooltip, and Requires row.
    const doc = createMockDocumentFromIndexHtml();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const expandedPluginIds = new Set(["app-gallery"]);
    renderPluginsOverview(
        container,
        [
            {
                active: false,
                enabled: false,
                id: "app-media",
                missingDependencies: [],
                name: "Media",
                origin: "core",
                permissions: ["file:read"],
                required: false,
                requires: [],
                riskLevel: "low",
                status: "disabled",
                version: "0.10.0",
                wasmMode: "none",
            },
            {
                active: false,
                enabled: true,
                id: "app-gallery",
                missingDependencies: ["app-media"],
                name: "Gallery",
                origin: "core",
                permissions: ["file:read", "file:write"],
                required: false,
                requires: ["app-media"],
                riskLevel: "low",
                status: "disabled_by_dependency",
                version: "0.1.0",
                wasmMode: "none",
            },
        ],
        {
            allowExternalPlugins: false,
            expandedPluginIds,
            globalWasmEnabled: false,
            onToggleExternalApproval() {},
            onToggleGlobalWasm() {},
            onTogglePluginEnabled() {},
        }
    );

    const galleryCard = container.querySelector('[data-plugin-id="app-gallery"]');
    assert.ok(galleryCard, "Gallery plugin card must render");
    assert.ok(
        galleryCard.textContent.includes("Dependency required"),
        "summary row must show Dependency required hint badge"
    );
    assert.ok(
        galleryCard.textContent.includes("Requires") &&
            galleryCard.textContent.includes("Media (app-media) (inactive)"),
        "expanded details must show Requires row with inactive dependency label"
    );
    const toggleBtn = galleryCard.querySelector('[data-action="toggle-plugin-enabled"]');
    assert.ok(toggleBtn);
    assert.equal(toggleBtn.disabled, true, "toggle switch must be disabled while prerequisite is inactive");
    assert.ok(
        toggleBtn.title.includes("Media"),
        "disabled toggle tooltip must identify the missing prerequisite plugin"
    );
});

test("loadUiPlugins prefetches eligible Core ES modules concurrently while activating in deterministic topological order", async (t) => {
    const doc = createMockDocumentFromIndexHtml();
    const importOrder = [];
    const activateOrder = [];
    /** @type {Map<string, { promise: Promise<unknown>, reject: (err: Error) => void, resolve: (mod: unknown) => void }>} */
    const deferredByUrl = new Map();

    const makeCoreDescriptor = (id, entry, options = {}) => ({
        active: true,
        enabled: true,
        id,
        name: id,
        origin: "core",
        packageSha256: "1111111111111111111111111111111111111111111111111111111111111111",
        required: Boolean(options.required),
        requires: options.requires ?? [],
        riskLevel: "low",
        status: "active",
        ui: { entry, styles: null, tagName: null },
        uiSlots: [
            {
                default: Boolean(options.required),
                id: `${id}-win`,
                placement: "top",
                region: "window",
                title: id,
                windowMode: "multi",
            },
        ],
    });

    const transport = createSkeletonTransport({
        async listPlugins() {
            return [
                makeCoreDescriptor("core-c", "ui/c.js", { requires: ["core-b"] }),
                makeCoreDescriptor("core-broken", "ui/broken.js"),
                makeCoreDescriptor("core-b", "ui/b.js"),
                makeCoreDescriptor("core-a", "ui/a.js", { required: true }),
            ];
        },
    });

    const app = mountApp({
        documentObject: doc,
        globalObject: {
            addEventListener() {},
            innerHeight: 860,
            innerWidth: 1344,
            removeEventListener() {},
        },
        importPluginModule: (url) => {
            importOrder.push(url);
            const existing = deferredByUrl.get(url);
            if (existing) {
                return existing.promise;
            }
            /** @type {(mod: unknown) => void} */
            let resolve = () => {};
            /** @type {(err: Error) => void} */
            let reject = () => {};
            const promise = new Promise((resolvePromise, rejectPromise) => {
                resolve = resolvePromise;
                reject = rejectPromise;
            });
            deferredByUrl.set(url, { promise, reject, resolve });
            return promise;
        },
        transport,
    });
    t.after(() => app.dispose());

    await flushMicrotasks();
    assert.equal(
        importOrder.length,
        4,
        "all 4 eligible Core plugin ES modules must begin importing concurrently before any resolves"
    );

    const urlFor = (pluginId) => importOrder.find((url) => url.includes(`/${pluginId}/`));
    // Resolve modules in reverse topological order plus one rejection to prove deterministic activation.
    deferredByUrl.get(urlFor("core-c")).resolve({
        activate() {
            activateOrder.push("core-c");
            return { dispose() {} };
        },
    });
    deferredByUrl.get(urlFor("core-broken")).reject(new Error("boom import"));
    deferredByUrl.get(urlFor("core-b")).resolve({
        activate() {
            activateOrder.push("core-b");
            return { dispose() {} };
        },
    });
    deferredByUrl.get(urlFor("core-a")).resolve({
        activate() {
            activateOrder.push("core-a");
            return { dispose() {} };
        },
    });

    await app.ready;
    assert.deepEqual(
        activateOrder,
        ["core-a", "core-b", "core-c"],
        "Core plugins must still activate in strict topological order despite out-of-order concurrent module resolution"
    );
});

test("regression: plugin_api deep-freezes getVaultSnapshot, revokes disabled optional Core handler clipboard, and isolates external clipboard calls", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const optionalCoreHandler = {
        active: true,
        blockHandlers: [
            { appliesTo: ["document"], directive: "app-media::image", priority: 100, tagName: "x-opt-img-block" },
        ],
        enabled: true,
        id: "app-media",
        name: "Media",
        origin: "core",
        permissions: ["clipboard:read", "clipboard:write"],
        required: false,
        status: "active",
        ui: { entry: "ui/images.js", styles: null, tagName: null },
    };
    const corePlugin = {
        active: true,
        enabled: true,
        id: "app-docs",
        name: "Docs",
        origin: "core",
        permissions: ["clipboard:read", "clipboard:write", "file:read"],
        required: true,
        status: "active",
    };
    const extPlugin = {
        active: true,
        approvedHostPermissions: ["clipboard:read", "clipboard:write"],
        enabled: true,
        id: "ext-alpha",
        name: "Ext Alpha",
        origin: "external",
        permissions: ["clipboard:read", "clipboard:write", "file:read"],
        required: false,
        status: "active",
    };

    const state = {
        activeVaultEpoch: 1,
        disposed: false,
        pluginDescriptors: new Map([
            [corePlugin.id, corePlugin],
            [extPlugin.id, extPlugin],
            [optionalCoreHandler.id, optionalCoreHandler],
        ]),
        theme: "dark",
        transport: {
            kind: "http",
            resolvePluginAssetUrl: (pluginId, assetPath) => `mock-plugin://${pluginId}/${assetPath}`,
        },
        vaultSnapshot: {
            entities: [{ entityId: "ent1", tags: ["alpha"], title: "Alpha" }],
            files: [{ relativePath: "notes/alpha.nom", sizeBytes: 12 }],
            folders: ["notes"],
            stats: { blockCount: 2, entityCount: 1 },
            vaultPath: "/tmp/vault-deep",
        },
    };

    const capturedClipboardCalls = [];
    const mockClipboardController = {
        clear: () => true,
        consumeCut: () => true,
        dispatchPasteToFocusedWindow: async (ctx, callerOpts) => {
            capturedClipboardCalls.push({ callerOpts, ctx, method: "paste" });
            return { accepted: true, consumeCut: false, effect: "copy", message: null };
        },
        executeAction: async (actionId, ctx, callerOpts) => {
            capturedClipboardCalls.push({ actionId, callerOpts, ctx, method: "executeAction" });
            return { accepted: false, consumeCut: false, effect: "none", message: null };
        },
        getInfo: () => ({
            createdAtMs: 1,
            effect: "copy",
            hasContent: true,
            hints: {},
            id: "clip-1",
            itemCount: 1,
            preview: { count: 1, icon: null, label: "Clip" },
            revision: 1,
            sourceOrigin: "internal",
            sourcePluginId: "app-docs",
            sourceWindowId: "win-1",
            types: ["text/plain"],
        }),
        read: async () => ({ id: "clip-1", text: "secret" }),
        registerAction: () => () => {},
        resolvePasteMenu: async (ctx, callerOpts) => {
            capturedClipboardCalls.push({ callerOpts, ctx, method: "resolvePasteMenu" });
            return [];
        },
        resolvePasteMenuSync: (ctx, callerOpts) => {
            capturedClipboardCalls.push({ callerOpts, ctx, method: "resolvePasteMenuSync" });
            return [];
        },
        syncFromOs: async () => mockClipboardController.getInfo(),
        write: async () => mockClipboardController.getInfo(),
    };

    let capturedHandlerClipboard = null;
    if (!doc.customElements.get("x-opt-img-block")) {
        class OptImgBlock extends doc.createElement("div").constructor {
            setPluginContext(ctx) {
                capturedHandlerClipboard = ctx.clipboard;
            }
        }
        doc.customElements.define("x-opt-img-block", OptImgBlock);
    }

    const baseContext = {
        clipboardController: mockClipboardController,
        closeWindowById: async () => true,
        commandRegistry: null,
        contextMenu: { containsNode: () => false, isOpen: () => false, open() {} },
        copyText: async () => true,
        documentObject: doc,
        emit() {},
        focusWindowById: () => true,
        getFocusedPluginId: () => extPlugin.id,
        globalObject: { navigator: { userActivation: { isActive: true } } },
        importPluginModule: async () => ({
            registerNomComponents() {},
        }),
        isModalOpen: () => false,
        notify() {},
        on: () => () => {},
        openEntity: () => false,
        overlayController: null,
        setTheme() {},
        settingsController: { closeSettings() {}, openSettings() {}, registerPluginSection: () => () => {}, setFileHandlers() {} },
        spawnWindowByType: () => null,
        state,
        toggleTheme() {},
        triggerRebuildIndex: async () => null,
        vaultController: { openQuickSwitcher() {} },
        workspaceStore: {
            getActiveWorkspace: () => ({ focusedWindowId: "win-1" }),
            getAllWindows: () => [],
            getWindow: () => null,
            getWindowType: () => null,
        },
    };

    const coreApi = createShellApiForPlugin(baseContext, corePlugin);
    const extApi = createShellApiForPlugin(baseContext, extPlugin);

    // 1. shell.getVaultSnapshot() deep-clones and freezes nested entities, files, folders, and stats.
    const snap = extApi.getVaultSnapshot();
    assert.ok(snap !== null);
    assert.equal(Object.isFrozen(snap), true);
    assert.equal(Object.isFrozen(snap.entities), true);
    assert.equal(Object.isFrozen(snap.entities[0]), true);
    assert.equal(Object.isFrozen(snap.entities[0].tags), true);
    assert.equal(Object.isFrozen(snap.files), true);
    assert.equal(Object.isFrozen(snap.files[0]), true);
    assert.equal(Object.isFrozen(snap.folders), true);
    assert.equal(Object.isFrozen(snap.stats), true);
    assert.throws(() => {
        snap.entities.push({ entityId: "evil", title: "Evil" });
    });
    assert.throws(() => {
        snap.entities[0].title = "Tampered";
    });
    assert.throws(() => {
        snap.files[0].relativePath = "evil.nom";
    });
    assert.throws(() => {
        snap.folders.push("evil");
    });
    assert.throws(() => {
        snap.stats.entityCount = 999;
    });
    assert.equal(state.vaultSnapshot.entities.length, 1);
    assert.equal(state.vaultSnapshot.entities[0].title, "Alpha");
    assert.equal(state.vaultSnapshot.stats.entityCount, 1);

    // 2. External clipboard API forwards { callerIsCore: false, callerPluginId } to broker methods.
    await extApi.clipboard.executeAction("app-docs:paste", { surface: "global" });
    await extApi.clipboard.resolvePasteMenu({ surface: "global" });
    extApi.clipboard.resolvePasteMenuSync({ surface: "global" });
    await extApi.clipboard.paste({ surface: "global" });
    assert.deepEqual(
        capturedClipboardCalls.map((entry) => [entry.method, entry.callerOpts.callerIsCore, entry.callerOpts.callerPluginId]),
        [
            ["executeAction", false, "ext-alpha"],
            ["resolvePasteMenu", false, "ext-alpha"],
            ["resolvePasteMenuSync", false, "ext-alpha"],
            ["paste", false, "ext-alpha"],
        ]
    );

    // 3. Disabling optional Core handler immediately revokes its scoped handler clipboard handle.
    const hostContainer = doc.createElement("div");
    doc.body.appendChild(hostContainer);
    const mounted = await coreApi.nomViews.mountBlockView(
        hostContainer,
        "document",
        "app-media::image",
        { vaultEpoch: 1 }
    );
    assert.ok(mounted !== null);
    assert.ok(capturedHandlerClipboard !== null);
    assert.equal(capturedHandlerClipboard.getInfo().hasContent, true);
    assert.equal(await capturedHandlerClipboard.read() !== null, true);

    // Disable optional Core plugin -> retained clipboard handle immediately becomes inert!
    state.pluginDescriptors.set("app-media", {
        ...optionalCoreHandler,
        active: false,
        enabled: false,
        status: "disabled",
    });
    assert.equal(capturedHandlerClipboard.getInfo().hasContent, false);
    assert.equal(capturedHandlerClipboard.clear(), false);
    assert.equal(capturedHandlerClipboard.consumeCut("clip-1"), false);
    assert.equal(await capturedHandlerClipboard.read(), null);
    assert.equal(await capturedHandlerClipboard.write({ payload: "x", types: ["text/plain"] }), null);
    assert.equal((await capturedHandlerClipboard.syncFromOs()).hasContent, false);
    mounted.dispose();
});
