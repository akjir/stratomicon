// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Region C (Tiling Stage) flat DOM projector.
 *
 * Mounts every open window as a direct flat child of `.tile-stage-windows` so BSP splits,
 * moves, swaps, collapses, Maximum Mode toggles, and workspace switches NEVER reparent
 * DOM nodes or reload sandboxed `<iframe>` plugins. Handles iframe focus detection,
 * interactive split gutters, drop-zone previews, window action menus, empty-workspace launchpad,
 * and external OS file drop hit-testing.
 */

import { isEditableTarget, restoreFocusSafely } from "../shared/dom.js";
import { createShellIcon } from "../shared/icons.js";
import { computeStageLayout } from "./layout_solver.js";
import { MAX_TOTAL_WINDOWS, isTypeLaunchable } from "./types.js";
import { createWindowShell } from "./window_shell.js";

const ACTION_MENU_DRAWERS = Object.freeze([
    { icon: "panel-left", label: "left drawer", openKey: "leftOpen", side: "left" },
    { icon: "panel-right", label: "right drawer", openKey: "rightOpen", side: "right" },
    { icon: "panel-bottom", label: "bottom drawer", openKey: "bottomOpen", side: "bottom" },
]);

const DROP_PREVIEW_LABELS = Object.freeze({
    bottom: "Split bottom",
    center: "Swap windows",
    left: "Split left",
    right: "Split right",
    "root-bottom": "Dock across bottom",
    "root-left": "Dock full left",
    "root-right": "Dock full right",
    "root-top": "Dock across top",
    top: "Split top",
});

const HOVER_FOCUS_DWELL_MS = 28;
const HOVER_MOTION_CONFIRM_PX = 4;
const HOVER_MOTION_CONFIRM_SQ = HOVER_MOTION_CONFIRM_PX * HOVER_MOTION_CONFIRM_PX;
const MAX_CLOSE_GUARD_ITERATIONS = MAX_TOTAL_WINDOWS * 4;

/**
 * Creates the Region C Tiling Stage renderer and mounted-window lifecycle registry.
 * @param {{ container: HTMLElement, documentObject: Document, getActiveFullscreenSession?: () => { mode: "app-fullscreen" | "os-fullscreen", windowId: string } | null, globalObject: StratomiconGlobalObject, isHoverFocusBlocked?: () => boolean, onBeforeCloseError?: (windowId: string, pluginId: string, error: unknown) => void, onDropTargetsChanged?: (windowId: string, acceptedTypes: ReadonlyArray<string>) => void, onError?: ((topic: string, error: unknown) => void) | null, onExitPresentationMode?: (windowId: string) => Promise<WindowPresentationMode> | WindowPresentationMode, onFocusTrace?: ((detail: { action: "blur_active" | "focus_tile", prevActiveElement?: HTMLElement | null, source?: "last-descendant" | "overlay-drawer" | "root", targetElement?: HTMLElement | null, windowId: string }) => void) | null, onFocusWindow: (windowId: string, focusMeta?: { pointerSnapshot?: HoverPointerSnapshot | null, target?: EventTarget | null, trigger: string }) => void, onKeyboardResizeSplit: (splitId: string, delta: number) => void, onRegisterClipboardTarget?: (windowId: string, pluginId: string, spec: ClipboardTargetSpec) => () => void, onRegisterStateProvider?: (windowId: string, pluginId: string, provider: WindowStateProvider, isAlive: () => boolean) => WindowStateProviderHandle, onResetSplitRatio: (splitId: string) => void, onSetPresentationMode?: (windowId: string, mode: WindowPresentationMode) => Promise<WindowPresentationMode> | WindowPresentationMode, onSpawnType: (typeId: string, options?: Record<string, unknown>) => void, onStartDrawerResize: (event: PointerEvent, windowId: string, side: "bottom" | "left" | "right") => void, onStartGutterResize: (event: PointerEvent, gutter: TileGutterDescriptor) => void, onStartTransferDrag?: (windowId: string, pointerEvent: PointerEvent, spec: WindowTransferDragSpec) => Promise<Readonly<WindowTransferResult>>, onStartWindowDrag: (event: PointerEvent, windowId: string) => void, onUnregisterClipboardWindow?: (windowId: string) => void, onWindowAction: (action: string, windowId: string, payload?: unknown) => void, store: TileWorkspaceStore }} options Stage dependencies.
 */
