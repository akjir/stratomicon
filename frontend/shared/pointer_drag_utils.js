// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Shared pointer-drag utilities unifying capture-phase `pointerup`/`pointercancel` teardown
 * (preventing bubble-phase `stopPropagation()` deadlocks), bounded post-drag click suppression,
 * pointer capture helpers, and Top Bar workspace-pill hit-testing across Shell and Tiling drags.
 */

const DEFAULT_CLICK_SUPPRESSION_MS = 240;

/**
 * Attaches capture-phase pointer drag lifecycle listeners (`pointermove`, `pointerup`,
 * `pointercancel`, `keydown`, optional `keyup`) and window `blur` teardown, returning one
 * idempotent detacher.
 * @param {{
 *   blurTarget?: { addEventListener?: Function, removeEventListener?: Function } | null,
 *   keyTarget?: { addEventListener?: Function, removeEventListener?: Function } | null,
 *   pointerTarget?: { addEventListener?: Function, removeEventListener?: Function } | null,
 *   secondaryPointerEndTarget?: { addEventListener?: Function, removeEventListener?: Function } | null,
 * }} targets Event listener target hosts.
 * @param {{
 *   onBlur?: EventListener | null,
 *   onKeyDown?: EventListener | null,
 *   onKeyUp?: EventListener | null,
 *   onPointerCancel?: EventListener | null,
 *   onPointerMove?: EventListener | null,
 *   onPointerUp?: EventListener | null,
 * }} handlers Drag lifecycle callbacks.
 * @returns {() => void}
 */
export function attachCapturePointerDragListeners(targets, handlers) {
    const pointerTarget = targets?.pointerTarget ?? null;
    const rawSecondary = targets?.secondaryPointerEndTarget ?? null;
    const secondaryPointerEndTarget =
        rawSecondary !== null && rawSecondary !== pointerTarget ? rawSecondary : null;
    const keyTarget = targets?.keyTarget ?? pointerTarget;
    const blurTarget = targets?.blurTarget ?? null;
    const { onBlur, onKeyDown, onKeyUp, onPointerCancel, onPointerMove, onPointerUp } = handlers;

    if (pointerTarget && typeof pointerTarget.addEventListener === "function") {
        if (typeof onPointerMove === "function") {
            pointerTarget.addEventListener("pointermove", onPointerMove, {
                capture: true,
                passive: true,
            });
        }
        if (typeof onPointerUp === "function") {
            pointerTarget.addEventListener("pointerup", onPointerUp, true);
        }
        if (typeof onPointerCancel === "function") {
            pointerTarget.addEventListener("pointercancel", onPointerCancel, true);
        }
    }
    if (
        secondaryPointerEndTarget &&
        typeof secondaryPointerEndTarget.addEventListener === "function"
    ) {
        if (typeof onPointerUp === "function") {
            secondaryPointerEndTarget.addEventListener("pointerup", onPointerUp, true);
        }
        if (typeof onPointerCancel === "function") {
            secondaryPointerEndTarget.addEventListener("pointercancel", onPointerCancel, true);
        }
    }
    if (keyTarget && typeof keyTarget.addEventListener === "function") {
        if (typeof onKeyDown === "function") {
            keyTarget.addEventListener("keydown", onKeyDown, true);
        }
        if (typeof onKeyUp === "function") {
            keyTarget.addEventListener("keyup", onKeyUp, true);
        }
    }
    if (blurTarget && typeof blurTarget.addEventListener === "function" && typeof onBlur === "function") {
        blurTarget.addEventListener("blur", onBlur);
    }

    let detached = false;
    return () => {
        if (detached) {
            return;
        }
        detached = true;
        if (pointerTarget && typeof pointerTarget.removeEventListener === "function") {
            if (typeof onPointerMove === "function") {
                pointerTarget.removeEventListener("pointermove", onPointerMove, true);
            }
            if (typeof onPointerUp === "function") {
                pointerTarget.removeEventListener("pointerup", onPointerUp, true);
            }
            if (typeof onPointerCancel === "function") {
                pointerTarget.removeEventListener("pointercancel", onPointerCancel, true);
            }
        }
        if (
            secondaryPointerEndTarget &&
            typeof secondaryPointerEndTarget.removeEventListener === "function"
        ) {
            if (typeof onPointerUp === "function") {
                secondaryPointerEndTarget.removeEventListener("pointerup", onPointerUp, true);
            }
            if (typeof onPointerCancel === "function") {
                secondaryPointerEndTarget.removeEventListener("pointercancel", onPointerCancel, true);
            }
        }
        if (keyTarget && typeof keyTarget.removeEventListener === "function") {
            if (typeof onKeyDown === "function") {
                keyTarget.removeEventListener("keydown", onKeyDown, true);
            }
            if (typeof onKeyUp === "function") {
                keyTarget.removeEventListener("keyup", onKeyUp, true);
            }
        }
        if (
            blurTarget &&
            typeof blurTarget.removeEventListener === "function" &&
            typeof onBlur === "function"
        ) {
            blurTarget.removeEventListener("blur", onBlur);
        }
    };
}

/**
 * Collects Top Bar workspace drop-target pills with their current bounding rects.
 * @param {Document} documentObject DOM document instance.
 * @param {{ requirePositiveRect?: boolean }} [options] Optional rect validation mode.
 * @returns {Array<{ element: HTMLElement, rect: DOMRect, workspaceId: number }>}
 */
