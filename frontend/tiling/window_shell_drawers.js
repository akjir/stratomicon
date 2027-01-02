// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Per-window Left/Right/Bottom drawer controller for `window_shell.js`: builds drawer and resize
 * handle DOM, manages opt-in drawer view registration and keep-alive pane mounting, adapts between
 * docked and overlay layouts with width/height clamping, enforces overlay scrim `inert` and
 * keyboard focus trapping, and synchronizes external iframe drawer mirrors.
 */

import { collectFocusableElements, restoreFocusSafely } from "../shared/dom.js";
import { createShellIcon } from "../shared/icons.js";
import {
    DEFAULT_BOTTOM_DRAWER_HEIGHT_PX,
    DEFAULT_LEFT_DRAWER_WIDTH_PX,
    DEFAULT_RIGHT_DRAWER_WIDTH_PX,
    DRAWER_MAX_HEIGHT_PX,
    DRAWER_MAX_WIDTH_PX,
    DRAWER_MIN_HEIGHT_PX,
    DRAWER_MIN_WIDTH_PX,
    MAX_DRAWER_VIEW_ID_LENGTH,
    MAX_DRAWER_VIEWS_PER_SIDE,
    MAX_TITLE_LENGTH,
    WINDOW_COMPACT_THRESHOLD_PX,
    WINDOW_WIDE_THRESHOLD_PX,
    areDrawerStatesEqual,
    clampFiniteNumber,
    sanitizeDrawerViewId,
    sanitizeLabel,
} from "./types.js";

const DRAWER_KEYBOARD_RESIZE_LARGE_STEP_PX = 40;
const DRAWER_KEYBOARD_RESIZE_STEP_PX = 16;
const DRAWER_SIDE_CONFIG = Object.freeze({
    bottom: {
        activeKey: "activeBottomViewId",
        cssProperty: "--tile-bottom-drawer-height",
        defaultSizePx: DEFAULT_BOTTOM_DRAWER_HEIGHT_PX,
        openKey: "bottomOpen",
        sizeKey: "bottomHeightPx",
    },
    left: {
        activeKey: "activeLeftViewId",
        cssProperty: "--tile-left-drawer-width",
        defaultSizePx: DEFAULT_LEFT_DRAWER_WIDTH_PX,
        openKey: "leftOpen",
        sizeKey: "leftWidthPx",
    },
    right: {
        activeKey: "activeRightViewId",
        cssProperty: "--tile-right-drawer-width",
        defaultSizePx: DEFAULT_RIGHT_DRAWER_WIDTH_PX,
        openKey: "rightOpen",
        sizeKey: "rightWidthPx",
    },
});
const DRAWER_SIDES = Object.freeze(/** @type {const} */ (["left", "right", "bottom"]));
const DRAWER_TAB_BAR_HORIZONTAL_PADDING_PX = 12;
const DRAWER_TAB_ESTIMATED_CHAR_PX = 5.8;
const DRAWER_TAB_ESTIMATED_CHROME_PX = 34;
const DRAWER_TAB_FIT_BUFFER_PX = 2;
const DRAWER_TAB_GAP_PX = 3;
const MIN_CENTER_SURFACE_HEIGHT_PX = 120;
const MIN_CENTER_SURFACE_WIDTH_PX = 250;
const SIDE_DRAWERS = Object.freeze(/** @type {const} */ (["left", "right"]));

/**
 * Creates the per-window drawer subsystem, attaching left/right/bottom drawer containers, resize
 * handles, and the overlay scrim into `body` and `centerColumn`.
 * @param {{ body: HTMLElement, callbacks: { onDrawerStateChange: (patch: Record<string, unknown>, changeOptions?: WindowDrawerStateUpdateOptions) => void, onError?: ((topic: string, error: unknown) => void) | null, onStartDrawerResize: (event: PointerEvent, side: WindowDrawerSide) => void }, centerColumn: HTMLElement, documentObject: Document, getGeometry: () => { height: number, width: number }, isDisposed: () => boolean, isHidden: () => boolean, isMountingPlugin: () => boolean, isSuppressed?: () => boolean, normalizeCleanup: (handle: unknown) => (() => unknown) | null, onError?: ((topic: string, error: unknown) => void) | null, onFocusTile: () => void, onSyncDrawerToggles: (availability: { bottom: boolean, left: boolean, right: boolean }, openState: { bottomOpen: boolean, leftOpen: boolean, rightOpen: boolean }) => void, record: TileWindowRecord, renderMountErrorFallback: (documentObject: Document, container: HTMLElement, headingText: string, error: unknown) => void, root: HTMLElement, signal: AbortSignal, surface: HTMLElement }} options Drawer controller dependencies.
 */
