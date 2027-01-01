// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Shared visual media stage math, full-space Fit/Width/Cover/Zoom layout, cursor-anchored wheel
 * and touch-pinch zoom, and drag-to-pan controller used by `app-media`'s image and video viewers.
 */

import { DEFAULT_ZOOM_PERCENT, normalizeZoomPercent } from "./media_model.js";

/**
 * Measures the usable pixel area inside `stage`, subtracting any active CSS padding when readable.
 * @param {HTMLElement} stage Scrollable media stage container.
 * @param {StratomiconGlobalObject} [globalObject] Window/global scope for `getComputedStyle`.
 * @returns {{ height: number, width: number }}
 */
export function computeStageAvailableBox(stage, globalObject = globalThis) {
    const clientWidth = Number(stage?.clientWidth ?? 0);
    const clientHeight = Number(stage?.clientHeight ?? 0);
    if (clientWidth <= 0 && clientHeight <= 0) {
        return { height: 0, width: 0 };
    }
    let horizontalPadding = 0;
    let verticalPadding = 0;
    if (typeof globalObject?.getComputedStyle === "function" && stage) {
        try {
            const style = globalObject.getComputedStyle(stage);
            const padLeft = Number.parseFloat(style?.paddingLeft ?? "0");
            const padRight = Number.parseFloat(style?.paddingRight ?? "0");
            const padTop = Number.parseFloat(style?.paddingTop ?? "0");
            const padBottom = Number.parseFloat(style?.paddingBottom ?? "0");
            if (Number.isFinite(padLeft) && Number.isFinite(padRight)) {
                horizontalPadding = Math.max(0, padLeft + padRight);
            }
            if (Number.isFinite(padTop) && Number.isFinite(padBottom)) {
                verticalPadding = Math.max(0, padTop + padBottom);
            }
        } catch {
            horizontalPadding = 0;
            verticalPadding = 0;
        }
    }
    return {
        height: Math.max(0, clientHeight - verticalPadding),
        width: Math.max(0, clientWidth - horizontalPadding),
    };
}

/**
 * Computes the effective display scale percentage for `fit`, `contain`, `cover`, `width`,
 * `actual`, or `custom` modes.
 *
 * Unlike legacy clamped fit calculations, `fit` and `contain` scale both DOWN for large media
 * and UP for smaller media so the visual always fills the full available stage space along its
 * limiting axis across all 4 orientations (`0`, `90`, `180`, `270`).
 * @param {{
 *   fitMode: "actual" | "contain" | "cover" | "custom" | "fit" | "width",
 *   naturalHeight: number,
 *   naturalWidth: number,
 *   rotationDegrees: number,
 *   zoomPercent: number,
 * }} state Visual media presentation state.
 * @param {HTMLElement} stage Scrollable stage element.
 * @param {StratomiconGlobalObject} [globalObject] Window/global scope.
 * @returns {number}
 */
export function computeVisualEffectiveScalePercent(state, stage, globalObject = globalThis) {
    if (state.fitMode === "actual" || state.fitMode === "custom") {
        return normalizeZoomPercent(state.zoomPercent);
    }
    if (state.naturalWidth <= 0 || state.naturalHeight <= 0) {
        return DEFAULT_ZOOM_PERCENT;
    }
    const swapped = state.rotationDegrees === 90 || state.rotationDegrees === 270;
    const visualWidth = swapped ? state.naturalHeight : state.naturalWidth;
    const visualHeight = swapped ? state.naturalWidth : state.naturalHeight;
    const box = computeStageAvailableBox(stage, globalObject);
    if (box.width <= 0) {
        return DEFAULT_ZOOM_PERCENT;
    }
    if (state.fitMode === "width") {
        return normalizeZoomPercent((box.width / visualWidth) * 100);
    }
    if (box.height <= 0) {
        return normalizeZoomPercent((box.width / visualWidth) * 100);
    }
    const ratio =
        state.fitMode === "cover"
            ? Math.max(box.width / visualWidth, box.height / visualHeight)
            : Math.min(box.width / visualWidth, box.height / visualHeight);
    if (!Number.isFinite(ratio) || ratio <= 0) {
        return DEFAULT_ZOOM_PERCENT;
    }
    return Math.max(1, Math.round(ratio * 100));
}

