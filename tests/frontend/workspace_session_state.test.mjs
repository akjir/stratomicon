// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * End-to-end tests for opt-out per-vault workspace and plugin session state persistence:
 * - Full restart round-trip across Shell, `app-base` (multi-tab split, ratio, modes, history,
 *   scroll, collapsed folders, filters), and `app-log` (filters + `canRestore` guard).
 * - Multi-vault independence, per-vault `app.restore_workspace_state` toggle deleting active vault
 *   state without affecting sibling vaults or last-vault startup reopening, and manual reset.
 * - Path-independent `.nom` tab survival on external move/rename, deleted target pruning, split
 *   collapse, and zero-surviving-tabs fallback to default.
 * - Missing/disabled/external-blocked active viewport fallback without erasing inactive plugin state.
 * - Fault isolation when a plugin's `restore()` throws/returns `false` or `capture()` throws.
 * - Compact/Android viewport desktop width preservation and bare skeleton mode non-destruction.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { mountApp as mountShellApp } from "../../frontend/app.js";
import { createShellSessionStateController } from "../../frontend/shell_session_state.js";
import * as appBasePluginModule from "../../plugins/core/app-base/ui/app-base.js";
import {
    createTabWorkspace,
    navigateTabHistory,
    openEntityInWorkspace,
    openVaultFileInWorkspace,
} from "../../plugins/core/app-base/ui/workspace_model.js";
import { reconcileAppBaseWorkspaceState } from "../../plugins/core/app-base/ui/workspace_session_state.js";
import * as appLogPluginModule from "../../plugins/core/app-log/ui/app-log.js";
import { createLogViewerController } from "../../plugins/core/app-log/ui/log_viewer.js";
import {
    CORE_DESIGN_ENTITY_ID,
    TASK_TEMPLATE_ENTITY_ID,
    WELCOME_ENTITY_ID,
    createAppBasePluginDescriptor,
    createFakeTransport,
} from "./helpers/app_base_harness.mjs";
import {
    MockElement,
    createMockDocumentFromIndexHtml,
    flushMicrotasks,
} from "./helpers/mock_dom.mjs";
import { createEmptyVaultStats, createSkeletonTransport } from "./helpers/shell_harness.mjs";

function createAppLogDescriptor() {
    return {
        active: true,
        description: "Core diagnostic log viewer.",
        enabled: true,
        fileHandlers: [],
        id: "app-log",
        name: "Diagnostics",
        origin: "core",
        permissions: ["config:read", "config:write", "log:manage", "log:read"],
        required: true,
        riskCategory: "inspectable_script",
        riskLabel: "Medium",
        riskLevel: "medium",
        status: "active",
        ui: {
            entry: "ui/app-log.js",
            styles: "ui/app-log.css",
            tagName: null,
        },
        uiSlots: [
            { id: "app-log:logs", order: 10, region: "ribbon_bottom", title: "Diagnostic logs" },
            { id: "app-log:log-viewer", order: 90, region: "viewport", title: "Diagnostic logs" },
            { id: "diagnostics", order: 10, region: "settings", title: "Diagnostics" },
        ],
        version: "0.1.0",
        wasmMode: "none",
    };
}

function createDesktopGlobal(width = 1400) {
    return {
        HTMLElement: MockElement,
        addEventListener() {},
        innerHeight: 900,
        innerWidth: width,
        removeEventListener() {},
        setInterval() {
            return 1;
        },
        clearInterval() {},
    };
}

