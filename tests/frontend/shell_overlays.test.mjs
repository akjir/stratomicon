// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Targeted Pass 1, Pass 2, Pass 3, and Pass 4 regression tests for App Shell overlays, views
 * lifecycle, serialized config persistence and TOCTOU reconciliation, config and plugin fetch
 * generation guards, serialized settings plugin policy actions, command registry security,
 * declarative view state isolation, queued external plugin unload protection, session-state
 * provider handoff, window chrome disposal, plugin descriptor freshness, and dead-export hygiene.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { createWindowChromeController } from "../../frontend/shell/chrome_bindings.js";
import { createShellCommandRegistry } from "../../frontend/shell/command_registry.js";
import { createShellDeclarativeViewsManager } from "../../frontend/shell/declarative_views.js";
import * as shellDomModule from "../../frontend/shell/dom.js";
import {
    createInitialShellState,
    createShellAppearanceController,
    createShellEventBus,
    queryShellElements,
} from "../../frontend/shell/dom.js";
import { createShellEventController } from "../../frontend/shell/events.js";
import { createShellHost } from "../../frontend/shell/host.js";
import * as hostActionsModule from "../../frontend/shell/host_actions.js";
import * as hostObserversModule from "../../frontend/shell/host_observers.js";
import {
    createAndroidBackHandler,
    createShellOverlayController,
} from "../../frontend/shell/overlays.js";
import { createShellPluginManager } from "../../frontend/shell/plugins.js";
import { createShellSessionStateController } from "../../frontend/shell/session_state.js";
import * as vaultLifecycleModule from "../../frontend/shell/vault_lifecycle.js";
import { createShellVaultLifecycle } from "../../frontend/shell/vault_lifecycle.js";
import { createWorkspaceStore } from "../../frontend/tiling/workspace_store.js";
import * as httpSseModule from "../../frontend/transport/http_sse.js";
import * as tauriEventsModule from "../../frontend/transport/tauri_events.js";
import * as pluginsTrustModule from "../../frontend/views/plugins_trust.js";
import { createShellSettingsController } from "../../frontend/views/settings.js";
import * as settingsNavModule from "../../frontend/views/settings_nav.js";
import { createSettingsPluginsActionsController } from "../../frontend/views/settings_plugins_actions.js";
import * as vaultModule from "../../frontend/views/vault.js";
import { createVaultViewController } from "../../frontend/views/vault.js";
import {
    createMockDocument,
    createMockDocumentFromIndexHtml,
    createMockGlobalObject,
    flushMicrotasks,
} from "./helpers/mock_dom.mjs";

test("regression: settings controller runs plugin section cleanup exactly once across dispose() and disposer", () => {
    const doc = createMockDocumentFromIndexHtml();
    const elements = queryShellElements(doc);
    const controller = createShellSettingsController({
        addListener: (target, eventName, handler, capture = false) =>
            target?.addEventListener(eventName, handler, capture),
        documentObject: doc,
        elements,
        onNotify: () => {},
        onPluginsChanged: async () => {},
        onThemeChange: () => {},
        onWindowFrameChange: async () => {},
    });

    let cleanupCalls = 0;
    const disposeSection = controller.registerPluginSection("demo-plugin", {
        id: "demo-section",
        mount: () => () => {
            cleanupCalls += 1;
        },
        title: "Demo",
    });

    controller.dispose();
    disposeSection();
    disposeSection();

    assert.equal(
        cleanupCalls,
        1,
        "plugin section cleanup must run only once when settingsController.dispose() precedes plugin unload disposer"
    );
});

test("regression: vault controller tracks/detaches listeners on dispose, honors isOverlayModalOpen, and restores focus on Escape", () => {
    const doc = createMockDocumentFromIndexHtml();
    const elements = queryShellElements(doc);
    const globalObject = createMockGlobalObject();
    let overlayOpen = false;
    let languageChanges = 0;
    let capabilityCalls = 0;

    const controller = createVaultViewController({
        addListener: (target, eventName, handler, capture = false) =>
            target?.addEventListener(eventName, handler, capture),
        contextMenu: { close() {}, isOpen: () => false, open() {} },
        documentObject: doc,
        elements,
        globalObject,
        isOverlayModalOpen: () => overlayOpen,
        onLanguageChange: () => {
            languageChanges += 1;
        },
        onNotify: () => {},
        onOpenVault: async () => null,
        onVaultActivated: async () => {},
    });

    // Escape on quick switcher restores focus to #ribbon-vault-button.
    controller.setVaultPath("/tmp/demo");
    controller.openQuickSwitcher();
    const popoverButton = elements.vaultSwitcherPopover.querySelector("button");
    assert.ok(popoverButton, "quick switcher must contain a focusable button");
    popoverButton.focus();
    assert.equal(doc.activeElement, popoverButton);
    doc.dispatchEvent({ key: "Escape", type: "keydown" });
    assert.equal(elements.vaultSwitcherPopover.hidden, true);
    assert.equal(
        doc.activeElement,
        elements.ribbonVaultButton,
        "Escape dismissing quick switcher must restore focus to ribbon vault button"
    );

    // While an overlay modal is open, Vault modal ignores Escape and Tab focus trap stays inactive.
    controller.openVaultManager();
    assert.equal(elements.vaultModal.hidden, false);
    overlayOpen = true;
    const escapeBlocked = doc.dispatchEvent({ key: "Escape", type: "keydown" });
    assert.equal(escapeBlocked.defaultPrevented, false);
    assert.equal(elements.vaultModal.hidden, false);
    const tabBlocked = doc.dispatchEvent({ key: "Tab", type: "keydown" });
    assert.equal(tabBlocked.defaultPrevented, false);

    overlayOpen = false;
    doc.dispatchEvent({ key: "Escape", type: "keydown" });
    assert.equal(elements.vaultModal.hidden, true);

    // dispose() removes all listeners and blocks setTransport() / post-dispose callbacks.
    const docListenerCountBeforeDispose = doc.listenerCount();
    assert.ok(docListenerCountBeforeDispose > 0);
    controller.dispose();
    controller.dispose();
    assert.equal(doc.listenerCount(), 0, "vault controller dispose() must detach document listeners");
    assert.equal(
        elements.ribbonVaultButton.listenerCount(),
        0,
        "vault controller dispose() must detach button listeners"
    );

    controller.setTransport({
        async getPlatformCapabilities() {
            capabilityCalls += 1;
            return null;
        },
    });
    assert.equal(capabilityCalls, 0, "setTransport() after dispose() must not probe capabilities");
    elements.vaultLanguageSelect.value = "de";
    elements.vaultLanguageSelect.dispatchEvent({ type: "change" });
    assert.equal(languageChanges, 0);
});

test("regression: bootstrapShellHost returns immediately without touching transport when host is already disposed", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const globalObject = createMockGlobalObject();
    const host = createShellHost({ documentObject: doc, globalObject });
    host.dispose();

    let runtimeCalls = 0;
    await host.bootstrap(
        /** @type {any} */ ({
            async getRuntimeStatus() {
                runtimeCalls += 1;
                return { coreVersion: "0.1.0", eventSeq: 1, vaultEpoch: 1, vaultState: "closed" };
            },
            kind: "http",
        })
    );
    assert.equal(runtimeCalls, 0, "bootstrap() after dispose() must not call transport.getRuntimeStatus()");
});

test("regression: config writes serialize per setting and prevent config round-trip TOCTOU overwrites", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const globalObject = createMockGlobalObject();
    const workspaceStore = createWorkspaceStore();
    const state = createInitialShellState(doc);
    const { emit, emitAsync } = createShellEventBus(state, () => {});

    const startedWrites = [];
    const committedWrites = [];
    const pendingResolvers = [];
    state.transport = /** @type {any} */ ({
        async getSettings() {
            const globalMap = { app: { reduced_motion: "system" }, global: { theme: "dark" } };
            return {
                device: { global: structuredClone(globalMap), plugins: {} },
                effective: { global: structuredClone(globalMap), plugins: {} },
            };
        },
        kind: "http",
        settingsSet(request) {
            const { bucket, key, scope, value } = request;
            startedWrites.push({ bucket, key, scope: `${scope.kind}:${scope.name}`, value });
            return new Promise((resolve) => {
                pendingResolvers.push(() => {
                    committedWrites.push({ key, value });
                    resolve({
                        bucket: bucket ?? "device",
                        bucketEntries: { [key]: value },
                        effectiveEntries: { [key]: value },
                        scope,
                    });
                });
            });
        },
    });

    const appearance = createShellAppearanceController({
        documentObject: doc,
        emit,
        getSettingsController: () => null,
        globalObject,
        notify: () => {},
        renderTopBar: () => {},
        state,
        workspaceStore,
    });

    // Rapid theme toggles serialize strictly so write 2 does not start until write 1 settles.
    appearance.persistThemeOption("light");
    appearance.persistThemeOption("dark");
    assert.equal(startedWrites.length, 1, "second toggle for same key must wait for first write");
    assert.equal(startedWrites[0].value, "light");

    // Different setting key proceeds independently without waiting on theme.
    appearance.setReducedMotion("reduce", { persist: true });
    assert.equal(startedWrites.length, 2);
    assert.equal(startedWrites[1].key, "reduced_motion");

    pendingResolvers.shift()?.();
    await flushMicrotasks();
    assert.equal(startedWrites.length, 3, "queued second theme write starts after first settles");
    assert.equal(startedWrites[2].value, "dark");

    pendingResolvers.shift()?.();
    pendingResolvers.shift()?.();
    await appearance.flushPendingShellConfigWrites();
    assert.deepEqual(
        committedWrites.filter((entry) => entry.key === "theme").map((entry) => entry.value),
        ["light", "dark"]
    );

    // Settings round-trip TOCTOU: local theme write starts and finishes WHILE getSettings() is in flight.
    let resolveStaleGetConfig = null;
    state.transport = /** @type {any} */ ({
        getSettings() {
            return new Promise((resolve) => {
                resolveStaleGetConfig = resolve;
            });
        },
        async getRuntimeStatus() {
            return { eventSeq: 2, vaultEpoch: 1, vaultState: "open", vaultPath: "/tmp/v1" };
        },
        kind: "http",
        async listEntities() {
            return [];
        },
        async listFolders() {
            return [];
        },
        async listVaultFiles() {
            return [];
        },
        async settingsSet(request) {
            return {
                bucket: request?.bucket ?? "device",
                bucketEntries: { [request?.key]: request?.value },
                effectiveEntries: { [request?.key]: request?.value },
                scope: request?.scope,
            };
        },
    });

    const eventController = createShellEventController({
        captureConfigWriteState: appearance.captureConfigWriteState,
        emit,
        emitAsync,
        hasPendingHeaderModeWrite: appearance.hasPendingHeaderModeWrite,
        hasPendingLanguageWrite: appearance.hasPendingLanguageWrite,
        hasPendingReducedMotionWrite: appearance.hasPendingReducedMotionWrite,
        hasPendingThemeWrite: appearance.hasPendingThemeWrite,
        notify: () => {},
        pluginManager: {
            async reconcileUiPlugins() {},
            unloadExternalUiPlugins() {},
        },
        refreshWindowState: async () => state.windowState,
        setLanguage: appearance.setLanguage,
        setReducedMotion: appearance.setReducedMotion,
        setTheme: appearance.setTheme,
        setWindowHeaderMode: appearance.setWindowHeaderMode,
        settingsController: /** @type {any} */ ({
            async refreshFileHandlers() {},
            async refreshPluginsList() {
                return [];
            },
            async refreshServerStatus() {},
            setExternalPluginsPath() {},
            setPluginPolicy() {},
            setRestoreWorkspaceState() {},
        }),
        state,
        vaultController: /** @type {any} */ ({
            closeVaultManager() {},
            openVaultManager() {},
            async refreshVaults() {},
            setLanguage() {},
            setVaultPath() {},
        }),
    });

    const externalPromise = eventController.handleExternalConfigChanged({
        event: {
            bucket: "device",
            keys: ["theme"],
            scope: { kind: "global", name: "global" },
            type: "settings_changed",
        },
        seq: 1,
        source: "core",
        vaultEpoch: 1,
    });
    // Local user changes theme to "light" and write finishes BEFORE stale getSettings() resolves with "dark".
    appearance.persistThemeOption("light");
    await appearance.flushPendingShellConfigWrites();
    assert.equal(appearance.hasPendingThemeWrite(), false);
    assert.equal(state.themePreference, "light");

    resolveStaleGetConfig?.({
        device: {
            global: {
                app: { reduced_motion: "reduce" },
                global: { theme: "dark" },
            },
            plugins: {},
        },
        effective: {
            global: {
                app: { reduced_motion: "reduce" },
                global: { theme: "dark" },
            },
            plugins: {},
        },
    });
    await externalPromise;
    assert.equal(
        state.themePreference,
        "light",
        "stale settings snapshot must not revert local theme change committed mid-fetch"
    );

    // Same TOCTOU guard must hold during hydrateOpenVaultSnapshot and handleCoreResync.
    const hydratePromise = eventController.hydrateOpenVaultSnapshot("/tmp/v1", null);
    await flushMicrotasks();
    appearance.setWindowHeaderMode("auto", { persist: true });
    await appearance.flushPendingShellConfigWrites();
    resolveStaleGetConfig?.({
        device: {
            global: {
                app: { window_header_mode: "pinned" },
                global: { theme: "light" },
            },
            plugins: {},
        },
        effective: {
            global: {
                app: { window_header_mode: "pinned" },
                global: { theme: "light" },
            },
            plugins: {},
        },
    });
    await hydratePromise;
    assert.equal(
        state.windowHeaderMode,
        "auto",
        "stale hydrateOpenVaultSnapshot config must not revert mid-fetch windowHeaderMode change"
    );

    state.activeVaultEpoch = 1;
    const resyncPromise = eventController.handleCoreResync({
        event: { reason: "sse_reconnected", type: "resync_required" },
        seq: 3,
        source: "core",
        vaultEpoch: 1,
    });
    await flushMicrotasks();
    appearance.setReducedMotion("no-preference", { persist: true });
    await appearance.flushPendingShellConfigWrites();
    resolveStaleGetConfig?.({
        modules: {
            app: { reduced_motion: "system", window_header_mode: "auto" },
            global: { theme: "light" },
        },
    });
    await resyncPromise;
    assert.equal(
        state.reducedMotion,
        "no-preference",
        "stale handleCoreResync config must not revert mid-fetch reducedMotion change"
    );
});

test("regression: command registry rejects null/empty non-built-in pluginId and trims unregisterPluginCommands", () => {
    const registry = createShellCommandRegistry();

    assert.throws(
        () => registry.registerCommand(null, { id: "hijack", run() {}, title: "Hijack" }),
        /non-empty plugin ID/i
    );
    assert.throws(
        () => registry.registerCommand("   ", { id: "hijack2", run() {}, title: "Hijack 2" }),
        /non-empty plugin ID/i
    );

    // Built-in command still allowed with null pluginId.
    const disposeBuiltIn = registry.registerCommand(
        null,
        { id: "shell:test-builtin", run() {}, title: "Built-in" },
        { isBuiltIn: true }
    );
    assert.equal(registry.getCommands().length, 1);

    registry.registerCommand("  acme-ext  ", { id: "run", run() {}, title: "Run" });
    assert.equal(registry.getCommands().some((cmd) => cmd.id === "acme-ext:run"), true);
    assert.equal(registry.unregisterPluginCommands("  acme-ext  "), 1);
    assert.equal(registry.getCommands().some((cmd) => cmd.id === "acme-ext:run"), false);
    disposeBuiltIn();
});

test("regression: Android Back priority and stacked modal focus restoration in overlays.js", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const elements = queryShellElements(doc);
    const globalObject = createMockGlobalObject();
    const overlayController = createShellOverlayController({ documentObject: doc, globalObject });

    let fastSwitcherOpen = true;
    let fastSwitcherClosed = 0;
    let shortcutsOpen = true;
    let quickSwitcherRestoreArgs = [];

    const backHandler = createAndroidBackHandler({
        contextMenu: { close() {}, isOpen: () => false },
        elements,
        fastSwitcher: {
            close() {
                fastSwitcherOpen = false;
                fastSwitcherClosed += 1;
            },
            isOpen: () => fastSwitcherOpen,
        },
        overlayController,
        settingsController: { closeSettings() {} },
        shortcutsModal: { close() {}, isOpen: () => shortcutsOpen },
        state: { disposed: false, vaultSnapshot: null },
        syncAppShellInert() {},
        tilingStage: { isActionMenuOpen: () => false },
        vaultController: {
            closeQuickSwitcher(restoreFocus) {
                quickSwitcherRestoreArgs.push(restoreFocus);
                elements.vaultSwitcherPopover.hidden = true;
            },
            closeVaultManager() {},
        },
        workspaceStore: { getActiveWorkspace: () => null },
    });

    // 1. Blocking startup error screen suppresses Android Back so underlying surfaces are untouched.
    elements.startupErrorScreen.hidden = false;
    assert.equal(backHandler(), false);
    assert.equal(fastSwitcherClosed, 0);
    elements.startupErrorScreen.hidden = true;

    // 2. Quick switcher passes restoreTriggerFocus = true.
    elements.vaultSwitcherPopover.hidden = false;
    assert.equal(backHandler(), true);
    assert.deepEqual(quickSwitcherRestoreArgs, [true]);

    // 3. Overlay modal closes BEFORE fastSwitcher and shortcutsModal.
    const dialog = overlayController.showDialog({ body: "Top modal", title: "Confirm" });
    assert.equal(overlayController.isModalOpen(), true);
    assert.equal(backHandler(), true);
    assert.equal(overlayController.isModalOpen(), false);
    assert.equal(fastSwitcherClosed, 0);
    dialog.close();

    // 4. Stacked modals: closing non-top modal does not steal focus from top modal; closing top modal focuses lower modal.
    const trigger = elements.ribbonSettingsButton;
    trigger.focus();
    const modal1Btn = doc.createElement("button");
    modal1Btn.textContent = "Modal 1 Action";
    const modal1 = overlayController.showDialog({
        body: (host) => {
            host.appendChild(modal1Btn);
        },
        title: "First",
    });
    modal1Btn.focus();

    const modal2Btn = doc.createElement("button");
    modal2Btn.textContent = "Modal 2 Action";
    const modal2 = overlayController.showDialog({
        body: (host) => {
            host.appendChild(modal2Btn);
        },
        title: "Second",
    });
    modal2Btn.focus();

    // Closing non-top modal1 must NOT steal focus away from modal2Btn.
    modal1.close();
    assert.equal(doc.activeElement, modal2Btn, "closing non-top modal must not steal focus");
    modal2.close();

    // Re-test stacked top close focusing underlying modal, then restoring trigger on last close.
    trigger.focus();
    const bottomBtn = doc.createElement("button");
    bottomBtn.textContent = "Bottom";
    const bottomModal = overlayController.showDialog({
        body: (host) => {
            host.appendChild(bottomBtn);
        },
        title: "Bottom",
    });
    bottomBtn.focus();
    const topBtn = doc.createElement("button");
    topBtn.textContent = "Top";
    const topModal = overlayController.showDialog({
        body: (host) => {
            host.appendChild(topBtn);
        },
        title: "Top",
    });
    topBtn.focus();

    topModal.close();
    assert.equal(doc.activeElement, bottomBtn, "closing top modal must focus underlying modal");
    bottomModal.close();
    assert.equal(doc.activeElement, trigger, "closing final modal must restore original trigger focus");
    overlayController.dispose();
});

test("regression: declarative views persist per-window state via windowShell.registerStateProvider for both declarative-only and hybrid plugins", async () => {
    const doc = createMockDocument();
    const globalObject = createMockGlobalObject();
    const state = createInitialShellState(doc);
    state.activeVaultEpoch = 1;
    state.transport = /** @type {any} */ ({
        async queryVault() {
            return { hasMore: false, items: [], nextCursor: null, totalCount: 0 };
        },
    });
    const { on } = createShellEventBus(state, () => {});
    const workspaceStore = createWorkspaceStore();

    const manager = createShellDeclarativeViewsManager(
        /** @type {any} */ ({
            documentObject: doc,
            globalObject,
            notify: () => {},
            on,
            openEntity: () => false,
            reconcileShellView: () => {},
            renderRibbon: () => {},
            state,
            workspaceStore,
        })
    );

    const declarativeOnlyPlugin = {
        active: true,
        declarativeViews: [
            {
                actions: [],
                columns: [{ field: "title", label: "Title", renderer: "text", sortable: true }],
                defaultSort: null,
                description: "Tasks",
                entityDirective: "task",
                filters: [],
                id: "tasks",
                order: 10,
                title: "Tasks",
                viewType: "table",
            },
        ],
        id: "acme-tasks",
        name: "Acme Tasks",
        origin: "external",
        status: "active",
    };
    const hybridPlugin = {
        active: true,
        declarativeViews: [
            {
                actions: [],
                columns: [{ field: "title", label: "Title", renderer: "text", sortable: true }],
                defaultSort: null,
                description: "Hybrid Board",
                entityDirective: "note",
                filters: [],
                id: "hybrid-list",
                order: 12,
                title: "Hybrid List",
                viewType: "table",
            },
        ],
        id: "acme-hybrid",
        name: "Acme Hybrid",
        origin: "external",
        status: "active",
        ui: { entry: "ui/index.js" },
    };

    manager.reconcile([declarativeOnlyPlugin, hybridPlugin]);

    const makeMockWindowShell = () => {
        /** @type {any} */
        let registeredProvider = null;
        let dirtyCount = 0;
        let disposedCount = 0;
        const windowShell = {
            onCaptureCloseState: () => () => {},
            registerStateProvider(provider) {
                registeredProvider = provider;
                const handle = () => {
                    disposedCount += 1;
                };
                handle.dispose = handle;
                handle.markDirty = () => {
                    dirtyCount += 1;
                };
                return handle;
            },
            setHeaderBadge() {},
            setSubtitle() {},
        };
        return {
            getDirtyCount: () => dirtyCount,
            getDisposedCount: () => disposedCount,
            getProvider: () => registeredProvider,
            windowShell,
        };
    };

    // 1. Declarative-only plugin registers per-window provider, supports resetToDefault/restore, and cleans up on unmount.
    const declTypeSpec = workspaceStore.getWindowType("declarative-view:acme-tasks:tasks");
    assert.ok(declTypeSpec !== null);
    const shellA = makeMockWindowShell();
    const containerA = doc.createElement("div");
    doc.body.appendChild(containerA);
    const unmountA = declTypeSpec.mount({
        container: containerA,
        restoredState: { filterQuery: "Alpha", sort: null },
        windowId: "win-1",
        windowShell: /** @type {any} */ (shellA.windowShell),
    });
    await flushMicrotasks();
    assert.ok(shellA.getProvider() !== null, "declarative-only window must register per-window state provider");
    assert.equal(containerA.querySelector(".dview-filter-input")?.value, "Alpha");
    assert.deepEqual(shellA.getProvider().capture(), { filterQuery: "Alpha", sort: null });

    shellA.getProvider().resetToDefault();
    await flushMicrotasks();
    assert.equal(
        containerA.querySelector(".dview-filter-input")?.value,
        "",
        "resetToDefault() must reset mounted window and pass restoredState: null on remount"
    );

    shellA.getProvider().restore({
        data: { filterQuery: "Beta", sort: { by: "title", direction: "desc" } },
        version: 1,
    });
    await flushMicrotasks();
    assert.equal(containerA.querySelector(".dview-filter-input")?.value, "Beta");
    assert.deepEqual(shellA.getProvider().capture(), {
        filterQuery: "Beta",
        sort: { by: "title", direction: "desc" },
    });

    shellA.getProvider().restore({ data: null, version: 1 });
    await flushMicrotasks();
    assert.equal(
        containerA.querySelector(".dview-filter-input")?.value,
        "",
        "restore() with empty data must reset mounted window to default"
    );

    unmountA();
    assert.equal(shellA.getDisposedCount(), 1, "unmounting declarative view window must dispose state provider");

    // 2. Hybrid plugin (with ui.entry) ALSO registers per-window state provider via windowShell.registerStateProvider.
    const hybridTypeSpec = workspaceStore.getWindowType("declarative-view:acme-hybrid:hybrid-list");
    assert.ok(hybridTypeSpec !== null);
    const shellHybrid = makeMockWindowShell();
    const containerHybrid = doc.createElement("div");
    doc.body.appendChild(containerHybrid);
    const unmountHybrid = hybridTypeSpec.mount({
        container: containerHybrid,
        restoredState: null,
        windowId: "win-hybrid-1",
        windowShell: /** @type {any} */ (shellHybrid.windowShell),
    });
    await flushMicrotasks();
    assert.ok(
        shellHybrid.getProvider() !== null,
        "hybrid plugin declarative view must persist state via windowShell.registerStateProvider"
    );
    const hybridFilter = containerHybrid.querySelector(".dview-filter-input");
    assert.ok(hybridFilter !== null);
    hybridFilter.value = "HybridFilter";
    hybridFilter.dispatchEvent({ type: "input" });
    assert.equal(shellHybrid.getDirtyCount() > 0, true, "editing filter in hybrid view must mark window state dirty");
    assert.deepEqual(shellHybrid.getProvider().capture(), {
        filterQuery: "HybridFilter",
        sort: null,
    });
    shellHybrid.getProvider().restore({
        data: { filterQuery: "RestoredHybrid", sort: { by: "title", direction: "asc" } },
        version: 1,
    });
    await flushMicrotasks();
    assert.equal(containerHybrid.querySelector(".dview-filter-input")?.value, "RestoredHybrid");

    unmountHybrid();
    assert.equal(shellHybrid.getDisposedCount(), 1);
    manager.unloadAll();
});

