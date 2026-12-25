// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

import {
    balanceTree,
    countLeaves,
    createLeaf,
    deserializeTreeFlat,
    findLeaf,
    getTreeDepth,
    insertLeaf,
    listLeafWindowIds,
    moveLeaf,
    removeLeaf,
    serializeTreeFlat,
    setSplitRatio,
    swapLeaves,
    toggleSplitAxis,
    wrapRootWithLeaf,
} from "../../frontend/tiling/bsp_tree.js";
import { MAX_SPLIT_DEPTH, MAX_SPLIT_RATIO, MIN_SPLIT_RATIO } from "../../frontend/tiling/types.js";

test("insertLeaf splits target leaf along requested axis and placement", () => {
    const root = createLeaf("win-1", "lf-1");
    const splitRight = insertLeaf(root, "win-1", "win-2", "right", "row", () => "id-1");
    assert.equal(splitRight.type, "split");
    assert.equal(splitRight.axis, "row");
    assert.equal(splitRight.first.windowId, "win-1");
    assert.equal(splitRight.second.windowId, "win-2");

    const splitTop = insertLeaf(splitRight, "win-2", "win-3", "top", "column", () => "id-2");
    assert.equal(countLeaves(splitTop), 3);
    assert.deepEqual(listLeafWindowIds(splitTop), ["win-1", "win-3", "win-2"]);
    assert.equal(splitTop.second.type, "split");
    assert.equal(splitTop.second.axis, "column");
    assert.equal(splitTop.second.first.windowId, "win-3");
    assert.equal(splitTop.second.second.windowId, "win-2");
});

test("removeLeaf collapses parent split and promotes sibling without altering other branches", () => {
    let tree = createLeaf("win-1", "lf-1");
    tree = insertLeaf(tree, "win-1", "win-2", "right", "row");
    tree = insertLeaf(tree, "win-2", "win-3", "bottom", "column");

    const afterRemove = removeLeaf(tree, "win-3");
    assert.equal(countLeaves(afterRemove), 2);
    assert.equal(afterRemove.type, "split");
    assert.equal(afterRemove.axis, "row");
    assert.equal(afterRemove.first.windowId, "win-1");
    assert.equal(afterRemove.second.windowId, "win-2");

    const single = removeLeaf(afterRemove, "win-1");
    assert.equal(single.type, "leaf");
    assert.equal(single.windowId, "win-2");

    const empty = removeLeaf(single, "win-2");
    assert.equal(empty, null);
});

test("swapLeaves exchanges two leaf windowIds without changing split structure or ratios", () => {
    let tree = createLeaf("win-1", "lf-1");
    tree = insertLeaf(tree, "win-1", "win-2", "right", "row");
    tree = setSplitRatio(tree, tree.id, 0.7);
    tree = insertLeaf(tree, "win-2", "win-3", "bottom", "column");

    const swapped = swapLeaves(tree, "win-1", "win-3");
    assert.equal(swapped.ratio, 0.7);
    assert.deepEqual(listLeafWindowIds(swapped), ["win-3", "win-2", "win-1"]);
    assert.equal(findLeaf(swapped, "win-3").id, tree.first.id);
});

test("moveLeaf detaches source, inserts next to target, and ignores self-drops", () => {
    let tree = createLeaf("win-1", "lf-1");
    tree = insertLeaf(tree, "win-1", "win-2", "right", "row");
    tree = insertLeaf(tree, "win-2", "win-3", "bottom", "column");

    const selfNoOp = moveLeaf(tree, "win-2", "win-2", "left");
    assert.equal(selfNoOp.changed, false);
    assert.deepEqual(listLeafWindowIds(selfNoOp.tree), ["win-1", "win-2", "win-3"]);

    const moved = moveLeaf(tree, "win-3", "win-1", "top");
    assert.equal(moved.changed, true);
    assert.deepEqual(listLeafWindowIds(moved.tree), ["win-3", "win-1", "win-2"]);
    assert.equal(moved.tree.first.type, "split");
    assert.equal(moved.tree.first.axis, "column");
    assert.equal(moved.tree.second.type, "leaf");
    assert.equal(moved.tree.second.windowId, "win-2");
});

