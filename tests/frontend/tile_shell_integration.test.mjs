// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import * as appLogPluginModule from "../../plugins/core/app-log/ui/app-log.js";
import {
    CORE_DESIGN_ENTITY_ID,
    createAppBasePluginDescriptor,
    createFakeTransport,
    mountApp,
} from "./helpers/app_base_harness.mjs";
import {
    REPOSITORY_ROOT,
    createMockDocumentFromIndexHtml,
    createMockGlobalObject,
    flushMicrotasks,
} from "./helpers/mock_dom.mjs";
import {
    createSandboxTestHarness,
    settleSandboxMessages,
} from "./helpers/sandbox_bridge.mjs";

const MOCK_EXTERNAL_DIR = path.join(REPOSITORY_ROOT, "plugins", "examples", "mock-external");

function createAppLogDescriptor() {
    return {
        active: true,
        blockHandlers: [],
        description: "Core diagnostic log viewer.",
        enabled: true,
        entityHandlers: [],
        fileHandlers: [],
        globalReadDomains: ["global", "logging"],
        globalWriteDomains: ["logging"],
        id: "app-log",
        name: "Logs",
        origin: "core",
        packageFormat: "directory",
        permissions: ["settings:read", "settings:write", "log:read", "log:manage"],
        required: true,
        riskCategory: "inspectable_script",
        riskLabel: "Medium",
        riskLevel: "medium",
        rulesetFiles: [],
        status: "active",
        sync: null,
        ui: {
            entry: "ui/app-log.js",
            styles: "ui/app-log.css",
            tagName: null,
        },
        uiSlots: [
            {
                id: "log-viewer",
                order: 90,
                placement: "bottom",
                region: "window",
                title: "Diagnostic logs",
                windowMode: "single",
            },
            {
                id: "diagnostics",
                order: 35,
                region: "settings",
                title: "Diagnostics",
            },
        ],
        vaultSeeds: [],
        version: "0.1.0",
        wasmArtifactAvailable: false,
        wasmCommands: [],
        wasmDeclared: false,
        wasmEnabled: false,
    };
}

function createMockExternalDescriptor() {
    return {
        active: true,
        blockHandlers: [],
        description: "External sandboxed example plugin.",
        enabled: true,
        entityHandlers: [],
        fileHandlers: [],
        id: "mock-external",
        name: "Mock external",
        origin: "external",
        packageFormat: "directory",
        permissions: ["settings:read", "settings:write"],
        required: false,
        riskCategory: "external_script",
        riskLabel: "Medium",
        riskLevel: "medium",
        rulesetFiles: [],
        status: "active",
        sync: null,
        ui: {
            entry: "ui/mock-external.js",
            styles: "ui/mock-external.css",
            tagName: null,
        },
        uiSlots: [
            {
                id: "mock-panel",
                order: 50,
                placement: "top",
                region: "window",
                title: "Mock external",
                windowMode: "multi",
            },
            {
                id: "mock-external-settings",
                order: 60,
                region: "settings",
                title: "Mock external",
            },
        ],
        vaultSeeds: [],
        version: "0.1.0",
        wasmArtifactAvailable: false,
        wasmCommands: [],
        wasmDeclared: false,
        wasmEnabled: false,
    };
}

async function createProductionTileShellHarness(harnessOptions = {}) {
    const documentObject = createMockDocumentFromIndexHtml();
    const baseGlobal = createMockGlobalObject({
        document: documentObject,
        innerHeight: 860,
        innerWidth: 1404,
        matchMedia: () => ({ matches: false }),
    });
    const mockExternalModule = await import("../../plugins/examples/mock-external/ui/mock-external.js");
    const sandboxBridge = createSandboxTestHarness({
        baseGlobal,
        modulesByPluginId: {
            "mock-external": mockExternalModule,
        },
    });
    const globalObject = sandboxBridge.globalObject;

    const stage = documentObject.getElementById("tile-stage");
    let stageWidth = 1360;
    let stageHeight = 824;
    stage.getBoundingClientRect = () => ({
        bottom: stageHeight + 36,
        height: stageHeight,
        left: 44,
        right: stageWidth + 44,
        top: 36,
        width: stageWidth,
    });

    const baseTransport = createFakeTransport({
        extraPlugins: [
            createAppLogDescriptor(),
            createMockExternalDescriptor(),
            {
                active: true,
                blockHandlers: [],
                description: "Sibling test plugin probing shell.openEntity routing.",
                enabled: true,
                entityHandlers: [],
                fileHandlers: [],
                id: "test-probe",
                name: "Test probe",
                origin: "core",
                packageFormat: "directory",
                permissions: [],
                required: false,
                riskCategory: "inspectable_script",
                riskLabel: "Low",
                riskLevel: "low",
                rulesetFiles: [],
                status: "active",
                sync: null,
                ui: { entry: "ui/probe.js", styles: null, tagName: null },
                uiSlots: [],
                vaultSeeds: [],
                version: "0.1.0",
                wasmArtifactAvailable: false,
                wasmCommands: [],
                wasmDeclared: false,
                wasmEnabled: false,
            },
        ],
    });
    let siblingShell = null;
    const configWrites = [];
    let appHeaderMode = "pinned";
    let appHoverFocus = false;
    let loggingEnabled = true;

    const transport = {
        ...baseTransport,
        async clearLogs() {
            return { deletedFiles: 0 };
        },
        async getSettings() {
            const settings = await baseTransport.getSettings();
            const appEntries = {
                restore_workspace_state: true,
                window_frame: "custom",
                window_header_mode: appHeaderMode,
                window_hover_focus: appHoverFocus,
            };
            const globalEntries = { theme: "dark" };
            const loggingEntries = {
                enabled: loggingEnabled,
                include_plugins: true,
                level: "info",
            };
            settings.device.global.app = { ...appEntries };
            settings.device.global.global = { ...globalEntries };
            settings.device.global.logging = { ...loggingEntries };
            settings.effective.global.app = { ...appEntries };
            settings.effective.global.global = { ...globalEntries };
            settings.effective.global.logging = { ...loggingEntries };
            return settings;
        },
        async getLogStatus() {
            return {
                activeFilePath: "/tmp/logs/2026-12-24.log",
                enabled: loggingEnabled,
                level: "info",
                logDirectory: "/tmp/logs",
                retainedFiles: 1,
                totalSizeBytes: 512,
            };
        },
        async getWindowState() {
            return {
                available: true,
                decorated: false,
                frameMode: "custom",
                maximized: false,
                platform: "linux",
            };
        },
        async listPlugins() {
            return [
                createAppBasePluginDescriptor(),
                createAppLogDescriptor(),
                createMockExternalDescriptor(),
                {
                    active: true,
                    blockHandlers: [],
                    description: "Sibling test plugin probing shell.openEntity routing.",
                    enabled: true,
                    entityHandlers: [],
                    fileHandlers: [],
                    id: "test-probe",
                    name: "Test probe",
                    origin: "core",
                    packageFormat: "directory",
                    permissions: [],
                    required: false,
                    riskCategory: "inspectable_script",
                    riskLabel: "Low",
                    riskLevel: "low",
                    rulesetFiles: [],
                    status: "active",
                    sync: null,
                    ui: { entry: "ui/probe.js", styles: null, tagName: null },
                    uiSlots: [],
                    vaultSeeds: [],
                    version: "0.1.0",
                    wasmArtifactAvailable: false,
                    wasmCommands: [],
                    wasmDeclared: false,
                    wasmEnabled: false,
                },
            ];
        },
        async pluginSettingsGet(request) {
            if (request?.scope?.kind === "global" && request?.scope?.name === "logging") {
                const section = { enabled: loggingEnabled, include_plugins: true, level: "info" };
                const view = request.view ?? "effective";
                if (typeof request.key === "string" && request.key.length > 0) {
                    return { entries: {}, value: section[request.key] ?? null, view };
                }
                return { entries: section, value: null, view };
            }
            return baseTransport.pluginSettingsGet(request);
        },
        async pluginGetLogs() {
            return {
                activeFileName: "2026-12-24.log",
                activeFilePath: "/tmp/logs/2026-12-24.log",
                enabled: loggingEnabled,
                errorCount: 0,
                headerSummary: "Diagnostic log session",
                includePlugins: true,
                lines: [
                    {
                        isHeader: false,
                        level: "info",
                        sourceLabel: "CORE",
                        text: "2026-12-24T10:00:00Z INFO [CORE] Tile shell ready.",
                    },
                ],
                metadata: {
                    appVersion: "0.1.0",
                    includePlugins: true,
                    minimumLevel: "info",
                    platform: "linux",
                    sessionStartUtc: "2026-12-24T10:00:00Z",
                    vaultId: "vault-1",
                },
                minimumLevel: "info",
                pluginSources: [],
                revision: 1,
                totalEntries: 1,
                warningCount: 0,
            };
        },
        async queryLogs() {
            return {
                entries: [
                    {
                        level: "info",
                        message: "Tile shell ready.",
                        tag: "CORE",
                        timestampUtc: "2026-12-24T10:00:00Z",
                    },
                ],
                hasMore: false,
                totalMatched: 1,
            };
        },
        async settingsSet(request) {
            const { bucket, key, scope, value } = request;
            configWrites.push({ bucket, key, scope, value });
            if (scope?.kind === "global" && scope?.name === "app" && key === "window_header_mode") {
                appHeaderMode = value;
            }
            if (scope?.kind === "global" && scope?.name === "app" && key === "window_hover_focus") {
                appHoverFocus = Boolean(value);
            }
            if (scope?.kind === "global" && scope?.name === "logging" && key === "enabled") {
                loggingEnabled = Boolean(value);
            }
            return baseTransport.settingsSet(request);
        },
    };

    const app = mountApp({
        documentObject,
        fetchPluginAssetText: async (assetUrl) => {
            const match = String(assetUrl ?? "").match(/^mock-plugin:\/\/mock-external\/(.+)$/);
            if (match) {
                return fs.readFileSync(path.join(MOCK_EXTERNAL_DIR, match[1]), "utf8");
            }
            return sandboxBridge.fetchPluginAssetText(assetUrl);
        },
        globalObject,
        now: harnessOptions.now,
        onSandboxIframeMounted: sandboxBridge.onSandboxIframeMounted,
        pluginModules: {
            "mock-plugin://app-log/ui/app-log.js": appLogPluginModule,
            "mock-plugin://test-probe/ui/probe.js": {
                activate(context) {
                    siblingShell = context.shell;
                    return { dispose() {} };
                },
            },
        },
        transport,
    });
    await app.ready;
    await flushMicrotasks();

    const setViewportSize = (nextInnerWidth, nextInnerHeight) => {
        globalObject.innerWidth = nextInnerWidth;
        globalObject.innerHeight = nextInnerHeight;
        stageWidth = nextInnerWidth < 640 ? nextInnerWidth : nextInnerWidth - 44;
        stageHeight = nextInnerHeight - 36;
        globalObject.dispatchEvent({ type: "resize" });
    };

    return {
        app,
        appShell: documentObject.getElementById("app-shell"),
        configWrites,
        documentObject,
        globalObject,
        sandboxBridge,
        setViewportSize,
        siblingShell,
        stage,
        transport,
    };
}

