// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Regression tests for Settings serialization locks, input preservation, keyboard accessibility,
 * ARIA tab/tabpanel/label wiring, quick vault switcher keyboard navigation, and Sentence case.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { applyDocumentTranslations, translateUi } from "../../frontend/shared/i18n.js";
import { queryShellElements } from "../../frontend/shell/dom.js";
import { createSettingsFileHandlingController } from "../../frontend/views/file_handling.js";
import { buildPluginRowCard } from "../../frontend/views/plugins_card.js";
import { createShellSettingsController } from "../../frontend/views/settings.js";
import { createSettingsPluginsActionsController } from "../../frontend/views/settings_plugins_actions.js";
import { createSettingsServerPaneController } from "../../frontend/views/settings_server_pane.js";
import { createThumbnailSettingsSection } from "../../frontend/views/thumbnail_settings.js";
import { createVaultViewController } from "../../frontend/views/vault.js";
import {
    createMockDocument,
    createMockDocumentFromIndexHtml,
    flushMicrotasks,
} from "./helpers/mock_dom.mjs";

const INDEX_HTML_URL = new URL("../../frontend/index.html", import.meta.url);
const MODALS_CSS_URL = new URL("../../frontend/styles/modals.css", import.meta.url);

function createDeferred() {
    /** @type {(value?: any) => void} */
    let resolve = () => {};
    /** @type {(reason?: any) => void} */
    let reject = () => {};
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, reject, resolve };
}

test("settings_plugins_actions enforces per-plugin in-flight locks on enable toggle and WASM approval", async () => {
    const doc = createMockDocument();
    const pluginsListContainer = doc.createElement("div");
    doc.body.appendChild(pluginsListContainer);

    const externalUiPlugin = {
        active: false,
        approvedHostPermissions: [],
        description: "Sandboxed external UI plugin",
        enabled: false,
        id: "ext-ui-a",
        name: "External UI A",
        origin: "external",
        required: false,
        riskLevel: "medium",
        status: "disabled",
        ui: { entry: "ui/index.js", styles: null, tagName: null },
        uiSlots: [{ id: "main", region: "window", title: "Main", windowMode: "multi" }],
        version: "0.1.0",
        wasmDeclared: true,
        wasmApproved: false,
        wasmMode: "optional",
    };
    const otherPlugin = {
        ...externalUiPlugin,
        id: "ext-ui-b",
        name: "External UI B",
    };

    /** @type {Array<{ deferred: ReturnType<typeof createDeferred>, title: string }>} */
    const confirmRequests = [];
    /** @type {Array<{ enabled: boolean, pluginId: string }>} */
    const enableRpcCalls = [];
    /** @type {Array<{ approved: boolean, pluginId: string }>} */
    const wasmRpcCalls = [];
    let enableDeferred = createDeferred();
    let wasmDeferred = createDeferred();

    const state = {
        allowExternalPlugins: true,
        disposed: false,
        expandedPluginIds: new Set(),
        externalPluginsPath: "/tmp/vault/.stratomicon/plugins",
        globalWasmEnabled: true,
        pluginRuntimeErrors: new Map(),
        plugins: [externalUiPlugin, otherPlugin],
        searchQuery: "",
        transport: {
            async listPlugins() {
                return state.plugins;
            },
            async setPluginEnabled(pluginId, enabled) {
                enableRpcCalls.push({ enabled, pluginId });
                if (pluginId === "ext-ui-a") {
                    await enableDeferred.promise;
                }
                return { id: pluginId, name: pluginId === "ext-ui-a" ? "External UI A" : "External UI B" };
            },
            async setPluginWasmApproval(pluginId, approved) {
                wasmRpcCalls.push({ approved, pluginId });
                await wasmDeferred.promise;
                return { id: pluginId, name: "External UI A" };
            },
        },
    };

    const controller = createSettingsPluginsActionsController({
        buildPluginSettingsTabMap: () => new Map(),
        elements: { pluginsListContainer },
        formatError: (error) => (error instanceof Error ? error.message : String(error)),
        onConfirmAction: (spec) => {
            const deferred = createDeferred();
            confirmRequests.push({ deferred, title: spec.title });
            return deferred.promise;
        },
        onNotify() {},
        async onPluginsChanged() {},
        setActiveSettingsTab() {},
        state,
    });

    // Rapid double-click on enable for ext-ui-a opens only one confirm modal.
    const firstEnable = controller.handleTogglePluginEnabled("ext-ui-a", true);
    const duplicateEnable = controller.handleTogglePluginEnabled("ext-ui-a", true);
    assert.equal(confirmRequests.length, 1, "rapid double-click must not spawn overlapping confirm modals");

    // A different plugin ID is not blocked by ext-ui-a's per-plugin lock.
    const otherEnable = controller.handleTogglePluginEnabled("ext-ui-b", true);
    assert.equal(confirmRequests.length, 2, "per-plugin lock must allow concurrent toggle of another plugin");

    confirmRequests[1].deferred.resolve(true);
    await otherEnable;
    assert.equal(enableRpcCalls.length, 1);
    assert.equal(enableRpcCalls[0].pluginId, "ext-ui-b");

    // Confirm ext-ui-a; while RPC is in flight, another click for ext-ui-a is still ignored.
    confirmRequests[0].deferred.resolve(true);
    await flushMicrotasks();
    assert.equal(enableRpcCalls.length, 2);
    const duringRpcEnable = controller.handleTogglePluginEnabled("ext-ui-a", true);
    assert.equal(confirmRequests.length, 2, "click during in-flight RPC must be ignored");
    assert.equal(enableRpcCalls.length, 2, "click during in-flight RPC must not start second RPC");

    enableDeferred.resolve();
    await Promise.all([firstEnable, duplicateEnable, duringRpcEnable]);

    // After completion, lock is released so subsequent toggle runs cleanly.
    enableDeferred = createDeferred();
    const followUpDisable = controller.handleTogglePluginEnabled("ext-ui-a", false);
    enableDeferred.resolve();
    await followUpDisable;
    assert.equal(enableRpcCalls.length, 3);
    assert.equal(enableRpcCalls[2].enabled, false);

    // Rapid double-click on WASM approval for ext-ui-a opens only one confirm modal.
    const firstWasm = controller.handleToggleExternalWasmApproval("ext-ui-a", true);
    const duplicateWasm = controller.handleToggleExternalWasmApproval("ext-ui-a", true);
    assert.equal(confirmRequests.length, 3, "rapid double-click on WASM approve must open one confirm modal");

    confirmRequests[2].deferred.resolve(true);
    await flushMicrotasks();
    assert.equal(wasmRpcCalls.length, 1);
    const duringRpcWasm = controller.handleToggleExternalWasmApproval("ext-ui-a", true);
    assert.equal(wasmRpcCalls.length, 1, "in-flight WASM approval must drop overlapping calls");

    wasmDeferred.resolve();
    await Promise.all([firstWasm, duplicateWasm, duringRpcWasm]);

    // After cancel, lock is also released cleanly.
    wasmDeferred = createDeferred();
    const cancelledWasm = controller.handleToggleExternalWasmApproval("ext-ui-a", true);
    assert.equal(confirmRequests.length, 4);
    confirmRequests[3].deferred.resolve(false);
    await cancelledWasm;
    assert.equal(wasmRpcCalls.length, 1);

    const retryWasm = controller.handleToggleExternalWasmApproval("ext-ui-a", false);
    wasmDeferred.resolve();
    await retryWasm;
    assert.equal(wasmRpcCalls.length, 2);
});

