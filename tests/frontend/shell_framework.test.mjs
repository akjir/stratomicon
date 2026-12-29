// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Integration tests for the 3-Region Tile App Shell skeleton, per-window drawers,
 * multi-window vs single-window plugins, mobile layout policy, and desktop Top Bar chrome.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { mountApp } from "../../frontend/app.js";
import { createShellHost } from "../../frontend/shell/host.js";
import {
    createMockDocumentFromIndexHtml,
    flushMicrotasks,
    INDEX_HTML_PATH,
} from "./helpers/mock_dom.mjs";
import { createSkeletonTransport } from "./helpers/shell_harness.mjs";
import { readShellStylesheet } from "./helpers/shell_styles.mjs";

function createInteractiveGlobal(width = 1344, height = 860, overrides = {}) {
    const listeners = new Map();
    return {
        addEventListener(type, handler) {
            if (!listeners.has(type)) {
                listeners.set(type, new Set());
            }
            listeners.get(type).add(handler);
        },
        dispatchEvent(event) {
            for (const handler of [...(listeners.get(event.type) ?? [])]) {
                handler(event);
            }
        },
        innerHeight: height,
        innerWidth: width,
        removeEventListener(type, handler) {
            listeners.get(type)?.delete(handler);
        },
        ...overrides,
    };
}