test("regression: session_state superseded provider unregister() preserves active provider dirty and manual state", async () => {
    const doc = createMockDocument();
    const state = createInitialShellState(doc);
    state.activeVaultEpoch = 1;
    state.vaultSnapshot = /** @type {any} */ ({ vaultPath: "/tmp/demo" });
    state.pluginDescriptors.set(
        "demo-plugin",
        /** @type {any} */ ({ active: true, id: "demo-plugin", origin: "core", status: "active" })
    );
    state.loadedPlugins.set("demo-plugin", /** @type {any} */ ({ origin: "core" }));

    const savedBatches = [];
    state.transport = /** @type {any} */ ({
        async saveWorkspaceStateBatch(batch) {
            savedBatches.push(batch);
            return { saved: true };
        },
    });

    const controller = createShellSessionStateController({
        debounceMs: 5000,
        emit: () => {},
        ensureDefaultWindowOpen: () => {},
        reconcileShellView: () => {},
        settingsController: /** @type {any} */ ({ setRestoreWorkspaceState() {} }),
        state,
        workspaceStore: createWorkspaceStore(),
    });

    const disposers = new Set();
    const api = controller.createPluginStateApi(
        /** @type {any} */ ({ id: "demo-plugin", origin: "core" }),
        disposers,
        () => true
    );

    const unregisterOld = api.registerProvider({
        capture: () => ({ source: "old" }),
        restore: () => true,
        version: 1,
    });
    const unregisterNew = api.registerProvider({
        capture: () => ({ source: "new" }),
        restore: () => true,
        version: 1,
    });

    api.markDirty();
    await api.save({ manual: true }, { immediate: false, version: 1 });
    // Calling stale unregisterOld() must NOT wipe the active provider's dirty or pending manual state!
    unregisterOld();
    assert.equal(controller.hasPendingChanges(), true);

    await controller.flush({ immediate: true });
    assert.equal(savedBatches.length, 1);
    assert.deepEqual(savedBatches[0].plugins?.["demo-plugin"]?.data, { manual: true });

    unregisterNew();
    controller.dispose();
});

test("regression: window chrome controller guards disposed state before and after awaits", async () => {
    const doc = createMockDocument();
    const state = createInitialShellState(doc);
    const notifications = [];
    let capabilityCalls = 0;
    let windowStateCalls = 0;
    let resolveConfigWrite = null;

    state.transport = /** @type {any} */ ({
        async getPlatformCapabilities() {
            capabilityCalls += 1;
            return { folderPickerSupported: true };
        },
        async getWindowState() {
            windowStateCalls += 1;
            return { available: true, decorated: false, frameMode: "custom", maximized: false, platform: "linux" };
        },
        settingsSet() {
            return new Promise((resolve) => {
                resolveConfigWrite = resolve;
            });
        },
    });

    const chrome = createWindowChromeController({
        documentObject: doc,
        getSettingsController: () => null,
        getVaultController: () => null,
        notify: (message, tone) => notifications.push({ message, tone }),
        state,
    });

    const changePromise = chrome.handleWindowFrameChange("native");
    state.disposed = true;
    resolveConfigWrite?.();
    await changePromise;
    assert.equal(windowStateCalls, 0, "disposed handleWindowFrameChange must skip refreshWindowState");
    assert.equal(notifications.length, 0, "disposed handleWindowFrameChange must not notify");

    await chrome.refreshPlatformCapabilities();
    await chrome.refreshWindowState();
    assert.equal(capabilityCalls, 0, "disposed refreshPlatformCapabilities must exit immediately");
    assert.equal(windowStateCalls, 0, "disposed refreshWindowState must exit immediately");
});

test("regression: plugin loader passes latestDescriptor when pluginDescriptors updates mid-loop", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const elements = queryShellElements(doc);
    const globalObject = createMockGlobalObject();
    const state = createInitialShellState(doc);
    const { emit, on } = createShellEventBus(state, () => {});
    const workspaceStore = createWorkspaceStore();
    const importedUrls = [];

    const shaAlphaV1 = "a".repeat(64);
    const shaBetaV1 = "b".repeat(64);
    const shaBetaV2 = "c".repeat(64);
    const firstPlugin = {
        active: true,
        id: "core-alpha",
        origin: "core",
        packageSha256: shaAlphaV1,
        required: true,
        status: "active",
        ui: { entry: "alpha.js", styles: null, tagName: null },
        uiSlots: [],
    };
    const secondPluginStale = {
        active: true,
        id: "core-beta",
        origin: "core",
        packageSha256: shaBetaV1,
        required: false,
        status: "active",
        ui: { entry: "beta-v1.js", styles: null, tagName: null },
        uiSlots: [],
    };
    const secondPluginUpdated = {
        ...secondPluginStale,
        packageSha256: shaBetaV2,
        ui: { entry: "beta-v2.js", styles: null, tagName: null },
    };

    state.transport = /** @type {any} */ ({
        resolvePluginAssetUrl: (pluginId, assetPath) => `http://127.0.0.1/plugins/${pluginId}/${assetPath}`,
    });

    const manager = createShellPluginManager(
        /** @type {any} */ ({
            contextMenu: { closeForOwner() {} },
            documentObject: doc,
            elements,
            emit,
            ensureDefaultWindowOpen: () => {},
            globalObject,
            importPluginModule: async (url) => {
                importedUrls.push(url);
                if (url.includes("core-alpha")) {
                    // Simulate descriptor update for core-beta while core-alpha is importing.
                    state.pluginDescriptors.set("core-beta", /** @type {any} */ (secondPluginUpdated));
                }
                return { activate: () => ({ dispose() {} }) };
            },
            isModalOpen: () => false,
            notify: () => {},
            on,
            overlayController: { closeForOwner() {} },
            reconcileShellView: () => {},
            renderRibbon: () => {},
            renderTopBar: () => {},
            settingsController: /** @type {any} */ ({ setPluginRuntimeErrors() {} }),
            state,
            workspaceStore,
        })
    );

    await manager.loadUiPlugins([/** @type {any} */ (firstPlugin), /** @type {any} */ (secondPluginStale)], {
        skipDefaultWindow: true,
    });

    assert.equal(
        importedUrls.some((url) => url.includes("beta-v2.js") && url.includes(`v=${shaBetaV2.slice(0, 12)}`)),
        true,
        `expected beta-v2.js with updated SHA-256 from latestDescriptor, got: ${JSON.stringify(importedUrls)}`
    );
    assert.equal(importedUrls.some((url) => url.includes("beta-v1.js")), false);
    manager.unloadAllPlugins();
});

test("regression: internal module helpers are no longer dead-exported", () => {
    assert.equal("buildPluginNavButton" in settingsNavModule, false);
    assert.equal("sortSectionsAlphabetically" in settingsNavModule, false);
    assert.equal("formatRiskLabel" in pluginsTrustModule, false);
    assert.equal("hasPendingHostPermissions" in pluginsTrustModule, false);
    assert.equal("createStratomiconBrandLogo" in vaultModule, false);
    assert.equal("extractParentPath" in vaultModule, false);
    assert.equal("formatVaultShortName" in vaultModule, false);
    assert.equal("MAX_SSE_BUFFER_BYTES" in httpSseModule, false);
    assert.equal("appendNormalizedSseChunk" in httpSseModule, false);
    assert.equal("parseSseFrame" in httpSseModule, false);
    assert.equal("resolveTauriEventListener" in tauriEventsModule, false);
    assert.equal("subscribeTauriChannel" in tauriEventsModule, false);
    assert.equal("persistShellConfigOption" in hostActionsModule, false);
    assert.equal("persistShellConfigOption" in shellDomModule, false);
    assert.equal("bindGlobalUiErrorHandlers" in hostObserversModule, false);
    assert.equal("fallbackStageRect" in hostObserversModule, false);
    assert.equal("measureStageElementRect" in hostObserversModule, false);
    assert.equal("WINDOW_CLOSE_FLUSH_TIMEOUT_MS" in vaultLifecycleModule, false);
    assert.equal("flushWithTimeout" in vaultLifecycleModule, false);

    const documentObject = createMockDocumentFromIndexHtml();
    const state = createInitialShellState(documentObject);
    const { emit } = createShellEventBus(state, () => {});
    const appearance = createShellAppearanceController({
        documentObject,
        emit,
        getSettingsController: () => null,
        notify: () => {},
        renderTopBar: () => {},
        state,
        workspaceStore: createWorkspaceStore(),
    });
    assert.equal("persistShellConfigOption" in appearance, false);
});

test("regression: unloadExternalUiPlugins purges queuedReconcile external entries so unloaded external declarative views and stylesheets cannot resurrect", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const elements = queryShellElements(documentObject);
    const globalObject = createMockGlobalObject();
    const state = createInitialShellState(documentObject);
    const { emit, on } = createShellEventBus(state, () => {});
    const workspaceStore = createWorkspaceStore();

    /** @type {((moduleValue: unknown) => void) | null} */
    let resolveCoreImport = null;
    const corePlugin = {
        active: true,
        id: "core-alpha",
        origin: "core",
        packageSha256: "a".repeat(64),
        required: true,
        status: "active",
        ui: { entry: "alpha.js", styles: null, tagName: null },
        uiSlots: [],
    };
    const externalDeclarativePlugin = {
        active: true,
        declarativeViews: [
            {
                actions: [],
                columns: [{ field: "title", label: "Title", renderer: "text", sortable: true }],
                defaultSort: null,
                description: "Board",
                entityDirective: "task",
                filters: [],
                id: "board",
                order: 10,
                title: "Board",
                viewType: "table",
            },
        ],
        id: "acme-ext-views",
        name: "Acme External Views",
        origin: "external",
        packageSha256: "b".repeat(64),
        status: "active",
    };

    state.transport = /** @type {any} */ ({
        resolvePluginAssetUrl: (pluginId, assetPath) =>
            `http://127.0.0.1/plugins/${pluginId}/${assetPath}`,
    });

    const manager = createShellPluginManager(
        /** @type {any} */ ({
            contextMenu: { closeForOwner() {} },
            documentObject,
            elements,
            emit,
            ensureDefaultWindowOpen: () => {},
            globalObject,
            importPluginModule: (url) => {
                if (url.includes("core-alpha")) {
                    return new Promise((resolve) => {
                        resolveCoreImport = resolve;
                    });
                }
                return Promise.resolve({ activate: () => ({ dispose() {} }) });
            },
            isModalOpen: () => false,
            notify: () => {},
            on,
            overlayController: { closeForOwner() {} },
            reconcileShellView: () => {},
            renderRibbon: () => {},
            renderTopBar: () => {},
            settingsController: /** @type {any} */ ({ setPluginRuntimeErrors() {} }),
            state,
            workspaceStore,
        })
    );

    // Pass 1 starts loading core-alpha and pauses mid-import.
    const pass1Promise = manager.reconcileUiPlugins([/** @type {any} */ (corePlugin)], {
        skipDefaultWindow: true,
    });
    await flushMicrotasks();

    // Pass 2 queues while Pass 1 is active, including an external declarative plugin and its stylesheet.
    const pass2Promise = manager.reconcileUiPlugins(
        [/** @type {any} */ (corePlugin), /** @type {any} */ (externalDeclarativePlugin)],
        { skipDefaultWindow: true }
    );
    const externalStyleLink = documentObject.createElement("link");
    externalStyleLink.setAttribute("rel", "stylesheet");
    externalStyleLink.setAttribute("data-plugin-style", "acme-ext-views");
    documentObject.head.appendChild(externalStyleLink);

    // Vault closes/switches while Pass 1 is still in flight.
    manager.unloadExternalUiPlugins();

    // Now Pass 1 completes and drains queuedReconcile.
    resolveCoreImport?.({ activate: () => ({ dispose() {} }) });
    await Promise.all([pass1Promise, pass2Promise]);

    assert.equal(
        workspaceStore.getWindowType("declarative-view:acme-ext-views:board"),
        null,
        "queued reconcile drained after unloadExternalUiPlugins must not re-register unloaded external declarative views"
    );
    assert.equal(
        documentObject.head.querySelector('link[data-plugin-style="acme-ext-views"]'),
        null,
        "queued reconcile drained after unloadExternalUiPlugins must not retain stylesheets for unloaded external plugins"
    );
    assert.equal(state.pluginDescriptors.has("acme-ext-views"), false);
    assert.equal(state.loadedPlugins.has("core-alpha"), true);
    manager.unloadAllPlugins();
});

test("regression: activateVaultSnapshot prevents config round-trip TOCTOU when a setting toggles mid-activation", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const globalObject = createMockGlobalObject();
    const workspaceStore = createWorkspaceStore();
    const state = createInitialShellState(documentObject);
    const { emit, emitAsync } = createShellEventBus(state, () => {});

    /** @type {((config: unknown) => void) | null} */
    let resolveVaultConfig = null;
    state.transport = /** @type {any} */ ({
        getSettings() {
            return new Promise((resolve) => {
                resolveVaultConfig = resolve;
            });
        },
        async getRuntimeStatus() {
            return { eventSeq: 4, vaultEpoch: 2, vaultPath: "/tmp/v2", vaultState: "open" };
        },
        kind: "http",
        async settingsSet(request) {
            return {
                bucket: request?.bucket ?? "device",
                bucketEntries: { [request?.key]: request?.value },
                effectiveEntries: { [request?.key]: request?.value },
                scope: request?.scope,
            };
        },
    });

    const appearance = createShellAppearanceController({
        documentObject,
        emit,
        getSettingsController: () => null,
        globalObject,
        notify: () => {},
        renderTopBar: () => {},
        state,
        workspaceStore,
    });

    const settingsStub = /** @type {any} */ ({
        async refreshFileHandlers() {},
        async refreshPluginsList() {
            return [];
        },
        async refreshServerStatus() {},
        setExternalPluginsPath() {},
        setPluginPolicy() {},
        setRestoreWorkspaceState() {},
    });
    const vaultStub = /** @type {any} */ ({
        closeVaultManager() {},
        openVaultManager() {},
        async refreshVaults() {},
        setLanguage() {},
        setVaultPath() {},
    });

    const eventController = createShellEventController({
        captureConfigWriteState: appearance.captureConfigWriteState,
        emit,
        emitAsync,
        hasPendingHeaderModeWrite: appearance.hasPendingHeaderModeWrite,
        hasPendingLanguageWrite: appearance.hasPendingLanguageWrite,
        hasPendingReducedMotionWrite: appearance.hasPendingReducedMotionWrite,
        hasPendingThemeWrite: appearance.hasPendingThemeWrite,
        notify: () => {},
        pluginManager: {
            async reconcileUiPlugins() {},
            unloadExternalUiPlugins() {},
        },
        refreshWindowState: async () => state.windowState,
        setLanguage: appearance.setLanguage,
        setReducedMotion: appearance.setReducedMotion,
        setTheme: appearance.setTheme,
        setWindowHeaderMode: appearance.setWindowHeaderMode,
        settingsController: settingsStub,
        state,
        vaultController: vaultStub,
    });

    const vaultLifecycle = createShellVaultLifecycle({
        captureConfigWriteState: appearance.captureConfigWriteState,
        emitAsync,
        getEventController: () => eventController,
        getPluginManager: () =>
            /** @type {any} */ ({
                async reconcileUiPlugins() {},
                unloadExternalUiPlugins() {},
            }),
        getSessionStateController: () => null,
        getSettingsController: () => settingsStub,
        getVaultController: () => vaultStub,
        notify: () => {},
        state,
    });

    const activatePromise = vaultLifecycle.activateVaultSnapshot(
        /** @type {any} */ ({
            entities: [],
            files: [],
            folders: [],
            stats: null,
            vaultPath: "/tmp/v2",
        })
    );
    await flushMicrotasks();

    // User toggles theme to "light" and the settings write finishes while activateVaultSnapshot's Promise.all is still awaiting getSettings().
    appearance.persistThemeOption("light");
    await appearance.flushPendingShellConfigWrites();
    assert.equal(appearance.hasPendingThemeWrite(), false);
    assert.equal(state.themePreference, "light");

    resolveVaultConfig?.({
        device: {
            global: {
                app: { reduced_motion: "reduce" },
                global: { theme: "dark" },
            },
            plugins: {},
        },
        effective: {
            global: {
                app: { reduced_motion: "reduce" },
                global: { theme: "dark" },
            },
            plugins: {},
        },
    });
    await activatePromise;

    assert.equal(
        state.themePreference,
        "light",
        "stale activateVaultSnapshot getSettings must not overwrite user theme change committed mid-activation"
    );
    assert.equal(
        state.reducedMotion,
        "reduce",
        "non-conflicting settings from activateVaultSnapshot getSettings must still apply"
    );

    // End-to-end host.js wiring check: createShellHost must pass captureConfigWriteState into createShellVaultLifecycle.
    const hostDocument = createMockDocumentFromIndexHtml();
    const hostGlobal = createMockGlobalObject();
    const host = createShellHost({ documentObject: hostDocument, globalObject: hostGlobal });
    let configCallCount = 0;
    /** @type {((config: unknown) => void) | null} */
    let resolveHostActivateConfig = null;
    /** @type {Array<Promise<void>>} */
    const hostWritePromises = [];
    const hostBootstrapPromise = host.bootstrap(
        /** @type {any} */ ({
            getSettings() {
                configCallCount += 1;
                if (configCallCount === 1) {
                    return Promise.resolve({
                        device: { global: { app: {}, global: { theme: "dark" } }, plugins: {} },
                        effective: { global: { app: {}, global: { theme: "dark" } }, plugins: {} },
                    });
                }
                return new Promise((resolve) => {
                    resolveHostActivateConfig = resolve;
                });
            },
            async getPlatformCapabilities() {
                return { folderPickerSupported: false };
            },
            async getRuntimeStatus() {
                return {
                    coreVersion: "0.10.0",
                    eventSeq: 1,
                    vaultEpoch: 1,
                    vaultPath: "/tmp/v-host",
                    vaultState: "closed",
                };
            },
            async getServerStatus() {
                return { running: false };
            },
            async getWindowState() {
                return {
                    available: false,
                    decorated: true,
                    frameMode: "native",
                    maximized: false,
                    platform: "browser",
                };
            },
            kind: "http",
            async listFileHandlers() {
                return [];
            },
            async listPlugins() {
                return [];
            },
            async listVaults() {
                return { activeVaultId: null, activeVaultPath: null, vaults: [] };
            },
            async openVault(vaultPath) {
                return {
                    entities: [],
                    files: [],
                    folders: [],
                    stats: null,
                    vaultPath,
                };
            },
            settingsSet(request) {
                const promise = Promise.resolve({
                    bucket: request?.bucket ?? "device",
                    bucketEntries: { [request?.key]: request?.value },
                    effectiveEntries: { [request?.key]: request?.value },
                    scope: request?.scope,
                });
                hostWritePromises.push(promise.then(() => {}));
                return promise;
            },
            subscribeEvents() {
                return () => {};
            },
        })
    );
    await flushMicrotasks();
    assert.ok(resolveHostActivateConfig, "host bootstrap openVault must reach activateVaultSnapshot getSettings");

    // Trigger theme change through Shell Settings select while activateVaultSnapshot is awaiting getSettings().
    host.elements.settingsThemeSelect.value = "light";
    host.elements.settingsThemeSelect.dispatchEvent({ type: "change" });
    await Promise.all(hostWritePromises);
    await flushMicrotasks();
    assert.equal(hostDocument.documentElement.dataset.theme, "light");

    resolveHostActivateConfig?.({
        device: {
            global: {
                app: { reduced_motion: "reduce" },
                global: { theme: "dark" },
            },
            plugins: {},
        },
        effective: {
            global: {
                app: { reduced_motion: "reduce" },
                global: { theme: "dark" },
            },
            plugins: {},
        },
    });
    await hostBootstrapPromise;

    assert.equal(
        hostDocument.documentElement.dataset.theme,
        "light",
        "createShellHost must wire captureConfigWriteState into createShellVaultLifecycle"
    );
    assert.equal(hostDocument.documentElement.dataset.motion, "reduce");
    assert.equal(hostDocument.documentElement.dataset.density, undefined);
    host.dispose();
});

test("regression: hydrateOpenVaultSnapshot and handleCoreResync skip stale getSettings when a newer settings_changed advances configFetchGeneration", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const globalObject = createMockGlobalObject();
    const workspaceStore = createWorkspaceStore();
    const state = createInitialShellState(documentObject);
    state.activeVaultEpoch = 1;
    const { emit, emitAsync, on } = createShellEventBus(state, () => {});

    /** @type {Array<(config: unknown) => void>} */
    const configResolvers = [];
    /** @type {Array<unknown>} */
    const emittedConfigEvents = [];
    on("settings:changed", (config) => {
        emittedConfigEvents.push(config);
    });

    state.transport = /** @type {any} */ ({
        getSettings() {
            return new Promise((resolve) => {
                configResolvers.push(resolve);
            });
        },
        async getRuntimeStatus() {
            return { eventSeq: 5, vaultEpoch: 1, vaultPath: "/tmp/v1", vaultState: "open" };
        },
        kind: "http",
        async listEntities() {
            return [];
        },
        async listFolders() {
            return [];
        },
        async listVaultFiles() {
            return [];
        },
    });

    const appearance = createShellAppearanceController({
        documentObject,
        emit,
        getSettingsController: () => null,
        globalObject,
        notify: () => {},
        renderTopBar: () => {},
        state,
        workspaceStore,
    });

    const eventController = createShellEventController({
        captureConfigWriteState: appearance.captureConfigWriteState,
        emit,
        emitAsync,
        hasPendingHeaderModeWrite: appearance.hasPendingHeaderModeWrite,
        hasPendingLanguageWrite: appearance.hasPendingLanguageWrite,
        hasPendingReducedMotionWrite: appearance.hasPendingReducedMotionWrite,
        hasPendingThemeWrite: appearance.hasPendingThemeWrite,
        notify: () => {},
        pluginManager: {
            async reconcileUiPlugins() {},
            unloadExternalUiPlugins() {},
        },
        refreshWindowState: async () => state.windowState,
        setLanguage: appearance.setLanguage,
        setReducedMotion: appearance.setReducedMotion,
        setTheme: appearance.setTheme,
        setWindowHeaderMode: appearance.setWindowHeaderMode,
        settingsController: /** @type {any} */ ({
            async refreshFileHandlers() {},
            async refreshPluginsList() {
                return [];
            },
            async refreshServerStatus() {},
            setExternalPluginsPath() {},
            setPluginPolicy() {},
            setRestoreWorkspaceState() {},
        }),
        state,
        vaultController: /** @type {any} */ ({
            closeVaultManager() {},
            openVaultManager() {},
            async refreshVaults() {},
            setLanguage() {},
            setVaultPath() {},
        }),
    });

    // 1. hydrateOpenVaultSnapshot starts getSettings #1; newer settings_changed starts & finishes getSettings #2 first.
    const hydratePromise = eventController.hydrateOpenVaultSnapshot("/tmp/v1", null);
    await flushMicrotasks();
    assert.equal(configResolvers.length, 1, "hydrateOpenVaultSnapshot must issue getSettings #1");
    const resolveStaleHydrateConfig = configResolvers.shift();

    const newerConfigPromise = eventController.handleExternalConfigChanged({
        event: {
            bucket: "device",
            keys: ["theme"],
            scope: { kind: "global", name: "global" },
            type: "settings_changed",
        },
        seq: 2,
        source: "core",
        vaultEpoch: 1,
    });
    assert.equal(configResolvers.length, 1, "settings_changed must issue getSettings #2");
    const resolveNewerConfig = configResolvers.shift();

    resolveNewerConfig?.({
        device: {
            global: {
                app: { reduced_motion: "reduce" },
                global: { theme: "light" },
            },
            plugins: {},
        },
        effective: {
            global: {
                app: { reduced_motion: "reduce" },
                global: { theme: "light" },
            },
            plugins: {},
        },
    });
    await newerConfigPromise;
    assert.equal(state.themePreference, "light");
    assert.equal(state.reducedMotion, "reduce");

    // Stale getSettings #1 now resolves with older settings and must be ignored.
    resolveStaleHydrateConfig?.({
        device: {
            global: {
                app: { reduced_motion: "system" },
                global: { theme: "dark" },
            },
            plugins: {},
        },
        effective: {
            global: {
                app: { reduced_motion: "system" },
                global: { theme: "dark" },
            },
            plugins: {},
        },
    });
    await hydratePromise;
    assert.equal(
        state.themePreference,
        "light",
        "stale hydrateOpenVaultSnapshot getSettings must not overwrite newer settings_changed theme"
    );
    assert.equal(
        state.reducedMotion,
        "reduce",
        "stale hydrateOpenVaultSnapshot getSettings must not overwrite newer settings_changed reducedMotion"
    );

    // 2. handleCoreResync starts getSettings #3; newer settings_changed starts & finishes getSettings #4 first.
    emittedConfigEvents.length = 0;
    const resyncPromise = eventController.handleCoreResync({
        event: { reason: "sse_reconnected", type: "resync_required" },
        seq: 5,
        source: "core",
        vaultEpoch: 1,
    });
    await flushMicrotasks();
    assert.equal(configResolvers.length, 1, "handleCoreResync must issue getSettings #3");
    const resolveStaleResyncConfig = configResolvers.shift();

    const newerResyncConfigPromise = eventController.handleExternalConfigChanged({
        event: {
            bucket: "device",
            keys: ["theme"],
            scope: { kind: "global", name: "global" },
            type: "settings_changed",
        },
        seq: 6,
        source: "core",
        vaultEpoch: 1,
    });
    assert.equal(configResolvers.length, 1, "settings_changed during resync must issue getSettings #4");
    const resolveNewerResyncConfig = configResolvers.shift();

    const newerConfigPayload = {
        device: {
            global: {
                app: { reduced_motion: "reduce" },
                global: { theme: "dark" },
            },
            plugins: {},
        },
        effective: {
            global: {
                app: { reduced_motion: "reduce" },
                global: { theme: "dark" },
            },
            plugins: {},
        },
    };
    resolveNewerResyncConfig?.(newerConfigPayload);
    await newerResyncConfigPromise;
    assert.equal(state.themePreference, "dark");
    assert.equal(state.reducedMotion, "reduce");
    assert.equal(emittedConfigEvents.length, 1);

    // Stale getSettings #3 now resolves with older settings and must neither apply nor emit settings:changed.
    resolveStaleResyncConfig?.({
        device: {
            global: {
                app: { reduced_motion: "no-preference" },
                global: { theme: "light" },
            },
            plugins: {},
        },
        effective: {
            global: {
                app: { reduced_motion: "no-preference" },
                global: { theme: "light" },
            },
            plugins: {},
        },
    });
    await resyncPromise;
    assert.equal(
        state.themePreference,
        "dark",
        "stale handleCoreResync getSettings must not overwrite newer settings_changed theme"
    );
    assert.equal(
        state.reducedMotion,
        "reduce",
        "stale handleCoreResync getSettings must not overwrite newer settings_changed reducedMotion"
    );
    assert.equal(
        emittedConfigEvents.length,
        1,
        "stale handleCoreResync getSettings must not emit a stale settings:changed event"
    );
});

