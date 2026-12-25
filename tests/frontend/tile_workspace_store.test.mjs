// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { getTreeDepth } from "../../frontend/bsp_tree.js";
import { createFastSwitcher } from "../../frontend/fast_switcher.js";
import { createRibbonBar } from "../../frontend/ribbon_bar.js";
import { createShellToastController } from "../../frontend/shell_toasts.js";
import { createTileDragController } from "../../frontend/tile_drag_controller.js";
import { bindTileShortcuts, createShortcutsModal } from "../../frontend/tile_shortcuts.js";
import { MAX_SPLIT_DEPTH } from "../../frontend/tile_types.js";
import { createTopBar } from "../../frontend/top_bar.js";
import { createWorkspaceStore } from "../../frontend/workspace_store.js";
import {
    REPOSITORY_ROOT,
    createMockDocument,
    createMockGlobalObject,
    flushMicrotasks,
} from "./helpers/mock_dom.mjs";

const SAMPLE_TYPES = [
    {
        capabilities: ["nom_entity_host"],
        icon: "documents",
        pluginId: "mock-notes",
        title: "Notes",
        typeId: "mock-notes:doc",
        windowMode: "multi",
    },
    {
        icon: "logs",
        pluginId: "mock-logs",
        title: "Diagnostic logs",
        typeId: "mock-logs:viewer",
        windowMode: "single",
    },
    {
        icon: "columns",
        pluginId: "mock-board",
        title: "Task board",
        typeId: "mock-board:kanban",
        windowMode: "multi",
    },
];

test("workspace store starts with 5 visible fixed workspaces and expands up to 9", () => {
    const store = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    assert.equal(store.getActiveWorkspaceId(), 1);
    assert.equal(store.getVisibleWorkspaceCount(), 5);

    store.expandWorkspaces();
    assert.equal(store.getVisibleWorkspaceCount(), 6);

    store.switchWorkspace(8);
    assert.equal(store.getActiveWorkspaceId(), 8);
    assert.equal(store.getVisibleWorkspaceCount(), 8);

    store.renameWorkspace(8, "Research");
    assert.equal(store.getWorkspace(8).label, "Research");
});

test("single-window plugins enforce a hard cap of 1 live instance across all workspaces even with forceNew", () => {
    const store = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    const stageRect = { height: 800, width: 1400 };

    const firstNote = store.launchFromRibbon("mock-notes:doc", { stageRect });
    const secondNote = store.launchFromRibbon("mock-notes:doc", { stageRect });
    assert.notEqual(firstNote.windowId, secondNote.windowId);
    assert.equal(store.getWorkspaceWindows(1).length, 2);

    const firstLog = store.launchFromRibbon("mock-logs:viewer", { stageRect });
    assert.equal(store.getWindowCountByType("mock-logs:viewer"), 1);

    store.switchWorkspace(2);
    const reusedLog = store.launchFromRibbon("mock-logs:viewer", { stageRect });
    assert.equal(reusedLog.windowId, firstLog.windowId);
    assert.equal(store.getActiveWorkspaceId(), 1);
    assert.equal(store.getWorkspace(1).focusedWindowId, firstLog.windowId);
    assert.equal(store.getWindowCountByType("mock-logs:viewer"), 1);

    const forcedRetry = store.launchFromRibbon("mock-logs:viewer", {
        forceNew: true,
        stageRect,
    });
    assert.equal(
        forcedRetry.windowId,
        firstLog.windowId,
        "windowMode 'single' must never allow spawning a second instance"
    );
    assert.equal(store.getWindowCountByType("mock-logs:viewer"), 1);

    const directSpawnRetry = store.spawnWindow("mock-logs:viewer", {
        stageRect,
        workspaceId: 3,
    });
    assert.equal(directSpawnRetry.windowId, firstLog.windowId);
    assert.equal(store.getWindowCountByType("mock-logs:viewer"), 1);
});

test("closing focused window restores MRU focus, supports undo, and moving across workspaces updates both trees", () => {
    const store = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    const stageRect = { height: 800, width: 1400 };

    const win1 = store.spawnWindow("mock-notes:doc", { stageRect });
    const win2 = store.spawnWindow("mock-board:kanban", { stageRect });
    const win3 = store.spawnWindow("mock-logs:viewer", { stageRect });

    store.focusWindow(win1.windowId);
    store.focusWindow(win3.windowId);
    store.closeWindow(win3.windowId);
    assert.equal(store.getWorkspace(1).focusedWindowId, win1.windowId);

    const restored = store.undoLastLayoutAction();
    assert.equal(restored, true);
    assert.equal(store.getWorkspaceWindows(1).length, 3);
    assert.equal(store.getWorkspace(1).focusedWindowId, win3.windowId);

    store.moveWindowToWorkspace(win2.windowId, 3, { follow: true, stageRect });
    assert.equal(store.getActiveWorkspaceId(), 3);
    assert.equal(store.getWorkspaceWindows(1).length, 2);
    assert.equal(store.getWorkspaceWindows(3).length, 1);
    assert.equal(store.getWorkspace(3).focusedWindowId, win2.windowId);
});

