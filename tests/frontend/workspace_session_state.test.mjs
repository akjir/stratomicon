// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * End-to-end tests for opt-out per-vault workspace and plugin session state persistence (`version: 2`):
 * - Full restart round-trip across Tile Shell (multi-window BSP layout, split ratios,
 *   per-window drawer states & widths), `app-base` (multi-window tabs, modes, history, scroll,
 *   collapsed folders, right-drawer filters), and `app-log` (filters + `canRestore` guard).
 * - Multi-vault independence, per-vault `app.restore_workspace_state` toggle deleting active vault
 *   state without affecting sibling vaults or last-vault startup reopening, and manual reset.
 * - Path-independent `.nom` tab survival on external move/rename, deleted target pruning, emptied
 *   window dropping, and zero-surviving-tabs fallback to default.
 * - Missing/disabled/external-blocked window fallback without erasing inactive plugin state.
 * - Fault isolation when a plugin's `restore()` throws/returns `false` or `capture()` throws.
 * - Compact/Android viewport desktop layout preservation and bare skeleton mode non-destruction.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { mountApp as mountShellApp } from "../../frontend/app.js";
import {
    createShellSessionStateController,
    SHELL_WORKSPACE_STATE_VERSION,
} from "../../frontend/shell/session_state.js";
import { createShellVaultLifecycle } from "../../frontend/shell/vault_lifecycle.js";
import * as appBasePluginModule from "../../plugins/core/app-docs/ui/app-docs.js";
import {
    createWorkspaceState,
    ensureWindowPane,
    navigateWindowHistory,
    openEntityInWorkspace,
    openVaultFileInWorkspace,
} from "../../plugins/core/app-docs/ui/workspace_model.js";
import {
    APP_BASE_STATE_VERSION,
    reconcileAppBaseWorkspaceState,
} from "../../plugins/core/app-docs/ui/workspace_session_state.js";
import * as appLogPluginModule from "../../plugins/core/app-log/ui/app-log.js";
import { createLogViewerController } from "../../plugins/core/app-log/ui/log_viewer.js";
import {
    CORE_DESIGN_ENTITY_ID,
    TASK_TEMPLATE_ENTITY_ID,
    WELCOME_ENTITY_ID,
    createAppBasePluginDescriptor,
    createFakeTransport,
    expandFileTreeFolder,
} from "./helpers/app_base_harness.mjs";
import {
    MockElement,
    createMockDocumentFromIndexHtml,
    flushMicrotasks,
} from "./helpers/mock_dom.mjs";
import { createSkeletonTransport } from "./helpers/shell_harness.mjs";

function createAppLogDescriptor() {
    return {
        active: true,
        description: "Core diagnostic log viewer.",
        enabled: true,
        fileHandlers: [],
        globalReadDomains: ["logging"],
        globalWriteDomains: ["logging"],
        id: "app-log",
        name: "Diagnostics",
        origin: "core",
        permissions: ["settings:read", "settings:write", "log:manage", "log:read"],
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
        version: "0.1.0",
        wasmMode: "none",
    };
}

function createDesktopGlobal(width = 1400, height = 900) {
    const listeners = new Map();
    return {
        HTMLElement: MockElement,
        addEventListener(name, handler) {
            if (!listeners.has(name)) {
                listeners.set(name, new Set());
            }
            listeners.get(name).add(handler);
        },
        clearInterval() {},
        dispatchEvent(event) {
            for (const handler of [...(listeners.get(event.type) ?? [])]) {
                handler(event);
            }
        },
        innerHeight: height,
        innerWidth: width,
        removeEventListener(name, handler) {
            listeners.get(name)?.delete(handler);
        },
        setInterval() {
            return 1;
        },
    };
}

function createDefaultDrawerState(overrides = {}) {
    return {
        activeBottomViewId: null,
        activeLeftViewId: "files",
        activeRightViewId: "backlinks",
        bottomHeightPx: 180,
        bottomOpen: false,
        leftOpen: true,
        leftWidthPx: 228,
        rightOpen: false,
        rightWidthPx: 236,
        ...overrides,
    };
}

function createV2SingleWindowShellEntry({
    drawerState = {},
    icon = "workspace",
    pluginId = "app-base",
    title = "Workspace",
    typeId = "app-docs:documents",
    windowId = "win-1",
    workspaceId = 1,
} = {}) {
    return {
        data: {
            activeWorkspaceId: workspaceId,
            headerVisibility: "auto",
            nextWindowSequence: 2,
            version: SHELL_WORKSPACE_STATE_VERSION,
            visibleWorkspaceCount: 5,
            windows: [
                {
                    dirty: false,
                    drawerState: createDefaultDrawerState(drawerState),
                    icon,
                    pluginId,
                    title,
                    typeId,
                    windowId,
                    workspaceId,
                },
            ],
            workspaces: [
                {
                    focusedWindowId: windowId,
                    id: workspaceId,
                    label: null,
                    layoutMode: "tiled",
                    mruWindowIds: [windowId],
                    nodes: [{ id: `leaf:${windowId}`, type: "leaf", windowId }],
                    rootNodeId: `leaf:${windowId}`,
                },
            ],
        },
        updatedUtc: "2026-12-21T00:00:00Z",
        version: SHELL_WORKSPACE_STATE_VERSION,
    };
}