/**
 * Computes exact unrotated media element pixel dimensions and post-rotation wrapper box dimensions
 * that fill the full available stage space for `fit`, `contain`, `cover`, or `width` modes without
 * rounding-induced 1px scrollbar overflow.
 * @param {{
 *   fitMode: "actual" | "contain" | "cover" | "custom" | "fit" | "width",
 *   naturalHeight: number,
 *   naturalWidth: number,
 *   rotationDegrees: number,
 *   zoomPercent: number,
 * }} state Visual media presentation state.
 * @param {HTMLElement} stage Scrollable stage element.
 * @param {StratomiconGlobalObject} [globalObject] Window/global scope.
 * @returns {{ canvasHeight: number, canvasWidth: number, mediaHeight: number, mediaWidth: number } | null}
 */
export function computeVisualFitBox(state, stage, globalObject = globalThis) {
    if (state.naturalWidth <= 0 || state.naturalHeight <= 0) {
        return null;
    }
    if (state.fitMode === "actual" || state.fitMode === "custom") {
        return computeVisualDisplayBox(state, normalizeZoomPercent(state.zoomPercent));
    }
    const swapped = state.rotationDegrees === 90 || state.rotationDegrees === 270;
    const visualWidth = swapped ? state.naturalHeight : state.naturalWidth;
    const visualHeight = swapped ? state.naturalWidth : state.naturalHeight;
    const box = computeStageAvailableBox(stage, globalObject);
    if (box.width <= 0) {
        return null;
    }
    let ratio = 1;
    if (state.fitMode === "width" || box.height <= 0) {
        ratio = box.width / visualWidth;
    } else if (state.fitMode === "cover") {
        ratio = Math.max(box.width / visualWidth, box.height / visualHeight);
    } else {
        ratio = Math.min(box.width / visualWidth, box.height / visualHeight);
    }
    if (!Number.isFinite(ratio) || ratio <= 0) {
        return null;
    }
    const mediaWidth =
        state.fitMode === "cover"
            ? Math.max(1, Math.round(state.naturalWidth * ratio))
            : Math.max(1, Math.floor(state.naturalWidth * ratio + 1e-6));
    const mediaHeight =
        state.fitMode === "cover"
            ? Math.max(1, Math.round(state.naturalHeight * ratio))
            : Math.max(1, Math.floor(state.naturalHeight * ratio + 1e-6));
    return {
        canvasHeight: swapped ? mediaWidth : mediaHeight,
        canvasWidth: swapped ? mediaHeight : mediaWidth,
        mediaHeight,
        mediaWidth,
    };
}

/**
 * Computes exact unrotated media element pixel dimensions and post-rotation wrapper box dimensions.
 * @param {{
 *   naturalHeight: number,
 *   naturalWidth: number,
 *   rotationDegrees: number,
 * }} state Visual media metrics.
 * @param {number} scalePercent Effective display percentage.
 * @returns {{ canvasHeight: number, canvasWidth: number, mediaHeight: number, mediaWidth: number } | null}
 */
export function computeVisualDisplayBox(state, scalePercent) {
    if (state.naturalWidth <= 0 || state.naturalHeight <= 0) {
        return null;
    }
    const swapped = state.rotationDegrees === 90 || state.rotationDegrees === 270;
    const mediaWidth = Math.max(1, Math.round((state.naturalWidth * scalePercent) / 100));
    const mediaHeight = Math.max(1, Math.round((state.naturalHeight * scalePercent) / 100));
    return {
        canvasHeight: swapped ? mediaWidth : mediaHeight,
        canvasWidth: swapped ? mediaHeight : mediaWidth,
        mediaHeight,
        mediaWidth,
    };
}