test("maximum mode preserves underlying BSP tree, serialization round-trips, and corrupted duplicate singletons deduplicate", () => {
    const store = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    const stageRect = { height: 800, width: 1400 };

    const win1 = store.spawnWindow("mock-notes:doc", { stageRect });
    const win2 = store.spawnWindow("mock-board:kanban", { stageRect });
    store.toggleMaximizeMode(1);
    assert.equal(store.getWorkspace(1).layoutMode, "maximized");
    assert.equal(store.getWorkspace(1).root.type, "split");

    const win3 = store.spawnWindow("mock-logs:viewer", { stageRect });
    assert.equal(store.getWorkspace(1).focusedWindowId, win3.windowId);
    assert.equal(store.getWorkspace(1).layoutMode, "maximized");

    const serialized = store.serializeState();
    const rehydrated = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    assert.equal(rehydrated.hydrateState(serialized), true);
    assert.equal(rehydrated.getWorkspaceWindows(1).length, 3);
    assert.equal(rehydrated.getWorkspace(1).layoutMode, "maximized");
    assert.equal(rehydrated.getWorkspace(1).focusedWindowId, win3.windowId);

    // Corrupted persisted payload containing two single-window instances must keep only the first.
    const corrupted = JSON.parse(JSON.stringify(serialized));
    corrupted.windows.push({
        ...corrupted.windows.find((w) => w.typeId === "mock-logs:viewer"),
        windowId: "win-duplicate-log",
        workspaceId: 2,
    });
    const deduped = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    assert.equal(deduped.hydrateState(corrupted), true);
    assert.equal(deduped.getWindowCountByType("mock-logs:viewer"), 1);

    rehydrated.unloadPluginWindows("mock-board");
    assert.equal(rehydrated.getWorkspaceWindows(1).length, 2);
    assert.equal(rehydrated.getWindow(win2.windowId), null);
    assert.ok(rehydrated.getWindow(win1.windowId) !== null);
});

test("workspace store enforces MAX_SPLIT_DEPTH across spawn, moveOrSwapWindow, and moveWindowToWorkspace without sequence or undo leaks", () => {
    const store = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    // Build a chain of exact depth MAX_SPLIT_DEPTH in workspace 1 (8 windows chained on the deepest leaf).
    let lastWin = store.spawnWindow("mock-notes:doc", { workspaceId: 1 });
    for (let index = 2; index <= MAX_SPLIT_DEPTH; index += 1) {
        lastWin = store.spawnWindow("mock-notes:doc", {
            placement: "right",
            targetWindowId: lastWin.windowId,
            workspaceId: 1,
        });
        assert.ok(lastWin);
    }
    assert.equal(getTreeDepth(store.getWorkspace(1).root), MAX_SPLIT_DEPTH);

    const sequenceBeforeReject = store.serializeState().nextWindowSequence;
    const rejectedSpawn = store.spawnWindow("mock-notes:doc", {
        placement: "right",
        targetWindowId: lastWin.windowId,
        workspaceId: 1,
    });
    assert.equal(rejectedSpawn, null, "spawn exceeding MAX_SPLIT_DEPTH must be rejected");
    assert.equal(
        store.serializeState().nextWindowSequence,
        sequenceBeforeReject,
        "rejected spawn must not increment nextWindowSequence"
    );

    // Move another leaf next to the deepest leaf -> would produce depth MAX_SPLIT_DEPTH + 1 if it doesn't shorten the chain.
    // Build a tree where leafA is at depth 2 and leafDeep is at depth MAX_SPLIT_DEPTH so moving leafA onto leafDeep exceeds MAX_SPLIT_DEPTH.
    const chainStore = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    const rootLeft = chainStore.spawnWindow("mock-notes:doc", { workspaceId: 1 });
    let deepLeaf = chainStore.spawnWindow("mock-notes:doc", {
        placement: "right",
        targetWindowId: rootLeft.windowId,
        workspaceId: 1,
    });
    // Add one extra sibling under rootLeft so removing rootLeft doesn't collapse the root split!
    const rootLeftSibling = chainStore.spawnWindow("mock-notes:doc", {
        placement: "bottom",
        targetWindowId: rootLeft.windowId,
        workspaceId: 1,
    });
    assert.ok(rootLeftSibling);
    for (let depth = 3; depth <= MAX_SPLIT_DEPTH; depth += 1) {
        deepLeaf = chainStore.spawnWindow("mock-notes:doc", {
            placement: "right",
            targetWindowId: deepLeaf.windowId,
            workspaceId: 1,
        });
        assert.ok(deepLeaf);
    }
    assert.equal(getTreeDepth(chainStore.getWorkspace(1).root), MAX_SPLIT_DEPTH);
    assert.equal(chainStore.canUndo(), false);

    // Leaf move onto deepest leaf would reach depth MAX_SPLIT_DEPTH + 1 -> must reject and pop undo!
    assert.equal(
        chainStore.moveOrSwapWindow(rootLeft.windowId, {
            kind: "leaf",
            placement: "right",
            previewRect: { height: 100, width: 100, x: 0, y: 0 },
            targetWindowId: deepLeaf.windowId,
        }),
        false,
        "leaf move exceeding MAX_SPLIT_DEPTH must be rejected"
    );
    assert.equal(
        chainStore.canUndo(),
        false,
        "rejected leaf move must pop undo snapshot"
    );

    // Root wrap of rootLeft around the remaining depth-MAX_SPLIT_DEPTH tree would reach MAX_SPLIT_DEPTH + 1!
    assert.equal(
        chainStore.moveOrSwapWindow(rootLeft.windowId, {
            kind: "root",
            placement: "root-left",
            previewRect: { height: 100, width: 100, x: 0, y: 0 },
        }),
        false,
        "root wrap exceeding MAX_SPLIT_DEPTH must be rejected"
    );
    assert.equal(
        chainStore.canUndo(),
        false,
        "rejected root wrap must pop undo snapshot"
    );

    // Moving a window from workspace 2 into workspace 1 (whose focused window is deepLeaf at MAX_SPLIT_DEPTH) must reject atomically.
    const ws2Win = chainStore.spawnWindow("mock-notes:doc", { workspaceId: 2 });
    chainStore.focusWindow(deepLeaf.windowId, { switchWorkspace: false });
    assert.equal(
        chainStore.moveWindowToWorkspace(ws2Win.windowId, 1),
        false,
        "moveWindowToWorkspace exceeding MAX_SPLIT_DEPTH must reject before committing"
    );
    assert.equal(
        chainStore.getWindow(ws2Win.windowId)?.workspaceId,
        2,
        "rejected cross-workspace move must keep window in source workspace"
    );
    assert.equal(
        chainStore.canUndo(),
        false,
        "rejected cross-workspace move must not push undo snapshot"
    );
});

