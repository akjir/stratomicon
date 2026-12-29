// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure DOM-free camera projection math, screen-radius scaling, and `O(1)` spatial-grid
 * hit-testing facade for the optional Core `app-graph` plugin.
 */

import {
    BASE_NODE_RADIUS,
    DEFAULT_PHYSICS_CONFIG,
    MAX_NODE_RADIUS,
    SPATIAL_GRID_CELL_SIZE,
    capturePinnedPositions,
    computeNodeRadius,
    createLayoutState,
    ensureSpatialHitGrid,
    hashGridCell,
    markLayoutPositionsDirty,
    reheatLayout,
    scatterLayoutNodes,
    setLayoutNodePosition,
    settleLayoutSynchronously,
    stepLayoutSimulation,
    syncLayoutWithViewModel,
    trimLayoutScratchBuffers,
    unpinAllLayoutNodes,
    updateLayoutPhysicsConfig,
} from "./graph_physics.js";

/** @typedef {import("./graph_physics.js").GraphLayoutState} GraphLayoutState */
/** @typedef {import("./graph_physics.js").GraphPhysicsConfig} GraphPhysicsConfig */
/** @typedef {import("./graph_physics.js").LayoutEdge} LayoutEdge */
/** @typedef {import("./graph_physics.js").LayoutNode} LayoutNode */

/**
 * @typedef {{
 *   x: number,
 *   y: number,
 *   zoom: number,
 * }} GraphCamera
 */

/**
 * @typedef {{
 *   height: number,
 *   width: number,
 * }} GraphViewport
 */

export {
    DEFAULT_PHYSICS_CONFIG,
    capturePinnedPositions,
    computeNodeRadius,
    createLayoutState,
    markLayoutPositionsDirty,
    reheatLayout,
    scatterLayoutNodes,
    setLayoutNodePosition,
    settleLayoutSynchronously,
    stepLayoutSimulation,
    syncLayoutWithViewModel,
    trimLayoutScratchBuffers,
    unpinAllLayoutNodes,
    updateLayoutPhysicsConfig,
};

export const MAX_CAMERA_ZOOM = 8.0;
export const MIN_CAMERA_ZOOM = 0.08;

const HIT_GRID_MAX_CELL_SPAN = 6;
const HIT_GRID_NODE_THRESHOLD = 64;
const HIT_PADDING_SCREEN_PX = 6;
const MAX_NODE_SCREEN_RADIUS_PX = 36;
const MIN_NODE_SCREEN_RADIUS_PX = 1.6;
const SCREEN_RADIUS_ZOOM_EXPONENT = 0.68;

/**
 * Maps a node's world radius into screen pixels using sublinear zoom scaling.
 * Zooming out preserves crisp hub hierarchy without giant overlapping disks, while zooming in
 * expands whitespace between nodes faster than circle diameter.
 * @param {number} worldRadius Node world radius from `computeNodeRadius`.
 * @param {number} zoom Active camera zoom factor.
 * @returns {number}
 */
export function computeNodeScreenRadius(worldRadius, zoom) {
    const safeZoom = Math.max(MIN_CAMERA_ZOOM, Number.isFinite(zoom) ? zoom : 1);
    const safeRadius = Number.isFinite(worldRadius)
        ? Math.max(1, worldRadius)
        : BASE_NODE_RADIUS;
    const scaled = safeRadius * Math.pow(safeZoom, SCREEN_RADIUS_ZOOM_EXPONENT);
    return Math.max(MIN_NODE_SCREEN_RADIUS_PX, Math.min(MAX_NODE_SCREEN_RADIUS_PX, scaled));
}

/**
 * Creates a default centered camera state.
 * @returns {GraphCamera}
 */
export function createInitialCamera() {
    return { x: 0, y: 0, zoom: 1 };
}

/**
 * Computes a fitted camera framing all current layout nodes cleanly inside `viewport`.
 * @param {GraphLayoutState} layout Active layout state.
 * @param {GraphViewport} viewport Viewport CSS dimensions.
 * @param {number} [paddingPx] Margin around the graph bounds in screen pixels.
 * @returns {GraphCamera}
 */
