// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure DOM-free damped force-directed layout simulation, edge spring integration, concentric
 * local hop-ring guidance, `O(N)` spatial-hash collision resolution, and topology reconciliation
 * for the optional Core `app-graph` plugin.
 */

import {
    COLLISION_GAP,
    MAX_NODE_RADIUS,
    SPATIAL_GRID_CELL_SIZE,
    applyBarnesHutRepulsionForces,
    ensureScratchBuffers,
    ensureSpatialHitGrid,
    hashGridCell,
    hashIdToAngle,
    populateSpatialHashGrid,
} from "./graph_spatial.js";

/** @typedef {import("./graph_model.js").GraphViewNode} GraphViewNode */
/** @typedef {import("./graph_spatial.js").LayoutScratchBuffers} LayoutScratchBuffers */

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
 * Integer-indexed edge record aligned with `layout.nodes` so both physics and Canvas 2D
 * rendering execute with zero per-frame string `Map` lookups.
 * @typedef {{
 *   hasFieldRef: boolean,
 *   hasInline: boolean,
 *   isBidirectional: boolean,
 *   sourceIndex: number,
 *   targetIndex: number,
 *   weight: number,
 * }} LayoutEdge
 */

/**
 * @typedef {{
 *   alpha: number,
 *   edgeHashHigh: number,
 *   edgeHashLow: number,
 *   edges: Array<LayoutEdge>,
 *   hitGridVersion: number,
 *   mode: "global" | "local",
 *   nodeIndexById: Map<string, number>,
 *   nodes: Array<LayoutNode>,
 *   paused: boolean,
 *   positionVersion: number,
 *   scratch: LayoutScratchBuffers | null,
 *   settled: boolean,
 * }} GraphLayoutState
 */

export {
    MAX_NODE_RADIUS,
    SPATIAL_GRID_CELL_SIZE,
    ensureSpatialHitGrid,
    hashGridCell,
};

export const BASE_NODE_RADIUS = 3.0;

const ALPHA_DECAY = 0.024;
const ALPHA_MIN = 0.01;
const BARNES_HUT_THRESHOLD = 128;
const CENTER_GRAVITY = 0.015;
const COLLISION_STRENGTH = 0.45;
const GOLDEN_ANGLE_RADIANS = Math.PI * (3 - Math.sqrt(5));
const LINK_DISTANCE_BASE = 62;
const LINK_STRENGTH_BASE = 0.24;
const LOCAL_HOP_RING_STEP = 135;
const LOCAL_RING_BIAS_STRENGTH = 0.07;
const MAX_COLLISION_CELL_PROBES = 48;
const MAX_NODE_SPEED = 48;
const ORPHAN_GRAVITY = 0.01;
const REPULSION_SOFTENING_SQ = 36;
const REPULSION_STRENGTH = 52;
const VELOCITY_DAMPING = 0.74;
const VELOCITY_SETTLE_EPSILON = 0.08;

/**
 * Captures all currently pinned layout node coordinates as a bounded JSON-safe coordinate map.
 * @param {GraphLayoutState} layout Active layout state.
 * @param {number} [maxEntries] Optional cap on exported pins.
 * @returns {Record<string, { x: number, y: number }>}
 */
export function capturePinnedPositions(layout, maxEntries = 256) {
    /** @type {Record<string, { x: number, y: number }>} */
    const pins = Object.create(null);
    let count = 0;
    for (const node of layout.nodes) {
        if (count >= maxEntries) {
            break;
        }
        if (node.pinned && Number.isFinite(node.x) && Number.isFinite(node.y)) {
            pins[node.id] = {
                x: Math.round(node.x * 10) / 10,
                y: Math.round(node.y * 10) / 10,
            };
            count += 1;
        }
    }
    return pins;
}

/**
 * Computes the visual world radius for a node based on link degree and center status.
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
        hitGridVersion: -1,
        mode,
        nodeIndexById: new Map(),
        nodes: [],
        paused: false,
        positionVersion: 0,
        scratch: null,
        settled: true,
    };
}

/**
 * Marks node world positions dirty so the spatial hit-test grid rebuilds on the next query.
 * @param {GraphLayoutState} layout Active layout state.
 */
