// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

import { mountApp } from "../../frontend/app.js";
import * as appLogPlugin from "../../plugins/core/app-log/ui/app-log.js";
import { createLogViewerController } from "../../plugins/core/app-log/ui/log_viewer.js";
import { createMockDocumentFromIndexHtml, flushMicrotasks } from "./helpers/mock_dom.mjs";
import { createSandboxTestHarness, settleSandboxMessages } from "./helpers/sandbox_bridge.mjs";

function createLoggingHarnessTransport(plugins) {
    const configModules = {
        app: { left_panel_open: true, right_panel_open: true, window_frame: "custom" },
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
        async getConfig() {
            return {
                configPath: "/tmp/stratomicon/config.nom",
                modules: structuredClone(configModules),
                plugins: {},
                rawNom: "config {\n}\n",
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
        async pluginGetConfig(_pluginId, scope, key = null) {
            const section = configModules[scope?.name] ?? {};
            return key ? (section[key] ?? null) : structuredClone(section);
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
        async pluginSetConfigOption(pluginId, key, value, scope = null) {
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
            return structuredClone(configModules[targetName]);
        },
        resolvePluginAssetUrl(pluginId, assetPath) {
            return `mock-plugin://${pluginId}/${assetPath}`;
        },
        async setConfigOption(scope, key, value) {
            configModules[scope.name] = { ...(configModules[scope.name] ?? {}), [key]: value };
            if (scope.name === "logging" && key === "enabled") {
                if (value) {
                    seedSampleLines();
                } else {
                    lines = [];
                    revision += 1;
                }
            }
            return this.getConfig();
        },
    };
}

test("app-log hides bottom ribbon icon by default, mounts above vault switcher when enabled, filters core and plugin logs, and exits viewport when disabled", async () => {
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
            uiSlots: [{ default: true, id: "workspace", region: "viewport", tabs: false, title: "Workspace" }],
        },
        {
            id: "app-log",
            name: "Diagnostic logs",
            origin: "core",
            permissions: ["config:read", "config:write", "log:read", "log:manage"],
            required: false,
            riskLevel: "medium",
            status: "active",
            ui: { entry: "ui/app-log.js", styles: "ui/app-log.css", tagName: null },
            uiSlots: [
                { icon: "logs", id: "log-ribbon", order: 10, region: "ribbon_bottom", title: "Diagnostic logs" },
                { default: false, id: "log-viewer", order: 90, region: "viewport", tabs: false, title: "Diagnostic logs" },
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
                    const disposeLeft = context.shell.registerPanelView("left", {
                        default: true,
                        icon: "folder",
                        id: "workspace-files",
                        mount(container) {
                            const div = container.ownerDocument.createElement("div");
                            div.textContent = "Workspace files sidebar";
                            container.replaceChildren(div);
                        },
                        order: 10,
                        title: "Files",
                    });
                    const disposeRight = context.shell.registerPanelView("right", {
                        default: true,
                        icon: "outline",
                        id: "workspace-outline",
                        mount(container) {
                            const div = container.ownerDocument.createElement("div");
                            div.textContent = "Workspace outline sidebar";
                            container.replaceChildren(div);
                        },
                        order: 10,
                        title: "Outline",
                    });
                    const disposeViewport = context.shell.registerViewport({
                        default: true,
                        id: "default-workspace",
                        mount({ container }) {
                            const div = container.ownerDocument.createElement("div");
                            div.textContent = "Primary workspace stage";
                            container.replaceChildren(div);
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

        // Logging defaults to disabled: bottom ribbon container is hidden and has no log button.
        const ribbonBottom = doc.getElementById("ribbon-bottom");
        const ribbonBottomActions = doc.getElementById("ribbon-bottom-actions");
        assert.equal(ribbonBottomActions.hidden, true);
        assert.equal(doc.getElementById("ribbon-log-button"), null);
        assert.equal(
            ribbonBottom.childNodes.indexOf(ribbonBottomActions) <
                ribbonBottom.childNodes.indexOf(doc.getElementById("ribbon-vault-button")),
            true,
            "ribbon-bottom-actions must sit directly above ribbon-vault-button"
        );

        // Open Settings -> Diagnostics sits alphabetically inside normal Settings, and Plugin options stays hidden with no non-Core settings plugins.
        doc.getElementById("ribbon-settings-button").dispatchEvent({ type: "click" });
        const coreSettingsList = doc.getElementById("settings-core-nav-list");
        assert.deepEqual(
            coreSettingsList.childNodes.map((node) => node.textContent),
            ["Appearance", "Diagnostics", "File handling", "Local server", "Plugins"]
        );
        assert.equal(doc.getElementById("settings-plugin-nav-section").hidden, true);
        assert.equal(doc.getElementById("settings-plugin-nav-list").childNodes.length, 0);

        doc.getElementById("settings-tab-diagnostics").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(doc.getElementById("settings-pane-diagnostics").hidden, false);
        assert.equal(doc.getElementById("settings-open-logs-button").hidden, true);

        const enableCheckbox = doc.getElementById("settings-logging-enabled");
        enableCheckbox.checked = true;
        enableCheckbox.dispatchEvent({ type: "change" });
        await flushMicrotasks();

        // Bottom ribbon icon must appear immediately above the vault switcher.
        assert.equal(ribbonBottomActions.hidden, false);
        const logRibbonButton = doc.getElementById("ribbon-log-button");
        assert.ok(logRibbonButton, "log ribbon icon must appear when logging is enabled");
        assert.equal(logRibbonButton.parentNode, ribbonBottomActions);
        assert.equal(doc.getElementById("settings-open-logs-button").hidden, false);

        // Clicking the bottom ribbon icon opens the Diagnostic logs viewport and disables unused side panels.
        const appShell = doc.getElementById("app-shell");
        assert.equal(appShell.classList.contains("left-panel-collapsed"), false);
        assert.equal(appShell.classList.contains("right-panel-collapsed"), false);
        assert.ok(doc.getElementById("left-panel-body").textContent.includes("Workspace files sidebar"));
        assert.ok(doc.getElementById("right-panel-body").textContent.includes("Workspace outline sidebar"));

        logRibbonButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        assert.ok(doc.getElementById("app-log-viewer"), "app-log viewport must mount");
        assert.equal(doc.getElementById("ribbon-log-button").getAttribute("aria-pressed"), "true");
        assert.equal(appShell.classList.contains("left-panel-collapsed"), true);
        assert.equal(appShell.classList.contains("right-panel-collapsed"), true);
        assert.equal(doc.getElementById("left-panel-toggle-button").disabled, true);
        assert.equal(doc.getElementById("right-panel-toggle-button").disabled, true);
        assert.equal(doc.getElementById("left-panel-body").textContent.includes("Workspace files sidebar"), false);
        assert.equal(doc.getElementById("right-panel-body").textContent.includes("Workspace outline sidebar"), false);
        const consoleNode = doc.getElementById("log-viewer-console");
        assert.ok(consoleNode.textContent.includes("[CORE] core.boot"));
        assert.ok(consoleNode.textContent.includes("[PLUGIN:ext-sync] sync.retry"));
        assert.ok(consoleNode.textContent.includes("[PLUGIN:pdf] pdf.corrupt"));
        assert.ok(
            doc.getElementById("log-viewer-stats").textContent.includes("Entries: 4 · Warnings: 1 · Errors: 1")
        );

        // Filter to minimum level warn -> hides debug/info and retains warn/error.
        const levelSelect = doc.getElementById("log-viewer-level-select");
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

        // Copy filtered writes only the filtered lines to clipboard.
        doc.getElementById("log-viewer-copy-filtered-button").dispatchEvent({ type: "click" });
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

        // Disabling logging in Settings removes the bottom ribbon icon and returns to default workspace with panels restored.
        enableCheckbox.checked = false;
        enableCheckbox.dispatchEvent({ type: "change" });
        await flushMicrotasks();
        assert.equal(doc.getElementById("ribbon-log-button"), null);
        assert.equal(ribbonBottomActions.hidden, true);
        assert.equal(doc.getElementById("app-log-viewer"), null);
        assert.ok(doc.getElementById("viewport-host").textContent.includes("Primary workspace stage"));
        assert.equal(appShell.classList.contains("left-panel-collapsed"), false);
        assert.equal(appShell.classList.contains("right-panel-collapsed"), false);
        assert.equal(doc.getElementById("left-panel-toggle-button").disabled, false);
        assert.equal(doc.getElementById("right-panel-toggle-button").disabled, false);
        assert.ok(doc.getElementById("left-panel-body").textContent.includes("Workspace files sidebar"));
        assert.ok(doc.getElementById("right-panel-body").textContent.includes("Workspace outline sidebar"));
    } finally {
        app.dispose();
    }
});

test("without app-log plugin Settings shows no Diagnostics or logging options while core config.nom retains logging section", async () => {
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

        const coreConfig = await transport.getConfig();
        assert.equal(typeof coreConfig.modules.logging.enabled, "boolean");
        assert.equal(coreConfig.modules.logging.level, "info");
    } finally {
        app.dispose();
    }
});

test("shell host restricts ribbon_bottom strictly to verified Core plugins declaring ribbon_bottom and exposes plugin-attributed context.log to all UI plugins", async () => {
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
                { icon: "plug", id: "fake-bottom", order: 10, region: "ribbon_bottom", title: "Fake bottom" },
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
            uiSlots: [{ icon: "workspace", id: "top-only", order: 10, region: "ribbon", title: "Top only" }],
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
        assert.equal(doc.getElementById("ribbon-bottom-actions").childNodes.length, 0);
        assert.equal(doc.getElementById("ribbon-bottom-actions").hidden, true);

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
            id: "app-log",
            name: "Diagnostic logs",
            origin: "core",
            permissions: ["config:read", "config:write", "log:read", "log:manage"],
            required: false,
            riskLevel: "medium",
            status: "active",
            ui: { entry: "ui/app-log.js", styles: "ui/app-log.css", tagName: null },
            uiSlots: [
                { icon: "logs", id: "log-ribbon", order: 10, region: "ribbon_bottom", title: "Diagnostic logs" },
                { default: false, id: "log-viewer", order: 90, region: "viewport", tabs: false, title: "Diagnostic logs" },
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

        const logRibbonButton = doc.getElementById("ribbon-log-button");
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

function createDirectPluginTestHarness(overrides = {}) {
    const doc = createMockDocumentFromIndexHtml();
    const listeners = new Map();
    const statusHistory = [];
    const emittedEvents = [];
    const activeIntervals = new Map();
    const activeTimeouts = new Map();
    let nextTimerId = 1;
    let ribbonRegisterCount = 0;
    let ribbonActiveCount = 0;
    let settingsSpec = null;
    let viewportSpec = null;
    let stateProvider = null;
    let activeViewportId = "default-workspace";

    const shell = {
        activateDefaultViewport() {
            activeViewportId = "default-workspace";
            return true;
        },
        activateViewport(id) {
            activeViewportId = id;
            return true;
        },
        closeSettings() {},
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
        getActiveViewportId: () => activeViewportId,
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
        registerRibbonAction() {
            ribbonRegisterCount += 1;
            ribbonActiveCount += 1;
            let disposed = false;
            return () => {
                if (!disposed) {
                    disposed = true;
                    ribbonActiveCount -= 1;
                }
            };
        },
        registerSettingsSection(spec) {
            settingsSpec = spec;
            return () => {
                if (settingsSpec === spec) {
                    settingsSpec = null;
                }
            };
        },
        registerViewport(spec) {
            viewportSpec = spec;
            return () => {
                if (viewportSpec === spec) {
                    viewportSpec = null;
                }
            };
        },
        setStatus(message, tone) {
            statusHistory.push({ message, tone });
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
    const context = {
        config: {
            get: overrides.configGet ?? (async () => ({ enabled: true, include_plugins: true, level: "info" })),
            setOption:
                overrides.configSetOption ??
                (async (_key, value) => ({ enabled: Boolean(value), include_plugins: true, level: "info" })),
        },
        documentObject: doc,
        globalObject,
        plugin: { id: "app-log" },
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
        getRibbonActiveCount: () => ribbonActiveCount,
        getRibbonRegisterCount: () => ribbonRegisterCount,
        getSettingsSpec: () => settingsSpec,
        getStateProvider: () => stateProvider,
        getViewportSpec: () => viewportSpec,
        listeners,
        shell,
        statusHistory,
    };
}

test("virtualized auto-follow renders tail slice and preserves autoFollow under real scrollTop clamping", () => {
    const doc = createMockDocumentFromIndexHtml();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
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
        shell: { createIcon: () => doc.createElement("span"), setStatus() {} },
    });

    const unmount = viewer.mount(container);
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
    assert.equal(preHarness.getRibbonRegisterCount(), 0);
    assert.equal(preHarness.getViewportSpec(), null);

    // 2. Abort while activate() is awaiting config.get -> must NEVER register orphaned ribbon or polling timer.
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
        activateHarness.getRibbonRegisterCount(),
        0,
        "disposed activate() must never register an orphaned ribbon action after config.get resolves"
    );
    assert.equal(activateHarness.activeIntervals.size, 0, "disposed activate() must never start polling");
    assert.equal(activateHarness.getViewportSpec(), null, "abort must dispose viewport registration");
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
    assert.equal(raceHarness.getRibbonActiveCount(), 1);

    const viewportContainer = raceHarness.doc.createElement("div");
    raceHarness.doc.body.appendChild(viewportContainer);
    raceHarness.getViewportSpec().mount({ container: viewportContainer });
    await flushMicrotasks();
    assert.equal(raceHarness.activeIntervals.size, 1, "mounted viewport without event stream starts 2s poll");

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

    const ribbonCountBeforeAbort = raceHarness.getRibbonRegisterCount();
    const statusCountBeforeAbort = raceHarness.statusHistory.length;
    const emittedCountBeforeAbort = raceHarness.emittedEvents.length;

    // Abort plugin signal -> clears polling timer, ribbon, slots, and unmounts views.
    raceHarness.abortController.abort();
    assert.equal(raceHarness.activeIntervals.size, 0, "abort must stop active polling interval");
    assert.equal(raceHarness.getRibbonActiveCount(), 0, "abort must unmount active ribbon action");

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
        raceHarness.getRibbonRegisterCount(),
        ribbonCountBeforeAbort,
        "post-abort awaits must never re-register ribbon action"
    );
    assert.equal(raceHarness.getRibbonActiveCount(), 0);
    assert.equal(raceHarness.activeIntervals.size, 0, "post-abort awaits must never restart polling interval");
    assert.equal(
        raceHarness.statusHistory.length,
        statusCountBeforeAbort,
        "post-abort awaits must never emit stale shell status notifications"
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
        harness.getViewportSpec().mount({ container });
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
