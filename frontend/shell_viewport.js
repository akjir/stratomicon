// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Region 5 central Viewport lifecycle, vertical left/right split mounting, pane focus management,
 * and session-only split divider resize controller for the App Shell.
 */

import {
    buildEmptySkeletonViewport,
    sortByOrderThenId,
    syncViewportFocusElements,
    syncViewportSplitElements,
} from "./shell_dom.js";
import { createViewportSplitResizeController } from "./viewport_split_resize.js";

/**
 * Creates the App Shell Region 5 viewport controller managing active viewport mounting,
 * plugin-controlled vertical split (`left` and `right` panes), and pane focus transitions.
 * @param {{
 *   documentObject: Document,
 *   elements: Record<string, any>,
 *   emit: (eventName: string, payload?: unknown) => void,
 *   findViewport: (viewportId: string | null) => ShellViewportEntry | null,
 *   globalObject?: StratomiconGlobalObject,
 *   renderRibbonActions: () => void,
 *   renderTabsBar: () => void,
 *   renderTitlebarSlot: () => void,
 *   state: ShellHostState,
 *   syncActivePluginSurfaces: () => void,
 * }} options Viewport controller dependencies.
 * @returns {{
 *   activateDefaultViewport: (excludedViewportId?: string | null) => boolean,
 *   activateViewport: (viewportId: string) => boolean,
 *   clampSplitToContainer: () => void,
 *   dispose: () => void,
 *   disposeViewportPanes: () => void,
 *   ensureActiveViewport: () => void,
 *   getSplitRatio: () => number,
 *   mountEmptySkeletonViewport: () => void,
 *   setFocusedViewportPane: (paneId: ViewportPaneId) => boolean,
 *   setViewportSplit: (split: boolean, splitOptions?: { focusPane?: ViewportPaneId, ratio?: number }) => boolean,
 * }}
 */
