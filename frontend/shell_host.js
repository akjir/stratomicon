// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Stratomicon 7-region App Shell and Plugin GUI Framework Host.
 *
 * Regions:
 * 1. status_bar  - Full-width bottom strip for shell notices and plugin status widgets.
 * 2. left_panel  - Collapsible left side panel (icon header + body + optional footer bar).
 * 3. right_panel - Collapsible right side panel symmetric to region 2 (integrates desktop window controls).
 * 4. ribbon      - Far-left vertical icon bar (left toggle top, plugin app entries middle, Vault & Settings bottom).
 * 5. viewport    - Central content surface completely replaceable by plugins.
 * 6. titlebar    - Unified Obsidian-aligned top band (OS drag, window controls, panel toggles, opt-in tabs).
 */

import { createContextMenu } from "./context_menu.js";
import { createPanelResizeController } from "./panel_resize.js";
import { createShellSettingsController } from "./settings_view.js";
import {
    bindShellChromeListeners,
    createExternalFileDropHandler,
    createWindowChromeController,
    isCompactMobileViewport,
    logShellListenerError,
} from "./shell_chrome_bindings.js";
import { writeClipboardTextWithFallback } from "./shell_clipboard.js";
import {
    advanceVaultTransitionGeneration,
    createInitialShellState,
    defaultDynamicImport,
    deriveExternalPluginsPath,
    formatShellError,
    queryShellElements,
} from "./shell_dom.js";
import { createShellEventController } from "./shell_events.js";
import { createShellOverlayController } from "./shell_overlays.js";
import { createShellPluginManager } from "./shell_plugins.js";
import { createShellSessionStateController } from "./shell_session_state.js";
import { createShellSurfaceController } from "./shell_surfaces.js";
import { createShellTabsController } from "./shell_tabs.js";
import { createShellVaultLifecycle, resolveStartupVaultTarget } from "./shell_vault_lifecycle.js";
import { createShellViewportController } from "./shell_viewport.js";
import { createVaultViewController } from "./vault_view.js";

const DEFAULT_IDLE_MEMORY_TRIM_DELAY_MS = 30_000;

/**
 * Creates the minimal App Shell skeleton and Plugin GUI Framework runtime.
 * @param {{ autoSaveDebounceMs?: number, documentObject: Document, fetchPluginAssetText?: MountSandboxedPluginIframeOptions["fetchAssetText"], globalObject: StratomiconGlobalObject, idleMemoryTrimDelayMs?: number, importPluginModule?: (url: string) => Promise<unknown>, onSandboxIframeMounted?: MountSandboxedPluginIframeOptions["onIframeMounted"], sessionStateDebounceMs?: number }} options Shell host options.
 * @returns {ShellHost}
 */
