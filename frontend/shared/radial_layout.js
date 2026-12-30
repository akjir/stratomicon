// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure geometry, viewport clamping, overflow submenu folding, sector hit-testing, and SVG arc
 * path builders for Stratomicon's Kando-style radial pie context menu.
 */

export const DEFAULT_RADIAL_DEADZONE_PX = 34;
export const DEFAULT_RADIAL_RADIUS_PX = 104;
export const DEFAULT_SUBMENU_OFFSET_PX = 132;
export const MAX_RADIAL_ITEMS_PER_RING = 8;
export const MAX_RADIAL_SUBMENU_DEPTH = 4;
export const RADIAL_VIEWPORT_MARGIN_PX = 24;

const ANGLE_COLLISION_EPSILON_DEG = 0.5;
const DUPLICATE_PIN_MAX_NUDGE_DEG = 15;
const FULL_CIRCLE_DEG = 360;
const HALF_CIRCLE_DEG = 180;
const NORTH_ANGLE_DEG = 270;
const NODE_SAFE_PADDING_PX = 42;
const RADIANS_PER_DEGREE = Math.PI / HALF_CIRCLE_DEG;

/**
 * Builds an SVG annular wedge path between `startDeg` and `endDeg` (screen degrees clockwise from East).
 * @param {number} centerX Ring center X coordinate.
 * @param {number} centerY Ring center Y coordinate.
 * @param {number} innerRadius Inner deadzone arc radius.
 * @param {number} outerRadius Outer sector arc radius.
 * @param {number} startDeg Sector start angle in degrees.
 * @param {number} endDeg Sector end angle in degrees.
 * @returns {string}
 */
export function buildWedgeArcPath(centerX, centerY, innerRadius, outerRadius, startDeg, endDeg) {
    const sweepDeg = computeClockwiseSpanDeg(startDeg, endDeg);
    const clampedSweep = Math.max(1, Math.min(359.5, sweepDeg));
    const startRad = normalizeAngleDeg(startDeg) * RADIANS_PER_DEGREE;
    const endRad = normalizeAngleDeg(startDeg + clampedSweep) * RADIANS_PER_DEGREE;
    const largeArcFlag = clampedSweep > HALF_CIRCLE_DEG ? 1 : 0;

    const outerStartX = roundCoord(centerX + outerRadius * Math.cos(startRad));
    const outerStartY = roundCoord(centerY + outerRadius * Math.sin(startRad));
    const outerEndX = roundCoord(centerX + outerRadius * Math.cos(endRad));
    const outerEndY = roundCoord(centerY + outerRadius * Math.sin(endRad));
    const innerEndX = roundCoord(centerX + innerRadius * Math.cos(endRad));
    const innerEndY = roundCoord(centerY + innerRadius * Math.sin(endRad));
    const innerStartX = roundCoord(centerX + innerRadius * Math.cos(startRad));
    const innerStartY = roundCoord(centerY + innerRadius * Math.sin(startRad));

    return (
        `M ${outerStartX} ${outerStartY} ` +
        `A ${roundCoord(outerRadius)} ${roundCoord(outerRadius)} 0 ${largeArcFlag} 1 ${outerEndX} ${outerEndY} ` +
        `L ${innerEndX} ${innerEndY} ` +
        `A ${roundCoord(innerRadius)} ${roundCoord(innerRadius)} 0 ${largeArcFlag} 0 ${innerStartX} ${innerStartY} Z`
    );
}

/**
 * Clamps a radial ring center so all wedge nodes remain comfortably inside the viewport.
 * @param {number} rawX Desired center X coordinate.
 * @param {number} rawY Desired center Y coordinate.
 * @param {number} radiusPx Radial node orbit radius.
 * @param {number} viewportWidth Viewport width in CSS pixels.
 * @param {number} viewportHeight Viewport height in CSS pixels.
 * @returns {{ centerX: number, centerY: number }}
 */
