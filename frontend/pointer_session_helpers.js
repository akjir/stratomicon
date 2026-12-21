// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Shared pointer-capture, passive session listener, bounding-rect, and CSS custom-property
 * utilities shared across App Shell resize and tab drag controllers.
 */

/**
 * @typedef {{
 *   bottom: number,
 *   left: number,
 *   right: number,
 *   top: number,
 * }} PointerRectMetric
 */

/**
 * Attaches document and window listeners for an active pointer drag/resize session with passive
 * `pointermove` tracking and returns an idempotent detach callback.
 * @param {Document} documentObject Target DOM document.
 * @param {StratomiconGlobalObject | null | undefined} globalObject Window or global scope.
 * @param {{
 *   onBlur: () => void,
 *   onKeyDown: (event: KeyboardEvent) => void,
 *   onPointerCancel: (event: PointerEvent) => void,
 *   onPointerMove: (event: PointerEvent) => void,
 *   onPointerUp: (event: PointerEvent) => void,
 * }} handlers Pointer session event handlers.
 * @returns {() => void}
 */
export function attachPointerSessionListeners(documentObject, globalObject, handlers) {
    let detached = false;
    documentObject.addEventListener("pointermove", handlers.onPointerMove, { passive: true });
    documentObject.addEventListener("pointerup", handlers.onPointerUp);
    documentObject.addEventListener("pointercancel", handlers.onPointerCancel);
    documentObject.addEventListener("keydown", handlers.onKeyDown, true);
    if (typeof globalObject?.addEventListener === "function") {
        globalObject.addEventListener("blur", handlers.onBlur);
    }
    return () => {
        if (detached) {
            return;
        }
        detached = true;
        documentObject.removeEventListener("pointermove", handlers.onPointerMove);
        documentObject.removeEventListener("pointerup", handlers.onPointerUp);
        documentObject.removeEventListener("pointercancel", handlers.onPointerCancel);
        documentObject.removeEventListener("keydown", handlers.onKeyDown, true);
        if (typeof globalObject?.removeEventListener === "function") {
            globalObject.removeEventListener("blur", handlers.onBlur);
        }
    };
}

/**
 * Captures an active pointer on `targetElement` when pointer capture is supported.
 * @param {HTMLElement | null} targetElement Element receiving `pointerdown`.
 * @param {number | null} pointerId Active pointer identifier.
 * @returns {boolean} True when pointer capture succeeded.
 */
export function capturePointerSafely(targetElement, pointerId) {
    if (
        targetElement === null ||
        pointerId === null ||
        typeof targetElement.setPointerCapture !== "function"
    ) {
        return false;
    }
    try {
        targetElement.setPointerCapture(pointerId);
        return true;
    } catch {
        // Synthetic or detached elements may reject pointer capture; document listeners remain active.
        return false;
    }
}

/**
 * Returns true when an incoming pointer event belongs to a different active pointer ID.
 * @param {{ pointerId: number | null }} session Active drag or resize session.
 * @param {PointerEvent | null | undefined} event Incoming pointer event.
 * @returns {boolean}
 */
export function isUnrelatedPointer(session, event) {
    return (
        session.pointerId !== null &&
        Number.isFinite(event?.pointerId) &&
        event.pointerId !== session.pointerId
    );
}

/**
 * Measures a positive finite pixel width from `element.getBoundingClientRect()`, falling back to `fallbackWidth`.
 * @param {Element | null | undefined} element Target DOM element.
 * @param {number} [fallbackWidth] Fallback pixel width when layout bounds are unavailable.
 * @returns {number}
 */
export function measureElementWidth(element, fallbackWidth = 0) {
    if (
        element !== null &&
        element !== undefined &&
        typeof element.getBoundingClientRect === "function"
    ) {
        const bounds = element.getBoundingClientRect();
        if (Number.isFinite(bounds?.width) && bounds.width > 0) {
            return bounds.width;
        }
    }
    return fallbackWidth;
}

/**
 * Reads a finite bounding rectangle from `element`, or returns `null` when unavailable.
 * @param {Element | null | undefined} element Candidate DOM element.
 * @returns {PointerRectMetric | null}
 */
export function readBoundingRect(element) {
    if (
        element === null ||
        element === undefined ||
        typeof element.getBoundingClientRect !== "function"
    ) {
        return null;
    }
    const rect = element.getBoundingClientRect();
    if (
        rect === null ||
        rect === undefined ||
        !Number.isFinite(rect.left) ||
        !Number.isFinite(rect.right) ||
        !Number.isFinite(rect.top) ||
        !Number.isFinite(rect.bottom)
    ) {
        return null;
    }
    return {
        bottom: rect.bottom,
        left: rect.left,
        right: rect.right,
        top: rect.top,
    };
}

/**
 * Releases a previously captured pointer safely when a drag or resize finishes or cancels.
 * @param {HTMLElement | null} targetElement Element holding pointer capture.
 * @param {number | null} pointerId Active pointer identifier.
 */
export function releasePointerCaptureSafely(targetElement, pointerId) {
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
 * @param {string} propertyName CSS custom property name.
 * @param {string} value CSS value string.
 */
export function setCssCustomProperty(element, propertyName, value) {
    if (!element?.style) {
        return;
    }
    if (typeof element.style.setProperty === "function") {
        element.style.setProperty(propertyName, value);
    } else {
        element.style[propertyName] = value;
    }
}
