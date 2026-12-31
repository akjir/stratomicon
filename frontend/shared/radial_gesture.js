// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure interaction and Kando-style Marking Mode gesture state machine supporting point-and-click,
 * single-stroke drag-release, zig-zag angular submenu commits, dwell submenu commits, and keyboard
 * navigation without DOM dependencies.
 */

import {
    DEFAULT_RADIAL_DEADZONE_PX,
    DEFAULT_RADIAL_RADIUS_PX,
    computeRadialRingLayout,
    computeSubmenuCenter,
    normalizeRadialMenuItems,
    resolveRadialHit,
} from "./radial_layout.js";

const DEFAULT_CLICK_RELEASE_MS = 260;
const DEFAULT_DWELL_COMMIT_MS = 180;
const DEFAULT_SUBMENU_COMMIT_DISTANCE_PX = 112;
const DEFAULT_TURN_ANGLE_DEG = 55;
const MAX_STROKE_POINTS = 64;
const MIN_STROKE_POINT_STEP_PX = 8;
const MIN_TURN_VECTOR_PX = 18;
const RADIANS_TO_DEGREES = 180 / Math.PI;

/**
 * Creates a pure radial pie menu gesture and ring-stack state machine.
 * @param {{
 *   clickReleaseThresholdMs?: number,
 *   deadzonePx?: number,
 *   dwellCommitMs?: number,
 *   markingMode?: boolean,
 *   radiusPx?: number,
 *   submenuCommitDistancePx?: number,
 *   turnAngleThresholdDeg?: number,
 * }} [options] Gesture parameters.
 */
