// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Stratomicon 6-region App Shell and Plugin GUI Framework Host.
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
import { writeClipboardTextWithFallback } from "./shell_clipboard.js";
import {
    createDefaultWindowState,
    createInitialShellState,
    defaultDynamicImport,
    deriveExternalPluginsPath,
    formatShellError,
    isInteractiveTitlebarTarget,
    isTabCloseTarget,
    queryShellElements,
    renderRibbonActionGroup,
    renderSidePanelElements,
    renderSlotContainers,
    renderStatusBarItems,
    sortByOrderThenId,
    syncPanelLayoutElements,
    syncWindowChromeElements,
} from "./shell_dom.js";
import { createShellEventController } from "./shell_events.js";
import { createShellOverlayController } from "./shell_overlays.js";
import { createShellPluginManager } from "./shell_plugins.js";
import { createShellSessionStateController } from "./shell_session_state.js";
import { createShellTabsController } from "./shell_tabs.js";
import { createShellViewportController } from "./shell_viewport.js";
import { createVaultViewController } from "./vault_view.js";

const COMPACT_MOBILE_BREAKPOINT_PX = 900;
const DEFAULT_IDLE_MEMORY_TRIM_DELAY_MS = 30_000;
const WINDOW_CLOSE_FLUSH_TIMEOUT_MS = 250;