test("production 3-region Tile Shell boots with fixed workspaces 1..5, multi/single-window cardinality, and flat zero-reparent sandboxed iframes", async () => {
    const { app, appShell, documentObject, stage } = await createProductionTileShellHarness();
    try {
        const wsPills = documentObject.querySelectorAll(".tile-ws-pill");
        assert.equal(wsPills.length, 5, "Top Bar starts with 5 fixed workspace slots");
        assert.equal(appShell.dataset.effectiveMode, "tiled");
        assert.equal(appShell.dataset.ribbonPlacement, "left");

        // Primary default app-base window is already mounted in Workspace 1.
        assert.equal(
            stage.querySelectorAll('.tile-window[data-type-id="app-docs:documents"]').length,
            1
        );

        // Launch a second app-base window (multi-window plugin) from the Ribbon via Ctrl+Click.
        const appBaseRibbonBtn = documentObject.querySelector(
            '.tile-ribbon-btn[data-type-id="app-docs:documents"]'
        );
        assert.ok(appBaseRibbonBtn);
        appBaseRibbonBtn.dispatchEvent({ ctrlKey: true, type: "click" });
        await flushMicrotasks();
        assert.equal(
            stage.querySelectorAll('.tile-window[data-type-id="app-docs:documents"]').length,
            2,
            "Multi-window app-base plugin spawns a second tiled window"
        );

        // Launch sandboxed external plugin from Ribbon; verify strict iframe sandbox attributes.
        const mockExtRibbonBtn = documentObject.querySelector(
            '.tile-ribbon-btn[data-type-id="mock-external:mock-panel"]'
        );
        assert.ok(mockExtRibbonBtn);
        mockExtRibbonBtn.click();
        await settleSandboxMessages();
        await flushMicrotasks();

        const iframeBefore = stage.querySelector("iframe");
        assert.ok(iframeBefore, "External JS plugin mounts inside a sandboxed iframe");
        assert.equal(iframeBefore.getAttribute("sandbox"), "allow-scripts");
        assert.equal(iframeBefore.getAttribute("referrerpolicy"), "no-referrer");

        // Launch single-window app-log in Workspace 1, switch to Workspace 2, and relaunch.
        const appLogRibbonBtn = documentObject.querySelector(
            '.tile-ribbon-btn[data-type-id="app-log:log-viewer"]'
        );
        assert.ok(appLogRibbonBtn, "app-log bottom ribbon launcher is visible when logging enabled");
        appLogRibbonBtn.click();
        await flushMicrotasks();
        assert.equal(
            stage.querySelectorAll('.tile-window[data-type-id="app-log:log-viewer"]').length,
            1
        );

        // Switch to Workspace 2 via Alt+2, then click app-log ribbon launcher -> must jump back to WS 1 without spawning a 2nd window.
        documentObject.dispatchEvent({ altKey: true, code: "Digit2", key: "2", type: "keydown" });
        await flushMicrotasks();
        assert.equal(
            documentObject.querySelectorAll(".tile-ws-pill")[1].getAttribute("aria-selected"),
            "true"
        );

        const appLogRibbonBtnWs2 = documentObject.querySelector(
            '.tile-ribbon-btn[data-type-id="app-log:log-viewer"]'
        );
        appLogRibbonBtnWs2.click();
        await flushMicrotasks();
        assert.equal(
            documentObject.querySelectorAll(".tile-ws-pill")[0].getAttribute("aria-selected"),
            "true",
            "Single-window app-log focuses its existing instance on Workspace 1"
        );
        assert.equal(
            stage.querySelectorAll('.tile-window[data-type-id="app-log:log-viewer"]').length,
            1,
            "Single-window app-log never spawns a second instance"
        );

        // Toggle Maximum Mode (Alt+M), flip axis (Alt+R), balance splits (Alt+B): iframe node must never reparent!
        documentObject.dispatchEvent({ altKey: true, key: "m", type: "keydown" });
        assert.equal(appShell.dataset.effectiveMode, "maximized-user");
        documentObject.dispatchEvent({ altKey: true, key: "m", type: "keydown" });
        assert.equal(appShell.dataset.effectiveMode, "tiled");
        documentObject.dispatchEvent({ altKey: true, key: "r", type: "keydown" });
        documentObject.dispatchEvent({ altKey: true, key: "b", type: "keydown" });

        assert.equal(
            stage.querySelector("iframe"),
            iframeBefore,
            "Sandboxed plugin iframe DOM node must never be recreated or reparented"
        );
    } finally {
        app.dispose();
    }
});

