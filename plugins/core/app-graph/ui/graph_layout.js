// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure DOM-free damped force-directed layout engine, flat typed-array Barnes-Hut quadtree
 * repulsion solver, `O(N)` spatial-hash collision resolver, camera projection math, and
 * screen-radius-aligned hit-testing for the optional Core `app-graph` plugin.
 */

/** @typedef {import("./graph_model.js").GraphViewNode} GraphViewNode */

/**
 * @typedef {{
 *   degree: number,
 *   hopDistance: number | null,
 *   id: string,
 *   isCenter: boolean,
 *   isOrphan: boolean,
 *   pinned: boolean,
 *   radius: number,
 *   velocityX: number,
 *   velocityY: number,
 *   x: number,
 *   y: number,
 * }} LayoutNode
 */

/**
 * @typedef {{
 *   sourceIndex: number,
 *   targetIndex: number,
 *   weight: number,
 * }} LayoutEdge
 */

/**
 * Reusable flat typed-array scratch buffers avoiding per-frame GC allocations during
 * Barnes-Hut repulsion and uniform spatial-hash collision passes.
 * @typedef {{
 *   gridCellX: Int32Array,
 *   gridCellY: Int32Array,
 *   gridHeads: Int32Array,
 *   gridNext: Int32Array,
 *   qtCapacity: number,
 *   qtCenterX: Float64Array,
 *   qtCenterY: Float64Array,
 *   qtChildren: Int32Array,
 *   qtHalfSize: Float64Array,
 *   qtMass: Float64Array,
 *   qtNodeIndex: Int32Array,
 *   qtOriginX: Float64Array,
 *   qtOriginY: Float64Array,
 *   qtStack: Int32Array,
 * }} LayoutScratchBuffers
 */

/**
 * @typedef {{
 *   alpha: number,
 *   edgeHashHigh: number,
 *   edgeHashLow: number,
 *   edges: Array<LayoutEdge>,
 *   mode: "global" | "local",
 *   nodeIndexById: Map<string, number>,
 *   nodes: Array<LayoutNode>,
 *   paused: boolean,
 *   scratch: LayoutScratchBuffers | null,
 *   settled: boolean,
 * }} GraphLayoutState
 */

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

export const MAX_CAMERA_ZOOM = 8.0;
export const MIN_CAMERA_ZOOM = 0.08;

const ALPHA_DECAY = 0.024;
const ALPHA_MIN = 0.01;
const BARNES_HUT_THETA_SQ = 0.72 * 0.72;
const BARNES_HUT_THRESHOLD = 128;
const BASE_NODE_RADIUS = 3.0;
const CENTER_GRAVITY = 0.015;
const COLLISION_GAP = 14;
const COLLISION_STRENGTH = 0.45;
const GOLDEN_ANGLE_RADIANS = Math.PI * (3 - Math.sqrt(5));
const GRID_TABLE_MASK = 4095;
const GRID_TABLE_SIZE = 4096;
const HIT_PADDING_SCREEN_PX = 6;
const LINK_DISTANCE_BASE = 62;
const LINK_STRENGTH_BASE = 0.24;
const LOCAL_HOP_RING_STEP = 135;
const LOCAL_RING_BIAS_STRENGTH = 0.07;
const MAX_COLLISION_CELL_PROBES = 48;
const MAX_NODE_RADIUS = 14.5;
const MAX_NODE_SCREEN_RADIUS_PX = 26;
const MAX_NODE_SPEED = 48;
const MAX_QUADTREE_DEPTH = 14;
const MIN_NODE_SCREEN_RADIUS_PX = 1.6;
const ORPHAN_GRAVITY = 0.01;
const REPULSION_SOFTENING_SQ = 36;
const REPULSION_STRENGTH = 52;
const SCREEN_RADIUS_ZOOM_EXPONENT = 0.68;
const VELOCITY_DAMPING = 0.74;
const VELOCITY_SETTLE_EPSILON = 0.08;

/**
 * Computes the visual world radius for a node based on link degree and center status.
 * Uses compact base sizing with clear hub hierarchy so dense vaults stay readable.
 * @param {Pick<GraphViewNode, "degree" | "isCenter">} node Node metrics.
 * @returns {number}
 */
export function computeNodeRadius(node) {
    const degreeBoost = Math.min(
        MAX_NODE_RADIUS - BASE_NODE_RADIUS,
        Math.sqrt(Math.max(0, node.degree)) * 1.15
    );
    const centerBoost = node.isCenter ? 2.0 : 0;
    return BASE_NODE_RADIUS + degreeBoost + centerBoost;
}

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
 * Creates an empty layout simulation state.
 * @param {"global" | "local"} [mode] Active graph mode.
 * @returns {GraphLayoutState}
 */
