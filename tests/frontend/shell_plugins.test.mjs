// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Integration tests for App Shell plugin viewport scoping, settings navigation, and implicit slots.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { mountApp } from "../../frontend/app.js";
import { createMockDocumentFromIndexHtml, flushMicrotasks } from "./helpers/mock_dom.mjs";
import { createSandboxTestHarness, settleSandboxMessages } from "./helpers/sandbox_bridge.mjs";
import { createSkeletonTransport } from "./helpers/shell_harness.mjs";

test("side panels and titlebar items are scoped per active viewport plugin while open/closed preference stays cross-plugin", async () => {
    const doc = createMockDocumentFromIndexHtml();
    let pluginAShellApi = null;
    const pluginModules = new Map();

    pluginModules.set("mock-plugin://plugin-a/ui/a.js", {
        activate(context) {
            pluginAShellApi = context.shell;
            const disposers = [
                context.shell.registerPanelView("left", {
                    default: true,
                    icon: "folder",
                    id: "a-files",
                    mount(container) {
                        const node = container.ownerDocument.createElement("div");
                        node.textContent = "Plugin A files";
                        container.replaceChildren(node);
                    },
                    order: 10,
                    title: "A files",
                }),
                context.shell.registerPanelView("left", {
                    icon: "search",
                    id: "a-search",
                    mount(container) {
                        const node = container.ownerDocument.createElement("div");
                        node.textContent = "Plugin A search";
                        container.replaceChildren(node);
                    },
                    order: 20,
                    title: "A search",
                }),
                context.shell.registerPanelView("right", {
                    default: true,
                    icon: "outline",
                    id: "a-outline",
                    mount(container) {
                        const node = container.ownerDocument.createElement("div");
                        node.textContent = "Plugin A outline";
                        container.replaceChildren(node);
                    },
                    order: 10,
                    title: "A outline",
                }),
                context.shell.registerTitlebarItem({
                    id: "a-badge",
                    mount(container) {
                        const span = container.ownerDocument.createElement("span");
                        span.textContent = "Badge A";
                        container.replaceChildren(span);
                    },
                    order: 10,
                }),
                context.shell.registerRibbonAction({
                    icon: "workspace",
                    id: "open-a",
                    isActive: () => context.shell.getActiveViewportId() === "vp-a",
                    onClick: () => context.shell.activateViewport("vp-a"),
                    order: 10,
                    title: "Plugin A",
                }),
                context.shell.registerViewport({
                    default: true,
                    id: "vp-a",
                    mount({ container }) {
                        const node = container.ownerDocument.createElement("div");
                        node.textContent = "Viewport A";
                        container.replaceChildren(node);
                        context.shell.setTabsState({
                            onActivate() {},
                            onClose() {},
                            onNewTab() {},
                            panes: {
                                left: {
                                    activeTabId: "a-tab",
                                    tabs: [{ id: "a-tab", title: "Alpha doc" }],
                                },
                            },
                        });
                    },
                    order: 10,
                    splittable: false,
                    tabs: true,
                    title: "Plugin A",
                }),
            ];
            return { dispose: () => disposers.forEach((fn) => fn()) };
        },
    });

    pluginModules.set("mock-plugin://plugin-b/ui/b.js", {
        activate(context) {
            const disposers = [
                context.shell.registerPanelView("left", {
                    default: true,
                    icon: "folder",
                    id: "b-filters",
                    mount(container) {
                        const node = container.ownerDocument.createElement("div");
                        node.textContent = "Plugin B filters";
                        container.replaceChildren(node);
                    },
                    order: 10,
                    title: "B filters",
                }),
                context.shell.registerPanelView("right", {
                    default: true,
                    icon: "outline",
                    id: "b-details",
                    mount(container) {
                        const node = container.ownerDocument.createElement("div");
                        node.textContent = "Plugin B details";
                        container.replaceChildren(node);
                    },
                    order: 10,
                    title: "B details",
                }),
                context.shell.registerTitlebarItem({
                    id: "b-badge",
                    mount(container) {
                        const span = container.ownerDocument.createElement("span");
                        span.textContent = "Badge B";
                        container.replaceChildren(span);
                    },
                    order: 10,
                }),
                context.shell.registerRibbonAction({
                    icon: "template",
                    id: "open-b",
                    isActive: () => context.shell.getActiveViewportId() === "vp-b",
                    onClick: () => context.shell.activateViewport("vp-b"),
                    order: 20,
                    title: "Plugin B",
                }),
                context.shell.registerViewport({
                    id: "vp-b",
                    mount({ container }) {
                        const node = container.ownerDocument.createElement("div");
                        node.textContent = "Viewport B";
                        container.replaceChildren(node);
                    },
                    order: 20,
                    splittable: false,
                    tabs: false,
                    title: "Plugin B",
                }),
            ];
            return { dispose: () => disposers.forEach((fn) => fn()) };
        },
    });

    pluginModules.set("mock-plugin://plugin-c/ui/c.js", {
        activate(context) {
            const disposers = [
                context.shell.registerRibbonAction({
                    icon: "logs",
                    id: "open-c",
                    isActive: () => context.shell.getActiveViewportId() === "vp-c",
                    onClick: () => context.shell.activateViewport("vp-c"),
                    order: 30,
                    title: "Plugin C",
                }),
                context.shell.registerViewport({
                    id: "vp-c",
                    mount({ container }) {
                        const node = container.ownerDocument.createElement("div");
                        node.textContent = "Viewport C";
                        container.replaceChildren(node);
                    },
                    order: 30,
                    splittable: false,
                    tabs: false,
                    title: "Plugin C",
                }),
            ];
            return { dispose: () => disposers.forEach((fn) => fn()) };
        },
    });

    pluginModules.set("mock-plugin://plugin-d/ui/d.js", {
        activate(context) {
            const disposers = [
                context.shell.registerPanelView("left", {
                    default: true,
                    icon: "folder",
                    id: "d-tree",
                    mount(container) {
                        const node = container.ownerDocument.createElement("div");
                        node.textContent = "Plugin D tree";
                        container.replaceChildren(node);
                    },
                    order: 10,
                    title: "D tree",
                }),
                context.shell.registerRibbonAction({
                    icon: "search",
                    id: "open-d",
                    isActive: () => context.shell.getActiveViewportId() === "vp-d",
                    onClick: () => context.shell.activateViewport("vp-d"),
                    order: 40,
                    title: "Plugin D",
                }),
                context.shell.registerViewport({
                    id: "vp-d",
                    mount({ container }) {
                        const node = container.ownerDocument.createElement("div");
                        node.textContent = "Viewport D";
                        container.replaceChildren(node);
                    },
                    order: 40,
                    splittable: false,
                    tabs: false,
                    title: "Plugin D",
                }),
            ];
            return { dispose: () => disposers.forEach((fn) => fn()) };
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
                    uiSlots: [{ default: true, id: "vp-a", region: "viewport", tabs: true, title: "Plugin A" }],
                },
                {
                    id: "plugin-b",
                    name: "Plugin B",
                    origin: "core",
                    required: false,
                    riskLevel: "medium",
                    status: "active",
                    ui: { entry: "ui/b.js", styles: null, tagName: null },
                    uiSlots: [{ default: false, id: "vp-b", region: "viewport", tabs: false, title: "Plugin B" }],
                },
                {
                    id: "plugin-c",
                    name: "Plugin C",
                    origin: "core",
                    required: false,
                    riskLevel: "medium",
                    status: "active",
                    ui: { entry: "ui/c.js", styles: null, tagName: null },
                    uiSlots: [{ default: false, id: "vp-c", region: "viewport", tabs: false, title: "Plugin C" }],
                },
                {
                    id: "plugin-d",
                    name: "Plugin D",
                    origin: "core",
                    required: false,
                    riskLevel: "medium",
                    status: "active",
                    ui: { entry: "ui/d.js", styles: null, tagName: null },
                    uiSlots: [{ default: false, id: "vp-d", region: "viewport", tabs: false, title: "Plugin D" }],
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
        const appShell = doc.getElementById("app-shell");
        const leftBody = doc.getElementById("left-panel-body");
        const rightBody = doc.getElementById("right-panel-body");
        const leftToggle = doc.getElementById("left-panel-toggle-button");
        const rightToggle = doc.getElementById("right-panel-toggle-button");
        const titlebarPluginSlot = doc.getElementById("titlebar-plugin-slot");

        // Plugin A active: both panels open, showing only A's views.
        assert.equal(appShell.classList.contains("left-panel-collapsed"), false);
        assert.equal(appShell.classList.contains("right-panel-collapsed"), false);
        assert.equal(leftToggle.disabled, false);
        assert.equal(rightToggle.disabled, false);
        assert.ok(leftBody.textContent.includes("Plugin A files"));
        assert.equal(leftBody.textContent.includes("Plugin B filters"), false);
        assert.ok(rightBody.textContent.includes("Plugin A outline"));
        assert.ok(titlebarPluginSlot.textContent.includes("Badge A"));

        // Switch active left tab on A to a-search to verify per-plugin active view memory.
        doc.querySelector('[data-panel-view-id="a-search"]').dispatchEvent({ type: "click" });
        assert.equal(pluginAShellApi.getActivePanelViewId("left"), "a-search");

        // Switch A -> B: both panels stay open and swap to B's views and titlebar slot.
        doc.querySelector('[data-ribbon-action-id="open-b"]').dispatchEvent({ type: "click" });
        assert.equal(appShell.classList.contains("left-panel-collapsed"), false);
        assert.equal(appShell.classList.contains("right-panel-collapsed"), false);
        assert.equal(leftToggle.disabled, false);
        assert.equal(rightToggle.disabled, false);
        assert.ok(leftBody.textContent.includes("Plugin B filters"));
        assert.equal(leftBody.textContent.includes("Plugin A files"), false);
        assert.ok(rightBody.textContent.includes("Plugin B details"));
        assert.equal(rightBody.textContent.includes("Plugin A outline"), false);
        assert.equal(titlebarPluginSlot.textContent, "Badge B");
        assert.equal(doc.getElementById("titlebar-surface-title").textContent, "Plugin B");

        // Inactive plugin A calling setTitlebarTitle / setTabsState must not clobber active plugin B.
        pluginAShellApi.setTitlebarTitle("Hijacked by A");
        pluginAShellApi.setTabsState({
            panes: {
                left: { activeTabId: "rogue", tabs: [{ id: "rogue", title: "Rogue" }] },
            },
        });
        assert.equal(doc.getElementById("titlebar-surface-title").textContent, "Plugin B");
        assert.equal(doc.getElementById("titlebar-tabs-group").hidden, true);

        // Switch B -> C (no panels): panels hide, bodies clear, buttons gray out/disable without mutating config.
        doc.querySelector('[data-ribbon-action-id="open-c"]').dispatchEvent({ type: "click" });
        assert.equal(appShell.classList.contains("left-panel-collapsed"), true);
        assert.equal(appShell.classList.contains("right-panel-collapsed"), true);
        assert.equal(doc.getElementById("left-panel-tabs").childNodes.length, 0);
        assert.equal(doc.getElementById("right-panel-tabs").childNodes.length, 0);
        assert.equal(leftBody.childNodes.length, 0);
        assert.equal(rightBody.childNodes.length, 0);
        assert.equal(leftToggle.disabled, true);
        assert.equal(rightToggle.disabled, true);
        assert.equal(leftToggle.getAttribute("aria-pressed"), "false");
        assert.equal(rightToggle.getAttribute("aria-pressed"), "false");
        leftToggle.dispatchEvent({ type: "click" });
        rightToggle.dispatchEvent({ type: "click" });
        assert.equal(transport.configWrites.length, 0);

        // Switch C -> B: panels re-appear automatically because cross-plugin preference stayed open.
        doc.querySelector('[data-ribbon-action-id="open-b"]').dispatchEvent({ type: "click" });
        assert.equal(appShell.classList.contains("left-panel-collapsed"), false);
        assert.equal(appShell.classList.contains("right-panel-collapsed"), false);
        assert.equal(leftToggle.disabled, false);
        assert.equal(rightToggle.disabled, false);
        assert.equal(leftToggle.getAttribute("aria-pressed"), "true");
        assert.equal(rightToggle.getAttribute("aria-pressed"), "true");
        assert.ok(leftBody.textContent.includes("Plugin B filters"));
        assert.ok(rightBody.textContent.includes("Plugin B details"));

        // Switch B -> D (left only, no right): left stays open with D's tree, right hides & disables.
        doc.querySelector('[data-ribbon-action-id="open-d"]').dispatchEvent({ type: "click" });
        assert.equal(appShell.classList.contains("left-panel-collapsed"), false);
        assert.equal(appShell.classList.contains("right-panel-collapsed"), true);
        assert.equal(leftToggle.disabled, false);
        assert.equal(rightToggle.disabled, true);
        assert.ok(leftBody.textContent.includes("Plugin D tree"));
        assert.equal(rightBody.childNodes.length, 0);

        // Switch D -> A: both panels open again and A remembers its selected a-search left view.
        doc.querySelector('[data-ribbon-action-id="open-a"]').dispatchEvent({ type: "click" });
        assert.equal(appShell.classList.contains("left-panel-collapsed"), false);
        assert.equal(appShell.classList.contains("right-panel-collapsed"), false);
        assert.equal(pluginAShellApi.getActivePanelViewId("left"), "a-search");
        assert.equal(
            doc.querySelector('[data-panel-view-id="a-search"]').getAttribute("aria-selected"),
            "true"
        );

        // Close left panel on A -> switch A -> C -> B -> left panel must remain closed on B!
        leftToggle.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(appShell.classList.contains("left-panel-collapsed"), true);
        assert.equal(appShell.classList.contains("right-panel-collapsed"), false);

        doc.querySelector('[data-ribbon-action-id="open-c"]').dispatchEvent({ type: "click" });
        assert.equal(appShell.classList.contains("left-panel-collapsed"), true);
        assert.equal(appShell.classList.contains("right-panel-collapsed"), true);
        assert.equal(leftToggle.disabled, true);
        assert.equal(rightToggle.disabled, true);

        doc.querySelector('[data-ribbon-action-id="open-b"]').dispatchEvent({ type: "click" });
        assert.equal(appShell.classList.contains("left-panel-collapsed"), true);
        assert.equal(appShell.classList.contains("right-panel-collapsed"), false);
        assert.equal(leftToggle.disabled, false);
        assert.equal(leftToggle.getAttribute("aria-pressed"), "false");
        assert.equal(rightToggle.disabled, false);
        assert.equal(rightToggle.getAttribute("aria-pressed"), "true");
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

test("plugins use side panels, titlebar tabs, and settings implicitly without explicit uiSlots or tabs flags", async () => {
    const doc = createMockDocumentFromIndexHtml();
    let pluginShell = null;
    let disposeDynamicLeft = null;

    const pluginModules = new Map([
        [
            "mock-plugin://implicit-plugin/ui/implicit.js",
            {
                activate(context) {
                    pluginShell = context.shell;
                    const disposeViewport = context.shell.registerViewport({
                        id: "implicit-stage",
                        mount({ container }) {
                            const node = container.ownerDocument.createElement("div");
                            node.textContent = "Implicit plugin stage";
                            container.replaceChildren(node);
                        },
                        splittable: false,
                        title: "Implicit tool",
                    });
                    return {
                        dispose() {
                            disposeDynamicLeft?.();
                            disposeViewport();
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
        const appShell = doc.getElementById("app-shell");
        const leftToggle = doc.getElementById("left-panel-toggle-button");
        const rightToggle = doc.getElementById("right-panel-toggle-button");

        // Plugin activated with uiSlots: [] and starts with no panels and no tabs.
        assert.ok(doc.getElementById("viewport-host").textContent.includes("Implicit plugin stage"));
        assert.equal(appShell.classList.contains("left-panel-collapsed"), true);
        assert.equal(appShell.classList.contains("right-panel-collapsed"), true);
        assert.equal(leftToggle.disabled, true);
        assert.equal(rightToggle.disabled, true);
        assert.equal(doc.getElementById("titlebar-tabs-group").hidden, true);

        // Adding content to the left panel dynamically enables and opens it automatically.
        disposeDynamicLeft = pluginShell.registerPanelView("left", {
            icon: "folder",
            id: "dynamic-left",
            mount(container) {
                const div = container.ownerDocument.createElement("div");
                div.textContent = "Dynamic left content";
                container.replaceChildren(div);
            },
            title: "Dynamic left",
        });
        assert.equal(appShell.classList.contains("left-panel-collapsed"), false);
        assert.equal(leftToggle.disabled, false);
        assert.ok(doc.getElementById("left-panel-body").textContent.includes("Dynamic left content"));
        assert.equal(rightToggle.disabled, true);

        // Supplying tabs via setTabsState enables Titlebar tabs without declaring tabs: true.
        pluginShell.setTabsState({
            onActivate() {},
            onClose() {},
            onNewTab() {},
            panes: {
                left: {
                    activeTabId: "t1",
                    tabs: [{ id: "t1", title: "Implicit tab" }],
                },
            },
        });
        assert.equal(doc.getElementById("titlebar-tabs-group").hidden, false);
        assert.equal(doc.getElementById("tab-list-button").hidden, false);
        assert.ok(doc.getElementById("tab-strip").textContent.includes("Implicit tab"));

        // Clearing tabs hides Titlebar tabs again without requiring explicit flags.
        pluginShell.setTabsState(null);
        assert.equal(doc.getElementById("titlebar-tabs-group").hidden, true);
        assert.equal(doc.getElementById("titlebar-surface-title").hidden, false);

        // Removing the dynamic left view disables and hides the left panel without mutating config.nom.
        disposeDynamicLeft();
        disposeDynamicLeft = null;
        assert.equal(appShell.classList.contains("left-panel-collapsed"), true);
        assert.equal(leftToggle.disabled, true);
        assert.equal(transport.configWrites.length, 0);
    } finally {
        app.dispose();
    }
});