export function createShellHost(options) {
    const documentObject = options.documentObject;
    const globalObject = options.globalObject ?? globalThis;
    const importPluginModule = options.importPluginModule ?? defaultDynamicImport;
    const elements = queryShellElements(documentObject);
    const disposers = [];

    const addListener = (target, eventName, handler, useCapture = false) => {
        if (target === null || target === undefined || typeof target.addEventListener !== "function") {
            return;
        }
        target.addEventListener(eventName, handler, useCapture);
        disposers.push(() => target.removeEventListener(eventName, handler, useCapture));
    };

    const contextMenu = createContextMenu({ documentObject, globalObject });
    const overlayController = createShellOverlayController({ documentObject, globalObject });
    const state = createInitialShellState(documentObject);
    const { emit, emitAsync, on } = createShellEventBus(state);

    const copyText = (text) => {
        if (state.disposed) {
            return Promise.resolve(false);
        }
        return writeClipboardTextWithFallback(text, {
            documentObject,
            globalObject,
            isDisposed: () => state.disposed,
            transport: state.transport,
        });
    };

    let sessionStateController = null;
    let viewportController = null;
    let settingsController = null;
    let vaultController = null;
    let pluginManager = null;
    let eventController = null;

    const surfaces = createShellSurfaceController({
        documentObject,
        elements,
        emit,
        getPanelResizeController: () => panelResizeController,
        getSessionStateController: () => sessionStateController,
        getSettingsController: () => settingsController,
        getViewportController: () => viewportController,
        globalObject,
        overlayController,
        state,
    });

    const panelResizeController = createPanelResizeController({
        documentObject,
        elements,
        globalObject,
        isPanelOpen: (side) => surfaces.isPanelVisible(side),
        onWidthCommit: () => {
            if (!isCompactMobileViewport(globalObject, state.windowState)) {
                sessionStateController?.markShellDirty();
            }
        },
    });

    const windowChrome = createWindowChromeController({
        documentObject,
        elements,
        getSettingsController: () => settingsController,
        getVaultController: () => vaultController,
        setStatus: surfaces.setStatus,
        state,
    });

    const tabsController = createShellTabsController({
        addListener,
        documentObject,
        elements,
        findViewport: surfaces.findViewport,
        focusViewportPane: (paneId) => viewportController?.setFocusedViewportPane(paneId) ?? false,
        globalObject,
        state,
    });

    viewportController = createShellViewportController({
        documentObject,
        elements,
        emit,
        findViewport: surfaces.findViewport,
        globalObject,
        renderRibbonActions: surfaces.renderRibbonActions,
        renderTabsBar: tabsController.renderTabsBar,
        renderTitlebarSlot: surfaces.renderTitlebarSlot,
        state,
        syncActivePluginSurfaces: surfaces.syncActivePluginSurfaces,
    });

    const vaultLifecycle = createShellVaultLifecycle({
        emitAsync,
        flushPendingPanelConfigWrites: surfaces.flushPendingPanelConfigWrites,
        getEventController: () => eventController,
        getPluginManager: () => pluginManager,
        getSessionStateController: () => sessionStateController,
        getSettingsController: () => settingsController,
        getVaultController: () => vaultController,
        setStatus: surfaces.setStatus,
        state,
    });

    settingsController = createShellSettingsController({
        addListener,
        documentObject,
        elements,
        isOverlayModalOpen: () => overlayController.isModalOpen(),
        onConfirmAction: (spec) => overlayController.showConfirm(spec),
        onFileHandlersChanged: (handlers) => emit("file-handlers:changed", { handlers }),
        onNotify: (message, tone) => surfaces.setStatus(message, tone),
        onPluginsChanged: async (updatedPlugins) => {
            const plugins = Array.isArray(updatedPlugins)
                ? updatedPlugins
                : await settingsController.refreshPluginsList();
            await pluginManager.reconcileUiPlugins(plugins);
            await settingsController.refreshFileHandlers();
            emit("plugins:changed", { plugins });
        },
        onResetWorkspaceState: vaultLifecycle.handleResetWorkspaceState,
        onRestoreWorkspaceStateChange: vaultLifecycle.handleRestoreWorkspaceStateChange,
        onThemeChange: (nextTheme) => {
            surfaces.setTheme(nextTheme);
            if (typeof state.transport?.setConfigOption === "function") {
                void state.transport
                    .setConfigOption({ kind: "module", name: "global" }, "theme", nextTheme)
                    .catch(() => {});
            }
        },
        onWindowFrameChange: windowChrome.handleWindowFrameChange,
    });

    sessionStateController = createShellSessionStateController({
        activateDefaultViewport: viewportController.activateDefaultViewport,
        activateViewport: viewportController.activateViewport,
        debounceMs: options.sessionStateDebounceMs,
        emit,
        findViewport: surfaces.findViewport,
        isCompactViewport: () => isCompactMobileViewport(globalObject, state.windowState),
        panelResizeController,
        settingsController,
        state,
        syncActivePluginSurfaces: surfaces.syncActivePluginSurfaces,
    });

    disposers.push(
        on("viewport:changed", () => {
            sessionStateController.markShellDirty();
        })
    );

    vaultController = createVaultViewController({
        addListener,
        contextMenu,
        documentObject,
        elements,
        globalObject,
        onBeforeVaultChange: vaultLifecycle.flushSessionStateBeforeVaultChange,
        onCopyText: copyText,
        onLanguageChange: (languageCode) => {
            if (typeof state.transport?.setConfigOption === "function") {
                void state.transport
                    .setConfigOption({ kind: "module", name: "global" }, "language", languageCode)
                    .catch(() => {});
            }
            surfaces.setStatus("Language selection saved (placeholder).", "info");
        },
        onNotify: (message, tone) => surfaces.setStatus(message, tone),
        onOpenVault: vaultLifecycle.openVaultPath,
        onVaultActivated: vaultLifecycle.activateVaultSnapshot,
    });

    const externalFileDrop = createExternalFileDropHandler({
        elements,
        emit,
        findViewport: surfaces.findViewport,
        isModalOpen: surfaces.isModalOpen,
        state,
    });

    pluginManager = createShellPluginManager(
        buildPluginManagerContext({
            autoSaveDebounceMs: options.autoSaveDebounceMs,
            contextMenu,
            copyText,
            documentObject,
            elements,
            emit,
            fetchPluginAssetText: options.fetchPluginAssetText,
            globalObject,
            importPluginModule,
            on,
            onSandboxIframeMounted: options.onSandboxIframeMounted,
            overlayController,
            sessionStateController,
            settingsController,
            state,
            surfaces,
            tabsController,
            vaultController,
            vaultLifecycle,
            viewportController,
        })
    );

    eventController = createShellEventController({
        emit,
        emitAsync,
        hasPendingPanelConfigWrite: surfaces.hasPendingPanelConfigWrite,
        isCompactViewport: () => isCompactMobileViewport(globalObject, state.windowState),
        pluginManager,
        refreshWindowState: windowChrome.refreshWindowState,
        sessionStateController,
        setPanelOpen: surfaces.setPanelOpen,
        setStatus: surfaces.setStatus,
        setTheme: surfaces.setTheme,
        settingsController,
        state,
        vaultController,
    });

    bindLifecycleUnloadListeners({
        addListener,
        disposers,
        documentObject,
        globalObject,
        idleMemoryTrimDelayMs: options.idleMemoryTrimDelayMs,
        pluginManager,
        sessionStateController,
        state,
    });

    bindShellChromeListeners({
        addListener,
        elements,
        globalObject,
        isPanelAvailable: surfaces.isPanelAvailable,
        onRequestCloseWindow: vaultLifecycle.flushAndCloseWindow,
        setFocusedViewportPane: viewportController.setFocusedViewportPane,
        setPanelOpen: surfaces.setPanelOpen,
        state,
        syncWindowChrome: windowChrome.syncWindowChrome,
    });

    windowChrome.syncWindowChrome();
    viewportController.mountEmptySkeletonViewport();
    surfaces.syncActivePluginSurfaces();

    const hostDeps = {
        contextMenu,
        disposers,
        elements,
        eventController,
        externalFileDrop,
        globalObject,
        overlayController,
        panelResizeController,
        pluginManager,
        sessionStateController,
        setPanelOpen: surfaces.setPanelOpen,
        setStatus: surfaces.setStatus,
        settingsController,
        state,
        tabsController,
        vaultController,
        vaultLifecycle,
        viewportController,
        windowChrome,
    };

    return {
        bootstrap: (transport) => bootstrapShellHost(hostDeps, transport),
        dispose: () => disposeShellHost(hostDeps),
        elements,
        setBackendUnavailable(error) {
            if (elements.transportBadge) {
                elements.transportBadge.textContent = "Backend unavailable";
            }
            surfaces.setStatus(formatShellError(error), "error");
        },
    };
}

