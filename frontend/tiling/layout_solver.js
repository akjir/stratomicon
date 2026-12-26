// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure geometric layout solver for BSP tiling: bottom-up minimum size propagation,
 * integer-pixel rect conservation, dwindle axis selection, 6-zone drop hit-testing, and
 * Hyprland-style directional spatial neighbor search.
 */

import {
    DEFAULT_GAP_PX,
    DEFAULT_MIN_TILE_HEIGHT_PX,
    DEFAULT_MIN_TILE_WIDTH_PX,
    DEFAULT_OUTER_GAP_PX,
    DROP_CENTER_MAX_RATIO,
    DROP_CENTER_MIN_RATIO,
    DROP_ROOT_PERIMETER_PX,
    MAX_SPLIT_RATIO,
    MIN_SPLIT_RATIO,
    clampFiniteNumber,
} from "./types.js";

/**
 * Selects the Hyprland Dwindle split axis for a candidate rectangle.
 * @param {{ height: number, width: number } | null | undefined} rect Target leaf rectangle.
 * @param {number} [splitWidthMultiplier] Multiplier biasing vertical vs horizontal splits.
 * @returns {"row" | "column"}
 */
export function chooseDwindleAxis(rect, splitWidthMultiplier = 1.0) {
    if (!rect || !Number.isFinite(rect.width) || !Number.isFinite(rect.height)) {
        return "row";
    }
    const multiplier = clampFiniteNumber(splitWidthMultiplier, 0.5, 2.0, 1.0);
    return rect.width >= rect.height * multiplier ? "row" : "column";
}

/**
 * Clamps a candidate ratio for `splitNode` against both standard bounds and child subtree minimums.
 * @param {BspSplitNode} splitNode Split node being resized.
 * @param {TileRect} splitRect Bounding rectangle of the split.
 * @param {number} desiredRatio Unclamped user ratio.
 * @param {{ gapPx?: number, minSizeByWindowId?: Map<string, { height: number, width: number }>, minTileHeight?: number, minTileWidth?: number }} [constraints] Layout constraints.
 * @returns {number}
 */
export function clampSplitRatioForBounds(splitNode, splitRect, desiredRatio, constraints = {}) {
    const gapPx = resolveNonNegativePx(constraints.gapPx, DEFAULT_GAP_PX);
    const axis = splitNode.axis === "column" ? "column" : "row";
    const firstMin = computeSubtreeMinSize(splitNode.first, constraints);
    const secondMin = computeSubtreeMinSize(splitNode.second, constraints);
    return clampSplitRatioWithChildMins(axis, splitRect, desiredRatio, gapPx, firstMin, secondMin);
}

/**
 * Computes deterministic pixel-exact rectangles for all leaves and interactive gutters in `root`.
 * @param {BspNode | null} root Tree root node.
 * @param {{ height: number, width: number }} stageRect Available stage interior dimensions.
 * @param {{ gapPx?: number, minSizeByWindowId?: Map<string, { height: number, width: number }>, minTileHeight?: number, minTileWidth?: number, outerGapPx?: number }} [config] Layout geometry options.
 * @returns {TileStageLayout}
 */
