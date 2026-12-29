// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * End-to-end integration tests for Frontend `0.10.0` Wave 3 flows mounted against the real
 * Tile App Shell (`mountApp`): startup recovery overlay, unified Command Palette & Core/External
 * `shell.registerCommand`, system theme + density/motion sandbox propagation, live i18n switching,
 * workspace pill context menu/presets/mobile cycle/SSE connection pill, Android hardware Back
 * priority stack, declarative view persisted filter/sort state, and plugin runtime error recovery.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { mountApp } from "../../frontend/app.js";
import {
    createMockDocumentFromIndexHtml,
    createMockGlobalObject,
    flushMicrotasks,
} from "./helpers/mock_dom.mjs";
import {
    createSandboxTestHarness,
    settleSandboxMessages,
} from "./helpers/sandbox_bridge.mjs";
import { createSkeletonTransport } from "./helpers/shell_harness.mjs";

const DESKTOP_STAGE_HEIGHT_PX = 824;
const DESKTOP_STAGE_WIDTH_PX = 1360;
const RIBBON_DESKTOP_WIDTH_PX = 44;
const TOPBAR_HEIGHT_PX = 36;

/**
 * Builds a minimal active Core UI plugin descriptor declaring one multi-window slot.
 * @param {string} id Canonical plugin ID.
 * @param {string} title Display name.
 * @param {string} slotId Window slot ID.
 * @param {boolean} [isDefault] Marks preferred initial window type.
 */
