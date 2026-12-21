// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Vertical viewport split divider resize controller for the App Shell.
 *
 * Updates `--viewport-split-ratio` (`0.2` to `0.8`, subject to minimum pane widths) and notifies
 * `onRatioCommit` on resize commit so viewport plugins can persist split ratios in their own
 * disposable workspace state without writing to `config.nom`.
 */

import {
    attachPointerSessionListeners,
    capturePointerSafely,
    isUnrelatedPointer,
    measureElementWidth,
    releasePointerCaptureSafely,
    setCssCustomProperty,
} from "./pointer_session_helpers.js";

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
    let detachSession = () => {};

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

    const endSession = (restoreStartRatio, shouldCommit = false) => {
        detachSession();
        detachSession = () => {};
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

    const handlePointerCancel = (event) => {
        if (activeSession === null || isUnrelatedPointer(activeSession, event)) {
            return;
        }
        endSession(true);
    };

    const handleBlurCancel = () => {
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

        detachSession = attachPointerSessionListeners(documentObject, globalObject, {
            onBlur: handleBlurCancel,
            onKeyDown: handleSessionKeyDown,
            onPointerCancel: handlePointerCancel,
            onPointerMove: handlePointerMove,
            onPointerUp: handlePointerUp,
        });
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
 * Rounds a split ratio to four decimal places to avoid floating-point drift.
 * @param {number} value Raw split fraction.
 * @returns {number}
 */
function roundRatio(value) {
    return Math.round(value * 10000) / 10000;
}
