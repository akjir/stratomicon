// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Generalized pointer-capture drag-and-drop controller supporting multi-item ghosts,
 * opt-in copy-mode toggling (`enableCopyMode`), vertical and horizontal edge auto-scroll,
 * Escape/blur cancellation, and cross-zone drops.
 */

import {
    AUTO_SCROLL_BASE_FRAME_MS,
    activateDragSession,
    applyDropTargetUpdates,
    buildDropPayload,
    computeEdgeAutoScroll,
    createPendingDragSession,
    hasReachedDragThreshold,
    matchesSessionPointer,
    normalizeDragConfig,
    teardownDragSession,
    toggleSessionListeners,
    unrefTimerSafely,
} from "./pointer_drag_helpers.js";

const CLICK_SUPPRESSION_WINDOW_MS = 250;

/**
 * Creates a leak-free pointer drag controller usable across lists, grids, boards, split panes,
 * and sidebars.
 * @param {UiPointerDragOptions} options Controller dependencies and callbacks.
 * @returns {UiPointerDragController}
 */
export function createPointerDragController(options) {
    const config = normalizeDragConfig(options);
    const {
        cancelAnimationFrameFn,
        documentObject,
        enableCopyMode,
        globalObject,
        hasExplicitNow,
        now,
        onDragStateChange,
        onDrop,
        requestAnimationFrameFn,
        resolveDropTarget,
    } = config;

    /** @type {import("./pointer_drag_helpers.js").ActiveDragSession | null} */
    let activeSession = null;
    /** @type {unknown} */
    let clickSuppressionTimer = null;
    let disposed = false;
    let suppressClickUntil = 0;

    const clearClickSuppression = () => {
        suppressClickUntil = 0;
        if (clickSuppressionTimer !== null) {
            config.clearTimeoutFn(/** @type {number} */ (clickSuppressionTimer));
            clickSuppressionTimer = null;
        }
        documentObject.removeEventListener("click", handleSuppressedClick, true);
    };

    const handleSuppressedClick = (event) => {
        const shouldSuppress = now() <= suppressClickUntil;
        clearClickSuppression();
        if (shouldSuppress) {
            event.preventDefault();
            event.stopPropagation();
        }
    };

    const armClickSuppression = () => {
        if (disposed) {
            return;
        }
        clearClickSuppression();
        suppressClickUntil = now() + CLICK_SUPPRESSION_WINDOW_MS;
        documentObject.addEventListener("click", handleSuppressedClick, true);
        if (typeof config.setTimeoutFn === "function") {
            clickSuppressionTimer = config.setTimeoutFn(() => {
                clickSuppressionTimer = null;
                clearClickSuppression();
            }, CLICK_SUPPRESSION_WINDOW_MS);
            unrefTimerSafely(clickSuppressionTimer);
        }
    };

    const cancelScheduledFrame = (session) => {
        if (session !== null && session.rafId !== null) {
            cancelAnimationFrameFn?.(session.rafId);
            session.rafId = null;
        }
    };

    const cancel = () => {
        toggleSessionListeners(documentObject, globalObject, sessionHandlers, false);
        if (activeSession === null) {
            return;
        }
        cancelScheduledFrame(activeSession);
        const wasActive = teardownDragSession(documentObject, activeSession);
        activeSession = null;
        if (wasActive && typeof onDragStateChange === "function") {
            onDragStateChange(false);
        }
    };

    const updateDropTarget = (pointerX, pointerY, updateOptions = {}) => {
        if (activeSession === null || !Number.isFinite(pointerX) || !Number.isFinite(pointerY)) {
            return false;
        }
        const allowAutoScroll = updateOptions.allowAutoScroll !== false;
        const frameMs = Number.isFinite(updateOptions.frameMs) ? updateOptions.frameMs : now();
        // Batch all DOM/layout reads before applying transform, scroll, class, or text writes.
        const resolved = resolveDropTarget(pointerX, pointerY, {
            items: [...activeSession.items],
            mode: activeSession.mode,
            sourceZone: activeSession.sourceZone,
        });
        if (activeSession === null) {
            return false;
        }
        const scrollContainer = allowAutoScroll ? (resolved?.scrollContainer ?? null) : null;
        /** @type {{ nextScrollLeft: number | null, nextScrollTop: number | null } | null} */
        let scrollDelta = null;
        if (scrollContainer !== null) {
            const elapsedMs =
                activeSession.lastAutoScrollMs === null
                    ? AUTO_SCROLL_BASE_FRAME_MS
                    : Math.max(0, frameMs - activeSession.lastAutoScrollMs);
            scrollDelta = computeEdgeAutoScroll(scrollContainer, pointerX, pointerY, elapsedMs);
            if (scrollDelta !== null) {
                activeSession.lastAutoScrollMs = frameMs;
            } else if (elapsedMs > 0) {
                activeSession.lastAutoScrollMs = null;
            }
        } else if (allowAutoScroll) {
            activeSession.lastAutoScrollMs = null;
        }
        applyDropTargetUpdates(
            activeSession,
            resolved,
            scrollContainer,
            scrollDelta,
            pointerX,
            pointerY,
            config
        );
        return scrollDelta !== null;
    };

    const runScheduledFrame = (rafTimestamp) => {
        if (activeSession === null) {
            return;
        }
        activeSession.rafId = null;
        const frameMs =
            hasExplicitNow || !Number.isFinite(rafTimestamp) ? now() : rafTimestamp;
        const didAutoScroll = updateDropTarget(
            activeSession.pendingPointerX,
            activeSession.pendingPointerY,
            { allowAutoScroll: true, frameMs }
        );
        if (
            didAutoScroll &&
            activeSession !== null &&
            activeSession.active &&
            activeSession.rafId === null &&
            requestAnimationFrameFn !== null
        ) {
            activeSession.rafId = requestAnimationFrameFn(runScheduledFrame);
        }
    };

    const handlePointerMove = (event) => {
        if (activeSession === null || !matchesSessionPointer(activeSession, event)) {
            return;
        }
        const pointerX = Number.isFinite(event.clientX) ? event.clientX : null;
        const pointerY = Number.isFinite(event.clientY) ? event.clientY : null;
        if (pointerX === null || pointerY === null) {
            return;
        }
        activeSession.mode = enableCopyMode && event.ctrlKey ? "copy" : "move";
        activeSession.pendingPointerX = pointerX;
        activeSession.pendingPointerY = pointerY;

        if (!activeSession.active) {
            if (!hasReachedDragThreshold(activeSession, pointerX, pointerY)) {
                return;
            }
            activateDragSession(documentObject, activeSession, pointerX, pointerY, config);
            if (typeof onDragStateChange === "function") {
                onDragStateChange(true);
            }
            if (activeSession === null) {
                return;
            }
        }
        if (requestAnimationFrameFn !== null) {
            if (activeSession.rafId === null) {
                activeSession.rafId = requestAnimationFrameFn(runScheduledFrame);
            }
            return;
        }
        updateDropTarget(pointerX, pointerY, { allowAutoScroll: true, frameMs: now() });
    };

    const handlePointerUp = (event) => {
        if (activeSession === null || !matchesSessionPointer(activeSession, event)) {
            return;
        }
        let wasActive = false;
        /** @type {UiPointerDropPayload | null} */
        let payload = null;
        try {
            cancelScheduledFrame(activeSession);
            activeSession.mode = enableCopyMode && event.ctrlKey ? "copy" : "move";
            if (
                activeSession.active &&
                Number.isFinite(event.clientX) &&
                Number.isFinite(event.clientY)
            ) {
                updateDropTarget(event.clientX, event.clientY, { allowAutoScroll: false });
            }
            if (activeSession !== null) {
                wasActive = activeSession.active;
                payload = buildDropPayload(activeSession);
            }
        } finally {
            cancel();
        }

        if (wasActive) {
            armClickSuppression();
            if (payload !== null && payload.target !== null) {
                onDrop(payload);
            }
        }
    };

    const handleCancel = () => {
        const wasActive = activeSession !== null && activeSession.active;
        cancel();
        if (wasActive) {
            armClickSuppression();
        }
    };

    const handlePointerCancel = (event) => {
        if (activeSession === null || !matchesSessionPointer(activeSession, event)) {
            return;
        }
        handleCancel();
    };

    const handleKeyDown = (event) => {
        if (activeSession === null) {
            return;
        }
        if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            handleCancel();
            return;
        }
        if (!enableCopyMode || event.key !== "Control" || !activeSession.active) {
            return;
        }
        if (event.repeat || activeSession.mode === "copy") {
            return;
        }
        activeSession.mode = "copy";
        updateDropTarget(activeSession.pendingPointerX, activeSession.pendingPointerY, {
            allowAutoScroll: false,
        });
    };

    const handleKeyUp = (event) => {
        if (
            !enableCopyMode ||
            activeSession === null ||
            !activeSession.active ||
            event.key !== "Control"
        ) {
            return;
        }
        if (event.ctrlKey || activeSession.mode === "move") {
            return;
        }
        activeSession.mode = "move";
        updateDropTarget(activeSession.pendingPointerX, activeSession.pendingPointerY, {
            allowAutoScroll: false,
        });
    };

    const sessionHandlers = {
        handleCancel,
        handleKeyDown,
        handleKeyUp,
        handlePointerCancel,
        handlePointerMove,
        handlePointerUp,
    };

    return {
        beginDrag(event, dragOptions) {
            if (disposed) {
                return;
            }
            const pendingSession = createPendingDragSession(event, dragOptions, enableCopyMode);
            if (pendingSession === null) {
                return;
            }
            cancel();
            activeSession = pendingSession;
            toggleSessionListeners(documentObject, globalObject, sessionHandlers, true);
        },
        cancel,
        dispose() {
            disposed = true;
            cancel();
            clearClickSuppression();
        },
        isDragging() {
            return activeSession !== null && activeSession.active;
        },
        shouldSuppressClick() {
            return now() <= suppressClickUntil;
        },
    };
}