export function createWindowDrawers(options) {
    const { callbacks, centerColumn, documentObject, getGeometry, root, signal } = options;
    const { isDisposed, isHidden, isMountingPlugin, isSuppressed = () => false, normalizeCleanup } =
        options;
    const { onFocusTile, onSyncDrawerToggles, renderMountErrorFallback } = options;
    const onError =
        typeof callbacks?.onError === "function"
            ? callbacks.onError
            : typeof options.onError === "function"
              ? options.onError
              : null;

    const reportError = (topic, error) => {
        if (onError === null) {
            return;
        }
        try {
            onError(topic, error);
        } catch {
            // Isolate diagnostic reporter failures from drawer stability.
        }
    };

    /** @type {{ bottom: Array<WindowDrawerViewSpec>, left: Array<WindowDrawerViewSpec>, right: Array<WindowDrawerViewSpec> }} */
    const drawerViews = { bottom: [], left: [], right: [] };
    const drawerViewsVersion = { bottom: 0, left: 0, right: 0 };
    /** @type {{ bottom: Map<string, { cleanup: (() => unknown) | null, container: HTMLElement, failed?: boolean }>, left: Map<string, { cleanup: (() => unknown) | null, container: HTMLElement, failed?: boolean }>, right: Map<string, { cleanup: (() => unknown) | null, container: HTMLElement, failed?: boolean }> }} */
    const mountedDrawerViewsBySide = { bottom: new Map(), left: new Map(), right: new Map() };
    /** @type {{ bottom: string | null, left: string | null, right: string | null }} */
    const activeDrawerViewIds = { bottom: null, left: null, right: null };
    const lastMountedSyncSignature = { bottom: "", left: "", right: "" };

    /** @type {{ availability: { bottom: boolean, left: boolean, right: boolean }, drawerMode?: "docked" | "overlay", onCommand: (command: { open?: boolean, shellToggle?: boolean, side: WindowDrawerSide, type: "activate-view" | "set-open" | "toggle", viewId?: string }) => void, state: { bottomOpen: boolean, leftOpen: boolean, rightOpen: boolean } } | null} */
    let externalDrawerMirror = null;
    let drawerState = { ...options.record.drawerState };
    let lastSyncedRecordDrawerState = { ...options.record.drawerState };
    let lastSyncedDrawerStateRef = options.record.drawerState;
    let lastDrawerMode = "";
    const lastCssMetrics = { bottom: -1, left: -1, right: -1 };
    const lastDrawerHidden = { bottom: true, left: true, right: true };
    const lastResizeHidden = { bottom: true, left: true, right: true };
    let lastOverlayScrimActive = false;
    let closingViaOverlayScrim = false;
    /** @type {HTMLElement | null} */
    let preOverlayDrawerFocus = null;
    /** @type {ResizeObserver | null} */
    let drawerResizeObserver = null;
    const observedResizeSides = { bottom: false, left: false, right: false };
    /** @type {number | null} */
    let drawerResizeFrameId = null;
    /** @type {Map<WindowDrawerSide, number | null>} */
    const pendingResizeWidths = new Map();

    const drawersBySide = {
        bottom: buildDrawerDom(documentObject, "bottom"),
        left: buildDrawerDom(documentObject, "left"),
        right: buildDrawerDom(documentObject, "right"),
    };
    const resizeHandlesBySide = {
        bottom: buildDrawerResizeHandle(documentObject, "bottom"),
        left: buildDrawerResizeHandle(documentObject, "left"),
        right: buildDrawerResizeHandle(documentObject, "right"),
    };
    const overlayScrim = documentObject.createElement("div");
    overlayScrim.className = "tile-drawer-scrim";
    overlayScrim.hidden = true;

    centerColumn.append(options.surface, resizeHandlesBySide.bottom, drawersBySide.bottom.root);
    options.body.append(
        drawersBySide.left.root,
        resizeHandlesBySide.left,
        centerColumn,
        resizeHandlesBySide.right,
        drawersBySide.right.root,
        overlayScrim
    );

    const isValidDrawerSide = (side) =>
        typeof side === "string" && Object.hasOwn(drawersBySide, side);

    const syncVisibilityForSide = (side, drawerHidden, resizeHidden) => {
        if (drawerHidden !== lastDrawerHidden[side]) {
            lastDrawerHidden[side] = drawerHidden;
            drawersBySide[side].root.hidden = drawerHidden;
        }
        if (resizeHidden !== lastResizeHidden[side]) {
            lastResizeHidden[side] = resizeHidden;
            resizeHandlesBySide[side].hidden = resizeHidden;
        }
    };

    const setDrawerCssMetric = (side, valuePx) => {
        if (valuePx !== lastCssMetrics[side]) {
            lastCssMetrics[side] = valuePx;
            root.style.setProperty(DRAWER_SIDE_CONFIG[side].cssProperty, `${valuePx}px`);
            resizeHandlesBySide[side].setAttribute("aria-valuenow", String(Math.round(valuePx)));
        }
    };

    const applyDrawerMode = (nextMode) => {
        if (nextMode !== lastDrawerMode) {
            lastDrawerMode = nextMode;
            root.dataset.drawerMode = nextMode;
        }
    };

    const clampDrawerWidth = (valuePx, fallbackPx, maxPx = DRAWER_MAX_WIDTH_PX) =>
        clampFiniteNumber(valuePx, DRAWER_MIN_WIDTH_PX, maxPx, fallbackPx);

    const computeAppliedBottomHeight = (desiredHeightPx) => {
        const baseHeight = clampFiniteNumber(
            desiredHeightPx,
            DRAWER_MIN_HEIGHT_PX,
            DRAWER_MAX_HEIGHT_PX,
            DEFAULT_BOTTOM_DRAWER_HEIGHT_PX
        );
        const currentHeightPx = getGeometry().height;
        if (!(currentHeightPx > 0)) {
            return baseHeight;
        }
        const maxAllowedByWindow = Math.max(0, currentHeightPx - MIN_CENTER_SURFACE_HEIGHT_PX);
        return Math.min(baseHeight, maxAllowedByWindow);
    };

    const computeClampedDrawerWidths = (state) => ({
        leftWidth: clampDrawerWidth(state.leftWidthPx, DEFAULT_LEFT_DRAWER_WIDTH_PX),
        rightWidth: clampDrawerWidth(state.rightWidthPx, DEFAULT_RIGHT_DRAWER_WIDTH_PX),
    });

    const shouldUseOverlaySideDrawers = (leftOpen, rightOpen, leftWidth, rightWidth) => {
        const currentWidthPx = getGeometry().width;
        const leftPx = leftOpen ? leftWidth : 0;
        const rightPx = rightOpen ? rightWidth : 0;
        const canDockBoth =
            currentWidthPx >= WINDOW_WIDE_THRESHOLD_PX &&
            currentWidthPx - (leftPx + rightPx) >= MIN_CENTER_SURFACE_WIDTH_PX;
        const canDockSingle =
            currentWidthPx >= WINDOW_COMPACT_THRESHOLD_PX &&
            currentWidthPx - Math.max(leftPx, rightPx) >= MIN_CENTER_SURFACE_WIDTH_PX;
        return (
            currentWidthPx < WINDOW_COMPACT_THRESHOLD_PX ||
            (leftOpen && rightOpen && !canDockBoth) ||
            ((leftOpen || rightOpen) && !canDockSingle)
        );
    };

    const capturePreOverlayFocus = () => {
        const activeElement = /** @type {HTMLElement | null} */ (
            documentObject.activeElement ?? null
        );
        if (
            activeElement &&
            root.contains(activeElement) &&
            !drawersBySide.left.root.contains(activeElement) &&
            !drawersBySide.right.root.contains(activeElement)
        ) {
            preOverlayDrawerFocus = activeElement;
        }
        return activeElement;
    };

    const applyOverlayScrimState = (active) => {
        if (active === lastOverlayScrimActive) {
            return;
        }
        if (active) {
            capturePreOverlayFocus();
        }
        lastOverlayScrimActive = active;
        overlayScrim.hidden = !active;
        centerColumn.inert = active;
        centerColumn.setAttribute("aria-hidden", String(active));
        if (!active) {
            preOverlayDrawerFocus = null;
        }
    };

    const focusOverlayDrawerElement = (drawerRoot) => {
        if (!drawerRoot || isHidden() || isDisposed()) {
            return;
        }
        const activeElement = capturePreOverlayFocus();
        if (activeElement && drawerRoot.contains(activeElement)) {
            return;
        }
        const focusable = collectFocusableElements(drawerRoot);
        (focusable[0] ?? drawerRoot).focus?.({ preventScroll: true });
    };

    const getActiveOverlayDrawerRoot = () => {
        if (!lastOverlayScrimActive) {
            return null;
        }
        if (drawerState.leftOpen && !drawersBySide.left.root.hidden) {
            return drawersBySide.left.root;
        }
        if (drawerState.rightOpen && !drawersBySide.right.root.hidden) {
            return drawersBySide.right.root;
        }
        return null;
    };

    const handleOverlayDrawerKeyDown = (drawerRoot, event) => {
        if (!lastOverlayScrimActive || drawerRoot.hidden || event.defaultPrevented || event.key !== "Tab") {
            return;
        }
        const focusable = collectFocusableElements(drawerRoot);
        if (focusable.length === 0) {
            event.preventDefault();
            drawerRoot.focus?.({ preventScroll: true });
            return;
        }
        const activeElement = documentObject.activeElement;
        const activeIndex = focusable.indexOf(/** @type {HTMLElement} */ (activeElement));
        if (
            activeIndex === -1 ||
            (event.shiftKey ? activeIndex === 0 : activeIndex === focusable.length - 1)
        ) {
            event.preventDefault();
            (event.shiftKey ? focusable[focusable.length - 1] : focusable[0]).focus?.({
                preventScroll: true,
            });
        }
    };

    const handleDrawerTabsKeyDown = (event) => {
        if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) {
            return false;
        }
        const keyName = String(event.key ?? "");
        if (
            keyName !== "ArrowLeft" &&
            keyName !== "ArrowRight" &&
            keyName !== "Home" &&
            keyName !== "End"
        ) {
            return false;
        }
        const eventTarget = /** @type {{ closest?: (selector: string) => Element | null } | null} */ (
            event.target ?? null
        );
        const focusedTab = /** @type {HTMLElement | null} */ (
            eventTarget?.closest?.(".tile-drawer-tab[data-drawer-view-id]") ?? null
        );
        if (!focusedTab) {
            return false;
        }
        const owningSide = DRAWER_SIDES.find((side) => drawersBySide[side].tabs.contains(focusedTab));
        if (!owningSide) {
            return false;
        }
        const tabButtons = /** @type {Array<HTMLElement>} */ ([
            ...drawersBySide[owningSide].tabs.querySelectorAll(".tile-drawer-tab[data-drawer-view-id]"),
        ]);
        if (tabButtons.length <= 1) {
            return false;
        }
        const currentIndex = tabButtons.indexOf(focusedTab);
        const nextIndex = resolveDrawerTabKeyIndex(tabButtons.length, currentIndex, keyName);
        const nextTab = tabButtons[nextIndex];
        const nextViewId = nextTab?.dataset.drawerViewId ?? "";
        if (!nextTab || nextViewId.length === 0) {
            return false;
        }
        event.preventDefault?.();
        const activeKey = DRAWER_SIDE_CONFIG[owningSide].activeKey;
        drawerState[activeKey] = nextViewId;
        callbacks.onDrawerStateChange({ [activeKey]: nextViewId });
        syncDrawerLayoutMode();
        nextTab.focus?.({ preventScroll: true });
        return true;
    };

    const handleRootOverlayKeyDown = (event) => {
        if (handleDrawerTabsKeyDown(event)) {
            return;
        }
        if (!lastOverlayScrimActive || event.defaultPrevented || event.key !== "Tab") {
            return;
        }
        const eventTarget = /** @type {Node | null} */ (event.target ?? null);
        const insideOpenOverlayDrawer = SIDE_DRAWERS.some(
            (side) =>
                !drawersBySide[side].root.hidden &&
                eventTarget !== null &&
                drawersBySide[side].root.contains(eventTarget)
        );
        if (insideOpenOverlayDrawer) {
            return;
        }
        const activeDrawerRoot = getActiveOverlayDrawerRoot();
        if (activeDrawerRoot) {
            handleOverlayDrawerKeyDown(activeDrawerRoot, event);
        }
    };

    const syncExternalDrawerMirrorLayout = () => {
        if (externalDrawerMirror === null) {
            return;
        }
        const { availability, drawerMode: mirrorMode, state: externalState } = externalDrawerMirror;
        const currentWidthPx = getGeometry().width;
        onSyncDrawerToggles(availability, externalState);
        for (const side of DRAWER_SIDES) {
            syncVisibilityForSide(side, true, true);
        }
        applyOverlayScrimState(false);
        const bothOpenCompact =
            availability.left && externalState.leftOpen && availability.right &&
            externalState.rightOpen && currentWidthPx < WINDOW_WIDE_THRESHOLD_PX;
        const mirrorOverlay =
            mirrorMode === "overlay" ||
            (mirrorMode !== "docked" &&
                (currentWidthPx < WINDOW_COMPACT_THRESHOLD_PX || bothOpenCompact));
        applyDrawerMode(mirrorOverlay ? "overlay" : "docked");
    };

    const resolveFallbackDrawerInnerWidth = (side) => {
        const windowWidth = getGeometry().width;
        const { leftWidth, rightWidth } = computeClampedDrawerWidths(drawerState);
        const isOverlay = lastDrawerMode === "overlay";
        if (side === "left") {
            const effective =
                isOverlay && windowWidth > 0 ? Math.min(leftWidth, Math.round(windowWidth * 0.84)) : leftWidth;
            return Math.max(0, effective - 1);
        }
        if (side === "right") {
            const effective =
                isOverlay && windowWidth > 0 ? Math.min(rightWidth, Math.round(windowWidth * 0.84)) : rightWidth;
            return Math.max(0, effective - 1);
        }
        if (windowWidth <= 0) {
            return 0;
        }
        const dockedLeft =
            !isOverlay && drawerViews.left.length > 0 && drawerState.leftOpen ? leftWidth : 0;
        const dockedRight =
            !isOverlay && drawerViews.right.length > 0 && drawerState.rightOpen ? rightWidth : 0;
        return Math.max(0, windowWidth - dockedLeft - dockedRight);
    };

    /**
     * Synchronizes drawer tab bar layout mode (`"full"` vs `"icon-only"`) against available width.
     * @param {WindowDrawerSide} side Drawer side.
     * @param {number | null} [explicitInnerWidthPx] Optional live inner width avoiding layout reads during drag.
     */
    const syncDrawerTabLayout = (side, explicitInnerWidthPx = null) => {
        if (isDisposed() || !isValidDrawerSide(side)) {
            return;
        }
        const list = drawerViews[side];
        const drawerDom = drawersBySide[side];
        if (list.length <= 1 || drawerDom.root.hidden) {
            return;
        }
        const hasExplicitWidth =
            typeof explicitInnerWidthPx === "number" &&
            Number.isFinite(explicitInnerWidthPx) &&
            explicitInnerWidthPx > 0;
        let availableWidthPx;
        if (hasExplicitWidth) {
            availableWidthPx = Math.floor(explicitInnerWidthPx);
        } else {
            const liveClientWidth = Number(drawerDom.tabs.clientWidth) || 0;
            availableWidthPx =
                liveClientWidth > 0
                    ? Math.floor(liveClientWidth)
                    : resolveFallbackDrawerInnerWidth(side);
            if (drawerDom.measuredFullWidthPx === null && liveClientWidth > 0) {
                const measured = measureDrawerTabsFullWidth(drawerDom.tabs);
                if (measured > 0) {
                    drawerDom.measuredFullWidthPx = measured;
                }
            }
        }
        const requiredFullWidthPx = drawerDom.measuredFullWidthPx ?? estimateFullTabsWidthPx(list);
        const nextTabMode =
            availableWidthPx > 0 && requiredFullWidthPx > availableWidthPx ? "icon-only" : "full";
        if (nextTabMode !== drawerDom.lastTabMode) {
            drawerDom.lastTabMode = nextTabMode;
            drawerDom.tabs.dataset.tabMode = nextTabMode;
        }
    };

    const syncMountedDrawerView = (side, isOpen) => {
        if (!isValidDrawerSide(side)) {
            return;
        }
        const activeKey = DRAWER_SIDE_CONFIG[side].activeKey;
        const version = drawerViewsVersion[side];
        const preSyncSignature = `${version}|${isOpen ? 1 : 0}|${drawerState[activeKey] ?? ""}|${activeDrawerViewIds[side] ?? ""}`;
        if (lastMountedSyncSignature[side] === preSyncSignature) {
            return;
        }

        const list = drawerViews[side];
        const drawerDom = drawersBySide[side];
        const mountedMap = mountedDrawerViewsBySide[side];
        const previousActiveId = drawerState[activeKey];
        let activeId = previousActiveId;
        let viewSpec = list.find((view) => view.id === activeId) ?? null;
        if (!viewSpec) {
            viewSpec = list.find((view) => view.default) ?? list[0] ?? null;
            activeId = viewSpec?.id ?? null;
            drawerState[activeKey] = activeId;
            if (
                previousActiveId !== null &&
                previousActiveId !== activeId &&
                !isMountingPlugin()
            ) {
                callbacks.onDrawerStateChange({ [activeKey]: activeId });
            }
        }

        renderDrawerTabBar(documentObject, drawerDom, list, activeId);

        if (!isOpen || !viewSpec || activeId === null) {
            activeDrawerViewIds[side] = null;
            for (const [entryId, entry] of [...mountedMap.entries()]) {
                if (entry.failed) {
                    mountedMap.delete(entryId);
                    entry.container.remove();
                } else {
                    entry.container.hidden = true;
                }
            }
            lastMountedSyncSignature[side] = `${version}|${isOpen ? 1 : 0}|${activeId ?? ""}|`;
            return;
        }

        const wasAlreadyActive = activeDrawerViewIds[side] === activeId;
        activeDrawerViewIds[side] = activeId;
        lastMountedSyncSignature[side] = `${version}|1|${activeId}|${activeId}`;

        for (const [entryId, entry] of [...mountedMap.entries()]) {
            if (entryId !== activeId && entry.failed) {
                mountedMap.delete(entryId);
                entry.container.remove();
            } else {
                entry.container.hidden = entryId !== activeId;
            }
        }

        if (!mountedMap.has(activeId)) {
            const paneContainer = documentObject.createElement("div");
            paneContainer.className = "tile-drawer-view-pane";
            paneContainer.dataset.drawerViewId = activeId;
            drawerDom.body.appendChild(paneContainer);
            try {
                const cleanup = normalizeCleanup(viewSpec.mount(paneContainer, { signal }));
                mountedMap.set(activeId, { cleanup, container: paneContainer, failed: false });
            } catch (error) {
                reportError(`drawer.mount:${side}:${activeId}`, error);
                renderMountErrorFallback(documentObject, paneContainer, "Drawer view failed to load", error);
                mountedMap.set(activeId, { cleanup: null, container: paneContainer, failed: true });
                return;
            }
        }

        if (!wasAlreadyActive && !mountedMap.get(activeId)?.failed) {
            try {
                viewSpec.onActivate?.();
            } catch (error) {
                reportError(`drawer.activate:${side}:${activeId}`, error);
            }
        }
    };

    const syncDrawerLayoutMode = () => {
        if (isDisposed()) {
            return;
        }
        if (isSuppressed()) {
            const availability =
                externalDrawerMirror !== null
                    ? externalDrawerMirror.availability
                    : {
                          bottom: drawerViews.bottom.length > 0,
                          left: drawerViews.left.length > 0,
                          right: drawerViews.right.length > 0,
                      };
            onSyncDrawerToggles(availability, {
                bottomOpen: false,
                leftOpen: false,
                rightOpen: false,
            });
            for (const side of DRAWER_SIDES) {
                syncVisibilityForSide(side, true, true);
            }
            applyOverlayScrimState(false);
            return;
        }
        if (externalDrawerMirror !== null) {
            syncExternalDrawerMirrorLayout();
            return;
        }
        const availability = {
            bottom: drawerViews.bottom.length > 0,
            left: drawerViews.left.length > 0,
            right: drawerViews.right.length > 0,
        };
        const openState = {
            bottomOpen: availability.bottom && drawerState.bottomOpen,
            leftOpen: availability.left && drawerState.leftOpen,
            rightOpen: availability.right && drawerState.rightOpen,
        };
        onSyncDrawerToggles(availability, openState);

        const { leftWidth, rightWidth } = computeClampedDrawerWidths(drawerState);
        const useOverlaySideDrawers = shouldUseOverlaySideDrawers(
            openState.leftOpen,
            openState.rightOpen,
            leftWidth,
            rightWidth
        );
        const overlayScrimActive = useOverlaySideDrawers && (openState.leftOpen || openState.rightOpen);
        const overlayBecameActive = overlayScrimActive && !lastOverlayScrimActive;
        const activeElement = /** @type {HTMLElement | null} */ (
            documentObject.activeElement ?? null
        );
        const hasExternalFocus =
            activeElement !== null &&
            activeElement !== documentObject.body &&
            activeElement !== documentObject.documentElement &&
            !root.contains(activeElement);
        const restoreCandidate = preOverlayDrawerFocus;
        const hadFocusInHiddenOverlayDrawer =
            lastOverlayScrimActive &&
            Boolean(
                activeElement &&
                    SIDE_DRAWERS.some(
                        (side) =>
                            !lastDrawerHidden[side] &&
                            !openState[DRAWER_SIDE_CONFIG[side].openKey] &&
                            drawersBySide[side].root.contains(activeElement)
                    )
            );
        const shouldRestoreOnOverlayClose =
            lastOverlayScrimActive &&
            !overlayScrimActive &&
            (closingViaOverlayScrim || activeElement === root || activeElement === overlayScrim);

        applyDrawerMode(useOverlaySideDrawers ? "overlay" : "docked");
        setDrawerCssMetric("left", leftWidth);
        setDrawerCssMetric("right", rightWidth);
        setDrawerCssMetric("bottom", computeAppliedBottomHeight(drawerState.bottomHeightPx));

        for (const side of DRAWER_SIDES) {
            const isOpen = openState[DRAWER_SIDE_CONFIG[side].openKey];
            syncVisibilityForSide(side, !isOpen, !isOpen || (side !== "bottom" && useOverlaySideDrawers));
        }
        applyOverlayScrimState(overlayScrimActive);
        for (const side of DRAWER_SIDES) {
            const isOpen = openState[DRAWER_SIDE_CONFIG[side].openKey];
            syncMountedDrawerView(side, isOpen);
            if (isOpen) {
                const explicitWidthPx = resolveFallbackDrawerInnerWidth(side);
                syncDrawerTabLayout(side, explicitWidthPx > 0 ? explicitWidthPx : null);
            }
        }
        if (overlayBecameActive) {
            if (!hasExternalFocus) {
                focusOverlayDrawerElement(openState.leftOpen ? drawersBySide.left.root : drawersBySide.right.root);
            }
        } else if ((hadFocusInHiddenOverlayDrawer || shouldRestoreOnOverlayClose) && !isHidden() && !isDisposed()) {
            if (overlayScrimActive) {
                focusOverlayDrawerElement(openState.leftOpen ? drawersBySide.left.root : drawersBySide.right.root);
            } else if (!restoreFocusSafely(restoreCandidate, { preventScroll: true })) {
                if (
                    activeElement &&
                    root.contains(activeElement) &&
                    documentObject.activeElement === activeElement &&
                    typeof activeElement.blur === "function"
                ) {
                    activeElement.blur();
                }
                onFocusTile();
            }
        }
    };

    const disposeSingleDrawerView = (side, viewId) => {
        const mountedMap = isValidDrawerSide(side) ? mountedDrawerViewsBySide[side] : null;
        const entry = mountedMap?.get(viewId);
        if (!entry) {
            return;
        }
        mountedMap.delete(viewId);
        invokeDrawerCleanup(entry, reportError, side, viewId);
        entry.container.remove();
        if (activeDrawerViewIds[side] === viewId) {
            activeDrawerViewIds[side] = null;
        }
        lastMountedSyncSignature[side] = "";
    };

    const disposeDrawerSide = (side) => {
        const mountedMap = mountedDrawerViewsBySide[side];
        for (const [entryId, entry] of mountedMap.entries()) {
            invokeDrawerCleanup(entry, reportError, side, entryId);
        }
        mountedMap.clear();
        activeDrawerViewIds[side] = null;
        lastMountedSyncSignature[side] = "";
        drawersBySide[side].tabs.replaceChildren();
        drawersBySide[side].lastTabSignature = "";
        drawersBySide[side].lastTabStructureSignature = "";
        drawersBySide[side].lastTabMode = "";
        drawersBySide[side].measuredFullWidthPx = null;
        delete drawersBySide[side].tabs.dataset.tabMode;
        drawersBySide[side].body.replaceChildren();
    };

    /**
     * @param {WindowDrawerSide} side
     * @param {boolean | null} explicitOpen
     * @param {boolean} recordLastDrawerOpenState
     * @returns {boolean}
     */
    const applyDrawerToggle = (side, explicitOpen, recordLastDrawerOpenState) => {
        if (isDisposed() || !isValidDrawerSide(side)) {
            return false;
        }
        if (externalDrawerMirror !== null) {
            if (!externalDrawerMirror.availability[side]) {
                return false;
            }
            const command =
                explicitOpen === null
                    ? { shellToggle: recordLastDrawerOpenState, side, type: /** @type {const} */ ("toggle") }
                    : {
                          open: Boolean(explicitOpen),
                          shellToggle: recordLastDrawerOpenState,
                          side,
                          type: /** @type {const} */ ("set-open"),
                      };
            externalDrawerMirror.onCommand(command);
            return true;
        }
        if (drawerViews[side].length === 0) {
            return false;
        }
        const openKey = DRAWER_SIDE_CONFIG[side].openKey;
        const nextOpen = explicitOpen === null ? !drawerState[openKey] : Boolean(explicitOpen);
        const patch = { [openKey]: nextOpen };
        const isSideDrawer = side === "left" || side === "right";
        if (nextOpen && isSideDrawer) {
            const nextLeftOpen = side === "left" ? true : drawerViews.left.length > 0 && drawerState.leftOpen;
            const nextRightOpen = side === "right" ? true : drawerViews.right.length > 0 && drawerState.rightOpen;
            const { leftWidth, rightWidth } = computeClampedDrawerWidths(drawerState);
            if (shouldUseOverlaySideDrawers(nextLeftOpen, nextRightOpen, leftWidth, rightWidth)) {
                const oppositeSide = side === "left" ? "right" : "left";
                const oppositeKey = DRAWER_SIDE_CONFIG[oppositeSide].openKey;
                if (drawerViews[oppositeSide].length > 0 && drawerState[oppositeKey]) {
                    patch[oppositeKey] = false;
                }
            }
        }
        drawerState = { ...drawerState, ...patch };
        callbacks.onDrawerStateChange(
            patch,
            recordLastDrawerOpenState ? { recordLastDrawerOpenState: true } : undefined
        );
        if (!isMountingPlugin()) {
            const wasOverlayActive = lastOverlayScrimActive;
            syncDrawerLayoutMode();
            if (nextOpen && lastOverlayScrimActive && wasOverlayActive && isSideDrawer) {
                focusOverlayDrawerElement(drawersBySide[side].root);
            }
        }
        return true;
    };

    /**
     * @param {WindowDrawerSide} side
     * @param {boolean | null} [explicitOpen]
     * @returns {boolean}
     */
    const toggleDrawer = (side, explicitOpen = null) =>
        applyDrawerToggle(side, explicitOpen, true);

    const closeOverlayDrawers = () => {
        if (isDisposed() || root.dataset.drawerMode !== "overlay") {
            return false;
        }
        const stateSource = externalDrawerMirror !== null ? externalDrawerMirror.state : drawerState;
        let closedAny = false;
        for (const side of SIDE_DRAWERS) {
            if (stateSource[DRAWER_SIDE_CONFIG[side].openKey] && toggleDrawer(side, false)) {
                closedAny = true;
            }
        }
        return closedAny;
    };

    overlayScrim.addEventListener(
        "pointerdown",
        (event) => {
            event.preventDefault();
        },
        { signal }
    );
    overlayScrim.addEventListener(
        "click",
        () => {
            closingViaOverlayScrim = true;
            try {
                closeOverlayDrawers();
            } finally {
                closingViaOverlayScrim = false;
            }
        },
        { signal }
    );
    root.addEventListener("keydown", handleRootOverlayKeyDown, { signal });
    for (const side of SIDE_DRAWERS) {
        const drawerRoot = drawersBySide[side].root;
        drawerRoot.addEventListener("keydown", (event) => handleOverlayDrawerKeyDown(drawerRoot, event), {
            signal,
        });
    }
    const setDrawerHeightLive = (nextHeightPx) => {
        const currentHeightPx = getGeometry().height;
        const maxByWindow =
            currentHeightPx > 0
                ? Math.max(
                      DRAWER_MIN_HEIGHT_PX,
                      Math.min(DRAWER_MAX_HEIGHT_PX, currentHeightPx - MIN_CENTER_SURFACE_HEIGHT_PX)
                  )
                : DRAWER_MAX_HEIGHT_PX;
        const clamped = clampFiniteNumber(
            nextHeightPx,
            DRAWER_MIN_HEIGHT_PX,
            maxByWindow,
            DEFAULT_BOTTOM_DRAWER_HEIGHT_PX
        );
        if (drawerState.bottomHeightPx !== clamped) {
            drawerState.bottomHeightPx = clamped;
            setDrawerCssMetric("bottom", clamped);
        }
        return clamped;
    };

    const setDrawerWidthLive = (side, nextWidthPx) => {
        const currentWidthPx = getGeometry().width;
        const isLeft = side === "left";
        let maxAllowedWidth = DRAWER_MAX_WIDTH_PX;
        if (root.dataset.drawerMode !== "overlay" && currentWidthPx > 0) {
            const oppositeSide = isLeft ? "right" : "left";
            const oppositeOpen =
                drawerViews[oppositeSide].length > 0 &&
                drawerState[DRAWER_SIDE_CONFIG[oppositeSide].openKey];
            const oppositeWidth = oppositeOpen
                ? clampDrawerWidth(
                      isLeft ? drawerState.rightWidthPx : drawerState.leftWidthPx,
                      isLeft ? DEFAULT_RIGHT_DRAWER_WIDTH_PX : DEFAULT_LEFT_DRAWER_WIDTH_PX
                  )
                : 0;
            const centerBudget = currentWidthPx - MIN_CENTER_SURFACE_WIDTH_PX - oppositeWidth;
            maxAllowedWidth = Math.max(
                DRAWER_MIN_WIDTH_PX,
                Math.min(DRAWER_MAX_WIDTH_PX, centerBudget)
            );
        }
        const clamped = clampDrawerWidth(
            nextWidthPx,
            isLeft ? DEFAULT_LEFT_DRAWER_WIDTH_PX : DEFAULT_RIGHT_DRAWER_WIDTH_PX,
            maxAllowedWidth
        );
        if (side === "left" || side === "right") {
            const widthKey = isLeft ? "leftWidthPx" : "rightWidthPx";
            if (drawerState[widthKey] !== clamped) {
                drawerState[widthKey] = clamped;
                setDrawerCssMetric(side, clamped);
                syncDrawerTabLayout(side, Math.max(0, clamped - 1));
                if (!drawersBySide.bottom.root.hidden && drawerViews.bottom.length > 1) {
                    syncDrawerTabLayout("bottom", resolveFallbackDrawerInnerWidth("bottom"));
                }
            }
        }
        return clamped;
    };

    const handleDrawerResizeHandleKeyDown = (side, event) => {
        if (
            isDisposed() ||
            event.defaultPrevented ||
            event.altKey ||
            event.ctrlKey ||
            event.metaKey
        ) {
            return;
        }
        const keyName = String(event.key ?? "");
        const step = event.shiftKey
            ? DRAWER_KEYBOARD_RESIZE_LARGE_STEP_PX
            : DRAWER_KEYBOARD_RESIZE_STEP_PX;
        const sideConfig = DRAWER_SIDE_CONFIG[side];
        const currentSizePx =
            typeof drawerState[sideConfig.sizeKey] === "number" &&
            Number.isFinite(drawerState[sideConfig.sizeKey])
                ? drawerState[sideConfig.sizeKey]
                : sideConfig.defaultSizePx;
        /** @type {number | null} */
        let targetSizePx = null;
        if (keyName === "Enter" || keyName === "0") {
            targetSizePx = sideConfig.defaultSizePx;
        } else if (side === "left") {
            if (keyName === "ArrowRight") {
                targetSizePx = currentSizePx + step;
            } else if (keyName === "ArrowLeft") {
                targetSizePx = currentSizePx - step;
            }
        } else if (side === "right") {
            if (keyName === "ArrowLeft") {
                targetSizePx = currentSizePx + step;
            } else if (keyName === "ArrowRight") {
                targetSizePx = currentSizePx - step;
            }
        } else if (side === "bottom") {
            if (keyName === "ArrowUp") {
                targetSizePx = currentSizePx + step;
            } else if (keyName === "ArrowDown") {
                targetSizePx = currentSizePx - step;
            }
        }
        if (targetSizePx === null) {
            return;
        }
        event.preventDefault();
        event.stopPropagation?.();
        const clampedSizePx =
            side === "bottom"
                ? setDrawerHeightLive(targetSizePx)
                : setDrawerWidthLive(side, targetSizePx);
        callbacks.onDrawerStateChange({ [sideConfig.sizeKey]: clampedSizePx });
    };

    const cancelPendingDrawerResizeFrame = () => {
        pendingResizeWidths.clear();
        if (drawerResizeFrameId !== null) {
            const cancelFrame =
                documentObject.defaultView?.cancelAnimationFrame ?? globalThis.cancelAnimationFrame;
            if (typeof cancelFrame === "function") {
                cancelFrame(drawerResizeFrameId);
            }
            drawerResizeFrameId = null;
        }
    };

    const flushPendingDrawerResizeSides = () => {
        drawerResizeFrameId = null;
        if (isDisposed() || pendingResizeWidths.size === 0) {
            pendingResizeWidths.clear();
            return;
        }
        const entriesToSync = [...pendingResizeWidths.entries()];
        pendingResizeWidths.clear();
        for (const [side, widthPx] of entriesToSync) {
            if (!drawersBySide[side].root.hidden && drawerViews[side].length > 1) {
                syncDrawerTabLayout(side, widthPx);
            }
        }
    };

    for (const side of DRAWER_SIDES) {
        resizeHandlesBySide[side].addEventListener(
            "pointerdown",
            (event) => {
                if (event.button === 0) {
                    callbacks.onStartDrawerResize(event, side);
                }
            },
            { signal }
        );
        resizeHandlesBySide[side].addEventListener(
            "keydown",
            (event) => handleDrawerResizeHandleKeyDown(side, event),
            { signal }
        );
        drawersBySide[side].tabs.addEventListener(
            "click",
            (event) => {
                if (isDisposed()) {
                    return;
                }
                const target = /** @type {{ closest?: (selector: string) => Element | null } | null} */ (
                    event.target ?? null
                );
                const tabButton = /** @type {HTMLElement | null} */ (
                    target?.closest?.(".tile-drawer-tab[data-drawer-view-id]") ?? null
                );
                const nextViewId = tabButton?.dataset.drawerViewId ?? "";
                if (!tabButton || nextViewId.length === 0) {
                    return;
                }
                const activeKey = DRAWER_SIDE_CONFIG[side].activeKey;
                drawerState[activeKey] = nextViewId;
                callbacks.onDrawerStateChange({ [activeKey]: nextViewId });
                syncDrawerLayoutMode();
            },
            { signal }
        );
    }

    /** @type {Map<HTMLElement, WindowDrawerSide>} */
    const sideByDrawerRoot = new Map([
        [drawersBySide.left.root, "left"],
        [drawersBySide.right.root, "right"],
        [drawersBySide.bottom.root, "bottom"],
    ]);

    const ensureDrawerResizeObserver = () => {
        if (drawerResizeObserver !== null) {
            return drawerResizeObserver;
        }
        const ResizeObserverCtor = documentObject.defaultView?.ResizeObserver;
        if (typeof ResizeObserverCtor !== "function") {
            return null;
        }
        drawerResizeObserver = new ResizeObserverCtor((entries) => {
            if (isDisposed()) {
                return;
            }
            if (Array.isArray(entries) && entries.length > 0) {
                for (const entry of entries) {
                    const matchedSide = sideByDrawerRoot.get(
                        /** @type {HTMLElement} */ (entry?.target)
                    );
                    if (
                        matchedSide !== undefined &&
                        !drawersBySide[matchedSide].root.hidden &&
                        drawerViews[matchedSide].length > 1
                    ) {
                        const rawWidth = entry?.contentRect?.width;
                        const contentWidthPx =
                            typeof rawWidth === "number" &&
                            Number.isFinite(rawWidth) &&
                            rawWidth > 0
                                ? rawWidth
                                : null;
                        pendingResizeWidths.set(matchedSide, contentWidthPx);
                    }
                }
            } else {
                for (const side of DRAWER_SIDES) {
                    if (!drawersBySide[side].root.hidden && drawerViews[side].length > 1) {
                        pendingResizeWidths.set(side, null);
                    }
                }
            }
            if (pendingResizeWidths.size === 0) {
                return;
            }
            const requestFrame =
                documentObject.defaultView?.requestAnimationFrame ??
                globalThis.requestAnimationFrame;
            if (typeof requestFrame === "function") {
                if (drawerResizeFrameId === null) {
                    drawerResizeFrameId = requestFrame(flushPendingDrawerResizeSides);
                }
            } else {
                flushPendingDrawerResizeSides();
            }
        });
        return drawerResizeObserver;
    };

    const syncDrawerResizeObservation = (side) => {
        const shouldObserve = !isDisposed() && drawerViews[side].length > 1;
        if (shouldObserve) {
            if (!observedResizeSides[side]) {
                const observer = ensureDrawerResizeObserver();
                if (observer !== null) {
                    observer.observe(drawersBySide[side].root);
                    observedResizeSides[side] = true;
                }
            }
            return;
        }
        if (observedResizeSides[side]) {
            observedResizeSides[side] = false;
            pendingResizeWidths.delete(side);
            if (drawerResizeObserver !== null) {
                if (typeof drawerResizeObserver.unobserve === "function") {
                    drawerResizeObserver.unobserve(drawersBySide[side].root);
                }
                if (
                    !observedResizeSides.left &&
                    !observedResizeSides.right &&
                    !observedResizeSides.bottom
                ) {
                    drawerResizeObserver.disconnect();
                    drawerResizeObserver = null;
                }
            }
        }
    };

    return {
        activateDrawerView(side, viewId) {
            if (isDisposed() || !isValidDrawerSide(side)) {
                return;
            }
            const normalizedViewId = sanitizeDrawerViewId(viewId);
            if (normalizedViewId === null) {
                return;
            }
            if (externalDrawerMirror !== null) {
                externalDrawerMirror.onCommand({ side, type: "activate-view", viewId: normalizedViewId });
                return;
            }
            const activeKey = DRAWER_SIDE_CONFIG[side].activeKey;
            drawerState[activeKey] = normalizedViewId;
            callbacks.onDrawerStateChange({ [activeKey]: normalizedViewId });
            if (!isMountingPlugin()) {
                syncDrawerLayoutMode();
            }
        },
        closeOverlayDrawers,
        dispose() {
            externalDrawerMirror = null;
            preOverlayDrawerFocus = null;
            cancelPendingDrawerResizeFrame();
            if (drawerResizeObserver !== null) {
                drawerResizeObserver.disconnect();
                drawerResizeObserver = null;
            }
            observedResizeSides.left = false;
            observedResizeSides.right = false;
            observedResizeSides.bottom = false;
            for (const side of DRAWER_SIDES) {
                drawerViews[side].length = 0;
                drawerViewsVersion[side] += 1;
                disposeDrawerSide(side);
            }
        },
        focusActiveOverlayDrawer() {
            if (isDisposed() || !lastOverlayScrimActive) {
                return false;
            }
            const activeDrawerRoot = getActiveOverlayDrawerRoot();
            if (!activeDrawerRoot) {
                return false;
            }
            focusOverlayDrawerElement(activeDrawerRoot);
            return true;
        },
        getDrawerAvailability: () =>
            externalDrawerMirror !== null
                ? { ...externalDrawerMirror.availability }
                : {
                      bottom: drawerViews.bottom.length > 0,
                      left: drawerViews.left.length > 0,
                      right: drawerViews.right.length > 0,
                  },
        getDrawerState: () =>
            externalDrawerMirror !== null
                ? { ...drawerState, ...externalDrawerMirror.state }
                : { ...drawerState },
        registerDrawerView(side, spec) {
            const rawId = typeof spec?.id === "string" ? spec.id.trim() : "";
            const viewId =
                rawId.length <= MAX_DRAWER_VIEW_ID_LENGTH ? sanitizeDrawerViewId(rawId) : null;
            const list = isValidDrawerSide(side) ? drawerViews[side] : null;
            if (
                isDisposed() || !list || !spec || viewId === null ||
                typeof spec.mount !== "function" || list.length >= MAX_DRAWER_VIEWS_PER_SIDE ||
                list.some((entry) => entry.id === viewId)
            ) {
                return () => {};
            }
            const entry = {
                default: Boolean(spec.default),
                icon: spec.icon ?? "folder",
                id: viewId,
                mount: spec.mount,
                onActivate: typeof spec.onActivate === "function" ? spec.onActivate : undefined,
                order: Number.isFinite(spec.order) ? spec.order : 100,
                title: sanitizeLabel(spec.title, MAX_TITLE_LENGTH, viewId),
            };
            list.push(entry);
            list.sort((left, right) => {
                const orderDiff = (left.order ?? 100) - (right.order ?? 100);
                return orderDiff !== 0 ? orderDiff : left.id.localeCompare(right.id);
            });
            drawerViewsVersion[side] += 1;
            syncDrawerResizeObservation(side);
            if (!isMountingPlugin()) {
                syncDrawerLayoutMode();
            }
            let removed = false;
            return () => {
                if (removed || isDisposed()) {
                    return;
                }
                removed = true;
                const index = list.indexOf(entry);
                if (index >= 0) {
                    list.splice(index, 1);
                    drawerViewsVersion[side] += 1;
                    syncDrawerResizeObservation(side);
                    disposeSingleDrawerView(side, viewId);
                    if (!isDisposed() && !isMountingPlugin()) {
                        syncDrawerLayoutMode();
                    }
                }
            };
        },
        setDrawerHeightLive,
        setDrawerOpen(side, open) {
            if (!isDisposed() && isValidDrawerSide(side)) {
                applyDrawerToggle(side, Boolean(open), false);
            }
        },
        setDrawerWidthLive,
        setExternalDrawerMirror(mirrorConfig) {
            if (isDisposed()) {
                return;
            }
            externalDrawerMirror = mirrorConfig;
            syncDrawerLayoutMode();
        },
        syncDrawerLayoutMode,
        syncRecordDrawerState(nextDrawerState) {
            if (isDisposed()) {
                return;
            }
            if (
                nextDrawerState === lastSyncedDrawerStateRef &&
                areDrawerStatesEqual(lastSyncedRecordDrawerState, nextDrawerState)
            ) {
                return;
            }
            lastSyncedDrawerStateRef = nextDrawerState;
            const mergedDrawerState = {
                ...nextDrawerState,
                bottomHeightPx:
                    nextDrawerState.bottomHeightPx === lastSyncedRecordDrawerState.bottomHeightPx
                        ? drawerState.bottomHeightPx
                        : nextDrawerState.bottomHeightPx,
                leftWidthPx:
                    nextDrawerState.leftWidthPx === lastSyncedRecordDrawerState.leftWidthPx
                        ? drawerState.leftWidthPx
                        : nextDrawerState.leftWidthPx,
                rightWidthPx:
                    nextDrawerState.rightWidthPx === lastSyncedRecordDrawerState.rightWidthPx
                        ? drawerState.rightWidthPx
                        : nextDrawerState.rightWidthPx,
            };
            lastSyncedRecordDrawerState = { ...nextDrawerState };
            if (!areDrawerStatesEqual(drawerState, mergedDrawerState)) {
                drawerState = mergedDrawerState;
                syncDrawerLayoutMode();
            }
        },
        toggleDrawer,
    };
}

