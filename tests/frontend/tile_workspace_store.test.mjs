// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { createContextMenu } from "../../frontend/shared/context_menu.js";
import { reconcileElementChildren } from "../../frontend/shared/dom.js";
import { createExternalFileDropHandler } from "../../frontend/shell/chrome_bindings.js";
import { createShellOverlayController } from "../../frontend/shell/overlays.js";
import { getTreeDepth } from "../../frontend/tiling/bsp_tree.js";
import { createTileDragController } from "../../frontend/tiling/drag_controller.js";
import { createFastSwitcher } from "../../frontend/tiling/fast_switcher.js";
import { createRibbonBar } from "../../frontend/tiling/ribbon_bar.js";
import {
    SHORTCUT_CHEAT_SHEET,
    bindTileShortcuts,
    createShortcutsModal,
} from "../../frontend/tiling/shortcuts.js";
import { createTilingStage } from "../../frontend/tiling/stage.js";
import { createShellToastController } from "../../frontend/tiling/toasts.js";
import { createTopBar } from "../../frontend/tiling/top_bar.js";
import { MAX_SPLIT_DEPTH, createDefaultDrawerState } from "../../frontend/tiling/types.js";
import { createWindowShell } from "../../frontend/tiling/window_shell.js";
import { createWorkspaceStore } from "../../frontend/tiling/workspace_store.js";
import { createShellSettingsController } from "../../frontend/views/settings.js";
import {
    REPOSITORY_ROOT,
    createMockDocument,
    createMockDocumentFromIndexHtml,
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

test("workspace store starts with 5 visible fixed workspaces, pinned headers by default, and expands up to 9", () => {
    const store = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    assert.equal(store.getActiveWorkspaceId(), 1);
    assert.equal(store.getVisibleWorkspaceCount(), 5);
    assert.equal(store.getHeaderVisibility(), "pinned");
    assert.equal(store.serializeState().headerVisibility, "pinned");

    const doc = createMockDocument();
    const record = store.spawnWindow("mock-notes:doc");
    const windowShell = createWindowShell({
        callbacks: {
            onClose: () => {},
            onDrawerStateChange: () => {},
            onFocus: () => {},
            onOpenActionMenu: () => {},
            onStartDrawerResize: () => {},
            onStartWindowDrag: () => {},
            onToggleMaximize: () => {},
            onUpdateMeta: () => {},
        },
        documentObject: doc,
        record,
    });
    assert.equal(windowShell.root.dataset.headerMode, "pinned");
    windowShell.dispose();

    store.setHeaderVisibility("auto");
    assert.equal(store.getHeaderVisibility(), "auto");
    store.setHeaderVisibility(/** @type {any} */ ("invalid"));
    assert.equal(store.getHeaderVisibility(), "pinned");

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

    // Post-drag click suppression listener must remain active after a 0ms macrotask (for CLICK_SUPPRESSION_MS)
    // and suppress a delayed post-drag click before clearing.
    assert.ok(documentObject.listenerCount() > 0);
    await flushMicrotasks();
    assert.ok(
        documentObject.listenerCount() > 0,
        "post-drag click suppression must NOT clear at 0ms before CLICK_SUPPRESSION_MS elapses"
    );
    const suppressedClick = documentObject.dispatchEvent({ type: "click" });
    assert.equal(
        suppressedClick.defaultPrevented,
        true,
        "delayed post-drag click inside CLICK_SUPPRESSION_MS must be suppressed"
    );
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
        altKey: true,
        composedPath: () => [shadowInput, shadowHost, documentObject.body],
        key: "r",
        target: shadowHost,
        type: "keydown",
    });
    assert.equal(openedShortcuts, 0, "Shadow DOM input via composedPath must suppress '?'");
    assert.equal(toggledSplit, 0, "Shadow DOM input via composedPath must suppress Alt+R");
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

test("tile shortcuts bind Alt+ exclusively without Ctrl+ alternatives and shell controls omit transport badge", () => {
    for (const section of SHORTCUT_CHEAT_SHEET) {
        for (const item of section.items) {
            assert.equal(
                item.keys.length,
                1,
                `shortcut cheat-sheet entry '${item.description}' must list one canonical shortcut without alternatives`
            );
            assert.equal(
                item.keys[0].includes("Ctrl"),
                false,
                `shortcut cheat-sheet entry '${item.description}' must not list Ctrl+ binding`
            );
        }
    }

    const documentObject = createMockDocument();
    const calls = [];
    const binding = bindTileShortcuts({
        actions: {
            balanceSplits: () => calls.push("balance"),
            closeFocused: () => calls.push("close"),
            focusNeighbor: (dir) => calls.push(`focus:${dir}`),
            handleEscape: () => false,
            moveFocusedToWorkspace: (id) => calls.push(`move:${id}`),
            openFastSwitcher: () => calls.push("switcher"),
            openShortcuts: () => calls.push("shortcuts"),
            splitFocused: (dir) => calls.push(`split:${dir}`),
            swapNeighbor: (dir) => calls.push(`swap:${dir}`),
            switchWorkspace: (id) => calls.push(`ws:${id}`),
            toggleFocusedDrawer: (side) => calls.push(`drawer:${side}`),
            toggleHeaderVisibility: () => calls.push("headers"),
            toggleMaximizeMode: () => calls.push("max"),
            toggleSplitAxis: () => calls.push("flip"),
            undoLayout: () => calls.push("undo"),
        },
        documentObject,
        isModalOpen: () => false,
    });

    // Removed Ctrl+ alternatives must not dispatch shell actions.
    for (const ctrlEvent of [
        { code: "Digit2", ctrlKey: true, key: "2", type: "keydown" },
        { code: "Digit3", ctrlKey: true, key: "3", shiftKey: true, type: "keydown" },
        { ctrlKey: true, key: "Tab", type: "keydown" },
        { ctrlKey: true, key: "p", type: "keydown" },
        { ctrlKey: true, key: "m", type: "keydown" },
        { code: "Backslash", ctrlKey: true, key: "\\", type: "keydown" },
        { ctrlKey: true, key: "r", type: "keydown" },
        { ctrlKey: true, key: "b", shiftKey: true, type: "keydown" },
        { ctrlKey: true, key: "[", type: "keydown" },
        { ctrlKey: true, key: "]", type: "keydown" },
        { ctrlKey: true, key: "w", shiftKey: true, type: "keydown" },
    ]) {
        const dispatched = documentObject.dispatchEvent(ctrlEvent);
        assert.equal(dispatched.defaultPrevented, false, `removed Ctrl shortcut ${ctrlEvent.key} must be ignored`);
    }
    assert.deepEqual(calls, [], "no shell action may fire for removed Ctrl+ alternatives");

    // Canonical Alt+ shortcuts (plus '?') dispatch every shell action.
    documentObject.dispatchEvent({ altKey: true, code: "Digit2", key: "2", type: "keydown" });
    documentObject.dispatchEvent({ altKey: true, code: "Digit3", key: "3", shiftKey: true, type: "keydown" });
    documentObject.dispatchEvent({ altKey: true, key: "p", type: "keydown" });
    documentObject.dispatchEvent({ altKey: true, key: "m", type: "keydown" });
    documentObject.dispatchEvent({ altKey: true, key: "ArrowRight", type: "keydown" });
    documentObject.dispatchEvent({ altKey: true, key: "ArrowLeft", shiftKey: true, type: "keydown" });
    documentObject.dispatchEvent({ altKey: true, code: "Backslash", key: "\\", type: "keydown" });
    documentObject.dispatchEvent({ altKey: true, code: "Backslash", key: "|", shiftKey: true, type: "keydown" });
    documentObject.dispatchEvent({ altKey: true, key: "r", type: "keydown" });
    documentObject.dispatchEvent({ altKey: true, key: "b", type: "keydown" });
    documentObject.dispatchEvent({ altKey: true, key: "[", type: "keydown" });
    documentObject.dispatchEvent({ altKey: true, key: "]", type: "keydown" });
    documentObject.dispatchEvent({ altKey: true, key: "h", type: "keydown" });
    documentObject.dispatchEvent({ altKey: true, key: "q", type: "keydown" });
    documentObject.dispatchEvent({ altKey: true, key: "z", type: "keydown" });
    documentObject.dispatchEvent({ key: "?", type: "keydown" });
    assert.deepEqual(calls, [
        "ws:2",
        "move:3",
        "switcher",
        "max",
        "focus:right",
        "swap:left",
        "split:right",
        "split:bottom",
        "flip",
        "balance",
        "drawer:left",
        "drawer:right",
        "headers",
        "close",
        "undo",
        "shortcuts",
    ]);
    binding.dispose();

    const store = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    const win = store.spawnWindow("mock-notes:doc");
    const topBarContainer = documentObject.createElement("header");
    const wsStrip = documentObject.createElement("div");
    wsStrip.id = "tile-workspace-strip";
    topBarContainer.appendChild(wsStrip);
    const topBar = createTopBar({
        container: topBarContainer,
        documentObject,
        onExpandWorkspaces: () => {},
        onOpenFastSwitcher: () => {},
        onOpenShortcuts: () => {},
        onRenameWorkspace: () => {},
        onSwitchWorkspace: () => {},
        onToggleHeaderVisibility: () => {},
        onToggleMaximizeMode: () => {},
        onToggleTheme: () => {},
        store,
    });
    assert.equal("setTransportBadge" in topBar, false, "topBar must not expose dead setTransportBadge");
    topBar.render({ policy: { autoMaximizeReason: null, effectiveMode: "tiled" }, theme: "dark" });
    const wsPill = wsStrip.querySelector('.tile-ws-pill[data-workspace-id="1"]');
    assert.equal(wsPill.title, "Workspace 1 (Alt+1; double-click to rename)");
    topBar.dispose();

    const shell = createWindowShell({
        documentObject,
        headerMode: "pinned",
        onAction: () => {},
        onFocus: () => {},
        onStartDrag: () => {},
        onStartDrawerResize: () => {},
        onUpdateDrawerState: () => {},
        onUpdateMeta: () => {},
        record: win,
        windowId: win.windowId,
    });
    assert.equal(shell.root.querySelector(".tile-window-left-toggle").title, "Toggle left drawer (Alt+[)");
    assert.equal(shell.root.querySelector(".tile-window-right-toggle").title, "Toggle right drawer (Alt+])");
    assert.equal(shell.root.querySelector(".tile-window-max-btn").title, "Toggle maximum mode (Alt+M)");
    assert.equal(shell.root.querySelector(".tile-window-close-btn").title, "Close window (Alt+Q)");
    shell.applyGeometry({ height: 600, width: 900, x: 0, y: 0 }, { isMaximized: true });
    assert.equal(shell.root.querySelector(".tile-window-max-btn").title, "Restore tiled layout (Alt+M)");
    shell.applyGeometry({ height: 600, width: 900, x: 0, y: 0 }, { isMaximized: false });
    assert.equal(shell.root.querySelector(".tile-window-max-btn").title, "Maximize window (Alt+M)");
    shell.dispose();
});

test("fast switcher reacts to async store close, manages focus, handles Arrow keys vs Tab, ignores Enter on buttons, and avoids scrollIntoView on hover", async () => {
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

    // ArrowUp/ArrowDown cycle selectedIndex without switching scope; mouseenter must not call scrollIntoView.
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

    dialog.dispatchEvent({ key: "ArrowDown", type: "keydown" });
    assert.equal(rows[0].dataset.selected, "true", "ArrowDown must wrap selectedIndex");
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

test("window shell isolates mount/drawer throws, guards prototype sides, sanitizes title/badge/actions, honors default drawer view, and aborts canClose on dispose", async () => {
    const documentObject = createMockDocument();
    const metaUpdates = [];
    const drawerUpdates = [];
    const record = {
        badge: null,
        dirty: false,
        drawerState: createDefaultDrawerState({ leftOpen: true }),
        icon: "workspace",
        pluginId: "faulty-plugin",
        title: "Initial title",
        typeId: "faulty-plugin:view",
        windowId: "win-1",
        workspaceId: 1,
    };
    const shell = createWindowShell({
        callbacks: {
            onClose: () => {},
            onDrawerStateChange: (_id, patch) => drawerUpdates.push(patch),
            onFocus: () => {},
            onOpenActionMenu: () => {},
            onStartDrawerResize: () => {},
            onStartWindowDrag: () => {},
            onToggleMaximize: () => {},
            onUpdateMeta: (_id, patch) => metaUpdates.push(patch),
        },
        documentObject,
        record,
    });
    documentObject.body.appendChild(shell.root);

    // Throwing typeSpec.mount renders inline error fallback without throwing.
    assert.doesNotThrow(() => {
        shell.mountPlugin(
            {
                mount() {
                    throw new Error("Mount kaboom");
                },
            },
            1
        );
    });
    const surfaceError = shell.root.querySelector(".tile-window-surface .plugin-sandbox-error-card");
    assert.ok(surfaceError, "throwing window mount must render inline error fallback");
    assert.ok(surfaceError.textContent.includes("Mount kaboom"));

    // Prototype side lookups must be rejected safely.
    assert.equal(shell.toggleDrawer("toString"), false);
    assert.equal(shell.toggleDrawer("__proto__"), false);
    assert.doesNotThrow(() => shell.windowShellApi.setDrawerOpen("constructor", true));
    assert.doesNotThrow(() => shell.windowShellApi.activateDrawerView("toString", "x"));

    // Empty / unsafe drawer view IDs are rejected; valid default: true view activates first during mountPlugin and mount/onActivate throws isolate.
    const drawerShell = createWindowShell({
        callbacks: {
            onClose: () => {},
            onDrawerStateChange: (_id, patch) => drawerUpdates.push(patch),
            onFocus: () => {},
            onOpenActionMenu: () => {},
            onStartDrawerResize: () => {},
            onStartWindowDrag: () => {},
            onToggleMaximize: () => {},
            onUpdateMeta: () => {},
        },
        documentObject,
        record: { ...record, drawerState: createDefaultDrawerState({ leftOpen: true }), windowId: "win-2" },
    });
    documentObject.body.appendChild(drawerShell.root);
    drawerShell.mountPlugin(
        {
            mount({ windowShell }) {
                windowShell.registerDrawerView("left", { id: "", mount: () => {}, title: "Empty" });
                windowShell.registerDrawerView("left", {
                    id: "__proto__",
                    mount: () => {},
                    title: "Proto",
                });
                windowShell.registerDrawerView("left", {
                    id: "first-non-default",
                    mount(container) {
                        container.textContent = "First";
                    },
                    order: 10,
                    title: "First\nLine",
                });
                windowShell.registerDrawerView("left", {
                    default: true,
                    id: "broken-default",
                    mount() {
                        throw new Error("Drawer boom");
                    },
                    order: 20,
                    title: "Default\tDrawer",
                });
                windowShell.registerDrawerView("left", {
                    id: "throwing-activate",
                    mount(container) {
                        container.textContent = "Mounted ok";
                    },
                    onActivate() {
                        throw new Error("Activate boom");
                    },
                    order: 30,
                    title: "Activate",
                });
            },
        },
        1
    );
    assert.equal(
        drawerShell.getDrawerState().activeLeftViewId,
        "broken-default",
        "syncMountedDrawerView must honor default: true over first view"
    );
    const drawerError = drawerShell.root.querySelector(".tile-drawer-left .plugin-sandbox-error-card");
    assert.ok(drawerError && drawerError.textContent.includes("Drawer boom"));
    assert.doesNotThrow(() =>
        drawerShell.windowShellApi.activateDrawerView("left", "throwing-activate")
    );
    assert.equal(
        drawerShell.root.querySelector(".tile-drawer-left .tile-drawer-body").textContent,
        "Mounted ok"
    );
    drawerShell.dispose();

    // setTitle sanitizes before mutating DOM; empty titles keep previous title without DOM/store desync.
    shell.windowShellApi.setTitle("   ");
    assert.equal(shell.root.querySelector(".tile-window-title").textContent, "Initial title");
    shell.windowShellApi.setTitle("Line1\nLine2\t" + "x".repeat(200));
    const renderedTitle = shell.root.querySelector(".tile-window-title").textContent;
    assert.equal(renderedTitle.includes("\n"), false);
    assert.equal(renderedTitle.length, 128);
    assert.equal(metaUpdates.at(-1).title, renderedTitle);

    // setHeaderBadge collapses newlines/tabs and caps to 32 chars.
    shell.windowShellApi.setHeaderBadge("Err\nRow\t" + "b".repeat(50), "error");
    const badgeEl = shell.root.querySelector(".tile-window-header-badge");
    assert.equal(badgeEl.textContent.includes("\n"), false);
    assert.equal(badgeEl.textContent.length, 32);

    // setHeaderActions filters out ancestors, shell chrome, fake objects, and caps to 6 elements.
    const validBtns = Array.from({ length: 8 }, (_, index) => {
        const btn = documentObject.createElement("button");
        btn.textContent = `A${index}`;
        return btn;
    });
    const fakeNode = { nodeType: 1, tagName: "BUTTON" };
    const closeChromeBtn = shell.root.querySelector(".tile-window-close-btn");
    shell.windowShellApi.setHeaderActions([
        shell.root,
        closeChromeBtn,
        fakeNode,
        documentObject.createTextNode("bad"),
        ...validBtns,
    ]);
    const actionsHost = shell.root.querySelector(".tile-window-plugin-actions");
    assert.equal(actionsHost.children.length, 6, "header actions must cap at 6 genuine elements");
    assert.ok(
        shell.root.querySelector(".tile-window-controls").contains(closeChromeBtn),
        "shell chrome buttons must not be stolen into plugin actions"
    );

    // canClose checks isDisposed and resolves false immediately when shell disposes mid-guard.
    let resolveGuard = null;
    shell.windowShellApi.onBeforeClose(
        () =>
            new Promise((resolve) => {
                resolveGuard = resolve;
            })
    );
    const closePromise = shell.canClose();
    shell.dispose();
    assert.equal(await closePromise, false, "canClose must resolve false when disposed mid-await");
    assert.equal(await shell.canClose(), false, "canClose on disposed shell must return false");
    resolveGuard?.(true);
});

test("overlays, settings, context menu, toasts, and ribbon isolate plugin throws and clean up owners/listeners", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const globalObject = createMockGlobalObject({ document: documentObject });

    // 1. Overlays throw isolation & guaranteed DOM/listener cleanup.
    const overlays = createShellOverlayController({ documentObject, globalObject });
    const badDialog = overlays.showDialog(
        {
            body() {
                throw new Error("Dialog body boom");
            },
            title: "Broken dialog",
        },
        "plugin-a"
    );
    assert.equal(overlays.isModalOpen(), true);
    assert.doesNotThrow(() => badDialog.close());
    assert.equal(overlays.isModalOpen(), false);
    assert.equal(documentObject.querySelector(".shell-overlay-backdrop"), null);

    const throwingCleanupDialog = overlays.showDialog(
        {
            body() {
                return () => {
                    throw new Error("Body cleanup boom");
                };
            },
            title: "Throwing cleanup",
        },
        "plugin-a"
    );
    assert.doesNotThrow(() => overlays.closeForOwner("plugin-a"));
    assert.equal(overlays.isModalOpen(), false);
    assert.equal(documentObject.querySelector(".shell-overlay-backdrop"), null);
    assert.doesNotThrow(() => throwingCleanupDialog.close());

    const anchor = documentObject.createElement("button");
    documentObject.body.appendChild(anchor);
    assert.doesNotThrow(() => {
        overlays.showPopover(
            {
                anchor,
                mount() {
                    throw new Error("Popover mount boom");
                },
            },
            "plugin-a"
        );
    });
    assert.equal(overlays.isPopoverOpen(), false);
    assert.equal(documentObject.querySelector(".shell-popover"), null);

    overlays.showPopover(
        {
            anchor,
            mount() {
                return () => {
                    throw new Error("Popover cleanup boom");
                };
            },
        },
        "plugin-a"
    );
    assert.equal(overlays.isPopoverOpen(), true);
    assert.doesNotThrow(() => overlays.closeForOwner("plugin-a"));
    assert.equal(overlays.isPopoverOpen(), false);
    assert.equal(documentObject.querySelector(".shell-popover"), null);

    const promptPromise = overlays.showPrompt(
        {
            title: "Prompt",
            validate() {
                throw new Error("Validator boom");
            },
        },
        "plugin-a"
    );
    const confirmBtn = documentObject.querySelector('[data-shell-dialog-confirm="true"]');
    assert.doesNotThrow(() => confirmBtn.click());
    assert.equal(overlays.isModalOpen(), true, "throwing validator must keep prompt open with error");
    overlays.closeForOwner("plugin-a");
    assert.equal(await promptPromise, null);
    overlays.dispose();

    // 2. Settings view isolates throwing onActivate and cleanup while removing section tab in finally.
    const elements = {
        externalPluginsWarningCancel: documentObject.getElementById("external-plugins-warning-cancel"),
        externalPluginsWarningConfirm: documentObject.getElementById("external-plugins-warning-confirm"),
        externalPluginsWarningModal: documentObject.getElementById("external-plugins-warning-modal"),
        externalPluginsWarningPath: documentObject.getElementById("external-plugins-warning-path"),
        fileHandlingListContainer: documentObject.getElementById("file-handling-list-container"),
        pluginsListContainer: documentObject.getElementById("plugins-list-container"),
        ribbonSettingsButton: documentObject.getElementById("ribbon-settings-button"),
        settingsActiveTitle: documentObject.getElementById("settings-active-title"),
        settingsCloseButton: documentObject.getElementById("settings-close-button"),
        settingsCoreNavList: documentObject.getElementById("settings-core-nav-list"),
        settingsModal: documentObject.getElementById("settings-modal"),
        settingsPaneAppearance: documentObject.getElementById("settings-pane-appearance"),
        settingsPaneFileHandling: documentObject.getElementById("settings-pane-file-handling"),
        settingsPanePlugins: documentObject.getElementById("settings-pane-plugins"),
        settingsPaneServer: documentObject.getElementById("settings-pane-server"),
        settingsPluginNavList: documentObject.getElementById("settings-plugin-nav-list"),
        settingsPluginNavSection: documentObject.getElementById("settings-plugin-nav-section"),
        settingsPluginPanes: documentObject.getElementById("settings-plugin-panes"),
        settingsResetWorkspaceStateButton: documentObject.getElementById("settings-reset-workspace-state-button"),
        settingsRestoreWorkspaceStateCheckbox: documentObject.getElementById("settings-restore-workspace-state-checkbox"),
        settingsTabAppearance: documentObject.getElementById("settings-tab-appearance"),
        settingsTabFileHandling: documentObject.getElementById("settings-tab-file-handling"),
        settingsTabPlugins: documentObject.getElementById("settings-tab-plugins"),
        settingsTabServer: documentObject.getElementById("settings-tab-server"),
        settingsThemeSelect: documentObject.getElementById("settings-theme-select"),
        settingsWindowFrameRow: documentObject.getElementById("settings-window-frame-row"),
        settingsWindowFrameSelect: documentObject.getElementById("settings-window-frame-select"),
        settingsWindowHeaderModeSelect: documentObject.getElementById("settings-window-header-mode-select"),
    };
    const settings = createShellSettingsController({
        addListener: (target, type, handler, capture) => target?.addEventListener?.(type, handler, capture),
        documentObject,
        elements,
        onNotify: () => {},
        onPluginsChanged: async () => {},
        onThemeChange: () => {},
        onWindowFrameChange: async () => {},
    });
    const disposeSection = settings.registerPluginSection("faulty-settings", {
        id: "faulty-tab",
        mount() {
            return () => {
                throw new Error("Settings cleanup boom");
            };
        },
        onActivate() {
            throw new Error("Settings activate boom");
        },
        title: "Faulty settings",
    });
    assert.doesNotThrow(() => settings.openSettings("faulty-tab"));
    assert.ok(elements.settingsPluginNavList.querySelector('[data-settings-tab="faulty-tab"]'));
    assert.doesNotThrow(() => disposeSection());
    assert.equal(
        elements.settingsPluginNavList.querySelector('[data-settings-tab="faulty-tab"]'),
        null,
        "throwing section cleanup must still remove the plugin tab without leaving a zombie"
    );
    settings.dispose();

    // 3. Context menu isolates item.onSelect throw and supports ownerPluginId + closeForOwner.
    const menu = createContextMenu({ documentObject, globalObject });
    menu.open(
        10,
        10,
        [
            {
                label: "Explode",
                onSelect() {
                    throw new Error("Context menu boom");
                },
            },
        ],
        "plugin-a"
    );
    assert.equal(menu.isOpen(), true);
    menu.closeForOwner("plugin-other");
    assert.equal(menu.isOpen(), true, "closeForOwner must ignore unrelated plugin IDs");
    menu.closeForOwner("plugin-a");
    assert.equal(menu.isOpen(), false, "closeForOwner must close menu owned by unloaded plugin");

    menu.open(
        10,
        10,
        [
            {
                label: "Explode",
                onSelect() {
                    throw new Error("Context menu boom");
                },
            },
        ],
        "plugin-a"
    );
    const menuBtn = documentObject.querySelector(".context-menu-item");
    assert.doesNotThrow(() => menuBtn.click());
    assert.equal(menu.isOpen(), false);
    menu.dispose();

    // 4. Toasts cap message to 280 single-line chars and isolate throwing undoHandler.
    const toastHost = documentObject.getElementById("tile-toast-host");
    const toasts = createShellToastController({ container: toastHost, documentObject });
    toasts.show(`Line1\nLine2\t${"z".repeat(400)}`, "info", () => {
        throw new Error("Undo boom");
    });
    const renderedMsg = toastHost.querySelector(".tile-toast-message").textContent;
    assert.equal(renderedMsg.includes("\n"), false);
    assert.equal(renderedMsg.length, 280);
    assert.doesNotThrow(() => toastHost.querySelector(".tile-toast-undo").click());
    toasts.dispose();

    // 5. Ribbon keys actions by placement:pluginId:id and cleans up listeners when pruned.
    const store = createWorkspaceStore({ windowTypes: [] });
    const ribbon = createRibbonBar({
        container: documentObject.getElementById("tile-ribbon"),
        documentObject,
        onBalanceSplits: () => {},
        onLaunchPlugin: () => {},
        onOpenFastSwitcher: () => {},
        store,
    });
    const calls = [];
    const actionA = {
        icon: "plug",
        id: "shared-id",
        onClick: () => calls.push("A"),
        order: 10,
        placement: "top",
        pluginId: "plugin-a",
        title: "Action A",
    };
    const actionB = {
        icon: "plug",
        id: "shared-id",
        onClick: () => calls.push("B"),
        order: 20,
        placement: "top",
        pluginId: "plugin-b",
        title: "Action B",
    };
    ribbon.render({ ribbonActions: [actionA, actionB], ribbonBottomActions: [] });
    const renderedActions = documentObject
        .getElementById("tile-ribbon-actions")
        .querySelectorAll('[data-ribbon-action-id="shared-id"]');
    assert.equal(renderedActions.length, 2, "same action id across different plugins must not collide");
    renderedActions[0].click();
    renderedActions[1].click();
    assert.deepEqual(calls, ["A", "B"]);

    const prunedBtn = renderedActions[1];
    assert.ok(prunedBtn.listenerCount() > 0);
    ribbon.render({ ribbonActions: [actionA], ribbonBottomActions: [] });
    assert.equal(prunedBtn.listenerCount(), 0, "pruned ribbon action button must clean up click listeners");
    ribbon.dispose();
});

test("workspace store validates windowId before singleton lock, reinserts orphans on shallowest leaf <= MAX_SPLIT_DEPTH, caps sequence safely, and preserves live metadata on undo", () => {
    const store = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    const stageRect = { height: 800, width: 1400 };

    // 1. Corrupt singleton entries (unsafe key, >64 chars, duplicate, invalid workspaceId) before valid singleton must NOT drop the valid singleton.
    const validSingletonId = "win-10";
    const snapshot = {
        activeWorkspaceId: 1,
        headerVisibility: "auto",
        nextWindowSequence: Number.MAX_SAFE_INTEGER - 5,
        version: 2,
        visibleWorkspaceCount: 5,
        windows: [
            {
                dirty: false,
                drawerState: createDefaultDrawerState(),
                icon: "logs",
                pluginId: "mock-logs",
                title: "Unsafe",
                typeId: "mock-logs:viewer",
                windowId: "__proto__",
                workspaceId: 1,
            },
            {
                dirty: false,
                drawerState: createDefaultDrawerState(),
                icon: "logs",
                pluginId: "mock-logs",
                title: "Overlong",
                typeId: "mock-logs:viewer",
                windowId: "w".repeat(65),
                workspaceId: 1,
            },
            {
                dirty: false,
                drawerState: createDefaultDrawerState(),
                icon: "logs",
                pluginId: "mock-logs",
                title: "Bad workspace",
                typeId: "mock-logs:viewer",
                windowId: "win-bad-ws",
                workspaceId: 99,
            },
            {
                dirty: false,
                drawerState: createDefaultDrawerState(),
                icon: "logs",
                pluginId: "mock-logs",
                title: "Valid logs",
                typeId: "mock-logs:viewer",
                windowId: validSingletonId,
                workspaceId: 1,
            },
            // Orphan windows (not present in workspace 1's flat tree) to test shallowest-leaf reinsertion:
            ...Array.from({ length: 12 }, (_, idx) => ({
                dirty: false,
                drawerState: createDefaultDrawerState(),
                icon: "documents",
                pluginId: "mock-notes",
                title: `Orphan ${idx + 1}`,
                typeId: "mock-notes:doc",
                windowId: `win-${idx + 20}`,
                workspaceId: 1,
            })),
        ],
        workspaces: [
            {
                focusedWindowId: validSingletonId,
                id: 1,
                label: null,
                layoutMode: "tiled",
                mruWindowIds: [validSingletonId],
                nodes: [{ id: "lf-1", type: "leaf", windowId: validSingletonId }],
                rootNodeId: "lf-1",
            },
        ],
    };

    assert.equal(store.hydrateState(snapshot), true);
    assert.ok(
        store.getWindow(validSingletonId),
        "invalid singleton entries must not consume usedSingletonTypes before valid singleton"
    );
    assert.equal(store.getWindow("__proto__"), null);
    assert.equal(store.getWindow("w".repeat(65)), null);
    assert.equal(
        store.getWorkspaceWindows(1).length,
        13,
        "all 12 orphans plus root should fit when reinserted onto shallowest leaves"
    );
    assert.ok(
        getTreeDepth(store.getWorkspace(1).root) <= MAX_SPLIT_DEPTH,
        `reinsertion onto shallowest leaves must stay <= MAX_SPLIT_DEPTH (${MAX_SPLIT_DEPTH}), got ${getTreeDepth(store.getWorkspace(1).root)}`
    );

    // Restored nextWindowSequence must be capped <= Number.MAX_SAFE_INTEGER - 1_000_000 and avoid collisions.
    const maxSafeCap = Number.MAX_SAFE_INTEGER - 1_000_000;
    assert.ok(
        store.serializeState().nextWindowSequence <= maxSafeCap,
        "restored nextWindowSequence must be capped below MAX_SAFE_INTEGER - 1_000_000"
    );

    // Collision avoidance loop in spawnWindow when a window already occupies win-<nextWindowSequence>.
    const collisionStore = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    collisionStore.hydrateState({
        activeWorkspaceId: 1,
        headerVisibility: "auto",
        nextWindowSequence: 1,
        version: 2,
        visibleWorkspaceCount: 5,
        windows: [
            {
                dirty: false,
                drawerState: createDefaultDrawerState(),
                icon: "documents",
                pluginId: "mock-notes",
                title: "Preexisting",
                typeId: "mock-notes:doc",
                windowId: `win-${maxSafeCap}`,
                workspaceId: 1,
            },
            {
                dirty: false,
                drawerState: createDefaultDrawerState(),
                icon: "documents",
                pluginId: "mock-notes",
                title: "Win 1",
                typeId: "mock-notes:doc",
                windowId: "win-1",
                workspaceId: 1,
            },
        ],
        workspaces: [
            {
                focusedWindowId: "win-1",
                id: 1,
                label: null,
                layoutMode: "tiled",
                mruWindowIds: ["win-1", `win-${maxSafeCap}`],
                nodes: [
                    { axis: "row", firstId: "lf-1", id: "sp-1", ratio: 0.5, secondId: "lf-2", type: "split" },
                    { id: "lf-1", type: "leaf", windowId: "win-1" },
                    { id: "lf-2", type: "leaf", windowId: `win-${maxSafeCap}` },
                ],
                rootNodeId: "sp-1",
            },
        ],
    });
    const spawned = collisionStore.spawnWindow("mock-notes:doc", { stageRect });
    assert.ok(spawned && spawned.windowId !== "win-1" && spawned.windowId !== `win-${maxSafeCap}`);

    // 2. undoLastLayoutAction preserves current live title, dirty, badge, icon, and drawerState of surviving windows.
    const undoStore = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    const winA = undoStore.spawnWindow("mock-notes:doc", { stageRect });
    const winB = undoStore.spawnWindow("mock-board:kanban", { stageRect });
    undoStore.closeWindow(winB.windowId);

    undoStore.updateWindowMeta(winA.windowId, {
        badge: { text: "Live badge", tone: "warn" },
        dirty: true,
        icon: "file-text",
        title: "Edited Live Title",
    });
    undoStore.updateWindowDrawerState(winA.windowId, { leftOpen: true, leftWidthPx: 300 });

    assert.equal(undoStore.undoLastLayoutAction(), true);
    const survivingA = undoStore.getWindow(winA.windowId);
    assert.equal(survivingA.title, "Edited Live Title");
    assert.equal(survivingA.dirty, true);
    assert.deepEqual(survivingA.badge, { text: "Live badge", tone: "warn" });
    assert.equal(survivingA.icon, "file-text");
    assert.equal(survivingA.drawerState.leftOpen, true);
    assert.equal(survivingA.drawerState.leftWidthPx, 300);
    assert.ok(undoStore.getWindow(winB.windowId), "closed window must be restored by undo");
});

test("external file drop freezes payload and paths, and gutter resize captures workspaceId at drag start", () => {
    const received = [];
    const emitted = [];
    const dropHandler = createExternalFileDropHandler({
        emit: (topic, payload) => emitted.push({ payload, topic }),
        getWindowShell: () => ({
            deliverExternalFileDrop(payload) {
                received.push(payload);
                return true;
            },
            root: { classList: { add() {}, remove() {} } },
        }),
        isModalOpen: () => false,
        resolveWindowAtPoint: () => "win-1",
    });
    dropHandler.handleEvent({
        clientX: 10,
        clientY: 20,
        paths: ["/tmp/demo.nom"],
        type: "drop",
    });
    assert.equal(received.length, 1);
    assert.equal(Object.isFrozen(received[0]), true, "drop payload must be frozen");
    assert.equal(Object.isFrozen(received[0].paths), true, "drop payload.paths must be frozen");
    assert.equal(emitted.length, 1);
    assert.equal(Object.isFrozen(emitted[0].payload), true);

    // Gutter resize captures workspaceId at start and passes it to commit/live callbacks.
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject({ document: documentObject });
    const store = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    store.spawnWindow("mock-notes:doc", { workspaceId: 1 });
    store.spawnWindow("mock-board:kanban", { workspaceId: 1 });
    const ws1SplitId = store.getWorkspace(1).root.id;
    const stageEl = documentObject.createElement("div");
    stageEl.getBoundingClientRect = () => ({ bottom: 600, height: 600, left: 0, right: 1000, top: 0, width: 1000 });
    const commits = [];
    const liveCalls = [];
    const drag = createTileDragController({
        documentObject,
        getActiveLayout: () => ({
            exceedsStageBounds: false,
            gutters: [],
            leafRects: new Map(),
            requiredSize: { height: 0, width: 0 },
            splitRects: new Map(),
        }),
        getSplitNodeById: (_id, wsId) => store.getWorkspace(wsId ?? store.getActiveWorkspaceId()).root,
        getStageElement: () => stageEl,
        getWindowShell: () => null,
        globalObject,
        onCommitDrawerWidth: () => {},
        onCommitSplitRatio: (splitId, ratio, workspaceId) =>
            commits.push({ ratio, splitId, workspaceId }),
        onDropWindow: () => {},
        onLiveSplitRatio: (splitId, ratio, workspaceId) =>
            liveCalls.push({ ratio, splitId, workspaceId }),
        onUpdateDropPreview: () => {},
        store,
    });
    drag.startGutterResize(
        { clientX: 500, clientY: 300, pointerId: 1 },
        {
            axis: "row",
            bounds: { height: 600, width: 1000, x: 0, y: 0 },
            height: 600,
            ratio: 0.5,
            splitId: ws1SplitId,
            width: 6,
            x: 497,
            y: 0,
        }
    );
    store.switchWorkspace(2);
    // Cancelling after workspace switch must NOT emit live ratio onto workspace 2!
    drag.cancel();
    assert.equal(liveCalls.length, 0, "cancelling gutter drag after workspace switch must not touch new workspace");
    drag.dispose();
});

test("window shell blurs unfocused/hidden activeElement, sets centerColumn inert on overlay drawer with focus restore, and tiling stage action menu supports ArrowUp/ArrowDown navigation", () => {
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject({ document: documentObject });
    const record = {
        badge: null,
        dirty: false,
        drawerState: createDefaultDrawerState({ leftOpen: false }),
        icon: "workspace",
        pluginId: "focus-plugin",
        title: "Focus Tile",
        typeId: "focus-plugin:tile",
        windowId: "win-1",
        workspaceId: 1,
    };

    const shell = createWindowShell({
        callbacks: {
            onClose: () => {},
            onDrawerStateChange: () => {},
            onFocus: () => {},
            onOpenActionMenu: () => {},
            onStartDrawerResize: () => {},
            onStartWindowDrag: () => {},
            onToggleMaximize: () => {},
            onUpdateMeta: () => {},
        },
        documentObject,
        record,
    });
    documentObject.body.appendChild(shell.root);
    assert.equal(shell.root.tabIndex, -1, ".tile-window must have tabIndex = -1");

    const surfaceInput = documentObject.createElement("input");
    const iframe = documentObject.createElement("iframe");
    let drawerButton = null;
    shell.mountPlugin(
        {
            mount({ container, windowShell }) {
                container.append(surfaceInput, iframe);
                windowShell.registerDrawerView("left", {
                    id: "nav",
                    mount(drawerContainer) {
                        drawerButton = documentObject.createElement("button");
                        drawerButton.textContent = "Drawer Item";
                        drawerContainer.appendChild(drawerButton);
                    },
                    title: "Nav",
                });
            },
        },
        1
    );

    // Narrow tile -> overlay drawer mode; open drawer sets centerColumn inert & aria-hidden and moves focus into drawer.
    shell.applyGeometry({ height: 600, width: 420, x: 0, y: 0 }, { headerMode: "pinned" });
    surfaceInput.focus();
    assert.equal(documentObject.activeElement, surfaceInput);

    shell.toggleDrawer("left", true);
    const centerColumn = shell.root.querySelector(".tile-window-center-column");
    assert.equal(centerColumn.inert, true, "overlay drawer must mark centerColumn inert");
    assert.equal(centerColumn.getAttribute("aria-hidden"), "true");
    assert.equal(
        documentObject.activeElement,
        drawerButton,
        "opening overlay drawer must move focus inside drawer"
    );

    // closeOverlayDrawers restores focus back to pre-overlay element and clears inert.
    assert.equal(shell.closeOverlayDrawers(), true);
    assert.equal(centerColumn.inert, false);
    assert.equal(centerColumn.getAttribute("aria-hidden"), "false");
    assert.equal(
        documentObject.activeElement,
        surfaceInput,
        "closeOverlayDrawers must restore focus when closing a focused overlay drawer"
    );

    // setFocused(false) and setHidden(true) blur activeElement inside root (including external iframes!).
    shell.setFocused(true);
    iframe.focus();
    assert.equal(documentObject.activeElement, iframe);
    shell.setFocused(false);
    assert.equal(
        documentObject.activeElement,
        null,
        "setFocused(false) must blur activeElement inside unfocused tile"
    );

    surfaceInput.focus();
    shell.setHidden(true);
    assert.equal(
        documentObject.activeElement,
        null,
        "setHidden(true) must blur activeElement inside hidden tile"
    );
    shell.dispose();

    // Tiling stage action menu focuses first menuitem and supports ArrowDown/ArrowUp wrapping.
    const stageContainer = documentObject.createElement("main");
    documentObject.body.appendChild(stageContainer);
    const store = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    const win1 = store.spawnWindow("mock-notes:doc");
    const stage = createTilingStage({
        container: stageContainer,
        documentObject,
        globalObject,
        onFocusWindow: () => {},
        onKeyboardResizeSplit: () => {},
        onResetSplitRatio: () => {},
        onSpawnType: () => {},
        onStartDrawerResize: () => {},
        onStartGutterResize: () => {},
        onStartWindowDrag: () => {},
        onWindowAction: () => {},
        store,
    });
    stage.reconcile(
        { height: 600, width: 1000, x: 0, y: 0 },
        { effectiveMode: "tiled", gapPx: 6, gutterHitPx: 10, headerMode: "pinned", outerGapPx: 6 }
    );
    const menuBtn = stage.getWindowShell(win1.windowId).root.querySelector(".tile-window-menu-btn");
    menuBtn.click();
    const menuItems = documentObject.querySelectorAll('.tile-action-menu [role="menuitem"]');
    assert.ok(menuItems.length >= 3);
    assert.equal(
        documentObject.activeElement,
        menuItems[0],
        "opening window action menu must focus first menuitem"
    );
    documentObject.dispatchEvent({ key: "ArrowDown", type: "keydown" });
    assert.equal(documentObject.activeElement, menuItems[1], "ArrowDown moves to next menuitem");
    documentObject.dispatchEvent({ key: "ArrowUp", type: "keydown" });
    assert.equal(documentObject.activeElement, menuItems[0], "ArrowUp moves back to previous menuitem");
    documentObject.dispatchEvent({ key: "ArrowUp", type: "keydown" });
    assert.equal(
        documentObject.activeElement,
        menuItems[menuItems.length - 1],
        "ArrowUp at index 0 wraps to last menuitem"
    );
    stage.dispose();
});

test("overlays and fast switcher trap Tab, move initial focus into showDialog, skip inert/hidden restore targets, dismiss popovers on resize/blur, and layer Escape cleanly", async () => {
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject({ document: documentObject });
    const overlays = createShellOverlayController({ documentObject, globalObject });

    const backgroundBtn = documentObject.createElement("button");
    documentObject.body.appendChild(backgroundBtn);
    backgroundBtn.focus();

    // showDialog moves initial focus into modal and traps Tab / Shift+Tab.
    let btn1 = null;
    let btn2 = null;
    const dialogHandle = overlays.showDialog({
        body(container) {
            btn1 = documentObject.createElement("button");
            btn1.textContent = "First";
            btn2 = documentObject.createElement("button");
            btn2.textContent = "Second";
            container.append(btn1, btn2);
        },
        title: "Custom",
    });
    assert.equal(documentObject.activeElement, btn1, "showDialog must move initial focus inside dialog");

    btn2.focus();
    const tabForward = documentObject.dispatchEvent({ key: "Tab", type: "keydown" });
    assert.equal(tabForward.defaultPrevented, true);
    assert.equal(documentObject.activeElement, btn1, "Tab on last control wraps to first");

    const tabBackward = documentObject.dispatchEvent({ key: "Tab", shiftKey: true, type: "keydown" });
    assert.equal(tabBackward.defaultPrevented, true);
    assert.equal(documentObject.activeElement, btn2, "Shift+Tab on first control wraps to last");

    // If pre-open trigger becomes hidden/inert before close, saved-focus restore must skip it!
    backgroundBtn.hidden = true;
    dialogHandle.close();
    assert.notEqual(
        documentObject.activeElement,
        backgroundBtn,
        "overlay close must skip hidden/inert saved focus targets"
    );

    // Popover dismisses on global resize and blur.
    const anchor = documentObject.createElement("button");
    documentObject.body.appendChild(anchor);
    overlays.showPopover({ anchor, mount() {} });
    assert.equal(overlays.isPopoverOpen(), true);
    globalObject.dispatchEvent({ type: "resize" });
    assert.equal(overlays.isPopoverOpen(), false, "popover must dismiss on resize");

    overlays.showPopover({ anchor, mount() {} });
    assert.equal(overlays.isPopoverOpen(), true);
    globalObject.dispatchEvent({ type: "blur" });
    assert.equal(overlays.isPopoverOpen(), false, "popover must dismiss on blur");

    // Escape layering: context menu over dialog closes ONLY context menu on first Escape.
    const menu = createContextMenu({ documentObject, globalObject });
    const confirmPromise = overlays.showConfirm({ body: "Proceed?", title: "Confirm" });
    menu.open(20, 20, [{ label: "Item" }]);
    assert.equal(menu.isOpen(), true);
    assert.equal(overlays.isModalOpen(), true);

    documentObject.dispatchEvent({ key: "Escape", type: "keydown" });
    assert.equal(menu.isOpen(), false, "first Escape closes topmost context menu");
    assert.equal(overlays.isModalOpen(), true, "dialog underneath must stay open after first Escape");

    documentObject.dispatchEvent({ key: "Escape", type: "keydown" });
    assert.equal(overlays.isModalOpen(), false, "second Escape closes dialog");
    assert.equal(await confirmPromise, false);

    // Fast Switcher traps external Tab and skips inert restore targets.
    const store = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    store.spawnWindow("mock-notes:doc");
    const inertWrapper = documentObject.createElement("div");
    const triggerInWrapper = documentObject.createElement("button");
    inertWrapper.appendChild(triggerInWrapper);
    documentObject.body.appendChild(inertWrapper);
    triggerInWrapper.focus();

    const switcher = createFastSwitcher({
        documentObject,
        onCloseWindow: () => {},
        onFocusWindow: () => {},
        onMoveWindowToNextWorkspace: () => {},
        onSpawnType: () => {},
        store,
    });
    switcher.open({ initialScope: "workspace" });
    const searchInput = documentObject.querySelector(".tile-switcher-input");
    // Simulate focus slipping outside dialog onto body and pressing Tab -> trapped back into dialog!
    documentObject.activeElement = documentObject.body;
    const trapEvent = documentObject.dispatchEvent({ key: "Tab", type: "keydown" });
    assert.equal(trapEvent.defaultPrevented, true);
    assert.equal(documentObject.activeElement, searchInput, "Fast Switcher must trap external Tab");

    inertWrapper.inert = true;
    switcher.close();
    assert.notEqual(
        documentObject.activeElement,
        triggerInWrapper,
        "Fast Switcher close must skip inert saved focus targets"
    );

    switcher.dispose();
    menu.dispose();
    overlays.dispose();
});

test("hot-path layout and render optimizations avoid reflows, redundant CSSOM reads/writes, and hidden-window drop previews", () => {
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject({ document: documentObject });

    // 1. tile_drag_controller reads stage & pill rects BEFORE adding tile-is-dragging / is-dragging-source classes!
    const store = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    const win1 = store.spawnWindow("mock-notes:doc", { workspaceId: 1 });
    const win2 = store.spawnWindow("mock-board:kanban", { workspaceId: 1 });
    const bgWin = store.spawnWindow("mock-notes:doc", { workspaceId: 2 });
    store.switchWorkspace(1);

    const readOrderFlags = [];
    const stageEl = documentObject.createElement("div");
    stageEl.getBoundingClientRect = () => {
        readOrderFlags.push({
            bodyDragging: documentObject.body.classList.contains("tile-is-dragging"),
            kind: "stage",
            sourceDragging: sourceRoot.classList.contains("is-dragging-source"),
        });
        return { bottom: 600, height: 600, left: 0, right: 1000, top: 0, width: 1000 };
    };
    const pill = documentObject.createElement("button");
    pill.dataset.workspaceDropTarget = "2";
    pill.getBoundingClientRect = () => {
        readOrderFlags.push({
            bodyDragging: documentObject.body.classList.contains("tile-is-dragging"),
            kind: "pill",
            sourceDragging: sourceRoot.classList.contains("is-dragging-source"),
        });
        return { bottom: 30, height: 30, left: 100, right: 150, top: 0, width: 50 };
    };
    const sourceRoot = documentObject.createElement("div");
    documentObject.body.append(stageEl, pill, sourceRoot);

    const drag = createTileDragController({
        documentObject,
        getActiveLayout: () => ({
            exceedsStageBounds: false,
            gutters: [],
            leafRects: new Map([[win1.windowId, { height: 600, width: 1000, x: 0, y: 0 }]]),
            requiredSize: { height: 180, width: 280 },
            splitRects: new Map(),
        }),
        getSplitNodeById: () => null,
        getStageElement: () => stageEl,
        getWindowShell: () => ({ getDrawerState: () => ({}), root: sourceRoot }),
        globalObject,
        onCommitDrawerWidth: () => {},
        onCommitSplitRatio: () => {},
        onDropWindow: () => {},
        onLiveSplitRatio: () => {},
        onUpdateDropPreview: () => {},
        store,
    });
    drag.startWindowDrag({ clientX: 50, clientY: 50, pointerId: 1 }, win1.windowId);
    globalObject.dispatchEvent({ clientX: 80, clientY: 50, pointerId: 1, type: "pointermove" });
    assert.equal(readOrderFlags.length, 2);
    assert.equal(
        readOrderFlags.every((entry) => !entry.bodyDragging && !entry.sourceDragging),
        true,
        "drag activation must read stage and pill rects BEFORE adding dragging classes"
    );
    drag.dispose();

    // 2. tiling_stage: Maximum Mode skips hidden leaves in latestLayout and skips getBoundingClientRect in resolveWindowAtPoint;
    //    liveSplitOverride fast-paths without scanning store.getAllWindows();
    //    setDropPreview and renderGutters diff via cached JS primitives without CSSOM readbacks.
    const stageContainer = documentObject.createElement("main");
    let stageClientRectReads = 0;
    stageContainer.getBoundingClientRect = () => {
        stageClientRectReads += 1;
        return { bottom: 600, height: 600, left: 0, right: 1000, top: 0, width: 1000 };
    };
    documentObject.body.appendChild(stageContainer);
    const stage = createTilingStage({
        container: stageContainer,
        documentObject,
        globalObject,
        onFocusWindow: () => {},
        onKeyboardResizeSplit: () => {},
        onResetSplitRatio: () => {},
        onSpawnType: () => {},
        onStartDrawerResize: () => {},
        onStartGutterResize: () => {},
        onStartWindowDrag: () => {},
        onWindowAction: () => {},
        store,
    });

    const tiledPolicy = {
        effectiveMode: "tiled",
        gapPx: 6,
        gutterHitPx: 10,
        headerMode: "pinned",
        outerGapPx: 6,
    };
    stage.reconcile({ height: 600, width: 1000, x: 0, y: 0 }, tiledPolicy);

    // Count CSSOM getAttribute calls on the gutter across an identical reconcile.
    const gutterEl = stageContainer.querySelector(".tile-split-gutter");
    let gutterGetAttrCalls = 0;
    const origGutterGetAttr = gutterEl.getAttribute.bind(gutterEl);
    gutterEl.getAttribute = (name) => {
        gutterGetAttrCalls += 1;
        return origGutterGetAttr(name);
    };
    let getAllWindowsCalls = 0;
    const origGetAllWindows = store.getAllWindows.bind(store);
    store.getAllWindows = () => {
        getAllWindowsCalls += 1;
        return origGetAllWindows();
    };
    stage.reconcile(
        { height: 600, width: 1000, x: 0, y: 0 },
        tiledPolicy,
        store.getWorkspace(1).root
    );
    assert.equal(
        getAllWindowsCalls,
        0,
        "liveSplitOverride fast-path must not enumerate all workspaces via getAllWindows()"
    );
    assert.equal(
        gutterGetAttrCalls,
        0,
        "renderGutters must diff using cached JS primitives instead of reading CSSOM attributes back"
    );
    store.getAllWindows = origGetAllWindows;

    // Maximum Mode: latestLayout has ONLY focused single leaf, and resolveWindowAtPoint skips getBoundingClientRect.
    const maxPolicy = { ...tiledPolicy, effectiveMode: "maximized-user" };
    const maxLayout = stage.reconcile({ height: 600, width: 1000, x: 0, y: 0 }, maxPolicy);
    assert.equal(
        maxLayout.leafRects.size,
        1,
        "Maximum Mode must expose only the single focused leaf rect to prevent phantom hidden-tile drop previews"
    );
    assert.equal(maxLayout.leafRects.has(win2.windowId), true);
    assert.equal(maxLayout.leafRects.has(win1.windowId), false);
    stageClientRectReads = 0;
    assert.equal(stage.resolveWindowAtPoint(500, 300), win2.windowId);
    assert.equal(
        stageClientRectReads,
        0,
        "resolveWindowAtPoint in Maximum Mode must return early before getBoundingClientRect()"
    );

    // 3. createExternalFileDropHandler caches stageClientRect across repeated 'over' events.
    stage.reconcile({ height: 600, width: 1000, x: 0, y: 0 }, tiledPolicy);
    let cachedRectReads = 0;
    const dropHandler = createExternalFileDropHandler({
        emit: () => {},
        getStageClientRect: () => {
            cachedRectReads += 1;
            return { bottom: 600, height: 600, left: 0, right: 1000, top: 0, width: 1000 };
        },
        getWindowShell: (id) => stage.getWindowShell(id),
        isModalOpen: () => false,
        resolveWindowAtPoint: (x, y, getRect) => stage.resolveWindowAtPoint(x, y, getRect),
    });
    dropHandler.handleEvent({ clientX: 100, clientY: 100, type: "enter" });
    dropHandler.handleEvent({ clientX: 120, clientY: 100, type: "over" });
    dropHandler.handleEvent({ clientX: 600, clientY: 100, type: "over" });
    dropHandler.handleEvent({ clientX: 700, clientY: 200, type: "over" });
    assert.equal(
        cachedRectReads,
        1,
        "external file drag must cache stageClientRect once across enter + repeated over events"
    );
    dropHandler.handleEvent({ type: "leave" });
    dropHandler.handleEvent({ clientX: 100, clientY: 100, type: "enter" });
    assert.equal(cachedRectReads, 2, "stageClientRect cache must reset after leave/clearHighlight");

    // 4. window_shell diffs custom properties & attributes in syncDrawerLayoutMode without redundant writes.
    const shell = stage.getWindowShell(win1.windowId);
    shell.windowShellApi.registerDrawerView("left", {
        id: "files",
        mount(c) {
            c.textContent = "Files";
        },
        title: "Files",
    });
    shell.applyGeometry({ height: 600, width: 900, x: 0, y: 0 }, { headerMode: "pinned" });
    let setPropertyCalls = 0;
    const origSetProp = shell.root.style.setProperty.bind(shell.root.style);
    shell.root.style.setProperty = (name, value) => {
        setPropertyCalls += 1;
        return origSetProp(name, value);
    };
    shell.applyGeometry({ height: 600, width: 880, x: 0, y: 0 }, { headerMode: "pinned" });
    assert.equal(
        setPropertyCalls,
        0,
        "unchanged drawer dimensions must not rewrite CSS custom properties on every width change"
    );

    // 5. Shared reconcileElementChildren hoisted into shell_dom.js.
    const parent = documentObject.createElement("div");
    const a = documentObject.createElement("span");
    const b = documentObject.createElement("span");
    reconcileElementChildren(parent, [a, b]);
    assert.deepEqual(parent.children, [a, b]);
    assert.ok(bgWin);
    stage.dispose();
});

test("settings_view mounts plugin panes once without detaching iframes and reconciles nav buttons in place", () => {
    const doc = createMockDocumentFromIndexHtml();
    const elements = {
        externalPluginsWarningCancel: doc.getElementById("external-plugins-warning-cancel"),
        externalPluginsWarningConfirm: doc.getElementById("external-plugins-warning-confirm"),
        externalPluginsWarningModal: doc.getElementById("external-plugins-warning-modal"),
        ribbonSettingsButton: doc.getElementById("ribbon-settings-button"),
        settingsActiveTitle: doc.getElementById("settings-active-title"),
        settingsCloseButton: doc.getElementById("settings-close-button"),
        settingsCoreNavList: doc.getElementById("settings-core-nav-list"),
        settingsModal: doc.getElementById("settings-modal"),
        settingsPaneAppearance: doc.getElementById("settings-pane-appearance"),
        settingsPaneFileHandling: doc.getElementById("settings-pane-file-handling"),
        settingsPanePlugins: doc.getElementById("settings-pane-plugins"),
        settingsPaneServer: doc.getElementById("settings-pane-server"),
        settingsPluginNavList: doc.getElementById("settings-plugin-nav-list"),
        settingsPluginNavSection: doc.getElementById("settings-plugin-nav-section"),
        settingsPluginPanes: doc.getElementById("settings-plugin-panes"),
        settingsTabAppearance: doc.getElementById("settings-tab-appearance"),
        settingsTabFileHandling: doc.getElementById("settings-tab-file-handling"),
        settingsTabPlugins: doc.getElementById("settings-tab-plugins"),
        settingsTabServer: doc.getElementById("settings-tab-server"),
    };
    const settings = createShellSettingsController({
        addListener: (target, eventName, handler, capture) => {
            target?.addEventListener?.(eventName, handler, capture);
        },
        documentObject: doc,
        elements,
        onNotify() {},
        async onPluginsChanged() {},
        onThemeChange() {},
        async onWindowFrameChange() {},
    });

    let iframeNode = null;
    let paneRef = null;
    const disposeExtA = settings.registerPluginSection(
        "ext-alpha",
        {
            id: "ext-alpha:prefs",
            mount(container) {
                paneRef = container;
                iframeNode = doc.createElement("iframe");
                iframeNode.setAttribute("sandbox", "allow-scripts");
                container.appendChild(iframeNode);
            },
            title: "Zebra plugin",
        },
        { isCore: false }
    );

    assert.equal(paneRef.parentNode, elements.settingsPluginPanes);
    const originalRemoveChild = elements.settingsPluginPanes.removeChild.bind(
        elements.settingsPluginPanes
    );
    const originalReplaceChildren = elements.settingsPluginPanes.replaceChildren.bind(
        elements.settingsPluginPanes
    );
    let paneDetachCount = 0;
    elements.settingsPluginPanes.removeChild = (child) => {
        if (child === paneRef) {
            paneDetachCount += 1;
        }
        return originalRemoveChild(child);
    };
    elements.settingsPluginPanes.replaceChildren = (...nodes) => {
        paneDetachCount += 1;
        return originalReplaceChildren(...nodes);
    };

    const navButtonBefore = elements.settingsPluginNavList.querySelector(
        '[data-settings-tab="ext-alpha:prefs"]'
    );
    assert.ok(navButtonBefore);
    navButtonBefore.focus();
    assert.equal(doc.activeElement, navButtonBefore);

    // Switching tabs must never detach/reparent paneRef or recreate navButtonBefore.
    settings.openSettings("ext-alpha:prefs");
    assert.equal(paneRef.hidden, false);
    assert.equal(paneDetachCount, 0, "tab switch to plugin section must not detach its pane");
    assert.equal(
        elements.settingsPluginNavList.querySelector('[data-settings-tab="ext-alpha:prefs"]'),
        navButtonBefore,
        "external settings nav button must be reconciled in place"
    );
    assert.equal(doc.activeElement, navButtonBefore, "keyboard focus must remain on clicked nav button");

    settings.openSettings("appearance");
    assert.equal(paneRef.hidden, true);
    assert.equal(paneDetachCount, 0, "tab switch away from plugin section must not detach its pane");

    // Registering another section alphabetically earlier must not detach paneRef either.
    const disposeExtB = settings.registerPluginSection(
        "ext-beta",
        {
            id: "ext-beta:prefs",
            mount(container) {
                container.appendChild(doc.createElement("div"));
            },
            title: "Alpha plugin",
        },
        { isCore: false }
    );
    assert.equal(paneDetachCount, 0, "registering sibling plugin pane must not detach surviving pane");
    assert.equal(paneRef.querySelector("iframe"), iframeNode);

    // Built-in core tab button must also keep identity and focus across tab clicks.
    elements.settingsTabAppearance.focus();
    settings.openSettings("appearance");
    assert.equal(doc.activeElement, elements.settingsTabAppearance);

    // Unregistering ext-alpha removes ONLY its pane.
    disposeExtA();
    assert.equal(paneRef.parentNode, null, "unregistering section must remove its container pane");
    assert.equal(paneDetachCount, 1);

    disposeExtB();
    settings.dispose();
});

test("createShortcutsModal invokes onModalStateChange after hiding backdrop and before restoring focus", () => {
    const documentObject = createMockDocument();
    const triggerButton = documentObject.createElement("button");
    documentObject.body.appendChild(triggerButton);

    const sequence = [];
    let appShellInert = false;
    const origFocus = triggerButton.focus.bind(triggerButton);
    triggerButton.focus = () => {
        sequence.push(`focus:inert=${appShellInert}`);
        if (!appShellInert) {
            origFocus();
        }
    };
    triggerButton.focus();
    sequence.length = 0;

    const modal = createShortcutsModal(documentObject, {
        onModalStateChange() {
            appShellInert = modal.isOpen();
            sequence.push(`sync:inert=${appShellInert}`);
        },
    });

    modal.open();
    assert.equal(appShellInert, true);
    modal.close();
    assert.equal(appShellInert, false);
    assert.deepEqual(
        sequence,
        ["sync:inert=true", "sync:inert=false", "focus:inert=false"],
        "onModalStateChange must clear inert BEFORE restoreTarget.focus() runs"
    );
    assert.equal(
        documentObject.activeElement,
        triggerButton,
        "focus must be restored onto triggerButton once shell is no longer inert"
    );
    modal.dispose();
});
