// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure deterministic geometric layout algorithms (`radial` concentric rings and `hierarchical`
 * layered DAG with 2-pass barycenter crossing reduction) for the optional Core `app-graph` plugin.
 */

/** @typedef {import("./graph_physics.js").GraphLayoutState} GraphLayoutState */
/** @typedef {import("./graph_physics.js").LayoutNode} LayoutNode */

/**
 * Places unpinned nodes in deterministic top-to-bottom DAG layers using BFS depth from local
 * center or global roots, followed by 2-pass barycenter ordering to reduce edge crossings.
 * @param {GraphLayoutState} layout Active layout state mutated in place.
 * @param {number} linkDistance Active link distance spacing parameter (`30..160`).
 */
export function applyHierarchicalLayout(layout, linkDistance) {
    const nodes = layout.nodes;
    const nodeCount = nodes.length;
    if (nodeCount === 0) {
        return;
    }
    const layerStepY = Math.max(76, linkDistance * 1.45);
    const colStepX = Math.max(64, linkDistance * 1.05);

    /** @type {Array<Array<number>>} */
    const outgoing = Array.from({ length: nodeCount }, () => []);
    /** @type {Array<Array<number>>} */
    const incoming = Array.from({ length: nodeCount }, () => []);
    for (const edge of layout.edges) {
        outgoing[edge.sourceIndex].push(edge.targetIndex);
        incoming[edge.targetIndex].push(edge.sourceIndex);
    }

    const layerByIndex = new Int32Array(nodeCount).fill(-1);
    if (layout.mode === "local") {
        for (let index = 0; index < nodeCount; index += 1) {
            const node = nodes[index];
            layerByIndex[index] = node.isCenter ? 0 : Math.max(1, node.hopDistance ?? 1);
        }
    } else {
        assignGlobalHierarchicalLayers(nodes, outgoing, incoming, layerByIndex);
    }

    let maxConnectedLayer = 0;
    for (let index = 0; index < nodeCount; index += 1) {
        if (layerByIndex[index] > maxConnectedLayer) {
            maxConnectedLayer = layerByIndex[index];
        }
    }
    const orphanLayer = maxConnectedLayer + 1;
    /** @type {Map<number, Array<number>>} */
    const layers = new Map();
    for (let index = 0; index < nodeCount; index += 1) {
        const layer = layerByIndex[index] >= 0 ? layerByIndex[index] : orphanLayer;
        layerByIndex[index] = layer;
        let bucket = layers.get(layer);
        if (!bucket) {
            bucket = [];
            layers.set(layer, bucket);
        }
        bucket.push(index);
    }

    const sortedLayerKeys = [...layers.keys()].sort((left, right) => left - right);
    const slotByIndex = new Float64Array(nodeCount);
    for (const layerKey of sortedLayerKeys) {
        const members = layers.get(layerKey) ?? [];
        members.sort((left, right) => {
            if (nodes[right].degree !== nodes[left].degree) {
                return nodes[right].degree - nodes[left].degree;
            }
            return nodes[left].id.localeCompare(nodes[right].id);
        });
        for (let slot = 0; slot < members.length; slot += 1) {
            slotByIndex[members[slot]] = slot;
        }
    }

    // Two barycenter passes reduce edge crossings deterministically in O(V + E).
    for (let pass = 0; pass < 2; pass += 1) {
        for (let layerPos = 1; layerPos < sortedLayerKeys.length; layerPos += 1) {
            const members = layers.get(sortedLayerKeys[layerPos]) ?? [];
            const barycenters = new Map();
            for (const nodeIndex of members) {
                const parents = incoming[nodeIndex];
                if (parents.length === 0) {
                    barycenters.set(nodeIndex, slotByIndex[nodeIndex]);
                    continue;
                }
                let sum = 0;
                for (const parentIndex of parents) {
                    sum += slotByIndex[parentIndex];
                }
                barycenters.set(nodeIndex, sum / parents.length);
            }
            members.sort(
                (left, right) =>
                    (barycenters.get(left) ?? 0) - (barycenters.get(right) ?? 0) ||
                    nodes[left].id.localeCompare(nodes[right].id)
            );
            for (let slot = 0; slot < members.length; slot += 1) {
                slotByIndex[members[slot]] = slot;
            }
        }
    }

    const totalHeight = Math.max(0, sortedLayerKeys.length - 1) * layerStepY;
    const startY = -totalHeight * 0.5;
    for (let layerPos = 0; layerPos < sortedLayerKeys.length; layerPos += 1) {
        const members = layers.get(sortedLayerKeys[layerPos]) ?? [];
        const y = startY + layerPos * layerStepY;
        const rowWidth = Math.max(0, members.length - 1) * colStepX;
        const startX = -rowWidth * 0.5;
        for (let slot = 0; slot < members.length; slot += 1) {
            const node = nodes[members[slot]];
            if (!node.pinned) {
                node.x = startX + slot * colStepX;
                node.y = y;
                node.velocityX = 0;
                node.velocityY = 0;
            }
        }
    }
    layout.positionVersion += 1;
}

