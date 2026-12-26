// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure geometry, edge auto-scroll, pointer-capture, ghost DOM rendering, and drag-session
 * lifecycle helpers backing `pointer_drag.js`.
 */

import { readBoundingRect } from "./dom_helpers.js";

export const AUTO_SCROLL_BASE_FRAME_MS = 1000 / 60;
const AUTO_SCROLL_EDGE_PX = 40;
const AUTO_SCROLL_MAX_DELTA_MS = 100;
const AUTO_SCROLL_STEP_PX = 14;
const DRAG_ACTIVATION_THRESHOLD_PX = 6;
const GHOST_OFFSET_X_PX = 14;
const GHOST_OFFSET_Y_PX = 12;

/**
 * Transitions a pending pointer drag into active state and mounts the floating ghost pill.
 * @param {Document} documentObject DOM document factory.
 * @param {ActiveDragSession} session Active drag session.
 * @param {number} pointerX Current viewport X coordinate.
 * @param {number} pointerY Current viewport Y coordinate.
 * @param {PointerDragConfig} config Normalized controller configuration.
 */
export function activateDragSession(documentObject, session, pointerX, pointerY, config) {
    session.active = true;
    capturePointerSafely(session.captureTarget, session.pointerId);
    session.sourceElement?.classList?.add("skit-dragging-source");
    documentObject.body?.classList?.add("skit-is-dragging");

    const ghost = documentObject.createElement("div");
    ghost.className = "skit-drag-ghost";
    ghost.style.left = "0px";
    ghost.style.top = "0px";

    const title = documentObject.createElement("span");
    title.className = "skit-drag-ghost-label";
    title.textContent = session.label;

    const initialModeText = config.showModeBadge
        ? session.mode === "copy"
            ? config.copyModeLabel
            : config.moveModeLabel
        : "";
    const badge = documentObject.createElement("span");
    badge.className = "skit-drag-ghost-mode";
    badge.textContent = initialModeText;
    badge.hidden = initialModeText.length === 0;

    const isCopyMode = session.mode === "copy";
    ghost.classList.toggle("skit-drag-ghost-copy", isCopyMode);
    ghost.append(title, badge);
    if (documentObject.body) {
        documentObject.body.appendChild(ghost);
    }
    session.ghostCopyMode = isCopyMode;
    session.ghostElement = ghost;
    session.ghostModeBadge = badge;
    session.ghostModeText = initialModeText;
    positionGhost(ghost, pointerX, pointerY);
}

/**
 * Applies batched transform, edge auto-scroll, drop-target highlight, and ghost text writes.
 * @param {ActiveDragSession} session Active drag session.
 * @param {UiResolvedDropTarget | null} resolved Resolved target descriptor.
 * @param {HTMLElement | null} scrollContainer Optional edge-scrollable container.
 * @param {{ nextScrollLeft: number | null, nextScrollTop: number | null } | null} scrollDelta Computed scroll update.
 * @param {number} pointerX Current viewport X coordinate.
 * @param {number} pointerY Current viewport Y coordinate.
 * @param {PointerDragConfig} config Normalized controller configuration.
 */
export function applyDropTargetUpdates(
    session,
    resolved,
    scrollContainer,
    scrollDelta,
    pointerX,
    pointerY,
    config
) {
    session.lastPointerX = pointerX;
    session.lastPointerY = pointerY;
    positionGhost(session.ghostElement, pointerX, pointerY);
    if (scrollContainer && scrollDelta !== null) {
        if (scrollDelta.nextScrollTop !== null) {
            scrollContainer.scrollTop = scrollDelta.nextScrollTop;
        }
        if (scrollDelta.nextScrollLeft !== null) {
            scrollContainer.scrollLeft = scrollDelta.nextScrollLeft;
        }
    }
    const nextHighlight = resolved?.element ?? null;
    if (session.highlightedElement !== nextHighlight) {
        clearDropHighlight(session);
        if (nextHighlight !== null) {
            nextHighlight.classList.add("skit-drop-target");
            session.highlightedElement = nextHighlight;
        }
    }
    session.resolvedTarget = resolved;
    syncGhostContent(session, config);
}

/**
 * Captures a defensive drop payload snapshot from an active drag session.
 * @param {ActiveDragSession} session Active drag session.
 * @returns {UiPointerDropPayload}
 */