export function clampRadialCenter(rawX, rawY, radiusPx, viewportWidth, viewportHeight) {
    const safeWidth = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1024;
    const safeHeight = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 768;
    const pad = Math.max(0, radiusPx) + NODE_SAFE_PADDING_PX + RADIAL_VIEWPORT_MARGIN_PX;

    const minX = Math.min(pad, safeWidth / 2);
    const maxX = Math.max(minX, safeWidth - pad);
    const minY = Math.min(pad, safeHeight / 2);
    const maxY = Math.max(minY, safeHeight - pad);

    const safeX = Number.isFinite(rawX) ? rawX : safeWidth / 2;
    const safeY = Number.isFinite(rawY) ? rawY : safeHeight / 2;
    return {
        centerX: Math.round(Math.max(minX, Math.min(safeX, maxX))),
        centerY: Math.round(Math.max(minY, Math.min(safeY, maxY))),
    };
}

/**
 * Computes angular positions, sector spans, and clamped viewport coordinates for one radial ring.
 * @param {ReadonlyArray<RadialMenuItem>} items Normalized items for this ring.
 * @param {{
 *   backAngleDeg?: number | null,
 *   centerX: number,
 *   centerY: number,
 *   radiusPx?: number,
 *   viewportHeight?: number,
 *   viewportWidth?: number,
 * }} options Layout parameters.
 * @returns {Readonly<RadialRingLayout>}
 */
export function computeRadialRingLayout(items, options) {
    const safeItems = Array.isArray(items) ? items : [];
    const radiusPx =
        typeof options?.radiusPx === "number" && Number.isFinite(options.radiusPx) && options.radiusPx > 40
            ? options.radiusPx
            : DEFAULT_RADIAL_RADIUS_PX;
    const { centerX, centerY } = clampRadialCenter(
        options?.centerX ?? 512,
        options?.centerY ?? 384,
        radiusPx,
        options?.viewportWidth ?? 1024,
        options?.viewportHeight ?? 768
    );
    const backAngleDeg =
        typeof options?.backAngleDeg === "number" && Number.isFinite(options.backAngleDeg)
            ? normalizeAngleDeg(options.backAngleDeg)
            : null;

    const assignedAngles = assignItemAngles(safeItems, backAngleDeg);

    /** @type {Array<{ angleDeg: number, isBack: boolean, itemIndex: number }>} */
    const anchors = assignedAngles.map((angleDeg, itemIndex) => ({
        angleDeg,
        isBack: false,
        itemIndex,
    }));
    if (backAngleDeg !== null) {
        anchors.push({ angleDeg: backAngleDeg, isBack: true, itemIndex: -1 });
    }
    anchors.sort((left, right) => left.angleDeg - right.angleDeg);

    /** @type {Map<number, { endDeg: number, startDeg: number }>} */
    const sectorByItemIndex = new Map();
    /** @type {{ angleDeg: number, endDeg: number, startDeg: number } | null} */
    let backSector = null;

    for (let index = 0; index < anchors.length; index += 1) {
        const current = anchors[index];
        const previous = anchors[(index - 1 + anchors.length) % anchors.length];
        const next = anchors[(index + 1) % anchors.length];

        let startDeg;
        let endDeg;
        if (anchors.length === 1) {
            startDeg = normalizeAngleDeg(current.angleDeg - HALF_CIRCLE_DEG);
            endDeg = normalizeAngleDeg(current.angleDeg + HALF_CIRCLE_DEG);
        } else {
            const spanBefore = computeAdjacentAnchorSpanDeg(previous.angleDeg, current.angleDeg);
            const spanAfter = computeAdjacentAnchorSpanDeg(current.angleDeg, next.angleDeg);
            startDeg = normalizeAngleDeg(current.angleDeg - spanBefore / 2);
            endDeg = normalizeAngleDeg(current.angleDeg + spanAfter / 2);
        }

        if (current.isBack) {
            backSector = Object.freeze({ angleDeg: current.angleDeg, endDeg, startDeg });
        } else {
            sectorByItemIndex.set(current.itemIndex, { endDeg, startDeg });
        }
    }

    const slots = Object.freeze(
        safeItems.map((item, index) => {
            const angleDeg = assignedAngles[index];
            const radians = angleDeg * RADIANS_PER_DEGREE;
            const sector = sectorByItemIndex.get(index) ?? {
                endDeg: normalizeAngleDeg(angleDeg + 45),
                startDeg: normalizeAngleDeg(angleDeg - 45),
            };
            return Object.freeze({
                angleDeg,
                index,
                item,
                sectorEndDeg: sector.endDeg,
                sectorStartDeg: sector.startDeg,
                x: Math.round(centerX + radiusPx * Math.cos(radians)),
                y: Math.round(centerY + radiusPx * Math.sin(radians)),
            });
        })
    );

    return Object.freeze({
        backAngleDeg,
        backSector,
        centerX,
        centerY,
        radiusPx,
        slots,
    });
}

