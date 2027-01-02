// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Hover-reveal block reorder handle builder and pointer-based vertical drag controller.
 */

import {
    applyEdgeAutoScroll,
    capturePointerSafely,
    releasePointerCaptureSafely,
} from "./pointer_drag_utils.js";

const AUTO_SCROLL_EDGE_PX = 48;
const AUTO_SCROLL_STEP_PX = 14;
const DRAG_ACTIVATION_THRESHOLD_PX = 4;
const GRIP_DOT_COORDINATES = [
    { cx: 5.5, cy: 3.5 },
    { cx: 10.5, cy: 3.5 },
    { cx: 5.5, cy: 8 },
    { cx: 10.5, cy: 8 },
    { cx: 5.5, cy: 12.5 },
    { cx: 10.5, cy: 12.5 },
];
const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

/**
 * Builds an outer left-gutter drag handle for a building block card without shifting block alignment.
 * @param {Document} documentObject DOM document factory.
 * @param {{ blockId: string, blockIndex: number, cardElement: HTMLElement, onKeyboardMove?: (delta: number) => void, onStartDrag: (event: PointerEvent, cardElement: HTMLElement, blockIndex: number) => void }} options Handle wiring options.
 * @returns {HTMLDivElement}
 */
export function buildBlockReorderHandle(documentObject, options) {
    const gutterElement = documentObject.createElement("div");
    gutterElement.className = "block-drag-gutter";
    gutterElement.addEventListener("click", (event) => {
        event.stopPropagation();
    });
    gutterElement.addEventListener("mousedown", (event) => {
        event.stopPropagation();
    });

    const handleButton = documentObject.createElement("button");
    handleButton.type = "button";
    handleButton.className = "block-reorder-handle";
    handleButton.title = "Drag to move block up or down";
    handleButton.setAttribute("aria-label", "Drag to reorder block");
    handleButton.setAttribute("data-reorder-block-id", options.blockId);
    handleButton.setAttribute("data-reorder-block-index", String(options.blockIndex));
    handleButton.appendChild(buildGripIconSvg(documentObject));

    handleButton.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
    });
    handleButton.addEventListener("mousedown", (event) => {
        event.preventDefault();
        event.stopPropagation();
    });
    handleButton.addEventListener("pointerdown", (event) => {
        if (Number.isFinite(event.button) && event.button !== 0) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        options.onStartDrag(event, options.cardElement, options.blockIndex);
    });
    handleButton.addEventListener("keydown", (event) => {
        if (typeof options.onKeyboardMove !== "function") {
            return;
        }
        if (event.key === "ArrowUp") {
            event.preventDefault();
            event.stopPropagation();
            options.onKeyboardMove(-1);
        } else if (event.key === "ArrowDown") {
            event.preventDefault();
            event.stopPropagation();
            options.onKeyboardMove(1);
        }
    });

    gutterElement.appendChild(handleButton);
    return gutterElement;
}

/**
 * @typedef {{
 *   active: boolean,
 *   allowedGapRange: { max: number, min: number } | null,
 *   blockIndex: number,
 *   captureTarget: HTMLElement | null,
 *   cardElement: HTMLElement,
 *   cardMetrics: Array<{ height: number, top: number }>,
 *   cards: Array<Element>,
 *   destinationIndex: number,
 *   indicatorCard: Element | null,
 *   indicatorClass: string | null,
 *   metricsScrollTop: number,
 *   onReorder: (sourceIndex: number, destinationIndex: number) => void,
 *   pointerId: number | null,
 *   scrollBounds: { bottom: number, top: number } | null,
 *   startPointerX: number,
 *   startPointerY: number,
 *   startScrollTop: number,
 * }} BlockDragSession
 */

/**
 * Creates a leak-free pointer drag controller for vertical block reordering across Display and Edit views.
 * @param {{ documentObject: Document, globalObject?: StratomiconGlobalObject, scrollContainer?: HTMLElement | null }} options Controller options.
 * @returns {{ beginDrag: (event: PointerEvent, dragOptions: { allowedGapRange?: { max: number, min: number } | null, blockIndex: number, cardElement: HTMLElement, containerElement: HTMLElement, onReorder: (sourceIndex: number, destinationIndex: number) => void }) => void, cancel: () => void, dispose: () => void, isDragging: () => boolean }}
 */