export function buildDropPayload(session) {
    return {
        items: [...session.items],
        mode: session.mode,
        sourceZone: session.sourceZone,
        target: session.resolvedTarget ? session.resolvedTarget.target : null,
    };
}

/**
 * Computes the next `scrollTop` and `scrollLeft` for edge auto-scrolling using layout reads only,
 * scaling scroll distance proportionally by `deltaMs` relative to a 60Hz baseline frame.
 * @param {HTMLElement} scrollContainer Scrollable container element.
 * @param {number} pointerX Pointer viewport X coordinate.
 * @param {number} pointerY Pointer viewport Y coordinate.
 * @param {number} [deltaMs] Elapsed milliseconds since the previous auto-scroll frame.
 * @returns {{ nextScrollLeft: number | null, nextScrollTop: number | null } | null}
 */
export function computeEdgeAutoScroll(
    scrollContainer,
    pointerX,
    pointerY,
    deltaMs = AUTO_SCROLL_BASE_FRAME_MS
) {
    if (!Number.isFinite(deltaMs) || deltaMs <= 0) {
        return null;
    }
    const clampedDeltaMs = Math.min(AUTO_SCROLL_MAX_DELTA_MS, deltaMs);
    const stepPx = AUTO_SCROLL_STEP_PX * (clampedDeltaMs / AUTO_SCROLL_BASE_FRAME_MS);
    if (stepPx <= 0) {
        return null;
    }
    const rect = readBoundingRect(scrollContainer);
    if (rect === null) {
        return null;
    }
    const nextScrollTop = computeAxisScroll(
        pointerY,
        rect.top,
        rect.bottom,
        scrollContainer.scrollTop,
        scrollContainer.scrollHeight,
        scrollContainer.clientHeight,
        stepPx
    );
    const nextScrollLeft = computeAxisScroll(
        pointerX,
        rect.left,
        rect.right,
        scrollContainer.scrollLeft,
        scrollContainer.scrollWidth,
        scrollContainer.clientWidth,
        stepPx
    );
    if (nextScrollTop === null && nextScrollLeft === null) {
        return null;
    }
    return { nextScrollLeft, nextScrollTop };
}

/**
 * Validates drag start inputs and constructs a monomorphic pending `ActiveDragSession`.
 * @param {PointerEvent} event Triggering pointerdown event.
 * @param {{ items: ReadonlyArray<string>, label?: string, sourceElement?: HTMLElement | null, sourceZone?: string | null }} dragOptions Items, label, and source metadata.
 * @param {boolean} enableCopyMode Whether Ctrl toggles copy mode.
 * @returns {ActiveDragSession | null}
 */
export function createPendingDragSession(event, dragOptions, enableCopyMode) {
    if (event?.button !== 0) {
        return null;
    }
    const startPointerX = Number.isFinite(event?.clientX) ? event.clientX : null;
    const startPointerY = Number.isFinite(event?.clientY) ? event.clientY : null;
    if (
        startPointerX === null ||
        startPointerY === null ||
        !Array.isArray(dragOptions?.items) ||
        dragOptions.items.length === 0
    ) {
        return null;
    }
    const fallbackLabel =
        dragOptions.items.length === 1 ? "1 item" : `${dragOptions.items.length} items`;
    return {
        active: false,
        captureTarget: /** @type {HTMLElement | null} */ (event?.currentTarget ?? event?.target ?? null),
        ghostCopyMode: false,
        ghostElement: null,
        ghostModeBadge: null,
        ghostModeText: "",
        highlightedElement: null,
        items: [...dragOptions.items],
        label:
            typeof dragOptions.label === "string" && dragOptions.label.length > 0
                ? dragOptions.label
                : fallbackLabel,
        lastAutoScrollMs: null,
        lastPointerX: startPointerX,
        lastPointerY: startPointerY,
        mode: enableCopyMode && event.ctrlKey ? "copy" : "move",
        pendingPointerX: startPointerX,
        pendingPointerY: startPointerY,
        pointerId: Number.isFinite(event?.pointerId) ? event.pointerId : null,
        rafId: null,
        resolvedTarget: null,
        sourceElement: dragOptions.sourceElement ?? null,
        sourceZone: typeof dragOptions.sourceZone === "string" ? dragOptions.sourceZone : null,
        startPointerX,
        startPointerY,
    };
}

