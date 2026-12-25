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

import {
    collectFocusableElements,
    hasHiddenOrInertAncestor,
    restoreFocusSafely,
} from "./shell_dom.js";
import { createShellIcon } from "./shell_icons.js";
import {
    DRAWER_MAX_HEIGHT_PX,
    DRAWER_MAX_WIDTH_PX,
    DRAWER_MIN_HEIGHT_PX,
    DRAWER_MIN_WIDTH_PX,
    MAX_DRAWER_VIEWS_PER_SIDE,
    MAX_TITLE_LENGTH,
    WINDOW_COMPACT_THRESHOLD_PX,
    WINDOW_WIDE_THRESHOLD_PX,
    clampFiniteNumber,
    isSafeObjectKey,
    sanitizeLabel,
} from "./tile_types.js";

const MAX_HEADER_ACTIONS = 6;
const MAX_HEADER_BADGE_LENGTH = 32;
const MAX_MOUNT_ERROR_LENGTH = 280;
const MIN_CENTER_SURFACE_HEIGHT_PX = 120;
const MIN_CENTER_SURFACE_WIDTH_PX = 250;

/**
 * Creates one mounted Window Shell DOM frame and frozen plugin capability handle.
 * @param {{ callbacks: { onClose: (windowId: string) => void, onDrawerStateChange: (windowId: string, patch: Record<string, unknown>) => void, onFocus: (windowId: string) => void, onOpenActionMenu: (windowId: string, anchorElement: HTMLElement) => void, onStartDrawerResize: (event: PointerEvent, windowId: string, side: "left" | "right" | "bottom") => void, onStartWindowDrag: (event: PointerEvent, windowId: string) => void, onToggleMaximize: (windowId: string) => void, onUpdateMeta: (windowId: string, patch: Record<string, unknown>) => void }, documentObject: Document, record: TileWindowRecord }} options Shell construction options.
 * @returns {MountedWindowShell & { captureCloseState: () => unknown, focusTile: () => void }}
 */
