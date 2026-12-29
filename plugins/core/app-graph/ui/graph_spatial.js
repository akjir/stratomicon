// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure flat typed-array spatial acceleration structures (Barnes-Hut quadtree and uniform
 * spatial hash grid) shared by `app-graph` force repulsion, collision resolution, and `O(1)`
 * pointer hit-testing. Zero per-frame JS object allocations.
 */

/** @typedef {import("./graph_physics.js").GraphLayoutState} GraphLayoutState */
/** @typedef {import("./graph_physics.js").LayoutNode} LayoutNode */

/**
 * Reusable flat typed-array scratch buffers avoiding per-frame GC allocations during
 * Barnes-Hut repulsion, uniform spatial-hash collision passes, and `O(1)` spatial hit-testing.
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

export const COLLISION_GAP = 14;
export const GRID_TABLE_MASK = 4095;
export const GRID_TABLE_SIZE = 4096;
export const MAX_NODE_RADIUS = 14.5;
export const SPATIAL_GRID_CELL_SIZE = MAX_NODE_RADIUS * 2 + COLLISION_GAP;

const BARNES_HUT_THETA_SQ = 0.72 * 0.72;
const MAX_QUADTREE_DEPTH = 14;
const REPULSION_SOFTENING_SQ = 36;

/**
 * Applies `O(N log N)` inverse-distance (`1/d`) Barnes-Hut repulsion using flat typed arrays
 * with zero per-frame JS object allocations and no inner-loop `Math.sqrt`.
 * @param {Array<LayoutNode>} nodes Active layout nodes.
 * @param {LayoutScratchBuffers} scratch Reusable typed-array buffers.
 * @param {number} repulsionBase Combined repulsion strength, alpha, and frame delta factor.
 */
export function applyBarnesHutRepulsionForces(nodes, scratch, repulsionBase) {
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
                const angle = hashIdToAngle(node.id) + nodeIndex * 0.6180339;
                deltaX = Math.cos(angle) * 0.75;
                deltaY = Math.sin(angle) * 0.75;
                distanceSquared = deltaX * deltaX + deltaY * deltaY;
            }

            const width = qtHalfSize[cellIndex] * 2;
            if (
                !hasChildren ||
                width * width < BARNES_HUT_THETA_SQ * (distanceSquared + REPULSION_SOFTENING_SQ)
            ) {
                const effectiveMass =
                    !hasChildren && qtNodeIndex[cellIndex] === nodeIndex ? mass - 1 : mass;
                if (effectiveMass > 0) {
                    const invDistSq =
                        (repulsionBase * effectiveMass) /
                        (distanceSquared + REPULSION_SOFTENING_SQ);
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
 * Ensures `layout.scratch` has typed arrays sized for at least `nodeCount` nodes.
 * @param {GraphLayoutState} layout Layout state.
 * @param {number} nodeCount Current node count.
 * @returns {LayoutScratchBuffers}
 */
export function ensureScratchBuffers(layout, nodeCount) {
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
 * Ensures the flat typed-array spatial hash grid reflects all current node coordinates for
 * `O(1)` neighborhood queries, rebuilding lazily only when `positionVersion` advanced.
 * @param {GraphLayoutState} layout Active layout state.
 * @returns {LayoutScratchBuffers}
 */
export function ensureSpatialHitGrid(layout) {
    const nodes = layout.nodes;
    const nodeCount = nodes.length;
    const scratch = ensureScratchBuffers(layout, nodeCount);
    if (layout.hitGridVersion === layout.positionVersion && scratch.gridNext.length >= nodeCount) {
        return scratch;
    }
    populateSpatialHashGrid(nodes, scratch);
    layout.hitGridVersion = layout.positionVersion;
    return scratch;
}

/**
 * Hashes integer 2D spatial grid coordinates into `[0, GRID_TABLE_SIZE - 1]`.
 * @param {number} cellX Integer grid X.
 * @param {number} cellY Integer grid Y.
 * @returns {number}
 */
export function hashGridCell(cellX, cellY) {
    return ((Math.imul(cellX, 73856093) ^ Math.imul(cellY, 19349663)) >>> 0) & GRID_TABLE_MASK;
}

/**
 * Deterministically hashes a node ID string to an angle offset in `[0, 2*PI)`.
 * @param {string} identifier Node ID.
 * @returns {number}
 */
export function hashIdToAngle(identifier) {
    let hash = 2166136261;
    for (let index = 0; index < identifier.length; index += 1) {
        hash ^= identifier.charCodeAt(index);
        hash = Math.imul(hash, 16777619);
    }
    return ((hash >>> 0) / 4294967296) * Math.PI * 2;
}

/**
 * Populates the uniform spatial hash grid typed arrays with all current layout node positions.
 * @param {ReadonlyArray<LayoutNode>} nodes Active layout nodes.
 * @param {LayoutScratchBuffers} scratch Scratch buffers sized for `nodes.length`.
 */
export function populateSpatialHashGrid(nodes, scratch) {
    const gridHeads = scratch.gridHeads;
    const gridNext = scratch.gridNext;
    const gridCellX = scratch.gridCellX;
    const gridCellY = scratch.gridCellY;
    gridHeads.fill(-1);

    const invCellSize = 1 / SPATIAL_GRID_CELL_SIZE;
    for (let index = 0; index < nodes.length; index += 1) {
        const node = nodes[index];
        const cellX = Math.floor(node.x * invCellSize);
        const cellY = Math.floor(node.y * invCellSize);
        gridCellX[index] = cellX;
        gridCellY[index] = cellY;
        const bucket = hashGridCell(cellX, cellY);
        gridNext[index] = gridHeads[bucket];
        gridHeads[bucket] = index;
    }
}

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
    scratch.qtChildren[slotOffset] = childIndex;
    return { allocated: true, childIndex, nextFreeCell: nextCellIndex + 1 };
}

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