/**
 * Returns true when pointer travel from drag start meets or exceeds `DRAG_ACTIVATION_THRESHOLD_PX`.
 * @param {ActiveDragSession} session Pending drag session.
 * @param {number} pointerX Current viewport X coordinate.
 * @param {number} pointerY Current viewport Y coordinate.
 * @returns {boolean}
 */
export function hasReachedDragThreshold(session, pointerX, pointerY) {
    const distance = Math.hypot(pointerX - session.startPointerX, pointerY - session.startPointerY);
    return distance >= DRAG_ACTIVATION_THRESHOLD_PX;
}

/**
 * Checks whether an incoming pointer event belongs to `session`.
 * @param {ActiveDragSession} session Active drag session.
 * @param {PointerEvent} event Pointer event.
 * @returns {boolean}
 */
export function matchesSessionPointer(session, event) {
    return (
        session.pointerId === null ||
        !Number.isFinite(event.pointerId) ||
        event.pointerId === session.pointerId
    );
}

/**
 * Normalizes `createPointerDragController` options into a monomorphic configuration record.
 * @param {UiPointerDragOptions} options Caller configuration.
 * @returns {PointerDragConfig}
 */
export function normalizeDragConfig(options) {
    const globalObject = options.globalObject ?? globalThis;
    const enableCopyMode = Boolean(options.enableCopyMode);
    const explicitNow = typeof options.now === "function" ? options.now : null;
    const hasExplicitNow = explicitNow !== null;
    return {
        cancelAnimationFrameFn:
            typeof globalObject.cancelAnimationFrame === "function"
                ? globalObject.cancelAnimationFrame.bind(globalObject)
                : null,
        clearTimeoutFn:
            typeof globalObject.clearTimeout === "function"
                ? globalObject.clearTimeout.bind(globalObject)
                : globalThis.clearTimeout,
        copyModeLabel:
            typeof options.modeLabels?.copy === "string" && options.modeLabels.copy.length > 0
                ? options.modeLabels.copy
                : "Copy",
        documentObject: options.documentObject,
        enableCopyMode,
        globalObject,
        hasExplicitNow,
        moveModeLabel:
            typeof options.modeLabels?.move === "string" && options.modeLabels.move.length > 0
                ? options.modeLabels.move
                : "Move",
        now: explicitNow ?? (() => Date.now()),
        onDragStateChange: options.onDragStateChange,
        onDrop: options.onDrop,
        requestAnimationFrameFn:
            typeof globalObject.requestAnimationFrame === "function"
                ? globalObject.requestAnimationFrame.bind(globalObject)
                : null,
        resolveDropTarget: options.resolveDropTarget,
        setTimeoutFn:
            typeof globalObject.setTimeout === "function"
                ? globalObject.setTimeout.bind(globalObject)
                : globalThis.setTimeout,
        showModeBadge:
            typeof options.showModeBadge === "boolean" ? options.showModeBadge : enableCopyMode,
    };
}

/**
 * Releases pointer capture, removes highlights and ghost DOM nodes, and returns prior active state.
 * @param {Document} documentObject Host document.
 * @param {ActiveDragSession} session Active drag session to clean up.
 * @returns {boolean}
 */
export function teardownDragSession(documentObject, session) {
    const wasActive = session.active;
    if (wasActive) {
        releasePointerCaptureSafely(session.captureTarget, session.pointerId);
    }
    clearDropHighlight(session);
    session.sourceElement?.classList?.remove("skit-dragging-source");
    if (session.ghostElement?.parentNode) {
        session.ghostElement.parentNode.removeChild(session.ghostElement);
    }
    documentObject.body?.classList?.remove("skit-is-dragging");
    return wasActive;
}

/**
 * Attaches or detaches document/window drag lifecycle listeners symmetrically.
 * @param {Document} documentObject Host document.
 * @param {Record<string, any>} globalObject Window or global object.
 * @param {DragSessionHandlers} handlers Listener callbacks.
 * @param {boolean} attach True to attach listeners, false to remove them.
 */