test("file_handling guards concurrent thumbnail/exclusion writes and updates thumbnailMaxCacheMb after first write succeeds", async () => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);

    const clearDeferred = createDeferred();
    const limitsFirstDeferred = createDeferred();
    const limitsSecondDeferred = createDeferred();
    const exclusionsDeferred = createDeferred();
    let clearCalls = 0;
    /** @type {Array<{ key: string, scope: string, value: any }>} */
    const configCalls = [];
    /** @type {Array<{ message: string, tone?: string }>} */
    const notices = [];

    const state = {
        disposed: false,
        fileHandlers: [],
        fileHandlingSearchQuery: "",
        hasActiveVault: true,
        linkHandlers: [],
        thumbnailCacheClearing: false,
        thumbnailLimitsError: null,
        thumbnailLimitsSaving: false,
        thumbnailMaxCacheMb: 128,
        thumbnailMaxSourceFileMb: 50,
        thumbnailStats: {
            maxCacheBytes: 128 * 1024 * 1024,
            systemBytes: 0,
            systemEntries: 0,
            totalBytes: 4096,
            totalEntries: 2,
            vaultBytes: 4096,
            vaultEntries: 2,
        },
        transport: {
            async clearThumbnailCache() {
                clearCalls += 1;
                await clearDeferred.promise;
                return { removedBytes: 4096, removedEntries: 2 };
            },
            async getThumbnailCacheStats() {
                return state.thumbnailStats;
            },
            async settingsSet({ bucket, key, scope, value }) {
                configCalls.push({ bucket, key, scope: scope.name, value });
                if (scope.name === "thumbnails" && key === "max_cache_mb") {
                    await limitsFirstDeferred.promise;
                    return {
                        bucket,
                        bucketEntries: { max_cache_mb: value },
                        effectiveEntries: { max_cache_mb: value },
                        scope,
                    };
                }
                if (scope.name === "thumbnails" && key === "max_source_file_mb") {
                    await limitsSecondDeferred.promise;
                    return {
                        bucket,
                        bucketEntries: { max_source_file_mb: value },
                        effectiveEntries: { max_source_file_mb: value },
                        scope,
                    };
                }
                if (scope.name === "core" && key === "excluded_paths") {
                    await exclusionsDeferred.promise;
                    return {
                        bucket,
                        bucketEntries: { excluded_paths: value },
                        effectiveEntries: { excluded_paths: value },
                        scope,
                    };
                }
                return { bucket, bucketEntries: {}, effectiveEntries: {}, scope };
            },
        },
        vaultContextKey: "vault-a",
        vaultExcludedPaths: [],
        vaultExcludedPathsError: null,
        vaultExcludedPathsSaving: false,
        vaultWatchEnabled: true,
        vaultWatchError: null,
        vaultWatchSaving: false,
        vaultWatchSupported: false,
    };

    const controller = createSettingsFileHandlingController({
        elements: { fileHandlingListContainer: container },
        formatError: (error) => (error instanceof Error ? error.message : String(error)),
        onNotify: (message, tone) => notices.push({ message, tone }),
        state,
    });
    controller.renderFileHandlers();

    // 1. Rapid double-click on Clear thumbnail cache triggers only one RPC.
    const clearButton = container.querySelector('[data-action="clear-thumbnail-cache"]');
    assert.equal(clearButton !== null, true);
    clearButton.dispatchEvent({ type: "click" });
    clearButton.dispatchEvent({ type: "click" });
    assert.equal(clearCalls, 1, "in-flight clearThumbnailCache must ignore overlapping clicks");
    clearDeferred.resolve();
    await flushMicrotasks();
    assert.equal(state.thumbnailCacheClearing, false);

    // 2. Rapid double-click on Save limits triggers only one save sequence, and partial failure keeps persisted max_cache_mb in sync.
    const cacheInput = container.querySelector('[data-field="thumbnails-max-cache-mb"]');
    const sourceInput = container.querySelector('[data-field="thumbnails-max-source-mb"]');
    const saveLimitsButton = container.querySelector('[data-action="save-thumbnail-limits"]');
    assert.equal(cacheInput !== null && sourceInput !== null && saveLimitsButton !== null, true);
    cacheInput.value = "256";
    sourceInput.value = "96";
    saveLimitsButton.dispatchEvent({ type: "click" });
    saveLimitsButton.dispatchEvent({ type: "click" });
    assert.equal(
        configCalls.filter((entry) => entry.scope === "thumbnails").length,
        1,
        "overlapping Save limits click must be ignored while in flight"
    );

    limitsFirstDeferred.resolve();
    await flushMicrotasks();
    assert.equal(
        state.thumbnailMaxCacheMb,
        256,
        "state.thumbnailMaxCacheMb must update immediately after first settingsSet resolves"
    );
    assert.equal(
        configCalls.filter((entry) => entry.scope === "thumbnails").length,
        2,
        "second settingsSet must run after first resolves"
    );

    limitsSecondDeferred.reject(new Error("Disk full saving max_source_file_mb"));
    await flushMicrotasks();
    assert.equal(state.thumbnailLimitsSaving, false);
    assert.equal(state.thumbnailMaxCacheMb, 256, "persisted max_cache_mb must stay synced in state");
    assert.equal(
        state.thumbnailMaxSourceFileMb,
        50,
        "failed max_source_file_mb must keep previous persisted value"
    );
    assert.equal(
        cacheInput.value,
        "256",
        "rendered cache input must match already-persisted max_cache_mb after partial failure"
    );
    assert.equal(
        sourceInput.value,
        "50",
        "rendered source input must revert to persisted max_source_file_mb on failure"
    );
    assert.equal(
        notices.some((entry) => entry.tone === "error" && entry.message.includes("Disk full")),
        true
    );

    // 3. Rapid double-click on Save excluded vault paths triggers only one RPC.
    const exclusionsToggle = container.querySelector('[data-action="toggle-vault-exclusions"]');
    exclusionsToggle.dispatchEvent({ bubbles: true, target: exclusionsToggle, type: "click" });
    const exclusionsInput = container.querySelector('[data-action="vault-excluded-paths-input"]');
    const saveExclusionsButton = container.querySelector(
        '[data-action="save-vault-excluded-paths"]'
    );
    assert.equal(exclusionsInput !== null && saveExclusionsButton !== null, true);
    exclusionsInput.value = "private/\n";
    exclusionsInput.dispatchEvent({ bubbles: true, target: exclusionsInput, type: "input" });
    saveExclusionsButton.dispatchEvent({ bubbles: true, target: saveExclusionsButton, type: "click" });
    saveExclusionsButton.dispatchEvent({ bubbles: true, target: saveExclusionsButton, type: "click" });
    assert.equal(
        configCalls.filter((entry) => entry.key === "excluded_paths").length,
        1,
        "overlapping Save excluded paths click must be ignored while in flight"
    );
    exclusionsDeferred.resolve();
    await flushMicrotasks();
    assert.equal(state.vaultExcludedPathsSaving, false);
    assert.deepEqual(state.vaultExcludedPaths, ["private/"]);
});