function buildDrawerDom(documentObject, side) {
    const root = documentObject.createElement("aside");
    root.className = `tile-drawer tile-drawer-${side}`;
    root.tabIndex = -1;
    root.hidden = true;

    const tabs = documentObject.createElement("div");
    tabs.className = "tile-drawer-tabs";
    tabs.setAttribute("role", "tablist");

    const body = documentObject.createElement("div");
    body.className = "tile-drawer-body";

    root.append(tabs, body);
    return {
        body,
        lastTabMode: "",
        lastTabSignature: "",
        lastTabStructureSignature: "",
        measuredFullWidthPx: /** @type {number | null} */ (null),
        root,
        tabs,
    };
}

function buildDrawerResizeHandle(documentObject, side) {
    const handle = documentObject.createElement("div");
    handle.className = `tile-drawer-resize-handle tile-drawer-resize-${side}`;
    handle.setAttribute("role", "separator");
    handle.setAttribute("aria-orientation", side === "bottom" ? "horizontal" : "vertical");
    handle.setAttribute("aria-label", `Resize ${side} drawer`);
    handle.setAttribute(
        "aria-valuemin",
        String(side === "bottom" ? DRAWER_MIN_HEIGHT_PX : DRAWER_MIN_WIDTH_PX)
    );
    handle.setAttribute(
        "aria-valuemax",
        String(side === "bottom" ? DRAWER_MAX_HEIGHT_PX : DRAWER_MAX_WIDTH_PX)
    );
    handle.tabIndex = 0;
    handle.hidden = true;
    return handle;
}

