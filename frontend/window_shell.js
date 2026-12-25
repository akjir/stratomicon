// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Per-window mini-shell component ("Window as a Shell").
 *
 * Supplies an isolated stacking context (`isolation: isolate`), Hyprland hover-reveal or pinned
 * header chrome, opt-in Left/Right/Bottom drawers with multi-view icon tabs, container-width
 * docked vs overlay drawer adaptation, internal drawer resize handles, `onBeforeClose` &
 * `onExternalFileDrop` hooks, external iframe drawer mirroring, and a frozen `WindowShellApi`.
 */

import { createShellIcon } from "./shell_icons.js";
import {
    DRAWER_MAX_WIDTH_PX,
    DRAWER_MIN_WIDTH_PX,
    MAX_DRAWER_VIEWS_PER_SIDE,
    WINDOW_COMPACT_THRESHOLD_PX,
    WINDOW_WIDE_THRESHOLD_PX,
    clampFiniteNumber,
} from "./tile_types.js";

const MIN_CENTER_SURFACE_WIDTH_PX = 250;

/**
 * Creates one mounted Window Shell DOM frame and frozen plugin capability handle.
 * @param {{ callbacks: { onClose: (windowId: string) => void, onDrawerStateChange: (windowId: string, patch: Record<string, unknown>) => void, onFocus: (windowId: string) => void, onOpenActionMenu: (windowId: string, anchorElement: HTMLElement) => void, onStartDrawerResize: (event: PointerEvent, windowId: string, side: "left" | "right") => void, onStartWindowDrag: (event: PointerEvent, windowId: string) => void, onToggleMaximize: (windowId: string) => void, onUpdateMeta: (windowId: string, patch: Record<string, unknown>) => void }, documentObject: Document, record: TileWindowRecord }} options Shell construction options.
 * @returns {MountedWindowShell}
 */