/**
 * Registers visibility-idle memory trimming and pagehide/beforeunload session flush listeners.
 * @param {{ addListener: (target: any, eventName: string, handler: Function, useCapture?: boolean) => void, disposers: Array<() => void>, documentObject: Document, globalObject: StratomiconGlobalObject, idleMemoryTrimDelayMs?: number, pluginManager: ShellPluginManager, sessionStateController: { flush: (options?: { immediate?: boolean, keepalive?: boolean }) => Promise<boolean> }, state: ShellHostState }} context Lifecycle listener context.
 */
function bindLifecycleUnloadListeners(context) {
    const {
        addListener,
        disposers,
        documentObject,
        globalObject,
        idleMemoryTrimDelayMs,
        pluginManager,
        sessionStateController,
        state,
    } = context;
    const delayMs =
        Number.isFinite(idleMemoryTrimDelayMs) && idleMemoryTrimDelayMs >= 0
            ? idleMemoryTrimDelayMs
            : DEFAULT_IDLE_MEMORY_TRIM_DELAY_MS;
    let idleMemoryTrimTimer = null;

    const clearIdleMemoryTrimTimer = () => {
        if (idleMemoryTrimTimer !== null) {
            clearTimeout(idleMemoryTrimTimer);
            idleMemoryTrimTimer = null;
        }
    };

    const scheduleIdleMemoryTrim = () => {
        clearIdleMemoryTrimTimer();
        if (documentObject.visibilityState !== "hidden") {
            return;
        }
        idleMemoryTrimTimer = setTimeout(() => {
            idleMemoryTrimTimer = null;
            if (documentObject.visibilityState === "hidden") {
                pluginManager.trimLazyPluginRuntimes();
                if (typeof state.transport?.trimMemory === "function") {
                    void state.transport.trimMemory().catch(() => {});
                }
            }
        }, delayMs);
    };

    addListener(documentObject, "visibilitychange", () => {
        if (documentObject.visibilityState === "hidden") {
            void sessionStateController.flush({ immediate: true });
            scheduleIdleMemoryTrim();
        } else {
            clearIdleMemoryTrimTimer();
        }
    });
    addListener(globalObject, "pagehide", () => {
        void sessionStateController.flush({ immediate: true, keepalive: true });
    });
    addListener(globalObject, "beforeunload", () => {
        void sessionStateController.flush({ immediate: true, keepalive: true });
    });
    disposers.push(clearIdleMemoryTrimTimer);
}