test("regression: activateVaultSnapshot ignores stale getSettings when concurrent settings_changed advances configFetchGeneration", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const globalObject = createMockGlobalObject();
    const workspaceStore = createWorkspaceStore();
    const state = createInitialShellState(documentObject);
    state.activeVaultEpoch = 1;
    const { emit, emitAsync } = createShellEventBus(state, () => {});

    /** @type {Array<(config: unknown) => void>} */
    const configResolvers = [];
    state.transport = /** @type {any} */ ({
        getSettings() {
            return new Promise((resolve) => {
                configResolvers.push(resolve);
            });
        },
        async getRuntimeStatus() {
            return { eventSeq: 4, vaultEpoch: 1, vaultPath: "/tmp/v1", vaultState: "open" };
        },
        kind: "http",
    });

    const appearance = createShellAppearanceController({
        documentObject,
        emit,
        getSettingsController: () => null,
        globalObject,
        notify: () => {},
        renderTopBar: () => {},
        state,
        workspaceStore,
    });

    const settingsStub = /** @type {any} */ ({
        async refreshFileHandlers() {},
        async refreshPluginsList() {
            return [];
        },
        async refreshServerStatus() {},
        setExternalPluginsPath() {},
        setPluginPolicy() {},
        setRestoreWorkspaceState() {},
    });
    const vaultStub = /** @type {any} */ ({
        closeVaultManager() {},
        openVaultManager() {},
        async refreshVaults() {},
        setLanguage() {},
        setVaultPath() {},
    });

    const eventController = createShellEventController({
        captureConfigWriteState: appearance.captureConfigWriteState,
        emit,
        emitAsync,
        hasPendingHeaderModeWrite: appearance.hasPendingHeaderModeWrite,
        hasPendingLanguageWrite: appearance.hasPendingLanguageWrite,
        hasPendingReducedMotionWrite: appearance.hasPendingReducedMotionWrite,
        hasPendingThemeWrite: appearance.hasPendingThemeWrite,
        notify: () => {},
        pluginManager: {
            async reconcileUiPlugins() {},
            unloadExternalUiPlugins() {},
        },
        refreshWindowState: async () => state.windowState,
        setLanguage: appearance.setLanguage,
        setReducedMotion: appearance.setReducedMotion,
        setTheme: appearance.setTheme,
        setWindowHeaderMode: appearance.setWindowHeaderMode,
        settingsController: settingsStub,
        state,
        vaultController: vaultStub,
    });

    assert.equal(typeof eventController.getConfigFetchGeneration, "function");
    assert.equal(typeof eventController.nextConfigFetchGeneration, "function");
    assert.equal(typeof eventController.getPluginsFetchGeneration, "function");
    assert.equal(typeof eventController.nextPluginsFetchGeneration, "function");

    const vaultLifecycle = createShellVaultLifecycle({
        captureConfigWriteState: appearance.captureConfigWriteState,
        emitAsync,
        getEventController: () => eventController,
        getPluginManager: () =>
            /** @type {any} */ ({
                async reconcileUiPlugins() {},
                unloadExternalUiPlugins() {},
            }),
        getSessionStateController: () => null,
        getSettingsController: () => settingsStub,
        getVaultController: () => vaultStub,
        notify: () => {},
        state,
    });

    const activatePromise = vaultLifecycle.activateVaultSnapshot(
        /** @type {any} */ ({
            entities: [],
            files: [],
            folders: [],
            stats: null,
            vaultPath: "/tmp/v1",
        })
    );
    await flushMicrotasks();
    assert.equal(configResolvers.length, 1, "activateVaultSnapshot must issue getSettings #1");
    const resolveStaleActivateConfig = configResolvers.shift();

    const newerConfigPromise = eventController.handleExternalConfigChanged({
        event: {
            bucket: "device",
            keys: ["theme"],
            scope: { kind: "global", name: "global" },
            type: "settings_changed",
        },
        seq: 5,
        source: "core",
        vaultEpoch: 1,
    });
    assert.equal(configResolvers.length, 1, "concurrent settings_changed must issue getSettings #2");
    const resolveNewerConfig = configResolvers.shift();

    resolveNewerConfig?.({
        device: {
            global: {
                app: { reduced_motion: "reduce" },
                global: { theme: "light" },
            },
            plugins: {},
        },
        effective: {
            global: {
                app: { reduced_motion: "reduce" },
                global: { theme: "light" },
            },
            plugins: {},
        },
    });
    await newerConfigPromise;
    assert.equal(state.themePreference, "light");
    assert.equal(state.reducedMotion, "reduce");

    // Stale activateVaultSnapshot getSettings #1 now resolves with older settings and must be ignored.
    resolveStaleActivateConfig?.({
        device: {
            global: {
                app: { reduced_motion: "system" },
                global: { theme: "dark" },
            },
            plugins: {},
        },
        effective: {
            global: {
                app: { reduced_motion: "system" },
                global: { theme: "dark" },
            },
            plugins: {},
        },
    });
    await activatePromise;

    assert.equal(
        state.themePreference,
        "light",
        "stale activateVaultSnapshot getSettings must not overwrite newer settings_changed theme"
    );
    assert.equal(
        state.reducedMotion,
        "reduce",
        "stale activateVaultSnapshot getSettings must not overwrite newer settings_changed reducedMotion"
    );
});

test("regression: stale refreshPluginsList across resync, settings_changed(plugins), vault_opened, and activateVaultSnapshot skips reconcileUiPlugins", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const state = createInitialShellState(documentObject);
    state.activeVaultEpoch = 1;
    state.vaultSnapshot = /** @type {any} */ ({
        entities: [],
        files: [],
        folders: [],
        stats: null,
        vaultPath: "/tmp/v1",
    });
    const { emit, emitAsync, on } = createShellEventBus(state, () => {});

    const enabledExternalPlugin = /** @type {any} */ ({
        active: true,
        id: "ext-demo",
        origin: "external",
        status: "active",
    });
    const disabledExternalPlugin = /** @type {any} */ ({
        active: false,
        id: "ext-demo",
        origin: "external",
        status: "disabled",
    });

    /** @type {Array<(plugins: Array<any>) => void>} */
    const pluginsResolvers = [];
    /** @type {Array<Array<any>>} */
    const reconciledSnapshots = [];
    /** @type {Array<unknown>} */
    const emittedPluginsChanged = [];
    let fileHandlerRefreshes = 0;
    let unloadExternalCalls = 0;
    let runtimeVaultPath = "/tmp/v1";

    on("plugins:changed", (payload) => {
        emittedPluginsChanged.push(payload);
    });

    state.transport = /** @type {any} */ ({
        async getSettings() {
            return {
                device: { global: { app: {}, global: {} }, plugins: {} },
                effective: { global: { app: {}, global: {} }, plugins: {} },
            };
        },
        async getRuntimeStatus() {
            return {
                eventSeq: 10,
                vaultEpoch: state.activeVaultEpoch,
                vaultPath: runtimeVaultPath,
                vaultState: "open",
            };
        },
        kind: "http",
        async listEntities() {
            return [];
        },
        async listFolders() {
            return [];
        },
        async listVaultFiles() {
            return [];
        },
    });

    const pluginManager = {
        async reconcileUiPlugins(plugins) {
            reconciledSnapshots.push(plugins);
        },
        unloadExternalUiPlugins() {
            unloadExternalCalls += 1;
        },
    };
    const settingsStub = /** @type {any} */ ({
        async refreshFileHandlers() {
            fileHandlerRefreshes += 1;
        },
        refreshPluginsList() {
            return new Promise((resolve) => {
                pluginsResolvers.push(resolve);
            });
        },
        async refreshServerStatus() {},
        setExternalPluginsPath() {},
        setPluginPolicy() {},
        setRestoreWorkspaceState() {},
    });
    const vaultStub = /** @type {any} */ ({
        closeVaultManager() {},
        openVaultManager() {},
        async refreshVaults() {},
        setLanguage() {},
        setVaultPath() {},
    });

    const eventController = createShellEventController({
        emit,
        emitAsync,
        notify: () => {},
        pluginManager,
        refreshWindowState: async () => state.windowState,
        setTheme: () => {},
        setWindowHeaderMode: () => {},
        settingsController: settingsStub,
        state,
        vaultController: vaultStub,
    });

    const vaultLifecycle = createShellVaultLifecycle({
        emitAsync,
        getEventController: () => eventController,
        getPluginManager: () => /** @type {any} */ (pluginManager),
        getSessionStateController: () => null,
        getSettingsController: () => settingsStub,
        getVaultController: () => vaultStub,
        notify: () => {},
        state,
    });

    // 1. reconcileCoreResync (same vault): newer plugins_changed supersedes stale resync refresh.
    const resyncPromise = eventController.handleCoreResync({
        event: { reason: "sse_reconnected", type: "resync_required" },
        seq: 10,
        source: "core",
        vaultEpoch: 1,
    });
    await flushMicrotasks();
    assert.equal(pluginsResolvers.length, 1, "reconcileCoreResync must start refreshPluginsList #1");
    const resolveStaleResyncPlugins = pluginsResolvers.shift();

    const resyncNewerPluginsPromise = eventController.handleExternalPluginsChanged({
        event: { type: "plugins_changed" },
        seq: 11,
        source: "core",
        vaultEpoch: 1,
    });
    assert.equal(pluginsResolvers.length, 1, "concurrent plugins_changed must start refreshPluginsList #2");
    pluginsResolvers.shift()?.([disabledExternalPlugin]);
    await resyncNewerPluginsPromise;
    assert.deepEqual(reconciledSnapshots, [[disabledExternalPlugin]]);
    const resyncHandlersBeforeStale = fileHandlerRefreshes;

    resolveStaleResyncPlugins?.([enabledExternalPlugin]);
    await resyncPromise;
    assert.deepEqual(
        reconciledSnapshots,
        [[disabledExternalPlugin]],
        "stale reconcileCoreResync refreshPluginsList must not resurrect disabled plugin via reconcileUiPlugins"
    );
    assert.equal(
        fileHandlerRefreshes,
        resyncHandlersBeforeStale,
        "stale reconcileCoreResync must skip redundant refreshFileHandlers"
    );

    // 1b. reconcileCoreResync (!sameOpenVault): still calls unloadExternalUiPlugins even when plugins fetch is stale.
    reconciledSnapshots.length = 0;
    unloadExternalCalls = 0;
    runtimeVaultPath = "/tmp/v2";
    const resyncSwitchPromise = eventController.handleCoreResync({
        event: { reason: "sse_reconnected", type: "resync_required" },
        seq: 12,
        source: "core",
        vaultEpoch: 1,
    });
    await flushMicrotasks();
    assert.equal(pluginsResolvers.length, 1);
    const resolveStaleSwitchPlugins = pluginsResolvers.shift();

    const switchNewerPluginsPromise = eventController.handleExternalPluginsChanged({
        event: { type: "plugins_changed" },
        seq: 13,
        source: "core",
        vaultEpoch: 1,
    });
    pluginsResolvers.shift()?.([disabledExternalPlugin]);
    await switchNewerPluginsPromise;

    resolveStaleSwitchPlugins?.([enabledExternalPlugin]);
    await resyncSwitchPromise;
    assert.equal(
        unloadExternalCalls,
        1,
        "reconcileCoreResync must still unload external UI plugins when !sameOpenVault"
    );
    assert.deepEqual(
        reconciledSnapshots,
        [[disabledExternalPlugin]],
        "stale !sameOpenVault reconcileCoreResync must not resurrect disabled plugin"
    );

    // 2. reconcileExternalConfigChanged(scopeName: "plugins"): skips reconcileUiPlugins, refreshFileHandlers, and plugins:changed emit when stale.
    reconciledSnapshots.length = 0;
    emittedPluginsChanged.length = 0;
    fileHandlerRefreshes = 0;
    const configPluginsPromise = eventController.handleExternalConfigChanged({
        event: {
            bucket: "device",
            keys: ["allow_external"],
            scope: { kind: "global", name: "plugins" },
            type: "settings_changed",
        },
        seq: 14,
        source: "core",
        vaultEpoch: 1,
    });
    await flushMicrotasks();
    assert.equal(
        pluginsResolvers.length,
        1,
        "settings_changed(plugins) must start refreshPluginsList #1"
    );
    const resolveStaleConfigPlugins = pluginsResolvers.shift();

    const configNewerPluginsPromise = eventController.handleExternalPluginsChanged({
        event: { type: "plugins_changed" },
        seq: 15,
        source: "core",
        vaultEpoch: 1,
    });
    pluginsResolvers.shift()?.([disabledExternalPlugin]);
    await configNewerPluginsPromise;
    assert.deepEqual(reconciledSnapshots, [[disabledExternalPlugin]]);
    assert.equal(emittedPluginsChanged.length, 1);
    const configHandlersBeforeStale = fileHandlerRefreshes;

    resolveStaleConfigPlugins?.([enabledExternalPlugin]);
    await configPluginsPromise;
    assert.deepEqual(
        reconciledSnapshots,
        [[disabledExternalPlugin]],
        "stale settings_changed(plugins) must not resurrect disabled plugin via reconcileUiPlugins"
    );
    assert.equal(
        fileHandlerRefreshes,
        configHandlersBeforeStale,
        "stale settings_changed(plugins) must skip refreshFileHandlers"
    );
    assert.equal(
        emittedPluginsChanged.length,
        1,
        "stale settings_changed(plugins) must not emit stale plugins:changed event"
    );

    // 3. reconcileExternalVaultOpened: skips reconcileUiPlugins when superseded by plugins_changed.
    reconciledSnapshots.length = 0;
    const vaultOpenedPromise = eventController.handleExternalVaultOpened({
        event: { type: "vault_opened", vaultPath: "/tmp/v2" },
        seq: 16,
        source: "core",
        vaultEpoch: 1,
    });
    await flushMicrotasks();
    assert.equal(
        pluginsResolvers.length,
        1,
        "reconcileExternalVaultOpened must start refreshPluginsList #1"
    );
    const resolveStaleVaultOpenedPlugins = pluginsResolvers.shift();

    const vaultOpenedNewerPluginsPromise = eventController.handleExternalPluginsChanged({
        event: { type: "plugins_changed" },
        seq: 17,
        source: "core",
        vaultEpoch: 1,
    });
    pluginsResolvers.shift()?.([disabledExternalPlugin]);
    await vaultOpenedNewerPluginsPromise;
    assert.deepEqual(reconciledSnapshots, [[disabledExternalPlugin]]);

    resolveStaleVaultOpenedPlugins?.([enabledExternalPlugin]);
    await vaultOpenedPromise;
    assert.deepEqual(
        reconciledSnapshots,
        [[disabledExternalPlugin]],
        "stale reconcileExternalVaultOpened must not resurrect disabled plugin via reconcileUiPlugins"
    );

    // 4. activateVaultSnapshot: skips reconcileUiPlugins when superseded by plugins_changed.
    reconciledSnapshots.length = 0;
    const activatePromise = vaultLifecycle.activateVaultSnapshot(
        /** @type {any} */ ({
            entities: [],
            files: [],
            folders: [],
            stats: null,
            vaultPath: "/tmp/v2",
        })
    );
    await flushMicrotasks();
    assert.equal(
        pluginsResolvers.length,
        1,
        "activateVaultSnapshot must start refreshPluginsList #1"
    );
    const resolveStaleActivatePlugins = pluginsResolvers.shift();

    const activateNewerPluginsPromise = eventController.handleExternalPluginsChanged({
        event: { type: "plugins_changed" },
        seq: 18,
        source: "core",
        vaultEpoch: 1,
    });
    pluginsResolvers.shift()?.([disabledExternalPlugin]);
    await activateNewerPluginsPromise;
    assert.deepEqual(reconciledSnapshots, [[disabledExternalPlugin]]);

    resolveStaleActivatePlugins?.([enabledExternalPlugin]);
    await activatePromise;
    assert.deepEqual(
        reconciledSnapshots,
        [[disabledExternalPlugin]],
        "stale activateVaultSnapshot must not resurrect disabled plugin via reconcileUiPlugins"
    );
});

test("regression: settings_plugins_actions guards out-of-order refreshPluginsList and overlapping global WASM / external plugin toggles", async () => {
    /** @type {Array<{ resolve: (value: any) => void, reject: (error: unknown) => void }>} */
    const listDeferred = [];
    /** @type {Array<{ allowed: boolean, resolve: (value: any) => void, reject: (error: unknown) => void }>} */
    const allowExternalDeferred = [];
    /** @type {Array<{ enabled: boolean, resolve: (value: any) => void, reject: (error: unknown) => void }>} */
    const globalWasmDeferred = [];
    /** @type {Array<{ message: string, tone: string | undefined }>} */
    const notifications = [];
    /** @type {Array<Array<any> | undefined>} */
    const pluginsChangedCalls = [];

    const state = {
        allowExternalPlugins: false,
        disposed: false,
        expandedPluginIds: new Set(),
        externalPluginsPath: "/tmp/vault/.stratomicon/plugins",
        globalWasmEnabled: false,
        pluginRuntimeErrors: new Map(),
        plugins: /** @type {Array<any>} */ ([]),
        searchQuery: "",
        transport: {
            listPlugins() {
                return new Promise((resolve, reject) => {
                    listDeferred.push({ reject, resolve });
                });
            },
            setAllowExternalPlugins(allowed) {
                return new Promise((resolve, reject) => {
                    allowExternalDeferred.push({ allowed, reject, resolve });
                });
            },
            setGlobalWasmEnabled(enabled) {
                return new Promise((resolve, reject) => {
                    globalWasmDeferred.push({ enabled, reject, resolve });
                });
            },
        },
    };

    const actions = createSettingsPluginsActionsController({
        buildPluginSettingsTabMap: () => new Map(),
        elements: {},
        formatError: (error) => (error instanceof Error ? error.message : String(error)),
        onNotify: (message, tone) => {
            notifications.push({ message, tone });
        },
        onPluginsChanged: async (plugins) => {
            pluginsChangedCalls.push(plugins);
        },
        setActiveSettingsTab: () => {},
        state,
    });

    // 1. Out-of-order refreshPluginsList(): older response must not overwrite newer state.plugins.
    const refresh1 = actions.refreshPluginsList();
    const refresh2 = actions.refreshPluginsList();
    assert.equal(listDeferred.length, 2);

    const pluginV1 = [{ id: "p-old", status: "active" }];
    const pluginV2 = [{ id: "p-new", status: "disabled" }];
    listDeferred[1].resolve(pluginV2);
    assert.deepEqual(await refresh2, pluginV2);
    assert.deepEqual(state.plugins, pluginV2);

    listDeferred[0].resolve(pluginV1);
    assert.deepEqual(
        await refresh1,
        pluginV2,
        "stale refreshPluginsList must return current state.plugins without reverting it"
    );
    assert.deepEqual(state.plugins, pluginV2);
    listDeferred.length = 0;

    // 2. Stale in-flight refreshPluginsList must not overwrite state.plugins committed by handleReloadPlugins.
    const staleBeforeReload = actions.refreshPluginsList();
    const reloadPromise = actions.handleReloadPlugins();
    assert.equal(listDeferred.length, 2);
    const reloadedPlugins = [{ id: "p-reloaded", status: "active" }];
    listDeferred[1].resolve(reloadedPlugins);
    await reloadPromise;
    assert.deepEqual(state.plugins, reloadedPlugins);

    listDeferred[0].resolve(pluginV1);
    await staleBeforeReload;
    assert.deepEqual(
        state.plugins,
        reloadedPlugins,
        "stale refreshPluginsList must not revert plugins committed by handleReloadPlugins"
    );
    listDeferred.length = 0;
    notifications.length = 0;
    pluginsChangedCalls.length = 0;

    // 3. Serialized handleToggleGlobalWasm: concurrent calls run strictly in order on the backend
    //    so policy toggles can never invert; step 1 failure with step 2 success keeps step 2 cleanly.
    const wasmRequest1 = actions.handleToggleGlobalWasm(true);
    const wasmRequest2 = actions.handleToggleGlobalWasm(false);
    assert.equal(
        globalWasmDeferred.length,
        1,
        "second handleToggleGlobalWasm must wait for first RPC to settle before calling backend"
    );
    assert.equal(globalWasmDeferred[0].enabled, true);

    globalWasmDeferred[0].reject(new Error("first wasm request failed"));
    await wasmRequest1;
    assert.equal(
        notifications.length,
        0,
        "superseded failed toggleGlobalWasm must not emit a stale error notification"
    );
    assert.equal(
        globalWasmDeferred.length,
        2,
        "queued second handleToggleGlobalWasm must run after first RPC settles"
    );
    assert.equal(globalWasmDeferred[1].enabled, false);

    const wasmDisabledPlugins = [{ id: "p-wasm-off", status: "active" }];
    globalWasmDeferred[1].resolve(wasmDisabledPlugins);
    await wasmRequest2;
    assert.equal(state.globalWasmEnabled, false);
    assert.deepEqual(state.plugins, wasmDisabledPlugins);
    assert.deepEqual(notifications, [
        { message: "Disabled WASM execution globally.", tone: "info" },
    ]);
    assert.deepEqual(pluginsChangedCalls, [wasmDisabledPlugins]);
    globalWasmDeferred.length = 0;
    notifications.length = 0;
    pluginsChangedCalls.length = 0;

    // 3b. Serialized handleToggleGlobalWasm: when both steps succeed, only latest commits/notifies.
    const wasmBothSuccessOne = actions.handleToggleGlobalWasm(true);
    const wasmBothSuccessTwo = actions.handleToggleGlobalWasm(false);
    assert.equal(globalWasmDeferred.length, 1);
    const wasmIntermediatePlugins = [{ id: "p-wasm-step1", status: "active" }];
    const wasmFinalPlugins = [{ id: "p-wasm-step2", status: "active" }];
    globalWasmDeferred[0].resolve(wasmIntermediatePlugins);
    await wasmBothSuccessOne;
    assert.equal(notifications.length, 0);
    assert.equal(pluginsChangedCalls.length, 0);
    assert.equal(globalWasmDeferred.length, 2);
    assert.equal(globalWasmDeferred[1].enabled, false);
    globalWasmDeferred[1].resolve(wasmFinalPlugins);
    await wasmBothSuccessTwo;
    assert.deepEqual(state.plugins, wasmFinalPlugins);
    assert.equal(state.globalWasmEnabled, false);
    assert.deepEqual(notifications, [
        { message: "Disabled WASM execution globally.", tone: "info" },
    ]);
    assert.deepEqual(pluginsChangedCalls, [wasmFinalPlugins]);
    globalWasmDeferred.length = 0;
    notifications.length = 0;
    pluginsChangedCalls.length = 0;

    // 3c. When two queued toggleGlobalWasm calls both fail, rollback restores the confirmed initial value (false)
    //     without invoking onPluginsChanged.
    const wasmBothFail1 = actions.handleToggleGlobalWasm(true);
    const wasmBothFail2 = actions.handleToggleGlobalWasm(false);
    assert.equal(globalWasmDeferred.length, 1);
    globalWasmDeferred[0].reject(new Error("request 1 failed"));
    await wasmBothFail1;
    assert.equal(globalWasmDeferred.length, 2);
    globalWasmDeferred[1].reject(new Error("request 2 failed"));
    await wasmBothFail2;
    assert.equal(
        state.globalWasmEnabled,
        false,
        "double failure must roll back globalWasmEnabled to confirmed initial value"
    );
    assert.deepEqual(notifications, [{ message: "request 2 failed", tone: "error" }]);
    assert.equal(pluginsChangedCalls.length, 0);
    globalWasmDeferred.length = 0;
    notifications.length = 0;

    // 3d. When step 1 succeeds (true) and queued step 2 fails (false), rollback restores step 1's
    //     confirmed value (true), commits step 1's confirmedPlugins, and notifies onPluginsChanged.
    const wasmFirstConfirmedPlugins = [{ id: "p-wasm-first-confirmed", status: "active" }];
    const wasmFirstSucceeds = actions.handleToggleGlobalWasm(true);
    const wasmSecondFails = actions.handleToggleGlobalWasm(false);
    assert.equal(globalWasmDeferred.length, 1);
    globalWasmDeferred[0].resolve(wasmFirstConfirmedPlugins);
    await wasmFirstSucceeds;
    assert.equal(globalWasmDeferred.length, 2);
    assert.equal(globalWasmDeferred[1].enabled, false);
    globalWasmDeferred[1].reject(new Error("second toggle failed"));
    await wasmSecondFails;
    assert.equal(
        state.globalWasmEnabled,
        true,
        "latest toggle failure must roll back to earlier confirmed value"
    );
    assert.deepEqual(
        state.plugins,
        wasmFirstConfirmedPlugins,
        "rollback after step 1 succeeded must commit step 1 confirmedPlugins"
    );
    assert.deepEqual(
        pluginsChangedCalls,
        [wasmFirstConfirmedPlugins],
        "rollback after step 1 succeeded must invoke onPluginsChanged with step 1 confirmedPlugins"
    );
    assert.deepEqual(notifications, [{ message: "second toggle failed", tone: "error" }]);
    state.globalWasmEnabled = false;
    globalWasmDeferred.length = 0;
    notifications.length = 0;
    pluginsChangedCalls.length = 0;

    // 3e. In-flight refreshPluginsList started before toggleGlobalWasm cannot overwrite committed plugins.
    const staleRefreshBeforeWasm = actions.refreshPluginsList();
    const wasmCommitRequest = actions.handleToggleGlobalWasm(true);
    const wasmCommittedPlugins = [{ id: "p-wasm-committed", status: "active" }];
    globalWasmDeferred[0].resolve(wasmCommittedPlugins);
    await wasmCommitRequest;
    listDeferred[0].resolve(pluginV1);
    await staleRefreshBeforeWasm;
    assert.deepEqual(
        state.plugins,
        wasmCommittedPlugins,
        "stale refreshPluginsList must not revert plugins committed by handleToggleGlobalWasm"
    );
    listDeferred.length = 0;
    globalWasmDeferred.length = 0;
    notifications.length = 0;
    pluginsChangedCalls.length = 0;

    // 4. Serialized handleToggleAllowExternalPlugins: step 1 fails, step 2 runs after step 1 and succeeds.
    const externalRequest1 = actions.handleToggleAllowExternalPlugins(true);
    const externalRequest2 = actions.handleToggleAllowExternalPlugins(false);
    assert.equal(
        allowExternalDeferred.length,
        1,
        "second handleToggleAllowExternalPlugins must wait for first RPC to settle"
    );
    assert.equal(allowExternalDeferred[0].allowed, true);

    allowExternalDeferred[0].reject(new Error("first external request failed"));
    await externalRequest1;
    assert.equal(notifications.length, 0);
    assert.equal(allowExternalDeferred.length, 2);
    assert.equal(allowExternalDeferred[1].allowed, false);

    const externalDisabledPlugins = [{ id: "p-ext-off", status: "active" }];
    allowExternalDeferred[1].resolve(externalDisabledPlugins);
    await externalRequest2;
    assert.equal(state.allowExternalPlugins, false);
    assert.deepEqual(state.plugins, externalDisabledPlugins);
    assert.deepEqual(notifications, [{ message: "Disabled external plugins.", tone: "info" }]);
    assert.deepEqual(pluginsChangedCalls, [externalDisabledPlugins]);
    allowExternalDeferred.length = 0;
    notifications.length = 0;
    pluginsChangedCalls.length = 0;

    // 4b. Serialized handleToggleAllowExternalPlugins: step 1 succeeds (true), step 2 fails (false)
    //     restores confirmed value + confirmedPlugins + calls onPluginsChanged.
    const externalStepOnePlugins = [{ id: "p-ext-step1-confirmed", status: "active" }];
    const externalStepOne = actions.handleToggleAllowExternalPlugins(true);
    const externalStepTwo = actions.handleToggleAllowExternalPlugins(false);
    assert.equal(allowExternalDeferred.length, 1);
    allowExternalDeferred[0].resolve(externalStepOnePlugins);
    await externalStepOne;
    assert.equal(allowExternalDeferred.length, 2);
    allowExternalDeferred[1].reject(new Error("external disable failed"));
    await externalStepTwo;
    assert.equal(state.allowExternalPlugins, true);
    assert.deepEqual(state.plugins, externalStepOnePlugins);
    assert.deepEqual(pluginsChangedCalls, [externalStepOnePlugins]);
    assert.deepEqual(notifications, [{ message: "external disable failed", tone: "error" }]);
    allowExternalDeferred.length = 0;
    notifications.length = 0;
    pluginsChangedCalls.length = 0;

    // 4c. Toast uses local desired flag even if state.allowExternalPlugins is mutated mid-flight,
    //     and stale refreshPluginsList cannot overwrite toggleAllowExternalPlugins commit.
    const staleRefreshBeforeExternal = actions.refreshPluginsList();
    const externalSequenceOne = actions.handleToggleAllowExternalPlugins(false);
    const externalSequenceTwo = actions.handleToggleAllowExternalPlugins(true);
    const externalEnabledPlugins = [{ id: "p-ext-on", status: "active" }];
    allowExternalDeferred[0].resolve([{ id: "p-ext-step1", status: "active" }]);
    await externalSequenceOne;
    assert.equal(allowExternalDeferred.length, 2);
    // Even if state.allowExternalPlugins is externally mutated mid-flight, toast uses local Boolean(allowed).
    state.allowExternalPlugins = false;
    allowExternalDeferred[1].resolve(externalEnabledPlugins);
    await externalSequenceTwo;
    listDeferred[0].resolve(pluginV1);
    await staleRefreshBeforeExternal;
    assert.equal(state.allowExternalPlugins, true);
    assert.deepEqual(state.plugins, externalEnabledPlugins);
    assert.deepEqual(notifications, [
        { message: "Enabled external plugins from the active vault.", tone: "info" },
    ]);
    assert.equal(pluginsChangedCalls.length, 1);
    allowExternalDeferred.length = 0;
    notifications.length = 0;
    pluginsChangedCalls.length = 0;

    // 4d. Disposed controller skips queued policy RPC and does not mutate state, render, notify, or fire onPluginsChanged.
    const disposeRequestOne = actions.handleToggleGlobalWasm(false);
    const disposeRequestTwo = actions.handleToggleGlobalWasm(true);
    assert.equal(globalWasmDeferred.length, 1);
    state.disposed = true;
    globalWasmDeferred[0].resolve([{ id: "p-after-dispose", status: "active" }]);
    await Promise.all([disposeRequestOne, disposeRequestTwo]);
    assert.equal(
        globalWasmDeferred.length,
        1,
        "disposed controller must not start queued policy RPC"
    );
    assert.deepEqual(state.plugins, externalEnabledPlugins);
    assert.equal(notifications.length, 0);
    assert.equal(pluginsChangedCalls.length, 0);
});

