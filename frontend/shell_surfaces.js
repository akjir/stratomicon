// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * App Shell surface controllers for status bar notices, theme state, ribbon rendering, side panel
 * visibility/views/footers, titlebar slots, and active modal detection.
 */

import { isCompactMobileViewport } from "./shell_chrome_bindings.js";
import {
    formatShellError,
    isValidSidePanel,
    renderRibbonActionGroup,
    renderSidePanelElements,
    renderSlotContainers,
    renderStatusBarItems,
    sortByOrderThenId,
    syncPanelLayoutElements,
} from "./shell_dom.js";

/**
 * Creates status, theme, ribbon, side panel, titlebar slot, and modal-state surface helpers.
 * @param {{ documentObject: Document, elements: Record<string, any>, emit: (eventName: string, payload?: unknown) => void, getPanelResizeController: () => { cancel: (side: "left" | "right") => void, clampToContainer: () => void }, getSessionStateController: () => { markShellDirty: () => void } | null, getSettingsController: () => ShellSettingsController, getViewportController: () => { clampSplitToContainer: () => void } | null, globalObject: StratomiconGlobalObject, overlayController: ShellOverlayController, state: ShellHostState & { disposed?: boolean } }} context Surface controller dependencies.
 */
export function createShellSurfaceController(context) {
    const {
        documentObject,
        elements,
        emit,
        getPanelResizeController,
        getSessionStateController,
        getSettingsController,
        getViewportController,
        globalObject,
        overlayController,
        state,
    } = context;

    const setStatus = (message, tone = "info", undoHandler = null) => {
        if (state.disposed) {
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
        getSettingsController().setTheme(resolved);
        emit("theme:changed", { theme: resolved });
    };

    const toggleTheme = () => setTheme(state.theme === "dark" ? "light" : "dark");

    const findViewport = (viewportId) =>
        state.viewports.find((entry) => entry.id === viewportId) ?? null;

    const getActivePluginId = () => findViewport(state.activeViewportId)?.pluginId ?? null;

    const getActivePanelViews = (side) =>
        isValidSidePanel(side)
            ? filterEntriesForActivePlugin(
                  getActivePluginId(),
                  side === "left" ? state.leftViews : state.rightViews
              )
            : [];

    const getActivePanelFooters = (side) =>
        isValidSidePanel(side)
            ? filterEntriesForActivePlugin(
                  getActivePluginId(),
                  side === "left" ? state.leftFooterItems : state.rightFooterItems
              )
            : [];

    const isPanelAvailable = (side) =>
        isValidSidePanel(side) &&
        (getActivePanelViews(side).length > 0 || getActivePanelFooters(side).length > 0);

    const isPanelVisible = (side) =>
        isValidSidePanel(side) &&
        (side === "left" ? state.leftPanelOpen : state.rightPanelOpen) &&
        isPanelAvailable(side);

    const syncPanelLayout = () => {
        const leftAvailable = isPanelAvailable("left");
        const rightAvailable = isPanelAvailable("right");
        const leftVisible = leftAvailable && state.leftPanelOpen;
        const rightVisible = rightAvailable && state.rightPanelOpen;
        const panelResizeController = getPanelResizeController();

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
        getViewportController()?.clampSplitToContainer();
    };

    const panelConfigWriteTails = {
        left: Promise.resolve(),
        right: Promise.resolve(),
    };
    const pendingPanelConfigCounts = {
        left: 0,
        right: 0,
    };

    const hasPendingPanelConfigWrite = (side) =>
        isValidSidePanel(side) && pendingPanelConfigCounts[side] > 0;

    const flushPendingPanelConfigWrites = async () => {
        await Promise.all([panelConfigWriteTails.left, panelConfigWriteTails.right]);
    };

    const queuePanelConfigWrite = (side, configurationKey, normalized) => {
        const transport = state.transport;
        if (typeof transport?.setConfigOption !== "function") {
            return;
        }
        pendingPanelConfigCounts[side] += 1;
        const nextWrite = panelConfigWriteTails[side]
            .then(async () => {
                await transport.setConfigOption(
                    { kind: "module", name: "app" },
                    configurationKey,
                    normalized
                );
            })
            .catch((error) => {
                logPanelConfigWriteError(transport, side, configurationKey, normalized, error);
            })
            .finally(() => {
                pendingPanelConfigCounts[side] = Math.max(0, pendingPanelConfigCounts[side] - 1);
            });
        panelConfigWriteTails[side] = nextWrite;
    };

    const setPanelOpen = (side, isOpen, panelOptions = {}) => {
        if (!isValidSidePanel(side)) {
            return;
        }
        const normalized = Boolean(isOpen);
        const shouldPersist = panelOptions.persist !== false;
        const previous = side === "left" ? state.leftPanelOpen : state.rightPanelOpen;
        const configurationKey = side === "left" ? "left_panel_open" : "right_panel_open";
        if (side === "left") {
            state.leftPanelOpen = normalized;
        } else {
            state.rightPanelOpen = normalized;
        }

        const panelResizeController = getPanelResizeController();
        if (normalized && isCompactMobileViewport(globalObject, state.windowState)) {
            closeOppositeDrawerOnCompactViewport(state, side, panelResizeController, emit);
        }
        if (!normalized) {
            panelResizeController.cancel(side);
        }
        syncPanelLayout();
        if (previous !== normalized) {
            emit("panel:toggled", { open: normalized, side });
            if (shouldPersist) {
                queuePanelConfigWrite(side, configurationKey, normalized);
            }
        }
    };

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
        if (!isValidSidePanel(side)) {
            return;
        }
        renderSidePanelIntoDom({
            activatePanelView,
            activePluginId: getActivePluginId(),
            documentObject,
            elements,
            side,
            state,
            views: getActivePanelViews(side),
        });
    };

    const renderSidePanelFooter = (side) => {
        if (!isValidSidePanel(side)) {
            return;
        }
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
        const activeItems = filterEntriesForActivePlugin(getActivePluginId(), state.titlebarItems);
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

    const activatePanelView = (side, viewId) => {
        if (!isValidSidePanel(side)) {
            return false;
        }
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
        getSessionStateController()?.markShellDirty();
        return true;
    };

    const isModalOpen = () =>
        Boolean(
            overlayController.isModalOpen() ||
                (elements.settingsModal && !elements.settingsModal.hidden) ||
                (elements.vaultModal && !elements.vaultModal.hidden) ||
                (elements.externalPluginsWarningModal &&
                    !elements.externalPluginsWarningModal.hidden)
        );

    return {
        activatePanelView,
        findViewport,
        flushPendingPanelConfigWrites,
        getActivePluginId,
        hasPendingPanelConfigWrite,
        isModalOpen,
        isPanelAvailable,
        isPanelVisible,
        renderRibbonActions,
        renderSidePanel,
        renderSidePanelFooter,
        renderStatusItems,
        renderTitlebarSlot,
        setPanelOpen,
        setStatus,
        setTheme,
        syncActivePluginSurfaces,
        syncPanelLayout,
        toggleTheme,
    };
}

/**
 * Enforces mutually exclusive slide-over drawers when opening a side panel on compact viewports.
 * @param {ShellHostState} state Shared shell host state.
 * @param {"left" | "right"} openedSide Side currently opening.
 * @param {{ cancel: (side: "left" | "right") => void }} panelResizeController Resize controller.
 * @param {(eventName: string, payload?: unknown) => void} emit Shell event emitter.
 */
function closeOppositeDrawerOnCompactViewport(state, openedSide, panelResizeController, emit) {
    if (openedSide === "left" && state.rightPanelOpen) {
        state.rightPanelOpen = false;
        panelResizeController.cancel("right");
        emit("panel:toggled", { open: false, side: "right" });
    } else if (openedSide === "right" && state.leftPanelOpen) {
        state.leftPanelOpen = false;
        panelResizeController.cancel("left");
        emit("panel:toggled", { open: false, side: "left" });
    }
}

/**
 * Filters and deterministically sorts registered entries belonging to `activePluginId`.
 * @template {{ id: string, order: number, pluginId: string }} T
 * @param {string | null} activePluginId Active viewport owner plugin identifier.
 * @param {Array<T>} entries Registered plugin entries.
 * @returns {Array<T>}
 */
function filterEntriesForActivePlugin(activePluginId, entries) {
    if (activePluginId === null) {
        return [];
    }
    return sortByOrderThenId(entries.filter((entry) => entry.pluginId === activePluginId));
}

/**
 * Resolves the active view tab for a side panel and renders its header tabs and body pane.
 * @param {{ activatePanelView: (side: "left" | "right", viewId: string) => boolean, activePluginId: string | null, documentObject: Document, elements: Record<string, any>, side: "left" | "right", state: ShellHostState, views: Array<ShellPanelViewEntry> }} renderContext Side panel render parameters.
 */
function renderSidePanelIntoDom(renderContext) {
    const { activatePanelView, activePluginId, documentObject, elements, side, state, views } =
        renderContext;
    const isLeft = side === "left";
    const tabsContainer = isLeft ? elements.leftPanelTabs : elements.rightPanelTabs;
    const bodyContainer = isLeft ? elements.leftPanelBody : elements.rightPanelBody;
    const activeViewsMap = isLeft ? state.activeLeftViewsByPlugin : state.activeRightViewsByPlugin;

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
}

/**
 * Logs a failed side-panel `config.nom` persistence write via structured diagnostics.
 * @param {StratomiconTransport | null | undefined} transport Active backend transport adapter.
 * @param {"left" | "right"} side Panel side whose toggle write failed.
 * @param {string} configurationKey Persisted `app` configuration key.
 * @param {boolean} isOpen Attempted open/collapsed boolean value.
 * @param {unknown} error Caught persistence error.
 */
function logPanelConfigWriteError(transport, side, configurationKey, isOpen, error) {
    if (typeof transport?.logEvent !== "function") {
        return;
    }
    void transport
        .logEvent(
            "warn",
            "ui",
            "shell.panel_config_write_failed",
            {
                error: formatShellError(error),
                key: configurationKey,
                open: String(isOpen),
                side,
            },
            null
        )
        .catch(() => {});
}