export function computeStageLayout(root, stageRect, config = {}) {
    /** @type {Map<string, TileRect>} */
    const leafRects = new Map();
    /** @type {Map<string, TileRect & { axis: "row" | "column" }>} */
    const splitRects = new Map();
    /** @type {Array<TileGutterDescriptor>} */
    const gutters = [];
    const stageWidth = Math.max(
        0,
        Math.round(Number.isFinite(stageRect?.width) ? stageRect.width : 0)
    );
    const stageHeight = Math.max(
        0,
        Math.round(Number.isFinite(stageRect?.height) ? stageRect.height : 0)
    );
    const gapPx = resolveNonNegativePx(config.gapPx, DEFAULT_GAP_PX);
    const outerGapPx = resolveNonNegativePx(config.outerGapPx, DEFAULT_OUTER_GAP_PX);

    if (!root || stageWidth <= 0 || stageHeight <= 0) {
        return {
            exceedsStageBounds: false,
            gutters,
            leafRects,
            requiredSize: { height: 0, width: 0 },
            splitRects,
        };
    }

    const innerX = outerGapPx;
    const innerY = outerGapPx;
    const innerWidth = Math.max(0, stageWidth - outerGapPx * 2);
    const innerHeight = Math.max(0, stageHeight - outerGapPx * 2);
    const minSizeByNode = computeSubtreeMinSizeMap(root, config);
    const requiredSize = minSizeByNode.get(root) ?? { height: 0, width: 0 };
    const exceedsStageBounds =
        requiredSize.width > innerWidth || requiredSize.height > innerHeight;

    const visit = (node, bounds) => {
        if (node.type === "leaf") {
            leafRects.set(node.windowId, {
                height: Math.max(0, bounds.height),
                width: Math.max(0, bounds.width),
                x: bounds.x,
                y: bounds.y,
            });
            return;
        }
        const axis = node.axis === "column" ? "column" : "row";
        splitRects.set(node.id, { axis, ...bounds });
        const firstMin = minSizeByNode.get(node.first) ?? { height: 0, width: 0 };
        const secondMin = minSizeByNode.get(node.second) ?? { height: 0, width: 0 };
        const effectiveRatio = clampSplitRatioWithChildMins(
            axis,
            bounds,
            node.ratio,
            gapPx,
            firstMin,
            secondMin
        );

        if (axis === "row") {
            const availableWidth = Math.max(0, bounds.width - gapPx);
            const firstWidth = Math.round(availableWidth * effectiveRatio);
            const secondWidth = Math.max(0, availableWidth - firstWidth);
            const gutterX = bounds.x + firstWidth;
            gutters.push({
                axis: "row",
                bounds,
                height: bounds.height,
                ratio: effectiveRatio,
                splitId: node.id,
                width: Math.max(1, gapPx),
                x: gutterX,
                y: bounds.y,
            });
            visit(node.first, {
                height: bounds.height,
                width: firstWidth,
                x: bounds.x,
                y: bounds.y,
            });
            visit(node.second, {
                height: bounds.height,
                width: secondWidth,
                x: gutterX + gapPx,
                y: bounds.y,
            });
            return;
        }

        const availableHeight = Math.max(0, bounds.height - gapPx);
        const firstHeight = Math.round(availableHeight * effectiveRatio);
        const secondHeight = Math.max(0, availableHeight - firstHeight);
        const gutterY = bounds.y + firstHeight;
        gutters.push({
            axis: "column",
            bounds,
            height: Math.max(1, gapPx),
            ratio: effectiveRatio,
            splitId: node.id,
            width: bounds.width,
            x: bounds.x,
            y: gutterY,
        });
        visit(node.first, {
            height: firstHeight,
            width: bounds.width,
            x: bounds.x,
            y: bounds.y,
        });
        visit(node.second, {
            height: secondHeight,
            width: bounds.width,
            x: bounds.x,
            y: gutterY + gapPx,
        });
    };

    visit(root, {
        height: innerHeight,
        width: innerWidth,
        x: innerX,
        y: innerY,
    });

    return {
        exceedsStageBounds,
        gutters,
        leafRects,
        requiredSize,
        splitRects,
    };
}

/**
 * Computes minimum readable width and height required by a BSP subtree bottom-up.
 * @param {BspNode | null} node Subtree root.
 * @param {{ gapPx?: number, minSizeByWindowId?: Map<string, { height: number, width: number }>, minTileHeight?: number, minTileWidth?: number }} [constraints] Minimum bounds config.
 * @returns {{ height: number, width: number }}
 */