test("workspace store short-circuits no-op mutations and sanitizes serialized MRU and MAX_SAFE_INTEGER window IDs", () => {
    const store = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    const win1 = store.spawnWindow("mock-notes:doc");
    const win2 = store.spawnWindow("mock-board:kanban");
    const events = [];
    store.subscribe((change) => events.push(change));

    // Already-focused win2 at MRU[0] in active workspace 1 -> no emit, returns true.
    assert.equal(store.focusWindow(win2.windowId), true);
    assert.equal(events.length, 0, "focusWindow on already-focused MRU head must not emit");

    // Switching to already-active workspace 1 -> no emit.
    store.switchWorkspace(1);
    assert.equal(events.length, 0, "switchWorkspace to active workspace must not emit");

    // setSplitRatio on missing splitId and unchanged ratio -> returns false, no emit.
    assert.equal(store.setSplitRatio(1, "missing-split-id", 0.6), false);
    assert.equal(events.length, 0, "setSplitRatio for unknown splitId must not emit");
    const splitId = store.getWorkspace(1).root.id;
    assert.equal(store.setSplitRatio(1, splitId, 0.5), false);
    assert.equal(events.length, 0, "setSplitRatio with unchanged ratio must not emit");

    // updateWindowMeta with identical normalized fields -> no emit.
    assert.equal(store.updateWindowMeta(win1.windowId, { title: `  ${win1.title}  ` }), false);
    assert.equal(store.updateWindowMeta(win1.windowId, { dirty: false, icon: win1.icon }), false);
    assert.equal(store.updateWindowMeta(win1.windowId, { badge: null }), false);
    assert.equal(events.length, 0, "no-op updateWindowMeta must not emit");
    assert.equal(
        store.updateWindowMeta(win1.windowId, { badge: { text: "3", tone: "warn" } }),
        true
    );
    assert.equal(events.length, 1);
    assert.equal(
        store.updateWindowMeta(win1.windowId, { badge: { text: "3", tone: "warn" } }),
        false,
        "structurally equal badge object must not emit"
    );
    assert.equal(events.length, 1);

    // updateWindowDrawerState with identical normalized drawer state -> no emit.
    const currentDrawer = store.getWindow(win1.windowId).drawerState;
    assert.equal(
        store.updateWindowDrawerState(win1.windowId, {
            leftOpen: currentDrawer.leftOpen,
            leftWidthPx: currentDrawer.leftWidthPx,
        }),
        false
    );
    assert.equal(events.length, 1, "no-op updateWindowDrawerState must not emit");

    // applySerializedState deduplicates mruWindowIds and guards MAX_SAFE_INTEGER sequence parsing.
    const serialized = store.serializeState();
    const corrupted = JSON.parse(JSON.stringify(serialized));
    const maxSafeId = `win-${Number.MAX_SAFE_INTEGER}`;
    corrupted.windows[0].windowId = maxSafeId;
    corrupted.workspaces[0].nodes = corrupted.workspaces[0].nodes.map((node) =>
        node.type === "leaf" && node.windowId === win1.windowId
            ? { ...node, windowId: maxSafeId }
            : node
    );
    corrupted.workspaces[0].mruWindowIds = [
        win2.windowId,
        win2.windowId,
        maxSafeId,
        win2.windowId,
        maxSafeId,
    ];
    corrupted.workspaces[0].focusedWindowId = win2.windowId;
    corrupted.nextWindowSequence = Number.MAX_SAFE_INTEGER;

    const hydratedStore = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    assert.equal(hydratedStore.hydrateState(corrupted), true);
    assert.deepEqual(
        hydratedStore.getWorkspace(1).mruWindowIds,
        [win2.windowId, maxSafeId],
        "mruWindowIds must be deduplicated while preserving first-seen order"
    );
    const spawnedAfter = hydratedStore.spawnWindow("mock-notes:doc");
    assert.ok(spawnedAfter);
    const spawnedNum = Number(spawnedAfter.windowId.slice(4));
    assert.ok(
        Number.isSafeInteger(spawnedNum) && spawnedNum < Number.MAX_SAFE_INTEGER,
        `nextWindowSequence must stay safely bounded, got ${spawnedAfter.windowId}`
    );
});