/**
 * Creates the minimal 6-region App Shell skeleton and Plugin GUI Framework runtime.
 * @param {{ autoSaveDebounceMs?: number, documentObject: Document, globalObject: StratomiconGlobalObject, idleMemoryTrimDelayMs?: number, importPluginModule?: (url: string) => Promise<unknown>, sessionStateDebounceMs?: number }} options Shell host options.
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
    let disposed = false;

    const copyText = (text) => {
        if (disposed) {
            return Promise.resolve(false);
        }
        return writeClipboardTextWithFallback(text, {
            documentObject,
            globalObject,
            isDisposed: () => disposed,
            transport: state.transport,
        });
    };

    const emit = (eventName, payload) => {
        const listeners = state.eventListeners.get(eventName);
        if (!listeners || listeners.size === 0) {
            return;
        }
        for (const handler of [...listeners]) {
            handler(payload);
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
        await Promise.all(pending);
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

    const setStatus = (message, tone = "info", undoHandler = null) => {
        if (disposed) {
            return;
        }
        if (elements.statusMessage) {
            elements.statusMessage.textContent = String(message ?? "");
        }
        if (elements.statusBar) {
            elements.statusBar.dataset.tone = tone;
        }
        state.undoHandler = typeof undoHandler === "function" ? undoHandler : null;
        if (elements.undoActionButton) {
            elements.undoActionButton.hidden = state.undoHandler === null;
        }
    };

    const setTheme = (nextTheme) => {
        const resolved = nextTheme === "light" ? "light" : "dark";
        state.theme = resolved;
        if (documentObject.documentElement) {
            documentObject.documentElement.dataset.theme = resolved;
        }
        settingsController.setTheme(resolved);
        emit("theme:changed", { theme: resolved });
    };

    const toggleTheme = () => setTheme(state.theme === "dark" ? "light" : "dark");

    const findViewport = (viewportId) =>
        state.viewports.find((entry) => entry.id === viewportId) ?? null;

    const getActivePluginId = () => findViewport(state.activeViewportId)?.pluginId ?? null;

    /**
     * Filters and deterministically sorts registered entries belonging to the active viewport plugin.
     * @template {{ id: string, order: number, pluginId: string }} T
     * @param {Array<T>} entries Registered plugin entries.
     * @returns {Array<T>}
     */
    const getActivePluginEntries = (entries) => {
        const activePluginId = getActivePluginId();
        if (activePluginId === null) {
            return [];
        }
        return sortByOrderThenId(entries.filter((entry) => entry.pluginId === activePluginId));
    };

    const getActivePanelViews = (side) =>
        getActivePluginEntries(side === "left" ? state.leftViews : state.rightViews);

    const getActivePanelFooters = (side) =>
        getActivePluginEntries(side === "left" ? state.leftFooterItems : state.rightFooterItems);

    const isPanelAvailable = (side) =>
        getActivePanelViews(side).length > 0 || getActivePanelFooters(side).length > 0;

    const isPanelVisible = (side) =>
        (side === "left" ? state.leftPanelOpen : state.rightPanelOpen) && isPanelAvailable(side);

    let sessionStateController = null;

    const panelResizeController = createPanelResizeController({
        documentObject,
        elements,
        globalObject,
        isPanelOpen: (side) => isPanelVisible(side),
        onWidthCommit: () => {
            if (!isCompactMobileViewport(globalObject, state.windowState)) {
                sessionStateController?.markShellDirty();
            }
        },
    });

    const syncPanelLayout = () => {
        const leftAvailable = isPanelAvailable("left");
        const rightAvailable = isPanelAvailable("right");
        const leftVisible = leftAvailable && state.leftPanelOpen;
        const rightVisible = rightAvailable && state.rightPanelOpen;

        if (!leftVisible) {
            panelResizeController.cancel("left");
        }
        if (!rightVisible) {
            panelResizeController.cancel("right");
        }
        syncPanelLayoutElements(elements, {
            leftAvailable,
            leftVisible,
            rightAvailable,
            rightVisible,
        });
        panelResizeController.clampToContainer();
        viewportController?.clampSplitToContainer();
    };

    const setPanelOpen = (side, isOpen, panelOptions = {}) => {
        const normalized = Boolean(isOpen);
        const shouldPersist = panelOptions.persist !== false;
        let previous = false;
        let configurationKey = null;

        if (side === "left") {
            previous = state.leftPanelOpen;
            state.leftPanelOpen = normalized;
            configurationKey = "left_panel_open";
        } else if (side === "right") {
            previous = state.rightPanelOpen;
            state.rightPanelOpen = normalized;
            configurationKey = "right_panel_open";
        } else {
            return;
        }

        if (normalized && isCompactMobileViewport(globalObject, state.windowState)) {
            if (side === "left" && state.rightPanelOpen) {
                state.rightPanelOpen = false;
                panelResizeController.cancel("right");
                emit("panel:toggled", { open: false, side: "right" });
            } else if (side === "right" && state.leftPanelOpen) {
                state.leftPanelOpen = false;
                panelResizeController.cancel("left");
                emit("panel:toggled", { open: false, side: "left" });
            }
        }

        if (!normalized) {
            panelResizeController.cancel(side);
        }
        syncPanelLayout();
        if (previous !== normalized) {
            emit("panel:toggled", { open: normalized, side });
            if (shouldPersist && typeof state.transport?.setConfigOption === "function") {
                void state.transport
                    .setConfigOption({ kind: "module", name: "app" }, configurationKey, normalized)
                    .catch(() => {});
            }
        }
    };

    const syncFolderPickerCapability = () => {
        const folderPickerSupported =
            state.platformCapabilities !== null
                ? Boolean(state.platformCapabilities.folderPickerSupported)
                : Boolean(state.windowState.available);
        vaultController.setFolderPickerAvailable(folderPickerSupported);
    };

    const syncWindowChrome = () => {
        syncWindowChromeElements(documentObject, elements, state.windowState);
        settingsController.setWindowState(state.windowState);
        syncFolderPickerCapability();
    };

    const refreshPlatformCapabilities = async () => {
        if (typeof state.transport?.getPlatformCapabilities !== "function") {
            state.platformCapabilities = null;
            syncFolderPickerCapability();
            return null;
        }
        try {
            state.platformCapabilities = await state.transport.getPlatformCapabilities();
        } catch {
            state.platformCapabilities = null;
        }
        syncFolderPickerCapability();
        return state.platformCapabilities;
    };

    const refreshWindowState = async () => {
        if (typeof state.transport?.getWindowState !== "function") {
            state.windowState = createDefaultWindowState();
            syncWindowChrome();
            return state.windowState;
        }
        try {
            state.windowState = await state.transport.getWindowState();
        } catch {
            state.windowState = createDefaultWindowState();
        }
        syncWindowChrome();
        return state.windowState;
    };

    const handleWindowFrameChange = async (frameMode) => {
        const normalized = frameMode === "native" ? "native" : "custom";
        if (typeof state.transport?.setConfigOption !== "function") {
            return;
        }
        try {
            await state.transport.setConfigOption(
                { kind: "module", name: "app" },
                "window_frame",
                normalized
            );
            await refreshWindowState();
            setStatus(
                normalized === "native"
                    ? "Switched to native OS window frame in config.nom."
                    : "Switched to custom titlebar frame in config.nom.",
                "success"
            );
        } catch (error) {
            setStatus(formatShellError(error), "error");
        }
    };

    let viewportController = null;

    const tabsController = createShellTabsController({
        addListener,
        documentObject,
        elements,
        findViewport,
        focusViewportPane: (paneId) => viewportController?.setFocusedViewportPane(paneId) ?? false,
        globalObject,
        state,
    });

    const renderRibbonActions = () => {
        if (elements.ribbonActions) {
            renderRibbonActionGroup(
                documentObject,
                elements.ribbonActions,
                state.ribbonActions,
                renderRibbonActions
            );
        }
        if (elements.ribbonBottomActions) {
            renderRibbonActionGroup(
                documentObject,
                elements.ribbonBottomActions,
                state.ribbonBottomActions,
                renderRibbonActions
            );
            elements.ribbonBottomActions.hidden = state.ribbonBottomActions.length === 0;
        }
    };

    const renderSidePanel = (side) => {
        const isLeft = side === "left";
        const activePluginId = getActivePluginId();
        const views = getActivePanelViews(side);
        const tabsContainer = isLeft ? elements.leftPanelTabs : elements.rightPanelTabs;
        const bodyContainer = isLeft ? elements.leftPanelBody : elements.rightPanelBody;
        const activeViewsMap = isLeft
            ? state.activeLeftViewsByPlugin
            : state.activeRightViewsByPlugin;

        if (activePluginId === null || views.length === 0) {
            tabsContainer?.replaceChildren();
            bodyContainer?.replaceChildren();
            return;
        }

        let activeId = activeViewsMap.get(activePluginId) ?? null;
        if (!views.some((entry) => entry.id === activeId)) {
            const preferred = views.find((entry) => entry.default) ?? views[0] ?? null;
            activeId = preferred ? preferred.id : null;
            if (activeId !== null) {
                activeViewsMap.set(activePluginId, activeId);
            }
        }
        renderSidePanelElements(
            documentObject,
            tabsContainer,
            bodyContainer,
            side,
            views,
            activeId,
            activatePanelView
        );
    };

    const renderSidePanelFooter = (side) => {
        const items = getActivePanelFooters(side);
        const footerContainer =
            side === "left" ? elements.leftPanelFooter : elements.rightPanelFooter;
        if (!footerContainer) {
            return;
        }
        if (items.length === 0) {
            footerContainer.hidden = true;
            footerContainer.replaceChildren();
            return;
        }
        renderSlotContainers(documentObject, footerContainer, items);
        footerContainer.hidden = false;
    };

    const renderStatusItems = () => {
        renderStatusBarItems(documentObject, elements, state.statusItems);
    };

    const renderTitlebarSlot = () => {
        const activeItems = getActivePluginEntries(state.titlebarItems);
        if (elements.titlebarPluginSlot) {
            renderSlotContainers(
                documentObject,
                elements.titlebarPluginSlot,
                activeItems.filter((item) => item.pane !== "right")
            );
        }
        if (elements.titlebarPluginSlotRight) {
            renderSlotContainers(
                documentObject,
                elements.titlebarPluginSlotRight,
                state.viewportSplit ? activeItems.filter((item) => item.pane === "right") : []
            );
        }
    };

    const syncActivePluginSurfaces = () => {
        renderSidePanel("left");
        renderSidePanel("right");
        renderSidePanelFooter("left");
        renderSidePanelFooter("right");
        renderTitlebarSlot();
        syncPanelLayout();
    };

    viewportController = createShellViewportController({
        documentObject,
        elements,
        emit,
        findViewport,
        globalObject,
        renderRibbonActions,
        renderTabsBar: tabsController.renderTabsBar,
        renderTitlebarSlot,
        state,
        syncActivePluginSurfaces,
    });

    const activatePanelView = (side, viewId) => {
        const activePluginId = getActivePluginId();
        if (activePluginId === null) {
            return false;
        }
        const target = getActivePanelViews(side).find((entry) => entry.id === viewId) ?? null;
        if (!target) {
            return false;
        }
        if (side === "left") {
            state.activeLeftViewsByPlugin.set(activePluginId, viewId);
            if (!state.leftPanelOpen) {
                setPanelOpen("left", true);
            }
        } else {
            state.activeRightViewsByPlugin.set(activePluginId, viewId);
            if (!state.rightPanelOpen) {
                setPanelOpen("right", true);
            }
        }
        renderSidePanel(side);
        if (typeof target.onActivate === "function") {
            target.onActivate();
        }
        emit("panel-view:changed", { side, viewId });
        sessionStateController?.markShellDirty();
        return true;
    };

    const flushSessionStateBeforeVaultChange = async () => {
        if (state.vaultSnapshot === null || sessionStateController === null) {
            return;
        }
        await sessionStateController.flush({ immediate: true });
    };

    const activateVaultSnapshot = async (snapshot, statusMessage = null) => {
        state.vaultSnapshot = snapshot;
        if (typeof state.transport?.getRuntimeStatus === "function") {
            try {
                const latestRuntime = await state.transport.getRuntimeStatus();
                if (Number.isFinite(latestRuntime?.eventSeq)) {
                    state.lastCoreEventSeq = Math.max(
                        state.lastCoreEventSeq,
                        latestRuntime.eventSeq
                    );
                }
                if (Number.isFinite(latestRuntime?.vaultEpoch)) {
                    state.activeVaultEpoch = Math.max(
                        state.activeVaultEpoch,
                        latestRuntime.vaultEpoch
                    );
                }
            } catch {
                // Retain existing epoch and event sequence on transient runtime status lookup error.
            }
        }
        if (typeof state.transport?.getConfig === "function") {
            try {
                const config = await state.transport.getConfig();
                eventController.applyConfigSnapshotToShell(config);
            } catch {
                // Keep existing config snapshot on transient config fetch error.
            }
        }
        vaultController.setVaultPath(snapshot.vaultPath);
        settingsController.setExternalPluginsPath(deriveExternalPluginsPath(snapshot.vaultPath));
        await vaultController.refreshVaults();
        const plugins = await settingsController.refreshPluginsList();
        await settingsController.refreshFileHandlers();
        await pluginManager.reconcileUiPlugins(plugins);
        await sessionStateController.prepareForOpenVault();
        await emitAsync("vault:opened", snapshot);
        await sessionStateController.restoreAllPendingPlugins();
        setStatus(statusMessage ?? `Opened vault at ${snapshot.vaultPath}.`, "info");
        return snapshot;
    };

    const openVaultPath = async (rawPath, openOptions = {}) => {
        if (!state.transport) {
            return null;
        }
        await flushSessionStateBeforeVaultChange();
        const seedIfEmpty = openOptions.seedIfEmpty !== undefined ? openOptions.seedIfEmpty : true;
        const mustExist = Boolean(openOptions.mustExist);
        state.openingVaultPath = typeof rawPath === "string" ? rawPath : null;
        try {
            const snapshot = await state.transport.openVault(rawPath, seedIfEmpty, mustExist);
            state.openingVaultPath = snapshot.vaultPath;
            return await activateVaultSnapshot(snapshot);
        } catch (error) {
            setStatus(formatShellError(error), "error");
            if (openOptions.throwOnError) {
                throw error;
            }
            return null;
        } finally {
            state.openingVaultPath = null;
        }
    };

    const triggerRebuildIndex = async () => {
        if (!state.transport || typeof state.transport.rebuildIndex !== "function") {
            return null;
        }
        try {
            const stats = await state.transport.rebuildIndex();
            if (state.vaultSnapshot) {
                state.vaultSnapshot = { ...state.vaultSnapshot, stats };
            }
            await emitAsync("index:rebuilt", { stats });
            setStatus("Rebuilt SQLite index from canonical .nom files.", "success");
            return stats;
        } catch (error) {
            setStatus(formatShellError(error), "error");
            return null;
        }
    };

    const handleRestoreWorkspaceStateChange = async (nextEnabled) => {
        const normalized = Boolean(nextEnabled);
        if (
            state.vaultSnapshot === null ||
            typeof state.transport?.setConfigOption !== "function"
        ) {
            settingsController.setRestoreWorkspaceState?.(
                state.restoreWorkspaceState,
                state.vaultSnapshot !== null
            );
            return;
        }
        try {
            await state.transport.setConfigOption(
                { kind: "module", name: "app" },
                "restore_workspace_state",
                normalized
            );
            sessionStateController.setEnabled(normalized);
            if (normalized) {
                await sessionStateController.captureAndFlushAll();
                setStatus("Enabled workspace state restoration for this vault.", "success");
            } else {
                setStatus(
                    "Disabled workspace state restoration and cleared saved state for this vault.",
                    "info"
                );
            }
        } catch (error) {
            settingsController.setRestoreWorkspaceState?.(
                state.restoreWorkspaceState,
                state.vaultSnapshot !== null
            );
            setStatus(formatShellError(error), "error");
        }
    };

    const handleResetWorkspaceState = async () => {
        if (state.vaultSnapshot === null || sessionStateController === null) {
            return;
        }
        try {
            await sessionStateController.resetSavedState();
            setStatus("Cleared saved workspace state for this vault.", "info");
        } catch (error) {
            setStatus(formatShellError(error), "error");
        }
    };

    const settingsController = createShellSettingsController({
        addListener,
        documentObject,
        elements,
        onFileHandlersChanged: (handlers) => emit("file-handlers:changed", { handlers }),
        onNotify: (message, tone) => setStatus(message, tone),
        onPluginsChanged: async (updatedPlugins) => {
            const plugins = Array.isArray(updatedPlugins)
                ? updatedPlugins
                : await settingsController.refreshPluginsList();
            await pluginManager.reconcileUiPlugins(plugins);
            await settingsController.refreshFileHandlers();
            emit("plugins:changed", { plugins });
        },
        onResetWorkspaceState: handleResetWorkspaceState,
        onRestoreWorkspaceStateChange: handleRestoreWorkspaceStateChange,
        onThemeChange: (nextTheme) => {
            setTheme(nextTheme);
            if (typeof state.transport?.setConfigOption === "function") {
                void state.transport
                    .setConfigOption({ kind: "module", name: "global" }, "theme", nextTheme)
                    .catch(() => {});
            }
        },
        onWindowFrameChange: handleWindowFrameChange,
    });

    sessionStateController = createShellSessionStateController({
        activateDefaultViewport: viewportController.activateDefaultViewport,
        activateViewport: viewportController.activateViewport,
        debounceMs: options.sessionStateDebounceMs,
        emit,
        findViewport,
        isCompactViewport: () => isCompactMobileViewport(globalObject, state.windowState),
        panelResizeController,
        settingsController,
        state,
        syncActivePluginSurfaces,
    });

    const disposeViewportDirtyListener = on("viewport:changed", () => {
        sessionStateController.markShellDirty();
    });
    disposers.push(disposeViewportDirtyListener);

    const vaultController = createVaultViewController({
        addListener,
        contextMenu,
        documentObject,
        elements,
        globalObject,
        onBeforeVaultChange: flushSessionStateBeforeVaultChange,
        onCopyText: copyText,
        onLanguageChange: (languageCode) => {
            if (typeof state.transport?.setConfigOption === "function") {
                void state.transport
                    .setConfigOption({ kind: "module", name: "global" }, "language", languageCode)
                    .catch(() => {});
            }
            setStatus("Language selection saved (placeholder).", "info");
        },
        onNotify: (message, tone) => setStatus(message, tone),
        onOpenVault: openVaultPath,
        onVaultActivated: activateVaultSnapshot,
    });

    const isModalOpen = () =>
        Boolean(
            overlayController.isModalOpen() ||
                (elements.settingsModal && !elements.settingsModal.hidden) ||
                (elements.vaultModal && !elements.vaultModal.hidden) ||
                (elements.externalPluginsWarningModal &&
                    !elements.externalPluginsWarningModal.hidden)
        );

    const clearExternalDragHighlight = () => {
        elements.viewportPaneLeft?.classList?.remove("is-external-drag-over");
        elements.viewportPaneRight?.classList?.remove("is-external-drag-over");
    };

    const resolveDropPaneId = (clientX, clientY) => {
        if (!state.viewportSplit) {
            return "left";
        }
        const rightPane = elements.viewportPaneRight;
        if (rightPane && typeof rightPane.getBoundingClientRect === "function") {
            const rect = rightPane.getBoundingClientRect();
            if (
                clientX >= rect.left &&
                clientX <= rect.right &&
                clientY >= rect.top &&
                clientY <= rect.bottom
            ) {
                return "right";
            }
        }
        const leftPane = elements.viewportPaneLeft;
        if (leftPane && typeof leftPane.getBoundingClientRect === "function") {
            const rect = leftPane.getBoundingClientRect();
            if (
                clientX >= rect.left &&
                clientX <= rect.right &&
                clientY >= rect.top &&
                clientY <= rect.bottom
            ) {
                return "left";
            }
        }
        return state.focusedViewportPane;
    };

    const handleExternalFileDropEvent = (eventPayload) => {
        if (!eventPayload || isModalOpen()) {
            clearExternalDragHighlight();
            return;
        }
        const clientX = Number.isFinite(eventPayload.clientX) ? eventPayload.clientX : 0;
        const clientY = Number.isFinite(eventPayload.clientY) ? eventPayload.clientY : 0;
        const paneId = resolveDropPaneId(clientX, clientY);
        if (eventPayload.type === "enter" || eventPayload.type === "over") {
            clearExternalDragHighlight();
            const targetPane =
                paneId === "right" ? elements.viewportPaneRight : elements.viewportPaneLeft;
            targetPane?.classList?.add("is-external-drag-over");
            return;
        }
        clearExternalDragHighlight();
        if (eventPayload.type !== "drop") {
            return;
        }
        const paths = Array.isArray(eventPayload.paths)
            ? eventPayload.paths.filter((entry) => typeof entry === "string" && entry.length > 0)
            : [];
        if (paths.length === 0) {
            return;
        }
        const payload = { clientX, clientY, paneId, paths };
        const activeViewport = findViewport(state.activeViewportId);
        if (activeViewport && typeof activeViewport.onExternalFileDrop === "function") {
            activeViewport.onExternalFileDrop(payload);
        }
        emit("shell:external-file-drop", payload);
    };

    const pluginManager = createShellPluginManager({
        activateDefaultViewport: viewportController.activateDefaultViewport,
        activatePanelView,
        activateViewport: viewportController.activateViewport,
        autoSaveDebounceMs: options.autoSaveDebounceMs,
        contextMenu,
        copyText,
        disposeViewportPanes: viewportController.disposeViewportPanes,
        documentObject,
        elements,
        emit,
        ensureActiveViewport: viewportController.ensureActiveViewport,
        getActivePluginId,
        getViewportSplitRatio: viewportController.getSplitRatio,
        globalObject,
        importPluginModule,
        isModalOpen,
        isPanelAvailable,
        on,
        openVaultPath,
        overlayController,
        renderRibbonActions,
        renderSidePanel,
        renderSidePanelFooter,
        renderStatusItems,
        renderTabsBar: tabsController.renderTabsBar,
        renderTitlebarSlot,
        setFocusedViewportPane: viewportController.setFocusedViewportPane,
        setPanelOpen,
        setStatus,
        setTheme,
        setViewportSplit: viewportController.setViewportSplit,
        sessionStateController,
        settingsController,
        state,
        syncActivePluginSurfaces,
        syncPanelLayout,
        toggleTheme,
        triggerRebuildIndex,
        vaultController,
    });

    const eventController = createShellEventController({
        emit,
        emitAsync,
        isCompactViewport: () => isCompactMobileViewport(globalObject, state.windowState),
        pluginManager,
        refreshWindowState,
        sessionStateController,
        setPanelOpen,
        setStatus,
        setTheme,
        settingsController,
        state,
        vaultController,
    });

    const idleMemoryTrimDelayMs =
        Number.isFinite(options.idleMemoryTrimDelayMs) && options.idleMemoryTrimDelayMs >= 0
            ? options.idleMemoryTrimDelayMs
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
        }, idleMemoryTrimDelayMs);
    };

    let closingWindow = false;
    const flushAndCloseWindow = async () => {
        if (closingWindow || typeof state.transport?.closeWindow !== "function") {
            return;
        }
        closingWindow = true;
        try {
            await flushWithTimeout(sessionStateController, WINDOW_CLOSE_FLUSH_TIMEOUT_MS);
            await state.transport?.closeWindow();
        } finally {
            closingWindow = false;
        }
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

    bindShellChromeListeners({
        addListener,
        elements,
        globalObject,
        isPanelAvailable,
        onRequestCloseWindow: flushAndCloseWindow,
        setFocusedViewportPane: viewportController.setFocusedViewportPane,
        setPanelOpen,
        state,
        syncWindowChrome,
    });

    syncWindowChrome();
    viewportController.mountEmptySkeletonViewport();
    syncActivePluginSurfaces();

    return {
        async bootstrap(transport) {
            state.transport = transport;
            settingsController.setTransport(transport);
            vaultController.setTransport(transport);

            const runtime = await transport.getRuntimeStatus();
            if (disposed) {
                return;
            }
            state.lastCoreEventSeq = Number.isFinite(runtime.eventSeq) ? runtime.eventSeq : 0;
            state.activeVaultEpoch = Number.isFinite(runtime.vaultEpoch) ? runtime.vaultEpoch : 0;
            vaultController.setCoreVersion(runtime.coreVersion);
            settingsController.setExternalPluginsPath(
                runtime.externalPluginsPath ??
                    (runtime.vaultState === "open"
                        ? deriveExternalPluginsPath(runtime.vaultPath)
                        : null)
            );
            if (elements.transportBadge) {
                elements.transportBadge.textContent =
                    transport.kind === "tauri"
                        ? `Tauri IPC · v${runtime.coreVersion}`
                        : `HTTP · v${runtime.coreVersion}`;
            }

            if (typeof transport.getConfig === "function") {
                try {
                    const config = await transport.getConfig();
                    if (disposed) {
                        return;
                    }
                    eventController.applyConfigSnapshotToShell(config);
                } catch {
                    // Preserve default shell preferences when config endpoint is unavailable.
                }
            }

            await refreshWindowState();
            await refreshPlatformCapabilities();
            if (disposed) {
                return;
            }
            if (isCompactMobileViewport(globalObject, state.windowState)) {
                setPanelOpen("left", false, { persist: false });
                setPanelOpen("right", false, { persist: false });
            }
            const plugins = await settingsController.refreshPluginsList();
            if (disposed) {
                return;
            }
            await pluginManager.loadUiPlugins(plugins);
            if (disposed) {
                return;
            }
            const startupTarget = await resolveStartupVaultTarget(runtime, vaultController);
            if (disposed) {
                return;
            }
            let openedVault = null;
            if (startupTarget !== null) {
                openedVault = await openVaultPath(startupTarget.path, {
                    mustExist: startupTarget.mustExist,
                    seedIfEmpty: startupTarget.seedIfEmpty,
                });
            }
            if (disposed) {
                return;
            }
            if (openedVault === null) {
                vaultController.setVaultPath(null);
                settingsController.setRestoreWorkspaceState?.(state.restoreWorkspaceState, false);
                vaultController.openVaultManager();
                if (startupTarget === null) {
                    setStatus(
                        "No vault selected. Create a new vault or open an existing folder.",
                        "info"
                    );
                }
            }
            await settingsController.refreshServerStatus();
            if (disposed) {
                return;
            }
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
                state.externalFileDropUnsubscribe = transport.subscribeExternalFileDrop(
                    (dropEvent) => handleExternalFileDropEvent(dropEvent)
                );
            }
            if (typeof transport.subscribeWindowCloseRequested === "function") {
                if (typeof state.windowCloseRequestedUnsubscribe === "function") {
                    state.windowCloseRequestedUnsubscribe();
                }
                state.windowCloseRequestedUnsubscribe = transport.subscribeWindowCloseRequested(
                    () => {
                        void flushAndCloseWindow();
                    }
                );
            }
            if (typeof transport.logEvent === "function") {
                void transport
                    .logEvent("info", "ui", "shell.bootstrap", { transport: transport.kind }, null)
                    .catch(() => {});
            }
        },
        dispose() {
            if (disposed) {
                return;
            }
            disposed = true;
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
            clearExternalDragHighlight();
            sessionStateController.dispose();
            tabsController.dispose();
            vaultController.dispose();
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
        },
        elements,
        setBackendUnavailable(error) {
            if (elements.transportBadge) {
                elements.transportBadge.textContent = "Backend unavailable";
            }
            setStatus(formatShellError(error), "error");
        },
    };
}