export function fitCameraToBounds(layout, viewport, paddingPx = 48) {
    if (layout.nodes.length === 0 || viewport.width <= 0 || viewport.height <= 0) {
        return createInitialCamera();
    }
    let minX = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;

    for (const node of layout.nodes) {
        minX = Math.min(minX, node.x - node.radius);
        maxX = Math.max(maxX, node.x + node.radius);
        minY = Math.min(minY, node.y - node.radius);
        maxY = Math.max(maxY, node.y + node.radius);
    }

    const spanX = Math.max(96, maxX - minX);
    const spanY = Math.max(96, maxY - minY);
    const usableWidth = Math.max(40, viewport.width - paddingPx * 2);
    const usableHeight = Math.max(40, viewport.height - paddingPx * 2);
    const rawZoom = Math.min(usableWidth / spanX, usableHeight / spanY);
    const clampedZoom = Math.max(MIN_CAMERA_ZOOM, Math.min(1.25, rawZoom));

    return {
        x: (minX + maxX) * 0.5,
        y: (minY + maxY) * 0.5,
        zoom: clampedZoom,
    };
}

/**
 * Finds the topmost node hit by a screen-space pointer coordinate, or `null` on empty canvas.
 * Uses the versioned spatial hash grid for `O(1)` expected lookup on larger graphs while matching
 * `computeNodeScreenRadius` so clicks align with drawn circles at every zoom level.
 * @param {GraphLayoutState} layout Active layout state.
 * @param {GraphCamera} camera Active camera.
 * @param {GraphViewport} viewport Viewport dimensions.
 * @param {number} screenX Pointer X relative to canvas.
 * @param {number} screenY Pointer Y relative to canvas.
 * @param {string | null} [preferredNodeId] Optional hovered/selected node prioritized on overlap.
 * @returns {LayoutNode | null}
 */
export function hitTestNode(
    layout,
    camera,
    viewport,
    screenX,
    screenY,
    preferredNodeId = null
) {
    const nodes = layout.nodes;
    const nodeCount = nodes.length;
    if (nodeCount === 0 || !Number.isFinite(screenX) || !Number.isFinite(screenY)) {
        return null;
    }

    const safeZoom = Math.max(MIN_CAMERA_ZOOM, Number.isFinite(camera.zoom) ? camera.zoom : 1);
    const worldPoint = screenToWorld(camera, viewport, screenX, screenY);
    const screenMarginWorld = HIT_PADDING_SCREEN_PX / safeZoom;
    const maxHitRadiusWorld =
        computeNodeScreenRadius((MAX_NODE_RADIUS + 2.0) * 1.6, safeZoom) / safeZoom +
        screenMarginWorld;
    const cellSpan = Math.ceil(maxHitRadiusWorld / SPATIAL_GRID_CELL_SIZE);

    if (nodeCount <= HIT_GRID_NODE_THRESHOLD || cellSpan > HIT_GRID_MAX_CELL_SPAN) {
        return scanHitTestLinear(
            nodes,
            worldPoint.x,
            worldPoint.y,
            safeZoom,
            screenMarginWorld,
            preferredNodeId
        );
    }

    const scratch = ensureSpatialHitGrid(layout);
    const gridHeads = scratch.gridHeads;
    const gridNext = scratch.gridNext;
    const gridCellX = scratch.gridCellX;
    const gridCellY = scratch.gridCellY;
    const invCellSize = 1 / SPATIAL_GRID_CELL_SIZE;
    const centerCellX = Math.floor(worldPoint.x * invCellSize);
    const centerCellY = Math.floor(worldPoint.y * invCellSize);

    /** @type {LayoutNode | null} */
    let bestNode = null;
    let bestScore = Number.POSITIVE_INFINITY;

    for (let offsetY = -cellSpan; offsetY <= cellSpan; offsetY += 1) {
        const probeCellY = centerCellY + offsetY;
        for (let offsetX = -cellSpan; offsetX <= cellSpan; offsetX += 1) {
            const probeCellX = centerCellX + offsetX;
            const bucket = hashGridCell(probeCellX, probeCellY);
            let nodeIndex = gridHeads[bucket];
            while (nodeIndex !== -1) {
                if (gridCellX[nodeIndex] === probeCellX && gridCellY[nodeIndex] === probeCellY) {
                    const node = nodes[nodeIndex];
                    const score = evaluateNodeHitScore(
                        node,
                        worldPoint.x,
                        worldPoint.y,
                        safeZoom,
                        screenMarginWorld,
                        preferredNodeId
                    );
                    if (score < bestScore) {
                        bestScore = score;
                        bestNode = node;
                    }
                }
                nodeIndex = gridNext[nodeIndex];
            }
        }
    }
    return bestNode;
}

