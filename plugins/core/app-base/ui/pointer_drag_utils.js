// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Shared pointer-capture and edge auto-scroll helpers for `app-base` pointer drag controllers.
 */

/**
 * Scrolls `scrollContainer` when the pointer drags within `edgePx` of its top or bottom viewport edge.
 * @param {HTMLElement | null} scrollContainer Scrollable ancestor container.
 * @param {number} pointerY Active pointer viewport Y coordinate.
 * @param {number} edgePx Edge trigger zone thickness in pixels.
 * @param {number} stepPx Vertical scroll step per pointermove event in pixels.
 */
export function applyEdgeAutoScroll(scrollContainer, pointerY, edgePx, stepPx) {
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
    if (pointerY < bounds.top + edgePx) {
        scrollContainer.scrollTop = Math.max(0, scrollContainer.scrollTop - stepPx);
    } else if (pointerY > bounds.bottom - edgePx) {
        const maxScrollTop =
            Number.isFinite(scrollContainer.scrollHeight) &&
            Number.isFinite(scrollContainer.clientHeight)
                ? Math.max(0, scrollContainer.scrollHeight - scrollContainer.clientHeight)
                : Number.POSITIVE_INFINITY;
        scrollContainer.scrollTop = Math.min(maxScrollTop, scrollContainer.scrollTop + stepPx);
    }
}

/**
 * Captures the active pointer on `targetElement` when supported by the runtime.
 * @param {HTMLElement | null} targetElement Element receiving `pointerdown`.
 * @param {number | null} pointerId Active pointer identifier.
 * @returns {boolean}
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
 * Releases a previously captured pointer safely on drag completion or cancellation.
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
        // Ignore if pointer capture was already released by the browser.
    }
}