test("wrapRootWithLeaf wraps entire tree at outer stage edges", () => {
    let tree = createLeaf("win-1", "lf-1");
    tree = insertLeaf(tree, "win-1", "win-2", "right", "row");

    const wrappedBottom = wrapRootWithLeaf(tree, "win-3", "root-bottom");
    assert.equal(wrappedBottom.type, "split");
    assert.equal(wrappedBottom.axis, "column");
    assert.equal(wrappedBottom.second.windowId, "win-3");
    assert.equal(wrappedBottom.first.axis, "row");

    const wrappedLeft = wrapRootWithLeaf(tree, "win-4", "root-left");
    assert.equal(wrappedLeft.axis, "row");
    assert.equal(wrappedLeft.first.windowId, "win-4");
});

test("setSplitRatio clamps bounds, toggleSplitAxis flips parent axis, balanceTree resets ratios", () => {
    let tree = createLeaf("win-1", "lf-1");
    tree = insertLeaf(tree, "win-1", "win-2", "right", "row");
    tree = setSplitRatio(tree, tree.id, 0.99);
    assert.equal(tree.ratio, MAX_SPLIT_RATIO);

    tree = setSplitRatio(tree, tree.id, 0.01);
    assert.equal(tree.ratio, MIN_SPLIT_RATIO);

    const flipped = toggleSplitAxis(tree, "win-2");
    assert.equal(flipped.axis, "column");

    const balanced = balanceTree(flipped);
    assert.equal(balanced.ratio, 0.5);
});

test("serializeTreeFlat and deserializeTreeFlat round-trip with constant JSON depth and reject cycles", () => {
    let tree = createLeaf("win-1", "lf-1");
    for (let index = 2; index <= MAX_SPLIT_DEPTH; index += 1) {
        tree = insertLeaf(
            tree,
            `win-${index - 1}`,
            `win-${index}`,
            index % 2 === 0 ? "right" : "bottom"
        );
    }
    assert.ok(getTreeDepth(tree) <= MAX_SPLIT_DEPTH);

    const flat = serializeTreeFlat(tree);
    assert.equal(typeof flat.rootNodeId, "string");
    assert.ok(Array.isArray(flat.nodes));
    assert.equal(flat.nodes.length, 2 * MAX_SPLIT_DEPTH - 1);

    const allowedWindows = new Set(listLeafWindowIds(tree));
    const hydrated = deserializeTreeFlat(flat, allowedWindows);
    assert.deepEqual(listLeafWindowIds(hydrated), listLeafWindowIds(tree));

    const cyclic = {
        nodes: [
            { axis: "row", firstId: "sp-2", id: "sp-1", ratio: 0.5, secondId: "lf-1", type: "split" },
            { axis: "column", firstId: "sp-1", id: "sp-2", ratio: 0.5, secondId: "lf-2", type: "split" },
            { id: "lf-1", type: "leaf", windowId: "win-1" },
            { id: "lf-2", type: "leaf", windowId: "win-2" },
        ],
        rootNodeId: "sp-1",
    };
    const sanitizedCyclic = deserializeTreeFlat(cyclic, new Set(["win-1", "win-2"]));
    assert.deepEqual(listLeafWindowIds(sanitizedCyclic), ["win-2", "win-1"]);

    const pureCycle = {
        nodes: [
            { axis: "row", firstId: "sp-2", id: "sp-1", ratio: 0.5, secondId: "sp-2", type: "split" },
            { axis: "column", firstId: "sp-1", id: "sp-2", ratio: 0.5, secondId: "sp-1", type: "split" },
        ],
        rootNodeId: "sp-1",
    };
    assert.equal(deserializeTreeFlat(pureCycle, new Set(["win-1"])), null);

    const missingWindow = deserializeTreeFlat(flat, new Set(["win-1", "win-3"]));
    assert.deepEqual(listLeafWindowIds(missingWindow), ["win-1", "win-3"]);
});