export function createShellViewportController(options) {
    const {
        documentObject,
        elements,
        emit,
        findViewport,
        globalObject,
        renderRibbonActions,
        renderTabsBar,
        renderTitlebarSlot,
        state,
        syncActivePluginSurfaces,
    } = options;

    const mountedPanes = { left: false, right: false };
    const splitResizeController = createViewportSplitResizeController({
        documentObject,
        elements,
        globalObject,
        isSplit: () => state.viewportSplit,
        onRatioCommit: (ratio) => {
            const activeViewport = findViewport(state.activeViewportId);
            emit("viewport:split-ratio-changed", {
                pluginId: activeViewport?.pluginId ?? null,
                ratio,
                viewportId: state.activeViewportId,
            });
        },
    });

    const disposeViewportPane = (paneId) => {
        const cleanup = state.viewportPaneCleanups[paneId];
        state.viewportPaneCleanups[paneId] = null;
        mountedPanes[paneId] = false;
        if (typeof cleanup === "function") {
            cleanup();
        }
        const hostElement =
            paneId === "right" ? elements.viewportPaneRightHost : elements.viewportPaneLeftHost;
        hostElement?.replaceChildren();
    };

    const disposeViewportPanes = () => {
        splitResizeController.cancel();
        disposeViewportPane("right");
        disposeViewportPane("left");
        state.viewportSplit = false;
        state.focusedViewportPane = "left";
        syncViewportSplitElements(elements, false, "left");
    };

    const notifyPaneFocus = (activeViewport, paneId, previousPaneId) => {
        if (typeof activeViewport?.onFocusPane === "function") {
            activeViewport.onFocusPane(paneId);
        }
        emit("viewport:focus-changed", {
            paneId,
            pluginId: activeViewport?.pluginId ?? null,
            previousPaneId,
            viewportId: state.activeViewportId,
        });
        emitViewportDebugLog(state.transport, "shell.viewport_focus", {
            pane: paneId,
            viewport: state.activeViewportId ?? "",
        });
    };

    const setFocusedViewportPane = (paneId) => {
        if (paneId !== "left" && paneId !== "right") {
            return false;
        }
        if (paneId === "right" && !state.viewportSplit) {
            return false;
        }
        if (state.focusedViewportPane === paneId) {
            syncViewportFocusElements(elements, paneId);
            return true;
        }
        const previousPaneId = state.focusedViewportPane;
        state.focusedViewportPane = paneId;
        syncViewportFocusElements(elements, paneId);
        notifyPaneFocus(findViewport(state.activeViewportId), paneId, previousPaneId);
        return true;
    };

    const closeRightSplitPane = (activeViewport) => {
        const previousPaneId = state.focusedViewportPane;
        splitResizeController.cancel();
        disposeViewportPane("right");
        state.viewportSplit = false;
        state.focusedViewportPane = "left";
        syncViewportSplitElements(elements, false, "left");
        renderTabsBar();
        renderTitlebarSlot();
        emit("viewport:split-changed", {
            focusedPaneId: "left",
            pluginId: activeViewport?.pluginId ?? null,
            split: false,
            viewportId: state.activeViewportId,
        });
        emitViewportDebugLog(state.transport, "shell.viewport_split", {
            split: "false",
            viewport: state.activeViewportId ?? "",
        });
        if (previousPaneId !== "left") {
            notifyPaneFocus(activeViewport, "left", previousPaneId);
        }
        return true;
    };

    const openRightSplitPane = (activeViewport, splitOptions) => {
        const previousPaneId = state.focusedViewportPane;
        const targetFocusPane = splitOptions?.focusPane === "left" ? "left" : "right";
        state.viewportSplit = true;
        state.focusedViewportPane = targetFocusPane;
        if (Number.isFinite(splitOptions?.ratio)) {
            splitResizeController.setRatio(splitOptions.ratio);
        }
        if (elements.titlebarSurfaceTitleRight) {
            elements.titlebarSurfaceTitleRight.textContent = activeViewport.title || "Stratomicon";
        }
        syncViewportSplitElements(elements, true, targetFocusPane);
        elements.viewportPaneRightHost.replaceChildren();
        try {
            const handle = activeViewport.mount(
                Object.freeze({
                    container: elements.viewportPaneRightHost,
                    paneId: "right",
                })
            );
            state.viewportPaneCleanups.right = normalizeViewportCleanup(handle);
            mountedPanes.right = true;
        } catch (error) {
            disposeViewportPane("right");
            state.viewportSplit = false;
            state.focusedViewportPane = previousPaneId;
            syncViewportSplitElements(elements, false, previousPaneId);
            throw error;
        }
        renderTabsBar();
        renderTitlebarSlot();
        splitResizeController.clampToContainer();
        emit("viewport:split-changed", {
            focusedPaneId: state.focusedViewportPane,
            pluginId: activeViewport.pluginId,
            split: true,
            viewportId: activeViewport.id,
        });
        emitViewportDebugLog(state.transport, "shell.viewport_split", {
            focused_pane: state.focusedViewportPane,
            split: "true",
            viewport: activeViewport.id,
        });
        if (previousPaneId !== state.focusedViewportPane) {
            notifyPaneFocus(activeViewport, state.focusedViewportPane, previousPaneId);
        }
        return true;
    };

    const setViewportSplit = (split, splitOptions = {}) => {
        const nextSplit = Boolean(split);
        const activeViewport = findViewport(state.activeViewportId);
        if (
            nextSplit &&
            (!activeViewport || !activeViewport.splittable || !elements.viewportPaneRightHost)
        ) {
            return false;
        }
        if (nextSplit === state.viewportSplit) {
            if (nextSplit && Number.isFinite(splitOptions?.ratio)) {
                splitResizeController.setRatio(splitOptions.ratio);
            }
            if (
                nextSplit &&
                (splitOptions?.focusPane === "left" || splitOptions?.focusPane === "right")
            ) {
                setFocusedViewportPane(splitOptions.focusPane);
            }
            return true;
        }
        return nextSplit
            ? openRightSplitPane(activeViewport, splitOptions)
            : closeRightSplitPane(activeViewport);
    };

    const mountEmptySkeletonViewport = () => {
        if (!elements.viewportPaneLeftHost) {
            return;
        }
        state.viewportSplit = false;
        state.focusedViewportPane = "left";
        syncViewportSplitElements(elements, false, "left");
        elements.viewportPaneLeftHost.replaceChildren(buildEmptySkeletonViewport(documentObject));
        elements.viewportPaneRightHost?.replaceChildren();
        setTitlebarViewportTitles(elements, "Stratomicon");
        renderTabsBar();
    };

    const activateViewport = (viewportId) => {
        const target = findViewport(viewportId);
        if (!target || !elements.viewportPaneLeftHost) {
            return false;
        }
        if (state.activeViewportId === target.id && mountedPanes.left) {
            return true;
        }
        disposeViewportPanes();
        state.activeViewportId = target.id;
        state.tabsState = null;
        setTitlebarViewportTitles(elements, target.title || "Stratomicon");
        renderTabsBar();
        syncActivePluginSurfaces();

        try {
            const handle = target.mount(
                Object.freeze({
                    container: elements.viewportPaneLeftHost,
                    paneId: "left",
                })
            );
            state.viewportPaneCleanups.left = normalizeViewportCleanup(handle);
            mountedPanes.left = true;
        } catch (error) {
            disposeViewportPanes();
            state.activeViewportId = null;
            throw error;
        }
        renderTabsBar();
        syncActivePluginSurfaces();
        renderRibbonActions();
        emit("viewport:changed", {
            focusedPaneId: state.focusedViewportPane,
            pluginId: target.pluginId,
            split: state.viewportSplit,
            tabs: Boolean(target.tabs),
            viewportId: target.id,
        });
        return true;
    };

    const activateDefaultViewport = (excludedViewportId = null) => {
        const preferred = selectPreferredViewport(state.viewports, excludedViewportId);
        if (preferred !== null) {
            return activateViewport(preferred.id);
        }
        disposeViewportPanes();
        state.activeViewportId = null;
        state.tabsState = null;
        mountEmptySkeletonViewport();
        syncActivePluginSurfaces();
        renderRibbonActions();
        return false;
    };

    const ensureActiveViewport = () => {
        if (state.activeViewportId !== null && findViewport(state.activeViewportId) !== null) {
            return;
        }
        activateDefaultViewport();
    };

    return {
        activateDefaultViewport,
        activateViewport,
        clampSplitToContainer() {
            if (state.viewportSplit) {
                splitResizeController.clampToContainer();
            }
        },
        dispose() {
            splitResizeController.dispose();
        },
        disposeViewportPanes,
        ensureActiveViewport,
        getSplitRatio: () => splitResizeController.getRatio(),
        mountEmptySkeletonViewport,
        setFocusedViewportPane,
        setViewportSplit,
    };
}

