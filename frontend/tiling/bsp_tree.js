// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure, immutable binary space partitioning (BSP) tree operations and constant-depth flat
 * serialization codec for window tiling.
 */

import {
    MAX_FLAT_NODES_PER_WORKSPACE,
    MAX_SPLIT_DEPTH,
    clampSplitRatio,
    isSafeObjectKey,
} from "./types.js";

const GENERATED_NODE_ID_PATTERN = /^(?:lf|sp)-(\d+)$/;
const MAX_SAFE_NODE_COUNTER = Number.MAX_SAFE_INTEGER - 1_000_000;

let fallbackNodeCounter = 0;

/**
 * Resets every split ratio in `root` to an even `0.5` balance.
 * @param {BspNode | null} root Tree root node.
 * @returns {BspNode | null}
 */
export function balanceTree(root) {
    if (!root) {
        return null;
    }
    return balanceNode(root);
}

/**
 * Counts leaf nodes in `root`.
 * @param {BspNode | null} root Tree root node.
 * @returns {number}
 */
export function countLeaves(root) {
    if (!root) {
        return 0;
    }
    if (root.type === "leaf") {
        return 1;
    }
    return countLeaves(root.first) + countLeaves(root.second);
}

/**
 * Creates a leaf node referencing `windowId`.
 * @param {string} windowId Target window identifier.
 * @param {string} [nodeId] Optional explicit node identifier.
 * @returns {BspLeafNode}
 */
export function createLeaf(windowId, nodeId = nextNodeId("lf")) {
    return {
        id: nodeId,
        type: "leaf",
        windowId,
    };
}

/**
 * Reconstructs a valid BSP tree from a flat node array while rejecting cycles, excessive depth,
 * and unknown window IDs. Single-child splits compact automatically.
 * @param {{ nodes?: Array<Record<string, any>>, rootNodeId?: string | null } | null} flatPayload Serialized flat payload.
 * @param {Set<string>} allowedWindowIds Known surviving window IDs.
 * @returns {BspNode | null}
 */
export function deserializeTreeFlat(flatPayload, allowedWindowIds) {
    if (
        !flatPayload ||
        typeof flatPayload !== "object" ||
        typeof flatPayload.rootNodeId !== "string" ||
        !Array.isArray(flatPayload.nodes)
    ) {
        return null;
    }
    const nodeMap = new Map();
    const boundedCount = Math.min(flatPayload.nodes.length, MAX_FLAT_NODES_PER_WORKSPACE);
    for (let index = 0; index < boundedCount; index += 1) {
        const entry = flatPayload.nodes[index];
        if (!entry || typeof entry !== "object" || !isSafeObjectKey(entry.id)) {
            continue;
        }
        nodeMap.set(entry.id, entry);
    }
    const visitedIds = new Set();
    const usedWindowIds = new Set();
    const rebuilt = rebuildFlatNode(
        flatPayload.rootNodeId,
        nodeMap,
        allowedWindowIds,
        visitedIds,
        usedWindowIds,
        0
    );
    return rebuilt ? normalizeRestoredNodeIds(rebuilt) : null;
}

/**
 * Locates the nearest enclosing split node matching `axis` (`"row"` or `"column"`) above `windowId`.
 * @param {BspNode | null} root Tree root node.
 * @param {string} windowId Target leaf window identifier.
 * @param {BspAxis} axis Split axis (`"row"` for horizontal resize, `"column"` for vertical resize).
 * @returns {{ isFirstBranch: boolean, splitId: string } | null}
 */
export function findAncestorSplitForAxis(root, windowId, axis) {
    if (!root || typeof windowId !== "string" || (axis !== "row" && axis !== "column")) {
        return null;
    }
    const walk = (node) => {
        if (!node) {
            return null;
        }
        if (node.type === "leaf") {
            return node.windowId === windowId ? { match: null } : null;
        }
        const firstResult = walk(node.first);
        if (firstResult !== null) {
            if (firstResult.match !== null) {
                return firstResult;
            }
            return {
                match: node.axis === axis ? { isFirstBranch: true, splitId: node.id } : null,
            };
        }
        const secondResult = walk(node.second);
        if (secondResult !== null) {
            if (secondResult.match !== null) {
                return secondResult;
            }
            return {
                match: node.axis === axis ? { isFirstBranch: false, splitId: node.id } : null,
            };
        }
        return null;
    };
    return walk(root)?.match ?? null;
}

