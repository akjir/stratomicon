// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Generalized pointer-capture drag-and-drop controller supporting multi-item ghosts,
 * opt-in copy-mode toggling (`enableCopyMode`), vertical and horizontal edge auto-scroll,
 * Escape/blur cancellation, and cross-zone drops.
 */

import {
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
        documentObject,
        enableCopyMode,
        globalObject,
        now,
        onDragStateChange,
        onDrop,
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

    const cancel = () => {
        toggleSessionListeners(documentObject, globalObject, sessionHandlers, false);
        if (activeSession === null) {
            return;
        }
        const wasActive = teardownDragSession(documentObject, activeSession);
        activeSession = null;
        if (wasActive && typeof onDragStateChange === "function") {
            onDragStateChange(false);
        }
    };

    const updateDropTarget = (pointerX, pointerY) => {
        if (activeSession === null || !Number.isFinite(pointerX) || !Number.isFinite(pointerY)) {
            return;
        }
        // Batch all DOM/layout reads before applying transform, scroll, class, or text writes.
        const resolved = resolveDropTarget(pointerX, pointerY, {
            items: [...activeSession.items],
            mode: activeSession.mode,
            sourceZone: activeSession.sourceZone,
        });
        if (activeSession === null) {
            return;
        }
        const scrollContainer = resolved?.scrollContainer ?? null;
        const scrollDelta = scrollContainer
            ? computeEdgeAutoScroll(scrollContainer, pointerX, pointerY)
            : null;
        applyDropTargetUpdates(
            activeSession,
            resolved,
            scrollContainer,
            scrollDelta,
            pointerX,
            pointerY,
            config
        );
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

        if (!activeSession.active) {
            if (!hasReachedDragThreshold(activeSession, pointerX, pointerY)) {
                return;
            }
            activateDragSession(documentObject, activeSession, pointerX, pointerY, config);
            if (typeof onDragStateChange === "function") {
                onDragStateChange(true);
            }
        }
        updateDropTarget(pointerX, pointerY);
    };

    const handlePointerUp = (event) => {
        if (activeSession === null || !matchesSessionPointer(activeSession, event)) {
            return;
        }
        let wasActive = false;
        /** @type {UiPointerDropPayload | null} */
        let payload = null;
        try {
            activeSession.mode = enableCopyMode && event.ctrlKey ? "copy" : "move";
            if (
                activeSession.active &&
                Number.isFinite(event.clientX) &&
                Number.isFinite(event.clientY)
            ) {
                updateDropTarget(event.clientX, event.clientY);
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
        updateDropTarget(activeSession.lastPointerX, activeSession.lastPointerY);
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
        updateDropTarget(activeSession.lastPointerX, activeSession.lastPointerY);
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