test("settings_server_pane serializes embedded toggle, disables button while pending, and preserves focused bind input on refresh", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const elements = queryShellElements(doc);
    const startDeferred = createDeferred();
    let startCalls = 0;

    const state = {
        disposed: false,
        serverStatus: {
            allowRemoteVaultSwitch: false,
            autoStart: false,
            bindAddress: "127.0.0.1:3847",
            listenAddress: null,
            mcpUrl: null,
            mode: "embedded",
            state: "stopped",
        },
        transport: {
            async getServerStatus() {
                return {
                    allowRemoteVaultSwitch: false,
                    autoStart: false,
                    bindAddress: "127.0.0.1:3847",
                    listenAddress: null,
                    mcpUrl: null,
                    mode: "embedded",
                    state: "stopped",
                };
            },
            async startServer() {
                startCalls += 1;
                await startDeferred.promise;
                return {
                    allowRemoteVaultSwitch: false,
                    autoStart: false,
                    bindAddress: "127.0.0.1:3847",
                    listenAddress: "127.0.0.1:3847",
                    mcpUrl: "http://127.0.0.1:3847/mcp",
                    mode: "embedded",
                    state: "running",
                };
            },
        },
    };

    const controller = createSettingsServerPaneController({
        documentObject: doc,
        elements,
        formatError: (error) => (error instanceof Error ? error.message : String(error)),
        onNotify() {},
        state,
    });
    controller.renderServerControls();

    // 1. Focused serverBindInput draft must survive background refreshServerStatus().
    elements.serverBindInput.focus();
    elements.serverBindInput.value = "127.0.0.1:4999";
    await controller.refreshServerStatus();
    assert.equal(
        elements.serverBindInput.value,
        "127.0.0.1:4999",
        "background refreshServerStatus must not clobber focused serverBindInput draft"
    );

    // Once blurred, refreshServerStatus syncs the persisted bindAddress.
    elements.serverBindInput.blur();
    await controller.refreshServerStatus();
    assert.equal(elements.serverBindInput.value, "127.0.0.1:3847");

    // 2. handleToggleEmbeddedServer disables button while pending and ignores overlapping calls.
    const firstToggle = controller.handleToggleEmbeddedServer();
    assert.equal(elements.serverToggleButton.disabled, true, "serverToggleButton must disable while pending");
    const duplicateToggle = controller.handleToggleEmbeddedServer();
    assert.equal(startCalls, 1, "overlapping embedded server toggle must be ignored while in flight");

    // Background renderServerControls while toggle is pending must keep button disabled.
    controller.renderServerControls();
    assert.equal(elements.serverToggleButton.disabled, true);

    startDeferred.resolve();
    await Promise.all([firstToggle, duplicateToggle]);
    assert.equal(elements.serverToggleButton.disabled, false, "serverToggleButton must re-enable after settle");
    assert.equal(elements.serverToggleButton.textContent, "Stop server");
});