test("the native window starts with the dark shell background", () => {
    const configPath = path.resolve(
        path.dirname(INDEX_HTML_PATH),
        "../crates/stratomicon-app/tauri.conf.json"
    );
    const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
    const background = readShellStylesheet().match(/--bg:\s*(#[\da-f]+)/i)[1];
    assert.equal(config.app.windows.find((window) => window.label === "main").backgroundColor, background);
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

test("index.html defines a pure 3-region Tile App Shell skeleton without legacy panels or plugin DOM", () => {
    const html = fs.readFileSync(INDEX_HTML_PATH, "utf8");
    for (const regionId of [
        'id="app-shell"',
        'id="tile-topbar"',
        'id="tile-workspace-strip"',
        'id="tile-ws-add-btn"',
        'id="tile-active-window-pill"',
        'id="tile-mode-toggle-btn"',
        'id="tile-balance-btn"',
        'id="tile-header-mode-btn"',
        'id="topbar-status-slot"',
        'id="tile-ribbon"',
        'id="tile-ribbon-top"',
        'id="tile-ribbon-switcher-btn"',
        'id="tile-ribbon-actions"',
        'id="tile-ribbon-bottom"',
        'id="tile-ribbon-bottom-plugins"',
        'id="ribbon-vault-button"',
        'id="ribbon-settings-button"',
        'id="tile-stage"',
        'id="tile-toast-host"',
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

    assert.ok(
        html.includes('id="tile-header-mode-btn"') &&
            html.indexOf('<option value="pinned" data-i18n="settings.appearance.windowHeadersPinned">') !== -1 &&
            html.indexOf('<option value="pinned" data-i18n="settings.appearance.windowHeadersPinned">') <
                html.indexOf('<option value="auto" data-i18n="settings.appearance.windowHeadersAuto">'),
        "index.html must list pinned window headers as the default option"
    );

    assert.ok(
        html.indexOf('id="tile-ribbon-top"') < html.indexOf('id="tile-ribbon-switcher-btn"') &&
            html.indexOf('id="tile-ribbon-switcher-btn"') < html.indexOf('id="tile-ribbon-actions"'),
        "index.html must place #tile-ribbon-switcher-btn inside #tile-ribbon-top above #tile-ribbon-actions"
    );
    assert.equal(
        html.includes("tile-ribbon-mobile-only"),
        false,
        "index.html must keep #tile-ribbon-switcher-btn visible on all viewports without tile-ribbon-mobile-only"
    );
    assert.ok(
        /<div\s+class="tile-active-window-pill"\s+id="tile-active-window-pill"\s*><\/div>/.test(html),
        "index.html must render #tile-active-window-pill as a passive non-button div without switcher tooltip"
    );

    for (const removedId of [
        'id="status-bar"',
        'id="left-panel"',
        'id="right-panel"',
        'id="titlebar"',
        'id="viewport-host"',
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
        'id="transport-badge"',
        'id="tile-ribbon-balance-btn"',
    ]) {
        assert.equal(
            html.includes(removedId),
            false,
            `index.html skeleton must not include removed or plugin-owned ${removedId}`
        );
    }

    assert.equal(
        html.includes("Ctrl+"),
        false,
        "index.html shell tooltips must not list removed Ctrl+ shortcut alternatives"
    );
    for (const altHint of ["(Alt+P)", "(Alt+M)", "(Alt+H)", "(Alt+B)"]) {
        assert.ok(
            html.includes(altHint),
            `index.html shell tooltip must advertise ${altHint}`
        );
    }

    const doc = createMockDocumentFromIndexHtml();
    const topBarCenter = doc.querySelector(".tile-topbar-center");
    const topBarRight = doc.querySelector(".tile-topbar-right");
    assert.ok(topBarCenter && topBarRight, "index.html must declare center and right top bar clusters");
    assert.equal(
        topBarCenter.querySelector("#tile-mode-toggle-btn"),
        null,
        "layout mode toggle must move out of .tile-topbar-center"
    );
    assert.equal(
        topBarCenter.querySelector("#tile-header-mode-btn"),
        null,
        "header mode toggle must move out of .tile-topbar-center"
    );
    const rightIconButtons = topBarRight.querySelectorAll("button.tile-topbar-icon-btn");
    assert.deepEqual(
        rightIconButtons.map((btn) => btn.id),
        [
            "tile-mode-toggle-btn",
            "tile-balance-btn",
            "tile-header-mode-btn",
            "tile-shortcuts-btn",
            "tile-theme-btn",
        ],
        "top bar right icon buttons must follow logical workspace-layout then utility order"
    );
    assert.equal(
        doc.getElementById("tile-header-mode-btn").getAttribute("aria-pressed"),
        "false",
        "pinned window headers are default and must start unpressed in index.html"
    );
});

test("bare 3-region Tile Shell skeleton operates cleanly with zero plugins, empty launchpad, no plugin settings, and desktop window controls", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const transport = createSkeletonTransport();
    const app = mountApp({
        documentObject: doc,
        globalObject: createInteractiveGlobal(1344, 860),
        transport,
    });

    try {
        await app.ready;
        const appShell = doc.getElementById("app-shell");
        assert.equal(appShell.dataset.breakpoint, "desktop");
        assert.equal(appShell.dataset.ribbonPlacement, "left");
        const headerModeBtn = doc.getElementById("tile-header-mode-btn");
        assert.equal(headerModeBtn.getAttribute("aria-pressed"), "false");
        assert.equal(headerModeBtn.dataset.headerMode, "pinned");
        for (const iconButtonId of [
            "tile-mode-toggle-btn",
            "tile-balance-btn",
            "tile-header-mode-btn",
            "tile-shortcuts-btn",
            "tile-theme-btn",
        ]) {
            const btn = doc.getElementById(iconButtonId);
            assert.ok(btn, `expected top bar icon button #${iconButtonId}`);
            assert.equal(btn.children.length, 1, `#${iconButtonId} must render icon-only`);
            assert.equal(
                btn.children[0].tagName.toLowerCase(),
                "svg",
                `#${iconButtonId} child must be an SVG icon`
            );
            assert.equal(btn.textContent, "", `#${iconButtonId} must not render text labels`);
        }
        assert.equal(doc.getElementById("window-controls").hidden, false);
        assert.equal(doc.getElementById("topbar-status-slot").hidden, true);
        assert.equal(doc.getElementById("tile-ribbon-bottom-plugins").hidden, true);
        assert.ok(
            doc.getElementById("tile-stage").textContent.includes("Workspace 1"),
            "empty stage must render Workspace 1 launchpad"
        );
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

test("Window Shell drawers resize per window session-only, persist in workspace_state.json, and reset cleanly without writing config.nom", async () => {
    const panelHostDescriptor = {
        id: "panel-host",
        name: "Panel host",
        origin: "core",
        required: true,
        riskLevel: "medium",
        status: "active",
        ui: { entry: "ui/panel-host.js", styles: null, tagName: null },
        uiSlots: [
            {
                default: true,
                icon: "workspace",
                id: "stage",
                order: 10,
                placement: "top",
                region: "window",
                title: "Stage",
                windowMode: "multi",
            },
        ],
    };
    const panelHostModule = {
        activate(context) {
            const disposeWindow = context.shell.registerWindowType({
                default: true,
                icon: "workspace",
                id: "panel-host:stage",
                mount({ container, windowShell }) {
                    const node = container.ownerDocument.createElement("div");
                    node.textContent = "Stage body";
                    container.replaceChildren(node);
                    const disposeLeft = windowShell.registerDrawerView("left", {
                        default: true,
                        icon: "folder",
                        id: "nav",
                        mount(drawerContainer) {
                            const div = drawerContainer.ownerDocument.createElement("div");
                            div.textContent = "Nav";
                            drawerContainer.replaceChildren(div);
                        },
                        order: 10,
                        title: "Navigation",
                    });
                    const disposeRight = windowShell.registerDrawerView("right", {
                        default: true,
                        icon: "outline",
                        id: "info",
                        mount(drawerContainer) {
                            const div = drawerContainer.ownerDocument.createElement("div");
                            div.textContent = "Inspector";
                            drawerContainer.replaceChildren(div);
                        },
                        order: 10,
                        title: "Inspector",
                    });
                    return () => {
                        disposeLeft();
                        disposeRight();
                    };
                },
                order: 10,
                placement: "top",
                title: "Stage",
                windowMode: "multi",
            });
            return { dispose: disposeWindow };
        },
    };
    const transport = createSkeletonTransport({
        async listPlugins() {
            return [structuredClone(panelHostDescriptor)];
        },
    });

    // Session 1: open left & right drawers on the window, resize both via pointer drag.
    const docOne = createMockDocumentFromIndexHtml();
    const globalOne = createInteractiveGlobal(1344, 860);
    const appOne = mountApp({
        documentObject: docOne,
        globalObject: globalOne,
        importPluginModule: async () => panelHostModule,
        sessionStateDebounceMs: 0,
        transport,
    });

    try {
        await appOne.ready;
        await flushMicrotasks();
        const tileWin = docOne.querySelector(".tile-window");
        assert.ok(tileWin, "default window must mount");

        tileWin.querySelector(".tile-window-left-toggle").dispatchEvent({ type: "click" });
        tileWin.querySelector(".tile-window-right-toggle").dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const leftHandle = tileWin.querySelector(".tile-drawer-resize-left");
        const rightHandle = tileWin.querySelector(".tile-drawer-resize-right");
        assert.equal(leftHandle.getAttribute("role"), "separator");
        assert.equal(leftHandle.getAttribute("aria-orientation"), "vertical");
        assert.equal(rightHandle.getAttribute("role"), "separator");
        assert.equal(rightHandle.getAttribute("aria-orientation"), "vertical");
        assert.equal(leftHandle.hidden, false);
        assert.equal(rightHandle.hidden, false);
        assert.equal(transport.configWrites.length, 0, "bootstrap must not write redundant config");

        // Drag left drawer handle right by +70px (228 -> 298px).
        leftHandle.dispatchEvent({ button: 0, clientX: 280, clientY: 200, pointerId: 1, type: "pointerdown" });
        globalOne.dispatchEvent({ clientX: 350, clientY: 200, pointerId: 1, type: "pointermove" });
        globalOne.dispatchEvent({ clientX: 350, clientY: 200, pointerId: 1, type: "pointerup" });
        assert.equal(tileWin.style.getPropertyValue("--tile-left-drawer-width"), "298px");

        // Drag right drawer handle left by -64px (236 -> 300px).
        rightHandle.dispatchEvent({ button: 0, clientX: 1080, clientY: 200, pointerId: 2, type: "pointerdown" });
        globalOne.dispatchEvent({ clientX: 1016, clientY: 200, pointerId: 2, type: "pointermove" });
        globalOne.dispatchEvent({ clientX: 1016, clientY: 200, pointerId: 2, type: "pointerup" });
        assert.equal(tileWin.style.getPropertyValue("--tile-right-drawer-width"), "300px");

        assert.equal(
            transport.configWrites.length,
            0,
            "resizing window drawers must never write widths to config.nom"
        );
    } finally {
        appOne.dispose();
        await flushMicrotasks();
    }

    // Session 2: remount fresh App Shell and confirm drawer open state + widths restored from workspace_state.json.
    const docTwo = createMockDocumentFromIndexHtml();
    const appTwo = mountApp({
        documentObject: docTwo,
        globalObject: createInteractiveGlobal(1344, 860),
        importPluginModule: async () => panelHostModule,
        sessionStateDebounceMs: 0,
        transport,
    });

    try {
        await appTwo.ready;
        await flushMicrotasks();
        const tileWinTwo = docTwo.querySelector(".tile-window");
        assert.equal(tileWinTwo.querySelector(".tile-drawer-left").hidden, false);
        assert.equal(tileWinTwo.querySelector(".tile-drawer-right").hidden, false);
        assert.equal(tileWinTwo.style.getPropertyValue("--tile-left-drawer-width"), "298px");
        assert.equal(tileWinTwo.style.getPropertyValue("--tile-right-drawer-width"), "300px");
        assert.equal(transport.configWrites.length, 0);

        // Clicking Reset saved state clears persisted layout and restores default widths cleanly.
        docTwo.getElementById("settings-reset-workspace-state-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const resetWin = docTwo.querySelector(".tile-window");
        assert.equal(resetWin.style.getPropertyValue("--tile-left-drawer-width"), "228px");
        assert.equal(resetWin.style.getPropertyValue("--tile-right-drawer-width"), "236px");
    } finally {
        appTwo.dispose();
    }

    // Session 3: remounting after reset starts with default drawer widths.
    const docThree = createMockDocumentFromIndexHtml();
    const appThree = mountApp({
        documentObject: docThree,
        globalObject: createInteractiveGlobal(1344, 860),
        importPluginModule: async () => panelHostModule,
        sessionStateDebounceMs: 0,
        transport,
    });
    try {
        await appThree.ready;
        await flushMicrotasks();
        const winThree = docThree.querySelector(".tile-window");
        assert.equal(winThree.style.getPropertyValue("--tile-left-drawer-width"), "228px");
        assert.equal(winThree.style.getPropertyValue("--tile-right-drawer-width"), "236px");
    } finally {
        appThree.dispose();
    }
});

test("Tile Shell tiles multi-window and single-window plugins side-by-side with isolated drawers and Undo toast on close", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const pluginModules = new Map();

    pluginModules.set("mock-plugin://tabbed-plugin/ui/entry.js", {
        activate(context) {
            const disposeWin = context.shell.registerWindowType({
                default: true,
                icon: "workspace",
                id: "tabbed-plugin:stage",
                mount({ container, windowShell }) {
                    const node = container.ownerDocument.createElement("div");
                    node.textContent = "Tabbed window body";
                    container.replaceChildren(node);
                    const disposeLeft = windowShell.registerDrawerView("left", {
                        default: true,
                        icon: "folder",
                        id: "left-primary",
                        mount(drawerContainer) {
                            const div = drawerContainer.ownerDocument.createElement("div");
                            div.textContent = "Left primary body";
                            drawerContainer.replaceChildren(div);
                        },
                        order: 10,
                        title: "Left primary",
                    });
                    const disposeRight = windowShell.registerDrawerView("right", {
                        default: true,
                        icon: "outline",
                        id: "right-primary",
                        mount(drawerContainer) {
                            const div = drawerContainer.ownerDocument.createElement("div");
                            div.textContent = "Right primary body";
                            drawerContainer.replaceChildren(div);
                        },
                        order: 10,
                        title: "Right primary",
                    });
                    windowShell.setDrawerOpen("left", true);
                    return () => {
                        disposeLeft();
                        disposeRight();
                    };
                },
                order: 10,
                placement: "top",
                title: "Tabbed stage",
                windowMode: "multi",
            });
            return { dispose: disposeWin };
        },
    });

    pluginModules.set("mock-plugin://board-plugin/ui/board.js", {
        activate(context) {
            const disposeWin = context.shell.registerWindowType({
                icon: "template",
                id: "board-plugin:kanban-board",
                mount({ container, windowShell }) {
                    const node = container.ownerDocument.createElement("div");
                    node.textContent = "Custom Kanban board window";
                    container.replaceChildren(node);
                    const disposeBottom = windowShell.registerDrawerView("bottom", {
                        default: true,
                        icon: "logs",
                        id: "board-activity",
                        mount(drawerContainer) {
                            const div = drawerContainer.ownerDocument.createElement("div");
                            div.textContent = "Board activity drawer";
                            drawerContainer.replaceChildren(div);
                        },
                        order: 10,
                        title: "Activity",
                    });
                    return disposeBottom;
                },
                order: 20,
                placement: "top",
                title: "Kanban board",
                windowMode: "single",
            });
            return { dispose: disposeWin };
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
                    uiSlots: [
                        {
                            default: true,
                            icon: "workspace",
                            id: "stage",
                            order: 10,
                            placement: "top",
                            region: "window",
                            title: "Tabbed stage",
                            windowMode: "multi",
                        },
                    ],
                },
                {
                    id: "board-plugin",
                    name: "Board plugin",
                    origin: "core",
                    required: false,
                    riskLevel: "medium",
                    status: "active",
                    ui: { entry: "ui/board.js", styles: null, tagName: null },
                    uiSlots: [
                        {
                            default: false,
                            icon: "template",
                            id: "kanban-board",
                            order: 20,
                            placement: "top",
                            region: "window",
                            title: "Kanban board",
                            windowMode: "single",
                        },
                    ],
                },
            ];
        },
    });

    const app = mountApp({
        documentObject: doc,
        globalObject: createInteractiveGlobal(1344, 860),
        importPluginModule: async (url) => pluginModules.get(url),
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();

        const tabbedBtn = doc.querySelector('.tile-ribbon-btn[data-type-id="tabbed-plugin:stage"]');
        const kanbanBtn = doc.querySelector('.tile-ribbon-btn[data-type-id="board-plugin:kanban-board"]');
        assert.ok(tabbedBtn && kanbanBtn, "both plugin window launchers must mount in Ribbon");
        assert.equal(doc.querySelectorAll(".tile-window").length, 1);

        // Launch single-window Kanban board -> auto-tiles alongside Tabbed stage with isolated drawers.
        kanbanBtn.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(doc.querySelectorAll(".tile-window").length, 2);
        assert.equal(doc.querySelectorAll(".tile-split-gutter").length, 1);
        assert.ok(doc.getElementById("tile-stage").textContent.includes("Tabbed window body"));
        assert.ok(doc.getElementById("tile-stage").textContent.includes("Custom Kanban board window"));

        // Clicking Top Bar #tile-balance-btn resets unbalanced splits to 0.5 and shows feedback toast.
        const gutter = doc.querySelector(".tile-split-gutter");
        assert.equal(gutter.getAttribute("aria-valuenow"), "50");
        gutter.dispatchEvent({ key: "ArrowRight", shiftKey: true, type: "keydown" });
        assert.equal(
            gutter.getAttribute("aria-valuenow"),
            "60",
            "Shift+ArrowRight on split gutter must unbalance split to 60/40"
        );
        doc.getElementById("tile-balance-btn").dispatchEvent({ type: "click" });
        assert.equal(
            gutter.getAttribute("aria-valuenow"),
            "50",
            "clicking Top Bar #tile-balance-btn must rebalance splits to 50/50"
        );
        assert.ok(
            doc.getElementById("tile-toast-host").textContent.includes("50/50"),
            "balancing splits via Top Bar must show 50/50 confirmation toast"
        );

        // Clicking single-window Kanban launcher again focuses existing window without duplicating it.
        kanbanBtn.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            doc.querySelectorAll('.tile-window[data-type-id="board-plugin:kanban-board"]').length,
            1
        );

        // Clicking multi-window Tabbed launcher spawns a second Tabbed window.
        tabbedBtn.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            doc.querySelectorAll('.tile-window[data-type-id="tabbed-plugin:stage"]').length,
            2
        );

        // Closing Kanban board shows a bottom-right Undo toast that restores it cleanly.
        const kanbanWin = doc.querySelector('.tile-window[data-type-id="board-plugin:kanban-board"]');
        kanbanWin.querySelector(".tile-window-close-btn").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            doc.querySelectorAll('.tile-window[data-type-id="board-plugin:kanban-board"]').length,
            0
        );
        const undoBtn = doc.getElementById("tile-toast-host").querySelector(".tile-toast-undo");
        assert.ok(undoBtn, "closing a window must offer an Undo toast button");
        undoBtn.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            doc.querySelectorAll('.tile-window[data-type-id="board-plugin:kanban-board"]').length,
            1
        );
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
        globalObject: createInteractiveGlobal(1344, 860),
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
        assert.equal(doc.getElementById("tile-ribbon-actions").childNodes.length, 0);
        assert.equal(doc.getElementById("tile-ribbon-bottom-plugins").hidden, true);
        assert.equal(doc.querySelectorAll(".tile-window").length, 0);
        assert.equal(doc.getElementById("settings-tab-diagnostics"), null);
        assert.equal(doc.getElementById("settings-plugin-nav-section").hidden, true);
        assert.ok(doc.getElementById("tile-stage").textContent.includes("Workspace 1"));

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

test("Android mobile shell uses bottom ribbon, auto-maximizes stage, hides OS window controls, and enforces mutually exclusive overlay drawers", async () => {
    const indexHtml = fs.readFileSync(INDEX_HTML_PATH, "utf8");
    const stylesCss = readShellStylesheet();
    assert.ok(
        indexHtml.includes("viewport-fit=cover"),
        "index.html viewport meta must include viewport-fit=cover for Android edge-to-edge"
    );
    assert.ok(
        stylesCss.includes("100dvh"),
        "styles must use dynamic viewport height (100dvh) for mobile WebViews"
    );
    assert.ok(
        stylesCss.includes("env(safe-area-inset-top"),
        "styles must apply safe-area inset padding for mobile edge-to-edge displays"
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
                    description: "Dual-drawer mobile workspace test plugin",
                    enabled: true,
                    id: "mobile-panel-host",
                    name: "Mobile panel host",
                    origin: "core",
                    required: true,
                    ui: { entry: "ui/mobile.js" },
                    uiSlots: [
                        {
                            default: true,
                            icon: "workspace",
                            id: "mobile-window",
                            order: 10,
                            placement: "top",
                            region: "window",
                            title: "Mobile workspace",
                            windowMode: "multi",
                        },
                    ],
                    version: "0.1.0",
                },
            ];
        },
    });

    const mobilePluginModule = {
        activate(context) {
            const disposeWin = context.shell.registerWindowType({
                default: true,
                icon: "workspace",
                id: "mobile-panel-host:mobile-window",
                mount({ container, windowShell }) {
                    const node = container.ownerDocument.createElement("div");
                    node.textContent = "Mobile workspace";
                    container.replaceChildren(node);
                    const disposeLeft = windowShell.registerDrawerView("left", {
                        default: true,
                        icon: "folder",
                        id: "left-drawer",
                        mount(drawerContainer) {
                            const div = drawerContainer.ownerDocument.createElement("div");
                            div.textContent = "Left drawer";
                            drawerContainer.replaceChildren(div);
                        },
                        order: 10,
                        title: "Left drawer",
                    });
                    const disposeRight = windowShell.registerDrawerView("right", {
                        default: true,
                        icon: "outline",
                        id: "right-drawer",
                        mount(drawerContainer) {
                            const div = drawerContainer.ownerDocument.createElement("div");
                            div.textContent = "Right drawer";
                            drawerContainer.replaceChildren(div);
                        },
                        order: 10,
                        title: "Right drawer",
                    });
                    return () => {
                        disposeLeft();
                        disposeRight();
                    };
                },
                order: 10,
                placement: "top",
                title: "Mobile workspace",
                windowMode: "multi",
            });
            return { dispose: disposeWin };
        },
    };

    const app = mountApp({
        documentObject: doc,
        globalObject: createInteractiveGlobal(390, 844),
        importPluginModule: async () => mobilePluginModule,
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();
        const appShell = doc.getElementById("app-shell");
        assert.equal(appShell.dataset.breakpoint, "mobile");
        assert.equal(appShell.dataset.ribbonPlacement, "bottom");
        assert.equal(appShell.dataset.effectiveMode, "maximized-auto");
        assert.equal(
            doc.getElementById("window-controls").hidden,
            true,
            "desktop window controls must remain hidden on Android"
        );
        assert.equal(transport.configWrites.length, 0);

        const win = doc.querySelector(".tile-window");
        assert.equal(win.dataset.headerMode, "touch-bar");
        assert.equal(win.dataset.drawerMode, "overlay");
        assert.equal(win.querySelector(".tile-drawer-left").hidden, true);
        assert.equal(win.querySelector(".tile-drawer-right").hidden, true);

        // Opening left drawer opens left; opening right drawer closes left (mutually exclusive overlay).
        win.querySelector(".tile-window-left-toggle").dispatchEvent({ type: "click" });
        assert.equal(win.querySelector(".tile-drawer-left").hidden, false);
        assert.equal(win.querySelector(".tile-drawer-right").hidden, true);

        win.querySelector(".tile-window-right-toggle").dispatchEvent({ type: "click" });
        assert.equal(
            win.querySelector(".tile-drawer-left").hidden,
            true,
            "opening right overlay drawer must close left overlay drawer"
        );
        assert.equal(win.querySelector(".tile-drawer-right").hidden, false);

        // Clicking overlay scrim dismisses the open overlay drawer cleanly.
        win.querySelector(".tile-drawer-scrim").dispatchEvent({ type: "click" });
        assert.equal(
            win.querySelector(".tile-drawer-right").hidden,
            true,
            "tapping drawer scrim on mobile must dismiss open overlay drawer"
        );
    } finally {
        app.dispose();
    }
});

test("custom desktop Top Bar drags on single click and toggles maximize once on double-click without data-tauri-drag-region conflict", async () => {
    const html = fs.readFileSync(INDEX_HTML_PATH, "utf8");
    assert.equal(
        html.includes("data-tauri-drag-region"),
        false,
        "index.html must not declare data-tauri-drag-region alongside shell top bar handlers"
    );

    const doc = createMockDocumentFromIndexHtml();
    const transport = createSkeletonTransport();
    const app = mountApp({
        documentObject: doc,
        globalObject: createInteractiveGlobal(1344, 860),
        transport,
    });

    try {
        await app.ready;
        const appShell = doc.getElementById("app-shell");
        const topBar = doc.getElementById("tile-topbar");
        const topBarCenter = topBar.querySelector(".tile-topbar-center");
        const maximizeButton = doc.getElementById("window-maximize-button");

        // Primary single-click starts OS window dragging once.
        topBar.dispatchEvent({ button: 0, detail: 1, target: topBarCenter, type: "mousedown" });
        await flushMicrotasks();
        assert.deepEqual(transport.windowCalls, ["drag"]);

        // Full double-click sequence toggles maximize once.
        transport.windowCalls.length = 0;
        let defaultPrevented = false;
        topBar.dispatchEvent({ button: 0, detail: 1, target: topBarCenter, type: "mousedown" });
        topBar.dispatchEvent({
            button: 0,
            detail: 2,
            preventDefault() {
                defaultPrevented = true;
            },
            target: topBarCenter,
            type: "mousedown",
        });
        topBar.dispatchEvent({ button: 0, detail: 2, target: topBarCenter, type: "dblclick" });
        await flushMicrotasks();
        assert.equal(defaultPrevented, true, "second mousedown must prevent accidental text selection");
        assert.deepEqual(
            transport.windowCalls,
            ["drag", "toggle_maximize"],
            "double-click must drag only on first press and toggle maximize exactly once"
        );
        assert.equal(doc.documentElement.dataset.windowMaximized, "true");
        assert.equal(maximizeButton.getAttribute("aria-label"), "Restore window");

        // Second double-click restores window cleanly.
        transport.windowCalls.length = 0;
        topBar.dispatchEvent({ button: 0, detail: 1, target: topBarCenter, type: "mousedown" });
        topBar.dispatchEvent({ button: 0, detail: 2, target: topBarCenter, type: "mousedown" });
        topBar.dispatchEvent({ button: 0, detail: 2, target: topBarCenter, type: "dblclick" });
        await flushMicrotasks();
        assert.deepEqual(transport.windowCalls, ["drag", "toggle_maximize"]);
        assert.equal(doc.documentElement.dataset.windowMaximized, "false");
        assert.equal(maximizeButton.getAttribute("aria-label"), "Maximize window");

        // Triple-click, secondary buttons, and interactive buttons must not drag or maximize via Top Bar.
        transport.windowCalls.length = 0;
        topBar.dispatchEvent({ button: 0, detail: 3, target: topBarCenter, type: "mousedown" });
        topBar.dispatchEvent({ button: 2, detail: 2, target: topBarCenter, type: "mousedown" });
        topBar.dispatchEvent({ button: 0, detail: 2, target: maximizeButton, type: "mousedown" });
        await flushMicrotasks();
        assert.deepEqual(transport.windowCalls, []);

        // Native OS frame mode disables custom Top Bar drag and double-click maximize.
        const frameSelect = doc.getElementById("settings-window-frame-select");
        frameSelect.value = "native";
        frameSelect.dispatchEvent({ type: "change" });
        await flushMicrotasks();
        transport.windowCalls.length = 0;
        topBar.dispatchEvent({ button: 0, detail: 1, target: topBarCenter, type: "mousedown" });
        topBar.dispatchEvent({ button: 0, detail: 2, target: topBarCenter, type: "mousedown" });
        await flushMicrotasks();
        assert.deepEqual(transport.windowCalls, []);
    } finally {
        app.dispose();
    }
});

test("desktop startup with zero innerWidth (WebView2 early load or minimized) preserves saved tiled layout and drawer widths", async () => {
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
                    description: "Desktop workspace test plugin",
                    enabled: true,
                    id: "win-panel-host",
                    name: "Windows panel host",
                    origin: "core",
                    required: true,
                    ui: { entry: "ui/win-panel-host.js" },
                    uiSlots: [
                        {
                            default: true,
                            icon: "workspace",
                            id: "win-viewport",
                            order: 10,
                            placement: "top",
                            region: "window",
                            title: "Workspace",
                            windowMode: "multi",
                        },
                    ],
                    version: "0.1.0",
                },
            ];
        },
    });
    transport.workspaceStateByVault.set("/tmp/demo-vault", {
        plugins: {},
        shell: {
            data: {
                activeWorkspaceId: 1,
                headerVisibility: "auto",
                nextWindowSequence: 2,
                version: 2,
                visibleWorkspaceCount: 5,
                windows: [
                    {
                        dirty: false,
                        drawerState: {
                            activeBottomViewId: null,
                            activeLeftViewId: "left-view",
                            activeRightViewId: "right-view",
                            bottomHeightPx: 180,
                            bottomOpen: false,
                            leftOpen: false,
                            leftWidthPx: 340,
                            rightOpen: true,
                            rightWidthPx: 290,
                        },
                        icon: "workspace",
                        pluginId: "win-panel-host",
                        title: "Workspace",
                        typeId: "win-panel-host:win-viewport",
                        windowId: "win-1",
                        workspaceId: 1,
                    },
                ],
                workspaces: [
                    {
                        focusedWindowId: "win-1",
                        id: 1,
                        label: null,
                        layoutMode: "tiled",
                        mruWindowIds: ["win-1"],
                        nodes: [{ id: "leaf:win-1", type: "leaf", windowId: "win-1" }],
                        rootNodeId: "leaf:win-1",
                    },
                ],
            },
            updatedUtc: "2026-12-22T00:00:00Z",
            version: 2,
        },
    });

    const panelHostModule = {
        activate(context) {
            const disposeWin = context.shell.registerWindowType({
                default: true,
                icon: "workspace",
                id: "win-panel-host:win-viewport",
                mount({ container, windowShell }) {
                    container.textContent = "Workspace";
                    const disposeLeft = windowShell.registerDrawerView("left", {
                        default: true,
                        icon: "folder",
                        id: "left-view",
                        mount(drawerContainer) {
                            drawerContainer.textContent = "Left";
                        },
                        order: 10,
                        title: "Left",
                    });
                    const disposeRight = windowShell.registerDrawerView("right", {
                        default: true,
                        icon: "outline",
                        id: "right-view",
                        mount(drawerContainer) {
                            drawerContainer.textContent = "Right";
                        },
                        order: 10,
                        title: "Right",
                    });
                    return () => {
                        disposeLeft();
                        disposeRight();
                    };
                },
                order: 10,
                placement: "top",
                title: "Workspace",
                windowMode: "multi",
            });
            return { dispose: disposeWin };
        },
    };

    const app = mountApp({
        documentObject: doc,
        globalObject: createInteractiveGlobal(0, 0, {
            matchMedia(query) {
                return { matches: query.includes("max-width") };
            },
        }),
        importPluginModule: async () => panelHostModule,
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();
        const appShell = doc.getElementById("app-shell");
        assert.equal(appShell.dataset.breakpoint, "desktop");
        assert.equal(appShell.dataset.effectiveMode, "tiled");
        const tileWin = doc.querySelector(".tile-window");
        assert.equal(
            tileWin.querySelector(".tile-drawer-left").hidden,
            true,
            "saved leftOpen=false must be restored when WebView2 starts at innerWidth=0"
        );
        assert.equal(
            tileWin.querySelector(".tile-drawer-right").hidden,
            false,
            "saved rightOpen=true must not be force-collapsed as mobile when innerWidth=0 on Windows"
        );
        assert.equal(
            tileWin.style.getPropertyValue("--tile-left-drawer-width"),
            "340px",
            "saved desktop drawer width must apply when starting minimized at innerWidth=0"
        );
    } finally {
        app.dispose();
    }
});