test("regression: reconcileCoreResync aborts on stale transition after window/server/vault refreshes and unloads external plugins before refreshPluginsList", async () => {
    const createHarness = (overrides = {}) => {
        const documentObject = createMockDocumentFromIndexHtml();
        const state = createInitialShellState(documentObject);
        state.activeVaultEpoch = 1;
        state.vaultSnapshot = /** @type {any} */ ({
            entities: [],
            files: [],
            folders: [],
            stats: null,
            vaultPath: "/tmp/v1",
        });
        const { emit, emitAsync, on } = createShellEventBus(state, () => {});
        /** @type {Array<string>} */
        const eventsOrder = [];
        /** @type {Array<unknown>} */
        const resyncEvents = [];
        on("core:resync", (payload) => {
            resyncEvents.push(payload);
        });

        state.transport = /** @type {any} */ ({
            async getSettings() {
                eventsOrder.push("getSettings");
                return { device: { global: { app: {}, global: {} }, plugins: {} }, effective: { global: { app: {}, global: {} }, plugins: {} } };
            },
            async getRuntimeStatus() {
                eventsOrder.push("getRuntimeStatus");
                return {
                    eventSeq: 20,
                    vaultEpoch: overrides.runtimeVaultEpoch ?? 1,
                    vaultPath: overrides.runtimeVaultPath ?? "/tmp/v1",
                    vaultState: "open",
                };
            },
            kind: "http",
            async listEntities() {
                return [];
            },
            async listFolders() {
                return [];
            },
            async listVaultFiles() {
                return [];
            },
        });

        const pluginManager = {
            async reconcileUiPlugins(plugins) {
                eventsOrder.push(`reconcile:${plugins.map((entry) => entry.id).join(",")}`);
            },
            unloadExternalUiPlugins() {
                eventsOrder.push("unloadExternal");
            },
        };

        const eventController = createShellEventController({
            emit,
            emitAsync,
            notify: () => {},
            pluginManager,
            refreshWindowState:
                overrides.refreshWindowState ??
                (async () => {
                    eventsOrder.push("refreshWindowState");
                    return state.windowState;
                }),
            setTheme: () => {},
            setWindowHeaderMode: () => {},
            settingsController: /** @type {any} */ ({
                async refreshFileHandlers() {
                    eventsOrder.push("refreshFileHandlers");
                },
                refreshPluginsList:
                    overrides.refreshPluginsList ??
                    (async () => {
                        eventsOrder.push("refreshPluginsList");
                        return [];
                    }),
                refreshServerStatus:
                    overrides.refreshServerStatus ??
                    (async () => {
                        eventsOrder.push("refreshServerStatus");
                    }),
                setExternalPluginsPath() {},
                setPluginPolicy() {},
                setRestoreWorkspaceState() {},
            }),
            state,
            vaultController: /** @type {any} */ ({
                closeVaultManager() {},
                openVaultManager() {},
                refreshVaults:
                    overrides.refreshVaults ??
                    (async () => {
                        eventsOrder.push("refreshVaults");
                    }),
                setLanguage() {},
                setVaultPath() {},
            }),
        });

        return { eventController, eventsOrder, resyncEvents, state };
    };

    // 1. Stale after refreshWindowState: must abort before server, vaults, or advancing pluginsFetchGeneration.
    {
        /** @type {(() => void) | null} */
        let resolveWindowState = null;
        const { eventController, eventsOrder, resyncEvents, state } = createHarness({
            refreshWindowState: () =>
                new Promise((resolve) => {
                    eventsOrder.push("refreshWindowState");
                    resolveWindowState = () => resolve(state.windowState);
                }),
        });
        const resyncPromise = eventController.handleCoreResync({
            event: { reason: "lagged", type: "resync_required" },
            seq: 20,
            source: "core",
            vaultEpoch: 1,
        });
        await flushMicrotasks();
        const pluginsGenerationBefore = eventController.getPluginsFetchGeneration();
        state.vaultTransitionGeneration += 1;
        resolveWindowState?.();
        await resyncPromise;
        assert.equal(
            eventController.getPluginsFetchGeneration(),
            pluginsGenerationBefore,
            "stale resync after refreshWindowState must not poison pluginsFetchGeneration"
        );
        assert.equal(eventsOrder.includes("refreshServerStatus"), false);
        assert.equal(eventsOrder.includes("refreshVaults"), false);
        assert.equal(eventsOrder.includes("refreshPluginsList"), false);
        assert.equal(resyncEvents.length, 0);
    }

    // 2. Stale after refreshServerStatus: must abort before refreshVaults or advancing pluginsFetchGeneration.
    {
        /** @type {(() => void) | null} */
        let resolveServerStatus = null;
        const { eventController, eventsOrder, resyncEvents, state } = createHarness({
            refreshServerStatus: () =>
                new Promise((resolve) => {
                    eventsOrder.push("refreshServerStatus");
                    resolveServerStatus = resolve;
                }),
        });
        const resyncPromise = eventController.handleCoreResync({
            event: { reason: "lagged", type: "resync_required" },
            seq: 21,
            source: "core",
            vaultEpoch: 1,
        });
        await flushMicrotasks();
        const pluginsGenerationBefore = eventController.getPluginsFetchGeneration();
        state.vaultTransitionGeneration += 1;
        resolveServerStatus?.();
        await resyncPromise;
        assert.equal(
            eventController.getPluginsFetchGeneration(),
            pluginsGenerationBefore,
            "stale resync after refreshServerStatus must not poison pluginsFetchGeneration"
        );
        assert.equal(eventsOrder.includes("refreshVaults"), false);
        assert.equal(eventsOrder.includes("refreshPluginsList"), false);
        assert.equal(resyncEvents.length, 0);
    }

    // 3. Stale or disposed after refreshVaults: must abort before nextPluginsFetchGeneration() / refreshPluginsList().
    {
        /** @type {(() => void) | null} */
        let resolveVaults = null;
        const { eventController, eventsOrder, resyncEvents, state } = createHarness({
            refreshVaults: () =>
                new Promise((resolve) => {
                    eventsOrder.push("refreshVaults");
                    resolveVaults = resolve;
                }),
        });
        const resyncPromise = eventController.handleCoreResync({
            event: { reason: "lagged", type: "resync_required" },
            seq: 22,
            source: "core",
            vaultEpoch: 1,
        });
        await flushMicrotasks();
        const pluginsGenerationBefore = eventController.getPluginsFetchGeneration();
        state.disposed = true;
        resolveVaults?.();
        await resyncPromise;
        assert.equal(
            eventController.getPluginsFetchGeneration(),
            pluginsGenerationBefore,
            "disposed resync after refreshVaults must not poison pluginsFetchGeneration"
        );
        assert.equal(eventsOrder.includes("refreshPluginsList"), false);
        assert.equal(resyncEvents.length, 0);
    }

    // 4. !sameOpenVault resync unloads external UI plugins immediately after getRuntimeStatus(),
    //    BEFORE getSettings() / refreshPluginsList(), so a stale resync never destroys external
    //    UI plugins freshly loaded by a newer plugins_changed event.
    {
        /** @type {Array<(plugins: Array<any>) => void>} */
        const pluginsResolvers = [];
        const { eventController, eventsOrder } = createHarness({
            refreshPluginsList: () =>
                new Promise((resolve) => {
                    eventsOrder.push("refreshPluginsList");
                    pluginsResolvers.push(resolve);
                }),
            runtimeVaultPath: "/tmp/v2",
        });
        const resyncPromise = eventController.handleCoreResync({
            event: { reason: "sse_reconnected", type: "resync_required" },
            seq: 23,
            source: "core",
            vaultEpoch: 1,
        });
        await flushMicrotasks();
        assert.equal(pluginsResolvers.length, 1);

        const unloadIndexBefore = eventsOrder.indexOf("unloadExternal");
        const getSettingsIndex = eventsOrder.indexOf("getSettings");
        const refreshPluginsIndex = eventsOrder.indexOf("refreshPluginsList");
        assert.ok(
            unloadIndexBefore >= 0 && unloadIndexBefore < getSettingsIndex,
            `unloadExternalUiPlugins must run immediately after getRuntimeStatus and before getSettings, got ${JSON.stringify(eventsOrder)}`
        );
        assert.ok(
            unloadIndexBefore < refreshPluginsIndex,
            `unloadExternalUiPlugins must run before refreshPluginsList, got ${JSON.stringify(eventsOrder)}`
        );

        const resolveStaleResyncPlugins = pluginsResolvers.shift();
        const freshExternalPlugin = {
            active: true,
            id: "ext-v2",
            origin: "external",
            status: "active",
        };
        const newerPluginsPromise = eventController.handleExternalPluginsChanged({
            event: { type: "plugins_changed" },
            seq: 24,
            source: "core",
            vaultEpoch: 1,
        });
        pluginsResolvers.shift()?.([freshExternalPlugin]);
        await newerPluginsPromise;

        resolveStaleResyncPlugins?.([
            { active: true, id: "ext-stale", origin: "external", status: "active" },
        ]);
        await resyncPromise;

        const unloadIndices = eventsOrder
            .map((entry, entryIndex) => (entry === "unloadExternal" ? entryIndex : -1))
            .filter((entryIndex) => entryIndex >= 0);
        const reconcileSecondVaultIndex = eventsOrder.indexOf("reconcile:ext-v2");
        assert.deepEqual(
            unloadIndices,
            [unloadIndexBefore],
            `stale resync must never unload external plugins a second time after newer plugins_changed, got ${JSON.stringify(eventsOrder)}`
        );
        assert.ok(
            reconcileSecondVaultIndex > unloadIndexBefore,
            `v2 external plugins must remain loaded after stale resync finishes, got ${JSON.stringify(eventsOrder)}`
        );
    }
});

test("regression: concurrent settings_changed events for different scopes preserve scope refreshes and core:settings:changed while skipping stale settings snapshot", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const globalObject = createMockGlobalObject();
    const workspaceStore = createWorkspaceStore();
    const state = createInitialShellState(documentObject);
    state.activeVaultEpoch = 1;
    const { emit, emitAsync, on } = createShellEventBus(state, () => {});

    /** @type {Array<(config: unknown) => void>} */
    const configResolvers = [];
    /** @type {Array<unknown>} */
    const emittedConfigChanged = [];
    /** @type {Array<any>} */
    const emittedCoreConfigChanged = [];
    /** @type {Array<string>} */
    const scopeRefreshes = [];

    on("settings:changed", (config) => {
        emittedConfigChanged.push(config);
    });
    on("core:settings:changed", (envelope) => {
        emittedCoreConfigChanged.push(envelope);
    });

    state.transport = /** @type {any} */ ({
        getSettings() {
            return new Promise((resolve) => {
                configResolvers.push(resolve);
            });
        },
        kind: "http",
    });

    const appearance = createShellAppearanceController({
        documentObject,
        emit,
        getSettingsController: () => null,
        globalObject,
        notify: () => {},
        renderTopBar: () => {},
        state,
        workspaceStore,
    });

    const eventController = createShellEventController({
        captureConfigWriteState: appearance.captureConfigWriteState,
        emit,
        emitAsync,
        notify: () => {},
        pluginManager: {
            async reconcileUiPlugins(plugins) {
                scopeRefreshes.push(`reconcile:${plugins.length}`);
            },
            unloadExternalUiPlugins() {},
        },
        refreshWindowState: async () => {
            scopeRefreshes.push("window");
            return state.windowState;
        },
        setLanguage: appearance.setLanguage,
        setReducedMotion: appearance.setReducedMotion,
        setTheme: appearance.setTheme,
        setWindowHeaderMode: appearance.setWindowHeaderMode,
        settingsController: /** @type {any} */ ({
            async refreshFileHandlers() {
                scopeRefreshes.push("file_handling");
            },
            async refreshPluginsList() {
                scopeRefreshes.push("plugins");
                return [{ id: "ext-1", origin: "external" }];
            },
            async refreshServerStatus() {
                scopeRefreshes.push("server");
            },
            setExternalPluginsPath() {},
            setPluginPolicy() {},
            setRestoreWorkspaceState() {},
        }),
        state,
        vaultController: /** @type {any} */ ({
            closeVaultManager() {},
            openVaultManager() {},
            async refreshVaults() {},
            setLanguage() {},
            setVaultPath() {},
        }),
    });

    // Fire 4 scope-specific settings_changed events followed by a global theme settings_changed event.
    const pluginsEnvelope = {
        event: { bucket: "device", keys: ["allow_external"], scope: { kind: "global", name: "plugins" }, type: "settings_changed" },
        seq: 30,
        source: "core",
        vaultEpoch: 1,
    };
    const serverEnvelope = {
        event: { bucket: "device", keys: ["port"], scope: { kind: "global", name: "server" }, type: "settings_changed" },
        seq: 31,
        source: "core",
        vaultEpoch: 1,
    };
    const appEnvelope = {
        event: { bucket: "device", keys: ["window_frame"], scope: { kind: "global", name: "app" }, type: "settings_changed" },
        seq: 32,
        source: "core",
        vaultEpoch: 1,
    };
    const fileHandlingEnvelope = {
        event: { bucket: "device", keys: ["default_handler"], scope: { kind: "global", name: "file-handling" }, type: "settings_changed" },
        seq: 33,
        source: "core",
        vaultEpoch: 1,
    };
    const globalEnvelope = {
        event: { bucket: "device", keys: ["theme"], scope: { kind: "global", name: "global" }, type: "settings_changed" },
        seq: 34,
        source: "core",
        vaultEpoch: 1,
    };

    const pluginsChangePromise = eventController.handleExternalConfigChanged(pluginsEnvelope);
    const serverChangePromise = eventController.handleExternalConfigChanged(serverEnvelope);
    const appChangePromise = eventController.handleExternalConfigChanged(appEnvelope);
    const fileHandlingChangePromise =
        eventController.handleExternalConfigChanged(fileHandlingEnvelope);
    const globalChangePromise = eventController.handleExternalConfigChanged(globalEnvelope);
    assert.equal(configResolvers.length, 5);

    // Latest global event resolves first with "light"; earlier 4 resolve later with stale "dark".
    configResolvers[4]({
        device: { global: { global: { theme: "light" } }, plugins: {} },
        effective: { global: { global: { theme: "light" } }, plugins: {} },
    });
    await globalChangePromise;
    assert.equal(state.themePreference, "light");
    assert.equal(emittedConfigChanged.length, 1);

    for (let i = 0; i < 4; i += 1) {
        configResolvers[i]({
            device: { global: { global: { theme: "dark" } }, plugins: {} },
            effective: { global: { global: { theme: "dark" } }, plugins: {} },
        });
    }
    await Promise.all([
        pluginsChangePromise,
        serverChangePromise,
        appChangePromise,
        fileHandlingChangePromise,
    ]);

    assert.equal(
        state.themePreference,
        "light",
        "stale settings_changed fetches must not overwrite newer theme snapshot"
    );
    assert.equal(
        emittedConfigChanged.length,
        1,
        "stale settings_changed fetches must not emit stale settings:changed snapshots"
    );
    assert.ok(scopeRefreshes.includes("plugins"), "superseded plugins settings_changed must still refresh plugins");
    assert.ok(scopeRefreshes.includes("reconcile:1"), "superseded plugins settings_changed must still reconcile UI plugins");
    assert.ok(scopeRefreshes.includes("server"), "superseded server settings_changed must still refresh server status");
    assert.ok(scopeRefreshes.includes("window"), "superseded app settings_changed must still refresh window state");
    assert.ok(
        scopeRefreshes.includes("file_handling"),
        "superseded file-handling settings_changed must still refresh file handlers"
    );
    assert.deepEqual(
        emittedCoreConfigChanged.map((entry) => entry.seq).sort((a, b) => a - b),
        [30, 31, 32, 33, 34],
        "every valid-vault settings_changed event must still emit core:settings:changed"
    );

    // Vault switch while getSettings() is in flight MUST still abort scope refreshes and core:settings:changed.
    configResolvers.length = 0;
    scopeRefreshes.length = 0;
    emittedCoreConfigChanged.length = 0;
    const staleVaultPromise = eventController.handleExternalConfigChanged({
        event: { bucket: "device", keys: ["port"], scope: { kind: "global", name: "server" }, type: "settings_changed" },
        seq: 35,
        source: "core",
        vaultEpoch: 1,
    });
    state.activeVaultEpoch = 2;
    configResolvers.shift()?.({
        device: { global: { global: { theme: "dark" } }, plugins: {} },
        effective: { global: { global: { theme: "dark" } }, plugins: {} },
    });
    await staleVaultPromise;
    assert.deepEqual(scopeRefreshes, []);
    assert.deepEqual(emittedCoreConfigChanged, []);
});