test("plugins_card maintains aria-expanded across initial render, click, and keyboard toggle", () => {
    const doc = createMockDocument();
    const expandedPluginIds = new Set();
    const plugin = {
        active: true,
        description: "Sample plugin",
        enabled: true,
        id: "app-sample",
        name: "Sample",
        origin: "core",
        required: false,
        riskLevel: "low",
        status: "active",
        uiSlots: [],
        version: "0.1.0",
        wasmMode: "none",
    };

    const card = buildPluginRowCard(doc, plugin, {
        allowExternalPlugins: false,
        expandedPluginIds,
        onOpenPluginSettings: null,
        onSetHostPermissions: null,
        onToggleExpanded: null,
        onToggleExternalApproval() {},
        onTogglePluginEnabled: null,
        settingsTabId: null,
    });
    assert.equal(card.getAttribute("aria-expanded"), "false");

    card.dispatchEvent({ target: card, type: "click" });
    assert.equal(card.getAttribute("aria-expanded"), "true");
    assert.equal(expandedPluginIds.has("app-sample"), true);

    card.dispatchEvent({ key: "Enter", target: card, type: "keydown" });
    assert.equal(card.getAttribute("aria-expanded"), "false");

    card.dispatchEvent({ key: " ", target: card, type: "keydown" });
    assert.equal(card.getAttribute("aria-expanded"), "true");

    // Card initialized from expandedPluginIds starts with aria-expanded="true".
    const preExpandedCard = buildPluginRowCard(doc, plugin, {
        allowExternalPlugins: false,
        expandedPluginIds,
        onOpenPluginSettings: null,
        onSetHostPermissions: null,
        onToggleExpanded: null,
        onToggleExternalApproval() {},
        onTogglePluginEnabled: null,
        settingsTabId: null,
    });
    assert.equal(preExpandedCard.getAttribute("aria-expanded"), "true");
});

test("Settings tabs and panes enforce roving tabindex, aria-controls, role=tabpanel, and aria-labelledby across built-in, Core, and External sections", (t) => {
    const doc = createMockDocumentFromIndexHtml();
    const elements = queryShellElements(doc);
    const controller = createShellSettingsController({
        addListener(target, eventName, handler, capture = false) {
            target?.addEventListener?.(eventName, handler, capture);
        },
        documentObject: doc,
        elements,
        onNotify() {},
        async onPluginsChanged() {},
        onThemeChange() {},
        async onWindowFrameChange() {},
    });
    t.after(() => controller.dispose());

    const disposeCore = controller.registerPluginSection(
        "app-docs",
        {
            id: "editor",
            mount(container) {
                container.textContent = "Editor options";
            },
            title: "Editor",
        },
        { isCore: true }
    );
    const disposeExternal = controller.registerPluginSection("ext-alpha", {
        id: "alpha-settings",
        mount(container) {
            container.textContent = "Alpha options";
        },
        title: "Alpha options",
    });
    t.after(() => {
        disposeCore();
        disposeExternal();
    });

    const verifyTabAriaInvariants = (expectedActiveTabId) => {
        const tabs = doc.querySelectorAll('.settings-nav [role="tab"]');
        assert.equal(tabs.length, 7, "expected 5 built-in + 1 core + 1 external settings tabs");
        let zeroTabIndexCount = 0;
        for (const tab of tabs) {
            const tabKey = tab.getAttribute("data-settings-tab");
            const isSelected = tabKey === expectedActiveTabId;
            assert.equal(tab.getAttribute("aria-selected"), String(isSelected));
            assert.equal(
                tab.getAttribute("tabindex"),
                isSelected ? "0" : "-1",
                `tab ${tabKey} must use roving tabindex`
            );
            assert.equal(tab.tabIndex, isSelected ? 0 : -1);
            if (tab.getAttribute("tabindex") === "0") {
                zeroTabIndexCount += 1;
            }
            const controlsId = tab.getAttribute("aria-controls");
            assert.equal(
                typeof controlsId === "string" && controlsId.length > 0,
                true,
                `tab ${tabKey} must declare non-empty aria-controls`
            );
            const controlledPane = doc.getElementById(controlsId);
            assert.equal(
                controlledPane !== null,
                true,
                `aria-controls="${controlsId}" must resolve to a .settings-pane`
            );
            assert.equal(controlledPane.getAttribute("role"), "tabpanel");
            assert.equal(controlledPane.getAttribute("aria-labelledby"), tab.id);
            assert.equal(controlledPane.hidden, !isSelected);
        }
        assert.equal(zeroTabIndexCount, 1, "exactly one Settings tab must have tabindex=0");
    };

    controller.openSettings("appearance");
    verifyTabAriaInvariants("appearance");

    controller.openSettings("context_menu");
    verifyTabAriaInvariants("context_menu");

    controller.openSettings("editor");
    verifyTabAriaInvariants("editor");

    controller.openSettings("alpha-settings");
    verifyTabAriaInvariants("alpha-settings");

    // External plugin must still never claim a plugin-chosen settings-pane-<id> global DOM ID.
    assert.equal(doc.getElementById("settings-pane-alpha-settings") === null, true);
});