export function toggleSessionListeners(documentObject, globalObject, handlers, attach) {
    if (attach) {
        documentObject.addEventListener("pointermove", handlers.handlePointerMove, { passive: true });
        documentObject.addEventListener("pointerup", handlers.handlePointerUp);
        documentObject.addEventListener("pointercancel", handlers.handlePointerCancel);
        documentObject.addEventListener("keydown", handlers.handleKeyDown, true);
        documentObject.addEventListener("keyup", handlers.handleKeyUp, true);
        if (typeof globalObject.addEventListener === "function") {
            globalObject.addEventListener("blur", handlers.handleCancel);
        }
        return;
    }
    documentObject.removeEventListener("pointermove", handlers.handlePointerMove);
    documentObject.removeEventListener("pointerup", handlers.handlePointerUp);
    documentObject.removeEventListener("pointercancel", handlers.handlePointerCancel);
    documentObject.removeEventListener("keydown", handlers.handleKeyDown, true);
    documentObject.removeEventListener("keyup", handlers.handleKeyUp, true);
    if (typeof globalObject.removeEventListener === "function") {
        globalObject.removeEventListener("blur", handlers.handleCancel);
    }
}

/**
 * Unrefs a Node timer handle when supported so pending cleanup timers do not keep event loops alive.
 * @param {unknown} timerHandle Timer identifier or Node Timeout object.
 */
export function unrefTimerSafely(timerHandle) {
    if (
        timerHandle !== null &&
        typeof timerHandle === "object" &&
        typeof (/** @type {{ unref?: () => void }} */ (timerHandle)).unref === "function"
    ) {
        /** @type {{ unref: () => void }} */ (timerHandle).unref();
    }
}

/**
 * Captures the active pointer safely when supported by the host WebView.
 * @param {HTMLElement | null} target Capture element.
 * @param {number | null} pointerId Pointer identifier.
 */
function capturePointerSafely(target, pointerId) {
    if (!target || pointerId === null || typeof target.setPointerCapture !== "function") {
        return;
    }
    try {
        target.setPointerCapture(pointerId);
    } catch {
        // Synthetic or detached targets may decline pointer capture safely.
    }
}

/**
 * Removes the drop-target highlight class from any previously highlighted element.
 * @param {ActiveDragSession} session Active drag session.
 */
function clearDropHighlight(session) {
    if (session.highlightedElement !== null) {
        session.highlightedElement.classList.remove("skit-drop-target");
        session.highlightedElement = null;
    }
}

/**
 * Computes one axis's updated scroll offset when `pointerCoord` approaches container edges.
 * @param {number} pointerCoord Pointer coordinate along the axis.
 * @param {number} minEdge Container leading edge coordinate.
 * @param {number} maxEdge Container trailing edge coordinate.
 * @param {number} currentScroll Current scroll offset.
 * @param {number} scrollSize Total scrollable extent.
 * @param {number} clientSize Visible viewport extent.
 * @returns {number | null}
 */
function computeAxisScroll(
    pointerCoord,
    minEdge,
    maxEdge,
    currentScroll,
    scrollSize,
    clientSize,
    stepPx
) {
    if (!Number.isFinite(currentScroll) || !Number.isFinite(scrollSize) || !Number.isFinite(clientSize)) {
        return null;
    }
    const maxScroll = Math.max(0, scrollSize - clientSize);
    if (maxScroll === 0) {
        return null;
    }
    if (pointerCoord - minEdge < AUTO_SCROLL_EDGE_PX) {
        const nextOffset = Math.max(0, currentScroll - stepPx);
        return nextOffset !== currentScroll ? nextOffset : null;
    }
    if (maxEdge - pointerCoord < AUTO_SCROLL_EDGE_PX) {
        const nextOffset = Math.min(maxScroll, currentScroll + stepPx);
        return nextOffset !== currentScroll ? nextOffset : null;
    }
    return null;
}

/**
 * Positions the floating drag ghost near the pointer coordinates via compositor transform.
 * @param {HTMLElement | null} ghostElement Ghost DOM node.
 * @param {number} pointerX Pointer viewport X coordinate.
 * @param {number} pointerY Pointer viewport Y coordinate.
 */