test("tile drag controller flushes final pointerup synchronously, captures pointers, caches geometry, cleans up click suppression, and uses translate3d", async () => {
    const windowShellCss = fs.readFileSync(
        path.join(REPOSITORY_ROOT, "frontend", "styles", "window_shell.css"),
        "utf8"
    );
    const dragZoneMatch = windowShellCss.match(/\.tile-window-drag-zone\s*\{([^}]*)\}/);
    assert.ok(dragZoneMatch && dragZoneMatch[1].includes("touch-action: none;"));

    const documentObject = createMockDocument();
    const pendingFrames = [];
    const globalObject = createMockGlobalObject({
        cancelAnimationFrame(id) {
            const index = pendingFrames.findIndex((item) => item.id === id);
            if (index >= 0) {
                pendingFrames.splice(index, 1);
            }
        },
        document: documentObject,
        requestAnimationFrame(callback) {
            const id = pendingFrames.length + 1;
            pendingFrames.push({ callback, id });
            return id;
        },
    });

    const store = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    const win1 = store.spawnWindow("mock-notes:doc");
    const win2 = store.spawnWindow("mock-board:kanban");

    let stageRectReads = 0;
    const stageElement = documentObject.createElement("div");
    stageElement.getBoundingClientRect = () => {
        stageRectReads += 1;
        return { bottom: 600, height: 600, left: 0, right: 1000, top: 0, width: 1000 };
    };
    documentObject.body.appendChild(stageElement);

    let pillRectReads = 0;
    const pill2 = documentObject.createElement("button");
    pill2.dataset.workspaceDropTarget = "2";
    pill2.getBoundingClientRect = () => {
        pillRectReads += 1;
        return { bottom: 30, height: 30, left: 100, right: 150, top: 0, width: 50 };
    };
    documentObject.body.appendChild(pill2);

    const sourceRoot = documentObject.createElement("div");
    const dragZone = documentObject.createElement("div");
    sourceRoot.appendChild(dragZone);
    documentObject.body.appendChild(sourceRoot);

    const droppedTargets = [];
    const committedRatios = [];
    const committedDrawerWidths = [];
    let minSizeMapCalls = 0;
    const originalGetMinSizeMap = store.getMinSizeMap.bind(store);
    store.getMinSizeMap = () => {
        minSizeMapCalls += 1;
        return originalGetMinSizeMap();
    };
    const controller = createTileDragController({
        documentObject,
        getActiveLayout: () => ({
            exceedsStageBounds: false,
            gutters: [],
            leafRects: new Map([
                [win1.windowId, { height: 600, width: 497, x: 0, y: 0 }],
                [win2.windowId, { height: 600, width: 497, x: 503, y: 0 }],
            ]),
            requiredSize: { height: 180, width: 566 },
            splitRects: new Map(),
        }),
        getSplitNodeById: () => store.getWorkspace(1).root,
        getStageElement: () => stageElement,
        getWindowShell: () => ({
            getDrawerState: () => ({ leftWidthPx: 220, rightWidthPx: 220 }),
            root: sourceRoot,
            setDrawerWidthLive: (_side, width) => Math.max(160, Math.min(360, width)),
        }),
        globalObject,
        onCommitDrawerWidth: (windowId, side, widthPx) =>
            committedDrawerWidths.push({ side, widthPx, windowId }),
        onCommitSplitRatio: (splitId, ratio) => committedRatios.push({ ratio, splitId }),
        onDropWindow: (windowId, target) => droppedTargets.push({ target, windowId }),
        onLiveSplitRatio: () => {},
        onUpdateDropPreview: () => {},
        store,
    });

    // Start drag on dragZone; re-entrant second start must bail without disturbing capture/session.
    controller.startWindowDrag(
        { clientX: 200, clientY: 200, currentTarget: dragZone, pointerId: 7 },
        win1.windowId
    );
    controller.startWindowDrag(
        { clientX: 200, clientY: 200, currentTarget: sourceRoot, pointerId: 9 },
        win2.windowId
    );
    assert.deepEqual(dragZone.capturedPointers, [7]);
    assert.deepEqual(sourceRoot.capturedPointers, []);

    // Mismatched pointercancel must be ignored.
    globalObject.dispatchEvent({ pointerId: 99, type: "pointercancel" });

    // Move past drag threshold (schedules rAF without flushing it yet).
    globalObject.dispatchEvent({ clientX: 250, clientY: 200, pointerId: 7, type: "pointermove" });
    assert.equal(stageRectReads, 1, "stageRect should be cached once on drag activation");
    assert.equal(pillRectReads, 1, "workspace pill rects should be cached once on drag activation");

    // Flush one rAF frame over pill2 to verify translate3d positioning and ghost node reuse.
    globalObject.dispatchEvent({ clientX: 120, clientY: 15, pointerId: 7, type: "pointermove" });
    pendingFrames.shift().callback();
    const ghost = documentObject.querySelector(".tile-drag-ghost");
    assert.ok(ghost && ghost.style.transform.startsWith("translate3d("));
    const titleNodeBefore = ghost.querySelector(".tile-drag-ghost-title");
    assert.equal(pill2.classList.contains("is-drop-hover"), true);

    // Move onto win2 center without letting rAF run, then release pointerup directly -> synchronous flush must drop on win2!
    globalObject.dispatchEvent({ clientX: 750, clientY: 300, pointerId: 7, type: "pointermove" });
    globalObject.dispatchEvent({ clientX: 750, clientY: 300, pointerId: 7, type: "pointerup" });
    assert.equal(stageRectReads, 1, "subsequent frames must use cached stageRect");
    assert.equal(pillRectReads, 1, "subsequent frames must use cached workspace pill rects");
    assert.ok(ghost.querySelector(".tile-drag-ghost-title") === titleNodeBefore);
    assert.deepEqual(dragZone.releasedPointers, [7]);
    assert.equal(droppedTargets.length, 1);
    assert.equal(droppedTargets[0].target.kind, "leaf");
    assert.equal(droppedTargets[0].target.targetWindowId, win2.windowId);
    assert.equal(droppedTargets[0].target.placement, "center");

    // Post-drag click suppression listener must auto-clear after macrotask 0.
    assert.ok(documentObject.listenerCount() > 0);
    await flushMicrotasks();
    assert.equal(documentObject.listenerCount(), 0);

    // Gutter resize caches minSizeMap once on activation and flushes final pointerup synchronously.
    const gutterHandle = documentObject.createElement("div");
    controller.startGutterResize(
        { clientX: 500, clientY: 300, currentTarget: gutterHandle, pointerId: 11 },
        {
            axis: "row",
            bounds: { height: 600, width: 1000, x: 0, y: 0 },
            height: 600,
            ratio: 0.5,
            splitId: store.getWorkspace(1).root.id,
            width: 6,
            x: 497,
            y: 0,
        }
    );
    globalObject.dispatchEvent({ clientX: 600, clientY: 300, pointerId: 11, type: "pointermove" });
    globalObject.dispatchEvent({ clientX: 650, clientY: 300, pointerId: 11, type: "pointerup" });
    assert.equal(minSizeMapCalls, 1, "gutter resize must cache minSizeMap once on start");
    assert.equal(committedRatios.length, 1);
    assert.ok(committedRatios[0].ratio > 0.6, "gutter pointerup must flush final ratio synchronously");

    // Drawer resize flushes final pointerup width synchronously without waiting for rAF.
    const drawerHandle = documentObject.createElement("div");
    controller.startDrawerResize(
        { clientX: 220, clientY: 300, currentTarget: drawerHandle, pointerId: 12 },
        win1.windowId,
        "left"
    );
    globalObject.dispatchEvent({ clientX: 280, clientY: 300, pointerId: 12, type: "pointerup" });
    assert.deepEqual(committedDrawerWidths, [{ side: "left", widthPx: 280, windowId: win1.windowId }]);

    // Starting another window drag and calling dispose cleans up suppressed-click listener immediately.
    controller.startWindowDrag(
        { clientX: 200, clientY: 200, currentTarget: dragZone, pointerId: 13 },
        win1.windowId
    );
    globalObject.dispatchEvent({ clientX: 240, clientY: 200, pointerId: 13, type: "pointermove" });
    globalObject.dispatchEvent({ clientX: 240, clientY: 200, pointerId: 13, type: "pointerup" });
    assert.ok(documentObject.listenerCount() > 0);
    controller.dispose();
    assert.equal(documentObject.listenerCount(), 0, "dispose must clear post-drag click suppression");
});