test("thumbnail_settings associates cache and source labels with inputs via matching id and htmlFor", () => {
    const doc = createMockDocument();
    const section = createThumbnailSettingsSection(doc, {});
    doc.body.appendChild(section.element);

    const cacheInput = section.element.querySelector('[data-field="thumbnails-max-cache-mb"]');
    const sourceInput = section.element.querySelector('[data-field="thumbnails-max-source-mb"]');
    const labels = section.element.querySelectorAll("label.thumbnail-settings-label");
    assert.equal(cacheInput !== null && sourceInput !== null, true);
    assert.equal(labels.length, 2);

    assert.equal(typeof cacheInput.id === "string" && cacheInput.id.length > 0, true);
    assert.equal(typeof sourceInput.id === "string" && sourceInput.id.length > 0, true);
    assert.notEqual(cacheInput.id, sourceInput.id);

    assert.equal(labels[0].htmlFor, cacheInput.id);
    assert.equal(labels[0].getAttribute("for"), cacheInput.id);
    assert.equal(labels[1].htmlFor, sourceInput.id);
    assert.equal(labels[1].getAttribute("for"), sourceInput.id);

    const headerRow = section.element.querySelector(".settings-label-row");
    const heading = section.element.querySelector("h4.file-handling-section-title");
    const scopeBadge = section.element.querySelector(".settings-scope-badge");
    assert.equal(headerRow !== null, true, "thumbnail_settings must wrap header in .settings-label-row");
    assert.equal(heading !== null, true, "thumbnail_settings must preserve h4 heading");
    assert.equal(heading.textContent, "Thumbnails");
    assert.equal(headerRow.contains(heading), true);
    assert.equal(scopeBadge !== null, true, "thumbnail_settings must render device scope badge");
    assert.equal(headerRow.contains(scopeBadge), true);
    assert.equal(scopeBadge.getAttribute("data-settings-scope-badge"), "device");
    assert.equal(scopeBadge.textContent, "This device");
});

test("vault quick switcher focuses active/first menuitem, navigates with ArrowUp/ArrowDown/Home/End, restores focus on Escape, and uses Sentence case", async (t) => {
    const doc = createMockDocumentFromIndexHtml();
    const elements = queryShellElements(doc);
    const vaults = [
        { id: "vlt-1", name: "Alpha", parentPath: "/tmp", path: "/tmp/Alpha" },
        { id: "vlt-2", name: "Beta", parentPath: "/tmp", path: "/tmp/Beta" },
        { id: "vlt-3", name: "Gamma", parentPath: "/tmp", path: "/tmp/Gamma" },
    ];
    const controller = createVaultViewController({
        addListener(target, eventName, handler, capture = false) {
            target?.addEventListener?.(eventName, handler, capture);
        },
        contextMenu: {
            close() {},
            containsNode: () => false,
            dispose() {},
            isOpen: () => false,
            open() {},
        },
        documentObject: doc,
        elements,
        globalObject: { addEventListener() {}, removeEventListener() {} },
        onLanguageChange() {},
        onNotify() {},
        async onOpenVault() {
            return null;
        },
        async onVaultActivated() {},
    });
    t.after(() => controller.dispose());

    controller.setTransport({
        async listVaults() {
            return {
                activeVaultId: "vlt-2",
                activeVaultPath: "/tmp/Beta",
                vaults,
            };
        },
    });
    await controller.refreshVaults();

    // Sentence-case tooltip and aria-label check.
    assert.equal(elements.ribbonVaultButton.title, "Switch vault (current: Beta)");
    assert.equal(
        elements.ribbonVaultButton.getAttribute("aria-label"),
        "Switch vault (current: Beta)"
    );

    // Opening quick switcher focuses the active vault menuitem (Beta).
    elements.ribbonVaultButton.focus();
    controller.openQuickSwitcher();
    await flushMicrotasks();

    const items = elements.vaultSwitcherPopover.querySelectorAll('[role="menuitem"]');
    assert.equal(items.length, 4, "expected 3 vaults + Manage vaults...");
    assert.equal(
        doc.activeElement === items[1],
        true,
        "openQuickSwitcher must focus the active vault menuitem"
    );

    // ArrowDown moves to Gamma, then Manage vaults..., then wraps to Alpha.
    items[1].dispatchEvent({ key: "ArrowDown", type: "keydown" });
    assert.equal(doc.activeElement === items[2], true);
    items[2].dispatchEvent({ key: "ArrowDown", type: "keydown" });
    assert.equal(doc.activeElement === items[3], true);
    items[3].dispatchEvent({ key: "ArrowDown", type: "keydown" });
    assert.equal(doc.activeElement === items[0], true);

    // ArrowUp wraps back to Manage vaults...
    items[0].dispatchEvent({ key: "ArrowUp", type: "keydown" });
    assert.equal(doc.activeElement === items[3], true);

    // Home jumps to first item; End jumps to last item.
    items[3].dispatchEvent({ key: "Home", type: "keydown" });
    assert.equal(doc.activeElement === items[0], true);
    items[0].dispatchEvent({ key: "End", type: "keydown" });
    assert.equal(doc.activeElement === items[3], true);

    // Escape closes popover and restores focus to #ribbon-vault-button.
    doc.dispatchEvent({ key: "Escape", type: "keydown" });
    assert.equal(elements.vaultSwitcherPopover.hidden, true);
    assert.equal(
        doc.activeElement === elements.ribbonVaultButton,
        true,
        "Escape from quick switcher must restore focus to ribbon vault trigger"
    );

    // When no vault is active, opening quick switcher focuses the first menuitem.
    controller.setVaultPath(null);
    controller.setTransport({
        async listVaults() {
            return { activeVaultId: null, activeVaultPath: null, vaults };
        },
    });
    controller.openQuickSwitcher();
    await flushMicrotasks();
    const fallbackItems = elements.vaultSwitcherPopover.querySelectorAll('[role="menuitem"]');
    assert.equal(
        doc.activeElement === fallbackItems[0],
        true,
        "openQuickSwitcher with no active vault must focus the first menuitem"
    );
});