/**
 * Locates the leaf node referencing `windowId`, or `null` if absent.
 * @param {BspNode | null} root Tree root node.
 * @param {string} windowId Target window identifier.
 * @returns {BspLeafNode | null}
 */
export function findLeaf(root, windowId) {
    if (!root) {
        return null;
    }
    if (root.type === "leaf") {
        return root.windowId === windowId ? root : null;
    }
    return findLeaf(root.first, windowId) ?? findLeaf(root.second, windowId);
}

/**
 * Locates a split node by `splitId`, or `null` if absent.
 * @param {BspNode | null} root Tree root node.
 * @param {string} splitId Split identifier.
 * @returns {BspSplitNode | null}
 */
export function findSplitNode(root, splitId) {
    if (!root || root.type === "leaf") {
        return null;
    }
    if (root.id === splitId) {
        return root;
    }
    return findSplitNode(root.first, splitId) ?? findSplitNode(root.second, splitId);
}

/**
 * Computes maximum depth of `root` (0 for null, 1 for single leaf).
 * @param {BspNode | null} root Tree root node.
 * @returns {number}
 */
export function getTreeDepth(root) {
    if (!root) {
        return 0;
    }
    if (root.type === "leaf") {
        return 1;
    }
    return 1 + Math.max(getTreeDepth(root.first), getTreeDepth(root.second));
}

/**
 * Inserts `newWindowId` by splitting `targetWindowId` (or creating the root leaf if `root` is null).
 * @param {BspNode | null} root Current tree root.
 * @param {string | null} targetWindowId Leaf window to split (falls back to first leaf if missing).
 * @param {string} newWindowId Window identifier to insert.
 * @param {"auto" | "left" | "right" | "top" | "bottom"} [placement] Relative placement around target.
 * @param {"row" | "column"} [autoAxis] Axis used when `placement === "auto"`.
 * @param {((prefix: string) => string) | null} [idFactory] Optional deterministic ID generator.
 * @returns {BspNode}
 */
export function insertLeaf(
    root,
    targetWindowId,
    newWindowId,
    placement = "auto",
    autoAxis = "row",
    idFactory = null
) {
    const makeId = typeof idFactory === "function" ? idFactory : (prefix) => nextNodeId(prefix);
    const newLeaf = createLeaf(newWindowId, makeId("lf"));
    if (!root) {
        return newLeaf;
    }
    const resolvedTargetId =
        targetWindowId && findLeaf(root, targetWindowId)
            ? targetWindowId
            : listLeafWindowIds(root)[0];
    const { axis, placeBefore } = resolvePlacementDirection(placement, autoAxis);

    const splitTarget = (node) => {
        if (node.type === "leaf") {
            if (node.windowId !== resolvedTargetId) {
                return node;
            }
            const firstChild = placeBefore ? newLeaf : node;
            const secondChild = placeBefore ? node : newLeaf;
            return createSplit(
                /** @type {BspAxis} */ (axis),
                firstChild,
                secondChild,
                0.5,
                makeId("sp")
            );
        }
        const nextFirst = splitTarget(node.first);
        if (nextFirst !== node.first) {
            return { ...node, first: nextFirst };
        }
        const nextSecond = splitTarget(node.second);
        if (nextSecond !== node.second) {
            return { ...node, second: nextSecond };
        }
        return node;
    };
    return splitTarget(root);
}

/**
 * Lists all leaf `windowId` values in deterministic left-to-right / top-to-bottom traversal order.
 * @param {BspNode | null} root Tree root node.
 * @returns {Array<string>}
 */
export function listLeafWindowIds(root) {
    /** @type {Array<string>} */
    const result = [];
    const visit = (node) => {
        if (!node) {
            return;
        }
        if (node.type === "leaf") {
            result.push(node.windowId);
            return;
        }
        visit(node.first);
        visit(node.second);
    };
    visit(root);
    return result;
}