export function createLayoutState(mode = "global") {
    return {
        alpha: 0,
        edgeHashHigh: 0,
        edgeHashLow: 0,
        edges: [],
        mode,
        nodeIndexById: new Map(),
        nodes: [],
        paused: false,
        scratch: null,
        settled: true,
    };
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
 * Matches `computeNodeScreenRadius` so clicks align with drawn circles at every zoom level.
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
    const safeZoom = Math.max(MIN_CAMERA_ZOOM, Number.isFinite(camera.zoom) ? camera.zoom : 1);
    const worldPoint = screenToWorld(camera, viewport, screenX, screenY);
    const screenMarginWorld = HIT_PADDING_SCREEN_PX / safeZoom;
    /** @type {LayoutNode | null} */
    let bestNode = null;
    let bestScore = Number.POSITIVE_INFINITY;

    for (const node of layout.nodes) {
        const deltaX = worldPoint.x - node.x;
        const deltaY = worldPoint.y - node.y;
        const visualRadiusWorld = computeNodeScreenRadius(node.radius, safeZoom) / safeZoom;
        const hitRadius = visualRadiusWorld + screenMarginWorld;
        const distanceSquared = deltaX * deltaX + deltaY * deltaY;
        if (distanceSquared > hitRadius * hitRadius) {
            continue;
        }
        const priorityBonus =
            node.id === preferredNodeId ? -1000 : node.isCenter ? -100 : 0;
        const score = distanceSquared + priorityBonus;
        if (score < bestScore) {
            bestScore = score;
            bestNode = node;
        }
    }
    return bestNode;
}

/**
 * Reheats the layout simulation so active forces smoothly reposition nodes after interaction.
 * @param {GraphLayoutState} layout Active layout state.
 * @param {number} [targetAlpha] Minimum alpha heat to apply.
 */