export function computeSubtreeMinSize(node, constraints = {}) {
    if (!node) {
        return { height: 0, width: 0 };
    }
    const defaultWidth = resolveNonNegativePx(constraints.minTileWidth, DEFAULT_MIN_TILE_WIDTH_PX);
    const defaultHeight = resolveNonNegativePx(
        constraints.minTileHeight,
        DEFAULT_MIN_TILE_HEIGHT_PX
    );
    const gapPx = resolveNonNegativePx(constraints.gapPx, DEFAULT_GAP_PX);
    const minSizeByWindowId = constraints.minSizeByWindowId ?? null;

    const visit = (current) => {
        if (current.type === "leaf") {
            const custom = minSizeByWindowId?.get(current.windowId) ?? null;
            return {
                height: Math.max(defaultHeight, resolveNonNegativePx(custom?.height, 0)),
                width: Math.max(defaultWidth, resolveNonNegativePx(custom?.width, 0)),
            };
        }
        const firstMin = visit(current.first);
        const secondMin = visit(current.second);
        if (current.axis === "column") {
            return {
                height: firstMin.height + secondMin.height + gapPx,
                width: Math.max(firstMin.width, secondMin.width),
            };
        }
        return {
            height: Math.max(firstMin.height, secondMin.height),
            width: firstMin.width + secondMin.width + gapPx,
        };
    };

    return visit(node);
}

/**
 * Selects the closest spatial neighbor window in `direction` from `focusedWindowId`.
 * @param {Map<string, TileRect>} leafRects Active leaf rects.
 * @param {string | null} focusedWindowId Origin window ID.
 * @param {"left" | "right" | "up" | "down"} direction Movement direction.
 * @returns {string | null}
 */
export function findSpatialNeighbor(leafRects, focusedWindowId, direction) {
    if (!focusedWindowId || !leafRects) {
        return null;
    }
    const origin = leafRects.get(focusedWindowId);
    if (!origin) {
        return null;
    }
    const originCenterX = origin.x + origin.width / 2;
    const originCenterY = origin.y + origin.height / 2;

    /** @type {string | null} */
    let bestWindowId = null;
    let bestScore = Number.POSITIVE_INFINITY;

    for (const [candidateId, candidate] of leafRects.entries()) {
        if (candidateId === focusedWindowId) {
            continue;
        }
        const score = scoreDirectionalCandidate(
            origin,
            originCenterX,
            originCenterY,
            candidate,
            direction
        );
        if (score !== null && score < bestScore) {
            bestScore = score;
            bestWindowId = candidateId;
        }
    }
    return bestWindowId;
}

/**
 * Resolves a pointer coordinate into a root-edge split target, sibling leaf 5-zone target, or null.
 * @param {number} clientX Pointer viewport X coordinate.
 * @param {number} clientY Pointer viewport Y coordinate.
 * @param {{ height: number, left: number, top: number, width: number }} stageClientRect Stage DOM client rect.
 * @param {Map<string, TileRect>} leafRects Stage-relative leaf rects.
 * @param {string} sourceWindowId Dragged window identifier (excluded from leaf targets).
 * @returns {TileDropTarget | null}
 */
export function resolveDropZone(clientX, clientY, stageClientRect, leafRects, sourceWindowId) {
    if (!stageClientRect || stageClientRect.width <= 0 || stageClientRect.height <= 0) {
        return null;
    }
    const localX = clientX - stageClientRect.left;
    const localY = clientY - stageClientRect.top;
    if (
        localX < 0 ||
        localY < 0 ||
        localX > stageClientRect.width ||
        localY > stageClientRect.height
    ) {
        return null;
    }

    if (leafRects.size > 1) {
        const rootZone = resolveRootPerimeterZone(localX, localY, stageClientRect);
        if (rootZone !== null) {
            return /** @type {TileDropTarget} */ (rootZone);
        }
    }

    for (const [windowId, rect] of leafRects.entries()) {
        if (
            localX < rect.x ||
            localX > rect.x + rect.width ||
            localY < rect.y ||
            localY > rect.y + rect.height
        ) {
            continue;
        }
        if (windowId === sourceWindowId) {
            return null;
        }
        const placement = classifyLeafZone(localX, localY, rect);
        return {
            kind: "leaf",
            placement,
            previewRect: computeLeafPreviewRect(rect, placement),
            targetWindowId: windowId,
        };
    }
    return null;
}

