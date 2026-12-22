// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Integration tests for the 6-region App Shell skeleton, panels, tabs, and chrome.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { mountApp } from "../../frontend/app.js";
import {
    createMockDocumentFromIndexHtml,
    flushMicrotasks,
    INDEX_HTML_PATH,
} from "./helpers/mock_dom.mjs";
import { createSkeletonTransport } from "./helpers/shell_harness.mjs";
import { readShellStylesheet } from "./helpers/shell_styles.mjs";

test("the native window starts with the dark shell background", () => {
    const configPath = path.resolve(path.dirname(INDEX_HTML_PATH), "../crates/stratomicon-app/tauri.conf.json");
    const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
    const background = readShellStylesheet().match(/--bg:\s*(#[\da-f]+)/i)[1];
    assert.equal(config.app.windows.find(window => window.label === "main").backgroundColor, background);
});

for (const outcome of ["success", "failure", "disposal"]) {
    test(`startup logo covers pending bootstrap until ${outcome}`, async () => {
        const documentObject = createMockDocumentFromIndexHtml();
        const splash = documentObject.getElementById("startup-splash");
        assert.ok(splash);
        assert.equal(splash.querySelector("img").getAttribute("src"), "favicon.svg");
        const transport = createSkeletonTransport();
        const pending = Promise.withResolvers();
        const runtime = transport.getRuntimeStatus();
        transport.getRuntimeStatus = () => pending.promise;
        const app = mountApp({ documentObject, transport });
        try {
            await flushMicrotasks();
            assert.equal(documentObject.getElementById("startup-splash"), splash);
            if (outcome === "disposal") {
                app.dispose();
                assert.equal(documentObject.getElementById("startup-splash"), null);
            }
            if (outcome === "failure") {
                pending.reject(new Error("Backend unavailable"));
            } else {
                pending.resolve(runtime);
            }
            await app.ready;
            assert.equal(documentObject.getElementById("startup-splash"), null);
        } finally {
            if (outcome !== "disposal") app.dispose();
        }
    });
}

test("index.html defines a pure 6-region App Shell skeleton without hardcoded editor or inspector DOM", () => {
    const html = fs.readFileSync(INDEX_HTML_PATH, "utf8");
    for (const regionId of [
        'id="status-bar"',
        'id="left-panel"',
        'id="right-panel"',
        'id="ribbon"',
        'id="viewport"',
        'id="titlebar"',
        'id="left-panel-header"',
        'id="left-panel-body"',
        'id="left-panel-footer"',
        'id="left-panel-resize-handle"',
        'id="right-panel-header"',
        'id="right-panel-body"',
        'id="right-panel-footer"',
        'id="right-panel-resize-handle"',
        'id="ribbon-vault-button"',
        'id="ribbon-settings-button"',
        'id="vault-switcher-popover"',
        'id="vault-modal"',
        'id="vault-manager-list"',
        'id="vault-logo-host"',
        'id="vault-manager-version"',
        'id="vault-create-open-button"',
        'id="vault-open-folder-button"',
        'id="vault-language-select"',
        'id="settings-core-nav-list"',
        'id="settings-plugin-nav-section"',
        'id="settings-plugin-nav-list"',
        'id="settings-plugin-panes"',
        'id="window-controls"',
    ]) {
        assert.ok(html.includes(regionId), `index.html skeleton must declare ${regionId}`);
    }

    for (const legacyWorkspaceId of [
        'id="display-blocks"',
        'id="raw-nom-editor"',
        'id="document-list"',
        'id="backlinks-list"',
        'id="outgoing-list"',
        'id="block-outline-list"',
        'id="settings-tab-diagnostics"',
        'id="settings-pane-diagnostics"',
        'id="settings-logging-enabled"',
        'id="vault-drawer"',
    ]) {
        assert.equal(
            html.includes(legacyWorkspaceId),
            false,
            `index.html skeleton must move ${legacyWorkspaceId} into its owning plugin`
        );
    }
});

test("bare App Shell skeleton operates cleanly with zero plugins, disabled side panels, no plugin settings, and Obsidian window controls", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const transport = createSkeletonTransport();
    const app = mountApp({
        documentObject: doc,
        globalObject: { addEventListener() {}, innerHeight: 860, innerWidth: 1344, removeEventListener() {} },
        transport,
    });

    try {
        await app.ready;
        const appShell = doc.getElementById("app-shell");
        const leftToggle = doc.getElementById("left-panel-toggle-button");
        const rightToggle = doc.getElementById("right-panel-toggle-button");

        assert.equal(doc.getElementById("left-panel-footer").hidden, true);
        assert.equal(doc.getElementById("right-panel-footer").hidden, true);
        assert.equal(doc.getElementById("window-controls").hidden, false);
        assert.ok(doc.getElementById("viewport-host").textContent.includes("No viewport plugin"));

        // With zero viewport plugins providing side panels, both panels are hidden and disabled.
        assert.equal(appShell.classList.contains("left-panel-collapsed"), true);
        assert.equal(appShell.classList.contains("right-panel-collapsed"), true);
        assert.equal(doc.getElementById("left-panel-header").hidden, true);
        assert.equal(doc.getElementById("right-panel-header").hidden, true);
        assert.equal(doc.getElementById("left-panel-resize-handle").hidden, true);
        assert.equal(doc.getElementById("right-panel-resize-handle").hidden, true);
        assert.equal(leftToggle.disabled, true);
        assert.equal(rightToggle.disabled, true);
        assert.equal(leftToggle.getAttribute("aria-disabled"), "true");
        assert.equal(rightToggle.getAttribute("aria-disabled"), "true");
        assert.equal(leftToggle.getAttribute("aria-pressed"), "false");
        assert.equal(rightToggle.getAttribute("aria-pressed"), "false");

        // Clicking disabled toggle buttons must not expand panels or mutate config.nom.
        leftToggle.dispatchEvent({ type: "click" });
        rightToggle.dispatchEvent({ type: "click" });
        assert.equal(appShell.classList.contains("left-panel-collapsed"), true);
        assert.equal(appShell.classList.contains("right-panel-collapsed"), true);
        assert.equal(transport.configWrites.length, 0);

        // Desktop window controls route through transport.
        doc.getElementById("window-minimize-button").dispatchEvent({ type: "click" });
        doc.getElementById("window-maximize-button").dispatchEvent({ type: "click" });
        doc.getElementById("window-close-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.deepEqual(transport.windowCalls, ["minimize", "toggle_maximize", "close"]);

        // Vault switcher and Settings live in Ribbon bottom and open in bare skeleton mode.
        const ribbonVaultButton = doc.getElementById("ribbon-vault-button");
        assert.ok(
            ribbonVaultButton.title.includes("demo-vault"),
            `Ribbon vault hover tooltip must display active vault name, got: ${ribbonVaultButton.title}`
        );
        ribbonVaultButton.dispatchEvent({ type: "click" });
        assert.equal(doc.getElementById("vault-switcher-popover").hidden, false);
        doc.getElementById("vault-switcher-manage-button").dispatchEvent({ type: "click" });
        assert.equal(doc.getElementById("vault-switcher-popover").hidden, true);
        assert.equal(doc.getElementById("vault-modal").hidden, false);
        doc.getElementById("vault-modal").dispatchEvent({ type: "click" });
        assert.equal(doc.getElementById("vault-modal").hidden, true);

        doc.getElementById("ribbon-settings-button").dispatchEvent({ type: "click" });
        assert.equal(doc.getElementById("settings-modal").hidden, false);
        assert.equal(doc.getElementById("settings-tab-diagnostics"), null);
        assert.equal(doc.getElementById("settings-pane-diagnostics"), null);
        assert.equal(doc.getElementById("settings-plugin-nav-section").hidden, true);

        // Switching window_frame to native hides custom window controls and persists to config.nom.
        const frameSelect = doc.getElementById("settings-window-frame-select");
        frameSelect.value = "native";
        frameSelect.dispatchEvent({ type: "change" });
        await flushMicrotasks();
        assert.equal(doc.getElementById("window-controls").hidden, true);
        assert.deepEqual(transport.configWrites, [
            {
                key: "window_frame",
                scope: { kind: "module", name: "app" },
                value: "native",
            },
        ]);
    } finally {
        app.dispose();
    }
});

test("skeleton resizes left and right panels session-only while persisting and restoring open/closed state", async () => {
    const panelHostDescriptor = {
        id: "panel-host",
        name: "Panel host",
        origin: "core",
        required: true,
        riskLevel: "medium",
        status: "active",
        ui: { entry: "ui/panel-host.js", styles: null, tagName: null },
        uiSlots: [
            { default: true, id: "stage", region: "viewport", tabs: false, title: "Stage" },
            { default: true, id: "nav", region: "left_panel", title: "Navigation" },
            { default: true, id: "info", region: "right_panel", title: "Inspector" },
        ],
    };
    const panelHostModule = {
        activate(context) {
            const disposeLeft = context.shell.registerPanelView("left", {
                default: true,
                icon: "folder",
                id: "nav",
                mount(container) {
                    const node = container.ownerDocument.createElement("div");
                    node.textContent = "Nav";
                    container.replaceChildren(node);
                },
                order: 10,
                title: "Navigation",
            });
            const disposeRight = context.shell.registerPanelView("right", {
                default: true,
                icon: "outline",
                id: "info",
                mount(container) {
                    const node = container.ownerDocument.createElement("div");
                    node.textContent = "Inspector";
                    container.replaceChildren(node);
                },
                order: 10,
                title: "Inspector",
            });
            const disposeViewport = context.shell.registerViewport({
                default: true,
                id: "stage",
                mount({ container }) {
                    const node = container.ownerDocument.createElement("div");
                    node.textContent = "Stage body";
                    container.replaceChildren(node);
                },
                order: 10,
                splittable: false,
                tabs: false,
                title: "Stage",
            });
            return {
                dispose() {
                    disposeLeft();
                    disposeRight();
                    disposeViewport();
                },
            };
        },
    };
    const transport = createSkeletonTransport({
        async listPlugins() {
            return [structuredClone(panelHostDescriptor)];
        },
    });

    // Session 1: resize both panels toward and away from center, then collapse left panel only.
    const docOne = createMockDocumentFromIndexHtml();
    const appOne = mountApp({
        documentObject: docOne,
        globalObject: { addEventListener() {}, innerHeight: 860, innerWidth: 1344, removeEventListener() {} },
        importPluginModule: async () => panelHostModule,
        transport,
    });

    try {
        await appOne.ready;
        const appShell = docOne.getElementById("app-shell");
        const leftHandle = docOne.getElementById("left-panel-resize-handle");
        const rightHandle = docOne.getElementById("right-panel-resize-handle");

        assert.equal(leftHandle.getAttribute("role"), "separator");
        assert.equal(leftHandle.getAttribute("aria-orientation"), "vertical");
        assert.equal(rightHandle.getAttribute("role"), "separator");
        assert.equal(rightHandle.getAttribute("aria-orientation"), "vertical");
        assert.equal(leftHandle.hidden, false);
        assert.equal(rightHandle.hidden, false);
        assert.equal(transport.configWrites.length, 0, "bootstrap must not write redundant config");

        // Drag left panel handle right (toward center) by +70px -> 330px.
        leftHandle.dispatchEvent({ button: 0, clientX: 302, pointerId: 1, type: "pointerdown" });
        docOne.dispatchEvent({ clientX: 372, pointerId: 1, type: "pointermove" });
        docOne.dispatchEvent({ clientX: 372, pointerId: 1, type: "pointerup" });
        assert.equal(appShell.style.getPropertyValue("--left-panel-width"), "330px");

        // Drag right panel handle left (toward center) by -86px -> 350px, then away by +30px -> 320px.
        rightHandle.dispatchEvent({ button: 0, clientX: 1080, pointerId: 2, type: "pointerdown" });
        docOne.dispatchEvent({ clientX: 994, pointerId: 2, type: "pointermove" });
        assert.equal(appShell.style.getPropertyValue("--right-panel-width"), "350px");
        docOne.dispatchEvent({ clientX: 1024, pointerId: 2, type: "pointermove" });
        docOne.dispatchEvent({ clientX: 1024, pointerId: 2, type: "pointerup" });
        assert.equal(appShell.style.getPropertyValue("--right-panel-width"), "320px");

        // Resizing must NEVER write width options to config.nom (persists via workspace_state.json).
        assert.equal(
            transport.configWrites.length,
            0,
            "resizing side panels must never write widths to config.nom"
        );

        // Collapse left panel -> persists app.left_panel_open = false and hides handle.
        docOne.getElementById("left-panel-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(appShell.classList.contains("left-panel-collapsed"), true);
        assert.equal(leftHandle.hidden, true);
        assert.equal(rightHandle.hidden, false);
        assert.deepEqual(transport.configWrites, [
            {
                key: "left_panel_open",
                scope: { kind: "module", name: "app" },
                value: false,
            },
        ]);
    } finally {
        appOne.dispose();
    }

    // Session 2: remount fresh App Shell with same config.nom + workspace_state store.
    // Open/closed state restores from config.nom and desktop widths restore from workspace_state.json.
    transport.configWrites.length = 0;
    const docTwo = createMockDocumentFromIndexHtml();
    const appTwo = mountApp({
        documentObject: docTwo,
        globalObject: { addEventListener() {}, innerHeight: 860, innerWidth: 1344, removeEventListener() {} },
        importPluginModule: async () => panelHostModule,
        transport,
    });

    try {
        await appTwo.ready;
        const appShellTwo = docTwo.getElementById("app-shell");
        const leftHandleTwo = docTwo.getElementById("left-panel-resize-handle");
        const rightHandleTwo = docTwo.getElementById("right-panel-resize-handle");

        assert.equal(appShellTwo.classList.contains("left-panel-collapsed"), true);
        assert.equal(appShellTwo.classList.contains("right-panel-collapsed"), false);
        assert.equal(leftHandleTwo.hidden, true);
        assert.equal(rightHandleTwo.hidden, false);
        assert.equal(
            docTwo.getElementById("left-panel-toggle-button").getAttribute("aria-pressed"),
            "false"
        );
        assert.equal(
            docTwo.getElementById("right-panel-toggle-button").getAttribute("aria-pressed"),
            "true"
        );
        assert.equal(appShellTwo.style.getPropertyValue("--left-panel-width"), "330px");
        assert.equal(appShellTwo.style.getPropertyValue("--right-panel-width"), "320px");
        assert.equal(
            transport.configWrites.length,
            0,
            "restoring persisted panel open/closed state and widths must not re-write config.nom"
        );

        // Clicking Reset saved state clears persisted widths and restores default widths cleanly.
        docTwo.getElementById("settings-reset-workspace-state-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(appShellTwo.style.getPropertyValue("--left-panel-width"), "260px");
        assert.equal(appShellTwo.style.getPropertyValue("--right-panel-width"), "264px");
    } finally {
        appTwo.dispose();
    }

    // Session 3: remounting after reset starts with default panel widths.
    const docThree = createMockDocumentFromIndexHtml();
    const appThree = mountApp({
        documentObject: docThree,
        globalObject: { addEventListener() {}, innerHeight: 860, innerWidth: 1344, removeEventListener() {} },
        importPluginModule: async () => panelHostModule,
        transport,
    });
    try {
        await appThree.ready;
        const appShellThree = docThree.getElementById("app-shell");
        assert.equal(appShellThree.style.getPropertyValue("--left-panel-width"), "260px");
        assert.equal(appShellThree.style.getPropertyValue("--right-panel-width"), "264px");
    } finally {
        appThree.dispose();
    }
});

test("GUI framework supports symmetric side panel headers/footers, full viewport replacement, and opt-in titlebar tabs", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const pluginModules = new Map();

    pluginModules.set("mock-plugin://tabbed-plugin/ui/entry.js", {
        activate(context) {
            const disposeLeft = context.shell.registerPanelView("left", {
                icon: "folder",
                id: "left-primary",
                mount(container) {
                    const node = container.ownerDocument.createElement("div");
                    node.textContent = "Left primary body";
                    container.replaceChildren(node);
                },
                order: 10,
                title: "Left primary",
            });
            const disposeLeftFooter = context.shell.registerPanelFooter("left", {
                id: "left-status",
                mount(container) {
                    const span = container.ownerDocument.createElement("span");
                    span.textContent = "Left footer widget";
                    container.replaceChildren(span);
                },
                order: 10,
            });
            const disposeRight = context.shell.registerPanelView("right", {
                icon: "outline",
                id: "right-primary",
                mount(container) {
                    const node = container.ownerDocument.createElement("div");
                    node.textContent = "Right primary body";
                    container.replaceChildren(node);
                },
                order: 10,
                title: "Right primary",
            });
            const disposeRightFooter = context.shell.registerPanelFooter("right", {
                id: "right-status",
                mount(container) {
                    const span = container.ownerDocument.createElement("span");
                    span.textContent = "Right footer widget";
                    container.replaceChildren(span);
                },
                order: 10,
            });
            const disposeRibbon = context.shell.registerRibbonAction({
                icon: "workspace",
                id: "open-tabbed",
                isActive: () => context.shell.getActiveViewportId() === "tabbed-stage",
                onClick() {
                    context.shell.activateViewport("tabbed-stage");
                },
                order: 10,
                title: "Tabbed stage",
            });
            const disposeViewport = context.shell.registerViewport({
                default: true,
                id: "tabbed-stage",
                mount({ container }) {
                    const node = container.ownerDocument.createElement("div");
                    node.textContent = "Tabbed viewport body";
                    container.replaceChildren(node);
                    context.shell.setTabsState({
                        onActivate() {},
                        onClose() {},
                        onNewTab() {},
                        panes: {
                            left: {
                                activeTabId: "tab-1",
                                tabs: [{ id: "tab-1", title: "Alpha" }],
                            },
                        },
                    });
                },
                order: 10,
                splittable: false,
                tabs: true,
                title: "Tabbed stage",
            });
            return {
                dispose() {
                    disposeLeft();
                    disposeLeftFooter();
                    disposeRight();
                    disposeRightFooter();
                    disposeRibbon();
                    disposeViewport();
                },
            };
        },
    });

    pluginModules.set("mock-plugin://board-plugin/ui/board.js", {
        activate(context) {
            const disposeViewport = context.shell.registerViewport({
                id: "kanban-board",
                mount({ container }) {
                    const node = container.ownerDocument.createElement("div");
                    node.textContent = "Custom Kanban board replaces viewport";
                    container.replaceChildren(node);
                    context.shell.setTitlebarTitle("Kanban board");
                },
                order: 20,
                splittable: false,
                tabs: false,
                title: "Kanban board",
            });
            const disposeRibbon = context.shell.registerRibbonAction({
                icon: "template",
                id: "open-kanban",
                isActive: () => context.shell.getActiveViewportId() === "kanban-board",
                onClick() {
                    context.shell.activateViewport("kanban-board");
                },
                order: 20,
                title: "Open Kanban board",
            });
            return {
                dispose() {
                    disposeRibbon();
                    disposeViewport();
                },
            };
        },
    });

    const transport = createSkeletonTransport({
        async listPlugins() {
            return [
                {
                    id: "tabbed-plugin",
                    name: "Tabbed plugin",
                    origin: "core",
                    required: true,
                    riskLevel: "medium",
                    status: "active",
                    ui: { entry: "ui/entry.js", styles: null, tagName: null },
                    uiSlots: [{ default: true, id: "tabbed-stage", region: "viewport", tabs: true, title: "Tabbed stage" }],
                },
                {
                    id: "board-plugin",
                    name: "Board plugin",
                    origin: "external",
                    required: false,
                    riskLevel: "medium",
                    status: "active",
                    ui: { entry: "ui/board.js", styles: null, tagName: null },
                    uiSlots: [{ default: false, id: "kanban-board", region: "viewport", tabs: false, title: "Kanban board" }],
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
        assert.equal(doc.getElementById("left-panel-footer").hidden, false);
        assert.equal(doc.getElementById("right-panel-footer").hidden, false);
        assert.ok(doc.getElementById("left-panel-footer").textContent.includes("Left footer widget"));
        assert.ok(doc.getElementById("right-panel-footer").textContent.includes("Right footer widget"));
        assert.equal(doc.getElementById("titlebar-tabs-group").hidden, false);
        assert.equal(doc.getElementById("tab-list-button").hidden, false);
        assert.ok(doc.getElementById("viewport-host").textContent.includes("Tabbed viewport body"));

        // Switching to the non-tabbed Kanban plugin replaces Region 5 and hides Titlebar tabs.
        const tabbedRibbonBtn = doc.querySelector('[data-ribbon-action-id="open-tabbed"]');
        const kanbanRibbonBtn = doc.querySelector('[data-ribbon-action-id="open-kanban"]');
        assert.ok(tabbedRibbonBtn && kanbanRibbonBtn, "both plugin ribbon app buttons must mount in region 4");
        assert.equal(tabbedRibbonBtn.getAttribute("data-plugin-id"), "tabbed-plugin");
        assert.equal(kanbanRibbonBtn.getAttribute("data-plugin-id"), "board-plugin");
        assert.equal(tabbedRibbonBtn.getAttribute("aria-pressed"), "true");
        assert.equal(kanbanRibbonBtn.getAttribute("aria-pressed"), "false");

        kanbanRibbonBtn.dispatchEvent({ type: "click" });

        const appShell = doc.getElementById("app-shell");
        assert.equal(doc.getElementById("titlebar-tabs-group").hidden, true);
        assert.equal(doc.getElementById("tab-list-button").hidden, true);
        assert.equal(doc.getElementById("titlebar-surface-title").hidden, false);
        assert.equal(doc.getElementById("titlebar-surface-title").textContent, "Kanban board");
        assert.ok(doc.getElementById("viewport-host").textContent.includes("Custom Kanban board replaces viewport"));
        assert.equal(doc.querySelector('[data-ribbon-action-id="open-tabbed"]').getAttribute("aria-pressed"), "false");
        assert.equal(doc.querySelector('[data-ribbon-action-id="open-kanban"]').getAttribute("aria-pressed"), "true");
        assert.equal(appShell.classList.contains("left-panel-collapsed"), true);
        assert.equal(appShell.classList.contains("right-panel-collapsed"), true);
        assert.equal(doc.getElementById("left-panel-toggle-button").disabled, true);
        assert.equal(doc.getElementById("right-panel-toggle-button").disabled, true);
        assert.equal(doc.getElementById("left-panel-footer").hidden, true);
        assert.equal(doc.getElementById("right-panel-footer").hidden, true);

        // Clicking the tabbed plugin's ribbon icon switches Region 5 back and restores Titlebar tabs and panels.
        doc.querySelector('[data-ribbon-action-id="open-tabbed"]').dispatchEvent({ type: "click" });
        assert.equal(doc.getElementById("titlebar-tabs-group").hidden, false);
        assert.equal(doc.getElementById("tab-list-button").hidden, false);
        assert.ok(doc.getElementById("viewport-host").textContent.includes("Tabbed viewport body"));
        assert.equal(doc.querySelector('[data-ribbon-action-id="open-tabbed"]').getAttribute("aria-pressed"), "true");
        assert.equal(doc.querySelector('[data-ribbon-action-id="open-kanban"]').getAttribute("aria-pressed"), "false");
        assert.equal(appShell.classList.contains("left-panel-collapsed"), false);
        assert.equal(appShell.classList.contains("right-panel-collapsed"), false);
        assert.equal(doc.getElementById("left-panel-toggle-button").disabled, false);
        assert.equal(doc.getElementById("right-panel-toggle-button").disabled, false);
        assert.equal(doc.getElementById("left-panel-footer").hidden, false);
        assert.equal(doc.getElementById("right-panel-footer").hidden, false);
    } finally {
        app.dispose();
    }
});

test("skeleton runs cleanly without app-* plugins when only non-slot core plugins such as pdf are loaded", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const importedUrls = [];
    const transport = createSkeletonTransport({
        async listPlugins() {
            return [
                {
                    description: "Displays PDF files inside the workspace.",
                    fileHandlers: [{ extensions: [".pdf"], mimeTypes: ["application/pdf"], mode: "view", priority: 100 }],
                    id: "pdf",
                    name: "PDF viewer",
                    origin: "core",
                    packageFormat: "directory",
                    permissions: ["config:read", "config:write", "file:read", "sync:rules", "wasm:execute"],
                    required: false,
                    riskCategory: "opaque_wasm",
                    riskLabel: "High (WASM)",
                    riskLevel: "high",
                    status: "active",
                    ui: { entry: "ui/pdf-viewer.js", styles: "ui/pdf-viewer.css", tagName: "stratomicon-pdf-viewer" },
                    uiSlots: [],
                    version: "0.1.0",
                    wasmArtifactAvailable: true,
                    wasmCommands: ["inspect_pdf"],
                    wasmDeclared: true,
                    wasmEnabled: true,
                },
            ];
        },
    });

    const app = mountApp({
        documentObject: doc,
        globalObject: { addEventListener() {}, innerHeight: 860, innerWidth: 1344, removeEventListener() {} },
        importPluginModule: async (url) => {
            importedUrls.push(url);
            return {};
        },
        transport,
    });

    try {
        await app.ready;
        assert.deepEqual(
            importedUrls,
            [],
            "file-handler-only plugins must not be auto-activated as shell UI plugins"
        );
        assert.equal(doc.getElementById("titlebar-tabs-group").hidden, true);
        assert.equal(doc.getElementById("tab-list-button").hidden, true);
        assert.equal(doc.getElementById("titlebar-surface-header").hidden, false);
        assert.equal(doc.getElementById("titlebar-surface-title").textContent, "Stratomicon");
        assert.equal(doc.getElementById("ribbon-actions").childNodes.length, 0);
        assert.equal(doc.getElementById("ribbon-bottom-actions").hidden, true);
        assert.equal(doc.getElementById("app-shell").classList.contains("left-panel-collapsed"), true);
        assert.equal(doc.getElementById("app-shell").classList.contains("right-panel-collapsed"), true);
        assert.equal(doc.getElementById("left-panel-toggle-button").disabled, true);
        assert.equal(doc.getElementById("right-panel-toggle-button").disabled, true);
        assert.equal(doc.getElementById("left-panel-body").childNodes.length, 0);
        assert.equal(doc.getElementById("right-panel-body").childNodes.length, 0);
        assert.equal(doc.getElementById("left-panel-footer").hidden, true);
        assert.equal(doc.getElementById("right-panel-footer").hidden, true);
        assert.equal(doc.getElementById("settings-tab-diagnostics"), null);
        assert.equal(doc.getElementById("settings-plugin-nav-section").hidden, true);
        assert.ok(
            doc.getElementById("viewport-host").textContent.includes("Stratomicon shell is running in skeleton mode")
        );

        doc.getElementById("ribbon-settings-button").dispatchEvent({ type: "click" });
        doc.getElementById("settings-tab-plugins").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const pluginsHtml = doc.getElementById("plugins-list-container").textContent;
        assert.ok(pluginsHtml.includes("PDF viewer"), "Settings -> Plugins must list pdf core plugin");
        assert.equal(
            pluginsHtml.includes("Workspace"),
            false,
            "Settings -> Plugins must not list excluded app-base plugin"
        );
        assert.equal(
            pluginsHtml.includes("Diagnostic logs"),
            false,
            "Settings -> Plugins must not list excluded app-log plugin"
        );
    } finally {
        app.dispose();
    }
});

test("Android mobile shell starts with collapsed drawers, enforces mutually exclusive drawers, and closes on viewport tap", async () => {
    const indexHtml = fs.readFileSync(INDEX_HTML_PATH, "utf8");
    const stylesCss = readShellStylesheet();
    assert.ok(
        indexHtml.includes("viewport-fit=cover"),
        "index.html viewport meta must include viewport-fit=cover for Android edge-to-edge"
    );
    assert.ok(
        stylesCss.includes("100dvh"),
        "styles.css must use dynamic viewport height (100dvh) for mobile WebViews"
    );
    assert.ok(
        stylesCss.includes("env(safe-area-inset-top"),
        "styles.css must apply safe-area inset padding for mobile edge-to-edge displays"
    );

    const doc = createMockDocumentFromIndexHtml();
    const transport = createSkeletonTransport({
        async getWindowState() {
            return {
                available: false,
                decorated: true,
                frameMode: "native",
                maximized: false,
                platform: "android",
            };
        },
        async listPlugins() {
            return [
                {
                    active: true,
                    description: "Dual-panel mobile workspace test plugin",
                    enabled: true,
                    id: "mobile-panel-host",
                    name: "Mobile panel host",
                    origin: "core",
                    required: true,
                    ui: { entry: "ui/mobile.js" },
                    uiSlots: [],
                    version: "0.1.0",
                },
            ];
        },
    });

    const mobilePluginModule = {
        activate(context) {
            const disposeLeft = context.shell.registerPanelView("left", {
                icon: "folder",
                id: "left-drawer",
                mount(container) {
                    const node = container.ownerDocument.createElement("div");
                    node.textContent = "Left drawer";
                    container.replaceChildren(node);
                },
                order: 10,
                title: "Left drawer",
            });
            const disposeRight = context.shell.registerPanelView("right", {
                icon: "outline",
                id: "right-drawer",
                mount(container) {
                    const node = container.ownerDocument.createElement("div");
                    node.textContent = "Right drawer";
                    container.replaceChildren(node);
                },
                order: 10,
                title: "Right drawer",
            });
            const disposeViewport = context.shell.registerViewport({
                default: true,
                id: "mobile-viewport",
                mount({ container }) {
                    const node = container.ownerDocument.createElement("div");
                    node.textContent = "Mobile workspace";
                    container.replaceChildren(node);
                },
                order: 10,
                splittable: false,
                tabs: true,
                title: "Mobile workspace",
            });
            return {
                dispose() {
                    disposeLeft();
                    disposeRight();
                    disposeViewport();
                },
            };
        },
    };

    const app = mountApp({
        documentObject: doc,
        globalObject: {
            addEventListener() {},
            innerHeight: 844,
            innerWidth: 390,
            removeEventListener() {},
        },
        importPluginModule: async () => mobilePluginModule,
        transport,
    });

    try {
        await app.ready;
        const appShell = doc.getElementById("app-shell");
        const leftToggle = doc.getElementById("left-panel-toggle-button");
        const rightToggle = doc.getElementById("right-panel-toggle-button");
        const viewport = doc.getElementById("viewport");

        assert.equal(
            appShell.classList.contains("left-panel-collapsed"),
            true,
            "Android mobile shell must start with left drawer collapsed"
        );
        assert.equal(
            appShell.classList.contains("right-panel-collapsed"),
            true,
            "Android mobile shell must start with right drawer collapsed"
        );
        assert.equal(
            doc.getElementById("window-controls").hidden,
            true,
            "desktop window controls must remain hidden on Android"
        );
        assert.equal(
            transport.configWrites.length,
            0,
            "mobile startup drawer collapse must not overwrite persisted desktop panel config"
        );

        leftToggle.dispatchEvent({ type: "click" });
        assert.equal(appShell.classList.contains("left-panel-collapsed"), false);
        assert.equal(appShell.classList.contains("right-panel-collapsed"), true);

        rightToggle.dispatchEvent({ type: "click" });
        assert.equal(
            appShell.classList.contains("left-panel-collapsed"),
            true,
            "opening right drawer on mobile must collapse left drawer to prevent overlap"
        );
        assert.equal(appShell.classList.contains("right-panel-collapsed"), false);

        viewport.dispatchEvent({ target: viewport, type: "mousedown" });
        assert.equal(
            appShell.classList.contains("right-panel-collapsed"),
            true,
            "tapping viewport on mobile must dismiss open overlay drawer"
        );
    } finally {
        app.dispose();
    }
});

test("custom desktop titlebar drags on single click and toggles maximize once on double-click without data-tauri-drag-region conflict", async () => {
    const html = fs.readFileSync(INDEX_HTML_PATH, "utf8");
    assert.equal(
        html.includes("data-tauri-drag-region"),
        false,
        "index.html must not declare data-tauri-drag-region alongside shell titlebar handlers (prevents double-toggle maximize on Windows)"
    );

    const doc = createMockDocumentFromIndexHtml();
    const transport = createSkeletonTransport();
    const app = mountApp({
        documentObject: doc,
        globalObject: { addEventListener() {}, innerHeight: 860, innerWidth: 1344, removeEventListener() {} },
        transport,
    });

    try {
        await app.ready;
        const appShell = doc.getElementById("app-shell");
        const titlebar = doc.getElementById("titlebar");
        const titlebarCenter = doc.getElementById("titlebar-center");
        const maximizeButton = doc.getElementById("window-maximize-button");

        // Primary single-click starts OS window dragging once.
        titlebar.dispatchEvent({ button: 0, detail: 1, target: titlebarCenter, type: "mousedown" });
        await flushMicrotasks();
        assert.deepEqual(transport.windowCalls, ["drag"]);

        // Full double-click sequence (click 1 -> click 2 mousedown -> dblclick) toggles maximize once.
        transport.windowCalls.length = 0;
        let defaultPrevented = false;
        titlebar.dispatchEvent({ button: 0, detail: 1, target: titlebarCenter, type: "mousedown" });
        titlebar.dispatchEvent({
            button: 0,
            detail: 2,
            preventDefault() {
                defaultPrevented = true;
            },
            target: titlebarCenter,
            type: "mousedown",
        });
        titlebar.dispatchEvent({ button: 0, detail: 2, target: titlebarCenter, type: "dblclick" });
        await flushMicrotasks();
        assert.equal(defaultPrevented, true, "second mousedown must prevent accidental text selection");
        assert.deepEqual(
            transport.windowCalls,
            ["drag", "toggle_maximize"],
            "double-click must drag only on first press and toggle maximize exactly once"
        );
        assert.equal(appShell.classList.contains("window-maximized"), true);
        assert.equal(maximizeButton.getAttribute("aria-label"), "Restore window");

        // Second double-click restores window cleanly.
        transport.windowCalls.length = 0;
        titlebar.dispatchEvent({ button: 0, detail: 1, target: titlebarCenter, type: "mousedown" });
        titlebar.dispatchEvent({ button: 0, detail: 2, target: titlebarCenter, type: "mousedown" });
        titlebar.dispatchEvent({ button: 0, detail: 2, target: titlebarCenter, type: "dblclick" });
        await flushMicrotasks();
        assert.deepEqual(transport.windowCalls, ["drag", "toggle_maximize"]);
        assert.equal(appShell.classList.contains("window-maximized"), false);
        assert.equal(maximizeButton.getAttribute("aria-label"), "Maximize window");

        // Triple-click, secondary buttons, and interactive buttons must not drag or maximize via titlebar.
        transport.windowCalls.length = 0;
        titlebar.dispatchEvent({ button: 0, detail: 3, target: titlebarCenter, type: "mousedown" });
        titlebar.dispatchEvent({ button: 2, detail: 2, target: titlebarCenter, type: "mousedown" });
        titlebar.dispatchEvent({ button: 0, detail: 2, target: maximizeButton, type: "mousedown" });
        await flushMicrotasks();
        assert.deepEqual(transport.windowCalls, []);

        // Native OS frame mode disables custom titlebar drag and double-click maximize.
        const frameSelect = doc.getElementById("settings-window-frame-select");
        frameSelect.value = "native";
        frameSelect.dispatchEvent({ type: "change" });
        await flushMicrotasks();
        transport.windowCalls.length = 0;
        titlebar.dispatchEvent({ button: 0, detail: 1, target: titlebarCenter, type: "mousedown" });
        titlebar.dispatchEvent({ button: 0, detail: 2, target: titlebarCenter, type: "mousedown" });
        await flushMicrotasks();
        assert.deepEqual(transport.windowCalls, []);
    } finally {
        app.dispose();
    }
});

test("desktop startup with zero innerWidth (WebView2 early load or minimized) preserves saved left and right sidebar states despite matchMedia max-width", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const transport = createSkeletonTransport({
        async getWindowState() {
            return {
                available: true,
                decorated: false,
                frameMode: "custom",
                maximized: false,
                platform: "windows",
            };
        },
        async listPlugins() {
            return [
                {
                    active: true,
                    description: "Dual-panel desktop workspace test plugin",
                    enabled: true,
                    id: "win-panel-host",
                    name: "Windows panel host",
                    origin: "core",
                    required: true,
                    ui: { entry: "ui/win-panel-host.js" },
                    uiSlots: [],
                    version: "0.1.0",
                },
            ];
        },
    });
    transport.appConfig.left_panel_open = false;
    transport.appConfig.right_panel_open = true;
    transport.workspaceStateByVault.set("/tmp/demo-vault", {
        plugins: {},
        shell: {
            data: {
                activeSideViews: {},
                activeViewportId: "win-viewport",
                panelWidths: { left: 340, right: 290 },
            },
            updatedUtc: "2026-12-22T00:00:00Z",
            version: 1,
        },
    });

    const panelHostModule = {
        activate(context) {
            const disposeLeft = context.shell.registerPanelView("left", {
                icon: "folder",
                id: "left-view",
                mount(container) {
                    container.textContent = "Left";
                },
                order: 10,
                title: "Left",
            });
            const disposeRight = context.shell.registerPanelView("right", {
                icon: "outline",
                id: "right-view",
                mount(container) {
                    container.textContent = "Right";
                },
                order: 10,
                title: "Right",
            });
            const disposeViewport = context.shell.registerViewport({
                default: true,
                id: "win-viewport",
                mount({ container }) {
                    container.textContent = "Workspace";
                },
                order: 10,
                splittable: false,
                tabs: false,
                title: "Workspace",
            });
            return {
                dispose() {
                    disposeLeft();
                    disposeRight();
                    disposeViewport();
                },
            };
        },
    };

    const app = mountApp({
        documentObject: doc,
        globalObject: {
            addEventListener() {},
            innerHeight: 0,
            innerWidth: 0,
            matchMedia(query) {
                return { matches: query.includes("max-width") };
            },
            removeEventListener() {},
        },
        importPluginModule: async () => panelHostModule,
        transport,
    });

    try {
        await app.ready;
        const appShell = doc.getElementById("app-shell");
        assert.equal(
            appShell.classList.contains("left-panel-collapsed"),
            true,
            "saved left_panel_open=false must be restored even when WebView2 starts at innerWidth=0"
        );
        assert.equal(
            appShell.classList.contains("right-panel-collapsed"),
            false,
            "saved right_panel_open=true must not be force-collapsed as mobile when innerWidth=0 on Windows"
        );
        assert.equal(
            appShell.style.getPropertyValue("--left-panel-width"),
            "340px",
            "saved desktop left panel width must apply when starting minimized at innerWidth=0"
        );
    } finally {
        app.dispose();
    }
});

test("left sidebar toggle awaits pending config write before window close, resists stale config_changed, and logs write errors", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const callOrder = [];
    const loggedEvents = [];
    let coreEventListener = null;
    let firstWriteResolver = null;
    let shouldFailNextWrite = false;
    const baseTransport = createSkeletonTransport({
        async listPlugins() {
            return [
                {
                    active: true,
                    description: "Panel host",
                    enabled: true,
                    id: "panel-host",
                    name: "Panel host",
                    origin: "core",
                    required: true,
                    ui: { entry: "ui/panel-host.js" },
                    uiSlots: [],
                    version: "0.1.0",
                },
            ];
        },
    });
    const transport = {
        ...baseTransport,
        async closeWindow() {
            callOrder.push("closeWindow");
            return baseTransport.closeWindow();
        },
        async logEvent(level, subsystem, event, fields, message) {
            loggedEvents.push({ event, fields, level, message, subsystem });
            return { recorded: true };
        },
        setConfigOption(scope, key, value) {
            callOrder.push(`setConfigOption:start:${key}=${value}`);
            if (shouldFailNextWrite) {
                shouldFailNextWrite = false;
                return Promise.reject(new Error("Access is denied (os error 5)"));
            }
            if (firstWriteResolver === null && key === "left_panel_open") {
                return new Promise((resolve) => {
                    firstWriteResolver = async () => {
                        const result = await baseTransport.setConfigOption(scope, key, value);
                        callOrder.push(`setConfigOption:done:${key}=${value}`);
                        resolve(result);
                    };
                });
            }
            return baseTransport.setConfigOption(scope, key, value).then((result) => {
                callOrder.push(`setConfigOption:done:${key}=${value}`);
                return result;
            });
        },
        subscribeEvents(handler) {
            coreEventListener = handler;
            return () => {
                coreEventListener = null;
            };
        },
    };

    const panelHostModule = {
        activate(context) {
            const disposeLeft = context.shell.registerPanelView("left", {
                icon: "folder",
                id: "left-view",
                mount(container) {
                    container.textContent = "Left";
                },
                order: 10,
                title: "Left",
            });
            const disposeViewport = context.shell.registerViewport({
                default: true,
                id: "main-viewport",
                mount({ container }) {
                    container.textContent = "Main";
                },
                order: 10,
                splittable: false,
                tabs: false,
                title: "Main",
            });
            return {
                dispose() {
                    disposeLeft();
                    disposeViewport();
                },
            };
        },
    };

    const app = mountApp({
        documentObject: doc,
        globalObject: { addEventListener() {}, innerHeight: 860, innerWidth: 1344, removeEventListener() {} },
        importPluginModule: async () => panelHostModule,
        transport,
    });

    try {
        await app.ready;
        const appShell = doc.getElementById("app-shell");
        const leftToggle = doc.getElementById("left-panel-toggle-button");

        // Collapse left sidebar -> starts pending config write.
        leftToggle.dispatchEvent({ type: "click" });
        assert.equal(appShell.classList.contains("left-panel-collapsed"), true);

        // Stale config_changed arriving before write commits must not revert local toggle.
        assert.equal(typeof coreEventListener, "function");
        coreEventListener({
            event: { keys: ["theme"], scope: { kind: "module", name: "global" }, type: "config_changed" },
            seq: 2,
            source: "core",
            vaultEpoch: 1,
        });
        await flushMicrotasks();
        assert.equal(
            appShell.classList.contains("left-panel-collapsed"),
            true,
            "stale config_changed must not revert an in-flight left_panel_open toggle"
        );

        // Trigger window close while left_panel_open write is still pending.
        doc.getElementById("window-close-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            callOrder.includes("closeWindow"),
            false,
            "closeWindow must wait for pending left_panel_open persistence"
        );

        await firstWriteResolver();
        await flushMicrotasks();
        assert.deepEqual(callOrder, [
            "setConfigOption:start:left_panel_open=false",
            "setConfigOption:done:left_panel_open=false",
            "closeWindow",
        ]);

        // Write failure must be logged instead of silently swallowed.
        shouldFailNextWrite = true;
        leftToggle.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.ok(
            loggedEvents.some((entry) => entry.event === "shell.panel_config_write_failed"),
            "failed panel config writes must be logged via transport.logEvent"
        );
    } finally {
        app.dispose();
    }
});

test("live desktop window-state-changed events synchronize custom maximize chrome and unsubscribe on dispose", async () => {
    const doc = createMockDocumentFromIndexHtml();
    let windowStateHandler = null;
    let unsubscribed = false;
    const transport = createSkeletonTransport({
        subscribeWindowStateChanged(handler) {
            windowStateHandler = handler;
            return () => {
                unsubscribed = true;
                windowStateHandler = null;
            };
        },
    });
    const app = mountApp({
        documentObject: doc,
        globalObject: { addEventListener() {}, innerHeight: 860, innerWidth: 1344, removeEventListener() {} },
        transport,
    });

    try {
        await app.ready;
        const appShell = doc.getElementById("app-shell");
        const maximizeButton = doc.getElementById("window-maximize-button");
        assert.equal(typeof windowStateHandler, "function");
        assert.equal(appShell.classList.contains("window-maximized"), false);

        windowStateHandler({
            available: true,
            decorated: false,
            frameMode: "custom",
            maximized: true,
            platform: "windows",
        });
        assert.equal(appShell.classList.contains("window-maximized"), true);
        assert.equal(maximizeButton.getAttribute("aria-label"), "Restore window");

        windowStateHandler({
            available: true,
            decorated: false,
            frameMode: "custom",
            maximized: false,
            platform: "windows",
        });
        assert.equal(appShell.classList.contains("window-maximized"), false);
        assert.equal(maximizeButton.getAttribute("aria-label"), "Maximize window");
    } finally {
        app.dispose();
    }
    assert.equal(unsubscribed, true, "dispose must unsubscribe window-state-changed listener");
});