test("header pin persistence, fast switcher, entity-blind openEntity routing, undo toast, and mobile auto-max work end to end", async () => {
    const { app, appShell, configWrites, documentObject, setViewportSize, siblingShell, stage } =
        await createProductionTileShellHarness();
    try {
        // Desktop headers start pinned by default; Alt+H toggles pinned <-> hover-reveal and persists app.window_header_mode.
        const initialWindow = stage.querySelector(".tile-window");
        assert.equal(initialWindow?.dataset.headerMode, "pinned");
        assert.equal(
            documentObject.getElementById("transport-badge"),
            null,
            "Top Bar must not render a transport version badge"
        );
        assert.equal(
            documentObject.getElementById("stats-summary"),
            null,
            "Top Bar must not render vault block/link stats summary"
        );
        const topBarStatusText = documentObject.getElementById("topbar-status-slot")?.textContent ?? "";
        assert.equal(
            topBarStatusText.includes("blocks") || topBarStatusText.includes("links"),
            false,
            `Top Bar status slot must not display block/link stats, got: ${topBarStatusText}`
        );
        const splitButton = documentObject.getElementById("split-viewport-button");
        assert.equal(splitButton?.title, "Open in new tiled window to the right (Alt+\\)");
        const windowCountBeforeCtrlSplit = stage.querySelectorAll(".tile-window").length;
        documentObject.dispatchEvent({ code: "Backslash", ctrlKey: true, key: "\\", type: "keydown" });
        await flushMicrotasks();
        assert.equal(
            stage.querySelectorAll(".tile-window").length,
            windowCountBeforeCtrlSplit,
            "removed Ctrl+\\ alternative must not split tiled windows"
        );
        documentObject.dispatchEvent({ altKey: true, key: "h", type: "keydown" });
        await flushMicrotasks();
        assert.equal(
            configWrites.some(
                (write) =>
                    write.scope?.name === "app" &&
                    write.key === "window_header_mode" &&
                    write.value === "auto"
            ),
            true,
            "Alt+H persists app.window_header_mode = auto"
        );
        assert.equal(stage.querySelector(".tile-window")?.dataset.headerMode, "hover-reveal");
        documentObject.dispatchEvent({ altKey: true, key: "h", type: "keydown" });
        await flushMicrotasks();
        assert.equal(
            configWrites.some(
                (write) =>
                    write.scope?.name === "app" &&
                    write.key === "window_header_mode" &&
                    write.value === "pinned"
            ),
            true,
            "Second Alt+H persists app.window_header_mode = pinned"
        );
        assert.equal(stage.querySelector(".tile-window")?.dataset.headerMode, "pinned");

        // Alt+P opens Fast Switcher and Escape closes it.
        documentObject.dispatchEvent({ altKey: true, key: "p", type: "keydown" });
        const switcherBackdrop = documentObject.querySelector(".tile-fast-switcher-backdrop");
        assert.ok(switcherBackdrop);
        assert.equal(switcherBackdrop.hidden, false);
        documentObject.dispatchEvent({ key: "Escape", type: "keydown" });
        assert.equal(switcherBackdrop.hidden, true);

        // Entity-blind shell.openEntity from a sibling plugin routes to app-base via nom_entity_host capability.
        assert.ok(siblingShell);
        await siblingShell.openEntity(CORE_DESIGN_ENTITY_ID);
        await flushMicrotasks();
        const activeTitle = documentObject.querySelector(".tile-active-window-title")?.textContent ?? "";
        assert.ok(
            activeTitle.includes("Core architecture"),
            `Expected Core architecture window title, got: ${activeTitle}`
        );

        // Closing focused window (Alt+Q) displays bottom-right floating Undo toast; Undo restores it.
        const countBeforeClose = stage.querySelectorAll(".tile-window").length;
        documentObject.dispatchEvent({ altKey: true, key: "q", type: "keydown" });
        await flushMicrotasks();
        assert.equal(stage.querySelectorAll(".tile-window").length, countBeforeClose - 1);

        const undoBtn = documentObject.querySelector(".tile-toast-undo");
        assert.ok(undoBtn, "Floating toast offers Undo after closing a window");
        undoBtn.click();
        await flushMicrotasks();
        assert.equal(stage.querySelectorAll(".tile-window").length, countBeforeClose);

        // Narrow mobile viewport switches Ribbon to bottom and activates single-window auto-max.
        setViewportSize(390, 780);
        await flushMicrotasks();
        assert.equal(appShell.dataset.breakpoint, "mobile");
        assert.equal(appShell.dataset.ribbonPlacement, "bottom");
        assert.equal(appShell.dataset.effectiveMode, "maximized-auto");
    } finally {
        app.dispose();
    }
});

test("shortcuts modal clears #app-shell inert before restoring focus on Escape and close button", async () => {
    const { app, appShell, documentObject } = await createProductionTileShellHarness();
    try {
        const ribbonBtn = documentObject.getElementById("ribbon-settings-button");
        assert.ok(ribbonBtn);
        const focusTrace = [];
        const originalFocus = ribbonBtn.focus.bind(ribbonBtn);
        ribbonBtn.focus = () => {
            focusTrace.push({ inert: Boolean(appShell.inert) });
            if (!appShell.inert) {
                originalFocus();
            }
        };
        ribbonBtn.focus();
        focusTrace.length = 0;

        // Open shortcuts modal via '?' shortcut.
        documentObject.dispatchEvent({ key: "?", type: "keydown" });
        assert.equal(appShell.inert, true, "opening shortcuts modal must set #app-shell inert");

        // Close shortcuts modal via Escape on the dialog.
        const dialog = documentObject.querySelector(".tile-shortcuts-dialog");
        assert.ok(dialog);
        dialog.dispatchEvent({ key: "Escape", type: "keydown" });
        assert.equal(appShell.inert, false, "closing shortcuts modal must clear #app-shell inert");
        assert.deepEqual(
            focusTrace,
            [{ inert: false }],
            "restoreTarget.focus() must run AFTER #app-shell.inert is cleared"
        );
        assert.equal(documentObject.activeElement, ribbonBtn);
    } finally {
        app.dispose();
    }
});

test("production Tile Shell integrates Phase 2 ergonomics: mobile cycle buttons, duplicate menu item, command scope, and updated shortcuts modal", async () => {
    const { app, documentObject, setViewportSize, stage } = await createProductionTileShellHarness();
    try {
        // Spawn a second multi-window app-docs instance via Ctrl+Click so active workspace has 2 windows.
        documentObject
            .querySelector('.tile-ribbon-btn[data-type-id="app-docs:documents"]')
            .dispatchEvent({ ctrlKey: true, type: "click" });
        await flushMicrotasks();

        const cycleButtons = documentObject.querySelectorAll(".tile-mobile-cycle-btn");
        assert.equal(cycleButtons.length, 2, "Top Bar renders prev/next mobile cycle buttons");
        assert.equal(cycleButtons[0].hidden, true, "cycle buttons stay hidden in desktop tiled mode");

        // Switch to mobile viewport -> auto-max activates and cycle buttons appear.
        setViewportSize(390, 780);
        await flushMicrotasks();
        assert.equal(cycleButtons[0].hidden, false, "cycle buttons appear in mobile auto-max with 2 windows");
        assert.equal(cycleButtons[1].hidden, false);

        // Return to desktop tiled mode and verify Duplicate window appears in multi-window action menu.
        setViewportSize(1404, 860);
        await flushMicrotasks();
        const docsWindow = stage.querySelector('.tile-window[data-type-id="app-docs:documents"]');
        docsWindow.querySelector(".tile-window-menu-btn").click();
        const menuLabels = [...documentObject.querySelectorAll('.tile-action-menu [role="menuitem"]')].map(
            (btn) => btn.textContent
        );
        assert.ok(menuLabels.some((label) => label.includes("Duplicate window")));
        documentObject.dispatchEvent({ key: "Escape", type: "keydown" });

        // Fast Switcher exposes 4th "Commands" scope and '?' modal includes Phase 2 shortcuts.
        documentObject.dispatchEvent({ altKey: true, key: "p", type: "keydown" });
        const scopeLabels = [...documentObject.querySelectorAll(".tile-switcher-scope-btn")].map(
            (btn) => btn.textContent
        );
        assert.deepEqual(scopeLabels, ["Current workspace", "All workspaces", "Launch plugin", "Commands"]);
        documentObject.dispatchEvent({ key: "Escape", type: "keydown" });

        documentObject.dispatchEvent({ key: "?", type: "keydown" });
        const kbdTexts = [...documentObject.querySelectorAll(".tile-shortcuts-dialog .skit-kbd")].map(
            (el) => el.textContent
        );
        assert.ok(kbdTexts.includes("Alt+Shift+Z"));
        assert.ok(kbdTexts.includes("Alt+Ctrl+Arrow"));
        assert.ok(kbdTexts.includes("Alt+Shift+P"));
        assert.ok(kbdTexts.includes("Alt+Shift+\\"));
        assert.ok(kbdTexts.includes("Alt+D"));
    } finally {
        app.dispose();
    }
});

