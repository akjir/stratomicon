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
} from "../../frontend/bsp_tree.js";
import { MAX_SPLIT_DEPTH, MAX_SPLIT_RATIO, MIN_SPLIT_RATIO } from "../../frontend/tile_types.js";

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