/**
 * Connects the active transport, hydrates startup config/plugins/vault, and subscribes to live
 * core, drag-drop, and window-close event streams.
 * @param {Record<string, any>} hostDeps Shell host controller references.
 * @param {StratomiconTransport} transport Active backend transport adapter.
 * @returns {Promise<void>}
 */
async function bootstrapShellHost(hostDeps, transport) {
    const {
        elements,
        eventController,
        globalObject,
        pluginManager,
        setPanelOpen,
        setStatus,
        settingsController,
        state,
        vaultController,
        vaultLifecycle,
        windowChrome,
    } = hostDeps;

    state.transport = transport;
    settingsController.setTransport(transport);
    vaultController.setTransport(transport);

    const runtime = await transport.getRuntimeStatus();
    if (state.disposed) {
        return;
    }
    state.lastCoreEventSeq = Number.isFinite(runtime.eventSeq) ? runtime.eventSeq : 0;
    state.activeVaultEpoch = Number.isFinite(runtime.vaultEpoch) ? runtime.vaultEpoch : 0;
    vaultController.setCoreVersion(runtime.coreVersion);
    settingsController.setExternalPluginsPath(
        runtime.externalPluginsPath ??
            (runtime.vaultState === "open" ? deriveExternalPluginsPath(runtime.vaultPath) : null)
    );
    if (elements.transportBadge) {
        elements.transportBadge.textContent =
            transport.kind === "tauri"
                ? `Tauri IPC · v${runtime.coreVersion}`
                : `HTTP · v${runtime.coreVersion}`;
    }

    await windowChrome.refreshWindowState();
    await windowChrome.refreshPlatformCapabilities();
    if (state.disposed) {
        return;
    }

    if (typeof transport.getConfig === "function") {
        try {
            const config = await transport.getConfig();
            if (state.disposed) {
                return;
            }
            eventController.applyConfigSnapshotToShell(config);
        } catch {
            // Preserve default shell preferences when config endpoint is unavailable.
        }
    }

    if (isCompactMobileViewport(globalObject, state.windowState)) {
        setPanelOpen("left", false, { persist: false });
        setPanelOpen("right", false, { persist: false });
    }
    const plugins = await settingsController.refreshPluginsList();
    if (state.disposed) {
        return;
    }
    await pluginManager.loadUiPlugins(plugins);
    if (state.disposed) {
        return;
    }
    const startupTarget = await resolveStartupVaultTarget(runtime, vaultController);
    if (state.disposed) {
        return;
    }
    let openedVault = null;
    if (startupTarget !== null) {
        openedVault = await vaultLifecycle.openVaultPath(startupTarget.path, {
            mustExist: startupTarget.mustExist,
            seedIfEmpty: startupTarget.seedIfEmpty,
        });
    }
    if (state.disposed) {
        return;
    }
    if (openedVault === null) {
        vaultController.setVaultPath(null);
        settingsController.setRestoreWorkspaceState?.(state.restoreWorkspaceState, false);
        vaultController.openVaultManager();
        if (startupTarget === null) {
            setStatus("No vault selected. Create a new vault or open an existing folder.", "info");
        }
    }
    await settingsController.refreshServerStatus();
    if (state.disposed) {
        return;
    }
    subscribeTransportStreams(hostDeps, transport);
}