test("production Tile Shell fast switcher exits command prefix mode cleanly when switching scope", async () => {
    const { app, documentObject } = await createProductionTileShellHarness();
    try {
        documentObject.dispatchEvent({ altKey: true, key: "p", shiftKey: true, type: "keydown" });
        const dialog = documentObject.querySelector(".tile-switcher-dialog");
        assert.ok(dialog);
        const input = dialog.querySelector(".tile-switcher-input");
        const scopeButtons = dialog.querySelectorAll(".tile-switcher-scope-btn");
        input.value = "> Documents";
        input.dispatchEvent({ type: "input" });
        scopeButtons[0].click();
        assert.equal(input.value, "Documents");
        const firstRow = dialog.querySelector(".tile-switcher-row");
        assert.ok(firstRow);
        assert.equal(
            firstRow.dataset.commandId,
            undefined,
            "switching from Commands to Current workspace must display matching window instead of commands"
        );
        documentObject.dispatchEvent({ key: "Escape", type: "keydown" });
    } finally {
        app.dispose();
    }
});

test("desktop hover-to-focus defaults to off, toggles via Settings, routes hotkeys when enabled, and respects Maximum Mode, stationary cursor, and overlays", async () => {
    const { app, appShell, configWrites, documentObject, setViewportSize, stage } =
        await createProductionTileShellHarness();
    try {
        // Spawn a second app-docs window via Ctrl+Click and a sandboxed external iframe window alongside the default window.
        documentObject
            .querySelector('.tile-ribbon-btn[data-type-id="app-docs:documents"]')
            .dispatchEvent({ ctrlKey: true, type: "click" });
        await flushMicrotasks();
        documentObject.querySelector('.tile-ribbon-btn[data-type-id="mock-external:mock-panel"]').click();
        await settleSandboxMessages();
        await flushMicrotasks();

        const docsWindows = [...stage.querySelectorAll('.tile-window[data-type-id="app-docs:documents"]')];
        const iframeWindow = stage.querySelector('.tile-window[data-type-id="mock-external:mock-panel"]');
        assert.equal(docsWindows.length, 2);
        assert.ok(iframeWindow);
        const [firstDocs, secondDocs] = docsWindows;
        const sandboxIframe = iframeWindow.querySelector("iframe");
        assert.ok(sandboxIframe);

        // Hover-to-focus starts disabled by default (Settings checkbox unchecked).
        const hoverFocusCheckbox = documentObject.getElementById("settings-window-hover-focus-checkbox");
        assert.ok(hoverFocusCheckbox, "Settings -> Appearance must provide hover-to-focus checkbox");
        assert.equal(hoverFocusCheckbox.checked, false, "hover-to-focus option must default to off");

        // Initially the newly spawned mock-external window is focused.
        assert.equal(iframeWindow.dataset.focused, "true");
        assert.equal(firstDocs.dataset.focused, "false");

        // Moving pointer over firstDocs while option is off must NOT transfer focus.
        firstDocs.dispatchEvent({
            bubbles: true,
            buttons: 0,
            clientX: 190,
            clientY: 250,
            pointerType: "mouse",
            type: "pointermove",
        });
        await flushMicrotasks();
        assert.equal(
            iframeWindow.dataset.focused,
            "true",
            "hovering another tile must not switch focus while app.window_hover_focus is off"
        );
        assert.equal(firstDocs.dataset.focused, "false");

        // Enable hover-to-focus via Settings checkbox -> persists app.window_hover_focus = true.
        hoverFocusCheckbox.checked = true;
        hoverFocusCheckbox.dispatchEvent({ type: "change" });
        await flushMicrotasks();
        assert.ok(
            configWrites.some(
                (write) =>
                    write.scope?.kind === "global" &&
                    write.scope?.name === "app" &&
                    write.key === "window_hover_focus" &&
                    write.value === true
            ),
            "enabling hover-to-focus checkbox must persist app.window_hover_focus = true"
        );

        // Pointing at firstDocs with real continuous motion (>= 4px across >= 2 moves) focuses it after dwell so Alt+[ toggles firstDocs' left drawer.
        const waitHoverDwell = async () => {
            await new Promise((resolve) => setTimeout(resolve, 45));
            await flushMicrotasks();
        };
        const moveHoverInTile = (target, x, y, dx = 8, dy = 2) => {
            target.dispatchEvent({
                bubbles: true,
                buttons: 0,
                clientX: x,
                clientY: y,
                pointerType: "mouse",
                type: "pointermove",
            });
            target.dispatchEvent({
                bubbles: true,
                buttons: 0,
                clientX: x + dx,
                clientY: y + dy,
                pointerType: "mouse",
                type: "pointermove",
            });
        };
        const firstLeftToggle = firstDocs.querySelector(".tile-window-left-toggle");
        const secondLeftToggle = secondDocs.querySelector(".tile-window-left-toggle");
        const initialFirstLeftPressed = firstLeftToggle.getAttribute("aria-pressed");
        const initialSecondLeftPressed = secondLeftToggle.getAttribute("aria-pressed");

        await new Promise((resolve) => setTimeout(resolve, 110));
        moveHoverInTile(firstDocs, 200, 260);
        await waitHoverDwell();
        assert.equal(firstDocs.dataset.focused, "true");
        assert.equal(iframeWindow.dataset.focused, "false");

        documentObject.dispatchEvent({ altKey: true, key: "[", type: "keydown" });
        await flushMicrotasks();
        assert.notEqual(
            firstLeftToggle.getAttribute("aria-pressed"),
            initialFirstLeftPressed,
            "Alt+[ must toggle hovered firstDocs window left drawer"
        );
        assert.equal(
            secondLeftToggle.getAttribute("aria-pressed"),
            initialSecondLeftPressed,
            "unhovered sibling window drawer must stay unchanged"
        );

        // Redundant pointerover does not flip focus; moving pointer onto iframeWindow focuses it so Alt+Q closes it.
        await new Promise((resolve) => setTimeout(resolve, 110));
        sandboxIframe.dispatchEvent({
            bubbles: true,
            buttons: 0,
            clientX: 1050,
            clientY: 560,
            pointerType: "mouse",
            type: "pointerover",
        });
        await waitHoverDwell();
        assert.equal(firstDocs.dataset.focused, "true");

        moveHoverInTile(sandboxIframe, 1050, 560);
        await waitHoverDwell();
        assert.equal(iframeWindow.dataset.focused, "true");

        documentObject.dispatchEvent({ altKey: true, key: "q", type: "keydown" });
        await settleSandboxMessages();
        await flushMicrotasks();
        assert.equal(
            stage.querySelectorAll('.tile-window[data-type-id="mock-external:mock-panel"]').length,
            0,
            "Alt+Q must close hovered sandboxed iframe window"
        );

        // Hover secondDocs, verify focus switches after dwell, then verify Alt+M Maximum Mode suppresses hover focus.
        await new Promise((resolve) => setTimeout(resolve, 110));
        moveHoverInTile(secondDocs, 900, 260);
        await waitHoverDwell();
        assert.equal(secondDocs.dataset.focused, "true");

        documentObject.dispatchEvent({ altKey: true, key: "m", type: "keydown" });
        await flushMicrotasks();
        assert.equal(appShell.dataset.effectiveMode, "maximized-user");

        const topBarThemeBtn = documentObject.getElementById("tile-theme-btn");
        assert.ok(topBarThemeBtn);
        topBarThemeBtn.focus();
        secondDocs.dispatchEvent({
            bubbles: true,
            buttons: 0,
            clientX: 250,
            clientY: 300,
            pointerType: "mouse",
            type: "pointermove",
        });
        await flushMicrotasks();
        assert.equal(
            documentObject.activeElement,
            topBarThemeBtn,
            "Maximum Mode must not steal DOM focus from Top Bar on mouse hover"
        );

        // Exiting Maximum Mode with stationary cursor at (250, 300) over firstDocs must keep secondDocs focused.
        documentObject.dispatchEvent({ altKey: true, key: "m", type: "keydown" });
        await flushMicrotasks();
        assert.equal(appShell.dataset.effectiveMode, "tiled");
        firstDocs.dispatchEvent({
            bubbles: true,
            buttons: 0,
            clientX: 250,
            clientY: 300,
            pointerType: "mouse",
            type: "pointerover",
        });
        await flushMicrotasks();
        assert.equal(
            secondDocs.dataset.focused,
            "true",
            "exiting Maximum Mode must not switch focus on stationary synthetic pointerover"
        );

        // Open Fast Switcher (Alt+P): hovering firstDocs while modal is open must not switch focus.
        documentObject.dispatchEvent({ altKey: true, key: "p", type: "keydown" });
        firstDocs.dispatchEvent({
            bubbles: true,
            buttons: 0,
            clientX: 260,
            clientY: 310,
            pointerType: "mouse",
            type: "pointermove",
        });
        await flushMicrotasks();
        assert.equal(secondDocs.dataset.focused, "true");
        documentObject.dispatchEvent({ key: "Escape", type: "keydown" });
        await flushMicrotasks();
        firstDocs.dispatchEvent({
            bubbles: true,
            buttons: 0,
            clientX: 260,
            clientY: 310,
            pointerType: "mouse",
            type: "pointerover",
        });
        await flushMicrotasks();
        assert.equal(
            secondDocs.dataset.focused,
            "true",
            "closing Fast Switcher with stationary pointer must not jump focus"
        );

        // Mobile viewport (< 720px auto-max) disables hover focus cleanly.
        setViewportSize(390, 780);
        await flushMicrotasks();
        assert.equal(appShell.dataset.effectiveMode, "maximized-auto");
        topBarThemeBtn.focus();
        secondDocs.dispatchEvent({
            bubbles: true,
            buttons: 0,
            clientX: 180,
            clientY: 300,
            pointerType: "mouse",
            type: "pointermove",
        });
        await flushMicrotasks();
        assert.equal(documentObject.activeElement, topBarThemeBtn);

        // Disabling hover-to-focus via Settings checkbox persists false and stops hover focus immediately.
        setViewportSize(1404, 860);
        await flushMicrotasks();
        hoverFocusCheckbox.checked = false;
        hoverFocusCheckbox.dispatchEvent({ type: "change" });
        await flushMicrotasks();
        assert.ok(
            configWrites.some(
                (write) =>
                    write.scope?.kind === "global" &&
                    write.scope?.name === "app" &&
                    write.key === "window_hover_focus" &&
                    write.value === false
            ),
            "disabling hover-to-focus checkbox must persist app.window_hover_focus = false"
        );
        firstDocs.dispatchEvent({
            bubbles: true,
            buttons: 0,
            clientX: 215,
            clientY: 275,
            pointerType: "mouse",
            type: "pointermove",
        });
        await flushMicrotasks();
        assert.equal(
            secondDocs.dataset.focused,
            "true",
            "disabling hover-to-focus must immediately stop mouse-hover focus switching"
        );
    } finally {
        app.dispose();
    }
});