/**
 * Emits a low-volume diagnostic viewport debug event without propagating transport errors.
 * @param {StratomiconTransport | null | undefined} transport Active backend transport.
 * @param {string} eventName Diagnostic event name.
 * @param {Record<string, unknown>} fields Structured diagnostic fields.
 */
function emitViewportDebugLog(transport, eventName, fields) {
    if (typeof transport?.logEvent !== "function") {
        return;
    }
    void transport.logEvent("debug", "ui", eventName, fields, null).catch(() => {});
}

/**
 * Normalizes a viewport pane mount return handle into a callable cleanup function or `null`.
 * @param {unknown} handle Cleanup callback or disposable handle returned by `mount(...)`.
 * @returns {(() => void) | null}
 */
function normalizeViewportCleanup(handle) {
    if (typeof handle === "function") {
        return /** @type {() => void} */ (handle);
    }
    if (
        typeof handle === "object" &&
        handle !== null &&
        typeof (/** @type {{ dispose?: unknown }} */ (handle).dispose) === "function"
    ) {
        return () => /** @type {{ dispose: () => void }} */ (handle).dispose();
    }
    return null;
}

/**
 * Selects the highest-precedence default viewport entry excluding `excludedViewportId`.
 * @param {Array<ShellViewportEntry>} viewports Registered viewport descriptors.
 * @param {string | null} excludedViewportId Optional viewport ID to exclude.
 * @returns {ShellViewportEntry | null}
 */
function selectPreferredViewport(viewports, excludedViewportId) {
    const sorted = sortByOrderThenId(viewports).filter((entry) => entry.id !== excludedViewportId);
    return (
        sorted.find((entry) => entry.default && entry.origin === "core") ??
        sorted.find((entry) => entry.default) ??
        sorted.find((entry) => entry.origin === "core") ??
        sorted[0] ??
        null
    );
}

/**
 * Synchronizes both left and right titlebar fallback surface titles.
 * @param {Record<string, any>} elements Queried App Shell DOM elements.
 * @param {string} title Display title string.
 */
function setTitlebarViewportTitles(elements, title) {
    if (elements.titlebarSurfaceTitle) {
        elements.titlebarSurfaceTitle.textContent = title;
    }
    if (elements.titlebarSurfaceTitleRight) {
        elements.titlebarSurfaceTitleRight.textContent = title;
    }
}
