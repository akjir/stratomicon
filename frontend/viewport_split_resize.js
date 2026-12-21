// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Vertical viewport split divider resize controller for the App Shell.
 *
 * Updates `--viewport-split-ratio` (`0.2` to `0.8`, subject to minimum pane widths) and notifies
 * `onRatioCommit` on resize commit so viewport plugins can persist split ratios in their own
 * disposable workspace state without writing to `config.nom`.
 */

export const DEFAULT_SPLIT_RATIO = 0.5;
export const KEYBOARD_RATIO_FAST_STEP = 0.1;
export const KEYBOARD_RATIO_STEP = 0.04;
export const MAX_SPLIT_RATIO = 0.8;
export const MIN_SPLIT_PANE_WIDTH_PX = 200;
export const MIN_SPLIT_RATIO = 0.2;

/**
 * Clamps a proposed split ratio into `[MIN_SPLIT_RATIO, MAX_SPLIT_RATIO]` while respecting
 * `MIN_SPLIT_PANE_WIDTH_PX` on both panes when `containerWidth` is measured.
 * @param {number} proposedRatio Candidate left-pane fraction (`0..1`).
 * @param {number} containerWidth Measured viewport width in pixels (`<= 0` if unknown).
 * @returns {number}
 */
export function clampSplitRatio(proposedRatio, containerWidth) {
    if (!Number.isFinite(proposedRatio)) {
        return DEFAULT_SPLIT_RATIO;
    }
    let minimumRatio = MIN_SPLIT_RATIO;
    let maximumRatio = MAX_SPLIT_RATIO;
    if (Number.isFinite(containerWidth) && containerWidth > 0) {
        const minWidthRatio = MIN_SPLIT_PANE_WIDTH_PX / containerWidth;
        if (minWidthRatio >= DEFAULT_SPLIT_RATIO) {
            return DEFAULT_SPLIT_RATIO;
        }
        minimumRatio = Math.max(MIN_SPLIT_RATIO, minWidthRatio);
        maximumRatio = Math.min(MAX_SPLIT_RATIO, 1 - minWidthRatio);
        if (minimumRatio > maximumRatio) {
            return DEFAULT_SPLIT_RATIO;
        }
    }
    const clamped = Math.min(maximumRatio, Math.max(minimumRatio, proposedRatio));
    return roundRatio(clamped);
}

/**
 * Creates a leak-free drag and keyboard resize controller for `#viewport-split-resize-handle`.
 * @param {{ documentObject: Document, elements: Record<string, any>, globalObject?: StratomiconGlobalObject, isSplit: () => boolean, onRatioCommit?: (ratio: number) => void }} options Controller dependencies.
 * @returns {{ cancel: () => void, clampToContainer: () => void, dispose: () => void, getRatio: () => number, resetRatio: () => number, setRatio: (proposedRatio: number) => number }}
 */