test("production Tile Shell opens Fast Switcher anchored from Ribbon top-left trigger, centered from Alt+P/Alt+Shift+P, and renders passive Top Bar title without window counter", async () => {
    const { app, documentObject } = await createProductionTileShellHarness();
    try {
        // Spawn a second window via Ctrl+Click so the workspace has 2 windows.
        documentObject
            .querySelector('.tile-ribbon-btn[data-type-id="app-docs:documents"]')
            .dispatchEvent({ ctrlKey: true, type: "click" });
        await flushMicrotasks();

        const topBarTitleHost = documentObject.getElementById("tile-active-window-pill");
        assert.ok(topBarTitleHost);
        assert.equal(topBarTitleHost.tagName, "DIV", "top bar active title must be a passive div");
        assert.equal(
            topBarTitleHost.querySelector(".tile-active-window-counter") === null,
            true,
            "top bar active title must not display a window count indicator"
        );
        assert.equal(
            topBarTitleHost.querySelector(".tile-active-window-title") !== null,
            true,
            "top bar active title must keep the active window title"
        );

        const switcherBackdrop = documentObject.querySelector(".tile-fast-switcher-backdrop");
        assert.ok(switcherBackdrop);
        assert.equal(switcherBackdrop.hidden, true);

        // Clicking the passive Top Bar title must not open Fast Switcher.
        topBarTitleHost.click();
        assert.equal(switcherBackdrop.hidden, true);

        // Clicking Ribbon top-left trigger opens Fast Switcher anchored next to the Ribbon.
        const ribbonTop = documentObject.getElementById("tile-ribbon-top");
        const ribbonSwitcherBtn = documentObject.getElementById("tile-ribbon-switcher-btn");
        assert.ok(ribbonTop && ribbonSwitcherBtn);
        assert.equal(
            ribbonSwitcherBtn.parentElement === ribbonTop,
            true,
            "switcher trigger must live inside #tile-ribbon-top"
        );
        ribbonSwitcherBtn.click();
        assert.equal(switcherBackdrop.hidden, false);
        assert.equal(switcherBackdrop.dataset.placement, "anchored");
        assert.equal(ribbonSwitcherBtn.getAttribute("aria-expanded"), "true");

        documentObject.dispatchEvent({ key: "Escape", type: "keydown" });
        assert.equal(switcherBackdrop.hidden, true);
        assert.equal(ribbonSwitcherBtn.getAttribute("aria-expanded"), "false");

        // Alt+P opens Fast Switcher centered.
        documentObject.dispatchEvent({ altKey: true, key: "p", type: "keydown" });
        assert.equal(switcherBackdrop.hidden, false);
        assert.equal(switcherBackdrop.dataset.placement, "centered");
        documentObject.dispatchEvent({ key: "Escape", type: "keydown" });

        // Alt+Shift+P opens Command Palette centered.
        documentObject.dispatchEvent({ altKey: true, key: "p", shiftKey: true, type: "keydown" });
        assert.equal(switcherBackdrop.hidden, false);
        assert.equal(switcherBackdrop.dataset.placement, "centered");
        documentObject.dispatchEvent({ key: "Escape", type: "keydown" });
    } finally {
        app.dispose();
    }
});