export function createTilingStage(options) {
    const {
        container,
        documentObject,
        getActiveFullscreenSession = null,
        globalObject,
        isHoverFocusBlocked,
        onBeforeCloseError,
        onDropTargetsChanged,
        onError,
        onExitPresentationMode = null,
        onFocusTrace = null,
        onFocusWindow,
        onKeyboardResizeSplit,
        onRegisterClipboardTarget,
        onRegisterStateProvider,
        onResetSplitRatio,
        onSetPresentationMode = null,
        onSpawnType,
        onStartDrawerResize,
        onStartGutterResize,
        onStartTransferDrag,
        onStartWindowDrag,
        onUnregisterClipboardWindow,
        onWindowAction,
        store,
    } = options;

    /** @type {Map<string, MountedWindowShell & { blurIfFocusedInside?: () => void, focusTile?: () => void }>} */
    const mountedShells = new Map();
    /** @type {Map<string, { axis: string, element: HTMLElement, gutter: TileGutterDescriptor, heightPx: number, leftPx: number, topPx: number, valueNow: number, widthPx: number }>} */
    const mountedGutters = new Map();
    /** @type {WeakMap<HTMLIFrameElement, string>} */
    const iframeToWindowId = new WeakMap();
    /** @type {Map<string, HTMLIFrameElement>} */
    const windowIdToIframe = new Map();
    /** @type {TileStageLayout} */
    let latestLayout = createEmptyStageLayout();
    let latestEffectiveMode = "tiled";
    let latestHoverFocusEnabled = false;
    let lastFocusedWindowId = /** @type {string | null} */ (null);
    let hasObservedHostNonZeroMovement = false;
    /** @type {string | null} */
    let hoverMotionWindowId = null;
    let hoverMotionOriginX = Number.NaN;
    let hoverMotionOriginY = Number.NaN;
    let hoverMotionLastX = Number.NaN;
    let hoverMotionLastY = Number.NaN;
    let hoverMotionConfirmed = false;
    let programmaticFocusDepth = 0;
    /** @type {{ pointerSnapshot: HoverPointerSnapshot | null, target: EventTarget | null, trigger: string, windowId: string } | null} */
    let pendingHoverCandidate = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let pendingHoverTimerId = null;
    /** @type {number | null} */
    let pendingHoverFrameId = null;
    /** @type {HTMLElement | null} */
    let activeActionMenu = null;
    /** @type {HTMLElement | null} */
    let activeActionMenuAnchor = null;
    /** @type {Array<HTMLButtonElement>} */
    let activeActionMenuItems = [];
    /** @type {string | null} */
    let activeActionMenuWindowId = null;
    let lastEmptyLaunchpadSignature = "";
    let lastDropPreviewHidden = true;
    let lastDropPreviewLeft = Number.NaN;
    let lastDropPreviewTop = Number.NaN;
    let lastDropPreviewWidth = -1;
    let lastDropPreviewHeight = -1;
    let lastDropPreviewKind = "";
    let lastDropPreviewLabel = "";
    let disposed = false;

    const windowsLayer = documentObject.createElement("div");
    windowsLayer.className = "tile-stage-windows";

    const guttersLayer = documentObject.createElement("div");
    guttersLayer.className = "tile-stage-gutters";

    const dropPreview = documentObject.createElement("div");
    dropPreview.className = "tile-drop-preview";
    dropPreview.hidden = true;
    const dropPreviewLabel = documentObject.createElement("span");
    dropPreviewLabel.className = "tile-drop-preview-label";
    dropPreview.appendChild(dropPreviewLabel);

    const emptyLaunchpad = documentObject.createElement("div");
    emptyLaunchpad.className = "tile-empty-launchpad";
    emptyLaunchpad.hidden = true;

    container.replaceChildren(windowsLayer, guttersLayer, dropPreview, emptyLaunchpad);

    const closeActionMenu = (restoreFocus = false) => {
        if (activeActionMenu) {
            activeActionMenu.remove();
            activeActionMenu = null;
        }
        const anchorToRestore = restoreFocus ? activeActionMenuAnchor : null;
        activeActionMenuAnchor = null;
        activeActionMenuItems = [];
        activeActionMenuWindowId = null;
        if (anchorToRestore) {
            restoreFocusSafely(anchorToRestore);
        }
    };

    const cancelPendingHoverFocus = () => {
        pendingHoverCandidate = null;
        if (pendingHoverTimerId !== null) {
            const clearTimerFn =
                typeof globalObject?.clearTimeout === "function"
                    ? globalObject.clearTimeout
                    : globalThis.clearTimeout;
            clearTimerFn.call(
                typeof globalObject?.clearTimeout === "function" ? globalObject : globalThis,
                pendingHoverTimerId
            );
            pendingHoverTimerId = null;
        }
        if (pendingHoverFrameId !== null) {
            if (typeof globalObject?.cancelAnimationFrame === "function") {
                globalObject.cancelAnimationFrame(pendingHoverFrameId);
            }
            pendingHoverFrameId = null;
        }
    };

    const resetHoverMotionState = () => {
        hoverMotionWindowId = null;
        hoverMotionOriginX = Number.NaN;
        hoverMotionOriginY = Number.NaN;
        hoverMotionLastX = Number.NaN;
        hoverMotionLastY = Number.NaN;
        hoverMotionConfirmed = false;
    };

    const acceptsHostPointerMovementDelta = (movementX, movementY) => {
        if (
            typeof movementX === "number" &&
            Number.isFinite(movementX) &&
            typeof movementY === "number" &&
            Number.isFinite(movementY)
        ) {
            if (movementX !== 0 || movementY !== 0) {
                hasObservedHostNonZeroMovement = true;
                return true;
            }
            if (hasObservedHostNonZeroMovement) {
                return false;
            }
        }
        return true;
    };

    const recordTileHoverMotion = (windowId, hostX, hostY) => {
        if (
            hoverMotionWindowId !== windowId ||
            !Number.isFinite(hoverMotionOriginX) ||
            !Number.isFinite(hoverMotionOriginY)
        ) {
            cancelPendingHoverFocus();
            hoverMotionWindowId = windowId;
            hoverMotionOriginX = hostX;
            hoverMotionOriginY = hostY;
            hoverMotionLastX = hostX;
            hoverMotionLastY = hostY;
            hoverMotionConfirmed = false;
            return { confirmed: false, prevX: Number.NaN, prevY: Number.NaN };
        }
        const prevX = hoverMotionLastX;
        const prevY = hoverMotionLastY;
        if (hostX === prevX && hostY === prevY) {
            return { confirmed: false, prevX, prevY };
        }
        hoverMotionLastX = hostX;
        hoverMotionLastY = hostY;
        const originDeltaX = hostX - hoverMotionOriginX;
        const originDeltaY = hostY - hoverMotionOriginY;
        if (originDeltaX * originDeltaX + originDeltaY * originDeltaY < HOVER_MOTION_CONFIRM_SQ) {
            return { confirmed: false, prevX, prevY };
        }
        hoverMotionConfirmed = true;
        return { confirmed: true, prevX, prevY };
    };

    const isHoverFocusSuppressed = () =>
        programmaticFocusDepth > 0 ||
        (typeof documentObject.hasFocus === "function" && !documentObject.hasFocus()) ||
        Boolean(isHoverFocusBlocked?.()) ||
        Boolean(documentObject.body?.classList?.contains?.("tile-is-dragging")) ||
        Boolean(documentObject.body?.classList?.contains?.("tile-is-transfer-dragging"));

    const resolveMeasurableHitWindow = (clientX, clientY, targetWindowId, targetShell) => {
        if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) {
            return { hitWindowId: null, measurable: false };
        }
        const stageClientRect =
            typeof container.getBoundingClientRect === "function"
                ? container.getBoundingClientRect()
                : null;
        if (stageClientRect && stageClientRect.width > 0 && stageClientRect.height > 0) {
            return {
                hitWindowId: resolveWindowAtPoint(clientX, clientY, () => stageClientRect, {
                    fallbackToFocused: false,
                }),
                measurable: true,
            };
        }
        const targetRect =
            typeof targetShell?.root?.getBoundingClientRect === "function"
                ? targetShell.root.getBoundingClientRect()
                : null;
        if (targetRect && targetRect.width > 0 && targetRect.height > 0) {
            const insideTarget =
                clientX >= targetRect.left &&
                clientX <= targetRect.right &&
                clientY >= targetRect.top &&
                clientY <= targetRect.bottom;
            return {
                hitWindowId: insideTarget ? targetWindowId : null,
                measurable: true,
            };
        }
        return { hitWindowId: null, measurable: false };
    };

    const commitPendingHoverFocus = () => {
        const candidate = pendingHoverCandidate;
        pendingHoverCandidate = null;
        if (
            disposed ||
            !latestHoverFocusEnabled ||
            activeActionMenu !== null ||
            candidate === null
        ) {
            return;
        }
        const { pointerSnapshot, target, trigger, windowId } = candidate;
        const shell = mountedShells.get(windowId);
        const record = store.getWindow(windowId);
        const activeWorkspace = store.getActiveWorkspace();
        if (
            !shell ||
            !record ||
            !activeWorkspace ||
            record.workspaceId !== activeWorkspace.id ||
            !latestLayout.leafRects.has(windowId) ||
            shell.root.hidden ||
            Boolean(/** @type {{ inert?: boolean }} */ (shell.root).inert) ||
            shell.root.classList?.contains?.("is-hidden-tile")
        ) {
            return;
        }
        if (
            !hoverMotionConfirmed ||
            hoverMotionWindowId !== windowId ||
            !Number.isFinite(hoverMotionLastX) ||
            !Number.isFinite(hoverMotionLastY)
        ) {
            return;
        }
        const { hitWindowId, measurable } = resolveMeasurableHitWindow(
            hoverMotionLastX,
            hoverMotionLastY,
            windowId,
            shell
        );
        if (measurable && hitWindowId !== windowId) {
            return;
        }
        if (activeWorkspace.focusedWindowId === windowId) {
            const activeElement = /** @type {HTMLElement | null} */ (
                documentObject.activeElement ?? null
            );
            if (activeElement !== null && shell.root.contains(activeElement)) {
                return;
            }
            if (isHoverFocusSuppressed()) {
                return;
            }
            if (activeElement === null || !isEditableTarget(activeElement)) {
                shell.focusTile?.();
            }
            return;
        }
        if (isHoverFocusSuppressed()) {
            return;
        }
        resetHoverMotionState();
        onFocusWindow(windowId, { pointerSnapshot, target, trigger });
    };

    const armHoverDwell = (windowId, target, trigger, pointerSnapshot) => {
        if (
            pendingHoverCandidate !== null &&
            pendingHoverCandidate.windowId === windowId &&
            (pendingHoverTimerId !== null || pendingHoverFrameId !== null)
        ) {
            pendingHoverCandidate = {
                pointerSnapshot,
                target,
                trigger,
                windowId,
            };
            return;
        }
        cancelPendingHoverFocus();
        pendingHoverCandidate = {
            pointerSnapshot,
            target,
            trigger,
            windowId,
        };
        const scheduleTimerFn =
            typeof globalObject?.setTimeout === "function"
                ? globalObject.setTimeout
                : globalThis.setTimeout;
        const timerReceiver =
            typeof globalObject?.setTimeout === "function" ? globalObject : globalThis;
        const flushAfterDwell = () => {
            pendingHoverTimerId = null;
            if (disposed || pendingHoverCandidate === null) {
                return;
            }
            if (typeof globalObject?.requestAnimationFrame === "function") {
                pendingHoverFrameId = globalObject.requestAnimationFrame(() => {
                    pendingHoverFrameId = null;
                    commitPendingHoverFocus();
                });
            } else {
                commitPendingHoverFocus();
            }
        };
        pendingHoverTimerId = scheduleTimerFn.call(
            timerReceiver,
            flushAfterDwell,
            HOVER_FOCUS_DWELL_MS
        );
        /** @type {{ unref?: () => void } | null} */ (
            /** @type {unknown} */ (pendingHoverTimerId)
        )?.unref?.();
    };

    const scheduleHoverFocus = (event, trigger) => {
        if (disposed || !latestHoverFocusEnabled || activeActionMenu !== null) {
            cancelPendingHoverFocus();
            resetHoverMotionState();
            return;
        }
        if (typeof event.buttons === "number" && event.buttons !== 0) {
            cancelPendingHoverFocus();
            resetHoverMotionState();
            return;
        }
        const tileElement = resolveHoveredTileElement(windowsLayer, event.target);
        if (tileElement === null) {
            cancelPendingHoverFocus();
            resetHoverMotionState();
            return;
        }
        const windowId = tileElement.dataset?.windowId ?? "";
        if (windowId.length === 0) {
            cancelPendingHoverFocus();
            resetHoverMotionState();
            return;
        }
        const shell = mountedShells.get(windowId);
        const record = store.getWindow(windowId);
        const activeWorkspace = store.getActiveWorkspace();
        if (
            !shell ||
            !record ||
            !activeWorkspace ||
            record.workspaceId !== activeWorkspace.id ||
            !latestLayout.leafRects.has(windowId) ||
            shell.root.hidden ||
            Boolean(/** @type {{ inert?: boolean }} */ (shell.root).inert) ||
            shell.root.classList?.contains?.("is-hidden-tile")
        ) {
            cancelPendingHoverFocus();
            resetHoverMotionState();
            return;
        }
        if (activeWorkspace.focusedWindowId === windowId) {
            const activeElement = /** @type {HTMLElement | null} */ (
                documentObject.activeElement ?? null
            );
            if (activeElement !== null && shell.root.contains(activeElement)) {
                cancelPendingHoverFocus();
                if (hoverMotionWindowId !== null && hoverMotionWindowId !== windowId) {
                    resetHoverMotionState();
                }
                return;
            }
        }
        const { hitWindowId, measurable } = resolveMeasurableHitWindow(
            event.clientX,
            event.clientY,
            windowId,
            shell
        );
        if (measurable && hitWindowId !== windowId) {
            cancelPendingHoverFocus();
            return;
        }
        const motion = recordTileHoverMotion(windowId, event.clientX, event.clientY);
        if (!motion.confirmed) {
            return;
        }
        if (isHoverFocusSuppressed()) {
            cancelPendingHoverFocus();
            return;
        }
        const pointerSnapshot = captureHoverPointerSnapshot(
            event,
            motion.prevX,
            motion.prevY,
            measurable ? hitWindowId : null
        );
        armHoverDwell(windowId, event?.target ?? null, trigger, pointerSnapshot);
    };

    /**
     * Handles a validated hover pointer move forwarded from a sandboxed external window iframe.
     * @param {string} windowId Target tiled window ID.
     * @param {SandboxHoverPointerDetail | null} [pointerDetail] Validated pointer coordinates.
     */
    const hoverFromSandbox = (windowId, pointerDetail = null) => {
        if (
            disposed ||
            !latestHoverFocusEnabled ||
            activeActionMenu !== null ||
            programmaticFocusDepth > 0 ||
            isHoverFocusSuppressed()
        ) {
            return;
        }
        const shell = mountedShells.get(windowId);
        const record = store.getWindow(windowId);
        const activeWorkspace = store.getActiveWorkspace();
        if (
            !shell ||
            !record ||
            !activeWorkspace ||
            record.workspaceId !== activeWorkspace.id ||
            !latestLayout.leafRects.has(windowId) ||
            shell.root.hidden ||
            Boolean(/** @type {{ inert?: boolean }} */ (shell.root).inert) ||
            shell.root.classList?.contains?.("is-hidden-tile")
        ) {
            return;
        }
        const rawX = pointerDetail?.clientX;
        const rawY = pointerDetail?.clientY;
        if (
            typeof rawX !== "number" ||
            !Number.isFinite(rawX) ||
            typeof rawY !== "number" ||
            !Number.isFinite(rawY)
        ) {
            return;
        }
        let hostX = rawX;
        let hostY = rawY;
        if (pointerDetail?.translatedToHost !== true) {
            const stageClientRect =
                typeof container.getBoundingClientRect === "function"
                    ? container.getBoundingClientRect()
                    : null;
            const leafRect = latestLayout.leafRects.get(windowId);
            if (
                stageClientRect &&
                stageClientRect.width > 0 &&
                stageClientRect.height > 0 &&
                leafRect
            ) {
                hostX = stageClientRect.left + leafRect.x + Math.min(Math.max(0, rawX), leafRect.width);
                hostY = stageClientRect.top + leafRect.y + Math.min(Math.max(0, rawY), leafRect.height);
            }
        }
        const { hitWindowId, measurable } = resolveMeasurableHitWindow(hostX, hostY, windowId, shell);
        if (measurable && hitWindowId !== windowId) {
            return;
        }
        const motion = recordTileHoverMotion(windowId, hostX, hostY);
        if (!motion.confirmed) {
            return;
        }
        if (activeWorkspace.focusedWindowId === windowId) {
            cancelPendingHoverFocus();
            return;
        }
        const pointerSnapshot = captureHoverPointerSnapshot(
            {
                clientX: hostX,
                clientY: hostY,
                isPrimary: true,
                isTrusted: true,
                movementX: pointerDetail?.movementX,
                movementY: pointerDetail?.movementY,
                pointerId: pointerDetail?.pointerId,
                screenX: pointerDetail?.screenX,
                screenY: pointerDetail?.screenY,
            },
            motion.prevX,
            motion.prevY,
            measurable ? hitWindowId : null
        );
        armHoverDwell(
            windowId,
            windowIdToIframe.get(windowId) ?? shell.root,
            "hover-pointermove",
            pointerSnapshot
        );
    };

    const cancelHoverFromSandbox = (windowId) => {
        if (pendingHoverCandidate !== null && pendingHoverCandidate.windowId === windowId) {
            cancelPendingHoverFocus();
        }
        if (hoverMotionWindowId === windowId) {
            resetHoverMotionState();
        }
    };

    const handleGlobalDismissMenu = (event) => {
        cancelPendingHoverFocus();
        resetHoverMotionState();
        if (activeActionMenu && !activeActionMenu.contains(event.target)) {
            closeActionMenu(false);
        }
    };

    const handleDocumentPointerMove = (event) => {
        if (!isMousePointerEventWithCoords(event)) {
            return;
        }
        if (event.isTrusted === false || event.isPrimary === false || programmaticFocusDepth > 0) {
            return;
        }
        if (typeof event.buttons === "number" && event.buttons !== 0) {
            cancelPendingHoverFocus();
            resetHoverMotionState();
            return;
        }
        if (!acceptsHostPointerMovementDelta(event.movementX, event.movementY)) {
            return;
        }
        scheduleHoverFocus(event, "hover-pointermove");
    };

    const handleDocumentPointerOut = (event) => {
        if (pendingHoverCandidate === null && hoverMotionWindowId === null) {
            return;
        }
        const relatedTarget = event?.relatedTarget ?? null;
        const fromTile = resolveHoveredTileElement(windowsLayer, event?.target);
        const toTile = resolveHoveredTileElement(windowsLayer, relatedTarget);
        const leavingViewport =
            event?.target === documentObject.documentElement && relatedTarget === null;
        if (
            leavingViewport ||
            (fromTile !== null &&
                pendingHoverCandidate !== null &&
                fromTile.dataset?.windowId === pendingHoverCandidate.windowId &&
                toTile !== fromTile)
        ) {
            cancelPendingHoverFocus();
        }
        if (
            leavingViewport ||
            (fromTile !== null &&
                hoverMotionWindowId !== null &&
                fromTile.dataset?.windowId === hoverMotionWindowId &&
                toTile !== fromTile)
        ) {
            resetHoverMotionState();
        }
    };

    const handleDocumentScroll = () => {
        if (pendingHoverCandidate !== null) {
            cancelPendingHoverFocus();
        }
        if (hoverMotionWindowId !== null) {
            resetHoverMotionState();
        }
    };

    const handleActionMenuKeyDown = (event) => {
        if (event.defaultPrevented || !activeActionMenu) {
            return;
        }
        if (event.ctrlKey || event.altKey || event.metaKey) {
            return;
        }
        if (event.key === "Escape" || event.key === "Tab") {
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation?.();
            closeActionMenu(true);
            return;
        }
        if (activeActionMenuItems.length === 0) {
            return;
        }
        if (event.key === "ArrowDown") {
            event.preventDefault();
            event.stopPropagation();
            const currentIndex = activeActionMenuItems.indexOf(
                /** @type {HTMLButtonElement} */ (documentObject.activeElement)
            );
            const nextIndex = (currentIndex + 1) % activeActionMenuItems.length;
            activeActionMenuItems[nextIndex]?.focus?.();
            return;
        }
        if (event.key === "ArrowUp") {
            event.preventDefault();
            event.stopPropagation();
            const currentIndex = activeActionMenuItems.indexOf(
                /** @type {HTMLButtonElement} */ (documentObject.activeElement)
            );
            const nextIndex =
                currentIndex <= 0 ? activeActionMenuItems.length - 1 : currentIndex - 1;
            activeActionMenuItems[nextIndex]?.focus?.();
            return;
        }
        if (event.key === "Home") {
            event.preventDefault();
            event.stopPropagation();
            activeActionMenuItems[0]?.focus?.();
            return;
        }
        if (event.key === "End") {
            event.preventDefault();
            event.stopPropagation();
            activeActionMenuItems[activeActionMenuItems.length - 1]?.focus?.();
        }
    };

    const handleWindowBlur = () => {
        if (activeActionMenu !== null) {
            closeActionMenu(false);
        }
        if (programmaticFocusDepth > 0) {
            return;
        }
        const activeEl = /** @type {HTMLElement | null} */ (documentObject.activeElement);
        if (activeEl && activeEl.tagName === "IFRAME") {
            const ownerWindowId =
                iframeToWindowId.get(/** @type {HTMLIFrameElement} */ (activeEl)) ??
                /** @type {HTMLElement | null} */ (activeEl.closest?.(".tile-window"))?.dataset
                    ?.windowId ??
                null;
            const activeWorkspace = store.getActiveWorkspace();
            if (
                ownerWindowId &&
                mountedShells.has(ownerWindowId) &&
                activeWorkspace?.focusedWindowId !== ownerWindowId
            ) {
                onFocusWindow(ownerWindowId, { target: activeEl, trigger: "window-blur-iframe" });
            }
        }
    };

    const handleWindowResize = () => {
        cancelPendingHoverFocus();
        resetHoverMotionState();
        if (activeActionMenu !== null) {
            closeActionMenu(false);
        }
    };

    documentObject.addEventListener("pointerdown", handleGlobalDismissMenu, true);
    documentObject.addEventListener("pointermove", handleDocumentPointerMove, {
        capture: true,
        passive: true,
    });
    documentObject.addEventListener("pointerout", handleDocumentPointerOut, {
        capture: true,
        passive: true,
    });
    documentObject.addEventListener("scroll", handleDocumentScroll, {
        capture: true,
        passive: true,
    });
    documentObject.addEventListener("keydown", handleActionMenuKeyDown, true);
    globalObject.addEventListener?.("blur", handleWindowBlur);
    globalObject.addEventListener?.("resize", handleWindowResize);

    const openActionMenuForWindow = (windowId, anchorElement) => {
        cancelPendingHoverFocus();
        closeActionMenu();
        const record = store.getWindow(windowId);
        const shell = mountedShells.get(windowId);
        if (!record || !shell) {
            return;
        }
        const typeSpec = store.getWindowType(record.typeId);

        const menu = documentObject.createElement("div");
        menu.className = "tile-action-menu";
        menu.setAttribute("role", "menu");

        const availability = shell.getDrawerAvailability();
        const drawerState = shell.getDrawerState();
        const activeWorkspace = store.getActiveWorkspace();
        const isMaximized = activeWorkspace?.layoutMode === "maximized";

        /** @type {Array<HTMLButtonElement>} */
        const menuItems = [];
        const addItem = (label, iconName, onClick, danger = false) => {
            const btn = documentObject.createElement("button");
            btn.type = "button";
            btn.className = danger ? "tile-action-item tile-action-danger" : "tile-action-item";
            btn.setAttribute("role", "menuitem");
            btn.append(
                createShellIcon(documentObject, iconName, "ui-icon-xs"),
                documentObject.createTextNode(label)
            );
            btn.addEventListener("click", () => {
                closeActionMenu();
                onClick();
            });
            menuItems.push(btn);
            menu.appendChild(btn);
        };

        const addSeparator = () => {
            const sep = documentObject.createElement("div");
            sep.className = "tile-action-sep";
            menu.appendChild(sep);
        };

        let hasAnyDrawer = false;
        for (const drawerEntry of ACTION_MENU_DRAWERS) {
            if (availability[drawerEntry.side]) {
                hasAnyDrawer = true;
                addItem(
                    drawerState[drawerEntry.openKey]
                        ? `Hide ${drawerEntry.label}`
                        : `Show ${drawerEntry.label}`,
                    drawerEntry.icon,
                    () => shell.toggleDrawer(/** @type {WindowDrawerSide} */ (drawerEntry.side))
                );
            }
        }
        if (hasAnyDrawer) {
            addSeparator();
        }

        if (!typeSpec?.singleton) {
            addItem("Split right (new)", "split-row", () =>
                onWindowAction("split-right", windowId)
            );
            addItem("Split below (new)", "split-column", () =>
                onWindowAction("split-bottom", windowId)
            );
            addItem("Duplicate window", "copy", () => onWindowAction("duplicate", windowId));
        }
        addItem("Flip split direction", "swap", () => onWindowAction("toggle-axis", windowId));
        addItem(
            isMaximized ? "Restore tiled mode" : "Maximize workspace",
            isMaximized ? "restore" : "maximize",
            () => onWindowAction("toggle-maximize", windowId)
        );
        const currentPresentationMode = shell.getPresentationMode?.() ?? "normal";
        addSeparator();
        addItem(
            currentPresentationMode === "pane-full"
                ? "Exit window full mode (Alt+F)"
                : "Window full mode (Alt+F)",
            currentPresentationMode === "pane-full" ? "restore" : "maximize",
            () =>
                onWindowAction(
                    "toggle-presentation-mode",
                    windowId,
                    "pane-full"
                )
        );
        addItem(
            currentPresentationMode === "app-fullscreen"
                ? "Exit app fullscreen (Alt+Shift+F)"
                : "App fullscreen (Alt+Shift+F)",
            currentPresentationMode === "app-fullscreen" ? "restore" : "maximize",
            () =>
                onWindowAction(
                    "toggle-presentation-mode",
                    windowId,
                    "app-fullscreen"
                )
        );
        addItem(
            currentPresentationMode === "os-fullscreen"
                ? "Exit screen fullscreen (F11)"
                : "Screen fullscreen (F11)",
            currentPresentationMode === "os-fullscreen" ? "restore" : "monitor",
            () =>
                onWindowAction(
                    "toggle-presentation-mode",
                    windowId,
                    "os-fullscreen"
                )
        );
        addSeparator();

        const wsRow = documentObject.createElement("div");
        wsRow.className = "tile-action-ws-row";
        const wsLabel = documentObject.createElement("span");
        wsLabel.className = "tile-action-ws-label";
        wsLabel.textContent = "Move to WS";
        wsRow.appendChild(wsLabel);

        const visibleWorkspaces = store.getVisibleWorkspaceCount();
        for (let wsId = 1; wsId <= visibleWorkspaces; wsId += 1) {
            const wsBtn = documentObject.createElement("button");
            wsBtn.type = "button";
            wsBtn.className = "tile-action-ws-btn";
            wsBtn.textContent = String(wsId);
            wsBtn.disabled = wsId === record.workspaceId;
            wsBtn.addEventListener("click", () => {
                closeActionMenu();
                onWindowAction("move-workspace", windowId, wsId);
            });
            if (!wsBtn.disabled) {
                menuItems.push(wsBtn);
            }
            wsRow.appendChild(wsBtn);
        }
        menu.appendChild(wsRow);
        addSeparator();

        addItem("Close window", "close", () => onWindowAction("close", windowId), true);

        documentObject.body?.appendChild(menu);
        const anchorRect = anchorElement.getBoundingClientRect();
        const menuRect = menu.getBoundingClientRect();
        const viewportW =
            typeof globalObject.innerWidth === "number" && Number.isFinite(globalObject.innerWidth)
                ? globalObject.innerWidth
                : 1280;
        const viewportH =
            typeof globalObject.innerHeight === "number" && Number.isFinite(globalObject.innerHeight)
                ? globalObject.innerHeight
                : 800;
        const left = Math.max(
            8,
            Math.min(anchorRect.right - menuRect.width, viewportW - menuRect.width - 8)
        );
        const top = Math.max(
            8,
            Math.min(anchorRect.bottom + 4, viewportH - menuRect.height - 8)
        );
        menu.style.left = `${Math.round(left)}px`;
        menu.style.top = `${Math.round(top)}px`;
        activeActionMenu = menu;
        activeActionMenuAnchor = anchorElement;
        activeActionMenuItems = menuItems;
        activeActionMenuWindowId = windowId;
        menuItems[0]?.focus?.();
    };

    const ensureShellMounted = (record) => {
        const existing = mountedShells.get(record.windowId);
        if (existing) {
            existing.syncRecord(record);
            return existing;
        }
        const typeSpec = store.getWindowType(record.typeId);
        const shell = createWindowShell({
            callbacks: {
                onBeforeCloseError,
                onClose: (id) => onWindowAction("close", id),
                onDrawerStateChange: (id, patch, changeOptions) =>
                    store.updateWindowDrawerState(id, patch, changeOptions),
                onDropTargetsChanged,
                onError,
                onExitPresentationMode,
                onFocus: (id, focusMeta) => onFocusWindow(id, focusMeta),
                onFocusTrace,
                onOpenActionMenu: openActionMenuForWindow,
                onProgrammaticFocusChange: (active) => {
                    programmaticFocusDepth = Math.max(0, programmaticFocusDepth + (active ? 1 : -1));
                },
                onRegisterClipboardTarget,
                onRegisterStateProvider,
                onSetPresentationMode,
                onStartDrawerResize,
                onStartTransferDrag,
                onStartWindowDrag,
                onToggleMaximize: (id) => onWindowAction("toggle-maximize", id),
                onUnregisterClipboardWindow,
                onUpdateMeta: (id, patch) => store.updateWindowMeta(id, patch),
            },
            documentObject,
            record,
        });
        mountedShells.set(record.windowId, shell);
        windowsLayer.appendChild(shell.root);
        const launchParams = record.launchParams ?? null;
        const restoredState = record.restoredState ?? null;
        record.launchParams = null;
        record.restoredState = null;
        shell.mountPlugin(typeSpec, record.workspaceId, { launchParams, restoredState });

        const iframes = shell.root.querySelectorAll?.("iframe") ?? [];
        for (const iframe of iframes) {
            iframeToWindowId.set(iframe, record.windowId);
            windowIdToIframe.set(record.windowId, iframe);
        }
        return shell;
    };

    const renderEmptyLaunchpad = (workspaceId) => {
        const workspace = store.getWorkspace(workspaceId);
        const label = workspace?.label ?? "";
        const launchableTypes = store.getWindowTypes().filter(isTypeLaunchable);
        const launchableTypesSignature = launchableTypes
            .map(
                (typeSpec) =>
                    `${typeSpec.typeId}:${typeSpec.icon}:${typeSpec.title}:${typeSpec.description || typeSpec.pluginId}`
            )
            .join("\u001f");
        const signature = `${workspaceId}|${label}|${launchableTypesSignature}`;
        if (signature === lastEmptyLaunchpadSignature) {
            return;
        }
        lastEmptyLaunchpadSignature = signature;

        const heading = documentObject.createElement("h2");
        heading.className = "tile-empty-title";
        heading.textContent = label
            ? `Workspace ${workspaceId}: ${label}`
            : `Workspace ${workspaceId}`;

        const subtitle = documentObject.createElement("p");
        subtitle.className = "tile-empty-subtitle";
        subtitle.textContent =
            "Open a plugin window below or from the Ribbon. Additional windows tile automatically.";

        const grid = documentObject.createElement("div");
        grid.className = "tile-empty-grid";
        for (const typeSpec of launchableTypes) {
            const card = documentObject.createElement("button");
            card.type = "button";
            card.className = "tile-empty-card";
            card.dataset.typeId = typeSpec.typeId;
            card.append(
                createShellIcon(documentObject, typeSpec.icon),
                createSpan(documentObject, "tile-empty-card-title", typeSpec.title),
                createSpan(
                    documentObject,
                    "tile-empty-card-desc",
                    typeSpec.description || typeSpec.pluginId
                )
            );
            card.addEventListener("click", () => onSpawnType(typeSpec.typeId));
            grid.appendChild(card);
        }
        emptyLaunchpad.replaceChildren(heading, subtitle, grid);
    };

    const clearGutters = () => {
        if (mountedGutters.size === 0) {
            return;
        }
        for (const entry of mountedGutters.values()) {
            entry.element.remove();
        }
        mountedGutters.clear();
    };

    const renderGutters = (gutters, hitPx) => {
        const activeSplitIds = new Set();
        for (const gutter of gutters) {
            activeSplitIds.add(gutter.splitId);
            let entry = mountedGutters.get(gutter.splitId);
            if (!entry) {
                const handle = documentObject.createElement("div");
                handle.setAttribute("role", "separator");
                handle.setAttribute("aria-label", "Resize split panes");
                handle.tabIndex = 0;
                entry = {
                    axis: "",
                    element: handle,
                    gutter,
                    heightPx: -1,
                    leftPx: Number.NaN,
                    topPx: Number.NaN,
                    valueNow: -1,
                    widthPx: -1,
                };
                mountedGutters.set(gutter.splitId, entry);

                const currentEntry = entry;
                handle.addEventListener("pointerdown", (event) => {
                    if (event.button === 0) {
                        event.preventDefault();
                        onStartGutterResize(event, currentEntry.gutter);
                    }
                });
                handle.addEventListener("dblclick", () => {
                    onResetSplitRatio(currentEntry.gutter.splitId);
                });
                handle.addEventListener("keydown", (event) => {
                    const liveGutter = currentEntry.gutter;
                    const step = event.shiftKey ? 0.1 : 0.04;
                    const isRow = liveGutter.axis === "row";
                    if ((isRow && event.key === "ArrowLeft") || (!isRow && event.key === "ArrowUp")) {
                        event.preventDefault();
                        onKeyboardResizeSplit(liveGutter.splitId, -step);
                    } else if (
                        (isRow && event.key === "ArrowRight") ||
                        (!isRow && event.key === "ArrowDown")
                    ) {
                        event.preventDefault();
                        onKeyboardResizeSplit(liveGutter.splitId, step);
                    } else if (event.key === "Enter" || event.key === "0") {
                        event.preventDefault();
                        onResetSplitRatio(liveGutter.splitId);
                    }
                });
                guttersLayer.appendChild(handle);
            } else {
                entry.gutter = gutter;
            }

            const handle = entry.element;
            const isRow = gutter.axis === "row";
            if (entry.axis !== gutter.axis) {
                entry.axis = gutter.axis;
                handle.className = isRow
                    ? "tile-split-gutter tile-split-gutter-row"
                    : "tile-split-gutter tile-split-gutter-column";
                handle.setAttribute("aria-orientation", isRow ? "vertical" : "horizontal");
            }
            const nextValueNow = Math.round(gutter.ratio * 100);
            if (entry.valueNow !== nextValueNow) {
                entry.valueNow = nextValueNow;
                handle.setAttribute("aria-valuenow", String(nextValueNow));
            }

            const offset = Math.round((hitPx - (isRow ? gutter.width : gutter.height)) / 2);
            const nextLeft = isRow ? gutter.x - offset : gutter.x;
            const nextTop = isRow ? gutter.y : gutter.y - offset;
            const nextWidth = isRow ? hitPx : gutter.width;
            const nextHeight = isRow ? gutter.height : hitPx;
            if (entry.leftPx !== nextLeft) {
                entry.leftPx = nextLeft;
                handle.style.left = `${nextLeft}px`;
            }
            if (entry.topPx !== nextTop) {
                entry.topPx = nextTop;
                handle.style.top = `${nextTop}px`;
            }
            if (entry.widthPx !== nextWidth) {
                entry.widthPx = nextWidth;
                handle.style.width = `${nextWidth}px`;
            }
            if (entry.heightPx !== nextHeight) {
                entry.heightPx = nextHeight;
                handle.style.height = `${nextHeight}px`;
            }
        }
        for (const [splitId, entry] of [...mountedGutters.entries()]) {
            if (!activeSplitIds.has(splitId)) {
                entry.element.remove();
                mountedGutters.delete(splitId);
            }
        }
    };

    const reconcile = (stageRect, policy, liveSplitOverride = null) => {
        if (disposed) {
            return latestLayout;
        }
        latestEffectiveMode = policy.effectiveMode;
        latestHoverFocusEnabled = policy.hoverFocusEnabled === true;
        if (!latestHoverFocusEnabled || latestEffectiveMode !== "tiled") {
            cancelPendingHoverFocus();
            resetHoverMotionState();
        }
        const prevLeafRects = latestLayout.leafRects;
        const prevFocusedWindowId = lastFocusedWindowId;
        if (liveSplitOverride !== null && policy.effectiveMode === "tiled") {
            cancelPendingHoverFocus();
            resetHoverMotionState();
            const tiledLayout = computeStageLayout(liveSplitOverride, stageRect, {
                gapPx: policy.gapPx,
                minSizeByWindowId: store.getMinSizeMap(),
                outerGapPx: policy.outerGapPx,
            });
            latestLayout = tiledLayout;
            const focusedWindowId = store.getActiveWorkspace()?.focusedWindowId ?? null;
            for (const [windowId, rect] of tiledLayout.leafRects.entries()) {
                const shell = mountedShells.get(windowId);
                if (!shell) {
                    continue;
                }
                shell.setHidden(false);
                shell.setFocused(windowId === focusedWindowId);
                shell.applyGeometry(rect, {
                    headerMode: policy.headerMode,
                    isMaximized: false,
                });
            }
            renderGutters(tiledLayout.gutters, policy.gutterHitPx);
            return tiledLayout;
        }

        const allWindows = store.getAllWindows();
        const aliveById = new Map(allWindows.map((record) => [record.windowId, record]));

        for (const [windowId, shell] of [...mountedShells.entries()]) {
            const nextRecord = aliveById.get(windowId) ?? null;
            if (nextRecord === null || shell.typeId !== nextRecord.typeId) {
                shell.dispose();
                mountedShells.delete(windowId);
                windowIdToIframe.delete(windowId);
            }
        }
        for (const record of allWindows) {
            ensureShellMounted(record);
        }

        const activeWorkspace = store.getActiveWorkspace();
        const activeWorkspaceId = store.getActiveWorkspaceId();
        const activeTree = liveSplitOverride ?? activeWorkspace?.root ?? null;

        if (!activeTree) {
            cancelPendingHoverFocus();
            resetHoverMotionState();
            latestLayout = createEmptyStageLayout();
            clearGutters();
            if (activeActionMenu !== null) {
                closeActionMenu(false);
            }
            for (const shell of mountedShells.values()) {
                shell.setHidden(true);
                shell.setFocused(false);
            }
            lastFocusedWindowId = null;
            renderEmptyLaunchpad(activeWorkspaceId);
            emptyLaunchpad.hidden = false;
            return latestLayout;
        }

        emptyLaunchpad.hidden = true;
        const fullscreenSession = getActiveFullscreenSession?.() ?? null;
        const activeFullscreenId =
            fullscreenSession !== null &&
            aliveById.has(fullscreenSession.windowId) &&
            mountedShells.has(fullscreenSession.windowId)
                ? fullscreenSession.windowId
                : null;
        const isMaximized = activeFullscreenId !== null || policy.effectiveMode !== "tiled";
        const focusedWindowId = activeFullscreenId ?? activeWorkspace?.focusedWindowId ?? null;

        if (isMaximized) {
            cancelPendingHoverFocus();
            resetHoverMotionState();
            const maxRect = {
                height: Math.max(0, Math.round(stageRect.height)),
                width: Math.max(0, Math.round(stageRect.width)),
                x: 0,
                y: 0,
            };
            /** @type {Map<string, TileRect>} */
            const maxLeafRects = new Map();
            const focusedRecord = focusedWindowId ? (aliveById.get(focusedWindowId) ?? null) : null;
            if (
                focusedWindowId &&
                focusedRecord !== null &&
                (activeFullscreenId === focusedWindowId ||
                    focusedRecord.workspaceId === activeWorkspaceId) &&
                mountedShells.has(focusedWindowId)
            ) {
                maxLeafRects.set(focusedWindowId, maxRect);
            }
            latestLayout = {
                exceedsStageBounds: false,
                gutters: [],
                leafRects: maxLeafRects,
                requiredSize: { height: maxRect.height, width: maxRect.width },
                splitRects: new Map(),
            };
            for (const [windowId, shell] of mountedShells.entries()) {
                const isTarget = maxLeafRects.has(windowId);
                shell.setHidden(!isTarget);
                shell.setFocused(isTarget);
                if (isTarget) {
                    shell.applyGeometry(maxRect, {
                        headerMode: policy.headerMode,
                        isMaximized: true,
                    });
                }
            }
            lastFocusedWindowId = maxLeafRects.size > 0 ? focusedWindowId : null;
            if (activeActionMenuWindowId !== null && !maxLeafRects.has(activeActionMenuWindowId)) {
                closeActionMenu(false);
            }
            clearGutters();
            return latestLayout;
        }

        const tiledLayout = computeStageLayout(activeTree, stageRect, {
            gapPx: policy.gapPx,
            minSizeByWindowId: store.getMinSizeMap(),
            outerGapPx: policy.outerGapPx,
        });
        latestLayout = tiledLayout;

        for (const [windowId, shell] of mountedShells.entries()) {
            const record = aliveById.get(windowId) ?? null;
            const rect =
                record && record.workspaceId === activeWorkspaceId
                    ? tiledLayout.leafRects.get(windowId)
                    : null;
            if (!rect) {
                shell.setHidden(true);
                shell.setFocused(false);
                continue;
            }
            shell.setHidden(false);
            shell.setFocused(windowId === focusedWindowId);
            shell.applyGeometry(rect, {
                headerMode: policy.headerMode,
                isMaximized: false,
            });
        }

        const nextFocusedWindowId =
            focusedWindowId !== null && tiledLayout.leafRects.has(focusedWindowId)
                ? focusedWindowId
                : null;
        if (
            nextFocusedWindowId !== prevFocusedWindowId ||
            haveLeafRectsChanged(prevLeafRects, tiledLayout.leafRects)
        ) {
            cancelPendingHoverFocus();
            resetHoverMotionState();
        }
        lastFocusedWindowId = nextFocusedWindowId;
        if (activeActionMenuWindowId !== null) {
            const menuRecord = aliveById.get(activeActionMenuWindowId) ?? null;
            const menuWindowVisible =
                menuRecord !== null &&
                mountedShells.has(activeActionMenuWindowId) &&
                menuRecord.workspaceId === activeWorkspaceId &&
                tiledLayout.leafRects.has(activeActionMenuWindowId);
            if (!menuWindowVisible) {
                closeActionMenu(false);
            }
        }

        renderGutters(tiledLayout.gutters, policy.gutterHitPx);
        return tiledLayout;
    };

    const setDropPreview = (dropTarget) => {
        if (!dropTarget || !dropTarget.previewRect) {
            if (!lastDropPreviewHidden) {
                lastDropPreviewHidden = true;
                dropPreview.hidden = true;
            }
            return;
        }
        const { previewRect } = dropTarget;
        const nextLeft = Math.round(previewRect.x);
        const nextTop = Math.round(previewRect.y);
        const nextWidth = Math.round(previewRect.width);
        const nextHeight = Math.round(previewRect.height);
        const nextKind = dropTarget.placement === "center" ? "swap" : "split";
        const nextLabel = DROP_PREVIEW_LABELS[dropTarget.placement] ?? "Move";
        if (nextLeft !== lastDropPreviewLeft) {
            lastDropPreviewLeft = nextLeft;
            dropPreview.style.left = `${nextLeft}px`;
        }
        if (nextTop !== lastDropPreviewTop) {
            lastDropPreviewTop = nextTop;
            dropPreview.style.top = `${nextTop}px`;
        }
        if (nextWidth !== lastDropPreviewWidth) {
            lastDropPreviewWidth = nextWidth;
            dropPreview.style.width = `${nextWidth}px`;
        }
        if (nextHeight !== lastDropPreviewHeight) {
            lastDropPreviewHeight = nextHeight;
            dropPreview.style.height = `${nextHeight}px`;
        }
        if (nextKind !== lastDropPreviewKind) {
            lastDropPreviewKind = nextKind;
            dropPreview.dataset.dropKind = nextKind;
        }
        if (nextLabel !== lastDropPreviewLabel) {
            lastDropPreviewLabel = nextLabel;
            dropPreviewLabel.textContent = nextLabel;
        }
        if (lastDropPreviewHidden) {
            lastDropPreviewHidden = false;
            dropPreview.hidden = false;
        }
    };

    /**
     * @param {number} clientX
     * @param {number} clientY
     * @param {(() => DOMRect | null) | null} [getCachedStageClientRect]
     * @param {{ fallbackToFocused?: boolean } | null} [hitOptions]
     * @returns {string | null}
     */
    const resolveWindowAtPoint = (
        clientX,
        clientY,
        getCachedStageClientRect = null,
        hitOptions = null
    ) => {
        const fallbackToFocused = hitOptions?.fallbackToFocused !== false;
        const activeWorkspace = store.getActiveWorkspace();
        if (!activeWorkspace || !activeWorkspace.root) {
            return null;
        }
        if (latestEffectiveMode !== "tiled" && fallbackToFocused) {
            return activeWorkspace.focusedWindowId ?? null;
        }
        const stageClientRect =
            typeof getCachedStageClientRect === "function"
                ? getCachedStageClientRect()
                : typeof container.getBoundingClientRect === "function"
                  ? container.getBoundingClientRect()
                  : null;
        if (latestEffectiveMode !== "tiled") {
            if (
                stageClientRect &&
                stageClientRect.width > 0 &&
                stageClientRect.height > 0 &&
                (clientX < stageClientRect.left ||
                    clientX > stageClientRect.right ||
                    clientY < stageClientRect.top ||
                    clientY > stageClientRect.bottom)
            ) {
                return null;
            }
            return activeWorkspace.focusedWindowId ?? null;
        }
        if (stageClientRect && stageClientRect.width > 0 && stageClientRect.height > 0) {
            const localX = clientX - stageClientRect.left;
            const localY = clientY - stageClientRect.top;
            for (const [windowId, rect] of latestLayout.leafRects.entries()) {
                if (
                    localX >= rect.x &&
                    localX <= rect.x + rect.width &&
                    localY >= rect.y &&
                    localY <= rect.y + rect.height
                ) {
                    return windowId;
                }
            }
            return fallbackToFocused ? (activeWorkspace.focusedWindowId ?? null) : null;
        }
        for (const windowId of latestLayout.leafRects.keys()) {
            const shell = mountedShells.get(windowId);
            const rect =
                typeof shell?.root?.getBoundingClientRect === "function"
                    ? shell.root.getBoundingClientRect()
                    : null;
            if (
                rect &&
                rect.width > 0 &&
                rect.height > 0 &&
                clientX >= rect.left &&
                clientX <= rect.right &&
                clientY >= rect.top &&
                clientY <= rect.bottom
            ) {
                return windowId;
            }
        }
        if (latestLayout.leafRects.size === 1) {
            return latestLayout.leafRects.keys().next().value ?? null;
        }
        return fallbackToFocused ? (activeWorkspace.focusedWindowId ?? null) : null;
    };

    const applyFocusChange = (previousWindowId, nextWindowId, focusOptions = {}) => {
        if (disposed || latestEffectiveMode !== "tiled") {
            return false;
        }
        if ((getActiveFullscreenSession?.() ?? null) !== null) {
            return false;
        }
        cancelPendingHoverFocus();
        if (nextWindowId !== previousWindowId) {
            resetHoverMotionState();
        }
        const nextShell = nextWindowId ? (mountedShells.get(nextWindowId) ?? null) : null;
        if (nextWindowId !== null && (!nextShell || !latestLayout.leafRects.has(nextWindowId))) {
            return false;
        }
        if (nextShell) {
            nextShell.setFocused(true);
            if (focusOptions.focusNewTile === true) {
                nextShell.focusTile?.();
            }
        }
        const prevShell =
            previousWindowId && previousWindowId !== nextWindowId
                ? (mountedShells.get(previousWindowId) ?? null)
                : null;
        if (prevShell) {
            prevShell.setFocused(false);
        }
        if (
            lastFocusedWindowId !== null &&
            lastFocusedWindowId !== nextWindowId &&
            lastFocusedWindowId !== previousWindowId
        ) {
            mountedShells.get(lastFocusedWindowId)?.setFocused(false);
        }
        lastFocusedWindowId = nextWindowId;
        return true;
    };

    return {
        applyFocusChange,
        async canCloseAllWindows() {
            if (disposed) {
                return false;
            }
            const approvedShells = new Set();
            let iterations = 0;
            while (!disposed) {
                /** @type {(MountedWindowShell & { focusTile?: () => void }) | null} */
                let nextShell = null;
                for (const shell of mountedShells.values()) {
                    if (!approvedShells.has(shell)) {
                        nextShell = shell;
                        break;
                    }
                }
                if (nextShell === null) {
                    return !disposed;
                }
                if (iterations >= MAX_CLOSE_GUARD_ITERATIONS) {
                    return false;
                }
                iterations += 1;
                if (typeof nextShell.canClose === "function") {
                    const allowed = await nextShell.canClose();
                    if (disposed) {
                        return false;
                    }
                    if (mountedShells.get(nextShell.windowId) !== nextShell) {
                        continue;
                    }
                    if (!allowed) {
                        return false;
                    }
                }
                approvedShells.add(nextShell);
            }
            return false;
        },
        cancelHoverFromSandbox,
        closeActionMenu: () => closeActionMenu(false),
        dispose() {
            if (disposed) {
                return;
            }
            disposed = true;
            cancelPendingHoverFocus();
            resetHoverMotionState();
            closeActionMenu(false);
            clearGutters();
            documentObject.removeEventListener("pointerdown", handleGlobalDismissMenu, true);
            documentObject.removeEventListener("pointermove", handleDocumentPointerMove, true);
            documentObject.removeEventListener("pointerout", handleDocumentPointerOut, true);
            documentObject.removeEventListener("scroll", handleDocumentScroll, true);
            documentObject.removeEventListener("keydown", handleActionMenuKeyDown, true);
            globalObject.removeEventListener?.("blur", handleWindowBlur);
            globalObject.removeEventListener?.("resize", handleWindowResize);
            for (const shell of mountedShells.values()) {
                shell.dispose();
            }
            mountedShells.clear();
            windowIdToIframe.clear();
            lastEmptyLaunchpadSignature = "";
            emptyLaunchpad.replaceChildren();
            windowsLayer.remove();
            guttersLayer.remove();
            dropPreview.remove();
            emptyLaunchpad.remove();
        },
        focusFromSandbox(windowId) {
            if (mountedShells.has(windowId)) {
                cancelPendingHoverFocus();
                resetHoverMotionState();
                closeActionMenu(false);
                onFocusWindow(windowId, {
                    target: windowIdToIframe.get(windowId) ?? null,
                    trigger: "sandbox",
                });
            }
        },
        getLatestLayout: () => latestLayout,
        getWindowIframe: (windowId) => windowIdToIframe.get(windowId) ?? null,
        getWindowShell: (windowId) => mountedShells.get(windowId) ?? null,
        hoverFromSandbox,
        isActionMenuOpen: () => activeActionMenu !== null,
        reconcile,
        registerWindowIframe(windowId, iframeElement) {
            if (iframeElement && mountedShells.has(windowId)) {
                iframeToWindowId.set(iframeElement, windowId);
                windowIdToIframe.set(windowId, iframeElement);
            }
        },
        resolveWindowAtPoint,
        setDropPreview,
    };
}