test("deserializeTreeFlat advances node counter past restored IDs and mints fresh IDs for unsafe numeric suffixes", () => {
    const collectAllNodeIds = (node, list = []) => {
        if (!node) {
            return list;
        }
        list.push(node.id);
        if (node.type === "split") {
            collectAllNodeIds(node.first, list);
            collectAllNodeIds(node.second, list);
        }
        return list;
    };

    const probeLeaf = createLeaf("probe");
    const baseCounter = Number.parseInt(probeLeaf.id.slice(3), 10);
    const immediateCollisionPayload = {
        nodes: [
            {
                axis: "row",
                firstId: `lf-${baseCounter + 1}`,
                id: `sp-${baseCounter + 2}`,
                ratio: 0.5,
                secondId: `lf-${baseCounter + 3}`,
                type: "split",
            },
            { id: `lf-${baseCounter + 1}`, type: "leaf", windowId: "win-1" },
            { id: `lf-${baseCounter + 3}`, type: "leaf", windowId: "win-2" },
        ],
        rootNodeId: `sp-${baseCounter + 2}`,
    };

    let tree = deserializeTreeFlat(immediateCollisionPayload, new Set(["win-1", "win-2"]));
    assert.ok(tree);
    tree = insertLeaf(tree, "win-2", "win-3", "bottom", "column");
    const moved = moveLeaf(tree, "win-3", "win-1", "top");
    assert.equal(moved.changed, true);
    const wrapped = wrapRootWithLeaf(moved.tree, "win-4", "root-left");

    const allIds = collectAllNodeIds(wrapped);
    assert.equal(
        new Set(allIds).size,
        allIds.length,
        `expected zero duplicate node IDs after deserialize + mutations, got: ${allIds.join(", ")}`
    );

    const overflowPayload = {
        nodes: [
            {
                axis: "row",
                firstId: `lf-${Number.MAX_SAFE_INTEGER}`,
                id: "sp-99999999999999999999",
                ratio: 0.5,
                secondId: "lf-50010",
                type: "split",
            },
            { id: `lf-${Number.MAX_SAFE_INTEGER}`, type: "leaf", windowId: "win-a" },
            { id: "lf-50010", type: "leaf", windowId: "win-b" },
        ],
        rootNodeId: "sp-99999999999999999999",
    };
    let overflowTree = deserializeTreeFlat(overflowPayload, new Set(["win-a", "win-b"]));
    assert.ok(overflowTree);
    assert.notEqual(
        overflowTree.id,
        "sp-99999999999999999999",
        "out-of-safe-range split ID must be replaced with a freshly minted safe ID"
    );
    assert.notEqual(
        overflowTree.first.id,
        `lf-${Number.MAX_SAFE_INTEGER}`,
        "MAX_SAFE_INTEGER leaf ID must be replaced with a freshly minted safe ID"
    );
    overflowTree = insertLeaf(overflowTree, "win-b", "win-c", "right", "row");
    const overflowIds = collectAllNodeIds(overflowTree);
    assert.equal(new Set(overflowIds).size, overflowIds.length);
});

test("deserializeTreeFlat enforces strict MAX_SPLIT_DEPTH without off-by-one overflow", () => {
    // Build a flat serialized chain of depth MAX_SPLIT_DEPTH + 1 (splits at depth 0..7, leaves at depth 8).
    const nodes = [];
    const allowedWindows = new Set();
    for (let index = 0; index < MAX_SPLIT_DEPTH; index += 1) {
        const leftWindowId = `win-depth-${index}`;
        const leftLeafId = `lf-depth-${index}`;
        allowedWindows.add(leftWindowId);
        nodes.push({ id: leftLeafId, type: "leaf", windowId: leftWindowId });
        const secondId =
            index === MAX_SPLIT_DEPTH - 1
                ? `lf-depth-extra`
                : `sp-depth-${index + 1}`;
        nodes.push({
            axis: "row",
            firstId: leftLeafId,
            id: `sp-depth-${index}`,
            ratio: 0.5,
            secondId,
            type: "split",
        });
    }
    allowedWindows.add("win-depth-extra");
    nodes.push({ id: "lf-depth-extra", type: "leaf", windowId: "win-depth-extra" });

    const hydrated = deserializeTreeFlat(
        { nodes, rootNodeId: "sp-depth-0" },
        allowedWindows
    );
    assert.ok(hydrated);
    assert.ok(
        getTreeDepth(hydrated) <= MAX_SPLIT_DEPTH,
        `hydrated tree depth ${getTreeDepth(hydrated)} must not exceed MAX_SPLIT_DEPTH (${MAX_SPLIT_DEPTH})`
    );
});