/**
 * Computes the clamped center coordinates and parent return angle for a nested submenu ring.
 * @param {Readonly<RadialRingLayout>} parentLayout Parent ring geometry.
 * @param {Readonly<RadialRingSlot>} slot Selected submenu wedge slot.
 * @param {number} pointerX Current pointer X coordinate.
 * @param {number} pointerY Current pointer Y coordinate.
 * @param {number} viewportWidth Viewport width in CSS pixels.
 * @param {number} viewportHeight Viewport height in CSS pixels.
 * @returns {{ backAngleDeg: number, centerX: number, centerY: number }}
 */
export function computeSubmenuCenter(
    parentLayout,
    slot,
    pointerX,
    pointerY,
    viewportWidth,
    viewportHeight
) {
    const pointerDistance = Math.hypot(
        pointerX - parentLayout.centerX,
        pointerY - parentLayout.centerY
    );
    const radians = slot.angleDeg * RADIANS_PER_DEGREE;
    const rawX =
        pointerDistance >= parentLayout.radiusPx * 0.75
            ? pointerX
            : parentLayout.centerX + DEFAULT_SUBMENU_OFFSET_PX * Math.cos(radians);
    const rawY =
        pointerDistance >= parentLayout.radiusPx * 0.75
            ? pointerY
            : parentLayout.centerY + DEFAULT_SUBMENU_OFFSET_PX * Math.sin(radians);

    const { centerX, centerY } = clampRadialCenter(
        rawX,
        rawY,
        parentLayout.radiusPx,
        viewportWidth,
        viewportHeight
    );
    const backAngleDeg = normalizeAngleDeg(
        Math.atan2(parentLayout.centerY - centerY, parentLayout.centerX - centerX) /
            RADIANS_PER_DEGREE
    );
    return { backAngleDeg, centerX, centerY };
}

/**
 * Normalizes raw `ContextMenuItem[]` into radial menu items, stripping separators, preserving
 * valid submenus up to `MAX_RADIAL_SUBMENU_DEPTH`, and folding overflow beyond 8 slices into a
 * nested `"More"` submenu so every ring remains spacious and legible.
 * @param {ReadonlyArray<ContextMenuItem> | null | undefined} rawItems Candidate menu items.
 * @param {number} [depth] Current submenu depth.
 * @returns {Array<RadialMenuItem>}
 */