function createMultiVaultWorkspaceTransport(options = {}) {
    const loggingEnabled = Boolean(options.loggingEnabled);
    const vaults = new Map([
        [
            "/tmp/vault-a",
            {
                base: createFakeTransport({ includeRawTextFile: true }),
                id: "vAuLtA0001",
                name: "Vault A",
                path: "/tmp/vault-a",
                restoreEnabled: true,
                state: { plugins: {}, shell: null },
            },
        ],
        [
            "/tmp/vault-b",
            {
                base: createFakeTransport({ includeRawTextFile: true }),
                id: "vAuLtB0002",
                name: "Vault B",
                path: "/tmp/vault-b",
                restoreEnabled: true,
                state: { plugins: {}, shell: null },
            },
        ],
    ]);
    let activeVaultPath = options.initialVaultPath ?? "/tmp/vault-a";
    let vaultEpoch = 1;
    let extraPlugins = options.extraPlugins ? [...options.extraPlugins] : [];
    const loggedEvents = [];
    const configWrites = [];
    const appDeviceConfig = {
        left_panel_open: true,
        right_panel_open: true,
        window_frame: "custom",
    };
    const loggingConfig = {
        enabled: loggingEnabled,
        include_plugins: true,
        level: "debug",
    };

    const activeVault = () => vaults.get(activeVaultPath);

    const transport = {
        configWrites,
        loggedEvents,
        vaults,
        kind: "tauri",
        setExtraPlugins(nextPlugins) {
            extraPlugins = [...nextPlugins];
        },
        setLoggingEnabled(nextEnabled) {
            loggingConfig.enabled = Boolean(nextEnabled);
        },
        async clearWorkspaceState() {
            activeVault().state = { plugins: {}, shell: null };
            return { saved: true };
        },
        async getActiveSchema() {
            return activeVault().base.getActiveSchema();
        },
        async getConfig() {
            const vault = activeVault();
            const baseConfig = await vault.base.getConfig();
            return {
                ...baseConfig,
                modules: {
                    ...baseConfig.modules,
                    app: {
                        ...appDeviceConfig,
                        restore_workspace_state: vault.restoreEnabled,
                    },
                    global: { theme: "dark" },
                    logging: { ...loggingConfig },
                },
            };
        },
        async getEntity(entityId) {
            return activeVault().base.getEntity(entityId);
        },
        async getPlatformCapabilities() {
            return activeVault().base.getPlatformCapabilities();
        },
        async getRuntimeStatus() {
            return {
                applicationName: "Stratomicon",
                coreVersion: "0.1.0",
                eventSeq: 0,
                health: "ready",
                mode: "local_vault",
                vaultEpoch,
                vaultPath: activeVaultPath,
                vaultState: "open",
            };
        },
        async getServerStatus() {
            return {
                autoStart: false,
                bindAddress: "127.0.0.1:3847",
                listenAddress: null,
                mcpEnabled: true,
                mcpUrl: null,
                mode: "embedded",
                state: "stopped",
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
        async getWorkspaceState() {
            const vault = activeVault();
            if (!vault.restoreEnabled) {
                return {
                    enabled: false,
                    plugins: {},
                    shell: null,
                    vaultEpoch,
                    vaultId: vault.id,
                };
            }
            return {
                enabled: true,
                plugins: JSON.parse(JSON.stringify(vault.state.plugins)),
                shell: vault.state.shell ? JSON.parse(JSON.stringify(vault.state.shell)) : null,
                vaultEpoch,
                vaultId: vault.id,
            };
        },
        async listEntities(filter) {
            return activeVault().base.listEntities(filter);
        },
        async listFileHandlers() {
            return [];
        },
        async listFolders() {
            return activeVault().base.listFolders();
        },
        async listPlugins() {
            if (options.disableCorePlugins) {
                return [...extraPlugins];
            }
            return [createAppBasePluginDescriptor(), createAppLogDescriptor(), ...extraPlugins];
        },
        async listVaultFiles() {
            return activeVault().base.listVaultFiles();
        },
        async listVaults() {
            return {
                activeVaultId: activeVault().id,
                activeVaultPath,
                vaults: [...vaults.values()].map((entry) => ({
                    id: entry.id,
                    name: entry.name,
                    parentPath: "/tmp",
                    path: entry.path,
                })),
            };
        },
        async logEvent(level, subsystem, event, fields = {}, message = null) {
            loggedEvents.push({ event, fields, level, message, subsystem });
            return { recorded: true };
        },
        async openVault(rawPath) {
            const targetPath = rawPath && vaults.has(rawPath) ? rawPath : activeVaultPath;
            activeVaultPath = targetPath;
            vaultEpoch += 1;
            const opened = await activeVault().base.openVault(targetPath);
            return { ...opened, vaultPath: targetPath };
        },
        async openVaultFile(relativePath) {
            return activeVault().base.openVaultFile(relativePath);
        },
        async pluginClearWorkspaceState(pluginId, expectedVaultEpoch = null) {
            if (expectedVaultEpoch !== null && expectedVaultEpoch !== vaultEpoch) {
                const error = new Error("Stale vault epoch");
                error.code = "stale_vault_epoch";
                throw error;
            }
            delete activeVault().state.plugins[pluginId];
            return { saved: true };
        },
        async pluginGetConfig(pluginId, scope, key = null) {
            if (scope?.kind === "module" && scope.name === "logging") {
                return key ? (loggingConfig[key] ?? null) : { ...loggingConfig };
            }
            return activeVault().base.pluginGetConfig(pluginId, scope, key);
        },
        async pluginGetLogs() {
            return {
                activeFileName: "stratomicon.log",
                activeFilePath: null,
                enabled: loggingConfig.enabled,
                errorCount: 0,
                headerSummary: "Logs ready",
                includePlugins: true,
                lines: [],
                metadata: {
                    appVersion: "0.1.0",
                    includePlugins: true,
                    minimumLevel: "debug",
                    platform: "linux",
                    sessionStartUtc: "2026-12-21T00:00:00Z",
                    vaultId: activeVault().id,
                },
                minimumLevel: "debug",
                pluginSources: ["app-base", "app-log"],
                revision: 1,
                totalEntries: 0,
                warningCount: 0,
            };
        },
        async pluginGetWorkspaceState(pluginId) {
            const vault = activeVault();
            if (!vault.restoreEnabled) {
                return null;
            }
            const entry = vault.state.plugins[pluginId] ?? null;
            return entry ? JSON.parse(JSON.stringify(entry)) : null;
        },
        async pluginLogEvent(pluginId, level, event, fields = {}, message = null) {
            loggedEvents.push({ event, fields, level, message, pluginId, subsystem: "plugin" });
            return { recorded: true };
        },
        async pluginSaveWorkspaceState(pluginId, version, data, expectedVaultEpoch = null) {
            if (expectedVaultEpoch !== null && expectedVaultEpoch !== vaultEpoch) {
                const error = new Error("Stale vault epoch");
                error.code = "stale_vault_epoch";
                throw error;
            }
            const vault = activeVault();
            if (!vault.restoreEnabled) {
                return { saved: false };
            }
            vault.state.plugins[pluginId] = {
                data: JSON.parse(JSON.stringify(data)),
                updatedUtc: "2026-12-21T00:00:00Z",
                version,
            };
            return { saved: true };
        },
        resolvePluginAssetUrl(pluginId, assetPath) {
            return `mock-plugin://${pluginId}/${assetPath}`;
        },
        async saveShellWorkspaceState(version, data, expectedVaultEpoch = null) {
            if (expectedVaultEpoch !== null && expectedVaultEpoch !== vaultEpoch) {
                const error = new Error("Stale vault epoch");
                error.code = "stale_vault_epoch";
                throw error;
            }
            const vault = activeVault();
            if (!vault.restoreEnabled) {
                return { saved: false };
            }
            vault.state.shell = {
                data: JSON.parse(JSON.stringify(data)),
                updatedUtc: "2026-12-21T00:00:00Z",
                version,
            };
            return { saved: true };
        },
        async saveWorkspaceStateBatch(update) {
            const expectedEpoch = update?.expectedVaultEpoch ?? null;
            if (expectedEpoch !== null && expectedEpoch !== vaultEpoch) {
                const error = new Error("Stale vault epoch");
                error.code = "stale_vault_epoch";
                throw error;
            }
            const vault = activeVault();
            if (!vault.restoreEnabled) {
                return { saved: false };
            }
            if (update?.shell) {
                vault.state.shell = {
                    data: JSON.parse(JSON.stringify(update.shell.data)),
                    updatedUtc: "2026-12-21T00:00:00Z",
                    version: update.shell.version,
                };
            }
            if (update?.plugins) {
                for (const [pluginId, payload] of Object.entries(update.plugins)) {
                    if (payload === null) {
                        delete vault.state.plugins[pluginId];
                    } else {
                        vault.state.plugins[pluginId] = {
                            data: JSON.parse(JSON.stringify(payload.data)),
                            updatedUtc: "2026-12-21T00:00:00Z",
                            version: payload.version,
                        };
                    }
                }
            }
            return { saved: true };
        },
        async setConfigOption(scope, key, value) {
            configWrites.push({ key, scope, value });
            if (scope?.kind === "module" && scope.name === "app") {
                if (key === "restore_workspace_state") {
                    const vault = activeVault();
                    vault.restoreEnabled = Boolean(value);
                    if (!vault.restoreEnabled) {
                        vault.state = { plugins: {}, shell: null };
                    }
                } else {
                    appDeviceConfig[key] = value;
                }
            }
            return this.getConfig();
        },
    };
    return transport;
}

function mountFullSession(transport, extraModules = {}, mountOverrides = {}) {
    const doc = createMockDocumentFromIndexHtml();
    const globalObject = mountOverrides.globalObject ?? createDesktopGlobal(1400);
    globalObject.customElements = doc.customElements;
    const layoutGrid = doc.getElementById("layout-grid");
    layoutGrid.setBoundingRect({ height: 860, left: 0, top: 36, width: globalObject.innerWidth });
    doc.getElementById("ribbon").setBoundingRect({ height: 860, left: 0, top: 36, width: 42 });
    doc.getElementById("viewport-host").setBoundingRect({ height: 800, left: 300, top: 36, width: 800 });

    const app = mountShellApp({
        documentObject: doc,
        globalObject,
        importPluginModule: async (url) => {
            if (url.endsWith("/app-base/ui/app-base.js")) {
                return appBasePluginModule;
            }
            if (url.endsWith("/app-log/ui/app-log.js")) {
                return appLogPluginModule;
            }
            if (Object.hasOwn(extraModules, url)) {
                return extraModules[url];
            }
            return null;
        },
        sessionStateDebounceMs: 0,
        transport,
        ...mountOverrides,
    });
    return { app, doc };
}

test("workspace session state restores multi-tab split, ratio, modes, history, scroll, filters, panel widths, and app-log filters across restart", async () => {
    const transport = createMultiVaultWorkspaceTransport({ loggingEnabled: true });

    // Session 1: arrange rich workspace state across Shell, app-base, and app-log.
    const sessionOne = mountFullSession(transport);
    try {
        await sessionOne.app.ready;
        await flushMicrotasks();

        const doc = sessionOne.doc;

        // Open Core architecture in a second tab and navigate history from Welcome -> Task template.
        const designTreeItem = doc.querySelector(`[data-entity-id="${CORE_DESIGN_ENTITY_ID}"]`);
        assert.ok(designTreeItem, "Core architecture tree item must render");
        designTreeItem.dispatchEvent({ ctrlKey: true, type: "click" });
        await flushMicrotasks();

        // Switch left active tab to Edit + Raw mode and collapse projects folder.
        doc.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        doc.getElementById("mode-raw-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const projectsFolderToggle = doc.querySelector('[data-folder-path="projects"]');
        assert.ok(projectsFolderToggle);
        projectsFolderToggle.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        // Split the workspace vertically, adjust split divider ratio, and open Task template in right pane.
        doc.getElementById("split-viewport-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const splitHandle = doc.getElementById("viewport-split-resize-handle");
        splitHandle.dispatchEvent({ key: "ArrowRight", shiftKey: true, type: "keydown" });
        await flushMicrotasks();

        const templateItem = doc.querySelector(`[data-entity-id="${TASK_TEMPLATE_ENTITY_ID}"]`);
        assert.ok(templateItem);
        templateItem.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        // Set scroll offset in right pane and switch right panel view to Blocks outline + filter text.
        const rightScroll = doc.getElementById("right-workspace-scroll");
        rightScroll.scrollTop = 240;
        doc.getElementById("right-tab-outline").dispatchEvent({ type: "click" });
        const outlineFilter = doc.getElementById("right-pane-outline").querySelector("input");
        outlineFilter.value = "checklist";
        outlineFilter.dispatchEvent({ type: "input" });

        // Adjust desktop side-panel widths via keyboard resize.
        const leftResizeHandle = doc.getElementById("left-panel-resize-handle");
        leftResizeHandle.dispatchEvent({ key: "ArrowRight", shiftKey: true, type: "keydown" });
        await flushMicrotasks();

        // Switch to Diagnostic logs viewport, customize filters, then switch back to Workspace.
        doc.getElementById("ribbon-log-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const logLevelSelect = doc.getElementById("log-viewer-level-select");
        logLevelSelect.value = "warn";
        logLevelSelect.dispatchEvent({ type: "change" });
        const logSearch = doc.getElementById("log-viewer-search-input");
        logSearch.value = "sync";
        logSearch.dispatchEvent({ type: "input" });
        doc.getElementById("ribbon-workspace-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
    } finally {
        sessionOne.app.dispose();
        await flushMicrotasks();
    }

    const savedVaultA = transport.vaults.get("/tmp/vault-a").state;
    assert.ok(savedVaultA.shell, "Shell state must be persisted on dispose");
    assert.ok(savedVaultA.plugins["app-base"], "app-base state must be persisted");
    assert.ok(savedVaultA.plugins["app-log"], "app-log state must be persisted");
    assert.equal(savedVaultA.plugins["app-base"].data.split, true);
    assert.equal(savedVaultA.plugins["app-base"].data.splitRatio, 0.6);

    // Session 2: remount completely fresh App Shell and verify full restoration.
    const sessionTwo = mountFullSession(transport);
    try {
        await sessionTwo.app.ready;
        await flushMicrotasks();
        const doc = sessionTwo.doc;

        assert.equal(
            doc.getElementById("app-shell").style.getPropertyValue("--left-panel-width"),
            "308px",
            "desktop left panel width must restore"
        );
        assert.equal(
            doc.getElementById("app-shell").classList.contains("viewport-split"),
            true,
            "vertical viewport split must restore"
        );
        assert.equal(
            doc.getElementById("app-shell").style.getPropertyValue("--viewport-split-ratio"),
            "0.6",
            "split ratio must restore"
        );
        assert.equal(
            doc.getElementById("tab-strip").querySelectorAll(".workspace-tab").length,
            2,
            "left pane must restore both open tabs"
        );
        assert.equal(
            doc.getElementById("tab-strip-right").querySelectorAll(".workspace-tab").length,
            1,
            "right pane must restore its open tab"
        );
        assert.equal(
            doc.getElementById("viewport-pane-right").getAttribute("data-focused"),
            "true",
            "focused split pane must restore"
        );
        assert.equal(
            doc.getElementById("mode-raw-button").getAttribute("aria-pressed"),
            "true",
            "left tab Raw mode must restore"
        );
        assert.equal(
            doc.getElementById("mode-toggle-button").textContent,
            "Display",
            "left tab Edit mode must restore"
        );
        assert.equal(
            doc.getElementById("right-workspace-scroll").scrollTop,
            240,
            "right pane scrollTop must restore"
        );
        assert.equal(
            doc.getElementById("right-tab-outline").getAttribute("aria-selected"),
            "true",
            "active right panel view must restore"
        );
        assert.equal(
            doc.getElementById("right-pane-outline").querySelector("input").value,
            "checklist",
            "right panel outline filter must restore"
        );

        // Open app-log viewport and confirm its filter state restored independently.
        doc.getElementById("ribbon-log-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(doc.getElementById("log-viewer-level-select").value, "warn");
        assert.equal(doc.getElementById("log-viewer-search-input").value, "sync");
    } finally {
        sessionTwo.app.dispose();
    }
});

test("per-vault restore_workspace_state toggle deletes active vault state without affecting sibling vaults or startup reopening", async () => {
    const transport = createMultiVaultWorkspaceTransport();
    const session = mountFullSession(transport);
    try {
        await session.app.ready;
        await flushMicrotasks();
        const doc = session.doc;

        // Customize Vault A: open Core architecture in a second tab and resize left panel.
        doc.querySelector(`[data-entity-id="${CORE_DESIGN_ENTITY_ID}"]`).dispatchEvent({
            ctrlKey: true,
            type: "click",
        });
        await flushMicrotasks();
        doc.getElementById("left-panel-resize-handle").dispatchEvent({
            key: "ArrowRight",
            shiftKey: true,
            type: "keydown",
        });
        await flushMicrotasks();

        // Switch to Vault B via quick switcher (must flush Vault A first).
        doc.getElementById("ribbon-vault-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const vaultBItem = [...doc.getElementById("vault-switcher-popover").querySelectorAll("button")].find(
            (btn) => btn.textContent.includes("Vault B")
        );
        assert.ok(vaultBItem, "Vault B must appear in quick switcher");
        vaultBItem.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        // Vault A saved state must exist; Vault B starts fresh with default width and 1 tab.
        assert.ok(transport.vaults.get("/tmp/vault-a").state.plugins["app-base"]);
        assert.equal(
            doc.getElementById("app-shell").style.getPropertyValue("--left-panel-width"),
            "260px",
            "Vault B must not inherit Vault A panel widths"
        );

        // Customize Vault B: open Task template in new tab and resize right panel.
        doc.querySelector(`[data-entity-id="${TASK_TEMPLATE_ENTITY_ID}"]`).dispatchEvent({
            ctrlKey: true,
            type: "click",
        });
        await flushMicrotasks();
        doc.getElementById("right-panel-resize-handle").dispatchEvent({
            key: "ArrowLeft",
            shiftKey: true,
            type: "keydown",
        });
        await flushMicrotasks();

        // Switch back to Vault A -> restores Vault A's 2 tabs and 308px width.
        doc.getElementById("ribbon-vault-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const vaultAItem = [...doc.getElementById("vault-switcher-popover").querySelectorAll("button")].find(
            (btn) => btn.textContent.includes("Vault A")
        );
        vaultAItem.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(doc.getElementById("tab-strip").querySelectorAll(".workspace-tab").length, 2);
        assert.equal(
            doc.getElementById("app-shell").style.getPropertyValue("--left-panel-width"),
            "308px"
        );

        // Disable Restore workspace state for Vault A in Settings -> Appearance.
        const toggle = doc.getElementById("settings-restore-workspace-state-checkbox");
        assert.equal(toggle.checked, true);
        toggle.checked = false;
        toggle.dispatchEvent({ type: "change" });
        await flushMicrotasks();

        assert.equal(transport.vaults.get("/tmp/vault-a").restoreEnabled, false);
        assert.equal(
            transport.vaults.get("/tmp/vault-a").state.shell,
            null,
            "disabling must delete Vault A saved state immediately"
        );
        assert.ok(
            transport.vaults.get("/tmp/vault-b").state.plugins["app-base"],
            "disabling Vault A must never affect Vault B saved state"
        );
    } finally {
        session.app.dispose();
        await flushMicrotasks();
    }

    // Reopening Stratomicon still opens last active vault (Vault A) with default fresh workspace.
    const restart = mountFullSession(transport);
    try {
        await restart.app.ready;
        await flushMicrotasks();
        const doc = restart.doc;
        assert.equal(
            doc.getElementById("settings-restore-workspace-state-checkbox").checked,
            false
        );
        assert.equal(
            doc.getElementById("tab-strip").querySelectorAll(".workspace-tab").length,
            1,
            "disabled vault must start with default single tab"
        );
        assert.equal(
            doc.getElementById("app-shell").style.getPropertyValue("--left-panel-width"),
            "260px"
        );

        // Re-enabling immediately captures and persists live Vault A state.
        const toggle = doc.getElementById("settings-restore-workspace-state-checkbox");
        toggle.checked = true;
        toggle.dispatchEvent({ type: "change" });
        await flushMicrotasks();
        assert.ok(
            transport.vaults.get("/tmp/vault-a").state.shell,
            "re-enabling must immediately capture and save current workspace state"
        );
        assert.ok(transport.vaults.get("/tmp/vault-a").state.plugins["app-base"]);
    } finally {
        restart.app.dispose();
    }
});

test("reconcileAppBaseWorkspaceState survives external .nom moves via stable ID, prunes deleted targets, collapses split, and falls back when empty", () => {
    const entityLookup = new Map([
        [
            CORE_DESIGN_ENTITY_ID,
            {
                id: CORE_DESIGN_ENTITY_ID,
                relativePath: "archive/Renamed Architecture.nom",
                titlePlain: "Renamed Architecture",
            },
        ],
    ]);
    const catalog = {
        entityLookup,
        vaultFiles: [
            {
                entityDirective: "document",
                entityId: CORE_DESIGN_ENTITY_ID,
                fileName: "Renamed Architecture.nom",
                isNom: true,
                relativePath: "archive/Renamed Architecture.nom",
                sizeBytes: 120,
            },
        ],
        vaultFolders: ["archive"],
    };

    const reconciled = reconcileAppBaseWorkspaceState(
        {
            collapsedFolders: ["archive", "deleted-folder"],
            explorer: { filterDirective: "document", searchQuery: "arch" },
            focusedPaneId: "right",
            panes: {
                left: {
                    activeTabIndex: 1,
                    tabs: [
                        { entityId: "dElEtEd001", kind: "entity", relativePath: "Gone.nom" },
                        {
                            editMode: true,
                            entityId: CORE_DESIGN_ENTITY_ID,
                            history: ["dElEtEd001", CORE_DESIGN_ENTITY_ID],
                            historyIndex: 1,
                            kind: "entity",
                            rawMode: false,
                            relativePath: "projects/Core architecture.nom",
                            scrollTop: 180,
                        },
                    ],
                },
                right: {
                    activeTabIndex: 0,
                    tabs: [{ kind: "vault_file", vaultFilePath: "scratch/deleted.txt" }],
                },
            },
            split: true,
            splitRatio: 0.72,
        },
        catalog
    );

    assert.ok(reconciled);
    assert.equal(reconciled.workspace.split, false, "emptied right pane must collapse split");
    assert.equal(reconciled.workspace.focusedPaneId, "left");
    assert.equal(reconciled.workspace.panes.left.tabs.length, 1);
    assert.equal(reconciled.workspace.panes.left.tabs[0].entityId, CORE_DESIGN_ENTITY_ID);
    assert.deepEqual(reconciled.workspace.panes.left.tabs[0].history, [CORE_DESIGN_ENTITY_ID]);
    assert.equal(reconciled.workspace.panes.left.tabs[0].historyIndex, 0);
    assert.deepEqual(reconciled.collapsedFolders, ["archive"]);

    // When all saved tabs point to deleted targets, reconciliation returns null to trigger resetToDefault.
    const emptyResult = reconcileAppBaseWorkspaceState(
        {
            panes: {
                left: {
                    activeTabIndex: 0,
                    tabs: [{ entityId: "mIsSiNg001", kind: "entity", relativePath: "Missing.nom" }],
                },
                right: { activeTabIndex: 0, tabs: [] },
            },
            split: false,
        },
        catalog
    );
    assert.equal(emptyResult, null);
});

test("missing/disabled active viewport plugin and canRestore=false fall back cleanly without erasing inactive plugin state", async () => {
    const extPluginDescriptor = {
        active: true,
        enabled: true,
        id: "ext-board",
        name: "Board",
        origin: "external",
        permissions: [],
        required: false,
        riskLevel: "medium",
        status: "active",
        ui: { entry: "ui/board.js", styles: null, tagName: null },
        uiSlots: [{ id: "ext-board:view", order: 30, region: "viewport", title: "Board" }],
        wasmMode: "none",
    };

    const restoredSnapshots = [];
    let activateBoardFromUser = null;
    const extBoardModule = {
        activate(context) {
            let boardColumn = "todo";
            const disposeViewport = context.shell.registerViewport({
                id: "ext-board:view",
                mount({ container }) {
                    const div = container.ownerDocument.createElement("div");
                    div.id = "ext-board-surface";
                    div.textContent = `Board: ${boardColumn}`;
                    container.replaceChildren(div);
                },
                title: "Board",
            });
            const disposeState = context.state.registerProvider({
                capture: () => ({ column: boardColumn }),
                resetToDefault() {
                    boardColumn = "todo";
                },
                restore(saved) {
                    boardColumn = String(saved.data.column ?? "todo");
                    restoredSnapshots.push(boardColumn);
                    return true;
                },
                version: 1,
            });
            activateBoardFromUser = () => {
                boardColumn = "done";
                context.state.markDirty();
                context.shell.activateViewport("ext-board:view");
            };
            return {
                dispose() {
                    disposeState();
                    disposeViewport();
                },
            };
        },
    };

    const transport = createMultiVaultWorkspaceTransport({
        extraPlugins: [extPluginDescriptor],
        loggingEnabled: false,
    });

    // Session 1: user activates ext-board viewport and persists its state slice.
    const sessionOne = mountFullSession(transport, {
        "mock-plugin://ext-board/ui/board.js": extBoardModule,
    });
    try {
        await sessionOne.app.ready;
        await flushMicrotasks();
        activateBoardFromUser();
        await flushMicrotasks();
        assert.ok(sessionOne.doc.getElementById("ext-board-surface"));
    } finally {
        sessionOne.app.dispose();
        await flushMicrotasks();
    }

    assert.equal(
        transport.vaults.get("/tmp/vault-a").state.shell.data.activeViewportId,
        "ext-board:view"
    );
    assert.deepEqual(
        transport.vaults.get("/tmp/vault-a").state.plugins["ext-board"].data,
        { column: "done" }
    );

    // Session 2: ext-board is uninstalled/removed; Shell must fall back to app-base without deleting ext-board state.
    transport.setExtraPlugins([]);
    transport.loggedEvents.length = 0;
    const sessionTwo = mountFullSession(transport);
    try {
        await sessionTwo.app.ready;
        await flushMicrotasks();
        assert.ok(
            sessionTwo.doc.getElementById("workspace-scroll"),
            "Shell must fall back cleanly to default app-base viewport"
        );
        assert.ok(
            transport.loggedEvents.some(
                (entry) =>
                    entry.level === "warn" &&
                    entry.event === "shell.session_state.viewport_fallback"
            ),
            "viewport fallback must log warning"
        );
        // Trigger a new app-base save and ensure ext-board's persisted slice remains intact on disk.
        sessionTwo.doc.querySelector(`[data-entity-id="${CORE_DESIGN_ENTITY_ID}"]`).dispatchEvent({
            ctrlKey: true,
            type: "click",
        });
        await flushMicrotasks();
    } finally {
        sessionTwo.app.dispose();
        await flushMicrotasks();
    }

    assert.deepEqual(
        transport.vaults.get("/tmp/vault-a").state.plugins["ext-board"].data,
        { column: "done" },
        "non-destructive batch saves must never erase inactive plugin state"
    );

    // Also verify app-log canRestore() === false falls back to default viewport when logging is disabled.
    transport.vaults.get("/tmp/vault-a").state.shell = {
        data: {
            activeSideViews: {},
            activeViewportId: "app-log:log-viewer",
            activeViewportPluginId: "app-log",
            panelWidths: { left: 260, right: 264 },
        },
        updatedUtc: "2026-12-21T00:00:00Z",
        version: 1,
    };
    const sessionThree = mountFullSession(transport);
    try {
        await sessionThree.app.ready;
        await flushMicrotasks();
        assert.equal(sessionThree.doc.getElementById("app-log-viewer"), null);
        assert.ok(sessionThree.doc.getElementById("workspace-scroll"));
    } finally {
        sessionThree.app.dispose();
    }
});

test("plugin restore/capture errors isolate cleanly to resetToDefault and clear broken entries without affecting sibling plugins", async () => {
    const events = [];
    const makePluginDescriptor = (id) => ({
        active: true,
        enabled: true,
        id,
        name: id,
        origin: "external",
        permissions: [],
        required: false,
        riskLevel: "medium",
        status: "active",
        ui: { entry: "ui/entry.js", styles: null, tagName: null },
        uiSlots: [{ id: `${id}:status`, order: 10, region: "status_bar", title: id }],
        wasmMode: "none",
    });

    const transport = createMultiVaultWorkspaceTransport({
        extraPlugins: [
            makePluginDescriptor("ext-throws"),
            makePluginDescriptor("ext-rejects"),
            makePluginDescriptor("ext-healthy"),
        ],
    });
    transport.vaults.get("/tmp/vault-a").state.plugins = {
        "ext-healthy": { data: { badge: "restored-ok" }, updatedUtc: null, version: 1 },
        "ext-rejects": { data: { corrupt: true }, updatedUtc: null, version: 1 },
        "ext-throws": { data: { broken: true }, updatedUtc: null, version: 1 },
    };

    let healthyState = "default";
    const extraModules = {
        "mock-plugin://ext-throws/ui/entry.js": {
            activate(context) {
                const dispose = context.state.registerProvider({
                    capture() {
                        throw new Error("Capture explosion");
                    },
                    resetToDefault() {
                        events.push("ext-throws:reset");
                    },
                    restore() {
                        throw new Error("Restore explosion");
                    },
                    version: 1,
                });
                return { dispose };
            },
        },
        "mock-plugin://ext-rejects/ui/entry.js": {
            activate(context) {
                const dispose = context.state.registerProvider({
                    capture: () => ({ ok: true }),
                    resetToDefault() {
                        events.push("ext-rejects:reset");
                    },
                    restore() {
                        return false;
                    },
                    version: 1,
                });
                return { dispose };
            },
        },
        "mock-plugin://ext-healthy/ui/entry.js": {
            activate(context) {
                const dispose = context.state.registerProvider({
                    capture: () => ({ badge: healthyState }),
                    resetToDefault() {
                        events.push("ext-healthy:reset");
                    },
                    restore(saved) {
                        healthyState = String(saved.data.badge);
                        events.push(`ext-healthy:restored:${healthyState}`);
                        return true;
                    },
                    version: 1,
                });
                return { dispose };
            },
        },
    };

    const session = mountFullSession(transport, extraModules);
    try {
        await session.app.ready;
        await flushMicrotasks();

        assert.deepEqual(events, [
            "ext-healthy:restored:restored-ok",
            "ext-rejects:reset",
            "ext-throws:reset",
        ]);
        assert.equal(healthyState, "restored-ok");
        assert.equal(
            transport.vaults.get("/tmp/vault-a").state.plugins["ext-throws"],
            undefined,
            "throwing restore must clear broken entry"
        );
        assert.equal(
            transport.vaults.get("/tmp/vault-a").state.plugins["ext-rejects"],
            undefined,
            "returning false must clear broken entry"
        );
        assert.deepEqual(transport.vaults.get("/tmp/vault-a").state.plugins["ext-healthy"].data, {
            badge: "restored-ok",
        });
    } finally {
        session.app.dispose();
    }
});

test("compact Android viewport preserves desktop widths without overwriting and bare skeleton mode preserves saved plugin state", async () => {
    const transport = createSkeletonTransport();
    await transport.saveWorkspaceStateBatch({
        expectedVaultEpoch: null,
        plugins: { "app-base": { data: { split: true }, version: 1 } },
        shell: {
            data: {
                activeSideViews: {},
                activeViewportId: "nom-workspace",
                activeViewportPluginId: "app-base",
                panelWidths: { left: 344, right: 312 },
            },
            version: 1,
        },
    });
    transport.getWindowState = async () => ({
        available: false,
        decorated: true,
        frameMode: "native",
        maximized: false,
        platform: "android",
    });

    // Mount bare skeleton mode (0 plugins, e.g. STRATOMICON_DISABLE_APP_PLUGINS=1) on Android viewport.
    const doc = createMockDocumentFromIndexHtml();
    const app = mountShellApp({
        documentObject: doc,
        globalObject: {
            addEventListener() {},
            innerHeight: 844,
            innerWidth: 390,
            removeEventListener() {},
        },
        sessionStateDebounceMs: 0,
        transport,
    });
    try {
        await app.ready;
        await flushMicrotasks();
        assert.equal(
            doc.getElementById("app-shell").style.getPropertyValue("--left-panel-width"),
            "260px",
            "compact Android viewport must not apply desktop panel widths"
        );
    } finally {
        app.dispose();
        await flushMicrotasks();
    }

    const stored = transport.workspaceStateByVault.get("/tmp/demo-vault");
    assert.deepEqual(
        stored.shell.data.panelWidths,
        { left: 344, right: 312 },
        "compact viewport session must preserve desktop panel widths untouched"
    );
    assert.deepEqual(
        stored.plugins["app-base"].data,
        { split: true },
        "bare skeleton mode must never clobber saved plugin state"
    );
});

test("late app-base activation against an open vault restores saved tabs instead of wiping state", async () => {
    const transport = createMultiVaultWorkspaceTransport({ loggingEnabled: false });
    transport.vaults.get("/tmp/vault-a").state = {
        plugins: {
            "app-base": {
                data: {
                    collapsedFolders: [],
                    explorer: { filterDirective: "all", searchQuery: "" },
                    focusedPaneId: "left",
                    panes: {
                        left: {
                            activeTabIndex: 1,
                            tabs: [
                                {
                                    editMode: false,
                                    entityId: WELCOME_ENTITY_ID,
                                    history: [WELCOME_ENTITY_ID],
                                    historyIndex: 0,
                                    kind: "entity",
                                    rawMode: false,
                                    scrollTop: 0,
                                    vaultFilePath: null,
                                },
                                {
                                    editMode: false,
                                    entityId: CORE_DESIGN_ENTITY_ID,
                                    history: [CORE_DESIGN_ENTITY_ID],
                                    historyIndex: 0,
                                    kind: "entity",
                                    rawMode: false,
                                    scrollTop: 180,
                                    vaultFilePath: null,
                                },
                            ],
                        },
                        right: { activeTabIndex: 0, tabs: [] },
                    },
                    rightPanelFilters: { backlinks: "", outgoing: "", outline: "" },
                    split: false,
                    splitRatio: 0.5,
                },
                updatedUtc: "2026-12-21T00:00:00Z",
                version: 1,
            },
        },
        shell: {
            data: {
                activeSideViews: {},
                activeViewportId: "nom-workspace",
                activeViewportPluginId: "app-base",
                panelWidths: { left: 260, right: 280 },
            },
            updatedUtc: "2026-12-21T00:00:00Z",
            version: 1,
        },
    };

    // Simulate reload of app-base while vault-a is already open by bumping packageSha256 via core:plugins:changed.
    let appBaseSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    let eventHandler = null;
    const baseListPlugins = transport.listPlugins.bind(transport);
    transport.listPlugins = async () => {
        const list = await baseListPlugins();
        return list.map((plugin) =>
            plugin.id === "app-base" ? { ...plugin, packageSha256: appBaseSha } : plugin
        );
    };
    transport.subscribeEvents = (handler) => {
        eventHandler = handler;
        return () => {
            eventHandler = null;
        };
    };

    const session = mountFullSession(transport, {}, {
        importPluginModule: async (url) => {
            if (url.startsWith("mock-plugin://app-base/ui/app-base.js")) {
                return appBasePluginModule;
            }
            if (url.startsWith("mock-plugin://app-log/ui/app-log.js")) {
                return appLogPluginModule;
            }
            return null;
        },
    });
    try {
        await session.app.ready;
        await flushMicrotasks();

        // Trigger late reactivation of app-base while vault is already open (activatingVault === false).
        appBaseSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        assert.ok(eventHandler, "core event listener must be subscribed");
        eventHandler({
            event: { type: "plugins_changed" },
            seq: 10,
            source: "api",
            vaultEpoch: 1,
        });
        await flushMicrotasks();
        await new Promise((resolve) => setTimeout(resolve, 20));
        await flushMicrotasks();

        assert.ok(
            transport.vaults.get("/tmp/vault-a").state.plugins["app-base"],
            "late app-base activation must not delete its own saved state on disk"
        );
        const restoredTabs = session.doc
            .getElementById("tab-strip")
            .querySelectorAll(".workspace-tab");
        assert.equal(restoredTabs.length, 2, "both saved tabs must survive late reactivation");
    } finally {
        session.app.dispose();
    }
});

test("batch save failure isolates bad plugin so Shell and healthy sibling persist without poisoning cache", async () => {
    const savedShellEntries = [];
    const savedPluginEntries = new Map();
    const loggedWarnings = [];
    const state = {
        activeLeftViewsByPlugin: new Map(),
        activeRightViewsByPlugin: new Map(),
        activeVaultEpoch: 2,
        activeViewportId: "nom-workspace",
        loadedPlugins: new Map([
            ["app-base", {}],
            ["bad-ext", {}],
        ]),
        pluginDescriptors: new Map([
            ["app-base", { active: true, id: "app-base", origin: "core" }],
            ["bad-ext", { active: true, id: "bad-ext", origin: "external" }],
        ]),
        restoreWorkspaceState: true,
        transport: {
            async getWorkspaceState() {
                return {
                    enabled: true,
                    plugins: Object.create(null),
                    shell: null,
                    vaultEpoch: 2,
                    vaultId: "vAuLtA0001",
                };
            },
            async logEvent(level, subsystem, event, fields) {
                loggedWarnings.push({ event, fields, level, subsystem });
                return { recorded: true };
            },
            async pluginLogEvent(pluginId, level, event, fields) {
                loggedWarnings.push({ event, fields, level, pluginId });
                return { recorded: true };
            },
            async pluginSaveWorkspaceState(pluginId, version, data) {
                if (pluginId === "bad-ext") {
                    const error = new Error("Payload exceeds 64 KiB quota");
                    error.code = "workspace_state_too_large";
                    throw error;
                }
                savedPluginEntries.set(pluginId, { data, version });
                return { saved: true };
            },
            async saveShellWorkspaceState(version, data) {
                savedShellEntries.push({ data, version });
                return { saved: true };
            },
            async saveWorkspaceStateBatch() {
                const error = new Error("Batch rejected due to bad-ext");
                error.code = "workspace_state_too_large";
                throw error;
            },
        },
        vaultSnapshot: { vaultPath: "/tmp/vault-a" },
    };

    const controller = createShellSessionStateController({
        activateDefaultViewport: () => true,
        activateViewport: () => true,
        debounceMs: 0,
        emit() {},
        findViewport: () => ({ id: "nom-workspace", pluginId: "app-base" }),
        isCompactViewport: () => false,
        panelResizeController: {
            clampToContainer() {},
            getPanelWidth: (side) => (side === "left" ? 310 : 290),
            resetPanelWidths() {},
            setPanelWidth: (_side, width) => width,
        },
        settingsController: { setRestoreWorkspaceState() {} },
        state,
        syncActivePluginSurfaces() {},
    });

    await controller.prepareForOpenVault();
    await controller.restoreAllPendingPlugins();

    const baseApi = controller.createPluginStateApi(
        { id: "app-base", origin: "core" },
        new Set(),
        () => true
    );
    const badApi = controller.createPluginStateApi(
        { id: "bad-ext", origin: "external" },
        new Set(),
        () => true
    );
    baseApi.registerProvider({
        capture: () => ({ ok: "healthy" }),
        restore: () => true,
        version: 1,
    });
    badApi.registerProvider({
        capture: () => ({ huge: "oversized" }),
        restore: () => true,
        version: 1,
    });

    controller.markShellDirty();
    baseApi.markDirty();
    badApi.markDirty();
    const flushed = await controller.flush({ immediate: true });

    assert.equal(flushed, true, "healthy entries must persist despite bad-ext failure");
    assert.equal(savedShellEntries.length, 1, "Shell state must persist via isolated fallback");
    assert.deepEqual(savedPluginEntries.get("app-base")?.data, { ok: "healthy" });
    assert.equal(savedPluginEntries.has("bad-ext"), false);
    assert.deepEqual((await baseApi.load())?.data, { ok: "healthy" });
    assert.equal(
        await badApi.load(),
        null,
        "failed plugin payload must not pollute cachedSnapshot"
    );
    assert.ok(
        loggedWarnings.some(
            (entry) => entry.pluginId === "bad-ext" && entry.event === "plugin.session_state.save_failed"
        ),
        "bad-ext failure must record a plugin-attributed warning"
    );
    controller.dispose();
});

test("debounced flush and dispose preserve queued dirty mutations while an earlier flush is in flight", async () => {
    /** @type {Array<{ batch: any, resolve: (value: { saved: boolean }) => void }>} */
    const pendingWrites = [];
    const committedValues = [];
    let counter = 1;

    const state = {
        activeLeftViewsByPlugin: new Map(),
        activeRightViewsByPlugin: new Map(),
        activeVaultEpoch: 1,
        activeViewportId: "nom-workspace",
        loadedPlugins: new Map([["app-base", {}]]),
        pluginDescriptors: new Map([
            ["app-base", { active: true, id: "app-base", origin: "core" }],
        ]),
        restoreWorkspaceState: true,
        transport: {
            async getWorkspaceState() {
                return {
                    enabled: true,
                    plugins: Object.create(null),
                    shell: null,
                    vaultEpoch: 1,
                    vaultId: "vAuLtA0001",
                };
            },
            saveWorkspaceStateBatch(batch) {
                return new Promise((resolve) => {
                    pendingWrites.push({
                        batch,
                        resolve: (result) => {
                            committedValues.push(batch.plugins?.["app-base"]?.data?.counter ?? null);
                            resolve(result);
                        },
                    });
                });
            },
        },
        vaultSnapshot: { vaultPath: "/tmp/vault-a" },
    };

    const controller = createShellSessionStateController({
        activateDefaultViewport: () => true,
        activateViewport: () => true,
        debounceMs: 5,
        emit() {},
        findViewport: () => ({ id: "nom-workspace", pluginId: "app-base" }),
        isCompactViewport: () => false,
        panelResizeController: {
            clampToContainer() {},
            getPanelWidth: () => 260,
            resetPanelWidths() {},
            setPanelWidth: (_side, width) => width,
        },
        settingsController: { setRestoreWorkspaceState() {} },
        state,
        syncActivePluginSurfaces() {},
    });

    await controller.prepareForOpenVault();
    await controller.restoreAllPendingPlugins();

    const api = controller.createPluginStateApi(
        { id: "app-base", origin: "core" },
        new Set(),
        () => true
    );
    api.registerProvider({
        capture: () => ({ counter }),
        restore: () => true,
        version: 1,
    });

    // Start Flush 1 (in flight).
    api.markDirty();
    const firstFlush = controller.flush();
    assert.equal(pendingWrites.length, 1);

    // Mutate state and trigger a debounced flush while Flush 1 is still in flight.
    counter = 2;
    api.markDirty();
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(pendingWrites.length, 1, "follow-up write must wait for in-flight flush");

    // Resolve Flush 1 -> queued debounced flush MUST automatically run and persist counter=2.
    pendingWrites.shift().resolve({ saved: true });
    await firstFlush;
    await flushMicrotasks();
    assert.equal(pendingWrites.length, 1, "queued debounced mutation must start follow-up flush");

    // While Flush 2 is still in flight, mutate to counter=3 and call dispose(), then clear transport.
    counter = 3;
    api.markDirty();
    controller.dispose();
    state.transport = null;

    // Resolve Flush 2 -> dispose() final batch MUST still run and persist counter=3.
    pendingWrites.shift().resolve({ saved: true });
    await flushMicrotasks();
    assert.equal(pendingWrites.length, 1, "dispose() must persist final dirty batch after in-flight flush");
    pendingWrites.shift().resolve({ saved: true });
    await flushMicrotasks();

    assert.deepEqual(committedValues, [1, 2, 3]);
});

test("native window close request flushes dirty state before closing and beforeunload sends keepalive", async () => {
    const transport = createMultiVaultWorkspaceTransport({ loggingEnabled: false });
    let closeRequestedHandler = null;
    let closeWindowCalls = 0;
    const batchCalls = [];
    const originalBatch = transport.saveWorkspaceStateBatch.bind(transport);
    transport.saveWorkspaceStateBatch = async (batch, requestOptions) => {
        batchCalls.push({ batch, keepalive: Boolean(requestOptions?.keepalive) });
        return originalBatch(batch, requestOptions);
    };
    transport.subscribeWindowCloseRequested = (handler) => {
        closeRequestedHandler = handler;
        return () => {
            closeRequestedHandler = null;
        };
    };
    transport.closeWindow = async () => {
        closeWindowCalls += 1;
        return null;
    };

    const listeners = new Map();
    const globalObject = {
        ...createDesktopGlobal(1400),
        addEventListener(name, handler) {
            if (!listeners.has(name)) {
                listeners.set(name, new Set());
            }
            listeners.get(name).add(handler);
        },
        removeEventListener(name, handler) {
            listeners.get(name)?.delete(handler);
        },
    };
    const session = mountFullSession(transport, {}, { globalObject, sessionStateDebounceMs: 5000 });
    try {
        await session.app.ready;
        await flushMicrotasks();

        // Trigger a debounced mutation (5000 ms timer) and immediately send native close request.
        session.doc
            .querySelector(`[data-entity-id="${CORE_DESIGN_ENTITY_ID}"]`)
            .dispatchEvent({ ctrlKey: true, type: "click" });
        await flushMicrotasks();
        assert.ok(closeRequestedHandler, "shell host must subscribe to native close requests");
        closeRequestedHandler();
        await flushMicrotasks();
        await new Promise((resolve) => setTimeout(resolve, 10));

        assert.equal(closeWindowCalls, 1, "shell must confirm window close after flushing");
        assert.ok(batchCalls.length >= 1, "pending debounced state must flush before native close");

        // Trigger another mutation and fire beforeunload -> must forward keepalive: true.
        session.doc
            .querySelector(`[data-entity-id="${TASK_TEMPLATE_ENTITY_ID}"]`)
            .dispatchEvent({ ctrlKey: true, type: "click" });
        await flushMicrotasks();
        for (const handler of listeners.get("beforeunload") ?? []) {
            handler();
        }
        await flushMicrotasks();
        assert.ok(
            batchCalls.some((entry) => entry.keepalive === true),
            "beforeunload flush must forward keepalive: true"
        );
    } finally {
        session.app.dispose();
    }
});

test("restoring an external_open file tab displays fallback without launching external OS process", async () => {
    const transport = createMultiVaultWorkspaceTransport({ loggingEnabled: false });
    let externalOpenCalls = 0;
    const vaultBase = transport.vaults.get("/tmp/vault-a").base;
    const originalListVaultFiles = vaultBase.listVaultFiles.bind(vaultBase);
    vaultBase.listVaultFiles = async () => [
        ...(await originalListVaultFiles()),
        {
            fileName: "report.bin",
            isNom: false,
            relativePath: "files/report.bin",
            sizeBytes: 128,
        },
    ];
    const originalOpenVaultFile = vaultBase.openVaultFile.bind(vaultBase);
    vaultBase.openVaultFile = async (relativePath) => {
        if (relativePath === "files/report.bin") {
            return {
                detectedType: "Binary data",
                extension: "bin",
                fileName: "report.bin",
                folderPath: "files",
                kind: "external_open",
                relativePath: "files/report.bin",
                sizeBytes: 128,
            };
        }
        return originalOpenVaultFile(relativePath);
    };
    transport.openFileExternally = async () => {
        externalOpenCalls += 1;
        return null;
    };
    transport.vaults.get("/tmp/vault-a").state = {
        plugins: {
            "app-base": {
                data: {
                    collapsedFolders: [],
                    explorer: { filterDirective: "all", searchQuery: "" },
                    focusedPaneId: "left",
                    panes: {
                        left: {
                            activeTabIndex: 0,
                            tabs: [
                                {
                                    editMode: false,
                                    entityId: null,
                                    history: [],
                                    historyIndex: -1,
                                    kind: "vault_file",
                                    rawMode: false,
                                    scrollTop: 0,
                                    vaultFilePath: "files/report.bin",
                                },
                            ],
                        },
                        right: { activeTabIndex: 0, tabs: [] },
                    },
                    rightPanelFilters: { backlinks: "", outgoing: "", outline: "" },
                    split: false,
                    splitRatio: 0.5,
                },
                updatedUtc: "2026-12-21T00:00:00Z",
                version: 1,
            },
        },
        shell: {
            data: {
                activeSideViews: {},
                activeViewportId: "nom-workspace",
                activeViewportPluginId: "app-base",
                panelWidths: { left: 260, right: 280 },
            },
            updatedUtc: "2026-12-21T00:00:00Z",
            version: 1,
        },
    };

    const session = mountFullSession(transport);
    try {
        await session.app.ready;
        await flushMicrotasks();
        assert.equal(
            externalOpenCalls,
            0,
            "automatic session restore must never launch an external OS application"
        );
        assert.equal(
            session.doc.getElementById("binary-fallback-pane")?.hidden,
            false,
            "restored external_open tab must display inspectable fallback view"
        );
    } finally {
        session.app.dispose();
    }
});

test("inactive restored tab applies saved scrollTop on activation and same-tab navigation resets scrollTop", async () => {
    // Pure model verification: navigating existing tab resets scrollTop to 0.
    const model = createTabWorkspace();
    openEntityInWorkspace(model, WELCOME_ENTITY_ID);
    model.panes.left.tabs[0].scrollTop = 420;
    openEntityInWorkspace(model, CORE_DESIGN_ENTITY_ID);
    assert.equal(model.panes.left.tabs[0].scrollTop, 0, "navigating entity must reset scrollTop");
    model.panes.left.tabs[0].scrollTop = 310;
    navigateTabHistory(model, -1);
    assert.equal(model.panes.left.tabs[0].scrollTop, 0, "history navigation must reset scrollTop");
    model.panes.left.tabs[0].scrollTop = 190;
    openVaultFileInWorkspace(model, "notes/readme.txt");
    assert.equal(model.panes.left.tabs[0].scrollTop, 0, "opening vault file must reset scrollTop");

    // End-to-end tab switch applies restored scrollTop for previously inactive tab.
    const transport = createMultiVaultWorkspaceTransport({ loggingEnabled: false });
    transport.vaults.get("/tmp/vault-a").state = {
        plugins: {
            "app-base": {
                data: {
                    collapsedFolders: [],
                    explorer: { filterDirective: "all", searchQuery: "" },
                    focusedPaneId: "left",
                    panes: {
                        left: {
                            activeTabIndex: 0,
                            tabs: [
                                {
                                    editMode: false,
                                    entityId: WELCOME_ENTITY_ID,
                                    history: [WELCOME_ENTITY_ID],
                                    historyIndex: 0,
                                    kind: "entity",
                                    rawMode: false,
                                    scrollTop: 95,
                                    vaultFilePath: null,
                                },
                                {
                                    editMode: false,
                                    entityId: CORE_DESIGN_ENTITY_ID,
                                    history: [CORE_DESIGN_ENTITY_ID],
                                    historyIndex: 0,
                                    kind: "entity",
                                    rawMode: false,
                                    scrollTop: 540,
                                    vaultFilePath: null,
                                },
                            ],
                        },
                        right: { activeTabIndex: 0, tabs: [] },
                    },
                    rightPanelFilters: { backlinks: "", outgoing: "", outline: "" },
                    split: false,
                    splitRatio: 0.5,
                },
                updatedUtc: "2026-12-21T00:00:00Z",
                version: 1,
            },
        },
        shell: {
            data: {
                activeSideViews: {},
                activeViewportId: "nom-workspace",
                activeViewportPluginId: "app-base",
                panelWidths: { left: 260, right: 280 },
            },
            updatedUtc: "2026-12-21T00:00:00Z",
            version: 1,
        },
    };

    const session = mountFullSession(transport);
    try {
        await session.app.ready;
        await flushMicrotasks();

        const scrollContainer = session.doc.querySelector(".workspace-scroll");
        assert.equal(scrollContainer.scrollTop, 95);

        // Click the second (previously inactive) restored tab -> must apply its saved scrollTop=540.
        const tabs = session.doc.getElementById("tab-strip").querySelectorAll(".workspace-tab");
        assert.equal(tabs.length, 2);
        tabs[1].dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            scrollContainer.scrollTop,
            540,
            "activating an inactive restored tab must apply its persisted scrollTop"
        );
    } finally {
        session.app.dispose();
    }
});

test("reset saved state resets active providers, side views, widths, and active viewport without re-persisting", async () => {
    const transport = createMultiVaultWorkspaceTransport({ loggingEnabled: true });
    let customResetCount = 0;
    const extraPlugin = {
        active: true,
        enabled: true,
        id: "ext-custom",
        name: "Custom",
        origin: "external",
        permissions: [],
        required: false,
        riskLevel: "medium",
        status: "active",
        ui: { entry: "ui/entry.js", styles: null, tagName: null },
        uiSlots: [{ id: "custom-vp", order: 50, region: "viewport", title: "Custom" }],
        version: "0.1.0",
        wasmMode: "none",
    };
    transport.setExtraPlugins([extraPlugin]);
    transport.vaults.get("/tmp/vault-a").state = {
        plugins: {
            "ext-custom": { data: { page: 7 }, updatedUtc: "2026-12-21T00:00:00Z", version: 1 },
        },
        shell: {
            data: {
                activeSideViews: { "app-base": { left: "search", right: "outline" } },
                activeViewportId: "custom-vp",
                activeViewportPluginId: "ext-custom",
                panelWidths: { left: 360, right: 340 },
            },
            updatedUtc: "2026-12-21T00:00:00Z",
            version: 1,
        },
    };

    const extraModules = {
        "mock-plugin://ext-custom/ui/entry.js": {
            activate(context) {
                const unregVp = context.shell.registerViewport({
                    id: "custom-vp",
                    mount({ container }) {
                        const node = context.documentObject.createElement("div");
                        node.id = "custom-vp-root";
                        container.replaceChildren(node);
                        return () => {};
                    },
                    title: "Custom",
                });
                const unregState = context.state.registerProvider({
                    capture: () => ({ page: 7 }),
                    resetToDefault() {
                        customResetCount += 1;
                    },
                    restore: () => true,
                    version: 1,
                });
                return {
                    dispose() {
                        unregState();
                        unregVp();
                    },
                };
            },
        },
    };

    const session = mountFullSession(transport, extraModules);
    try {
        await session.app.ready;
        await flushMicrotasks();

        assert.ok(session.doc.getElementById("custom-vp-root"), "saved custom viewport should mount");
        session.doc
            .getElementById("settings-reset-workspace-state-button")
            .dispatchEvent({ type: "click" });
        await flushMicrotasks();

        assert.equal(customResetCount, 1, "reset saved state must invoke provider.resetToDefault()");
        assert.equal(
            session.doc.getElementById("custom-vp-root"),
            null,
            "reset saved state must switch back to default Core viewport"
        );
        assert.equal(
            session.doc.getElementById("app-shell").style.getPropertyValue("--left-panel-width"),
            "260px"
        );
        assert.equal(
            transport.vaults.get("/tmp/vault-a").state.shell,
            null,
            "reset saved state must not immediately re-persist cleared shell state"
        );
    } finally {
        session.app.dispose();
    }
});

test("shell restores plugin providers and awaits app-log vault:opened before activating saved viewport", async () => {
    const order = [];
    const transport = createMultiVaultWorkspaceTransport({ loggingEnabled: true });
    const extraPlugin = {
        active: true,
        enabled: true,
        id: "ext-ordered",
        name: "Ordered",
        origin: "external",
        permissions: [],
        required: false,
        riskLevel: "medium",
        status: "active",
        ui: { entry: "ui/entry.js", styles: null, tagName: null },
        uiSlots: [{ id: "ordered-vp", order: 60, region: "viewport", title: "Ordered" }],
        version: "0.1.0",
        wasmMode: "none",
    };
    transport.setExtraPlugins([extraPlugin]);
    transport.vaults.get("/tmp/vault-a").state = {
        plugins: {
            "ext-ordered": { data: { ready: true }, updatedUtc: "2026-12-21T00:00:00Z", version: 1 },
        },
        shell: {
            data: {
                activeSideViews: {},
                activeViewportId: "ordered-vp",
                activeViewportPluginId: "ext-ordered",
                panelWidths: { left: 260, right: 280 },
            },
            updatedUtc: "2026-12-21T00:00:00Z",
            version: 1,
        },
    };

    const extraModules = {
        "mock-plugin://ext-ordered/ui/entry.js": {
            activate(context) {
                const unregVp = context.shell.registerViewport({
                    id: "ordered-vp",
                    mount({ container }) {
                        order.push("viewport:mount");
                        const node = context.documentObject.createElement("div");
                        node.id = "ordered-vp-node";
                        container.replaceChildren(node);
                        return () => {};
                    },
                    title: "Ordered",
                });
                const unregState = context.state.registerProvider({
                    capture: () => ({ ready: true }),
                    restore() {
                        order.push("provider:restore");
                        return true;
                    },
                    version: 1,
                });
                return {
                    dispose() {
                        unregState();
                        unregVp();
                    },
                };
            },
        },
    };

    const session = mountFullSession(transport, extraModules);
    try {
        await session.app.ready;
        await flushMicrotasks();
        assert.deepEqual(
            order,
            ["provider:restore", "viewport:mount"],
            "plugin provider restore must complete before activating saved viewport"
        );
    } finally {
        session.app.dispose();
    }

    // Also verify app-log vault:opened config refresh is awaited before canRestore evaluates on vault open.
    const logTransport = createMultiVaultWorkspaceTransport({ loggingEnabled: true });
    let readCount = 0;
    const origPluginGetConfig = logTransport.pluginGetConfig.bind(logTransport);
    logTransport.pluginGetConfig = async (pluginId, scope, key) => {
        if (scope?.kind === "module" && scope.name === "logging") {
            readCount += 1;
            // First read during plugin activate sees enabled=true; second read during vault:opened sees enabled=false!
            const enabledNow = readCount === 1;
            return key ? (key === "enabled" ? enabledNow : "debug") : { enabled: enabledNow, include_plugins: true, level: "debug" };
        }
        return origPluginGetConfig(pluginId, scope, key);
    };
    logTransport.vaults.get("/tmp/vault-a").state = {
        plugins: {},
        shell: {
            data: {
                activeSideViews: {},
                activeViewportId: "app-log:log-viewer",
                activeViewportPluginId: "app-log",
                panelWidths: { left: 260, right: 280 },
            },
            updatedUtc: "2026-12-21T00:00:00Z",
            version: 1,
        },
    };

    const logSession = mountFullSession(logTransport);
    try {
        await logSession.app.ready;
        await flushMicrotasks();
        assert.equal(
            logSession.doc.getElementById("log-viewer-console"),
            null,
            "awaited app-log vault:opened reload must disable canRestore and fall back to default viewport"
        );
    } finally {
        logSession.app.dispose();
    }
});

test("re-enabling restore_workspace_state re-initializes null-prototype cache, deduplicates events, and captures on external toggle", async () => {
    const emittedEvents = [];
    const transport = createMultiVaultWorkspaceTransport({ loggingEnabled: false });
    let coreEventListener = null;
    transport.subscribeEvents = (handler) => {
        coreEventListener = handler;
        return () => {
            coreEventListener = null;
        };
    };

    let capturedApi = null;
    const extraPlugin = {
        active: true,
        enabled: true,
        id: "ext-cache",
        name: "Cache test",
        origin: "external",
        permissions: [],
        required: false,
        riskLevel: "medium",
        status: "active",
        ui: { entry: "ui/entry.js", styles: null, tagName: null },
        uiSlots: [],
        version: "0.1.0",
        wasmMode: "none",
    };
    transport.setExtraPlugins([extraPlugin]);
    const extraModules = {
        "mock-plugin://ext-cache/ui/entry.js": {
            activate(context) {
                capturedApi = context.state;
                const unsub = context.shell.on("session-state:changed", (payload) => {
                    emittedEvents.push(Boolean(payload?.enabled));
                });
                const unreg = context.state.registerProvider({
                    capture: () => ({ step: "captured" }),
                    restore: () => true,
                    version: 1,
                });
                return {
                    dispose() {
                        unreg();
                        unsub();
                    },
                };
            },
        },
    };

    const session = mountFullSession(transport, extraModules);
    try {
        await session.app.ready;
        await flushMicrotasks();

        const toggle = session.doc.getElementById("settings-restore-workspace-state-checkbox");
        // Disable via Settings UI, then echo core:config:changed -> event emitted once.
        toggle.checked = false;
        toggle.dispatchEvent({ type: "change" });
        await flushMicrotasks();
        coreEventListener?.({
            event: { keys: ["restore_workspace_state"], scope: { kind: "module", name: "app" }, type: "config_changed" },
            seq: 20,
            source: "ui",
            vaultEpoch: 1,
        });
        await flushMicrotasks();

        // Re-enable externally via core:config:changed -> must capture & flush AND re-initialize cache.
        transport.vaults.get("/tmp/vault-a").restoreEnabled = true;
        coreEventListener?.({
            event: { keys: ["restore_workspace_state"], scope: { kind: "module", name: "app" }, type: "config_changed" },
            seq: 21,
            source: "api",
            vaultEpoch: 1,
        });
        await flushMicrotasks();
        await new Promise((resolve) => setTimeout(resolve, 10));

        assert.deepEqual(emittedEvents, [false, true], "session-state:changed must deduplicate identical states");
        assert.deepEqual(
            transport.vaults.get("/tmp/vault-a").state.plugins["ext-cache"]?.data,
            { step: "captured" },
            "external config re-enable must immediately capture and flush state"
        );

        // Verify cache hits after re-enable and null-prototype safety blocks Object.prototype lookups.
        let directLoadCalls = 0;
        transport.pluginGetWorkspaceState = async () => {
            directLoadCalls += 1;
            return null;
        };
        const loaded = await capturedApi.load();
        assert.deepEqual(loaded?.data, { step: "captured" });
        assert.equal(
            directLoadCalls,
            0,
            "context.state.load() must read re-initialized cachedSnapshot instead of bypassing cache"
        );

        await capturedApi.save({ updated: true });
        const afterSave = await capturedApi.load();
        assert.deepEqual(afterSave?.data, { updated: true });
        assert.equal(directLoadCalls, 0);

        const protoProbeApi = createShellSessionStateController({
            activateDefaultViewport: () => true,
            activateViewport: () => true,
            emit() {},
            findViewport: () => null,
            isCompactViewport: () => false,
            panelResizeController: {
                clampToContainer() {},
                getPanelWidth: () => 260,
                resetPanelWidths() {},
                setPanelWidth: (_s, w) => w,
            },
            settingsController: { setRestoreWorkspaceState() {} },
            state: {
                activeLeftViewsByPlugin: new Map(),
                activeRightViewsByPlugin: new Map(),
                activeVaultEpoch: 1,
                activeViewportId: null,
                loadedPlugins: new Map(),
                pluginDescriptors: new Map(),
                restoreWorkspaceState: true,
                transport: {
                    async getWorkspaceState() {
                        return {
                            enabled: true,
                            plugins: Object.create(null),
                            shell: null,
                            vaultEpoch: 1,
                            vaultId: "vAuLtA0001",
                        };
                    },
                    async pluginSaveWorkspaceState() {
                        return { saved: true };
                    },
                },
                vaultSnapshot: { vaultPath: "/tmp/vault-a" },
            },
            syncActivePluginSurfaces() {},
        });
        await protoProbeApi.prepareForOpenVault();
        const regularPluginApi = protoProbeApi.createPluginStateApi(
            { id: "sample", origin: "external" },
            new Set(),
            () => true
        );
        await regularPluginApi.save({ ok: true });
        const toStringApi = protoProbeApi.createPluginStateApi(
            { id: "toString", origin: "external" },
            new Set(),
            () => true
        );
        assert.equal(
            await toStringApi.load(),
            null,
            "null-prototype plugin cache must never resolve Object.prototype properties after writes"
        );
        protoProbeApi.dispose();
    } finally {
        session.app.dispose();
    }
});

test("app-log plugin filter checks known-plugin set containment rather than size equality", () => {
    const doc = createMockDocumentFromIndexHtml();
    const container = doc.createElement("div");
    const snapshot = {
        activeFileName: "stratomicon.log",
        activeFilePath: null,
        enabled: true,
        errorCount: 0,
        headerSummary: "Logs ready",
        includePlugins: true,
        lines: [
            { isHeader: false, level: "info", sourceLabel: "PLUGIN:app-base", text: "[info][PLUGIN:app-base] Base message" },
            { isHeader: false, level: "info", sourceLabel: "PLUGIN:app-log", text: "[info][PLUGIN:app-log] Log message" },
        ],
        pluginSources: ["app-base", "app-log"],
        revision: 1,
        totalEntries: 2,
        warningCount: 0,
    };
    const viewer = createLogViewerController({
        documentObject: doc,
        getSnapshot: () => snapshot,
        globalObject: createDesktopGlobal(1400),
        onClearLogs() {},
        onMounted() {},
        onRefresh() {},
        onUnmounted() {},
        shell: { createIcon: () => doc.createElement("span"), setStatus() {} },
    });
    viewer.registerPluginIds(["app-base", "app-log"]);
    // Restored selection has size 2 (same as knownPluginIds.size), but includes an uninstalled plugin instead of app-log.
    assert.equal(
        viewer.applyFilterState({
            data: {
                autoFollow: true,
                minimumLevel: "debug",
                searchText: "",
                selectedPlugins: ["app-base", "removed-ext"],
                selectedSubsystems: ["core", "nom", "index", "sync", "mcp", "plugin", "transport", "ui"],
            },
            version: 1,
        }),
        true
    );
    const unmount = viewer.mount(container);
    const renderedRows = container.querySelectorAll(".log-line-row").map((node) => node.textContent);
    assert.deepEqual(
        renderedRows,
        ["[info][PLUGIN:app-base] Base message"],
        "deselected active plugin app-log must stay filtered out even when an uninstalled plugin ID inflates selectedPlugins.size"
    );
    unmount();
});

test("session state prevents stale debounced overwrite, guards restoring manual saves, checks epochs on reset/clear/broken-restore, and dispatches keepalive immediately", async () => {
    let savedPluginData = { initial: true };
    let clearWorkspaceShouldSucceed = false;
    let resolveClearWorkspace = null;
    let resolvePluginClear = null;
    let resolveProviderReset = null;
    let resolveInFlightBatch = null;
    const batchWrites = [];
    const directPluginSaves = [];
    let resetPanelWidthCalls = 0;

    const state = {
        activeLeftViewsByPlugin: new Map([["ext-a", "left-1"]]),
        activeRightViewsByPlugin: new Map(),
        activeVaultEpoch: 1,
        activeViewportId: "vp-a",
        loadedPlugins: new Map([["ext-a", {}]]),
        pluginDescriptors: new Map([["ext-a", { active: true, id: "ext-a", origin: "external" }]]),
        restoreWorkspaceState: true,
        transport: {
            clearWorkspaceState() {
                if (resolveClearWorkspace === "defer") {
                    return new Promise((resolve) => {
                        resolveClearWorkspace = resolve;
                    });
                }
                return Promise.resolve({ saved: clearWorkspaceShouldSucceed });
            },
            async getWorkspaceState() {
                return {
                    enabled: true,
                    plugins: {
                        "ext-a": { data: savedPluginData, updatedUtc: null, version: 1 },
                    },
                    shell: {
                        data: {
                            activeSideViews: {},
                            activeViewportId: "vp-a",
                            activeViewportPluginId: "ext-a",
                            panelWidths: { left: 320, right: 280 },
                        },
                        updatedUtc: null,
                        version: 1,
                    },
                    vaultEpoch: state.activeVaultEpoch,
                    vaultId: `vault-${state.activeVaultEpoch}`,
                };
            },
            pluginClearWorkspaceState() {
                if (resolvePluginClear === "defer") {
                    return new Promise((resolve) => {
                        resolvePluginClear = resolve;
                    });
                }
                return Promise.resolve({ saved: false });
            },
            async pluginSaveWorkspaceState(pluginId, version, data) {
                directPluginSaves.push({ data, pluginId, version });
                savedPluginData = data;
                return { saved: true };
            },
            saveWorkspaceStateBatch(batch, requestOptions) {
                batchWrites.push({ batch, keepalive: Boolean(requestOptions?.keepalive) });
                if (resolveInFlightBatch === "defer" && !requestOptions?.keepalive) {
                    return new Promise((resolve) => {
                        resolveInFlightBatch = resolve;
                    });
                }
                return Promise.resolve({ saved: true });
            },
        },
        vaultSnapshot: { vaultPath: "/tmp/vault-1" },
    };

    const controller = createShellSessionStateController({
        activateDefaultViewport: () => true,
        activateViewport: () => true,
        debounceMs: 15,
        emit() {},
        findViewport: () => ({ id: "vp-a", pluginId: "ext-a" }),
        isCompactViewport: () => false,
        panelResizeController: {
            clampToContainer() {},
            getPanelWidth: () => 300,
            resetPanelWidths() {
                resetPanelWidthCalls += 1;
            },
            setPanelWidth: (_side, width) => width,
        },
        settingsController: { setRestoreWorkspaceState() {} },
        state,
        syncActivePluginSurfaces() {},
    });

    await controller.prepareForOpenVault();
    const api = controller.createPluginStateApi(
        { id: "ext-a", origin: "external" },
        new Set(),
        () => true
    );

    let captureValue = { stale: true };
    let manualDuringRestoreReturned = null;
    api.registerProvider({
        capture: () => captureValue,
        async resetToDefault() {
            if (resolveProviderReset === "defer") {
                await new Promise((resolve) => {
                    resolveProviderReset = resolve;
                });
            }
        },
        async restore() {
            // Attempting deferred save({ immediate: false }) during restore MUST NOT populate pendingManualPayloads.
            manualDuringRestoreReturned = await api.save({ leakedDuringRestore: true }, { immediate: false });
            return true;
        },
        version: 1,
    });
    await controller.restoreAllPendingPlugins();
    assert.equal(manualDuringRestoreReturned, false, "deferred save during restore must be ignored");
    assert.equal(await controller.flush({ immediate: true }), false, "restore must leave no pending manual payloads");

    // 1. Immediate save(newData) must clear pending dirty/manual entries so debounced flush never overwrites newData.
    await api.save({ olderManual: true }, { immediate: false });
    api.markDirty();
    await api.save({ freshImmediate: true });
    await new Promise((resolve) => setTimeout(resolve, 35));
    assert.equal(batchWrites.length, 0, "debounced flush after immediate save must not overwrite fresh data");
    assert.deepEqual((await api.load())?.data, { freshImmediate: true });

    // 2. context.state.clear() must await pluginClearWorkspaceState BEFORE mutating cachedSnapshot.
    const failedClear = await api.clear();
    assert.equal(failedClear, false);
    assert.deepEqual(
        (await api.load())?.data,
        { freshImmediate: true },
        "failed clear() must not wipe cachedSnapshot prematurely"
    );

    // 3. resetSavedState() must not wipe cachedSnapshot when clearWorkspaceState() returns saved: false.
    resetPanelWidthCalls = 0;
    const failedReset = await controller.resetSavedState();
    assert.equal(failedReset, false);
    assert.equal(resetPanelWidthCalls, 0, "failed resetSavedState must not reset panel widths");
    assert.deepEqual((await api.load())?.data, { freshImmediate: true });

    // 4. resetSavedState() with epoch change during await must NOT reset the new vault's state!
    resolveClearWorkspace = "defer";
    const pendingReset = controller.resetSavedState();
    state.activeVaultEpoch = 2;
    savedPluginData = { vaultTwo: true };
    await controller.prepareForOpenVault();
    resolveClearWorkspace({ saved: true });
    assert.equal(await pendingReset, false);
    assert.deepEqual(
        (await api.load())?.data,
        { vaultTwo: true },
        "stale resetSavedState must not wipe new vault cache"
    );

    // 5. handleBrokenPluginState must check epoch after await runProviderReset() before mutating cache.
    const brokenApi = controller.createPluginStateApi(
        { id: "ext-broken", origin: "external" },
        new Set(),
        () => true
    );
    state.activeVaultEpoch = 3;
    savedPluginData = { vaultThree: true };
    state.transport.getWorkspaceState = async () => ({
        enabled: true,
        plugins: {
            "ext-broken": { data: { corrupt: true }, updatedUtc: null, version: 1 },
        },
        shell: null,
        vaultEpoch: state.activeVaultEpoch,
        vaultId: `vault-${state.activeVaultEpoch}`,
    });
    await controller.prepareForOpenVault();
    resolveProviderReset = "defer";
    brokenApi.registerProvider({
        autoRestore: false,
        capture: () => ({}),
        async resetToDefault() {
            await new Promise((resolve) => {
                resolveProviderReset = resolve;
            });
        },
        restore: () => false,
        version: 1,
    });
    const brokenRestorePromise = brokenApi.runRestore();
    await flushMicrotasks();
    // Switch to vault epoch 4 while resetToDefault is pending!
    state.activeVaultEpoch = 4;
    state.transport.getWorkspaceState = async () => ({
        enabled: true,
        plugins: {
            "ext-broken": { data: { healthyInVaultFour: true }, updatedUtc: null, version: 1 },
        },
        shell: null,
        vaultEpoch: 4,
        vaultId: "vault-4",
    });
    await controller.prepareForOpenVault();
    resolveProviderReset();
    await brokenRestorePromise;
    assert.deepEqual(
        (await brokenApi.load())?.data,
        { healthyInVaultFour: true },
        "stale handleBrokenPluginState must not delete new vault's cached entry"
    );

    // 6. flush({ immediate: true, keepalive: true }) dispatches immediately even while another flush is in flight!
    batchWrites.length = 0;
    resolveInFlightBatch = "defer";
    captureValue = { step: 1 };
    api.markDirty();
    const normalFlush = controller.flush({ immediate: true });
    assert.equal(batchWrites.length, 1);
    assert.equal(batchWrites[0].keepalive, false);

    captureValue = { step: 2 };
    api.markDirty();
    const keepaliveFlush = controller.flush({ immediate: true, keepalive: true });
    assert.equal(
        batchWrites.length,
        2,
        "keepalive flush during pagehide/beforeunload must dispatch immediately without waiting for in-flight flush"
    );
    assert.equal(batchWrites[1].keepalive, true);
    assert.deepEqual(batchWrites[1].batch.plugins["ext-a"].data, { step: 2 });

    resolveInFlightBatch({ saved: true });
    await Promise.all([normalFlush, keepaliveFlush]);
    controller.dispose();
});