function clampSplitRatioWithChildMins(axis, splitRect, desiredRatio, gapPx, firstMin, secondMin) {
    const totalSpan = axis === "row" ? splitRect.width : splitRect.height;
    const availableSpan = totalSpan - gapPx;
    if (!Number.isFinite(availableSpan) || availableSpan <= 0) {
        return 0.5;
    }
    const minFirstSpan = axis === "row" ? firstMin.width : firstMin.height;
    const minSecondSpan = axis === "row" ? secondMin.width : secondMin.height;

    const lowerRatio = Math.max(MIN_SPLIT_RATIO, minFirstSpan / availableSpan);
    const upperRatio = Math.min(MAX_SPLIT_RATIO, 1 - minSecondSpan / availableSpan);
    if (lowerRatio >= upperRatio) {
        const proportional = minFirstSpan / Math.max(1, minFirstSpan + minSecondSpan);
        return clampFiniteNumber(proportional, MIN_SPLIT_RATIO, MAX_SPLIT_RATIO, 0.5);
    }
    return clampFiniteNumber(desiredRatio, lowerRatio, upperRatio, 0.5);
}

function classifyLeafZone(localX, localY, rect) {
    const relativeX = rect.width > 0 ? (localX - rect.x) / rect.width : 0.5;
    const relativeY = rect.height > 0 ? (localY - rect.y) / rect.height : 0.5;
    if (
        relativeX >= DROP_CENTER_MIN_RATIO &&
        relativeX <= DROP_CENTER_MAX_RATIO &&
        relativeY >= DROP_CENTER_MIN_RATIO &&
        relativeY <= DROP_CENTER_MAX_RATIO
    ) {
        return "center";
    }
    const distances = [
        { dist: relativeX, zone: "left" },
        { dist: 1 - relativeX, zone: "right" },
        { dist: relativeY, zone: "top" },
        { dist: 1 - relativeY, zone: "bottom" },
    ];
    distances.sort((leftItem, rightItem) => leftItem.dist - rightItem.dist);
    return /** @type {"left" | "right" | "top" | "bottom"} */ (distances[0].zone);
}

function computeLeafPreviewRect(rect, placement) {
    if (placement === "left") {
        return { height: rect.height, width: Math.round(rect.width * 0.5), x: rect.x, y: rect.y };
    }
    if (placement === "right") {
        const halfWidth = Math.round(rect.width * 0.5);
        return {
            height: rect.height,
            width: rect.width - halfWidth,
            x: rect.x + halfWidth,
            y: rect.y,
        };
    }
    if (placement === "top") {
        return { height: Math.round(rect.height * 0.5), width: rect.width, x: rect.x, y: rect.y };
    }
    if (placement === "bottom") {
        const halfHeight = Math.round(rect.height * 0.5);
        return {
            height: rect.height - halfHeight,
            width: rect.width,
            x: rect.x,
            y: rect.y + halfHeight,
        };
    }
    return { ...rect };
}

function computeSubtreeMinSizeMap(root, constraints) {
    /** @type {Map<BspNode, { height: number, width: number }>} */
    const minSizeByNode = new Map();
    if (!root) {
        return minSizeByNode;
    }
    const defaultWidth = resolveNonNegativePx(constraints.minTileWidth, DEFAULT_MIN_TILE_WIDTH_PX);
    const defaultHeight = resolveNonNegativePx(
        constraints.minTileHeight,
        DEFAULT_MIN_TILE_HEIGHT_PX
    );
    const gapPx = resolveNonNegativePx(constraints.gapPx, DEFAULT_GAP_PX);
    const minSizeByWindowId = constraints.minSizeByWindowId ?? null;

    const visit = (node) => {
        if (node.type === "leaf") {
            const custom = minSizeByWindowId?.get(node.windowId) ?? null;
            const size = {
                height: Math.max(defaultHeight, resolveNonNegativePx(custom?.height, 0)),
                width: Math.max(defaultWidth, resolveNonNegativePx(custom?.width, 0)),
            };
            minSizeByNode.set(node, size);
            return size;
        }
        const firstMin = visit(node.first);
        const secondMin = visit(node.second);
        const size =
            node.axis === "column"
                ? {
                      height: firstMin.height + secondMin.height + gapPx,
                      width: Math.max(firstMin.width, secondMin.width),
                  }
                : {
                      height: Math.max(firstMin.height, secondMin.height),
                      width: firstMin.width + secondMin.width + gapPx,
                  };
        minSizeByNode.set(node, size);
        return size;
    };

    visit(root);
    return minSizeByNode;
}