/**
 * Detaches `sourceWindowId` from `root` and reinserts it relative to `targetWindowId`.
 * Self-drops and missing nodes return `{ changed: false, tree: root }`.
 * @param {BspNode | null} root Tree root node.
 * @param {string} sourceWindowId Window being moved.
 * @param {string} targetWindowId Destination sibling window.
 * @param {"left" | "right" | "top" | "bottom"} placement Target edge around `targetWindowId`.
 * @returns {{ changed: boolean, tree: BspNode | null }}
 */
export function moveLeaf(root, sourceWindowId, targetWindowId, placement) {
    if (!root || sourceWindowId === targetWindowId) {
        return { changed: false, tree: root };
    }
    if (!findLeaf(root, sourceWindowId) || !findLeaf(root, targetWindowId)) {
        return { changed: false, tree: root };
    }
    const withoutSource = removeLeaf(root, sourceWindowId);
    if (!withoutSource) {
        return { changed: false, tree: root };
    }
    const reinserted = insertLeaf(withoutSource, targetWindowId, sourceWindowId, placement);
    return { changed: true, tree: reinserted };
}

/**
 * Removes the leaf for `windowId` and promotes its immediate sibling into the collapsed parent slot.
 * @param {BspNode | null} root Tree root node.
 * @param {string} windowId Leaf window to remove.
 * @returns {BspNode | null}
 */
export function removeLeaf(root, windowId) {
    if (!root) {
        return null;
    }
    if (root.type === "leaf") {
        return root.windowId === windowId ? null : root;
    }
    if (root.first.type === "leaf" && root.first.windowId === windowId) {
        return root.second;
    }
    if (root.second.type === "leaf" && root.second.windowId === windowId) {
        return root.first;
    }
    const nextFirst = removeLeaf(root.first, windowId);
    if (nextFirst !== root.first) {
        return nextFirst ? { ...root, first: nextFirst } : root.second;
    }
    const nextSecond = removeLeaf(root.second, windowId);
    if (nextSecond !== root.second) {
        return nextSecond ? { ...root, second: nextSecond } : root.first;
    }
    return root;
}

/**
 * Serializes `root` into a flat node array so JSON nesting depth stays constant (`<= 4`).
 * @param {BspNode | null} root Tree root node.
 * @returns {{ nodes: Array<Record<string, unknown>>, rootNodeId: string | null }}
 */
export function serializeTreeFlat(root) {
    if (!root) {
        return { nodes: [], rootNodeId: null };
    }
    /** @type {Array<Record<string, unknown>>} */
    const nodes = [];
    const visit = (node) => {
        if (!node || nodes.length >= MAX_FLAT_NODES_PER_WORKSPACE) {
            return;
        }
        if (node.type === "leaf") {
            nodes.push({
                id: node.id,
                type: "leaf",
                windowId: node.windowId,
            });
            return;
        }
        nodes.push({
            axis: node.axis,
            firstId: node.first.id,
            id: node.id,
            ratio: clampSplitRatio(node.ratio),
            secondId: node.second.id,
            type: "split",
        });
        visit(node.first);
        visit(node.second);
    };
    visit(root);
    return {
        nodes,
        rootNodeId: root.id,
    };
}

/**
 * Updates the split ratio on the split node matching `splitId`.
 * @param {BspNode | null} root Tree root node.
 * @param {string} splitId Target split identifier.
 * @param {number} nextRatio Desired split ratio.
 * @returns {BspNode | null}
 */
export function setSplitRatio(root, splitId, nextRatio) {
    if (!root || root.type === "leaf") {
        return root;
    }
    if (root.id === splitId) {
        const clamped = clampSplitRatio(nextRatio);
        return clamped === root.ratio ? root : { ...root, ratio: clamped };
    }
    const nextFirst = setSplitRatio(root.first, splitId, nextRatio);
    if (nextFirst !== null && nextFirst !== root.first) {
        return { ...root, first: nextFirst };
    }
    const nextSecond = setSplitRatio(root.second, splitId, nextRatio);
    if (nextSecond !== null && nextSecond !== root.second) {
        return { ...root, second: nextSecond };
    }
    return root;
}