export function normalizeRadialMenuItems(rawItems, depth = 0) {
    if (!Array.isArray(rawItems) || depth >= MAX_RADIAL_SUBMENU_DEPTH) {
        return [];
    }
    /** @type {Array<RadialMenuItem>} */
    const cleaned = [];
    for (const rawItem of rawItems) {
        if (!rawItem || rawItem.type === "separator") {
            continue;
        }
        const label = typeof rawItem.label === "string" ? rawItem.label.trim() : "";
        if (label.length === 0) {
            continue;
        }
        const rawChildren = Array.isArray(rawItem.children) ? rawItem.children : null;
        const normalizedChildren =
            rawChildren !== null && depth + 1 < MAX_RADIAL_SUBMENU_DEPTH
                ? normalizeRadialMenuItems(rawChildren, depth + 1)
                : null;
        if (rawChildren !== null && (normalizedChildren === null || normalizedChildren.length === 0)) {
            if (typeof rawItem.onSelect !== "function") {
                continue;
            }
        }
        const shortLabel =
            typeof rawItem.shortLabel === "string" && rawItem.shortLabel.trim().length > 0
                ? rawItem.shortLabel.trim()
                : label;
        const pinnedAngle =
            typeof /** @type {Record<string, unknown>} */ (rawItem).angle === "number" &&
            Number.isFinite(/** @type {Record<string, unknown>} */ (rawItem).angle)
                ? normalizeAngleDeg(/** @type {number} */ (/** @type {Record<string, unknown>} */ (rawItem).angle))
                : null;

        cleaned.push({
            actionId: typeof rawItem.actionId === "string" ? rawItem.actionId : undefined,
            angle: pinnedAngle,
            checked: Boolean(rawItem.checked),
            children:
                normalizedChildren !== null && normalizedChildren.length > 0
                    ? normalizedChildren
                    : null,
            danger: Boolean(rawItem.danger),
            disabled: Boolean(rawItem.disabled),
            icon: typeof rawItem.icon === "string" && rawItem.icon.length > 0 ? rawItem.icon : null,
            label,
            onSelect: typeof rawItem.onSelect === "function" ? rawItem.onSelect : null,
            shortLabel,
            shortcut: typeof rawItem.shortcut === "string" ? rawItem.shortcut : "",
        });
    }

    if (cleaned.length <= MAX_RADIAL_ITEMS_PER_RING || depth + 1 >= MAX_RADIAL_SUBMENU_DEPTH) {
        return cleaned.slice(0, MAX_RADIAL_ITEMS_PER_RING);
    }

    const head = cleaned.slice(0, MAX_RADIAL_ITEMS_PER_RING - 1);
    const overflow = cleaned.slice(MAX_RADIAL_ITEMS_PER_RING - 1);
    const foldedOverflow = foldOverflowItems(overflow, depth + 1);
    head.push({
        actionId: undefined,
        angle: null,
        checked: false,
        children: foldedOverflow,
        danger: false,
        disabled: false,
        icon: "more-vertical",
        isOverflowSubmenu: true,
        label: "More",
        onSelect: null,
        shortLabel: "More",
        shortcut: "",
    });
    return head;
}

/**
 * Resolves which radial target (center deadzone, parent back sector, or wedge slot) contains `(pointerX, pointerY)`.
 * @param {Readonly<RadialRingLayout>} ringLayout Active radial ring geometry.
 * @param {number} pointerX Pointer viewport X coordinate.
 * @param {number} pointerY Pointer viewport Y coordinate.
 * @param {{ deadzonePx?: number }} [options] Hit-test options.
 * @returns {Readonly<RadialHitResult>}
 */