test("tile shortcuts inspect Shadow DOM composedPath and shortcuts modal traps and restores focus", () => {
    const documentObject = createMockDocument();
    let openedShortcuts = 0;
    let toggledSplit = 0;
    const binding = bindTileShortcuts({
        actions: {
            balanceSplits: () => {},
            closeFocused: () => {},
            focusNeighbor: () => {},
            handleEscape: () => false,
            moveFocusedToWorkspace: () => {},
            openFastSwitcher: () => {},
            openShortcuts: () => {
                openedShortcuts += 1;
            },
            splitFocused: () => {},
            swapNeighbor: () => {},
            switchWorkspace: () => {},
            toggleFocusedDrawer: () => {},
            toggleHeaderVisibility: () => {},
            toggleMaximizeMode: () => {},
            toggleSplitAxis: () => {
                toggledSplit += 1;
            },
            undoLayout: () => {},
        },
        documentObject,
        isModalOpen: () => false,
    });

    const shadowHost = documentObject.createElement("div");
    const shadowInput = documentObject.createElement("input");
    documentObject.dispatchEvent({
        composedPath: () => [shadowInput, shadowHost, documentObject.body],
        key: "?",
        target: shadowHost,
        type: "keydown",
    });
    documentObject.dispatchEvent({
        composedPath: () => [shadowInput, shadowHost, documentObject.body],
        ctrlKey: true,
        key: "r",
        target: shadowHost,
        type: "keydown",
    });
    assert.equal(openedShortcuts, 0, "Shadow DOM input via composedPath must suppress '?'");
    assert.equal(toggledSplit, 0, "Shadow DOM input via composedPath must suppress Ctrl+R");
    binding.dispose();

    const triggerButton = documentObject.createElement("button");
    documentObject.body.appendChild(triggerButton);
    triggerButton.focus();
    assert.ok(documentObject.activeElement === triggerButton);

    const modal = createShortcutsModal(documentObject);
    modal.open();
    const dialog = documentObject.querySelector(".tile-shortcuts-dialog");
    const closeButton = dialog.querySelector("button");
    assert.ok(
        documentObject.activeElement === closeButton,
        "opening shortcuts modal focuses close button"
    );

    const tabEvent = dialog.dispatchEvent({ key: "Tab", type: "keydown" });
    assert.equal(tabEvent.defaultPrevented, true, "Tab must trap focus inside shortcuts modal");
    assert.ok(documentObject.activeElement === closeButton);

    const shiftTabEvent = dialog.dispatchEvent({ key: "Tab", shiftKey: true, type: "keydown" });
    assert.equal(shiftTabEvent.defaultPrevented, true, "Shift+Tab must trap focus inside modal");
    assert.ok(documentObject.activeElement === closeButton);

    modal.close();
    assert.ok(
        documentObject.activeElement === triggerButton,
        "closing shortcuts modal must restore focus to pre-open element"
    );
    modal.dispose();
});