test("always-on focus rate limiter enforces universal 100ms switch limit across all triggers, damps non-explicit A<->B and 3-window cycles, and updates top bar title in place", async () => {
    const { createFocusOscillationBreaker } = await import("../../frontend/shell/host_observers.js");
    /** @type {Array<{ event: string, fields: Record<string, unknown>, level: string }>} */
    const logged = [];
    const breakerState = {
        disposed: false,
        loggingEnabled: true,
        loggingLevel: "warn",
        loggingPolicySynced: true,
        transport: {
            async logEvent(level, _tag, event, fields) {
                logged.push({ event, fields, level });
                return { recorded: true };
            },
        },
    };
    const breaker = createFocusOscillationBreaker(breakerState);

    // 0. Timestamp 0 edge case: first commit at nowMs=0 still enforces the 100ms limit cleanly.
    assert.equal(breaker.shouldAllowFocusSwitch({ currentWindowId: "win-a", nowMs: 0, targetWindowId: "win-b", trigger: "pointerdown" }), true);
    breaker.observeCommittedFocusChange({ nextWindowId: "win-b", nowMs: 0, previousWindowId: "win-a", trigger: "pointerdown" });
    assert.equal(breaker.shouldAllowFocusSwitch({ currentWindowId: "win-b", nowMs: 50, targetWindowId: "win-a", trigger: "pointerdown" }), false);
    breaker.reset();

    // 1. Universal 100ms focus-switch limit blocks ALL triggers (hover, pointerdown, keyboard, focusin, sandbox, api) within < 100ms.
    assert.equal(breaker.shouldAllowFocusSwitch({ currentWindowId: "win-a", nowMs: 1000, targetWindowId: "win-b", trigger: "hover-pointermove" }), true);
    breaker.observeCommittedFocusChange({ nextWindowId: "win-b", nowMs: 1000, previousWindowId: "win-a", trigger: "hover-pointermove" });

    for (const blockedTrigger of [
        "hover-pointermove",
        "focusin",
        "window-blur-iframe",
        "sandbox",
        "pointerdown",
        "window-header",
        "keyboard-spatial",
        "keyboard-cycle",
        "fast-switcher",
        "file-route",
        "api",
    ]) {
        assert.equal(
            breaker.shouldAllowFocusSwitch({ currentWindowId: "win-b", nowMs: 1050, targetWindowId: "win-a", trigger: blockedTrigger }),
            false,
            `universal 100ms focus limit must block ${blockedTrigger} at 50ms`
        );
        assert.equal(
            breaker.shouldAllowFocusSwitch({ currentWindowId: "win-b", nowMs: 1099, targetWindowId: "win-a", trigger: blockedTrigger }),
            false,
            `universal 100ms focus limit must block ${blockedTrigger} at 99ms`
        );
    }

    // At >= 100ms (1105ms), switch is allowed; a second non-explicit bounceback at 1210ms (< 250ms window) trips 150ms oscillation damp + warn.
    assert.equal(breaker.shouldAllowFocusSwitch({ currentWindowId: "win-b", nowMs: 1105, targetWindowId: "win-a", trigger: "hover-pointermove" }), true);
    breaker.observeCommittedFocusChange({ nextWindowId: "win-a", nowMs: 1105, previousWindowId: "win-b", trigger: "hover-pointermove" });

    assert.equal(breaker.shouldAllowFocusSwitch({ currentWindowId: "win-a", nowMs: 1210, targetWindowId: "win-b", trigger: "hover-pointermove" }), false);
    assert.equal(
        logged.some((entry) => entry.level === "warn" && entry.event === "shell.window.focus_oscillation_damped"),
        true,
        "oscillation circuit breaker must emit warn shell.window.focus_oscillation_damped"
    );
    assert.equal(breaker.shouldAllowFocusSwitch({ currentWindowId: "win-a", nowMs: 1320, targetWindowId: "win-b", trigger: "focusin" }), false);

    // Explicit pointerdown (>= 100ms after last commit at 1105ms) breaks out of the 150ms non-explicit damp and resets breaker.
    assert.equal(breaker.shouldAllowFocusSwitch({ currentWindowId: "win-a", nowMs: 1215, targetWindowId: "win-b", trigger: "pointerdown" }), true);
    breaker.observeCommittedFocusChange({ nextWindowId: "win-b", nowMs: 1215, previousWindowId: "win-a", trigger: "pointerdown" });
    assert.equal(breaker.shouldAllowFocusSwitch({ currentWindowId: "win-b", nowMs: 1250, targetWindowId: "win-a", trigger: "keyboard-spatial" }), false);
    assert.equal(breaker.shouldAllowFocusSwitch({ currentWindowId: "win-b", nowMs: 1320, targetWindowId: "win-a", trigger: "hover-pointermove" }), true);

    // 1b. 3-window non-explicit cycle (A -> B -> C -> A -> B spaced >= 100ms, < 250ms) also trips damper and attaches pointer_info.
    breaker.reset();
    logged.length = 0;
    assert.equal(breaker.shouldAllowFocusSwitch({ currentWindowId: "win-a", nowMs: 2000, targetWindowId: "win-b", trigger: "hover-pointermove" }), true);
    breaker.observeCommittedFocusChange({ nextWindowId: "win-b", nowMs: 2000, previousWindowId: "win-a", trigger: "hover-pointermove" });
    assert.equal(breaker.shouldAllowFocusSwitch({ currentWindowId: "win-b", nowMs: 2105, targetWindowId: "win-c", trigger: "hover-pointermove" }), true);
    breaker.observeCommittedFocusChange({ nextWindowId: "win-c", nowMs: 2105, previousWindowId: "win-b", trigger: "hover-pointermove" });
    assert.equal(breaker.shouldAllowFocusSwitch({ currentWindowId: "win-c", nowMs: 2210, targetWindowId: "win-a", trigger: "hover-pointermove" }), true);
    breaker.observeCommittedFocusChange({ nextWindowId: "win-a", nowMs: 2210, previousWindowId: "win-c", trigger: "hover-pointermove" });
    assert.equal(
        breaker.shouldAllowFocusSwitch({
            currentWindowId: "win-a",
            getPointerInfo: () => "x=400,200 prev=380,200 mv=20,0 pid=1 tr=1 pri=1 hit=win-b",
            nowMs: 2315,
            targetWindowId: "win-b",
            trigger: "hover-pointermove",
        }),
        false,
        "3-window non-explicit hover cycle must trip oscillation damper"
    );
    const cycleWarn = logged.find(
        (entry) => entry.level === "warn" && entry.event === "shell.window.focus_oscillation_damped"
    );
    assert.ok(cycleWarn, "3-window cycle damp must emit warn diagnostic");
    assert.equal(
        cycleWarn.fields.pointer_info,
        "x=400,200 prev=380,200 mv=20,0 pid=1 tr=1 pri=1 hit=win-b"
    );

    // 2. Tiled focus fast path preserves #tile-active-window-pill title span node in place and respects 100ms shortcut limit.
    let fakeNowMs = 50_000;
    const { app, documentObject, stage } = await createProductionTileShellHarness({ now: () => fakeNowMs });
    try {
        documentObject.querySelector('.tile-ribbon-btn[data-type-id="mock-external:mock-panel"]').click();
        await settleSandboxMessages();
        await flushMicrotasks();

        const docsTile = stage.querySelector('.tile-window[data-type-id="app-docs:documents"]');
        const extTile = stage.querySelector('.tile-window[data-type-id="mock-external:mock-panel"]');
        assert.ok(docsTile && extTile);

        const titleSpanBefore = documentObject.querySelector("#tile-active-window-pill .tile-active-window-title");
        assert.ok(titleSpanBefore);

        // Within 100ms of spawning extTile, pointerdown and Alt+ArrowLeft must both be rate-limited.
        fakeNowMs += 40;
        docsTile.dispatchEvent({ bubbles: true, button: 0, clientX: 120, clientY: 120, type: "pointerdown" });
        documentObject.dispatchEvent({ altKey: true, code: "ArrowLeft", key: "ArrowLeft", type: "keydown" });
        await flushMicrotasks();
        assert.equal(extTile.dataset.focused, "true", "focus switches within 100ms must be blocked");

        // After >= 100ms, pointerdown switches focus and updates active title span in place.
        fakeNowMs += 70;
        docsTile.dispatchEvent({ bubbles: true, button: 0, clientX: 120, clientY: 120, type: "pointerdown" });
        await flushMicrotasks();
        const titleSpanAfter = documentObject.querySelector("#tile-active-window-pill .tile-active-window-title");
        assert.equal(titleSpanAfter === titleSpanBefore, true, "tiled focus fast path must update active title span in place");
        assert.equal(docsTile.dataset.focused, "true");
        assert.equal(extTile.dataset.focused, "false");

        // Within 100ms of pointerdown, Alt+ArrowRight is blocked; after >= 100ms, Alt+ArrowRight switches focus to extTile.
        fakeNowMs += 50;
        documentObject.dispatchEvent({ altKey: true, code: "ArrowRight", key: "ArrowRight", type: "keydown" });
        await flushMicrotasks();
        assert.equal(docsTile.dataset.focused, "true", "Alt+ArrowRight within 100ms must be blocked");
        fakeNowMs += 60;
        documentObject.dispatchEvent({ altKey: true, code: "ArrowRight", key: "ArrowRight", type: "keydown" });
        await flushMicrotasks();
        assert.equal(extTile.dataset.focused, "true", "Alt+ArrowRight after >= 100ms must focus extTile");
    } finally {
        app.dispose();
    }
});