test("window header mode toggle awaits pending config write before window close, resists stale config_changed, and logs write errors", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const callOrder = [];
    const loggedEvents = [];
    let coreEventListener = null;
    let firstWriteResolver = null;
    let shouldFailNextWrite = false;
    const baseTransport = createSkeletonTransport();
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
            if (firstWriteResolver === null && key === "window_header_mode") {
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

    const app = mountApp({
        documentObject: doc,
        globalObject: createInteractiveGlobal(1344, 860),
        transport,
    });

    try {
        await app.ready;
        const headerModeBtn = doc.getElementById("tile-header-mode-btn");
        assert.equal(headerModeBtn.getAttribute("aria-pressed"), "false");
        assert.equal(headerModeBtn.dataset.headerMode, "pinned");
        assert.equal(doc.getElementById("settings-window-header-mode-select").value, "pinned");

        // Toggle header visibility Pinned -> Auto (starts pending config write).
        headerModeBtn.dispatchEvent({ type: "click" });
        assert.equal(headerModeBtn.getAttribute("aria-pressed"), "true");
        assert.equal(headerModeBtn.dataset.headerMode, "auto");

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
            headerModeBtn.getAttribute("aria-pressed"),
            "true",
            "stale config_changed must not revert an in-flight window_header_mode toggle"
        );
        assert.equal(headerModeBtn.dataset.headerMode, "auto");

        // Trigger window close while window_header_mode write is still pending.
        doc.getElementById("window-close-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            callOrder.includes("closeWindow"),
            false,
            "closeWindow must wait for pending window_header_mode persistence"
        );

        await firstWriteResolver();
        await flushMicrotasks();
        assert.deepEqual(callOrder, [
            "setConfigOption:start:window_header_mode=auto",
            "setConfigOption:done:window_header_mode=auto",
            "closeWindow",
        ]);

        // Write failure must be logged instead of silently swallowed.
        shouldFailNextWrite = true;
        headerModeBtn.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.ok(
            loggedEvents.some((entry) => entry.event === "shell.header_mode_config_write_failed"),
            "failed header mode config writes must be logged via transport.logEvent"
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
        globalObject: createInteractiveGlobal(1344, 860),
        transport,
    });

    try {
        await app.ready;
        const appShell = doc.getElementById("app-shell");
        const maximizeButton = doc.getElementById("window-maximize-button");
        assert.equal(typeof windowStateHandler, "function");
        assert.equal(doc.documentElement.dataset.windowMaximized, "false");

        windowStateHandler({
            available: true,
            decorated: false,
            frameMode: "custom",
            maximized: true,
            platform: "windows",
        });
        assert.equal(doc.documentElement.dataset.windowMaximized, "true");
        assert.equal(maximizeButton.getAttribute("aria-label"), "Restore window");

        windowStateHandler({
            available: true,
            decorated: false,
            frameMode: "custom",
            maximized: false,
            platform: "windows",
        });
        assert.equal(doc.documentElement.dataset.windowMaximized, "false");
        assert.equal(maximizeButton.getAttribute("aria-label"), "Maximize window");
    } finally {
        app.dispose();
    }
    assert.equal(unsubscribed, true, "dispose must unsubscribe window-state-changed listener");
});