test("index.html uses Sentence case Shift + Right-click and declares ARIA tab/tabpanel attributes", () => {
    const markup = readFileSync(INDEX_HTML_URL, "utf8");
    assert.equal(
        markup.includes("Shift+Right-Click"),
        false,
        "index.html must not use title-cased Shift+Right-Click"
    );
    assert.equal(
        markup.includes("Shift + Right-click opens classic"),
        true,
        "index.html contextMenuModeDesc must use Sentence case Shift + Right-click"
    );
    assert.equal(
        markup.includes('aria-controls="settings-pane-appearance"'),
        true,
        "index.html Settings tabs must declare aria-controls"
    );
    assert.equal(
        markup.includes('role="tabpanel"'),
        true,
        "index.html Settings panes must declare role=tabpanel"
    );
    assert.equal(
        markup.includes('aria-labelledby="settings-tab-appearance"'),
        true,
        "index.html Settings panes must declare aria-labelledby"
    );
});

test("index.html, i18n.js, and modals.css render and translate Settings scope badges while preserving label associations", () => {
    const doc = createMockDocumentFromIndexHtml();

    // Verify Appearance tab scope badges and preserved label associations.
    const expectedRowBadges = [
        {
            bucket: "device",
            enLabel: "Color theme",
            forId: "settings-theme-select",
            i18nKey: "settings.scope.device",
            paneId: "settings-pane-appearance",
        },
        {
            bucket: "device",
            enLabel: "Reduced motion",
            forId: "settings-reduced-motion-select",
            i18nKey: "settings.scope.device",
            paneId: "settings-pane-appearance",
        },
        {
            bucket: "device",
            enLabel: "Window headers",
            forId: "settings-window-header-mode-select",
            i18nKey: "settings.scope.device",
            paneId: "settings-pane-appearance",
        },
        {
            bucket: "device",
            enLabel: "Focus window on hover",
            forId: "settings-window-hover-focus-checkbox",
            i18nKey: "settings.scope.device",
            paneId: "settings-pane-appearance",
        },
        {
            bucket: "device",
            enLabel: "Desktop window frame",
            forId: "settings-window-frame-select",
            i18nKey: "settings.scope.device",
            paneId: "settings-pane-appearance",
        },
        {
            bucket: "vault_local",
            enLabel: "Restore workspace state",
            forId: "settings-restore-workspace-state-checkbox",
            i18nKey: "settings.scope.vaultLocal",
            paneId: "settings-pane-appearance",
        },
        {
            bucket: "device",
            enLabel: "Context menu style",
            forId: "settings-context-menu-mode-select",
            i18nKey: "settings.scope.device",
            paneId: "settings-pane-context-menu",
        },
    ];

    for (const expected of expectedRowBadges) {
        const pane = doc.getElementById(expected.paneId);
        assert.equal(pane !== null, true, `missing pane ${expected.paneId}`);
        const label = pane.querySelector(`label[for="${expected.forId}"]`);
        assert.equal(label !== null, true, `missing label[for="${expected.forId}"]`);
        assert.equal(label.textContent, expected.enLabel);
        assert.equal(
            doc.getElementById(expected.forId) !== null,
            true,
            `control #${expected.forId} must resolve for label[for]`
        );
        const labelRow = label.parentElement;
        assert.equal(
            labelRow !== null && labelRow.classList.contains("settings-label-row"),
            true,
            `label[for="${expected.forId}"] must be wrapped in .settings-label-row`
        );
        const badge = labelRow.querySelector(".settings-scope-badge");
        assert.equal(badge !== null, true, `missing scope badge for ${expected.forId}`);
        assert.equal(badge.getAttribute("data-settings-scope-badge"), expected.bucket);
        assert.equal(badge.getAttribute("data-i18n"), expected.i18nKey);
        assert.equal(
            badge.textContent,
            expected.bucket === "vault_local" ? "This vault (local)" : "This device"
        );
    }

    // Verify Local server tab header scope badge next to Local API and MCP server.
    const serverHeader = doc.querySelector("#settings-pane-server .server-controls-header");
    assert.equal(serverHeader !== null, true, "missing .server-controls-header");
    const serverBadge = serverHeader.querySelector(".settings-scope-badge");
    assert.equal(serverBadge !== null, true, "missing device scope badge in .server-controls-header");
    assert.equal(serverBadge.getAttribute("data-settings-scope-badge"), "device");
    assert.equal(serverBadge.getAttribute("data-i18n"), "settings.scope.device");
    assert.equal(serverBadge.textContent, "This device");

    // Verify i18n translations for all 3 scope keys in en, en-GB, and de.
    assert.equal(translateUi("en", "settings.scope.device"), "This device");
    assert.equal(translateUi("en", "settings.scope.vaultLocal"), "This vault (local)");
    assert.equal(translateUi("en", "settings.scope.vaultShared"), "Synced with vault");
    assert.equal(translateUi("en-GB", "settings.scope.device"), "This device");
    assert.equal(translateUi("en-GB", "settings.scope.vaultLocal"), "This vault (local)");
    assert.equal(translateUi("en-GB", "settings.scope.vaultShared"), "Synced with vault");
    assert.equal(translateUi("de", "settings.scope.device"), "Dieses Gerät");
    assert.equal(translateUi("de", "settings.scope.vaultLocal"), "Dieser Vault (lokal)");
    assert.equal(translateUi("de", "settings.scope.vaultShared"), "Mit Vault synchronisiert");

    // Applying German translations updates every scope badge without changing label associations.
    applyDocumentTranslations(doc, "de");
    const deviceBadges = doc.querySelectorAll('.settings-scope-badge[data-settings-scope-badge="device"]');
    const vaultLocalBadges = doc.querySelectorAll(
        '.settings-scope-badge[data-settings-scope-badge="vault_local"]'
    );
    assert.equal(deviceBadges.length, 7, "expected 7 static device scope badges in index.html");
    assert.equal(vaultLocalBadges.length, 1, "expected 1 static vault_local scope badge in index.html");
    for (const badge of deviceBadges) {
        assert.equal(badge.textContent, "Dieses Gerät");
    }
    assert.equal(vaultLocalBadges[0].textContent, "Dieser Vault (lokal)");

    // Switching back to English restores Sentence-case labels.
    applyDocumentTranslations(doc, "en");
    for (const badge of deviceBadges) {
        assert.equal(badge.textContent, "This device");
    }
    assert.equal(vaultLocalBadges[0].textContent, "This vault (local)");

    // Verify modals.css defines reusable scope badge classes using canonical Tier 2 tokens.
    const modalsCss = readFileSync(MODALS_CSS_URL, "utf8");
    for (const selector of [
        ".settings-label-row",
        ".settings-scope-badge",
        '[data-settings-scope-badge="vault_shared"]',
    ]) {
        assert.equal(modalsCss.includes(selector), true, `modals.css must define ${selector}`);
    }
    assert.equal(
        modalsCss.includes("--surface-2"),
        false,
        "modals.css must use canonical --surface-alt token instead of nonexistent --surface-2"
    );
});