export function resolveRadialHit(ringLayout, pointerX, pointerY, options = {}) {
    const deadzonePx =
        typeof options?.deadzonePx === "number" && Number.isFinite(options.deadzonePx)
            ? Math.max(8, options.deadzonePx)
            : DEFAULT_RADIAL_DEADZONE_PX;
    const dx = pointerX - ringLayout.centerX;
    const dy = pointerY - ringLayout.centerY;
    const distance = Math.hypot(dx, dy);
    const angleDeg = normalizeAngleDeg(Math.atan2(dy, dx) / RADIANS_PER_DEGREE);

    if (distance < deadzonePx) {
        return Object.freeze({ angleDeg, distance, index: -1, kind: "center", slot: null });
    }
    if (
        ringLayout.backSector !== null &&
        isAngleInSector(angleDeg, ringLayout.backSector.startDeg, ringLayout.backSector.endDeg)
    ) {
        return Object.freeze({ angleDeg, distance, index: -1, kind: "back", slot: null });
    }
    for (const slot of ringLayout.slots) {
        if (isAngleInSector(angleDeg, slot.sectorStartDeg, slot.sectorEndDeg)) {
            return Object.freeze({ angleDeg, distance, index: slot.index, kind: "item", slot });
        }
    }

    /** @type {Readonly<RadialRingSlot> | null} */
    let closestSlot = null;
    let closestDelta = FULL_CIRCLE_DEG;
    for (const slot of ringLayout.slots) {
        const delta = computeShortestAngularDeltaDeg(angleDeg, slot.angleDeg);
        if (delta < closestDelta) {
            closestDelta = delta;
            closestSlot = slot;
        }
    }
    if (closestSlot !== null) {
        return Object.freeze({
            angleDeg,
            distance,
            index: closestSlot.index,
            kind: "item",
            slot: closestSlot,
        });
    }
    return Object.freeze({ angleDeg, distance, index: -1, kind: "center", slot: null });
}

function assignItemAngles(items, backAngleDeg) {
    const count = items.length;
    if (count === 0) {
        return [];
    }
    const slotCount = backAngleDeg !== null ? count + 1 : count;
    const stepDeg = FULL_CIRCLE_DEG / slotCount;
    const originDeg = backAngleDeg !== null ? backAngleDeg : NORTH_ANGLE_DEG;

    /** @type {Array<number>} */
    const assigned = new Array(count).fill(0);
    /** @type {Array<number>} */
    const autoIndices = [];
    /** @type {Array<{ angleDeg: number, index: number }>} */
    const pinnedEntries = [];

    for (let index = 0; index < count; index += 1) {
        const rawAngle = items[index]?.angle;
        if (typeof rawAngle === "number" && Number.isFinite(rawAngle)) {
            pinnedEntries.push({ angleDeg: normalizeAngleDeg(rawAngle), index });
        } else {
            autoIndices.push(index);
        }
    }

    if (pinnedEntries.length === 0) {
        return items.map((_item, index) => {
            const offsetSteps = backAngleDeg !== null ? index + 1 : index;
            return normalizeAngleDeg(originDeg + offsetSteps * stepDeg);
        });
    }

    /** @type {Array<number>} */
    const reservedAngles = backAngleDeg !== null ? [backAngleDeg] : [];
    const hasCollision = (candidateDeg) =>
        reservedAngles.some(
            (usedDeg) => computeShortestAngularDeltaDeg(usedDeg, candidateDeg) < ANGLE_COLLISION_EPSILON_DEG
        );

    /** @type {Array<{ angleDeg: number, index: number }>} */
    const collidingPinnedEntries = [];
    for (const entry of pinnedEntries) {
        if (!hasCollision(entry.angleDeg)) {
            assigned[entry.index] = entry.angleDeg;
            reservedAngles.push(entry.angleDeg);
        } else {
            collidingPinnedEntries.push(entry);
        }
    }

    const nudgeStepDeg = Math.max(1, Math.min(DUPLICATE_PIN_MAX_NUDGE_DEG, stepDeg / 2));
    for (const entry of collidingPinnedEntries) {
        let candidateDeg = entry.angleDeg;
        for (let attempt = 1; attempt <= FULL_CIRCLE_DEG; attempt += 1) {
            candidateDeg = normalizeAngleDeg(entry.angleDeg + attempt * nudgeStepDeg);
            if (!hasCollision(candidateDeg)) {
                break;
            }
        }
        assigned[entry.index] = candidateDeg;
        reservedAngles.push(candidateDeg);
    }

    if (autoIndices.length > 0) {
        const sortedReserved = [...reservedAngles].sort((left, right) => left - right);
        /** @type {Array<{ allocated: number, spanDeg: number, startDeg: number }>} */
        const gaps = [];
        for (let index = 0; index < sortedReserved.length; index += 1) {
            const startDeg = sortedReserved[index];
            const endDeg = sortedReserved[(index + 1) % sortedReserved.length];
            const spanDeg =
                sortedReserved.length === 1
                    ? FULL_CIRCLE_DEG
                    : computeAdjacentAnchorSpanDeg(startDeg, endDeg);
            gaps.push({ allocated: 0, spanDeg, startDeg });
        }

        for (let countPlaced = 0; countPlaced < autoIndices.length; countPlaced += 1) {
            let bestGapIndex = 0;
            let bestSpacing = -1;
            for (let gapIndex = 0; gapIndex < gaps.length; gapIndex += 1) {
                const spacing = gaps[gapIndex].spanDeg / (gaps[gapIndex].allocated + 1);
                if (spacing > bestSpacing) {
                    bestSpacing = spacing;
                    bestGapIndex = gapIndex;
                }
            }
            gaps[bestGapIndex].allocated += 1;
        }

        /** @type {Array<number>} */
        const unclaimedSlots = [];
        for (const gap of gaps) {
            for (let step = 1; step <= gap.allocated; step += 1) {
                unclaimedSlots.push(
                    normalizeAngleDeg(gap.startDeg + (gap.spanDeg * step) / (gap.allocated + 1))
                );
            }
        }
        unclaimedSlots.sort(
            (left, right) =>
                normalizeAngleDeg(left - originDeg) - normalizeAngleDeg(right - originDeg)
        );
        for (let autoPos = 0; autoPos < autoIndices.length; autoPos += 1) {
            assigned[autoIndices[autoPos]] = unclaimedSlots[autoPos] ?? originDeg;
        }
    }

    return assigned;
}

