// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Skeleton-owned horizontal drag and keyboard resize controller for symmetric Left and Right panels.
 *
 * Panel widths update live via CSS custom properties (`--left-panel-width`, `--right-panel-width`)
 * and notify `onWidthCommit` on resize commit for optional disposable workspace session state
 * persistence on desktop viewports. Widths are never persisted to `config.nom` or browser storage.
 */

import {
    attachPointerSessionListeners,
    capturePointerSafely,
    isUnrelatedPointer,
    measureElementWidth,
    releasePointerCaptureSafely,
    setCssCustomProperty,
} from "./pointer_session_helpers.js";

export const COMPACT_BREAKPOINT_PX = 900;
export const DEFAULT_LEFT_PANEL_WIDTH_PX = 260;
export const DEFAULT_RIGHT_PANEL_WIDTH_PX = 264;
export const KEYBOARD_RESIZE_FAST_STEP_PX = 48;
export const KEYBOARD_RESIZE_STEP_PX = 16;
export const MAX_PANEL_WIDTH_PX = 640;
export const MIN_PANEL_WIDTH_PX = 180;
export const MIN_VIEWPORT_WIDTH_PX = 280;
export const RIBBON_WIDTH_PX = 42;

/**
 * Clamps a proposed side panel width to integer pixels within `[minimumWidth, maximumWidth]`.
 * @param {number} proposedWidth Candidate width in pixels.
 * @param {number} minimumWidth Lower width bound in pixels.
 * @param {number} maximumWidth Upper width bound in pixels.
 * @returns {number}
 */
export function clampPanelWidth(proposedWidth, minimumWidth, maximumWidth) {
    const resolvedMinimum = Number.isFinite(minimumWidth)
        ? Math.round(minimumWidth)
        : MIN_PANEL_WIDTH_PX;
    const resolvedMaximum = Number.isFinite(maximumWidth)
        ? Math.max(resolvedMinimum, Math.round(maximumWidth))
        : Math.max(resolvedMinimum, MAX_PANEL_WIDTH_PX);
    if (!Number.isFinite(proposedWidth)) {
        return resolvedMinimum;
    }
    return Math.round(Math.min(resolvedMaximum, Math.max(resolvedMinimum, proposedWidth)));
}

/**
 * Computes the maximum permitted width for one side panel while preserving the Ribbon,
 * opposite open panel, and minimum central Viewport width.
 * @param {number} containerWidth Available shell width in pixels.
 * @param {number} otherPanelWidth Active width of the opposite open panel (`0` when collapsed).
 * @param {number} ribbonWidth Active Ribbon width in pixels.
 * @returns {number}
 */
export function computeMaxPanelWidth(containerWidth, otherPanelWidth, ribbonWidth) {
    if (!Number.isFinite(containerWidth) || containerWidth <= 0) {
        return MAX_PANEL_WIDTH_PX;
    }
    const resolvedOtherWidth =
        Number.isFinite(otherPanelWidth) && otherPanelWidth > 0 ? otherPanelWidth : 0;
    const resolvedRibbonWidth =
        Number.isFinite(ribbonWidth) && ribbonWidth >= 0 ? ribbonWidth : RIBBON_WIDTH_PX;
    const available =
        containerWidth - resolvedRibbonWidth - resolvedOtherWidth - MIN_VIEWPORT_WIDTH_PX;
    return Math.max(MIN_PANEL_WIDTH_PX, Math.min(MAX_PANEL_WIDTH_PX, Math.floor(available)));
}

/**
 * Creates a leak-free resize controller for the App Shell Left and Right panels.
 * @param {{ documentObject: Document, elements: Record<string, any>, globalObject?: StratomiconGlobalObject, isPanelOpen: (side: "left" | "right") => boolean, onWidthCommit?: (side: "left" | "right", width: number) => void }} options Controller options.
 * @returns {{ cancel: (side?: "left" | "right") => void, clampToContainer: () => void, dispose: () => void, getPanelWidth: (side: "left" | "right") => number, resetPanelWidths: () => void, setPanelWidth: (side: "left" | "right", width: number) => number }}
 */
