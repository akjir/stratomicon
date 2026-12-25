// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

import { createLeaf, insertLeaf, setSplitRatio } from "../../frontend/tiling/bsp_tree.js";
import {
    chooseDwindleAxis,
    clampSplitRatioForBounds,
    computeStageLayout,
    computeSubtreeMinSize,
    findSpatialNeighbor,
    resolveDropZone,
} from "../../frontend/tiling/layout_solver.js";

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

test("findSpatialNeighbor rejects perpendicular overlapping panes in all four directions", () => {
    // Horizontal layout with a bottom full-width pane below a narrower top-left pane:
    // bottom pane's centerX (500) is to the right of top-left's centerX (250), but edgeGap = -500 < -2.
    const topLeftWithBottomFull = new Map([
        ["top-left", { height: 300, width: 500, x: 0, y: 0 }],
        ["bottom-full", { height: 300, width: 1000, x: 0, y: 306 }],
    ]);
    assert.equal(
        findSpatialNeighbor(topLeftWithBottomFull, "top-left", "right"),
        null,
        "right search must not select a perpendicular bottom pane whose edgeGap < -2"
    );

    const topRightWithBottomFull = new Map([
        ["top-right", { height: 300, width: 500, x: 500, y: 0 }],
        ["bottom-full", { height: 300, width: 1000, x: 0, y: 306 }],
    ]);
    assert.equal(
        findSpatialNeighbor(topRightWithBottomFull, "top-right", "left"),
        null,
        "left search must not select a perpendicular bottom pane whose edgeGap < -2"
    );

    const leftTopWithRightFull = new Map([
        ["left-top", { height: 300, width: 400, x: 0, y: 0 }],
        ["right-full", { height: 600, width: 400, x: 406, y: 0 }],
    ]);
    assert.equal(
        findSpatialNeighbor(leftTopWithRightFull, "left-top", "down"),
        null,
        "down search must not select a perpendicular right pane whose edgeGap < -2"
    );

    const leftBottomWithRightFull = new Map([
        ["left-bottom", { height: 300, width: 400, x: 0, y: 300 }],
        ["right-full", { height: 600, width: 400, x: 406, y: 0 }],
    ]);
    assert.equal(
        findSpatialNeighbor(leftBottomWithRightFull, "left-bottom", "up"),
        null,
        "up search must not select a perpendicular right pane whose edgeGap < -2"
    );
});

test("computeStageLayout precomputes subtree min sizes once in O(n) rather than O(n^2)", () => {
    let tree = createLeaf("win-1", "lf-1");
    for (let index = 2; index <= 8; index += 1) {
        tree = insertLeaf(tree, `win-${index - 1}`, `win-${index}`, "right", "row");
    }

    let minSizeLookupCount = 0;
    const minSizeBacking = new Map();
    for (let index = 1; index <= 8; index += 1) {
        minSizeBacking.set(`win-${index}`, { height: 180, width: 200 });
    }
    const countingMinSizeMap = {
        get(key) {
            minSizeLookupCount += 1;
            return minSizeBacking.get(key);
        },
    };

    const layout = computeStageLayout(
        tree,
        { height: 800, width: 2400 },
        {
            gapPx: 6,
            minSizeByWindowId: /** @type {Map<string, { height: number, width: number }>} */ (
                /** @type {unknown} */ (countingMinSizeMap)
            ),
            minTileHeight: 180,
            minTileWidth: 200,
            outerGapPx: 6,
        }
    );

    assert.equal(layout.leafRects.size, 8);
    assert.equal(
        minSizeLookupCount,
        8,
        `expected single bottom-up O(n) min-size pass (8 lookups), got ${minSizeLookupCount}`
    );
});