/**
 * Registers static App Shell panel toggle, viewport pane focus, undo notice, and desktop window chrome listeners.
 * @param {{ addListener: (target: any, eventName: string, handler: Function, useCapture?: boolean) => void, elements: Record<string, any>, globalObject: StratomiconGlobalObject, isPanelAvailable: (side: "left" | "right") => boolean, onRequestCloseWindow?: () => Promise<void>, setFocusedViewportPane: (paneId: ViewportPaneId) => boolean, setPanelOpen: (side: "left" | "right", isOpen: boolean, panelOptions?: { persist?: boolean }) => void, state: ShellHostState, syncWindowChrome: () => void }} context Shell chrome binding context.
 */
function bindShellChromeListeners(context) {
    const {
        addListener,
        elements,
        globalObject,
        isPanelAvailable,
        onRequestCloseWindow,
        setFocusedViewportPane,
        setPanelOpen,
        state,
        syncWindowChrome,
    } = context;

    const bindPaneFocusListeners = (targetElement, paneId) => {
        addListener(
            targetElement,
            "mousedown",
            (event) => {
                if (!state.viewportSplit || isTabCloseTarget(event.target)) {
                    return;
                }
                setFocusedViewportPane(paneId);
            },
            true
        );
        addListener(
            targetElement,
            "focusin",
            () => {
                if (state.viewportSplit) {
                    setFocusedViewportPane(paneId);
                }
            },
            false
        );
    };

    bindPaneFocusListeners(elements.viewportPaneLeft, "left");
    bindPaneFocusListeners(elements.viewportPaneRight, "right");
    bindPaneFocusListeners(elements.titlebarPaneLeft, "left");
    bindPaneFocusListeners(elements.titlebarPaneRight, "right");

    const toggleWindowMaximize = () => {
        if (typeof state.transport?.toggleMaximizeWindow !== "function") {
            return;
        }
        void state.transport.toggleMaximizeWindow().then((updated) => {
            if (updated) {
                state.windowState = updated;
                syncWindowChrome();
            }
        });
    };

    addListener(elements.leftPanelToggleButton, "click", () => {
        if (isPanelAvailable("left")) {
            setPanelOpen("left", !state.leftPanelOpen);
        }
    });
    addListener(elements.rightPanelToggleButton, "click", () => {
        if (isPanelAvailable("right")) {
            setPanelOpen("right", !state.rightPanelOpen);
        }
    });
    addListener(elements.viewport, "mousedown", () => {
        if (!isCompactMobileViewport(globalObject, state.windowState)) {
            return;
        }
        if (state.leftPanelOpen) {
            setPanelOpen("left", false, { persist: false });
        }
        if (state.rightPanelOpen) {
            setPanelOpen("right", false, { persist: false });
        }
    });
    addListener(elements.undoActionButton, "click", () => {
        if (typeof state.undoHandler !== "function") {
            return;
        }
        const handler = state.undoHandler;
        state.undoHandler = null;
        if (elements.undoActionButton) {
            elements.undoActionButton.hidden = true;
        }
        handler();
    });
    addListener(elements.windowMinimizeButton, "click", () => {
        if (typeof state.transport?.minimizeWindow === "function") {
            void state.transport.minimizeWindow();
        }
    });
    addListener(elements.windowMaximizeButton, "click", toggleWindowMaximize);
    addListener(elements.windowCloseButton, "click", () => {
        if (typeof onRequestCloseWindow === "function") {
            void onRequestCloseWindow();
            return;
        }
        if (typeof state.transport?.closeWindow === "function") {
            void state.transport.closeWindow();
        }
    });
    addListener(elements.titlebar, "mousedown", (event) => {
        if (
            event.button !== 0 ||
            !state.windowState.available ||
            state.windowState.frameMode !== "custom" ||
            isInteractiveTitlebarTarget(event.target)
        ) {
            return;
        }
        if (typeof state.transport?.startWindowDragging === "function") {
            void state.transport.startWindowDragging();
        }
    });
    addListener(elements.titlebar, "dblclick", (event) => {
        if (
            !state.windowState.available ||
            state.windowState.frameMode !== "custom" ||
            isInteractiveTitlebarTarget(event.target)
        ) {
            return;
        }
        toggleWindowMaximize();
    });
}