/**
 * Swaps the `windowId` assignments of two existing leaf nodes without changing split topology.
 * @param {BspNode | null} root Tree root node.
 * @param {string} firstWindowId First leaf window ID.
 * @param {string} secondWindowId Second leaf window ID.
 * @returns {BspNode | null}
 */
export function swapLeaves(root, firstWindowId, secondWindowId) {
    if (!root || firstWindowId === secondWindowId) {
        return root;
    }
    if (!findLeaf(root, firstWindowId) || !findLeaf(root, secondWindowId)) {
        return root;
    }
    const replaceIds = (node) => {
        if (node.type === "leaf") {
            if (node.windowId === firstWindowId) {
                return { ...node, windowId: secondWindowId };
            }
            if (node.windowId === secondWindowId) {
                return { ...node, windowId: firstWindowId };
            }
            return node;
        }
        const nextFirst = replaceIds(node.first);
        const nextSecond = replaceIds(node.second);
        if (nextFirst === node.first && nextSecond === node.second) {
            return node;
        }
        return { ...node, first: nextFirst, second: nextSecond };
    };
    return replaceIds(root);
}

/**
 * Flips the split axis (`"row"` <-> `"column"`) of the immediate parent split containing `windowId`.
 * @param {BspNode | null} root Tree root node.
 * @param {string} windowId Focused leaf window identifier.
 * @returns {BspNode | null}
 */
export function toggleSplitAxis(root, windowId) {
    const parentSplit = findParentSplit(root, windowId);
    if (!parentSplit) {
        return root;
    }
    const flippedAxis = parentSplit.axis === "row" ? "column" : "row";
    const updateSplit = (node) => {
        if (node.type === "leaf") {
            return node;
        }
        if (node.id === parentSplit.id) {
            return { ...node, axis: flippedAxis };
        }
        const nextFirst = updateSplit(node.first);
        if (nextFirst !== node.first) {
            return { ...node, first: nextFirst };
        }
        const nextSecond = updateSplit(node.second);
        if (nextSecond !== node.second) {
            return { ...node, second: nextSecond };
        }
        return node;
    };
    return updateSplit(root);
}

/**
 * Wraps the entire root tree with a new outer split placing `windowId` along an outer stage edge.
 * @param {BspNode | null} root Existing tree root.
 * @param {string} windowId Window identifier to place at the root edge.
 * @param {"root-left" | "root-right" | "root-top" | "root-bottom"} rootEdge Outer edge token.
 * @returns {BspNode}
 */
export function wrapRootWithLeaf(root, windowId, rootEdge) {
    const newLeaf = createLeaf(windowId);
    if (!root) {
        return newLeaf;
    }
    const axis = rootEdge === "root-top" || rootEdge === "root-bottom" ? "column" : "row";
    const placeBefore = rootEdge === "root-left" || rootEdge === "root-top";
    return placeBefore
        ? createSplit(axis, newLeaf, root, 0.5)
        : createSplit(axis, root, newLeaf, 0.5);
}

function advanceNodeCounterFromTree(node) {
    if (!node) {
        return;
    }
    const match = GENERATED_NODE_ID_PATTERN.exec(node.id);
    if (match) {
        const parsed = parseSafeRestoredCounter(match[1]);
        if (parsed !== null && parsed > fallbackNodeCounter) {
            fallbackNodeCounter = parsed;
        }
    }
    if (node.type === "split") {
        advanceNodeCounterFromTree(node.first);
        advanceNodeCounterFromTree(node.second);
    }
}

/**
 * @param {BspNode} node
 * @returns {BspNode}
 */
function balanceNode(node) {
    if (node.type === "leaf") {
        return node;
    }
    return {
        ...node,
        first: balanceNode(node.first),
        ratio: 0.5,
        second: balanceNode(node.second),
    };
}

/**
 * @param {"row" | "column"} axis
 * @param {BspNode} first
 * @param {BspNode} second
 * @param {number} [ratio]
 * @param {string} [nodeId]
 * @returns {BspSplitNode}
 */
function createSplit(axis, first, second, ratio = 0.5, nodeId = nextNodeId("sp")) {
    return {
        axis: axis === "column" ? "column" : "row",
        first,
        id: nodeId,
        preserveSplit: true,
        ratio: clampSplitRatio(ratio),
        second,
        type: "split",
    };
}