/**
 * Returns `true` when two `leafRects` maps differ in window membership or rounded geometry.
 * @param {Map<string, TileRect>} previousRects Prior stage layout leaf rectangles.
 * @param {Map<string, TileRect>} nextRects Newly computed stage layout leaf rectangles.
 * @returns {boolean}
 */
function haveLeafRectsChanged(previousRects, nextRects) {
    if (previousRects.size !== nextRects.size) {
        return true;
    }
    for (const [windowId, nextRect] of nextRects.entries()) {
        const previousRect = previousRects.get(windowId);
        if (
            !previousRect ||
            Math.round(previousRect.x) !== Math.round(nextRect.x) ||
            Math.round(previousRect.y) !== Math.round(nextRect.y) ||
            Math.round(previousRect.width) !== Math.round(nextRect.width) ||
            Math.round(previousRect.height) !== Math.round(nextRect.height)
        ) {
            return true;
        }
    }
    return false;
}

/**
 * Captures a privacy-safe primitive snapshot of a hover `pointermove` event for rapid-switch
 * and oscillation diagnostics.
 * @param {any} event Mouse `PointerEvent` candidate.
 * @param {number} prevX Prior tracked `clientX`.
 * @param {number} prevY Prior tracked `clientY`.
 * @param {string | null} hitWindowId Window ID resolved geometrically at `(clientX, clientY)`.
 * @returns {HoverPointerSnapshot}
 */