test("regression: activateVaultSnapshot unloads cross-vault external plugins before Promise.all and guards same-path epoch unload with isCurrentPluginsFetch", async () => {
    const createLifecycleHarness = (initialEpoch, runtimeEpoch) => {
        const documentObject = createMockDocumentFromIndexHtml();
        const state = createInitialShellState(documentObject);
        state.activeVaultEpoch = initialEpoch;
        state.vaultSnapshot = /** @type {any} */ ({
            entities: [],
            files: [],
            folders: [],
            stats: null,
            vaultPath: "/tmp/v1",
        });
        const { emit, emitAsync } = createShellEventBus(state, () => {});
        /** @type {Array<string>} */
        const eventsOrder = [];
        /** @type {Array<(plugins: Array<any>) => void>} */
        const pluginsResolvers = [];

        state.transport = /** @type {any} */ ({
            async getConfig() {
                return { modules: { app: {}, global: {} } };
            },
            async getRuntimeStatus() {
                return {
                    eventSeq: 40,
                    vaultEpoch: runtimeEpoch,
                    vaultPath: state.vaultSnapshot?.vaultPath ?? "/tmp/v1",
                    vaultState: "open",
                };
            },
            kind: "http",
        });

        const pluginManager = {
            async reconcileUiPlugins(plugins) {
                eventsOrder.push(`reconcile:${plugins.map((entry) => entry.id).join(",")}`);
            },
            unloadExternalUiPlugins() {
                eventsOrder.push("unloadExternal");
            },
        };
        const settingsStub = /** @type {any} */ ({
            async refreshFileHandlers() {},
            refreshPluginsList() {
                eventsOrder.push("refreshPluginsList");
                return new Promise((resolve) => {
                    pluginsResolvers.push(resolve);
                });
            },
            async refreshServerStatus() {},
            setExternalPluginsPath() {},
            setPluginPolicy() {},
            setRestoreWorkspaceState() {},
        });
        const vaultStub = /** @type {any} */ ({
            closeVaultManager() {},
            openVaultManager() {},
            async refreshVaults() {},
            setLanguage() {},
            setVaultPath() {},
        });

        const eventController = createShellEventController({
            emit,
            emitAsync,
            notify: () => {},
            pluginManager,
            refreshWindowState: async () => state.windowState,
            setTheme: () => {},
            setWindowHeaderMode: () => {},
            settingsController: settingsStub,
            state,
            vaultController: vaultStub,
        });

        const vaultLifecycle = createShellVaultLifecycle({
            emitAsync,
            getEventController: () => eventController,
            getPluginManager: () => /** @type {any} */ (pluginManager),
            getSessionStateController: () => null,
            getSettingsController: () => settingsStub,
            getVaultController: () => vaultStub,
            notify: () => {},
            state,
        });

        return { eventController, eventsOrder, pluginsResolvers, state, vaultLifecycle };
    };

    // 1. Cross-vault switch (v1 -> v2): unloadExternalUiPlugins runs BEFORE Promise.all,
    //    so concurrent plugins_changed loading v2's external plugin is never wiped afterwards.
    {
        const { eventController, eventsOrder, pluginsResolvers, vaultLifecycle } =
            createLifecycleHarness(1, 2);
        const activatePromise = vaultLifecycle.activateVaultSnapshot(
            /** @type {any} */ ({
                entities: [],
                files: [],
                folders: [],
                stats: null,
                vaultPath: "/tmp/v2",
            })
        );
        await flushMicrotasks();

        const initialUnloadIndex = eventsOrder.indexOf("unloadExternal");
        const initialRefreshIndex = eventsOrder.indexOf("refreshPluginsList");
        assert.ok(
            initialUnloadIndex >= 0 && initialUnloadIndex < initialRefreshIndex,
            `cross-vault activateVaultSnapshot must unload external plugins before Promise.all, got ${JSON.stringify(eventsOrder)}`
        );

        const resolveStaleActivatePlugins = pluginsResolvers.shift();
        const secondVaultPlugin = {
            active: true,
            id: "ext-v2",
            origin: "external",
            status: "active",
        };
        const concurrentPluginsPromise = eventController.handleExternalPluginsChanged({
            event: { type: "plugins_changed" },
            seq: 41,
            source: "core",
            vaultEpoch: 2,
        });
        pluginsResolvers.shift()?.([secondVaultPlugin]);
        await concurrentPluginsPromise;

        resolveStaleActivatePlugins?.([{ active: true, id: "ext-old", origin: "external", status: "active" }]);
        await activatePromise;

        const unloadCount = eventsOrder.filter((entry) => entry === "unloadExternal").length;
        assert.equal(
            unloadCount,
            1,
            `stale cross-vault activateVaultSnapshot must not unload external plugins again after Promise.all, got ${JSON.stringify(eventsOrder)}`
        );
        assert.ok(
            eventsOrder.indexOf("reconcile:ext-v2") > initialUnloadIndex,
            `v2 external plugin must stay loaded after activateVaultSnapshot completes, got ${JSON.stringify(eventsOrder)}`
        );
    }

    // 2. Same-path epoch change (v1 epoch 1 -> epoch 2) WITHOUT concurrent plugins fetch:
    //    unloads external plugins right before reconcileUiPlugins.
    {
        const { eventsOrder, pluginsResolvers, vaultLifecycle } = createLifecycleHarness(1, 2);
        const activatePromise = vaultLifecycle.activateVaultSnapshot(
            /** @type {any} */ ({
                entities: [],
                files: [],
                folders: [],
                stats: null,
                vaultPath: "/tmp/v1",
            })
        );
        await flushMicrotasks();
        assert.equal(
            eventsOrder.includes("unloadExternal"),
            false,
            "same-path activation must not unload before runtime epoch is fetched"
        );
        pluginsResolvers.shift()?.([{ active: true, id: "ext-epoch2", origin: "external", status: "active" }]);
        await activatePromise;

        const unloadIndex = eventsOrder.indexOf("unloadExternal");
        const reconcileIndex = eventsOrder.indexOf("reconcile:ext-epoch2");
        assert.ok(
            unloadIndex >= 0 && reconcileIndex > unloadIndex,
            `same-path epoch change must unload immediately before reconcileUiPlugins, got ${JSON.stringify(eventsOrder)}`
        );
    }

    // 3. Same-path epoch change (v1 epoch 1 -> epoch 2) WITH concurrent plugins_changed:
    //    awaits concurrent plugins_changed, unloads old-epoch plugins, and re-fetches + reconciles
    //    fresh epoch-2 plugins before prepareForOpenVault so old-epoch unchanged-SHA iframes never leak.
    {
        const { eventController, eventsOrder, pluginsResolvers, vaultLifecycle } =
            createLifecycleHarness(1, 2);
        const activatePromise = vaultLifecycle.activateVaultSnapshot(
            /** @type {any} */ ({
                entities: [],
                files: [],
                folders: [],
                stats: null,
                vaultPath: "/tmp/v1",
            })
        );
        await flushMicrotasks();
        const resolveStaleActivatePlugins = pluginsResolvers.shift();

        const concurrentPluginsPromise = eventController.handleExternalPluginsChanged({
            event: { type: "plugins_changed" },
            seq: 42,
            source: "core",
            vaultEpoch: 1,
        });
        pluginsResolvers.shift()?.([{ active: true, id: "ext-epoch1", origin: "external", status: "active" }]);
        await concurrentPluginsPromise;

        resolveStaleActivatePlugins?.([{ active: true, id: "ext-stale", origin: "external", status: "active" }]);
        await flushMicrotasks();
        // Same-path epoch change re-fetches fresh plugins after unloading old-epoch plugins.
        pluginsResolvers.shift()?.([{ active: true, id: "ext-epoch2-fresh", origin: "external", status: "active" }]);
        await activatePromise;

        const unloadIndex = eventsOrder.indexOf("unloadExternal");
        const epoch2ReconcileIndex = eventsOrder.indexOf("reconcile:ext-epoch2-fresh");
        assert.ok(
            unloadIndex >= 0 && epoch2ReconcileIndex > unloadIndex,
            `same-path epoch jump with concurrent plugins_changed must unload old-epoch plugins and reconcile fresh epoch-2 plugins, got ${JSON.stringify(eventsOrder)}`
        );
    }

    // 4. Same-path SAME epoch (v1 epoch 1 -> epoch 1) WITH concurrent plugins_changed:
    //    skips redundant unload and awaits in-flight plugins_changed without extra RPC.
    {
        const { eventController, eventsOrder, pluginsResolvers, vaultLifecycle } =
            createLifecycleHarness(1, 1);
        const activatePromise = vaultLifecycle.activateVaultSnapshot(
            /** @type {any} */ ({
                entities: [],
                files: [],
                folders: [],
                stats: null,
                vaultPath: "/tmp/v1",
            })
        );
        await flushMicrotasks();
        const resolveStaleActivatePlugins = pluginsResolvers.shift();

        const concurrentPluginsPromise = eventController.handleExternalPluginsChanged({
            event: { type: "plugins_changed" },
            seq: 43,
            source: "core",
            vaultEpoch: 1,
        });
        pluginsResolvers.shift()?.([{ active: true, id: "ext-fresh", origin: "external", status: "active" }]);
        await concurrentPluginsPromise;

        resolveStaleActivatePlugins?.([{ active: true, id: "ext-stale", origin: "external", status: "active" }]);
        await activatePromise;

        assert.equal(
            eventsOrder.includes("unloadExternal"),
            false,
            `same-epoch superseded activateVaultSnapshot must not unload plugins loaded by concurrent plugins_changed, got ${JSON.stringify(eventsOrder)}`
        );
        assert.deepEqual(
            eventsOrder.filter((entry) => entry.startsWith("reconcile:")),
            ["reconcile:ext-fresh"]
        );
    }
});

test("regression: runReloadPlugins claims pluginsListGeneration before await and aborts when superseded or disposed", async () => {
    /** @type {Array<{ resolve: (value: any) => void, reject: (error: unknown) => void }>} */
    const listDeferred = [];
    /** @type {Array<{ message: string, tone: string | undefined }>} */
    const notifications = [];
    /** @type {Array<Array<any> | undefined>} */
    const pluginsChangedCalls = [];

    const state = {
        allowExternalPlugins: false,
        disposed: false,
        expandedPluginIds: new Set(),
        externalPluginsPath: null,
        globalWasmEnabled: true,
        pluginRuntimeErrors: new Map(),
        plugins: /** @type {Array<any>} */ ([]),
        searchQuery: "",
        transport: {
            listPlugins() {
                return new Promise((resolve, reject) => {
                    listDeferred.push({ reject, resolve });
                });
            },
        },
    };

    const actions = createSettingsPluginsActionsController({
        buildPluginSettingsTabMap: () => new Map(),
        elements: {},
        formatError: (error) => (error instanceof Error ? error.message : String(error)),
        onNotify: (message, tone) => {
            notifications.push({ message, tone });
        },
        onPluginsChanged: async (plugins) => {
            pluginsChangedCalls.push(plugins);
        },
        setActiveSettingsTab: () => {},
        state,
    });

    // 1. handleReloadPlugins superseded by newer refreshPluginsList() before listPlugins resolves:
    //    stale reload must NOT overwrite state.plugins, invoke onPluginsChanged, or emit a toast.
    const reloadPromise = actions.handleReloadPlugins();
    const newerRefreshPromise = actions.refreshPluginsList();
    assert.equal(listDeferred.length, 2);

    const newerPlugins = [{ id: "p-newer", status: "active" }];
    const staleReloadPlugins = [{ id: "p-stale-reload", status: "active" }];
    listDeferred[1].resolve(newerPlugins);
    await newerRefreshPromise;
    assert.deepEqual(state.plugins, newerPlugins);

    listDeferred[0].resolve(staleReloadPlugins);
    assert.deepEqual(
        await reloadPromise,
        newerPlugins,
        "superseded handleReloadPlugins must return current state.plugins without overwriting it"
    );
    assert.deepEqual(state.plugins, newerPlugins);
    assert.equal(pluginsChangedCalls.length, 0, "superseded handleReloadPlugins must not call onPluginsChanged");
    assert.equal(notifications.length, 0, "superseded handleReloadPlugins must not emit a reload toast");
    listDeferred.length = 0;

    // 2. Older refreshPluginsList started before handleReloadPlugins cannot commit while reload is in flight.
    const olderRefreshPromise = actions.refreshPluginsList();
    const activeReloadPromise = actions.handleReloadPlugins();
    assert.equal(listDeferred.length, 2);
    listDeferred[0].resolve([{ id: "p-older-stale", status: "active" }]);
    await olderRefreshPromise;
    assert.deepEqual(
        state.plugins,
        newerPlugins,
        "older refreshPluginsList resolving while handleReloadPlugins is in flight must be ignored"
    );
    const activeReloadPlugins = [{ id: "p-active-reload", status: "active" }];
    listDeferred[1].resolve(activeReloadPlugins);
    await activeReloadPromise;
    assert.deepEqual(state.plugins, activeReloadPlugins);
    assert.deepEqual(pluginsChangedCalls, [activeReloadPlugins]);
    assert.deepEqual(notifications, [{ message: "Reloaded 1 plugin.", tone: "info" }]);
    listDeferred.length = 0;
    notifications.length = 0;
    pluginsChangedCalls.length = 0;

    // 3. Superseded handleReloadPlugins error must not emit a stale error notification.
    const failingReloadPromise = actions.handleReloadPlugins();
    const freshRefreshPromise = actions.refreshPluginsList();
    listDeferred[1].resolve(newerPlugins);
    await freshRefreshPromise;
    listDeferred[0].reject(new Error("stale reload failure"));
    await failingReloadPromise;
    assert.equal(notifications.length, 0, "superseded handleReloadPlugins rejection must not notify");
    listDeferred.length = 0;

    // 4. Custom onReloadPlugins callback superseded by newer refreshPluginsList must not overwrite state.plugins.
    /** @type {((plugins: Array<any>) => void) | null} */
    let resolveCustomReload = null;
    const customActions = createSettingsPluginsActionsController({
        buildPluginSettingsTabMap: () => new Map(),
        elements: {},
        formatError: (error) => (error instanceof Error ? error.message : String(error)),
        onNotify: (message, tone) => {
            notifications.push({ message, tone });
        },
        onPluginsChanged: async (plugins) => {
            pluginsChangedCalls.push(plugins);
        },
        onReloadPlugins: () =>
            new Promise((resolve) => {
                resolveCustomReload = resolve;
            }),
        setActiveSettingsTab: () => {},
        state,
    });
    const customReloadPromise = customActions.handleReloadPlugins();
    const customNewerRefresh = customActions.refreshPluginsList();
    const customFreshPlugins = [{ id: "p-custom-fresh", status: "active" }];
    listDeferred[0].resolve(customFreshPlugins);
    await customNewerRefresh;
    assert.deepEqual(state.plugins, customFreshPlugins);

    resolveCustomReload?.([{ id: "p-custom-stale", status: "active" }]);
    assert.deepEqual(
        await customReloadPromise,
        customFreshPlugins,
        "superseded custom onReloadPlugins must not overwrite newer refreshPluginsList result"
    );
    assert.deepEqual(state.plugins, customFreshPlugins);
});

test("Pass 5 regression: stale resync suppresses core:resync after hydrate/catch, vault_opened skips openingVaultPath, activateVaultSnapshot awaits in-flight plugins_changed before prepareForOpenVault, and cross-flag policy toggles share one chain", async () => {
    // 1. reconcileCoreResync: stale transition during hydrateVaultSnapshot or catch must never emit core:resync.
    {
        const documentObject = createMockDocumentFromIndexHtml();
        const state = createInitialShellState(documentObject);
        state.activeVaultEpoch = 1;
        state.vaultSnapshot = /** @type {any} */ ({
            entities: [],
            files: [],
            folders: [],
            stats: null,
            vaultPath: "/tmp/v1",
        });
        const { emit, emitAsync, on } = createShellEventBus(state, () => {});
        /** @type {Array<any>} */
        const resyncEvents = [];
        on("core:resync", (envelope) => {
            resyncEvents.push(envelope);
        });
        /** @type {(() => void) | null} */
        let resolveListEntities = null;
        /** @type {((error: unknown) => void) | null} */
        let rejectRuntime = null;
        let failRuntime = false;

        state.transport = /** @type {any} */ ({
            async getConfig() {
                return { modules: { app: {}, global: {} } };
            },
            getRuntimeStatus() {
                if (failRuntime) {
                    return new Promise((_, reject) => {
                        rejectRuntime = reject;
                    });
                }
                return Promise.resolve({
                    eventSeq: 10,
                    vaultEpoch: 1,
                    vaultPath: "/tmp/v2",
                    vaultState: "open",
                });
            },
            kind: "http",
            listEntities() {
                return new Promise((resolve) => {
                    resolveListEntities = () => resolve([]);
                });
            },
            async listFolders() {
                return [];
            },
            async listVaultFiles() {
                return [];
            },
        });

        const eventController = createShellEventController({
            emit,
            emitAsync,
            notify: () => {},
            pluginManager: {
                async reconcileUiPlugins() {},
                unloadExternalUiPlugins() {},
            },
            refreshWindowState: async () => state.windowState,
            setTheme: () => {},
            setWindowHeaderMode: () => {},
            settingsController: /** @type {any} */ ({
                async refreshFileHandlers() {},
                async refreshPluginsList() {
                    return [];
                },
                async refreshServerStatus() {},
                setExternalPluginsPath() {},
                setPluginPolicy() {},
                setRestoreWorkspaceState() {},
            }),
            state,
            vaultController: /** @type {any} */ ({
                closeVaultManager() {},
                openVaultManager() {},
                async refreshVaults() {},
                setLanguage() {},
                setVaultPath() {},
            }),
        });

        const hydrateStalePromise = eventController.handleCoreResync({
            event: { reason: "lagged", type: "resync_required" },
            seq: 50,
            source: "core",
            vaultEpoch: 1,
        });
        await flushMicrotasks();
        assert.ok(resolveListEntities, "resync must reach hydrateVaultSnapshot");
        state.vaultTransitionGeneration += 1;
        state.activeVaultEpoch = 2;
        resolveListEntities?.();
        await hydrateStalePromise;
        assert.equal(
            resyncEvents.length,
            0,
            "stale resync aborted during hydrateVaultSnapshot must never emit core:resync"
        );

        failRuntime = true;
        const catchStalePromise = eventController.handleCoreResync({
            event: { reason: "lagged", type: "resync_required" },
            seq: 51,
            source: "core",
            vaultEpoch: 1,
        });
        await flushMicrotasks();
        state.vaultTransitionGeneration += 1;
        rejectRuntime?.(new Error("transient failure"));
        await catchStalePromise;
        assert.equal(
            resyncEvents.length,
            0,
            "stale resync catching RPC error after vault switch must never emit core:resync"
        );
    }

    // 2. reconcileExternalVaultOpened returns early for state.openingVaultPath, unloads on external switch,
    //    and activateVaultSnapshot awaits in-flight plugins_changed before prepareForOpenVault.
    {
        const documentObject = createMockDocumentFromIndexHtml();
        const state = createInitialShellState(documentObject);
        state.activeVaultEpoch = 1;
        state.vaultSnapshot = /** @type {any} */ ({
            entities: [],
            files: [],
            folders: [],
            stats: null,
            vaultPath: "/tmp/v1",
        });
        const { emit, emitAsync } = createShellEventBus(state, () => {});
        /** @type {Array<string>} */
        const timeline = [];
        /** @type {Array<(plugins: Array<any>) => void>} */
        const pluginsResolvers = [];

        state.transport = /** @type {any} */ ({
            async getConfig() {
                return { modules: { app: {}, global: {} } };
            },
            async getRuntimeStatus() {
                return { eventSeq: 60, vaultEpoch: 2, vaultPath: "/tmp/v2", vaultState: "open" };
            },
            kind: "http",
        });

        const pluginManager = {
            async reconcileUiPlugins(plugins, reconcileOptions) {
                timeline.push(
                    `reconcile:${plugins.map((entry) => entry.id).join(",")}:skip=${Boolean(reconcileOptions?.skipDefaultWindow)}`
                );
            },
            unloadExternalUiPlugins() {
                timeline.push("unloadExternal");
            },
        };
        const settingsStub = /** @type {any} */ ({
            async refreshFileHandlers() {},
            refreshPluginsList() {
                timeline.push("refreshPluginsList");
                return new Promise((resolve) => {
                    pluginsResolvers.push(resolve);
                });
            },
            async refreshServerStatus() {},
            setExternalPluginsPath() {},
            setPluginPolicy() {},
            setRestoreWorkspaceState() {},
        });
        const vaultStub = /** @type {any} */ ({
            closeVaultManager() {},
            openVaultManager() {},
            async refreshVaults() {},
            setLanguage() {},
            setVaultPath() {},
        });
        const sessionStateStub = /** @type {any} */ ({
            async captureAndFlushAll() {
                return true;
            },
            clearVaultContext() {},
            async flush() {
                return true;
            },
            isEnabled: () => true,
            async prepareForOpenVault() {
                timeline.push("prepareForOpenVault");
            },
            async resetSavedState() {
                return true;
            },
            async restoreAllPendingPlugins() {},
            setEnabled() {},
        });

        const eventController = createShellEventController({
            emit,
            emitAsync,
            notify: () => {},
            pluginManager,
            refreshWindowState: async () => state.windowState,
            sessionStateController: sessionStateStub,
            setTheme: () => {},
            setWindowHeaderMode: () => {},
            settingsController: settingsStub,
            state,
            vaultController: vaultStub,
        });
        const vaultLifecycle = createShellVaultLifecycle({
            emitAsync,
            getEventController: () => eventController,
            getPluginManager: () => /** @type {any} */ (pluginManager),
            getSessionStateController: () => sessionStateStub,
            getSettingsController: () => settingsStub,
            getVaultController: () => vaultStub,
            notify: () => {},
            state,
        });

        // 2a. Local openVault sets state.openingVaultPath -> matching vault_opened returns immediately without racing.
        state.openingVaultPath = "/tmp/v2";
        await eventController.handleExternalVaultOpened({
            event: { type: "vault_opened", vaultPath: "/tmp/v2" },
            seq: 61,
            source: "core",
            vaultEpoch: 2,
        });
        assert.deepEqual(
            timeline,
            [],
            "reconcileExternalVaultOpened must return immediately while local openVaultPath is opening the same vault"
        );
        state.openingVaultPath = null;

        // 2b. While activateVaultSnapshot's Promise.all is in flight, plugins_changed starts (still in flight).
        //     activateVaultSnapshot must await the in-flight plugins_changed before prepareForOpenVault().
        const activatePromise = vaultLifecycle.activateVaultSnapshot(
            /** @type {any} */ ({
                entities: [],
                files: [],
                folders: [],
                stats: null,
                vaultPath: "/tmp/v2",
            })
        );
        await flushMicrotasks();
        const resolveActivatePlugins = pluginsResolvers.shift();
        const pluginsChangedPromise = eventController.handleExternalPluginsChanged({
            event: { type: "plugins_changed" },
            seq: 62,
            source: "core",
            vaultEpoch: 2,
        });
        // Activate's Promise.all resolves FIRST while plugins_changed is STILL awaiting its listPlugins!
        resolveActivatePlugins?.([{ active: true, id: "ext-stale", origin: "external", status: "active" }]);
        await flushMicrotasks();
        assert.equal(
            timeline.includes("prepareForOpenVault"),
            false,
            "activateVaultSnapshot must wait for in-flight plugins_changed before calling prepareForOpenVault"
        );
        pluginsResolvers.shift()?.([{ active: true, id: "ext-v2-live", origin: "external", status: "active" }]);
        await Promise.all([pluginsChangedPromise, activatePromise]);

        const reconcileIdx = timeline.indexOf("reconcile:ext-v2-live:skip=false");
        const prepareIdx = timeline.indexOf("prepareForOpenVault");
        assert.ok(
            reconcileIdx >= 0 && prepareIdx > reconcileIdx,
            `plugins_changed reconcile must finish before prepareForOpenVault, got ${JSON.stringify(timeline)}`
        );
    }

    // 3. Cross-flag serialized policy toggles share one promise chain & confirmedPlugins slot.
    {
        /** @type {Array<string>} */
        const callOrder = [];
        /** @type {Array<{ resolve: (plugins: Array<any>) => void, reject: (error: unknown) => void }>} */
        const rpcDeferred = [];
        /** @type {Array<Array<any> | undefined>} */
        const reconciledLists = [];
        const state = {
            allowExternalPlugins: false,
            disposed: false,
            expandedPluginIds: new Set(),
            externalPluginsPath: null,
            globalWasmEnabled: true,
            pluginRuntimeErrors: new Map(),
            plugins: /** @type {Array<any>} */ ([{ id: "initial", status: "active" }]),
            searchQuery: "",
            transport: {
                setAllowExternalPlugins(allowed) {
                    callOrder.push(`allowExternal:${allowed}`);
                    return new Promise((resolve, reject) => {
                        rpcDeferred.push({ reject, resolve });
                    });
                },
                setGlobalWasmEnabled(enabled) {
                    callOrder.push(`globalWasm:${enabled}`);
                    return new Promise((resolve, reject) => {
                        rpcDeferred.push({ reject, resolve });
                    });
                },
            },
        };

        const actions = createSettingsPluginsActionsController({
            buildPluginSettingsTabMap: () => new Map(),
            elements: {},
            formatError: (error) => (error instanceof Error ? error.message : String(error)),
            onNotify: () => {},
            onPluginsChanged: async (plugins) => {
                reconciledLists.push(plugins);
            },
            setActiveSettingsTab: () => {},
            state,
        });

        // Queue: allowExternal(true) -> globalWasm(false) -> allowExternal(false) (which will fail).
        const p1 = actions.handleToggleAllowExternalPlugins(true);
        const p2 = actions.handleToggleGlobalWasm(false);
        const p3 = actions.handleToggleAllowExternalPlugins(false);
        assert.deepEqual(
            callOrder,
            ["allowExternal:true"],
            "cross-flag toggles must serialize strictly on one shared chain"
        );

        // Step 1 succeeds (superseded by p3) -> caches confirmedPlugins = pluginsAllowTrue.
        const pluginsAllowTrue = [{ id: "allow-true-wasm-true", status: "active" }];
        rpcDeferred[0].resolve(pluginsAllowTrue);
        await p1;
        assert.deepEqual(callOrder, ["allowExternal:true", "globalWasm:false"]);

        // Step 2 succeeds (latest for globalWasm) -> commits pluginsAllowTrueWasmFalse and clears stale confirmedPlugins.
        const pluginsAllowTrueWasmFalse = [{ id: "allow-true-wasm-false", status: "active" }];
        rpcDeferred[1].resolve(pluginsAllowTrueWasmFalse);
        await p2;
        assert.deepEqual(state.plugins, pluginsAllowTrueWasmFalse);
        assert.deepEqual(callOrder, ["allowExternal:true", "globalWasm:false", "allowExternal:false"]);

        // Step 3 fails -> rolls back allowExternalPlugins to true WITHOUT reverting state.plugins back to pluginsAllowTrue!
        rpcDeferred[2].reject(new Error("allowExternal:false failed"));
        await p3;
        assert.equal(state.allowExternalPlugins, true);
        assert.equal(state.globalWasmEnabled, false);
        assert.deepEqual(
            state.plugins,
            pluginsAllowTrueWasmFalse,
            "failing allowExternal(false) must not overwrite newer globalWasm(false) plugins with stale confirmedPlugins"
        );
        assert.deepEqual(
            reconciledLists,
            [pluginsAllowTrueWasmFalse],
            "onPluginsChanged must not be called with stale pre-globalWasm plugins on rollback"
        );
    }
});