/**
 * Computes cursor-anchored scroll offsets before and after applying a manual zoom transition.
 * @param {{
 *   anchorPoint?: { offsetX: number, offsetY: number } | null,
 *   applyNextZoom: (clampedPercent: number) => void,
 *   computeBoxForScale: (scalePercent: number) => { canvasHeight: number, canvasWidth: number } | null,
 *   computeCurrentScale: () => number,
 *   nextPercent: number,
 *   stage: HTMLElement,
 * }} config Zoom transition context.
 * @returns {number} Applied clamped zoom percentage.
 */
export function applyCursorAnchoredZoom(config) {
    const clamped = normalizeZoomPercent(config.nextPercent);
    const stage = config.stage;
    const anchorPoint = config.anchorPoint ?? null;
    const previousScale = config.computeCurrentScale();
    const previousBox = config.computeBoxForScale(previousScale);
    const previousContentWidth = previousBox ? previousBox.canvasWidth : stage.scrollWidth || 1;
    const previousContentHeight = previousBox ? previousBox.canvasHeight : stage.scrollHeight || 1;
    const ratioX =
        anchorPoint !== null && previousContentWidth > 0
            ? (stage.scrollLeft + anchorPoint.offsetX) / previousContentWidth
            : null;
    const ratioY =
        anchorPoint !== null && previousContentHeight > 0
            ? (stage.scrollTop + anchorPoint.offsetY) / previousContentHeight
            : null;

    config.applyNextZoom(clamped);

    if (ratioX !== null && ratioY !== null && anchorPoint !== null) {
        const nextBox = config.computeBoxForScale(clamped);
        const nextContentWidth = nextBox ? nextBox.canvasWidth : stage.scrollWidth || 1;
        const nextContentHeight = nextBox ? nextBox.canvasHeight : stage.scrollHeight || 1;
        stage.scrollLeft = Math.max(0, Math.round(ratioX * nextContentWidth - anchorPoint.offsetX));
        stage.scrollTop = Math.max(0, Math.round(ratioY * nextContentHeight - anchorPoint.offsetY));
    }
    return clamped;
}

/**
 * Returns `true` when `stage` currently overflows horizontally or vertically and can be panned.
 * @param {HTMLElement} stage Scrollable stage container.
 * @returns {boolean}
 */
export function isStageOverflowing(stage) {
    const scrollW = Number(stage?.scrollWidth ?? 0);
    const clientW = Number(stage?.clientWidth ?? 0);
    const scrollH = Number(stage?.scrollHeight ?? 0);
    const clientH = Number(stage?.clientHeight ?? 0);
    return scrollW > clientW + 1 || scrollH > clientH + 1;
}

/**
 * Returns `true` when a pointerdown hit an active scrollbar track on `stage`.
 * @param {HTMLElement} stage Scrollable stage container.
 * @param {PointerEvent} event Pointer event.
 * @returns {boolean}
 */
export function isPointerOnStageScrollbar(stage, event) {
    const rect =
        typeof stage.getBoundingClientRect === "function" ? stage.getBoundingClientRect() : null;
    if (!rect) {
        return false;
    }
    const localX = (event.clientX ?? 0) - rect.left;
    const localY = (event.clientY ?? 0) - rect.top;
    const hasVerticalScrollbar =
        stage.scrollHeight > stage.clientHeight && stage.offsetWidth > stage.clientWidth;
    const hasHorizontalScrollbar =
        stage.scrollWidth > stage.clientWidth && stage.offsetHeight > stage.clientHeight;
    return (
        (hasVerticalScrollbar && localX >= stage.clientWidth) ||
        (hasHorizontalScrollbar && localY >= stage.clientHeight)
    );
}