test("enabling external plugins refreshes externalPluginErrors and warns when broken packages were skipped", async () => {
    const doc = createMockDocument();
    const pluginsListContainer = doc.createElement("div");
    doc.body.appendChild(pluginsListContainer);
    /** @type {Array<{ message: string, tone: string | undefined }>} */
    const notifications = [];

    const state = {
        allowExternalPlugins: false,
        disposed: false,
        expandedPluginIds: new Set(),
        externalPluginErrors: [],
        externalPluginsPath: "/tmp/vault/.stratomicon/plugins",
        globalWasmEnabled: true,
        pluginRuntimeErrors: new Map(),
        plugins: [],
        searchQuery: "",
        transport: {
            async getRuntimeStatus() {
                return {
                    externalPluginErrors: [
                        {
                            candidateName: "broken-legacy-0.19.0.nomp",
                            errorCode: "unsupported_plugin_spec",
                            pluginId: "broken-legacy",
                            reason: "External plugin package 'broken-legacy-0.19.0.nomp' (broken-legacy 0.19.0) failed to load: Plugin manifest must declare supported plugin_spec 0.5.0. (found '0.4.0', line 4)",
                            version: "0.19.0",
                        },
                    ],
                };
            },
            async setAllowExternalPlugins(allowed) {
                return [
                    {
                        active: Boolean(allowed),
                        approvedHostPermissions: [],
                        blockHandlers: [],
                        codeAuditability: "inspectable_script",
                        configSections: [],
                        declarativeViewDiagnostics: [],
                        declarativeViews: [],
                        description: "Valid external plugin",
                        devMode: false,
                        devTrustActive: false,
                        enabled: true,
                        entityHandlers: [],
                        executionModel: "isolated_iframe_context",
                        fileHandlers: [],
                        globalReadDomains: [],
                        globalWriteDomains: [],
                        hostPermissionsDeclared: [],
                        id: "valid-ext",
                        isolationLevel: "iframe_sandbox",
                        linkHandlers: [],
                        missingDependencies: [],
                        name: "Valid Ext",
                        origin: "external",
                        packageFormat: "archive",
                        packageSha256: "a".repeat(64),
                        permissions: [],
                        required: false,
                        requires: [],
                        riskCategory: "isolated_ui_context",
                        riskLabel: "Medium (Sandboxed UI)",
                        riskLevel: "medium",
                        rulesets: [],
                        status: allowed ? "active" : "disabled_by_external_policy",
                        sync: null,
                        thumbnailProviders: [],
                        trustRequirement: "explicit_user_trust",
                        ui: { entry: "ui/main.js", styles: null },
                        uiSlots: [],
                        vaultSeeds: [],
                        version: "0.21.0",
                        views: [],
                        wasm: null,
                        wasmApproved: false,
                        wasmMode: "none",
                    },
                ];
            },
        },
    };

    const controller = createSettingsPluginsActionsController({
        buildPluginSettingsTabMap: () => new Map(),
        elements: { pluginsListContainer },
        formatError: (error) => (error instanceof Error ? error.message : String(error)),
        onNotify(message, tone) {
            notifications.push({ message, tone });
        },
        async onPluginsChanged() {},
        setActiveSettingsTab() {},
        state,
    });

    await controller.handleToggleAllowExternalPlugins(true);

    assert.equal(state.allowExternalPlugins, true);
    assert.equal(state.externalPluginErrors.length, 1);
    assert.equal(state.externalPluginErrors[0].candidateName, "broken-legacy-0.19.0.nomp");
    const errorPanel = pluginsListContainer.querySelector(
        '[data-role="external-plugin-load-errors"]'
    );
    assert.ok(errorPanel, "load errors panel must render after resilient enable");
    assert.equal(errorPanel.hidden, false);
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].tone, "error");
    assert.equal(notifications[0].message.includes("1 package failed to load"), true);
});