test("Pass 6 regression: epoch-aborted plugins_changed triggers fallback reconcile, vault_opened/resync await superseding plugins_changed before hydrate, and same-path openVaultPath survives VaultClosed -> VaultOpened", async () => {
    // 1. activateVaultSnapshot fallback reconcile when concurrent plugins_changed aborts on vaultEpoch advance.
    {
        const documentObject = createMockDocumentFromIndexHtml();
        const state = createInitialShellState(documentObject);
        state.activeVaultEpoch = 1;
        state.vaultSnapshot = /** @type {any} */ ({
            entities: [],
            files: [],
            folders: [],
            stats: null,
            vaultPath: "/tmp/v1",
        });
        const { emit, emitAsync } = createShellEventBus(state, () => {});
        /** @type {Array<string>} */
        const timeline = [];
        /** @type {Array<(plugins: Array<any>) => void>} */
        const pluginsResolvers = [];

        state.transport = /** @type {any} */ ({
            async getConfig() {
                return { modules: { app: {}, global: {} } };
            },
            async getRuntimeStatus() {
                return { eventSeq: 70, vaultEpoch: 3, vaultPath: "/tmp/v2", vaultState: "open" };
            },
            kind: "http",
        });
        const pluginManager = {
            async reconcileUiPlugins(plugins) {
                timeline.push(`reconcile:${plugins.map((entry) => entry.id).join(",")}`);
            },
            unloadExternalUiPlugins() {
                timeline.push("unloadExternal");
            },
        };
        const settingsStub = /** @type {any} */ ({
            async refreshFileHandlers() {},
            refreshPluginsList() {
                timeline.push("refreshPluginsList");
                return new Promise((resolve) => {
                    pluginsResolvers.push(resolve);
                });
            },
            async refreshServerStatus() {},
            setExternalPluginsPath() {},
            setPluginPolicy() {},
            setRestoreWorkspaceState() {},
        });
        const vaultStub = /** @type {any} */ ({
            closeVaultManager() {},
            openVaultManager() {},
            async refreshVaults() {},
            setLanguage() {},
            setVaultPath() {},
        });
        const sessionStateStub = /** @type {any} */ ({
            async captureAndFlushAll() {
                return true;
            },
            clearVaultContext() {},
            async flush() {
                return true;
            },
            isEnabled: () => true,
            async prepareForOpenVault() {
                timeline.push("prepareForOpenVault");
            },
            async resetSavedState() {
                return true;
            },
            async restoreAllPendingPlugins() {},
            setEnabled() {},
        });
        const eventController = createShellEventController({
            emit,
            emitAsync,
            notify: () => {},
            pluginManager,
            refreshWindowState: async () => state.windowState,
            sessionStateController: sessionStateStub,
            setTheme: () => {},
            setWindowHeaderMode: () => {},
            settingsController: settingsStub,
            state,
            vaultController: vaultStub,
        });
        const vaultLifecycle = createShellVaultLifecycle({
            emitAsync,
            getEventController: () => eventController,
            getPluginManager: () => /** @type {any} */ (pluginManager),
            getSessionStateController: () => sessionStateStub,
            getSettingsController: () => settingsStub,
            getVaultController: () => vaultStub,
            notify: () => {},
            state,
        });

        const activatePromise = vaultLifecycle.activateVaultSnapshot(
            /** @type {any} */ ({
                entities: [],
                files: [],
                folders: [],
                stats: null,
                vaultPath: "/tmp/v2",
            })
        );
        await flushMicrotasks();
        const resolveActivateInitial = pluginsResolvers.shift();
        // close_vault emitted PluginsChanged at closed_epoch = 2 before open_epoch = 3 resolves.
        const abortedPluginsPromise = eventController.handleExternalPluginsChanged({
            event: { type: "plugins_changed" },
            seq: 71,
            source: "core",
            vaultEpoch: 2,
        });
        // Activate resolves first -> bumps activeVaultEpoch to 3 -> in-flight plugins_changed (epoch 2) aborts!
        resolveActivateInitial?.([{ active: true, id: "ext-old", origin: "external", status: "active" }]);
        await flushMicrotasks();
        pluginsResolvers.shift()?.([{ active: true, id: "ext-epoch2-aborted", origin: "external", status: "active" }]);
        await abortedPluginsPromise;
        await flushMicrotasks();
        // Activate detects epoch 3 was never reconciled and runs fallback refreshPluginsList before prepareForOpenVault!
        assert.equal(timeline.includes("prepareForOpenVault"), false);
        pluginsResolvers.shift()?.([{ active: true, id: "ext-epoch3-live", origin: "external", status: "active" }]);
        await activatePromise;

        const recIdx = timeline.indexOf("reconcile:ext-epoch3-live");
        const prepIdx = timeline.indexOf("prepareForOpenVault");
        assert.ok(
            recIdx >= 0 && prepIdx > recIdx,
            `fallback reconcile for epoch 3 must finish before prepareForOpenVault, got ${JSON.stringify(timeline)}`
        );
    }

    // 2. reconcileExternalVaultOpened and reconcileCoreResync await superseding plugins_changed before hydrateVaultSnapshot.
    {
        const documentObject = createMockDocumentFromIndexHtml();
        const state = createInitialShellState(documentObject);
        state.activeVaultEpoch = 2;
        state.vaultSnapshot = /** @type {any} */ ({
            entities: [],
            files: [],
            folders: [],
            stats: null,
            vaultPath: "/tmp/v1",
        });
        const { emit, emitAsync } = createShellEventBus(state, () => {});
        /** @type {Array<string>} */
        const timeline = [];
        /** @type {Array<(plugins: Array<any>) => void>} */
        const pluginsResolvers = [];

        state.transport = /** @type {any} */ ({
            async getConfig() {
                return { modules: { app: {}, global: {} } };
            },
            async getRuntimeStatus() {
                return { eventSeq: 80, vaultEpoch: 2, vaultPath: "/tmp/v3", vaultState: "open" };
            },
            kind: "http",
            async listEntities() {
                timeline.push("hydrate:listEntities");
                return [];
            },
            async listFolders() {
                return [];
            },
            async listVaultFiles() {
                return [];
            },
        });
        const pluginManager = {
            async reconcileUiPlugins(plugins) {
                timeline.push(`reconcile:${plugins.map((entry) => entry.id).join(",")}`);
            },
            unloadExternalUiPlugins() {
                timeline.push("unloadExternal");
            },
        };
        const settingsStub = /** @type {any} */ ({
            async refreshFileHandlers() {},
            refreshPluginsList() {
                timeline.push("refreshPluginsList");
                return new Promise((resolve) => {
                    pluginsResolvers.push(resolve);
                });
            },
            async refreshServerStatus() {},
            setExternalPluginsPath() {},
            setPluginPolicy() {},
            setRestoreWorkspaceState() {},
        });
        const vaultStub = /** @type {any} */ ({
            closeVaultManager() {},
            openVaultManager() {},
            async refreshVaults() {},
            setLanguage() {},
            setVaultPath() {},
        });
        const sessionStateStub = /** @type {any} */ ({
            async captureAndFlushAll() {
                return true;
            },
            clearVaultContext() {},
            async flush() {
                return true;
            },
            isEnabled: () => true,
            async prepareForOpenVault() {
                timeline.push("prepareForOpenVault");
            },
            async resetSavedState() {
                return true;
            },
            async restoreAllPendingPlugins() {},
            setEnabled() {},
        });

        const eventController = createShellEventController({
            emit,
            emitAsync,
            notify: () => {},
            pluginManager,
            refreshWindowState: async () => state.windowState,
            sessionStateController: sessionStateStub,
            setTheme: () => {},
            setWindowHeaderMode: () => {},
            settingsController: settingsStub,
            state,
            vaultController: vaultStub,
        });

        // 2a. External vault_opened followed immediately by plugins_changed at same epoch.
        const openedPromise = eventController.handleExternalVaultOpened({
            event: { type: "vault_opened", vaultPath: "/tmp/v2" },
            seq: 81,
            source: "core",
            vaultEpoch: 2,
        });
        const resolveOpenedPlugins = pluginsResolvers.shift();
        const pluginsPromise = eventController.handleExternalPluginsChanged({
            event: { type: "plugins_changed" },
            seq: 82,
            source: "core",
            vaultEpoch: 2,
        });
        resolveOpenedPlugins?.([{ active: true, id: "ext-stale", origin: "external", status: "active" }]);
        await flushMicrotasks();
        assert.equal(
            timeline.includes("hydrate:listEntities"),
            false,
            "reconcileExternalVaultOpened must wait for superseding plugins_changed before hydrateVaultSnapshot"
        );
        pluginsResolvers.shift()?.([{ active: true, id: "ext-v2", origin: "external", status: "active" }]);
        await Promise.all([openedPromise, pluginsPromise]);
        assert.ok(
            timeline.indexOf("reconcile:ext-v2") >= 0 &&
                timeline.indexOf("prepareForOpenVault") > timeline.indexOf("reconcile:ext-v2"),
            `superseding plugins_changed must finish before vault_opened hydrate/prepareForOpenVault, got ${JSON.stringify(timeline)}`
        );

        // 2b. reconcileCoreResync (!sameOpenVault -> /tmp/v3) superseded by plugins_changed.
        timeline.length = 0;
        const resyncPromise = eventController.handleCoreResync({
            event: { reason: "lagged", type: "resync_required" },
            seq: 83,
            source: "core",
            vaultEpoch: 2,
        });
        await flushMicrotasks();
        const resolveResyncPlugins = pluginsResolvers.shift();
        const resyncSupersedingPromise = eventController.handleExternalPluginsChanged({
            event: { type: "plugins_changed" },
            seq: 84,
            source: "core",
            vaultEpoch: 2,
        });
        resolveResyncPlugins?.([{ active: true, id: "ext-resync-stale", origin: "external", status: "active" }]);
        await flushMicrotasks();
        assert.equal(
            timeline.includes("hydrate:listEntities"),
            false,
            "reconcileCoreResync must wait for superseding plugins_changed before hydrateVaultSnapshot"
        );
        pluginsResolvers.shift()?.([{ active: true, id: "ext-v3", origin: "external", status: "active" }]);
        await Promise.all([resyncPromise, resyncSupersedingPromise]);
        assert.ok(
            timeline.indexOf("reconcile:ext-v3") >= 0 &&
                timeline.indexOf("prepareForOpenVault") > timeline.indexOf("reconcile:ext-v3"),
            `superseding plugins_changed must finish before resync hydrate/prepareForOpenVault, got ${JSON.stringify(timeline)}`
        );
    }

    // 3. Same-path openVaultPath survives Core's internal VaultClosed -> VaultOpened sequence without self-aborting.
    {
        const documentObject = createMockDocumentFromIndexHtml();
        const state = createInitialShellState(documentObject);
        state.activeVaultEpoch = 1;
        state.vaultSnapshot = /** @type {any} */ ({
            entities: [],
            files: [],
            folders: [],
            stats: null,
            vaultPath: "/tmp/vault-a",
        });
        const { emit, emitAsync } = createShellEventBus(state, () => {});
        let vaultManagerOpened = 0;
        /** @type {Array<string>} */
        const reconciledIds = [];

        /** @type {any} */
        let eventController = null;
        state.transport = /** @type {any} */ ({
            async getConfig() {
                return { modules: { app: {}, global: {} } };
            },
            async getRuntimeStatus() {
                return { eventSeq: 92, vaultEpoch: 3, vaultPath: "/tmp/vault-a", vaultState: "open" };
            },
            kind: "http",
            async openVault(vaultPath) {
                // Simulate real Core VaultSession::open_vault emitting VaultClosed(epoch 2) then VaultOpened(epoch 3).
                eventController.handleCoreEvent({
                    event: { previousVaultPath: vaultPath, type: "vault_closed" },
                    seq: 90,
                    source: "core",
                    vaultEpoch: 2,
                });
                eventController.handleCoreEvent({
                    event: { type: "vault_opened", vaultPath },
                    seq: 91,
                    source: "core",
                    vaultEpoch: 3,
                });
                return {
                    entities: [],
                    files: [],
                    folders: [],
                    stats: null,
                    vaultPath,
                };
            },
        });
        const pluginManager = {
            async reconcileUiPlugins(plugins) {
                reconciledIds.push(...plugins.map((entry) => entry.id));
            },
            unloadExternalUiPlugins() {},
        };
        const settingsStub = /** @type {any} */ ({
            async refreshFileHandlers() {},
            async refreshPluginsList() {
                return [{ active: true, id: "ext-reopened", origin: "external", status: "active" }];
            },
            async refreshServerStatus() {},
            setExternalPluginsPath() {},
            setPluginPolicy() {},
            setRestoreWorkspaceState() {},
        });
        const vaultStub = /** @type {any} */ ({
            closeVaultManager() {},
            openVaultManager() {
                vaultManagerOpened += 1;
            },
            async refreshVaults() {},
            setLanguage() {},
            setVaultPath() {},
        });

        eventController = createShellEventController({
            emit,
            emitAsync,
            notify: () => {},
            pluginManager,
            refreshWindowState: async () => state.windowState,
            setTheme: () => {},
            setWindowHeaderMode: () => {},
            settingsController: settingsStub,
            state,
            vaultController: vaultStub,
        });
        const vaultLifecycle = createShellVaultLifecycle({
            emitAsync,
            getEventController: () => eventController,
            getPluginManager: () => /** @type {any} */ (pluginManager),
            getSessionStateController: () => null,
            getSettingsController: () => settingsStub,
            getVaultController: () => vaultStub,
            notify: () => {},
            state,
        });

        const reopened = await vaultLifecycle.openVaultPath("/tmp/vault-a");
        assert.ok(reopened, "same-path openVaultPath must not self-abort on Core's internal VaultClosed event");
        assert.equal(state.vaultSnapshot?.vaultPath, "/tmp/vault-a");
        assert.equal(state.activeVaultEpoch, 3);
        assert.equal(state.openingVaultRpcPending, false);
        assert.equal(vaultManagerOpened, 0, "Vault Manager must not pop open during same-path reopen");
        assert.ok(reconciledIds.includes("ext-reopened"), "reopened vault must reconcile external plugins");
    }
});

test("Pass 7 regression: delayed async VaultClosed -> VaultOpened during activateVaultSnapshot Promise.all does not self-abort, genuine external close aborts with Vault Manager + clears openingVaultPath", async () => {
    const createOpenHarness = (initialPath, initialEpoch, runtimeResponse) => {
        const documentObject = createMockDocumentFromIndexHtml();
        const state = createInitialShellState(documentObject);
        state.activeVaultEpoch = initialEpoch;
        state.lastCoreEventSeq = 50;
        state.vaultSnapshot = /** @type {any} */ ({
            entities: [],
            files: [],
            folders: [],
            stats: null,
            vaultPath: initialPath,
        });
        const { emit, emitAsync } = createShellEventBus(state, () => {});
        /** @type {Array<string>} */
        const timeline = [];
        /** @type {Array<string>} */
        const notices = [];
        /** @type {(() => void) | null} */
        let resolveRuntime = null;
        /** @type {(() => void) | null} */
        let resolveReconcile = null;
        let holdReconcile = false;

        state.transport = /** @type {any} */ ({
            async getConfig() {
                return { modules: { app: {}, global: {} } };
            },
            getRuntimeStatus() {
                return new Promise((resolve) => {
                    resolveRuntime = () => resolve(runtimeResponse);
                });
            },
            kind: "http",
            async listEntities() {
                return [];
            },
            async listFolders() {
                return [];
            },
            async listVaultFiles() {
                return [];
            },
            async openVault(vaultPath) {
                return {
                    entities: [],
                    files: [],
                    folders: [],
                    stats: null,
                    vaultPath,
                };
            },
        });
        const pluginManager = {
            reconcileUiPlugins(plugins) {
                timeline.push(`reconcile:${plugins.map((entry) => entry.id).join(",")}`);
                if (holdReconcile) {
                    holdReconcile = false;
                    return new Promise((resolve) => {
                        resolveReconcile = resolve;
                    });
                }
                return Promise.resolve();
            },
            unloadExternalUiPlugins() {
                timeline.push("unloadExternal");
            },
        };
        const settingsStub = /** @type {any} */ ({
            async refreshFileHandlers() {},
            async refreshPluginsList() {
                return [{ active: true, id: "ext-live", origin: "external", status: "active" }];
            },
            async refreshServerStatus() {},
            setExternalPluginsPath() {},
            setPluginPolicy() {},
            setRestoreWorkspaceState() {},
        });
        const vaultStub = /** @type {any} */ ({
            closeVaultManager() {
                timeline.push("closeVaultManager");
            },
            openVaultManager() {
                timeline.push("openVaultManager");
            },
            async refreshVaults() {},
            setLanguage() {},
            setVaultPath(path) {
                timeline.push(`setVaultPath:${path}`);
            },
        });
        const eventController = createShellEventController({
            emit,
            emitAsync,
            notify: (message) => {
                notices.push(message);
            },
            pluginManager,
            refreshWindowState: async () => state.windowState,
            setTheme: () => {},
            setWindowHeaderMode: () => {},
            settingsController: settingsStub,
            state,
            vaultController: vaultStub,
        });
        const vaultLifecycle = createShellVaultLifecycle({
            emitAsync,
            getEventController: () => eventController,
            getPluginManager: () => /** @type {any} */ (pluginManager),
            getSessionStateController: () => null,
            getSettingsController: () => settingsStub,
            getVaultController: () => vaultStub,
            notify: (message) => {
                notices.push(message);
            },
            state,
        });
        return {
            eventController,
            notices,
            releaseReconcile: () => resolveReconcile?.(),
            releaseRuntime: () => resolveRuntime?.(),
            setHoldReconcile: (next) => {
                holdReconcile = next;
            },
            state,
            timeline,
            vaultLifecycle,
        };
    };

    // 1. Delayed async VaultClosed(epoch 2) -> VaultOpened(epoch 3) arriving DURING activateVaultSnapshot's Promise.all:
    //    must NOT self-abort; must unload epoch 1 external plugins and reconcile epoch 3 external plugins.
    {
        const h = createOpenHarness("/tmp/vault-a", 1, {
            eventSeq: 54,
            vaultEpoch: 3,
            vaultPath: "/tmp/vault-a",
            vaultState: "open",
        });
        const openPromise = h.vaultLifecycle.openVaultPath("/tmp/vault-a");
        await flushMicrotasks();
        assert.equal(h.state.activatingVaultAwaitingRuntime, true);

        h.eventController.handleCoreEvent({
            event: { previousVaultPath: "/tmp/vault-a", type: "vault_closed" },
            seq: 52,
            source: "core",
            vaultEpoch: 2,
        });
        h.eventController.handleCoreEvent({
            event: { type: "vault_opened", vaultPath: "/tmp/vault-a" },
            seq: 54,
            source: "core",
            vaultEpoch: 3,
        });
        h.releaseRuntime();
        const result = await openPromise;

        assert.ok(result, "delayed pre-open VaultClosed -> VaultOpened must not abort same-path openVaultPath");
        assert.equal(h.state.vaultSnapshot?.vaultPath, "/tmp/vault-a");
        assert.equal(h.state.activeVaultEpoch, 3);
        assert.equal(h.state.activatingVaultAwaitingRuntime, false);
        assert.equal(h.timeline.includes("openVaultManager"), false);
        assert.ok(h.timeline.includes("unloadExternal"), "same-path epoch jump must still unload old-epoch plugins");
        assert.ok(
            h.timeline.lastIndexOf("reconcile:ext-live") > h.timeline.indexOf("unloadExternal"),
            `reopened vault must reconcile plugins after unload, got ${JSON.stringify(h.timeline)}`
        );
    }

    // 2. Genuine external VaultClosed(epoch 4) arriving DURING activateVaultSnapshot's Promise.all (runtime closed):
    //    deferred close MUST apply teardown, open Vault Manager, clear openingVaultPath, and return null.
    {
        const h = createOpenHarness("/tmp/vault-a", 1, {
            eventSeq: 55,
            vaultEpoch: 4,
            vaultPath: null,
            vaultState: "closed",
        });
        const openPromise = h.vaultLifecycle.openVaultPath("/tmp/vault-a");
        await flushMicrotasks();

        h.eventController.handleCoreEvent({
            event: { previousVaultPath: "/tmp/vault-a", type: "vault_closed" },
            seq: 55,
            source: "core",
            vaultEpoch: 4,
        });
        h.releaseRuntime();
        const result = await openPromise;

        assert.equal(result, null, "genuine external close during Promise.all must abort openVaultPath");
        assert.equal(h.state.vaultSnapshot, null);
        assert.equal(h.state.openingVaultPath, null);
        assert.ok(h.timeline.includes("openVaultManager"), "genuine close must open Vault Manager");
    }

    // 3. Genuine external VaultClosed(epoch 4) during post-Promise.all reconcileUiPlugins, followed immediately by
    //    external VaultOpened(epoch 5) for the same path:
    //    clearOpenVaultState({ preservePendingOpen: false }) clears openingVaultPath so Vault Manager opens on close
    //    AND subsequent VaultOpened(epoch 5) is NOT dropped!
    {
        const h = createOpenHarness("/tmp/vault-a", 1, {
            eventSeq: 54,
            vaultEpoch: 3,
            vaultPath: "/tmp/vault-b",
            vaultState: "open",
        });
        h.setHoldReconcile(true);
        const openPromise = h.vaultLifecycle.openVaultPath("/tmp/vault-b");
        await flushMicrotasks();
        h.releaseRuntime();
        await flushMicrotasks();
        assert.equal(h.state.openingVaultPath, "/tmp/vault-b");

        // External close arrives while activateVaultSnapshot is suspended on reconcileUiPlugins.
        h.eventController.handleCoreEvent({
            event: { previousVaultPath: "/tmp/vault-b", type: "vault_closed" },
            seq: 60,
            source: "core",
            vaultEpoch: 4,
        });
        assert.equal(
            h.state.openingVaultPath,
            null,
            "aborting clearOpenVaultState must clear openingVaultPath immediately"
        );
        assert.ok(
            h.timeline.includes("openVaultManager"),
            "external close during activation must open Vault Manager"
        );
        assert.ok(
            h.notices.some((msg) => msg.includes("Vault closed")),
            "external close during activation must notify user"
        );

        // External actor immediately reopens /tmp/vault-b at epoch 5 while aborted activateVaultSnapshot is still suspended!
        h.eventController.handleCoreEvent({
            event: { type: "vault_opened", vaultPath: "/tmp/vault-b" },
            seq: 61,
            source: "core",
            vaultEpoch: 5,
        });
        h.releaseReconcile();
        const abortedResult = await openPromise;
        await flushMicrotasks();
        await flushMicrotasks();

        assert.equal(abortedResult, null, "superseded openVaultPath must return null");
        assert.equal(
            h.state.vaultSnapshot?.vaultPath,
            "/tmp/vault-b",
            "subsequent external VaultOpened(epoch 5) must NOT be dropped after aborted openVaultPath"
        );
        assert.equal(h.state.activeVaultEpoch, 5);
    }
});

test("Pass 8 regression: mismatched latestRuntime aborts closed/switched activations cleanly, external VaultOpened clears superseded pending-open barrier, and resync completes hydration for interrupted activation", async () => {
    const createHarness = (initialPath, initialEpoch, getRuntime) => {
        const documentObject = createMockDocumentFromIndexHtml();
        const state = createInitialShellState(documentObject);
        state.activeVaultEpoch = initialEpoch;
        state.lastCoreEventSeq = 50;
        state.vaultSnapshot = /** @type {any} */ ({
            entities: [],
            files: [],
            folders: [],
            stats: null,
            vaultPath: initialPath,
        });
        const { emit, emitAsync, on } = createShellEventBus(state, () => {});
        /** @type {Array<string>} */
        const timeline = [];
        on("vault:opened", (snapshot) => {
            timeline.push(`vault:opened:${snapshot?.vaultPath}`);
        });

        state.transport = /** @type {any} */ ({
            async getConfig() {
                return { modules: { app: {}, global: {} } };
            },
            getRuntimeStatus: () => getRuntime(),
            kind: "http",
            async listEntities() {
                return [];
            },
            async listFolders() {
                return [];
            },
            async listVaultFiles() {
                return [];
            },
            async openVault(vaultPath) {
                return {
                    entities: [],
                    files: [],
                    folders: [],
                    stats: null,
                    vaultPath,
                };
            },
        });
        const pluginManager = {
            async reconcileUiPlugins(plugins) {
                timeline.push(`reconcile:${plugins.map((entry) => entry.id).join(",")}`);
            },
            unloadExternalUiPlugins() {
                timeline.push("unloadExternal");
            },
        };
        const settingsStub = /** @type {any} */ ({
            async refreshFileHandlers() {},
            async refreshPluginsList() {
                return [{ active: true, id: "ext-ok", origin: "external", status: "active" }];
            },
            async refreshServerStatus() {},
            setExternalPluginsPath() {},
            setPluginPolicy() {},
            setRestoreWorkspaceState() {},
        });
        const vaultStub = /** @type {any} */ ({
            closeVaultManager() {
                timeline.push("closeVaultManager");
            },
            openVaultManager() {
                timeline.push("openVaultManager");
            },
            async refreshVaults() {},
            setLanguage() {},
            setVaultPath(path) {
                timeline.push(`setVaultPath:${path}`);
            },
        });
        const sessionStateStub = /** @type {any} */ ({
            async captureAndFlushAll() {
                return true;
            },
            clearVaultContext() {},
            async flush() {
                return true;
            },
            isEnabled: () => true,
            async prepareForOpenVault() {
                timeline.push("prepareForOpenVault");
            },
            async resetSavedState() {
                return true;
            },
            async restoreAllPendingPlugins() {
                timeline.push("restoreAllPendingPlugins");
            },
            setEnabled() {},
        });
        const eventController = createShellEventController({
            emit,
            emitAsync,
            notify: () => {},
            pluginManager,
            refreshWindowState: async () => state.windowState,
            sessionStateController: sessionStateStub,
            setTheme: () => {},
            setWindowHeaderMode: () => {},
            settingsController: settingsStub,
            state,
            vaultController: vaultStub,
        });
        const vaultLifecycle = createShellVaultLifecycle({
            emitAsync,
            getEventController: () => eventController,
            getPluginManager: () => /** @type {any} */ (pluginManager),
            getSessionStateController: () => sessionStateStub,
            getSettingsController: () => settingsStub,
            getVaultController: () => vaultStub,
            notify: () => {},
            state,
        });
        return { eventController, state, timeline, vaultLifecycle };
    };

    // 1a. External close committed before getRuntimeStatus() (event delayed, deferred === null):
    //     activateVaultSnapshot must tear down, open Vault Manager, advance seq, and return null.
    {
        const h = createHarness("/tmp/vault-a", 1, async () => ({
            eventSeq: 56,
            vaultEpoch: 4,
            vaultPath: null,
            vaultState: "closed",
        }));
        const result = await h.vaultLifecycle.openVaultPath("/tmp/vault-b");
        assert.equal(result, null, "closed runtime must abort activateVaultSnapshot even when event is delayed");
        assert.equal(h.state.vaultSnapshot, null);
        assert.equal(h.state.activeVaultEpoch, 4);
        assert.equal(h.state.lastCoreEventSeq, 56);
        assert.ok(h.timeline.includes("openVaultManager"));
        assert.equal(h.timeline.some((entry) => entry.startsWith("vault:opened:")), false);
    }

    // 1c. External switch to /tmp/vault-c committed before getRuntimeStatus() (event delayed):
    //     activateVaultSnapshot aborts Vault B, does NOT skip Vault C, and triggers resync hydrating Vault C!
    {
        const h = createHarness("/tmp/vault-a", 1, async () => ({
            eventSeq: 57,
            vaultEpoch: 5,
            vaultPath: "/tmp/vault-c",
            vaultState: "open",
        }));
        const result = await h.vaultLifecycle.openVaultPath("/tmp/vault-b");
        await flushMicrotasks();
        await flushMicrotasks();
        assert.equal(result, null, "mismatched open runtime must abort Vault B activation");
        assert.equal(
            h.state.vaultSnapshot?.vaultPath,
            "/tmp/vault-c",
            "mismatch resync must hydrate /tmp/vault-c instead of leaving shell stale on B or closed"
        );
        assert.equal(h.state.activeVaultEpoch, 5);
        assert.ok(h.timeline.includes("vault:opened:/tmp/vault-c"));
    }

    // 2. External VaultOpened(C) superseding in-flight activateVaultSnapshot(B) clears pending-open & deferred close,
    //    so a later external VaultOpened(B) is NOT dropped and a later activation with null runtime does NOT pop stale deferred close.
    {
        /** @type {(() => void) | null} */
        let resolveRuntimeB = null;
        let runtimeCalls = 0;
        const h = createHarness("/tmp/vault-a", 1, () => {
            runtimeCalls += 1;
            if (runtimeCalls === 1) {
                return new Promise((resolve) => {
                    resolveRuntimeB = () =>
                        resolve({
                            eventSeq: 55,
                            vaultEpoch: 3,
                            vaultPath: "/tmp/vault-b",
                            vaultState: "open",
                        });
                });
            }
            return Promise.resolve(null);
        });
        const openBPromise = h.vaultLifecycle.openVaultPath("/tmp/vault-b");
        await flushMicrotasks();
        // Deferred close of B arrives, then external open of C supersedes B!
        h.eventController.handleCoreEvent({
            event: { previousVaultPath: "/tmp/vault-b", type: "vault_closed" },
            seq: 56,
            source: "core",
            vaultEpoch: 4,
        });
        h.eventController.handleCoreEvent({
            event: { type: "vault_opened", vaultPath: "/tmp/vault-c" },
            seq: 57,
            source: "core",
            vaultEpoch: 5,
        });
        await flushMicrotasks();
        await flushMicrotasks();
        assert.equal(h.state.openingVaultPath, null, "external VaultOpened(C) must clear superseded openingVaultPath");
        assert.equal(h.state.activatingVaultAwaitingRuntime, false);
        assert.equal(h.state.vaultSnapshot?.vaultPath, "/tmp/vault-c");

        resolveRuntimeB?.();
        assert.equal(await openBPromise, null);

        // Subsequent external VaultOpened(B) must NOT be dropped, and subsequent activation with null runtime must succeed!
        const openDPromise = h.vaultLifecycle.openVaultPath("/tmp/vault-d");
        const openedD = await openDPromise;
        assert.ok(openedD, "stale deferred close from superseded Vault B must not poison later Vault D activation");
        assert.equal(h.state.vaultSnapshot?.vaultPath, "/tmp/vault-d");
    }

    // 3. reconcileCoreResync interrupting unfinished activateVaultSnapshot(B) (same path/epoch) must NOT treat it as sameOpenVault;
    //    must complete hydrateVaultSnapshot (prepareForOpenVault, vault:opened, restoreAllPendingPlugins, closeVaultManager).
    {
        /** @type {(() => void) | null} */
        let resolveRuntimeB = null;
        let runtimeCalls = 0;
        const h = createHarness("/tmp/vault-a", 1, () => {
            runtimeCalls += 1;
            if (runtimeCalls === 1) {
                return new Promise((resolve) => {
                    resolveRuntimeB = () =>
                        resolve({
                            eventSeq: 60,
                            vaultEpoch: 3,
                            vaultPath: "/tmp/vault-b",
                            vaultState: "open",
                        });
                });
            }
            return Promise.resolve({
                eventSeq: 61,
                vaultEpoch: 3,
                vaultPath: "/tmp/vault-b",
                vaultState: "open",
            });
        });
        const openBPromise = h.vaultLifecycle.openVaultPath("/tmp/vault-b");
        await flushMicrotasks();
        // Bump epoch to 3 (simulating VaultOpened(3) before resync_required arrives while activateVaultSnapshot is still unfinished).
        h.state.activeVaultEpoch = 3;
        const resyncPromise = h.eventController.handleCoreResync({
            event: { reason: "sse_reconnected", type: "resync_required" },
            seq: 61,
            source: "core",
            vaultEpoch: 3,
        });
        await resyncPromise;
        resolveRuntimeB?.();
        assert.equal(await openBPromise, null, "interrupted activateVaultSnapshot must abort cleanly");
        assert.ok(
            h.timeline.includes("prepareForOpenVault"),
            `resync interrupting unfinished activation must run prepareForOpenVault, got ${JSON.stringify(h.timeline)}`
        );
        assert.ok(h.timeline.includes("vault:opened:/tmp/vault-b"));
        assert.ok(h.timeline.includes("restoreAllPendingPlugins"));
        assert.ok(h.timeline.includes("closeVaultManager"));
    }
});

