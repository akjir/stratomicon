// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

import { mountApp } from "../../frontend/app.js";
import { STRATOMICON_UI } from "../../frontend/stratomicon-ui/index.js";
import * as appLogPlugin from "../../plugins/core/app-log/ui/app-log.js";
import {
    formatLogLinesAsJsonl,
    matchesLogLine,
    parseSearchQuery,
    resolveEntryDurationMs,
} from "../../plugins/core/app-log/ui/log_filter_model.js";
import { createAppLogRuntime } from "../../plugins/core/app-log/ui/log_runtime.js";
import { createLogViewerController } from "../../plugins/core/app-log/ui/log_viewer.js";
import {
    getWrappedPrefixOffsets,
    handleConsoleScroll,
    invalidateConsoleVerticalPaddingCache,
    renderConsoleLines,
} from "../../plugins/core/app-log/ui/log_virtual_console.js";
import { createMockDocumentFromIndexHtml, flushMicrotasks } from "./helpers/mock_dom.mjs";
import { createSandboxTestHarness, settleSandboxMessages } from "./helpers/sandbox_bridge.mjs";

function createLoggingHarnessTransport(plugins) {
    const configModules = {
        app: { window_frame: "custom", window_header_mode: "auto" },
        global: { theme: "dark" },
        logging: { enabled: false, include_plugins: true, level: "info" },
    };
    const recordedPluginEvents = [];
    let revision = 1;
    let lines = [];

    function seedSampleLines() {
        revision += 1;
        lines = [
            {
                isHeader: true,
                level: null,
                sourceLabel: null,
                text: "@meta app_version=0.1.0 platform=linux vault=test-vault",
            },
            {
                isHeader: false,
                level: "debug",
                sourceLabel: "CORE",
                text: "2026-11-28T20:00:00.000Z [DEBUG] [CORE] core.boot detail=ok",
            },
            {
                isHeader: false,
                level: "info",
                sourceLabel: "NOM",
                text: "2026-11-28T20:00:01.000Z [INFO] [NOM] document.open id=doc-welcome",
            },
            {
                isHeader: false,
                level: "warn",
                sourceLabel: "PLUGIN:ext-sync",
                text: "2026-11-28T20:00:02.000Z [WARN] [PLUGIN:ext-sync] sync.retry attempt=2",
            },
            {
                isHeader: false,
                level: "error",
                sourceLabel: "PLUGIN:pdf",
                text: "2026-11-28T20:00:03.000Z [ERROR] [PLUGIN:pdf] pdf.corrupt file=broken.pdf",
            },
        ];
    }

    function buildLogSnapshot() {
        let warningCount = 0;
        let errorCount = 0;
        let totalEntries = 0;
        const pluginSources = new Set();
        for (const entry of lines) {
            if (entry.isHeader) {
                continue;
            }
            totalEntries += 1;
            if (entry.level === "warn") {
                warningCount += 1;
            }
            if (entry.level === "error" || entry.level === "crash") {
                errorCount += 1;
            }
            if (entry.sourceLabel?.startsWith("PLUGIN:")) {
                pluginSources.add(entry.sourceLabel.slice(7));
            }
        }
        return {
            activeFileName: "stratomicon_2026-11-28_linux_test-vault.log",
            activeFilePath: configModules.logging.enabled
                ? "/tmp/stratomicon/logs/stratomicon_2026-11-28_linux_test-vault.log"
                : null,
            enabled: Boolean(configModules.logging.enabled),
            errorCount,
            headerSummary: `v0.1.0 · linux · test-vault · level=${configModules.logging.level}`,
            includePlugins: Boolean(configModules.logging.include_plugins),
            lines: structuredClone(lines),
            metadata: {
                appVersion: "0.1.0",
                includePlugins: Boolean(configModules.logging.include_plugins),
                minimumLevel: configModules.logging.level,
                platform: "linux",
                sessionStartUtc: "2026-11-28T20:00:00.000Z",
                vaultId: "test-vault",
            },
            minimumLevel: configModules.logging.level,
            pluginSources: [...pluginSources].sort(),
            revision,
            totalEntries,
            warningCount,
        };
    }

    return {
        configModules,
        kind: "tauri",
        recordedPluginEvents,
        async clearLogs() {
            lines = lines.filter((entry) => entry.isHeader);
            revision += 1;
            return buildLogSnapshot();
        },
        async getSettings() {
            return {
                device: { global: structuredClone(configModules), plugins: {} },
                devicePath: "/tmp/stratomicon/settings.json",
                effective: { global: structuredClone(configModules), plugins: {} },
                vaultLocal: { global: {}, plugins: {} },
                vaultLocalPath: "/tmp/stratomicon/vault-local/settings.json",
                vaultShared: { global: {}, plugins: {} },
                vaultSharedPath: "/tmp/test-vault/.stratomicon/config.nom",
                vaultSharedWarning: null,
            };
        },
        async getLogs() {
            return buildLogSnapshot();
        },
        async getRuntimeStatus() {
            return {
                applicationName: "Stratomicon",
                coreVersion: "0.1.0",
                health: "ready",
                mode: "local_vault",
                vaultPath: "/tmp/test-vault",
            };
        },
        async getServerStatus() {
            return {
                autoStart: false,
                bindAddress: "127.0.0.1:3847",
                listenAddress: null,
                mcpEnabled: true,
                mcpUrl: null,
                mode: "unavailable",
                state: "stopped",
            };
        },
        async getWindowState() {
            return {
                available: false,
                decorated: true,
                frameMode: "native",
                maximized: false,
                platform: "linux",
            };
        },
        async listPlugins() {
            return structuredClone(plugins);
        },
        async logEvent() {
            return { recorded: Boolean(configModules.logging.enabled) };
        },
        async openVault(rawPath) {
            return {
                documents: [],
                files: [],
                folders: [],
                stats: {
                    blockCount: 0,
                    brokenLinkCount: 0,
                    documentCount: 0,
                    linkCount: 0,
                    templateCount: 0,
                },
                vaultPath: rawPath ?? "/tmp/test-vault",
            };
        },
        async pluginClearLogs(pluginId) {
            if (pluginId !== "app-log") {
                throw new Error("Only verified Core plugins with log:manage may clear logs.");
            }
            lines = lines.filter((entry) => entry.isHeader);
            revision += 1;
            return buildLogSnapshot();
        },
        async pluginSettingsGet(request) {
            const scopeName = request?.scope?.name;
            const section = configModules[scopeName] ?? {};
            const view = request?.view ?? "effective";
            if (typeof request?.key === "string" && request.key.length > 0) {
                return { entries: {}, value: section[request.key] ?? null, view };
            }
            return { entries: structuredClone(section), value: null, view };
        },
        async pluginGetLogs(pluginId) {
            if (pluginId !== "app-log") {
                throw new Error("Only verified Core plugins with log:read may read logs.");
            }
            return buildLogSnapshot();
        },
        async pluginLogEvent(pluginId, level, event, fields = {}, message = null) {
            recordedPluginEvents.push({ event, fields, level, message, pluginId });
            return { recorded: Boolean(configModules.logging.enabled) };
        },
        async pluginSettingsSet(request) {
            const { bucket = "device", key, pluginId, scope, value } = request;
            const targetName = scope?.name ?? pluginId;
            configModules[targetName] = { ...(configModules[targetName] ?? {}), [key]: value };
            if (targetName === "logging" && key === "enabled") {
                if (value) {
                    seedSampleLines();
                } else {
                    lines = [];
                    revision += 1;
                }
            }
            const entries = structuredClone(configModules[targetName]);
            return {
                bucket,
                bucketEntries: entries,
                effectiveEntries: entries,
                scope: scope ?? { kind: "plugin", name: pluginId },
            };
        },
        resolvePluginAssetUrl(pluginId, assetPath) {
            return `mock-plugin://${pluginId}/${assetPath}`;
        },
        async settingsSet(request) {
            const { bucket = "device", key, scope, value } = request;
            configModules[scope.name] = { ...(configModules[scope.name] ?? {}), [key]: value };
            if (scope.name === "logging" && key === "enabled") {
                if (value) {
                    seedSampleLines();
                } else {
                    lines = [];
                    revision += 1;
                }
            }
            const entries = structuredClone(configModules[scope.name]);
            return {
                bucket,
                bucketEntries: entries,
                effectiveEntries: entries,
                scope,
            };
        },
    };
}

test("app-log hides bottom ribbon icon by default, mounts above vault switcher when enabled, filters core and plugin logs, and closes single window when disabled", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const clipboardWrites = [];
    const plugins = [
        {
            id: "default-workspace",
            name: "Default workspace",
            origin: "core",
            required: true,
            riskLevel: "medium",
            status: "active",
            ui: { entry: "ui/default.js", styles: null, tagName: null },
            uiSlots: [
                {
                    default: true,
                    icon: "workspace",
                    id: "workspace",
                    order: 10,
                    placement: "top",
                    region: "window",
                    title: "Workspace",
                    windowMode: "multi",
                },
            ],
        },
        {
            globalReadDomains: ["global", "logging"],
            globalWriteDomains: ["logging"],
            id: "app-log",
            name: "Diagnostic logs",
            origin: "core",
            permissions: ["clipboard:write", "settings:read", "settings:write", "log:read", "log:manage"],
            required: false,
            riskLevel: "medium",
            status: "active",
            ui: { entry: "ui/app-log.js", styles: "ui/app-log.css", tagName: null },
            uiSlots: [
                {
                    default: false,
                    icon: "logs",
                    id: "log-viewer",
                    order: 90,
                    placement: "bottom",
                    region: "window",
                    title: "Diagnostic logs",
                    windowMode: "single",
                },
                { id: "diagnostics", order: 10, region: "settings", title: "Diagnostics" },
            ],
        },
        {
            id: "ext-sync",
            name: "External sync",
            origin: "external",
            permissions: [],
            required: false,
            riskLevel: "low",
            status: "active",
            ui: null,
            uiSlots: [],
        },
        {
            id: "pdf",
            name: "PDF viewer",
            origin: "core",
            permissions: ["file:read", "wasm:execute"],
            required: false,
            riskLevel: "high",
            status: "active",
            ui: null,
            uiSlots: [],
        },
    ];

    const transport = createLoggingHarnessTransport(plugins);
    const pluginModules = new Map([
        [
            "mock-plugin://default-workspace/ui/default.js",
            {
                activate(context) {
                    const disposeWindow = context.shell.mountWindowSlot(
                        "default-workspace:workspace",
                        ({ container, windowShell }) => {
                            const div = container.ownerDocument.createElement("div");
                            div.textContent = "Primary workspace stage";
                            container.replaceChildren(div);
                            const disposeLeft = windowShell.registerDrawerView("left", {
                                default: true,
                                icon: "folder",
                                id: "workspace-files",
                                mount(drawerContainer) {
                                    const node = drawerContainer.ownerDocument.createElement("div");
                                    node.textContent = "Workspace files sidebar";
                                    drawerContainer.replaceChildren(node);
                                },
                                order: 10,
                                title: "Files",
                            });
                            const disposeRight = windowShell.registerDrawerView("right", {
                                default: true,
                                icon: "outline",
                                id: "workspace-outline",
                                mount(drawerContainer) {
                                    const node = drawerContainer.ownerDocument.createElement("div");
                                    node.textContent = "Workspace outline sidebar";
                                    drawerContainer.replaceChildren(node);
                                },
                                order: 10,
                                title: "Outline",
                            });
                            windowShell.setDrawerOpen("left", true);
                            return () => {
                                disposeLeft();
                                disposeRight();
                            };
                        }
                    );
                    return { dispose: disposeWindow };
                },
            },
        ],
        ["mock-plugin://app-log/ui/app-log.js", appLogPlugin],
    ]);

    const app = mountApp({
        documentObject: doc,
        globalObject: {
            addEventListener() {},
            innerHeight: 860,
            innerWidth: 1344,
            navigator: {
                clipboard: {
                    async writeText(text) {
                        clipboardWrites.push(text);
                    },
                },
            },
            removeEventListener() {},
        },
        importPluginModule: async (url) => pluginModules.get(url),
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();

        // Logging defaults to disabled: bottom ribbon plugin container is hidden and has no log launcher.
        const ribbonBottom = doc.getElementById("tile-ribbon-bottom");
        const ribbonBottomPlugins = doc.getElementById("tile-ribbon-bottom-plugins");
        assert.equal(ribbonBottomPlugins.hidden, true);
        assert.equal(doc.querySelector('.tile-ribbon-btn[data-type-id="app-log:log-viewer"]'), null);
        assert.equal(
            ribbonBottom.childNodes.indexOf(ribbonBottomPlugins) <
                ribbonBottom.childNodes.indexOf(doc.getElementById("ribbon-vault-button")),
            true,
            "tile-ribbon-bottom-plugins must sit above ribbon-vault-button"
        );

        // Open Settings -> General tabs stay in deliberate order, Diagnostics sits in Core plugins, and Plugin options stays hidden.
        doc.getElementById("ribbon-settings-button").dispatchEvent({ type: "click" });
        const coreSettingsList = doc.getElementById("settings-core-nav-list");
        assert.deepEqual(
            coreSettingsList.childNodes.map((node) => node.textContent),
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
        const corePluginsNavList = doc.getElementById("settings-core-plugins-nav-list");
        assert.deepEqual(
            corePluginsNavList.childNodes.map((node) => node.textContent),
            ["Diagnostics"]
        );
        assert.equal(doc.getElementById("settings-plugin-nav-section").hidden, true);
        assert.equal(doc.getElementById("settings-plugin-nav-list").childNodes.length, 0);

        doc.getElementById("settings-tab-diagnostics").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(doc.getElementById("settings-pane-diagnostics").hidden, false);
        assert.equal(doc.getElementById("settings-open-logs-button").hidden, true);

        const enableToggle = doc.getElementById("settings-logging-enabled");
        enableToggle.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        // Bottom ribbon icon must appear inside tile-ribbon-bottom-plugins above vault switcher.
        assert.equal(ribbonBottomPlugins.hidden, false);
        const logRibbonButton = doc.querySelector('.tile-ribbon-btn[data-type-id="app-log:log-viewer"]');
        assert.ok(logRibbonButton, "log ribbon icon must appear when logging is enabled");
        assert.equal(logRibbonButton.parentNode, ribbonBottomPlugins);
        assert.equal(doc.getElementById("settings-open-logs-button").hidden, false);

        // Clicking the bottom ribbon launcher opens a single Diagnostic logs Tile Window alongside the workspace.
        assert.ok(doc.getElementById("tile-stage").textContent.includes("Primary workspace stage"));
        logRibbonButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const logWindows = doc.querySelectorAll('.tile-window[data-type-id="app-log:log-viewer"]');
        assert.equal(logWindows.length, 1, "app-log must open as a single Tile Window");
        assert.ok(doc.getElementById("app-log-viewer"), "app-log viewer surface must mount");

        // Clicking the bottom ribbon launcher a second time must focus the existing window, not duplicate it.
        logRibbonButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            doc.querySelectorAll('.tile-window[data-type-id="app-log:log-viewer"]').length,
            1,
            "single-window app-log must never spawn a duplicate window"
        );

        const consoleNode = doc.getElementById("log-viewer-console");
        assert.equal(
            consoleNode.textContent.includes("[CORE] core.boot"),
            false,
            "debug entries must not display in live view while Capture is Info"
        );
        assert.ok(consoleNode.textContent.includes("[NOM] document.open"));
        assert.ok(consoleNode.textContent.includes("[PLUGIN:ext-sync] sync.retry"));
        assert.ok(consoleNode.textContent.includes("[PLUGIN:pdf] pdf.corrupt"));
        assert.ok(
            doc.getElementById("log-viewer-stats").textContent.includes("Entries: 4 · Warnings: 1 · Errors: 1")
        );
        const headerBadge = logWindows[0].querySelector(".tile-window-header-badge");
        assert.equal(headerBadge.textContent, "1 error");

        // Open Left Filter drawer and verify Debug/Trace are omitted while Capture is Info.
        logWindows[0].querySelector(".tile-window-left-toggle").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const levelSelect = doc.getElementById("log-viewer-level-select");
        assert.ok(levelSelect, "Left Filter drawer must mount #log-viewer-level-select");
        const infoModeLevels = levelSelect.childNodes.map((opt) => opt.value);
        assert.deepEqual(infoModeLevels, ["info", "warn", "error", "crash"]);
        levelSelect.value = "warn";
        levelSelect.dispatchEvent({ type: "change" });
        assert.equal(consoleNode.textContent.includes("core.boot"), false);
        assert.equal(consoleNode.textContent.includes("document.open"), false);
        assert.ok(consoleNode.textContent.includes("sync.retry"));
        assert.ok(consoleNode.textContent.includes("pdf.corrupt"));

        // Filter out ext-sync plugin pill -> retains only pdf error.
        const extSyncPill = doc.querySelector('[data-filter-token="ext-sync"]');
        assert.ok(extSyncPill, "ext-sync plugin filter pill must render");
        extSyncPill.dispatchEvent({ type: "click" });
        assert.equal(consoleNode.textContent.includes("sync.retry"), false);
        assert.ok(consoleNode.textContent.includes("pdf.corrupt"));

        // Copy filtered is consolidated into the Export menu and copies only filtered lines.
        assert.equal(doc.getElementById("log-viewer-copy-filtered-button") === null, true);
        assert.equal(doc.getElementById("log-viewer-copy-all-button") === null, true);
        assert.equal(doc.getElementById("log-viewer-reveal-folder-button") === null, true);
        doc.getElementById("log-viewer-export-button").dispatchEvent({ type: "click" });
        const copyFilteredMenuItem = doc
            .querySelectorAll('[role="menuitem"]')
            .find((item) => item.textContent.includes("Copy filtered"));
        assert.ok(copyFilteredMenuItem, "Export menu must include Copy filtered");
        copyFilteredMenuItem.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(clipboardWrites.length, 1);
        assert.ok(clipboardWrites[0].includes("pdf.corrupt"));
        assert.equal(clipboardWrites[0].includes("sync.retry"), false);

        // Clear log resets entries and updates stats.
        doc.getElementById("log-viewer-clear-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.ok(
            doc.getElementById("log-viewer-stats").textContent.includes("Entries: 0 · Warnings: 0 · Errors: 0")
        );

        // Disabling logging in Settings removes the bottom ribbon launcher and closes the single app-log window cleanly.
        enableToggle.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(doc.querySelector('.tile-ribbon-btn[data-type-id="app-log:log-viewer"]'), null);
        assert.equal(ribbonBottomPlugins.hidden, true);
        assert.equal(doc.getElementById("app-log-viewer"), null);
        assert.equal(doc.querySelectorAll('.tile-window[data-type-id="app-log:log-viewer"]').length, 0);
        assert.ok(doc.getElementById("tile-stage").textContent.includes("Primary workspace stage"));
    } finally {
        app.dispose();
    }
});

test("without app-log plugin Settings shows no Diagnostics or logging options while core settings retain logging domain", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const transport = createLoggingHarnessTransport([]);
    const app = mountApp({
        documentObject: doc,
        globalObject: { addEventListener() {}, innerHeight: 860, innerWidth: 1344, removeEventListener() {} },
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();

        doc.getElementById("ribbon-settings-button").dispatchEvent({ type: "click" });
        assert.equal(doc.getElementById("settings-modal").hidden, false);
        assert.equal(doc.getElementById("settings-tab-diagnostics"), null);
        assert.equal(doc.getElementById("settings-pane-diagnostics"), null);
        assert.equal(doc.getElementById("settings-logging-enabled"), null);
        assert.equal(doc.getElementById("settings-plugin-nav-section").hidden, true);

        const coreSettings = await transport.getSettings();
        assert.equal(typeof coreSettings.effective.global.logging.enabled, "boolean");
        assert.equal(coreSettings.effective.global.logging.level, "info");
    } finally {
        app.dispose();
    }
});

