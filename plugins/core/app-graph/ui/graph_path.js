// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure DOM-free shortest-path BFS finder over visible graph nodes and edges for the optional
 * Core `app-graph` plugin.
 */

/** @typedef {"directed" | "undirected"} GraphPathMode */

/**
 * @typedef {{
 *   edgeKeys: Set<string>,
 *   hops: number,
 *   mode: GraphPathMode,
 *   nodeIds: Array<string>,
 *   nodeSet: Set<string>,
 *   sourceId: string,
 *   targetId: string,
 * }} GraphPathResult
 */

/**
 * Builds a canonical edge lookup key matching `"sourceId\0targetId"`.
 * @param {string} sourceId Source entity ID.
 * @param {string} targetId Target entity ID.
 * @returns {string}
 */
export function buildGraphEdgeKey(sourceId, targetId) {
    return `${sourceId}\0${targetId}`;
}

/**
 * Computes one shortest path between `sourceId` and `targetId` across visible graph nodes
 * via `O(V + E)` iterative BFS. Returns `null` when either endpoint is missing or unreachable.
 * @param {{
 *   edges: ReadonlyArray<LinkGraphEdge>,
 *   mode?: GraphPathMode,
 *   sourceId: string | null,
 *   targetId: string | null,
 *   visibleNodeIds: ReadonlySet<string>,
 * }} options Path search parameters.
 * @returns {GraphPathResult | null}
 */
export function findShortestGraphPath(options) {
    const mode = options.mode === "directed" ? "directed" : "undirected";
    const sourceId = typeof options.sourceId === "string" ? options.sourceId : null;
    const targetId = typeof options.targetId === "string" ? options.targetId : null;
    const visibleNodeIds = options.visibleNodeIds;
    if (
        sourceId === null ||
        targetId === null ||
        !visibleNodeIds.has(sourceId) ||
        !visibleNodeIds.has(targetId)
    ) {
        return null;
    }
    if (sourceId === targetId) {
        return {
            edgeKeys: new Set(),
            hops: 0,
            mode,
            nodeIds: [sourceId],
            nodeSet: new Set([sourceId]),
            sourceId,
            targetId,
        };
    }

    /** @type {Map<string, Array<{ edgeKey: string, neighborId: string }>>} */
    const adjacency = new Map();
    for (const edge of options.edges) {
        if (!visibleNodeIds.has(edge.sourceId) || !visibleNodeIds.has(edge.targetId)) {
            continue;
        }
        if (edge.sourceId === edge.targetId) {
            continue;
        }
        const forwardKey = buildGraphEdgeKey(edge.sourceId, edge.targetId);
        pushNeighbor(adjacency, edge.sourceId, { edgeKey: forwardKey, neighborId: edge.targetId });
        if (mode === "undirected") {
            pushNeighbor(adjacency, edge.targetId, {
                edgeKey: forwardKey,
                neighborId: edge.sourceId,
            });
        }
    }

    /** @type {Map<string, { edgeKey: string, prevId: string } | null>} */
    const parentById = new Map();
    parentById.set(sourceId, null);
    const queue = [sourceId];
    let headIndex = 0;
    let found = false;

    while (headIndex < queue.length) {
        const currentId = queue[headIndex];
        headIndex += 1;
        if (currentId === targetId) {
            found = true;
            break;
        }
        const neighbors = adjacency.get(currentId);
        if (!neighbors) {
            continue;
        }
        for (const step of neighbors) {
            if (parentById.has(step.neighborId)) {
                continue;
            }
            parentById.set(step.neighborId, { edgeKey: step.edgeKey, prevId: currentId });
            if (step.neighborId === targetId) {
                found = true;
                break;
            }
            queue.push(step.neighborId);
        }
        if (found) {
            break;
        }
    }

    if (!found) {
        return null;
    }

    /** @type {Array<string>} */
    const reversedNodes = [targetId];
    /** @type {Set<string>} */
    const edgeKeys = new Set();
    let cursor = targetId;
    while (cursor !== sourceId) {
        const step = parentById.get(cursor);
        if (!step) {
            return null;
        }
        edgeKeys.add(step.edgeKey);
        cursor = step.prevId;
        reversedNodes.push(cursor);
    }
    reversedNodes.reverse();

    return {
        edgeKeys,
        hops: Math.max(0, reversedNodes.length - 1),
        mode,
        nodeIds: reversedNodes,
        nodeSet: new Set(reversedNodes),
        sourceId,
        targetId,
    };
}

function pushNeighbor(adjacency, nodeId, entry) {
    let list = adjacency.get(nodeId);
    if (!list) {
        list = [];
        adjacency.set(nodeId, list);
    }
    list.push(entry);
}