/**
 * Flushes pending session state before closing the desktop window, bounded by `timeoutMs`.
 * @param {{ flush: (options?: { immediate?: boolean }) => Promise<boolean> }} controller Session state controller.
 * @param {number} timeoutMs Upper bound wait time in milliseconds.
 * @returns {Promise<void>}
 */
async function flushWithTimeout(controller, timeoutMs) {
    let timerId = null;
    try {
        await Promise.race([
            controller.flush({ immediate: true }).catch(() => false),
            new Promise((resolve) => {
                timerId = setTimeout(resolve, timeoutMs);
            }),
        ]);
    } finally {
        if (timerId !== null) {
            clearTimeout(timerId);
        }
    }
}

/**
 * Returns true when running on Android or a compact viewport using slide-over side panel drawers.
 * @param {StratomiconGlobalObject} globalObject Window or global scope.
 * @param {{ platform?: string } | null | undefined} windowState Current window chrome state.
 * @returns {boolean}
 */
function isCompactMobileViewport(globalObject, windowState) {
    if (windowState?.platform === "android") {
        return true;
    }
    if (
        typeof globalObject?.matchMedia === "function" &&
        globalObject.matchMedia(`(max-width: ${COMPACT_MOBILE_BREAKPOINT_PX}px)`)?.matches === true
    ) {
        return true;
    }
    const innerWidth = globalObject?.innerWidth;
    return (
        typeof innerWidth === "number" &&
        Number.isFinite(innerWidth) &&
        innerWidth > 0 &&
        innerWidth <= COMPACT_MOBILE_BREAKPOINT_PX
    );
}