export function markLayoutPositionsDirty(layout) {
    layout.positionVersion += 1;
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
 * Moves one layout node to `(x, y)`, clears its velocity, and invalidates the spatial hit grid.
 * @param {GraphLayoutState} layout Active layout state.
 * @param {number} nodeIndex Target node index in `layout.nodes`.
 * @param {number} x New world X coordinate.
 * @param {number} y New world Y coordinate.
 */
export function setLayoutNodePosition(layout, nodeIndex, x, y) {
    const layoutNode = layout.nodes[nodeIndex];
    if (!layoutNode) {
        return;
    }
    layoutNode.x = x;
    layoutNode.y = y;
    layoutNode.velocityX = 0;
    layoutNode.velocityY = 0;
    layout.positionVersion += 1;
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
        applyBarnesHutRepulsionForces(layout.nodes, scratch, REPULSION_STRENGTH * stepFactor);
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

    layout.positionVersion += 1;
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
 * coordinates and pin flags for surviving nodes while deterministically seeding new arrivals
 * (honoring persisted `pinnedPositions` when provided) and annotating mutual bidirectional edges.
 * @param {GraphLayoutState} layout Layout state mutated in place.
 * @param {ReadonlyArray<GraphViewNode>} viewNodes Visible graph nodes.
 * @param {ReadonlyArray<LinkGraphEdge>} viewEdges Visible graph edges.
 * @param {"global" | "local"} mode Active graph mode.
 * @param {{
 *   pinnedPositions?: Record<string, { x: number, y: number }> | null,
 *   preservePositions?: boolean,
 * }} [options] Reconciliation options.
 * @returns {{ topologyChanged: boolean }}
 */
export function syncLayoutWithViewModel(layout, viewNodes, viewEdges, mode, options = {}) {
    const preservePositions = options.preservePositions !== false && layout.mode === mode;
    const pinnedPositions =
        options.pinnedPositions && typeof options.pinnedPositions === "object"
            ? options.pinnedPositions
            : null;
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

        const savedPin =
            pinnedPositions !== null && Object.hasOwn(pinnedPositions, viewNode.id)
                ? pinnedPositions[viewNode.id]
                : null;

        if (previous) {
            x = previous.x;
            y = previous.y;
            velocityX = previous.velocityX;
            velocityY = previous.velocityY;
            pinned = previous.pinned;
        } else if (savedPin && Number.isFinite(savedPin.x) && Number.isFinite(savedPin.y)) {
            structureChanged = true;
            x = savedPin.x;
            y = savedPin.y;
            pinned = true;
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
    /** @type {Map<number, number>} */
    const directedPairIndex = new Map();
    const nodeStride = Math.max(1, nextNodes.length);
    let hashLow = 2166136261;
    let hashHigh = 0x811c9dc5 ^ 0x9e3779b9;
    for (const edge of viewEdges) {
        const sourceIndex = nextIndexById.get(edge.sourceId);
        const targetIndex = nextIndexById.get(edge.targetId);
        if (sourceIndex === undefined || targetIndex === undefined || sourceIndex === targetIndex) {
            continue;
        }
        const reverseKey = targetIndex * nodeStride + sourceIndex;
        const reverseEdgeIndex = directedPairIndex.get(reverseKey);
        let isBidirectional = false;
        if (reverseEdgeIndex !== undefined) {
            nextEdges[reverseEdgeIndex].isBidirectional = true;
            isBidirectional = true;
        }
        directedPairIndex.set(sourceIndex * nodeStride + targetIndex, nextEdges.length);
        nextEdges.push({
            hasFieldRef: Boolean(edge.hasFieldRef),
            hasInline: Boolean(edge.hasInline),
            isBidirectional,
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
    layout.positionVersion += 1;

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
    layout.hitGridVersion = -1;
}

/**
 * Clears the `pinned` flag on every layout node, reheats the simulation when active, and
 * returns the number of nodes that were unpinned.
 * @param {GraphLayoutState} layout Active layout state.
 * @returns {number}
 */
export function unpinAllLayoutNodes(layout) {
    let clearedCount = 0;
    for (const node of layout.nodes) {
        if (node.pinned) {
            node.pinned = false;
            clearedCount += 1;
        }
    }
    if (clearedCount > 0 && !layout.paused) {
        reheatLayout(layout, 0.35);
    }
    return clearedCount;
}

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

        const restLength = LINK_DISTANCE_BASE + (sourceNode.radius + targetNode.radius) * 1.8;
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

function applySpatialCollisionForces(layout, stepFactor) {
    const nodes = layout.nodes;
    const nodeCount = nodes.length;
    if (nodeCount < 2) {
        return;
    }

    const scratch = ensureScratchBuffers(layout, nodeCount);
    populateSpatialHashGrid(nodes, scratch);
    const gridHeads = scratch.gridHeads;
    const gridNext = scratch.gridNext;
    const gridCellX = scratch.gridCellX;
    const gridCellY = scratch.gridCellY;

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
