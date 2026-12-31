// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Regression tests for `frontend/shared/pointer_drag_utils.js`, `frontend/shell/data_transfer.js`,
 * `frontend/tiling/drag_controller.js`, and `frontend/tiling/ribbon_drag.js`:
 * - Capture-phase `pointerup`/`pointercancel` teardown defeats child bubble-phase `stopPropagation()`
 * - Live source iframe offset refresh on `handleWorkspaceStoreChange("layout")`
 * - rAF coalescing for `updateExternalDragMove`
 * - Cached per-window rects in active drag session cleared on layout change
 */

import assert from "node:assert/strict";
import test from "node:test";

import { createShellDataTransferController } from "../../frontend/shell/data_transfer.js";
import { createTileDragController } from "../../frontend/tiling/drag_controller.js";
import { createRibbonDragController } from "../../frontend/tiling/ribbon_drag.js";
import { createWorkspaceStore } from "../../frontend/tiling/workspace_store.js";
import { createMockDocument, createMockGlobalObject } from "./helpers/mock_dom.mjs";

function makeRect(left, top, width, height) {
    return {
        bottom: top + height,
        height,
        left,
        right: left + width,
        top,
        width,
        x: left,
        y: top,
    };
}

test("capture-phase pointerup/pointercancel teardown defeats bubble-phase stopPropagation() deadlocks", async (t) => {
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject();

    const childTarget = documentObject.createElement("div");
    documentObject.body.appendChild(childTarget);
    childTarget.addEventListener("pointerup", (event) => {
        event.stopPropagation();
    });
    childTarget.addEventListener("pointercancel", (event) => {
        event.stopPropagation();
    });

    // 1. Shell data_transfer core drag finishes cleanly even when a child calls stopPropagation() in bubble phase.
    const store = createWorkspaceStore({
        windowTypes: [
            {
                default: true,
                icon: "file-text",
                id: "app-docs:docs",
                order: 10,
                pluginId: "app-docs",
                title: "Docs",
                windowMode: "multi",
            },
        ],
    });
    const win = store.spawnWindow("app-docs:docs");
    assert.ok(win);
    const stageElement = documentObject.createElement("div");
    stageElement.getBoundingClientRect = () => /** @type {any} */ (makeRect(0, 0, 1000, 600));
    documentObject.body.appendChild(stageElement);

    const transfer = createShellDataTransferController({
        documentObject,
        getStageElement: () => stageElement,
        getTilingStage: () => ({
            getWindowShell: () => ({
                getAcceptedDropTypes: () => [],
                getBodyClientRect: () => makeRect(0, 0, 1000, 600),
                getDropTargets: () => [],
                setDragSourceKeepAlive() {},
                setTransferDropState() {},
            }),
            resolveWindowAtPoint: () => null,
        }),
        getVaultEpoch: () => 1,
        globalObject,
        isModalOpen: () => false,
        workspaceStore: store,
    });
    t.after(() => transfer.dispose());

    const dragPromise = transfer.startCoreDrag(
        win.windowId,
        { button: 0, clientX: 100, clientY: 100, ctrlKey: false, pointerId: 1 },
        {
            allowedEffects: ["move"],
            payload: "hello",
            preview: { label: "Item" },
            thresholdPx: 0,
            types: ["text/plain"],
        }
    );
    assert.equal(transfer.isDragging(), true);
    childTarget.dispatchEvent({ bubbles: true, clientX: 150, clientY: 150, pointerId: 1, type: "pointerup" });
    const dragResult = await dragPromise;
    assert.equal(dragResult.accepted, false);
    assert.equal(transfer.isDragging(), false, "data_transfer drag must not deadlock when child stops pointerup bubble");

    // 2. Tile drag_controller ends cleanly when child stops pointercancel bubble.
    const tileRoot = documentObject.createElement("section");
    documentObject.body.appendChild(tileRoot);
    const tileDrag = createTileDragController({
        documentObject,
        getActiveLayout: () => ({
            exceedsStageBounds: false,
            gutters: [],
            leafRects: new Map([[win.windowId, { height: 600, width: 1000, x: 0, y: 0 }]]),
            requiredSize: { height: 600, width: 1000 },
            splitRects: new Map(),
        }),
        getSplitNodeById: () => null,
        getStageElement: () => stageElement,
        getWindowShell: () =>
            /** @type {any} */ ({
                getDrawerState: () => ({ bottomHeightPx: 160, leftWidthPx: 220, rightWidthPx: 220 }),
                root: tileRoot,
                setDrawerHeightLive: (h) => h,
                setDrawerWidthLive: (_side, w) => w,
            }),
        globalObject,
        onCommitDrawerWidth() {},
        onCommitSplitRatio() {},
        onDropWindow() {},
        onLiveSplitRatio() {},
        onUpdateDropPreview() {},
        store,
    });
    t.after(() => tileDrag.dispose());

    tileDrag.startWindowDrag({ clientX: 50, clientY: 50, pointerId: 2 }, win.windowId);
    assert.equal(tileDrag.isDragging(), true);
    childTarget.dispatchEvent({ bubbles: true, pointerId: 2, type: "pointercancel" });
    assert.equal(tileDrag.isDragging(), false, "tile drag controller must not deadlock on bubble-stopped pointercancel");

    // 3. Ribbon drag_controller ends cleanly when child stops pointerup bubble.
    const ribbonContainer = documentObject.createElement("div");
    const btnA = documentObject.createElement("button");
    btnA.className = "tile-ribbon-btn";
    btnA.dataset.ribbonOrderKey = "window:app-docs:docs";
    btnA.getBoundingClientRect = () => /** @type {any} */ (makeRect(0, 0, 40, 40));
    const btnB = documentObject.createElement("button");
    btnB.className = "tile-ribbon-btn";
    btnB.dataset.ribbonOrderKey = "window:app-log:logs";
    btnB.getBoundingClientRect = () => /** @type {any} */ (makeRect(0, 44, 40, 40));
    ribbonContainer.append(btnA, btnB);
    documentObject.body.appendChild(ribbonContainer);

    const ribbonDrag = createRibbonDragController({
        container: ribbonContainer,
        documentObject,
        globalObject,
        isHorizontal: () => false,
        onReorderZone() {},
    });
    t.after(() => ribbonDrag.dispose());

    btnA.dispatchEvent({ bubbles: true, button: 0, clientX: 20, clientY: 20, isPrimary: true, pointerId: 3, type: "pointerdown" });
    assert.equal(ribbonDrag.getActiveOrderKey(), "window:app-docs:docs");
    childTarget.dispatchEvent({ bubbles: true, clientX: 20, clientY: 20, pointerId: 3, type: "pointerup" });
    assert.equal(ribbonDrag.getActiveOrderKey(), null, "ribbon drag controller must not deadlock on bubble-stopped pointerup");
});