function resolveNonNegativePx(value, fallback) {
    if (!Number.isFinite(value) || value < 0) {
        return fallback;
    }
    return Math.round(value);
}

function resolveRootPerimeterZone(localX, localY, stageClientRect) {
    const edgeBand = Math.min(
        DROP_ROOT_PERIMETER_PX,
        Math.floor(Math.min(stageClientRect.width, stageClientRect.height) * 0.08)
    );
    if (edgeBand <= 2) {
        return null;
    }
    const previewRatio = 0.28;
    if (localX <= edgeBand) {
        return {
            kind: "root",
            placement: "root-left",
            previewRect: {
                height: stageClientRect.height - 12,
                width: Math.round(stageClientRect.width * previewRatio),
                x: 6,
                y: 6,
            },
        };
    }
    if (localX >= stageClientRect.width - edgeBand) {
        const previewWidth = Math.round(stageClientRect.width * previewRatio);
        return {
            kind: "root",
            placement: "root-right",
            previewRect: {
                height: stageClientRect.height - 12,
                width: previewWidth,
                x: stageClientRect.width - previewWidth - 6,
                y: 6,
            },
        };
    }
    if (localY <= edgeBand) {
        return {
            kind: "root",
            placement: "root-top",
            previewRect: {
                height: Math.round(stageClientRect.height * previewRatio),
                width: stageClientRect.width - 12,
                x: 6,
                y: 6,
            },
        };
    }
    if (localY >= stageClientRect.height - edgeBand) {
        const previewHeight = Math.round(stageClientRect.height * previewRatio);
        return {
            kind: "root",
            placement: "root-bottom",
            previewRect: {
                height: previewHeight,
                width: stageClientRect.width - 12,
                x: 6,
                y: stageClientRect.height - previewHeight - 6,
            },
        };
    }
    return null;
}

function scoreDirectionalCandidate(origin, originCenterX, originCenterY, candidate, direction) {
    const candidateCenterX = candidate.x + candidate.width / 2;
    const candidateCenterY = candidate.y + candidate.height / 2;
    const horizontalOverlap =
        Math.min(origin.x + origin.width, candidate.x + candidate.width) -
        Math.max(origin.x, candidate.x);
    const verticalOverlap =
        Math.min(origin.y + origin.height, candidate.y + candidate.height) -
        Math.max(origin.y, candidate.y);

    if (direction === "right") {
        const edgeGap = candidate.x - (origin.x + origin.width);
        if (edgeGap < -2) {
            return null;
        }
        const primary = Math.max(0, edgeGap);
        const crossPenalty =
            verticalOverlap > 0 ? 0 : Math.abs(candidateCenterY - originCenterY) * 2;
        return primary * 10 + Math.abs(candidateCenterY - originCenterY) + crossPenalty;
    }
    if (direction === "left") {
        const edgeGap = origin.x - (candidate.x + candidate.width);
        if (edgeGap < -2) {
            return null;
        }
        const primary = Math.max(0, edgeGap);
        const crossPenalty =
            verticalOverlap > 0 ? 0 : Math.abs(candidateCenterY - originCenterY) * 2;
        return primary * 10 + Math.abs(candidateCenterY - originCenterY) + crossPenalty;
    }
    if (direction === "down") {
        const edgeGap = candidate.y - (origin.y + origin.height);
        if (edgeGap < -2) {
            return null;
        }
        const primary = Math.max(0, edgeGap);
        const crossPenalty =
            horizontalOverlap > 0 ? 0 : Math.abs(candidateCenterX - originCenterX) * 2;
        return primary * 10 + Math.abs(candidateCenterX - originCenterX) + crossPenalty;
    }
    if (direction === "up") {
        const edgeGap = origin.y - (candidate.y + candidate.height);
        if (edgeGap < -2) {
            return null;
        }
        const primary = Math.max(0, edgeGap);
        const crossPenalty =
            horizontalOverlap > 0 ? 0 : Math.abs(candidateCenterX - originCenterX) * 2;
        return primary * 10 + Math.abs(candidateCenterX - originCenterX) + crossPenalty;
    }
    return null;
}