export function createWindowShell(options) {
    const { callbacks, documentObject, record } = options;
    const windowId = record.windowId;
    const abortController = new AbortController();

    /** @type {{ bottom: Array<WindowDrawerViewSpec>, left: Array<WindowDrawerViewSpec>, right: Array<WindowDrawerViewSpec> }} */
    const drawerViews = { bottom: [], left: [], right: [] };
    /** @type {{ bottom: (() => void) | null, left: (() => void) | null, right: (() => void) | null }} */
    const mountedDrawerCleanups = { bottom: null, left: null, right: null };
    /** @type {{ bottom: string | null, left: string | null, right: string | null }} */
    const mountedDrawerViewIds = { bottom: null, left: null, right: null };
    /** @type {Set<() => Promise<boolean> | boolean>} */
    const beforeCloseGuards = new Set();
    /** @type {Set<(event: ExternalFileDropEvent) => void>} */
    const externalFileDropHandlers = new Set();

    /** @type {{ availability: { bottom: boolean, left: boolean, right: boolean }, onCommand: (command: { open?: boolean, side: "left" | "right" | "bottom", type: "set-open" | "toggle" | "activate-view", viewId?: string }) => void, state: { bottomOpen: boolean, leftOpen: boolean, rightOpen: boolean } } | null} */
    let externalDrawerMirror = null;

    let drawerState = { ...record.drawerState };
    let lastSyncedRecordDrawerState = { ...record.drawerState };
    let currentWidthPx = 800;
    let currentHeightPx = 600;
    let headerMode = "hover-reveal";
    let isMaximized = false;
    let isDisposed = false;
    let isMountingPlugin = false;
    let hasAppliedGeometry = false;
    let lastLeftPx = Number.NaN;
    let lastTopPx = Number.NaN;
    let lastWidthPx = -1;
    let lastHeightPx = -1;
    let lastSizeClass = "wide";
    let lastFocused = false;
    let lastHidden = false;
    let lastTitle = record.title;
    let lastDirty = Boolean(record.dirty);
    /** @type {(() => unknown) | null} */
    let pluginCleanup = null;

    const root = documentObject.createElement("section");
    root.className = "tile-window";
    root.dataset.windowId = windowId;
    root.dataset.pluginId = record.pluginId;
    root.dataset.typeId = record.typeId;
    root.dataset.focused = "false";
    root.dataset.headerMode = headerMode;
    root.dataset.sizeClass = "wide";
    root.setAttribute("role", "region");
    root.setAttribute("aria-label", record.title);

    const hoverSensor = documentObject.createElement("div");
    hoverSensor.className = "tile-window-hover-sensor";
    hoverSensor.setAttribute("aria-hidden", "true");

    const header = documentObject.createElement("header");
    header.className = "tile-window-header";

    const dragHandle = documentObject.createElement("div");
    dragHandle.className = "tile-window-drag-zone";
    dragHandle.title = "Drag to tile or swap (double-click to maximize; Alt+drag anywhere)";

    const gripIcon = createShellIcon(documentObject, "grip", "ui-icon-xs tile-window-grip");
    const leftDrawerToggle = createHeaderIconButton(
        documentObject,
        "panel-left",
        "Toggle left drawer (Ctrl+[ / Alt+[)",
        "tile-window-drawer-btn tile-window-left-toggle"
    );
    leftDrawerToggle.hidden = true;

    const titleIconSlot = documentObject.createElement("span");
    titleIconSlot.className = "tile-window-icon-slot";
    titleIconSlot.appendChild(createShellIcon(documentObject, record.icon, "ui-icon-xs"));

    const titleLabel = documentObject.createElement("span");
    titleLabel.className = "tile-window-title";
    titleLabel.textContent = record.title;

    const dirtyDot = documentObject.createElement("span");
    dirtyDot.className = "tile-window-dirty-dot";
    dirtyDot.title = "Unsaved changes";
    dirtyDot.hidden = !record.dirty;

    const headerBadge = documentObject.createElement("span");
    headerBadge.className = "tile-window-header-badge";
    headerBadge.hidden = true;

    dragHandle.append(gripIcon, titleIconSlot, titleLabel, dirtyDot, headerBadge);

    const pluginActionsHost = documentObject.createElement("div");
    pluginActionsHost.className = "tile-window-plugin-actions";

    const headerControls = documentObject.createElement("div");
    headerControls.className = "tile-window-controls";

    const rightDrawerToggle = createHeaderIconButton(
        documentObject,
        "panel-right",
        "Toggle right drawer (Ctrl+] / Alt+])",
        "tile-window-drawer-btn tile-window-right-toggle"
    );
    rightDrawerToggle.hidden = true;

    const bottomDrawerToggle = createHeaderIconButton(
        documentObject,
        "panel-bottom",
        "Toggle bottom drawer",
        "tile-window-drawer-btn tile-window-bottom-toggle"
    );
    bottomDrawerToggle.hidden = true;

    const actionsMenuButton = createHeaderIconButton(
        documentObject,
        "more-vertical",
        "Window actions",
        "tile-window-menu-btn"
    );

    const maximizeButton = createHeaderIconButton(
        documentObject,
        "maximize",
        "Toggle maximum mode (Ctrl+M)",
        "tile-window-max-btn"
    );

    const closeButton = createHeaderIconButton(
        documentObject,
        "close",
        "Close window (Ctrl+Shift+W)",
        "tile-window-close-btn"
    );

    headerControls.append(
        rightDrawerToggle,
        bottomDrawerToggle,
        actionsMenuButton,
        maximizeButton,
        closeButton
    );
    header.append(leftDrawerToggle, dragHandle, pluginActionsHost, headerControls);

    const body = documentObject.createElement("div");
    body.className = "tile-window-body";

    const leftDrawer = buildDrawerDom(documentObject, "left");
    const leftResizeHandle = buildDrawerResizeHandle(documentObject, "left");

    const centerColumn = documentObject.createElement("div");
    centerColumn.className = "tile-window-center-column";

    const surface = documentObject.createElement("div");
    surface.className = "tile-window-surface";

    const bottomDrawer = buildDrawerDom(documentObject, "bottom");

    centerColumn.append(surface, bottomDrawer.root);

    const rightResizeHandle = buildDrawerResizeHandle(documentObject, "right");
    const rightDrawer = buildDrawerDom(documentObject, "right");

    const overlayScrim = documentObject.createElement("div");
    overlayScrim.className = "tile-drawer-scrim";
    overlayScrim.hidden = true;

    body.append(
        leftDrawer.root,
        leftResizeHandle,
        centerColumn,
        rightResizeHandle,
        rightDrawer.root,
        overlayScrim
    );

    root.append(hoverSensor, header, body);

    const drawersBySide = {
        bottom: bottomDrawer,
        left: leftDrawer,
        right: rightDrawer,
    };

    const computeClampedDrawerWidths = (state) => ({
        leftWidth: clampFiniteNumber(
            state.leftWidthPx,
            DRAWER_MIN_WIDTH_PX,
            DRAWER_MAX_WIDTH_PX,
            228
        ),
        rightWidth: clampFiniteNumber(
            state.rightWidthPx,
            DRAWER_MIN_WIDTH_PX,
            DRAWER_MAX_WIDTH_PX,
            236
        ),
    });

    const shouldUseOverlaySideDrawers = (leftOpen, rightOpen, leftWidth, rightWidth) => {
        const openSideWidthSum = (leftOpen ? leftWidth : 0) + (rightOpen ? rightWidth : 0);
        const canDockBoth =
            currentWidthPx >= WINDOW_WIDE_THRESHOLD_PX &&
            currentWidthPx - openSideWidthSum >= MIN_CENTER_SURFACE_WIDTH_PX;
        const canDockSingle =
            currentWidthPx >= WINDOW_COMPACT_THRESHOLD_PX &&
            currentWidthPx - Math.max(leftOpen ? leftWidth : 0, rightOpen ? rightWidth : 0) >=
                MIN_CENTER_SURFACE_WIDTH_PX;
        return (
            currentWidthPx < WINDOW_COMPACT_THRESHOLD_PX ||
            (leftOpen && rightOpen && !canDockBoth) ||
            ((leftOpen || rightOpen) && !canDockSingle)
        );
    };

    const syncDrawerLayoutMode = () => {
        if (externalDrawerMirror !== null) {
            const avail = externalDrawerMirror.availability;
            const extState = externalDrawerMirror.state;
            leftDrawerToggle.hidden = !avail.left;
            rightDrawerToggle.hidden = !avail.right;
            bottomDrawerToggle.hidden = !avail.bottom;
            leftDrawerToggle.setAttribute("aria-pressed", String(Boolean(avail.left && extState.leftOpen)));
            rightDrawerToggle.setAttribute("aria-pressed", String(Boolean(avail.right && extState.rightOpen)));
            bottomDrawerToggle.setAttribute(
                "aria-pressed",
                String(Boolean(avail.bottom && extState.bottomOpen))
            );
            leftDrawer.root.hidden = true;
            rightDrawer.root.hidden = true;
            bottomDrawer.root.hidden = true;
            leftResizeHandle.hidden = true;
            rightResizeHandle.hidden = true;
            overlayScrim.hidden = true;
            const mirrorDrawerMode =
                /** @type {{ drawerMode?: string }} */ (externalDrawerMirror).drawerMode;
            const mirrorOverlay =
                mirrorDrawerMode === "overlay"
                    ? true
                    : mirrorDrawerMode === "docked"
                      ? false
                      : currentWidthPx < WINDOW_COMPACT_THRESHOLD_PX ||
                        (avail.left &&
                            extState.leftOpen &&
                            avail.right &&
                            extState.rightOpen &&
                            currentWidthPx < WINDOW_WIDE_THRESHOLD_PX);
            root.dataset.drawerMode = mirrorOverlay ? "overlay" : "docked";
            return;
        }

        const hasLeft = drawerViews.left.length > 0;
        const hasRight = drawerViews.right.length > 0;
        const hasBottom = drawerViews.bottom.length > 0;

        leftDrawerToggle.hidden = !hasLeft;
        rightDrawerToggle.hidden = !hasRight;
        bottomDrawerToggle.hidden = !hasBottom;

        const leftOpen = hasLeft && drawerState.leftOpen;
        const rightOpen = hasRight && drawerState.rightOpen;
        const bottomOpen = hasBottom && drawerState.bottomOpen;

        leftDrawerToggle.setAttribute("aria-pressed", String(leftOpen));
        rightDrawerToggle.setAttribute("aria-pressed", String(rightOpen));
        bottomDrawerToggle.setAttribute("aria-pressed", String(bottomOpen));

        const { leftWidth, rightWidth } = computeClampedDrawerWidths(drawerState);
        const useOverlaySideDrawers = shouldUseOverlaySideDrawers(
            leftOpen,
            rightOpen,
            leftWidth,
            rightWidth
        );

        root.dataset.drawerMode = useOverlaySideDrawers ? "overlay" : "docked";
        root.style.setProperty("--tile-left-drawer-width", `${leftWidth}px`);
        root.style.setProperty("--tile-right-drawer-width", `${rightWidth}px`);
        root.style.setProperty("--tile-bottom-drawer-height", `${drawerState.bottomHeightPx}px`);

        leftDrawer.root.hidden = !leftOpen;
        rightDrawer.root.hidden = !rightOpen;
        bottomDrawer.root.hidden = !bottomOpen;

        leftResizeHandle.hidden = !leftOpen || useOverlaySideDrawers;
        rightResizeHandle.hidden = !rightOpen || useOverlaySideDrawers;
        overlayScrim.hidden = !(useOverlaySideDrawers && (leftOpen || rightOpen));

        syncMountedDrawerView("left", leftOpen);
        syncMountedDrawerView("right", rightOpen);
        syncMountedDrawerView("bottom", bottomOpen);
    };

    const syncMountedDrawerView = (side, isOpen) => {
        const list = drawerViews[side];
        const drawerDom = drawersBySide[side];
        const activeKey =
            side === "left"
                ? "activeLeftViewId"
                : side === "right"
                  ? "activeRightViewId"
                  : "activeBottomViewId";

        let activeId = drawerState[activeKey];
        if (!list.some((view) => view.id === activeId)) {
            activeId = list[0]?.id ?? null;
            drawerState[activeKey] = activeId;
        }

        renderDrawerTabBar(documentObject, drawerDom, list, activeId, (nextViewId) => {
            drawerState[activeKey] = nextViewId;
            callbacks.onDrawerStateChange(windowId, { [activeKey]: nextViewId });
            syncDrawerLayoutMode();
        });

        if (!isOpen || activeId === null) {
            return;
        }
        if (mountedDrawerViewIds[side] === activeId) {
            return;
        }
        disposeDrawerView(side);
        const viewSpec = list.find((view) => view.id === activeId);
        if (!viewSpec) {
            return;
        }
        mountedDrawerViewIds[side] = activeId;
        drawerDom.body.replaceChildren();
        const cleanup = viewSpec.mount(drawerDom.body, { signal: abortController.signal });
        mountedDrawerCleanups[side] = normalizeCleanup(cleanup);
        viewSpec.onActivate?.();
    };

    const disposeDrawerView = (side) => {
        if (typeof mountedDrawerCleanups[side] === "function") {
            try {
                mountedDrawerCleanups[side]();
            } catch {
                // Isolate plugin cleanup failures during drawer switch or close.
            }
        }
        mountedDrawerCleanups[side] = null;
        mountedDrawerViewIds[side] = null;
        drawersBySide[side].body.replaceChildren();
    };

    const toggleDrawer = (side, explicitOpen = null) => {
        if (externalDrawerMirror !== null) {
            if (!externalDrawerMirror.availability[side]) {
                return false;
            }
            if (explicitOpen === null) {
                externalDrawerMirror.onCommand({ side, type: "toggle" });
            } else {
                externalDrawerMirror.onCommand({
                    open: Boolean(explicitOpen),
                    side,
                    type: "set-open",
                });
            }
            return true;
        }
        if (drawerViews[side].length === 0) {
            return false;
        }
        const openKey =
            side === "left" ? "leftOpen" : side === "right" ? "rightOpen" : "bottomOpen";
        const nextOpen = explicitOpen === null ? !drawerState[openKey] : Boolean(explicitOpen);
        const patch = { [openKey]: nextOpen };
        if (nextOpen && (side === "left" || side === "right")) {
            const nextLeftOpen =
                side === "left" ? true : drawerViews.left.length > 0 && drawerState.leftOpen;
            const nextRightOpen =
                side === "right" ? true : drawerViews.right.length > 0 && drawerState.rightOpen;
            const { leftWidth, rightWidth } = computeClampedDrawerWidths(drawerState);
            if (shouldUseOverlaySideDrawers(nextLeftOpen, nextRightOpen, leftWidth, rightWidth)) {
                if (side === "left" && drawerState.rightOpen) {
                    patch.rightOpen = false;
                } else if (side === "right" && drawerState.leftOpen) {
                    patch.leftOpen = false;
                }
            }
        }
        drawerState = { ...drawerState, ...patch };
        callbacks.onDrawerStateChange(windowId, patch);
        if (!isMountingPlugin) {
            syncDrawerLayoutMode();
        }
        return true;
    };

    const setHeaderBadge = (text, tone = "info") => {
        if (isDisposed) {
            return;
        }
        const normalized = typeof text === "string" ? text.trim() : "";
        if (normalized.length === 0) {
            headerBadge.hidden = true;
            headerBadge.textContent = "";
            delete headerBadge.dataset.tone;
            callbacks.onUpdateMeta(windowId, { badge: null });
            return;
        }
        const safeTone =
            tone === "error" || tone === "warn" || tone === "success" ? tone : "info";
        headerBadge.textContent = normalized.slice(0, 32);
        headerBadge.dataset.tone = safeTone;
        headerBadge.hidden = false;
        callbacks.onUpdateMeta(windowId, { badge: { text: headerBadge.textContent, tone: safeTone } });
    };

    root.addEventListener(
        "pointerdown",
        (event) => {
            callbacks.onFocus(windowId);
            if (event.altKey && event.button === 0) {
                event.preventDefault();
                callbacks.onStartWindowDrag(event, windowId);
            }
        },
        { capture: true, signal: abortController.signal }
    );

    root.addEventListener(
        "focusin",
        () => {
            callbacks.onFocus(windowId);
        },
        { signal: abortController.signal }
    );

    dragHandle.addEventListener(
        "pointerdown",
        (event) => {
            if (event.button !== 0) {
                return;
            }
            callbacks.onFocus(windowId);
            callbacks.onStartWindowDrag(event, windowId);
        },
        { signal: abortController.signal }
    );

    dragHandle.addEventListener(
        "dblclick",
        (event) => {
            event.preventDefault();
            callbacks.onToggleMaximize(windowId);
        },
        { signal: abortController.signal }
    );

    leftDrawerToggle.addEventListener(
        "click",
        () => {
            toggleDrawer("left");
        },
        { signal: abortController.signal }
    );

    rightDrawerToggle.addEventListener(
        "click",
        () => {
            toggleDrawer("right");
        },
        { signal: abortController.signal }
    );

    bottomDrawerToggle.addEventListener(
        "click",
        () => {
            toggleDrawer("bottom");
        },
        { signal: abortController.signal }
    );

    actionsMenuButton.addEventListener(
        "click",
        (event) => {
            event.stopPropagation();
            callbacks.onOpenActionMenu(windowId, actionsMenuButton);
        },
        { signal: abortController.signal }
    );

    maximizeButton.addEventListener(
        "click",
        () => {
            callbacks.onToggleMaximize(windowId);
        },
        { signal: abortController.signal }
    );

    closeButton.addEventListener(
        "click",
        () => {
            callbacks.onClose(windowId);
        },
        { signal: abortController.signal }
    );

    overlayScrim.addEventListener(
        "click",
        () => {
            if (drawerState.leftOpen) {
                toggleDrawer("left", false);
            }
            if (drawerState.rightOpen) {
                toggleDrawer("right", false);
            }
        },
        { signal: abortController.signal }
    );

    leftResizeHandle.addEventListener(
        "pointerdown",
        (event) => {
            if (event.button === 0) {
                callbacks.onStartDrawerResize(event, windowId, "left");
            }
        },
        { signal: abortController.signal }
    );

    rightResizeHandle.addEventListener(
        "pointerdown",
        (event) => {
            if (event.button === 0) {
                callbacks.onStartDrawerResize(event, windowId, "right");
            }
        },
        { signal: abortController.signal }
    );

    /** @type {WindowShellApi} */
    const windowShellApi = Object.freeze({
        activateDrawerView(side, viewId) {
            if (isDisposed || !drawersBySide[side]) {
                return;
            }
            if (externalDrawerMirror !== null) {
                externalDrawerMirror.onCommand({ side, type: "activate-view", viewId });
                return;
            }
            const activeKey =
                side === "left"
                    ? "activeLeftViewId"
                    : side === "right"
                      ? "activeRightViewId"
                      : "activeBottomViewId";
            drawerState[activeKey] = viewId;
            callbacks.onDrawerStateChange(windowId, { [activeKey]: viewId });
            if (!isMountingPlugin) {
                syncDrawerLayoutMode();
            }
        },
        close() {
            if (!isDisposed) {
                callbacks.onClose(windowId);
            }
        },
        focus() {
            if (!isDisposed) {
                callbacks.onFocus(windowId);
            }
        },
        getMetrics: () => ({
            drawerMode:
                /** @type {"docked" | "overlay"} */ (
                    root.dataset.drawerMode === "overlay" ? "overlay" : "docked"
                ),
            height: currentHeightPx,
            sizeClass:
                /** @type {"compact" | "medium" | "wide"} */ (
                    root.dataset.sizeClass === "compact" || root.dataset.sizeClass === "medium"
                        ? root.dataset.sizeClass
                        : "wide"
                ),
            width: currentWidthPx,
        }),
        onBeforeClose(guard) {
            if (isDisposed || typeof guard !== "function") {
                return () => {};
            }
            beforeCloseGuards.add(guard);
            return () => beforeCloseGuards.delete(guard);
        },
        onExternalFileDrop(handler) {
            if (isDisposed || typeof handler !== "function") {
                return () => {};
            }
            externalFileDropHandlers.add(handler);
            return () => externalFileDropHandlers.delete(handler);
        },
        registerDrawerView(side, spec) {
            if (
                isDisposed ||
                !drawersBySide[side] ||
                !spec ||
                typeof spec.id !== "string" ||
                typeof spec.mount !== "function"
            ) {
                return () => {};
            }
            const list = drawerViews[side];
            if (list.length >= MAX_DRAWER_VIEWS_PER_SIDE || list.some((v) => v.id === spec.id)) {
                return () => {};
            }
            list.push({
                default: Boolean(spec.default),
                icon: spec.icon ?? "folder",
                id: spec.id,
                mount: spec.mount,
                onActivate: typeof spec.onActivate === "function" ? spec.onActivate : undefined,
                order: Number.isFinite(spec.order) ? spec.order : 100,
                title: spec.title ?? spec.id,
            });
            list.sort((left, right) => {
                const orderDiff = (left.order ?? 100) - (right.order ?? 100);
                return orderDiff !== 0 ? orderDiff : left.id.localeCompare(right.id);
            });
            if (!isMountingPlugin) {
                syncDrawerLayoutMode();
            }
            return () => {
                const index = list.findIndex((entry) => entry.id === spec.id);
                if (index >= 0) {
                    list.splice(index, 1);
                    if (mountedDrawerViewIds[side] === spec.id) {
                        disposeDrawerView(side);
                    }
                    if (!isMountingPlugin) {
                        syncDrawerLayoutMode();
                    }
                }
            };
        },
        setDirty(dirty) {
            if (isDisposed) {
                return;
            }
            const nextDirty = Boolean(dirty);
            lastDirty = nextDirty;
            dirtyDot.hidden = !nextDirty;
            callbacks.onUpdateMeta(windowId, { dirty: nextDirty });
        },
        setDrawerOpen(side, open) {
            if (!isDisposed && drawersBySide[side]) {
                toggleDrawer(side, open);
            }
        },
        setHeaderActions(elements) {
            if (isDisposed) {
                return;
            }
            pluginActionsHost.replaceChildren(...(Array.isArray(elements) ? elements : []));
        },
        setHeaderBadge,
        setTitle(nextTitle) {
            if (isDisposed) {
                return;
            }
            const text = String(nextTitle ?? "");
            lastTitle = text;
            titleLabel.textContent = text;
            root.setAttribute("aria-label", text);
            callbacks.onUpdateMeta(windowId, { title: text });
        },
    });

    return {
        applyGeometry(rect, optionsSnapshot) {
            const nextLeft = Math.round(rect.x);
            const nextTop = Math.round(rect.y);
            const nextWidth = Math.max(0, Math.round(rect.width));
            const nextHeight = Math.max(0, Math.round(rect.height));
            const widthChanged = nextWidth !== lastWidthPx;

            currentWidthPx = nextWidth;
            currentHeightPx = nextHeight;

            if (nextLeft !== lastLeftPx) {
                lastLeftPx = nextLeft;
                root.style.left = `${nextLeft}px`;
            }
            if (nextTop !== lastTopPx) {
                lastTopPx = nextTop;
                root.style.top = `${nextTop}px`;
            }
            if (widthChanged) {
                lastWidthPx = nextWidth;
                root.style.width = `${nextWidth}px`;
            }
            if (nextHeight !== lastHeightPx) {
                lastHeightPx = nextHeight;
                root.style.height = `${nextHeight}px`;
            }

            const sizeClass =
                currentWidthPx >= WINDOW_WIDE_THRESHOLD_PX
                    ? "wide"
                    : currentWidthPx >= WINDOW_COMPACT_THRESHOLD_PX
                      ? "medium"
                      : "compact";
            if (sizeClass !== lastSizeClass) {
                lastSizeClass = sizeClass;
                root.dataset.sizeClass = sizeClass;
            }

            if (optionsSnapshot?.headerMode && optionsSnapshot.headerMode !== headerMode) {
                headerMode = optionsSnapshot.headerMode;
                root.dataset.headerMode = headerMode;
            }
            if (
                typeof optionsSnapshot?.isMaximized === "boolean" &&
                optionsSnapshot.isMaximized !== isMaximized
            ) {
                isMaximized = optionsSnapshot.isMaximized;
                maximizeButton.replaceChildren(
                    createShellIcon(
                        documentObject,
                        isMaximized ? "restore" : "maximize",
                        "ui-icon-xs"
                    )
                );
                maximizeButton.title = isMaximized
                    ? "Restore tiled layout (Ctrl+M)"
                    : "Maximize window (Ctrl+M)";
            }
            if (!hasAppliedGeometry || widthChanged) {
                hasAppliedGeometry = true;
                syncDrawerLayoutMode();
            }
        },
        async canClose() {
            for (const guard of [...beforeCloseGuards]) {
                try {
                    const allowed = await guard();
                    if (allowed === false) {
                        return false;
                    }
                } catch {
                    // Do not trap user from closing a window if a plugin guard throws.
                }
            }
            return true;
        },
        closeOverlayDrawers() {
            if (root.dataset.drawerMode !== "overlay") {
                return false;
            }
            if (externalDrawerMirror !== null) {
                let closedAny = false;
                if (externalDrawerMirror.state.leftOpen) {
                    toggleDrawer("left", false);
                    closedAny = true;
                }
                if (externalDrawerMirror.state.rightOpen) {
                    toggleDrawer("right", false);
                    closedAny = true;
                }
                return closedAny;
            }
            let closedAny = false;
            if (drawerState.leftOpen) {
                toggleDrawer("left", false);
                closedAny = true;
            }
            if (drawerState.rightOpen) {
                toggleDrawer("right", false);
                closedAny = true;
            }
            return closedAny;
        },
        deliverExternalFileDrop(payload) {
            let handled = false;
            for (const handler of [...externalFileDropHandlers]) {
                try {
                    handler(payload);
                    handled = true;
                } catch {
                    // Isolate plugin external file drop errors.
                }
            }
            return handled;
        },
        dispose() {
            if (isDisposed) {
                return;
            }
            isDisposed = true;
            externalDrawerMirror = null;
            beforeCloseGuards.clear();
            externalFileDropHandlers.clear();
            abortController.abort();
            disposeDrawerView("left");
            disposeDrawerView("right");
            disposeDrawerView("bottom");
            let cleanupResult = null;
            if (typeof pluginCleanup === "function") {
                const cleanupFn = pluginCleanup;
                pluginCleanup = null;
                try {
                    cleanupResult = cleanupFn();
                } catch {
                    // Isolate plugin cleanup failures.
                }
            }
            if (
                cleanupResult !== null &&
                cleanupResult !== undefined &&
                typeof (/** @type {{ then?: unknown }} */ (cleanupResult)).then === "function"
            ) {
                root.hidden = true;
                root.classList.add("is-hidden-tile");
                root.setAttribute("aria-hidden", "true");
                if ("inert" in root) {
                    root.inert = true;
                }
                void Promise.resolve(cleanupResult)
                    .catch(() => {})
                    .finally(() => {
                        root.remove();
                    });
                return;
            }
            root.remove();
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
        mountPlugin(typeSpec, workspaceId) {
            if (typeof typeSpec?.mount !== "function") {
                return;
            }
            isMountingPlugin = true;
            try {
                const cleanup = typeSpec.mount(
                    Object.freeze({
                        container: surface,
                        signal: abortController.signal,
                        windowId,
                        windowShell: windowShellApi,
                        workspaceId,
                    })
                );
                pluginCleanup = normalizeCleanup(cleanup);
            } finally {
                isMountingPlugin = false;
                syncDrawerLayoutMode();
            }
        },
        root,
        setDrawerWidthLive(side, nextWidthPx) {
            const isDocked = root.dataset.drawerMode !== "overlay";
            let maxAllowedWidth = DRAWER_MAX_WIDTH_PX;
            if (isDocked && currentWidthPx > 0) {
                const oppositeOpen =
                    side === "left"
                        ? drawerViews.right.length > 0 && drawerState.rightOpen
                        : drawerViews.left.length > 0 && drawerState.leftOpen;
                const oppositeWidth = oppositeOpen
                    ? clampFiniteNumber(
                          side === "left" ? drawerState.rightWidthPx : drawerState.leftWidthPx,
                          DRAWER_MIN_WIDTH_PX,
                          DRAWER_MAX_WIDTH_PX,
                          side === "left" ? 236 : 228
                      )
                    : 0;
                const centerBudgetMax =
                    currentWidthPx - MIN_CENTER_SURFACE_WIDTH_PX - oppositeWidth;
                maxAllowedWidth = Math.max(
                    DRAWER_MIN_WIDTH_PX,
                    Math.min(DRAWER_MAX_WIDTH_PX, centerBudgetMax)
                );
            }
            const clamped = clampFiniteNumber(
                nextWidthPx,
                DRAWER_MIN_WIDTH_PX,
                maxAllowedWidth,
                side === "left" ? 228 : 236
            );
            if (side === "left") {
                if (drawerState.leftWidthPx !== clamped) {
                    drawerState.leftWidthPx = clamped;
                    root.style.setProperty("--tile-left-drawer-width", `${clamped}px`);
                }
            } else if (side === "right") {
                if (drawerState.rightWidthPx !== clamped) {
                    drawerState.rightWidthPx = clamped;
                    root.style.setProperty("--tile-right-drawer-width", `${clamped}px`);
                }
            }
            return clamped;
        },
        setExternalDrawerMirror(mirrorConfig) {
            if (isDisposed) {
                return;
            }
            externalDrawerMirror = mirrorConfig;
            syncDrawerLayoutMode();
        },
        setFocused(focused) {
            const nextFocused = Boolean(focused);
            if (nextFocused !== lastFocused) {
                lastFocused = nextFocused;
                root.dataset.focused = nextFocused ? "true" : "false";
            }
        },
        setHidden(hidden) {
            const nextHidden = Boolean(hidden);
            if (nextHidden !== lastHidden) {
                lastHidden = nextHidden;
                root.classList.toggle("is-hidden-tile", nextHidden);
                root.setAttribute("aria-hidden", nextHidden ? "true" : "false");
                if ("inert" in root) {
                    root.inert = nextHidden;
                }
            }
        },
        syncRecord(nextRecord) {
            if (nextRecord.title !== lastTitle) {
                lastTitle = nextRecord.title;
                titleLabel.textContent = nextRecord.title;
                root.setAttribute("aria-label", nextRecord.title);
            }
            const nextDirty = Boolean(nextRecord.dirty);
            if (nextDirty !== lastDirty) {
                lastDirty = nextDirty;
                dirtyDot.hidden = !nextDirty;
            }
            const nextDrawerState = nextRecord.drawerState;
            const resolvedLeftWidthPx =
                nextDrawerState.leftWidthPx === lastSyncedRecordDrawerState.leftWidthPx
                    ? drawerState.leftWidthPx
                    : nextDrawerState.leftWidthPx;
            const resolvedRightWidthPx =
                nextDrawerState.rightWidthPx === lastSyncedRecordDrawerState.rightWidthPx
                    ? drawerState.rightWidthPx
                    : nextDrawerState.rightWidthPx;
            lastSyncedRecordDrawerState = { ...nextDrawerState };
            const mergedDrawerState = {
                ...nextDrawerState,
                leftWidthPx: resolvedLeftWidthPx,
                rightWidthPx: resolvedRightWidthPx,
            };
            if (!areDrawerStatesEqual(drawerState, mergedDrawerState)) {
                drawerState = mergedDrawerState;
                syncDrawerLayoutMode();
            }
        },
        toggleDrawer,
        typeId: record.typeId,
        windowId,
        windowShellApi,
    };
}

function areDrawerStatesEqual(left, right) {
    return (
        left.activeBottomViewId === right.activeBottomViewId &&
        left.activeLeftViewId === right.activeLeftViewId &&
        left.activeRightViewId === right.activeRightViewId &&
        left.bottomHeightPx === right.bottomHeightPx &&
        left.bottomOpen === right.bottomOpen &&
        left.leftOpen === right.leftOpen &&
        left.leftWidthPx === right.leftWidthPx &&
        left.rightOpen === right.rightOpen &&
        left.rightWidthPx === right.rightWidthPx
    );
}

function buildDrawerDom(documentObject, side) {
    const root = documentObject.createElement("aside");
    root.className = `tile-drawer tile-drawer-${side}`;
    root.hidden = true;

    const tabs = documentObject.createElement("div");
    tabs.className = "tile-drawer-tabs";
    tabs.setAttribute("role", "tablist");

    const body = documentObject.createElement("div");
    body.className = "tile-drawer-body";

    root.append(tabs, body);
    return { body, lastTabSignature: "", root, tabs };
}

function buildDrawerResizeHandle(documentObject, side) {
    const handle = documentObject.createElement("div");
    handle.className = `tile-drawer-resize-handle tile-drawer-resize-${side}`;
    handle.setAttribute("role", "separator");
    handle.setAttribute("aria-orientation", "vertical");
    handle.setAttribute("aria-label", `Resize ${side} drawer`);
    handle.hidden = true;
    return handle;
}

function createHeaderIconButton(documentObject, iconName, label, extraClass) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = `tile-win-btn ${extraClass}`;
    button.title = label;
    button.setAttribute("aria-label", label);
    button.appendChild(createShellIcon(documentObject, iconName, "ui-icon-xs"));
    return button;
}