test("data_transfer refreshes source iframe offset on layout changes, rAF-coalesces external moves, and caches per-window rects", async (t) => {
    const documentObject = createMockDocument();
    /** @type {Array<() => void>} */
    const rafQueue = [];
    let rafIdCounter = 0;
    const globalObject = createMockGlobalObject({
        cancelAnimationFrame() {
            rafQueue.length = 0;
        },
        requestAnimationFrame(cb) {
            rafIdCounter += 1;
            rafQueue.push(cb);
            return rafIdCounter;
        },
    });
    const flushRaf = () => {
        const pending = rafQueue.splice(0, rafQueue.length);
        for (const cb of pending) {
            cb();
        }
    };

    const store = createWorkspaceStore({
        windowTypes: [
            {
                default: true,
                icon: "file-text",
                id: "ext-left:panel",
                order: 10,
                pluginId: "ext-left",
                title: "Left",
                windowMode: "multi",
            },
            {
                icon: "file-text",
                id: "app-docs:docs",
                order: 20,
                pluginId: "app-docs",
                title: "Docs",
                windowMode: "multi",
            },
        ],
    });
    const leftWin = store.spawnWindow("ext-left:panel");
    const rightWin = store.spawnWindow("app-docs:docs");
    assert.ok(leftWin && rightWin);

    const stageElement = documentObject.createElement("div");
    stageElement.getBoundingClientRect = () => /** @type {any} */ (makeRect(0, 0, 1200, 600));
    documentObject.body.appendChild(stageElement);

    const sourceIframe = documentObject.createElement("iframe");
    let sourceRect = makeRect(100, 50, 400, 500);
    sourceIframe.getBoundingClientRect = () => sourceRect;

    let targetBodyRectReads = 0;
    let targetBodyRect = makeRect(600, 50, 500, 500);
    /** @type {Array<{ clientX: number, localX: number, localY: number }>} */
    const observedOffers = [];

    const rightShell = {
        getAcceptedDropTypes: () => ["text/plain"],
        getBodyClientRect() {
            targetBodyRectReads += 1;
            return targetBodyRect;
        },
        getDropTargets: () => [
            {
                accepts: ["text/plain"],
                onDragOver(offer) {
                    observedOffers.push({
                        clientX: offer.clientX,
                        localX: offer.localX,
                        localY: offer.localY,
                    });
                    return { accepted: true, effect: "move" };
                },
                onDrop() {
                    return { accepted: true, effect: "move" };
                },
            },
        ],
        setDragSourceKeepAlive() {},
        setTransferDropState() {},
    };
    const leftShell = {
        getAcceptedDropTypes: () => [],
        getBodyClientRect: () => sourceRect,
        getDropTargets: () => [],
        setDragSourceKeepAlive() {},
        setTransferDropState() {},
    };

    const controller = createShellDataTransferController({
        documentObject,
        getStageElement: () => stageElement,
        getTilingStage: () => ({
            getWindowShell: (id) => (id === rightWin.windowId ? rightShell : leftShell),
            resolveWindowAtPoint: (x) => (x >= 600 ? rightWin.windowId : leftWin.windowId),
        }),
        getVaultEpoch: () => 1,
        globalObject,
        isModalOpen: () => false,
        workspaceStore: store,
    });
    t.after(() => controller.dispose());

    const completedResults = [];
    controller.registerExternalWindow(leftWin.windowId, {
        getIframeElement: () => /** @type {any} */ (sourceIframe),
        notifyComplete: (_sid, res) => completedResults.push(res),
        notifyLeave() {},
        requestDrop: async () => ({ accepted: false, effect: "none" }),
        requestOver: async () => ({ accepted: false, effect: "none" }),
    });

    const begun = controller.beginExternalDrag(leftWin.windowId, {
        clientX: 50,
        clientY: 20,
        ctrlKey: false,
        spec: {
            allowedEffects: ["move"],
            payload: "hello",
            preview: { label: "Drag me" },
            types: ["text/plain"],
        },
    });
    assert.ok(begun.sessionId !== null);

    // 1. Multiple external moves coalesce into ONE rAF callback and cache target body rect across moves.
    controller.updateExternalDragMove(leftWin.windowId, {
        clientX: 550,
        clientY: 100,
        ctrlKey: false,
        sessionId: begun.sessionId,
    });
    controller.updateExternalDragMove(leftWin.windowId, {
        clientX: 600,
        clientY: 120,
        ctrlKey: false,
        sessionId: begun.sessionId,
    });
    assert.equal(rafQueue.length, 1, "burst of external drag moves must coalesce into one rAF");
    assert.equal(observedOffers.length, 0, "external drag move must wait for rAF flush");
    flushRaf();
    assert.equal(observedOffers.length, 1);
    assert.equal(observedOffers[0].clientX, 700, "initial hostX = 100 (iframe left) + 600 = 700");
    assert.equal(observedOffers[0].localX, 100, "localX = 700 - 600 (target body left) = 100");
    assert.equal(targetBodyRectReads, 1);

    // Second move in same layout reuses cached target body rect without extra DOM layout read.
    controller.updateExternalDragMove(leftWin.windowId, {
        clientX: 620,
        clientY: 140,
        ctrlKey: false,
        sessionId: begun.sessionId,
    });
    flushRaf();
    assert.equal(observedOffers.length, 2);
    assert.equal(targetBodyRectReads, 1, "target window rect must stay cached across moves in same layout");

    // 2. Layout change invalidates BOTH source iframe offset and target window rect cache.
    sourceRect = makeRect(250, 80, 400, 500);
    targetBodyRect = makeRect(700, 80, 500, 500);
    controller.handleWorkspaceStoreChange("layout");

    controller.updateExternalDragMove(leftWin.windowId, {
        clientX: 500,
        clientY: 100,
        ctrlKey: false,
        sessionId: begun.sessionId,
    });
    flushRaf();
    assert.equal(observedOffers.length, 3);
    assert.equal(observedOffers[2].clientX, 750, "refreshed hostX = 250 (new iframe left) + 500 = 750");
    assert.equal(observedOffers[2].localX, 50, "refreshed localX = 750 - 700 (new target body left) = 50");
    assert.equal(targetBodyRectReads, 2, "layout change must clear per-window rect cache");

    controller.finishExternalDrag(leftWin.windowId, {
        clientX: 500,
        clientY: 100,
        ctrlKey: false,
        sessionId: begun.sessionId,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(completedResults.length, 1);
    assert.equal(completedResults[0].accepted, true);
});