test("shell host restricts bottom placement strictly to verified Core plugins declaring placement bottom and exposes plugin-attributed context.log to all UI plugins", async () => {
    const doc = createMockDocumentFromIndexHtml();
    let externalRejection = null;
    let coreWithoutSlotRejection = null;

    const plugins = [
        {
            id: "ext-rogue",
            name: "External rogue",
            origin: "external",
            permissions: [],
            required: false,
            riskLevel: "medium",
            status: "active",
            ui: { entry: "ui/rogue.js", styles: null, tagName: null },
            uiSlots: [
                { icon: "plug", id: "rogue-status", order: 10, region: "top_bar", title: "Rogue status" },
                { icon: "plug", id: "fake-bottom", order: 10, placement: "bottom", region: "ribbon_action", title: "Fake bottom" },
            ],
        },
        {
            id: "core-no-bottom",
            name: "Core without bottom slot",
            origin: "core",
            permissions: [],
            required: false,
            riskLevel: "medium",
            status: "active",
            ui: { entry: "ui/core.js", styles: null, tagName: null },
            uiSlots: [{ icon: "workspace", id: "top-only", order: 10, placement: "top", region: "ribbon_action", title: "Top only" }],
        },
    ];

    const transport = createLoggingHarnessTransport(plugins);
    const pluginModules = new Map([
        [
            "mock-plugin://core-no-bottom/ui/core.js",
            {
                async activate(context) {
                    await context.log.info("core.init", {}, "Core ready");
                    try {
                        context.shell.registerRibbonAction({
                            icon: "workspace",
                            id: "undeclared-bottom",
                            onClick() {},
                            placement: "bottom",
                            title: "Undeclared bottom icon",
                        });
                    } catch (error) {
                        coreWithoutSlotRejection = error;
                    }
                    return { dispose() {} };
                },
            },
        ],
    ]);

    let resolveExternalDone = null;
    const externalDone = new Promise((resolve) => {
        resolveExternalDone = resolve;
    });
    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-rogue": {
                async activate(context) {
                    try {
                        await context.log.warn("rogue.attempt", { target: "ribbon_bottom" }, "Testing attribution");
                        try {
                            await context.bridge.request("shell.registerRibbonAction", {
                                icon: "plug",
                                id: "rogue-bottom",
                                placement: "bottom",
                                title: "Illegal bottom icon",
                            });
                        } catch (error) {
                            externalRejection = error;
                        }
                    } finally {
                        resolveExternalDone?.();
                    }
                    return { dispose() {} };
                },
            },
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
        await externalDone;

        assert.ok(externalRejection instanceof Error, "external plugin must be rejected from bottom ribbon");
        assert.equal(externalRejection.code, "unknown_method");
        assert.ok(
            coreWithoutSlotRejection instanceof Error,
            "core plugin without declared ribbon_bottom slot must be rejected from bottom ribbon"
        );
        assert.equal(doc.getElementById("tile-ribbon-bottom-plugins").childNodes.length, 0);
        assert.equal(doc.getElementById("tile-ribbon-bottom-plugins").hidden, true);

        const recordedKeys = transport.recordedPluginEvents
            .map((entry) => `${entry.pluginId}:${entry.level}:${entry.event}`)
            .sort();
        assert.deepEqual(recordedKeys, [
            "core-no-bottom:info:core.init",
            "ext-rogue:warn:rogue.attempt",
        ]);
    } finally {
        app.dispose();
        await settleSandboxMessages(20);
    }
});