export function reheatLayout(layout, targetAlpha = 0.45) {
    if (layout.nodes.length === 0) {
        layout.alpha = 0;
        layout.settled = true;
        return;
    }
    layout.alpha = Math.max(layout.alpha, Math.min(1, targetAlpha));
    layout.settled = false;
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
 * Runs a bounded synchronous simulation settle loop for reduced-motion mode, initial warmup,
 * and deterministic tests while respecting `draggedNodeId`.
 * @param {GraphLayoutState} layout Active layout state.
 * @param {number} [maxTicks] Maximum number of physics ticks.
 * @param {string | null} [draggedNodeId] Currently dragged node exempted from integration.
 * @returns {number} Number of ticks executed before settling.
 */
export function settleLayoutSynchronously(layout, maxTicks = 120, draggedNodeId = null) {
    const previousPaused = layout.paused;
    layout.paused = false;
    let ticksExecuted = 0;
    while (!layout.settled && ticksExecuted < maxTicks) {
        stepLayoutSimulation(layout, 1 / 60, draggedNodeId);
        ticksExecuted += 1;
    }
    layout.paused = previousPaused;
    return ticksExecuted;
}

/**
 * Advances the damped force-directed layout by one bounded tick.
 * Returns `true` when positions changed and the canvas should be redrawn.
 * @param {GraphLayoutState} layout Active layout state.
 * @param {number} [deltaSeconds] Frame delta in seconds (clamped for stability).
 * @param {string | null} [draggedNodeId] Currently dragged node ID exempted from velocity integration.
 * @returns {boolean}
 */
export function stepLayoutSimulation(layout, deltaSeconds = 1 / 60, draggedNodeId = null) {
    if (layout.paused || layout.settled || layout.nodes.length === 0) {
        return false;
    }

    const nodeCount = layout.nodes.length;
    const stepScale = Math.max(0.4, Math.min(1.8, deltaSeconds * 60));
    const stepFactor = layout.alpha * stepScale;

    if (nodeCount <= BARNES_HUT_THRESHOLD) {
        applyExactRepulsionForces(layout.nodes, stepFactor);
    } else {
        const scratch = ensureScratchBuffers(layout, nodeCount);
        applyBarnesHutRepulsionForces(layout.nodes, scratch, stepFactor);
    }

    applyEdgeSpringForces(layout.nodes, layout.edges, stepFactor);
    applyGravityAndRingForces(layout.nodes, layout.mode, stepFactor);
    applySpatialCollisionForces(layout, stepFactor);

    let maxSpeedSquared = 0;
    const maxSpeedSquaredLimit = MAX_NODE_SPEED * MAX_NODE_SPEED;
    for (const node of layout.nodes) {
        if (node.pinned || node.id === draggedNodeId) {
            node.velocityX = 0;
            node.velocityY = 0;
            continue;
        }
        node.velocityX *= VELOCITY_DAMPING;
        node.velocityY *= VELOCITY_DAMPING;

        const speedSquared = node.velocityX * node.velocityX + node.velocityY * node.velocityY;
        if (speedSquared > maxSpeedSquaredLimit) {
            const scale = MAX_NODE_SPEED / Math.sqrt(speedSquared);
            node.velocityX *= scale;
            node.velocityY *= scale;
        }
        node.x += node.velocityX * stepScale;
        node.y += node.velocityY * stepScale;
        if (speedSquared > maxSpeedSquared) {
            maxSpeedSquared = speedSquared;
        }
    }

    layout.alpha = Math.max(0, layout.alpha * (1 - ALPHA_DECAY * stepScale));
    if (
        layout.alpha < ALPHA_MIN &&
        maxSpeedSquared < VELOCITY_SETTLE_EPSILON * VELOCITY_SETTLE_EPSILON
    ) {
        layout.alpha = 0;
        layout.settled = true;
    }
    return true;
}

/**
 * Reconciles the layout simulation with an updated set of visible nodes and edges, preserving
 * coordinates and pin flags for surviving nodes while deterministically seeding new arrivals.
 * @param {GraphLayoutState} layout Layout state mutated in place.
 * @param {ReadonlyArray<GraphViewNode>} viewNodes Visible graph nodes.
 * @param {ReadonlyArray<LinkGraphEdge>} viewEdges Visible graph edges.
 * @param {"global" | "local"} mode Active graph mode.
 * @param {{ preservePositions?: boolean }} [options] Reconciliation options.
 * @returns {{ topologyChanged: boolean }}
 */
export function syncLayoutWithViewModel(
    layout,
    viewNodes,
    viewEdges,
    mode,
    options = {}
) {
    const preservePositions = options.preservePositions !== false && layout.mode === mode;
    /** @type {Map<string, LayoutNode>} */
    const previousById = new Map();
    if (preservePositions) {
        for (const existingNode of layout.nodes) {
            previousById.set(existingNode.id, existingNode);
        }
    }

    const previousEdgeCount = layout.edges.length;
    const previousEdgeHashLow = layout.edgeHashLow;
    const previousEdgeHashHigh = layout.edgeHashHigh;

    /** @type {Array<LayoutNode>} */
    const nextNodes = [];
    /** @type {Map<string, number>} */
    const nextIndexById = new Map();
    let structureChanged = !preservePositions || viewNodes.length !== layout.nodes.length;

    /** @type {Map<number, number>} */
    const ringCounters = new Map();
    /** @type {Map<number, number>} */
    const ringTotals = new Map();
    let connectedTotal = 0;
    let connectedSlot = 0;
    if (mode === "local") {
        for (const node of viewNodes) {
            const ringKey = node.isCenter ? 0 : Math.max(1, node.hopDistance ?? 1);
            ringTotals.set(ringKey, (ringTotals.get(ringKey) ?? 0) + 1);
        }
    } else {
        for (const node of viewNodes) {
            if (!node.isOrphan) {
                connectedTotal += 1;
            }
        }
    }

    for (let index = 0; index < viewNodes.length; index += 1) {
        const viewNode = viewNodes[index];
        const previous = previousById.get(viewNode.id);
        const radius = computeNodeRadius(viewNode);

        let x = 0;
        let y = 0;
        let velocityX = 0;
        let velocityY = 0;
        let pinned = false;

        if (previous) {
            x = previous.x;
            y = previous.y;
            velocityX = previous.velocityX;
            velocityY = previous.velocityY;
            pinned = previous.pinned;
        } else {
            structureChanged = true;
            const seeded = seedInitialNodePosition(
                viewNode,
                index,
                connectedSlot,
                connectedTotal,
                mode,
                ringCounters,
                ringTotals
            );
            x = seeded.x;
            y = seeded.y;
        }
        if (!viewNode.isOrphan) {
            connectedSlot += 1;
        }

        nextIndexById.set(viewNode.id, nextNodes.length);
        nextNodes.push({
            degree: viewNode.degree,
            hopDistance: viewNode.hopDistance,
            id: viewNode.id,
            isCenter: viewNode.isCenter,
            isOrphan: viewNode.isOrphan,
            pinned,
            radius,
            velocityX,
            velocityY,
            x,
            y,
        });
    }

    /** @type {Array<LayoutEdge>} */
    const nextEdges = [];
    let hashLow = 2166136261;
    let hashHigh = 0x811c9dc5 ^ 0x9e3779b9;
    for (const edge of viewEdges) {
        const sourceIndex = nextIndexById.get(edge.sourceId);
        const targetIndex = nextIndexById.get(edge.targetId);
        if (sourceIndex === undefined || targetIndex === undefined || sourceIndex === targetIndex) {
            continue;
        }
        nextEdges.push({
            sourceIndex,
            targetIndex,
            weight: edge.weight,
        });
        hashLow = foldEdgeIntoHash(hashLow, edge.sourceId, edge.targetId, edge.weight, 16777619);
        hashHigh = foldEdgeIntoHash(hashHigh, edge.targetId, edge.sourceId, edge.weight, 2246822519);
    }

    layout.mode = mode;
    layout.nodes = nextNodes;
    layout.nodeIndexById = nextIndexById;
    layout.edges = nextEdges;
    layout.edgeHashLow = hashLow >>> 0;
    layout.edgeHashHigh = hashHigh >>> 0;

    const topologyChanged =
        structureChanged ||
        previousEdgeCount !== nextEdges.length ||
        previousEdgeHashLow !== layout.edgeHashLow ||
        previousEdgeHashHigh !== layout.edgeHashHigh;

    if (nextNodes.length === 0) {
        layout.alpha = 0;
        layout.settled = true;
    } else if (topologyChanged) {
        reheatLayout(layout, preservePositions ? 0.55 : 0.95);
    }

    return { topologyChanged };
}

/**
 * Releases reusable typed-array scratch buffers held by `layout` during memory trims.
 * @param {GraphLayoutState} layout Layout state.
 */
export function trimLayoutScratchBuffers(layout) {
    layout.scratch = null;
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
 * Allocates one flat quadtree cell inside `scratch`, growing typed arrays dynamically if full.
 * @param {LayoutScratchBuffers} scratch Reusable scratch buffers.
 * @param {number} cellIndex Index to allocate.
 * @param {number} originX Cell center X.
 * @param {number} originY Cell center Y.
 * @param {number} halfSize Cell half-width.
 */
function allocateQuadtreeCell(scratch, cellIndex, originX, originY, halfSize) {
    if (cellIndex >= scratch.qtCapacity) {
        growQuadtreeBuffers(scratch, Math.max(scratch.qtCapacity * 2, cellIndex + 64));
    }
    scratch.qtOriginX[cellIndex] = originX;
    scratch.qtOriginY[cellIndex] = originY;
    scratch.qtHalfSize[cellIndex] = halfSize;
    scratch.qtCenterX[cellIndex] = 0;
    scratch.qtCenterY[cellIndex] = 0;
    scratch.qtMass[cellIndex] = 0;
    scratch.qtNodeIndex[cellIndex] = -1;
    const base = cellIndex * 4;
    scratch.qtChildren[base] = -1;
    scratch.qtChildren[base + 1] = -1;
    scratch.qtChildren[base + 2] = -1;
    scratch.qtChildren[base + 3] = -1;
}

/**
 * Applies `O(N log N)` inverse-distance (`1/d`) Barnes-Hut repulsion using flat typed arrays
 * with zero per-frame JS object allocations and no inner-loop `Math.sqrt`.
 * @param {Array<LayoutNode>} nodes Active layout nodes.
 * @param {LayoutScratchBuffers} scratch Reusable typed-array buffers.
 * @param {number} stepFactor Combined alpha and frame delta factor.
 */
function applyBarnesHutRepulsionForces(nodes, scratch, stepFactor) {
    const cellCount = buildFlatQuadtree(nodes, scratch);
    if (cellCount <= 0) {
        return;
    }

    const qtCenterX = scratch.qtCenterX;
    const qtCenterY = scratch.qtCenterY;
    const qtHalfSize = scratch.qtHalfSize;
    const qtMass = scratch.qtMass;
    const qtNodeIndex = scratch.qtNodeIndex;
    const qtChildren = scratch.qtChildren;
    let stack = scratch.qtStack;

    const repulsionBase = REPULSION_STRENGTH * stepFactor;

    for (let nodeIndex = 0; nodeIndex < nodes.length; nodeIndex += 1) {
        const node = nodes[nodeIndex];
        let stackTop = 0;
        stack[stackTop] = 0;
        stackTop += 1;

        while (stackTop > 0) {
            stackTop -= 1;
            const cellIndex = stack[stackTop];
            const mass = qtMass[cellIndex];
            if (mass === 0) {
                continue;
            }
            const childBase = cellIndex * 4;
            const hasChildren =
                qtChildren[childBase] !== -1 ||
                qtChildren[childBase + 1] !== -1 ||
                qtChildren[childBase + 2] !== -1 ||
                qtChildren[childBase + 3] !== -1;

            if (!hasChildren && mass === 1 && qtNodeIndex[cellIndex] === nodeIndex) {
                continue;
            }

            let deltaX = node.x - qtCenterX[cellIndex];
            let deltaY = node.y - qtCenterY[cellIndex];
            let distanceSquared = deltaX * deltaX + deltaY * deltaY;

            if (!hasChildren && distanceSquared < 1e-6) {
                // Coincident multi-node leaf at MAX_QUADTREE_DEPTH: deterministic radial nudge.
                const angle = hashIdToAngle(node.id) + nodeIndex * 0.6180339;
                deltaX = Math.cos(angle) * 0.75;
                deltaY = Math.sin(angle) * 0.75;
                distanceSquared = deltaX * deltaX + deltaY * deltaY;
            }

            const width = qtHalfSize[cellIndex] * 2;
            if (!hasChildren || (width * width) < BARNES_HUT_THETA_SQ * (distanceSquared + REPULSION_SOFTENING_SQ)) {
                const effectiveMass = !hasChildren && qtNodeIndex[cellIndex] === nodeIndex ? mass - 1 : mass;
                if (effectiveMass > 0) {
                    const invDistSq = (repulsionBase * effectiveMass) / (distanceSquared + REPULSION_SOFTENING_SQ);
                    node.velocityX += deltaX * invDistSq;
                    node.velocityY += deltaY * invDistSq;
                }
            } else {
                if (stackTop + 4 >= stack.length) {
                    const grown = new Int32Array(stack.length * 2);
                    grown.set(stack);
                    scratch.qtStack = grown;
                    stack = grown;
                }
                for (let quadrant = 0; quadrant < 4; quadrant += 1) {
                    const childCell = qtChildren[childBase + quadrant];
                    if (childCell !== -1) {
                        stack[stackTop] = childCell;
                        stackTop += 1;
                    }
                }
            }
        }
    }
}

/**
 * Applies degree-normalized, degree-weighted Hooke spring forces along all visible edges so hubs
 * remain stable while leaf clusters radiate cleanly into constellations and dandelion spokes.
 * @param {Array<LayoutNode>} nodes Active layout nodes.
 * @param {ReadonlyArray<LayoutEdge>} edges Active layout edges.
 * @param {number} stepFactor Combined alpha and frame delta factor.
 */
function applyEdgeSpringForces(nodes, edges, stepFactor) {
    for (const edge of edges) {
        const sourceNode = nodes[edge.sourceIndex];
        const targetNode = nodes[edge.targetIndex];
        let deltaX = targetNode.x - sourceNode.x;
        let deltaY = targetNode.y - sourceNode.y;
        let distance = Math.sqrt(deltaX * deltaX + deltaY * deltaY);
        if (distance < 0.01) {
            const angle = hashIdToAngle(sourceNode.id);
            deltaX = Math.cos(angle) * 0.5;
            deltaY = Math.sin(angle) * 0.5;
            distance = 0.5;
        }

        const restLength =
            LINK_DISTANCE_BASE + (sourceNode.radius + targetNode.radius) * 1.8;
        const minDegree = Math.max(1, Math.min(sourceNode.degree, targetNode.degree));
        const degreeScale = 1 / Math.pow(minDegree, 0.72);
        const weightBoost = 1 + Math.min(0.45, Math.log2(Math.max(1, edge.weight)) * 0.16);
        const displacement = distance - restLength;
        const force = displacement * LINK_STRENGTH_BASE * degreeScale * weightBoost * stepFactor;
        const impulseX = (deltaX / distance) * force;
        const impulseY = (deltaY / distance) * force;

        const sourceDegree = Math.max(1, sourceNode.degree);
        const targetDegree = Math.max(1, targetNode.degree);
        const sourceShare = Math.max(
            0.12,
            Math.min(0.88, targetDegree / (sourceDegree + targetDegree))
        );
        const targetShare = 1 - sourceShare;

        sourceNode.velocityX += impulseX * sourceShare;
        sourceNode.velocityY += impulseY * sourceShare;
        targetNode.velocityX -= impulseX * targetShare;
        targetNode.velocityY -= impulseY * targetShare;
    }
}

/**
 * Applies exact `O(N^2)` inverse-distance (`1/d`) pairwise repulsion for small graphs (`N <= 128`).
 * @param {Array<LayoutNode>} nodes Active layout nodes.
 * @param {number} stepFactor Combined alpha and frame delta factor.
 */
function applyExactRepulsionForces(nodes, stepFactor) {
    const repulsionBase = REPULSION_STRENGTH * stepFactor;
    for (let firstIndex = 0; firstIndex < nodes.length; firstIndex += 1) {
        const firstNode = nodes[firstIndex];
        for (let secondIndex = firstIndex + 1; secondIndex < nodes.length; secondIndex += 1) {
            const secondNode = nodes[secondIndex];
            let deltaX = secondNode.x - firstNode.x;
            let deltaY = secondNode.y - firstNode.y;
            let distanceSquared = deltaX * deltaX + deltaY * deltaY;
            if (distanceSquared < 1e-6) {
                const angle = hashIdToAngle(firstNode.id) + secondIndex * 0.6180339;
                deltaX = Math.cos(angle) * 0.75;
                deltaY = Math.sin(angle) * 0.75;
                distanceSquared = deltaX * deltaX + deltaY * deltaY;
            }
            const invDistSq = repulsionBase / (distanceSquared + REPULSION_SOFTENING_SQ);
            const impulseX = deltaX * invDistSq;
            const impulseY = deltaY * invDistSq;
            firstNode.velocityX -= impulseX;
            firstNode.velocityY -= impulseY;
            secondNode.velocityX += impulseX;
            secondNode.velocityY += impulseY;
        }
    }
}

/**
 * Applies gentle scale-invariant centering gravity and optional concentric local hop-ring guidance.
 * @param {Array<LayoutNode>} nodes Active layout nodes.
 * @param {"global" | "local"} mode Active graph mode.
 * @param {number} stepFactor Combined alpha and frame delta factor.
 */
function applyGravityAndRingForces(nodes, mode, stepFactor) {
    for (const node of nodes) {
        if (mode === "local" && node.isCenter) {
            node.velocityX += -node.x * 0.22 * stepFactor;
            node.velocityY += -node.y * 0.22 * stepFactor;
            continue;
        }

        if (mode === "local" && node.hopDistance !== null && node.hopDistance > 0) {
            const desiredRadius = node.hopDistance * LOCAL_HOP_RING_STEP;
            const currentRadius = Math.sqrt(node.x * node.x + node.y * node.y) || 0.01;
            const radialDelta = desiredRadius - currentRadius;
            const radialForce = radialDelta * LOCAL_RING_BIAS_STRENGTH * stepFactor;
            node.velocityX += (node.x / currentRadius) * radialForce;
            node.velocityY += (node.y / currentRadius) * radialForce;
            continue;
        }

        const pull = (node.isOrphan ? ORPHAN_GRAVITY : CENTER_GRAVITY) * stepFactor;
        node.velocityX += -node.x * pull;
        node.velocityY += -node.y * pull;
    }
}

/**
 * Resolves overlapping node circles across all graph sizes in `O(N)` expected time via a
 * reusable uniform spatial hash grid.
 * @param {GraphLayoutState} layout Active layout state.
 * @param {number} stepFactor Combined alpha and frame delta factor.
 */
function applySpatialCollisionForces(layout, stepFactor) {
    const nodes = layout.nodes;
    const nodeCount = nodes.length;
    if (nodeCount < 2) {
        return;
    }

    const scratch = ensureScratchBuffers(layout, nodeCount);
    const gridHeads = scratch.gridHeads;
    const gridNext = scratch.gridNext;
    const gridCellX = scratch.gridCellX;
    const gridCellY = scratch.gridCellY;
    gridHeads.fill(-1);

    const cellSize = MAX_NODE_RADIUS * 2 + COLLISION_GAP;
    const invCellSize = 1 / cellSize;

    for (let index = 0; index < nodeCount; index += 1) {
        const node = nodes[index];
        const cellX = Math.floor(node.x * invCellSize);
        const cellY = Math.floor(node.y * invCellSize);
        gridCellX[index] = cellX;
        gridCellY[index] = cellY;
        const bucket = hashGridCell(cellX, cellY);
        gridNext[index] = gridHeads[bucket];
        gridHeads[bucket] = index;
    }

    const strength = COLLISION_STRENGTH * stepFactor;
    for (let firstIndex = 0; firstIndex < nodeCount; firstIndex += 1) {
        const firstNode = nodes[firstIndex];
        const baseCellX = gridCellX[firstIndex];
        const baseCellY = gridCellY[firstIndex];

        for (let offsetY = -1; offsetY <= 1; offsetY += 1) {
            const neighborCellY = baseCellY + offsetY;
            for (let offsetX = -1; offsetX <= 1; offsetX += 1) {
                const neighborCellX = baseCellX + offsetX;
                const bucket = hashGridCell(neighborCellX, neighborCellY);
                let secondIndex = gridHeads[bucket];
                let probes = 0;
                while (secondIndex !== -1 && probes < MAX_COLLISION_CELL_PROBES) {
                    probes += 1;
                    if (
                        secondIndex > firstIndex &&
                        gridCellX[secondIndex] === neighborCellX &&
                        gridCellY[secondIndex] === neighborCellY
                    ) {
                        const secondNode = nodes[secondIndex];
                        let deltaX = secondNode.x - firstNode.x;
                        let deltaY = secondNode.y - firstNode.y;
                        const minDistance = firstNode.radius + secondNode.radius + COLLISION_GAP;
                        const distanceSquared = deltaX * deltaX + deltaY * deltaY;
                        if (distanceSquared < minDistance * minDistance) {
                            let distance = Math.sqrt(distanceSquared);
                            if (distance < 0.01) {
                                const angle = hashIdToAngle(firstNode.id) + secondIndex * 0.6180339;
                                deltaX = Math.cos(angle);
                                deltaY = Math.sin(angle);
                                distance = 1;
                            }
                            const overlap = (minDistance - distance) * strength;
                            const pushX = (deltaX / distance) * overlap * 0.5;
                            const pushY = (deltaY / distance) * overlap * 0.5;
                            firstNode.velocityX -= pushX;
                            firstNode.velocityY -= pushY;
                            secondNode.velocityX += pushX;
                            secondNode.velocityY += pushY;
                        }
                    }
                    secondIndex = gridNext[secondIndex];
                }
            }
        }
    }
}

/**
 * Builds the flat typed-array Barnes-Hut quadtree for all layout nodes.
 * @param {ReadonlyArray<LayoutNode>} nodes Active layout nodes.
 * @param {LayoutScratchBuffers} scratch Reusable scratch buffers.
 * @returns {number} Number of allocated quadtree cells.
 */
function buildFlatQuadtree(nodes, scratch) {
    if (nodes.length === 0) {
        return 0;
    }

    let minX = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;

    for (const node of nodes) {
        if (node.x < minX) {
            minX = node.x;
        }
        if (node.x > maxX) {
            maxX = node.x;
        }
        if (node.y < minY) {
            minY = node.y;
        }
        if (node.y > maxY) {
            maxY = node.y;
        }
    }

    const centerX = (minX + maxX) * 0.5;
    const centerY = (minY + maxY) * 0.5;
    const halfSize = Math.max(64, Math.max(maxX - minX, maxY - minY) * 0.55);

    allocateQuadtreeCell(scratch, 0, centerX, centerY, halfSize);
    let nextCellIndex = 1;

    for (let nodeIndex = 0; nodeIndex < nodes.length; nodeIndex += 1) {
        nextCellIndex = insertNodeIntoFlatQuadtree(scratch, nodes, 0, nodeIndex, 0, nextCellIndex);
    }
    return nextCellIndex;
}

/**
 * Ensures the quadrant child covering `(x, y)` exists inside `parentCellIndex`.
 * @param {LayoutScratchBuffers} scratch Reusable scratch buffers.
 * @param {number} parentCellIndex Parent cell index.
 * @param {number} x Node X coordinate.
 * @param {number} y Node Y coordinate.
 * @param {number} nextCellIndex Next free cell slot.
 * @returns {{ allocated: boolean, childIndex: number, nextFreeCell: number }}
 */
function ensureQuadrantChildCell(scratch, parentCellIndex, x, y, nextCellIndex) {
    const originX = scratch.qtOriginX[parentCellIndex];
    const originY = scratch.qtOriginY[parentCellIndex];
    const isEast = x >= originX ? 1 : 0;
    const isSouth = y >= originY ? 2 : 0;
    const slotOffset = parentCellIndex * 4 + isEast + isSouth;
    const existing = scratch.qtChildren[slotOffset];
    if (existing !== -1) {
        return { allocated: false, childIndex: existing, nextFreeCell: nextCellIndex };
    }
    const childHalfSize = scratch.qtHalfSize[parentCellIndex] * 0.5;
    const childIndex = nextCellIndex;
    allocateQuadtreeCell(
        scratch,
        childIndex,
        originX + (isEast ? childHalfSize : -childHalfSize),
        originY + (isSouth ? childHalfSize : -childHalfSize),
        childHalfSize
    );
    // Re-read slotOffset after potential growQuadtreeBuffers reallocation.
    scratch.qtChildren[slotOffset] = childIndex;
    return { allocated: true, childIndex, nextFreeCell: nextCellIndex + 1 };
}

/**
 * Ensures `layout.scratch` has typed arrays sized for at least `nodeCount` nodes.
 * @param {GraphLayoutState} layout Layout state.
 * @param {number} nodeCount Current node count.
 * @returns {LayoutScratchBuffers}
 */
function ensureScratchBuffers(layout, nodeCount) {
    const requiredCapacity = Math.max(256, nodeCount * 4 + 64);
    let scratch = layout.scratch;
    if (scratch === null) {
        scratch = {
            gridCellX: new Int32Array(Math.max(16, nodeCount)),
            gridCellY: new Int32Array(Math.max(16, nodeCount)),
            gridHeads: new Int32Array(GRID_TABLE_SIZE),
            gridNext: new Int32Array(Math.max(16, nodeCount)),
            qtCapacity: requiredCapacity,
            qtCenterX: new Float64Array(requiredCapacity),
            qtCenterY: new Float64Array(requiredCapacity),
            qtChildren: new Int32Array(requiredCapacity * 4),
            qtHalfSize: new Float64Array(requiredCapacity),
            qtMass: new Float64Array(requiredCapacity),
            qtNodeIndex: new Int32Array(requiredCapacity),
            qtOriginX: new Float64Array(requiredCapacity),
            qtOriginY: new Float64Array(requiredCapacity),
            qtStack: new Int32Array(128),
        };
        layout.scratch = scratch;
        return scratch;
    }

    if (scratch.gridNext.length < nodeCount) {
        const nextLen = Math.max(nodeCount, scratch.gridNext.length * 2);
        scratch.gridCellX = new Int32Array(nextLen);
        scratch.gridCellY = new Int32Array(nextLen);
        scratch.gridNext = new Int32Array(nextLen);
    }
    if (scratch.qtCapacity < requiredCapacity) {
        growQuadtreeBuffers(scratch, requiredCapacity);
    }
    return scratch;
}

/**
 * Folds one edge's endpoints and weight into a 32-bit FNV-1a streaming hash.
 * @param {number} hash Current hash state.
 * @param {string} firstId First endpoint ID.
 * @param {string} secondId Second endpoint ID.
 * @param {number} weight Edge multiplicity.
 * @param {number} prime Multiplicative prime.
 * @returns {number}
 */
function foldEdgeIntoHash(hash, firstId, secondId, weight, prime) {
    let next = hash;
    for (let index = 0; index < firstId.length; index += 1) {
        next ^= firstId.charCodeAt(index);
        next = Math.imul(next, prime);
    }
    next ^= 62;
    next = Math.imul(next, prime);
    for (let index = 0; index < secondId.length; index += 1) {
        next ^= secondId.charCodeAt(index);
        next = Math.imul(next, prime);
    }
    next ^= weight & 0xffff;
    return Math.imul(next, prime);
}

/**
 * Grows flat quadtree typed arrays in place preserving existing cells.
 * @param {LayoutScratchBuffers} scratch Scratch container.
 * @param {number} nextCapacity New cell capacity.
 */
function growQuadtreeBuffers(scratch, nextCapacity) {
    const nextCenterX = new Float64Array(nextCapacity);
    const nextCenterY = new Float64Array(nextCapacity);
    const nextOriginX = new Float64Array(nextCapacity);
    const nextOriginY = new Float64Array(nextCapacity);
    const nextHalfSize = new Float64Array(nextCapacity);
    const nextMass = new Float64Array(nextCapacity);
    const nextNodeIndex = new Int32Array(nextCapacity);
    const nextChildren = new Int32Array(nextCapacity * 4);

    nextCenterX.set(scratch.qtCenterX);
    nextCenterY.set(scratch.qtCenterY);
    nextOriginX.set(scratch.qtOriginX);
    nextOriginY.set(scratch.qtOriginY);
    nextHalfSize.set(scratch.qtHalfSize);
    nextMass.set(scratch.qtMass);
    nextNodeIndex.set(scratch.qtNodeIndex);
    nextChildren.set(scratch.qtChildren);

    scratch.qtCapacity = nextCapacity;
    scratch.qtCenterX = nextCenterX;
    scratch.qtCenterY = nextCenterY;
    scratch.qtOriginX = nextOriginX;
    scratch.qtOriginY = nextOriginY;
    scratch.qtHalfSize = nextHalfSize;
    scratch.qtMass = nextMass;
    scratch.qtNodeIndex = nextNodeIndex;
    scratch.qtChildren = nextChildren;
}

/**
 * Hashes integer 2D spatial grid coordinates into `[0, GRID_TABLE_SIZE - 1]`.
 * @param {number} cellX Integer grid X.
 * @param {number} cellY Integer grid Y.
 * @returns {number}
 */
function hashGridCell(cellX, cellY) {
    return ((Math.imul(cellX, 73856093) ^ Math.imul(cellY, 19349663)) >>> 0) & GRID_TABLE_MASK;
}

/**
 * Deterministically hashes a node ID string to an angle offset in `[0, 2*PI)`.
 * @param {string} identifier Node ID.
 * @returns {number}
 */
function hashIdToAngle(identifier) {
    let hash = 2166136261;
    for (let index = 0; index < identifier.length; index += 1) {
        hash ^= identifier.charCodeAt(index);
        hash = Math.imul(hash, 16777619);
    }
    return ((hash >>> 0) / 4294967296) * Math.PI * 2;
}

/**
 * Inserts one node into the flat typed-array quadtree bounded by `MAX_QUADTREE_DEPTH`.
 * @param {LayoutScratchBuffers} scratch Reusable scratch buffers.
 * @param {ReadonlyArray<LayoutNode>} nodes Layout nodes.
 * @param {number} rootCellIndex Starting cell index.
 * @param {number} nodeIndex Node index to insert.
 * @param {number} startDepth Starting depth.
 * @param {number} nextCellIndex Next free cell slot.
 * @returns {number} Updated next free cell slot.
 */
function insertNodeIntoFlatQuadtree(
    scratch,
    nodes,
    rootCellIndex,
    nodeIndex,
    startDepth,
    nextCellIndex
) {
    let cellIndex = rootCellIndex;
    let depth = startDepth;
    let freeCell = nextCellIndex;
    const node = nodes[nodeIndex];

    while (true) {
        const previousMass = scratch.qtMass[cellIndex];
        const totalMass = previousMass + 1;
        scratch.qtCenterX[cellIndex] =
            (scratch.qtCenterX[cellIndex] * previousMass + node.x) / totalMass;
        scratch.qtCenterY[cellIndex] =
            (scratch.qtCenterY[cellIndex] * previousMass + node.y) / totalMass;
        scratch.qtMass[cellIndex] = totalMass;

        if (previousMass === 0) {
            scratch.qtNodeIndex[cellIndex] = nodeIndex;
            return freeCell;
        }
        if (depth >= MAX_QUADTREE_DEPTH) {
            return freeCell;
        }

        const existingNodeIndex = scratch.qtNodeIndex[cellIndex];
        if (existingNodeIndex >= 0) {
            scratch.qtNodeIndex[cellIndex] = -1;
            freeCell = placeNodeIntoChildCell(
                scratch,
                nodes,
                cellIndex,
                existingNodeIndex,
                depth,
                freeCell
            );
        }

        const childCell = ensureQuadrantChildCell(scratch, cellIndex, node.x, node.y, freeCell);
        if (childCell.allocated) {
            freeCell = childCell.nextFreeCell;
        }
        cellIndex = childCell.childIndex;
        depth += 1;
    }
}

/**
 * Relocates a previously single-occupancy leaf node into its appropriate quadrant child.
 * @param {LayoutScratchBuffers} scratch Reusable scratch buffers.
 * @param {ReadonlyArray<LayoutNode>} nodes Layout nodes.
 * @param {number} parentCellIndex Parent cell index.
 * @param {number} displacedNodeIndex Displaced leaf node index.
 * @param {number} parentDepth Depth of `parentCellIndex`.
 * @param {number} nextCellIndex Next free cell slot.
 * @returns {number} Updated next free cell slot.
 */
function placeNodeIntoChildCell(
    scratch,
    nodes,
    parentCellIndex,
    displacedNodeIndex,
    parentDepth,
    nextCellIndex
) {
    const displaced = nodes[displacedNodeIndex];
    const child = ensureQuadrantChildCell(
        scratch,
        parentCellIndex,
        displaced.x,
        displaced.y,
        nextCellIndex
    );
    const freeAfterAlloc = child.allocated ? child.nextFreeCell : nextCellIndex;
    return insertNodeIntoFlatQuadtree(
        scratch,
        nodes,
        child.childIndex,
        displacedNodeIndex,
        parentDepth + 1,
        freeAfterAlloc
    );
}

/**
 * Deterministically seeds initial coordinates for a newly introduced node with generous
 * open-constellation spacing so connected clusters and orphans start separated cleanly.
 * @param {GraphViewNode} viewNode Visible node metadata.
 * @param {number} index Position in node array.
 * @param {number} connectedSlot Index among non-orphan nodes.
 * @param {number} connectedTotal Total non-orphan nodes.
 * @param {"global" | "local"} mode Active graph mode.
 * @param {Map<number, number>} ringCounters Per-ring placement counter.
 * @param {Map<number, number>} ringTotals Per-ring total node count.
 * @returns {{ x: number, y: number }}
 */
function seedInitialNodePosition(
    viewNode,
    index,
    connectedSlot,
    connectedTotal,
    mode,
    ringCounters,
    ringTotals
) {
    if (mode === "local") {
        if (viewNode.isCenter) {
            return { x: 0, y: 0 };
        }
        const ringKey = Math.max(1, viewNode.hopDistance ?? 1);
        const slotIndex = ringCounters.get(ringKey) ?? 0;
        ringCounters.set(ringKey, slotIndex + 1);
        const ringCount = Math.max(1, ringTotals.get(ringKey) ?? 1);
        const angle = (slotIndex / ringCount) * Math.PI * 2 + ringKey * 0.45;
        const radius = ringKey * LOCAL_HOP_RING_STEP;
        return {
            x: Math.cos(angle) * radius,
            y: Math.sin(angle) * radius,
        };
    }

    const connectedOuterRadius = Math.max(60, Math.sqrt(Math.max(1, connectedTotal)) * 42);
    if (viewNode.isOrphan) {
        const angle = hashIdToAngle(viewNode.id);
        const orphanRadius = connectedOuterRadius + 95 + (index % 9) * 24;
        return {
            x: Math.cos(angle) * orphanRadius,
            y: Math.sin(angle) * orphanRadius,
        };
    }

    const spiralRadius = Math.sqrt(connectedSlot + 1) * 42;
    const spiralAngle = connectedSlot * GOLDEN_ANGLE_RADIANS;
    return {
        x: Math.cos(spiralAngle) * spiralRadius,
        y: Math.sin(spiralAngle) * spiralRadius,
    };
}