/**
 * Assembles the dependency context passed into `createShellPluginManager`.
 * @param {Record<string, any>} deps Wired shell host controllers.
 * @returns {ShellPluginManagerContext}
 */
function buildPluginManagerContext(deps) {
    const { surfaces, tabsController, vaultLifecycle, viewportController } = deps;
    return {
        activateDefaultViewport: viewportController.activateDefaultViewport,
        activatePanelView: surfaces.activatePanelView,
        activateViewport: viewportController.activateViewport,
        autoSaveDebounceMs: deps.autoSaveDebounceMs,
        contextMenu: deps.contextMenu,
        copyText: deps.copyText,
        disposeViewportPanes: viewportController.disposeViewportPanes,
        documentObject: deps.documentObject,
        elements: deps.elements,
        emit: deps.emit,
        ensureActiveViewport: viewportController.ensureActiveViewport,
        fetchPluginAssetText: deps.fetchPluginAssetText,
        getActivePluginId: surfaces.getActivePluginId,
        getViewportSplitRatio: viewportController.getSplitRatio,
        globalObject: deps.globalObject,
        importPluginModule: deps.importPluginModule,
        isModalOpen: surfaces.isModalOpen,
        isPanelAvailable: surfaces.isPanelAvailable,
        on: deps.on,
        onSandboxIframeMounted: deps.onSandboxIframeMounted,
        openVaultPath: vaultLifecycle.openVaultPath,
        overlayController: deps.overlayController,
        renderRibbonActions: surfaces.renderRibbonActions,
        renderSidePanel: surfaces.renderSidePanel,
        renderSidePanelFooter: surfaces.renderSidePanelFooter,
        renderStatusItems: surfaces.renderStatusItems,
        renderTabsBar: tabsController.renderTabsBar,
        renderTitlebarSlot: surfaces.renderTitlebarSlot,
        sessionStateController: deps.sessionStateController,
        setFocusedViewportPane: viewportController.setFocusedViewportPane,
        setPanelOpen: surfaces.setPanelOpen,
        setStatus: surfaces.setStatus,
        setTheme: surfaces.setTheme,
        setViewportSplit: viewportController.setViewportSplit,
        settingsController: deps.settingsController,
        state: deps.state,
        syncActivePluginSurfaces: surfaces.syncActivePluginSurfaces,
        syncPanelLayout: surfaces.syncPanelLayout,
        toggleTheme: surfaces.toggleTheme,
        triggerRebuildIndex: vaultLifecycle.triggerRebuildIndex,
        vaultController: deps.vaultController,
    };
}

/**
 * Creates the isolated sync/async shell event bus where throwing or rejecting plugin listeners are
 * logged defensively and never block sibling listeners or wedge lifecycle awaits.
 * @param {ShellHostState} state Shared shell host state.
 * @returns {{ emit: (eventName: string, payload?: unknown) => void, emitAsync: (eventName: string, payload?: unknown) => Promise<void>, on: (eventName: string, handler: Function) => () => void }}
 */
function createShellEventBus(state) {
    const emit = (eventName, payload) => {
        const listeners = state.eventListeners.get(eventName);
        if (!listeners || listeners.size === 0) {
            return;
        }
        for (const handler of [...listeners]) {
            try {
                handler(payload);
            } catch (error) {
                logShellListenerError(state, eventName, error);
            }
        }
    };

    const emitAsync = async (eventName, payload) => {
        const listeners = state.eventListeners.get(eventName);
        if (!listeners || listeners.size === 0) {
            return;
        }
        const pending = [];
        for (const handler of [...listeners]) {
            pending.push(Promise.resolve().then(() => handler(payload)));
        }
        const outcomes = await Promise.allSettled(pending);
        for (const outcome of outcomes) {
            if (outcome.status === "rejected") {
                logShellListenerError(state, eventName, outcome.reason);
            }
        }
    };

    const on = (eventName, handler) => {
        if (typeof handler !== "function") {
            return () => {};
        }
        if (!state.eventListeners.has(eventName)) {
            state.eventListeners.set(eventName, new Set());
        }
        const bucket = state.eventListeners.get(eventName);
        bucket.add(handler);
        return () => bucket.delete(handler);
    };

    return { emit, emitAsync, on };
}