/**
 * Binds pointer drag-to-pan and optional two-finger touch pinch-to-zoom onto a visual media stage.
 * @param {{
 *   canPan: () => boolean,
 *   disposers: Array<() => void>,
 *   enablePinch?: boolean,
 *   getEffectiveScalePercent?: (() => number) | null,
 *   isBlocked?: (() => boolean) | null,
 *   onSetManualZoom?: ((nextPercent: number, anchorPoint: { offsetX: number, offsetY: number }) => void) | null,
 *   stage: HTMLElement,
 * }} config Pan/pinch bindings.
 * @returns {() => void} Releases any active pan or pinch session.
 */
export function bindStagePanAndPinch(config) {
    const { disposers, enablePinch = false, stage } = config;
    const on = (type, handler) => {
        stage.addEventListener(type, handler);
        disposers.push(() => stage.removeEventListener(type, handler));
    };

    /** @type {Map<number, { x: number, y: number }>} */
    const activeTouchPointers = new Map();
    /** @type {{ baseDistance: number, baseZoomPercent: number } | null} */
    let pinchSession = null;
    /** @type {{ pointerId: number | undefined, startScrollLeft: number, startScrollTop: number, startX: number, startY: number } | null} */
    let dragState = null;

    const releasePanState = () => {
        activeTouchPointers.clear();
        pinchSession = null;
        if (dragState === null) {
            return;
        }
        const activePointerId = dragState.pointerId;
        dragState = null;
        stage.removeAttribute("data-panning");
        if (
            typeof stage.releasePointerCapture === "function" &&
            activePointerId !== undefined
        ) {
            try {
                stage.releasePointerCapture(activePointerId);
            } catch {
                // Ignore already-released capture.
            }
        }
    };

    on("pointerdown", (event) => {
        if (config.isBlocked?.() === true) {
            return;
        }
        const pointerEvent = /** @type {PointerEvent} */ (event);
        if (
            enablePinch &&
            pointerEvent.pointerType === "touch" &&
            pointerEvent.pointerId !== undefined
        ) {
            activeTouchPointers.set(pointerEvent.pointerId, {
                x: pointerEvent.clientX ?? 0,
                y: pointerEvent.clientY ?? 0,
            });
            if (activeTouchPointers.size === 2 && typeof config.getEffectiveScalePercent === "function") {
                const points = [...activeTouchPointers.values()];
                const distance = Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y);
                if (distance > 1) {
                    pinchSession = {
                        baseDistance: distance,
                        baseZoomPercent: config.getEffectiveScalePercent(),
                    };
                    dragState = null;
                    stage.removeAttribute("data-panning");
                }
                return;
            }
        }
        if (dragState !== null || pointerEvent.button !== 0 || !config.canPan()) {
            return;
        }
        if (pointerEvent.target === stage && isPointerOnStageScrollbar(stage, pointerEvent)) {
            return;
        }
        dragState = {
            pointerId: pointerEvent.pointerId,
            startScrollLeft: stage.scrollLeft,
            startScrollTop: stage.scrollTop,
            startX: pointerEvent.clientX,
            startY: pointerEvent.clientY,
        };
        stage.setAttribute("data-panning", "true");
        if (
            typeof stage.setPointerCapture === "function" &&
            pointerEvent.pointerId !== undefined
        ) {
            try {
                stage.setPointerCapture(pointerEvent.pointerId);
            } catch {
                // Ignore synthetic test PointerEvents without active browser capture.
            }
        }
    });

    on("pointermove", (event) => {
        const pointerEvent = /** @type {PointerEvent} */ (event);
        if (
            enablePinch &&
            pointerEvent.pointerType === "touch" &&
            pointerEvent.pointerId !== undefined &&
            activeTouchPointers.has(pointerEvent.pointerId)
        ) {
            activeTouchPointers.set(pointerEvent.pointerId, {
                x: pointerEvent.clientX ?? 0,
                y: pointerEvent.clientY ?? 0,
            });
            if (
                pinchSession !== null &&
                activeTouchPointers.size === 2 &&
                typeof config.onSetManualZoom === "function"
            ) {
                const points = [...activeTouchPointers.values()];
                const distance = Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y);
                if (distance > 1 && pinchSession.baseDistance > 1) {
                    const rect =
                        typeof stage.getBoundingClientRect === "function"
                            ? stage.getBoundingClientRect()
                            : { left: 0, top: 0 };
                    const midpoint = {
                        offsetX: Math.max(0, (points[0].x + points[1].x) / 2 - rect.left),
                        offsetY: Math.max(0, (points[0].y + points[1].y) / 2 - rect.top),
                    };
                    config.onSetManualZoom(
                        pinchSession.baseZoomPercent * (distance / pinchSession.baseDistance),
                        midpoint
                    );
                }
                return;
            }
        }
        if (dragState === null) {
            return;
        }
        if (
            dragState.pointerId !== undefined &&
            pointerEvent.pointerId !== undefined &&
            pointerEvent.pointerId !== dragState.pointerId
        ) {
            return;
        }
        stage.scrollLeft = dragState.startScrollLeft - (pointerEvent.clientX - dragState.startX);
        stage.scrollTop = dragState.startScrollTop - (pointerEvent.clientY - dragState.startY);
    });

    const endPan = (event) => {
        const pointerEvent = /** @type {PointerEvent} */ (event);
        if (pointerEvent.pointerId !== undefined && activeTouchPointers.has(pointerEvent.pointerId)) {
            activeTouchPointers.delete(pointerEvent.pointerId);
            if (activeTouchPointers.size < 2) {
                pinchSession = null;
            }
        }
        if (dragState === null) {
            return;
        }
        if (
            dragState.pointerId !== undefined &&
            pointerEvent.pointerId !== undefined &&
            pointerEvent.pointerId !== dragState.pointerId
        ) {
            return;
        }
        const activePointerId = dragState.pointerId;
        dragState = null;
        stage.removeAttribute("data-panning");
        if (
            typeof stage.releasePointerCapture === "function" &&
            activePointerId !== undefined
        ) {
            try {
                stage.releasePointerCapture(activePointerId);
            } catch {
                // Ignore already-released capture.
            }
        }
    };

    on("pointerup", endPan);
    on("pointercancel", endPan);
    on("lostpointercapture", endPan);

    return releasePanState;
}