export function createPanelResizeController(options) {
    const documentObject = options.documentObject;
    const elements = options.elements;
    const globalObject = options.globalObject ?? globalThis;
    const isPanelOpen = options.isPanelOpen;
    const onWidthCommit = typeof options.onWidthCommit === "function" ? options.onWidthCommit : null;
    const disposers = [];
    const widths = { left: DEFAULT_LEFT_PANEL_WIDTH_PX, right: DEFAULT_RIGHT_PANEL_WIDTH_PX };
    let activeSession = null;
    let detachSession = () => {};

    const addListener = (target, eventName, handler, useCapture = false) => {
        if (target === null || target === undefined || typeof target.addEventListener !== "function") {
            return;
        }
        target.addEventListener(eventName, handler, useCapture);
        disposers.push(() => target.removeEventListener(eventName, handler, useCapture));
    };

    const getMaximumWidthForSide = (side) => {
        const containerWidth = measureContainerWidth(elements.layoutGrid, globalObject);
        const ribbonWidth = measureElementWidth(elements.ribbon, RIBBON_WIDTH_PX);
        const oppositeSide = side === "left" ? "right" : "left";
        const otherWidth = isPanelOpen(oppositeSide) ? widths[oppositeSide] : 0;
        return computeMaxPanelWidth(containerWidth, otherWidth, ribbonWidth);
    };

    const syncAccessibility = () => {
        syncHandleAria(elements.leftPanelResizeHandle, widths.left, getMaximumWidthForSide("left"));
        syncHandleAria(elements.rightPanelResizeHandle, widths.right, getMaximumWidthForSide("right"));
    };

    const applyWidthCss = (side) => {
        const propertyName = side === "left" ? "--left-panel-width" : "--right-panel-width";
        setCssCustomProperty(elements.appShell, propertyName, `${widths[side]}px`);
    };

    const setPanelWidth = (side, proposedWidth) => {
        if (side !== "left" && side !== "right") {
            return 0;
        }
        widths[side] = clampPanelWidth(proposedWidth, MIN_PANEL_WIDTH_PX, getMaximumWidthForSide(side));
        applyWidthCss(side);
        syncAccessibility();
        return widths[side];
    };

    const resetPanelWidths = () => {
        widths.left = DEFAULT_LEFT_PANEL_WIDTH_PX;
        widths.right = DEFAULT_RIGHT_PANEL_WIDTH_PX;
        applyWidthCss("left");
        applyWidthCss("right");
        syncAccessibility();
    };

    const notifyWidthCommit = (side) => {
        if (onWidthCommit !== null) {
            onWidthCommit(side, widths[side]);
        }
    };

    const clampToContainer = () => {
        const containerWidth = measureContainerWidth(elements.layoutGrid, globalObject);
        if (!Number.isFinite(containerWidth) || containerWidth <= COMPACT_BREAKPOINT_PX) {
            syncAccessibility();
            return;
        }
        const ribbonWidth = measureElementWidth(elements.ribbon, RIBBON_WIDTH_PX);
        const maximumCombinedWidth = Math.max(
            0,
            Math.floor(containerWidth - ribbonWidth - MIN_VIEWPORT_WIDTH_PX)
        );
        clampOpenPanelWidths(widths, maximumCombinedWidth, isPanelOpen("left"), isPanelOpen("right"));
        applyWidthCss("left");
        applyWidthCss("right");
        syncAccessibility();
    };

    const endSession = (restoreStartWidth, shouldCommit = false) => {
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
        if (restoreStartWidth) {
            setPanelWidth(finished.side, finished.startWidth);
            return;
        }
        if (shouldCommit && widths[finished.side] !== finished.startWidth) {
            notifyWidthCommit(finished.side);
        }
    };

    const applyPointerPosition = (clientX) => {
        if (activeSession === null || !Number.isFinite(clientX)) {
            return;
        }
        const horizontalDelta = clientX - activeSession.startPointerX;
        const signedDelta = activeSession.side === "left" ? horizontalDelta : -horizontalDelta;
        setPanelWidth(activeSession.side, activeSession.startWidth + signedDelta);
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

    const beginDrag = (side, handleElement, event) => {
        if (!isPanelOpen(side) || (Number.isFinite(event?.button) && event.button !== 0)) {
            return;
        }
        if (!Number.isFinite(event?.clientX)) {
            return;
        }
        endSession(false);
        event.preventDefault();

        const panelElement = side === "left" ? elements.leftPanel : elements.rightPanel;
        const startWidth = measureElementWidth(panelElement, widths[side]);
        const pointerId = Number.isFinite(event.pointerId) ? event.pointerId : null;
        capturePointerSafely(handleElement, pointerId);
        activeSession = { handleElement, pointerId, side, startPointerX: event.clientX, startWidth };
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

    const bindHandle = (side, handleElement) => {
        if (!handleElement) {
            return;
        }
        addListener(handleElement, "pointerdown", (event) => beginDrag(side, handleElement, event));
        addListener(handleElement, "dblclick", () => {
            if (!isPanelOpen(side)) {
                return;
            }
            const previousWidth = widths[side];
            const defaultWidth =
                side === "left" ? DEFAULT_LEFT_PANEL_WIDTH_PX : DEFAULT_RIGHT_PANEL_WIDTH_PX;
            setPanelWidth(side, defaultWidth);
            if (widths[side] !== previousWidth) {
                notifyWidthCommit(side);
            }
        });
        addListener(handleElement, "keydown", (event) => {
            if (!isPanelOpen(side)) {
                return;
            }
            const nextWidth = resolveKeyboardPanelWidth(
                side,
                widths[side],
                getMaximumWidthForSide(side),
                event
            );
            if (nextWidth === null) {
                return;
            }
            event.preventDefault();
            const previousWidth = widths[side];
            setPanelWidth(side, nextWidth);
            if (widths[side] !== previousWidth) {
                notifyWidthCommit(side);
            }
        });
    };

    bindHandle("left", elements.leftPanelResizeHandle);
    bindHandle("right", elements.rightPanelResizeHandle);
    addListener(globalObject, "resize", clampToContainer);
    applyWidthCss("left");
    applyWidthCss("right");
    syncAccessibility();

    return {
        cancel(side) {
            if (activeSession !== null && (side === undefined || activeSession.side === side)) {
                endSession(false);
            }
        },
        clampToContainer,
        dispose() {
            endSession(false);
            for (const disposeListener of disposers) {
                disposeListener();
            }
            disposers.length = 0;
        },
        getPanelWidth: (side) => (side === "left" ? widths.left : widths.right),
        resetPanelWidths,
        setPanelWidth,
    };
}

/**
 * Proportionally clamps open left and right panel widths to stay within `maximumCombinedWidth`.
 * @param {{ left: number, right: number }} widths Mutable panel width pair.
 * @param {number} maximumCombinedWidth Maximum allowed sum of open panel widths.
 * @param {boolean} leftOpen True when left panel is visible.
 * @param {boolean} rightOpen True when right panel is visible.
 */
function clampOpenPanelWidths(widths, maximumCombinedWidth, leftOpen, rightOpen) {
    const singleUpperBound = Math.min(
        MAX_PANEL_WIDTH_PX,
        Math.max(MIN_PANEL_WIDTH_PX, maximumCombinedWidth)
    );
    if (leftOpen && !rightOpen) {
        widths.left = clampPanelWidth(widths.left, MIN_PANEL_WIDTH_PX, singleUpperBound);
        return;
    }
    if (rightOpen && !leftOpen) {
        widths.right = clampPanelWidth(widths.right, MIN_PANEL_WIDTH_PX, singleUpperBound);
        return;
    }
    if (!leftOpen || !rightOpen) {
        return;
    }
    widths.left = clampPanelWidth(widths.left, MIN_PANEL_WIDTH_PX, MAX_PANEL_WIDTH_PX);
    widths.right = clampPanelWidth(widths.right, MIN_PANEL_WIDTH_PX, MAX_PANEL_WIDTH_PX);
    const overflow = widths.left + widths.right - maximumCombinedWidth;
    if (overflow <= 0) {
        return;
    }
    const leftSlack = Math.max(0, widths.left - MIN_PANEL_WIDTH_PX);
    const rightSlack = Math.max(0, widths.right - MIN_PANEL_WIDTH_PX);
    const totalSlack = leftSlack + rightSlack;
    if (totalSlack <= 0) {
        return;
    }
    const leftReduction = Math.min(leftSlack, Math.round((overflow * leftSlack) / totalSlack));
    const rightReduction = Math.min(rightSlack, overflow - leftReduction);
    const remainingOverflow = overflow - leftReduction - rightReduction;
    const extraLeftReduction = Math.min(leftSlack - leftReduction, Math.max(0, remainingOverflow));
    widths.left -= leftReduction + extraLeftReduction;
    widths.right -= rightReduction;
}

/**
 * Measures the available horizontal shell width from `layoutGrid` or `globalObject.innerWidth`.
 * @param {HTMLElement | null | undefined} layoutGrid Main horizontal flex container.
 * @param {StratomiconGlobalObject} globalObject Window or global object.
 * @returns {number}
 */
function measureContainerWidth(layoutGrid, globalObject) {
    const measured = measureElementWidth(layoutGrid, 0);
    if (measured > 0) {
        return measured;
    }
    if (Number.isFinite(globalObject?.innerWidth) && globalObject.innerWidth > 0) {
        return globalObject.innerWidth;
    }
    return 0;
}

/**
 * Maps a separator keyboard event to the next target width, or returns `null` for unrelated keys.
 * @param {"left" | "right"} side Panel side.
 * @param {number} currentWidth Current panel width in pixels.
 * @param {number} maximumWidth Maximum permitted width for `side`.
 * @param {KeyboardEvent} event Incoming keydown event.
 * @returns {number | null}
 */
function resolveKeyboardPanelWidth(side, currentWidth, maximumWidth, event) {
    const step = event.shiftKey ? KEYBOARD_RESIZE_FAST_STEP_PX : KEYBOARD_RESIZE_STEP_PX;
    if (event.key === "ArrowLeft") {
        return currentWidth + (side === "left" ? -step : step);
    }
    if (event.key === "ArrowRight") {
        return currentWidth + (side === "left" ? step : -step);
    }
    if (event.key === "Home") {
        return MIN_PANEL_WIDTH_PX;
    }
    if (event.key === "End") {
        return maximumWidth;
    }
    if (event.key === "Enter") {
        return side === "left" ? DEFAULT_LEFT_PANEL_WIDTH_PX : DEFAULT_RIGHT_PANEL_WIDTH_PX;
    }
    return null;
}

/**
 * Synchronizes ARIA slider attributes on one side-panel resize handle element.
 * @param {HTMLElement | null | undefined} handleElement Target resize separator element.
 * @param {number} currentWidth Active panel width in pixels.
 * @param {number} maximumWidth Maximum allowed panel width in pixels.
 */
function syncHandleAria(handleElement, currentWidth, maximumWidth) {
    if (!handleElement || typeof handleElement.setAttribute !== "function") {
        return;
    }
    handleElement.setAttribute("aria-valuemin", String(MIN_PANEL_WIDTH_PX));
    handleElement.setAttribute("aria-valuemax", String(maximumWidth));
    handleElement.setAttribute("aria-valuenow", String(currentWidth));
}