test("queued allowExternalPlugins toggle superseded during getRuntimeStatus preserves rollback plugins", async () => {
    const doc = createMockDocument();
    const pluginsListContainer = doc.createElement("div");
    doc.body.appendChild(pluginsListContainer);
    const runtimeDeferred = createDeferred();
    const enabledPlugins = [
        {
            active: true,
            approvedHostPermissions: [],
            blockHandlers: [],
            codeAuditability: "declarative_data",
            configSections: [],
            declarativeViewDiagnostics: [],
            declarativeViews: [],
            description: "External plugin",
            devMode: false,
            devTrustActive: false,
            enabled: true,
            entityHandlers: [],
            executionModel: "declarative_only",
            fileHandlers: [],
            globalReadDomains: [],
            globalWriteDomains: [],
            hostPermissionsDeclared: [],
            id: "ext-a",
            isolationLevel: "data_model_only",
            linkHandlers: [],
            missingDependencies: [],
            name: "Ext A",
            origin: "external",
            packageFormat: "archive",
            packageSha256: "b".repeat(64),
            permissions: [],
            required: false,
            requires: [],
            riskCategory: "declarative_only",
            riskLabel: "Low",
            riskLevel: "low",
            rulesets: [],
            status: "active",
            sync: null,
            thumbnailProviders: [],
            trustRequirement: "minimal_data_only",
            ui: null,
            uiSlots: [],
            vaultSeeds: [],
            version: "0.2.0",
            views: [],
            wasm: null,
            wasmApproved: false,
            wasmMode: "none",
        },
    ];
    let allowCallCount = 0;

    const state = {
        allowExternalPlugins: false,
        disposed: false,
        expandedPluginIds: new Set(),
        externalPluginErrors: [],
        externalPluginsPath: "/tmp/vault/.stratomicon/plugins",
        globalWasmEnabled: true,
        pluginRuntimeErrors: new Map(),
        plugins: [],
        searchQuery: "",
        transport: {
            getRuntimeStatus() {
                return runtimeDeferred.promise;
            },
            async setAllowExternalPlugins(allowed) {
                allowCallCount += 1;
                if (allowed) {
                    return enabledPlugins;
                }
                throw new Error("Simulated persistence failure");
            },
        },
    };

    const controller = createSettingsPluginsActionsController({
        buildPluginSettingsTabMap: () => new Map(),
        elements: { pluginsListContainer },
        formatError: (error) => (error instanceof Error ? error.message : String(error)),
        onNotify() {},
        async onPluginsChanged() {},
        setActiveSettingsTab() {},
        state,
    });

    const firstToggle = controller.handleToggleAllowExternalPlugins(true);
    await Promise.resolve();
    const secondToggle = controller.handleToggleAllowExternalPlugins(false);
    runtimeDeferred.resolve({ externalPluginErrors: [] });
    await Promise.all([firstToggle, secondToggle]);

    assert.equal(allowCallCount, 2);
    assert.equal(state.allowExternalPlugins, true, "rollback must restore confirmed enabled state");
    assert.equal(
        state.plugins.length,
        1,
        "rollback must restore plugins confirmed before superseded getRuntimeStatus resolved"
    );
    assert.equal(state.plugins[0].id, "ext-a");
});