function deduplicateAndSanitizeNodeIds(node, seenNodeIds) {
    const match = GENERATED_NODE_ID_PATTERN.exec(node.id);
    const unsafeGeneratedId = match !== null && parseSafeRestoredCounter(match[1]) === null;
    let resolvedId = node.id;
    if (unsafeGeneratedId || seenNodeIds.has(resolvedId)) {
        const prefix = node.type === "leaf" ? "lf" : "sp";
        resolvedId = nextNodeId(prefix);
        while (seenNodeIds.has(resolvedId)) {
            resolvedId = nextNodeId(prefix);
        }
    }
    seenNodeIds.add(resolvedId);

    if (node.type === "leaf") {
        return resolvedId === node.id ? node : { ...node, id: resolvedId };
    }
    const nextFirst = deduplicateAndSanitizeNodeIds(node.first, seenNodeIds);
    const nextSecond = deduplicateAndSanitizeNodeIds(node.second, seenNodeIds);
    if (resolvedId === node.id && nextFirst === node.first && nextSecond === node.second) {
        return node;
    }
    return {
        ...node,
        first: nextFirst,
        id: resolvedId,
        second: nextSecond,
    };
}

/**
 * @param {BspNode | null} root
 * @param {string} windowId
 * @returns {BspSplitNode | null}
 */
function findParentSplit(root, windowId) {
    if (!root || root.type === "leaf") {
        return null;
    }
    if (
        (root.first.type === "leaf" && root.first.windowId === windowId) ||
        (root.second.type === "leaf" && root.second.windowId === windowId)
    ) {
        return root;
    }
    return findParentSplit(root.first, windowId) ?? findParentSplit(root.second, windowId);
}

function nextNodeId(prefix) {
    fallbackNodeCounter += 1;
    return `${prefix}-${fallbackNodeCounter}`;
}

function normalizeRestoredNodeIds(root) {
    advanceNodeCounterFromTree(root);
    return deduplicateAndSanitizeNodeIds(root, new Set());
}

function parseSafeRestoredCounter(rawDigits) {
    const parsed = Number.parseInt(rawDigits, 10);
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_SAFE_NODE_COUNTER) {
        return null;
    }
    return parsed;
}

function rebuildFlatNode(nodeId, nodeMap, allowedWindowIds, visitedIds, usedWindowIds, depth) {
    if (depth >= MAX_SPLIT_DEPTH || !isSafeObjectKey(nodeId) || visitedIds.has(nodeId)) {
        return null;
    }
    const raw = nodeMap.get(nodeId);
    if (!raw) {
        return null;
    }
    visitedIds.add(nodeId);
    if (raw.type === "leaf") {
        const windowId = typeof raw.windowId === "string" ? raw.windowId : "";
        if (!windowId || !allowedWindowIds.has(windowId) || usedWindowIds.has(windowId)) {
            return null;
        }
        usedWindowIds.add(windowId);
        return createLeaf(windowId, raw.id);
    }
    if (raw.type !== "split") {
        return null;
    }
    const first = rebuildFlatNode(
        raw.firstId,
        nodeMap,
        allowedWindowIds,
        visitedIds,
        usedWindowIds,
        depth + 1
    );
    const second = rebuildFlatNode(
        raw.secondId,
        nodeMap,
        allowedWindowIds,
        visitedIds,
        usedWindowIds,
        depth + 1
    );
    if (first && second) {
        return createSplit(raw.axis, first, second, raw.ratio, raw.id);
    }
    return first ?? second ?? null;
}

function resolvePlacementDirection(placement, autoAxis) {
    if (placement === "left") {
        return { axis: "row", placeBefore: true };
    }
    if (placement === "right") {
        return { axis: "row", placeBefore: false };
    }
    if (placement === "top") {
        return { axis: "column", placeBefore: true };
    }
    if (placement === "bottom") {
        return { axis: "column", placeBefore: false };
    }
    return {
        axis: autoAxis === "column" ? "column" : "row",
        placeBefore: false,
    };
}