test("Pass 9 regression: closed runtime emits synthetic vault_closed, switched runtime advances activeVaultEpoch, hydrateVaultSnapshot tracks activatingVaultPath across resync/catch, Windows/trailing-slash paths match VaultPath::parse, and resync isolates outgoing vault stats", async () => {
    // 1. Closed runtime with deferred === null emits core:event and core:vault:closed for plugins/views.
    {
        const documentObject = createMockDocumentFromIndexHtml();
        const state = createInitialShellState(documentObject);
        state.activeVaultEpoch = 1;
        state.lastCoreEventSeq = 50;
        const { emit, emitAsync, on } = createShellEventBus(state, () => {});
        /** @type {Array<any>} */
        const coreEvents = [];
        /** @type {Array<any>} */
        const closedEvents = [];
        on("core:event", (env) => coreEvents.push(env));
        on("core:vault:closed", (env) => closedEvents.push(env));

        state.transport = /** @type {any} */ ({
            async getConfig() {
                return { modules: { app: {}, global: {} } };
            },
            async getRuntimeStatus() {
                return { eventSeq: 56, vaultEpoch: 4, vaultPath: null, vaultState: "closed" };
            },
            kind: "http",
            async openVault(vaultPath) {
                return { entities: [], files: [], folders: [], stats: null, vaultPath };
            },
        });
        const eventController = createShellEventController({
            emit,
            emitAsync,
            notify: () => {},
            pluginManager: { async reconcileUiPlugins() {}, unloadExternalUiPlugins() {} },
            refreshWindowState: async () => state.windowState,
            setTheme: () => {},
            setWindowHeaderMode: () => {},
            settingsController: /** @type {any} */ ({
                async refreshFileHandlers() {},
                async refreshPluginsList() {
                    return [];
                },
                async refreshServerStatus() {},
                setExternalPluginsPath() {},
                setPluginPolicy() {},
                setRestoreWorkspaceState() {},
            }),
            state,
            vaultController: /** @type {any} */ ({
                closeVaultManager() {},
                openVaultManager() {},
                async refreshVaults() {},
                setLanguage() {},
                setVaultPath() {},
            }),
        });
        const vaultLifecycle = createShellVaultLifecycle({
            emitAsync,
            getEventController: () => eventController,
            getPluginManager: () => /** @type {any} */ ({ async reconcileUiPlugins() {}, unloadExternalUiPlugins() {} }),
            getSessionStateController: () => null,
            getSettingsController: () => /** @type {any} */ ({
                async refreshFileHandlers() {},
                async refreshPluginsList() {
                    return [];
                },
                setExternalPluginsPath() {},
            }),
            getVaultController: () => /** @type {any} */ ({
                openVaultManager() {},
                async refreshVaults() {},
                setVaultPath() {},
            }),
            notify: () => {},
            state,
        });

        assert.equal(await vaultLifecycle.openVaultPath("/tmp/vault-b"), null);
        assert.equal(coreEvents.length, 1);
        assert.equal(coreEvents[0].event.type, "vault_closed");
        assert.equal(closedEvents.length, 1);
        assert.equal(closedEvents[0].event.previousVaultPath, "/tmp/vault-b");
    }

    // 2. Switched runtime advances activeVaultEpoch before resync so delayed VaultClosed(B, epoch 4) is ignored as stale
    //    AND resync does NOT leak outgoing Vault B stats into newly hydrated Vault C!
    {
        const documentObject = createMockDocumentFromIndexHtml();
        const state = createInitialShellState(documentObject);
        state.activeVaultEpoch = 1;
        state.lastCoreEventSeq = 50;
        const { emit, emitAsync, on } = createShellEventBus(state, () => {});
        let vaultManagerOpened = 0;
        /** @type {any} */
        let openedVaultCSnapshot = null;
        on("vault:opened", (snap) => {
            openedVaultCSnapshot = snap;
        });

        /** @type {(() => void) | null} */
        let resolveResyncRuntime = null;
        let runtimeCalls = 0;
        state.transport = /** @type {any} */ ({
            async getConfig() {
                return { modules: { app: {}, global: {} } };
            },
            getRuntimeStatus() {
                runtimeCalls += 1;
                if (runtimeCalls === 1) {
                    return Promise.resolve({
                        eventSeq: 58,
                        vaultEpoch: 5,
                        vaultPath: "/tmp/vault-c",
                        vaultState: "open",
                    });
                }
                return new Promise((resolve) => {
                    resolveResyncRuntime = () =>
                        resolve({
                            eventSeq: 58,
                            vaultEpoch: 5,
                            vaultPath: "/tmp/vault-c",
                            vaultState: "open",
                        });
                });
            },
            kind: "http",
            async listEntities() {
                return [];
            },
            async listFolders() {
                return [];
            },
            async listVaultFiles() {
                return [];
            },
            async openVault(vaultPath) {
                return {
                    entities: [],
                    files: [],
                    folders: [],
                    stats: /** @type {any} */ ({ entityCount: 42 }),
                    vaultPath,
                };
            },
        });
        const eventController = createShellEventController({
            emit,
            emitAsync,
            notify: () => {},
            pluginManager: { async reconcileUiPlugins() {}, unloadExternalUiPlugins() {} },
            refreshWindowState: async () => state.windowState,
            setTheme: () => {},
            setWindowHeaderMode: () => {},
            settingsController: /** @type {any} */ ({
                async refreshFileHandlers() {},
                async refreshPluginsList() {
                    return [];
                },
                async refreshServerStatus() {},
                setExternalPluginsPath() {},
                setPluginPolicy() {},
                setRestoreWorkspaceState() {},
            }),
            state,
            vaultController: /** @type {any} */ ({
                closeVaultManager() {},
                openVaultManager() {
                    vaultManagerOpened += 1;
                },
                async refreshVaults() {},
                setLanguage() {},
                setVaultPath() {},
            }),
        });
        const vaultLifecycle = createShellVaultLifecycle({
            emitAsync,
            getEventController: () => eventController,
            getPluginManager: () => /** @type {any} */ ({ async reconcileUiPlugins() {}, unloadExternalUiPlugins() {} }),
            getSessionStateController: () => null,
            getSettingsController: () => /** @type {any} */ ({
                async refreshFileHandlers() {},
                async refreshPluginsList() {
                    return [];
                },
                setExternalPluginsPath() {},
            }),
            getVaultController: () => /** @type {any} */ ({
                openVaultManager() {
                    vaultManagerOpened += 1;
                },
                async refreshVaults() {},
                setVaultPath() {},
            }),
            notify: () => {},
            state,
        });

        assert.equal(await vaultLifecycle.openVaultPath("/tmp/vault-b"), null);
        assert.equal(state.activeVaultEpoch, 5, "switched runtime must advance activeVaultEpoch immediately");
        // Delayed VaultClosed(B, epoch 4) arrives while resync is awaiting getRuntimeStatus -> must be ignored as stale!
        eventController.handleCoreEvent({
            event: { previousVaultPath: "/tmp/vault-b", type: "vault_closed" },
            seq: 57,
            source: "core",
            vaultEpoch: 4,
        });
        assert.equal(vaultManagerOpened, 0, "stale delayed VaultClosed(B, epoch 4) must not flash Vault Manager");
        resolveResyncRuntime?.();
        await flushMicrotasks();
        await flushMicrotasks();
        await flushMicrotasks();
        assert.equal(state.vaultSnapshot?.vaultPath, "/tmp/vault-c");
        assert.equal(
            openedVaultCSnapshot?.stats,
            null,
            "resync switching to Vault C must not carry outgoing Vault B stats"
        );
    }

    // 3. hydrateVaultSnapshot tracks activatingVaultPath across resync interruption and resync catch restores it.
    {
        const documentObject = createMockDocumentFromIndexHtml();
        const state = createInitialShellState(documentObject);
        state.activeVaultEpoch = 3;
        const { emit, emitAsync, on } = createShellEventBus(state, () => {});
        /** @type {Array<string>} */
        const timeline = [];
        on("vault:opened", (snap) => timeline.push(`vault:opened:${snap?.vaultPath}`));
        /** @type {(() => void) | null} */
        let resolveHydrateConfig = null;
        let runtimeCall = 0;

        state.transport = /** @type {any} */ ({
            getSettings() {
                if (resolveHydrateConfig === null) {
                    return new Promise((resolve) => {
                        resolveHydrateConfig = () =>
                            resolve({
                                device: { global: { app: {}, global: {} }, plugins: {} },
                                effective: { global: { app: {}, global: {} }, plugins: {} },
                            });
                    });
                }
                return Promise.resolve({
                    device: { global: { app: {}, global: {} }, plugins: {} },
                    effective: { global: { app: {}, global: {} }, plugins: {} },
                });
            },
            getRuntimeStatus() {
                runtimeCall += 1;
                if (runtimeCall === 1) {
                    return Promise.reject(new Error("transient resync error"));
                }
                return Promise.resolve({
                    eventSeq: 12,
                    vaultEpoch: 3,
                    vaultPath: "/tmp/vault-h",
                    vaultState: "open",
                });
            },
            kind: "http",
            async listEntities() {
                return [];
            },
            async listFolders() {
                return [];
            },
            async listVaultFiles() {
                return [];
            },
        });
        const eventController = createShellEventController({
            emit,
            emitAsync,
            notify: () => {},
            pluginManager: { async reconcileUiPlugins() {}, unloadExternalUiPlugins() {} },
            refreshWindowState: async () => state.windowState,
            setTheme: () => {},
            setWindowHeaderMode: () => {},
            settingsController: /** @type {any} */ ({
                async refreshFileHandlers() {},
                async refreshPluginsList() {
                    return [];
                },
                async refreshServerStatus() {},
                setExternalPluginsPath() {},
                setPluginPolicy() {},
                setRestoreWorkspaceState() {},
            }),
            state,
            vaultController: /** @type {any} */ ({
                closeVaultManager() {
                    timeline.push("closeVaultManager");
                },
                openVaultManager() {},
                async refreshVaults() {},
                setLanguage() {},
                setVaultPath() {},
            }),
        });

        const hydratePromise = eventController.hydrateOpenVaultSnapshot("/tmp/vault-h", null);
        await flushMicrotasks();
        assert.equal(state.vaultSnapshot?.vaultPath, "/tmp/vault-h");
        assert.equal(state.activatingVaultPath, "/tmp/vault-h");

        // Resync #1 interrupts hydrateVaultSnapshot and fails transiently -> catch must preserve activatingVaultPath!
        await eventController.handleCoreResync({
            event: { reason: "lagged", type: "resync_required" },
            seq: 11,
            source: "core",
            vaultEpoch: 3,
        });
        assert.equal(
            state.activatingVaultPath,
            "/tmp/vault-h",
            "transient resync failure must restore interrupted activatingVaultPath"
        );

        // Resync #2 succeeds and finishes hydrating /tmp/vault-h instead of falsely treating it as sameOpenVault!
        await eventController.handleCoreResync({
            event: { reason: "sse_reconnected", type: "resync_required" },
            seq: 12,
            source: "core",
            vaultEpoch: 3,
        });
        resolveHydrateConfig?.();
        assert.equal(await hydratePromise, null);
        assert.equal(state.activatingVaultPath, null);
        assert.ok(timeline.includes("vault:opened:/tmp/vault-h"));
        assert.ok(timeline.includes("closeVaultManager"));
    }

    // 4. Windows backslash and trailing-slash openingVaultPath match normalized Core VaultOpened.vaultPath without self-aborting.
    {
        const documentObject = createMockDocumentFromIndexHtml();
        const state = createInitialShellState(documentObject);
        state.activeVaultEpoch = 1;
        const { emit, emitAsync } = createShellEventBus(state, () => {});
        /** @type {any} */
        let eventController = null;
        state.transport = /** @type {any} */ ({
            async getConfig() {
                return { modules: { app: {}, global: {} } };
            },
            async getRuntimeStatus() {
                return {
                    eventSeq: 20,
                    vaultEpoch: 2,
                    vaultPath: "C:/Users/Stefan/Vault",
                    vaultState: "open",
                };
            },
            kind: "http",
            async openVault() {
                // Core emits normalized forward-slash VaultOpened before RPC resolves!
                eventController.handleCoreEvent({
                    event: { type: "vault_opened", vaultPath: "C:/Users/Stefan/Vault" },
                    seq: 20,
                    source: "core",
                    vaultEpoch: 2,
                });
                return {
                    entities: [],
                    files: [],
                    folders: [],
                    stats: null,
                    vaultPath: "C:/Users/Stefan/Vault",
                };
            },
        });
        eventController = createShellEventController({
            emit,
            emitAsync,
            notify: () => {},
            pluginManager: { async reconcileUiPlugins() {}, unloadExternalUiPlugins() {} },
            refreshWindowState: async () => state.windowState,
            setTheme: () => {},
            setWindowHeaderMode: () => {},
            settingsController: /** @type {any} */ ({
                async refreshFileHandlers() {},
                async refreshPluginsList() {
                    return [];
                },
                async refreshServerStatus() {},
                setExternalPluginsPath() {},
                setPluginPolicy() {},
                setRestoreWorkspaceState() {},
            }),
            state,
            vaultController: /** @type {any} */ ({
                closeVaultManager() {},
                openVaultManager() {},
                async refreshVaults() {},
                setLanguage() {},
                setVaultPath() {},
            }),
        });
        const vaultLifecycle = createShellVaultLifecycle({
            emitAsync,
            getEventController: () => eventController,
            getPluginManager: () => /** @type {any} */ ({ async reconcileUiPlugins() {}, unloadExternalUiPlugins() {} }),
            getSessionStateController: () => null,
            getSettingsController: () => /** @type {any} */ ({
                async refreshFileHandlers() {},
                async refreshPluginsList() {
                    return [];
                },
                setExternalPluginsPath() {},
            }),
            getVaultController: () => /** @type {any} */ ({
                openVaultManager() {},
                async refreshVaults() {},
                setVaultPath() {},
            }),
            notify: () => {},
            state,
        });

        const opened = await vaultLifecycle.openVaultPath("\\\\?\\C:\\Users\\Stefan\\Vault\\");
        assert.ok(opened, "Windows verbatim/backslash/trailing-slash openVaultPath must match normalized VaultOpened");
        assert.equal(state.vaultSnapshot?.vaultPath, "C:/Users/Stefan/Vault");
    }
});

test("Pass 10 regression: pre-RPC post-open VaultClosed aborts openVaultPath, verbatim UNC/mixed-slash/multi-slash paths match VaultPath::parse, and transient same-path epoch-bump resync error recovers on retry", async () => {
    // 1. Pre-RPC VaultOpened(E+1) + external VaultClosed(E+2) before openVault RPC resolves:
    //    must immediately abort openVaultPath and leave shell closed with Vault Manager open.
    {
        const documentObject = createMockDocumentFromIndexHtml();
        const state = createInitialShellState(documentObject);
        state.activeVaultEpoch = 1;
        state.vaultSnapshot = /** @type {any} */ ({
            entities: [],
            files: [],
            folders: [],
            stats: null,
            vaultPath: "/tmp/vault-a",
        });
        const { emit, emitAsync } = createShellEventBus(state, () => {});
        let vaultManagerOpened = 0;
        /** @type {any} */
        let eventController = null;
        state.transport = /** @type {any} */ ({
            async getConfig() {
                return { modules: { app: {}, global: {} } };
            },
            async getRuntimeStatus() {
                return { eventSeq: 12, vaultEpoch: 3, vaultPath: null, vaultState: "closed" };
            },
            kind: "http",
            async openVault(vaultPath) {
                // Core opens B (epoch 2), then external client closes B (epoch 3) before RPC returns!
                eventController.handleCoreEvent({
                    event: { type: "vault_opened", vaultPath },
                    seq: 11,
                    source: "core",
                    vaultEpoch: 2,
                });
                eventController.handleCoreEvent({
                    event: { previousVaultPath: vaultPath, type: "vault_closed" },
                    seq: 12,
                    source: "core",
                    vaultEpoch: 3,
                });
                return { entities: [], files: [], folders: [], stats: null, vaultPath };
            },
        });
        eventController = createShellEventController({
            emit,
            emitAsync,
            notify: () => {},
            pluginManager: { async reconcileUiPlugins() {}, unloadExternalUiPlugins() {} },
            refreshWindowState: async () => state.windowState,
            setTheme: () => {},
            setWindowHeaderMode: () => {},
            settingsController: /** @type {any} */ ({
                async refreshFileHandlers() {},
                async refreshPluginsList() {
                    return [];
                },
                async refreshServerStatus() {},
                setExternalPluginsPath() {},
                setPluginPolicy() {},
                setRestoreWorkspaceState() {},
            }),
            state,
            vaultController: /** @type {any} */ ({
                closeVaultManager() {},
                openVaultManager() {
                    vaultManagerOpened += 1;
                },
                async refreshVaults() {},
                setLanguage() {},
                setVaultPath() {},
            }),
        });
        const vaultLifecycle = createShellVaultLifecycle({
            emitAsync,
            getEventController: () => eventController,
            getPluginManager: () => /** @type {any} */ ({ async reconcileUiPlugins() {}, unloadExternalUiPlugins() {} }),
            getSessionStateController: () => null,
            getSettingsController: () => /** @type {any} */ ({
                async refreshFileHandlers() {},
                async refreshPluginsList() {
                    return [];
                },
                setExternalPluginsPath() {},
            }),
            getVaultController: () => /** @type {any} */ ({
                openVaultManager() {
                    vaultManagerOpened += 1;
                },
                async refreshVaults() {},
                setVaultPath() {},
            }),
            notify: () => {},
            state,
        });

        const result = await vaultLifecycle.openVaultPath("/tmp/vault-b");
        assert.equal(result, null, "post-open VaultClosed arriving before openVault RPC returns must abort openVaultPath");
        assert.equal(state.vaultSnapshot, null);
        assert.equal(state.activeVaultEpoch, 3);
        assert.ok(vaultManagerOpened >= 1);
    }

    // 2. Lowercase verbatim UNC, mixed-slash verbatim drive, and multi-slash POSIX roots match Rust VaultPath::parse.
    for (const [rawInput, coreNormalized] of [
        ["\\\\?\\unc\\fileserver\\share\\vault\\", "//fileserver/share/vault"],
        ["\\\\?\\UNC/fileserver/share/vault", "//fileserver/share/vault"],
        ["\\\\?/C:/Users/Alice/Vault", "C:/Users/Alice/Vault"],
        ["//?\\C:\\Users\\Alice\\Vault", "C:/Users/Alice/Vault"],
        ["///home/stefan/vault", "/home/stefan/vault"],
        ["/\\home/stefan/vault", "/home/stefan/vault"],
    ]) {
        const documentObject = createMockDocumentFromIndexHtml();
        const state = createInitialShellState(documentObject);
        state.activeVaultEpoch = 1;
        const { emit, emitAsync } = createShellEventBus(state, () => {});
        /** @type {any} */
        let eventController = null;
        state.transport = /** @type {any} */ ({
            async getConfig() {
                return { modules: { app: {}, global: {} } };
            },
            async getRuntimeStatus() {
                return { eventSeq: 2, vaultEpoch: 2, vaultPath: coreNormalized, vaultState: "open" };
            },
            kind: "http",
            async openVault() {
                eventController.handleCoreEvent({
                    event: { type: "vault_opened", vaultPath: coreNormalized },
                    seq: 2,
                    source: "core",
                    vaultEpoch: 2,
                });
                return { entities: [], files: [], folders: [], stats: null, vaultPath: coreNormalized };
            },
        });
        eventController = createShellEventController({
            emit,
            emitAsync,
            notify: () => {},
            pluginManager: { async reconcileUiPlugins() {}, unloadExternalUiPlugins() {} },
            refreshWindowState: async () => state.windowState,
            setTheme: () => {},
            setWindowHeaderMode: () => {},
            settingsController: /** @type {any} */ ({
                async refreshFileHandlers() {},
                async refreshPluginsList() {
                    return [];
                },
                async refreshServerStatus() {},
                setExternalPluginsPath() {},
                setPluginPolicy() {},
                setRestoreWorkspaceState() {},
            }),
            state,
            vaultController: /** @type {any} */ ({
                closeVaultManager() {},
                openVaultManager() {},
                async refreshVaults() {},
                setLanguage() {},
                setVaultPath() {},
            }),
        });
        const vaultLifecycle = createShellVaultLifecycle({
            emitAsync,
            getEventController: () => eventController,
            getPluginManager: () => /** @type {any} */ ({ async reconcileUiPlugins() {}, unloadExternalUiPlugins() {} }),
            getSessionStateController: () => null,
            getSettingsController: () => /** @type {any} */ ({
                async refreshFileHandlers() {},
                async refreshPluginsList() {
                    return [];
                },
                setExternalPluginsPath() {},
            }),
            getVaultController: () => /** @type {any} */ ({
                openVaultManager() {},
                async refreshVaults() {},
                setVaultPath() {},
            }),
            notify: () => {},
            state,
        });

        const opened = await vaultLifecycle.openVaultPath(rawInput);
        assert.ok(opened, `raw path "${rawInput}" must match Core normalized "${coreNormalized}" without self-aborting`);
        assert.equal(state.vaultSnapshot?.vaultPath, coreNormalized);
    }

    // 3. Transient reconcileCoreResync error after same-path epoch bump (1 -> 3) restores activatingVaultPath
    //    and clears stale old-epoch stats so Retry Resync #2 completes hydration cleanly.
    {
        const documentObject = createMockDocumentFromIndexHtml();
        const state = createInitialShellState(documentObject);
        state.activeVaultEpoch = 1;
        state.vaultSnapshot = /** @type {any} */ ({
            entities: [],
            files: [],
            folders: [],
            stats: { entityCount: 99 },
            vaultPath: "/tmp/vault-a",
        });
        const { emit, emitAsync, on } = createShellEventBus(state, () => {});
        /** @type {Array<any>} */
        const openedSnapshots = [];
        on("vault:opened", (snap) => openedSnapshots.push(snap));
        let failListEntities = true;

        state.transport = /** @type {any} */ ({
            async getConfig() {
                return { modules: { app: {}, global: {} } };
            },
            async getRuntimeStatus() {
                return { eventSeq: 30, vaultEpoch: 3, vaultPath: "/tmp/vault-a", vaultState: "open" };
            },
            kind: "http",
            async listEntities() {
                if (failListEntities) {
                    failListEntities = false;
                    throw new Error("transient listEntities error");
                }
                return [];
            },
            async listFolders() {
                return [];
            },
            async listVaultFiles() {
                return [];
            },
        });
        const eventController = createShellEventController({
            emit,
            emitAsync,
            notify: () => {},
            pluginManager: { async reconcileUiPlugins() {}, unloadExternalUiPlugins() {} },
            refreshWindowState: async () => state.windowState,
            setTheme: () => {},
            setWindowHeaderMode: () => {},
            settingsController: /** @type {any} */ ({
                async refreshFileHandlers() {},
                async refreshPluginsList() {
                    return [];
                },
                async refreshServerStatus() {},
                setExternalPluginsPath() {},
                setPluginPolicy() {},
                setRestoreWorkspaceState() {},
            }),
            state,
            vaultController: /** @type {any} */ ({
                closeVaultManager() {},
                openVaultManager() {},
                async refreshVaults() {},
                setLanguage() {},
                setVaultPath() {},
            }),
        });

        // Resync #1 advances epoch 1 -> 3 and fails transiently inside hydrateVaultSnapshot!
        await eventController.handleCoreResync({
            event: { reason: "lagged", type: "resync_required" },
            seq: 30,
            source: "core",
            vaultEpoch: 3,
        });
        assert.equal(state.activeVaultEpoch, 3);
        assert.equal(state.activatingVaultPath, "/tmp/vault-a", "failed epoch-bump resync must mark activatingVaultPath");
        assert.equal(state.vaultSnapshot?.stats, null, "old-epoch stats must be cleared on epoch bump");
        assert.equal(openedSnapshots.length, 0);

        // Resync #2 retries at epoch 3 and completes full hydration instead of falsely hitting sameOpenVault!
        await eventController.handleCoreResync({
            event: { reason: "sse_reconnected", type: "resync_required" },
            seq: 31,
            source: "core",
            vaultEpoch: 3,
        });
        assert.equal(state.activatingVaultPath, null);
        assert.equal(openedSnapshots.length, 1);
        assert.equal(openedSnapshots[0].stats, null);
    }
});