export function collectWorkspacePillTargets(documentObject, options = {}) {
    const pills = documentObject.querySelectorAll?.("[data-workspace-drop-target]");
    if (!pills) {
        return [];
    }
    const requirePositiveRect = Boolean(options?.requirePositiveRect);
    /** @type {Array<{ element: HTMLElement, rect: DOMRect, workspaceId: number }>} */
    const targets = [];
    for (const pill of pills) {
        const element = /** @type {HTMLElement} */ (pill);
        const workspaceId = Number.parseInt(element.dataset?.workspaceDropTarget ?? "", 10);
        if (!Number.isSafeInteger(workspaceId)) {
            continue;
        }
        const rect = requirePositiveRect
            ? readValidElementRect(element)
            : typeof element.getBoundingClientRect === "function"
              ? element.getBoundingClientRect()
              : null;
        if (rect !== null) {
            targets.push({ element, rect, workspaceId });
        }
    }
    return targets;
}

/**
 * Creates a bounded capture-phase click suppressor preventing trailing click activation right
 * after a completed pointer drag gesture.
 * @param {Document} documentObject DOM document instance.
 * @param {number} [suppressionMs] Suppression window in milliseconds.
 * @returns {{ arm: () => void, clear: () => void }}
 */
export function createClickSuppressor(documentObject, suppressionMs = DEFAULT_CLICK_SUPPRESSION_MS) {
    const windowMs =
        typeof suppressionMs === "number" && Number.isFinite(suppressionMs) && suppressionMs > 0
            ? suppressionMs
            : DEFAULT_CLICK_SUPPRESSION_MS;
    let suppressUntilMs = 0;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let suppressTimer = null;

    const clear = () => {
        if (suppressTimer !== null) {
            clearTimeout(suppressTimer);
            suppressTimer = null;
        }
        suppressUntilMs = 0;
        documentObject.removeEventListener("click", handleSuppressedClick, true);
    };

    const handleSuppressedClick = (event) => {
        const shouldSuppress = Date.now() <= suppressUntilMs;
        clear();
        if (shouldSuppress) {
            event.preventDefault();
            event.stopPropagation();
        }
    };

    const arm = () => {
        clear();
        suppressUntilMs = Date.now() + windowMs;
        documentObject.addEventListener("click", handleSuppressedClick, true);
        suppressTimer = setTimeout(() => {
            suppressTimer = null;
            clear();
        }, windowMs);
        /** @type {{ unref?: () => void } | null} */ (
            /** @type {unknown} */ (suppressTimer)
        )?.unref?.();
    };

    return { arm, clear };
}

/**
 * Hit-tests a pointer coordinate against pre-measured Top Bar workspace pill targets.
 * @param {ReadonlyArray<{ element: HTMLElement, rect: DOMRect, workspaceId: number }>} targets Cached pill targets.
 * @param {number} clientX Pointer viewport X coordinate.
 * @param {number} clientY Pointer viewport Y coordinate.
 * @returns {{ element: HTMLElement, rect: DOMRect, workspaceId: number } | null}
 */
export function findWorkspacePillAtPoint(targets, clientX, clientY) {
    for (const target of targets) {
        const { rect } = target;
        if (
            clientX >= rect.left &&
            clientX <= rect.right &&
            clientY >= rect.top &&
            clientY <= rect.bottom
        ) {
            return target;
        }
    }
    return null;
}

/**
 * Reads an element's `DOMRect`, returning `null` when detached, non-finite, or empty.
 * @param {Element | null | undefined} element Candidate DOM element.
 * @returns {DOMRect | null}
 */
export function readValidElementRect(element) {
    if (!element || typeof element.getBoundingClientRect !== "function") {
        return null;
    }
    const rect = element.getBoundingClientRect();
    if (
        !rect ||
        !Number.isFinite(rect.left) ||
        !Number.isFinite(rect.top) ||
        !Number.isFinite(rect.right) ||
        !Number.isFinite(rect.bottom) ||
        rect.right <= rect.left ||
        rect.bottom <= rect.top
    ) {
        return null;
    }
    return rect;
}

/**
 * Releases pointer capture on `element` defensively without throwing when already released.
 * @param {any} element Capturing DOM element.
 * @param {number | null | undefined} pointerId Active pointer identifier.
 */
export function releaseCapturedPointer(element, pointerId) {
    if (
        !element ||
        typeof element.releasePointerCapture !== "function" ||
        typeof pointerId !== "number" ||
        !Number.isFinite(pointerId)
    ) {
        return;
    }
    try {
        element.releasePointerCapture(pointerId);
    } catch {
        // Ignore release errors when pointer capture already ended.
    }
}

/**
 * Resolves the best pointer-capture target element from a `PointerEvent`.
 * @param {any} event Incoming pointer event.
 * @returns {any}
 */
export function resolvePointerCaptureElement(event) {
    const current = event?.currentTarget;
    if (current && typeof current.setPointerCapture === "function") {
        return current;
    }
    const target = event?.target;
    if (target && typeof target.setPointerCapture === "function") {
        return target;
    }
    return null;
}

/**
 * Attempts `setPointerCapture(pointerId)` on `element`, returning `element` on success or `null`.
 * @param {any} element Candidate capture target element.
 * @param {number | null | undefined} pointerId Active pointer identifier.
 * @returns {any}
 */
export function tryCapturePointer(element, pointerId) {
    if (
        !element ||
        typeof element.setPointerCapture !== "function" ||
        typeof pointerId !== "number" ||
        !Number.isFinite(pointerId)
    ) {
        return null;
    }
    try {
        element.setPointerCapture(pointerId);
        return element;
    } catch {
        return null;
    }
}