function normalizeCleanup(handle) {
    if (typeof handle === "function") {
        return handle;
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

function renderDrawerTabBar(documentObject, drawerDom, views, activeId, onSelect) {
    const signature =
        views.length <= 1
            ? "single"
            : `${activeId ?? ""}|${views.map((view) => `${view.id}:${view.title}:${view.icon ?? "folder"}`).join("\u001f")}`;
    if (drawerDom.lastTabSignature === signature) {
        return;
    }
    drawerDom.lastTabSignature = signature;
    drawerDom.tabs.hidden = views.length <= 1;
    if (views.length <= 1) {
        drawerDom.tabs.replaceChildren();
        return;
    }
    const fragment = documentObject.createDocumentFragment();
    for (const view of views) {
        const button = documentObject.createElement("button");
        button.type = "button";
        button.className = "tile-drawer-tab";
        button.setAttribute("role", "tab");
        button.setAttribute("aria-selected", String(view.id === activeId));
        button.setAttribute("data-drawer-view-id", view.id);
        button.title = view.title;
        button.append(
            createShellIcon(documentObject, view.icon ?? "folder", "ui-icon-xs"),
            documentObject.createTextNode(view.title)
        );
        button.addEventListener("click", () => onSelect(view.id));
        fragment.appendChild(button);
    }
    drawerDom.tabs.replaceChildren(fragment);
}