test("Pass 11 regression: external open/close of target vault while openVaultPath awaits pre-open session flush does not poison openingVaultOpenedEpoch or self-abort openVault", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const state = createInitialShellState(documentObject);
    state.activeVaultEpoch = 1;
    state.vaultSnapshot = /** @type {any} */ ({
        entities: [],
        files: [],
        folders: [],
        stats: null,
        vaultPath: "/tmp/vault-a",
    });
    const { emit, emitAsync } = createShellEventBus(state, () => {});
    /** @type {(() => void) | null} */
    let resolveFlush = null;
    let openVaultCalls = 0;
    /** @type {any} */
    let eventController = null;

    state.transport = /** @type {any} */ ({
        async getSettings() {
            return {
                device: { global: { app: {}, global: {} }, plugins: {} },
                effective: { global: { app: {}, global: {} }, plugins: {} },
            };
        },
        async getRuntimeStatus() {
            return { eventSeq: 25, vaultEpoch: 5, vaultPath: "/tmp/vault-b", vaultState: "open" };
        },
        kind: "http",
        async openVault(vaultPath) {
            openVaultCalls += 1;
            // Core closes externally-opened /tmp/vault-b (epoch 4) before reopening at epoch 5!
            eventController.handleCoreEvent({
                event: { previousVaultPath: vaultPath, type: "vault_closed" },
                seq: 24,
                source: "core",
                vaultEpoch: 4,
            });
            eventController.handleCoreEvent({
                event: { type: "vault_opened", vaultPath },
                seq: 25,
                source: "core",
                vaultEpoch: 5,
            });
            return { entities: [], files: [], folders: [], stats: null, vaultPath };
        },
    });
    const sessionStateStub = /** @type {any} */ ({
        async captureAndFlushAll() {
            return true;
        },
        clearVaultContext() {},
        flush() {
            return new Promise((resolve) => {
                resolveFlush = () => resolve(false);
            });
        },
        isEnabled: () => true,
        async prepareForOpenVault() {},
        async resetSavedState() {
            return true;
        },
        async restoreAllPendingPlugins() {},
        setEnabled() {},
    });

    eventController = createShellEventController({
        emit,
        emitAsync,
        notify: () => {},
        pluginManager: { async reconcileUiPlugins() {}, unloadExternalUiPlugins() {} },
        refreshWindowState: async () => state.windowState,
        sessionStateController: sessionStateStub,
        setTheme: () => {},
        setWindowHeaderMode: () => {},
        settingsController: /** @type {any} */ ({
            async refreshFileHandlers() {},
            async refreshPluginsList() {
                return [];
            },
            async refreshServerStatus() {},
            setExternalPluginsPath() {},
            setPluginPolicy() {},
            setRestoreWorkspaceState() {},
        }),
        state,
        vaultController: /** @type {any} */ ({
            closeVaultManager() {},
            openVaultManager() {},
            async refreshVaults() {},
            setLanguage() {},
            setVaultPath() {},
        }),
    });
    const vaultLifecycle = createShellVaultLifecycle({
        emitAsync,
        getEventController: () => eventController,
        getPluginManager: () => /** @type {any} */ ({ async reconcileUiPlugins() {}, unloadExternalUiPlugins() {} }),
        getSessionStateController: () => sessionStateStub,
        getSettingsController: () => /** @type {any} */ ({
            async refreshFileHandlers() {},
            async refreshPluginsList() {
                return [];
            },
            setExternalPluginsPath() {},
        }),
        getVaultController: () => /** @type {any} */ ({
            openVaultManager() {},
            async refreshVaults() {},
            setVaultPath() {},
        }),
        notify: () => {},
        state,
    });

    const openPromise = vaultLifecycle.openVaultPath("/tmp/vault-b");
    await flushMicrotasks();
    assert.ok(resolveFlush, "openVaultPath must await session flush before openVault RPC");
    assert.equal(state.openingVaultBaselineEpoch, null, "baseline epoch must stay null until after flush");

    // External client opens /tmp/vault-b (epoch 3) while our session flush is still in flight!
    eventController.handleCoreEvent({
        event: { previousVaultPath: "/tmp/vault-a", type: "vault_closed" },
        seq: 21,
        source: "core",
        vaultEpoch: 2,
    });
    eventController.handleCoreEvent({
        event: { type: "vault_opened", vaultPath: "/tmp/vault-b" },
        seq: 22,
        source: "core",
        vaultEpoch: 3,
    });
    assert.equal(
        state.openingVaultOpenedEpoch,
        null,
        "pre-flush external VaultOpened must NOT populate openingVaultOpenedEpoch"
    );

    // Flush completes -> openVaultPath captures baseline epoch = 3 and calls openVault("/tmp/vault-b"),
    // whose pre-open close (epoch 4) MUST NOT self-abort because openingVaultOpenedEpoch is still null!
    resolveFlush?.();
    const opened = await openPromise;
    assert.equal(openVaultCalls, 1);
    assert.ok(opened, "openVaultPath must succeed after pre-flush external VaultOpened of target path");
    assert.equal(state.vaultSnapshot?.vaultPath, "/tmp/vault-b");
    assert.equal(state.activeVaultEpoch, 5);
});

test("regression: async applyLayoutPresetById honors canClose/captureCloseState, clipboardPasteAs guards post-await modal & anchors to stage, events handles same-path epoch reopen & resync context menus, and openVaultPath guards pre-canClose race", async () => {
    // 1. Async applyLayoutPresetById checks canClose() on evicted non-singleton windows, skips reused singletons,
    //    aborts on false or stale epoch, and captures close state for undo restoration.
    {
        const doc = createMockDocumentFromIndexHtml();
        const elements = queryShellElements(doc);
        elements.stage.getBoundingClientRect = () => ({
            bottom: 740,
            height: 700,
            left: 44,
            right: 1044,
            top: 40,
            width: 1000,
        });
        const state = createInitialShellState(doc);
        state.activeVaultEpoch = 3;
        const { emit } = createShellEventBus(state, () => {});
        const store = createWorkspaceStore({
            windowTypes: [
                { icon: "documents", pluginId: "app-docs", title: "Docs", typeId: "app-docs:doc", windowMode: "multi" },
                { icon: "logs", pluginId: "app-log", title: "Logs", typeId: "app-log:log", windowMode: "single" },
            ],
        });
        const winDoc = store.spawnWindow("app-docs:doc", { workspaceId: 1 });
        const winLog = store.spawnWindow("app-log:log", { workspaceId: 1 });
        assert.ok(winDoc && winLog);

        // Create a preset on WS 2 containing only the singleton log window, then return log to WS 1.
        store.moveWindowToWorkspace(winLog.windowId, 2);
        const preset = store.saveLayoutPreset("Logs Only", 2);
        assert.ok(preset);
        store.moveWindowToWorkspace(winLog.windowId, 1);

        let allowDocClose = false;
        let docCanCloseCalls = 0;
        let logCanCloseCalls = 0;
        const mockShells = new Map([
            [
                winDoc.windowId,
                {
                    async canClose() {
                        docCanCloseCalls += 1;
                        return allowDocClose;
                    },
                    captureCloseState: () => ({ draft: "unsaved" }),
                },
            ],
            [
                winLog.windowId,
                {
                    async canClose() {
                        logCanCloseCalls += 1;
                        return false;
                    },
                    captureCloseState: () => ({ logFilter: "error" }),
                },
            ],
        ]);

        let modalOpen = false;
        let resolvePasteMenuDeferred = null;
        const openedMenus = [];
        const commandRegistry = createShellCommandRegistry();
        const actions = hostActionsModule.createShellHostActions({
            clipboardController: /** @type {any} */ ({
                clear: () => true,
                dispatchCopyToFocusedWindow: async () => true,
                dispatchPasteToFocusedWindow: async () => ({ accepted: true }),
                getInfo: () => ({ hasContent: true }),
                resolvePasteMenu: () =>
                    new Promise((resolve) => {
                        resolvePasteMenuDeferred = resolve;
                    }),
            }),
            closeShortcutsModal() {},
            commandRegistry,
            contextMenu: /** @type {any} */ ({
                open(x, y, items, ownerId, trigger) {
                    openedMenus.push({ count: items.length, ownerId, trigger, x, y });
                },
            }),
            documentObject: doc,
            elements,
            emit,
            getFastSwitcher: () => null,
            getLatestPolicy: () => null,
            getPluginManager: () => null,
            getSettingsController: () => null,
            getStageRect: () => ({ height: 700, width: 1000, x: 0, y: 0 }),
            getTilingStage: () => ({
                getWindowShell: (id) => mockShells.get(id) ?? null,
            }),
            globalObject: createMockGlobalObject({ innerHeight: 800, innerWidth: 1200 }),
            isModalOpen: () => modalOpen,
            isShortcutsModalOpen: () => false,
            notify() {},
            openShortcutsModal() {},
            overlayController: { showPrompt: async () => null },
            reconcileShellView() {},
            renderTopBar() {},
            state,
            workspaceStore: store,
        });

        // Denied canClose aborts preset application and never asks reused singleton winLog.
        assert.equal(await actions.applyLayoutPresetById(preset.id, preset.name, 1), false);
        assert.equal(docCanCloseCalls, 1);
        assert.equal(logCanCloseCalls, 0, "reused singleton must not be asked canClose()");
        assert.equal(store.getWindow(winDoc.windowId) !== null, true);

        // Allowed canClose commits preset and stores captured close state for undo!
        allowDocClose = true;
        assert.equal(await actions.applyLayoutPresetById(preset.id, preset.name, 1), true);
        assert.equal(store.getWindow(winDoc.windowId), null);
        assert.equal(store.undoLastLayoutAction(), true);
        assert.deepEqual(store.getWindow(winDoc.windowId)?.restoredState, { draft: "unsaved" });

        // clipboardPasteAs: if modal opens while awaiting resolvePasteMenu, menu must NOT open.
        commandRegistry.executeCommand("shell:clipboard-paste-as");
        modalOpen = true;
        resolvePasteMenuDeferred?.([{ icon: "copy", label: "Paste link", run: async () => ({ accepted: true }) }]);
        await flushMicrotasks();
        assert.equal(openedMenus.length, 0, "clipboardPasteAs must abort when modal opens during resolvePasteMenu");

        // When no modal is open, clipboardPasteAs anchors to stage viewport bounds with keyboard trigger.
        modalOpen = false;
        commandRegistry.executeCommand("shell:clipboard-paste-as");
        resolvePasteMenuDeferred?.([{ icon: "copy", label: "Paste link", run: async () => ({ accepted: true }) }]);
        await flushMicrotasks();
        assert.equal(openedMenus.length, 1);
        assert.equal(openedMenus[0].x, 544, "anchorX must use stage.getBoundingClientRect().left + width / 2");
        assert.equal(openedMenus[0].y, 120, "anchorY must use stage.getBoundingClientRect().top + 80");
        assert.equal(openedMenus[0].trigger?.source, "keyboard");
        assert.equal(openedMenus[0].trigger?.buttons, 0);
        actions.disposeShellCommands();
    }

    // 2. events.js: higher-epoch external vault_opened for SAME path forces unload + re-hydration,
    //    sequence gap on external vault_opened while vaultSnapshot !== null triggers resync,
    //    and reconcileCoreResync refreshes global:context-menus via transport.settingsGet().
    {
        const doc = createMockDocumentFromIndexHtml();
        const state = createInitialShellState(doc);
        state.activeVaultEpoch = 1;
        state.lastCoreEventSeq = 10;
        state.vaultSnapshot = /** @type {any} */ ({
            entities: [],
            files: [],
            folders: [],
            stats: null,
            vaultPath: "/tmp/vault-same",
        });
        const { emit, emitAsync } = createShellEventBus(state, () => {});
        let unloads = 0;
        let hydrations = 0;
        let contextMenusFetches = 0;
        let syncedCustomMenus = null;
        let resyncRuntimeCalls = 0;

        state.transport = /** @type {any} */ ({
            async getSettings() {
                return {
                    device: { global: { app: {}, global: {} }, plugins: {} },
                    effective: { global: { app: {}, global: {} }, plugins: {} },
                };
            },
            async settingsGet(request) {
                assert.deepEqual(request?.scope, { kind: "global", name: "context-menus" });
                assert.equal(request?.view, "device");
                contextMenusFetches += 1;
                return {
                    entries: { profiles: { global: { items: [] } }, version: 1 },
                    value: null,
                    view: "device",
                };
            },
            async getRuntimeStatus() {
                resyncRuntimeCalls += 1;
                return { eventSeq: 20, vaultEpoch: 3, vaultPath: "/tmp/vault-same", vaultState: "open" };
            },
            async getVaultSnapshot() {
                hydrations += 1;
                return { entities: [], files: [], folders: [], stats: null, vaultPath: "/tmp/vault-same" };
            },
            kind: "http",
        });

        const eventController = createShellEventController({
            emit,
            emitAsync,
            notify() {},
            pluginManager: {
                async reconcileUiPlugins() {},
                unloadExternalUiPlugins() {
                    unloads += 1;
                },
            },
            refreshWindowState: async () => state.windowState,
            setTheme() {},
            setWindowHeaderMode() {},
            settingsController: /** @type {any} */ ({
                async refreshFileHandlers() {},
                async refreshPluginsList() {
                    return [];
                },
                async refreshServerStatus() {},
                setCustomContextMenus(nextConfig) {
                    syncedCustomMenus = nextConfig;
                },
                setExternalPluginsPath() {},
                setPluginPolicy() {},
                setRestoreWorkspaceState() {},
            }),
            state,
            vaultController: /** @type {any} */ ({
                closeVaultManager() {},
                openVaultManager() {},
                async refreshVaults() {},
                setLanguage() {},
                setVaultPath() {},
            }),
        });

        // 2a. Contiguous higher-epoch external vault_opened for SAME path forces unload + full re-hydration.
        eventController.handleCoreEvent({
            event: { type: "vault_opened", vaultPath: "/tmp/vault-same" },
            seq: 11,
            source: "core",
            vaultEpoch: 2,
        });
        await flushMicrotasks(12);
        assert.equal(unloads, 1, "higher-epoch external vault_opened for same path must unload external plugins");
        assert.equal(hydrations, 1, "higher-epoch external vault_opened for same path must re-hydrate vault");

        // 2b. External vault_opened with a sequence gap while vaultSnapshot !== null must trigger resync
        //     and refresh global:context-menus via transport.settingsGet().
        eventController.handleCoreEvent({
            event: { type: "vault_opened", vaultPath: "/tmp/vault-same" },
            seq: 20,
            source: "core",
            vaultEpoch: 3,
        });
        await flushMicrotasks(12);
        assert.equal(resyncRuntimeCalls, 1, "sequence gap on external vault_opened with open vault must run resync");
        assert.equal(contextMenusFetches, 1, "reconcileCoreResync must refresh global:context-menus via transport.settingsGet()");
        assert.deepEqual(syncedCustomMenus, { profiles: { global: { items: [] } }, version: 1 });
        assert.deepEqual(state.customContextMenus, { profiles: { global: { items: [] } }, version: 1 });
    }

    // 3. vault_lifecycle.js:openVaultPath captures pre-guard sequence token before ensureAllWindowsCanClose().
    {
        const doc = createMockDocumentFromIndexHtml();
        const state = createInitialShellState(doc);
        state.vaultSnapshot = /** @type {any} */ ({
            entities: [],
            files: [],
            folders: [],
            stats: null,
            vaultPath: "/tmp/vault-initial",
        });
        const { emitAsync } = createShellEventBus(state, () => {});
        const openedPaths = [];
        const canCloseResolvers = [];

        state.transport = /** @type {any} */ ({
            async getConfig() {
                return { modules: { app: {}, global: {} } };
            },
            async getRuntimeStatus() {
                return { eventSeq: 1, vaultEpoch: 2, vaultPath: "/tmp/vault-second", vaultState: "open" };
            },
            kind: "http",
            async openVault(vaultPath) {
                openedPaths.push(vaultPath);
                return { entities: [], files: [], folders: [], stats: null, vaultPath };
            },
        });

        const lifecycle = createShellVaultLifecycle({
            emitAsync,
            getEventController: () => null,
            getPluginManager: () => /** @type {any} */ ({ async reconcileUiPlugins() {}, unloadExternalUiPlugins() {} }),
            getSessionStateController: () => null,
            getSettingsController: () => /** @type {any} */ ({
                async refreshFileHandlers() {},
                async refreshPluginsList() {
                    return [];
                },
                setExternalPluginsPath() {},
            }),
            getTilingStage: () => ({
                canCloseAllWindows() {
                    return new Promise((resolve) => {
                        canCloseResolvers.push(resolve);
                    });
                },
            }),
            getVaultController: () => /** @type {any} */ ({
                async refreshVaults() {},
                setVaultPath() {},
            }),
            notify() {},
            state,
        });

        const firstOpen = lifecycle.openVaultPath("/tmp/vault-first");
        const secondOpen = lifecycle.openVaultPath("/tmp/vault-second");
        assert.equal(canCloseResolvers.length, 2);

        // Second open finishes canClose first and opens /tmp/vault-second; first open then resolves true -> MUST abort!
        canCloseResolvers[1](true);
        const secondResult = await secondOpen;
        assert.equal(secondResult?.vaultPath, "/tmp/vault-second");

        canCloseResolvers[0](true);
        const firstResult = await firstOpen;
        assert.equal(firstResult, null, "superseded openVaultPath awaiting ensureAllWindowsCanClose must abort cleanly");
        assert.deepEqual(openedPaths, ["/tmp/vault-second"], "superseded openVaultPath must never call transport.openVault");
    }
});

test("Shell overlays wire dialog aria-labelledby, prompt validation a11y + input reset, and popover focus restore + scroll tracking / anchor disconnect", async (t) => {
    const doc = createMockDocument();
    const globalObject = createMockGlobalObject({ innerHeight: 800, innerWidth: 1200 });
    const overlays = createShellOverlayController({ documentObject: doc, globalObject });
    t.after(() => overlays.dispose());

    // 1. Confirm dialog wires aria-labelledby -> .shell-dialog-title.
    const confirmPromise = overlays.showConfirm({ body: "Delete item?", title: "Confirm deletion" });
    const confirmBackdrop = doc.querySelector('.shell-overlay-backdrop[role="dialog"]');
    assert.ok(confirmBackdrop !== null);
    const confirmTitle = confirmBackdrop.querySelector(".shell-dialog-title");
    assert.ok(confirmTitle !== null);
    assert.ok(confirmTitle.id.length > 0, "dialog title must have an ID");
    assert.equal(
        confirmBackdrop.getAttribute("aria-labelledby"),
        confirmTitle.id,
        "confirm dialog backdrop must set aria-labelledby pointing to .shell-dialog-title"
    );
    confirmBackdrop.querySelector('[data-shell-dialog-cancel="true"]').click();
    assert.equal(await confirmPromise, false);

    // 2. Prompt dialog wires aria-labelledby, sets .input-invalid + role="alert" + aria-describedby on error, and clears on input.
    const promptPromise = overlays.showPrompt({
        defaultValue: "",
        title: "Rename note",
        validate: (value) => (value.length < 3 ? "Must be at least 3 characters." : null),
    });
    const promptBackdrop = doc.querySelector('.shell-overlay-backdrop[role="dialog"]');
    assert.ok(promptBackdrop !== null);
    const promptTitle = promptBackdrop.querySelector(".shell-dialog-title");
    assert.equal(promptBackdrop.getAttribute("aria-labelledby"), promptTitle?.id);

    const promptInput = promptBackdrop.querySelector('[data-shell-prompt-input="true"]');
    const errorNode = promptBackdrop.querySelector(".shell-dialog-error");
    assert.ok(promptInput !== null && errorNode !== null);
    assert.equal(errorNode.getAttribute("role"), "alert", "prompt error node must expose role=alert");

    promptInput.value = "a";
    promptBackdrop.querySelector('[data-shell-dialog-confirm="true"]').click();
    assert.equal(errorNode.hidden, false);
    assert.equal(errorNode.textContent, "Must be at least 3 characters.");
    assert.equal(promptInput.classList.contains("input-invalid"), true, "invalid prompt must add .input-invalid");
    assert.equal(promptInput.getAttribute("aria-invalid"), "true");
    assert.equal(
        promptInput.getAttribute("aria-describedby"),
        errorNode.id,
        "invalid prompt input must reference error node via aria-describedby"
    );

    // Subsequent input clears validation error state cleanly.
    promptInput.value = "abc";
    promptInput.dispatchEvent({ type: "input" });
    assert.equal(errorNode.hidden, true, "input event must hide error node");
    assert.equal(promptInput.classList.contains("input-invalid"), false, "input event must clear .input-invalid");
    assert.equal(promptInput.getAttribute("aria-describedby"), null, "input event must remove aria-describedby");

    promptBackdrop.querySelector('[data-shell-dialog-confirm="true"]').click();
    assert.equal(await promptPromise, "abc");

    // 3. Popover saves/restores focus on close, ignores inner scroll, repositions on ancestor scroll, and dismisses on anchor disconnect.
    const scroller = doc.createElement("div");
    const anchor = doc.createElement("button");
    anchor.textContent = "Menu";
    let anchorTop = 100;
    anchor.getBoundingClientRect = () => ({
        bottom: anchorTop + 30,
        height: 30,
        left: 80,
        right: 160,
        top: anchorTop,
        width: 80,
    });
    scroller.appendChild(anchor);
    doc.body.appendChild(scroller);
    anchor.focus();
    assert.equal(doc.activeElement === anchor, true);

    /** @type {HTMLElement | null} */
    let popoverInnerButton = null;
    overlays.showPopover({
        anchor,
        ariaLabel: "Actions",
        mount(container) {
            popoverInnerButton = doc.createElement("button");
            popoverInnerButton.textContent = "Action";
            container.appendChild(popoverInnerButton);
            popoverInnerButton.focus();
        },
    });
    const popoverEl = doc.querySelector(".shell-popover");
    assert.ok(popoverEl !== null);
    assert.equal(popoverEl.style.top, "136px");
    assert.equal(doc.activeElement === popoverInnerButton, true);

    // Inner scroll inside popover must NOT move or close the popover.
    doc.dispatchEvent({ target: popoverInnerButton, type: "scroll" });
    assert.equal(overlays.isPopoverOpen(), true);

    // Ancestor scroll moves anchor down -> popover repositions to track anchor.
    anchorTop = 200;
    doc.dispatchEvent({ target: scroller, type: "scroll" });
    assert.equal(overlays.isPopoverOpen(), true);
    assert.equal(popoverEl.style.top, "236px", "capture-phase ancestor scroll must reposition popover");

    // Escape closes popover and restores focus cleanly to anchor.
    doc.dispatchEvent({ key: "Escape", type: "keydown" });
    assert.equal(overlays.isPopoverOpen(), false);
    assert.equal(doc.activeElement === anchor, true, "closing popover must restore previous focus");

    // Reopen and disconnect anchor -> capture-phase scroll dismisses popover cleanly.
    overlays.showPopover({ anchor, ariaLabel: "Actions", mount() {} });
    assert.equal(overlays.isPopoverOpen(), true);
    scroller.removeChild(anchor);
    doc.dispatchEvent({ target: scroller, type: "scroll" });
    assert.equal(overlays.isPopoverOpen(), false, "disconnected anchor must dismiss popover on scroll");
});