test("fast switcher reacts to async store close, manages focus, handles Ctrl+Tab vs Tab, ignores Enter on buttons, and avoids scrollIntoView on hover", async () => {
    const documentObject = createMockDocument();
    const store = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    const win1 = store.spawnWindow("mock-notes:doc");
    const win2 = store.spawnWindow("mock-board:kanban");

    const preOpenTrigger = documentObject.createElement("button");
    documentObject.body.appendChild(preOpenTrigger);
    preOpenTrigger.focus();

    const focusedCalls = [];
    const switcher = createFastSwitcher({
        documentObject,
        onCloseWindow: (windowId) => {
            setTimeout(() => {
                store.closeWindow(windowId);
            }, 0);
        },
        onFocusWindow: (windowId) => focusedCalls.push(windowId),
        onMoveWindowToNextWorkspace: (windowId) => store.moveWindowToWorkspace(windowId, 2),
        onSpawnType: () => {},
        store,
    });

    switcher.open({ initialScope: "workspace" });
    const dialog = documentObject.querySelector(".tile-switcher-dialog");
    const searchInput = dialog.querySelector(".tile-switcher-input");
    assert.ok(documentObject.activeElement === searchInput, "open focuses searchInput");

    // Clicking a scope button returns focus to searchInput.
    const scopeButtons = dialog.querySelectorAll(".tile-switcher-scope-btn");
    scopeButtons[1].focus();
    scopeButtons[1].click();
    assert.ok(
        documentObject.activeElement === searchInput,
        "clicking a scope button must return focus to searchInput"
    );
    scopeButtons[0].click();

    // Ctrl+Tab cycles selectedIndex without switching scope; mouseenter must not call scrollIntoView.
    const rows = dialog.querySelectorAll(".tile-switcher-row");
    assert.equal(rows.length, 2);
    let scrollCalls = 0;
    for (const row of rows) {
        row.scrollIntoView = () => {
            scrollCalls += 1;
        };
    }
    rows[1].dispatchEvent({ bubbles: false, type: "mouseenter" });
    assert.equal(rows[1].dataset.selected, "true");
    assert.equal(rows[0].dataset.selected, "false");
    assert.equal(scrollCalls, 0, "mouseenter must not call scrollIntoView");

    dialog.dispatchEvent({ ctrlKey: true, key: "Tab", type: "keydown" });
    assert.equal(rows[0].dataset.selected, "true", "Ctrl+Tab must cycle selectedIndex");
    assert.equal(scrollCalls, 1, "keyboard selection change must call scrollIntoView");

    // Plain Tab cycles scope (workspace -> all -> launch -> workspace).
    dialog.dispatchEvent({ key: "Tab", type: "keydown" });
    assert.equal(scopeButtons[1].getAttribute("aria-pressed"), "true");
    dialog.dispatchEvent({ key: "Tab", shiftKey: true, type: "keydown" });
    assert.equal(scopeButtons[0].getAttribute("aria-pressed"), "true");

    // Pressing Enter while focused on a button inside dialog must not activate selected row.
    const closeDialogBtn = dialog.querySelector(".tile-switcher-header .tile-win-btn");
    const enterOnBtn = closeDialogBtn.dispatchEvent({ key: "Enter", type: "keydown" });
    assert.equal(enterOnBtn.defaultPrevented, false);
    assert.equal(focusedCalls.length, 0);

    // Async onCloseWindow removes the closed window from the open switcher via store.subscribe.
    const closeRowBtn = dialog.querySelector(".tile-window-close-btn");
    closeRowBtn.focus();
    closeRowBtn.click();
    assert.ok(
        documentObject.activeElement === searchInput,
        "row action click must return focus to searchInput"
    );
    await flushMicrotasks();
    assert.equal(dialog.querySelectorAll(".tile-switcher-row").length, 1);

    // Dismissing switcher restores pre-open focus.
    switcher.close();
    assert.ok(
        documentObject.activeElement === preOpenTrigger,
        "dismissing switcher must restore pre-open focus"
    );

    // Dispose unsubscribes from store cleanly.
    switcher.dispose();
    store.closeWindow(win1.windowId);
    store.closeWindow(win2.windowId);
});