export function createBlockDragController(options) {
    const documentObject = options.documentObject;
    const globalObject = options.globalObject ?? globalThis;
    const scrollContainer = options.scrollContainer ?? null;
    const requestAnimationFrameFn =
        typeof globalObject?.requestAnimationFrame === "function"
            ? globalObject.requestAnimationFrame.bind(globalObject)
            : null;
    const cancelAnimationFrameFn =
        typeof globalObject?.cancelAnimationFrame === "function"
            ? globalObject.cancelAnimationFrame.bind(globalObject)
            : null;

    /** @type {BlockDragSession | null} */
    let activeSession = null;
    /** @type {number | null} */
    let pendingMoveRafId = null;
    /** @type {number | null} */
    let pendingMovePointerY = null;

    const cancelPendingMoveRaf = () => {
        if (pendingMoveRafId !== null) {
            cancelAnimationFrameFn?.(pendingMoveRafId);
            pendingMoveRafId = null;
        }
        pendingMovePointerY = null;
    };

    const detachSessionListeners = () => {
        documentObject.removeEventListener("pointermove", handlePointerMove);
        documentObject.removeEventListener("pointerup", handlePointerUp);
        documentObject.removeEventListener("pointercancel", handleCancel);
        documentObject.removeEventListener("keydown", handleKeyDown, true);
        if (typeof globalObject.removeEventListener === "function") {
            globalObject.removeEventListener("blur", handleCancel);
        }
    };

    const cancel = () => {
        cancelPendingMoveRaf();
        detachSessionListeners();
        if (activeSession === null) {
            return;
        }
        releasePointerCaptureSafely(activeSession.captureTarget, activeSession.pointerId);
        clearDropIndicator(activeSession);
        activeSession.cardElement.classList.remove("block-card-dragging");
        if (activeSession.cardElement.style) {
            activeSession.cardElement.style.transform = "";
        }
        documentObject.body?.classList?.remove("is-dragging-block");
        activeSession = null;
    };

    const updateDragTarget = (pointerY, allowAutoScroll = true) => {
        if (activeSession === null || !Number.isFinite(pointerY)) {
            return;
        }
        if (allowAutoScroll) {
            applyEdgeAutoScroll(
                scrollContainer,
                pointerY,
                AUTO_SCROLL_EDGE_PX,
                AUTO_SCROLL_STEP_PX,
                activeSession.scrollBounds
            );
        }
        const currentScrollTop = readScrollTop(scrollContainer);
        const scrollDelta = currentScrollTop - activeSession.startScrollTop;
        const offsetY = pointerY - activeSession.startPointerY + scrollDelta;
        if (activeSession.cardElement.style) {
            activeSession.cardElement.style.transform = `translateY(${Math.round(offsetY)}px)`;
        }

        const metricsScrollDelta = currentScrollTop - activeSession.metricsScrollTop;
        const dropTarget = resolveBlockDropTarget(
            activeSession.cardMetrics,
            activeSession.blockIndex,
            pointerY + metricsScrollDelta,
            activeSession.allowedGapRange
        );
        clearDropIndicator(activeSession);
        activeSession.destinationIndex = dropTarget.destinationIndex;

        if (dropTarget.changed && dropTarget.indicatorIndex !== null) {
            const targetCard = activeSession.cards[dropTarget.indicatorIndex] ?? null;
            if (targetCard !== null) {
                const indicatorClass =
                    dropTarget.indicatorEdge === "before"
                        ? "block-card-drop-before"
                        : "block-card-drop-after";
                targetCard.classList.add(indicatorClass);
                activeSession.indicatorCard = targetCard;
                activeSession.indicatorClass = indicatorClass;
            }
        }
    };

    const handlePointerMove = (event) => {
        if (activeSession === null) {
            return;
        }
        if (
            activeSession.pointerId !== null &&
            Number.isFinite(event.pointerId) &&
            event.pointerId !== activeSession.pointerId
        ) {
            return;
        }
        const pointerY = Number.isFinite(event.clientY) ? event.clientY : null;
        if (pointerY === null) {
            return;
        }
        const pointerX = Number.isFinite(event.clientX)
            ? event.clientX
            : activeSession.startPointerX;

        if (!activeSession.active) {
            const distance = Math.hypot(
                pointerX - activeSession.startPointerX,
                pointerY - activeSession.startPointerY
            );
            if (distance < DRAG_ACTIVATION_THRESHOLD_PX) {
                return;
            }
            activeSession.cardMetrics = captureBlockCardMetrics(activeSession.cards);
            activeSession.metricsScrollTop = readScrollTop(scrollContainer);
            activeSession.scrollBounds = readVerticalBounds(scrollContainer);
            activeSession.active = true;
            activeSession.cardElement.classList.add("block-card-dragging");
            documentObject.body?.classList?.add("is-dragging-block");
        }

        if (requestAnimationFrameFn === null) {
            updateDragTarget(pointerY);
            return;
        }
        pendingMovePointerY = pointerY;
        if (pendingMoveRafId === null) {
            pendingMoveRafId = requestAnimationFrameFn(() => {
                pendingMoveRafId = null;
                const nextY = pendingMovePointerY;
                pendingMovePointerY = null;
                if (activeSession !== null && activeSession.active && nextY !== null) {
                    updateDragTarget(nextY);
                }
            });
        }
    };

    const handlePointerUp = (event) => {
        if (activeSession === null) {
            return;
        }
        if (
            activeSession.pointerId !== null &&
            Number.isFinite(event.pointerId) &&
            event.pointerId !== activeSession.pointerId
        ) {
            return;
        }
        cancelPendingMoveRaf();
        if (activeSession.active && Number.isFinite(event.clientY)) {
            updateDragTarget(event.clientY, false);
        }
        const wasActive = activeSession.active;
        const sourceIndex = activeSession.blockIndex;
        const destinationIndex = activeSession.destinationIndex;
        const onReorder = activeSession.onReorder;
        cancel();

        if (wasActive && destinationIndex !== sourceIndex && typeof onReorder === "function") {
            onReorder(sourceIndex, destinationIndex);
        }
    };

    const handleCancel = () => {
        cancel();
    };

    const handleKeyDown = (event) => {
        if (activeSession === null || event.key !== "Escape") {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        cancel();
    };

    return {
        beginDrag(event, dragOptions) {
            cancel();
            const startPointerY = Number.isFinite(event?.clientY) ? event.clientY : null;
            if (startPointerY === null) {
                return;
            }
            const cards = Array.from(dragOptions.containerElement.querySelectorAll(".block-card"));
            if (
                cards.length < 2 ||
                !Number.isInteger(dragOptions.blockIndex) ||
                dragOptions.blockIndex < 0 ||
                dragOptions.blockIndex >= cards.length
            ) {
                return;
            }

            const pointerId = Number.isFinite(event?.pointerId) ? event.pointerId : null;
            const captureTarget = /** @type {HTMLElement | null} */ (
                event?.currentTarget ?? event?.target ?? null
            );
            capturePointerSafely(captureTarget, pointerId);
            const startScrollTop = readScrollTop(scrollContainer);

            activeSession = {
                active: false,
                allowedGapRange: dragOptions.allowedGapRange ?? null,
                blockIndex: dragOptions.blockIndex,
                captureTarget,
                cardElement: dragOptions.cardElement,
                cardMetrics: [],
                cards,
                destinationIndex: dragOptions.blockIndex,
                indicatorCard: null,
                indicatorClass: null,
                metricsScrollTop: startScrollTop,
                onReorder: dragOptions.onReorder,
                pointerId,
                scrollBounds: null,
                startPointerX: Number.isFinite(event?.clientX) ? event.clientX : 0,
                startPointerY,
                startScrollTop,
            };

            documentObject.addEventListener("pointermove", handlePointerMove);
            documentObject.addEventListener("pointerup", handlePointerUp);
            documentObject.addEventListener("pointercancel", handleCancel);
            documentObject.addEventListener("keydown", handleKeyDown, true);
            if (typeof globalObject.addEventListener === "function") {
                globalObject.addEventListener("blur", handleCancel);
            }
        },
        cancel,
        dispose() {
            cancel();
        },
        isDragging() {
            return activeSession !== null && activeSession.active;
        },
    };
}

/**
 * Resolves the destination index and drop-line placement for dragging `sourceIndex` to `pointerY`,
 * optionally clamping candidate slots to `allowedGapRange` (`STRAT-DOC-013`).
 * @param {Array<{ height: number, top: number }>} cardMetrics Vertical bounds of all block cards in order.
 * @param {number} sourceIndex Zero-based index of the dragged block.
 * @param {number} pointerY Active viewport Y coordinate of the pointer.
 * @param {{ max: number, min: number } | null} [allowedGapRange] Optional inclusive allowed insertion gap bounds.
 * @returns {{ changed: boolean, destinationIndex: number, indicatorEdge: "after" | "before" | null, indicatorIndex: number | null }}
 */
export function resolveBlockDropTarget(
    cardMetrics,
    sourceIndex,
    pointerY,
    allowedGapRange = null
) {
    if (
        !Array.isArray(cardMetrics) ||
        cardMetrics.length < 2 ||
        !Number.isInteger(sourceIndex) ||
        sourceIndex < 0 ||
        sourceIndex >= cardMetrics.length ||
        !Number.isFinite(pointerY)
    ) {
        return {
            changed: false,
            destinationIndex: Number.isInteger(sourceIndex) ? sourceIndex : 0,
            indicatorEdge: null,
            indicatorIndex: null,
        };
    }

    let slotIndex = cardMetrics.length;
    for (let i = 0; i < cardMetrics.length; i += 1) {
        const metric = cardMetrics[i];
        const top = Number.isFinite(metric?.top) ? metric.top : 0;
        const height = Number.isFinite(metric?.height) && metric.height >= 0 ? metric.height : 0;
        const midpoint = top + height / 2;
        if (pointerY < midpoint) {
            slotIndex = i;
            break;
        }
    }

    if (
        allowedGapRange !== null &&
        typeof allowedGapRange === "object" &&
        Number.isInteger(allowedGapRange.min) &&
        Number.isInteger(allowedGapRange.max)
    ) {
        if (allowedGapRange.min > allowedGapRange.max) {
            return {
                changed: false,
                destinationIndex: sourceIndex,
                indicatorEdge: null,
                indicatorIndex: null,
            };
        }
        const clampedMin = Math.max(0, Math.min(cardMetrics.length, allowedGapRange.min));
        const clampedMax = Math.max(0, Math.min(cardMetrics.length, allowedGapRange.max));
        if (slotIndex < clampedMin) {
            slotIndex = clampedMin;
        } else if (slotIndex > clampedMax) {
            slotIndex = clampedMax;
        }
    }

    if (slotIndex === sourceIndex || slotIndex === sourceIndex + 1) {
        return {
            changed: false,
            destinationIndex: sourceIndex,
            indicatorEdge: null,
            indicatorIndex: null,
        };
    }

    if (slotIndex < sourceIndex) {
        return {
            changed: true,
            destinationIndex: slotIndex,
            indicatorEdge: "before",
            indicatorIndex: slotIndex,
        };
    }

    const targetIndex = slotIndex - 1;
    return {
        changed: true,
        destinationIndex: targetIndex,
        indicatorEdge: "after",
        indicatorIndex: targetIndex,
    };
}

/**
 * Builds a crisp six-dot grip SVG icon without any text nodes or HTML string interpolation.
 * @param {Document} documentObject DOM document factory.
 * @returns {Element}
 */
function buildGripIconSvg(documentObject) {
    const svgElement =
        typeof documentObject.createElementNS === "function"
            ? documentObject.createElementNS(SVG_NAMESPACE, "svg")
            : documentObject.createElement("svg");
    svgElement.setAttribute("class", "block-reorder-icon");
    svgElement.setAttribute("viewBox", "0 0 16 16");
    svgElement.setAttribute("aria-hidden", "true");

    for (const coordinate of GRIP_DOT_COORDINATES) {
        const dotElement =
            typeof documentObject.createElementNS === "function"
                ? documentObject.createElementNS(SVG_NAMESPACE, "circle")
                : documentObject.createElement("circle");
        dotElement.setAttribute("cx", String(coordinate.cx));
        dotElement.setAttribute("cy", String(coordinate.cy));
        dotElement.setAttribute("r", "1.3");
        svgElement.appendChild(dotElement);
    }
    return svgElement;
}

/**
 * Captures untransformed vertical bounds for every card once when a drag session activates.
 * @param {Array<Element>} cards Ordered block card elements.
 * @returns {Array<{ height: number, top: number }>}
 */
function captureBlockCardMetrics(cards) {
    const metrics = new Array(cards.length);
    for (let index = 0; index < cards.length; index += 1) {
        const rect = cards[index].getBoundingClientRect();
        metrics[index] = {
            height: Number.isFinite(rect?.height) && rect.height >= 0 ? rect.height : 0,
            top: Number.isFinite(rect?.top) ? rect.top : 0,
        };
    }
    return metrics;
}

/**
 * Removes any active drop-target indicator class from the previous target card.
 * @param {BlockDragSession} session Active drag session state.
 */
function clearDropIndicator(session) {
    if (session.indicatorCard !== null && session.indicatorClass !== null) {
        session.indicatorCard.classList.remove(session.indicatorClass);
    }
    session.indicatorCard = null;
    session.indicatorClass = null;
}

/**
 * Reads a finite scroll offset from `scrollContainer`, defaulting to `0` when unavailable.
 * @param {HTMLElement | null} scrollContainer Scrollable container element.
 * @returns {number}
 */
function readScrollTop(scrollContainer) {
    return scrollContainer !== null && Number.isFinite(scrollContainer.scrollTop)
        ? scrollContainer.scrollTop
        : 0;
}

/**
 * Reads vertical viewport bounds from `element` once for cached edge auto-scroll checks.
 * @param {HTMLElement | null} element Scroll container element.
 * @returns {{ bottom: number, top: number } | null}
 */
function readVerticalBounds(element) {
    if (element === null || typeof element.getBoundingClientRect !== "function") {
        return null;
    }
    const rect = element.getBoundingClientRect();
    if (!Number.isFinite(rect?.top) || !Number.isFinite(rect?.bottom)) {
        return null;
    }
    return {
        bottom: rect.bottom,
        top: rect.top,
    };
}