function computeAdjacentAnchorSpanDeg(fromDeg, toDeg) {
    return normalizeAngleDeg(toDeg - fromDeg);
}

function computeClockwiseSpanDeg(fromDeg, toDeg) {
    const delta = normalizeAngleDeg(toDeg - fromDeg);
    return delta === 0 ? FULL_CIRCLE_DEG : delta;
}

function computeShortestAngularDeltaDeg(angleA, angleB) {
    const diff = Math.abs(normalizeAngleDeg(angleA) - normalizeAngleDeg(angleB));
    return diff > HALF_CIRCLE_DEG ? FULL_CIRCLE_DEG - diff : diff;
}

function foldOverflowItems(overflowItems, depth) {
    if (
        overflowItems.length <= MAX_RADIAL_ITEMS_PER_RING ||
        depth + 1 >= MAX_RADIAL_SUBMENU_DEPTH
    ) {
        return overflowItems.slice(0, MAX_RADIAL_ITEMS_PER_RING);
    }
    const head = overflowItems.slice(0, MAX_RADIAL_ITEMS_PER_RING - 1);
    const tail = overflowItems.slice(MAX_RADIAL_ITEMS_PER_RING - 1);
    head.push({
        actionId: undefined,
        angle: null,
        checked: false,
        children: foldOverflowItems(tail, depth + 1),
        danger: false,
        disabled: false,
        icon: "more-vertical",
        isOverflowSubmenu: true,
        label: "More",
        onSelect: null,
        shortLabel: "More",
        shortcut: "",
    });
    return head;
}

function isAngleInSector(angleDeg, startDeg, endDeg) {
    const normalizedAngle = normalizeAngleDeg(angleDeg);
    const normalizedStart = normalizeAngleDeg(startDeg);
    const normalizedEnd = normalizeAngleDeg(endDeg);
    if (normalizedStart <= normalizedEnd) {
        return normalizedAngle >= normalizedStart && normalizedAngle <= normalizedEnd;
    }
    return normalizedAngle >= normalizedStart || normalizedAngle <= normalizedEnd;
}

function normalizeAngleDeg(rawAngle) {
    const mod = rawAngle % FULL_CIRCLE_DEG;
    return mod < 0 ? mod + FULL_CIRCLE_DEG : mod;
}

function roundCoord(value) {
    return Math.round(value * 100) / 100;
}