export function createWindowShell(options) {
    const { callbacks, documentObject, record } = options;
    const windowId = record.windowId;
    const abortController = new AbortController();

    /** @type {{ bottom: Array<WindowDrawerViewSpec>, left: Array<WindowDrawerViewSpec>, right: Array<WindowDrawerViewSpec> }} */
    const drawerViews = { bottom: [], left: [], right: [] };
    const drawerViewsVersion = { bottom: 0, left: 0, right: 0 };
    /** @type {{ bottom: Map<string, { cleanup: (() => void) | null, container: HTMLElement, failed?: boolean }>, left: Map<string, { cleanup: (() => void) | null, container: HTMLElement, failed?: boolean }>, right: Map<string, { cleanup: (() => void) | null, container: HTMLElement, failed?: boolean }> }} */
    const mountedDrawerViewsBySide = {
        bottom: new Map(),
        left: new Map(),
        right: new Map(),
    };
    /** @type {{ bottom: string | null, left: string | null, right: string | null }} */
    const activeDrawerViewIds = { bottom: null, left: null, right: null };
    const lastMountedSyncSignature = { bottom: "", left: "", right: "" };
    /** @type {Set<() => Promise<boolean> | boolean>} */
    const beforeCloseGuards = new Set();
    /** @type {(() => unknown) | null} */
    let captureCloseStateHandler = null;
    /** @type {Set<(event: ExternalFileDropEvent) => void>} */
    const externalFileDropHandlers = new Set();

    /** @type {{ availability: { bottom: boolean, left: boolean, right: boolean }, onCommand: (command: { open?: boolean, side: "left" | "right" | "bottom", type: "set-open" | "toggle" | "activate-view", viewId?: string }) => void, state: { bottomOpen: boolean, leftOpen: boolean, rightOpen: boolean } } | null} */
    let externalDrawerMirror = null;

    let drawerState = { ...record.drawerState };
    let lastSyncedRecordDrawerState = { ...record.drawerState };
    let lastSyncedDrawerStateRef = record.drawerState;
    let currentWidthPx = 800;
    let currentHeightPx = 600;
    let headerMode = "pinned";
    let isMaximized = false;
    let isDisposed = false;
    let isMountingPlugin = false;
    let hasAppliedGeometry = false;
    let lastLeftPx = Number.NaN;
    let lastTopPx = Number.NaN;
    let lastWidthPx = -1;
    let lastHeightPx = -1;
    let lastSizeClass = "wide";
    let lastDrawerMode = "";
    let lastLeftToggleHidden = true;
    let lastRightToggleHidden = true;
    let lastBottomToggleHidden = true;
    /** @type {boolean | null} */
    let lastLeftTogglePressed = null;
    /** @type {boolean | null} */
    let lastRightTogglePressed = null;
    /** @type {boolean | null} */
    let lastBottomTogglePressed = null;
    let lastLeftDrawerWidthProp = -1;
    let lastRightDrawerWidthProp = -1;
    let lastBottomDrawerHeightProp = -1;
    let lastLeftDrawerHidden = true;
    let lastRightDrawerHidden = true;
    let lastBottomDrawerHidden = true;
    let lastLeftResizeHidden = true;
    let lastRightResizeHidden = true;
    let lastBottomResizeHidden = true;
    let lastFocused = false;
    let lastHidden = false;
    let lastIcon = record.icon;
    let lastTitle = record.title;
    let lastSubtitle = typeof record.subtitle === "string" ? record.subtitle : "";
    let lastDirty = Boolean(record.dirty);
    let lastOverlayScrimActive = false;
    /** @type {HTMLElement | null} */
    let lastFocusedDescendant = null;
    /** @type {HTMLElement | null} */
    let preOverlayDrawerFocus = null;
    /** @type {(() => unknown) | null} */
    let pluginCleanup = null;

    const root = documentObject.createElement("section");
    root.className = "tile-window";
    root.tabIndex = -1;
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
        "Toggle left drawer (Alt+[)",
        "tile-window-drawer-btn tile-window-left-toggle"
    );
    leftDrawerToggle.hidden = true;

    const titleIconSlot = documentObject.createElement("span");
    titleIconSlot.className = "tile-window-icon-slot";
    titleIconSlot.appendChild(createShellIcon(documentObject, record.icon, "ui-icon-xs"));

    const titleLabel = documentObject.createElement("span");
    titleLabel.className = "tile-window-title";
    titleLabel.textContent = record.title;

    const subtitleLabel = documentObject.createElement("span");
    subtitleLabel.className = "tile-window-subtitle";
    subtitleLabel.textContent = lastSubtitle;
    subtitleLabel.hidden = lastSubtitle.length === 0;

    const dirtyDot = documentObject.createElement("span");
    dirtyDot.className = "tile-window-dirty-dot";
    dirtyDot.title = "Unsaved changes";
    dirtyDot.hidden = !record.dirty;

    const headerBadge = documentObject.createElement("span");
    headerBadge.className = "tile-window-header-badge";
    headerBadge.hidden = true;

    dragHandle.append(gripIcon, titleIconSlot, titleLabel, subtitleLabel, dirtyDot, headerBadge);

    const pluginActionsHost = documentObject.createElement("div");
    pluginActionsHost.className = "tile-window-plugin-actions";

    const headerControls = documentObject.createElement("div");
    headerControls.className = "tile-window-controls";

    const rightDrawerToggle = createHeaderIconButton(
        documentObject,
        "panel-right",
        "Toggle right drawer (Alt+])",
        "tile-window-drawer-btn tile-window-right-toggle"
    );
    rightDrawerToggle.hidden = true;

    const bottomDrawerToggle = createHeaderIconButton(
        documentObject,
        "panel-bottom",
        "Toggle bottom drawer (Alt+/)",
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
        "Toggle maximum mode (Alt+M)",
        "tile-window-max-btn"
    );

    const closeButton = createHeaderIconButton(
        documentObject,
        "close",
        "Close window (Alt+Q)",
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

    const bottomResizeHandle = buildDrawerResizeHandle(documentObject, "bottom");
    const bottomDrawer = buildDrawerDom(documentObject, "bottom");

    centerColumn.append(surface, bottomResizeHandle, bottomDrawer.root);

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

    const isValidDrawerSide = (side) =>
        typeof side === "string" && Object.hasOwn(drawersBySide, side);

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

    const blurActiveElementIfInsideRoot = () => {
        const activeElement = /** @type {HTMLElement | null} */ (
            documentObject.activeElement ?? null
        );
        if (activeElement && root.contains(activeElement)) {
            if (typeof activeElement.blur === "function") {
                activeElement.blur();
            }
        }
    };

    const focusOverlayDrawerElement = (drawerRoot) => {
        if (!drawerRoot || lastHidden || isDisposed) {
            return;
        }
        const activeElement = /** @type {HTMLElement | null} */ (
            documentObject.activeElement ?? null
        );
        if (activeElement && drawerRoot.contains(activeElement)) {
            return;
        }
        if (
            activeElement &&
            root.contains(activeElement) &&
            !leftDrawer.root.contains(activeElement) &&
            !rightDrawer.root.contains(activeElement)
        ) {
            preOverlayDrawerFocus = activeElement;
        }
        const focusable = collectFocusableElements(drawerRoot);
        const target = focusable[0] ?? drawerRoot;
        if (typeof target.focus === "function") {
            target.focus();
        }
    };

    const focusTile = () => {
        if (isDisposed || lastHidden) {
            return;
        }
        const activeElement = /** @type {HTMLElement | null} */ (
            documentObject.activeElement ?? null
        );
        if (activeElement && root.contains(activeElement)) {
            return;
        }
        if (lastOverlayScrimActive) {
            const activeDrawerRoot = drawerState.leftOpen
                ? leftDrawer.root
                : drawerState.rightOpen
                  ? rightDrawer.root
                  : null;
            if (activeDrawerRoot) {
                focusOverlayDrawerElement(activeDrawerRoot);
                return;
            }
        }
        const candidate = lastFocusedDescendant;
        if (
            candidate &&
            candidate !== root &&
            root.contains(candidate) &&
            !/** @type {{ disabled?: boolean }} */ (candidate).disabled &&
            !hasHiddenOrInertAncestor(candidate, root) &&
            typeof candidate.focus === "function"
        ) {
            candidate.focus();
            return;
        }
        if (typeof root.focus === "function") {
            root.focus();
        }
    };

    const syncDrawerLayoutMode = () => {
        if (externalDrawerMirror !== null) {
            const avail = externalDrawerMirror.availability;
            const extState = externalDrawerMirror.state;
            const nextLeftToggleHidden = !avail.left;
            const nextRightToggleHidden = !avail.right;
            const nextBottomToggleHidden = !avail.bottom;
            if (nextLeftToggleHidden !== lastLeftToggleHidden) {
                lastLeftToggleHidden = nextLeftToggleHidden;
                leftDrawerToggle.hidden = nextLeftToggleHidden;
            }
            if (nextRightToggleHidden !== lastRightToggleHidden) {
                lastRightToggleHidden = nextRightToggleHidden;
                rightDrawerToggle.hidden = nextRightToggleHidden;
            }
            if (nextBottomToggleHidden !== lastBottomToggleHidden) {
                lastBottomToggleHidden = nextBottomToggleHidden;
                bottomDrawerToggle.hidden = nextBottomToggleHidden;
            }
            const nextLeftPressed = Boolean(avail.left && extState.leftOpen);
            const nextRightPressed = Boolean(avail.right && extState.rightOpen);
            const nextBottomPressed = Boolean(avail.bottom && extState.bottomOpen);
            if (nextLeftPressed !== lastLeftTogglePressed) {
                lastLeftTogglePressed = nextLeftPressed;
                leftDrawerToggle.setAttribute("aria-pressed", String(nextLeftPressed));
            }
            if (nextRightPressed !== lastRightTogglePressed) {
                lastRightTogglePressed = nextRightPressed;
                rightDrawerToggle.setAttribute("aria-pressed", String(nextRightPressed));
            }
            if (nextBottomPressed !== lastBottomTogglePressed) {
                lastBottomTogglePressed = nextBottomPressed;
                bottomDrawerToggle.setAttribute("aria-pressed", String(nextBottomPressed));
            }
            if (!lastLeftDrawerHidden) {
                lastLeftDrawerHidden = true;
                leftDrawer.root.hidden = true;
            }
            if (!lastRightDrawerHidden) {
                lastRightDrawerHidden = true;
                rightDrawer.root.hidden = true;
            }
            if (!lastBottomDrawerHidden) {
                lastBottomDrawerHidden = true;
                bottomDrawer.root.hidden = true;
            }
            if (!lastLeftResizeHidden) {
                lastLeftResizeHidden = true;
                leftResizeHandle.hidden = true;
            }
            if (!lastRightResizeHidden) {
                lastRightResizeHidden = true;
                rightResizeHandle.hidden = true;
            }
            if (!lastBottomResizeHidden) {
                lastBottomResizeHidden = true;
                bottomResizeHandle.hidden = true;
            }
            if (lastOverlayScrimActive) {
                lastOverlayScrimActive = false;
                overlayScrim.hidden = true;
                centerColumn.inert = false;
                centerColumn.setAttribute("aria-hidden", "false");
                preOverlayDrawerFocus = null;
            }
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
            const nextMirrorMode = mirrorOverlay ? "overlay" : "docked";
            if (nextMirrorMode !== lastDrawerMode) {
                lastDrawerMode = nextMirrorMode;
                root.dataset.drawerMode = nextMirrorMode;
            }
            return;
        }

        const hasLeft = drawerViews.left.length > 0;
        const hasRight = drawerViews.right.length > 0;
        const hasBottom = drawerViews.bottom.length > 0;

        const nextLeftToggleHidden = !hasLeft;
        const nextRightToggleHidden = !hasRight;
        const nextBottomToggleHidden = !hasBottom;
        if (nextLeftToggleHidden !== lastLeftToggleHidden) {
            lastLeftToggleHidden = nextLeftToggleHidden;
            leftDrawerToggle.hidden = nextLeftToggleHidden;
        }
        if (nextRightToggleHidden !== lastRightToggleHidden) {
            lastRightToggleHidden = nextRightToggleHidden;
            rightDrawerToggle.hidden = nextRightToggleHidden;
        }
        if (nextBottomToggleHidden !== lastBottomToggleHidden) {
            lastBottomToggleHidden = nextBottomToggleHidden;
            bottomDrawerToggle.hidden = nextBottomToggleHidden;
        }

        const leftOpen = hasLeft && drawerState.leftOpen;
        const rightOpen = hasRight && drawerState.rightOpen;
        const bottomOpen = hasBottom && drawerState.bottomOpen;

        if (leftOpen !== lastLeftTogglePressed) {
            lastLeftTogglePressed = leftOpen;
            leftDrawerToggle.setAttribute("aria-pressed", String(leftOpen));
        }
        if (rightOpen !== lastRightTogglePressed) {
            lastRightTogglePressed = rightOpen;
            rightDrawerToggle.setAttribute("aria-pressed", String(rightOpen));
        }
        if (bottomOpen !== lastBottomTogglePressed) {
            lastBottomTogglePressed = bottomOpen;
            bottomDrawerToggle.setAttribute("aria-pressed", String(bottomOpen));
        }

        const { leftWidth, rightWidth } = computeClampedDrawerWidths(drawerState);
        const useOverlaySideDrawers = shouldUseOverlaySideDrawers(
            leftOpen,
            rightOpen,
            leftWidth,
            rightWidth
        );
        const overlayScrimActive = useOverlaySideDrawers && (leftOpen || rightOpen);
        const overlayBecameActive = overlayScrimActive && !lastOverlayScrimActive;

        const nextDrawerMode = useOverlaySideDrawers ? "overlay" : "docked";
        if (nextDrawerMode !== lastDrawerMode) {
            lastDrawerMode = nextDrawerMode;
            root.dataset.drawerMode = nextDrawerMode;
        }
        if (leftWidth !== lastLeftDrawerWidthProp) {
            lastLeftDrawerWidthProp = leftWidth;
            root.style.setProperty("--tile-left-drawer-width", `${leftWidth}px`);
        }
        if (rightWidth !== lastRightDrawerWidthProp) {
            lastRightDrawerWidthProp = rightWidth;
            root.style.setProperty("--tile-right-drawer-width", `${rightWidth}px`);
        }
        if (drawerState.bottomHeightPx !== lastBottomDrawerHeightProp) {
            lastBottomDrawerHeightProp = drawerState.bottomHeightPx;
            root.style.setProperty("--tile-bottom-drawer-height", `${drawerState.bottomHeightPx}px`);
        }

        const nextLeftDrawerHidden = !leftOpen;
        const nextRightDrawerHidden = !rightOpen;
        const nextBottomDrawerHidden = !bottomOpen;
        if (nextLeftDrawerHidden !== lastLeftDrawerHidden) {
            lastLeftDrawerHidden = nextLeftDrawerHidden;
            leftDrawer.root.hidden = nextLeftDrawerHidden;
        }
        if (nextRightDrawerHidden !== lastRightDrawerHidden) {
            lastRightDrawerHidden = nextRightDrawerHidden;
            rightDrawer.root.hidden = nextRightDrawerHidden;
        }
        if (nextBottomDrawerHidden !== lastBottomDrawerHidden) {
            lastBottomDrawerHidden = nextBottomDrawerHidden;
            bottomDrawer.root.hidden = nextBottomDrawerHidden;
        }

        const nextLeftResizeHidden = !leftOpen || useOverlaySideDrawers;
        const nextRightResizeHidden = !rightOpen || useOverlaySideDrawers;
        const nextBottomResizeHidden = !bottomOpen;
        if (nextLeftResizeHidden !== lastLeftResizeHidden) {
            lastLeftResizeHidden = nextLeftResizeHidden;
            leftResizeHandle.hidden = nextLeftResizeHidden;
        }
        if (nextRightResizeHidden !== lastRightResizeHidden) {
            lastRightResizeHidden = nextRightResizeHidden;
            rightResizeHandle.hidden = nextRightResizeHidden;
        }
        if (nextBottomResizeHidden !== lastBottomResizeHidden) {
            lastBottomResizeHidden = nextBottomResizeHidden;
            bottomResizeHandle.hidden = nextBottomResizeHidden;
        }

        if (overlayScrimActive !== lastOverlayScrimActive) {
            if (overlayScrimActive) {
                const activeElement = /** @type {HTMLElement | null} */ (
                    documentObject.activeElement ?? null
                );
                if (
                    activeElement &&
                    root.contains(activeElement) &&
                    !leftDrawer.root.contains(activeElement) &&
                    !rightDrawer.root.contains(activeElement)
                ) {
                    preOverlayDrawerFocus = activeElement;
                }
            }
            lastOverlayScrimActive = overlayScrimActive;
            overlayScrim.hidden = !overlayScrimActive;
            centerColumn.inert = overlayScrimActive;
            centerColumn.setAttribute("aria-hidden", String(overlayScrimActive));
            if (!overlayScrimActive) {
                preOverlayDrawerFocus = null;
            }
        }

        syncMountedDrawerView("left", leftOpen);
        syncMountedDrawerView("right", rightOpen);
        syncMountedDrawerView("bottom", bottomOpen);

        if (overlayBecameActive) {
            focusOverlayDrawerElement(leftOpen ? leftDrawer.root : rightDrawer.root);
        }
    };

    const syncMountedDrawerView = (side, isOpen) => {
        if (!isValidDrawerSide(side)) {
            return;
        }
        const activeKey =
            side === "left"
                ? "activeLeftViewId"
                : side === "right"
                  ? "activeRightViewId"
                  : "activeBottomViewId";
        const preSyncSignature = `${drawerViewsVersion[side]}|${isOpen ? 1 : 0}|${drawerState[activeKey] ?? ""}|${activeDrawerViewIds[side] ?? ""}`;
        if (lastMountedSyncSignature[side] === preSyncSignature) {
            return;
        }

        const list = drawerViews[side];
        const drawerDom = drawersBySide[side];
        const mountedMap = mountedDrawerViewsBySide[side];
        let activeId = drawerState[activeKey];
        if (!list.some((view) => view.id === activeId)) {
            activeId = (list.find((view) => view.default) ?? list[0])?.id ?? null;
            drawerState[activeKey] = activeId;
        }

        renderDrawerTabBar(documentObject, drawerDom, list, activeId, (nextViewId) => {
            drawerState[activeKey] = nextViewId;
            callbacks.onDrawerStateChange(windowId, { [activeKey]: nextViewId });
            syncDrawerLayoutMode();
        });

        if (!isOpen || activeId === null) {
            activeDrawerViewIds[side] = null;
            for (const entry of mountedMap.values()) {
                entry.container.hidden = true;
            }
            lastMountedSyncSignature[side] = `${drawerViewsVersion[side]}|${isOpen ? 1 : 0}|${drawerState[activeKey] ?? ""}|`;
            return;
        }

        const viewSpec = list.find((view) => view.id === activeId);
        if (!viewSpec) {
            lastMountedSyncSignature[side] = `${drawerViewsVersion[side]}|1|${activeId}|`;
            return;
        }

        const wasAlreadyActive = activeDrawerViewIds[side] === activeId;
        activeDrawerViewIds[side] = activeId;
        lastMountedSyncSignature[side] = `${drawerViewsVersion[side]}|1|${activeId}|${activeId}`;

        for (const [entryId, entry] of [...mountedMap.entries()]) {
            if (entryId !== activeId && entry.failed) {
                mountedMap.delete(entryId);
                entry.container.remove();
            } else {
                entry.container.hidden = entryId !== activeId;
            }
        }

        let mountedEntry = mountedMap.get(activeId) ?? null;
        if (!mountedEntry) {
            const paneContainer = documentObject.createElement("div");
            paneContainer.className = "tile-drawer-view-pane";
            paneContainer.dataset.drawerViewId = activeId;
            drawerDom.body.appendChild(paneContainer);
            let cleanup = null;
            try {
                cleanup = normalizeCleanup(
                    viewSpec.mount(paneContainer, { signal: abortController.signal })
                );
            } catch (error) {
                renderMountErrorFallback(
                    documentObject,
                    paneContainer,
                    "Drawer view failed to load",
                    error
                );
                mountedMap.set(activeId, { cleanup: null, container: paneContainer, failed: true });
                return;
            }
            mountedEntry = { cleanup, container: paneContainer, failed: false };
            mountedMap.set(activeId, mountedEntry);
        }

        if (!wasAlreadyActive) {
            try {
                viewSpec.onActivate?.();
            } catch {
                // Isolate plugin drawer activation failures.
            }
        }
    };

    const disposeSingleDrawerView = (side, viewId) => {
        if (!isValidDrawerSide(side)) {
            return;
        }
        const mountedMap = mountedDrawerViewsBySide[side];
        const entry = mountedMap.get(viewId);
        if (!entry) {
            return;
        }
        mountedMap.delete(viewId);
        if (typeof entry.cleanup === "function") {
            try {
                entry.cleanup();
            } catch {
                // Isolate plugin cleanup failures during drawer unregistration.
            }
        }
        entry.container.remove();
        if (activeDrawerViewIds[side] === viewId) {
            activeDrawerViewIds[side] = null;
        }
        lastMountedSyncSignature[side] = "";
    };

    const disposeDrawerView = (side) => {
        if (!isValidDrawerSide(side)) {
            return;
        }
        const mountedMap = mountedDrawerViewsBySide[side];
        for (const entry of mountedMap.values()) {
            if (typeof entry.cleanup === "function") {
                try {
                    entry.cleanup();
                } catch {
                    // Isolate plugin cleanup failures during drawer switch or close.
                }
            }
        }
        mountedMap.clear();
        activeDrawerViewIds[side] = null;
        lastMountedSyncSignature[side] = "";
        drawersBySide[side].body.replaceChildren();
    };

    const toggleDrawer = (side, explicitOpen = null) => {
        if (!isValidDrawerSide(side)) {
            return false;
        }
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
            const wasOverlayActive = lastOverlayScrimActive;
            syncDrawerLayoutMode();
            if (
                nextOpen &&
                lastOverlayScrimActive &&
                wasOverlayActive &&
                (side === "left" || side === "right")
            ) {
                focusOverlayDrawerElement(drawersBySide[side].root);
            }
        }
        return true;
    };

    const setHeaderBadge = (text, tone = "info") => {
        if (isDisposed) {
            return;
        }
        const normalized = sanitizeLabel(text, MAX_HEADER_BADGE_LENGTH, "");
        if (normalized.length === 0) {
            headerBadge.hidden = true;
            headerBadge.textContent = "";
            delete headerBadge.dataset.tone;
            callbacks.onUpdateMeta(windowId, { badge: null });
            return;
        }
        const safeTone =
            tone === "error" || tone === "warn" || tone === "success" ? tone : "info";
        headerBadge.textContent = normalized;
        headerBadge.dataset.tone = safeTone;
        headerBadge.hidden = false;
        callbacks.onUpdateMeta(windowId, { badge: { text: normalized, tone: safeTone } });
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
        (event) => {
            const target = /** @type {HTMLElement | null} */ (
                event?.target ?? documentObject.activeElement ?? null
            );
            if (target && target !== root && root.contains(target)) {
                lastFocusedDescendant = target;
            }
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

    const closeOverlayDrawers = () => {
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
        const activeElement = /** @type {HTMLElement | null} */ (
            documentObject.activeElement ?? null
        );
        const hadFocusInOverlayDrawer = Boolean(
            activeElement &&
                ((drawerState.leftOpen && leftDrawer.root.contains(activeElement)) ||
                    (drawerState.rightOpen && rightDrawer.root.contains(activeElement)))
        );
        const restoreCandidate = preOverlayDrawerFocus;
        let closedAny = false;
        if (drawerState.leftOpen) {
            toggleDrawer("left", false);
            closedAny = true;
        }
        if (drawerState.rightOpen) {
            toggleDrawer("right", false);
            closedAny = true;
        }
        if (closedAny && hadFocusInOverlayDrawer) {
            if (!restoreFocusSafely(restoreCandidate)) {
                focusTile();
            }
        }
        return closedAny;
    };

    overlayScrim.addEventListener(
        "click",
        () => {
            closeOverlayDrawers();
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

    bottomResizeHandle.addEventListener(
        "pointerdown",
        (event) => {
            if (event.button === 0) {
                callbacks.onStartDrawerResize(event, windowId, "bottom");
            }
        },
        { signal: abortController.signal }
    );

    /** @type {WindowShellApi} */
    const windowShellApi = Object.freeze({
        activateDrawerView(side, viewId) {
            if (isDisposed || !isValidDrawerSide(side)) {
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
        onCaptureCloseState(handler) {
            if (isDisposed || typeof handler !== "function") {
                return () => {};
            }
            captureCloseStateHandler = handler;
            return () => {
                if (captureCloseStateHandler === handler) {
                    captureCloseStateHandler = null;
                }
            };
        },
        onExternalFileDrop(handler) {
            if (isDisposed || typeof handler !== "function") {
                return () => {};
            }
            externalFileDropHandlers.add(handler);
            return () => externalFileDropHandlers.delete(handler);
        },
        registerDrawerView(side, spec) {
            const viewId = typeof spec?.id === "string" ? spec.id.trim() : "";
            if (
                isDisposed ||
                !isValidDrawerSide(side) ||
                !spec ||
                !isSafeObjectKey(viewId) ||
                typeof spec.mount !== "function"
            ) {
                return () => {};
            }
            const list = drawerViews[side];
            if (list.length >= MAX_DRAWER_VIEWS_PER_SIDE || list.some((v) => v.id === viewId)) {
                return () => {};
            }
            list.push({
                default: Boolean(spec.default),
                icon: spec.icon ?? "folder",
                id: viewId,
                mount: spec.mount,
                onActivate: typeof spec.onActivate === "function" ? spec.onActivate : undefined,
                order: Number.isFinite(spec.order) ? spec.order : 100,
                title: sanitizeLabel(spec.title, MAX_TITLE_LENGTH, viewId),
            });
            list.sort((left, right) => {
                const orderDiff = (left.order ?? 100) - (right.order ?? 100);
                return orderDiff !== 0 ? orderDiff : left.id.localeCompare(right.id);
            });
            drawerViewsVersion[side] += 1;
            if (!isMountingPlugin) {
                syncDrawerLayoutMode();
            }
            return () => {
                const index = list.findIndex((entry) => entry.id === viewId);
                if (index >= 0) {
                    list.splice(index, 1);
                    drawerViewsVersion[side] += 1;
                    disposeSingleDrawerView(side, viewId);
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
            if (!isDisposed && isValidDrawerSide(side)) {
                toggleDrawer(side, open);
            }
        },
        setHeaderActions(elements) {
            if (isDisposed) {
                return;
            }
            const safeElements = filterSafeHeaderActions(
                elements,
                documentObject,
                pluginActionsHost,
                root,
                surface
            );
            pluginActionsHost.replaceChildren(...safeElements);
        },
        setHeaderBadge,
        setIcon(iconName) {
            if (isDisposed || typeof iconName !== "string") {
                return;
            }
            const cleaned = sanitizeLabel(iconName, 64, "");
            if (cleaned.length === 0 || cleaned === lastIcon) {
                return;
            }
            lastIcon = cleaned;
            titleIconSlot.replaceChildren(createShellIcon(documentObject, cleaned, "ui-icon-xs"));
            callbacks.onUpdateMeta(windowId, { icon: cleaned });
        },
        setSubtitle(nextSubtitle) {
            if (isDisposed) {
                return;
            }
            const sanitized = sanitizeLabel(nextSubtitle ?? "", MAX_TITLE_LENGTH, "");
            if (sanitized === lastSubtitle) {
                return;
            }
            lastSubtitle = sanitized;
            subtitleLabel.textContent = sanitized;
            subtitleLabel.hidden = sanitized.length === 0;
            callbacks.onUpdateMeta(windowId, { subtitle: sanitized });
        },
        setTitle(nextTitle) {
            if (isDisposed) {
                return;
            }
            const sanitized = sanitizeLabel(nextTitle, MAX_TITLE_LENGTH, lastTitle);
            if (sanitized === lastTitle) {
                return;
            }
            lastTitle = sanitized;
            titleLabel.textContent = sanitized;
            root.setAttribute("aria-label", sanitized);
            callbacks.onUpdateMeta(windowId, { title: sanitized });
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
                    ? "Restore tiled layout (Alt+M)"
                    : "Maximize window (Alt+M)";
            }
            if (!hasAppliedGeometry || widthChanged) {
                hasAppliedGeometry = true;
                syncDrawerLayoutMode();
            }
        },
        async canClose() {
            if (isDisposed || abortController.signal.aborted) {
                return false;
            }
            for (const guard of [...beforeCloseGuards]) {
                if (isDisposed || abortController.signal.aborted) {
                    return false;
                }
                /** @type {(() => void) | null} */
                let onAbort = null;
                try {
                    const guardResult = guard();
                    if (isDisposed || abortController.signal.aborted) {
                        return false;
                    }
                    let allowed = guardResult;
                    if (
                        guardResult !== null &&
                        guardResult !== undefined &&
                        typeof (/** @type {{ then?: unknown }} */ (guardResult)).then === "function"
                    ) {
                        const abortPromise = new Promise((resolve) => {
                            onAbort = () => resolve(false);
                            abortController.signal.addEventListener("abort", onAbort, {
                                once: true,
                            });
                        });
                        allowed = await Promise.race([guardResult, abortPromise]);
                    }
                    if (isDisposed || abortController.signal.aborted || allowed === false) {
                        return false;
                    }
                } catch {
                    if (isDisposed || abortController.signal.aborted) {
                        return false;
                    }
                    // Do not trap user from closing a window if a plugin guard throws.
                } finally {
                    if (onAbort !== null) {
                        abortController.signal.removeEventListener("abort", onAbort);
                    }
                }
            }
            return !isDisposed && !abortController.signal.aborted;
        },
        captureCloseState() {
            if (isDisposed || typeof captureCloseStateHandler !== "function") {
                return null;
            }
            try {
                return captureCloseStateHandler() ?? null;
            } catch {
                return null;
            }
        },
        closeOverlayDrawers,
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
            lastFocusedDescendant = null;
            preOverlayDrawerFocus = null;
            blurActiveElementIfInsideRoot();
            beforeCloseGuards.clear();
            captureCloseStateHandler = null;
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
        focusTile,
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
        mountPlugin(typeSpec, workspaceId, mountExtras = {}) {
            if (typeof typeSpec?.mount !== "function") {
                return;
            }
            isMountingPlugin = true;
            try {
                const cleanup = typeSpec.mount(
                    Object.freeze({
                        container: surface,
                        launchParams: mountExtras?.launchParams ?? null,
                        restoredState: mountExtras?.restoredState ?? null,
                        signal: abortController.signal,
                        windowId,
                        windowShell: windowShellApi,
                        workspaceId,
                    })
                );
                pluginCleanup = normalizeCleanup(cleanup);
            } catch (error) {
                pluginCleanup = null;
                renderMountErrorFallback(
                    documentObject,
                    surface,
                    "Window failed to load",
                    error
                );
            } finally {
                isMountingPlugin = false;
                syncDrawerLayoutMode();
            }
        },
        root,
        setDrawerHeightLive(nextHeightPx) {
            const maxByWindow =
                currentHeightPx > 0
                    ? Math.max(
                          DRAWER_MIN_HEIGHT_PX,
                          Math.min(
                              DRAWER_MAX_HEIGHT_PX,
                              currentHeightPx - MIN_CENTER_SURFACE_HEIGHT_PX
                          )
                      )
                    : DRAWER_MAX_HEIGHT_PX;
            const clamped = clampFiniteNumber(
                nextHeightPx,
                DRAWER_MIN_HEIGHT_PX,
                maxByWindow,
                160
            );
            if (drawerState.bottomHeightPx !== clamped) {
                drawerState.bottomHeightPx = clamped;
                if (lastBottomDrawerHeightProp !== clamped) {
                    lastBottomDrawerHeightProp = clamped;
                    root.style.setProperty("--tile-bottom-drawer-height", `${clamped}px`);
                }
            }
            return clamped;
        },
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
                    if (lastLeftDrawerWidthProp !== clamped) {
                        lastLeftDrawerWidthProp = clamped;
                        root.style.setProperty("--tile-left-drawer-width", `${clamped}px`);
                    }
                }
            } else if (side === "right") {
                if (drawerState.rightWidthPx !== clamped) {
                    drawerState.rightWidthPx = clamped;
                    if (lastRightDrawerWidthProp !== clamped) {
                        lastRightDrawerWidthProp = clamped;
                        root.style.setProperty("--tile-right-drawer-width", `${clamped}px`);
                    }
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
            if (!nextFocused) {
                blurActiveElementIfInsideRoot();
            }
            if (nextFocused !== lastFocused) {
                lastFocused = nextFocused;
                root.dataset.focused = nextFocused ? "true" : "false";
            }
        },
        setHidden(hidden) {
            const nextHidden = Boolean(hidden);
            if (nextHidden) {
                blurActiveElementIfInsideRoot();
            }
            if (nextHidden !== lastHidden) {
                lastHidden = nextHidden;
                root.classList.toggle("is-hidden-tile", nextHidden);
                root.setAttribute("aria-hidden", nextHidden ? "true" : "false");
                root.inert = nextHidden;
            }
        },
        syncRecord(nextRecord) {
            if (nextRecord.title !== lastTitle) {
                lastTitle = nextRecord.title;
                titleLabel.textContent = nextRecord.title;
                root.setAttribute("aria-label", nextRecord.title);
            }
            const nextSubtitle = typeof nextRecord.subtitle === "string" ? nextRecord.subtitle : "";
            if (nextSubtitle !== lastSubtitle) {
                lastSubtitle = nextSubtitle;
                subtitleLabel.textContent = nextSubtitle;
                subtitleLabel.hidden = nextSubtitle.length === 0;
            }
            if (typeof nextRecord.icon === "string" && nextRecord.icon && nextRecord.icon !== lastIcon) {
                lastIcon = nextRecord.icon;
                titleIconSlot.replaceChildren(
                    createShellIcon(documentObject, nextRecord.icon, "ui-icon-xs")
                );
            }
            const nextDirty = Boolean(nextRecord.dirty);
            if (nextDirty !== lastDirty) {
                lastDirty = nextDirty;
                dirtyDot.hidden = !nextDirty;
            }
            const nextDrawerState = nextRecord.drawerState;
            if (
                nextDrawerState === lastSyncedDrawerStateRef &&
                areDrawerStatesEqual(lastSyncedRecordDrawerState, nextDrawerState)
            ) {
                return;
            }
            lastSyncedDrawerStateRef = nextDrawerState;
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
    root.tabIndex = -1;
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
    handle.setAttribute("aria-orientation", side === "bottom" ? "horizontal" : "vertical");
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

function filterSafeHeaderActions(elements, documentObject, pluginActionsHost, root, surface) {
    if (!Array.isArray(elements)) {
        return [];
    }
    const HtmlElementCtor = documentObject.defaultView?.HTMLElement ?? null;
    /** @type {Array<HTMLElement>} */
    const accepted = [];
    const seen = new Set();
    for (const candidate of elements) {
        if (accepted.length >= MAX_HEADER_ACTIONS) {
            break;
        }
        if (
            !candidate ||
            typeof candidate !== "object" ||
            candidate.nodeType !== 1 ||
            typeof candidate.tagName !== "string" ||
            typeof candidate.setAttribute !== "function" ||
            candidate.ownerDocument !== documentObject
        ) {
            continue;
        }
        if (HtmlElementCtor && !(candidate instanceof HtmlElementCtor)) {
            continue;
        }
        if (
            seen.has(candidate) ||
            candidate === pluginActionsHost ||
            candidate === root ||
            candidate === surface ||
            candidate.contains?.(pluginActionsHost) ||
            candidate.contains?.(root)
        ) {
            continue;
        }
        const isAllowedOwnerLocation =
            !candidate.parentNode ||
            pluginActionsHost.contains(candidate) ||
            surface.contains(candidate);
        if (!isAllowedOwnerLocation) {
            continue;
        }
        seen.add(candidate);
        accepted.push(/** @type {HTMLElement} */ (candidate));
    }
    return accepted;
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

function renderMountErrorFallback(documentObject, container, headingText, error) {
    const card = documentObject.createElement("div");
    card.className = "plugin-sandbox-error-card";
    const heading = documentObject.createElement("div");
    heading.className = "plugin-sandbox-error-title";
    heading.textContent = headingText;
    const message = documentObject.createElement("p");
    message.className = "plugin-sandbox-error-message";
    const detail =
        error instanceof Error && error.message.length > 0
            ? sanitizeLabel(error.message, MAX_MOUNT_ERROR_LENGTH, "Plugin mount failed.")
            : "Plugin mount failed.";
    message.textContent = detail;
    card.append(heading, message);
    container.replaceChildren(card);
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
