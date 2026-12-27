// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure DOM-free damped force-directed layout engine, Barnes-Hut quadtree repulsion solver,
 * camera projection math, and node hit-testing for the optional Core `app-graph` plugin.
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
 * @typedef {{
 *   alpha: number,
 *   edges: Array<LayoutEdge>,
 *   mode: "global" | "local",
 *   nodeIndexById: Map<string, number>,
 *   nodes: Array<LayoutNode>,
 *   paused: boolean,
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

/**
 * @typedef {{
 *   centerOfMassX: number,
 *   centerOfMassY: number,
 *   children: Array<QuadtreeNode | null> | null,
 *   halfSize: number,
 *   mass: number,
 *   nodeIndex: number,
 *   originX: number,
 *   originY: number,
 * }} QuadtreeNode
 */

export const MAX_CAMERA_ZOOM = 4.5;
export const MIN_CAMERA_ZOOM = 0.12;

const ALPHA_DECAY = 0.028;
const ALPHA_MIN = 0.012;
const BARNES_HUT_THETA = 0.72;
const BARNES_HUT_THRESHOLD = 160;
const BASE_NODE_RADIUS = 6.5;
const CENTER_GRAVITY = 0.045;
const COLLISION_STRENGTH = 0.42;
const GOLDEN_ANGLE_RADIANS = Math.PI * (3 - Math.sqrt(5));
const HIT_PADDING_SCREEN_PX = 6;
const LINK_DISTANCE_BASE = 84;
const LINK_STRENGTH_BASE = 0.075;
const LOCAL_HOP_RING_STEP = 108;
const LOCAL_RING_BIAS_STRENGTH = 0.06;
const MAX_NODE_SPEED = 42;
const MAX_QUADTREE_DEPTH = 14;
const ORPHAN_GRAVITY = 0.03;
const REPULSION_STRENGTH = 1850;
const VELOCITY_DAMPING = 0.82;
const VELOCITY_SETTLE_EPSILON = 0.09;

/**
 * Computes the visual radius in world pixels for a node based on link degree and center status.
 * @param {Pick<GraphViewNode, "degree" | "isCenter">} node Node metrics.
 * @returns {number}
 */
export function computeNodeRadius(node) {
    const degreeBoost = Math.min(10.5, Math.sqrt(Math.max(0, node.degree)) * 2.4);
    const centerBoost = node.isCenter ? 2.5 : 0;
    return BASE_NODE_RADIUS + degreeBoost + centerBoost;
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
        edges: [],
        mode,
        nodeIndexById: new Map(),
        nodes: [],
        paused: false,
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

    const spanX = Math.max(80, maxX - minX);
    const spanY = Math.max(80, maxY - minY);
    const usableWidth = Math.max(40, viewport.width - paddingPx * 2);
    const usableHeight = Math.max(40, viewport.height - paddingPx * 2);
    const rawZoom = Math.min(usableWidth / spanX, usableHeight / spanY);
    const clampedZoom = Math.max(MIN_CAMERA_ZOOM, Math.min(1.45, rawZoom));

    return {
        x: (minX + maxX) * 0.5,
        y: (minY + maxY) * 0.5,
        zoom: clampedZoom,
    };
}

/**
 * Finds the topmost node hit by a screen-space pointer coordinate, or `null` on empty canvas.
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
    const worldPoint = screenToWorld(camera, viewport, screenX, screenY);
    const screenMarginWorld = HIT_PADDING_SCREEN_PX / Math.max(MIN_CAMERA_ZOOM, camera.zoom);
    /** @type {LayoutNode | null} */
    let bestNode = null;
    let bestScore = Number.POSITIVE_INFINITY;

    for (const node of layout.nodes) {
        const deltaX = worldPoint.x - node.x;
        const deltaY = worldPoint.y - node.y;
        const hitRadius = node.radius + screenMarginWorld;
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
    const safeZoom = Math.max(MIN_CAMERA_ZOOM, camera.zoom);
    return {
        x: (screenX - viewport.width * 0.5) / safeZoom + camera.x,
        y: (screenY - viewport.height * 0.5) / safeZoom + camera.y,
    };
}

/**
 * Runs a bounded synchronous simulation settle loop for reduced-motion mode and headless tests.
 * @param {GraphLayoutState} layout Active layout state.
 * @param {number} [maxTicks] Maximum number of physics ticks.
 * @returns {number} Number of ticks executed before settling.
 */
export function settleLayoutSynchronously(layout, maxTicks = 120) {
    const previousPaused = layout.paused;
    layout.paused = false;
    let ticksExecuted = 0;
    while (!layout.settled && ticksExecuted < maxTicks) {
        stepLayoutSimulation(layout, 1 / 60);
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
    const alpha = layout.alpha;

    if (nodeCount <= BARNES_HUT_THRESHOLD) {
        applyExactRepulsionForces(layout.nodes, alpha * stepScale);
    } else {
        applyBarnesHutRepulsionForces(layout.nodes, alpha * stepScale);
    }

    applyEdgeSpringForces(layout.nodes, layout.edges, alpha * stepScale);
    applyGravityAndRingForces(layout.nodes, layout.mode, alpha * stepScale);
    applyCollisionForces(layout.nodes, alpha * stepScale);

    let maxSpeedSquared = 0;
    for (const node of layout.nodes) {
        if (node.pinned || node.id === draggedNodeId) {
            node.velocityX = 0;
            node.velocityY = 0;
            continue;
        }
        node.velocityX *= VELOCITY_DAMPING;
        node.velocityY *= VELOCITY_DAMPING;

        const speedSquared = node.velocityX * node.velocityX + node.velocityY * node.velocityY;
        if (speedSquared > MAX_NODE_SPEED * MAX_NODE_SPEED) {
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

    const previousEdgeSignature = buildEdgeSignature(layout);
    const nextNodes = [];
    const nextIndexById = new Map();
    let structureChanged = !preservePositions || viewNodes.length !== layout.nodes.length;

    const ringCounters = new Map();
    const ringTotals = new Map();
    if (mode === "local") {
        for (const node of viewNodes) {
            const ringKey = node.isCenter ? 0 : Math.max(1, node.hopDistance ?? 1);
            ringTotals.set(ringKey, (ringTotals.get(ringKey) ?? 0) + 1);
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
            const seeded = seedInitialNodePosition(viewNode, index, viewNodes.length, mode, ringCounters, ringTotals);
            x = seeded.x;
            y = seeded.y;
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
    }

    layout.mode = mode;
    layout.nodes = nextNodes;
    layout.nodeIndexById = nextIndexById;
    layout.edges = nextEdges;

    const nextEdgeSignature = buildEdgeSignature(layout);
    const topologyChanged = structureChanged || previousEdgeSignature !== nextEdgeSignature;

    if (nextNodes.length === 0) {
        layout.alpha = 0;
        layout.settled = true;
    } else if (topologyChanged) {
        reheatLayout(layout, preservePositions ? 0.6 : 0.95);
    }

    return { topologyChanged };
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
 * Applies `O(N log N)` Barnes-Hut quadtree repulsion forces for large graphs (`N > 160`).
 * @param {Array<LayoutNode>} nodes Active layout nodes.
 * @param {number} stepFactor Combined alpha and frame delta factor.
 */
function applyBarnesHutRepulsionForces(nodes, stepFactor) {
    const root = buildQuadtree(nodes);
    if (root === null) {
        return;
    }

    for (let nodeIndex = 0; nodeIndex < nodes.length; nodeIndex += 1) {
        const node = nodes[nodeIndex];
        const stack = [root];
        while (stack.length > 0) {
            const cell = stack.pop();
            if (!cell || cell.mass === 0) {
                continue;
            }
            if (cell.nodeIndex === nodeIndex && cell.children === null) {
                continue;
            }
            const deltaX = node.x - cell.centerOfMassX;
            const deltaY = node.y - cell.centerOfMassY;
            const distanceSquared = deltaX * deltaX + deltaY * deltaY + 16;
            const width = cell.halfSize * 2;
            if (cell.children === null || (width * width) / distanceSquared < BARNES_HUT_THETA * BARNES_HUT_THETA) {
                const distance = Math.sqrt(distanceSquared);
                const force = (REPULSION_STRENGTH * cell.mass * stepFactor) / distanceSquared;
                node.velocityX += (deltaX / distance) * force;
                node.velocityY += (deltaY / distance) * force;
            } else {
                for (const child of cell.children) {
                    if (child !== null) {
                        stack.push(child);
                    }
                }
            }
        }
    }
}

/**
 * Resolves overlapping node circles via gentle pairwise separation.
 * @param {Array<LayoutNode>} nodes Active layout nodes.
 * @param {number} stepFactor Combined alpha and frame delta factor.
 */
function applyCollisionForces(nodes, stepFactor) {
    if (nodes.length > BARNES_HUT_THRESHOLD * 2) {
        return;
    }
    for (let firstIndex = 0; firstIndex < nodes.length; firstIndex += 1) {
        const firstNode = nodes[firstIndex];
        for (let secondIndex = firstIndex + 1; secondIndex < nodes.length; secondIndex += 1) {
            const secondNode = nodes[secondIndex];
            const deltaX = secondNode.x - firstNode.x;
            const deltaY = secondNode.y - firstNode.y;
            const minDistance = firstNode.radius + secondNode.radius + 8;
            const distanceSquared = deltaX * deltaX + deltaY * deltaY;
            if (distanceSquared >= minDistance * minDistance) {
                continue;
            }
            const distance = Math.sqrt(distanceSquared) || 0.01;
            const overlap = (minDistance - distance) * COLLISION_STRENGTH * stepFactor;
            const unitX = deltaX / distance;
            const unitY = deltaY / distance;
            firstNode.velocityX -= unitX * overlap * 0.5;
            firstNode.velocityY -= unitY * overlap * 0.5;
            secondNode.velocityX += unitX * overlap * 0.5;
            secondNode.velocityY += unitY * overlap * 0.5;
        }
    }
}

/**
 * Applies Hooke spring forces along all visible edges.
 * @param {Array<LayoutNode>} nodes Active layout nodes.
 * @param {ReadonlyArray<LayoutEdge>} edges Active layout edges.
 * @param {number} stepFactor Combined alpha and frame delta factor.
 */
function applyEdgeSpringForces(nodes, edges, stepFactor) {
    for (const edge of edges) {
        const sourceNode = nodes[edge.sourceIndex];
        const targetNode = nodes[edge.targetIndex];
        const deltaX = targetNode.x - sourceNode.x;
        const deltaY = targetNode.y - sourceNode.y;
        const distance = Math.sqrt(deltaX * deltaX + deltaY * deltaY) || 0.01;
        const restLength =
            LINK_DISTANCE_BASE + (sourceNode.radius + targetNode.radius) * 1.1;
        const weightBoost = 1 + Math.min(0.6, Math.log2(Math.max(1, edge.weight)) * 0.2);
        const displacement = distance - restLength;
        const force = displacement * LINK_STRENGTH_BASE * weightBoost * stepFactor;
        const impulseX = (deltaX / distance) * force;
        const impulseY = (deltaY / distance) * force;
        sourceNode.velocityX += impulseX;
        sourceNode.velocityY += impulseY;
        targetNode.velocityX -= impulseX;
        targetNode.velocityY -= impulseY;
    }
}

/**
 * Applies exact `O(N^2)` pairwise repulsion for small and medium graphs (`N <= 160`).
 * @param {Array<LayoutNode>} nodes Active layout nodes.
 * @param {number} stepFactor Combined alpha and frame delta factor.
 */
function applyExactRepulsionForces(nodes, stepFactor) {
    for (let firstIndex = 0; firstIndex < nodes.length; firstIndex += 1) {
        const firstNode = nodes[firstIndex];
        for (let secondIndex = firstIndex + 1; secondIndex < nodes.length; secondIndex += 1) {
            const secondNode = nodes[secondIndex];
            const deltaX = secondNode.x - firstNode.x;
            const deltaY = secondNode.y - firstNode.y;
            const distanceSquared = deltaX * deltaX + deltaY * deltaY + 16;
            const distance = Math.sqrt(distanceSquared);
            const force = (REPULSION_STRENGTH * stepFactor) / distanceSquared;
            const impulseX = (deltaX / distance) * force;
            const impulseY = (deltaY / distance) * force;
            firstNode.velocityX -= impulseX;
            firstNode.velocityY -= impulseY;
            secondNode.velocityX += impulseX;
            secondNode.velocityY += impulseY;
        }
    }
}

/**
 * Applies centering gravity and optional concentric local hop-ring guidance.
 * @param {Array<LayoutNode>} nodes Active layout nodes.
 * @param {"global" | "local"} mode Active graph mode.
 * @param {number} stepFactor Combined alpha and frame delta factor.
 */
function applyGravityAndRingForces(nodes, mode, stepFactor) {
    for (const node of nodes) {
        if (mode === "local" && node.isCenter) {
            node.velocityX += -node.x * 0.18 * stepFactor;
            node.velocityY += -node.y * 0.18 * stepFactor;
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
 * Builds a compact string signature over the layout's active edge endpoints.
 * @param {GraphLayoutState} layout Layout state.
 * @returns {string}
 */
function buildEdgeSignature(layout) {
    if (layout.edges.length === 0) {
        return "";
    }
    /** @type {Array<string>} */
    const parts = [];
    for (const edge of layout.edges) {
        const sourceId = layout.nodes[edge.sourceIndex]?.id ?? "";
        const targetId = layout.nodes[edge.targetIndex]?.id ?? "";
        parts.push(`${sourceId}>${targetId}:${edge.weight}`);
    }
    return parts.join("|");
}

/**
 * Constructs a spatial Barnes-Hut quadtree covering all layout nodes.
 * @param {ReadonlyArray<LayoutNode>} nodes Active layout nodes.
 * @returns {QuadtreeNode | null}
 */
function buildQuadtree(nodes) {
    if (nodes.length === 0) {
        return null;
    }
    let minX = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;

    for (const node of nodes) {
        minX = Math.min(minX, node.x);
        maxX = Math.max(maxX, node.x);
        minY = Math.min(minY, node.y);
        maxY = Math.max(maxY, node.y);
    }

    const centerX = (minX + maxX) * 0.5;
    const centerY = (minY + maxY) * 0.5;
    const halfSize = Math.max(64, Math.max(maxX - minX, maxY - minY) * 0.55);
    /** @type {QuadtreeNode} */
    const root = {
        centerOfMassX: 0,
        centerOfMassY: 0,
        children: null,
        halfSize,
        mass: 0,
        nodeIndex: -1,
        originX: centerX,
        originY: centerY,
    };

    for (let nodeIndex = 0; nodeIndex < nodes.length; nodeIndex += 1) {
        insertNodeIntoQuadtree(root, nodes, nodeIndex, 0);
    }
    return root;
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
 * Inserts one node into a Barnes-Hut quadtree iteratively bounded by `MAX_QUADTREE_DEPTH`.
 * @param {QuadtreeNode} cell Current quadtree node.
 * @param {ReadonlyArray<LayoutNode>} nodes Layout nodes array.
 * @param {number} nodeIndex Index of node being inserted.
 * @param {number} depth Current subdivision depth.
 */
function insertNodeIntoQuadtree(cell, nodes, nodeIndex, depth) {
    const node = nodes[nodeIndex];
    const totalMass = cell.mass + 1;
    cell.centerOfMassX = (cell.centerOfMassX * cell.mass + node.x) / totalMass;
    cell.centerOfMassY = (cell.centerOfMassY * cell.mass + node.y) / totalMass;
    cell.mass = totalMass;

    if (cell.mass === 1) {
        cell.nodeIndex = nodeIndex;
        return;
    }

    if (depth >= MAX_QUADTREE_DEPTH) {
        return;
    }

    if (cell.children === null) {
        cell.children = [null, null, null, null];
        const previousIndex = cell.nodeIndex;
        cell.nodeIndex = -1;
        if (previousIndex >= 0) {
            placeIntoChildQuadrant(cell, nodes, previousIndex, depth);
        }
    }
    placeIntoChildQuadrant(cell, nodes, nodeIndex, depth);
}

/**
 * Places a node index into the appropriate quadrant child of a subdivided quadtree cell.
 * @param {QuadtreeNode} cell Subdivided parent cell.
 * @param {ReadonlyArray<LayoutNode>} nodes Layout nodes array.
 * @param {number} nodeIndex Node index to place.
 * @param {number} depth Current parent depth.
 */
function placeIntoChildQuadrant(cell, nodes, nodeIndex, depth) {
    if (cell.children === null) {
        return;
    }
    const node = nodes[nodeIndex];
    const isEast = node.x >= cell.originX ? 1 : 0;
    const isSouth = node.y >= cell.originY ? 2 : 0;
    const quadrantIndex = isEast + isSouth;
    let child = cell.children[quadrantIndex];
    if (child === null) {
        const childHalfSize = cell.halfSize * 0.5;
        child = {
            centerOfMassX: 0,
            centerOfMassY: 0,
            children: null,
            halfSize: childHalfSize,
            mass: 0,
            nodeIndex: -1,
            originX: cell.originX + (isEast ? childHalfSize : -childHalfSize),
            originY: cell.originY + (isSouth ? childHalfSize : -childHalfSize),
        };
        cell.children[quadrantIndex] = child;
    }
    insertNodeIntoQuadtree(child, nodes, nodeIndex, depth + 1);
}

/**
 * Deterministically seeds initial coordinates for a newly introduced node.
 * @param {GraphViewNode} viewNode Visible node metadata.
 * @param {number} index Position in node array.
 * @param {number} totalCount Total visible nodes.
 * @param {"global" | "local"} mode Active graph mode.
 * @param {Map<number, number>} ringCounters Per-ring placement counter.
 * @param {Map<number, number>} ringTotals Per-ring total node count.
 * @returns {{ x: number, y: number }}
 */
function seedInitialNodePosition(viewNode, index, totalCount, mode, ringCounters, ringTotals) {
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

    const baseSpread = Math.max(24, Math.sqrt(Math.max(1, totalCount)) * 18);
    if (viewNode.isOrphan) {
        const angle = hashIdToAngle(viewNode.id);
        const orphanRadius = baseSpread * 1.45 + (index % 7) * 14;
        return {
            x: Math.cos(angle) * orphanRadius,
            y: Math.sin(angle) * orphanRadius,
        };
    }

    const spiralRadius = Math.sqrt(index + 1) * 26;
    const spiralAngle = index * GOLDEN_ANGLE_RADIANS;
    return {
        x: Math.cos(spiralAngle) * spiralRadius,
        y: Math.sin(spiralAngle) * spiralRadius,
    };
}