test("top bar reconciles status items without detaching surviving containers, reuses workspace pills, and memoizes controls", () => {
    const documentObject = createMockDocument();
    const topBarContainer = documentObject.createElement("header");
    const wsStrip = documentObject.createElement("div");
    wsStrip.id = "tile-workspace-strip";
    const statusSlot = documentObject.createElement("div");
    statusSlot.id = "topbar-status-slot";
    const switcherPill = documentObject.createElement("button");
    switcherPill.id = "tile-active-window-pill";
    const modeBtn = documentObject.createElement("button");
    modeBtn.id = "tile-mode-toggle-btn";
    const headerBtn = documentObject.createElement("button");
    headerBtn.id = "tile-header-mode-btn";
    const themeBtn = documentObject.createElement("button");
    themeBtn.id = "tile-theme-btn";
    topBarContainer.append(wsStrip, switcherPill, modeBtn, headerBtn, statusSlot, themeBtn);
    documentObject.body.appendChild(topBarContainer);

    // Provide real insertBefore semantics on statusSlot so we can assert zero detaches of surviving containers.
    let survivingDetaches = 0;
    const itemA = { container: documentObject.createElement("div"), id: "a", order: 10 };
    const itemB = { container: documentObject.createElement("div"), id: "b", order: 20 };
    const originalRemoveChild = statusSlot.removeChild.bind(statusSlot);
    statusSlot.removeChild = (child) => {
        if (child === itemB.container) {
            survivingDetaches += 1;
        }
        return originalRemoveChild(child);
    };
    statusSlot.insertBefore = (node, referenceNode) => {
        if (node.parentNode) {
            node.parentNode.removeChild(node);
        }
        node.parentNode = statusSlot;
        const refIndex = referenceNode ? statusSlot.childNodes.indexOf(referenceNode) : -1;
        if (refIndex === -1) {
            statusSlot.childNodes.push(node);
        } else {
            statusSlot.childNodes.splice(refIndex, 0, node);
        }
        return node;
    };

    const store = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    store.spawnWindow("mock-notes:doc");
    const renamedCalls = [];
    const topBar = createTopBar({
        container: topBarContainer,
        documentObject,
        onExpandWorkspaces: () => {},
        onOpenFastSwitcher: () => {},
        onOpenShortcuts: () => {},
        onRenameWorkspace: (id, label) => renamedCalls.push({ id, label }),
        onSwitchWorkspace: (id) => store.switchWorkspace(id),
        onToggleHeaderVisibility: () => {},
        onToggleMaximizeMode: () => {},
        onToggleTheme: () => {},
        store,
    });

    const policy = { autoMaximizeReason: null, effectiveMode: "tiled" };
    topBar.render({ policy, theme: "dark", topBarItems: [itemB] });
    const pill1Before = wsStrip.querySelector('.tile-ws-pill[data-workspace-id="1"]');
    const modeIconBefore = modeBtn.firstChild ?? modeBtn.childNodes[0];

    // Prepending itemA before itemB must NOT detach itemB.container!
    topBar.render({ policy, theme: "dark", topBarItems: [itemA, itemB] });
    assert.equal(survivingDetaches, 0, "surviving top_bar container must never be detached");
    assert.deepEqual(statusSlot.children, [itemA.container, itemB.container]);

    // Same topBarItems sequence must short-circuit cleanly with zero detaches.
    topBar.render({ policy, theme: "dark", topBarItems: [itemA, itemB] });
    assert.equal(survivingDetaches, 0);

    // Workspace pill DOM element must be preserved across renders and dblclick passes live label.
    store.renameWorkspace(1, "Alpha");
    topBar.render({ policy, theme: "dark", topBarItems: [itemA, itemB] });
    const pill1After = wsStrip.querySelector('.tile-ws-pill[data-workspace-id="1"]');
    assert.ok(pill1After === pill1Before, "workspace pill <button> must be reused across renders");
    assert.ok(
        modeBtn.childNodes[0] === modeIconBefore,
        "unchanged modeToggleBtn must not rebuild children"
    );
    pill1After.dispatchEvent({ type: "dblclick" });
    assert.deepEqual(renamedCalls, [{ id: 1, label: "Alpha" }]);

    topBar.dispose();
});