test("shell host preserves top_bar containers across reconciles, coalesces resize observers via rAF, and tracks theme/language config writes", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const pendingFrames = new Map();
    let nextFrameId = 1;
    let resizeObserverCallback = null;
    let resizeObserverDisconnected = false;
    const cancelledFrames = [];
    const loggedEvents = [];
    const callOrder = [];
    let coreEventListener = null;
    let resolveThemeWrite = null;
    let failNextThemeWrite = false;
    let failNextLanguageWrite = false;
    let statusChild = null;
    let statusParentRef = null;
    let removeChildCallsOnStatusSlot = 0;

    const statusSlot = doc.getElementById("topbar-status-slot");
    const originalReplaceChildren = statusSlot.replaceChildren.bind(statusSlot);
    statusSlot.replaceChildren = (...nodes) => {
        if (statusChild !== null) {
            removeChildCallsOnStatusSlot += 1;
        }
        return originalReplaceChildren(...nodes);
    };

    const baseTransport = createSkeletonTransport({
        async listPlugins() {
            return [
                {
                    active: true,
                    enabled: true,
                    id: "status-host",
                    name: "Status host",
                    origin: "core",
                    required: true,
                    riskLevel: "low",
                    status: "active",
                    ui: { entry: "ui/status.js", styles: null, tagName: null },
                    uiSlots: [
                        {
                            default: true,
                            icon: "workspace",
                            id: "main",
                            order: 10,
                            placement: "top",
                            region: "window",
                            title: "Main",
                            windowMode: "multi",
                        },
                        { id: "pill", order: 10, region: "top_bar", title: "Pill" },
                    ],
                    wasmMode: "none",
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
            if (key === "theme" && failNextThemeWrite) {
                failNextThemeWrite = false;
                return Promise.reject(new Error("Theme write denied"));
            }
            if (key === "language" && failNextLanguageWrite) {
                failNextLanguageWrite = false;
                return Promise.reject(new Error("Language write denied"));
            }
            if (key === "theme" && resolveThemeWrite === "defer") {
                return new Promise((resolve) => {
                    resolveThemeWrite = async () => {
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

    const globalObject = createInteractiveGlobal(1344, 860, {
        ResizeObserver: class MockResizeObserver {
            constructor(callback) {
                resizeObserverCallback = callback;
            }
            disconnect() {
                resizeObserverDisconnected = true;
            }
            observe() {}
        },
        cancelAnimationFrame(frameId) {
            cancelledFrames.push(frameId);
            pendingFrames.delete(frameId);
        },
        requestAnimationFrame(callback) {
            const id = nextFrameId;
            nextFrameId += 1;
            pendingFrames.set(id, callback);
            return id;
        },
    });

    const app = mountApp({
        documentObject: doc,
        globalObject,
        importPluginModule: async () => ({
            activate(context) {
                const unregWin = context.shell.registerWindowType({
                    default: true,
                    id: "status-host:main",
                    mount({ container }) {
                        container.textContent = "Main body";
                    },
                    title: "Main",
                    windowMode: "multi",
                });
                const unregStatus = context.shell.registerTopBarStatusItem({
                    id: "pill",
                    mount(container) {
                        statusParentRef = container;
                        statusChild = container.ownerDocument.createElement("span");
                        statusChild.textContent = "Live pill";
                        container.appendChild(statusChild);
                    },
                });
                return {
                    dispose() {
                        unregStatus();
                        unregWin();
                    },
                };
            },
        }),
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();
        assert.ok(statusChild && statusParentRef);
        assert.equal(statusSlot.contains(statusChild), true);
        const replaceCallsAfterMount = removeChildCallsOnStatusSlot;

        // Regular reconciles (maximize toggle, balance splits, spawn second window, theme toggle) must never detach top_bar items.
        doc.getElementById("tile-mode-toggle-btn").dispatchEvent({ type: "click" });
        doc.getElementById("tile-mode-toggle-btn").dispatchEvent({ type: "click" });
        doc.getElementById("tile-balance-btn").dispatchEvent({ type: "click" });
        doc.querySelector('.tile-ribbon-btn[data-type-id="status-host:main"]').dispatchEvent({
            type: "click",
        });
        assert.equal(
            removeChildCallsOnStatusSlot,
            replaceCallsAfterMount,
            "regular shell reconciles must not re-run top_bar status item replaceChildren"
        );

        // Coalesce dual window resize + ResizeObserver notifications into one requestAnimationFrame pass.
        globalObject.innerWidth = 1100;
        globalObject.dispatchEvent({ type: "resize" });
        resizeObserverCallback?.();
        assert.equal(pendingFrames.size, 1, "resize + ResizeObserver must coalesce into one rAF");
        const [firstFrameId, firstFrameCb] = [...pendingFrames.entries()][0];
        pendingFrames.delete(firstFrameId);
        firstFrameCb();

        // Pending theme write resists stale config_changed and blocks closeWindow until committed.
        resolveThemeWrite = "defer";
        doc.getElementById("tile-theme-btn").dispatchEvent({ type: "click" });
        assert.equal(doc.documentElement.dataset.theme, "light");
        assert.equal(
            removeChildCallsOnStatusSlot,
            replaceCallsAfterMount,
            "theme toggle must update top bar icon without detaching top_bar plugin items"
        );
        coreEventListener({
            event: { keys: ["theme"], scope: { kind: "module", name: "global" }, type: "config_changed" },
            seq: 5,
            source: "core",
            vaultEpoch: 1,
        });
        await flushMicrotasks();
        assert.equal(
            doc.documentElement.dataset.theme,
            "light",
            "stale config_changed must not revert in-flight theme write"
        );

        doc.getElementById("window-close-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            callOrder.includes("closeWindow"),
            false,
            "closeWindow must wait for pending theme config write"
        );
        await resolveThemeWrite();
        await flushMicrotasks();
        assert.ok(callOrder.includes("closeWindow"));

        // Failed theme and language config writes log warnings instead of silently swallowing.
        failNextThemeWrite = true;
        doc.getElementById("tile-theme-btn").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.ok(
            loggedEvents.some((entry) => entry.event === "shell.theme_config_write_failed"),
            "failed theme config write must log warning"
        );

        failNextLanguageWrite = true;
        const langSelect = doc.getElementById("vault-language-select");
        langSelect.value = "de";
        langSelect.dispatchEvent({ type: "change" });
        await flushMicrotasks();
        assert.ok(
            loggedEvents.some((entry) => entry.event === "shell.language_config_write_failed"),
            "failed language config write must log warning"
        );

        // Schedule another resize rAF and dispose before it fires -> must cancel the frame cleanly.
        globalObject.dispatchEvent({ type: "resize" });
        assert.equal(pendingFrames.size, 1);
    } finally {
        app.dispose();
    }
    assert.equal(resizeObserverDisconnected, true);
    assert.equal(cancelledFrames.length, 1, "dispose must cancel pending resize animation frame");
});

test("closeWindowById guards reentrancy and vault epoch changes, and Escape preserves overlay drawers while modals are open", async () => {
    const doc = createMockDocumentFromIndexHtml();
    let canCloseCalls = 0;
    let resolveCanClose = null;
    let coreEventListener = null;

    const transport = createSkeletonTransport({
        async listPlugins() {
            return [
                {
                    active: true,
                    enabled: true,
                    id: "guard-host",
                    name: "Guard host",
                    origin: "core",
                    required: true,
                    riskLevel: "low",
                    status: "active",
                    ui: { entry: "ui/guard.js", styles: null, tagName: null },
                    uiSlots: [
                        {
                            default: true,
                            icon: "workspace",
                            id: "win",
                            order: 10,
                            placement: "top",
                            region: "window",
                            title: "Guarded",
                            windowMode: "multi",
                        },
                    ],
                    wasmMode: "none",
                },
            ];
        },
        subscribeEvents(handler) {
            coreEventListener = handler;
            return () => {
                coreEventListener = null;
            };
        },
    });

    const app = mountApp({
        documentObject: doc,
        globalObject: createInteractiveGlobal(390, 844),
        importPluginModule: async () => ({
            activate(context) {
                const unreg = context.shell.registerWindowType({
                    default: true,
                    id: "guard-host:win",
                    mount({ container, windowShell }) {
                        container.textContent = "Guarded window";
                        windowShell.registerDrawerView("left", {
                            default: true,
                            icon: "folder",
                            id: "nav",
                            mount(drawerContainer) {
                                drawerContainer.textContent = "Drawer nav";
                            },
                            title: "Nav",
                        });
                        windowShell.onBeforeClose(
                            () =>
                                new Promise((resolve) => {
                                    canCloseCalls += 1;
                                    resolveCanClose = resolve;
                                })
                        );
                    },
                    title: "Guarded",
                    windowMode: "multi",
                });
                return { dispose: unreg };
            },
        }),
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();

        const winEl = doc.querySelector(".tile-window");
        assert.ok(winEl);

        // Open overlay drawer, then open Settings modal: Escape must close Settings without closing the background drawer.
        winEl.querySelector(".tile-window-left-toggle").dispatchEvent({ type: "click" });
        assert.equal(winEl.querySelector(".tile-drawer-left").hidden, false);

        doc.getElementById("ribbon-settings-button").dispatchEvent({ type: "click" });
        assert.equal(doc.getElementById("settings-modal").hidden, false);

        doc.dispatchEvent({ key: "Escape", type: "keydown" });
        assert.equal(doc.getElementById("settings-modal").hidden, true);
        assert.equal(
            winEl.querySelector(".tile-drawer-left").hidden,
            false,
            "Escape while Settings modal is open must not close background window overlay drawer"
        );

        // Escape with no modal open now closes the overlay drawer.
        doc.dispatchEvent({ key: "Escape", type: "keydown" });
        assert.equal(winEl.querySelector(".tile-drawer-left").hidden, true);

        // Clicking Close twice while async canClose() is pending must be guarded against reentrancy.
        const closeBtn = winEl.querySelector(".tile-window-close-btn");
        closeBtn.dispatchEvent({ type: "click" });
        closeBtn.dispatchEvent({ type: "click" });
        assert.equal(canCloseCalls, 1, "reentrant closeWindowById must not invoke canClose twice");

        // Advance vault epoch while canClose() is awaiting -> resolving true must not close the window.
        coreEventListener({
            event: { type: "index_health_changed" },
            seq: 9,
            source: "core",
            vaultEpoch: 99,
        });
        resolveCanClose(true);
        await flushMicrotasks();
        assert.equal(
            doc.querySelectorAll(".tile-window").length,
            1,
            "stale closeWindowById after vault epoch change must not close window"
        );
    } finally {
        app.dispose();
    }
});

test("bootstrapShellHost hydrates already-open vault without calling openVault and parallelizes independent bootstrap RPCs", async () => {
    const doc = createMockDocumentFromIndexHtml();
    let openVaultCalls = 0;
    const startedRpcOrder = new Set();
    const resolvers = new Map();
    let gateOpen = false;
    const makeDeferred = (name, value) => {
        startedRpcOrder.add(name);
        if (gateOpen) {
            return Promise.resolve(value);
        }
        return new Promise((resolve) => {
            if (!resolvers.has(name)) {
                resolvers.set(name, []);
            }
            resolvers.get(name).push(() => resolve(value));
        });
    };
    const resolveAll = (name) => {
        for (const fn of resolvers.get(name) ?? []) {
            fn();
        }
    };

    const transport = createSkeletonTransport({
        kind: "http",
        getConfig() {
            return makeDeferred("getConfig", {
                configPath: "/tmp/config.nom",
                modules: {
                    app: { restore_workspace_state: true, window_frame: "native", window_header_mode: "auto" },
                    global: { theme: "dark" },
                    server: { auto_start: false, bind_address: "127.0.0.1:3847", mcp_enabled: true },
                },
                plugins: {},
                rawNom: "",
            });
        },
        getPlatformCapabilities() {
            return makeDeferred("getPlatformCapabilities", {
                externalOpenSupported: false,
                fileChooserSupported: false,
                folderPickerSupported: false,
                iosArchitectedUntested: true,
                platform: "browser",
                revealInExplorerSupported: false,
            });
        },
        async getRuntimeStatus() {
            return {
                applicationName: "Stratomicon",
                coreVersion: "0.2.0",
                eventSeq: 4,
                externalPluginsPath: "/tmp/embedded-vault/.stratomicon/plugins",
                health: "ready",
                mode: "local_vault",
                vaultEpoch: 7,
                vaultPath: "/tmp/embedded-vault",
                vaultState: "open",
            };
        },
        getWindowState() {
            return makeDeferred("getWindowState", {
                available: false,
                decorated: true,
                frameMode: "native",
                maximized: false,
                platform: "browser",
            });
        },
        async listEntities() {
            return [];
        },
        async listFileHandlers() {
            return [];
        },
        async listFolders() {
            return [];
        },
        listPlugins() {
            return makeDeferred("listPlugins", []);
        },
        async listVaultFiles() {
            return [];
        },
        async listVaults() {
            return {
                activeVaultId: "vlt-emb",
                activeVaultPath: "/tmp/embedded-vault",
                vaults: [
                    {
                        id: "vlt-emb",
                        name: "EmbeddedVault",
                        parentPath: "/tmp",
                        path: "/tmp/embedded-vault",
                    },
                ],
            };
        },
        async openVault() {
            openVaultCalls += 1;
            const err = new Error("Vault switching is locked by the desktop app.");
            err.code = "vault_switch_locked_by_app";
            err.status = 409;
            throw err;
        },
    });

    const app = mountApp({
        documentObject: doc,
        globalObject: createInteractiveGlobal(1344, 860),
        transport,
    });

    try {
        await flushMicrotasks();
        assert.deepEqual(
            [...startedRpcOrder].sort(),
            ["getConfig", "getPlatformCapabilities", "getWindowState", "listPlugins"],
            "independent bootstrap RPCs must run concurrently via Promise.all"
        );
        gateOpen = true;
        resolveAll("getWindowState");
        resolveAll("getPlatformCapabilities");
        resolveAll("getConfig");
        resolveAll("listPlugins");

        await app.ready;
        await flushMicrotasks();
        assert.equal(
            openVaultCalls,
            0,
            "bootstrap must hydrate an already-open vault without calling openVault()"
        );
        assert.equal(doc.getElementById("vault-modal").hidden, true);
        assert.equal(
            doc.getElementById("ribbon-vault-button").title,
            "Switch vault (Current: EmbeddedVault)"
        );
    } finally {
        app.dispose();
    }
});

test("ultrawide overflow check uses matching 8px gaps via computeSubtreeMinSize and live gutter drag skips top bar re-render", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const globalObject = createInteractiveGlobal(1644, 900);
    doc.getElementById("tile-stage").setBoundingRect({
        height: 864,
        left: 44,
        top: 36,
        width: 1600,
    });

    const transport = createSkeletonTransport({
        async listPlugins() {
            return [
                {
                    active: true,
                    enabled: true,
                    id: "wide-host",
                    name: "Wide host",
                    origin: "core",
                    required: true,
                    riskLevel: "low",
                    status: "active",
                    ui: { entry: "ui/wide.js", styles: null, tagName: null },
                    uiSlots: [
                        {
                            default: true,
                            icon: "workspace",
                            id: "pane",
                            minWidth: 790,
                            order: 10,
                            placement: "top",
                            region: "window",
                            title: "Pane",
                            windowMode: "multi",
                        },
                    ],
                    wasmMode: "none",
                },
            ];
        },
    });

    const app = mountApp({
        documentObject: doc,
        globalObject,
        importPluginModule: async () => ({
            activate(context) {
                const unreg = context.shell.registerWindowType({
                    default: true,
                    id: "wide-host:pane",
                    minWidth: 790,
                    mount({ container }) {
                        container.textContent = "Wide pane";
                    },
                    title: "Pane",
                    windowMode: "multi",
                });
                return { dispose: unreg };
            },
        }),
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();

        // Spawn a second 790px-min pane at stage width 1600 (viewport 1644 >= 1600 ultrawide):
        // With ultrawide 8px gap + 16px outer gap: required 790 + 790 + 8 = 1588 > inner 1584 -> maximized-auto.
        doc.querySelector('.tile-ribbon-btn[data-type-id="wide-host:pane"]').dispatchEvent({
            type: "click",
        });
        await flushMicrotasks();
        assert.equal(doc.getElementById("app-shell").dataset.breakpoint, "ultrawide");
        assert.equal(
            doc.getElementById("app-shell").dataset.effectiveMode,
            "maximized-auto",
            "ultrawide min-size overflow check must use 8px gaps matching policy"
        );

        // Widen stage so both panes fit tiled, then live-drag gutter and confirm top bar pill nodes are not rebuilt.
        doc.getElementById("tile-stage").setBoundingRect({
            height: 864,
            left: 44,
            top: 36,
            width: 1700,
        });
        globalObject.innerWidth = 1744;
        globalObject.dispatchEvent({ type: "resize" });
        await flushMicrotasks();
        assert.equal(doc.getElementById("app-shell").dataset.effectiveMode, "tiled");

        const gutter = doc.querySelector(".tile-split-gutter");
        assert.ok(gutter, "two tiled ultrawide panes must render a gutter");
        const wsPillBefore = doc.querySelector(".tile-ws-pill");
        gutter.dispatchEvent({
            button: 0,
            clientX: 894,
            clientY: 200,
            pointerId: 1,
            preventDefault() {},
            type: "pointerdown",
        });
        globalObject.dispatchEvent({
            clientX: 940,
            clientY: 200,
            pointerId: 1,
            type: "pointermove",
        });
        assert.equal(
            doc.querySelector(".tile-ws-pill"),
            wsPillBefore,
            "live gutter pointermove must fast-path tilingStage without re-rendering top bar"
        );
        globalObject.dispatchEvent({
            clientX: 940,
            clientY: 200,
            pointerId: 1,
            type: "pointerup",
        });
    } finally {
        app.dispose();
    }
});

test("shell host isolates throwing window mount and onOpenEntity without aborting sibling tiling and clears closingWindowIds on dispose", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const globalObject = createInteractiveGlobal(1344, 860);
    let siblingApi = null;
    let resolveStuckGuard = null;

    const transport = createSkeletonTransport({
        async listPlugins() {
            return [
                {
                    active: true,
                    enabled: true,
                    id: "bad-host",
                    name: "Bad host",
                    origin: "core",
                    required: true,
                    riskLevel: "low",
                    status: "active",
                    ui: { entry: "ui/bad.js", styles: null, tagName: null },
                    uiSlots: [
                        {
                            capabilities: ["nom_entity_host"],
                            default: true,
                            icon: "workspace",
                            id: "bad-host:main",
                            order: 10,
                            placement: "top",
                            region: "window",
                            title: "Bad host",
                            windowMode: "multi",
                        },
                        {
                            icon: "plug",
                            id: "bad-host:broken",
                            order: 20,
                            placement: "top",
                            region: "window",
                            title: "Broken pane",
                            windowMode: "multi",
                        },
                    ],
                    wasmMode: "none",
                },
            ];
        },
    });

    const host = createShellHost({
        documentObject: doc,
        globalObject,
        importPluginModule: async () => ({
            activate(context) {
                siblingApi = context.shell;
                const d1 = context.shell.registerWindowType({
                    capabilities: ["nom_entity_host"],
                    default: true,
                    id: "bad-host:main",
                    mount({ container, windowShell }) {
                        container.textContent = "Healthy main";
                        windowShell.onBeforeClose(
                            () =>
                                new Promise((resolve) => {
                                    resolveStuckGuard = resolve;
                                })
                        );
                    },
                    onOpenEntity() {
                        throw new Error("onOpenEntity boom");
                    },
                    title: "Healthy main",
                    windowMode: "multi",
                });
                const d2 = context.shell.registerWindowType({
                    id: "bad-host:broken",
                    mount() {
                        throw new Error("Broken sibling mount");
                    },
                    title: "Broken pane",
                    windowMode: "multi",
                });
                return {
                    dispose() {
                        d2();
                        d1();
                    },
                };
            },
        }),
    });

    try {
        await host.bootstrap(transport);
        await flushMicrotasks();

        // Spawning broken sibling must not abort reconcile or harm healthy window.
        assert.doesNotThrow(() => {
            doc.querySelector('.tile-ribbon-btn[data-type-id="bad-host:broken"]').click();
        });
        assert.equal(doc.querySelectorAll(".tile-window").length, 2);
        assert.ok(
            doc.querySelector('.tile-window[data-type-id="bad-host:broken"] .plugin-sandbox-error-card'),
            "broken window must show safe inline fallback"
        );

        // openEntity with throwing hostType.onOpenEntity must isolate the error.
        assert.doesNotThrow(() => {
            assert.equal(siblingApi.openEntity("eNtItY0001"), true);
        });

        // Start closing the healthy window (blocks in onBeforeClose), then remove via store -> close resolves false & closingWindowIds clears!
        const mainWinId = siblingApi.getOpenWindows().find((w) => w.typeId === "bad-host:main").windowId;
        const closePromise = siblingApi.closeWindow(mainWinId);
        host.workspaceStore.closeWindow(mainWinId);
        assert.equal(await closePromise, false);
        resolveStuckGuard?.(true);
    } finally {
        host.dispose();
    }
});

test("shell host emits window:focused strictly on (workspaceId, focusedWindowId) changes, cancels drag/drop highlight on structural changes, and cleans up event buckets", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const globalObject = createInteractiveGlobal(1344, 860);
    let dropHandlerCallback = null;
    let shellApi = null;
    const focusedEvents = [];

    const transport = createSkeletonTransport({
        async listPlugins() {
            return [
                {
                    active: true,
                    enabled: true,
                    id: "focus-host",
                    name: "Focus host",
                    origin: "core",
                    required: true,
                    riskLevel: "low",
                    status: "active",
                    ui: { entry: "ui/focus.js", styles: null, tagName: null },
                    uiSlots: [
                        {
                            default: true,
                            icon: "workspace",
                            id: "focus-host:pane",
                            order: 10,
                            placement: "top",
                            region: "window",
                            title: "Pane",
                            windowMode: "multi",
                        },
                    ],
                    wasmMode: "none",
                },
            ];
        },
        subscribeExternalFileDrop(cb) {
            dropHandlerCallback = cb;
            return () => {
                dropHandlerCallback = null;
            };
        },
    });

    const host = createShellHost({
        documentObject: doc,
        globalObject,
        importPluginModule: async () => ({
            activate(context) {
                shellApi = context.shell;
                const d1 = context.shell.registerWindowType({
                    default: true,
                    id: "focus-host:pane",
                    mount({ container }) {
                        container.textContent = "Focus body";
                    },
                    title: "Pane",
                    windowMode: "multi",
                });
                const d2 = context.shell.on("window:focused", (payload) => {
                    focusedEvents.push(payload);
                });
                return {
                    dispose() {
                        d2();
                        d1();
                    },
                };
            },
        }),
    });

    try {
        await host.bootstrap(transport);
        await flushMicrotasks();

        const win1 = host.workspaceStore.getWorkspaceWindows(1)[0];
        assert.ok(win1);
        focusedEvents.length = 0;

        // Renaming or expanding workspace must NOT emit window:focused when (workspaceId, focusedWindowId) is unchanged.
        host.workspaceStore.renameWorkspace(1, "Work");
        host.workspaceStore.expandWorkspaces();
        assert.equal(focusedEvents.length, 0, "rename/expand must not emit spurious window:focused");

        // Spawning win2 changes focusedWindowId -> emits once.
        const win2 = host.workspaceStore.spawnWindow("focus-host:pane");
        assert.deepEqual(focusedEvents.at(-1), { windowId: win2.windowId, workspaceId: 1 });

        // Closing win2 restores focus to win1 -> emits window:focused on window-closed!
        host.workspaceStore.closeWindow(win2.windowId);
        assert.deepEqual(focusedEvents.at(-1), { windowId: win1.windowId, workspaceId: 1 });

        // Undo restores focus to win2 -> emits window:focused on undo!
        host.workspaceStore.undoLastLayoutAction();
        assert.deepEqual(focusedEvents.at(-1), { windowId: win2.windowId, workspaceId: 1 });

        // Active window drag + external drop highlight must cancel/clear on workspace switch.
        const tile1 = doc.querySelector(`.tile-window[data-window-id="${win1.windowId}"]`);
        const dragZone = tile1.querySelector(".tile-window-drag-zone");
        dragZone.dispatchEvent({ button: 0, clientX: 50, clientY: 50, pointerId: 3, type: "pointerdown" });
        globalObject.dispatchEvent({ clientX: 90, clientY: 50, pointerId: 3, type: "pointermove" });
        assert.equal(doc.body.classList.contains("tile-is-dragging"), true);

        dropHandlerCallback?.({ clientX: 100, clientY: 100, type: "over" });
        assert.ok(doc.querySelector(".is-external-drag-over"));

        host.workspaceStore.switchWorkspace(2);
        assert.equal(
            doc.body.classList.contains("tile-is-dragging"),
            false,
            "workspace switch must cancel active tile drag"
        );
        assert.equal(
            doc.querySelector(".is-external-drag-over"),
            null,
            "workspace switch must clear external drop highlight"
        );
        assert.deepEqual(focusedEvents.at(-1), { windowId: null, workspaceId: 2 });

        // shell.on() rejects invalid event names without throwing.
        assert.doesNotThrow(() => {
            const noop1 = shellApi.on("", () => {});
            const noop2 = shellApi.on(null, () => {});
            noop1();
            noop2();
        });
    } finally {
        host.dispose();
    }
});

test("shell host toggles appShell.inert across all modals, moves DOM focus on programmatic/keyboard switches, dismisses popovers on workspace change, and layers Escape cleanly", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const globalObject = createInteractiveGlobal(1344, 860);
    let shellApi = null;
    const inputsByWindow = new Map();

    const transport = createSkeletonTransport({
        async listPlugins() {
            return [
                {
                    active: true,
                    enabled: true,
                    id: "kb-host",
                    name: "Keyboard host",
                    origin: "core",
                    required: true,
                    riskLevel: "low",
                    status: "active",
                    ui: { entry: "ui/kb.js", styles: null, tagName: null },
                    uiSlots: [
                        {
                            default: true,
                            icon: "workspace",
                            id: "kb-host:pane",
                            order: 10,
                            placement: "top",
                            region: "window",
                            title: "Pane",
                            windowMode: "multi",
                        },
                    ],
                    wasmMode: "none",
                },
            ];
        },
    });

    const host = createShellHost({
        documentObject: doc,
        globalObject,
        importPluginModule: async () => ({
            activate(context) {
                shellApi = context.shell;
                const disposeWin = context.shell.registerWindowType({
                    default: true,
                    id: "kb-host:pane",
                    mount({ container, windowId }) {
                        const input = container.ownerDocument.createElement("input");
                        input.dataset.winInput = windowId;
                        container.appendChild(input);
                        inputsByWindow.set(windowId, input);
                    },
                    title: "Pane",
                    windowMode: "multi",
                });
                return { dispose: disposeWin };
            },
        }),
    });

    try {
        await host.bootstrap(transport);
        await flushMicrotasks();

        const appShell = doc.getElementById("app-shell");
        assert.equal(Boolean(appShell.inert), false, "appShell must not be inert when no modal is open");

        const win1 = host.workspaceStore.getWorkspaceWindows(1)[0];
        const win2 = host.workspaceStore.spawnWindow("kb-host:pane");
        const tile1 = doc.querySelector(`.tile-window[data-window-id="${win1.windowId}"]`);
        const tile2 = doc.querySelector(`.tile-window[data-window-id="${win2.windowId}"]`);
        const input1 = inputsByWindow.get(win1.windowId);
        const input2 = inputsByWindow.get(win2.windowId);

        // Focus input in tile 1 (recording lastFocusedDescendant), then keyboard focus switch moves focus into tile 2 and back to input1!
        input1.focus();
        input1.dispatchEvent({ bubbles: true, type: "focusin" });
        host.workspaceStore.focusWindow(win1.windowId);
        assert.equal(doc.activeElement, input1);

        host.workspaceStore.focusWindow(win2.windowId);
        assert.equal(
            tile2.contains(doc.activeElement),
            true,
            "programmatic focus switch must move DOM focus into newly focused tile"
        );
        input2.focus();
        input2.dispatchEvent({ bubbles: true, type: "focusin" });

        // Switch back to win1 -> restores last focused descendant (input1) inside tile 1!
        host.workspaceStore.focusWindow(win1.windowId);
        assert.equal(
            doc.activeElement,
            input1,
            "switching back to a tile must restore its last focused descendant"
        );
        assert.equal(tile1.contains(doc.activeElement), true);

        // Popover dismisses on workspace switch.
        const anchor = doc.createElement("button");
        doc.body.appendChild(anchor);
        shellApi.showPopover({ anchor, mount() {} });
        assert.ok(doc.querySelector(".shell-popover"));
        host.workspaceStore.switchWorkspace(2);
        assert.equal(
            doc.querySelector(".shell-popover"),
            null,
            "workspace change must dismiss active shell popover"
        );
        host.workspaceStore.switchWorkspace(1);

        // appShell.inert toggles true/false across Settings, Vault Manager, Fast Switcher, Shortcuts, and Overlay modals.
        doc.getElementById("ribbon-settings-button").click();
        assert.equal(appShell.inert, true, "opening Settings must set appShell.inert = true");
        // Context menu opened on top of Settings -> Escape closes ONLY context menu, Settings stays open!
        shellApi.showContextMenu(10, 10, [{ label: "Copy" }]);
        doc.dispatchEvent({ key: "Escape", type: "keydown" });
        assert.equal(doc.getElementById("settings-modal").hidden, false);
        assert.equal(appShell.inert, true);
        // Next Escape closes Settings -> appShell.inert becomes false!
        doc.dispatchEvent({ key: "Escape", type: "keydown" });
        assert.equal(doc.getElementById("settings-modal").hidden, true);
        assert.equal(appShell.inert, false, "closing Settings must clear appShell.inert");

        // Fast Switcher sets appShell.inert = true and clears on Escape.
        doc.dispatchEvent({ altKey: true, key: "p", type: "keydown" });
        assert.equal(appShell.inert, true, "Fast Switcher must set appShell.inert = true");
        doc.dispatchEvent({ key: "Escape", type: "keydown" });
        assert.equal(appShell.inert, false, "closing Fast Switcher must clear appShell.inert");

        // Shortcuts modal sets appShell.inert = true and clears on Escape.
        doc.getElementById("tile-shortcuts-btn").click();
        assert.equal(appShell.inert, true, "Shortcuts modal must set appShell.inert = true");
        doc.dispatchEvent({ key: "Escape", type: "keydown" });
        assert.equal(appShell.inert, false, "closing Shortcuts modal must clear appShell.inert");

        // Overlay confirm sets appShell.inert = true and clears on dismiss.
        const confirmPromise = shellApi.showConfirm({ body: "Sure?", title: "Confirm" });
        assert.equal(appShell.inert, true, "Overlay modal must set appShell.inert = true");
        doc.dispatchEvent({ key: "Escape", type: "keydown" });
        assert.equal(await confirmPromise, false);
        assert.equal(appShell.inert, false, "closing Overlay modal must clear appShell.inert");

        // Vault Manager sets appShell.inert = true and clears on Escape.
        doc.getElementById("ribbon-vault-button").click();
        doc.getElementById("vault-switcher-manage-button").click();
        assert.equal(appShell.inert, true, "Vault Manager must set appShell.inert = true");
        doc.dispatchEvent({ key: "Escape", type: "keydown" });
        assert.equal(appShell.inert, false, "closing Vault Manager must clear appShell.inert");
    } finally {
        host.dispose();
    }
});

test("shell host caches stageRect from ResizeObserver contentRect and caches isCoarsePointer from MediaQueryList", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const stageEl = doc.getElementById("tile-stage");
    let stageRectReads = 0;
    stageEl.getBoundingClientRect = () => {
        stageRectReads += 1;
        return { bottom: 836, height: 800, left: 44, right: 1344, top: 36, width: 1300 };
    };

    let resizeObserverCallback = null;
    let matchMediaCalls = 0;
    let coarseChangeListener = null;
    const mockMediaQuery = {
        addEventListener(type, fn) {
            if (type === "change") {
                coarseChangeListener = fn;
            }
        },
        matches: false,
        removeEventListener() {},
    };

    const globalObject = createInteractiveGlobal(1344, 860, {
        ResizeObserver: class MockResizeObserver {
            constructor(cb) {
                resizeObserverCallback = cb;
            }
            disconnect() {}
            observe() {}
        },
        matchMedia() {
            matchMediaCalls += 1;
            return mockMediaQuery;
        },
    });

    const host = createShellHost({
        documentObject: doc,
        globalObject,
    });

    try {
        await host.bootstrap(createSkeletonTransport());
        await flushMicrotasks();

        const readsAfterBootstrap = stageRectReads;
        const matchMediaAfterBootstrap = matchMediaCalls;
        assert.equal(matchMediaAfterBootstrap, 1, "matchMedia must be queried once and cached");

        // Trigger multiple reconciles via ResizeObserver with contentRect -> ZERO getBoundingClientRect or matchMedia calls!
        resizeObserverCallback([{ contentRect: { height: 700, width: 1100 } }]);
        resizeObserverCallback([{ contentRect: { height: 680, width: 1080 } }]);
        assert.equal(
            stageRectReads,
            readsAfterBootstrap,
            "ResizeObserver contentRect updates must not call getBoundingClientRect()"
        );
        assert.equal(
            matchMediaCalls,
            matchMediaAfterBootstrap,
            "reconciles must reuse cached isCoarsePointer without re-calling matchMedia()"
        );

        // Coarse pointer MediaQueryList change updates cached policy without re-calling matchMedia().
        mockMediaQuery.matches = true;
        coarseChangeListener?.({ matches: true });
        assert.equal(matchMediaCalls, matchMediaAfterBootstrap);

        // Window resize invalidates cached stageRect and falls back to getBoundingClientRect() once.
        globalObject.dispatchEvent({ type: "resize" });
        assert.equal(
            stageRectReads,
            readsAfterBootstrap + 1,
            "window resize must invalidate cached stageRect and fall back to getBoundingClientRect()"
        );
    } finally {
        host.dispose();
    }
});

test("Shell windows inherit latest Shell drawer toggle state per window type across opens, closes, duplicates, and restarts", async () => {
    const descriptors = [
        {
            capabilities: ["nom_entity_host"],
            description: "Docs mock",
            id: "mock-docs",
            name: "Mock Docs",
            origin: "core",
            required: true,
            riskLevel: "medium",
            status: "active",
            ui: { entry: "ui/mock-docs.js", styles: null, tagName: null },
            uiSlots: [
                {
                    default: true,
                    icon: "folder",
                    id: "docs",
                    order: 10,
                    placement: "top",
                    region: "window",
                    title: "Docs",
                    windowMode: "multi",
                },
            ],
            version: "0.1.0",
        },
        {
            capabilities: [],
            description: "Notes mock",
            id: "mock-notes",
            name: "Mock Notes",
            origin: "core",
            required: false,
            riskLevel: "medium",
            status: "active",
            ui: { entry: "ui/mock-notes.js", styles: null, tagName: null },
            uiSlots: [
                {
                    default: false,
                    icon: "folder",
                    id: "notes",
                    order: 20,
                    placement: "top",
                    region: "window",
                    title: "Notes",
                    windowMode: "multi",
                },
            ],
            version: "0.1.0",
        },
    ];
    const transport = createSkeletonTransport({
        async listPlugins() {
            return structuredClone(descriptors);
        },
    });

    /** @type {Array<Readonly<WindowShellApi>>} */
    const mountedDocsShells = [];
    const makeDrawerPlugin = (typeId, title, isDefault, captureShells = null) => ({
        activate(context) {
            const disposeWin = context.shell.registerWindowType({
                default: isDefault,
                icon: "folder",
                id: typeId,
                mount({ container, windowShell }) {
                    captureShells?.push(windowShell);
                    container.textContent = title;
                    const disposeLeft = windowShell.registerDrawerView("left", {
                        default: true,
                        icon: "folder",
                        id: "left-view",
                        mount(el) {
                            el.textContent = "Left";
                        },
                        order: 10,
                        title: "Left",
                    });
                    const disposeRight = windowShell.registerDrawerView("right", {
                        default: true,
                        icon: "outline",
                        id: "right-view",
                        mount(el) {
                            el.textContent = "Right";
                        },
                        order: 10,
                        title: "Right",
                    });
                    return () => {
                        disposeLeft();
                        disposeRight();
                    };
                },
                order: isDefault ? 10 : 20,
                placement: "top",
                title,
                windowMode: "multi",
            });
            return { dispose: disposeWin };
        },
    });
    const docsModule = makeDrawerPlugin("mock-docs:docs", "Docs", true, mountedDocsShells);
    const notesModule = makeDrawerPlugin("mock-notes:notes", "Notes", false);
    const importPluginModule = async (url) =>
        String(url).includes("mock-notes") ? notesModule : docsModule;

    const docOne = createMockDocumentFromIndexHtml();
    const appOne = mountApp({
        documentObject: docOne,
        globalObject: createInteractiveGlobal(1800, 900),
        importPluginModule,
        sessionStateDebounceMs: 0,
        transport,
    });
    try {
        await appOne.ready;
        await flushMicrotasks();

        const docsRibbon = docOne.querySelector('.tile-ribbon-btn[data-type-id="mock-docs:docs"]');
        const notesRibbon = docOne.querySelector('.tile-ribbon-btn[data-type-id="mock-notes:notes"]');
        const docsWin1 = docOne.querySelector('.tile-window[data-type-id="mock-docs:docs"]');
        assert.equal(docsWin1.querySelector(".tile-drawer-left").hidden, true);
        assert.equal(docsWin1.querySelector(".tile-drawer-right").hidden, true);

        // Open Left drawer in Docs Window 1 via header toggle -> Docs Window 2 opens with Left open; Notes opens with Left closed.
        docsWin1.querySelector(".tile-window-left-toggle").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(docsWin1.querySelector(".tile-drawer-left").hidden, false);

        docsRibbon.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const docsWindows2 = docOne.querySelectorAll('.tile-window[data-type-id="mock-docs:docs"]');
        assert.equal(docsWindows2.length, 2);
        const docsWin2 = docsWindows2[1];
        assert.equal(docsWin2.querySelector(".tile-drawer-left").hidden, false, "Docs Window 2 must inherit open Left drawer");
        assert.equal(docsWin2.querySelector(".tile-drawer-right").hidden, true);

        notesRibbon.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const notesWin1 = docOne.querySelector('.tile-window[data-type-id="mock-notes:notes"]');
        assert.equal(notesWin1.querySelector(".tile-drawer-left").hidden, true, "Notes must stay independent of Docs drawer toggle");

        // Close Left drawer in Docs Window 2, open Right drawer in Docs Window 1, then close Docs Window 2!
        docsWin2.querySelector(".tile-window-left-toggle").dispatchEvent({ type: "click" });
        docsWin1.querySelector(".tile-window-right-toggle").dispatchEvent({ type: "click" });
        docsWin2.querySelector(".tile-window-close-btn").dispatchEvent({ type: "click" });
        await flushMicrotasks();

        // Focus docsWin1 (which still has Left open), yet last click on Left was CLOSE and last click on Right was OPEN.
        docsWin1.dispatchEvent({ button: 0, type: "pointerdown" });
        await flushMicrotasks();
        assert.equal(docsWin1.querySelector(".tile-drawer-left").hidden, false);

        // Programmatic plugin setDrawerOpen on docsWin1 must NOT override latest Shell toggles.
        mountedDocsShells[0].setDrawerOpen("left", false);
        mountedDocsShells[0].setDrawerOpen("left", true);
        await flushMicrotasks();

        // Duplicate (Alt+D) on docsWin1 (which has Left open) must still inherit last Shell clicks (Left closed, Right open).
        docOne.dispatchEvent({ altKey: true, code: "KeyD", key: "d", preventDefault() {}, type: "keydown" });
        await flushMicrotasks();
        const docsWindowsAfter = docOne.querySelectorAll('.tile-window[data-type-id="mock-docs:docs"]');
        assert.equal(docsWindowsAfter.length, 2, "Alt+D on focused docsWin1 must duplicate a new Docs window");
        const docsWin3 = docsWindowsAfter[docsWindowsAfter.length - 1];
        assert.equal(docsWin3.querySelector(".tile-drawer-left").hidden, true, "Duplicate Docs Window 3 must have Left closed from last click");
        assert.equal(docsWin3.querySelector(".tile-drawer-right").hidden, false, "Duplicate Docs Window 3 must have Right open from last click");

        // Shell keyboard shortcut Alt+[ toggles Left open on focused docsWin3, then window action menu hides Left again.
        docOne.dispatchEvent({ altKey: true, code: "BracketLeft", key: "[", preventDefault() {}, type: "keydown" });
        await flushMicrotasks();
        assert.equal(docsWin3.querySelector(".tile-drawer-left").hidden, false);
        docsWin3.querySelector(".tile-window-menu-btn").dispatchEvent({ stopPropagation() {}, type: "click" });
        const hideLeftMenuItem = docOne
            .querySelectorAll(".tile-action-menu .tile-action-item")
            .find((button) => button.textContent === "Hide left drawer");
        assert.ok(hideLeftMenuItem, "window action menu must offer Hide left drawer");
        hideLeftMenuItem.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(docsWin3.querySelector(".tile-drawer-left").hidden, true);
    } finally {
        appOne.dispose();
        await flushMicrotasks();
    }

    // Session 2: remount fresh App Shell -> persisted lastDrawerOpenStateByType applies to newly spawned windows!
    const docTwo = createMockDocumentFromIndexHtml();
    const appTwo = mountApp({
        documentObject: docTwo,
        globalObject: createInteractiveGlobal(1800, 900),
        importPluginModule,
        sessionStateDebounceMs: 0,
        transport,
    });
    try {
        await appTwo.ready;
        await flushMicrotasks();

        docTwo.querySelector('.tile-ribbon-btn[data-type-id="mock-docs:docs"]').dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const restoredDocs = docTwo.querySelectorAll('.tile-window[data-type-id="mock-docs:docs"]');
        const freshlySpawnedDocs = restoredDocs[restoredDocs.length - 1];
        assert.equal(freshlySpawnedDocs.querySelector(".tile-drawer-left").hidden, true);
        assert.equal(
            freshlySpawnedDocs.querySelector(".tile-drawer-right").hidden,
            false,
            "persisted lastDrawerOpenStateByType must apply after restart"
        );

        // Reset workspace state clears persisted per-type drawer state back to closed defaults.
        docTwo.getElementById("settings-reset-workspace-state-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        docTwo.querySelector('.tile-ribbon-btn[data-type-id="mock-docs:docs"]').dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const postResetDocs = docTwo.querySelectorAll('.tile-window[data-type-id="mock-docs:docs"]');
        const postResetNewWin = postResetDocs[postResetDocs.length - 1];
        assert.equal(postResetNewWin.querySelector(".tile-drawer-right").hidden, true);
    } finally {
        appTwo.dispose();
    }
});

test("Ribbon drag-and-drop persists app.ribbon_order, survives restarts with restore_workspace_state=false, guards stale config snapshots, and drops position when a plugin is disabled", async () => {
    const makeDescriptor = (id, name, icon, order, active = true) => ({
        active,
        enabled: active,
        id,
        name,
        origin: "core",
        required: id === "mock-docs",
        riskLevel: "low",
        status: active ? "active" : "disabled",
        ui: { entry: `ui/${id}.js`, styles: null, tagName: null },
        uiSlots: [
            {
                capabilities: [],
                default: id === "mock-docs",
                icon,
                id: "main",
                minHeight: 180,
                minWidth: 280,
                order,
                placement: "top",
                region: "window",
                title: name,
                windowMode: "multi",
            },
        ],
    });

    let activePlugins = [
        makeDescriptor("mock-docs", "Documents", "file-text", 10, true),
        makeDescriptor("mock-gallery", "Gallery", "image", 20, true),
        makeDescriptor("mock-graph", "Graph", "share-2", 30, true),
    ];
    const importPluginModule = async (url) => ({
        activate(context) {
            const match = activePlugins.find((descriptor) => url.includes(`${descriptor.id}.js`));
            const slot = match.uiSlots[0];
            context.shell.registerWindowType({
                default: slot.default,
                icon: slot.icon,
                id: `${match.id}:${slot.id}`,
                mount(mountContext) {
                    const node = mountContext.documentObject.createElement("div");
                    mountContext.body.appendChild(node);
                },
                order: slot.order,
                placement: slot.placement,
                title: slot.title,
                windowMode: slot.windowMode,
            });
        },
    });

    const coreEventListeners = new Set();
    let eventSeq = 1;
    const baseTransport = createSkeletonTransport();
    baseTransport.appConfig.restore_workspace_state = false;
    baseTransport.appConfig.ribbon_order = [];
    let pendingRibbonWriteGate = null;
    const transport = {
        ...baseTransport,
        async getConfig() {
            const snapshot = await baseTransport.getConfig();
            return {
                ...snapshot,
                modules: {
                    ...snapshot.modules,
                    app: {
                        ...baseTransport.appConfig,
                        ribbon_order: [...baseTransport.appConfig.ribbon_order],
                    },
                },
            };
        },
        async listPlugins() {
            return activePlugins.map((descriptor) => ({ ...descriptor }));
        },
        async setConfigOption(scope, key, value) {
            if (
                pendingRibbonWriteGate !== null &&
                scope?.kind === "module" &&
                scope?.name === "app" &&
                key === "ribbon_order"
            ) {
                await pendingRibbonWriteGate.promise;
            }
            const result = await baseTransport.setConfigOption(scope, key, value);
            if (scope?.kind === "module" && scope?.name === "app" && key === "ribbon_order") {
                baseTransport.appConfig.ribbon_order = Array.isArray(value) ? [...value] : [];
            }
            return result;
        },
        subscribeEvents(listener) {
            coreEventListeners.add(listener);
            return () => coreEventListeners.delete(listener);
        },
    };
    const emitCoreEvent = (event) => {
        eventSeq += 1;
        for (const listener of [...coreEventListeners]) {
            listener({ event, seq: eventSeq, source: "core", vaultEpoch: 1 });
        }
    };

    // Session 1: Drag mock-graph before mock-docs and verify persistence in app.ribbon_order.
    const docOne = createMockDocumentFromIndexHtml();
    const globalOne = createInteractiveGlobal(1344, 860);
    const appOne = mountApp({
        documentObject: docOne,
        globalObject: globalOne,
        importPluginModule,
        transport,
    });
    try {
        await appOne.ready;
        await flushMicrotasks();

        const actionsHost = docOne.getElementById("tile-ribbon-actions");
        const initialButtons = [...actionsHost.children];
        assert.deepEqual(
            initialButtons.map((button) => button.dataset.pluginId),
            ["mock-docs", "mock-gallery", "mock-graph"]
        );
        initialButtons.forEach((button, index) => {
            button.setBoundingRect({
                bottom: index * 40 + 32,
                height: 32,
                left: 6,
                right: 38,
                top: index * 40,
                width: 32,
            });
        });

        pendingRibbonWriteGate = Promise.withResolvers();
        initialButtons[2].dispatchEvent({ button: 0, clientX: 20, clientY: 96, pointerId: 10, type: "pointerdown" });
        globalOne.dispatchEvent({ clientX: 20, clientY: 5, pointerId: 10, type: "pointermove" });
        globalOne.dispatchEvent({ clientX: 20, clientY: 5, pointerId: 10, type: "pointerup" });
        await flushMicrotasks();

        // A stale config_changed arriving while setConfigOption(app.ribbon_order) is in flight must not revert the drag.
        emitCoreEvent({
            keys: ["ribbon_order"],
            scope: { kind: "module", name: "app" },
            type: "config_changed",
        });
        await flushMicrotasks();
        assert.deepEqual(
            [...actionsHost.children].map((button) => button.dataset.pluginId),
            ["mock-graph", "mock-docs", "mock-gallery"],
            "stale config_changed snapshot must not revert an in-flight ribbon drag write"
        );
        pendingRibbonWriteGate.resolve();
        pendingRibbonWriteGate = null;
        await flushMicrotasks();

        assert.deepEqual(
            [...actionsHost.children].map((button) => button.dataset.pluginId),
            ["mock-graph", "mock-docs", "mock-gallery"]
        );
        const ribbonWrite = baseTransport.configWrites.find(
            (entry) => entry.scope?.name === "app" && entry.key === "ribbon_order"
        );
        assert.deepEqual(ribbonWrite?.value, [
            "window:mock-graph:mock-graph:main",
            "window:mock-docs:mock-docs:main",
            "window:mock-gallery:mock-gallery:main",
        ]);
    } finally {
        appOne.dispose();
        await flushMicrotasks();
    }

    // Session 2: Restart with restore_workspace_state=false -> saved ribbon_order restores cleanly.
    const docTwo = createMockDocumentFromIndexHtml();
    const globalTwo = createInteractiveGlobal(1344, 860);
    const appTwo = mountApp({
        documentObject: docTwo,
        globalObject: globalTwo,
        importPluginModule,
        transport,
    });
    try {
        await appTwo.ready;
        await flushMicrotasks();

        const actionsHost = docTwo.getElementById("tile-ribbon-actions");
        assert.deepEqual(
            [...actionsHost.children].map((button) => button.dataset.pluginId),
            ["mock-graph", "mock-docs", "mock-gallery"],
            "app.ribbon_order must restore across restarts even when restore_workspace_state is false"
        );

        // Disabling mock-graph prunes its saved order; re-enabling places it at default trailing order.
        activePlugins = [
            makeDescriptor("mock-docs", "Documents", "file-text", 10, true),
            makeDescriptor("mock-gallery", "Gallery", "image", 20, true),
            makeDescriptor("mock-graph", "Graph", "share-2", 30, false),
        ];
        baseTransport.appConfig.ribbon_order = [
            "window:mock-docs:mock-docs:main",
            "window:mock-gallery:mock-gallery:main",
        ];
        emitCoreEvent({
            keys: ["ribbon_order"],
            scope: { kind: "module", name: "app" },
            type: "config_changed",
        });
        emitCoreEvent({ type: "plugins_changed" });
        await flushMicrotasks();
        assert.deepEqual(
            [...actionsHost.children].map((button) => button.dataset.pluginId),
            ["mock-docs", "mock-gallery"]
        );

        activePlugins = [
            makeDescriptor("mock-docs", "Documents", "file-text", 10, true),
            makeDescriptor("mock-gallery", "Gallery", "image", 20, true),
            makeDescriptor("mock-graph", "Graph", "share-2", 30, true),
        ];
        emitCoreEvent({ type: "plugins_changed" });
        await flushMicrotasks();
        assert.deepEqual(
            [...actionsHost.children].map((button) => button.dataset.pluginId),
            ["mock-docs", "mock-gallery", "mock-graph"],
            "re-enabling a previously disabled plugin must not restore its deleted custom ribbon position"
        );
    } finally {
        appTwo.dispose();
    }
});

test("app.window_hover_focus hydrates from config, guards in-flight writes against stale config_changed, and logs write failures", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const baseTransport = createSkeletonTransport();
    baseTransport.appConfig.window_hover_focus = true;

    let coreEventListener = null;
    let pendingWriteResolver = null;
    let shouldFailNextWrite = false;
    const loggedEvents = [];
    const transport = {
        ...baseTransport,
        async logEvent(level, subsystem, event, fields, message) {
            loggedEvents.push({ event, fields, level, message, subsystem });
            return { recorded: true };
        },
        setConfigOption(scope, key, value) {
            if (shouldFailNextWrite) {
                shouldFailNextWrite = false;
                return Promise.reject(new Error("Disk full"));
            }
            if (pendingWriteResolver === null && key === "window_hover_focus") {
                return new Promise((resolve) => {
                    pendingWriteResolver = async () => {
                        const result = await baseTransport.setConfigOption(scope, key, value);
                        resolve(result);
                    };
                });
            }
            return baseTransport.setConfigOption(scope, key, value);
        },
        subscribeEvents(handler) {
            coreEventListener = handler;
            return () => {
                coreEventListener = null;
            };
        },
    };

    const app = mountApp({
        documentObject: doc,
        globalObject: createInteractiveGlobal(1344, 860),
        transport,
    });
    try {
        await app.ready;
        const checkbox = doc.getElementById("settings-window-hover-focus-checkbox");
        assert.ok(checkbox, "hover-to-focus Settings checkbox must exist");
        assert.equal(checkbox.checked, true, "checkbox must hydrate true from config.nom");

        // Toggle off (starts in-flight write); stale config_changed must not revert checkbox to true.
        checkbox.checked = false;
        checkbox.dispatchEvent({ type: "change" });
        assert.equal(typeof coreEventListener, "function");
        coreEventListener({
            event: { keys: ["theme"], scope: { kind: "module", name: "global" }, type: "config_changed" },
            seq: 2,
            source: "core",
            vaultEpoch: 1,
        });
        await flushMicrotasks();
        assert.equal(
            checkbox.checked,
            false,
            "stale config_changed must not revert an in-flight window_hover_focus toggle"
        );

        await pendingWriteResolver();
        await flushMicrotasks();

        // External config_changed updating window_hover_focus to true synchronizes the checkbox live.
        baseTransport.appConfig.window_hover_focus = true;
        coreEventListener({
            event: {
                keys: ["window_hover_focus"],
                scope: { kind: "module", name: "app" },
                type: "config_changed",
            },
            seq: 3,
            source: "core",
            vaultEpoch: 1,
        });
        await flushMicrotasks();
        assert.equal(
            checkbox.checked,
            true,
            "external config_changed must update hover-to-focus checkbox live"
        );

        // Write failure must be logged via transport.logEvent.
        shouldFailNextWrite = true;
        checkbox.checked = false;
        checkbox.dispatchEvent({ type: "change" });
        await flushMicrotasks();
        assert.ok(
            loggedEvents.some((entry) => entry.event === "shell.window_hover_focus_config_write_failed"),
            "failed window_hover_focus config writes must be logged via transport.logEvent"
        );
    } finally {
        app.dispose();
    }
});