/**
 * Tears down all controllers, subscriptions, listeners, and plugin runtimes owned by the shell.
 * @param {Record<string, any>} hostDeps Shell host controller references.
 */
function disposeShellHost(hostDeps) {
    const {
        contextMenu,
        disposers,
        externalFileDrop,
        overlayController,
        panelResizeController,
        pluginManager,
        sessionStateController,
        settingsController,
        state,
        tabsController,
        vaultController,
        viewportController,
    } = hostDeps;

    if (state.disposed) {
        return;
    }
    state.disposed = true;
    advanceVaultTransitionGeneration(state);
    state.pluginSessionGeneration = (state.pluginSessionGeneration ?? 0) + 1;
    state.externalPluginSessionGeneration = (state.externalPluginSessionGeneration ?? 0) + 1;

    if (typeof state.coreEventUnsubscribe === "function") {
        state.coreEventUnsubscribe();
        state.coreEventUnsubscribe = null;
    }
    if (typeof state.externalFileDropUnsubscribe === "function") {
        state.externalFileDropUnsubscribe();
        state.externalFileDropUnsubscribe = null;
    }
    if (typeof state.windowCloseRequestedUnsubscribe === "function") {
        state.windowCloseRequestedUnsubscribe();
        state.windowCloseRequestedUnsubscribe = null;
    }
    if (typeof state.windowStateChangedUnsubscribe === "function") {
        state.windowStateChangedUnsubscribe();
        state.windowStateChangedUnsubscribe = null;
    }
    externalFileDrop.clearHighlight();
    sessionStateController.dispose();
    tabsController.dispose();
    vaultController.dispose();
    /** @type {{ dispose?: () => void }} */ (settingsController).dispose?.();
    settingsController.setTransport(null);
    panelResizeController.dispose();
    viewportController.dispose();
    pluginManager.unloadAllPlugins();
    overlayController.dispose();
    contextMenu.dispose();
    state.transport = null;
    state.eventListeners.clear();
    for (const disposeListener of disposers) {
        disposeListener();
    }
    disposers.length = 0;
}

/**
 * Subscribes live backend event, external OS file drop, and desktop window-close streams.
 * @param {Record<string, any>} hostDeps Shell host controller references.
 * @param {StratomiconTransport} transport Active backend transport adapter.
 */
function subscribeTransportStreams(hostDeps, transport) {
    const { eventController, externalFileDrop, state, vaultLifecycle, windowChrome } = hostDeps;
    if (typeof transport.subscribeEvents === "function") {
        if (typeof state.coreEventUnsubscribe === "function") {
            state.coreEventUnsubscribe();
        }
        state.coreEventUnsubscribe = transport.subscribeEvents(
            (envelope) => eventController.handleCoreEvent(envelope),
            { since: state.lastCoreEventSeq }
        );
    }
    if (typeof transport.subscribeExternalFileDrop === "function") {
        if (typeof state.externalFileDropUnsubscribe === "function") {
            state.externalFileDropUnsubscribe();
        }
        state.externalFileDropUnsubscribe = transport.subscribeExternalFileDrop((dropEvent) =>
            externalFileDrop.handleEvent(dropEvent)
        );
    }
    if (typeof transport.subscribeWindowCloseRequested === "function") {
        if (typeof state.windowCloseRequestedUnsubscribe === "function") {
            state.windowCloseRequestedUnsubscribe();
        }
        state.windowCloseRequestedUnsubscribe = transport.subscribeWindowCloseRequested(() => {
            void vaultLifecycle.flushAndCloseWindow();
        });
    }
    if (typeof transport.subscribeWindowStateChanged === "function") {
        if (typeof state.windowStateChangedUnsubscribe === "function") {
            state.windowStateChangedUnsubscribe();
        }
        state.windowStateChangedUnsubscribe = transport.subscribeWindowStateChanged(
            (nextWindowState) => {
                if (state.disposed || !nextWindowState) {
                    return;
                }
                state.windowState = nextWindowState;
                windowChrome.syncWindowChrome();
            }
        );
    }
    if (typeof transport.logEvent === "function") {
        void transport
            .logEvent("info", "ui", "shell.bootstrap", { transport: transport.kind }, null)
            .catch(() => {});
    }
}