test("ribbon bar reuses persistent buttons keyed by kind:id, isolates throwing actions, and counts windows in one O(W) pass", () => {
    const documentObject = createMockDocument();
    const ribbonContainer = documentObject.createElement("aside");
    const actionsHost = documentObject.createElement("div");
    actionsHost.id = "tile-ribbon-actions";
    const bottomHost = documentObject.createElement("div");
    bottomHost.id = "tile-ribbon-bottom-plugins";
    ribbonContainer.append(actionsHost, bottomHost);
    documentObject.body.appendChild(ribbonContainer);

    const store = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    store.spawnWindow("mock-notes:doc");

    let countByTypeCalls = 0;
    const originalCountByType = store.getWindowCountByType.bind(store);
    store.getWindowCountByType = (...args) => {
        countByTypeCalls += 1;
        return originalCountByType(...args);
    };

    const ribbon = createRibbonBar({
        container: ribbonContainer,
        documentObject,
        onBalanceSplits: () => {},
        onLaunchPlugin: () => {},
        onOpenFastSwitcher: () => {},
        store,
    });

    const throwingAction = {
        icon: "plug",
        id: "faulty-action",
        isActive: () => {
            throw new Error("boom isActive");
        },
        onClick: () => {
            throw new Error("boom onClick");
        },
        order: 50,
        pluginId: "faulty",
        title: "Faulty action",
        tooltip: "Faulty",
    };

    ribbon.render({ ribbonActions: [throwingAction], ribbonBottomActions: [] });
    assert.equal(
        countByTypeCalls,
        0,
        "ribbon bar should precompute counts from store.getAllWindows() in one O(W) pass"
    );

    const notesBtnBefore = actionsHost.querySelector('[data-type-id="mock-notes:doc"]');
    const actionBtnBefore = actionsHost.querySelector('[data-ribbon-action-id="faulty-action"]');
    assert.ok(notesBtnBefore && actionBtnBefore);
    notesBtnBefore.focus();

    // Clicking throwing action must not throw.
    assert.doesNotThrow(() => actionBtnBefore.click());

    // Re-render must preserve the exact <button> node and keyboard focus.
    store.spawnWindow("mock-notes:doc");
    ribbon.render({ ribbonActions: [throwingAction], ribbonBottomActions: [] });
    const notesBtnAfter = actionsHost.querySelector('[data-type-id="mock-notes:doc"]');
    assert.ok(notesBtnAfter === notesBtnBefore, "ribbon button must be reused in place");
    assert.ok(documentObject.activeElement === notesBtnBefore, "keyboard focus must be preserved");
    assert.equal(notesBtnAfter.querySelector(".tile-ribbon-count")?.textContent, "2");

    ribbon.dispose();
});

test("shell toast controller pauses dismiss timer on hover or focusin and resumes on leave or focusout", (testContext) => {
    testContext.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const documentObject = createMockDocument();
    const host = documentObject.createElement("div");
    documentObject.body.appendChild(host);

    const controller = createShellToastController({ container: host, documentObject });
    controller.show("Window closed", "info", () => {});

    const toast = host.querySelector(".tile-toast");
    const undoBtn = host.querySelector(".tile-toast-undo");
    assert.ok(toast && undoBtn);

    // Advance 2000ms, then hover -> timer pauses indefinitely while hovered.
    testContext.mock.timers.tick(2000);
    toast.dispatchEvent({ bubbles: false, type: "mouseenter" });
    testContext.mock.timers.tick(10000);
    assert.equal(host.children.length, 1, "hovered toast must remain visible");

    // Focus moves inside toast, then mouse leaves -> still paused because focus is inside toast.
    toast.dispatchEvent({ bubbles: true, type: "focusin" });
    toast.dispatchEvent({ bubbles: false, type: "mouseleave" });
    testContext.mock.timers.tick(10000);
    assert.equal(host.children.length, 1, "focused toast must remain visible after mouseleave");

    // focusout to another node still inside toast must keep timer paused.
    toast.dispatchEvent({ bubbles: true, relatedTarget: undoBtn, type: "focusout" });
    testContext.mock.timers.tick(10000);
    assert.equal(host.children.length, 1, "focusout staying within toast must keep timer paused");

    // focusout leaving toast resumes remaining duration (2200ms).
    toast.dispatchEvent({ bubbles: true, relatedTarget: documentObject.body, type: "focusout" });
    testContext.mock.timers.tick(2199);
    assert.equal(host.children.length, 1, "toast must stay visible until remaining duration elapses");
    testContext.mock.timers.tick(1);
    assert.equal(host.children.length, 0, "toast must dismiss once remaining duration completes");

    // Verify dispose cleans up listeners and timers on an active toast.
    controller.show("Second notice", "info");
    const secondToast = host.querySelector(".tile-toast");
    assert.ok(secondToast);
    controller.dispose();
    assert.equal(secondToast.listenerCount(), 0, "dispose must detach toast hover/focus listeners");
});
