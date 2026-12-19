// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Generalized pointer-capture drag-and-drop controller supporting multi-item ghosts,
 * opt-in copy-mode toggling (`enableCopyMode`), vertical and horizontal edge auto-scroll,
 * Escape/blur cancellation, and cross-zone drops.
 */

const AUTO_SCROLL_EDGE_PX = 40;
const AUTO_SCROLL_STEP_PX = 14;
const CLICK_SUPPRESSION_WINDOW_MS = 250;
const DRAG_ACTIVATION_THRESHOLD_PX = 6;
const GHOST_OFFSET_X_PX = 14;
const GHOST_OFFSET_Y_PX = 12;

/**
 * Creates a leak-free pointer drag controller usable across lists, grids, boards, split panes,
 * and sidebars.
 * @param {UiPointerDragOptions} options Controller dependencies and callbacks.
 * @returns {UiPointerDragController}
 */
export function createPointerDragController(options) {
    const documentObject = options.documentObject;
    const globalObject = options.globalObject ?? globalThis;
    const enableCopyMode = Boolean(options.enableCopyMode);
    const showModeBadge =
        typeof options.showModeBadge === "boolean" ? options.showModeBadge : enableCopyMode;
    const copyModeLabel =
        typeof options.modeLabels?.copy === "string" && options.modeLabels.copy.length > 0
            ? options.modeLabels.copy
            : "Copy";
    const moveModeLabel =
        typeof options.modeLabels?.move === "string" && options.modeLabels.move.length > 0
            ? options.modeLabels.move
            : "Move";
    const now = typeof options.now === "function" ? options.now : () => Date.now();
    const setTimeoutFn =
        typeof globalObject.setTimeout === "function"
            ? globalObject.setTimeout.bind(globalObject)
            : globalThis.setTimeout;
    const clearTimeoutFn =
        typeof globalObject.clearTimeout === "function"
            ? globalObject.clearTimeout.bind(globalObject)
            : globalThis.clearTimeout;
    const { onDragStateChange, onDrop, resolveDropTarget } = options;

    /** @type {ActiveDragSession | null} */
    let activeSession = null;
    /** @type {unknown} */
    let clickSuppressionTimer = null;
    let disposed = false;
    let suppressClickUntil = 0;

    const detachSessionListeners = () => {
        documentObject.removeEventListener("pointermove", handlePointerMove);
        documentObject.removeEventListener("pointerup", handlePointerUp);
        documentObject.removeEventListener("pointercancel", handlePointerCancel);
        documentObject.removeEventListener("keydown", handleKeyDown, true);
        documentObject.removeEventListener("keyup", handleKeyUp, true);
        if (typeof globalObject.removeEventListener === "function") {
            globalObject.removeEventListener("blur", handleCancel);
        }
    };

    const clearClickSuppression = () => {
        suppressClickUntil = 0;
        if (clickSuppressionTimer !== null) {
            clearTimeoutFn(/** @type {number} */ (clickSuppressionTimer));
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
        if (typeof setTimeoutFn === "function") {
            clickSuppressionTimer = setTimeoutFn(() => {
                clickSuppressionTimer = null;
                clearClickSuppression();
            }, CLICK_SUPPRESSION_WINDOW_MS);
            unrefTimerSafely(clickSuppressionTimer);
        }
    };

    const clearHighlight = (session) => {
        if (session.highlightedElement !== null) {
            session.highlightedElement.classList.remove("skit-drop-target");
            session.highlightedElement = null;
        }
    };

    const cancel = () => {
        detachSessionListeners();
        if (activeSession === null) {
            return;
        }
        const wasActive = activeSession.active;
        if (wasActive) {
            releasePointerCaptureSafely(activeSession.captureTarget, activeSession.pointerId);
        }
        clearHighlight(activeSession);
        activeSession.sourceElement?.classList?.remove("skit-dragging-source");
        if (activeSession.ghostElement?.parentNode) {
            activeSession.ghostElement.parentNode.removeChild(activeSession.ghostElement);
        }
        documentObject.body?.classList?.remove("skit-is-dragging");
        activeSession = null;
        if (wasActive && typeof onDragStateChange === "function") {
            onDragStateChange(false);
        }
    };

    const syncGhostContent = (session) => {
        if (!session.ghostElement || !session.ghostModeBadge) {
            return;
        }
        const targetLabel =
            typeof session.resolvedTarget?.label === "string" ? session.resolvedTarget.label : "";
        const modeText =
            targetLabel.length > 0
                ? targetLabel
                : showModeBadge
                  ? session.mode === "copy"
                      ? copyModeLabel
                      : moveModeLabel
                  : "";
        const shouldShowBadge = modeText.length > 0;
        if (session.ghostModeBadge.hidden !== !shouldShowBadge) {
            session.ghostModeBadge.hidden = !shouldShowBadge;
        }
        if (session.ghostModeText !== modeText) {
            session.ghostModeBadge.textContent = modeText;
            session.ghostModeText = modeText;
        }
        const isCopyMode = enableCopyMode && session.mode === "copy";
        if (session.ghostCopyMode !== isCopyMode) {
            session.ghostElement.classList.toggle("skit-drag-ghost-copy", isCopyMode);
            session.ghostCopyMode = isCopyMode;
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

        activeSession.lastPointerX = pointerX;
        activeSession.lastPointerY = pointerY;
        positionGhost(activeSession.ghostElement, pointerX, pointerY);
        if (scrollContainer && scrollDelta !== null) {
            if (scrollDelta.nextScrollTop !== null) {
                scrollContainer.scrollTop = scrollDelta.nextScrollTop;
            }
            if (scrollDelta.nextScrollLeft !== null) {
                scrollContainer.scrollLeft = scrollDelta.nextScrollLeft;
            }
        }
        const nextHighlight = resolved?.element ?? null;
        if (activeSession.highlightedElement !== nextHighlight) {
            clearHighlight(activeSession);
            if (nextHighlight !== null) {
                nextHighlight.classList.add("skit-drop-target");
                activeSession.highlightedElement = nextHighlight;
            }
        }
        activeSession.resolvedTarget = resolved;
        syncGhostContent(activeSession);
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
            const distance = Math.hypot(
                pointerX - activeSession.startPointerX,
                pointerY - activeSession.startPointerY
            );
            if (distance < DRAG_ACTIVATION_THRESHOLD_PX) {
                return;
            }
            activateDragSession(
                documentObject,
                activeSession,
                pointerX,
                pointerY,
                showModeBadge,
                copyModeLabel,
                moveModeLabel
            );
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

    return {
        beginDrag(event, dragOptions) {
            if (disposed || event?.button !== 0) {
                return;
            }
            const startPointerX = Number.isFinite(event?.clientX) ? event.clientX : null;
            const startPointerY = Number.isFinite(event?.clientY) ? event.clientY : null;
            if (
                startPointerX === null ||
                startPointerY === null ||
                !Array.isArray(dragOptions?.items) ||
                dragOptions.items.length === 0
            ) {
                return;
            }
            cancel();

            const pointerId = Number.isFinite(event?.pointerId) ? event.pointerId : null;
            const captureTarget = /** @type {HTMLElement | null} */ (
                event?.currentTarget ?? event?.target ?? null
            );
            const fallbackLabel =
                dragOptions.items.length === 1 ? "1 item" : `${dragOptions.items.length} items`;

            activeSession = {
                active: false,
                captureTarget,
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
                lastPointerX: startPointerX,
                lastPointerY: startPointerY,
                mode: enableCopyMode && event.ctrlKey ? "copy" : "move",
                pointerId,
                resolvedTarget: null,
                sourceElement: dragOptions.sourceElement ?? null,
                sourceZone: typeof dragOptions.sourceZone === "string" ? dragOptions.sourceZone : null,
                startPointerX,
                startPointerY,
            };

            documentObject.addEventListener("pointermove", handlePointerMove, { passive: true });
            documentObject.addEventListener("pointerup", handlePointerUp);
            documentObject.addEventListener("pointercancel", handlePointerCancel);
            documentObject.addEventListener("keydown", handleKeyDown, true);
            documentObject.addEventListener("keyup", handleKeyUp, true);
            if (typeof globalObject.addEventListener === "function") {
                globalObject.addEventListener("blur", handleCancel);
            }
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

/**
 * Transitions a pending pointer drag into active state and mounts the floating ghost pill.
 * @param {Document} documentObject DOM document factory.
 * @param {ActiveDragSession} session Active drag session.
 * @param {number} pointerX Current viewport X coordinate.
 * @param {number} pointerY Current viewport Y coordinate.
 * @param {boolean} showModeBadge Whether to show the default mode badge before a target supplies one.
 * @param {string} copyModeLabel Display text for copy mode.
 * @param {string} moveModeLabel Display text for move mode.
 */
function activateDragSession(
    documentObject,
    session,
    pointerX,
    pointerY,
    showModeBadge,
    copyModeLabel,
    moveModeLabel
) {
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

    const initialModeText = showModeBadge
        ? session.mode === "copy"
            ? copyModeLabel
            : moveModeLabel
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
 * Captures a defensive drop payload snapshot from an active drag session.
 * @param {ActiveDragSession} session Active drag session.
 * @returns {UiPointerDropPayload}
 */
function buildDropPayload(session) {
    return {
        items: [...session.items],
        mode: session.mode,
        sourceZone: session.sourceZone,
        target: session.resolvedTarget ? session.resolvedTarget.target : null,
    };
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
 * Computes one axis's updated scroll offset when `pointerCoord` approaches container edges.
 * @param {number} pointerCoord Pointer coordinate along the axis.
 * @param {number} minEdge Container leading edge coordinate.
 * @param {number} maxEdge Container trailing edge coordinate.
 * @param {number} currentScroll Current scroll offset.
 * @param {number} scrollSize Total scrollable extent.
 * @param {number} clientSize Visible viewport extent.
 * @returns {number | null}
 */
function computeAxisScroll(pointerCoord, minEdge, maxEdge, currentScroll, scrollSize, clientSize) {
    if (!Number.isFinite(currentScroll) || !Number.isFinite(scrollSize) || !Number.isFinite(clientSize)) {
        return null;
    }
    const maxScroll = Math.max(0, scrollSize - clientSize);
    if (maxScroll === 0) {
        return null;
    }
    if (pointerCoord - minEdge < AUTO_SCROLL_EDGE_PX) {
        const nextOffset = Math.max(0, currentScroll - AUTO_SCROLL_STEP_PX);
        return nextOffset !== currentScroll ? nextOffset : null;
    }
    if (maxEdge - pointerCoord < AUTO_SCROLL_EDGE_PX) {
        const nextOffset = Math.min(maxScroll, currentScroll + AUTO_SCROLL_STEP_PX);
        return nextOffset !== currentScroll ? nextOffset : null;
    }
    return null;
}

/**
 * Computes the next `scrollTop` and `scrollLeft` for edge auto-scrolling using layout reads only.
 * @param {HTMLElement} scrollContainer Scrollable container element.
 * @param {number} pointerX Pointer viewport X coordinate.
 * @param {number} pointerY Pointer viewport Y coordinate.
 * @returns {{ nextScrollLeft: number | null, nextScrollTop: number | null } | null}
 */
function computeEdgeAutoScroll(scrollContainer, pointerX, pointerY) {
    if (typeof scrollContainer.getBoundingClientRect !== "function") {
        return null;
    }
    const rect = scrollContainer.getBoundingClientRect();
    if (
        !rect ||
        !Number.isFinite(rect.top) ||
        !Number.isFinite(rect.bottom) ||
        !Number.isFinite(rect.left) ||
        !Number.isFinite(rect.right)
    ) {
        return null;
    }
    const nextScrollTop = computeAxisScroll(
        pointerY,
        rect.top,
        rect.bottom,
        scrollContainer.scrollTop,
        scrollContainer.scrollHeight,
        scrollContainer.clientHeight
    );
    const nextScrollLeft = computeAxisScroll(
        pointerX,
        rect.left,
        rect.right,
        scrollContainer.scrollLeft,
        scrollContainer.scrollWidth,
        scrollContainer.clientWidth
    );
    if (nextScrollTop === null && nextScrollLeft === null) {
        return null;
    }
    return { nextScrollLeft, nextScrollTop };
}

/**
 * Checks whether an incoming pointer event belongs to `session`.
 * @param {ActiveDragSession} session Active drag session.
 * @param {PointerEvent} event Pointer event.
 * @returns {boolean}
 */
function matchesSessionPointer(session, event) {
    return (
        session.pointerId === null ||
        !Number.isFinite(event.pointerId) ||
        event.pointerId === session.pointerId
    );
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
 * Unrefs a Node timer handle when supported so pending cleanup timers do not keep event loops alive.
 * @param {unknown} timerHandle Timer identifier or Node Timeout object.
 */
function unrefTimerSafely(timerHandle) {
    if (
        timerHandle !== null &&
        typeof timerHandle === "object" &&
        typeof (/** @type {{ unref?: () => void }} */ (timerHandle)).unref === "function"
    ) {
        /** @type {{ unref: () => void }} */ (timerHandle).unref();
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
 *   lastPointerX: number,
 *   lastPointerY: number,
 *   mode: "copy" | "move",
 *   pointerId: number | null,
 *   resolvedTarget: UiResolvedDropTarget | null,
 *   sourceElement: HTMLElement | null,
 *   sourceZone: string | null,
 *   startPointerX: number,
 *   startPointerY: number,
 * }} ActiveDragSession
 */