/**
 * Resolves the startup vault path from runtime status or saved vault registry without creating a default vault.
 * @param {RuntimeStatus} runtime Core runtime status snapshot.
 * @param {ShellVaultController} vaultController Vault switcher controller.
 * @returns {Promise<{ mustExist: boolean, path: string, seedIfEmpty: boolean } | null>}
 */
async function resolveStartupVaultTarget(runtime, vaultController) {
    if (typeof runtime.vaultPath === "string" && runtime.vaultPath.trim().length > 0) {
        return {
            mustExist: false,
            path: runtime.vaultPath.trim(),
            seedIfEmpty: true,
        };
    }

    const registry = await vaultController.refreshVaults();
    if (!registry || !Array.isArray(registry.vaults)) {
        return null;
    }

    if (typeof registry.activeVaultId === "string" && registry.activeVaultId.length > 0) {
        const matched = registry.vaults.find((entry) => entry.id === registry.activeVaultId);
        if (matched && typeof matched.path === "string" && matched.path.trim().length > 0) {
            return {
                mustExist: true,
                path: matched.path.trim(),
                seedIfEmpty: false,
            };
        }
    }

    if (typeof registry.activeVaultPath === "string" && registry.activeVaultPath.trim().length > 0) {
        return {
            mustExist: true,
            path: registry.activeVaultPath.trim(),
            seedIfEmpty: false,
        };
    }

    return null;
}
