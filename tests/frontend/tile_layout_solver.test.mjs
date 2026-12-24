// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

import { createLeaf, insertLeaf, setSplitRatio } from "../../frontend/bsp_tree.js";
import {
    chooseDwindleAxis,
    clampSplitRatioForBounds,
    computeStageLayout,
    computeSubtreeMinSize,
    findSpatialNeighbor,
    resolveDropZone,
} from "../../frontend/layout_solver.js";

test("chooseDwindleAxis picks row on wide rects and column on tall rects with multiplier", () => {
    assert.equal(chooseDwindleAxis({ height: 600, width: 900 }, 1.0), "row");
    assert.equal(chooseDwindleAxis({ height: 800, width: 600 }, 1.0), "column");
    assert.equal(chooseDwindleAxis({ height: 600, width: 650 }, 1.2), "column");
    assert.equal(chooseDwindleAxis({ height: 600, width: 800 }, 1.2), "row");
});

test("computeStageLayout conserves exact integer pixels with gaps and emits gutters", () => {
    let tree = createLeaf("win-1", "lf-1");
    tree = insertLeaf(tree, "win-1", "win-2", "right", "row");
    tree = insertLeaf(tree, "win-2", "win-3", "bottom", "column");

    const stageRect = { height: 800, width: 1200 };
    const layout = computeStageLayout(tree, stageRect, {
        gapPx: 6,
        minTileHeight: 180,
        minTileWidth: 280,
        outerGapPx: 6,
    });

    assert.equal(layout.exceedsStageBounds, false);
    assert.equal(layout.leafRects.size, 3);
    assert.equal(layout.gutters.length, 2);

    const rect1 = layout.leafRects.get("win-1");
    const rect2 = layout.leafRects.get("win-2");
    const rect3 = layout.leafRects.get("win-3");

    assert.equal(rect1.x, 6);
    assert.equal(rect1.y, 6);
    assert.equal(rect1.height, 788);
    assert.equal(rect1.width + 6 + rect2.width, 1188);
    assert.equal(rect2.x, rect1.x + rect1.width + 6);
    assert.equal(rect2.height + 6 + rect3.height, 788);
    assert.equal(rect3.y, rect2.y + rect2.height + 6);
});

test("computeSubtreeMinSize and clampSplitRatioForBounds protect nested panes from crushing", () => {
    let tree = createLeaf("win-1", "lf-1");
    tree = insertLeaf(tree, "win-1", "win-2", "right", "row");
    tree = insertLeaf(tree, "win-2", "win-3", "right", "row");

    const minSize = computeSubtreeMinSize(tree, {
        gapPx: 4,
        minTileHeight: 180,
        minTileWidth: 280,
    });
    assert.equal(minSize.width, 280 * 3 + 8);
    assert.equal(minSize.height, 180);

    const splitRect = { height: 600, width: 1000, x: 0, y: 0 };
    const clampedHigh = clampSplitRatioForBounds(tree, splitRect, 0.9, {
        gapPx: 4,
        minTileHeight: 180,
        minTileWidth: 280,
    });
    const availableWidth = 1000 - 4;
    const rightMinWidth = 280 * 2 + 4;
    const secondWidth = availableWidth - Math.round(availableWidth * clampedHigh);
    assert.ok(
        secondWidth >= rightMinWidth - 1,
        `second subtree must remain readable (got ${secondWidth})`
    );

    const overflowLayout = computeStageLayout(
        tree,
        { height: 600, width: 700 },
        {
            gapPx: 4,
            minTileHeight: 180,
            minTileWidth: 280,
            outerGapPx: 4,
        }
    );
    assert.equal(overflowLayout.exceedsStageBounds, true);
});

test("resolveDropZone detects root perimeter bands, leaf 5-zones, and ignores source leaf", () => {
    let tree = createLeaf("win-1", "lf-1");
    tree = insertLeaf(tree, "win-1", "win-2", "right", "row");
    const stageRect = { height: 600, left: 100, top: 50, width: 1000 };
    const layout = computeStageLayout(
        tree,
        { height: 600, width: 1000 },
        {
            gapPx: 4,
            minTileHeight: 180,
            minTileWidth: 280,
            outerGapPx: 4,
        }
    );

    const rootLeft = resolveDropZone(104, 350, stageRect, layout.leafRects, "win-2");
    assert.equal(rootLeft.kind, "root");
    assert.equal(rootLeft.placement, "root-left");

    const rootBottom = resolveDropZone(600, 646, stageRect, layout.leafRects, "win-2");
    assert.equal(rootBottom.kind, "root");
    assert.equal(rootBottom.placement, "root-bottom");

    const selfZone = resolveDropZone(850, 350, stageRect, layout.leafRects, "win-2");
    assert.equal(selfZone, null);

    const rect1 = layout.leafRects.get("win-1");
    const centerDrop = resolveDropZone(
        stageRect.left + rect1.x + rect1.width * 0.5,
        stageRect.top + rect1.y + rect1.height * 0.5,
        stageRect,
        layout.leafRects,
        "win-2"
    );
    assert.equal(centerDrop.kind, "leaf");
    assert.equal(centerDrop.targetWindowId, "win-1");
    assert.equal(centerDrop.placement, "center");

    const rightEdgeDrop = resolveDropZone(
        stageRect.left + rect1.x + rect1.width * 0.9,
        stageRect.top + rect1.y + rect1.height * 0.5,
        stageRect,
        layout.leafRects,
        "win-2"
    );
    assert.equal(rightEdgeDrop.kind, "leaf");
    assert.equal(rightEdgeDrop.placement, "right");
});

test("findSpatialNeighbor selects adjacent directional window by overlap and distance", () => {
    let tree = createLeaf("win-1", "lf-1");
    tree = insertLeaf(tree, "win-1", "win-2", "right", "row");
    tree = setSplitRatio(tree, tree.id, 0.5);
    tree = insertLeaf(tree, "win-2", "win-3", "bottom", "column");

    const layout = computeStageLayout(
        tree,
        { height: 600, width: 1000 },
        {
            gapPx: 4,
            minTileHeight: 180,
            minTileWidth: 280,
            outerGapPx: 4,
        }
    );

    assert.equal(findSpatialNeighbor(layout.leafRects, "win-1", "right"), "win-2");
    assert.equal(findSpatialNeighbor(layout.leafRects, "win-2", "down"), "win-3");
    assert.equal(findSpatialNeighbor(layout.leafRects, "win-3", "up"), "win-2");
    assert.equal(findSpatialNeighbor(layout.leafRects, "win-3", "left"), "win-1");
    assert.equal(findSpatialNeighbor(layout.leafRects, "win-1", "left"), null);
});