test("desktop hover-to-focus works inside external sandboxed plugin iframes via sandbox:hover while blocking stationary mouse, shortcuts steal-back, and modal/bounds violations", async () => {
    let fakeNowMs = 80_000;
    const { app, documentObject, sandboxBridge, stage } = await createProductionTileShellHarness({
        now: () => fakeNowMs,
    });
    try {
        documentObject.querySelector('.tile-ribbon-btn[data-type-id="mock-external:mock-panel"]').click();
        await settleSandboxMessages();
        await flushMicrotasks();

        const docsTile = stage.querySelector('.tile-window[data-type-id="app-docs:documents"]');
        const extTile = stage.querySelector('.tile-window[data-type-id="mock-external:mock-panel"]');
        assert.ok(docsTile && extTile);
        const extIframe = extTile.querySelector("iframe");
        assert.ok(extIframe);
        extIframe.getBoundingClientRect = () => ({
            bottom: 854,
            height: 781,
            left: 727,
            right: 1398,
            top: 73,
            width: 671,
        });
        const extFrame = sandboxBridge.frames.find((entry) => entry.iframe === extIframe);
        assert.ok(extFrame && extFrame.frameDocument, "external window sandbox frame must expose frameDocument");

        const waitHoverDwell = async () => {
            await settleSandboxMessages();
            await new Promise((resolve) => setTimeout(resolve, 45));
            await settleSandboxMessages();
            await flushMicrotasks();
        };

        // Focus docsTile first while hover-to-focus is OFF (advance past 100ms cooldown from spawn).
        fakeNowMs += 110;
        docsTile.dispatchEvent({ bubbles: true, button: 0, clientX: 200, clientY: 200, type: "pointerdown" });
        await settleSandboxMessages();
        await flushMicrotasks();
        assert.equal(docsTile.dataset.focused, "true");
        assert.equal(extTile.dataset.focused, "false");

        // 1. With hover-to-focus OFF, trusted mouse movement inside the external iframe must NOT focus it.
        fakeNowMs += 150;
        extFrame.frameDocument.body.dispatchEvent({
            bubbles: true,
            buttons: 0,
            clientX: 120,
            clientY: 160,
            isPrimary: true,
            isTrusted: true,
            movementX: 12,
            movementY: 0,
            pointerId: 1,
            pointerType: "mouse",
            type: "pointermove",
        });
        extFrame.frameDocument.body.dispatchEvent({
            bubbles: true,
            buttons: 0,
            clientX: 140,
            clientY: 160,
            isPrimary: true,
            isTrusted: true,
            movementX: 20,
            movementY: 0,
            pointerId: 1,
            pointerType: "mouse",
            type: "pointermove",
        });
        await waitHoverDwell();
        assert.equal(
            extTile.dataset.focused,
            "false",
            "hover-to-focus off must ignore trusted pointermove inside external plugin iframe"
        );

        // 2. Enable hover-to-focus in Settings -> Appearance.
        const hoverFocusCheckbox = documentObject.getElementById("settings-window-hover-focus-checkbox");
        assert.ok(hoverFocusCheckbox);
        hoverFocusCheckbox.checked = true;
        hoverFocusCheckbox.dispatchEvent({ type: "change" });
        await settleSandboxMessages();
        await flushMicrotasks();

        // 3. Untrusted, non-primary, touch, held-button, out-of-bounds, or single-point stationary moves inside external iframe must NOT focus it.
        for (const badEvent of [
            { buttons: 0, clientX: 140, clientY: 160, isPrimary: true, isTrusted: false, movementX: 10, movementY: 0, pointerType: "mouse" },
            { buttons: 0, clientX: 160, clientY: 160, isPrimary: false, isTrusted: true, movementX: 10, movementY: 0, pointerType: "mouse" },
            { buttons: 0, clientX: 180, clientY: 160, isPrimary: true, isTrusted: true, movementX: 10, movementY: 0, pointerType: "touch" },
            { buttons: 1, clientX: 200, clientY: 160, isPrimary: true, isTrusted: true, movementX: 10, movementY: 0, pointerType: "mouse" },
            { buttons: 0, clientX: 9999, clientY: 160, isPrimary: true, isTrusted: true, movementX: 10, movementY: 0, pointerType: "mouse" },
        ]) {
            extFrame.frameDocument.body.dispatchEvent({
                bubbles: true,
                type: "pointermove",
                ...badEvent,
            });
        }
        // Single isolated trusted move in iframe only seeds origin without focusing.
        extFrame.frameDocument.body.dispatchEvent({
            bubbles: true,
            buttons: 0,
            clientX: 100,
            clientY: 200,
            isPrimary: true,
            isTrusted: true,
            movementX: 8,
            movementY: 0,
            pointerId: 1,
            pointerType: "mouse",
            type: "pointermove",
        });
        await waitHoverDwell();
        assert.equal(
            extTile.dataset.focused,
            "false",
            "bad events and single isolated pointermove inside iframe must not focus external tile"
        );

        // 4. Real continuous trusted mouse movement (>= 4px across >= 2 moves) inside the external iframe body focuses extTile after dwell.
        fakeNowMs += 150;
        extFrame.frameDocument.body.dispatchEvent({
            bubbles: true,
            buttons: 0,
            clientX: 240,
            clientY: 200,
            isPrimary: true,
            isTrusted: true,
            movementX: 20,
            movementY: 4,
            pointerId: 1,
            pointerType: "mouse",
            type: "pointermove",
        });
        await waitHoverDwell();
        assert.equal(
            extTile.dataset.focused,
            "true",
            "trusted continuous mouse movement inside external plugin iframe must focus its tile when hover-to-focus is on"
        );
        assert.equal(docsTile.dataset.focused, "false");

        // 4b. Switching focus via keyboard shortcut (Alt+ArrowLeft) while mouse stays parked in external iframe must NOT bounce back on stationary/fake moves.
        fakeNowMs += 300;
        documentObject.dispatchEvent({ altKey: true, code: "ArrowLeft", key: "ArrowLeft", type: "keydown" });
        await settleSandboxMessages();
        await flushMicrotasks();
        assert.equal(docsTile.dataset.focused, "true", "Alt+ArrowLeft shortcut must switch focus away from external iframe");
        assert.equal(extTile.dataset.focused, "false");

        // Stationary repeated coordinates and zero-movement fake moves inside extFrame must NOT steal focus back.
        fakeNowMs += 300;
        for (let i = 0; i < 4; i += 1) {
            extFrame.frameDocument.body.dispatchEvent({
                bubbles: true,
                buttons: 0,
                clientX: 240,
                clientY: 200,
                isPrimary: true,
                isTrusted: true,
                movementX: 0,
                movementY: 0,
                pointerId: 1,
                pointerType: "mouse",
                type: "pointermove",
            });
            extFrame.frameDocument.body.dispatchEvent({
                bubbles: true,
                buttons: 0,
                clientX: 280 + i * 10,
                clientY: 200,
                isPrimary: true,
                isTrusted: true,
                movementX: 0,
                movementY: 0,
                pointerId: 1,
                pointerType: "mouse",
                type: "pointermove",
            });
        }
        await waitHoverDwell();
        assert.equal(
            docsTile.dataset.focused,
            "true",
            "stationary and movementX=0,movementY=0 synthetic iframe pointermove must never steal focus back after Alt+ArrowLeft"
        );

        // 5. Re-entering external iframe with real mouse motion (>= 4px across >= 2 moves) focuses extTile again,
        // then moving back to docsTile with real mouse motion focuses docsTile.
        fakeNowMs += 300;
        extFrame.frameDocument.documentElement.dispatchEvent({
            bubbles: false,
            relatedTarget: null,
            type: "pointerleave",
        });
        await settleSandboxMessages();
        extFrame.frameDocument.body.dispatchEvent({
            bubbles: true,
            buttons: 0,
            clientX: 260,
            clientY: 220,
            isPrimary: true,
            isTrusted: true,
            movementX: 10,
            movementY: 2,
            pointerId: 1,
            pointerType: "mouse",
            type: "pointermove",
        });
        extFrame.frameDocument.body.dispatchEvent({
            bubbles: true,
            buttons: 0,
            clientX: 280,
            clientY: 224,
            isPrimary: true,
            isTrusted: true,
            movementX: 20,
            movementY: 4,
            pointerId: 1,
            pointerType: "mouse",
            type: "pointermove",
        });
        await waitHoverDwell();
        assert.equal(
            extTile.dataset.focused,
            "true",
            "re-entering external plugin iframe with real movement must hover-focus external tile again"
        );

        fakeNowMs += 300;
        extFrame.frameDocument.documentElement.dispatchEvent({
            bubbles: false,
            relatedTarget: null,
            type: "pointerleave",
        });
        await settleSandboxMessages();
        docsTile.dispatchEvent({
            bubbles: true,
            buttons: 0,
            clientX: 240,
            clientY: 240,
            isPrimary: true,
            isTrusted: true,
            movementX: -12,
            movementY: 0,
            pointerType: "mouse",
            type: "pointermove",
        });
        docsTile.dispatchEvent({
            bubbles: true,
            buttons: 0,
            clientX: 260,
            clientY: 240,
            isPrimary: true,
            isTrusted: true,
            movementX: 20,
            movementY: 0,
            pointerType: "mouse",
            type: "pointermove",
        });
        await waitHoverDwell();
        assert.equal(docsTile.dataset.focused, "true");
        assert.equal(extTile.dataset.focused, "false");

        // 6. When a modal is open (Alt+P), moving inside external iframe must NOT steal focus.
        fakeNowMs += 300;
        documentObject.dispatchEvent({ altKey: true, key: "p", type: "keydown" });
        await settleSandboxMessages();
        extFrame.frameDocument.body.dispatchEvent({
            bubbles: true,
            buttons: 0,
            clientX: 300,
            clientY: 260,
            isPrimary: true,
            isTrusted: true,
            movementX: 12,
            movementY: 2,
            pointerType: "mouse",
            type: "pointermove",
        });
        extFrame.frameDocument.body.dispatchEvent({
            bubbles: true,
            buttons: 0,
            clientX: 320,
            clientY: 264,
            isPrimary: true,
            isTrusted: true,
            movementX: 20,
            movementY: 4,
            pointerType: "mouse",
            type: "pointermove",
        });
        await waitHoverDwell();
        assert.equal(
            extTile.dataset.focused,
            "false",
            "external iframe hover must not steal focus while a Shell modal is open"
        );
        documentObject.dispatchEvent({ key: "Escape", type: "keydown" });
    } finally {
        app.dispose();
    }
});