export function createRadialGestureState(options = {}) {
    const clickReleaseThresholdMs =
        typeof options?.clickReleaseThresholdMs === "number" && options.clickReleaseThresholdMs > 0
            ? options.clickReleaseThresholdMs
            : DEFAULT_CLICK_RELEASE_MS;
    const deadzonePx =
        typeof options?.deadzonePx === "number" && options.deadzonePx > 0
            ? options.deadzonePx
            : DEFAULT_RADIAL_DEADZONE_PX;
    const dwellCommitMs =
        typeof options?.dwellCommitMs === "number" && options.dwellCommitMs > 0
            ? options.dwellCommitMs
            : DEFAULT_DWELL_COMMIT_MS;
    const radiusPx =
        typeof options?.radiusPx === "number" && options.radiusPx > 40
            ? options.radiusPx
            : DEFAULT_RADIAL_RADIUS_PX;
    const submenuCommitDistancePx =
        typeof options?.submenuCommitDistancePx === "number" && options.submenuCommitDistancePx > 40
            ? options.submenuCommitDistancePx
            : DEFAULT_SUBMENU_COMMIT_DISTANCE_PX;
    const turnAngleThresholdDeg =
        typeof options?.turnAngleThresholdDeg === "number" && options.turnAngleThresholdDeg > 15
            ? options.turnAngleThresholdDeg
            : DEFAULT_TURN_ANGLE_DEG;
    let markingEnabled = options?.markingMode !== false;

    /** @type {"idle" | "marking" | "open_click"} */
    let mode = "idle";
    let openedAtMs = 0;
    let lastMoveAtMs = 0;
    let lastPointerX = 0;
    let lastPointerY = 0;
    /** @type {Array<{ layout: Readonly<RadialRingLayout>, parentLabel: string | null }>} */
    let rings = [];
    /** @type {Readonly<RadialHitResult> | null} */
    let activeHit = null;
    /** @type {Array<{ x: number, y: number }>} */
    let trailPoints = [];
    /** @type {{ peakDistance: number, peakX: number, peakY: number, slot: Readonly<RadialRingSlot> | null }} */
    let submenuTrack = { peakDistance: 0, peakX: 0, peakY: 0, slot: null };

    const resetSubmenuTrack = () => {
        submenuTrack = { peakDistance: 0, peakX: 0, peakY: 0, slot: null };
    };

    const getTopRing = () => (rings.length > 0 ? rings[rings.length - 1] : null);

    const getPendingDwellDelayMs = (nowMs = Date.now()) => {
        if (
            mode !== "marking" ||
            rings.length === 0 ||
            activeHit?.kind !== "item" ||
            activeHit.slot === null ||
            activeHit.slot.item.disabled ||
            activeHit.slot.item.children === null ||
            activeHit.slot.item.children.length === 0 ||
            activeHit.distance < submenuCommitDistancePx
        ) {
            return null;
        }
        const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now();
        return Math.max(0, dwellCommitMs - Math.max(0, safeNow - lastMoveAtMs));
    };

    const getSnapshot = () =>
        Object.freeze({
            activeHit,
            isOpen: mode !== "idle" && rings.length > 0,
            mode,
            rings: Object.freeze(rings.map((entry) => Object.freeze({ ...entry }))),
            trailPoints: Object.freeze(trailPoints.map((pt) => Object.freeze({ ...pt }))),
        });

    const close = () => {
        mode = "idle";
        rings = [];
        activeHit = null;
        trailPoints = [];
        resetSubmenuTrack();
        return getSnapshot();
    };

    const pushSubmenuRing = (slot, anchorX, anchorY, viewportWidth, viewportHeight) => {
        const parentRing = getTopRing();
        if (!parentRing || !slot.item.children || slot.item.children.length === 0) {
            return false;
        }
        const childOrigin = computeSubmenuCenter(
            parentRing.layout,
            slot,
            anchorX,
            anchorY,
            viewportWidth,
            viewportHeight
        );
        const childLayout = computeRadialRingLayout(slot.item.children, {
            backAngleDeg: childOrigin.backAngleDeg,
            centerX: childOrigin.centerX,
            centerY: childOrigin.centerY,
            radiusPx,
            viewportHeight,
            viewportWidth,
        });
        rings.push({ layout: childLayout, parentLabel: slot.item.shortLabel || slot.item.label });
        trailPoints = [{ x: childLayout.centerX, y: childLayout.centerY }];
        resetSubmenuTrack();
        activeHit = resolveRadialHit(childLayout, anchorX, anchorY, { deadzonePx });
        return true;
    };

    const popSubmenuRing = () => {
        if (rings.length <= 1) {
            close();
            return "close";
        }
        rings.pop();
        const topRing = getTopRing();
        trailPoints = topRing ? [{ x: topRing.layout.centerX, y: topRing.layout.centerY }] : [];
        resetSubmenuTrack();
        activeHit = topRing
            ? Object.freeze({ angleDeg: 0, distance: 0, index: -1, kind: "center", slot: null })
            : null;
        return "pop_submenu";
    };

    const open = (params) => {
        const normalized = normalizeRadialMenuItems(params?.items ?? []);
        if (normalized.length === 0) {
            return close();
        }
        const layout = computeRadialRingLayout(normalized, {
            backAngleDeg: null,
            centerX: params.clientX,
            centerY: params.clientY,
            radiusPx,
            viewportHeight: params.viewportHeight,
            viewportWidth: params.viewportWidth,
        });
        rings = [{ layout, parentLabel: null }];
        mode = markingEnabled && Boolean(params.markingActive) ? "marking" : "open_click";
        openedAtMs = Number.isFinite(params.nowMs) ? params.nowMs : Date.now();
        lastMoveAtMs = openedAtMs;
        lastPointerX = layout.centerX;
        lastPointerY = layout.centerY;
        trailPoints = [{ x: layout.centerX, y: layout.centerY }];
        resetSubmenuTrack();
        activeHit = Object.freeze({
            angleDeg: 0,
            distance: 0,
            index: -1,
            kind: "center",
            slot: null,
        });
        return getSnapshot();
    };

    const handlePointerMove = (params) => {
        const topRing = getTopRing();
        if (mode === "idle" || topRing === null) {
            return { action: "none", snapshot: null };
        }
        const px = Number.isFinite(params.clientX) ? params.clientX : lastPointerX;
        const py = Number.isFinite(params.clientY) ? params.clientY : lastPointerY;
        const nowMs = Number.isFinite(params.nowMs) ? params.nowMs : Date.now();
        lastPointerX = px;
        lastPointerY = py;
        lastMoveAtMs = nowMs;

        if (mode === "marking") {
            appendTrailPoint(trailPoints, px, py);
            const hit = resolveRadialHit(topRing.layout, px, py, { deadzonePx });

            // Check sharp angular zig-zag turn when we already dragged past submenu threshold.
            if (
                submenuTrack.slot !== null &&
                submenuTrack.peakDistance >= submenuCommitDistancePx
            ) {
                const turnDeg = computeTurnAngleDeg(
                    topRing.layout.centerX,
                    topRing.layout.centerY,
                    submenuTrack.peakX,
                    submenuTrack.peakY,
                    px,
                    py
                );
                if (turnDeg >= turnAngleThresholdDeg) {
                    const committedSlot = submenuTrack.slot;
                    const entered = pushSubmenuRing(
                        committedSlot,
                        submenuTrack.peakX,
                        submenuTrack.peakY,
                        params.viewportWidth,
                        params.viewportHeight
                    );
                    if (entered) {
                        const childTop = getTopRing();
                        if (childTop !== null) {
                            appendTrailPoint(trailPoints, px, py);
                            activeHit = resolveRadialHit(childTop.layout, px, py, { deadzonePx });
                        }
                        return { action: "enter_submenu", snapshot: getSnapshot() };
                    }
                }
            }

            // Update outgoing submenu peak tracker.
            if (
                hit.kind === "item" &&
                hit.slot !== null &&
                !hit.slot.item.disabled &&
                hit.slot.item.children !== null &&
                hit.slot.item.children.length > 0
            ) {
                if (submenuTrack.slot?.index !== hit.slot.index || hit.distance >= submenuTrack.peakDistance) {
                    submenuTrack = {
                        peakDistance: hit.distance,
                        peakX: px,
                        peakY: py,
                        slot: hit.slot,
                    };
                }
            } else if (hit.kind === "center") {
                resetSubmenuTrack();
            }

            if (hit.kind === "back" && hit.distance >= submenuCommitDistancePx && rings.length > 1) {
                const result = popSubmenuRing();
                return { action: result, snapshot: getSnapshot() };
            }

            activeHit = hit;
            return { action: "update", snapshot: getSnapshot() };
        }

        // Point-and-click hover update.
        activeHit = resolveRadialHit(topRing.layout, px, py, { deadzonePx });
        return { action: "update", snapshot: getSnapshot() };
    };

    const handleDwellTick = (params) => {
        const topRing = getTopRing();
        if (mode !== "marking" || topRing === null) {
            return { action: "none", snapshot: null };
        }
        const nowMs = Number.isFinite(params?.nowMs) ? params.nowMs : Date.now();
        if (nowMs - lastMoveAtMs < dwellCommitMs) {
            return { action: "none", snapshot: null };
        }
        if (
            activeHit?.kind === "item" &&
            activeHit.slot !== null &&
            !activeHit.slot.item.disabled &&
            activeHit.slot.item.children !== null &&
            activeHit.slot.item.children.length > 0 &&
            activeHit.distance >= submenuCommitDistancePx
        ) {
            const entered = pushSubmenuRing(
                activeHit.slot,
                lastPointerX,
                lastPointerY,
                params.viewportWidth,
                params.viewportHeight
            );
            if (entered) {
                return { action: "enter_submenu", snapshot: getSnapshot() };
            }
        }
        return { action: "none", snapshot: null };
    };

    const handlePointerUp = (params) => {
        const topRing = getTopRing();
        if (mode !== "marking" || topRing === null) {
            return { action: "none", item: null, snapshot: null };
        }
        const px = Number.isFinite(params.clientX) ? params.clientX : lastPointerX;
        const py = Number.isFinite(params.clientY) ? params.clientY : lastPointerY;
        const nowMs = Number.isFinite(params.nowMs) ? params.nowMs : Date.now();
        const hit = resolveRadialHit(topRing.layout, px, py, { deadzonePx });
        activeHit = hit;

        if (hit.kind === "center") {
            if (rings.length === 1 && nowMs - openedAtMs <= clickReleaseThresholdMs) {
                mode = "open_click";
                trailPoints = [];
                resetSubmenuTrack();
                return { action: "update", item: null, snapshot: getSnapshot() };
            }
            const popOutcome = popSubmenuRing();
            if (popOutcome === "pop_submenu") {
                mode = "open_click";
            }
            return { action: popOutcome, item: null, snapshot: getSnapshot() };
        }

        if (hit.kind === "back") {
            const popOutcome = popSubmenuRing();
            if (popOutcome === "pop_submenu") {
                mode = "open_click";
            }
            return { action: popOutcome, item: null, snapshot: getSnapshot() };
        }

        if (hit.kind === "item" && hit.slot !== null) {
            const targetItem = hit.slot.item;
            if (targetItem.disabled) {
                close();
                return { action: "close", item: null, snapshot: getSnapshot() };
            }
            if (targetItem.children !== null && targetItem.children.length > 0) {
                pushSubmenuRing(hit.slot, px, py, params.viewportWidth, params.viewportHeight);
                mode = "open_click";
                return { action: "enter_submenu", item: null, snapshot: getSnapshot() };
            }
            close();
            return { action: "execute", item: targetItem, snapshot: getSnapshot() };
        }

        close();
        return { action: "close", item: null, snapshot: getSnapshot() };
    };

    const handleClickItem = (slotIndex, params) => {
        const topRing = getTopRing();
        if (mode === "idle" || topRing === null) {
            return { action: "none", item: null, snapshot: null };
        }
        const slot = topRing.layout.slots[slotIndex] ?? null;
        if (slot === null || slot.item.disabled) {
            return { action: "none", item: null, snapshot: null };
        }
        if (slot.item.children !== null && slot.item.children.length > 0) {
            const px = Number.isFinite(params?.clientX) ? params.clientX : slot.x;
            const py = Number.isFinite(params?.clientY) ? params.clientY : slot.y;
            pushSubmenuRing(slot, px, py, params?.viewportWidth ?? 1024, params?.viewportHeight ?? 768);
            mode = "open_click";
            return { action: "enter_submenu", item: null, snapshot: getSnapshot() };
        }
        const selectedItem = slot.item;
        close();
        return { action: "execute", item: selectedItem, snapshot: getSnapshot() };
    };

    const handleClickCenter = () => {
        if (mode === "idle") {
            return { action: "none", item: null, snapshot: null };
        }
        const outcome = popSubmenuRing();
        if (outcome === "pop_submenu") {
            mode = "open_click";
        }
        return { action: outcome, item: null, snapshot: getSnapshot() };
    };

    const handleKeyDown = (key, params) => {
        const topRing = getTopRing();
        if (mode === "idle" || topRing === null) {
            return { action: "none", item: null, snapshot: null };
        }
        if (key === "Escape") {
            close();
            return { action: "close", item: null, snapshot: getSnapshot() };
        }
        if (key === "Backspace") {
            return handleClickCenter();
        }
        const slotCount = topRing.layout.slots.length;
        if (slotCount === 0) {
            return { action: "none", item: null, snapshot: null };
        }
        if (key === "ArrowRight" || key === "ArrowDown") {
            const currentIndex = activeHit?.kind === "item" ? activeHit.index : -1;
            const nextIndex = (currentIndex + 1) % slotCount;
            const nextSlot = topRing.layout.slots[nextIndex];
            activeHit = Object.freeze({
                angleDeg: nextSlot.angleDeg,
                distance: topRing.layout.radiusPx,
                index: nextIndex,
                kind: "item",
                slot: nextSlot,
            });
            mode = "open_click";
            return { action: "update", item: null, snapshot: getSnapshot() };
        }
        if (key === "ArrowLeft" || key === "ArrowUp") {
            const currentIndex = activeHit?.kind === "item" ? activeHit.index : 0;
            const nextIndex = (currentIndex - 1 + slotCount) % slotCount;
            const nextSlot = topRing.layout.slots[nextIndex];
            activeHit = Object.freeze({
                angleDeg: nextSlot.angleDeg,
                distance: topRing.layout.radiusPx,
                index: nextIndex,
                kind: "item",
                slot: nextSlot,
            });
            mode = "open_click";
            return { action: "update", item: null, snapshot: getSnapshot() };
        }
        if (/^[1-8]$/.test(key)) {
            const digitIndex = Number.parseInt(key, 10) - 1;
            if (digitIndex < slotCount) {
                return handleClickItem(digitIndex, params);
            }
            return { action: "none", item: null, snapshot: null };
        }
        if (key === "Enter" || key === " ") {
            if (activeHit?.kind === "item" && activeHit.index >= 0) {
                return handleClickItem(activeHit.index, params);
            }
            return { action: "none", item: null, snapshot: null };
        }
        return { action: "none", item: null, snapshot: null };
    };

    const setMarkingMode = (enabled) => {
        markingEnabled = Boolean(enabled);
    };

    return {
        close,
        getPendingDwellDelayMs,
        getSnapshot,
        handleClickCenter,
        handleClickItem,
        handleDwellTick,
        handleKeyDown,
        handlePointerMove,
        handlePointerUp,
        open,
        setMarkingMode,
    };
}

function appendTrailPoint(trailPoints, x, y) {
    const last = trailPoints[trailPoints.length - 1] ?? null;
    if (last !== null && Math.hypot(x - last.x, y - last.y) < MIN_STROKE_POINT_STEP_PX) {
        return;
    }
    if (trailPoints.length >= MAX_STROKE_POINTS) {
        trailPoints.shift();
    }
    trailPoints.push({ x: Math.round(x), y: Math.round(y) });
}

function computeTurnAngleDeg(originX, originY, peakX, peakY, nextX, nextY) {
    const outX = peakX - originX;
    const outY = peakY - originY;
    const outLen = Math.hypot(outX, outY);
    const segX = nextX - peakX;
    const segY = nextY - peakY;
    const segLen = Math.hypot(segX, segY);
    if (outLen < 1 || segLen < MIN_TURN_VECTOR_PX) {
        return 0;
    }
    const dot = (outX * segX + outY * segY) / (outLen * segLen);
    const clampedDot = Math.max(-1, Math.min(1, dot));
    return Math.acos(clampedDot) * RADIANS_TO_DEGREES;
}