function captureHoverPointerSnapshot(event, prevX, prevY, hitWindowId) {
    return {
        hitWindowId,
        mvX:
            typeof event.movementX === "number" && Number.isFinite(event.movementX)
                ? Math.round(event.movementX)
                : null,
        mvY:
            typeof event.movementY === "number" && Number.isFinite(event.movementY)
                ? Math.round(event.movementY)
                : null,
        pid:
            typeof event.pointerId === "number" && Number.isFinite(event.pointerId)
                ? Math.round(event.pointerId)
                : null,
        prevX: Number.isFinite(prevX) ? Math.round(prevX) : null,
        prevY: Number.isFinite(prevY) ? Math.round(prevY) : null,
        primary: typeof event.isPrimary === "boolean" ? (event.isPrimary ? 1 : 0) : -1,
        scrX:
            typeof event.screenX === "number" && Number.isFinite(event.screenX)
                ? Math.round(event.screenX)
                : null,
        scrY:
            typeof event.screenY === "number" && Number.isFinite(event.screenY)
                ? Math.round(event.screenY)
                : null,
        trusted: typeof event.isTrusted === "boolean" ? (event.isTrusted ? 1 : 0) : -1,
        x: Math.round(event.clientX),
        y: Math.round(event.clientY),
    };
}