function estimateFullTabsWidthPx(views) {
    let totalWidth = DRAWER_TAB_BAR_HORIZONTAL_PADDING_PX + DRAWER_TAB_FIT_BUFFER_PX;
    for (const view of views) {
        totalWidth +=
            DRAWER_TAB_ESTIMATED_CHROME_PX + view.title.length * DRAWER_TAB_ESTIMATED_CHAR_PX;
    }
    if (views.length > 1) {
        totalWidth += (views.length - 1) * DRAWER_TAB_GAP_PX;
    }
    return Math.ceil(totalWidth);
}

function invokeDrawerCleanup(entry, reportError, side, viewId) {
    if (typeof entry.cleanup === "function") {
        try {
            const result = entry.cleanup();
            if (
                result !== null &&
                result !== undefined &&
                typeof (/** @type {{ then?: unknown }} */ (result)).then === "function"
            ) {
                void Promise.resolve(result).catch((error) => {
                    reportError(`drawer.cleanup_async:${side}:${viewId}`, error);
                });
            }
        } catch (error) {
            reportError(`drawer.cleanup:${side}:${viewId}`, error);
        }
    }
}

function measureDrawerTabsFullWidth(tabsElement) {
    tabsElement.dataset.tabMeasure = "true";
    try {
        let totalWidth = DRAWER_TAB_BAR_HORIZONTAL_PADDING_PX + DRAWER_TAB_FIT_BUFFER_PX;
        let measuredCount = 0;
        for (const child of tabsElement.children) {
            const rectWidth = Number(child.getBoundingClientRect?.().width) || 0;
            const buttonWidth = rectWidth > 0 ? rectWidth : Number(/** @type {HTMLElement} */ (child).offsetWidth) || 0;
            if (buttonWidth > 0) {
                totalWidth += buttonWidth;
                measuredCount += 1;
            }
        }
        if (measuredCount === 0) {
            return 0;
        }
        if (measuredCount > 1) {
            totalWidth += (measuredCount - 1) * DRAWER_TAB_GAP_PX;
        }
        return Math.ceil(totalWidth);
    } finally {
        delete tabsElement.dataset.tabMeasure;
    }
}