function createCoreWindowPluginDescriptor(id, title, slotId, isDefault = false) {
    return {
        active: true,
        blockHandlers: [],
        declarativeViews: [],
        description: `${title} integration test plugin.`,
        enabled: true,
        entityHandlers: [],
        fileHandlers: [],
        id,
        name: title,
        origin: "core",
        packageFormat: "directory",
        permissions: ["config:read", "file:read"],
        required: isDefault,
        riskCategory: "inspectable_script",
        riskLabel: "Medium",
        riskLevel: "medium",
        rulesetFiles: [],
        status: "active",
        sync: null,
        ui: {
            entry: `ui/${id}.js`,
            styles: null,
            tagName: null,
        },
        uiSlots: [
            {
                default: isDefault,
                id: slotId,
                order: isDefault ? 10 : 30,
                placement: "top",
                region: "window",
                title,
                windowMode: "multi",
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

/**
 * Builds an active External sandboxed UI plugin descriptor declaring one multi-window slot.
 * @param {string} id Canonical plugin ID.
 * @param {string} title Display name.
 * @param {string} slotId Window slot ID.
 */
function createExternalWindowPluginDescriptor(id, title, slotId) {
    return {
        active: true,
        blockHandlers: [],
        declarativeViews: [],
        description: `${title} external sandbox plugin.`,
        enabled: true,
        entityHandlers: [],
        fileHandlers: [],
        id,
        name: title,
        origin: "external",
        packageFormat: "directory",
        permissions: ["config:read"],
        required: false,
        riskCategory: "isolated_ui_context",
        riskLabel: "Medium (Sandboxed UI)",
        riskLevel: "medium",
        rulesetFiles: [],
        status: "active",
        sync: null,
        ui: {
            entry: `ui/${id}.js`,
            styles: null,
            tagName: null,
        },
        uiSlots: [
            {
                default: false,
                id: slotId,
                order: 50,
                placement: "top",
                region: "window",
                title,
                windowMode: "multi",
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

/**
 * Creates a reusable mounted App Shell test harness combining real `mountApp`,
 * `createMockDocumentFromIndexHtml`, `createSkeletonTransport`, and `createSandboxTestHarness`.
 * @param {{
 *   externalModules?: Record<string, any>,
 *   initialColorSchemeLight?: boolean,
 *   initialViewport?: { height: number, width: number },
 *   pluginModules?: Record<string, any>,
 *   plugins?: Array<Record<string, any>>,
 *   transportOverrides?: Record<string, any>,
 * }} [options] Harness overrides.
 */
async function createIntegrationHarness(options = {}) {
    const documentObject = createMockDocumentFromIndexHtml();
    const viewportWidth = options.initialViewport?.width ?? DESKTOP_STAGE_WIDTH_PX + RIBBON_DESKTOP_WIDTH_PX;
    const viewportHeight = options.initialViewport?.height ?? DESKTOP_STAGE_HEIGHT_PX + TOPBAR_HEIGHT_PX;
    let stageWidth = viewportWidth < 640 ? viewportWidth : viewportWidth - RIBBON_DESKTOP_WIDTH_PX;
    let stageHeight = viewportHeight - TOPBAR_HEIGHT_PX;

    const colorSchemeQuery = createMockMediaQueryList(Boolean(options.initialColorSchemeLight));
    const copiedTexts = [];
    const baseGlobal = createMockGlobalObject({
        document: documentObject,
        innerHeight: viewportHeight,
        innerWidth: viewportWidth,
        matchMedia(query) {
            if (query === "(prefers-color-scheme: light)") {
                return colorSchemeQuery;
            }
            return { addEventListener() {}, matches: false, media: String(query), removeEventListener() {} };
        },
        navigator: {
            clipboard: {
                async writeText(text) {
                    copiedTexts.push(String(text));
                },
            },
        },
    });

    const sandboxBridge = createSandboxTestHarness({
        baseGlobal,
        modulesByPluginId: options.externalModules ?? {},
    });
    const globalObject = sandboxBridge.globalObject;

    const stage = documentObject.getElementById("tile-stage");
    stage.getBoundingClientRect = () => ({
        bottom: stageHeight + TOPBAR_HEIGHT_PX,
        height: stageHeight,
        left: viewportWidth < 640 ? 0 : RIBBON_DESKTOP_WIDTH_PX,
        right: stageWidth + (viewportWidth < 640 ? 0 : RIBBON_DESKTOP_WIDTH_PX),
        top: TOPBAR_HEIGHT_PX,
        width: stageWidth,
    });

    const pluginList = Array.isArray(options.plugins) ? options.plugins : [];
    const pluginModules = options.pluginModules ?? {};
    const transport = createSkeletonTransport({
        async listFileHandlers() {
            return [];
        },
        async listPlugins() {
            return pluginList;
        },
        async listVaults() {
            return {
                activeVaultId: "vault-demo",
                activeVaultPath: "/tmp/demo-vault",
                vaults: [
                    {
                        id: "vault-demo",
                        name: "Demo vault",
                        path: "/tmp/demo-vault",
                    },
                ],
            };
        },
        ...(options.transportOverrides ?? {}),
    });

    const app = mountApp({
        documentObject,
        fetchPluginAssetText: sandboxBridge.fetchPluginAssetText,
        globalObject,
        importPluginModule: async (url) => {
            if (typeof pluginModules[url] === "function") {
                return await pluginModules[url]();
            }
            if (Object.hasOwn(pluginModules, url)) {
                return pluginModules[url];
            }
            return null;
        },
        onSandboxIframeMounted: sandboxBridge.onSandboxIframeMounted,
        transport,
    });
    await app.ready;
    await flushMicrotasks();

    const setViewportSize = (nextWidth, nextHeight) => {
        globalObject.innerWidth = nextWidth;
        globalObject.innerHeight = nextHeight;
        stageWidth = nextWidth < 640 ? nextWidth : nextWidth - RIBBON_DESKTOP_WIDTH_PX;
        stageHeight = nextHeight - TOPBAR_HEIGHT_PX;
        stage.getBoundingClientRect = () => ({
            bottom: stageHeight + TOPBAR_HEIGHT_PX,
            height: stageHeight,
            left: nextWidth < 640 ? 0 : RIBBON_DESKTOP_WIDTH_PX,
            right: stageWidth + (nextWidth < 640 ? 0 : RIBBON_DESKTOP_WIDTH_PX),
            top: TOPBAR_HEIGHT_PX,
            width: stageWidth,
        });
        globalObject.dispatchEvent({ type: "resize" });
    };

    return {
        app,
        appShell: documentObject.getElementById("app-shell"),
        colorSchemeQuery,
        copiedTexts,
        documentObject,
        globalObject,
        sandboxBridge,
        setViewportSize,
        stage,
        transport,
    };
}

/**
 * Creates a controllable `MediaQueryList` mock supporting `change` event dispatch.
 * @param {boolean} initialMatches Initial media query match state.
 */
function createMockMediaQueryList(initialMatches) {
    /** @type {Set<Function>} */
    const listeners = new Set();
    const list = {
        addEventListener(type, handler) {
            if (type === "change" && typeof handler === "function") {
                listeners.add(handler);
            }
        },
        dispatchChange(nextMatches) {
            list.matches = Boolean(nextMatches);
            for (const handler of [...listeners]) {
                handler({ matches: list.matches, media: list.media, type: "change" });
            }
        },
        matches: Boolean(initialMatches),
        media: "(prefers-color-scheme: light)",
        removeEventListener(type, handler) {
            if (type === "change") {
                listeners.delete(handler);
            }
        },
    };
    return list;
}

/**
 * Finds a visible context menu action button by its exact trimmed label text.
 * @param {Document} documentObject DOM document.
 * @param {string} label Exact menu item label.
 * @returns {HTMLButtonElement | null}
 */
function findContextMenuButton(documentObject, label) {
    const menus = documentObject.querySelectorAll(".context-menu");
    for (const menu of menus) {
        if (menu.hidden) {
            continue;
        }
        const buttons = menu.querySelectorAll("button");
        for (const button of buttons) {
            if (button.textContent.trim() === label) {
                return /** @type {HTMLButtonElement} */ (button);
            }
        }
    }
    return null;
}

test("startup recovery overlay displays error, locks appShell inert, copies error details, and recovers cleanly on retry", async () => {
    let runtimeAvailable = false;
    const corePlugin = createCoreWindowPluginDescriptor("core-notes", "Notes", "main", true);
    const harness = await createIntegrationHarness({
        pluginModules: {
            "mock-plugin://core-notes/ui/core-notes.js": {
                activate(context) {
                    const unregister = context.shell.registerWindowType({
                        default: true,
                        id: "core-notes:main",
                        mount(windowContext) {
                            const content = windowContext.container.ownerDocument.createElement("div");
                            content.className = "notes-ready-marker";
                            content.textContent = "Notes ready";
                            windowContext.container.replaceChildren(content);
                            return () => {};
                        },
                        title: "Notes",
                        windowMode: "multi",
                    });
                    return { dispose: unregister };
                },
            },
        },
        plugins: [corePlugin],
        transportOverrides: {
            async getRuntimeStatus() {
                if (!runtimeAvailable) {
                    throw new Error("Core runtime IPC unavailable during startup.");
                }
                return {
                    applicationName: "Stratomicon",
                    coreVersion: "0.10.0",
                    health: "ready",
                    mode: "local_vault",
                    vaultEpoch: 1,
                    vaultPath: "/tmp/demo-vault",
                };
            },
        },
    });

    const { app, appShell, copiedTexts, documentObject, stage } = harness;
    try {
        const errorScreen = documentObject.getElementById("startup-error-screen");
        const errorMessage = documentObject.getElementById("startup-error-message");
        const copyButton = documentObject.getElementById("startup-error-copy-btn");
        const retryButton = documentObject.getElementById("startup-error-retry-btn");

        assert.equal(documentObject.getElementById("startup-splash"), null, "startup splash is removed after failure");
        assert.equal(errorScreen.hidden, false, "startup recovery overlay must be visible on bootstrap failure");
        assert.equal(errorMessage.textContent, "Core runtime IPC unavailable during startup.");
        assert.equal(appShell.inert, true, "appShell must be inert while startup error screen is open");
        assert.equal(retryButton.disabled, false, "retry button must be enabled when retry callback is attached");

        copyButton.click();
        await flushMicrotasks();
        assert.deepEqual(
            copiedTexts,
            ["Core runtime IPC unavailable during startup."],
            "Copy error button must copy exact error text to clipboard"
        );

        runtimeAvailable = true;
        retryButton.click();
        await settleSandboxMessages(20);
        await flushMicrotasks();

        assert.equal(errorScreen.hidden, true, "successful retry must dismiss startup recovery overlay");
        assert.equal(appShell.inert, false, "successful retry must clear appShell inert state");
        assert.equal(
            stage.querySelectorAll('.tile-window[data-type-id="core-notes:main"]').length,
            1,
            "shell must bootstrap and mount default window cleanly after recovery"
        );
        assert.equal(
            documentObject.querySelectorAll(".tile-ws-pill").length,
            5,
            "workspace strip must render after recovery"
        );
    } finally {
        app.dispose();
    }
});

test("unified Command Palette runs built-in shell:* commands and manages Core and sandboxed External registerCommand lifecycles", async () => {
    const coreExecutions = [];
    const externalExecutions = [];
    let disposeExternalTemporaryCommand = null;
    let externalShellProxy = null;
    let pluginsActive = { coreTools: true, externalCommands: true };

    const coreMain = createCoreWindowPluginDescriptor("core-main", "Workspace", "main", true);
    const coreTools = createCoreWindowPluginDescriptor("core-tools", "Core Tools", "tools", false);
    const externalCommandsPlugin = createExternalWindowPluginDescriptor("ext-cmd", "External Commands", "panel");

    const harness = await createIntegrationHarness({
        externalModules: {
            "ext-cmd": {
                activate(context) {
                    externalShellProxy = context.shell;
                    const disposeReport = context.shell.registerCommand({
                        category: "External",
                        description: "Run sandboxed external report.",
                        id: "run-report",
                        keywords: ["audit", "report"],
                        run() {
                            externalExecutions.push("run-report");
                        },
                        title: "Run external report",
                    });
                    disposeExternalTemporaryCommand = context.shell.registerCommand({
                        category: "External",
                        id: "temp-action",
                        run() {
                            externalExecutions.push("temp-action");
                        },
                        title: "Temporary external command",
                    });
                    const disposeWindow = context.shell.registerWindowType({
                        id: "panel",
                        mount(windowContext) {
                            const panel = windowContext.container.ownerDocument.createElement("div");
                            panel.textContent = "External commands host";
                            windowContext.container.replaceChildren(panel);
                            return () => {};
                        },
                        title: "External Commands",
                        windowMode: "multi",
                    });
                    return {
                        dispose() {
                            disposeReport();
                            disposeExternalTemporaryCommand?.();
                            disposeWindow();
                        },
                    };
                },
            },
        },
        pluginModules: {
            "mock-plugin://core-main/ui/core-main.js": {
                activate(context) {
                    const disposeWindow = context.shell.registerWindowType({
                        default: true,
                        id: "core-main:main",
                        mount(windowContext) {
                            const node = windowContext.container.ownerDocument.createElement("div");
                            node.textContent = "Main pane";
                            windowContext.container.replaceChildren(node);
                            return () => {};
                        },
                        title: "Workspace",
                        windowMode: "multi",
                    });
                    return { dispose: disposeWindow };
                },
            },
            "mock-plugin://core-tools/ui/core-tools.js": {
                activate(context) {
                    const disposeCommand = context.shell.registerCommand({
                        category: "Tools",
                        description: "Trigger Core diagnostic ping.",
                        id: "core-tools:ping",
                        keywords: ["ping"],
                        run() {
                            coreExecutions.push("core-tools:ping");
                        },
                        title: "Core tools ping",
                    });
                    const disposeWindow = context.shell.registerWindowType({
                        id: "core-tools:tools",
                        mount(windowContext) {
                            const node = windowContext.container.ownerDocument.createElement("div");
                            node.textContent = "Tools pane";
                            windowContext.container.replaceChildren(node);
                            return () => {};
                        },
                        title: "Core Tools",
                        windowMode: "multi",
                    });
                    return {
                        dispose() {
                            disposeCommand();
                            disposeWindow();
                        },
                    };
                },
            },
        },
        plugins: [coreMain, coreTools, externalCommandsPlugin],
        transportOverrides: {
            async listPlugins() {
                return [
                    coreMain,
                    {
                        ...coreTools,
                        active: pluginsActive.coreTools,
                        enabled: pluginsActive.coreTools,
                        status: pluginsActive.coreTools ? "active" : "disabled",
                    },
                    {
                        ...externalCommandsPlugin,
                        active: pluginsActive.externalCommands,
                        enabled: pluginsActive.externalCommands,
                        status: pluginsActive.externalCommands ? "active" : "disabled",
                    },
                ];
            },
        },
    });

    const { app, documentObject, stage } = harness;
    try {
        // Spawn a second Workspace window so shell:balance-splits resets split ratios cleanly.
        const mainRibbonButton = documentObject.querySelector('.tile-ribbon-btn[data-type-id="core-main:main"]');
        assert.ok(mainRibbonButton);
        mainRibbonButton.click();
        await flushMicrotasks();
        assert.equal(stage.querySelectorAll('.tile-window[data-type-id="core-main:main"]').length, 2);

        // Spawn the external sandboxed window so its iframe boots and registers commands via plugin-bridge/1.
        const externalRibbonButton = documentObject.querySelector('.tile-ribbon-btn[data-type-id="ext-cmd:panel"]');
        assert.ok(externalRibbonButton);
        externalRibbonButton.click();
        await settleSandboxMessages(30);
        await flushMicrotasks();

        // 1. Open Command Palette via Alt+Shift+P and verify built-in, Core, and External commands appear.
        documentObject.dispatchEvent({ altKey: true, key: "P", shiftKey: true, type: "keydown" });
        const switcherBackdrop = documentObject.querySelector(".tile-fast-switcher-backdrop");
        const switcherInput = documentObject.querySelector(".tile-switcher-input");
        assert.equal(switcherBackdrop.hidden, false, "Alt+Shift+P must open Command Palette");

        const commandRows = () => [...documentObject.querySelectorAll(".tile-switcher-row[data-command-id]")];
        const commandIds = () => commandRows().map((row) => row.dataset.commandId);

        assert.ok(commandIds().includes("shell:toggle-theme"), "built-in shell:toggle-theme listed");
        assert.ok(commandIds().includes("shell:balance-splits"), "built-in shell:balance-splits listed");
        assert.ok(commandIds().includes("shell:open-settings"), "built-in shell:open-settings listed");
        assert.ok(commandIds().includes("core-tools:ping"), "Core plugin command listed");
        assert.ok(commandIds().includes("ext-cmd:run-report"), "External sandbox command listed with plugin prefix");
        assert.ok(commandIds().includes("ext-cmd:temp-action"), "Temporary external command listed");

        // Execute built-in shell:toggle-theme.
        assert.equal(documentObject.documentElement.dataset.theme, "dark");
        commandRows().find((row) => row.dataset.commandId === "shell:toggle-theme").click();
        await flushMicrotasks();
        assert.equal(documentObject.documentElement.dataset.theme, "light", "shell:toggle-theme must flip theme");

        // Open Fast Switcher via Alt+P and type `> balance` to verify `>` command mode executes shell:balance-splits.
        documentObject.dispatchEvent({ altKey: true, key: "p", shiftKey: false, type: "keydown" });
        switcherInput.value = "> balance";
        switcherInput.dispatchEvent({ type: "input" });
        assert.ok(
            commandIds().includes("shell:balance-splits"),
            "`>` prefix in Fast Switcher must enter command mode"
        );
        commandRows().find((row) => row.dataset.commandId === "shell:balance-splits").click();
        await flushMicrotasks();
        assert.ok(
            documentObject.getElementById("tile-toast-host").textContent.includes("50/50"),
            "shell:balance-splits must emit balanced-splits confirmation"
        );

        // Execute Core plugin command.
        documentObject.dispatchEvent({ altKey: true, key: "P", shiftKey: true, type: "keydown" });
        commandRows().find((row) => row.dataset.commandId === "core-tools:ping").click();
        assert.deepEqual(coreExecutions, ["core-tools:ping"], "Core command callback must run cleanly");

        // Verify external plugins cannot spoof host-only "shell:command-run" via shell.emit.
        assert.ok(externalShellProxy);
        await assert.rejects(
            () => externalShellProxy.emit("shell:command-run", { commandId: "run-report" }),
            (error) => error?.code === "permission_denied",
            "shell.emit must reject spoofed shell:command-run events with permission_denied"
        );
        await settleSandboxMessages(20);
        assert.deepEqual(externalExecutions, [], "blocked spoof emit must never invoke command callback");

        // Execute External sandboxed command via Command Palette -> host dispatches "shell:command-run" into sandbox.
        documentObject.dispatchEvent({ altKey: true, key: "P", shiftKey: true, type: "keydown" });
        commandRows().find((row) => row.dataset.commandId === "ext-cmd:run-report").click();
        await settleSandboxMessages(25);
        assert.deepEqual(
            externalExecutions,
            ["run-report"],
            "External command must execute inside sandbox via shell:command-run"
        );

        // Invoke external command disposer inside sandbox -> triggers shell.unregisterCommand RPC.
        assert.equal(typeof disposeExternalTemporaryCommand, "function");
        disposeExternalTemporaryCommand();
        await settleSandboxMessages(25);

        documentObject.dispatchEvent({ altKey: true, key: "P", shiftKey: true, type: "keydown" });
        assert.equal(
            commandIds().includes("ext-cmd:temp-action"),
            false,
            "disposed external command must be removed over shell.unregisterCommand"
        );
        assert.equal(
            commandIds().includes("ext-cmd:run-report"),
            true,
            "sibling external command must remain registered"
        );

        // Execute built-in shell:open-settings to open Settings modal cleanly.
        commandRows().find((row) => row.dataset.commandId === "shell:open-settings").click();
        assert.equal(documentObject.getElementById("settings-modal").hidden, false);

        // Unload both core-tools and ext-cmd via Settings -> Plugins -> Reload plugins -> commands auto-removed.
        pluginsActive = { coreTools: false, externalCommands: false };
        documentObject.getElementById("settings-tab-plugins").click();
        await flushMicrotasks();
        const reloadButton = documentObject.querySelector('button[data-action="reload-plugins"]');
        assert.ok(reloadButton);
        reloadButton.click();
        await settleSandboxMessages(30);
        await flushMicrotasks();

        documentObject.getElementById("settings-close-button").click();
        documentObject.dispatchEvent({ altKey: true, key: "P", shiftKey: true, type: "keydown" });
        assert.equal(
            commandIds().includes("core-tools:ping"),
            false,
            "unloaded Core plugin command must be removed automatically"
        );
        assert.equal(
            commandIds().includes("ext-cmd:run-report"),
            false,
            "unloaded External plugin command must be removed automatically"
        );
    } finally {
        app.dispose();
    }
});

test("system theme tracks prefers-color-scheme live while UI density and reduced motion persist and propagate into sandboxed iframes", async () => {
    const receivedSandboxThemeEvents = [];
    const externalThemePlugin = createExternalWindowPluginDescriptor("ext-theme", "External Theme", "panel");
    const harness = await createIntegrationHarness({
        externalModules: {
            "ext-theme": {
                activate(context) {
                    const unsubscribeTheme = context.shell.on("theme:changed", (payload) => {
                        receivedSandboxThemeEvents.push(payload);
                    });
                    const disposeWindow = context.shell.registerWindowType({
                        id: "panel",
                        mount(windowContext) {
                            const node = windowContext.container.ownerDocument.createElement("div");
                            node.textContent = "Theme observer";
                            windowContext.container.replaceChildren(node);
                            return () => {};
                        },
                        title: "External Theme",
                        windowMode: "multi",
                    });
                    return {
                        dispose() {
                            unsubscribeTheme();
                            disposeWindow();
                        },
                    };
                },
            },
        },
        initialColorSchemeLight: true,
        plugins: [externalThemePlugin],
    });

    const { app, colorSchemeQuery, documentObject, sandboxBridge, transport } = harness;
    try {
        // Launch external plugin window so its sandboxed iframe is live.
        const externalRibbonButton = documentObject.querySelector('.tile-ribbon-btn[data-type-id="ext-theme:panel"]');
        assert.ok(externalRibbonButton);
        externalRibbonButton.click();
        await settleSandboxMessages(30);
        await flushMicrotasks();

        assert.equal(sandboxBridge.frames.length, 1, "external plugin iframe must be mounted");
        const sandboxDocumentRoot = sandboxBridge.frames[0].frameDocument.documentElement;
        assert.equal(sandboxDocumentRoot.dataset.density, "comfortable");
        assert.equal(sandboxDocumentRoot.dataset.motion, "system");

        // Open Settings -> Appearance.
        documentObject.getElementById("ribbon-settings-button").click();
        const themeSelect = documentObject.getElementById("settings-theme-select");
        const densitySelect = documentObject.getElementById("settings-ui-density-select");
        const motionSelect = documentObject.getElementById("settings-reduced-motion-select");

        // 1. Select "system" theme -> resolves light via mocked matchMedia("(prefers-color-scheme: light)").
        themeSelect.value = "system";
        themeSelect.dispatchEvent({ type: "change" });
        await settleSandboxMessages(25);
        await flushMicrotasks();

        assert.equal(documentObject.documentElement.dataset.theme, "light");
        assert.equal(sandboxDocumentRoot.dataset.theme, "light");
        assert.ok(
            transport.configWrites.some(
                (entry) =>
                    entry.scope.kind === "module" &&
                    entry.scope.name === "global" &&
                    entry.key === "theme" &&
                    entry.value === "system"
            ),
            "selecting system theme must persist global.theme = system"
        );

        // Live OS color-scheme change to dark updates host and sandbox iframe immediately.
        colorSchemeQuery.dispatchChange(false);
        await settleSandboxMessages(25);
        assert.equal(documentObject.documentElement.dataset.theme, "dark");
        assert.equal(sandboxDocumentRoot.dataset.theme, "dark");
        assert.equal(receivedSandboxThemeEvents.at(-1)?.theme, "dark");

        // Live OS color-scheme change back to light updates host and sandbox iframe.
        colorSchemeQuery.dispatchChange(true);
        await settleSandboxMessages(25);
        assert.equal(documentObject.documentElement.dataset.theme, "light");
        assert.equal(sandboxDocumentRoot.dataset.theme, "light");

        // 2. Switch UI density to "compact" -> updates dataset, persists app.ui_density, propagates to iframe.
        densitySelect.value = "compact";
        densitySelect.dispatchEvent({ type: "change" });
        await settleSandboxMessages(25);
        await flushMicrotasks();

        assert.equal(documentObject.documentElement.dataset.density, "compact");
        assert.equal(sandboxDocumentRoot.dataset.density, "compact");
        assert.equal(receivedSandboxThemeEvents.at(-1)?.density, "compact");
        assert.ok(
            transport.configWrites.some(
                (entry) =>
                    entry.scope.kind === "module" &&
                    entry.scope.name === "app" &&
                    entry.key === "ui_density" &&
                    entry.value === "compact"
            ),
            "changing density must persist app.ui_density = compact"
        );

        // 3. Switch reduced motion to "reduce" -> updates dataset, persists app.reduced_motion, propagates to iframe.
        motionSelect.value = "reduce";
        motionSelect.dispatchEvent({ type: "change" });
        await settleSandboxMessages(25);
        await flushMicrotasks();

        assert.equal(documentObject.documentElement.dataset.motion, "reduce");
        assert.equal(sandboxDocumentRoot.dataset.motion, "reduce");
        assert.equal(receivedSandboxThemeEvents.at(-1)?.motion, "reduce");
        assert.ok(
            transport.configWrites.some(
                (entry) =>
                    entry.scope.kind === "module" &&
                    entry.scope.name === "app" &&
                    entry.key === "reduced_motion" &&
                    entry.value === "reduce"
            ),
            "changing reduced motion must persist app.reduced_motion = reduce"
        );
    } finally {
        app.dispose();
    }
});

test("live i18n language switching persists global.language, translates DOM labels, and emits clean German toast", async () => {
    const harness = await createIntegrationHarness();
    const { app, documentObject, transport } = harness;
    try {
        const languageSelect = documentObject.getElementById("vault-language-select");
        const appearanceTab = documentObject.getElementById("settings-tab-appearance");
        const serverTab = documentObject.getElementById("settings-tab-server");
        const colorThemeLabel = documentObject.querySelector('[data-i18n="settings.appearance.colorTheme"]');
        const vaultCreateTitle = documentObject.querySelector('[data-i18n="vault.createTitle"]');
        const settingsHeading = documentObject.querySelector('[data-i18n="settings.title"]');

        assert.equal(appearanceTab.textContent, "Appearance");
        assert.equal(vaultCreateTitle.textContent, "Create new vault");

        languageSelect.value = "de";
        languageSelect.dispatchEvent({ type: "change" });
        await flushMicrotasks();

        assert.equal(documentObject.documentElement.lang, "de");
        assert.equal(appearanceTab.textContent, "Erscheinungsbild");
        assert.equal(serverTab.textContent, "Lokaler Server");
        assert.equal(settingsHeading.textContent, "Einstellungen");
        assert.equal(vaultCreateTitle.textContent, "Neuen Vault erstellen");
        assert.ok(
            transport.configWrites.some(
                (entry) =>
                    entry.scope.kind === "module" &&
                    entry.scope.name === "global" &&
                    entry.key === "language" &&
                    entry.value === "de"
            ),
            "switching language must persist global.language = de"
        );

        const toastText = documentObject.getElementById("tile-toast-host").textContent;
        assert.ok(
            toastText.includes("Oberflächensprache auf de umgestellt."),
            `expected localized German confirmation toast, received: ${toastText}`
        );
        assert.equal(
            toastText.toLowerCase().includes("placeholder"),
            false,
            "language toast must never contain placeholder copy"
        );

        // Switching live to en-GB updates lang attribute and regional UI spelling immediately.
        languageSelect.value = "en-GB";
        languageSelect.dispatchEvent({ type: "change" });
        await flushMicrotasks();
        assert.equal(documentObject.documentElement.lang, "en-GB");
        assert.equal(colorThemeLabel.textContent, "Colour theme");
    } finally {
        app.dispose();
    }
});

test("workspace pill context menu, presets, mobile window cycle buttons, and HTTP SSE connection pill work end-to-end", async () => {
    let connectionStateCallback = null;
    let reconnectCalls = 0;
    const coreDocs = createCoreWindowPluginDescriptor("core-docs", "Documents", "docs", true);

    const harness = await createIntegrationHarness({
        pluginModules: {
            "mock-plugin://core-docs/ui/core-docs.js": {
                activate(context) {
                    let instanceIndex = 0;
                    const disposeWindow = context.shell.registerWindowType({
                        default: true,
                        id: "core-docs:docs",
                        mount(windowContext) {
                            instanceIndex += 1;
                            const label = `Document ${instanceIndex}`;
                            windowContext.windowShell.setTitle(label);
                            const node = windowContext.container.ownerDocument.createElement("div");
                            node.textContent = label;
                            windowContext.container.replaceChildren(node);
                            return () => {};
                        },
                        title: "Documents",
                        windowMode: "multi",
                    });
                    return { dispose: disposeWindow };
                },
            },
        },
        plugins: [coreDocs],
        transportOverrides: {
            subscribeEvents(_onEvent, subscribeOptions) {
                connectionStateCallback = subscribeOptions?.onConnectionStateChange ?? null;
                const unsubscribe = () => {};
                unsubscribe.reconnectNow = () => {
                    reconnectCalls += 1;
                };
                return unsubscribe;
            },
        },
    });

    const { app, documentObject, setViewportSize, stage } = harness;
    try {
        // Spawn a second Documents window in Workspace 1 and expand visible workspace slots from 5 to 6.
        documentObject.querySelector('.tile-ribbon-btn[data-type-id="core-docs:docs"]').click();
        documentObject.getElementById("tile-ws-add-btn").click();
        await flushMicrotasks();

        assert.equal(documentObject.querySelectorAll(".tile-ws-pill").length, 6);
        assert.equal(stage.querySelectorAll('.tile-window[data-type-id="core-docs:docs"]').length, 2);

        // 1. Right-click Workspace 1 pill -> inspect context menu entries.
        const workspacePill1 = documentObject.querySelector('.tile-ws-pill[data-workspace-id="1"]');
        workspacePill1.dispatchEvent({ clientX: 32, clientY: 18, type: "contextmenu" });

        assert.ok(findContextMenuButton(documentObject, "Rename workspace"));
        assert.ok(findContextMenuButton(documentObject, "Balance splits"));
        assert.ok(findContextMenuButton(documentObject, "Swap with workspace"));
        assert.ok(findContextMenuButton(documentObject, "Save layout preset..."));
        assert.ok(findContextMenuButton(documentObject, "Close all windows in workspace"));
        assert.ok(findContextMenuButton(documentObject, "Hide extra empty workspace slots"));

        // Save Workspace 1's 2-window layout as a preset via the context menu prompt.
        findContextMenuButton(documentObject, "Save layout preset...").click();
        const promptInput = documentObject.querySelector('[data-shell-prompt-input="true"]');
        const promptConfirm = documentObject.querySelector('[data-shell-dialog-confirm="true"]');
        assert.ok(promptInput && promptConfirm);
        promptInput.value = "Dual Writing";
        promptConfirm.click();
        await flushMicrotasks();

        // Hide extra workspace slot via context menu -> shrinks back from 6 to 5.
        workspacePill1.dispatchEvent({ clientX: 32, clientY: 18, type: "contextmenu" });
        findContextMenuButton(documentObject, "Hide extra empty workspace slots").click();
        await flushMicrotasks();
        assert.equal(documentObject.querySelectorAll(".tile-ws-pill").length, 5);

        // Switch to empty Workspace 2 and apply the saved "Dual Writing" layout preset from its context menu.
        const workspacePill2 = documentObject.querySelector('.tile-ws-pill[data-workspace-id="2"]');
        workspacePill2.click();
        await flushMicrotasks();
        workspacePill2.dispatchEvent({ clientX: 64, clientY: 18, type: "contextmenu" });
        const applySubmenuTrigger = findContextMenuButton(documentObject, "Apply layout preset");
        assert.ok(applySubmenuTrigger, "saved preset must appear under Apply layout preset submenu");
        applySubmenuTrigger.click();
        const presetItem = findContextMenuButton(documentObject, "Dual Writing");
        assert.ok(presetItem, "Dual Writing preset must appear in submenu");
        presetItem.click();
        await flushMicrotasks();

        const visibleWindowsWorkspace2 = [...stage.querySelectorAll(".tile-window")].filter(
            (tile) => !tile.classList.contains("is-hidden-tile")
        );
        assert.equal(
            visibleWindowsWorkspace2.length,
            2,
            "applying saved preset must recreate both windows in Workspace 2"
        );

        // 2. Resize to mobile width so mobile prev/next window cycle buttons appear and cycle focus.
        setViewportSize(480, 800);
        await flushMicrotasks();

        const previousCycleButton = documentObject.querySelector('.tile-mobile-cycle-btn[data-cycle-direction="-1"]');
        const nextCycleButton = documentObject.querySelector('.tile-mobile-cycle-btn[data-cycle-direction="1"]');
        assert.equal(previousCycleButton.hidden, false, "mobile prev window cycle button must be visible");
        assert.equal(nextCycleButton.hidden, false, "mobile next window cycle button must be visible");

        const readFocusedWindowId = () =>
            stage.querySelector('.tile-window[data-focused="true"]')?.dataset?.windowId ?? null;
        const firstFocusedId = readFocusedWindowId();
        assert.ok(firstFocusedId);

        nextCycleButton.click();
        await flushMicrotasks();
        const secondFocusedId = readFocusedWindowId();
        assert.ok(secondFocusedId && secondFocusedId !== firstFocusedId, "next button must cycle focus to sibling window");

        previousCycleButton.click();
        await flushMicrotasks();
        assert.equal(readFocusedWindowId(), firstFocusedId, "prev button must cycle focus back to original window");

        // 3. HTTP SSE connection pill reacts to onConnectionStateChange and triggers reconnectNow().
        assert.equal(typeof connectionStateCallback, "function");
        const connectionPill = documentObject.querySelector(".tile-connection-pill");
        assert.ok(connectionPill);
        assert.equal(connectionPill.hidden, true);

        connectionStateCallback("reconnecting");
        assert.equal(connectionPill.hidden, false);
        assert.equal(connectionPill.dataset.state, "reconnecting");
        connectionPill.click();
        assert.equal(reconnectCalls, 1, "clicking connection pill must invoke reconnectNow()");

        connectionStateCallback("connected");
        assert.equal(connectionPill.hidden, true);
        assert.equal(connectionPill.dataset.state, "connected");
    } finally {
        app.dispose();
    }
});

test("Android hardware Back handler dismisses active surfaces in strict priority order and cleans up on dispose", async () => {
    let coreShellApi = null;
    let activeWindowShell = null;
    const coreMobile = createCoreWindowPluginDescriptor("core-mobile", "Mobile Notes", "main", true);

    const harness = await createIntegrationHarness({
        initialViewport: { height: 720, width: 480 },
        pluginModules: {
            "mock-plugin://core-mobile/ui/core-mobile.js": {
                activate(context) {
                    coreShellApi = context.shell;
                    const disposeWindow = context.shell.registerWindowType({
                        default: true,
                        id: "core-mobile:main",
                        mount(windowContext) {
                            activeWindowShell = windowContext.windowShell;
                            const disposeDrawer = windowContext.windowShell.registerDrawerView("left", {
                                id: "outline",
                                mount(drawerContainer) {
                                    const node = drawerContainer.ownerDocument.createElement("div");
                                    node.textContent = "Outline drawer";
                                    drawerContainer.replaceChildren(node);
                                    return () => {};
                                },
                                title: "Outline",
                            });
                            const content = windowContext.container.ownerDocument.createElement("div");
                            content.textContent = "Mobile canvas";
                            windowContext.container.replaceChildren(content);
                            return () => {
                                disposeDrawer();
                            };
                        },
                        title: "Mobile Notes",
                        windowMode: "multi",
                    });
                    return { dispose: disposeWindow };
                },
            },
        },
        plugins: [coreMobile],
    });

    const { app, documentObject, globalObject, stage } = harness;
    try {
        assert.equal(typeof globalObject.__stratomiconHandleBack, "function");
        assert.ok(coreShellApi && activeWindowShell);

        // Layer 7 (lowest): open narrow-tile overlay drawer on the focused window.
        activeWindowShell.setDrawerOpen("left", true);
        await flushMicrotasks();
        const tileWindow = stage.querySelector(".tile-window");
        const leftDrawer = tileWindow.querySelector(".tile-drawer-left");
        assert.equal(tileWindow.dataset.drawerMode, "overlay");
        assert.equal(leftDrawer.hidden, false);

        // Layer 6: open Vault Manager modal via Command Palette.
        documentObject.dispatchEvent({ altKey: true, key: "P", shiftKey: true, type: "keydown" });
        documentObject.querySelector('.tile-switcher-row[data-command-id="shell:open-vaults"]').click();
        await flushMicrotasks();
        const vaultModal = documentObject.getElementById("vault-modal");
        assert.equal(vaultModal.hidden, false);

        // Layer 5: open Settings modal on top.
        documentObject.getElementById("ribbon-settings-button").click();
        const settingsModal = documentObject.getElementById("settings-modal");
        assert.equal(settingsModal.hidden, false);

        // Layer 4: open Shortcuts modal on top.
        documentObject.getElementById("tile-shortcuts-btn").click();
        const shortcutsBackdrop = documentObject.querySelector(".tile-shortcuts-backdrop");
        assert.equal(shortcutsBackdrop.hidden, false);

        // Layer 3: open Fast Switcher on top via Ribbon top-left trigger.
        documentObject.getElementById("tile-ribbon-switcher-btn").click();
        const switcherBackdrop = documentObject.querySelector(".tile-fast-switcher-backdrop");
        assert.equal(switcherBackdrop.hidden, false);

        // Layer 2: open Shell popover on top.
        coreShellApi.showPopover({
            anchor: documentObject.getElementById("tile-topbar"),
            ariaLabel: "Back stack popover",
            mount(popoverContainer) {
                const body = popoverContainer.ownerDocument.createElement("div");
                body.textContent = "Popover content";
                popoverContainer.replaceChildren(body);
            },
        });
        assert.ok(documentObject.querySelector(".shell-popover"), "shell popover must be mounted");

        // Layer 1 (highest): open Shell context menu on top.
        coreShellApi.showContextMenu(24, 24, [{ label: "Menu action", onSelect() {} }]);
        const contextMenuElement = documentObject.querySelector(".context-menu");
        assert.equal(contextMenuElement.hidden, false);

        // Dismiss strictly in priority order:
        // 1. Context menu
        assert.equal(globalObject.__stratomiconHandleBack(), true);
        assert.equal(contextMenuElement.hidden, true, "step 1 must close context menu");
        assert.ok(documentObject.querySelector(".shell-popover"), "popover stays open after step 1");

        // 2. Popover
        assert.equal(globalObject.__stratomiconHandleBack(), true);
        assert.equal(documentObject.querySelector(".shell-popover"), null, "step 2 must close popover");
        assert.equal(switcherBackdrop.hidden, false, "Fast Switcher stays open after step 2");

        // 3. Fast Switcher
        assert.equal(globalObject.__stratomiconHandleBack(), true);
        assert.equal(switcherBackdrop.hidden, true, "step 3 must close Fast Switcher");
        assert.equal(shortcutsBackdrop.hidden, false, "Shortcuts modal stays open after step 3");

        // 4. Shortcuts modal
        assert.equal(globalObject.__stratomiconHandleBack(), true);
        assert.equal(shortcutsBackdrop.hidden, true, "step 4 must close Shortcuts modal");
        assert.equal(settingsModal.hidden, false, "Settings modal stays open after step 4");

        // 5. Settings modal
        assert.equal(globalObject.__stratomiconHandleBack(), true);
        assert.equal(settingsModal.hidden, true, "step 5 must close Settings modal");
        assert.equal(vaultModal.hidden, false, "Vault modal stays open after step 5");

        // 6. Vault modal
        assert.equal(globalObject.__stratomiconHandleBack(), true);
        assert.equal(vaultModal.hidden, true, "step 6 must close Vault modal");
        assert.equal(leftDrawer.hidden, false, "narrow-tile overlay drawer stays open after step 6");

        // 7. Narrow-tile overlay drawer
        assert.equal(globalObject.__stratomiconHandleBack(), true);
        assert.equal(leftDrawer.hidden, true, "step 7 must close narrow-tile overlay drawer");

        // 8. Nothing left open -> returns false to hand back to OS.
        assert.equal(globalObject.__stratomiconHandleBack(), false);
    } finally {
        app.dispose();
    }

    assert.equal(
        globalObject.__stratomiconHandleBack,
        undefined,
        "app.dispose() must remove globalObject.__stratomiconHandleBack"
    );
});

test("declarative view persists filter and sort across close-undo and restore, and failing UI plugin error clears after Reload plugins", async () => {
    let flakyShouldFail = true;
    const recordedQueries = [];

    const taskTrackerPlugin = {
        active: true,
        blockHandlers: [],
        declarativeViews: [
            {
                actions: [],
                columns: [
                    { field: "title", label: "Title", renderer: "text", sortable: true },
                    { field: "status", label: "Status", renderer: "badge", sortable: true },
                ],
                description: "Filterable and sortable task table.",
                icon: "table",
                id: "tasks-table",
                order: 20,
                pageSize: 25,
                source: {
                    entityType: "task",
                    filters: [],
                    sorts: [],
                    target: "entities",
                },
                title: "Tasks table",
                viewType: "table",
            },
        ],
        description: "Zero-code declarative task views.",
        enabled: true,
        entityHandlers: [],
        fileHandlers: [],
        id: "task-tracker",
        name: "Task tracker",
        origin: "external",
        packageFormat: "directory",
        permissions: ["file:read"],
        required: false,
        riskCategory: "declarative_only",
        riskLabel: "Low",
        riskLevel: "low",
        rulesetFiles: [],
        status: "active",
        sync: null,
        ui: null,
        uiSlots: [],
        vaultSeeds: [],
        version: "0.1.0",
        wasmArtifactAvailable: false,
        wasmCommands: [],
        wasmDeclared: false,
        wasmEnabled: false,
    };

    const flakyPlugin = createCoreWindowPluginDescriptor("flaky-plugin", "Flaky Plugin", "flaky-win", false);

    const harness = await createIntegrationHarness({
        pluginModules: {
            "mock-plugin://flaky-plugin/ui/flaky-plugin.js": async () => {
                if (flakyShouldFail) {
                    throw new Error("Flaky plugin module failed to initialize.");
                }
                return {
                    activate(context) {
                        const disposeWindow = context.shell.registerWindowType({
                            id: "flaky-plugin:flaky-win",
                            mount(windowContext) {
                                const node = windowContext.container.ownerDocument.createElement("div");
                                node.textContent = "Flaky plugin recovered";
                                windowContext.container.replaceChildren(node);
                                return () => {};
                            },
                            title: "Flaky Plugin",
                            windowMode: "multi",
                        });
                        return { dispose: disposeWindow };
                    },
                };
            },
        },
        plugins: [taskTrackerPlugin, flakyPlugin],
        transportOverrides: {
            async queryVault(query) {
                recordedQueries.push(JSON.parse(JSON.stringify(query)));
                return {
                    hasMore: false,
                    indexStatus: "current",
                    items: [
                        {
                            blockCount: 1,
                            directive: "task",
                            fields: [{ arguments: [{ kind: "bare", value: "todo" }], name: "status" }],
                            id: "taskAlpha1",
                            kind: "entity",
                            modified: "2026-12-25T00:00:00Z",
                            relativePath: "Alpha task.nom",
                            revision: "rev-1",
                            titlePlain: "Alpha task",
                        },
                        {
                            blockCount: 1,
                            directive: "task",
                            fields: [{ arguments: [{ kind: "bare", value: "done" }], name: "status" }],
                            id: "taskBeta02",
                            kind: "entity",
                            modified: "2026-12-25T00:00:00Z",
                            relativePath: "Beta task.nom",
                            revision: "rev-2",
                            titlePlain: "Beta task",
                        },
                    ],
                    limit: 25,
                    nextCursor: null,
                    offset: 0,
                    target: "entities",
                    totalCount: 2,
                };
            },
        },
    });

    const { app, documentObject, stage, transport } = harness;
    try {
        // 1. Launch declarative view window, filter by "Alpha", and sort by "status" descending.
        const viewTypeId = "declarative-view:task-tracker:tasks-table";
        const viewRibbonButton = documentObject.querySelector(`.tile-ribbon-btn[data-type-id="${viewTypeId}"]`);
        assert.ok(viewRibbonButton, "declarative view ribbon launcher must be registered");
        viewRibbonButton.click();
        await flushMicrotasks();

        const viewWindow = stage.querySelector(`.tile-window[data-type-id="${viewTypeId}"]`);
        assert.ok(viewWindow);
        const viewWindowId = viewWindow.dataset.windowId;

        const filterInput = viewWindow.querySelector(".dview-filter-input");
        assert.ok(filterInput);
        filterInput.value = "Alpha";
        filterInput.dispatchEvent({ type: "input" });
        assert.equal(viewWindow.querySelectorAll("tbody tr.dview-table-row").length, 1);

        // Click status sort twice: asc -> desc.
        viewWindow.querySelector('button[data-action="dview-sort"][data-sort-field="status"]').click();
        await flushMicrotasks();
        viewWindow.querySelector('button[data-action="dview-sort"][data-sort-field="status"]').click();
        await flushMicrotasks();

        assert.equal(
            viewWindow.querySelector('th[data-field="status"]').getAttribute("aria-sort"),
            "descending"
        );

        // Flush session state -> verify persisted plugin slice captures { filterQuery, sort }.
        documentObject.visibilityState = "hidden";
        documentObject.dispatchEvent({ type: "visibilitychange" });
        await flushMicrotasks();
        const savedSlice = transport.workspaceStateByVault.get("/tmp/demo-vault")?.plugins?.["task-tracker"];
        assert.deepEqual(savedSlice?.data?.windows?.[viewWindowId], {
            filterQuery: "Alpha",
            sort: { by: "field", direction: "desc", field: "status" },
        });
        documentObject.visibilityState = "visible";

        // Close declarative view window (Alt+Q) and restore via Undo (Alt+Z).
        const queriesBeforeRestore = recordedQueries.length;
        documentObject.dispatchEvent({ altKey: true, key: "q", type: "keydown" });
        await flushMicrotasks();
        assert.equal(stage.querySelectorAll(`.tile-window[data-type-id="${viewTypeId}"]`).length, 0);

        documentObject.dispatchEvent({ altKey: true, key: "z", type: "keydown" });
        await flushMicrotasks();

        const restoredWindow = stage.querySelector(`.tile-window[data-type-id="${viewTypeId}"]`);
        assert.ok(restoredWindow, "Alt+Z must restore closed declarative view window");
        assert.equal(
            restoredWindow.querySelector(".dview-filter-input").value,
            "Alpha",
            "restored declarative view must preserve filterQuery"
        );
        assert.equal(
            restoredWindow.querySelector('th[data-field="status"]').getAttribute("aria-sort"),
            "descending",
            "restored declarative view must preserve sort direction"
        );
        assert.equal(
            restoredWindow.querySelectorAll("tbody tr.dview-table-row").length,
            1,
            "restored declarative view must re-apply persisted filterQuery to rows"
        );
        assert.deepEqual(
            recordedQueries.slice(queriesBeforeRestore).at(-1)?.sort,
            [{ by: "field", direction: "desc", field: "status" }],
            "restored declarative view must re-query using persisted sort clause"
        );

        // 2. Open Settings -> Plugins and verify failing UI plugin shows its runtime error banner.
        documentObject.getElementById("ribbon-settings-button").click();
        documentObject.getElementById("settings-tab-plugins").click();
        await flushMicrotasks();

        const flakyCardBefore = documentObject.querySelector('.plugin-row-card[data-plugin-id="flaky-plugin"]');
        assert.ok(flakyCardBefore);
        const runtimeErrorBanner = flakyCardBefore.querySelector('[data-role="plugin-runtime-error"]');
        assert.ok(runtimeErrorBanner, "failing UI plugin must show inline runtime error banner");
        assert.equal(
            runtimeErrorBanner.textContent,
            "Runtime error: Flaky plugin module failed to initialize."
        );
        assert.equal(
            documentObject.querySelector('.tile-ribbon-btn[data-type-id="flaky-plugin:flaky-win"]'),
            null,
            "failed plugin must not mount its ribbon launcher"
        );

        // Fix flaky plugin and click "Reload plugins" -> error banner clears and plugin mounts cleanly.
        flakyShouldFail = false;
        const reloadButton = documentObject.querySelector('button[data-action="reload-plugins"]');
        assert.ok(reloadButton);
        reloadButton.click();
        await settleSandboxMessages(20);
        await flushMicrotasks();

        const flakyCardAfter = documentObject.querySelector('.plugin-row-card[data-plugin-id="flaky-plugin"]');
        assert.ok(flakyCardAfter);
        assert.equal(
            flakyCardAfter.querySelector('[data-role="plugin-runtime-error"]'),
            null,
            "runtime error banner must clear after Reload plugins succeeds"
        );
        assert.ok(
            documentObject.querySelector('.tile-ribbon-btn[data-type-id="flaky-plugin:flaky-win"]'),
            "recovered plugin must register its ribbon launcher after reload"
        );
    } finally {
        app.dispose();
    }
});