test("ribbon plain click focuses and cycles multi-window plugins, Ctrl+Click spawns on active workspace, singletons stay capped, and Launchpad/Fast Switcher still spawn", async () => {
    const { app, documentObject, stage } = await createProductionTileShellHarness();
    try {
        const docsRibbonBtn = documentObject.querySelector(
            '.tile-ribbon-btn[data-type-id="app-docs:documents"]'
        );
        assert.ok(docsRibbonBtn);
        assert.equal(
            stage.querySelectorAll('.tile-window[data-type-id="app-docs:documents"]').length,
            1
        );

        // 1. Plain click when 1 app-docs window is open focuses it without spawning a duplicate.
        docsRibbonBtn.focus();
        docsRibbonBtn.dispatchEvent({ ctrlKey: false, type: "click" });
        await flushMicrotasks();
        assert.equal(
            stage.querySelectorAll('.tile-window[data-type-id="app-docs:documents"]').length,
            1,
            "plain click with 1 open multi-window instance must not spawn a 2nd window"
        );
        assert.equal(
            documentObject.activeElement !== docsRibbonBtn,
            true,
            "clicking Ribbon button for an already-focused window must return DOM focus to the tile"
        );

        // Switch to WS 2; plain click jumps back to WS 1 without spawning.
        documentObject.dispatchEvent({ altKey: true, code: "Digit2", key: "2", type: "keydown" });
        await flushMicrotasks();
        assert.equal(
            documentObject.querySelectorAll(".tile-ws-pill")[1].getAttribute("aria-selected"),
            "true"
        );
        docsRibbonBtn.dispatchEvent({ ctrlKey: false, type: "click" });
        await flushMicrotasks();
        assert.equal(
            documentObject.querySelectorAll(".tile-ws-pill")[0].getAttribute("aria-selected"),
            "true",
            "plain click from WS 2 must jump back to the sole open instance on WS 1"
        );
        assert.equal(
            stage.querySelectorAll('.tile-window[data-type-id="app-docs:documents"]').length,
            1
        );

        // 2. Ctrl+Click spawns a 2nd app-docs window on WS 1 and a 3rd on WS 2.
        docsRibbonBtn.dispatchEvent({ ctrlKey: true, type: "click" });
        await flushMicrotasks();
        assert.equal(
            stage.querySelectorAll('.tile-window[data-type-id="app-docs:documents"]').length,
            2,
            "Ctrl+Click must spawn a 2nd instance on active WS 1"
        );

        documentObject.dispatchEvent({ altKey: true, code: "Digit2", key: "2", type: "keydown" });
        await flushMicrotasks();
        docsRibbonBtn.dispatchEvent({ ctrlKey: true, type: "click" });
        await flushMicrotasks();
        assert.equal(
            documentObject.querySelectorAll(".tile-ws-pill")[1].getAttribute("aria-selected"),
            "true",
            "Ctrl+Click on WS 2 must spawn on WS 2 without switching away"
        );
        assert.equal(
            stage.querySelectorAll('.tile-window[data-type-id="app-docs:documents"]').length,
            3
        );

        // 3. Repeated plain clicks cycle deterministically through all 3 open app-docs windows.
        const getFocusedWindowId = () =>
            stage.querySelector('.tile-window[data-focused="true"]')?.dataset?.windowId ?? null;
        const firstVisited = getFocusedWindowId();
        assert.ok(firstVisited);

        docsRibbonBtn.dispatchEvent({ ctrlKey: false, type: "click" });
        await flushMicrotasks();
        const secondVisited = getFocusedWindowId();
        docsRibbonBtn.dispatchEvent({ ctrlKey: false, type: "click" });
        await flushMicrotasks();
        const thirdVisited = getFocusedWindowId();
        docsRibbonBtn.dispatchEvent({ ctrlKey: false, type: "click" });
        await flushMicrotasks();
        const fourthVisited = getFocusedWindowId();

        assert.equal(
            new Set([firstVisited, secondVisited, thirdVisited]).size,
            3,
            "plain clicks must visit all 3 distinct app-docs windows"
        );
        assert.equal(
            fourthVisited,
            firstVisited,
            "cycling must wrap back to the first window after visiting every instance"
        );
        assert.equal(
            stage.querySelectorAll('.tile-window[data-type-id="app-docs:documents"]').length,
            3
        );

        // 4. Empty Launchpad on WS 3 and Fast Switcher Launch plugin still spawn new multi-window instances.
        documentObject.dispatchEvent({ altKey: true, code: "Digit3", key: "3", type: "keydown" });
        await flushMicrotasks();
        const launchpadCard = stage.querySelector(
            '.tile-empty-card[data-type-id="app-docs:documents"]'
        );
        assert.ok(launchpadCard, "empty WS 3 launchpad must list app-docs:documents");
        launchpadCard.click();
        await flushMicrotasks();
        assert.equal(
            documentObject.querySelectorAll(".tile-ws-pill")[2].getAttribute("aria-selected"),
            "true",
            "Empty Launchpad click must open a new window on WS 3"
        );
        assert.equal(
            stage.querySelectorAll('.tile-window[data-type-id="app-docs:documents"]').length,
            4
        );

        documentObject.dispatchEvent({ altKey: true, key: "p", type: "keydown" });
        const launchScopeBtn = [...documentObject.querySelectorAll(".tile-switcher-scope-btn")].find(
            (btn) => btn.textContent === "Launch plugin"
        );
        assert.ok(launchScopeBtn);
        launchScopeBtn.click();
        const docsLaunchRow = [...documentObject.querySelectorAll(".tile-switcher-row")].find(
            (row) => row.textContent?.includes("Documents")
        );
        assert.ok(docsLaunchRow);
        docsLaunchRow.click();
        await flushMicrotasks();
        assert.equal(
            stage.querySelectorAll('.tile-window[data-type-id="app-docs:documents"]').length,
            5,
            "Fast Switcher Launch plugin must still spawn a new multi-window instance"
        );

        // 5. Singleton plugin (app-log) ignores Ctrl+Click and stays capped at 1 instance across workspaces.
        const logRibbonBtn = documentObject.querySelector(
            '.tile-ribbon-btn[data-type-id="app-log:log-viewer"]'
        );
        assert.ok(logRibbonBtn);
        logRibbonBtn.dispatchEvent({ ctrlKey: false, type: "click" });
        await flushMicrotasks();
        assert.equal(
            stage.querySelectorAll('.tile-window[data-type-id="app-log:log-viewer"]').length,
            1
        );

        documentObject.dispatchEvent({ altKey: true, code: "Digit4", key: "4", type: "keydown" });
        await flushMicrotasks();
        logRibbonBtn.dispatchEvent({ ctrlKey: true, type: "click" });
        await flushMicrotasks();
        assert.equal(
            documentObject.querySelectorAll(".tile-ws-pill")[2].getAttribute("aria-selected"),
            "true",
            "Ctrl+Click on singleton app-log must still jump to its sole instance on WS 3"
        );
        assert.equal(
            stage.querySelectorAll('.tile-window[data-type-id="app-log:log-viewer"]').length,
            1,
            "singleton app-log must never spawn a 2nd instance even with Ctrl+Click"
        );
    } finally {
        app.dispose();
    }
});