test("app-log virtualizes large log histories with bounded DOM rows, updates on scroll, and skips redundant filter pill rebuilds", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const bulkLines = [
        {
            isHeader: true,
            level: null,
            sourceLabel: null,
            text: "@meta app_version=0.1.0 platform=linux vault=test-vault",
        },
    ];
    for (let index = 0; index < 500; index += 1) {
        bulkLines.push({
            isHeader: false,
            level: index % 20 === 0 ? "warn" : "info",
            sourceLabel: index % 2 === 0 ? "CORE" : "NOM",
            text: `2026-12-07T20:00:00.000Z [INFO] [CORE] bulk.entry seq=${index}`,
        });
    }

    const plugins = [
        {
            globalReadDomains: ["global", "logging"],
            globalWriteDomains: ["logging"],
            id: "app-log",
            name: "Diagnostic logs",
            origin: "core",
            permissions: ["clipboard:write", "settings:read", "settings:write", "log:read", "log:manage"],
            required: false,
            riskLevel: "medium",
            status: "active",
            ui: { entry: "ui/app-log.js", styles: "ui/app-log.css", tagName: null },
            uiSlots: [
                {
                    default: false,
                    icon: "logs",
                    id: "log-viewer",
                    order: 90,
                    placement: "bottom",
                    region: "window",
                    title: "Diagnostic logs",
                    windowMode: "single",
                },
                { id: "diagnostics", order: 10, region: "settings", title: "Diagnostics" },
            ],
        },
    ];

    const transport = createLoggingHarnessTransport(plugins);
    transport.configModules.logging.enabled = true;
    transport.pluginGetLogs = async () => ({
        activeFileName: "stratomicon_2026-12-07_linux_test-vault.log",
        activeFilePath: "/tmp/stratomicon/logs/stratomicon_2026-12-07_linux_test-vault.log",
        enabled: true,
        errorCount: 0,
        headerSummary: "v0.1.0 · linux · test-vault · level=info",
        includePlugins: true,
        lines: bulkLines,
        metadata: {
            appVersion: "0.1.0",
            includePlugins: true,
            minimumLevel: "info",
            platform: "linux",
            sessionStartUtc: "2026-12-07T20:00:00.000Z",
            vaultId: "test-vault",
        },
        minimumLevel: "info",
        pluginSources: [],
        revision: 2,
        totalEntries: 500,
        warningCount: 25,
    });

    const app = mountApp({
        documentObject: doc,
        globalObject: { addEventListener() {}, innerHeight: 860, innerWidth: 1344, removeEventListener() {} },
        importPluginModule: async (url) => (url === "mock-plugin://app-log/ui/app-log.js" ? appLogPlugin : null),
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();

        const logRibbonButton = doc.querySelector('.tile-ribbon-btn[data-type-id="app-log:log-viewer"]');
        assert.ok(logRibbonButton, "log ribbon icon must render when logging is enabled");
        logRibbonButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const consoleNode = doc.getElementById("log-viewer-console");
        assert.ok(consoleNode, "log viewer console must mount");
        const initialChildrenCount = consoleNode.childNodes.length;
        assert.ok(
            initialChildrenCount > 0 && initialChildrenCount < 80,
            `virtualized log console must keep DOM child count bounded, got ${initialChildrenCount}`
        );
        assert.ok(consoleNode.textContent.includes("seq=499"), "auto-follow must show tail log line");
        assert.equal(consoleNode.textContent.includes("seq=0\n"), false);

        const logWindow = doc.querySelector('.tile-window[data-type-id="app-log:log-viewer"]');
        assert.ok(logWindow, "log window must mount");
        logWindow.querySelector(".tile-window-left-toggle").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const corePillBefore = doc.querySelector('[data-filter-token="CORE"]');
        assert.ok(corePillBefore, "CORE filter pill must exist");

        // Scrolling to top renders leading window while staying bounded.
        consoleNode.scrollTop = 0;
        consoleNode.dispatchEvent({ type: "scroll" });
        const scrolledChildrenCount = consoleNode.childNodes.length;
        assert.ok(
            scrolledChildrenCount > 0 && scrolledChildrenCount < 80,
            `scrolled virtualized log console must remain bounded, got ${scrolledChildrenCount}`
        );
        assert.ok(consoleNode.textContent.includes("seq=0"), "scrolling to top must render initial rows");
        assert.equal(consoleNode.textContent.includes("seq=499"), false);

        // Refreshing with unchanged filter pills must preserve exact pill DOM node references.
        doc.getElementById("log-viewer-refresh-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const corePillAfter = doc.querySelector('[data-filter-token="CORE"]');
        assert.equal(
            corePillAfter,
            corePillBefore,
            "unchanged filter pills must not rebuild DOM buttons across renders"
        );
    } finally {
        app.dispose();
    }
});

function createDeferredPromise() {
    let resolve;
    let reject;
    const promise = new Promise((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, reject, resolve };
}

function installClampingScrollBehavior(consoleNode, clientHeight = 200, rowStridePx = 24) {
    let currentScrollTop = 0;
    consoleNode.clientHeight = clientHeight;
    Object.defineProperty(consoleNode, "scrollHeight", {
        configurable: true,
        get() {
            let totalHeight = 0;
            for (const child of consoleNode.childNodes) {
                if (child.classList?.contains("log-console-spacer")) {
                    const parsed = Number.parseInt(String(child.style?.height ?? "0"), 10);
                    totalHeight += Number.isFinite(parsed) ? parsed : 0;
                } else {
                    totalHeight += rowStridePx;
                }
            }
            return Math.max(consoleNode.clientHeight, totalHeight);
        },
    });
    Object.defineProperty(consoleNode, "scrollTop", {
        configurable: true,
        get() {
            return currentScrollTop;
        },
        set(nextValue) {
            const maxScrollTop = Math.max(0, consoleNode.scrollHeight - consoleNode.clientHeight);
            const numeric = Number(nextValue);
            currentScrollTop = Number.isFinite(numeric)
                ? Math.max(0, Math.min(numeric, maxScrollTop))
                : 0;
        },
    });
}

function buildGeneratedLogLines(count) {
    const lines = [];
    for (let index = 0; index < count; index += 1) {
        lines.push({
            isHeader: false,
            level: index % 20 === 0 ? "warn" : "info",
            sourceLabel: "CORE",
            text: `2026-12-21T20:00:00.000Z [INFO] [CORE] stream.entry seq=${index}`,
        });
    }
    return lines;
}

function createMockWindowShell(doc) {
    const drawerContainers = {
        bottom: doc.createElement("div"),
        left: doc.createElement("div"),
        right: doc.createElement("div"),
    };
    const drawers = { bottom: [], left: [], right: [] };
    const cleanups = { bottom: null, left: null, right: null };
    const openState = { bottom: false, left: false, right: false };
    let headerBadge = null;

    return {
        drawerContainers,
        getHeaderBadge: () => headerBadge,
        windowShell: {
            activateDrawerView() {},
            close() {},
            focus() {},
            getMetrics: () => ({ drawerMode: "docked", height: 600, sizeClass: "wide", width: 900 }),
            onBeforeClose: () => () => {},
            onExternalFileDrop: () => () => {},
            registerDrawerView(side, spec) {
                drawers[side].push(spec);
                if (openState[side] && !cleanups[side]) {
                    cleanups[side] = spec.mount(drawerContainers[side]) ?? null;
                }
                return () => {
                    cleanups[side]?.();
                    cleanups[side] = null;
                };
            },
            setDirty() {},
            setDrawerOpen(side, open) {
                openState[side] = Boolean(open);
                if (openState[side] && drawers[side].length > 0 && !cleanups[side]) {
                    cleanups[side] = drawers[side][0].mount(drawerContainers[side]) ?? null;
                }
            },
            setHeaderActions() {},
            setHeaderBadge(text, tone) {
                headerBadge = text ? { text, tone } : null;
            },
            setTitle() {},
        },
    };
}

function createDirectPluginTestHarness(overrides = {}) {
    const doc = createMockDocumentFromIndexHtml();
    const listeners = new Map();
    const statusHistory = [];
    const emittedEvents = [];
    const activeIntervals = new Map();
    const activeTimeouts = new Map();
    const openWindows = [];
    let nextTimerId = 1;
    let ribbonRefreshCount = 0;
    let windowTypeRegisterCount = 0;
    let windowTypeActiveCount = 0;
    let settingsSpec = null;
    let windowTypeSpec = null;
    let stateProvider = null;

    const shell = {
        closeSettings() {},
        closeWindow(windowId) {
            const index = openWindows.findIndex((entry) => entry.windowId === windowId);
            if (index !== -1) {
                openWindows.splice(index, 1);
                return Promise.resolve(true);
            }
            return Promise.resolve(false);
        },
        createIcon: () => doc.createElement("span"),
        emit(eventName, payload) {
            emittedEvents.push({ eventName, payload });
            const handlers = listeners.get(eventName) ?? [];
            const results = [];
            for (const handler of [...handlers]) {
                results.push(handler(payload));
            }
            return results;
        },
        getOpenWindows: () => [...openWindows],
        notify(message, tone) {
            statusHistory.push({ message, tone });
        },
        on(eventName, handler) {
            const list = listeners.get(eventName) ?? [];
            list.push(handler);
            listeners.set(eventName, list);
            return () => {
                const current = listeners.get(eventName);
                if (!current) {
                    return;
                }
                const index = current.indexOf(handler);
                if (index !== -1) {
                    current.splice(index, 1);
                }
            };
        },
        refreshRibbon() {
            ribbonRefreshCount += 1;
        },
        registerSettingsSection(spec) {
            settingsSpec = spec;
            return () => {
                if (settingsSpec === spec) {
                    settingsSpec = null;
                }
            };
        },
        mountWindowSlot(slotId, mountOrOptions) {
            const spec =
                typeof mountOrOptions === "function"
                    ? { id: slotId, mount: mountOrOptions }
                    : { id: slotId, ...mountOrOptions };
            windowTypeSpec = spec;
            windowTypeRegisterCount += 1;
            windowTypeActiveCount += 1;
            let disposed = false;
            return () => {
                if (!disposed) {
                    disposed = true;
                    windowTypeActiveCount -= 1;
                }
                if (windowTypeSpec === spec) {
                    windowTypeSpec = null;
                }
            };
        },
        spawnWindow(typeId) {
            const win = { typeId, windowId: `win-${openWindows.length + 1}` };
            openWindows.push(win);
            return win;
        },
    };

    const globalObject = {
        clearInterval(id) {
            activeIntervals.delete(id);
        },
        clearTimeout(id) {
            activeTimeouts.delete(id);
        },
        setInterval(callback, delayMs) {
            const id = nextTimerId;
            nextTimerId += 1;
            activeIntervals.set(id, { callback, delayMs });
            return id;
        },
        setTimeout(callback, delayMs) {
            const id = nextTimerId;
            nextTimerId += 1;
            activeTimeouts.set(id, { callback, delayMs });
            return id;
        },
    };

    const abortController = new AbortController();
    const rawSettingsGet =
        overrides.configGet ?? (async () => ({ enabled: true, include_plugins: true, level: "info" }));
    const rawSettingsSet =
        overrides.configSetOption ??
        (async (_key, value) => ({ enabled: Boolean(value), include_plugins: true, level: "info" }));
    const resolveScopeFromOptions = (options) =>
        typeof options?.global === "string" && options.global.length > 0
            ? { kind: "global", name: options.global }
            : { kind: "plugin", name: "app-log" };
    const context = {
        documentObject: doc,
        globalObject,
        plugin: { id: "app-log" },
        settings: {
            async get(keyOrOptions = null, maybeOptions = undefined) {
                if (typeof keyOrOptions === "string" && keyOrOptions.length > 0) {
                    const all = await rawSettingsGet(resolveScopeFromOptions(maybeOptions));
                    return all?.[keyOrOptions] ?? null;
                }
                const readOpts =
                    keyOrOptions && typeof keyOrOptions === "object" ? keyOrOptions : maybeOptions;
                return rawSettingsGet(resolveScopeFromOptions(readOpts));
            },
            async getAll(readOptions = undefined) {
                return rawSettingsGet(resolveScopeFromOptions(readOptions));
            },
            async remove(key, writeOptions = {}) {
                const scope = resolveScopeFromOptions(writeOptions);
                return {
                    bucket: writeOptions?.bucket ?? "device",
                    bucketEntries: {},
                    effectiveEntries: {},
                    scope,
                };
            },
            async set(key, value, writeOptions = {}) {
                const scope = resolveScopeFromOptions(writeOptions);
                const result = await rawSettingsSet(key, value, scope);
                if (result && typeof result === "object" && (result.effectiveEntries || result.bucketEntries)) {
                    return result;
                }
                const entries = result && typeof result === "object" ? result : { [key]: value };
                return {
                    bucket: writeOptions?.bucket ?? "device",
                    bucketEntries: entries,
                    effectiveEntries: entries,
                    scope,
                };
            },
            async setBatch(entries, writeOptions = {}) {
                const scope = resolveScopeFromOptions(writeOptions);
                const map = {};
                for (const entry of entries ?? []) {
                    if (entry.remove !== true && entry.value !== undefined && entry.value !== null) {
                        map[entry.key] = entry.value;
                    }
                }
                return {
                    bucket: writeOptions?.bucket ?? "device",
                    bucketEntries: map,
                    effectiveEntries: map,
                    scope,
                };
            },
        },
        shell,
        signal: overrides.signal ?? abortController.signal,
        state: {
            markDirty() {},
            registerProvider(provider) {
                stateProvider = provider;
                return () => {
                    if (stateProvider === provider) {
                        stateProvider = null;
                    }
                };
            },
        },
        transport: {
            hasEventStream: false,
            listPlugins: overrides.listPlugins ?? (async () => []),
            pluginClearLogs: overrides.pluginClearLogs ?? (async () => ({ lines: [], revision: 1, totalEntries: 0, warningCount: 0, errorCount: 0 })),
            pluginGetLogs: overrides.pluginGetLogs ?? (async () => ({ lines: [], revision: 1, totalEntries: 0, warningCount: 0, errorCount: 0 })),
        },
    };

    return {
        abortController,
        activeIntervals,
        activeTimeouts,
        context,
        doc,
        emittedEvents,
        getRibbonRefreshCount: () => ribbonRefreshCount,
        getSettingsSpec: () => settingsSpec,
        getStateProvider: () => stateProvider,
        getWindowTypeActiveCount: () => windowTypeActiveCount,
        getWindowTypeRegisterCount: () => windowTypeRegisterCount,
        getWindowTypeSpec: () => windowTypeSpec,
        listeners,
        shell,
        statusHistory,
    };
}

test("virtualized auto-follow renders tail slice and preserves autoFollow under real scrollTop clamping", () => {
    const doc = createMockDocumentFromIndexHtml();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const mockShell = createMockWindowShell(doc);
    let snapshot = {
        activeFileName: "stratomicon.log",
        activeFilePath: null,
        enabled: true,
        errorCount: 0,
        headerSummary: "Logs ready",
        includePlugins: true,
        lines: [],
        pluginSources: [],
        revision: 1,
        totalEntries: 0,
        warningCount: 0,
    };

    const viewer = createLogViewerController({
        documentObject: doc,
        getSnapshot: () => snapshot,
        globalObject: {},
        onClearLogs() {},
        onMounted() {},
        onRefresh() {},
        onUnmounted() {},
        shell: { createIcon: () => doc.createElement("span"), notify() {} },
    });

    const unmount = viewer.mount({
        container,
        signal: new AbortController().signal,
        windowId: "win-log",
        windowShell: mockShell.windowShell,
        workspaceId: 1,
    });
    try {
        const consoleNode = container.querySelector("#log-viewer-console");
        assert.ok(consoleNode, "console body must mount");
        installClampingScrollBehavior(consoleNode, 200, 24);

        // Grow from 0 -> 100 lines (crossing virtual threshold from empty container).
        snapshot = {
            ...snapshot,
            lines: buildGeneratedLogLines(100),
            revision: 2,
            totalEntries: 100,
        };
        viewer.render();
        consoleNode.dispatchEvent({ type: "scroll" });

        assert.ok(
            consoleNode.textContent.includes("seq=99"),
            "initial virtualized auto-follow must render tail line seq=99 despite clamping scrollTop"
        );
        assert.equal(consoleNode.scrollTop, 100 * 24 - 200);
        assert.equal(
            viewer.getFilterState().autoFollow,
            true,
            "autoFollow must remain true after scroll event at tail of 100 lines"
        );

        // Grow from 100 -> 500 lines while autoFollow is enabled (real browser clamps scrollTop if assigned before DOM spacer resize).
        snapshot = {
            ...snapshot,
            lines: buildGeneratedLogLines(500),
            revision: 3,
            totalEntries: 500,
        };
        viewer.render();
        consoleNode.dispatchEvent({ type: "scroll" });

        assert.ok(
            consoleNode.textContent.includes("seq=499"),
            "growing virtualized buffer must render new tail seq=499 instead of stale mid-buffer slice"
        );
        assert.equal(consoleNode.textContent.includes("seq=99"), false);
        assert.equal(consoleNode.scrollTop, 500 * 24 - 200);
        assert.equal(
            viewer.getFilterState().autoFollow,
            true,
            "autoFollow must remain true after growing buffer under clamping scrollTop"
        );

        // Scroll to top disables autoFollow; Scroll-to-bottom button restores tail and autoFollow cleanly.
        consoleNode.scrollTop = 0;
        consoleNode.dispatchEvent({ type: "scroll" });
        assert.equal(viewer.getFilterState().autoFollow, false);
        assert.ok(consoleNode.textContent.includes("seq=0"));

        const scrollBottomButton = container.querySelector("#log-viewer-scroll-bottom-button");
        assert.ok(scrollBottomButton, "scroll to bottom button must exist");
        scrollBottomButton.dispatchEvent({ type: "click" });
        consoleNode.dispatchEvent({ type: "scroll" });

        assert.equal(viewer.getFilterState().autoFollow, true);
        assert.ok(consoleNode.textContent.includes("seq=499"));
        assert.equal(consoleNode.scrollTop, 500 * 24 - 200);

        // Exact virtualization threshold (80 lines) also renders tail cleanly under clamping scrollTop.
        snapshot = {
            ...snapshot,
            lines: buildGeneratedLogLines(80),
            revision: 4,
            totalEntries: 80,
        };
        viewer.render();
        consoleNode.dispatchEvent({ type: "scroll" });
        assert.ok(consoleNode.textContent.includes("seq=79"));
        assert.equal(consoleNode.scrollTop, 80 * 24 - 200);
        assert.equal(viewer.getFilterState().autoFollow, true);
    } finally {
        unmount();
    }
});

test("app-log subscribes to context.signal and guards every post-await resume against disposal races", async () => {
    // 1. Pre-aborted signal returns immediately with zero registrations or transport calls.
    const preAborted = new AbortController();
    preAborted.abort();
    let preAbortedConfigCalls = 0;
    const preHarness = createDirectPluginTestHarness({
        configGet: async () => {
            preAbortedConfigCalls += 1;
            return { enabled: true, include_plugins: true, level: "info" };
        },
        signal: preAborted.signal,
    });
    const preHandle = await appLogPlugin.activate(preHarness.context);
    preHandle.dispose();
    assert.equal(preAbortedConfigCalls, 0, "pre-aborted signal must skip config reads");
    assert.equal(preHarness.getWindowTypeRegisterCount(), 0);
    assert.equal(preHarness.getWindowTypeSpec(), null);

    // 2. Abort while activate() is awaiting config.get -> must NEVER refresh ribbon or start polling timer.
    const deferredInitialConfig = createDeferredPromise();
    const activateHarness = createDirectPluginTestHarness({
        configGet: () => deferredInitialConfig.promise,
    });
    const activationPromise = appLogPlugin.activate(activateHarness.context);
    await flushMicrotasks();

    activateHarness.abortController.abort();
    deferredInitialConfig.resolve({ enabled: true, include_plugins: true, level: "debug" });
    await activationPromise;
    await flushMicrotasks();

    assert.equal(
        activateHarness.getRibbonRefreshCount(),
        0,
        "disposed activate() must never refresh ribbon after config.get resolves"
    );
    assert.equal(activateHarness.activeIntervals.size, 0, "disposed activate() must never start polling");
    assert.equal(activateHarness.getWindowTypeSpec(), null, "abort must dispose window type registration");
    assert.equal(activateHarness.getSettingsSpec(), null, "abort must dispose settings registration");
    assert.equal(activateHarness.getStateProvider(), null, "abort must dispose state provider");

    // 3. In-flight refreshSnapshot, handleUpdateLoggingOption, handleClearLogs, and vault:opened resolving AFTER abort must no-op.
    const deferredPoll = createDeferredPromise();
    const deferredSetOption = createDeferredPromise();
    const deferredClear = createDeferredPromise();
    const deferredVaultConfig = createDeferredPromise();
    let configGetCalls = 0;
    let logGetCalls = 0;
    const raceHarness = createDirectPluginTestHarness({
        configGet: () => {
            configGetCalls += 1;
            if (configGetCalls === 1) {
                return Promise.resolve({ enabled: true, include_plugins: true, level: "info" });
            }
            return deferredVaultConfig.promise;
        },
        configSetOption: () => deferredSetOption.promise,
        pluginClearLogs: () => deferredClear.promise,
        pluginGetLogs: () => {
            logGetCalls += 1;
            if (logGetCalls === 1) {
                return Promise.resolve({
                    errorCount: 0,
                    headerSummary: "Initial",
                    lines: [
                        {
                            isHeader: false,
                            level: "info",
                            sourceLabel: "CORE",
                            text: "initial.entry",
                        },
                    ],
                    pluginSources: [],
                    revision: 1,
                    totalEntries: 1,
                    warningCount: 0,
                });
            }
            return deferredPoll.promise;
        },
    });

    await appLogPlugin.activate(raceHarness.context);
    await flushMicrotasks();
    assert.equal(raceHarness.getWindowTypeActiveCount(), 1);
    assert.equal(raceHarness.getWindowTypeSpec().ribbonVisible(), true);

    const viewportContainer = raceHarness.doc.createElement("div");
    raceHarness.doc.body.appendChild(viewportContainer);
    const raceMockShell = createMockWindowShell(raceHarness.doc);
    raceHarness.getWindowTypeSpec().mount({
        container: viewportContainer,
        signal: raceHarness.abortController.signal,
        windowId: "win-race",
        windowShell: raceMockShell.windowShell,
        workspaceId: 1,
    });
    await flushMicrotasks();
    assert.equal(raceHarness.activeIntervals.size, 1, "mounted window without event stream starts 2s poll");

    const settingsContainer = raceHarness.doc.createElement("div");
    raceHarness.doc.body.appendChild(settingsContainer);
    raceHarness.getSettingsSpec().mount(settingsContainer);

    // Launch concurrent in-flight operations before aborting.
    viewportContainer.querySelector("#log-viewer-refresh-button").dispatchEvent({ type: "click" });
    viewportContainer.querySelector("#log-viewer-clear-button").dispatchEvent({ type: "click" });
    const enableCheckbox = settingsContainer.querySelector("#settings-logging-enabled");
    enableCheckbox.checked = true;
    enableCheckbox.dispatchEvent({ type: "change" });
    const vaultOpenedPromises = raceHarness.shell.emit("vault:opened", {});
    await flushMicrotasks();

    const ribbonRefreshBeforeAbort = raceHarness.getRibbonRefreshCount();
    const statusCountBeforeAbort = raceHarness.statusHistory.length;
    const emittedCountBeforeAbort = raceHarness.emittedEvents.length;

    // Abort plugin signal -> clears polling timer, window type, slots, and unmounts views.
    raceHarness.abortController.abort();
    assert.equal(raceHarness.activeIntervals.size, 0, "abort must stop active polling interval");
    assert.equal(raceHarness.getWindowTypeActiveCount(), 0, "abort must unregister window type");

    // Resolve all in-flight promises after abort.
    deferredPoll.resolve({
        errorCount: 1,
        headerSummary: "Stale poll",
        lines: [{ isHeader: false, level: "error", sourceLabel: "CORE", text: "stale.after.abort" }],
        pluginSources: [],
        revision: 2,
        totalEntries: 1,
        warningCount: 0,
    });
    deferredClear.resolve({
        errorCount: 0,
        headerSummary: "Cleared",
        lines: [],
        pluginSources: [],
        revision: 3,
        totalEntries: 0,
        warningCount: 0,
    });
    deferredSetOption.resolve({ enabled: true, include_plugins: true, level: "debug" });
    deferredVaultConfig.resolve({ enabled: true, include_plugins: true, level: "debug" });
    await Promise.all(vaultOpenedPromises);
    await flushMicrotasks();

    assert.equal(
        raceHarness.getRibbonRefreshCount(),
        ribbonRefreshBeforeAbort,
        "post-abort awaits must never refresh ribbon"
    );
    assert.equal(raceHarness.getWindowTypeActiveCount(), 0);
    assert.equal(raceHarness.activeIntervals.size, 0, "post-abort awaits must never restart polling interval");
    assert.equal(
        raceHarness.statusHistory.length,
        statusCountBeforeAbort,
        "post-abort awaits must never emit stale shell notifications"
    );
    assert.equal(
        raceHarness.emittedEvents.length,
        emittedCountBeforeAbort,
        "post-abort awaits must never emit logging:changed"
    );
});

test("monotonic snapshotRequestGeneration prevents stale in-flight pluginGetLogs polls from repopulating cleared logs", async () => {
    const preClearSnapshot = {
        errorCount: 1,
        headerSummary: "Pre-clear",
        lines: [
            {
                isHeader: false,
                level: "error",
                sourceLabel: "CORE",
                text: "2026-12-21T20:00:00.000Z [ERROR] [CORE] pre.clear.entry",
            },
        ],
        pluginSources: [],
        revision: 5,
        totalEntries: 1,
        warningCount: 0,
    };
    const clearedSnapshot = {
        errorCount: 0,
        headerSummary: "Cleared",
        lines: [],
        pluginSources: [],
        revision: 6,
        totalEntries: 0,
        warningCount: 0,
    };
    const postClearSnapshot = {
        errorCount: 0,
        headerSummary: "Post-clear",
        lines: [
            {
                isHeader: false,
                level: "info",
                sourceLabel: "CORE",
                text: "2026-12-21T20:05:00.000Z [INFO] [CORE] post.clear.entry",
            },
        ],
        pluginSources: [],
        revision: 7,
        totalEntries: 1,
        warningCount: 0,
    };

    const deferredStalePollBeforeClear = createDeferredPromise();
    const deferredPollDuringClear = createDeferredPromise();
    const deferredSecondClear = createDeferredPromise();
    let getLogCalls = 0;
    let clearLogCalls = 0;

    const harness = createDirectPluginTestHarness({
        pluginClearLogs: () => {
            clearLogCalls += 1;
            if (clearLogCalls === 1) {
                return Promise.resolve(clearedSnapshot);
            }
            return deferredSecondClear.promise;
        },
        pluginGetLogs: () => {
            getLogCalls += 1;
            if (getLogCalls === 1) {
                return Promise.resolve(preClearSnapshot);
            }
            if (getLogCalls === 2) {
                return deferredStalePollBeforeClear.promise;
            }
            if (getLogCalls === 3) {
                return deferredPollDuringClear.promise;
            }
            return Promise.resolve(postClearSnapshot);
        },
    });

    const handle = await appLogPlugin.activate(harness.context);
    try {
        await flushMicrotasks();
        const container = harness.doc.createElement("div");
        harness.doc.body.appendChild(container);
        const mockShell = createMockWindowShell(harness.doc);
        harness.getWindowTypeSpec().mount({
            container,
            signal: harness.abortController.signal,
            windowId: "win-gen",
            windowShell: mockShell.windowShell,
            workspaceId: 1,
        });
        await flushMicrotasks();

        const consoleNode = container.querySelector("#log-viewer-console");
        const statsNode = container.querySelector("#log-viewer-stats");
        assert.ok(consoleNode.textContent.includes("pre.clear.entry"));

        // Scenario A: Poll starts BEFORE clear, clear completes first, then older poll resolves with pre-clear logs.
        const pollEntry = [...harness.activeIntervals.values()][0];
        assert.ok(pollEntry, "polling interval must be active");
        pollEntry.callback();
        await flushMicrotasks();

        container.querySelector("#log-viewer-clear-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(consoleNode.textContent.includes("pre.clear.entry"), false);
        assert.ok(statsNode.textContent.includes("Entries: 0 · Warnings: 0 · Errors: 0"));

        deferredStalePollBeforeClear.resolve(preClearSnapshot);
        await flushMicrotasks();
        assert.equal(
            consoleNode.textContent.includes("pre.clear.entry"),
            false,
            "older in-flight pluginGetLogs resolving after clear must NOT repopulate cleared logs"
        );
        assert.ok(statsNode.textContent.includes("Entries: 0 · Warnings: 0 · Errors: 0"));

        // Scenario B: Clear starts (in-flight), a poll fires during clear, clear resolves, then during-clear poll resolves.
        container.querySelector("#log-viewer-clear-button").dispatchEvent({ type: "click" });
        pollEntry.callback();
        await flushMicrotasks();

        deferredSecondClear.resolve(clearedSnapshot);
        await flushMicrotasks();
        deferredPollDuringClear.resolve(preClearSnapshot);
        await flushMicrotasks();

        assert.equal(
            consoleNode.textContent.includes("pre.clear.entry"),
            false,
            "poll launched while pluginClearLogs was in flight must NOT repopulate cleared logs"
        );

        // Scenario C: Subsequent fresh refresh after clear completes DOES render new entries.
        container.querySelector("#log-viewer-refresh-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.ok(
            consoleNode.textContent.includes("post.clear.entry"),
            "fresh refresh after clear must render new post-clear logs"
        );
        assert.ok(statsNode.textContent.includes("Entries: 1 · Warnings: 0 · Errors: 0"));
    } finally {
        handle.dispose();
    }
});

test("app-log clears selection on clear/disable/vault-close/unmount/reset, avoids unconditional left drawer open on mount, coalesces refreshes, and memoizes header badge", async () => {
    let getLogCalls = 0;
    const sampleSnapshot = {
        errorCount: 1,
        headerSummary: "v0.1.0 · linux · test-vault · level=info",
        lines: [
            {
                isHeader: false,
                level: "error",
                sourceLabel: "CORE",
                text: "2026-12-24T10:00:00.000Z [ERROR] [CORE] sample.failure code=500",
            },
        ],
        pluginSources: [],
        revision: 1,
        totalEntries: 1,
        warningCount: 0,
    };
    const emptySnapshot = {
        errorCount: 0,
        headerSummary: "v0.1.0 · linux · test-vault · level=info",
        lines: [],
        pluginSources: [],
        revision: 2,
        totalEntries: 0,
        warningCount: 0,
    };
    let currentSnapshot = sampleSnapshot;

    let loggingEnabled = false;
    let loggingLevel = "info";
    const harness = createDirectPluginTestHarness({
        configGet: async () => ({
            enabled: loggingEnabled,
            include_plugins: true,
            level: loggingLevel,
        }),
        configSetOption: async (key, value) => {
            if (key === "enabled") {
                loggingEnabled = Boolean(value);
            }
            if (key === "level") {
                loggingLevel = String(value);
            }
            return {
                enabled: loggingEnabled,
                include_plugins: true,
                level: loggingLevel,
            };
        },
        pluginClearLogs: async () => {
            currentSnapshot = emptySnapshot;
            return emptySnapshot;
        },
        pluginGetLogs: async () => {
            getLogCalls += 1;
            return currentSnapshot;
        },
    });

    const handle = await appLogPlugin.activate(harness.context);
    try {
        await flushMicrotasks();

        // Mount Settings and enable logging -> must emit logging:changed ONCE and fetch snapshot ONCE (zero cascade).
        const settingsContainer = harness.doc.createElement("div");
        harness.doc.body.appendChild(settingsContainer);
        harness.getSettingsSpec().mount(settingsContainer);
        const enableCheckbox = settingsContainer.querySelector("#settings-logging-enabled");
        enableCheckbox.checked = true;
        enableCheckbox.dispatchEvent({ type: "change" });
        await flushMicrotasks();

        const loggingChangedEvents = harness.emittedEvents.filter(
            (entry) => entry.eventName === "logging:changed"
        );
        assert.equal(
            loggingChangedEvents.length,
            1,
            "enabling logging must emit logging:changed exactly once without self-reentrant duplicates"
        );
        assert.equal(getLogCalls, 1, "enabling logging must fetch snapshot once without cascade");

        // Mount viewer with instrumented WindowShell -> must NOT call setDrawerOpen("left", true) on mount!
        const container = harness.doc.createElement("div");
        harness.doc.body.appendChild(container);
        const mockShell = createMockWindowShell(harness.doc);
        const drawerOpenCalls = [];
        const badgeCalls = [];
        const originalSetDrawerOpen = mockShell.windowShell.setDrawerOpen;
        const originalSetHeaderBadge = mockShell.windowShell.setHeaderBadge;
        mockShell.windowShell.setDrawerOpen = (side, open) => {
            drawerOpenCalls.push({ open, side });
            originalSetDrawerOpen(side, open);
        };
        mockShell.windowShell.setHeaderBadge = (text, tone) => {
            badgeCalls.push({ text, tone });
            originalSetHeaderBadge(text, tone);
        };

        const unmountViewer = harness.getWindowTypeSpec().mount({
            container,
            signal: harness.abortController.signal,
            windowId: "win-log-opt",
            windowShell: mockShell.windowShell,
            workspaceId: 1,
        });
        await flushMicrotasks();

        assert.equal(
            drawerOpenCalls.some((entry) => entry.side === "left" && entry.open === true),
            false,
            "mount() must not unconditionally call setDrawerOpen('left', true)"
        );

        // Memoized header badge: unchanged re-renders must skip redundant setHeaderBadge calls.
        assert.equal(badgeCalls.length, 1, "initial mount + fetch must set header badge once for 1 error");
        assert.deepEqual(badgeCalls[0], { text: "1 error", tone: "error" });
        container.querySelector("#log-viewer-refresh-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            badgeCalls.length,
            1,
            "re-rendering with unchanged error/warn counts must skip redundant setHeaderBadge calls"
        );

        // Selecting a log line opens Event detail drawer with payload; Clear log clears selectedLineText.
        const firstRow = container.querySelector(".log-line-row");
        assert.ok(firstRow, "sample log line must render");
        firstRow.dispatchEvent({ bubbles: true, type: "click" });
        assert.ok(
            mockShell.drawerContainers.bottom.textContent.includes("sample.failure"),
            "clicking log line must populate Event detail drawer"
        );

        container.querySelector("#log-viewer-clear-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.ok(
            mockShell.drawerContainers.bottom.textContent.includes("No event selected."),
            "Clear log must call clearSelection() and reset Event detail drawer"
        );
        assert.equal(badgeCalls.length, 2, "clearing errors must update header badge to null");
        assert.deepEqual(badgeCalls[1], { text: null, tone: undefined });

        // Settings-driven refresh coalesces via scheduleLogRefresh instead of firing immediate duplicate fetches.
        currentSnapshot = sampleSnapshot;
        const callsBeforeBurst = getLogCalls;
        harness.shell.emit("core:settings:changed", {
            bucket: "device",
            keys: ["enabled", "include_plugins", "level"],
            scope: { kind: "global", name: "logging" },
        });
        harness.shell.emit("core:settings:changed", {
            bucket: "device",
            keys: ["level"],
            scope: { kind: "global", name: "logging" },
        });
        await flushMicrotasks();
        assert.equal(
            getLogCalls,
            callsBeforeBurst,
            "core:settings:changed burst must coalesce via scheduleLogRefresh timer rather than immediate fetches"
        );
        assert.equal(harness.activeTimeouts.size, 1, "burst must schedule a single debounced refresh timer");

        // Vault close clears selection, nulls snapshot, and cancels pending refresh timer.
        const [[firedTimerId, timerEntry]] = [...harness.activeTimeouts.entries()];
        harness.activeTimeouts.delete(firedTimerId);
        timerEntry.callback();
        await flushMicrotasks();
        assert.equal(getLogCalls, callsBeforeBurst + 1, "debounced timer must fire a single coalesced fetch");
        container.querySelector(".log-line-row").dispatchEvent({ bubbles: true, type: "click" });
        assert.ok(mockShell.drawerContainers.bottom.textContent.includes("sample.failure"));
        harness.shell.emit("core:logs:updated");
        assert.equal(harness.activeTimeouts.size, 1);
        harness.shell.emit("core:vault:closed");
        await flushMicrotasks();
        assert.equal(harness.activeTimeouts.size, 0, "vault close must cancel pending refresh timer");
        assert.ok(
            mockShell.drawerContainers.bottom.textContent.includes("No event selected."),
            "vault close must clear selected log event"
        );

        // resetFilterState also clears selectedLineText.
        currentSnapshot = sampleSnapshot;
        container.querySelector("#log-viewer-refresh-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        container.querySelector(".log-line-row").dispatchEvent({ bubbles: true, type: "click" });
        assert.ok(mockShell.drawerContainers.bottom.textContent.includes("sample.failure"));
        harness.getStateProvider().resetToDefault();
        assert.ok(
            mockShell.drawerContainers.bottom.textContent.includes("No event selected."),
            "resetFilterState must clear selectedLineText"
        );

        // Disabling logging clears selection, cancels refresh timer, nulls snapshot, and syncs Settings.
        container.querySelector(".log-line-row").dispatchEvent({ bubbles: true, type: "click" });
        harness.shell.emit("core:logs:updated");
        assert.equal(harness.activeTimeouts.size, 1);

        enableCheckbox.checked = false;
        enableCheckbox.dispatchEvent({ type: "change" });
        await flushMicrotasks();
        assert.equal(harness.activeTimeouts.size, 0, "disabling logging must cancel refreshTimerId");
        assert.ok(
            mockShell.drawerContainers.bottom.textContent.includes("No event selected."),
            "disabling logging must clear selectedLineText"
        );
        assert.equal(
            harness.emittedEvents.filter((entry) => entry.eventName === "logging:changed").length,
            2,
            "disabling logging must emit logging:changed exactly once"
        );

        // Unmount also resets selection and badge memoization so remount sets badge cleanly.
        unmountViewer();
        enableCheckbox.checked = true;
        enableCheckbox.dispatchEvent({ type: "change" });
        await flushMicrotasks();
        const badgeCountBeforeRemount = badgeCalls.length;
        const remountContainer = harness.doc.createElement("div");
        harness.doc.body.appendChild(remountContainer);
        const unmountRemounted = harness.getWindowTypeSpec().mount({
            container: remountContainer,
            signal: harness.abortController.signal,
            windowId: "win-log-remount",
            windowShell: mockShell.windowShell,
            workspaceId: 1,
        });
        await flushMicrotasks();
        assert.equal(
            badgeCalls.length,
            badgeCountBeforeRemount + 1,
            "remount after unmount must re-apply header badge cleanly"
        );
        assert.deepEqual(badgeCalls[badgeCalls.length - 1], { text: "1 error", tone: "error" });
        unmountRemounted();
    } finally {
        handle.dispose();
    }
});

test("app-log 0.10.0 supports structured search queries, incremental deltas, retained files, Top Bar alert pill, Diagnostics drawer, confirm_clear, and trimMemory", async () => {
    const pluginPrefs = {
        confirm_clear: false,
        timestamp_mode: "utc",
        wrap_lines: false,
    };
    const loggingCfg = {
        enabled: true,
        include_plugins: true,
        level: "debug",
    };

    const initialSnapshot = {
        activeFileName: "stratomicon_2026-12-26_linux_vault1.log",
        activeFilePath: "/tmp/logs/stratomicon_2026-12-26_linux_vault1.log",
        bufferBytes: 4096,
        crashCount: 0,
        droppedRateLimitedCount: 2,
        enabled: true,
        errorCount: 1,
        headerSummary: "v0.10.0 · linux · vault1 · level=debug",
        includePlugins: true,
        latestSeq: 2,
        lines: [
            {
                event: "core.boot",
                fields: { mode: "local" },
                isHeader: false,
                level: "info",
                message: null,
                seq: 1,
                sourceLabel: "CORE",
                text: "2026-12-26T10:00:00.000Z [INFO] [CORE] core.boot mode=local",
                timestampUtc: "2026-12-26T10:00:00.000Z",
            },
            {
                event: "sync.failed",
                fields: { code: "503", remote: "webdav" },
                isHeader: false,
                level: "error",
                message: "timeout",
                seq: 2,
                sourceLabel: "SYNC",
                text: "2026-12-26T10:00:01.000Z [ERROR] [SYNC] sync.failed timeout code=503 remote=webdav",
                timestampUtc: "2026-12-26T10:00:01.000Z",
            },
        ],
        maxFileBytes: 1048576,
        maxLines: 2000,
        metadata: {
            appVersion: "0.10.0",
            includePlugins: true,
            minimumLevel: "debug",
            platform: "linux",
            sessionStartUtc: "2026-12-26T10:00:00.000Z",
            vaultId: "vault1",
        },
        minimumLevel: "debug",
        pluginSources: ["ext-demo"],
        prunedCount: 0,
        rateLimitedPlugins: { "ext-noisy": 2 },
        revision: 10,
        totalEntries: 2,
        warningCount: 0,
    };

    const deltaCalls = [];
    const readFileCalls = [];
    let revealCalls = 0;
    let resetLockCalls = 0;
    let rebuildIndexCalls = 0;
    let clearCalls = 0;
    let confirmResponse = false;
    let confirmCalls = 0;
    const copiedTexts = [];
    let topBarSpec = null;

    const harness = createDirectPluginTestHarness({
        configGet: async (scope) => {
            if (scope?.kind === "plugin" && scope?.name === "app-log") {
                return { ...pluginPrefs };
            }
            return { ...loggingCfg };
        },
        configSetOption: async (key, value, scope) => {
            if (scope?.kind === "plugin" && scope?.name === "app-log") {
                pluginPrefs[key] = value;
                return { ...pluginPrefs };
            }
            loggingCfg[key] = value;
            return { ...loggingCfg };
        },
        pluginClearLogs: async () => {
            clearCalls += 1;
            return {
                ...initialSnapshot,
                crashCount: 0,
                errorCount: 0,
                latestSeq: 0,
                lines: [],
                revision: 12,
                totalEntries: 0,
                warningCount: 0,
            };
        },
        pluginGetLogs: async () => initialSnapshot,
    });

    harness.shell.copyText = async (text) => {
        copiedTexts.push(text);
        return true;
    };
    harness.shell.getPlatformCapabilities = () => ({
        externalOpenSupported: true,
        platform: "linux",
        revealInExplorerSupported: true,
    });
    harness.shell.rebuildIndex = async () => {
        rebuildIndexCalls += 1;
        return { blockCount: 4, brokenLinkCount: 0, entityCount: 2, entityCountsByDirective: {}, linkCount: 1 };
    };
    harness.shell.registerTopBarStatusItem = (spec) => {
        topBarSpec = spec;
        return () => {
            if (topBarSpec === spec) {
                topBarSpec = null;
            }
        };
    };
    harness.shell.showConfirm = async () => {
        confirmCalls += 1;
        return confirmResponse;
    };

    harness.context.transport.getIndexHealth = async () => ({
        dirtyPaths: [],
        dirtyPrefixes: [],
        fullRebuildRequired: false,
        lastError: null,
        recoveryRequired: false,
        revision: 42,
        status: "current",
    });
    harness.context.transport.pluginGetLockTelemetry = async () => ({
        operationWindowCapacity: 256,
        operations: [
            {
                accessKind: "read",
                avgHoldMs: 0.4,
                avgWaitMs: 0.1,
                count: 14,
                maxHoldMs: 1.2,
                maxWaitMs: 0.5,
                operation: "list_entities",
                p50HoldMs: 0.3,
                p50WaitMs: 0.1,
                p95HoldMs: 0.9,
                p95WaitMs: 0.3,
                p99HoldMs: 1.1,
                p99WaitMs: 0.4,
                sampleCount: 14,
                totalHoldMs: 5.6,
                totalWaitMs: 1.4,
                waitOver20msCount: 0,
                waitOver20msRatio: 0,
                waitOver5msCount: 0,
                waitOver5msRatio: 0,
            },
        ],
        overall: {
            avgHoldMs: 0.4,
            avgWaitMs: 0.1,
            count: 15,
            maxHoldMs: 1.2,
            maxWaitMs: 0.5,
            p50HoldMs: 0.3,
            p50WaitMs: 0.1,
            p95HoldMs: 0.9,
            p95WaitMs: 0.3,
            p99HoldMs: 1.1,
            p99WaitMs: 0.4,
            sampleCount: 15,
            totalHoldMs: 6.0,
            totalWaitMs: 1.5,
            waitOver20msCount: 0,
            waitOver20msRatio: 0,
            waitOver5msCount: 0,
            waitOver5msRatio: 0,
        },
        parallelReads: { count: 14 },
        reads: { count: 14 },
        windowCapacity: 1024,
        writerLockedReads: { count: 0 },
        writes: { count: 1 },
    });
    harness.context.transport.pluginGetLogsSince = async (pluginId, sinceSeq) => {
        deltaCalls.push({ pluginId, sinceSeq });
        return {
            ...initialSnapshot,
            crashCount: 1,
            errorCount: 1,
            fromSeq: sinceSeq,
            latestSeq: 3,
            lines: [
                {
                    event: "plugin.crash_test",
                    fields: { detail: "boom" },
                    isHeader: false,
                    level: "crash",
                    message: null,
                    seq: 3,
                    sourceLabel: "PLUGIN:ext-demo",
                    text: "2026-12-26T10:00:02.000Z [CRASH] [PLUGIN:ext-demo] plugin.crash_test detail=boom",
                    timestampUtc: "2026-12-26T10:00:02.000Z",
                },
            ],
            reset: false,
            revision: 11,
            totalEntries: 3,
        };
    };
    harness.context.transport.pluginListLogFiles = async () => [
        {
            fileName: "stratomicon_2026-12-26_linux_vault1.log",
            isActive: true,
            modifiedUtc: "2026-12-26T10:00:00.000Z",
            sizeBytes: 4096,
        },
        {
            fileName: "stratomicon_2026-12-25_linux_vault1.log",
            isActive: false,
            modifiedUtc: "2026-12-25T23:00:00.000Z",
            sizeBytes: 2048,
        },
    ];
    harness.context.transport.pluginReadLogFile = async (pluginId, fileName) => {
        readFileCalls.push({ fileName, pluginId });
        return {
            crashCount: 0,
            errorCount: 0,
            fileName,
            filePath: `/tmp/logs/${fileName}`,
            headerSummary: "v0.10.0 · linux · archive",
            lines: [
                {
                    event: "archive.entry",
                    fields: {},
                    isHeader: false,
                    level: "info",
                    message: null,
                    seq: 1,
                    sourceLabel: "CORE",
                    text: "2026-12-25T12:00:00.000Z [INFO] [CORE] archive.entry",
                    timestampUtc: "2026-12-25T12:00:00.000Z",
                },
            ],
            pluginSources: [],
            sizeBytes: 2048,
            totalEntries: 1,
            truncated: false,
            warningCount: 0,
        };
    };
    harness.context.transport.pluginResetLockTelemetry = async () => {
        resetLockCalls += 1;
        return {
            operationWindowCapacity: 256,
            operations: [],
            overall: { count: 0, p50HoldMs: 0, p50WaitMs: 0, p95HoldMs: 0, p95WaitMs: 0, p99HoldMs: 0, p99WaitMs: 0, waitOver20msCount: 0, waitOver5msCount: 0 },
            parallelReads: { count: 0 },
            reads: { count: 0 },
            windowCapacity: 1024,
            writerLockedReads: { count: 0 },
            writes: { count: 0 },
        };
    };
    harness.context.transport.pluginRevealLogsDirectory = async () => {
        revealCalls += 1;
        return null;
    };

    const handle = await appLogPlugin.activate(harness.context);
    try {
        await flushMicrotasks();

        // Window type declares concise mobileLabel ("Logs").
        assert.equal(harness.getWindowTypeSpec().mobileLabel, "Logs");

        // Top Bar alert pill mounts hidden, shows count on core:logs:updated even while viewer is closed.
        assert.ok(topBarSpec, "app-log must register Top Bar log-alerts status item");
        const topBarContainer = harness.doc.createElement("div");
        harness.doc.body.appendChild(topBarContainer);
        const unmountTopBar = topBarSpec.mount(topBarContainer);
        const alertPill = topBarContainer.querySelector("#log-alerts-status-button");
        assert.equal(alertPill.hidden, true);

        harness.shell.emit("core:logs:updated", {
            event: { crashCount: 0, errorCount: 2, revision: 9, warningCount: 1 },
        });
        assert.equal(alertPill.hidden, false);
        assert.equal(alertPill.textContent, "2 errors");
        assert.equal(alertPill.dataset.logTone, "error");

        // Mount viewer window and verify initial snapshot, subtitle, structured detail drawer, and Diagnostics drawer.
        const container = harness.doc.createElement("div");
        harness.doc.body.appendChild(container);
        const mockShell = createMockWindowShell(harness.doc);
        const subtitles = [];
        mockShell.windowShell.setSubtitle = (sub) => subtitles.push(sub);

        const unmountViewer = harness.getWindowTypeSpec().mount({
            container,
            signal: harness.abortController.signal,
            windowId: "win-log-010",
            windowShell: mockShell.windowShell,
            workspaceId: 1,
        });
        await flushMicrotasks();

        assert.equal(subtitles[subtitles.length - 1], "stratomicon_2026-12-26_linux_vault1.log");
        assert.equal(alertPill.textContent, "1 error");

        // Refresh uses incremental pluginGetLogsSince delta and surfaces crash in badge + alert pill.
        container.querySelector("#log-viewer-refresh-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(deltaCalls.length, 1);
        assert.equal(deltaCalls[0].sinceSeq, 2);
        assert.ok(container.querySelector("#log-viewer-console").textContent.includes("plugin.crash_test"));
        assert.equal(mockShell.getHeaderBadge().text, "1 crash");
        assert.equal(alertPill.textContent, "1 crash");
        assert.equal(alertPill.dataset.logTone, "crash");

        // Structured search query (event: + negated token) filters accurately.
        mockShell.windowShell.setDrawerOpen("left", true);
        const searchInput = mockShell.drawerContainers.left.querySelector("#log-viewer-search-input");
        searchInput.value = "source:SYNC -core.boot";
        searchInput.dispatchEvent({ type: "input" });
        const consoleText = container.querySelector("#log-viewer-console").textContent;
        assert.ok(consoleText.includes("sync.failed"));
        assert.equal(consoleText.includes("core.boot"), false);
        assert.equal(consoleText.includes("plugin.crash_test"), false);

        // Selecting a row populates structured detail fields + Copy JSON.
        const syncRow = container.querySelector(".log-line-row");
        syncRow.dispatchEvent({ bubbles: true, type: "click" });
        assert.ok(mockShell.drawerContainers.bottom.textContent.includes("remote"));
        assert.ok(mockShell.drawerContainers.bottom.textContent.includes("webdav"));
        mockShell.drawerContainers.bottom.querySelector("#log-detail-copy-json-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const exportedJson = JSON.parse(copiedTexts[copiedTexts.length - 1]);
        assert.equal(exportedJson.entries[0].event, "sync.failed");
        assert.equal(exportedJson.entries[0].fields.remote, "webdav");

        // Reset filters restores all lines.
        mockShell.drawerContainers.left.querySelector("#log-viewer-reset-filters-button").dispatchEvent({ type: "click" });
        assert.ok(container.querySelector("#log-viewer-console").textContent.includes("core.boot"));

        // Right Diagnostics drawer renders logger runtime, index health, lock telemetry, and supports Rebuild + Reset + Reveal.
        mockShell.windowShell.setDrawerOpen("right", true);
        await flushMicrotasks();
        const diagText = mockShell.drawerContainers.right.textContent;
        assert.ok(diagText.includes("ext-noisy"), "Diagnostics drawer must list rate-limited plugins");
        assert.ok(diagText.includes("current"), "Diagnostics drawer must render SQLite index status");
        assert.ok(diagText.includes("list_entities"), "Diagnostics drawer must render lock operations");
        mockShell.drawerContainers.right.querySelector("#log-diag-index-rebuild-button").dispatchEvent({ type: "click" });
        mockShell.drawerContainers.right.querySelector("#log-diag-lock-reset-button").dispatchEvent({ type: "click" });
        mockShell.drawerContainers.right.querySelector("#log-diag-reveal-folder-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(rebuildIndexCalls, 1);
        assert.equal(resetLockCalls, 1);
        assert.equal(revealCalls, 1);

        // Switch to retained archive log file and back to Live stream.
        const fileSelect = container.querySelector("#log-viewer-file-select");
        fileSelect.value = "stratomicon_2026-12-25_linux_vault1.log";
        fileSelect.dispatchEvent({ type: "change" });
        await flushMicrotasks();
        assert.equal(readFileCalls.length, 1);
        assert.ok(container.querySelector("#log-viewer-console").textContent.includes("archive.entry"));
        assert.equal(container.querySelector("#log-viewer-follow-pill").textContent, "History");

        // Click History pill returns to Live stream.
        container.querySelector("#log-viewer-follow-pill").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(container.querySelector("#log-viewer-follow-pill").textContent, "Live");

        // Settings device-local confirm_clear prompts before clearing logs.
        const settingsContainer = harness.doc.createElement("div");
        harness.doc.body.appendChild(settingsContainer);
        const unmountSettings = harness.getSettingsSpec().mount(settingsContainer);
        const confirmCheckbox = settingsContainer.querySelector("#settings-logging-confirm-clear");
        confirmCheckbox.checked = true;
        confirmCheckbox.dispatchEvent({ type: "change" });
        await flushMicrotasks();

        confirmResponse = false;
        container.querySelector("#log-viewer-clear-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(confirmCalls, 1);
        assert.equal(clearCalls, 0, "cancelling clear confirmation must not clear logs");

        confirmResponse = true;
        container.querySelector("#log-viewer-clear-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(confirmCalls, 2);
        assert.equal(clearCalls, 1, "accepting clear confirmation must clear logs");

        // Unmount and call trimMemory() safely.
        unmountViewer();
        unmountSettings();
        unmountTopBar();
        assert.equal(typeof handle.trimMemory, "function");
        handle.trimMemory();
    } finally {
        handle.dispose();
    }
});

test("app-log renders padded Rust [INFO ]/[WARN ] structured cells, merges canonical delta.lines without double-fetch on reset, and hydrates startup alerts", async () => {
    const loggingCfg = { enabled: true, include_plugins: true, level: "info" };
    const initialSnapshot = {
        activeFileName: "stratomicon_2026-12-28_linux_vault1.log",
        activeFilePath: "/tmp/logs/stratomicon_2026-12-28_linux_vault1.log",
        bufferBytes: 420,
        crashCount: 1,
        diskWriteErrors: 2,
        droppedRateLimitedCount: 0,
        enabled: true,
        errorCount: 2,
        headerSummary: "stratomicon_2026-12-28_linux_vault1.log · v0.32.0 (linux) · vault1 · INFO",
        includePlugins: true,
        lastWriteError: "Permission denied writing local log file.",
        latestSeq: 2,
        lines: [
            {
                event: "session.start",
                fields: { level: "INFO", mode: "local_vault", session: "a1b2c3d4" },
                isHeader: false,
                level: "info",
                message: null,
                seq: 1,
                sourceLabel: "CORE",
                text: "2026-12-28T10:00:00.000Z [INFO ] [CORE     ] session.start | level=INFO mode=local_vault session=a1b2c3d4",
                timestampUtc: "2026-12-28T10:00:00.000Z",
            },
            {
                event: "sync.retry",
                fields: { duration_ms: "350", error_code: "sync_locked" },
                isHeader: false,
                level: "warn",
                message: "Retrying WebDAV 423",
                seq: 2,
                sourceLabel: "SYNC",
                text: "2026-12-28T10:00:01.000Z [WARN ] [SYNC     ] sync.retry | message=\"Retrying WebDAV 423\" duration_ms=350 error_code=sync_locked",
                timestampUtc: "2026-12-28T10:00:01.000Z",
            },
        ],
        maxFileBytes: 2097152,
        maxLines: 5000,
        metadata: {
            appVersion: "0.32.0",
            includePlugins: true,
            minimumLevel: "info",
            platform: "linux",
            runtimeMode: "local_vault",
            sessionId: "a1b2c3d4",
            sessionStartUtc: "2026-12-28T10:00:00.000Z",
            vaultId: "vault1",
        },
        minimumLevel: "info",
        pluginSources: [],
        prunedCount: 0,
        rateLimitedPlugins: {},
        revision: 5,
        totalEntries: 2,
        warningCount: 1,
    };

    let fullFetchCount = 0;
    let deltaStep = 0;
    const configWrites = [];
    const loggedPluginEntries = [];
    const registeredCommands = [];
    const copiedTexts = [];
    let topBarSpec = null;

    const harness = createDirectPluginTestHarness({
        configGet: async (scope) => {
            if (scope?.kind === "plugin" && scope?.name === "app-log") {
                return { confirm_clear: false, timestamp_mode: "local", wrap_lines: false };
            }
            return { ...loggingCfg };
        },
        configSetOption: async (key, value, scope) => {
            configWrites.push({ key, scope, value });
            loggingCfg[key] = value;
            return { ...loggingCfg };
        },
        pluginGetLogs: async () => {
            fullFetchCount += 1;
            return initialSnapshot;
        },
    });
    harness.shell.copyText = async (text) => {
        copiedTexts.push(text);
        return true;
    };
    harness.shell.registerTopBarStatusItem = (spec) => {
        topBarSpec = spec;
        return () => {
            if (topBarSpec === spec) {
                topBarSpec = null;
            }
        };
    };
    harness.shell.registerCommand = (spec) => {
        registeredCommands.push(spec);
        return () => {};
    };
    harness.context.log = {
        batch: async () => ({ droppedCount: 0, recordedCount: 0 }),
        debug: async () => ({ recorded: false }),
        error: async () => ({ recorded: false }),
        event: async () => ({ recorded: false }),
        info: async (event, fields = {}, message = null) => {
            loggedPluginEntries.push({ event, fields, level: "info", message });
            return { recorded: true };
        },
        warn: async () => ({ recorded: false }),
        withContext: () => harness.context.log,
    };
    harness.context.transport.pluginGetLogsSince = async (_pluginId, afterSeq) => {
        deltaStep += 1;
        if (deltaStep === 1) {
            assert.equal(afterSeq, 2);
            return {
                ...initialSnapshot,
                crashCount: 1,
                errorCount: 2,
                fromSeq: 2,
                latestSeq: 4,
                lines: [
                    {
                        event: "diagnostic.marker",
                        fields: { marker: "1" },
                        isHeader: false,
                        level: "info",
                        message: "Marker #1",
                        seq: 3,
                        sourceLabel: "PLUGIN:app-log",
                        text: "2026-12-28T10:00:02.000Z [INFO ] [PLUGIN:app-log] diagnostic.marker | message=\"Marker #1\" marker=1",
                        timestampUtc: "2026-12-28T10:00:02.000Z",
                    },
                    {
                        event: "mcp.tool.error",
                        fields: { duration_ms: "620", error_code: "revision_conflict", tool: "save_entity" },
                        isHeader: false,
                        level: "error",
                        message: "OCC conflict",
                        seq: 4,
                        sourceLabel: "MCP",
                        text: "2026-12-28T10:00:03.000Z [ERROR] [MCP      ] mcp.tool.error | message=\"OCC conflict\" duration_ms=620 error_code=revision_conflict tool=save_entity",
                        timestampUtc: "2026-12-28T10:00:03.000Z",
                    },
                ],
                pluginSources: ["app-log"],
                reset: false,
                revision: 6,
                totalEntries: 4,
                warningCount: 1,
            };
        }
        return {
            ...initialSnapshot,
            crashCount: 0,
            errorCount: 0,
            fromSeq: 0,
            latestSeq: 5,
            lines: [
                {
                    event: "core.after_reset",
                    fields: {},
                    isHeader: false,
                    level: "info",
                    message: null,
                    seq: 5,
                    sourceLabel: "CORE",
                    text: "2026-12-28T10:00:04.000Z [INFO ] [CORE     ] core.after_reset",
                    timestampUtc: "2026-12-28T10:00:04.000Z",
                },
            ],
            reset: true,
            revision: 7,
            totalEntries: 1,
            warningCount: 0,
        };
    };
    harness.context.transport.pluginReadLogFile = async (_pluginId, fileName) => ({
        crashCount: 0,
        errorCount: 0,
        fileName,
        lines: [
            {
                event: "archive.tail",
                fields: {},
                isHeader: false,
                level: "info",
                message: null,
                seq: 1,
                sourceLabel: "CORE",
                text: "2026-12-27T23:59:59.000Z [INFO ] [CORE     ] archive.tail",
                timestampUtc: "2026-12-27T23:59:59.000Z",
            },
        ],
        pluginSources: [],
        sizeBytes: 3000000,
        totalEntries: 1,
        truncated: true,
        warningCount: 0,
    });
    harness.context.transport.pluginListLogFiles = async () => [
        {
            dateUtc: "2026-12-27",
            fileName: "stratomicon_2026-12-27_linux_vault1.log",
            isActive: false,
            platform: "linux",
            sizeBytes: 3000000,
            vaultSlug: "vault1",
        },
    ];

    const handle = await appLogPlugin.activate(harness.context);
    try {
        await flushMicrotasks();

        // Top Bar alert pill hydrates existing startup crash count even while viewer is closed.
        assert.ok(topBarSpec !== null, "Top Bar alert pill spec must register");
        const topBarContainer = harness.doc.createElement("div");
        harness.doc.body.appendChild(topBarContainer);
        const unmountTopBar = topBarSpec.mount(topBarContainer);
        await flushMicrotasks();
        const alertPill = topBarContainer.querySelector("#log-alerts-status-button");
        assert.equal(alertPill.hidden, false, "startup alerts must surface before opening viewer");
        assert.equal(alertPill.textContent, "1 crash");

        // Command Palette actions registered.
        assert.ok(
            registeredCommands.some((cmd) => cmd.id === "app-log:insert-marker"),
            "app-log must register insert-marker command"
        );
        assert.ok(
            registeredCommands.some((cmd) => cmd.id === "app-log:copy-report"),
            "app-log must register copy-report command"
        );

        // Mount viewer and verify padded [INFO ] and [WARN ] rows render structured cells (not raw text).
        const container = harness.doc.createElement("div");
        harness.doc.body.appendChild(container);
        const mockShell = createMockWindowShell(harness.doc);
        const unmountViewer = harness.getWindowTypeSpec().mount({
            container,
            signal: harness.abortController.signal,
            windowId: "win-log-padded",
            windowShell: mockShell.windowShell,
            workspaceId: 1,
        });
        await flushMicrotasks();

        const rows = container.querySelectorAll(".log-line-row");
        assert.equal(rows.length, 2);
        assert.ok(
            rows[0].querySelector(".log-cell-level") !== null,
            "padded [INFO ] row must render structured .log-cell-level cell"
        );
        assert.equal(rows[0].querySelector(".log-cell-source").textContent, "[CORE]");
        assert.ok(
            rows[1].querySelector(".log-cell-level") !== null,
            "padded [WARN ] row must render structured .log-cell-level cell"
        );
        assert.equal(rows[1].querySelector(".log-cell-source").textContent, "[SYNC]");

        // Capture level selector in toolbar updates logging.level directly.
        const captureLevelSelect = container.querySelector("#log-viewer-capture-level-select");
        assert.ok(captureLevelSelect !== null, "capture level selector must exist in toolbar");
        captureLevelSelect.value = "debug";
        captureLevelSelect.dispatchEvent({ type: "change" });
        await flushMicrotasks();
        assert.ok(
            configWrites.some((entry) => entry.key === "level" && entry.value === "debug"),
            "capture level selector must persist logging.level"
        );

        // Marker button records a diagnostic.marker log entry.
        const markerButton = container.querySelector("#log-viewer-marker-button");
        assert.ok(markerButton !== null, "marker button must exist in toolbar");
        markerButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(loggedPluginEntries.length, 1);
        assert.equal(loggedPluginEntries[0].event, "diagnostic.marker");

        // Incremental delta merges canonical delta.lines (including marker row and MCP error row).
        const fullFetchesBeforeDelta = fullFetchCount;
        container.querySelector("#log-viewer-refresh-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const afterDeltaText = container.querySelector("#log-viewer-console").textContent;
        assert.ok(afterDeltaText.includes("diagnostic.marker"), "delta.lines must append marker row");
        assert.ok(afterDeltaText.includes("mcp.tool.error"), "delta.lines must append MCP error row");
        assert.ok(
            container.querySelector(".log-line-marker") !== null,
            "diagnostic.marker row must carry .log-line-marker styling class"
        );

        // Field key=value filter + min_ms filter + Since last marker filter work cleanly.
        mockShell.windowShell.setDrawerOpen("left", true);
        const searchInput = mockShell.drawerContainers.left.querySelector("#log-viewer-search-input");
        searchInput.value = "error_code=revision_conflict min_ms:500";
        searchInput.dispatchEvent({ type: "input" });
        assert.equal(container.querySelectorAll(".log-line-row").length, 1);
        assert.ok(container.querySelector("#log-viewer-console").textContent.includes("mcp.tool.error"));

        searchInput.value = "";
        searchInput.dispatchEvent({ type: "input" });
        const timeWindowSelect = mockShell.drawerContainers.left.querySelector("#log-viewer-time-window-select");
        assert.ok(timeWindowSelect !== null, "time window filter must exist in Left drawer");
        timeWindowSelect.value = "since_marker";
        timeWindowSelect.dispatchEvent({ type: "change" });
        const sinceMarkerRows = container.querySelectorAll(".log-line-row");
        assert.equal(sinceMarkerRows.length, 2, "since_marker must keep marker and subsequent entries only");
        timeWindowSelect.value = "all";
        timeWindowSelect.dispatchEvent({ type: "change" });

        // Diagnostics drawer shows session ID, disk write errors, last write error, and error breakdown.
        mockShell.windowShell.setDrawerOpen("right", true);
        await flushMicrotasks();
        const diagText = mockShell.drawerContainers.right.textContent;
        assert.ok(diagText.includes("a1b2c3d4"), "Diagnostics drawer must display session_id");
        assert.ok(diagText.includes("Permission denied"), "Diagnostics drawer must show lastWriteError");
        assert.ok(diagText.includes("mcp.tool.error"), "Diagnostics drawer must show top failure breakdown");

        // Command Palette copy-report copies a sanitized diagnostic summary.
        const copyReportCmd = registeredCommands.find((cmd) => cmd.id === "app-log:copy-report");
        await copyReportCmd.run();
        assert.ok(copiedTexts.length > 0, "copy-report command must copy diagnostic report");
        assert.ok(
            copiedTexts[copiedTexts.length - 1].includes("a1b2c3d4"),
            "diagnostic report must include session metadata"
        );

        // Delta with reset=true uses delta.lines directly without firing another pluginGetLogs call.
        container.querySelector("#log-viewer-refresh-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            fullFetchCount,
            fullFetchesBeforeDelta,
            "delta.reset=true must apply delta.lines directly without redundant pluginGetLogs RPC"
        );
        assert.ok(container.querySelector("#log-viewer-console").textContent.includes("core.after_reset"));

        // Truncated retained archive surfaces a clear truncation indicator.
        const fileSelect = container.querySelector("#log-viewer-file-select");
        fileSelect.value = "stratomicon_2026-12-27_linux_vault1.log";
        fileSelect.dispatchEvent({ type: "change" });
        await flushMicrotasks();
        assert.ok(
            container.querySelector("#log-viewer-metadata-summary").textContent.includes("Truncated"),
            "truncated archive must surface clear Truncated indicator"
        );

        unmountViewer();
        unmountTopBar();
    } finally {
        handle.dispose();
    }
});

test("app-log handles escaped quotes in search queries, defers export Blob URL revoke, pauses/trims on tile-visibility, debounces by snapshot size, memoizes diagnostics, and windows wrapped 5000-line buffers", async () => {
    // 1. parseSearchQuery honors \" and \\ escapes in standalone quoted strings and field="...\"..." clauses.
    const quotedPhrase = parseSearchQuery('"say \\"hello\\" \\\\ world"', false);
    assert.equal(quotedPhrase.tokens.length, 1);
    assert.equal(quotedPhrase.tokens[0].kind, "text");
    assert.equal(quotedPhrase.tokens[0].value, 'say "hello" \\ world');

    const quotedField = parseSearchQuery('detail="bad \\"quote\\" value"', false);
    assert.equal(quotedField.tokens.length, 1);
    assert.equal(quotedField.tokens[0].kind, "field");
    assert.equal(quotedField.tokens[0].fieldKey, "detail");
    assert.equal(quotedField.tokens[0].value, 'bad "quote" value');

    const entryWithQuotes = {
        event: "sync.error",
        fields: { detail: 'bad "quote" value' },
        isHeader: false,
        level: "error",
        message: null,
        seq: 1,
        sourceLabel: "SYNC",
        text: '2026-12-29T10:00:00.000Z [ERROR] [SYNC] sync.error | detail="bad \\"quote\\" value"',
        timestampUtc: "2026-12-29T10:00:00.000Z",
    };
    assert.equal(
        matchesLogLine(entryWithQuotes, {
            allPluginsSelected: true,
            allSubsystemsSelected: true,
            minRank: 0,
            parsedQuery: quotedField,
            selectedPlugins: new Set(),
            selectedSubsystems: new Set(["SYNC"]),
        }),
        true,
        "escaped quoted field value must round-trip through parseSearchQuery -> matchesLogLine"
    );

    // 2. Wrapped 5,000-line buffer windows rendered DOM rows instead of building all 5,000 rows.
    const doc = createMockDocumentFromIndexHtml();
    const wrappedConsole = doc.createElement("div");
    wrappedConsole.clientHeight = 600;
    wrappedConsole.clientWidth = 720;
    const hugeLines = [];
    for (let index = 0; index < 5000; index += 1) {
        hugeLines.push({
            isHeader: false,
            level: "info",
            seq: index + 1,
            sourceLabel: "CORE",
            text: `2026-12-29T10:00:00.000Z [INFO] [CORE] wrapped.entry seq=${index} payload=${"x".repeat(160)}`,
        });
    }
    const wrappedState = {
        autoFollow: true,
        filteredLines: [],
        lastVirtualRange: null,
        selectedLineKey: null,
        timestampMode: "utc",
        wrapLines: true,
    };
    renderConsoleLines(doc, wrappedConsole, wrappedState, { lines: hugeLines }, hugeLines, {});
    const wrappedRowCount = wrappedConsole.querySelectorAll(".log-line-row").length;
    assert.ok(
        wrappedRowCount > 0 && wrappedRowCount <= 120,
        `wrapped 5000-line buffer must cap rendered DOM rows, got ${wrappedRowCount}`
    );
    assert.ok(
        wrappedConsole.textContent.includes("seq=4999"),
        "wrapped autoFollow window must include tail row seq=4999"
    );
    assert.equal(wrappedConsole.textContent.includes("seq=0 "), false);

    // 3. Direct plugin harness for tile-visibility pause/trim/restore, snapshot-based search debounce, diagnostics memoization, and deferred Blob revoke.
    const blobCreates = [];
    const blobRevokes = [];
    let getLogsCalls = 0;
    const snapshotLines = [];
    for (let index = 0; index < 249; index += 1) {
        snapshotLines.push({
            event: "core.tick",
            fields: { step: String(index) },
            isHeader: false,
            level: "info",
            message: null,
            seq: index + 1,
            sourceLabel: "CORE",
            text: `2026-12-29T10:00:01.000Z [INFO] [CORE] core.tick step=${index}`,
            timestampUtc: "2026-12-29T10:00:01.000Z",
        });
    }
    snapshotLines.push({ ...entryWithQuotes, seq: 250 });
    const harness = createDirectPluginTestHarness({
        configGet: async (scope) =>
            scope?.kind === "plugin"
                ? { confirm_clear: false, timestamp_mode: "utc", wrap_lines: false }
                : { enabled: true, include_plugins: true, level: "debug" },
        pluginGetLogs: async () => {
            getLogsCalls += 1;
            return {
                activeFileName: "stratomicon.log",
                activeFilePath: null,
                bufferBytes: 8192,
                crashCount: 0,
                diskWriteErrors: 0,
                droppedRateLimitedCount: 0,
                enabled: true,
                errorCount: 1,
                headerSummary: "Logs ready",
                includePlugins: true,
                latestSeq: 250,
                lines: snapshotLines,
                maxFileBytes: 1048576,
                maxLines: 5000,
                metadata: {
                    appVersion: "0.10.0",
                    includePlugins: true,
                    minimumLevel: "debug",
                    platform: "linux",
                    runtimeMode: "local_vault",
                    sessionId: "sess-vis",
                    sessionStartUtc: "2026-12-29T10:00:00.000Z",
                    vaultId: "vault1",
                },
                minimumLevel: "debug",
                pluginSources: [],
                prunedCount: 0,
                rateLimitedPlugins: {},
                revision: 20,
                totalEntries: 250,
                warningCount: 0,
            };
        },
    });
    harness.context.globalObject.Blob = Blob;
    harness.context.globalObject.URL = {
        createObjectURL(blob) {
            blobCreates.push(blob.type);
            return `blob:log-export-${blobCreates.length}`;
        },
        revokeObjectURL(url) {
            blobRevokes.push(url);
        },
    };
    const exportMenus = [];
    harness.shell.showContextMenu = (_x, _y, items) => {
        exportMenus.push(items);
    };

    const handle = await appLogPlugin.activate(harness.context);
    try {
        await flushMicrotasks();
        const container = harness.doc.createElement("div");
        harness.doc.body.appendChild(container);
        const mockShell = createMockWindowShell(harness.doc);
        const unmountViewer = harness.getWindowTypeSpec().mount({
            container,
            signal: harness.abortController.signal,
            windowId: "win-log-perf",
            windowShell: mockShell.windowShell,
            workspaceId: 1,
        });
        await flushMicrotasks();

        // Click Filter button on quoted field in Event detail drawer -> round-trips cleanly.
        const firstErrorRow = container.querySelector(".log-line-error");
        assert.ok(firstErrorRow !== null);
        firstErrorRow.dispatchEvent({ bubbles: true, type: "click" });
        const fieldFilterBtn = mockShell.drawerContainers.bottom.querySelector(
            ".log-detail-field-filter"
        );
        assert.ok(fieldFilterBtn !== null);
        fieldFilterBtn.dispatchEvent({ type: "click" });
        assert.equal(
            container.querySelectorAll(".log-line-row").length,
            1,
            "clicking Filter on quoted field value must match the entry with quotes"
        );

        // Open Diagnostics drawer, capture DOM node, then type search -> memoization must NOT rebuild Diagnostics DOM.
        mockShell.windowShell.setDrawerOpen("right", true);
        await flushMicrotasks();
        const diagNodeBefore = mockShell.drawerContainers.right.querySelector(".log-diag-kv-row");
        assert.ok(diagNodeBefore !== null);

        // Snapshot has 250 lines (>200), filteredLines currently has 1 line -> typing MUST still debounce!
        mockShell.windowShell.setDrawerOpen("left", true);
        const searchInput = mockShell.drawerContainers.left.querySelector("#log-viewer-search-input");
        harness.activeTimeouts.clear();
        searchInput.value = "sync.error";
        searchInput.dispatchEvent({ type: "input" });
        assert.equal(
            harness.activeTimeouts.size,
            1,
            "search debounce must check snapshot.lines.length (>200), not narrowed filteredLines.length"
        );
        for (const [id, entry] of [...harness.activeTimeouts.entries()]) {
            harness.activeTimeouts.delete(id);
            entry.callback();
        }
        const diagNodeAfter = mockShell.drawerContainers.right.querySelector(".log-diag-kv-row");
        assert.ok(
            diagNodeAfter === diagNodeBefore,
            "search keystrokes with unchanged snapshot/diagnostics must skip rebuilding Diagnostics drawer"
        );

        // Export defers URL.revokeObjectURL by 1000ms instead of revoking synchronously.
        harness.activeTimeouts.clear();
        container.querySelector("#log-viewer-export-button").dispatchEvent({ type: "click" });
        assert.equal(exportMenus.length, 1);
        const plainExportItem = exportMenus[0].find((item) => item.label === "Export filtered (.log)");
        assert.ok(plainExportItem !== undefined);
        plainExportItem.onSelect();
        assert.equal(blobCreates.length, 1);
        assert.equal(blobRevokes.length, 0, "export Blob URL revoke must be deferred");
        const revokeTimer = [...harness.activeTimeouts.entries()].find(
            ([, entry]) => entry.delayMs === 1000
        );
        assert.ok(revokeTimer !== undefined, "export must schedule 1000ms Blob URL revoke timer");
        harness.activeTimeouts.delete(revokeTimer[0]);
        revokeTimer[1].callback();
        assert.equal(blobRevokes.length, 1);

        // stratomicon:tile-visibility hidden pauses 2000ms polling, schedules 15s trim, and restores on visible.
        assert.equal(harness.activeIntervals.size, 1, "visible tile must run 2000ms polling interval");
        harness.activeTimeouts.clear();
        container.dispatchEvent({ detail: { visible: false }, type: "stratomicon:tile-visibility" });
        assert.equal(
            harness.activeIntervals.size,
            0,
            "hidden log tile must pause 2000ms polling interval"
        );
        const trimTimer = [...harness.activeTimeouts.entries()].find(
            ([, entry]) => entry.delayMs === 15_000
        );
        assert.ok(trimTimer !== undefined, "hidden log tile must schedule 15s trim timer");
        harness.activeTimeouts.delete(trimTimer[0]);
        trimTimer[1].callback();
        assert.equal(
            container.querySelector("#log-viewer-console").childNodes.length,
            0,
            "15s hidden-tile trim must clear rendered console DOM nodes"
        );

        const logsBeforeRestore = getLogsCalls;
        container.dispatchEvent({ detail: { visible: true }, type: "stratomicon:tile-visibility" });
        await flushMicrotasks();
        assert.equal(harness.activeIntervals.size, 1, "visible tile must resume polling interval");
        assert.equal(
            getLogsCalls,
            logsBeforeRestore + 1,
            "visible tile after hidden trim must restore log snapshot"
        );
        assert.ok(
            container.querySelectorAll(".log-line-row").length > 0,
            "visible tile must re-render log lines after restore"
        );

        unmountViewer();
    } finally {
        handle.dispose();
    }
});

test("app-log adopts context.ui.dom.observeTileVisibility for 15s hidden-tile trim and context.settings.watch for logging updates", async (t) => {
    let getLogsCalls = 0;
    let loggingState = { enabled: true, include_plugins: true, level: "info" };
    const watchScopes = [];
    const watchCallbacks = new Map();
    let watchDisposals = 0;

    const harness = createDirectPluginTestHarness({
        configGet: async (scope) =>
            scope?.kind === "plugin"
                ? { confirm_clear: false, timestamp_mode: "utc", wrap_lines: false }
                : { ...loggingState },
        pluginGetLogs: async () => {
            getLogsCalls += 1;
            return {
                activeFileName: "stratomicon.log",
                activeFilePath: null,
                bufferBytes: 512,
                crashCount: 0,
                enabled: true,
                errorCount: 0,
                headerSummary: "Logs ready",
                includePlugins: true,
                latestSeq: 1,
                lines: [
                    {
                        event: "core.ready",
                        fields: {},
                        isHeader: false,
                        level: "info",
                        message: "ready",
                        seq: 1,
                        sourceLabel: "CORE",
                        text: "2026-12-30T10:00:00.000Z [INFO] [CORE] core.ready ready",
                        timestampUtc: "2026-12-30T10:00:00.000Z",
                    },
                ],
                pluginSources: [],
                revision: getLogsCalls,
                totalEntries: 1,
                warningCount: 0,
            };
        },
    });
    harness.context.ui = STRATOMICON_UI;
    harness.context.settings.watch = (callback, watchOptions = null) => {
        const key =
            typeof watchOptions?.global === "string" && watchOptions.global.length > 0
                ? `global:${watchOptions.global}`
                : "plugin:app-log";
        watchScopes.push(key);
        watchCallbacks.set(key, callback);
        return () => {
            watchDisposals += 1;
        };
    };

    const handle = await appLogPlugin.activate(harness.context);
    t.after(() => {
        t.mock.timers.reset();
        handle.dispose();
    });
    await flushMicrotasks();

    assert.deepEqual(watchScopes, ["global:logging", "plugin:app-log"]);
    const container = harness.doc.createElement("div");
    harness.doc.body.appendChild(container);
    const mockShell = createMockWindowShell(harness.doc);
    const unmountViewer = harness.getWindowTypeSpec().mount({
        container,
        signal: harness.abortController.signal,
        windowId: "win-log-vis-watch",
        windowShell: mockShell.windowShell,
        workspaceId: 1,
    });
    t.after(() => unmountViewer());
    await flushMicrotasks();
    assert.equal(container.querySelectorAll(".log-line-row").length, 1);

    // observeTileVisibility manages the 15s grace timer natively (no fallback globalObject 15s timer).
    t.mock.timers.enable({ apis: ["setTimeout"] });
    harness.activeTimeouts.clear();
    container.dispatchEvent({ detail: { visible: false }, type: "stratomicon:tile-visibility" });
    assert.equal(
        [...harness.activeTimeouts.values()].some((entry) => entry.delayMs === 15_000),
        false,
        "managed observeTileVisibility must not schedule duplicate manual 15s timer"
    );
    t.mock.timers.tick(14_999);
    assert.equal(container.querySelectorAll(".log-line-row").length, 1);
    t.mock.timers.tick(1);
    assert.equal(
        container.querySelector("#log-viewer-console").childNodes.length,
        0,
        "observeTileVisibility 15s trim must clear hidden console DOM"
    );
    t.mock.timers.reset();

    const beforeRestore = getLogsCalls;
    container.dispatchEvent({ detail: { visible: true }, type: "stratomicon:tile-visibility" });
    await flushMicrotasks();
    assert.equal(getLogsCalls, beforeRestore + 1, "re-showing trimmed log tile must restore snapshot");

    // settings.watch update for global:logging applies capture level cleanly after coalesced refresh.
    harness.activeTimeouts.clear();
    loggingState = { enabled: true, include_plugins: true, level: "trace" };
    watchCallbacks.get("global:logging")({ enabled: true, include_plugins: true, level: "trace" });
    for (const [id, entry] of [...harness.activeTimeouts.entries()]) {
        harness.activeTimeouts.delete(id);
        entry.callback();
    }
    await flushMicrotasks();
    assert.equal(container.querySelector("#log-viewer-capture-level-select")?.value, "trace");

    unmountViewer();
    handle.dispose();
    assert.equal(watchDisposals, 2, "dispose must unsubscribe both settings.watch handles");
});

test("app-log removes config.nom copy, adopts stratomicon-ui components, streamlines toolbar, virtualizes large bridge streams, and surfaces probe failures without recursive logging", async (t) => {
    let lockShouldFail = true;
    let indexShouldFail = true;
    let bridgeShouldFail = true;
    let logEmitCalls = 0;
    const exportMenus = [];
    const clipboardWrites = [];

    const largeBridgeEntries = Array.from({ length: 400 }, (_, index) => ({
        durationMs: 2 + (index % 7),
        errorCode: index % 10 === 0 ? "permission_denied" : null,
        kind: index % 10 === 0 ? "denial" : "rpc",
        method: `files.op_${index}`,
        payloadBytes: 64 + index,
        pluginId: index % 2 === 0 ? "ext-alpha" : "ext-beta",
        reason: index % 10 === 0 ? "missing permission" : null,
        status: index % 10 === 0 ? "denied" : "ok",
        surface: "slot",
        timestampMs: 1_700_000_000_000 + index * 100,
    }));
    const largeBridgeSnapshot = {
        entries: largeBridgeEntries,
        plugins: [
            {
                activeFrames: 1,
                clipboardActions: 0,
                clipboardTargets: 0,
                commands: 1,
                denialCount: 20,
                devMode: false,
                dropTargets: 0,
                errorCount: 0,
                moduleBlobUrls: 1,
                peakReqPerSec: 12,
                pluginId: "ext-alpha",
                rateLimit: 60,
                rateLimitHits: 0,
                reqPerSec: 4,
                stateBytes: 1024,
                stateQuotaBytes: 65_536,
                thumbnailBlobUrls: 0,
                thumbnailPoolEntries: 0,
                totalCalls: 200,
            },
        ],
        totals: {
            activeFrames: 1,
            denialCount: 40,
            moduleBlobUrls: 1,
            rateLimitHits: 0,
            reqPerSec: 8,
            stateBytes: 1024,
            stateQuotaBytes: 262_144,
            thumbnailBlobUrls: 0,
            totalCalls: 400,
        },
    };

    const harness = createDirectPluginTestHarness({
        configGet: async (scope) =>
            scope?.kind === "plugin"
                ? { confirm_clear: false, timestamp_mode: "utc", wrap_lines: false }
                : { enabled: true, include_plugins: true, level: "info" },
        configSetOption: async (key, value) => ({
            enabled: key === "enabled" ? Boolean(value) : true,
            include_plugins: key === "include_plugins" ? Boolean(value) : true,
            level: key === "level" ? String(value) : "info",
        }),
        pluginGetLogs: async () => ({
            activeFileName: "stratomicon.log",
            activeFilePath: "/tmp/stratomicon.log",
            bufferBytes: 512,
            crashCount: 0,
            enabled: true,
            errorCount: 0,
            headerSummary: "Logs ready",
            includePlugins: true,
            latestSeq: 1,
            lines: [
                {
                    event: "core.ready",
                    fields: {},
                    isHeader: false,
                    level: "info",
                    message: "ready",
                    seq: 1,
                    sourceLabel: "CORE",
                    text: "2026-12-30T10:00:00.000Z [INFO] [CORE] core.ready ready",
                    timestampUtc: "2026-12-30T10:00:00.000Z",
                },
            ],
            pluginSources: [],
            revision: 1,
            totalEntries: 1,
            warningCount: 0,
        }),
    });
    harness.context.ui = STRATOMICON_UI;
    harness.context.log = {
        debug: async () => {
            logEmitCalls += 1;
            return { recorded: true };
        },
        error: async () => {
            logEmitCalls += 1;
            return { recorded: true };
        },
        info: async () => {
            logEmitCalls += 1;
            return { recorded: true };
        },
        warn: async () => {
            logEmitCalls += 1;
            return { recorded: true };
        },
    };
    harness.context.transport.pluginGetLockTelemetry = async () => {
        if (lockShouldFail) {
            throw new Error("Lock telemetry channel offline");
        }
        return {
            operations: [],
            overall: { count: 1, p50HoldMs: 1, p50WaitMs: 0.5, p95HoldMs: 1, p95WaitMs: 0.5, p99HoldMs: 1, p99WaitMs: 0.5, waitOver20msCount: 0, waitOver5msCount: 0 },
            parallelReads: { count: 1 },
            writerLockedReads: { count: 0 },
            writes: { count: 0 },
        };
    };
    harness.context.transport.getIndexHealth = async () => {
        if (indexShouldFail) {
            throw new Error("Index health probe timed out");
        }
        return { dirtyPaths: [], lastError: null, recoveryRequired: false, revision: 1, status: "current" };
    };
    harness.context.shell.getBridgeDiagnosticsSnapshot = async () => {
        if (bridgeShouldFail) {
            throw new Error("Bridge collector unavailable");
        }
        return largeBridgeSnapshot;
    };
    harness.context.shell.copyText = async (text) => {
        clipboardWrites.push(text);
        return true;
    };
    harness.context.shell.showContextMenu = (_x, _y, items) => {
        exportMenus.push(items);
    };

    const handle = await appLogPlugin.activate(harness.context);
    t.after(() => handle.dispose());
    await flushMicrotasks();

    // 1. Settings -> Diagnostics adopts stratomicon-ui components and emits zero "config.nom" toast text.
    const settingsContainer = harness.doc.createElement("div");
    harness.doc.body.appendChild(settingsContainer);
    const unmountSettings = harness.getSettingsSpec().mount(settingsContainer);
    t.after(() => unmountSettings());

    const sectionTitles = settingsContainer
        .querySelectorAll(".skit-section-title")
        .map((node) => node.textContent);
    assert.deepEqual(sectionTitles, ["Diagnostic capture", "Log viewer"]);
    const scopeBadge = settingsContainer.querySelector('[data-settings-scope-badge="device"]');
    assert.equal(scopeBadge !== null && scopeBadge.classList.contains("skit-badge"), true);
    assert.equal(settingsContainer.querySelectorAll(".skit-field").length >= 2, true);
    assert.equal(settingsContainer.querySelectorAll(".skit-select").length >= 2, true);

    const enabledSwitch = settingsContainer.querySelector("#settings-logging-enabled");
    const includePluginsSwitch = settingsContainer.querySelector("#settings-logging-include-plugins");
    const levelSelect = settingsContainer.querySelector("#settings-logging-level");
    assert.equal(enabledSwitch?.getAttribute("role"), "switch");
    assert.equal(includePluginsSwitch?.getAttribute("role"), "switch");

    levelSelect.value = "debug";
    levelSelect.dispatchEvent({ type: "change" });
    includePluginsSwitch.dispatchEvent({ type: "click" });
    includePluginsSwitch.dispatchEvent({ type: "click" });
    enabledSwitch.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(levelSelect.disabled, true, "disabling logging must disable level selector");
    assert.equal(levelSelect.value, "info", "disabling logging must reset level selector to info");
    assert.equal(includePluginsSwitch.disabled, true, "disabling logging must disable plugin toggle");
    enabledSwitch.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(levelSelect.disabled, false, "re-enabling logging must re-enable level selector");

    for (const entry of harness.statusHistory) {
        assert.equal(
            entry.message.toLowerCase().includes("config.nom"),
            false,
            `app-log toast must never reference config.nom (saw: ${entry.message})`
        );
    }

    // 2. Streamlined toolbar uses createToolbar(compact) + createTabs(segmented), fixes capture tooltip,
    //    omits redundant buttons, and exposes Copy filtered / Copy all inside Export menu.
    const container = harness.doc.createElement("div");
    harness.doc.body.appendChild(container);
    const mockShell = createMockWindowShell(harness.doc);
    const unmountViewer = harness.getWindowTypeSpec().mount({
        container,
        signal: harness.abortController.signal,
        windowId: "win-log-polish",
        windowShell: mockShell.windowShell,
        workspaceId: 1,
    });
    t.after(() => unmountViewer());
    await flushMicrotasks();

    assert.equal(
        container.querySelector(".log-viewer-header.skit-toolbar.skit-toolbar-compact") !== null,
        true,
        ".log-viewer-header must adopt createToolbar({ compact: true })"
    );
    assert.equal(
        container.querySelector(".log-view-mode-switch.skit-tabs.skit-tabs-segmented") !== null,
        true,
        "mode switcher must adopt createTabs({ variant: 'segmented' })"
    );
    assert.equal(container.querySelector("#log-viewer-copy-filtered-button") === null, true);
    assert.equal(container.querySelector("#log-viewer-copy-all-button") === null, true);
    assert.equal(container.querySelector("#log-viewer-reveal-folder-button") === null, true);
    const captureTooltip = container.querySelector("#log-viewer-capture-level-select")?.title ?? "";
    assert.equal(
        captureTooltip.toLowerCase().includes("config.nom"),
        false,
        "capture level select tooltip must not reference config.nom"
    );

    container.querySelector("#log-viewer-export-button")?.dispatchEvent({ type: "click" });
    assert.equal(exportMenus.length, 1);
    const copyFilteredItem = exportMenus[0].find((item) => item.label === "Copy filtered");
    const copyAllItem = exportMenus[0].find((item) => item.label === "Copy all");
    assert.ok(copyFilteredItem && copyAllItem, "Export menu must contain Copy filtered and Copy all");
    copyFilteredItem.onSelect();
    copyAllItem.onSelect();
    await flushMicrotasks();
    assert.equal(clipboardWrites.length, 2);

    // 3. Diagnostics & Bridge Inspector probe failures surface clean warning banners with 0 recursive log calls.
    mockShell.windowShell.setDrawerOpen("right", true);
    await flushMicrotasks();
    const diagBanner = mockShell.drawerContainers.right.querySelector(".skit-banner.log-diag-probe-banner");
    assert.ok(diagBanner !== null, "Diagnostics drawer must surface failed probes via warning banner");
    assert.ok(diagBanner.textContent.includes("Lock telemetry"));
    assert.ok(diagBanner.textContent.includes("Index health"));

    // Keyboard ArrowRight switches segmented tab to Bridge inspector.
    const logsTab = container.querySelector("#log-viewer-mode-logs");
    logsTab.dispatchEvent({ bubbles: true, key: "ArrowRight", preventDefault() {}, type: "keydown" });
    await flushMicrotasks();
    const bridgeRoot = container.querySelector("#log-bridge-inspector");
    assert.equal(bridgeRoot.hidden, false, "ArrowRight must switch mode to Bridge inspector");
    const bridgeBanner = bridgeRoot.querySelector(".skit-banner.log-bridge-probe-banner");
    assert.ok(bridgeBanner !== null, "Bridge Inspector must surface transient probe failure banner");
    assert.ok(bridgeBanner.textContent.includes("Bridge collector unavailable"));
    assert.equal(logEmitCalls, 0, "probe failures must never emit recursive context.log entries");

    // 4. Recovering probes clears banners and virtualizes 400 bridge events to bounded DOM nodes.
    lockShouldFail = false;
    indexShouldFail = false;
    bridgeShouldFail = false;
    const bridgeList = container.querySelector("#log-bridge-event-list");
    assert.equal(
        bridgeList?.classList.contains("skit-virtual-list"),
        true,
        "Bridge Inspector event stream must adopt createVirtualList"
    );
    bridgeList.clientHeight = 280;
    container.querySelector("#log-bridge-refresh-button")?.dispatchEvent({ type: "click" });
    mockShell.drawerContainers.right
        .querySelector("#log-diag-index-refresh-button")
        ?.dispatchEvent({ type: "click" });
    await flushMicrotasks();

    assert.equal(
        bridgeRoot.querySelector(".log-bridge-probe-banner") === null,
        true,
        "Bridge Inspector probe banner must clear on successful refresh"
    );
    assert.equal(
        mockShell.drawerContainers.right.querySelector(".log-diag-probe-banner") === null,
        true,
        "Diagnostics drawer probe banner must clear when probes succeed"
    );
    const renderedBridgeRows = bridgeRoot.querySelectorAll(".log-bridge-event-row");
    assert.ok(renderedBridgeRows.length > 0, "virtualized bridge list must render visible rows");
    assert.ok(
        renderedBridgeRows.length < 40,
        `virtualized 400-event bridge stream must bound DOM rows (<40, got ${renderedBridgeRows.length})`
    );
});

test("app-log coalesces scroll/ResizeObserver via rAF, caches vertical padding, memoizes wrapped prefix offsets, and toggles clicked row selection in place", () => {
    const doc = createMockDocumentFromIndexHtml();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const mockShell = createMockWindowShell(doc);

    let nextRafId = 1;
    /** @type {Map<number, () => void>} */
    const scheduledRafs = new Map();
    const canceledRafIds = [];
    let computedStyleCalls = 0;
    let resizeObserverCallback = null;
    let themeChangeHandler = null;

    class FakeResizeObserver {
        constructor(callback) {
            resizeObserverCallback = callback;
        }
        disconnect() {
            resizeObserverCallback = null;
        }
        observe() {}
    }

    const globalStub = /** @type {any} */ ({
        ResizeObserver: FakeResizeObserver,
        cancelAnimationFrame(id) {
            canceledRafIds.push(id);
            scheduledRafs.delete(id);
        },
        getComputedStyle() {
            computedStyleCalls += 1;
            return { paddingBottom: "8px", paddingTop: "8px" };
        },
        requestAnimationFrame(callback) {
            const id = nextRafId;
            nextRafId += 1;
            scheduledRafs.set(id, callback);
            return id;
        },
    });

    const flushRafs = () => {
        const pending = [...scheduledRafs.entries()];
        scheduledRafs.clear();
        for (const [, callback] of pending) {
            callback();
        }
    };

    const lines = [];
    for (let index = 0; index < 400; index += 1) {
        lines.push({
            isHeader: false,
            level: "info",
            seq: index + 1,
            sourceLabel: "CORE",
            text: `2026-12-31T07:00:00.000Z [INFO] [CORE] perf.entry seq=${index} payload=${"a".repeat(120)}`,
        });
    }
    const snapshot = {
        activeFileName: "stratomicon.log",
        activeFilePath: null,
        enabled: true,
        errorCount: 0,
        headerSummary: "Logs ready",
        includePlugins: true,
        lines,
        pluginSources: [],
        revision: 1,
        totalEntries: lines.length,
        warningCount: 0,
    };

    const viewer = createLogViewerController({
        documentObject: doc,
        getSnapshot: () => snapshot,
        getViewerPreferences: () => ({
            confirmClear: false,
            timestampMode: "utc",
            wrapLines: true,
        }),
        globalObject: globalStub,
        onClearLogs() {},
        onMounted() {},
        onRefresh() {},
        onUnmounted() {},
        shell: /** @type {any} */ ({
            createIcon: () => doc.createElement("span"),
            notify() {},
            on(topic, handler) {
                if (topic === "theme:changed") {
                    themeChangeHandler = handler;
                }
                return () => {
                    if (topic === "theme:changed" && themeChangeHandler === handler) {
                        themeChangeHandler = null;
                    }
                };
            },
        }),
    });

    const unmount = viewer.mount({
        container,
        signal: new AbortController().signal,
        windowId: "win-log-perf",
        windowShell: mockShell.windowShell,
        workspaceId: 1,
    });

    try {
        const consoleNode = container.querySelector("#log-viewer-console");
        assert.equal(consoleNode !== null, true);
        consoleNode.clientHeight = 360;
        consoleNode.clientWidth = 720;

        // 1. Memoized wrapped prefix-sum Float64Array reuses exact typed array for same (lines, charsPerLine).
        const offsetsA = getWrappedPrefixOffsets(lines, 92);
        const offsetsB = getWrappedPrefixOffsets(lines, 92);
        const offsetsNarrow = getWrappedPrefixOffsets(lines, 48);
        assert.equal(
            offsetsA === offsetsB,
            true,
            "wrapped prefix offsets must return memoized Float64Array for unchanged (lines, charsPerLine)"
        );
        assert.equal(
            offsetsA !== offsetsNarrow,
            true,
            "changing charsPerLine must recompute wrapped prefix offsets"
        );
        assert.equal(offsetsA.length, lines.length + 1);
        assert.equal(offsetsNarrow[lines.length] > offsetsA[lines.length], true);

        // 2. Rapid scroll events coalesce into a single rAF and reuse cached vertical padding (0 extra getComputedStyle calls).
        const computedBeforeScroll = computedStyleCalls;
        for (let step = 0; step < 5; step += 1) {
            consoleNode.scrollTop = step * 10;
            consoleNode.dispatchEvent({ type: "scroll" });
        }
        assert.equal(
            scheduledRafs.size,
            1,
            "5 burst scroll events must coalesce into a single requestAnimationFrame"
        );
        flushRafs();
        assert.equal(
            computedStyleCalls,
            computedBeforeScroll,
            "cached vertical padding must avoid getComputedStyle on scroll events"
        );
        assert.equal(
            consoleNode.textContent.includes("seq=0"),
            true,
            "flushing coalesced scroll rAF must render top slice"
        );

        // 3. Row click toggles .log-line-selected and aria-selected in place without replaceChildren.
        let replaceChildrenCalls = 0;
        const origReplaceChildren = consoleNode.replaceChildren.bind(consoleNode);
        consoleNode.replaceChildren = (...nodes) => {
            replaceChildrenCalls += 1;
            return origReplaceChildren(...nodes);
        };
        const visibleRows = consoleNode.querySelectorAll(".log-line-row");
        assert.equal(visibleRows.length >= 2, true);
        const firstRow = visibleRows[0];
        const secondRow = visibleRows[1];

        consoleNode.dispatchEvent({ target: firstRow, type: "click" });
        assert.equal(
            replaceChildrenCalls,
            0,
            "clicking a log row must not rebuild visible slice via replaceChildren"
        );
        assert.equal(firstRow.classList.contains("log-line-selected"), true);
        assert.equal(firstRow.getAttribute("aria-selected"), "true");

        consoleNode.dispatchEvent({ target: secondRow, type: "click" });
        assert.equal(
            replaceChildrenCalls,
            0,
            "switching selected log row must toggle the 2 affected rows in place without replaceChildren"
        );
        assert.equal(firstRow.classList.contains("log-line-selected"), false);
        assert.equal(firstRow.getAttribute("aria-selected"), "false");
        assert.equal(secondRow.classList.contains("log-line-selected"), true);
        assert.equal(secondRow.getAttribute("aria-selected"), "true");

        // 4. ResizeObserver coalesces bursts via rAF and invalidates cached vertical padding once.
        assert.equal(typeof resizeObserverCallback, "function");
        const computedBeforeResize = computedStyleCalls;
        resizeObserverCallback();
        resizeObserverCallback();
        resizeObserverCallback();
        assert.equal(
            scheduledRafs.size,
            1,
            "multiple ResizeObserver callbacks must coalesce into a single rAF"
        );
        flushRafs();
        assert.equal(
            computedStyleCalls,
            computedBeforeResize + 1,
            "ResizeObserver must invalidate cached vertical padding and re-measure once"
        );

        // 5. Theme change invalidates cached vertical padding once on next scroll.
        const computedBeforeTheme = computedStyleCalls;
        themeChangeHandler?.();
        handleConsoleScroll(
            doc,
            consoleNode,
            {
                autoFollow: false,
                filteredLines: lines,
                lastVirtualRange: null,
                wrapLines: true,
            },
            () => {},
            globalStub
        );
        assert.equal(
            computedStyleCalls,
            computedBeforeTheme + 1,
            "theme change must invalidate vertical padding cache and measure only once across handleConsoleScroll + render"
        );
        invalidateConsoleVerticalPaddingCache(consoleNode);

        // 6. Pending scroll & resize rAF handles are canceled cleanly on unmount/dispose.
        consoleNode.scrollTop = 200;
        consoleNode.dispatchEvent({ type: "scroll" });
        resizeObserverCallback();
        assert.equal(scheduledRafs.size, 2);
        const pendingIds = [...scheduledRafs.keys()];
        unmount();
        assert.deepEqual(
            canceledRafIds,
            pendingIds,
            "unmount must cancel all pending scroll and resize requestAnimationFrame handles"
        );
    } finally {
        unmount();
    }
});

test("app-log gates Trace and Debug live display/filter options by active Capture level while keeping Info+ always visible and archives inspectable", async (t) => {
    const loggingConfig = { enabled: true, include_plugins: true, level: "info" };
    const sampleLines = [
        {
            isHeader: true,
            level: null,
            seq: 1,
            sourceLabel: null,
            text: "@meta format=1 min_level=TRACE",
        },
        {
            event: "shell.window.focus_changed",
            fields: { trigger: "pointerdown", window_id: "win-2" },
            isHeader: false,
            level: "trace",
            seq: 2,
            sourceLabel: "UI",
            text: "2026-12-30T10:00:00.001Z [TRACE] [UI       ] shell.window.focus_changed | trigger=pointerdown window_id=win-2",
            timestampUtc: "2026-12-30T10:00:00.001Z",
        },
        {
            event: "core.debug.detail",
            fields: { step: "1" },
            isHeader: false,
            level: "debug",
            seq: 3,
            sourceLabel: "CORE",
            text: "2026-12-30T10:00:00.002Z [DEBUG] [CORE     ] core.debug.detail | step=1",
            timestampUtc: "2026-12-30T10:00:00.002Z",
        },
        {
            event: "core.ready",
            fields: {},
            isHeader: false,
            level: "info",
            seq: 4,
            sourceLabel: "CORE",
            text: "2026-12-30T10:00:00.003Z [INFO ] [CORE     ] core.ready",
            timestampUtc: "2026-12-30T10:00:00.003Z",
        },
        {
            event: "sync.retry",
            fields: {},
            isHeader: false,
            level: "warn",
            seq: 5,
            sourceLabel: "SYNC",
            text: "2026-12-30T10:00:00.004Z [WARN ] [SYNC     ] sync.retry",
            timestampUtc: "2026-12-30T10:00:00.004Z",
        },
    ];

    const harness = createDirectPluginTestHarness({
        configGet: async (scope) =>
            scope?.kind === "plugin"
                ? { confirm_clear: false, timestamp_mode: "utc", wrap_lines: false }
                : { ...loggingConfig },
        configSetOption: async (key, value) => {
            if (key === "enabled") {
                loggingConfig.enabled = Boolean(value);
                if (!loggingConfig.enabled) {
                    loggingConfig.level = "info";
                }
            } else if (key === "level") {
                loggingConfig.level = String(value);
            } else if (key === "include_plugins") {
                loggingConfig.include_plugins = Boolean(value);
            }
            return { ...loggingConfig };
        },
        pluginGetLogs: async () => ({
            activeFileName: "stratomicon_2026-12-30_linux_demo.log",
            activeFilePath: "/tmp/stratomicon_2026-12-30_linux_demo.log",
            bufferBytes: 1024,
            crashCount: 0,
            enabled: loggingConfig.enabled,
            errorCount: 0,
            headerSummary: `live · ${loggingConfig.level.toUpperCase()}`,
            includePlugins: loggingConfig.include_plugins,
            latestSeq: 5,
            lines: structuredClone(sampleLines),
            metadata: {
                appVersion: "0.1.0",
                includePlugins: loggingConfig.include_plugins,
                minimumLevel: loggingConfig.level,
                platform: "linux",
                runtimeMode: "local_vault",
                sessionId: "a1b2c3d4",
                sessionStartUtc: "2026-12-30T10:00:00.000Z",
                vaultId: "demo",
            },
            minimumLevel: loggingConfig.level,
            pluginSources: [],
            revision: 1,
            totalEntries: 4,
            warningCount: 1,
        }),
    });
    harness.context.transport.pluginListLogFiles = async () => [
        {
            dateUtc: "2026-12-29",
            fileName: "stratomicon_2026-12-29_linux_demo.log",
            isActive: false,
            platform: "linux",
            sizeBytes: 512,
            vaultSlug: "demo",
        },
    ];
    harness.context.transport.pluginReadLogFile = async (_pluginId, fileName) => ({
        crashCount: 0,
        errorCount: 0,
        fileName,
        lines: structuredClone(sampleLines),
        pluginSources: [],
        sizeBytes: 512,
        totalEntries: 4,
        truncated: false,
        warningCount: 1,
    });

    const handle = await appLogPlugin.activate(harness.context);
    t.after(() => handle.dispose());
    await flushMicrotasks();

    const container = harness.doc.createElement("div");
    harness.doc.body.appendChild(container);
    const mockShell = createMockWindowShell(harness.doc);
    const unmountViewer = harness.getWindowTypeSpec().mount({
        container,
        signal: harness.abortController.signal,
        windowId: "win-log-trace",
        windowShell: mockShell.windowShell,
        workspaceId: 1,
    });
    t.after(() => unmountViewer());
    mockShell.windowShell.setDrawerOpen("left", true);
    await flushMicrotasks();

    const captureSelect = container.querySelector("#log-viewer-capture-level-select");
    const filterSelect = mockShell.drawerContainers.left.querySelector("#log-viewer-level-select");
    const consoleNode = container.querySelector("#log-viewer-console");

    // 1. Capture selector exposes only Trace/Debug/Info so Info+ always stays captured.
    assert.deepEqual(
        captureSelect.childNodes.map((opt) => opt.value),
        ["trace", "debug", "info"]
    );
    assert.equal(captureSelect.value, "info");
    assert.deepEqual(
        filterSelect.childNodes.map((opt) => opt.value),
        ["info", "warn", "error", "crash"]
    );
    assert.equal(consoleNode.textContent.includes("shell.window.focus_changed"), false);
    assert.equal(consoleNode.textContent.includes("core.debug.detail"), false);
    assert.equal(consoleNode.textContent.includes("core.ready"), true);
    assert.equal(consoleNode.textContent.includes("sync.retry"), true);

    // 2. Switching Capture to Debug exposes Debug (but not Trace) and shows Debug lines immediately.
    captureSelect.value = "debug";
    captureSelect.dispatchEvent({ type: "change" });
    await flushMicrotasks();
    assert.deepEqual(
        filterSelect.childNodes.map((opt) => opt.value),
        ["debug", "info", "warn", "error", "crash"]
    );
    assert.equal(filterSelect.value, "debug");
    assert.equal(consoleNode.textContent.includes("shell.window.focus_changed"), false);
    assert.equal(consoleNode.textContent.includes("core.debug.detail"), true);
    assert.equal(consoleNode.textContent.includes("core.ready"), true);

    // 3. Switching Capture to Trace exposes Trace and renders .log-line-trace rows immediately.
    captureSelect.value = "trace";
    captureSelect.dispatchEvent({ type: "change" });
    await flushMicrotasks();
    assert.deepEqual(
        filterSelect.childNodes.map((opt) => opt.value),
        ["trace", "debug", "info", "warn", "error", "crash"]
    );
    assert.equal(filterSelect.value, "trace");
    assert.equal(consoleNode.textContent.includes("shell.window.focus_changed"), true);
    assert.equal(consoleNode.querySelector(".log-line-trace") !== null, true);

    // 4. Switching Capture back to Info hides Trace and Debug lines and clamps filter to Info.
    captureSelect.value = "info";
    captureSelect.dispatchEvent({ type: "change" });
    await flushMicrotasks();
    assert.deepEqual(
        filterSelect.childNodes.map((opt) => opt.value),
        ["info", "warn", "error", "crash"]
    );
    assert.equal(filterSelect.value, "info");
    assert.equal(consoleNode.textContent.includes("shell.window.focus_changed"), false);
    assert.equal(consoleNode.textContent.includes("core.debug.detail"), false);
    assert.equal(consoleNode.textContent.includes("core.ready"), true);

    // 5. External logging:changed payloads update live capture floor and Left Filter options cleanly.
    harness.shell.emit("logging:changed", {
        enabled: true,
        includePlugins: true,
        level: "trace",
    });
    assert.equal(captureSelect.value, "trace");
    assert.deepEqual(
        filterSelect.childNodes.map((opt) => opt.value),
        ["trace", "debug", "info", "warn", "error", "crash"]
    );
    harness.shell.emit("logging:changed", {
        enabled: true,
        includePlugins: true,
        level: "info",
    });
    assert.equal(captureSelect.value, "info");
    assert.deepEqual(
        filterSelect.childNodes.map((opt) => opt.value),
        ["info", "warn", "error", "crash"]
    );

    // 6. Loading a historical archive file containing Trace entries still exposes Trace in filter.
    const fileSelect = container.querySelector("#log-viewer-file-select");
    fileSelect.value = "stratomicon_2026-12-29_linux_demo.log";
    fileSelect.dispatchEvent({ type: "change" });
    await flushMicrotasks();
    assert.deepEqual(
        filterSelect.childNodes.map((opt) => opt.value),
        ["trace", "debug", "info", "warn", "error", "crash"]
    );
    assert.equal(consoleNode.textContent.includes("shell.window.focus_changed"), true);
});

test("app-log supports multi-line selection across virtualized ranges, keyboard shortcuts, contextual selection bar, JSONL export, and filter reconciliation", async (t) => {
    const doc = createMockDocumentFromIndexHtml();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const mockShell = createMockWindowShell(doc);
    const copiedTexts = [];
    const contextMenus = [];
    const exportMenus = [];
    const createdBlobs = [];
    const revokedUrls = [];
    const activeTimers = new Map();
    let nextTimerId = 1;
    let nativeSelectionText = "";

    const lines = [];
    for (let index = 0; index < 160; index += 1) {
        const level = index % 25 === 0 ? "error" : index % 10 === 0 ? "warn" : "info";
        const source = index % 2 === 0 ? "CORE" : "SYNC";
        lines.push({
            event: `op.step_${index}`,
            fields: { step: String(index) },
            isHeader: false,
            level,
            message: `step ${index}`,
            seq: index + 1,
            sourceLabel: source,
            text: `2026-12-31T12:00:00.000Z [${level.toUpperCase()}] [${source}] op.step_${index} | message="step ${index}" step=${index}`,
            timestampUtc: "2026-12-31T12:00:00.000Z",
        });
    }
    const snapshot = {
        activeFileName: "stratomicon.log",
        activeFilePath: null,
        enabled: true,
        errorCount: 7,
        headerSummary: "Logs ready",
        includePlugins: true,
        latestSeq: lines.length,
        lines,
        pluginSources: [],
        revision: 1,
        totalEntries: lines.length,
        warningCount: 10,
    };

    const viewer = createLogViewerController({
        documentObject: doc,
        getSnapshot: () => snapshot,
        globalObject: /** @type {any} */ ({
            Blob,
            URL: {
                createObjectURL(blob) {
                    createdBlobs.push(blob);
                    return `blob:export-${createdBlobs.length}`;
                },
                revokeObjectURL(url) {
                    revokedUrls.push(url);
                },
            },
            clearTimeout(id) {
                activeTimers.delete(id);
            },
            getSelection: () => ({ toString: () => nativeSelectionText }),
            setTimeout(callback, delayMs) {
                const id = nextTimerId;
                nextTimerId += 1;
                activeTimers.set(id, { callback, delayMs });
                return id;
            },
        }),
        onClearLogs() {},
        onMounted() {},
        onRefresh() {},
        onUnmounted() {},
        shell: /** @type {any} */ ({
            async copyText(text) {
                copiedTexts.push(text);
                return true;
            },
            createIcon: () => doc.createElement("span"),
            notify() {},
            openContextMenu(spec) {
                contextMenus.push(spec.items);
            },
            showContextMenu(_x, _y, items) {
                exportMenus.push(items);
            },
        }),
        ui: STRATOMICON_UI,
    });

    const unmount = viewer.mount({
        container,
        signal: new AbortController().signal,
        windowId: "win-log-multiselect",
        windowShell: mockShell.windowShell,
        workspaceId: 1,
    });
    t.after(() => unmount());

    const consoleBody = container.querySelector("#log-viewer-console");
    const selectionBar = container.querySelector("#log-viewer-selection-bar");
    const copyButton = container.querySelector("#log-viewer-copy-button");
    assert.equal(consoleBody.getAttribute("role"), "listbox");
    assert.equal(consoleBody.getAttribute("aria-multiselectable"), "true");
    assert.equal(selectionBar.hidden, true);
    assert.equal(copyButton.textContent, "Copy visible (160)");

    // Scroll to top, click row 0, scroll to bottom, Shift+Click row 150 -> selects full 151-line range across virtualized screens.
    consoleBody.clientHeight = 240;
    consoleBody.scrollTop = 0;
    consoleBody.dispatchEvent({ type: "scroll" });
    const row0 = consoleBody.querySelector('[data-line-index="0"]');
    assert.ok(row0 !== null, "row 0 must render at top");
    assert.equal(row0.getAttribute("role"), "option");
    consoleBody.dispatchEvent({ target: row0, type: "click" });
    assert.equal(row0.classList.contains("log-line-selected"), true);
    assert.equal(row0.classList.contains("log-line-cursor"), true);
    assert.equal(row0.getAttribute("aria-selected"), "true");
    assert.equal(selectionBar.hidden, false);
    assert.equal(container.querySelector("#log-selection-count").textContent, "1 line selected");
    assert.equal(copyButton.textContent, "Copy selected (1)");

    consoleBody.scrollTop = 160 * 24;
    consoleBody.dispatchEvent({ type: "scroll" });
    const row150 = consoleBody.querySelector('[data-line-index="150"]');
    assert.ok(row150 !== null, "row 150 must render near bottom");
    consoleBody.dispatchEvent({ shiftKey: true, target: row150, type: "click" });
    assert.equal(container.querySelector("#log-selection-count").textContent, "151 lines selected");
    assert.equal(copyButton.textContent, "Copy selected (151)");
    assert.ok(
        mockShell.drawerContainers.bottom.textContent.includes("op.step_150"),
        "Bottom Event detail drawer must follow focused cursor row"
    );

    // Ctrl+Click toggles row 151 into the selection -> 152 lines selected.
    const row151 = consoleBody.querySelector('[data-line-index="151"]');
    assert.ok(row151 !== null);
    consoleBody.dispatchEvent({ ctrlKey: true, target: row151, type: "click" });
    assert.equal(container.querySelector("#log-selection-count").textContent, "152 lines selected");

    // Ctrl+C copies all 152 selected lines when native text selection is collapsed.
    container.querySelector("#app-log-viewer").dispatchEvent({
        ctrlKey: true,
        key: "c",
        preventDefault() {},
        target: consoleBody,
        type: "keydown",
    });
    await flushMicrotasks();
    assert.equal(copiedTexts.length, 1);
    assert.equal(copiedTexts[0].split("\n").length, 152);

    // Native non-empty text selection lets browser copy handle Ctrl+C instead of overriding.
    nativeSelectionText = "custom highlight";
    container.querySelector("#app-log-viewer").dispatchEvent({
        ctrlKey: true,
        key: "c",
        preventDefault() {},
        target: consoleBody,
        type: "keydown",
    });
    await flushMicrotasks();
    assert.equal(copiedTexts.length, 1, "non-collapsed native text selection must skip row copy");
    nativeSelectionText = "";

    // Ctrl+Shift+C copies selected lines as compact JSONL matching exact schema.
    container.querySelector("#app-log-viewer").dispatchEvent({
        ctrlKey: true,
        key: "C",
        preventDefault() {},
        shiftKey: true,
        target: consoleBody,
        type: "keydown",
    });
    await flushMicrotasks();
    assert.equal(copiedTexts.length, 2);
    const jsonlRows = copiedTexts[1].split("\n");
    assert.equal(jsonlRows.length, 152);
    const firstJsonl = JSON.parse(jsonlRows[0]);
    assert.deepEqual(Object.keys(firstJsonl).sort(), [
        "event",
        "fields",
        "level",
        "message",
        "seq",
        "subsystem",
        "timestamp",
    ]);
    assert.equal(firstJsonl.seq, 1);
    assert.equal(firstJsonl.subsystem, "CORE");
    assert.equal(firstJsonl.event, "op.step_0");

    // Right-click context menu leads with Copy selected (152 lines) + Copy selected as JSONL + Show <level>+ only.
    consoleBody.dispatchEvent({
        clientX: 10,
        clientY: 20,
        preventDefault() {},
        target: row150,
        type: "contextmenu",
    });
    assert.equal(contextMenus.length, 1);
    assert.equal(contextMenus[0][0].label, "Copy selected (152 lines)");
    assert.equal(contextMenus[0][1].label, "Copy selected as JSONL");
    assert.equal(
        contextMenus[0].some((item) => item.label === "Show Error+ only"),
        true,
        "row context menu must include Show <level>+ only filter"
    );

    // Escape clears selection, Ctrl+A selects all visible, Shift+ArrowDown extends selection.
    container.querySelector("#app-log-viewer").dispatchEvent({
        key: "Escape",
        preventDefault() {},
        target: consoleBody,
        type: "keydown",
    });
    assert.equal(selectionBar.hidden, true);
    assert.equal(copyButton.textContent, "Copy visible (160)");

    container.querySelector("#app-log-viewer").dispatchEvent({
        ctrlKey: true,
        key: "a",
        preventDefault() {},
        target: consoleBody,
        type: "keydown",
    });
    assert.equal(container.querySelector("#log-selection-count").textContent, "160 lines selected");

    // Filtering reconciles selection cleanly so filtered-out lines drop out.
    container.querySelector("#log-quick-filter-error").dispatchEvent({ type: "click" });
    assert.equal(container.querySelector("#log-selection-count").textContent, "7 lines selected");

    // Clear via selection bar + Shift+ArrowDown range extension.
    container.querySelector("#log-selection-clear-button").dispatchEvent({ type: "click" });
    assert.equal(selectionBar.hidden, true);
    const firstErrorRow = consoleBody.querySelector(".log-line-row");
    consoleBody.dispatchEvent({ target: firstErrorRow, type: "click" });
    container.querySelector("#app-log-viewer").dispatchEvent({
        key: "ArrowDown",
        preventDefault() {},
        shiftKey: true,
        target: consoleBody,
        type: "keydown",
    });
    assert.equal(container.querySelector("#log-selection-count").textContent, "2 lines selected");

    // P and Space on console pause/resume live tail.
    assert.equal(viewer.getFilterState().autoFollow, false);
    container.querySelector("#app-log-viewer").dispatchEvent({
        key: "p",
        preventDefault() {},
        target: consoleBody,
        type: "keydown",
    });
    assert.equal(viewer.getFilterState().autoFollow, true);
    container.querySelector("#app-log-viewer").dispatchEvent({
        key: " ",
        preventDefault() {},
        target: consoleBody,
        type: "keydown",
    });
    assert.equal(viewer.getFilterState().autoFollow, false);

    // Export menu includes Export visible as JSONL (.jsonl) and tracks revoke timer on unmount.
    container.querySelector("#log-viewer-export-button").dispatchEvent({ type: "click" });
    assert.equal(exportMenus.length, 1);
    const jsonlExport = exportMenus[0].find(
        (item) => item.label === "Export visible as JSONL (.jsonl)"
    );
    assert.ok(jsonlExport !== undefined, "Export menu must include Export visible as JSONL (.jsonl)");
    jsonlExport.onSelect();
    assert.equal(createdBlobs.length, 1);
    assert.equal(activeTimers.size, 1, "download revoke timer must be tracked");
    unmount();
    assert.equal(activeTimers.size, 0, "unmount must clear pending Blob revoke timers");
    assert.equal(revokedUrls.length, 1, "unmount must revoke pending export Blob URLs");

    // Direct formatLogLinesAsJsonl empty guard check.
    assert.equal(formatLogLinesAsJsonl([]), "");
});

test("app-log renders duration_ms pills, Perf/Slow quick filters, toolbar Wrap toggle, Slow >=50ms diagnostics, Paused (+N) past 5000-line ring saturation, and skips closed Diagnostics drawer", async (t) => {
    // 1. resolveEntryDurationMs covers all 8 duration field keys.
    assert.equal(resolveEntryDurationMs({ duration_ms: "12" }), 12);
    assert.equal(resolveEntryDurationMs({ elapsed_ms: "25" }), 25);
    assert.equal(resolveEntryDurationMs({ total_ms: "64" }), 64);
    assert.equal(resolveEntryDurationMs({ hold_ms: "15" }), 15);
    assert.equal(resolveEntryDurationMs({ wait_ms: "88" }), 88);
    assert.equal(resolveEntryDurationMs({ render_ms: "42" }), 42);
    assert.equal(resolveEntryDurationMs({ query_ms: "210" }), 210);
    assert.equal(resolveEntryDurationMs({ load_ms: "305" }), 305);
    assert.equal(resolveEntryDurationMs({ other: "100" }), null);

    const doc = createMockDocumentFromIndexHtml();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const mockShell = createMockWindowShell(doc);
    let persistedWrap = false;
    const wrapUpdates = [];

    let snapshot = {
        activeFileName: "stratomicon.log",
        activeFilePath: null,
        enabled: true,
        errorCount: 0,
        headerSummary: "Logs ready",
        includePlugins: true,
        latestSeq: 5000,
        lines: [
            {
                event: "core.plain",
                fields: {},
                isHeader: false,
                level: "info",
                message: null,
                seq: 4997,
                sourceLabel: "CORE",
                text: "2026-12-31T12:00:00.000Z [INFO ] [CORE] core.plain",
                timestampUtc: "2026-12-31T12:00:00.000Z",
            },
            {
                event: "gallery.refresh",
                fields: { duration_ms: "18" },
                isHeader: false,
                level: "trace",
                message: null,
                seq: 4998,
                sourceLabel: "PLUGIN:app-gallery",
                text: "2026-12-31T12:00:01.000Z [TRACE] [PLUGIN:app-gallery] gallery.refresh | duration_ms=18",
                timestampUtc: "2026-12-31T12:00:01.000Z",
            },
            {
                event: "graph.load",
                fields: { query_ms: "85" },
                isHeader: false,
                level: "info",
                message: null,
                seq: 4999,
                sourceLabel: "PLUGIN:app-graph",
                text: "2026-12-31T12:00:02.000Z [INFO ] [PLUGIN:app-graph] graph.load | query_ms=85",
                timestampUtc: "2026-12-31T12:00:02.000Z",
            },
            {
                event: "sync.run_manual",
                fields: { load_ms: "340" },
                isHeader: false,
                level: "warn",
                message: null,
                seq: 5000,
                sourceLabel: "SYNC",
                text: "2026-12-31T12:00:03.000Z [WARN ] [SYNC] sync.run_manual | load_ms=340",
                timestampUtc: "2026-12-31T12:00:03.000Z",
            },
        ],
        pluginSources: ["app-gallery", "app-graph"],
        revision: 1,
        totalEntries: 5000,
        warningCount: 1,
    };

    const viewer = createLogViewerController({
        documentObject: doc,
        getLoggingConfiguration: () => ({ enabled: true, includePlugins: true, level: "trace" }),
        getSnapshot: () => snapshot,
        getViewerPreferences: () => ({
            confirmClear: false,
            timestampMode: "utc",
            wrapLines: persistedWrap,
        }),
        globalObject: /** @type {any} */ ({}),
        onClearLogs() {},
        onMounted() {},
        onRefresh() {},
        onUnmounted() {},
        onUpdateWrapLines(nextWrap) {
            persistedWrap = nextWrap;
            wrapUpdates.push(nextWrap);
        },
        shell: /** @type {any} */ ({ createIcon: () => doc.createElement("span"), notify() {} }),
        ui: STRATOMICON_UI,
    });

    const unmount = viewer.mount({
        container,
        signal: new AbortController().signal,
        windowId: "win-log-perf-pills",
        windowShell: mockShell.windowShell,
        workspaceId: 1,
    });
    t.after(() => unmount());

    // Duration pills render with neutral (<50ms), warn (50-199ms), and danger (>=200ms) tones.
    const durationPills = container.querySelectorAll(".log-cell-duration");
    assert.equal(durationPills.length, 3);
    assert.equal(durationPills[0].textContent, "18ms");
    assert.equal(durationPills[0].classList.contains("log-cell-duration-normal"), true);
    assert.equal(durationPills[1].textContent, "85ms");
    assert.equal(durationPills[1].classList.contains("log-cell-duration-warn"), true);
    assert.equal(durationPills[2].textContent, "340ms");
    assert.equal(durationPills[2].classList.contains("log-cell-duration-danger"), true);

    // Metadata strip displays Slow >=50ms: 2 | Max: 340ms.
    const perfStats = container.querySelector("#log-viewer-perf-stats");
    assert.equal(perfStats.hidden, false);
    assert.equal(perfStats.textContent, "Slow >=50ms: 2 | Max: 340ms");

    // Perf and Slow >=50ms quick filters narrow rows accurately.
    container.querySelector("#log-quick-filter-perf").dispatchEvent({ type: "click" });
    assert.equal(container.querySelectorAll(".log-line-row").length, 3);
    container.querySelector("#log-quick-filter-slow").dispatchEvent({ type: "click" });
    assert.equal(container.querySelectorAll(".log-line-row").length, 2);
    container.querySelector("#log-quick-filter-all").dispatchEvent({ type: "click" });
    assert.equal(container.querySelectorAll(".log-line-row").length, 4);

    // Toolbar Wrap toggle updates row wrapping and syncs viewer preference.
    const wrapButton = container.querySelector("#log-viewer-wrap-button");
    assert.equal(wrapButton.getAttribute("aria-pressed"), "false");
    wrapButton.dispatchEvent({ type: "click" });
    assert.equal(wrapButton.getAttribute("aria-pressed"), "true");
    assert.deepEqual(wrapUpdates, [true]);
    assert.equal(container.querySelector(".log-line-wrapped") !== null, true);

    // Diagnostics drawer displays Slow >=50ms summary when open and skips updates when hidden.
    mockShell.windowShell.setDrawerOpen("right", true);
    assert.ok(
        mockShell.drawerContainers.right.textContent.includes("Slow >=50ms: 2 | Max: 340ms"),
        "Diagnostics drawer must display Slow >=50ms timing summary"
    );
    mockShell.drawerContainers.right.hidden = true;
    const runtimeRowBefore = mockShell.drawerContainers.right.querySelector(".log-diag-kv-row");
    snapshot = { ...snapshot, revision: 2 };
    viewer.render();
    assert.equal(
        mockShell.drawerContainers.right.querySelector(".log-diag-kv-row") === runtimeRowBefore,
        true,
        "hidden Diagnostics drawer must skip rebuilds during live-tail render"
    );

    // Paused (+N) continues incrementing via latestSeq even after 5,000-line ring saturates (totalEntries stays 5000).
    const followPill = container.querySelector("#log-viewer-follow-pill");
    followPill.dispatchEvent({ type: "click" });
    assert.equal(followPill.textContent, "Paused");

    snapshot = { ...snapshot, latestSeq: 5025, revision: 3, totalEntries: 5000 };
    viewer.render();
    assert.equal(followPill.textContent, "Paused (+25)");

    snapshot = { ...snapshot, latestSeq: 5040, revision: 4, totalEntries: 5000 };
    viewer.render();
    assert.equal(followPill.textContent, "Paused (+40)");

    // Resuming resets unseen counter to Live.
    followPill.dispatchEvent({ type: "click" });
    assert.equal(followPill.textContent, "Live");
});

test("log_settings_view fallback toggle uses <button role='switch' class='skit-toggle'>", async (t) => {
    const harness = createDirectPluginTestHarness();
    const handle = await appLogPlugin.activate(harness.context);
    t.after(() => handle.dispose());
    await flushMicrotasks();

    const settingsContainer = harness.doc.createElement("div");
    harness.doc.body.appendChild(settingsContainer);
    const unmount = harness.getSettingsSpec().mount(settingsContainer);
    t.after(() => unmount());

    const enabledButton = settingsContainer.querySelector("#settings-logging-enabled");
    assert.equal(enabledButton.tagName, "BUTTON");
    assert.equal(enabledButton.getAttribute("role"), "switch");
    assert.equal(enabledButton.classList.contains("skit-toggle"), true);
});

test("app-log catches up when core:logs:updated arrives during in-flight clear, resets Paused unseen counter on clear, and applies empty delta.pluginSources", async (t) => {
    const initialSnapshot = {
        activeFileName: "stratomicon_2027-01-02_linux_vault1.log",
        activeFilePath: "/tmp/logs/stratomicon_2027-01-02_linux_vault1.log",
        bufferBytes: 512,
        crashCount: 0,
        diskWriteErrors: 0,
        droppedRateLimitedCount: 0,
        enabled: true,
        errorCount: 0,
        headerSummary: "v0.10.0 · linux · vault1 · DEBUG",
        includePlugins: true,
        lastWriteError: null,
        latestSeq: 2,
        lines: [
            {
                event: "pre.clear.entry",
                fields: {},
                isHeader: false,
                level: "info",
                message: null,
                seq: 2,
                sourceLabel: "PLUGIN:app-media",
                text: "2027-01-02T15:56:00.000Z [INFO ] [PLUGIN:app-media] pre.clear.entry",
                timestampUtc: "2027-01-02T15:56:00.000Z",
            },
        ],
        maxFileBytes: 2097152,
        maxLines: 5000,
        metadata: {
            appVersion: "0.72.0",
            includePlugins: true,
            minimumLevel: "debug",
            platform: "linux",
            runtimeMode: "local_vault",
            sessionId: "bf138342",
            sessionStartUtc: "2027-01-02T15:56:00.000Z",
            vaultId: "vault1",
        },
        minimumLevel: "debug",
        pluginSources: ["app-media"],
        prunedCount: 0,
        rateLimitedPlugins: {},
        revision: 10,
        totalEntries: 1,
        warningCount: 0,
    };
    const clearedSnapshot = {
        ...initialSnapshot,
        bufferBytes: 240,
        latestSeq: 6,
        lines: [
            { isHeader: true, level: null, seq: 3, sourceLabel: null, text: "=== STRATOMICON DIAGNOSTIC LOG ===" },
            { isHeader: true, level: null, seq: 4, sourceLabel: null, text: "@meta format=1 file=stratomicon_2027-01-02_linux_vault1.log" },
            { isHeader: true, level: null, seq: 5, sourceLabel: null, text: "@meta session=bf138342 vault=vault1 min_level=DEBUG include_plugins=true" },
            { isHeader: true, level: null, seq: 6, sourceLabel: null, text: "==================================" },
        ],
        pluginSources: [],
        revision: 11,
        totalEntries: 0,
    };
    const deltaAfterClear = {
        ...clearedSnapshot,
        bufferBytes: 340,
        errorCount: 1,
        fromSeq: 6,
        latestSeq: 7,
        lines: [
            {
                event: "post.clear.inflight",
                fields: {},
                isHeader: false,
                level: "error",
                message: "arrived during clear",
                seq: 7,
                sourceLabel: "CORE",
                text: "2027-01-02T15:56:05.000Z [ERROR] [CORE     ] post.clear.inflight | message=\"arrived during clear\"",
                timestampUtc: "2027-01-02T15:56:05.000Z",
            },
        ],
        pluginSources: [],
        reset: false,
        revision: 12,
        totalEntries: 1,
    };

    const deferredClear = createDeferredPromise();
    const deltaCalls = [];
    const harness = createDirectPluginTestHarness({
        configGet: async () => ({ enabled: true, include_plugins: true, level: "debug" }),
        pluginClearLogs: () => deferredClear.promise,
        pluginGetLogs: async () => initialSnapshot,
    });
    harness.context.transport.pluginGetLogsSince = async (pluginId, sinceSeq) => {
        deltaCalls.push({ pluginId, sinceSeq });
        return deltaAfterClear;
    };

    const handle = await appLogPlugin.activate(harness.context);
    t.after(() => handle.dispose());
    await flushMicrotasks();

    const container = harness.doc.createElement("div");
    harness.doc.body.appendChild(container);
    const mockShell = createMockWindowShell(harness.doc);
    const unmount = harness.getWindowTypeSpec().mount({
        container,
        signal: harness.abortController.signal,
        windowId: "win-log-clear-race",
        windowShell: mockShell.windowShell,
        workspaceId: 1,
    });
    t.after(() => unmount());
    await flushMicrotasks();

    // Pause auto-follow before clicking Clear log.
    const followPill = container.querySelector("#log-viewer-follow-pill");
    followPill.dispatchEvent({ type: "click" });
    assert.equal(followPill.textContent, "Paused");

    // Start Clear log (in-flight), then simulate a newer log arriving before pluginClearLogs resolves.
    container.querySelector("#log-viewer-clear-button").dispatchEvent({ type: "click" });
    harness.shell.emit("core:logs:cleared", { event: { type: "logs_cleared" } });
    harness.shell.emit("core:logs:updated", {
        event: { crashCount: 0, errorCount: 1, revision: 12, totalEntries: 1, type: "logs_updated", warningCount: 0 },
    });

    // Fire any refresh timer scheduled while clear was in flight before clear resolves.
    for (const [timerId, entry] of [...harness.activeTimeouts.entries()]) {
        harness.activeTimeouts.delete(timerId);
        entry.callback();
    }
    await flushMicrotasks();

    // Now resolve pluginClearLogs with revision 11 (older than observed revision 12).
    deferredClear.resolve(clearedSnapshot);
    await flushMicrotasks();

    // Clearing while paused must NOT count the 4 newly installed @meta header lines as Paused (+4).
    assert.equal(
        followPill.textContent,
        "Paused",
        "clearing while paused must reset unseen count to 0 instead of counting 4 @meta header lines"
    );
    assert.equal(
        harness.activeTimeouts.size > 0,
        true,
        "handleClearLogs must schedule a catch-up refresh when a newer logs_updated revision arrived in flight"
    );

    // Fire the catch-up refresh timer and verify the post-clear entry renders cleanly.
    for (const [timerId, entry] of [...harness.activeTimeouts.entries()]) {
        harness.activeTimeouts.delete(timerId);
        entry.callback();
    }
    await flushMicrotasks();

    assert.equal(deltaCalls.length >= 1, true);
    assert.equal(deltaCalls[deltaCalls.length - 1].sinceSeq, 6);
    assert.equal(
        container.querySelector("#log-viewer-console").textContent.includes("post.clear.inflight"),
        true,
        "catch-up delta refresh after clear must render post-clear entries"
    );
    assert.equal(followPill.textContent, "Paused (+1)");

    // Verify empty delta.pluginSources clears stale pluginSources instead of keeping pre-clear plugins.
    const nextDeltaWithEmptyPlugins = {
        ...deltaAfterClear,
        fromSeq: 7,
        latestSeq: 8,
        lines: [
            {
                event: "post.clear.second",
                fields: {},
                isHeader: false,
                level: "info",
                message: null,
                seq: 8,
                sourceLabel: "CORE",
                text: "2027-01-02T15:56:06.000Z [INFO ] [CORE     ] post.clear.second",
                timestampUtc: "2027-01-02T15:56:06.000Z",
            },
        ],
        pluginSources: [],
        revision: 13,
        totalEntries: 2,
    };
    const priorSnapshotWithStalePlugin = { ...deltaAfterClear, pluginSources: ["app-media"] };
    let servedSecond = false;
    harness.context.transport.pluginGetLogs = async () => priorSnapshotWithStalePlugin;
    harness.context.transport.pluginGetLogsSince = async () => {
        servedSecond = true;
        return nextDeltaWithEmptyPlugins;
    };
    // Force full load of snapshot with pluginSources: ["app-media"], then apply delta with pluginSources: [].
    harness.shell.emit("core:logs:cleared", { event: { type: "logs_cleared" } });
    await flushMicrotasks();
    harness.shell.emit("core:logs:updated", {
        event: { crashCount: 0, errorCount: 1, revision: 13, totalEntries: 2, type: "logs_updated", warningCount: 0 },
    });
    for (const [timerId, entry] of [...harness.activeTimeouts.entries()]) {
        harness.activeTimeouts.delete(timerId);
        entry.callback();
    }
    await flushMicrotasks();
    assert.equal(servedSecond, true);
    assert.equal(
        container.querySelector("#log-viewer-console").textContent.includes("post.clear.second"),
        true
    );

    // Direct runtime check: incremental delta with empty pluginSources must replace stale pluginSources.
    const runtimeHarness = createDirectPluginTestHarness({
        configGet: async () => ({ enabled: true, include_plugins: true, level: "debug" }),
        pluginGetLogs: async () => priorSnapshotWithStalePlugin,
    });
    runtimeHarness.context.transport.pluginGetLogsSince = async () => nextDeltaWithEmptyPlugins;
    const runtime = createAppLogRuntime({
        context: runtimeHarness.context,
        globalObject: runtimeHarness.context.globalObject,
        windowTypeId: "app-log:log-viewer",
    });
    t.after(() => runtime.dispose());
    runtime.attachControllers({
        onAlertsChanged: () => {},
        settingsController: { sync: () => {} },
        viewerController: {
            isMounted: () => true,
            registerPluginIds: () => {},
            render: () => {},
        },
    });
    runtime.applyLoggingConfigSection({ enabled: true, include_plugins: true, level: "debug" });
    runtime.handleViewerMounted();
    await flushMicrotasks();
    assert.deepEqual(runtime.getLiveSnapshot()?.pluginSources, ["app-media"]);
    runtime.handleViewerRefresh();
    await flushMicrotasks();
    assert.deepEqual(
        runtime.getLiveSnapshot()?.pluginSources,
        [],
        "empty delta.pluginSources must clear stale pluginSources on merged snapshot"
    );

    // Direct runtime check: in-flight clear must preserve newer alertCounts when viewer is unmounted
    // and must not resurrect clearedSnapshot if logging is disabled before pluginClearLogs resolves.
    const unmountedClearDeferred = {};
    unmountedClearDeferred.promise = new Promise((resolve) => {
        unmountedClearDeferred.resolve = resolve;
    });
    const unmountedHarness = createDirectPluginTestHarness({
        configGet: async () => ({ enabled: true, include_plugins: true, level: "debug" }),
        pluginClearLogs: () => unmountedClearDeferred.promise,
        pluginGetLogs: async () => priorSnapshotWithStalePlugin,
    });
    const unmountedRuntime = createAppLogRuntime({
        context: unmountedHarness.context,
        globalObject: unmountedHarness.context.globalObject,
        windowTypeId: "app-log:log-viewer",
    });
    t.after(() => unmountedRuntime.dispose());
    unmountedRuntime.attachControllers({
        onAlertsChanged: () => {},
        settingsController: { sync: () => {} },
        viewerController: {
            isMounted: () => false,
            registerPluginIds: () => {},
            render: () => {},
        },
    });
    unmountedRuntime.registerEventSubscriptions();
    unmountedRuntime.applyLoggingConfigSection({ enabled: true, include_plugins: true, level: "debug" });
    const clearPromise = unmountedRuntime.handleClearLogs();
    unmountedHarness.shell.emit("core:logs:updated", {
        event: { crashCount: 0, errorCount: 1, revision: 12, totalEntries: 1, type: "logs_updated", warningCount: 0 },
    });
    unmountedClearDeferred.resolve(clearedSnapshot);
    await clearPromise;
    assert.equal(
        unmountedRuntime.getAlertCounts().errorCount,
        1,
        "older clearedSnapshot resolution must not clobber fresher in-flight errorCount"
    );

    const disableRaceDeferred = {};
    disableRaceDeferred.promise = new Promise((resolve) => {
        disableRaceDeferred.resolve = resolve;
    });
    unmountedHarness.context.transport.pluginClearLogs = () => disableRaceDeferred.promise;
    const disableClearPromise = unmountedRuntime.handleClearLogs();
    unmountedRuntime.applyLoggingConfigSection({ enabled: false, include_plugins: true, level: "info" });
    disableRaceDeferred.resolve(clearedSnapshot);
    await disableClearPromise;
    assert.equal(
        unmountedRuntime.getLiveSnapshot() === null,
        true,
        "disabling logging during an in-flight clear must prevent clearedSnapshot from being restored"
    );
});