/**
 * Places unpinned nodes on deterministic concentric rings (by hop distance in local mode, or
 * descending link degree tiers with orphans on the outermost ring in global mode).
 * @param {GraphLayoutState} layout Active layout state mutated in place.
 * @param {number} linkDistance Active link distance spacing parameter (`30..160`).
 */
export function applyRadialLayout(layout, linkDistance) {
    const nodes = layout.nodes;
    const nodeCount = nodes.length;
    if (nodeCount === 0) {
        return;
    }
    const ringStep = Math.max(76, linkDistance * 1.65);

    /** @type {Map<number, Array<LayoutNode>>} */
    const rings = new Map();
    if (layout.mode === "local") {
        for (const node of nodes) {
            const ringKey = node.isCenter ? 0 : Math.max(1, node.hopDistance ?? 1);
            let bucket = rings.get(ringKey);
            if (!bucket) {
                bucket = [];
                rings.set(ringKey, bucket);
            }
            bucket.push(node);
        }
    } else {
        const connected = nodes
            .filter((node) => !node.isOrphan)
            .sort(
                (left, right) =>
                    right.degree - left.degree ||
                    left.groupKey.localeCompare(right.groupKey) ||
                    left.id.localeCompare(right.id)
            );
        const orphans = nodes
            .filter((node) => node.isOrphan)
            .sort(
                (left, right) =>
                    left.groupKey.localeCompare(right.groupKey) ||
                    left.id.localeCompare(right.id)
            );
        let ringKey = 0;
        let offset = 0;
        while (offset < connected.length) {
            const capacity = ringKey === 0 ? 1 : Math.max(6, ringKey * 12);
            rings.set(ringKey, connected.slice(offset, offset + capacity));
            offset += capacity;
            ringKey += 1;
        }
        if (orphans.length > 0) {
            rings.set(Math.max(1, ringKey), orphans);
        }
    }

    const sortedRings = [...rings.keys()].sort((left, right) => left - right);
    for (const ringKey of sortedRings) {
        const members = rings.get(ringKey) ?? [];
        members.sort(
            (left, right) =>
                left.groupKey.localeCompare(right.groupKey) ||
                right.degree - left.degree ||
                left.id.localeCompare(right.id)
        );
        if (ringKey === 0 && members.length === 1) {
            const center = members[0];
            if (!center.pinned) {
                center.x = 0;
                center.y = 0;
                center.velocityX = 0;
                center.velocityY = 0;
            }
            continue;
        }
        const radius = Math.max(
            ringKey * ringStep,
            (members.length * 26) / (Math.PI * 2)
        );
        for (let slot = 0; slot < members.length; slot += 1) {
            const node = members[slot];
            if (node.pinned) {
                continue;
            }
            const angle = (slot / members.length) * Math.PI * 2 - Math.PI * 0.5;
            node.x = Math.cos(angle) * radius;
            node.y = Math.sin(angle) * radius;
            node.velocityX = 0;
            node.velocityY = 0;
        }
    }
    layout.positionVersion += 1;
}

function assignGlobalHierarchicalLayers(nodes, outgoing, incoming, layerByIndex) {
    const nodeCount = nodes.length;
    /** @type {Array<number>} */
    const roots = [];
    for (let index = 0; index < nodeCount; index += 1) {
        if (!nodes[index].isOrphan && incoming[index].length === 0) {
            roots.push(index);
        }
    }
    if (roots.length === 0) {
        const connectedIndices = [];
        for (let index = 0; index < nodeCount; index += 1) {
            if (!nodes[index].isOrphan) {
                connectedIndices.push(index);
            }
        }
        connectedIndices.sort((left, right) => nodes[right].degree - nodes[left].degree);
        if (connectedIndices.length > 0) {
            roots.push(connectedIndices[0]);
        }
    }

    const queue = [];
    for (const rootIndex of roots) {
        layerByIndex[rootIndex] = 0;
        queue.push(rootIndex);
    }
    let head = 0;
    while (head < queue.length) {
        const current = queue[head];
        head += 1;
        const nextLayer = layerByIndex[current] + 1;
        for (const neighbor of outgoing[current]) {
            if (layerByIndex[neighbor] === -1) {
                layerByIndex[neighbor] = nextLayer;
                queue.push(neighbor);
            }
        }
    }

    for (let start = 0; start < nodeCount; start += 1) {
        if (layerByIndex[start] !== -1 || nodes[start].isOrphan) {
            continue;
        }
        layerByIndex[start] = 0;
        const subQueue = [start];
        let subHead = 0;
        while (subHead < subQueue.length) {
            const current = subQueue[subHead];
            subHead += 1;
            const nextLayer = layerByIndex[current] + 1;
            for (const neighbor of outgoing[current]) {
                if (layerByIndex[neighbor] === -1) {
                    layerByIndex[neighbor] = nextLayer;
                    subQueue.push(neighbor);
                }
            }
            for (const neighbor of incoming[current]) {
                if (layerByIndex[neighbor] === -1) {
                    layerByIndex[neighbor] = nextLayer;
                    subQueue.push(neighbor);
                }
            }
        }
    }
}