function createStubWorkspaceStore(initialWindows = []) {
    let windows = [...initialWindows];
    let resetCalls = 0;
    let hydrateCalls = 0;
    return {
        getAllWindows: () => [...windows],
        getHydrateCalls: () => hydrateCalls,
        getResetCalls: () => resetCalls,
        hydrateState(data) {
            hydrateCalls += 1;
            if (data?.version !== SHELL_WORKSPACE_STATE_VERSION || !Array.isArray(data.windows)) {
                return false;
            }
            windows = [...data.windows];
            return true;
        },
        resetToEmpty() {
            resetCalls += 1;
            windows = [];
        },
        serializeState: () => ({
            activeWorkspaceId: 1,
            headerVisibility: "auto",
            nextWindowSequence: windows.length + 1,
            version: SHELL_WORKSPACE_STATE_VERSION,
            visibleWorkspaceCount: 5,
            windows: [...windows],
            workspaces: [],
        }),
        setWindows(nextWindows) {
            windows = [...nextWindows];
        },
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
        window_frame: "custom",
        window_header_mode: "auto",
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
        async getSettings() {
            const vault = activeVault();
            const baseSettings = await vault.base.getSettings();
            const mergedGlobal = {
                ...(baseSettings.effective?.global ?? {}),
                app: {
                    ...appDeviceConfig,
                    restore_workspace_state: vault.restoreEnabled,
                },
                global: { theme: "dark" },
                logging: { ...loggingConfig },
            };
            return {
                ...baseSettings,
                device: {
                    global: structuredClone(mergedGlobal),
                    plugins: structuredClone(baseSettings.device?.plugins ?? {}),
                },
                effective: {
                    global: structuredClone(mergedGlobal),
                    plugins: structuredClone(baseSettings.effective?.plugins ?? {}),
                },
                vaultLocal: {
                    global: { app: { restore_workspace_state: vault.restoreEnabled } },
                    plugins: {},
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
        async pluginSettingsGet(request) {
            const scope = request?.scope;
            const key = request?.key ?? null;
            const view = request?.view ?? "effective";
            if (scope?.kind === "global" && scope.name === "logging") {
                if (key !== null) {
                    return {
                        entries: {},
                        value: Object.hasOwn(loggingConfig, key) ? loggingConfig[key] : null,
                        view,
                    };
                }
                return { entries: { ...loggingConfig }, value: null, view };
            }
            return activeVault().base.pluginSettingsGet(request);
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
        async settingsSet(request) {
            const bucket = request?.bucket ?? "device";
            const scope = request?.scope;
            const key = request?.key;
            const value = request?.value;
            configWrites.push({ bucket, key, scope, value });
            if (scope?.kind === "global" && scope.name === "app") {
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
            const effectiveApp = {
                ...appDeviceConfig,
                restore_workspace_state: activeVault().restoreEnabled,
            };
            return {
                bucket,
                bucketEntries: { [key]: value },
                effectiveEntries: scope?.kind === "global" && scope.name === "app" ? effectiveApp : { [key]: value },
                scope,
            };
        },
    };
    return transport;
}

function mountFullSession(transport, extraModules = {}, mountOverrides = {}) {
    const doc = createMockDocumentFromIndexHtml();
    const globalObject = mountOverrides.globalObject ?? createDesktopGlobal(1400, 900);
    globalObject.customElements = doc.customElements;
    doc.getElementById("tile-stage").setBoundingRect({
        height: Math.max(400, globalObject.innerHeight - 36),
        left: 44,
        top: 36,
        width: Math.max(320, globalObject.innerWidth - 44),
    });

    const app = mountShellApp({
        documentObject: doc,
        globalObject,
        importPluginModule: async (url) => {
            if (url.endsWith("/app-docs/ui/app-docs.js")) {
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
    return { app, doc, globalObject };
}

test("workspace session state restores multi-window BSP tiling, split ratio, modes, scroll, per-window drawers, filters, and app-log filters across restart", async () => {
    const transport = createMultiVaultWorkspaceTransport({ loggingEnabled: true });

    // Session 1: arrange rich multi-window state across Tile Shell, app-base, and app-log.
    const sessionOne = mountFullSession(transport);
    try {
        await sessionOne.app.ready;
        await flushMicrotasks();

        const doc = sessionOne.doc;
        const globalOne = sessionOne.globalObject;

        // Open Core architecture inside Window 1 (folders start collapsed by default).
        expandFileTreeFolder(doc, "projects");
        const designTreeItem = doc.querySelector(`[data-entity-id="${CORE_DESIGN_ENTITY_ID}"]`);
        assert.ok(designTreeItem, "Core architecture tree item must render");
        designTreeItem.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        // Switch Window 1 to Edit + Raw mode and keep templates expanded while collapsing projects.
        doc.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        doc.getElementById("mode-raw-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const projectsFolderToggle = doc.querySelector('[data-folder-path="projects"]');
        assert.ok(projectsFolderToggle);
        projectsFolderToggle.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        // Resize Window 1 Left drawer via pointer drag (+70px: 228 -> 298px).
        const winOne = doc.querySelector('.tile-window[data-type-id="app-docs:documents"]');
        const leftHandle = winOne.querySelector(".tile-drawer-resize-left");
        leftHandle.dispatchEvent({ button: 0, clientX: 280, clientY: 200, pointerId: 1, type: "pointerdown" });
        globalOne.dispatchEvent({ clientX: 350, clientY: 200, pointerId: 1, type: "pointermove" });
        globalOne.dispatchEvent({ clientX: 350, clientY: 200, pointerId: 1, type: "pointerup" });
        await flushMicrotasks();

        // Split by spawning a second tiled app-base window, resize BSP gutter from 0.5 to 0.6.
        doc.getElementById("split-viewport-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const appBaseWindows = doc.querySelectorAll('.tile-window[data-type-id="app-docs:documents"]');
        assert.equal(appBaseWindows.length, 2, "splitting workspace must tile a second app-base window");

        const gutter = doc.querySelector(".tile-split-gutter");
        assert.ok(gutter, "two tiled windows must render a BSP split gutter");
        gutter.dispatchEvent({ key: "ArrowRight", shiftKey: true, type: "keydown" });
        await flushMicrotasks();

        // In Window 2: open Left drawer -> click Task template, set scrollTop = 240, open Right drawer on Blocks outline + filter.
        const winTwo = appBaseWindows[1];
        winTwo.querySelector(".tile-window-left-toggle").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        expandFileTreeFolder(winTwo, "templates");
        const templateItem = winTwo.querySelector(`[data-entity-id="${TASK_TEMPLATE_ENTITY_ID}"]`);
        assert.ok(templateItem, "Window 2 Left drawer must list Task template");
        templateItem.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        winTwo.querySelector(".workspace-scroll").scrollTop = 240;
        winTwo.querySelector(".tile-window-right-toggle").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const outlineTab = winTwo.querySelector('.tile-drawer-tab[data-drawer-view-id="blocks-outline"]');
        assert.ok(outlineTab, "Window 2 Right drawer must expose blocks-outline tab");
        outlineTab.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const outlineFilter = winTwo.querySelector(
            '.tile-drawer-view-pane[data-drawer-view-id="blocks-outline"] input'
        );
        outlineFilter.value = "list";
        outlineFilter.dispatchEvent({ type: "input" });
        await flushMicrotasks();

        // Launch single-window app-log, customize filters, then close it so only the 2 app-base windows remain open.
        const logBtn = doc.querySelector('.tile-ribbon-btn[data-type-id="app-log:log-viewer"]');
        assert.ok(logBtn, "app-log bottom ribbon launcher must appear");
        logBtn.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const logWin = doc.querySelector('.tile-window[data-type-id="app-log:log-viewer"]');
        logWin.querySelector(".tile-window-left-toggle").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const logLevelSelect = doc.getElementById("log-viewer-level-select");
        logLevelSelect.value = "warn";
        logLevelSelect.dispatchEvent({ type: "change" });
        const logSearch = doc.getElementById("log-viewer-search-input");
        logSearch.value = "sync";
        logSearch.dispatchEvent({ type: "input" });
        await flushMicrotasks();

        logWin.querySelector(".tile-window-close-btn").dispatchEvent({ type: "click" });
        await flushMicrotasks();
    } finally {
        sessionOne.app.dispose();
        await flushMicrotasks();
    }

    const savedVaultA = transport.vaults.get("/tmp/vault-a").state;
    assert.equal(savedVaultA.shell?.version, SHELL_WORKSPACE_STATE_VERSION);
    assert.equal(savedVaultA.plugins["app-docs"]?.version, APP_BASE_STATE_VERSION);
    assert.ok(savedVaultA.plugins["app-log"], "app-log filter state must be persisted");
    const savedSplitNode = savedVaultA.shell.data.workspaces
        .find((ws) => ws.id === 1)
        .nodes.find((node) => node.type === "split");
    assert.equal(savedSplitNode.ratio, 0.6);

    // Session 2: remount completely fresh App Shell and verify full restoration.
    const sessionTwo = mountFullSession(transport);
    try {
        await sessionTwo.app.ready;
        await flushMicrotasks();
        const doc = sessionTwo.doc;

        const restoredWindows = doc.querySelectorAll('.tile-window[data-type-id="app-docs:documents"]');
        assert.equal(restoredWindows.length, 2, "both tiled app-base windows must restore");
        assert.equal(
            doc.querySelector(".tile-split-gutter").getAttribute("aria-valuenow"),
            "60",
            "BSP split ratio 0.6 must restore"
        );

        const winOne = restoredWindows[0];
        const winTwo = restoredWindows[1];
        assert.equal(
            winOne.style.getPropertyValue("--tile-left-drawer-width"),
            "298px",
            "Window 1 left drawer width must restore"
        );
        assert.equal(
            winOne.querySelector("#doc-id-badge").textContent,
            CORE_DESIGN_ENTITY_ID,
            "Window 1 must restore its active document"
        );
        assert.equal(
            winOne.querySelector("#mode-raw-button").getAttribute("aria-pressed"),
            "true",
            "Window 1 Raw mode must restore"
        );
        assert.equal(
            winOne.querySelector("#mode-toggle-button").textContent,
            "Display",
            "Window 1 Edit mode must restore"
        );

        assert.equal(
            winTwo.querySelector(`#${winTwo.dataset.windowId}-doc-id-badge`).textContent,
            TASK_TEMPLATE_ENTITY_ID,
            "Window 2 must restore its active document"
        );
        assert.equal(
            winTwo.querySelector(".workspace-scroll").scrollTop,
            240,
            "Window 2 scrollTop must restore"
        );
        assert.equal(
            winTwo.querySelector(".tile-drawer-right").hidden,
            false,
            "Window 2 Right drawer open state must restore"
        );
        assert.equal(
            winTwo.querySelector(
                '.tile-drawer-view-pane[data-drawer-view-id="blocks-outline"] input'
            )?.value,
            "list",
            "Window 2 Right drawer outline filter must restore"
        );

        // Open app-log window and confirm its filter state and last Shell-toggled Left drawer state restored independently.
        doc.querySelector('.tile-ribbon-btn[data-type-id="app-log:log-viewer"]').dispatchEvent({
            type: "click",
        });
        await flushMicrotasks();
        const restoredLogWin = doc.querySelector('.tile-window[data-type-id="app-log:log-viewer"]');
        assert.equal(
            restoredLogWin.querySelector(".tile-drawer-left").hidden,
            false,
            "reopening app-log after restart must inherit its last Shell-toggled Left drawer open state"
        );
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
        const globalObj = session.globalObject;

        // Customize Vault A: open Core architecture in a second tiled window and resize Window 1 left drawer.
        expandFileTreeFolder(doc, "projects");
        doc.querySelector(`[data-entity-id="${CORE_DESIGN_ENTITY_ID}"]`).dispatchEvent({
            ctrlKey: true,
            type: "click",
        });
        await flushMicrotasks();
        const leftHandle = doc.querySelector(".tile-drawer-resize-left");
        leftHandle.dispatchEvent({ button: 0, clientX: 280, clientY: 200, pointerId: 1, type: "pointerdown" });
        globalObj.dispatchEvent({ clientX: 360, clientY: 200, pointerId: 1, type: "pointermove" });
        globalObj.dispatchEvent({ clientX: 360, clientY: 200, pointerId: 1, type: "pointerup" });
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

        // Vault A saved state must exist; Vault B starts fresh with default drawer width and 1 window.
        assert.ok(transport.vaults.get("/tmp/vault-a").state.plugins["app-docs"]);
        assert.equal(
            doc.querySelector(".tile-window").style.getPropertyValue("--tile-left-drawer-width"),
            "228px",
            "Vault B must not inherit Vault A drawer widths"
        );

        // Customize Vault B: open Task template in a second tiled window.
        expandFileTreeFolder(doc, "templates");
        doc.querySelector(`[data-entity-id="${TASK_TEMPLATE_ENTITY_ID}"]`).dispatchEvent({
            ctrlKey: true,
            type: "click",
        });
        await flushMicrotasks();

        // Switch back to Vault A -> restores Vault A's 2 tiled windows and 308px drawer width.
        doc.getElementById("ribbon-vault-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const vaultAItem = [...doc.getElementById("vault-switcher-popover").querySelectorAll("button")].find(
            (btn) => btn.textContent.includes("Vault A")
        );
        vaultAItem.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(doc.querySelectorAll('.tile-window[data-type-id="app-docs:documents"]').length, 2);
        assert.equal(
            doc.querySelector(".tile-window").style.getPropertyValue("--tile-left-drawer-width"),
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
            transport.vaults.get("/tmp/vault-b").state.plugins["app-docs"],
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
            doc.querySelectorAll('.tile-window[data-type-id="app-docs:documents"]').length,
            1,
            "disabled vault must start with default single window"
        );
        assert.equal(
            doc.querySelector(".tile-window").style.getPropertyValue("--tile-left-drawer-width"),
            "228px"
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
        assert.ok(transport.vaults.get("/tmp/vault-a").state.plugins["app-docs"]);
    } finally {
        restart.app.dispose();
    }
});

test("reconcileAppBaseWorkspaceState survives external .nom moves via stable ID, prunes deleted targets, drops emptied windows, and falls back when empty", () => {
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
        vaultFolders: ["archive", "archive/2026", "orphan-parent/child"],
    };

    const reconciled = reconcileAppBaseWorkspaceState(
        {
            expandedFolders: [
                "archive/2026",
                "archive",
                "deleted-folder",
                "orphan-parent/child",
            ],
            explorer: { filterDirective: "document", searchQuery: "arch" },
            windows: {
                "win-1": {
                    rightPanelFilters: { backlinks: "arch", outgoing: "", outline: "" },
                    view: {
                        editMode: true,
                        entityId: CORE_DESIGN_ENTITY_ID,
                        history: ["dElEtEd001", CORE_DESIGN_ENTITY_ID],
                        historyIndex: 1,
                        kind: "entity",
                        rawMode: false,
                        relativePath: "projects/Core architecture.nom",
                        scrollTop: 180,
                    },
                },
                "win-2": {
                    rightPanelFilters: { backlinks: "", outgoing: "", outline: "" },
                    view: { kind: "vault_file", vaultFilePath: "scratch/deleted.txt" },
                },
            },
        },
        catalog
    );

    assert.ok(reconciled);
    assert.equal(reconciled.windows["win-2"], undefined, "emptied window entry must be dropped");
    assert.equal(reconciled.windows["win-1"].view.entityId, CORE_DESIGN_ENTITY_ID);
    assert.deepEqual(reconciled.windows["win-1"].view.history, [CORE_DESIGN_ENTITY_ID]);
    assert.equal(reconciled.windows["win-1"].view.historyIndex, 0);
    assert.equal(reconciled.windows["win-1"].rightPanelFilters.backlinks, "arch");
    assert.deepEqual(
        reconciled.expandedFolders,
        ["archive", "archive/2026"],
        "Reconciliation must retain valid ancestor-closed expanded folders shallow-first and prune orphans/deleted paths"
    );

    // Oversized untrusted expandedFolders arrays are strictly bounded and non-strings ignored.
    const hugeFolders = Array.from({ length: 600 }, (_, index) => `dir-${String(index).padStart(4, "0")}`);
    const boundedReconciled = reconcileAppBaseWorkspaceState(
        {
            expandedFolders: [null, 42, "a".repeat(3000), ...hugeFolders],
            windows: {
                "win-1": {
                    view: { entityId: CORE_DESIGN_ENTITY_ID, kind: "entity" },
                },
            },
        },
        {
            entityLookup,
            vaultFiles: catalog.vaultFiles,
            vaultFolders: hugeFolders,
        }
    );
    assert.ok(boundedReconciled);
    assert.equal(
        boundedReconciled.expandedFolders.length,
        512,
        "Reconciled expandedFolders must enforce MAX_EXPANDED_FOLDERS = 512"
    );

    // When all saved window views point to deleted targets, reconciliation returns null to trigger resetToDefault.
    const emptyResult = reconcileAppBaseWorkspaceState(
        {
            windows: {
                "win-1": {
                    view: { entityId: "mIsSiNg001", kind: "entity", relativePath: "Missing.nom" },
                },
            },
        },
        catalog
    );
    assert.equal(emptyResult, null);
});

test("missing/disabled active window plugin and canRestore=false fall back cleanly without erasing inactive plugin state", async () => {
    const extPluginDescriptor = {
        active: true,
        enabled: true,
        id: "ext-board",
        name: "Board",
        origin: "core",
        permissions: [],
        required: false,
        riskLevel: "medium",
        status: "active",
        ui: { entry: "ui/board.js", styles: null, tagName: null },
        uiSlots: [
            {
                default: false,
                icon: "template",
                id: "view",
                order: 30,
                placement: "top",
                region: "window",
                title: "Board",
                windowMode: "single",
            },
        ],
        wasmMode: "none",
    };

    const restoredSnapshots = [];
    let openOnlyBoardFromUser = null;
    const extBoardModule = {
        activate(context) {
            let boardColumn = "todo";
            const disposeWin = context.shell.mountWindowSlot("view", ({ container }) => {
                const div = container.ownerDocument.createElement("div");
                div.id = "ext-board-surface";
                div.textContent = `Board: ${boardColumn}`;
                container.replaceChildren(div);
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
            openOnlyBoardFromUser = async () => {
                boardColumn = "done";
                context.state.markDirty();
                context.shell.spawnWindow("ext-board:view");
                for (const win of context.shell.getOpenWindows()) {
                    if (win.typeId !== "ext-board:view") {
                        await context.shell.closeWindow(win.windowId);
                    }
                }
            };
            return {
                dispose() {
                    disposeState();
                    disposeWin();
                },
            };
        },
    };

    const transport = createMultiVaultWorkspaceTransport({
        extraPlugins: [extPluginDescriptor],
        loggingEnabled: true,
    });

    // Session 1: user opens ext-board window (closing app-base) and persists its state slice.
    const sessionOne = mountFullSession(transport, {
        "mock-plugin://ext-board/ui/board.js": extBoardModule,
    });
    try {
        await sessionOne.app.ready;
        await flushMicrotasks();
        await openOnlyBoardFromUser();
        await flushMicrotasks();
        assert.ok(sessionOne.doc.getElementById("ext-board-surface"));
    } finally {
        sessionOne.app.dispose();
        await flushMicrotasks();
    }

    assert.equal(
        transport.vaults.get("/tmp/vault-a").state.shell.data.windows[0].typeId,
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
            sessionTwo.doc.querySelector('.tile-window[data-type-id="app-docs:documents"]'),
            "Shell must fall back cleanly to default app-base window"
        );
        assert.ok(
            transport.loggedEvents.some(
                (entry) =>
                    entry.level === "warn" &&
                    entry.event === "shell.session_state.window_fallback"
            ),
            "window fallback must log warning"
        );
        // Trigger a new app-base save and ensure ext-board's persisted slice remains intact on disk.
        expandFileTreeFolder(sessionTwo.doc, "projects");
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

    // Also verify app-log canRestore() === false falls back to default window when logging is disabled.
    transport.setLoggingEnabled(false);
    transport.vaults.get("/tmp/vault-a").state.shell = createV2SingleWindowShellEntry({
        icon: "logs",
        pluginId: "app-log",
        title: "Diagnostic logs",
        typeId: "app-log:log-viewer",
    });
    const sessionThree = mountFullSession(transport);
    try {
        await sessionThree.app.ready;
        await flushMicrotasks();
        assert.equal(sessionThree.doc.getElementById("app-log-viewer"), null);
        assert.ok(sessionThree.doc.querySelector('.tile-window[data-type-id="app-docs:documents"]'));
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
        origin: "core",
        permissions: [],
        required: false,
        riskLevel: "medium",
        status: "active",
        ui: { entry: "ui/entry.js", styles: null, tagName: null },
        uiSlots: [{ id: `${id}:status`, order: 10, region: "top_bar", title: id }],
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

test("compact Android viewport preserves saved desktop tiled state without overwriting and bare skeleton mode preserves saved plugin state", async () => {
    const transport = createSkeletonTransport();
    const savedDesktopShell = createV2SingleWindowShellEntry({
        drawerState: { leftOpen: true, leftWidthPx: 344, rightOpen: true, rightWidthPx: 312 },
    });
    await transport.saveWorkspaceStateBatch({
        expectedVaultEpoch: null,
        plugins: { "app-base": { data: { windows: { "win-1": { view: { kind: "empty" } } } }, version: APP_BASE_STATE_VERSION } },
        shell: {
            data: savedDesktopShell.data,
            version: SHELL_WORKSPACE_STATE_VERSION,
        },
    });
    transport.getWindowState = async () => ({
        available: false,
        decorated: true,
        frameMode: "native",
        maximized: false,
        platform: "android",
    });

    // Mount bare skeleton mode (0 plugins) on Android mobile viewport.
    const doc = createMockDocumentFromIndexHtml();
    const app = mountShellApp({
        documentObject: doc,
        globalObject: createDesktopGlobal(390, 844),
        sessionStateDebounceMs: 0,
        transport,
    });
    try {
        await app.ready;
        await flushMicrotasks();
        assert.equal(doc.getElementById("app-shell").dataset.breakpoint, "mobile");
        assert.equal(doc.getElementById("app-shell").dataset.effectiveMode, "maximized-auto");
    } finally {
        app.dispose();
        await flushMicrotasks();
    }

    const stored = transport.workspaceStateByVault.get("/tmp/demo-vault");
    assert.equal(
        stored.shell.data.windows[0].drawerState.leftWidthPx,
        344,
        "compact bare-skeleton session must preserve saved desktop shell layout untouched"
    );
    assert.deepEqual(
        stored.plugins["app-base"].data,
        { windows: { "win-1": { view: { kind: "empty" } } } },
        "bare skeleton mode must never clobber saved plugin state"
    );
});

test("late app-base activation against an open vault restores saved window view instead of wiping state", async () => {
    const transport = createMultiVaultWorkspaceTransport({ loggingEnabled: false });
    transport.vaults.get("/tmp/vault-a").state = {
        plugins: {
            "app-docs": {
                data: {
                    expandedFolders: [],
                    explorer: { filterDirective: "all", searchQuery: "" },
                    windows: {
                        "win-1": {
                            rightPanelFilters: { backlinks: "", outgoing: "", outline: "" },
                            view: {
                                editMode: false,
                                entityId: CORE_DESIGN_ENTITY_ID,
                                history: [WELCOME_ENTITY_ID, CORE_DESIGN_ENTITY_ID],
                                historyIndex: 1,
                                kind: "entity",
                                rawMode: false,
                                scrollTop: 180,
                                vaultFilePath: null,
                            },
                        },
                    },
                },
                updatedUtc: "2026-12-21T00:00:00Z",
                version: APP_BASE_STATE_VERSION,
            },
        },
        shell: createV2SingleWindowShellEntry(),
    };

    // Simulate reload of app-docs while vault-a is already open by bumping packageSha256 via core:plugins:changed.
    let appBaseSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    let eventHandler = null;
    const baseListPlugins = transport.listPlugins.bind(transport);
    transport.listPlugins = async () => {
        const list = await baseListPlugins();
        return list.map((plugin) =>
            plugin.id === "app-docs" ? { ...plugin, packageSha256: appBaseSha } : plugin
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
            if (url.startsWith("mock-plugin://app-docs/ui/app-docs.js")) {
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
            transport.vaults.get("/tmp/vault-a").state.plugins["app-docs"],
            "late app-docs activation must not delete its own saved state on disk"
        );
        assert.equal(
            session.doc.getElementById("doc-id-badge")?.textContent,
            CORE_DESIGN_ENTITY_ID,
            "saved window document must survive late reactivation"
        );
    } finally {
        session.app.dispose();
    }
});

test("batch save failure isolates bad plugin so Shell and healthy sibling persist without poisoning cache", async () => {
    const savedShellEntries = [];
    const savedPluginEntries = new Map();
    const loggedWarnings = [];
    const state = {
        activeVaultEpoch: 2,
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

    const workspaceStore = createStubWorkspaceStore();
    const controller = createShellSessionStateController({
        debounceMs: 0,
        emit() {},
        ensureDefaultWindowOpen() {},
        reconcileShellView() {},
        settingsController: { setRestoreWorkspaceState() {} },
        state,
        workspaceStore,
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
        activeVaultEpoch: 1,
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

    const workspaceStore = createStubWorkspaceStore();
    const controller = createShellSessionStateController({
        debounceMs: 5,
        emit() {},
        ensureDefaultWindowOpen() {},
        reconcileShellView() {},
        settingsController: { setRestoreWorkspaceState() {} },
        state,
        workspaceStore,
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
    await new Promise((resolve) => setTimeout(resolve, 65));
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

    const globalObject = createDesktopGlobal(1400, 900);
    const session = mountFullSession(transport, {}, { globalObject, sessionStateDebounceMs: 5000 });
    try {
        await session.app.ready;
        await flushMicrotasks();

        // Trigger a debounced mutation (5000 ms timer) and immediately send native close request.
        expandFileTreeFolder(session.doc, "projects");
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
        expandFileTreeFolder(session.doc, "templates");
        session.doc
            .querySelector(`[data-entity-id="${TASK_TEMPLATE_ENTITY_ID}"]`)
            .dispatchEvent({ ctrlKey: true, type: "click" });
        await flushMicrotasks();
        globalObject.dispatchEvent({ type: "beforeunload" });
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
                    expandedFolders: [],
                    explorer: { filterDirective: "all", searchQuery: "" },
                    windows: {
                        "win-1": {
                            rightPanelFilters: { backlinks: "", outgoing: "", outline: "" },
                            view: {
                                editMode: false,
                                entityId: null,
                                history: [],
                                historyIndex: -1,
                                kind: "vault_file",
                                rawMode: false,
                                scrollTop: 0,
                                vaultFilePath: "files/report.bin",
                            },
                        },
                    },
                },
                updatedUtc: "2026-12-21T00:00:00Z",
                version: APP_BASE_STATE_VERSION,
            },
        },
        shell: createV2SingleWindowShellEntry(),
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

test("restored window applies saved scrollTop and same-window navigation resets scrollTop", async () => {
    // Pure model verification: navigating an existing window resets scrollTop to 0.
    const model = createWorkspaceState();
    ensureWindowPane(model, "win-1");
    openEntityInWorkspace(model, WELCOME_ENTITY_ID, { paneId: "win-1" });
    model.panes["win-1"].scrollTop = 420;
    openEntityInWorkspace(model, CORE_DESIGN_ENTITY_ID, { paneId: "win-1" });
    assert.equal(model.panes["win-1"].scrollTop, 0, "navigating entity must reset scrollTop");
    model.panes["win-1"].scrollTop = 310;
    navigateWindowHistory(model, -1, "win-1");
    assert.equal(model.panes["win-1"].scrollTop, 0, "history navigation must reset scrollTop");
    model.panes["win-1"].scrollTop = 190;
    openVaultFileInWorkspace(model, "notes/readme.txt", { paneId: "win-1" });
    assert.equal(model.panes["win-1"].scrollTop, 0, "opening vault file must reset scrollTop");

    // End-to-end restore applies saved scrollTop to each restored tiled window.
    const transport = createMultiVaultWorkspaceTransport({ loggingEnabled: false });
    transport.vaults.get("/tmp/vault-a").state = {
        plugins: {
            "app-base": {
                data: {
                    expandedFolders: [],
                    explorer: { filterDirective: "all", searchQuery: "" },
                    windows: {
                        "win-1": {
                            rightPanelFilters: { backlinks: "", outgoing: "", outline: "" },
                            view: {
                                editMode: false,
                                entityId: WELCOME_ENTITY_ID,
                                history: [WELCOME_ENTITY_ID],
                                historyIndex: 0,
                                kind: "entity",
                                rawMode: false,
                                scrollTop: 95,
                                vaultFilePath: null,
                            },
                        },
                    },
                },
                updatedUtc: "2026-12-21T00:00:00Z",
                version: APP_BASE_STATE_VERSION,
            },
        },
        shell: createV2SingleWindowShellEntry(),
    };

    const session = mountFullSession(transport);
    try {
        await session.app.ready;
        await flushMicrotasks();

        const scrollContainer = session.doc.querySelector(".workspace-scroll");
        assert.equal(scrollContainer.scrollTop, 95);

        // Navigating to Core architecture inside the same window resets scrollTop to 0.
        expandFileTreeFolder(session.doc, "projects");
        session.doc
            .getElementById("document-list")
            .querySelector(`[data-entity-id="${CORE_DESIGN_ENTITY_ID}"]`)
            .dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            scrollContainer.scrollTop,
            0,
            "navigating to a different entity in the same window must reset scrollTop to 0"
        );
    } finally {
        session.app.dispose();
    }
});

test("reset saved state resets active providers, windows, and default layout without re-persisting", async () => {
    const transport = createMultiVaultWorkspaceTransport({ loggingEnabled: true });
    let customResetCount = 0;
    const extraPlugin = {
        active: true,
        enabled: true,
        id: "ext-custom",
        name: "Custom",
        origin: "core",
        permissions: [],
        required: false,
        riskLevel: "medium",
        status: "active",
        ui: { entry: "ui/entry.js", styles: null, tagName: null },
        uiSlots: [
            {
                default: false,
                icon: "plug",
                id: "custom-win",
                order: 50,
                placement: "top",
                region: "window",
                title: "Custom",
                windowMode: "single",
            },
        ],
        version: "0.1.0",
        wasmMode: "none",
    };
    transport.setExtraPlugins([extraPlugin]);
    transport.vaults.get("/tmp/vault-a").state = {
        plugins: {
            "ext-custom": { data: { page: 7 }, updatedUtc: "2026-12-21T00:00:00Z", version: 1 },
        },
        shell: createV2SingleWindowShellEntry({
            drawerState: { leftWidthPx: 360, rightWidthPx: 340 },
            icon: "plug",
            pluginId: "ext-custom",
            title: "Custom",
            typeId: "ext-custom:custom-win",
        }),
    };

    const extraModules = {
        "mock-plugin://ext-custom/ui/entry.js": {
            activate(context) {
                const unregWin = context.shell.mountWindowSlot("custom-win", ({ container }) => {
                    const node = context.documentObject.createElement("div");
                    node.id = "custom-win-root";
                    container.replaceChildren(node);
                    return () => {};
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
                        unregWin();
                    },
                };
            },
        },
    };

    const session = mountFullSession(transport, extraModules);
    try {
        await session.app.ready;
        await flushMicrotasks();

        assert.ok(session.doc.getElementById("custom-win-root"), "saved custom window should mount");
        session.doc
            .getElementById("settings-reset-workspace-state-button")
            .dispatchEvent({ type: "click" });
        await flushMicrotasks();

        assert.equal(customResetCount, 1, "reset saved state must invoke provider.resetToDefault()");
        assert.equal(
            session.doc.getElementById("custom-win-root"),
            null,
            "reset saved state must close custom window and restore default Core window"
        );
        assert.ok(
            session.doc.querySelector('.tile-window[data-type-id="app-docs:documents"]'),
            "reset saved state must open default app-base window"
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

test("shell restores plugin providers and awaits app-log vault:opened before finalizing fallback window", async () => {
    const events = [];
    const transport = createMultiVaultWorkspaceTransport({ loggingEnabled: true });
    const extraPlugin = {
        active: true,
        enabled: true,
        id: "ext-ordered",
        name: "Ordered",
        origin: "core",
        permissions: [],
        required: false,
        riskLevel: "medium",
        status: "active",
        ui: { entry: "ui/entry.js", styles: null, tagName: null },
        uiSlots: [
            {
                default: false,
                icon: "plug",
                id: "ordered-win",
                order: 60,
                placement: "top",
                region: "window",
                title: "Ordered",
                windowMode: "single",
            },
        ],
        version: "0.1.0",
        wasmMode: "none",
    };
    transport.setExtraPlugins([extraPlugin]);
    transport.vaults.get("/tmp/vault-a").state = {
        plugins: {
            "ext-ordered": { data: { ready: true }, updatedUtc: "2026-12-21T00:00:00Z", version: 1 },
        },
        shell: createV2SingleWindowShellEntry({
            icon: "plug",
            pluginId: "ext-ordered",
            title: "Ordered",
            typeId: "ext-ordered:ordered-win",
        }),
    };

    const extraModules = {
        "mock-plugin://ext-ordered/ui/entry.js": {
            activate(context) {
                const unregWin = context.shell.mountWindowSlot("ordered-win", ({ container }) => {
                    events.push("window:mount");
                    const node = context.documentObject.createElement("div");
                    node.id = "ordered-win-node";
                    container.replaceChildren(node);
                    return () => {};
                });
                const unregState = context.state.registerProvider({
                    capture: () => ({ ready: true }),
                    restore() {
                        events.push("provider:restore");
                        return true;
                    },
                    version: 1,
                });
                return {
                    dispose() {
                        unregState();
                        unregWin();
                    },
                };
            },
        },
    };

    const session = mountFullSession(transport, extraModules);
    try {
        await session.app.ready;
        await flushMicrotasks();
        assert.ok(events.includes("window:mount"));
        assert.ok(events.includes("provider:restore"));
        assert.ok(session.doc.getElementById("ordered-win-node"));
    } finally {
        session.app.dispose();
    }

    // Also verify app-log vault:opened config reload flipping enabled=true -> false closes app-log and restores default app-base window.
    const logTransport = createMultiVaultWorkspaceTransport({ loggingEnabled: true });
    let readCount = 0;
    const origPluginSettingsGet = logTransport.pluginSettingsGet.bind(logTransport);
    logTransport.pluginSettingsGet = async (request) => {
        const scope = request?.scope;
        const key = request?.key ?? null;
        const view = request?.view ?? "effective";
        if (scope?.kind === "global" && scope.name === "logging") {
            readCount += 1;
            // First read during plugin activate sees enabled=true; second read during vault:opened sees enabled=false!
            const enabledNow = readCount === 1;
            const entries = { enabled: enabledNow, include_plugins: true, level: "debug" };
            if (key !== null) {
                return { entries: {}, value: Object.hasOwn(entries, key) ? entries[key] : null, view };
            }
            return { entries, value: null, view };
        }
        return origPluginSettingsGet(request);
    };
    logTransport.vaults.get("/tmp/vault-a").state = {
        plugins: {},
        shell: createV2SingleWindowShellEntry({
            icon: "logs",
            pluginId: "app-log",
            title: "Diagnostic logs",
            typeId: "app-log:log-viewer",
        }),
    };

    const logSession = mountFullSession(logTransport);
    try {
        await logSession.app.ready;
        await flushMicrotasks();
        assert.equal(
            logSession.doc.getElementById("log-viewer-console"),
            null,
            "awaited app-log vault:opened reload must close app-log window when disabled"
        );
        assert.ok(
            logSession.doc.querySelector('.tile-window[data-type-id="app-docs:documents"]'),
            "closing last window during vault:opened must fall back to default app-base window"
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
        origin: "core",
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
        // Disable via Settings UI, then echo core:settings:changed -> event emitted once.
        toggle.checked = false;
        toggle.dispatchEvent({ type: "change" });
        await flushMicrotasks();
        coreEventListener?.({
            event: {
                bucket: "vault_local",
                keys: ["restore_workspace_state"],
                scope: { kind: "global", name: "app" },
                type: "settings_changed",
            },
            seq: 20,
            source: "ui",
            vaultEpoch: 1,
        });
        await flushMicrotasks();

        // Re-enable externally via core:settings:changed -> must capture & flush AND re-initialize cache.
        transport.vaults.get("/tmp/vault-a").restoreEnabled = true;
        coreEventListener?.({
            event: {
                bucket: "vault_local",
                keys: ["restore_workspace_state"],
                scope: { kind: "global", name: "app" },
                type: "settings_changed",
            },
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
            emit() {},
            ensureDefaultWindowOpen() {},
            reconcileShellView() {},
            settingsController: { setRestoreWorkspaceState() {} },
            state: {
                activeVaultEpoch: 1,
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
            workspaceStore: createStubWorkspaceStore(),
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
        shell: { createIcon: () => doc.createElement("span"), notify() {} },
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
    const mockWindowShell = {
        activateDrawerView() {},
        close() {},
        focus() {},
        getMetrics: () => ({ drawerMode: "docked", height: 600, sizeClass: "wide", width: 900 }),
        onBeforeClose: () => () => {},
        onExternalFileDrop: () => () => {},
        registerDrawerView: () => () => {},
        setDirty() {},
        setDrawerOpen() {},
        setHeaderActions() {},
        setHeaderBadge() {},
        setTitle() {},
    };
    const unmount = viewer.mount({
        container,
        signal: new AbortController().signal,
        windowId: "win-log",
        windowShell: mockWindowShell,
        workspaceId: 1,
    });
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

    const state = {
        activeVaultEpoch: 1,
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
                    shell: createV2SingleWindowShellEntry({
                        pluginId: "ext-a",
                        title: "Ext A",
                        typeId: "ext-a:view",
                    }),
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

    const workspaceStore = createStubWorkspaceStore();
    const controller = createShellSessionStateController({
        debounceMs: 15,
        emit() {},
        ensureDefaultWindowOpen() {},
        reconcileShellView() {},
        settingsController: { setRestoreWorkspaceState() {} },
        state,
        workspaceStore,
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
    await new Promise((resolve) => setTimeout(resolve, 75));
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
    const resetCallsBeforeFail = workspaceStore.getResetCalls();
    const failedReset = await controller.resetSavedState();
    assert.equal(failedReset, false);
    assert.equal(
        workspaceStore.getResetCalls(),
        resetCallsBeforeFail,
        "failed resetSavedState must not reset workspace store"
    );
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
    const unregisterBroken = brokenApi.registerProvider({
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
    unregisterBroken();
    await controller.restoreAllPendingPlugins();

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

test("monotonic activation token, serialized save/clear/reset, pending manual load, and disabled reset behave deterministically", async () => {
    const ops = [];
    let resolveVault1Load = null;
    let resolveVault2Load = null;
    let resolveFlush1 = null;
    let resolveFallbackLoad = null;
    let clearShouldSave = true;

    const state = {
        activeVaultEpoch: 1,
        loadedPlugins: new Map([
            ["p1", {}],
            ["p2", {}],
        ]),
        pluginDescriptors: new Map([
            ["p1", { active: true, id: "p1", origin: "core" }],
            ["p2", { active: true, id: "p2", origin: "core" }],
        ]),
        restoreWorkspaceState: true,
        transport: {
            async clearWorkspaceState() {
                ops.push("clearWorkspaceState");
                return { saved: clearShouldSave };
            },
            getWorkspaceState() {
                if (state.activeVaultEpoch === 1 && resolveVault1Load === "defer") {
                    return new Promise((resolve) => {
                        resolveVault1Load = resolve;
                    });
                }
                if (state.activeVaultEpoch === 2 && resolveVault2Load === "defer") {
                    return new Promise((resolve) => {
                        resolveVault2Load = resolve;
                    });
                }
                return Promise.resolve({
                    enabled: true,
                    plugins: {
                        p1: { data: { epoch: state.activeVaultEpoch }, updatedUtc: null, version: 1 },
                        p2: { data: { epoch: state.activeVaultEpoch }, updatedUtc: null, version: 1 },
                    },
                    shell: null,
                    vaultEpoch: state.activeVaultEpoch,
                    vaultId: `v-${state.activeVaultEpoch}`,
                });
            },
            async pluginClearWorkspaceState(pluginId) {
                ops.push(`pluginClear:${pluginId}`);
                return { saved: true };
            },
            pluginGetWorkspaceState(pluginId) {
                ops.push(`pluginGet:${pluginId}`);
                if (resolveFallbackLoad === "defer") {
                    return new Promise((resolve) => {
                        resolveFallbackLoad = resolve;
                    });
                }
                return Promise.resolve({ data: { fromFallback: true }, updatedUtc: null, version: 1 });
            },
            async pluginSaveWorkspaceState(pluginId, _version, data) {
                ops.push(`pluginSave:${pluginId}:${JSON.stringify(data)}`);
                return { saved: true };
            },
            saveWorkspaceStateBatch(batch) {
                ops.push(`batch:start:${JSON.stringify(batch.plugins ?? {})}`);
                if (resolveFlush1 === "defer") {
                    return new Promise((resolve) => {
                        resolveFlush1 = () => {
                            ops.push("batch:done");
                            resolve({ saved: true });
                        };
                    });
                }
                ops.push("batch:done");
                return Promise.resolve({ saved: true });
            },
        },
        vaultSnapshot: { vaultPath: "/tmp/v1" },
    };

    const workspaceStore = createStubWorkspaceStore();
    let reconcileCalls = 0;
    const controller = createShellSessionStateController({
        debounceMs: 50,
        emit() {},
        ensureDefaultWindowOpen() {},
        reconcileShellView() {
            reconcileCalls += 1;
        },
        settingsController: { setRestoreWorkspaceState() {} },
        state,
        workspaceStore,
    });

    // 1. Overlapping prepareForOpenVault: aborted Vault 1 must NOT clear Vault 2's activation token.
    resolveVault1Load = "defer";
    const prep1 = controller.prepareForOpenVault();
    state.activeVaultEpoch = 2;
    resolveVault2Load = "defer";
    const prep2 = controller.prepareForOpenVault();

    // Abort Vault 1 while Vault 2 is still loading.
    resolveVault1Load({ enabled: true, plugins: {}, shell: null, vaultEpoch: 1, vaultId: "v-1" });
    await prep1;

    let p1Restores = [];
    let p2Restores = [];
    let p1Resets = 0;
    let p1Alive = true;
    const p1Api = controller.createPluginStateApi(
        { id: "p1", origin: "core" },
        new Set(),
        () => p1Alive
    );
    const p2Api = controller.createPluginStateApi(
        { id: "p2", origin: "core" },
        new Set(),
        () => true
    );
    p1Api.registerProvider({
        capture: () => ({ v: "old-batch" }),
        resetToDefault() {
            p1Resets += 1;
        },
        restore(saved) {
            p1Restores.push(saved.data.epoch);
            return true;
        },
        version: 1,
    });
    // Attempting manual runRestore while Vault 2 prepareForOpenVault is still loading must NOT stamp restoredVaultEpoch!
    assert.equal(await p1Api.runRestore(), false);
    assert.deepEqual(p1Restores, []);

    resolveVault2Load({
        enabled: true,
        plugins: {
            p1: { data: { epoch: 2 }, updatedUtc: null, version: 1 },
            p2: { data: { epoch: 2 }, updatedUtc: null, version: 1 },
        },
        shell: null,
        vaultEpoch: 2,
        vaultId: "v-2",
    });
    await prep2;
    assert.equal(workspaceStore.getResetCalls(), 1, "applyShellLayoutState must not double-call resetToEmpty");
    assert.equal(reconcileCalls, 0, "applyShellLayoutState must not call redundant trailing reconcileShellView");

    // 2. restoreAllPendingPlugins aborts mid-loop when a new prepareForOpenVault starts across await.
    let resolveP1Restore = null;
    p1Api.registerProvider({
        capture: () => ({ v: "old-batch" }),
        resetToDefault() {
            p1Resets += 1;
        },
        restore(saved) {
            p1Restores.push(saved.data.epoch);
            if (saved.data.epoch === 2) {
                return new Promise((resolve) => {
                    resolveP1Restore = () => resolve(true);
                });
            }
            return true;
        },
        version: 1,
    });
    p2Api.registerProvider({
        capture: () => ({ v: "p2" }),
        restore(saved) {
            p2Restores.push(saved.data.epoch);
            return true;
        },
        version: 1,
    });
    const restoreAllPromise = controller.restoreAllPendingPlugins();
    await flushMicrotasks();
    assert.equal(typeof resolveP1Restore, "function");

    // Start Vault 3 prepare while p1's restore is pending -> p2 must NOT be restored for epoch 2!
    state.activeVaultEpoch = 3;
    const prep3 = controller.prepareForOpenVault();
    resolveP1Restore();
    await Promise.all([restoreAllPromise, prep3]);
    assert.deepEqual(p2Restores, [], "p2 must not restore for stale epoch 2 after Vault 3 started activating");
    await controller.restoreAllPendingPlugins();
    assert.deepEqual(p2Restores, [3], "p2 must still restore cleanly for Vault 3");

    // 3. load() checks pendingManualPayloads first before cachedSnapshot.
    await p1Api.save({ manualPending: 42 }, { immediate: false });
    const pendingLoaded = await p1Api.load();
    assert.deepEqual(pendingLoaded?.data, { manualPending: 42 });

    // 4. Immediate save() and clear() serialize behind an in-flight flush so older batch cannot win.
    ops.length = 0;
    resolveFlush1 = "defer";
    p1Api.markDirty();
    const inFlightFlush = controller.flush({ immediate: true });
    const immediateSave = p1Api.save({ fresh: true });
    const immediateClear = p1Api.clear();
    await flushMicrotasks();
    assert.deepEqual(
        ops,
        ['batch:start:{"p1":{"data":{"manualPending":42},"version":1}}'],
        "immediate save and clear must wait for in-flight flush"
    );
    resolveFlush1();
    await Promise.all([inFlightFlush, immediateSave, immediateClear]);
    assert.deepEqual(ops, [
        'batch:start:{"p1":{"data":{"manualPending":42},"version":1}}',
        "batch:done",
        'pluginSave:p1:{"fresh":true}',
        "pluginClear:p1",
    ]);
    assert.equal(await p1Api.load(), null, "clear after serialized flush must leave cache cleared");

    // 5. resetSavedState awaits in-flight flush before calling clearWorkspaceState.
    ops.length = 0;
    resolveFlush1 = "defer";
    p1Api.markDirty();
    const flushBeforeReset = controller.flush({ immediate: true });
    const resetPromise = controller.resetSavedState();
    await flushMicrotasks();
    assert.equal(ops.includes("clearWorkspaceState"), false, "resetSavedState must await in-flight flush");
    resolveFlush1();
    const [flushedOk, resetOk] = await Promise.all([flushBeforeReset, resetPromise]);
    assert.equal(flushedOk, true);
    assert.equal(resetOk, true);
    assert.deepEqual(ops, [
        'batch:start:{"p1":{"data":{"v":"old-batch"},"version":1}}',
        "batch:done",
        "clearWorkspaceState",
    ]);
    assert.equal(
        await p1Api.load(),
        null,
        "invalidated in-flight flush must not resurrect cleared plugin entry in cache"
    );

    // 6. resetSavedState still works when restore_workspace_state is disabled (cachedVaultEpoch === -1).
    controller.setEnabled(false);
    const resetsBeforeDisabledReset = p1Resets;
    const disabledResetOk = await controller.resetSavedState();
    assert.equal(disabledResetOk, true, "resetSavedState must succeed even when restore is disabled");
    assert.equal(p1Resets, resetsBeforeDisabledReset + 1);

    // 7. Fallback pluginGetWorkspaceState in load() guards captured targetEpoch and isAlive().
    controller.setEnabled(true);
    controller.clearVaultContext();
    state.vaultSnapshot = { vaultPath: "/tmp/v3" };
    resolveFallbackLoad = "defer";
    const fallbackPromise = p1Api.load();
    state.activeVaultEpoch = 4;
    resolveFallbackLoad({ data: { staleFallback: true }, updatedUtc: null, version: 1 });
    assert.equal(
        await fallbackPromise,
        null,
        "fallback pluginGetWorkspaceState must discard result when vault epoch changed"
    );

    resolveFallbackLoad = "defer";
    const deadFallbackPromise = p1Api.load();
    p1Alive = false;
    resolveFallbackLoad({ data: { deadFallback: true }, updatedUtc: null, version: 1 });
    assert.equal(
        await deadFallbackPromise,
        null,
        "fallback pluginGetWorkspaceState must discard result when plugin became dead"
    );
    controller.dispose();
});

test("vault lifecycle guards triggerRebuildIndex, handleRestoreWorkspaceStateChange, handleResetWorkspaceState, and parallelizes activateVaultSnapshot RPCs", async () => {
    const notifications = [];
    const emitted = [];
    const setEnabledCalls = [];
    const startedRpcOrder = [];
    const resolvers = {};
    let resolveRebuild = null;
    let resolveSetConfig = null;
    let resetReturns = false;

    const state = {
        activeVaultEpoch: 1,
        disposed: false,
        lastCoreEventSeq: 0,
        openingVaultPath: null,
        openingVaultToken: null,
        restoreWorkspaceState: true,
        transport: {
            getSettings() {
                startedRpcOrder.push("getSettings");
                return new Promise((resolve) => {
                    resolvers.getSettings = () =>
                        resolve({
                            device: { global: {}, plugins: {} },
                            effective: { global: {}, plugins: {} },
                        });
                });
            },
            getRuntimeStatus() {
                startedRpcOrder.push("getRuntimeStatus");
                return new Promise((resolve) => {
                    resolvers.getRuntimeStatus = () => resolve({ eventSeq: 5, vaultEpoch: 2 });
                });
            },
            rebuildIndex() {
                return new Promise((resolve) => {
                    resolveRebuild = resolve;
                });
            },
            settingsSet() {
                return new Promise((resolve) => {
                    resolveSetConfig = resolve;
                });
            },
        },
        vaultSnapshot: { stats: { entityCount: 1 }, vaultPath: "/tmp/v1" },
        vaultTransitionGeneration: 1,
    };

    const lifecycle = createShellVaultLifecycle({
        async emitAsync(topic, payload) {
            emitted.push({ payload, topic });
        },
        getEventController: () => ({ applyConfigSnapshotToShell() {} }),
        getPluginManager: () => ({
            async reconcileUiPlugins() {},
        }),
        getSessionStateController: () => ({
            async captureAndFlushAll() {
                return true;
            },
            async flush() {
                return true;
            },
            async prepareForOpenVault() {},
            async resetSavedState() {
                return resetReturns;
            },
            async restoreAllPendingPlugins() {},
            setEnabled(value) {
                setEnabledCalls.push(value);
            },
        }),
        getSettingsController: () => ({
            refreshFileHandlers() {
                startedRpcOrder.push("refreshFileHandlers");
                return new Promise((resolve) => {
                    resolvers.refreshFileHandlers = () => resolve([]);
                });
            },
            refreshPluginsList() {
                startedRpcOrder.push("refreshPluginsList");
                return new Promise((resolve) => {
                    resolvers.refreshPluginsList = () => resolve([]);
                });
            },
            setExternalPluginsPath() {},
            setRestoreWorkspaceState() {},
        }),
        getVaultController: () => ({
            refreshVaults() {
                startedRpcOrder.push("refreshVaults");
                return new Promise((resolve) => {
                    resolvers.refreshVaults = () => resolve({ vaults: [] });
                });
            },
            setVaultPath() {},
        }),
        notify(message, tone) {
            notifications.push({ message, tone });
        },
        state,
    });

    // 1. handleResetWorkspaceState must NOT show success toast when resetSavedState() returns false.
    await lifecycle.handleResetWorkspaceState();
    assert.deepEqual(notifications, []);
    resetReturns = true;
    await lifecycle.handleResetWorkspaceState();
    assert.equal(notifications.length, 1);

    // 2. triggerRebuildIndex aborts cleanly when vault epoch changes mid-await.
    notifications.length = 0;
    const rebuildPromise = lifecycle.triggerRebuildIndex();
    state.activeVaultEpoch = 2;
    resolveRebuild({ entityCount: 99 });
    assert.equal(await rebuildPromise, null);
    assert.equal(state.vaultSnapshot.stats.entityCount, 1);
    assert.deepEqual(emitted, []);
    assert.deepEqual(notifications, []);

    // 3. handleRestoreWorkspaceStateChange aborts cleanly when transition generation changes mid-await.
    const togglePromise = lifecycle.handleRestoreWorkspaceStateChange(false);
    state.vaultTransitionGeneration += 1;
    resolveSetConfig({});
    await togglePromise;
    assert.deepEqual(setEnabledCalls, []);
    assert.deepEqual(notifications, []);

    // 4. activateVaultSnapshot parallelizes read-only RPCs via Promise.all.
    const activatePromise = lifecycle.activateVaultSnapshot({
        entities: [],
        files: [],
        folders: [],
        stats: { entityCount: 0 },
        vaultPath: "/tmp/v2",
    });
    await flushMicrotasks();
    assert.deepEqual(
        [...startedRpcOrder].sort(),
        [
            "getRuntimeStatus",
            "getSettings",
            "refreshFileHandlers",
            "refreshPluginsList",
            "refreshVaults",
        ],
        "activateVaultSnapshot must issue read-only RPCs concurrently via Promise.all"
    );
    resolvers.getRuntimeStatus();
    resolvers.getSettings();
    resolvers.refreshVaults();
    resolvers.refreshPluginsList();
    resolvers.refreshFileHandlers();
    const activated = await activatePromise;
    assert.equal(activated?.vaultPath, "/tmp/v2");
});

test("session state gates dirty/deferred writes during vault activation, uses null-prototype plugin maps, serializes broken clears, and serves in-flight manual loads", async () => {
    const writeLog = [];
    let resolveBatchSave = null;
    let savedBatches = [];
    const state = {
        activeVaultEpoch: 1,
        loadedPlugins: new Map([
            ["plugin-a", {}],
            ["__proto__", {}],
        ]),
        pluginDescriptors: new Map([
            ["plugin-a", { active: true, enabled: true, id: "plugin-a", origin: "core", status: "active" }],
            ["__proto__", { active: true, enabled: true, id: "__proto__", origin: "core", status: "active" }],
        ]),
        restoreWorkspaceState: true,
        transport: {
            async getWorkspaceState() {
                return {
                    enabled: true,
                    plugins: {
                        "broken-plugin": { data: { bad: true }, updatedUtc: null, version: 1 },
                        "plugin-a": { data: { step: 1 }, updatedUtc: null, version: 1 },
                    },
                    shell: null,
                    vaultEpoch: 1,
                    vaultId: "v1",
                };
            },
            async pluginClearWorkspaceState(pluginId) {
                writeLog.push(`clear-start:${pluginId}`);
                await flushMicrotasks();
                writeLog.push(`clear-end:${pluginId}`);
                return { saved: true };
            },
            saveWorkspaceStateBatch(batch) {
                savedBatches.push(batch);
                writeLog.push("batch-start");
                return new Promise((resolve) => {
                    resolveBatchSave = () => {
                        writeLog.push("batch-end");
                        resolve({ saved: true });
                    };
                });
            },
        },
        vaultSnapshot: { entities: [], files: [], folders: [], stats: null, vaultPath: "/tmp/v1" },
    };

    const workspaceStore = createStubWorkspaceStore([{ windowId: "win-1" }]);
    const controller = createShellSessionStateController({
        debounceMs: 5,
        emit: () => {},
        ensureDefaultWindowOpen: () => {},
        reconcileShellView: () => {},
        settingsController: { setRestoreWorkspaceState() {} },
        state,
        workspaceStore,
    });

    const disposersA = new Set();
    const apiA = controller.createPluginStateApi(
        { id: "plugin-a", origin: "core" },
        disposersA,
        () => true
    );
    const disposersProto = new Set();
    const apiProto = controller.createPluginStateApi(
        { id: "__proto__", origin: "core" },
        disposersProto,
        () => true
    );
    const disposersBroken = new Set();
    const apiBroken = controller.createPluginStateApi(
        { id: "broken-plugin", origin: "core" },
        disposersBroken,
        () => true
    );

    // 1. Between prepareForOpenVault() and restoreAllPendingPlugins(), activatingVaultToken is active ->
    // markShellDirty, markPluginDirty, and deferred save({ immediate: false }) MUST be ignored!
    await controller.prepareForOpenVault();
    controller.markShellDirty();
    apiA.markDirty();
    assert.equal(await apiA.save({ transient: true }, { immediate: false }), false);
    assert.equal(
        controller.hasPendingChanges(),
        false,
        "dirty marks and deferred saves must be gated while vault activation is in progress"
    );

    // Finish activation, then register late broken provider.
    await controller.restoreAllPendingPlugins();
    assert.equal(controller.hasPendingChanges(), false);
    apiBroken.registerProvider({
        autoRestore: false,
        capture: () => ({}),
        restore() {
            throw new Error("corrupt state");
        },
        version: 1,
    });

    // 2. Deferred save + in-flight manual payload visibility on load() + null-prototype batch.plugins + unsafe key skip.
    assert.equal(await apiA.save({ step: 2 }, { immediate: false, version: 2 }), true);
    assert.equal(await apiProto.save({ polluted: true }, { immediate: false, version: 1 }), true);
    const flushPromise = controller.flush({ immediate: true });
    await flushMicrotasks();
    assert.equal(savedBatches.length, 1);
    assert.equal(
        Object.getPrototypeOf(savedBatches[0].plugins),
        null,
        "batch.plugins must use a null-prototype map"
    );
    assert.equal(
        Object.hasOwn(savedBatches[0].plugins, "__proto__"),
        false,
        "unsafe __proto__ plugin keys must be skipped from batch.plugins"
    );

    // While batch save is STILL in flight, apiA.load() MUST return the in-flight manual payload { step: 2 }, NOT stale { step: 1 }!
    const inFlightLoaded = await apiA.load();
    assert.deepEqual(inFlightLoaded?.data, { step: 2 });
    assert.equal(inFlightLoaded?.version, 2);

    // 3. Trigger broken plugin restore while batch save is STILL in flight -> handleBrokenPluginState clear MUST wait for serialized write queue!
    const brokenRestorePromise = apiBroken.runRestore();
    await flushMicrotasks();
    assert.deepEqual(
        writeLog,
        ["batch-start"],
        "handleBrokenPluginState clear must serialize behind in-flight batch write"
    );

    resolveBatchSave();
    await flushPromise;
    await brokenRestorePromise;
    assert.deepEqual(
        writeLog,
        ["batch-start", "batch-end", "clear-start:broken-plugin", "clear-end:broken-plugin"],
        "broken plugin state clear must execute strictly after in-flight batch write finishes"
    );

    controller.dispose();
});

test("deferred app-docs launch honors migrated legacy lastDrawerOpenStateByType without forcing Left drawer open", async () => {
    const transport = createMultiVaultWorkspaceTransport({ loggingEnabled: true });
    transport.vaults.get("/tmp/vault-a").state = {
        plugins: {},
        shell: {
            data: {
                activeWorkspaceId: 1,
                headerVisibility: "pinned",
                lastDrawerOpenStateByType: {
                    "app-base:nom-workspace": { bottomOpen: false, leftOpen: false, rightOpen: true },
                },
                nextWindowSequence: 2,
                version: SHELL_WORKSPACE_STATE_VERSION,
                visibleWorkspaceCount: 5,
                windows: [
                    {
                        drawerState: createDefaultDrawerState({ leftOpen: false }),
                        icon: "logs",
                        pluginId: "app-log",
                        subtitle: "",
                        title: "Diagnostic logs",
                        typeId: "app-log:log-viewer",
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
            updatedUtc: "2026-12-27T17:00:00Z",
            version: SHELL_WORKSPACE_STATE_VERSION,
        },
    };

    const session = mountFullSession(transport);
    try {
        await session.app.ready;
        await flushMicrotasks();
        const doc = session.doc;
        assert.equal(
            doc.querySelectorAll('.tile-window[data-type-id="app-docs:documents"]').length,
            0,
            "restored layout starts with only app-log mounted"
        );

        doc.querySelector('.tile-ribbon-btn[data-type-id="app-docs:documents"]').dispatchEvent({
            type: "click",
        });
        await flushMicrotasks();
        const docsWin = doc.querySelector('.tile-window[data-type-id="app-docs:documents"]');
        assert.ok(docsWin, "deferred app-docs window must spawn");
        assert.equal(
            docsWin.querySelector(".tile-drawer-left").hidden,
            true,
            "deferred app-docs mount must keep Left closed per migrated lastDrawerOpenStateByType"
        );
        assert.equal(
            docsWin.querySelector(".tile-drawer-right").hidden,
            false,
            "deferred app-docs mount must inherit Right open per migrated lastDrawerOpenStateByType"
        );
    } finally {
        session.app.dispose();
    }
});