function renderDrawerTabBar(documentObject, drawerDom, views, activeId) {
    const structureSignature =
        views.length <= 1
            ? "single"
            : views.map((view) => `${view.id}:${view.title}:${view.icon ?? "folder"}`).join("\u001f");
    const signature = views.length <= 1 ? "single" : `${activeId ?? ""}|${structureSignature}`;
    if (drawerDom.lastTabSignature === signature) {
        return;
    }
    drawerDom.lastTabSignature = signature;
    drawerDom.tabs.hidden = views.length <= 1;
    if (views.length <= 1) {
        drawerDom.lastTabStructureSignature = "single";
        drawerDom.lastTabMode = "";
        drawerDom.measuredFullWidthPx = null;
        delete drawerDom.tabs.dataset.tabMode;
        drawerDom.tabs.replaceChildren();
        return;
    }
    if (drawerDom.lastTabStructureSignature === structureSignature) {
        for (const button of drawerDom.tabs.querySelectorAll(".tile-drawer-tab")) {
            const viewId = button.getAttribute("data-drawer-view-id");
            const isSelected = viewId === activeId;
            button.setAttribute("aria-selected", String(isSelected));
            button.setAttribute("tabindex", isSelected ? "0" : "-1");
        }
        return;
    }
    drawerDom.lastTabStructureSignature = structureSignature;
    drawerDom.lastTabMode = "";
    drawerDom.measuredFullWidthPx = null;
    const fragment = documentObject.createDocumentFragment();
    for (const view of views) {
        const isSelected = view.id === activeId;
        const button = documentObject.createElement("button");
        button.type = "button";
        button.className = "tile-drawer-tab";
        button.setAttribute("role", "tab");
        button.setAttribute("aria-selected", String(isSelected));
        button.setAttribute("aria-label", view.title);
        button.setAttribute("data-drawer-view-id", view.id);
        button.setAttribute("tabindex", isSelected ? "0" : "-1");
        button.title = view.title;
        const label = documentObject.createElement("span");
        label.className = "tile-drawer-tab-label";
        label.textContent = view.title;
        button.append(
            createShellIcon(documentObject, view.icon ?? "folder", "ui-icon-xs"),
            label
        );
        fragment.appendChild(button);
    }
    drawerDom.tabs.replaceChildren(fragment);
}

function resolveDrawerTabKeyIndex(totalCount, currentIndex, keyName) {
    if (keyName === "Home") {
        return 0;
    }
    if (keyName === "End") {
        return totalCount - 1;
    }
    const baseIndex = currentIndex >= 0 ? currentIndex : 0;
    const step = keyName === "ArrowRight" ? 1 : -1;
    return (baseIndex + step + totalCount) % totalCount;
}