function positionGhost(ghostElement, pointerX, pointerY) {
    if (!ghostElement) {
        return;
    }
    const x = Math.round(pointerX + GHOST_OFFSET_X_PX);
    const y = Math.round(pointerY + GHOST_OFFSET_Y_PX);
    ghostElement.style.transform = `translate3d(${x}px, ${y}px, 0)`;
}

/**
 * Releases pointer capture safely when supported.
 * @param {HTMLElement | null} target Capture element.
 * @param {number | null} pointerId Pointer identifier.
 */
function releasePointerCaptureSafely(target, pointerId) {
    if (!target || pointerId === null || typeof target.releasePointerCapture !== "function") {
        return;
    }
    try {
        target.releasePointerCapture(pointerId);
    } catch {
        // Capture may already have been released on pointercancel.
    }
}

/**
 * Synchronizes the ghost pill badge text and copy-mode class against the current target state.
 * @param {ActiveDragSession} session Active drag session.
 * @param {PointerDragConfig} config Normalized controller configuration.
 */
function syncGhostContent(session, config) {
    if (!session.ghostElement || !session.ghostModeBadge) {
        return;
    }
    const targetLabel =
        typeof session.resolvedTarget?.label === "string" ? session.resolvedTarget.label : "";
    const modeText =
        targetLabel.length > 0
            ? targetLabel
            : config.showModeBadge
              ? session.mode === "copy"
                  ? config.copyModeLabel
                  : config.moveModeLabel
              : "";
    const shouldShowBadge = modeText.length > 0;
    if (session.ghostModeBadge.hidden !== !shouldShowBadge) {
        session.ghostModeBadge.hidden = !shouldShowBadge;
    }
    if (session.ghostModeText !== modeText) {
        session.ghostModeBadge.textContent = modeText;
        session.ghostModeText = modeText;
    }
    const isCopyMode = config.enableCopyMode && session.mode === "copy";
    if (session.ghostCopyMode !== isCopyMode) {
        session.ghostElement.classList.toggle("skit-drag-ghost-copy", isCopyMode);
        session.ghostCopyMode = isCopyMode;
    }
}

/**
 * @typedef {{
 *   active: boolean,
 *   captureTarget: HTMLElement | null,
 *   ghostCopyMode: boolean,
 *   ghostElement: HTMLElement | null,
 *   ghostModeBadge: HTMLElement | null,
 *   ghostModeText: string,
 *   highlightedElement: Element | null,
 *   items: Array<string>,
 *   label: string,
 *   lastAutoScrollMs: number | null,
 *   lastPointerX: number,
 *   lastPointerY: number,
 *   mode: "copy" | "move",
 *   pendingPointerX: number,
 *   pendingPointerY: number,
 *   pointerId: number | null,
 *   rafId: number | null,
 *   resolvedTarget: UiResolvedDropTarget | null,
 *   sourceElement: HTMLElement | null,
 *   sourceZone: string | null,
 *   startPointerX: number,
 *   startPointerY: number,
 * }} ActiveDragSession
 */

/**
 * @typedef {{
 *   handleCancel: () => void,
 *   handleKeyDown: (event: KeyboardEvent) => void,
 *   handleKeyUp: (event: KeyboardEvent) => void,
 *   handlePointerCancel: (event: PointerEvent) => void,
 *   handlePointerMove: (event: PointerEvent) => void,
 *   handlePointerUp: (event: PointerEvent) => void,
 * }} DragSessionHandlers
 */

/**
 * @typedef {{
 *   cancelAnimationFrameFn: ((id: number) => void) | null,
 *   clearTimeoutFn: typeof clearTimeout,
 *   copyModeLabel: string,
 *   documentObject: Document,
 *   enableCopyMode: boolean,
 *   globalObject: Record<string, any>,
 *   hasExplicitNow: boolean,
 *   moveModeLabel: string,
 *   now: () => number,
 *   onDragStateChange?: (dragging: boolean) => void,
 *   onDrop: (payload: UiPointerDropPayload) => void,
 *   requestAnimationFrameFn: ((callback: (timestamp: number) => void) => number) | null,
 *   resolveDropTarget: UiPointerDragOptions["resolveDropTarget"],
 *   setTimeoutFn: typeof setTimeout,
 *   showModeBadge: boolean,
 * }} PointerDragConfig
 */