function createEmptyStageLayout() {
    return {
        exceedsStageBounds: false,
        gutters: [],
        leafRects: new Map(),
        requiredSize: { height: 0, width: 0 },
        splitRects: new Map(),
    };
}

function createSpan(documentObject, className, text) {
    const span = documentObject.createElement("span");
    span.className = className;
    span.textContent = text;
    return span;
}

/**
 * Returns true when `event` is a mouse `PointerEvent` carrying finite viewport coordinates.
 * @param {any} event Candidate DOM pointer event.
 * @returns {boolean}
 */
function isMousePointerEventWithCoords(event) {
    return (
        Boolean(event) &&
        event.pointerType === "mouse" &&
        typeof event.clientX === "number" &&
        typeof event.clientY === "number" &&
        Number.isFinite(event.clientX) &&
        Number.isFinite(event.clientY)
    );
}

/**
 * Resolves the enclosing mounted `.tile-window` element inside `windowsLayer` for `target`.
 * @param {HTMLElement} windowsLayer Flat `.tile-stage-windows` container.
 * @param {EventTarget | Node | null | undefined} target Pointer event target.
 * @returns {HTMLElement | null}
 */
function resolveHoveredTileElement(windowsLayer, target) {
    if (!target || typeof target !== "object") {
        return null;
    }
    const candidate = /** @type {any} */ (target);
    /** @type {HTMLElement | null} */
    let tileElement = null;
    if (typeof candidate.closest === "function") {
        tileElement = candidate.closest(".tile-window");
    } else {
        let current = candidate;
        while (current !== null && current !== undefined) {
            if (current.classList?.contains?.("tile-window")) {
                tileElement = current;
                break;
            }
            current = current.parentNode ?? null;
        }
    }
    if (tileElement === null || !windowsLayer.contains(tileElement)) {
        return null;
    }
    return tileElement;
}