/**
 * Projects a screen-space canvas coordinate into world coordinates.
 * @param {GraphCamera} camera Active camera.
 * @param {GraphViewport} viewport Viewport dimensions.
 * @param {number} screenX Canvas-relative screen X.
 * @param {number} screenY Canvas-relative screen Y.
 * @returns {{ x: number, y: number }}
 */
export function screenToWorld(camera, viewport, screenX, screenY) {
    const safeZoom = Math.max(MIN_CAMERA_ZOOM, Number.isFinite(camera.zoom) ? camera.zoom : 1);
    return {
        x: (screenX - viewport.width * 0.5) / safeZoom + camera.x,
        y: (screenY - viewport.height * 0.5) / safeZoom + camera.y,
    };
}

/**
 * Projects a world coordinate into screen-space canvas pixels.
 * @param {GraphCamera} camera Active camera.
 * @param {GraphViewport} viewport Viewport dimensions.
 * @param {number} worldX World X coordinate.
 * @param {number} worldY World Y coordinate.
 * @returns {{ x: number, y: number }}
 */
export function worldToScreen(camera, viewport, worldX, worldY) {
    return {
        x: (worldX - camera.x) * camera.zoom + viewport.width * 0.5,
        y: (worldY - camera.y) * camera.zoom + viewport.height * 0.5,
    };
}

/**
 * Zooms the camera by `factor` while keeping the world point under `(screenX, screenY)` fixed.
 * @param {GraphCamera} camera Camera mutated in place.
 * @param {GraphViewport} viewport Viewport dimensions.
 * @param {number} screenX Anchor screen X.
 * @param {number} screenY Anchor screen Y.
 * @param {number} factor Multiplicative zoom factor (`> 1` zooms in).
 * @returns {GraphCamera}
 */
export function zoomCameraAtScreenPoint(camera, viewport, screenX, screenY, factor) {
    const beforeWorld = screenToWorld(camera, viewport, screenX, screenY);
    const nextZoom = Math.max(MIN_CAMERA_ZOOM, Math.min(MAX_CAMERA_ZOOM, camera.zoom * factor));
    camera.zoom = nextZoom;
    const afterWorld = screenToWorld(camera, viewport, screenX, screenY);
    camera.x += beforeWorld.x - afterWorld.x;
    camera.y += beforeWorld.y - afterWorld.y;
    return camera;
}

/**
 * Evaluates a candidate node's hit priority score, returning `Infinity` on miss.
 * @param {LayoutNode} node Candidate layout node.
 * @param {number} worldX Pointer world X.
 * @param {number} worldY Pointer world Y.
 * @param {number} safeZoom Clamped camera zoom.
 * @param {number} screenMarginWorld Hit padding converted to world units.
 * @param {string | null} preferredNodeId Preferred node prioritized on overlap.
 * @returns {number}
 */
function evaluateNodeHitScore(node, worldX, worldY, safeZoom, screenMarginWorld, preferredNodeId) {
    const deltaX = worldX - node.x;
    const deltaY = worldY - node.y;
    const visualRadiusWorld = computeNodeScreenRadius(node.radius, safeZoom) / safeZoom;
    const hitRadius = visualRadiusWorld + screenMarginWorld;
    const distanceSquared = deltaX * deltaX + deltaY * deltaY;
    if (distanceSquared > hitRadius * hitRadius) {
        return Number.POSITIVE_INFINITY;
    }
    const priorityBonus = node.id === preferredNodeId ? -1000 : node.isCenter ? -100 : 0;
    return distanceSquared + priorityBonus;
}

/**
 * Linear hit-test fallback used for small graphs (`<= 64` nodes) or extreme zoom spans.
 * @param {ReadonlyArray<LayoutNode>} nodes Active layout nodes.
 * @param {number} worldX Pointer world X.
 * @param {number} worldY Pointer world Y.
 * @param {number} safeZoom Clamped camera zoom.
 * @param {number} screenMarginWorld Hit padding converted to world units.
 * @param {string | null} preferredNodeId Preferred node prioritized on overlap.
 * @returns {LayoutNode | null}
 */
function scanHitTestLinear(nodes, worldX, worldY, safeZoom, screenMarginWorld, preferredNodeId) {
    /** @type {LayoutNode | null} */
    let bestNode = null;
    let bestScore = Number.POSITIVE_INFINITY;

    for (const node of nodes) {
        const score = evaluateNodeHitScore(
            node,
            worldX,
            worldY,
            safeZoom,
            screenMarginWorld,
            preferredNodeId
        );
        if (score < bestScore) {
            bestScore = score;
            bestNode = node;
        }
    }
    return bestNode;
}
