// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Skeleton-owned horizontal drag and keyboard resize controller for symmetric Left and Right panels.
 *
 * Panel widths update live via CSS custom properties (`--left-panel-width`, `--right-panel-width`)
 * and notify `onWidthCommit` on resize commit for optional disposable workspace session state
 * persistence on desktop viewports. Widths are never persisted to `config.nom` or browser storage.
 */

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

    const widths = {
        left: DEFAULT_LEFT_PANEL_WIDTH_PX,
        right: DEFAULT_RIGHT_PANEL_WIDTH_PX,
    };

    let activeSession = null;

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

    const applyWidthCss = (side) => {
        const propertyName = side === "left" ? "--left-panel-width" : "--right-panel-width";
        setCssCustomProperty(elements.appShell, propertyName, `${widths[side]}px`);
    };

    const syncHandleAttributes = (side) => {
        const handleElement =
            side === "left" ? elements.leftPanelResizeHandle : elements.rightPanelResizeHandle;
        if (!handleElement || typeof handleElement.setAttribute !== "function") {
            return;
        }
        handleElement.setAttribute("aria-valuemin", String(MIN_PANEL_WIDTH_PX));
        handleElement.setAttribute("aria-valuemax", String(getMaximumWidthForSide(side)));
        handleElement.setAttribute("aria-valuenow", String(widths[side]));
    };

    const syncAccessibility = () => {
        syncHandleAttributes("left");
        syncHandleAttributes("right");
    };

    const setPanelWidth = (side, proposedWidth) => {
        if (side !== "left" && side !== "right") {
            return 0;
        }
        const maximumWidth = getMaximumWidthForSide(side);
        widths[side] = clampPanelWidth(proposedWidth, MIN_PANEL_WIDTH_PX, maximumWidth);
        applyWidthCss(side);
        syncAccessibility();
        return widths[side];
    };

    const resetPanelWidth = (side) => {
        const defaultWidth =
            side === "left" ? DEFAULT_LEFT_PANEL_WIDTH_PX : DEFAULT_RIGHT_PANEL_WIDTH_PX;
        setPanelWidth(side, defaultWidth);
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
        const leftOpen = isPanelOpen("left");
        const rightOpen = isPanelOpen("right");

        if (leftOpen && !rightOpen) {
            widths.left = clampPanelWidth(
                widths.left,
                MIN_PANEL_WIDTH_PX,
                Math.min(MAX_PANEL_WIDTH_PX, Math.max(MIN_PANEL_WIDTH_PX, maximumCombinedWidth))
            );
        } else if (rightOpen && !leftOpen) {
            widths.right = clampPanelWidth(
                widths.right,
                MIN_PANEL_WIDTH_PX,
                Math.min(MAX_PANEL_WIDTH_PX, Math.max(MIN_PANEL_WIDTH_PX, maximumCombinedWidth))
            );
        } else if (leftOpen && rightOpen) {
            widths.left = clampPanelWidth(widths.left, MIN_PANEL_WIDTH_PX, MAX_PANEL_WIDTH_PX);
            widths.right = clampPanelWidth(widths.right, MIN_PANEL_WIDTH_PX, MAX_PANEL_WIDTH_PX);
            const overflow = widths.left + widths.right - maximumCombinedWidth;
            if (overflow > 0) {
                const leftSlack = Math.max(0, widths.left - MIN_PANEL_WIDTH_PX);
                const rightSlack = Math.max(0, widths.right - MIN_PANEL_WIDTH_PX);
                const totalSlack = leftSlack + rightSlack;
                if (totalSlack > 0) {
                    const leftReduction = Math.min(
                        leftSlack,
                        Math.round((overflow * leftSlack) / totalSlack)
                    );
                    const rightReduction = Math.min(rightSlack, overflow - leftReduction);
                    const remainingOverflow = overflow - leftReduction - rightReduction;
                    const extraLeftReduction = Math.min(
                        leftSlack - leftReduction,
                        Math.max(0, remainingOverflow)
                    );
                    widths.left -= leftReduction + extraLeftReduction;
                    widths.right -= rightReduction;
                }
            }
        }

        applyWidthCss("left");
        applyWidthCss("right");
        syncAccessibility();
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

    const endSession = (restoreStartWidth, shouldCommit = false) => {
        detachSessionListeners();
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

    const beginDrag = (side, handleElement, event) => {
        if (!isPanelOpen(side)) {
            return;
        }
        if (Number.isFinite(event?.button) && event.button !== 0) {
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

        activeSession = {
            handleElement,
            pointerId,
            side,
            startPointerX: event.clientX,
            startWidth,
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

    const handleSeparatorKeyDown = (side, event) => {
        if (!isPanelOpen(side)) {
            return;
        }
        const previousWidth = widths[side];
        const step = event.shiftKey ? KEYBOARD_RESIZE_FAST_STEP_PX : KEYBOARD_RESIZE_STEP_PX;
        if (event.key === "ArrowLeft") {
            event.preventDefault();
            const delta = side === "left" ? -step : step;
            setPanelWidth(side, widths[side] + delta);
        } else if (event.key === "ArrowRight") {
            event.preventDefault();
            const delta = side === "left" ? step : -step;
            setPanelWidth(side, widths[side] + delta);
        } else if (event.key === "Home") {
            event.preventDefault();
            setPanelWidth(side, MIN_PANEL_WIDTH_PX);
        } else if (event.key === "End") {
            event.preventDefault();
            setPanelWidth(side, getMaximumWidthForSide(side));
        } else if (event.key === "Enter") {
            event.preventDefault();
            resetPanelWidth(side);
        }
        if (widths[side] !== previousWidth) {
            notifyWidthCommit(side);
        }
    };

    const bindHandle = (side, handleElement) => {
        if (!handleElement) {
            return;
        }
        addListener(handleElement, "pointerdown", (event) => {
            beginDrag(side, handleElement, event);
        });
        addListener(handleElement, "dblclick", () => {
            if (!isPanelOpen(side)) {
                return;
            }
            const previousWidth = widths[side];
            resetPanelWidth(side);
            if (widths[side] !== previousWidth) {
                notifyWidthCommit(side);
            }
        });
        addListener(handleElement, "keydown", (event) => {
            handleSeparatorKeyDown(side, event);
        });
    };

    bindHandle("left", elements.leftPanelResizeHandle);
    bindHandle("right", elements.rightPanelResizeHandle);
    addListener(globalObject, "resize", () => {
        clampToContainer();
    });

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
        getPanelWidth(side) {
            return side === "left" ? widths.left : widths.right;
        },
        resetPanelWidths,
        setPanelWidth,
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
 * Measures a positive finite pixel width from `element.getBoundingClientRect()`, falling back to `fallbackWidth`.
 * @param {HTMLElement | null | undefined} element Target DOM element.
 * @param {number} fallbackWidth Fallback pixel width when layout bounds are unavailable.
 * @returns {number}
 */
function measureElementWidth(element, fallbackWidth) {
    if (element !== null && element !== undefined && typeof element.getBoundingClientRect === "function") {
        const bounds = element.getBoundingClientRect();
        if (Number.isFinite(bounds?.width) && bounds.width > 0) {
            return bounds.width;
        }
    }
    return fallbackWidth;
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
        // Ignore if the host already released pointer capture.
    }
}

/**
 * Updates a CSS custom property on `element.style` safely across real browsers and test mocks.
 * @param {HTMLElement | null | undefined} element Target element carrying CSS variables.
 * @param {string} propertyName CSS custom property name (for example `--left-panel-width`).
 * @param {string} value CSS length value.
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