export function createViewportSplitResizeController(options) {
    const documentObject = options.documentObject;
    const elements = options.elements;
    const globalObject = options.globalObject ?? globalThis;
    const isSplit = options.isSplit;
    const onRatioCommit = typeof options.onRatioCommit === "function" ? options.onRatioCommit : null;
    const disposers = [];

    let ratio = DEFAULT_SPLIT_RATIO;
    let activeSession = null;

    const addListener = (target, eventName, handler, useCapture = false) => {
        if (target === null || target === undefined || typeof target.addEventListener !== "function") {
            return;
        }
        target.addEventListener(eventName, handler, useCapture);
        disposers.push(() => target.removeEventListener(eventName, handler, useCapture));
    };

    const applyRatio = () => {
        setCssCustomProperty(elements.appShell, "--viewport-split-ratio", String(ratio));
        const handleElement = elements.viewportSplitResizeHandle;
        if (handleElement && typeof handleElement.setAttribute === "function") {
            handleElement.setAttribute("aria-valuemin", String(Math.round(MIN_SPLIT_RATIO * 100)));
            handleElement.setAttribute("aria-valuemax", String(Math.round(MAX_SPLIT_RATIO * 100)));
            handleElement.setAttribute("aria-valuenow", String(Math.round(ratio * 100)));
        }
    };

    const setRatio = (proposedRatio) => {
        const containerWidth = measureElementWidth(elements.viewportHost);
        ratio = clampSplitRatio(proposedRatio, containerWidth);
        applyRatio();
        return ratio;
    };

    const resetRatio = () => setRatio(DEFAULT_SPLIT_RATIO);

    const clampToContainer = () => {
        setRatio(ratio);
    };

    const detachSessionListeners = () => {
        documentObject.removeEventListener("pointermove", handlePointerMove);
        documentObject.removeEventListener("pointerup", handlePointerUp);
        documentObject.removeEventListener("pointercancel", handleSessionCancel);
        documentObject.removeEventListener("keydown", handleSessionKeyDown, true);
        if (typeof globalObject.removeEventListener === "function") {
            globalObject.removeEventListener("blur", handleSessionCancel);
        }
    };

    const endSession = (restoreStartRatio, shouldCommit = false) => {
        detachSessionListeners();
        if (activeSession === null) {
            return;
        }
        const finished = activeSession;
        activeSession = null;
        releasePointerCaptureSafely(finished.handleElement, finished.pointerId);
        finished.handleElement?.classList?.remove("is-resizing");
        documentObject.body?.classList?.remove("is-resizing-panel");
        if (restoreStartRatio) {
            setRatio(finished.startRatio);
            return;
        }
        if (shouldCommit && ratio !== finished.startRatio && onRatioCommit !== null) {
            onRatioCommit(ratio);
        }
    };

    const applyPointerPosition = (clientX) => {
        if (activeSession === null || !Number.isFinite(clientX) || activeSession.containerWidth <= 0) {
            return;
        }
        const deltaRatio = (clientX - activeSession.startPointerX) / activeSession.containerWidth;
        setRatio(activeSession.startRatio + deltaRatio);
    };

    const handlePointerMove = (event) => {
        if (activeSession === null || isUnrelatedPointer(activeSession, event)) {
            return;
        }
        applyPointerPosition(event.clientX);
    };

    const handlePointerUp = (event) => {
        if (activeSession === null || isUnrelatedPointer(activeSession, event)) {
            return;
        }
        applyPointerPosition(event.clientX);
        endSession(false, true);
    };

    const handleSessionCancel = () => {
        endSession(true);
    };

    const handleSessionKeyDown = (event) => {
        if (activeSession === null || event.key !== "Escape") {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        endSession(true);
    };

    const beginDrag = (handleElement, event) => {
        if (!isSplit()) {
            return;
        }
        if (Number.isFinite(event?.button) && event.button !== 0) {
            return;
        }
        if (!Number.isFinite(event?.clientX)) {
            return;
        }
        const containerWidth = measureElementWidth(elements.viewportHost);
        if (containerWidth <= 0) {
            return;
        }
        endSession(false);
        event.preventDefault();

        const pointerId = Number.isFinite(event.pointerId) ? event.pointerId : null;
        capturePointerSafely(handleElement, pointerId);
        activeSession = {
            containerWidth,
            handleElement,
            pointerId,
            startPointerX: event.clientX,
            startRatio: ratio,
        };
        handleElement?.classList?.add("is-resizing");
        documentObject.body?.classList?.add("is-resizing-panel");

        documentObject.addEventListener("pointermove", handlePointerMove);
        documentObject.addEventListener("pointerup", handlePointerUp);
        documentObject.addEventListener("pointercancel", handleSessionCancel);
        documentObject.addEventListener("keydown", handleSessionKeyDown, true);
        if (typeof globalObject.addEventListener === "function") {
            globalObject.addEventListener("blur", handleSessionCancel);
        }
    };

    const handleSeparatorKeyDown = (event) => {
        if (!isSplit()) {
            return;
        }
        const previousRatio = ratio;
        const step = event.shiftKey ? KEYBOARD_RATIO_FAST_STEP : KEYBOARD_RATIO_STEP;
        if (event.key === "ArrowLeft") {
            event.preventDefault();
            setRatio(ratio - step);
        } else if (event.key === "ArrowRight") {
            event.preventDefault();
            setRatio(ratio + step);
        } else if (event.key === "Home") {
            event.preventDefault();
            setRatio(MIN_SPLIT_RATIO);
        } else if (event.key === "End") {
            event.preventDefault();
            setRatio(MAX_SPLIT_RATIO);
        } else if (event.key === "Enter") {
            event.preventDefault();
            resetRatio();
        }
        if (ratio !== previousRatio && onRatioCommit !== null) {
            onRatioCommit(ratio);
        }
    };

    const handleElement = elements.viewportSplitResizeHandle;
    if (handleElement) {
        addListener(handleElement, "pointerdown", (event) => beginDrag(handleElement, event));
        addListener(handleElement, "dblclick", () => {
            if (!isSplit()) {
                return;
            }
            const previousRatio = ratio;
            resetRatio();
            if (ratio !== previousRatio && onRatioCommit !== null) {
                onRatioCommit(ratio);
            }
        });
        addListener(handleElement, "keydown", handleSeparatorKeyDown);
    }
    addListener(globalObject, "resize", () => {
        if (isSplit()) {
            clampToContainer();
        }
    });

    applyRatio();

    return {
        cancel() {
            endSession(false);
        },
        clampToContainer,
        dispose() {
            endSession(false);
            for (const disposeListener of disposers) {
                disposeListener();
            }
            disposers.length = 0;
        },
        getRatio() {
            return ratio;
        },
        resetRatio,
        setRatio,
    };
}

/**
 * Captures an active pointer on `targetElement` when pointer capture is supported.
 * @param {HTMLElement | null} targetElement Resize handle element.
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
 * Returns true when an incoming pointer event belongs to a different active pointer ID.
 * @param {{ pointerId: number | null }} session Active drag session.
 * @param {PointerEvent} event Incoming pointer event.
 * @returns {boolean}
 */
function isUnrelatedPointer(session, event) {
    return (
        session.pointerId !== null &&
        Number.isFinite(event?.pointerId) &&
        event.pointerId !== session.pointerId
    );
}

/**
 * Measures a positive finite pixel width from `element.getBoundingClientRect()`, or returns `0`.
 * @param {HTMLElement | null | undefined} element Target DOM element.
 * @returns {number}
 */
function measureElementWidth(element) {
    if (element !== null && element !== undefined && typeof element.getBoundingClientRect === "function") {
        const bounds = element.getBoundingClientRect();
        if (Number.isFinite(bounds?.width) && bounds.width > 0) {
            return bounds.width;
        }
    }
    return 0;
}

/**
 * Releases a previously captured pointer safely when a drag finishes or cancels.
 * @param {HTMLElement | null} targetElement Resize handle element.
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
        // Ignore if pointer capture was already released.
    }
}

/**
 * Rounds a split ratio to four decimal places to avoid floating-point drift.
 * @param {number} value Raw split fraction.
 * @returns {number}
 */
function roundRatio(value) {
    return Math.round(value * 10000) / 10000;
}

/**
 * Updates a CSS custom property on `element.style` safely across real browsers and test mocks.
 * @param {HTMLElement | null | undefined} element Target element carrying CSS variables.
 * @param {string} propertyName CSS custom property name.
 * @param {string} value CSS value string.
 */
function setCssCustomProperty(element, propertyName, value) {
    if (!element?.style) {
        return;
    }
    if (typeof element.style.setProperty === "function") {
        element.style.setProperty(propertyName, value);
    } else {
        element.style[propertyName] = value;
    }
}
