// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Hover-reveal block reorder handle builder and pointer-based vertical drag controller.
 */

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
 *   blockIndex: number,
 *   captureTarget: HTMLElement | null,
 *   cardElement: HTMLElement,
 *   cards: Array<Element>,
 *   destinationIndex: number,
 *   indicatorCard: Element | null,
 *   indicatorClass: string | null,
 *   initialCardHeight: number,
 *   initialCardTop: number,
 *   onReorder: (sourceIndex: number, destinationIndex: number) => void,
 *   pointerId: number | null,
 *   startPointerX: number,
 *   startPointerY: number,
 *   startScrollTop: number,
 * }} BlockDragSession
 */

/**
 * Creates a leak-free pointer drag controller for vertical block reordering across Display and Edit views.
 * @param {{ documentObject: Document, globalObject?: StratomiconGlobalObject, scrollContainer?: HTMLElement | null }} options Controller options.
 * @returns {{ beginDrag: (event: PointerEvent, dragOptions: { blockIndex: number, cardElement: HTMLElement, containerElement: HTMLElement, onReorder: (sourceIndex: number, destinationIndex: number) => void }) => void, cancel: () => void, dispose: () => void, isDragging: () => boolean }}
 */
export function createBlockDragController(options) {
    const documentObject = options.documentObject;
    const globalObject = options.globalObject ?? globalThis;
    const scrollContainer = options.scrollContainer ?? null;

    /** @type {BlockDragSession | null} */
    let activeSession = null;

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

    const updateDragTarget = (pointerY) => {
        if (activeSession === null || !Number.isFinite(pointerY)) {
            return;
        }
        applyEdgeAutoScroll(scrollContainer, pointerY);
        const scrollDelta = readScrollTop(scrollContainer) - activeSession.startScrollTop;
        const offsetY = pointerY - activeSession.startPointerY + scrollDelta;
        if (activeSession.cardElement.style) {
            activeSession.cardElement.style.transform = `translateY(${Math.round(offsetY)}px)`;
        }

        const cardMetrics = measureBlockCardMetrics(activeSession, scrollContainer);
        const dropTarget = resolveBlockDropTarget(
            cardMetrics,
            activeSession.blockIndex,
            pointerY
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
            activeSession.active = true;
            activeSession.cardElement.classList.add("block-card-dragging");
            documentObject.body?.classList?.add("is-dragging-block");
        }

        updateDragTarget(pointerY);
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
        if (activeSession.active && Number.isFinite(event.clientY)) {
            updateDragTarget(event.clientY);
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

            const initialRect = dragOptions.cardElement.getBoundingClientRect();
            const initialCardTop = Number.isFinite(initialRect?.top) ? initialRect.top : 0;
            const initialCardHeight =
                Number.isFinite(initialRect?.height) && initialRect.height >= 0
                    ? initialRect.height
                    : 0;
            const pointerId = Number.isFinite(event?.pointerId) ? event.pointerId : null;
            const captureTarget = /** @type {HTMLElement | null} */ (
                event?.currentTarget ?? event?.target ?? null
            );
            capturePointerSafely(captureTarget, pointerId);

            activeSession = {
                active: false,
                blockIndex: dragOptions.blockIndex,
                captureTarget,
                cardElement: dragOptions.cardElement,
                cards,
                destinationIndex: dragOptions.blockIndex,
                indicatorCard: null,
                indicatorClass: null,
                initialCardHeight,
                initialCardTop,
                onReorder: dragOptions.onReorder,
                pointerId,
                startPointerX: Number.isFinite(event?.clientX) ? event.clientX : 0,
                startPointerY,
                startScrollTop: readScrollTop(scrollContainer),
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
 * Resolves the destination index and drop-line placement for dragging `sourceIndex` to `pointerY`.
 * @param {Array<{ height: number, top: number }>} cardMetrics Vertical bounds of all block cards in order.
 * @param {number} sourceIndex Zero-based index of the dragged block.
 * @param {number} pointerY Active viewport Y coordinate of the pointer.
 * @returns {{ changed: boolean, destinationIndex: number, indicatorEdge: "after" | "before" | null, indicatorIndex: number | null }}
 */
export function resolveBlockDropTarget(cardMetrics, sourceIndex, pointerY) {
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
 * Scrolls `scrollContainer` slightly when the pointer drags close to its top or bottom viewport edges.
 * @param {HTMLElement | null} scrollContainer Scrollable workspace container.
 * @param {number} pointerY Active pointer viewport Y coordinate.
 */
function applyEdgeAutoScroll(scrollContainer, pointerY) {
    if (
        scrollContainer === null ||
        typeof scrollContainer.getBoundingClientRect !== "function" ||
        !Number.isFinite(scrollContainer.scrollTop)
    ) {
        return;
    }
    const bounds = scrollContainer.getBoundingClientRect();
    if (!Number.isFinite(bounds?.top) || !Number.isFinite(bounds?.bottom)) {
        return;
    }
    if (pointerY < bounds.top + AUTO_SCROLL_EDGE_PX) {
        scrollContainer.scrollTop = Math.max(0, scrollContainer.scrollTop - AUTO_SCROLL_STEP_PX);
    } else if (pointerY > bounds.bottom - AUTO_SCROLL_EDGE_PX) {
        const maxScrollTop =
            Number.isFinite(scrollContainer.scrollHeight) &&
            Number.isFinite(scrollContainer.clientHeight)
                ? Math.max(0, scrollContainer.scrollHeight - scrollContainer.clientHeight)
                : Number.POSITIVE_INFINITY;
        scrollContainer.scrollTop = Math.min(
            maxScrollTop,
            scrollContainer.scrollTop + AUTO_SCROLL_STEP_PX
        );
    }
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
 * Captures the active pointer on `targetElement` when the host engine supports pointer capture.
 * @param {HTMLElement | null} targetElement Handle element initiating the drag.
 * @param {number | null} pointerId Active pointer identifier.
 */
function capturePointerSafely(targetElement, pointerId) {
    if (
        targetElement === null ||
        pointerId === null ||
        typeof targetElement.setPointerCapture !== "function"
    ) {
        return;
    }
    try {
        targetElement.setPointerCapture(pointerId);
    } catch {
        // Synthetic or detached elements may reject pointer capture; document listeners remain active.
    }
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
 * Measures untransformed vertical bounds for every card in the active drag session.
 * @param {BlockDragSession} session Active drag session state.
 * @param {HTMLElement | null} scrollContainer Scrollable workspace container.
 * @returns {Array<{ height: number, top: number }>}
 */
function measureBlockCardMetrics(session, scrollContainer) {
    const scrollDelta = readScrollTop(scrollContainer) - session.startScrollTop;
    return session.cards.map((cardElement, index) => {
        if (index === session.blockIndex) {
            return {
                height: session.initialCardHeight,
                top: session.initialCardTop - scrollDelta,
            };
        }
        const rect = cardElement.getBoundingClientRect();
        return {
            height: Number.isFinite(rect?.height) && rect.height >= 0 ? rect.height : 0,
            top: Number.isFinite(rect?.top) ? rect.top : 0,
        };
    });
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
 * Releases a previously captured pointer safely on drag end or cancellation.
 * @param {HTMLElement | null} targetElement Handle element that captured the pointer.
 * @param {number | null} pointerId Active pointer identifier.
 */
function releasePointerCaptureSafely(targetElement, pointerId) {
    if (
        targetElement === null ||
        pointerId === null ||
        typeof targetElement.releasePointerCapture !== "function"
    ) {
        return;
    }
    try {
        targetElement.releasePointerCapture(pointerId);
    } catch {
        // Ignore if pointer capture was already released by the browser.
    }
}