/**
 * Binds cursor-anchored wheel zoom onto `stage`.
 *
 * When `allowPlainWheel` is `true` (dedicated desktop image viewer window), plain mouse wheel
 * zooms directly around the cursor in addition to `Ctrl/Meta+Wheel`.
 * @param {{
 *   allowPlainWheel: boolean,
 *   disposers: Array<() => void>,
 *   onStepZoom: (direction: -1 | 1, anchorPoint: { offsetX: number, offsetY: number }) => void,
 *   stage: HTMLElement,
 * }} config Wheel zoom bindings.
 */
export function bindStageWheelZoom(config) {
    const handler = (event) => {
        const wheelEvent = /** @type {WheelEvent} */ (event);
        if (wheelEvent.deltaY === 0) {
            return;
        }
        const hasZoomModifier = Boolean(wheelEvent.ctrlKey || wheelEvent.metaKey);
        if (!hasZoomModifier && (!config.allowPlainWheel || wheelEvent.shiftKey || wheelEvent.altKey)) {
            return;
        }
        wheelEvent.preventDefault();
        const rect =
            typeof config.stage.getBoundingClientRect === "function"
                ? config.stage.getBoundingClientRect()
                : { left: 0, top: 0 };
        const anchorPoint = {
            offsetX: Math.max(0, (wheelEvent.clientX ?? 0) - rect.left),
            offsetY: Math.max(0, (wheelEvent.clientY ?? 0) - rect.top),
        };
        config.onStepZoom(wheelEvent.deltaY < 0 ? 1 : -1, anchorPoint);
    };
    config.stage.addEventListener("wheel", handler, { passive: false });
    config.disposers.push(() => config.stage.removeEventListener("wheel", handler));
}
