// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { createContextMenu } from "../../frontend/shared/context_menu.js";
import { reconcileElementChildren } from "../../frontend/shared/dom.js";
import { ICON_DEFINITIONS, createShellIcon } from "../../frontend/shared/icons.js";
import { createExternalFileDropHandler } from "../../frontend/shell/chrome_bindings.js";
import { createShellOverlayController } from "../../frontend/shell/overlays.js";
import {
    createLeaf,
    findAncestorSplitForAxis,
    getTreeDepth,
    insertLeaf,
} from "../../frontend/tiling/bsp_tree.js";
import { createTileDragController } from "../../frontend/tiling/drag_controller.js";
import { createFastSwitcher } from "../../frontend/tiling/fast_switcher.js";
import { createRibbonBar } from "../../frontend/tiling/ribbon_bar.js";
import {
    buildRibbonActionOrderKey,
    buildRibbonWindowOrderKey,
    extractRibbonOrderPluginId,
    mergeRibbonZoneOrder,
    normalizeRibbonOrderList,
    pruneRibbonOrderForPlugins,
    resolveRibbonDropTarget,
    sortRibbonItemsWithOrder,
} from "../../frontend/tiling/ribbon_drag.js";
import {
    SHORTCUT_CHEAT_SHEET,
    bindTileShortcuts,
    createShortcutsModal,
} from "../../frontend/tiling/shortcuts.js";
import { createTilingStage } from "../../frontend/tiling/stage.js";
import { createShellToastController } from "../../frontend/tiling/toasts.js";
import { createTopBar } from "../../frontend/tiling/top_bar.js";
import {
    MAX_DRAWER_VIEW_ID_LENGTH,
    MAX_SPLIT_DEPTH,
    MAX_TOTAL_WINDOWS,
    MAX_WORKSPACES,
    createDefaultDrawerState,
    sanitizeDrawerViewId,
} from "../../frontend/tiling/types.js";
import { createWindowShell } from "../../frontend/tiling/window_shell.js";
import { MAX_LAYOUT_PRESETS, createWorkspaceStore } from "../../frontend/tiling/workspace_store.js";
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
    const secondNote = store.launchFromRibbon("mock-notes:doc", { forceNew: true, stageRect });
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

test("tile shortcuts bind Alt+ exclusively without standalone Ctrl+ alternatives and shell controls omit transport badge", () => {
    for (const section of SHORTCUT_CHEAT_SHEET) {
        for (const item of section.items) {
            if (item.description === "Toggle true screen fullscreen") {
                assert.deepEqual(
                    item.keys,
                    ["F11", "Alt+Ctrl+F"],
                    "Toggle true screen fullscreen must align F11 and Alt+Ctrl+F consistently"
                );
                continue;
            }
            assert.equal(
                item.keys.length,
                1,
                `shortcut cheat-sheet entry '${item.description}' must list one canonical shortcut without alternatives`
            );
            assert.equal(
                item.keys[0].startsWith("Ctrl"),
                false,
                `shortcut cheat-sheet entry '${item.description}' must not list standalone Ctrl+ binding`
            );
            assert.ok(
                item.keys[0] === "?" || item.keys[0].startsWith("Alt+"),
                `shortcut cheat-sheet entry '${item.description}' must use Alt+ or '?'`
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
    const switcherPill = documentObject.createElement("div");
    switcherPill.id = "tile-active-window-pill";
    const modeBtn = documentObject.createElement("button");
    modeBtn.id = "tile-mode-toggle-btn";
    const balanceBtn = documentObject.createElement("button");
    balanceBtn.id = "tile-balance-btn";
    const headerBtn = documentObject.createElement("button");
    headerBtn.id = "tile-header-mode-btn";
    const themeBtn = documentObject.createElement("button");
    themeBtn.id = "tile-theme-btn";
    topBarContainer.append(wsStrip, switcherPill, statusSlot, modeBtn, balanceBtn, headerBtn, themeBtn);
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
    store.spawnWindow("mock-board:kanban");
    const renamedCalls = [];
    let balanceCalls = 0;
    let unexpectedSwitcherCalls = 0;
    const topBar = createTopBar({
        container: topBarContainer,
        documentObject,
        onBalanceSplits: () => {
            balanceCalls += 1;
        },
        onExpandWorkspaces: () => {},
        onOpenFastSwitcher: () => {
            unexpectedSwitcherCalls += 1;
        },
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
    assert.equal(
        switcherPill.querySelector(".tile-active-window-counter") === null,
        true,
        "top bar active window title must omit the window counter indicator"
    );
    assert.equal(
        switcherPill.children.length,
        2,
        "top bar active window title must render only icon and title"
    );
    assert.equal(
        switcherPill.querySelector(".tile-active-window-title")?.textContent,
        "Task board",
        "top bar active window title must display the focused window title"
    );
    switcherPill.click();
    assert.equal(
        unexpectedSwitcherCalls,
        0,
        "clicking passive top bar active window title must not open Fast Switcher"
    );
    assert.equal(modeBtn.children.length, 1, "modeToggleBtn must render icon-only");
    assert.equal(modeBtn.getAttribute("aria-pressed"), "false");
    assert.equal(balanceBtn.children.length, 1, "balanceBtn must render icon-only");
    assert.equal(headerBtn.children.length, 1, "headerModeBtn must render icon-only");
    assert.equal(headerBtn.getAttribute("aria-pressed"), "false", "pinned headers default must be unpressed");
    assert.equal(headerBtn.dataset.headerMode, "pinned");
    balanceBtn.click();
    assert.equal(balanceCalls, 1, "clicking #tile-balance-btn must invoke onBalanceSplits");

    store.setHeaderVisibility("auto");
    topBar.render({
        policy: { autoMaximizeReason: null, effectiveMode: "maximized-user" },
        theme: "dark",
        topBarItems: [itemB],
    });
    assert.equal(modeBtn.children.length, 1, "maximized modeToggleBtn must stay icon-only");
    assert.equal(modeBtn.getAttribute("aria-pressed"), "true");
    assert.equal(headerBtn.children.length, 1, "auto headerModeBtn must stay icon-only");
    assert.equal(headerBtn.getAttribute("aria-pressed"), "true", "auto headers must set aria-pressed=true");
    assert.equal(headerBtn.dataset.headerMode, "auto");

    store.setHeaderVisibility("pinned");
    topBar.render({ policy, theme: "dark", topBarItems: [itemB] });
    const modeIconRestored = modeBtn.firstChild ?? modeBtn.childNodes[0];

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
        modeBtn.childNodes[0] === modeIconRestored,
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

test("findAncestorSplitForAxis, redo stack, keyboard tile resize, workspace shrink/swap/windowIds, and named layout presets work cleanly", () => {
    // 1. findAncestorSplitForAxis resolves nearest enclosing row/column splits.
    const singleLeaf = createLeaf("win-1", "lf-1");
    assert.equal(findAncestorSplitForAxis(singleLeaf, "win-1", "row"), null);
    let nestedTree = insertLeaf(singleLeaf, "win-1", "win-2", "right", "row", (p) => `${p}-outer`);
    nestedTree = insertLeaf(nestedTree, "win-2", "win-3", "bottom", "column", (p) => `${p}-col`);
    nestedTree = insertLeaf(nestedTree, "win-3", "win-4", "right", "row", (p) => `${p}-inner`);
    assert.deepEqual(findAncestorSplitForAxis(nestedTree, "win-4", "row"), {
        isFirstBranch: false,
        splitId: "sp-inner",
    });
    assert.deepEqual(findAncestorSplitForAxis(nestedTree, "win-4", "column"), {
        isFirstBranch: false,
        splitId: "sp-col",
    });
    assert.deepEqual(findAncestorSplitForAxis(nestedTree, "win-1", "row"), {
        isFirstBranch: true,
        splitId: "sp-outer",
    });
    assert.equal(findAncestorSplitForAxis(nestedTree, "win-1", "column"), null);
    assert.equal(findAncestorSplitForAxis(nestedTree, "missing", "row"), null);

    // 2. Bounded redo stack + resizeFocusedWindow clamping and undo/redo.
    const store = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    const events = [];
    store.subscribe((change) => events.push(change));
    const win1 = store.spawnWindow("mock-notes:doc", { workspaceId: 1 });
    const win2 = store.spawnWindow("mock-board:kanban", { placement: "right", targetWindowId: win1.windowId, workspaceId: 1 });
    const win3 = store.spawnWindow("mock-notes:doc", { placement: "bottom", targetWindowId: win2.windowId, workspaceId: 1 });
    assert.deepEqual(store.getWorkspaceWindowIds(1), [win1.windowId, win2.windowId, win3.windowId]);
    assert.equal(store.canUndo(), false);
    assert.equal(store.canRedo(), false);

    // Focused window is win3 (in column split inside outer row split).
    assert.equal(store.resizeFocusedWindow("right", 0.1), true);
    assert.equal(store.getWorkspace(1).root.ratio, 0.6);
    assert.equal(events.at(-1).reason, "layout");
    assert.equal(store.resizeFocusedWindow("up", 0.08), true);
    assert.equal(store.getWorkspace(1).root.second.ratio, 0.42);
    assert.equal(store.canUndo(), true);
    assert.equal(store.canRedo(), false);

    // Undo and Redo round-trip with "undo" and "redo" emit reasons.
    assert.equal(store.undoLastLayoutAction(), true);
    assert.equal(events.at(-1).reason, "undo");
    assert.equal(store.getWorkspace(1).root.second.ratio, 0.5);
    assert.equal(store.canRedo(), true);

    assert.equal(store.redoLastLayoutAction(), true);
    assert.equal(events.at(-1).reason, "redo");
    assert.equal(store.getWorkspace(1).root.second.ratio, 0.42);
    assert.equal(store.canRedo(), false);

    // Fresh layout mutation clears redoStack.
    assert.equal(store.undoLastLayoutAction(), true);
    assert.equal(store.canRedo(), true);
    assert.equal(store.resizeFocusedWindow("left", 0.05), true);
    assert.equal(store.canRedo(), false, "fresh mutating layout action must clear redoStack");

    // Clamp at [0.15, 0.85] and no-op returns false once clamped.
    for (let step = 0; step < 15; step += 1) {
        store.resizeFocusedWindow("right", 0.1);
    }
    assert.equal(store.getWorkspace(1).root.ratio, 0.85);
    assert.equal(store.resizeFocusedWindow("right", 0.1), false, "resize past 0.85 must short-circuit");

    // 3. shrinkWorkspaces and swapWorkspaces.
    store.expandWorkspaces();
    store.expandWorkspaces();
    store.expandWorkspaces();
    assert.equal(store.getVisibleWorkspaceCount(), 8);
    store.spawnWindow("mock-logs:viewer", { workspaceId: 6 });
    assert.equal(store.shrinkWorkspaces(), true);
    assert.equal(store.getVisibleWorkspaceCount(), 6, "shrinkWorkspaces stops at highest occupied workspace");
    assert.equal(store.shrinkWorkspaces(), false, "repeated shrinkWorkspaces is a no-op");

    store.renameWorkspace(1, "Primary");
    store.renameWorkspace(6, "Diagnostics");
    store.toggleMaximizeMode(6);
    assert.equal(store.swapWorkspaces(1, 6), true);
    assert.equal(store.getWorkspace(1).label, "Diagnostics");
    assert.equal(store.getWorkspace(1).layoutMode, "maximized");
    assert.equal(store.getWorkspace(6).label, "Primary");
    assert.equal(store.getWorkspace(6).layoutMode, "tiled");
    assert.equal(store.getWindow(win1.windowId).workspaceId, 6);
    assert.equal(store.getWorkspaceWindowIds(1).length, 1);
    assert.equal(store.getWorkspaceWindowIds(6).length, 3);
    assert.equal(store.swapWorkspaces(1, 1), false);
    assert.equal(store.swapWorkspaces(1, 99), false);

    // Undo restores swapped workspaces atomically.
    assert.equal(store.undoLastLayoutAction(), true);
    assert.equal(store.getWorkspace(1).label, "Primary");
    assert.equal(store.getWindow(win1.windowId).workspaceId, 1);

    // 4. Named layout presets: save, case-insensitive update, MAX_LAYOUT_PRESETS cap, singleton move, persistence, and prototype-pollution hardening.
    const logWin = store.getWorkspaceWindows(6)[0];
    assert.equal(logWin.typeId, "mock-logs:viewer");
    store.moveWindowToWorkspace(logWin.windowId, 1, { follow: true });
    store.updateWindowDrawerState(win1.windowId, { leftOpen: true, leftWidthPx: 290 });
    store.setSplitRatio(1, store.getWorkspace(1).root.id, 0.7);

    const savedPreset = store.saveLayoutPreset("  Coding   Split  ", 1);
    assert.ok(savedPreset);
    assert.equal(savedPreset.name, "Coding   Split".slice(0, 32));
    assert.equal(store.getLayoutPresets().length, 1);

    // Case-insensitive overwrite updates existing preset without duplicating.
    const updatedPreset = store.saveLayoutPreset("coding   split", 1);
    assert.equal(updatedPreset.id, savedPreset.id);
    assert.equal(store.getLayoutPresets().length, 1);

    // Apply preset onto Workspace 2: singleton mock-logs:viewer MOVES from WS 1 -> WS 2 without duplicating!
    const otherWin = store.spawnWindow("mock-board:kanban", { workspaceId: 2 });
    assert.equal(store.applyLayoutPreset("CODING   SPLIT", 2), true);
    assert.equal(store.getWindow(otherWin.windowId), null, "previous windows in target workspace are replaced");
    assert.equal(store.getWindowCountByType("mock-logs:viewer"), 1, "singleton must move rather than duplicate");
    assert.equal(store.getWindow(logWin.windowId).workspaceId, 2, "singleton moved into target workspace");
    assert.equal(store.getWorkspace(2).root.ratio, 0.7, "preset split ratio restored");
    const ws2Notes = store.getWorkspaceWindows(2).find((w) => w.typeId === "mock-notes:doc");
    assert.equal(ws2Notes.drawerState.leftOpen, true, "preset drawer state restored");
    assert.equal(ws2Notes.drawerState.leftWidthPx, 290);

    // Undo after applyLayoutPreset restores prior WS 2 and moves singleton back to WS 1!
    assert.equal(store.undoLastLayoutAction(), true);
    assert.equal(store.getWindow(logWin.windowId).workspaceId, 1);
    assert.ok(store.getWindow(otherWin.windowId));

    // Persistence round-trip + JSON depth <= 8 + prototype pollution rejection.
    const serialized = store.serializeState();
    const measureDepth = (value, depth = 0) => {
        if (!value || typeof value !== "object") {
            return depth;
        }
        const children = Array.isArray(value) ? value : Object.values(value);
        return children.reduce((max, child) => Math.max(max, measureDepth(child, depth + 1)), depth + 1);
    };
    assert.ok(measureDepth(serialized) <= 8, `serialized depth must be <= 8, got ${measureDepth(serialized)}`);
    assert.equal(serialized.presets.length, 1);

    const polluted = JSON.parse(JSON.stringify(serialized));
    polluted.presets.push(
        {
            id: "__proto__",
            layoutMode: "tiled",
            name: "Bad proto",
            nodes: [{ id: "lf-1", type: "leaf", windowId: "win-1" }],
            rootNodeId: "lf-1",
            windows: [{ drawerState: {}, icon: "plug", pluginId: "p", title: "X", typeId: "mock-notes:doc", windowId: "win-1" }],
        },
        {
            id: "preset-cycle",
            layoutMode: "tiled",
            name: "Cyclic preset",
            nodes: [
                { axis: "row", firstId: "sp-2", id: "sp-1", ratio: 0.5, secondId: "sp-2", type: "split" },
                { axis: "row", firstId: "sp-1", id: "sp-2", ratio: 0.5, secondId: "sp-1", type: "split" },
            ],
            rootNodeId: "sp-1",
            windows: [{ drawerState: {}, icon: "plug", pluginId: "p", title: "X", typeId: "mock-notes:doc", windowId: "win-1" }],
        }
    );
    const rehydrated = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    assert.equal(rehydrated.hydrateState(polluted), true);
    assert.equal(rehydrated.getLayoutPresets().length, 1, "unsafe/cyclic presets must be rejected on hydrate");

    // Enforce MAX_LAYOUT_PRESETS cap and deleteLayoutPreset.
    for (let index = 2; index <= MAX_LAYOUT_PRESETS; index += 1) {
        assert.ok(rehydrated.saveLayoutPreset(`Preset ${index}`, 1));
    }
    assert.equal(rehydrated.getLayoutPresets().length, MAX_LAYOUT_PRESETS);
    assert.equal(rehydrated.saveLayoutPreset("Overflow preset", 1), null, "cannot exceed MAX_LAYOUT_PRESETS");
    assert.equal(rehydrated.deleteLayoutPreset("Preset 2"), true);
    assert.equal(rehydrated.getLayoutPresets().length, MAX_LAYOUT_PRESETS - 1);
    assert.equal(rehydrated.deleteLayoutPreset("nonexistent"), false);
});

test("Phase 2 shortcuts, top bar context menu + mobile cycle + connection pill, stage duplicate action, and command palette mode work end to end", () => {
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject({ document: documentObject });

    // 1. Shortcuts: Alt+Shift+Z, Alt+Ctrl+Arrow, Alt+Shift+P, Alt+D.
    const shortcutCalls = [];
    const binding = bindTileShortcuts({
        actions: {
            balanceSplits: () => shortcutCalls.push("balance"),
            closeFocused: () => shortcutCalls.push("close"),
            duplicateFocused: () => shortcutCalls.push("duplicate"),
            focusNeighbor: (dir) => shortcutCalls.push(`focus:${dir}`),
            handleEscape: () => false,
            moveFocusedToWorkspace: (id) => shortcutCalls.push(`move:${id}`),
            openCommandPalette: () => shortcutCalls.push("palette"),
            openFastSwitcher: () => shortcutCalls.push("switcher"),
            openShortcuts: () => shortcutCalls.push("shortcuts"),
            redoLayout: () => shortcutCalls.push("redo"),
            resizeFocused: (dir) => shortcutCalls.push(`resize:${dir}`),
            splitFocused: (dir) => shortcutCalls.push(`split:${dir}`),
            swapNeighbor: (dir) => shortcutCalls.push(`swap:${dir}`),
            switchWorkspace: (id) => shortcutCalls.push(`ws:${id}`),
            toggleFocusedDrawer: (side) => shortcutCalls.push(`drawer:${side}`),
            toggleHeaderVisibility: () => shortcutCalls.push("headers"),
            toggleMaximizeMode: () => shortcutCalls.push("max"),
            toggleSplitAxis: () => shortcutCalls.push("flip"),
            undoLayout: () => shortcutCalls.push("undo"),
        },
        documentObject,
        isModalOpen: () => false,
    });

    documentObject.dispatchEvent({ altKey: true, key: "z", shiftKey: true, type: "keydown" });
    documentObject.dispatchEvent({ altKey: true, ctrlKey: true, key: "ArrowRight", type: "keydown" });
    documentObject.dispatchEvent({ altKey: true, ctrlKey: true, key: "ArrowUp", type: "keydown" });
    documentObject.dispatchEvent({ altKey: true, key: "p", shiftKey: true, type: "keydown" });
    documentObject.dispatchEvent({ altKey: true, key: "d", type: "keydown" });
    // Standalone Ctrl+Arrow and Alt+Ctrl+P must remain ignored.
    documentObject.dispatchEvent({ ctrlKey: true, key: "ArrowRight", type: "keydown" });
    documentObject.dispatchEvent({ altKey: true, ctrlKey: true, key: "p", type: "keydown" });
    assert.deepEqual(shortcutCalls, ["redo", "resize:right", "resize:up", "palette", "duplicate"]);
    binding.dispose();

    // 2. Top Bar: workspace contextmenu, mobile cycle buttons, and SSE connection status pill.
    const store = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    const win1 = store.spawnWindow("mock-notes:doc");
    const win2 = store.spawnWindow("mock-logs:viewer");

    const topBarContainer = createMockDocumentFromIndexHtml().getElementById("tile-topbar");
    const topBarDoc = topBarContainer.ownerDocument;
    const contextCalls = [];
    const cycleCalls = [];
    let retryClicks = 0;

    const topBar = createTopBar({
        container: topBarContainer,
        documentObject: topBarDoc,
        onCycleWindow: (delta) => cycleCalls.push(delta),
        onExpandWorkspaces: () => {},
        onOpenFastSwitcher: () => {},
        onOpenShortcuts: () => {},
        onRenameWorkspace: () => {},
        onSwitchWorkspace: () => {},
        onToggleHeaderVisibility: () => {},
        onToggleMaximizeMode: () => {},
        onToggleTheme: () => {},
        onWorkspaceContextMenu: (workspaceId, event) => contextCalls.push({ prevented: event.defaultPrevented, workspaceId }),
        store,
    });

    topBar.render({ policy: { autoMaximizeReason: null, effectiveMode: "tiled" }, theme: "dark" });
    const ws1Pill = topBarContainer.querySelector('.tile-ws-pill[data-workspace-id="1"]');
    const ctxEvent = ws1Pill.dispatchEvent({ type: "contextmenu" });
    assert.equal(ctxEvent.defaultPrevented, true);
    assert.deepEqual(contextCalls, [{ prevented: true, workspaceId: 1 }]);

    const cycleButtons = topBarContainer.querySelectorAll(".tile-mobile-cycle-btn");
    assert.equal(cycleButtons.length, 2);
    assert.equal(cycleButtons[0].hidden, true, "cycle buttons hidden in tiled mode");
    assert.equal(cycleButtons[1].hidden, true);

    topBar.render({ policy: { autoMaximizeReason: "mobile", effectiveMode: "maximized-auto" }, theme: "dark" });
    assert.equal(cycleButtons[0].hidden, false, "cycle buttons visible when maximized with > 1 window");
    assert.equal(cycleButtons[1].hidden, false);
    cycleButtons[0].click();
    cycleButtons[1].click();
    assert.deepEqual(cycleCalls, [-1, 1]);

    const connectionPill = topBarContainer.querySelector(".tile-connection-pill");
    assert.ok(connectionPill);
    const topBarRight = topBarContainer.querySelector(".tile-topbar-right");
    const layoutGroup = topBarRight.querySelector(".tile-topbar-icon-group");
    assert.ok(layoutGroup, "top bar right cluster must group layout icon buttons");
    assert.ok(
        topBarRight.children.indexOf(connectionPill) < topBarRight.children.indexOf(layoutGroup),
        "connection pill must anchor before the top bar layout icon group"
    );
    assert.equal(connectionPill.hidden, true);
    topBar.setConnectionState("reconnecting", () => {
        retryClicks += 1;
    });
    assert.equal(connectionPill.hidden, false);
    assert.equal(connectionPill.dataset.state, "reconnecting");
    connectionPill.click();
    assert.equal(retryClicks, 1);
    topBar.setConnectionState("disconnected", () => {
        retryClicks += 10;
    });
    assert.equal(connectionPill.dataset.state, "disconnected");
    connectionPill.click();
    assert.equal(retryClicks, 11);
    topBar.setConnectionState("connected");
    assert.equal(connectionPill.hidden, true);
    topBar.dispose();

    // 3. Stage action menu: "Duplicate window" shown for multi-window, hidden for singleton.
    const stageContainer = documentObject.createElement("main");
    documentObject.body.appendChild(stageContainer);
    const stageActions = [];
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
        onWindowAction: (action, windowId) => stageActions.push({ action, windowId }),
        store,
    });
    stage.reconcile(
        { height: 600, width: 1000, x: 0, y: 0 },
        { effectiveMode: "tiled", gapPx: 6, gutterHitPx: 10, headerMode: "pinned", outerGapPx: 6 }
    );
    stage.getWindowShell(win1.windowId).root.querySelector(".tile-window-menu-btn").click();
    const multiDupItem = [...documentObject.querySelectorAll('.tile-action-menu [role="menuitem"]')].find(
        (btn) => btn.textContent.includes("Duplicate window")
    );
    assert.ok(multiDupItem, "multi-window action menu must offer Duplicate window");
    multiDupItem.click();
    assert.deepEqual(stageActions, [{ action: "duplicate", windowId: win1.windowId }]);

    stage.getWindowShell(win2.windowId).root.querySelector(".tile-window-menu-btn").click();
    const singleDupItem = [...documentObject.querySelectorAll('.tile-action-menu [role="menuitem"]')].find(
        (btn) => btn.textContent.includes("Duplicate window")
    );
    assert.equal(singleDupItem, undefined, "singleton window action menu must omit Duplicate window");
    stage.dispose();

    // 4. Fast Switcher Command Palette mode: 4th scope, Tab cycle, '>' prefix in any scope, shortcut badge, execution.
    const executedCommands = [];
    const switcher = createFastSwitcher({
        documentObject,
        getCommands: () => [
            {
                category: "Layout",
                description: "Reset split ratios",
                icon: "balance",
                id: "shell:balance-splits",
                keywords: ["even", "equal"],
                shortcut: "Alt+B",
                title: "Balance splits",
            },
            {
                category: "Workspace",
                id: "shell:swap-workspace",
                pluginId: "core",
                title: "Swap workspace",
            },
        ],
        onCloseWindow: () => {},
        onExecuteCommand: (commandId) => executedCommands.push(commandId),
        onFocusWindow: () => {},
        onMoveWindowToNextWorkspace: () => {},
        onSpawnType: () => {},
        store,
    });
    switcher.open({ initialScope: "workspace" });
    const dialog = documentObject.querySelector(".tile-switcher-dialog");
    const scopeButtons = dialog.querySelectorAll(".tile-switcher-scope-btn");
    assert.equal(scopeButtons.length, 4, "Fast Switcher must render 4 scope buttons including Commands");
    assert.equal(scopeButtons[3].textContent, "Commands");

    // Tab cycles through all 4 scopes back to workspace.
    dialog.dispatchEvent({ key: "Tab", type: "keydown" });
    assert.equal(scopeButtons[1].getAttribute("aria-pressed"), "true");
    dialog.dispatchEvent({ key: "Tab", type: "keydown" });
    assert.equal(scopeButtons[2].getAttribute("aria-pressed"), "true");
    dialog.dispatchEvent({ key: "Tab", type: "keydown" });
    assert.equal(scopeButtons[3].getAttribute("aria-pressed"), "true");
    dialog.dispatchEvent({ key: "Tab", type: "keydown" });
    assert.equal(scopeButtons[0].getAttribute("aria-pressed"), "true");

    // Typing '>' in workspace scope filters commands cleanly and renders <kbd class="tile-kbd">.
    const input = dialog.querySelector(".tile-switcher-input");
    input.value = ">equal";
    input.dispatchEvent({ type: "input" });
    const commandRows = dialog.querySelectorAll(".tile-switcher-row");
    assert.equal(commandRows.length, 1);
    assert.equal(commandRows[0].dataset.commandId, "shell:balance-splits");
    assert.equal(commandRows[0].querySelector("kbd.tile-kbd")?.textContent, "Alt+B");

    dialog.dispatchEvent({ key: "Enter", type: "keydown" });
    assert.equal(switcher.isOpen(), false, "executing command closes switcher");
    assert.deepEqual(executedCommands, ["shell:balance-splits"]);
    switcher.dispose();
});

test("workspace store preserves restoredState across undo-redo-undo, scrubs unloaded plugins from history, clears redo on mutations, and keeps history on invalid hydrate", () => {
    const store = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    const winNotes = store.spawnWindow("mock-notes:doc", { workspaceId: 1 });
    const winBoard = store.spawnWindow("mock-board:kanban", { workspaceId: 1 });
    assert.ok(winNotes && winBoard);

    // Finding 1: captured restoredState must survive undo -> redo -> undo cycles.
    const capturedPayload = { activeEntityId: "Ent0000001", scrollTop: 320 };
    assert.equal(store.closeWindow(winBoard.windowId, { capturedState: capturedPayload }), true);
    assert.equal(store.getWindow(winBoard.windowId), null);

    assert.equal(store.undoLastLayoutAction(), true);
    assert.deepEqual(
        store.getWindow(winBoard.windowId)?.restoredState,
        capturedPayload,
        "first undo must restore captured close state"
    );
    // Simulate stage consuming restoredState on mount.
    store.getWindow(winBoard.windowId).restoredState = null;

    assert.equal(store.redoLastLayoutAction(), true);
    assert.equal(store.getWindow(winBoard.windowId), null);

    assert.equal(store.undoLastLayoutAction(), true);
    assert.deepEqual(
        store.getWindow(winBoard.windowId)?.restoredState,
        capturedPayload,
        "second undo after redo must still restore captured close state"
    );
    store.getWindow(winBoard.windowId).restoredState = null;

    assert.equal(store.redoLastLayoutAction(), true);
    assert.equal(store.undoLastLayoutAction(), true);
    assert.deepEqual(
        store.getWindow(winBoard.windowId)?.restoredState,
        capturedPayload,
        "third undo after redo must keep preserving captured close state"
    );

    // Finding 3: hydrateState with invalid snapshot must NOT wipe undoStack or redoStack.
    assert.equal(store.redoLastLayoutAction(), true);
    assert.equal(store.canUndo(), true);
    assert.equal(store.canRedo(), false);
    assert.equal(store.undoLastLayoutAction(), true);
    assert.equal(store.canRedo(), true);
    // Push another undo entry so both undo and redo are populated? Re-check with two actions:
    const hydrateStore = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    const hw1 = hydrateStore.spawnWindow("mock-notes:doc", { workspaceId: 1 });
    const hw2 = hydrateStore.spawnWindow("mock-board:kanban", { workspaceId: 1 });
    hydrateStore.resizeFocusedWindow("right", 0.08);
    hydrateStore.resizeFocusedWindow("right", 0.08);
    assert.equal(hydrateStore.undoLastLayoutAction(), true);
    assert.equal(hydrateStore.canUndo(), true);
    assert.equal(hydrateStore.canRedo(), true);
    assert.equal(hydrateStore.hydrateState({ version: 999, windows: [], workspaces: [] }), false);
    assert.equal(hydrateStore.hydrateState(null), false);
    assert.equal(
        hydrateStore.canUndo(),
        true,
        "invalid hydrateState snapshot must leave undoStack intact"
    );
    assert.equal(
        hydrateStore.canRedo(),
        true,
        "invalid hydrateState snapshot must leave redoStack intact"
    );
    assert.ok(hw1 && hw2);

    // Finding 2a: spawnWindow, setSplitRatio, closeWindow({ recordUndo: false }), unloadPluginWindows, and unregisterWindowType must clear redoStack.
    const makeStoreWithRedo = () => {
        const candidate = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
        const first = candidate.spawnWindow("mock-notes:doc", { workspaceId: 1 });
        const second = candidate.spawnWindow("mock-board:kanban", { workspaceId: 1 });
        candidate.resizeFocusedWindow("right", 0.1);
        assert.equal(candidate.undoLastLayoutAction(), true);
        assert.equal(candidate.canRedo(), true);
        return { candidate, first, second };
    };

    {
        const { candidate } = makeStoreWithRedo();
        assert.ok(candidate.spawnWindow("mock-notes:doc", { workspaceId: 1 }));
        assert.equal(candidate.canRedo(), false, "spawnWindow must clear redoStack");
    }
    {
        const { candidate } = makeStoreWithRedo();
        const splitId = candidate.getWorkspace(1).root.id;
        assert.equal(candidate.setSplitRatio(1, splitId, 0.7), true);
        assert.equal(candidate.canRedo(), false, "setSplitRatio must clear redoStack");
    }
    {
        const { candidate, second } = makeStoreWithRedo();
        assert.equal(candidate.closeWindow(second.windowId, { recordUndo: false }), true);
        assert.equal(
            candidate.canRedo(),
            false,
            "closeWindow with recordUndo: false must clear redoStack"
        );
    }
    {
        const { candidate } = makeStoreWithRedo();
        assert.equal(candidate.unloadPluginWindows("mock-board"), 1);
        assert.equal(candidate.canRedo(), false, "unloadPluginWindows must clear redoStack");
    }
    {
        const { candidate } = makeStoreWithRedo();
        assert.equal(candidate.unregisterWindowType("mock-board:kanban"), true);
        assert.equal(candidate.canRedo(), false, "unregisterWindowType must clear redoStack");
    }

    // Finding 2b: unloadPluginWindows scrubs unloaded plugin windows & restoredState from undoStack so undo cannot resurrect unloaded plugins.
    const unloadStore = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    const uNotes = unloadStore.spawnWindow("mock-notes:doc", { workspaceId: 1 });
    const uBoard = unloadStore.spawnWindow("mock-board:kanban", { workspaceId: 1 });
    assert.equal(
        unloadStore.closeWindow(uBoard.windowId, { capturedState: { boardSecret: "stale" } }),
        true
    );
    // Unload plugin while window is only in undoStack (0 live windows) and verify undo does not resurrect it!
    assert.equal(unloadStore.unloadPluginWindows("mock-board"), 0);
    assert.equal(unloadStore.undoLastLayoutAction(), true);
    assert.equal(
        unloadStore.getWindow(uBoard.windowId),
        null,
        "undo after unloadPluginWindows must never resurrect unloaded plugin window"
    );
    assert.deepEqual(unloadStore.getWorkspaceWindowIds(1), [uNotes.windowId]);
    assert.equal(unloadStore.getWorkspace(1).focusedWindowId, uNotes.windowId);

    // Same for unregisterWindowType when a live window exists AND is referenced in undoStack.
    const unregStore = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    const rNotes = unregStore.spawnWindow("mock-notes:doc", { workspaceId: 1 });
    const rBoard = unregStore.spawnWindow("mock-board:kanban", { workspaceId: 1 });
    assert.equal(
        unregStore.closeWindow(rBoard.windowId, { capturedState: { filter: "secret" } }),
        true
    );
    assert.equal(unregStore.undoLastLayoutAction(), true);
    assert.ok(unregStore.getWindow(rBoard.windowId));
    assert.equal(unregStore.resizeFocusedWindow("right", 0.1), true);
    assert.equal(unregStore.unregisterWindowType("mock-board:kanban"), true);
    assert.equal(unregStore.canRedo(), false);
    assert.equal(unregStore.getWindow(rBoard.windowId), null);
    // Re-register type later: scrubbed undo history must NOT bring back the pre-unregister window or its captured state.
    unregStore.registerWindowType(SAMPLE_TYPES[2]);
    while (unregStore.canUndo()) {
        unregStore.undoLastLayoutAction();
        assert.equal(
            unregStore.getWindow(rBoard.windowId),
            null,
            "scrubbed history must not resurrect unregistered window even if type re-registers"
        );
    }
    assert.ok(unregStore.getWindow(rNotes.windowId));
});

test("workspace store codec enforces MAX_TOTAL_WINDOWS on presets with reused singletons and truncates fractional visibleWorkspaceCount", () => {
    // Finding 5: fractional visibleWorkspaceCount must truncate to integer so expandWorkspaces never exceeds MAX_WORKSPACES.
    const fracStore = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    const baseSnapshot = fracStore.serializeState();
    const fractionalSnapshot = { ...baseSnapshot, visibleWorkspaceCount: 8.9 };
    assert.equal(fracStore.hydrateState(fractionalSnapshot), true);
    assert.equal(
        fracStore.getVisibleWorkspaceCount(),
        8,
        "fractional visibleWorkspaceCount 8.9 must truncate to 8"
    );
    assert.equal(fracStore.expandWorkspaces(), MAX_WORKSPACES);
    assert.equal(fracStore.expandWorkspaces(), MAX_WORKSPACES);
    assert.equal(
        fracStore.getVisibleWorkspaceCount(),
        MAX_WORKSPACES,
        "visibleWorkspaceCount must never exceed MAX_WORKSPACES"
    );

    const fracMidSnapshot = { ...baseSnapshot, visibleWorkspaceCount: 6.7 };
    assert.equal(fracStore.hydrateState(fracMidSnapshot), true);
    assert.equal(fracStore.getVisibleWorkspaceCount(), 6);

    // Finding 4: applyLayoutPreset with reused singletons must never exceed MAX_TOTAL_WINDOWS (48).
    // Case A: singleton lives in target workspace (47 other windows + 1 singleton in WS 4 = 48 total).
    const storeA = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    const presetSourceWin = storeA.spawnWindow("mock-notes:doc", { workspaceId: 5 });
    const singletonWin = storeA.spawnWindow("mock-logs:viewer", { workspaceId: 5 });
    assert.ok(presetSourceWin && singletonWin);
    const savedPreset = storeA.saveLayoutPreset("Notes plus logs", 5);
    assert.ok(savedPreset);
    // Move singleton into WS 4 and close the WS 5 notes window.
    assert.equal(storeA.moveWindowToWorkspace(singletonWin.windowId, 4), true);
    assert.equal(storeA.closeWindow(presetSourceWin.windowId, { recordUndo: false }), true);
    // Fill workspaces 1..3 with 47 multi-windows (16 + 16 + 15 = 47) using BFS levels (depth <= 4) so total windows = 48.
    const fillWorkspaceBalanced = (targetStore, workspaceId, countToAdd) => {
        let added = 0;
        if (targetStore.getWorkspaceWindowIds(workspaceId).length === 0 && added < countToAdd) {
            assert.ok(targetStore.spawnWindow("mock-notes:doc", { workspaceId }));
            added += 1;
        }
        while (added < countToAdd) {
            const levelIds = [...targetStore.getWorkspaceWindowIds(workspaceId)];
            for (const targetWindowId of levelIds) {
                if (added >= countToAdd) {
                    break;
                }
                const spawned = targetStore.spawnWindow("mock-notes:doc", {
                    placement: "auto",
                    targetWindowId,
                    workspaceId,
                });
                assert.ok(spawned, `expected spawn ${added} in WS ${workspaceId} to succeed`);
                added += 1;
            }
        }
    };
    fillWorkspaceBalanced(storeA, 1, 16);
    fillWorkspaceBalanced(storeA, 2, 16);
    fillWorkspaceBalanced(storeA, 3, 15);
    assert.equal(storeA.getAllWindows().length, MAX_TOTAL_WINDOWS);

    // Applying preset onto WS 4 reuses singletonWin; must NOT allocate a 49th window!
    assert.equal(storeA.applyLayoutPreset("Notes plus logs", 4), true);
    assert.ok(
        storeA.getAllWindows().length <= MAX_TOTAL_WINDOWS,
        `applyLayoutPreset exceeded MAX_TOTAL_WINDOWS: got ${storeA.getAllWindows().length}`
    );
    assert.equal(storeA.getWindowCountByType("mock-logs:viewer"), 1);

    // Case B: singleton lives in another workspace (WS 1 has singleton + 15 notes, WS 2 has 16, WS 3 has 16 = 48 total; WS 4 empty).
    const storeB = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    const bNotes = storeB.spawnWindow("mock-notes:doc", { workspaceId: 5 });
    const bSingleton = storeB.spawnWindow("mock-logs:viewer", { workspaceId: 5 });
    assert.ok(bNotes && bSingleton);
    assert.ok(storeB.saveLayoutPreset("Cross WS preset", 5));
    assert.equal(storeB.moveWindowToWorkspace(bSingleton.windowId, 1), true);
    assert.equal(storeB.closeWindow(bNotes.windowId, { recordUndo: false }), true);
    fillWorkspaceBalanced(storeB, 1, 15);
    fillWorkspaceBalanced(storeB, 2, 16);
    fillWorkspaceBalanced(storeB, 3, 16);
    assert.equal(storeB.getAllWindows().length, MAX_TOTAL_WINDOWS);
    assert.equal(storeB.applyLayoutPreset("Cross WS preset", 4), true);
    assert.ok(
        storeB.getAllWindows().length <= MAX_TOTAL_WINDOWS,
        `applyLayoutPreset with moved singleton exceeded MAX_TOTAL_WINDOWS: got ${storeB.getAllWindows().length}`
    );
});

test("window shell drawers trap overlay Tab from drawerRoot and header, restore focus on toggleDrawer/setDrawerOpen, guard disposal and async cleanups, and preserve live bottomHeightPx", async () => {
    const documentObject = createMockDocument();
    const store = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    const record = store.spawnWindow("mock-notes:doc", { workspaceId: 1 });
    const shell = createWindowShell({
        callbacks: {
            onClose: () => {},
            onDrawerStateChange: (id, patch) => store.updateWindowDrawerState(id, patch),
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

    const surfaceInput = documentObject.createElement("input");
    surfaceInput.type = "text";
    shell.root.querySelector(".tile-window-surface").appendChild(surfaceInput);

    let drawerBtnFirst = null;
    let drawerBtnLast = null;
    shell.windowShellApi.registerDrawerView("left", {
        id: "files",
        mount(container) {
            drawerBtnFirst = documentObject.createElement("button");
            drawerBtnFirst.type = "button";
            drawerBtnFirst.textContent = "First";
            drawerBtnLast = documentObject.createElement("button");
            drawerBtnLast.type = "button";
            drawerBtnLast.textContent = "Last";
            container.append(drawerBtnFirst, drawerBtnLast);
        },
        title: "Files",
    });

    // Narrow compact geometry forces overlay mode for side drawers.
    shell.applyGeometry({ height: 500, width: 420, x: 0, y: 0 }, { headerMode: "pinned" });
    surfaceInput.focus();
    assert.equal(documentObject.activeElement, surfaceInput);

    // Open overlay left drawer -> focus moves inside drawer.
    shell.windowShellApi.setDrawerOpen("left", true);
    assert.equal(shell.root.dataset.drawerMode, "overlay");
    assert.equal(documentObject.activeElement, drawerBtnFirst);

    // Finding 11a: Shift+Tab when activeElement === drawerRoot must wrap to last focusable inside drawer.
    const leftDrawerRoot = shell.root.querySelector(".tile-drawer-left");
    leftDrawerRoot.focus();
    assert.equal(documentObject.activeElement, leftDrawerRoot);
    const shiftTabOnDrawerRoot = leftDrawerRoot.dispatchEvent({
        key: "Tab",
        shiftKey: true,
        type: "keydown",
    });
    assert.equal(
        shiftTabOnDrawerRoot.defaultPrevented,
        true,
        "Shift+Tab on overlay drawerRoot must be trapped"
    );
    assert.equal(
        documentObject.activeElement,
        drawerBtnLast,
        "Shift+Tab on overlay drawerRoot must wrap to last focusable element"
    );

    // Finding 11b: Tab / Shift+Tab when focus is on root or header button while overlay scrim is active must be trapped into drawer.
    const headerButton = shell.root.querySelector(".tile-window-header button");
    assert.ok(headerButton);
    headerButton.focus();
    assert.equal(documentObject.activeElement, headerButton);
    const tabOnHeader = headerButton.dispatchEvent({ key: "Tab", type: "keydown" });
    assert.equal(
        tabOnHeader.defaultPrevented,
        true,
        "Tab from window header while overlay scrim is active must be trapped"
    );
    assert.equal(
        documentObject.activeElement,
        drawerBtnFirst,
        "Tab from window header while overlay scrim is active must enter active overlay drawer"
    );

    shell.root.focus();
    const shiftTabOnRoot = shell.root.dispatchEvent({
        key: "Tab",
        shiftKey: true,
        type: "keydown",
    });
    assert.equal(
        shiftTabOnRoot.defaultPrevented,
        true,
        "Shift+Tab on window root while overlay scrim is active must be trapped"
    );
    assert.equal(documentObject.activeElement, drawerBtnLast);

    // Finding 12a: Closing overlay drawer via setDrawerOpen(side, false) restores focus to preOverlayDrawerFocus.
    shell.windowShellApi.setDrawerOpen("left", false);
    assert.equal(
        documentObject.activeElement,
        surfaceInput,
        "setDrawerOpen(left, false) must restore pre-overlay focus"
    );

    // Finding 12b: Closing overlay drawer via toggleDrawer when preOverlayDrawerFocus was detached falls back to onFocusTile().
    const ephemeralButton = documentObject.createElement("button");
    ephemeralButton.type = "button";
    shell.root.querySelector(".tile-window-surface").appendChild(ephemeralButton);
    ephemeralButton.focus();
    shell.toggleDrawer("left", true);
    assert.equal(documentObject.activeElement, drawerBtnFirst);
    ephemeralButton.remove();
    shell.toggleDrawer("left", false);
    assert.equal(
        leftDrawerRoot.contains(documentObject.activeElement),
        false,
        "closing overlay drawer with detached pre-focus target must move focus out of hidden drawer"
    );
    assert.equal(
        shell.root.contains(documentObject.activeElement),
        true,
        "fallback onFocusTile must keep focus inside the owning tile"
    );

    // Finding 14: syncRecord preserves live bottomHeightPx mid-drag when record bottomHeightPx has not changed.
    shell.windowShellApi.registerDrawerView("bottom", {
        id: "console",
        mount(container) {
            container.textContent = "Console";
        },
        title: "Console",
    });
    shell.windowShellApi.setDrawerOpen("bottom", true);
    const liveHeight = shell.setDrawerHeightLive(275);
    assert.equal(liveHeight, 275);
    assert.equal(shell.getDrawerState().bottomHeightPx, 275);
    // Sync record carrying stale bottomHeightPx (160) alongside an unrelated change (rightOpen).
    const staleRecord = {
        ...record,
        drawerState: { ...record.drawerState, rightOpen: true },
    };
    shell.syncRecord(staleRecord);
    assert.equal(
        shell.getDrawerState().bottomHeightPx,
        275,
        "syncRecord must preserve live mid-drag bottomHeightPx when incoming record bottomHeightPx is unchanged"
    );
    // Once incoming record actually updates bottomHeightPx, syncRecord adopts it.
    shell.syncRecord({
        ...staleRecord,
        drawerState: { ...staleRecord.drawerState, bottomHeightPx: 210 },
    });
    assert.equal(shell.getDrawerState().bottomHeightPx, 210);
    shell.dispose();

    // Finding 13: dispose clears drawerViews, guards unregister/toggle/sync against disposed shell, and catches Promise cleanup rejections.
    let siblingMountsAfterDispose = 0;
    let unhandledRejectionCount = 0;
    const onUnhandledRejection = () => {
        unhandledRejectionCount += 1;
    };
    process.on("unhandledRejection", onUnhandledRejection);
    try {
        const record2 = store.spawnWindow("mock-notes:doc", { workspaceId: 1 });
        let unregisterFirst = null;
        const shell2 = createWindowShell({
            callbacks: {
                onClose: () => {},
                onDrawerStateChange: (id, patch) => store.updateWindowDrawerState(id, patch),
                onFocus: () => {},
                onOpenActionMenu: () => {},
                onStartDrawerResize: () => {},
                onStartWindowDrag: () => {},
                onToggleMaximize: () => {},
                onUpdateMeta: () => {},
            },
            documentObject,
            record: record2,
        });
        documentObject.body.appendChild(shell2.root);
        shell2.mountPlugin(
            {
                mount({ windowShell }) {
                    unregisterFirst = windowShell.registerDrawerView("left", {
                        default: true,
                        id: "first",
                        mount(container) {
                            container.textContent = "First";
                            return () => Promise.reject(new Error("async drawer cleanup failure"));
                        },
                        order: 1,
                        title: "First",
                    });
                    windowShell.registerDrawerView("left", {
                        id: "second",
                        mount(container) {
                            siblingMountsAfterDispose += 1;
                            container.textContent = "Second";
                        },
                        order: 2,
                        title: "Second",
                    });
                    windowShell.setDrawerOpen("left", true);
                    return () => {
                        // Simulate pluginCleanup calling saved unregister callback after shell2.dispose()!
                        unregisterFirst?.();
                    };
                },
            },
            1
        );
        assert.equal(siblingMountsAfterDispose, 0);
        shell2.dispose();
        await flushMicrotasks();

        assert.deepEqual(
            shell2.getDrawerAvailability(),
            { bottom: false, left: false, right: false },
            "dispose must clear registered drawerViews"
        );
        assert.equal(
            siblingMountsAfterDispose,
            0,
            "unregister callback during pluginCleanup on disposed shell must not mount sibling drawer view"
        );
        assert.equal(
            shell2.toggleDrawer("left", true),
            false,
            "toggleDrawer on disposed shell must return false"
        );
        assert.equal(
            shell2.closeOverlayDrawers(),
            false,
            "closeOverlayDrawers on disposed shell must return false"
        );
        assert.equal(
            unhandledRejectionCount,
            0,
            "async drawer cleanup rejection must be caught without unhandledRejection"
        );
    } finally {
        process.off("unhandledRejection", onUnhandledRejection);
    }
});

test("tiling stage canCloseAllWindows skips shells disposed mid-await and stage.dispose clears launchpad and detaches layers", async () => {
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject({ document: documentObject });
    const stageContainer = documentObject.createElement("main");
    documentObject.body.appendChild(stageContainer);

    const store = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    const winA = store.spawnWindow("mock-notes:doc", { workspaceId: 1 });
    const winB = store.spawnWindow("mock-board:kanban", { workspaceId: 1 });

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
    const policy = {
        effectiveMode: "tiled",
        gapPx: 6,
        gutterHitPx: 10,
        headerMode: "pinned",
        outerGapPx: 6,
    };
    const stageRect = { height: 600, width: 1000, x: 0, y: 0 };
    stage.reconcile(stageRect, policy);

    const shellA = stage.getWindowShell(winA.windowId);
    const shellB = stage.getWindowShell(winB.windowId);
    assert.ok(shellA && shellB);

    // Finding 15a: sibling shellB is closed/disposed while awaiting shellA.canClose() -> must NOT falsely abort with false!
    let resolveGuardA = null;
    const unregisterGuardA = shellA.windowShellApi.onBeforeClose(
        () =>
            new Promise((resolve) => {
                resolveGuardA = resolve;
            })
    );
    let guardBCalled = false;
    shellB.windowShellApi.onBeforeClose(() => {
        guardBCalled = true;
        return true;
    });

    const closeCheckPromise = stage.canCloseAllWindows();
    // Dispose winB mid-await via store close + reconcile!
    store.closeWindow(winB.windowId, { recordUndo: false });
    stage.reconcile(stageRect, policy);
    assert.equal(stage.getWindowShell(winB.windowId), null);

    resolveGuardA(true);
    const canCloseSiblingDisposed = await closeCheckPromise;
    assert.equal(
        canCloseSiblingDisposed,
        true,
        "canCloseAllWindows must skip sibling shells disposed while awaiting an earlier shell"
    );
    assert.equal(guardBCalled, false, "disposed sibling shell must not have canClose() invoked");
    unregisterGuardA();

    // Finding 15b: shellA itself disposed while awaiting its own canClose() -> must NOT falsely return false!
    let resolveSelfGuard = null;
    const winC = store.spawnWindow("mock-board:kanban", { workspaceId: 1 });
    stage.reconcile(stageRect, policy);
    const shellC = stage.getWindowShell(winC.windowId);
    shellC.windowShellApi.onBeforeClose(
        () =>
            new Promise((resolve) => {
                resolveSelfGuard = resolve;
            })
    );
    const selfClosePromise = stage.canCloseAllWindows();
    // Dispose shellC mid-await; abortPromise races and resolves false, but shellC is no longer in mountedShells.
    store.closeWindow(winC.windowId, { recordUndo: false });
    stage.reconcile(stageRect, policy);
    resolveSelfGuard?.(true);
    assert.equal(
        await selfClosePromise,
        true,
        "canCloseAllWindows must ignore abort-induced false when the awaited shell was already removed"
    );

    // Finding 16: stage.dispose() clears emptyLaunchpad and detaches all four stage layers from container.
    store.closeWindow(winA.windowId, { recordUndo: false });
    stage.reconcile(stageRect, policy);
    const launchpadBefore = stageContainer.querySelector(".tile-empty-launchpad");
    assert.ok(launchpadBefore && launchpadBefore.childNodes.length > 0);
    stage.dispose();
    assert.equal(
        launchpadBefore.childNodes.length,
        0,
        "stage.dispose() must clear emptyLaunchpad children"
    );
    assert.equal(
        stageContainer.childNodes.length,
        0,
        "stage.dispose() must detach windowsLayer, guttersLayer, dropPreview, and emptyLaunchpad from container"
    );
});

test("fast switcher strips leading command prefix when switching scope away from commands", () => {
    const documentObject = createMockDocument();
    const store = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    const notesWin = store.spawnWindow("mock-notes:doc", { workspaceId: 1 });
    assert.ok(notesWin);

    const switcher = createFastSwitcher({
        documentObject,
        getCommands: () => [
            { id: "shell:notes-command", title: "Notes command" },
        ],
        onCloseWindow: () => {},
        onExecuteCommand: () => {},
        onFocusWindow: () => {},
        onMoveWindowToNextWorkspace: () => {},
        onSpawnType: () => {},
        store,
    });

    switcher.open({ initialScope: "commands" });
    const dialog = documentObject.querySelector(".tile-switcher-dialog");
    const input = dialog.querySelector(".tile-switcher-input");
    const scopeButtons = dialog.querySelectorAll(".tile-switcher-scope-btn");

    // Enter command query with leading '>' and whitespace, then click Current workspace scope button.
    input.value = ">  Notes";
    input.dispatchEvent({ type: "input" });
    assert.equal(dialog.querySelector(".tile-switcher-row")?.dataset.commandId, "shell:notes-command");

    scopeButtons[0].click();
    assert.equal(
        input.value,
        "Notes",
        "switching scope away from commands must strip leading '>' and whitespace"
    );
    const workspaceRows = dialog.querySelectorAll(".tile-switcher-row");
    assert.ok(workspaceRows.length >= 1, "stripped query must match open Notes window");
    assert.equal(
        workspaceRows[0].dataset.commandId,
        undefined,
        "switching away from commands must exit command mode"
    );

    // Also verify Tab cycling away from commands strips '>' prefix.
    input.value = ">Notes";
    input.dispatchEvent({ type: "input" });
    assert.equal(dialog.querySelector(".tile-switcher-row")?.dataset.commandId, "shell:notes-command");
    dialog.dispatchEvent({ key: "Tab", type: "keydown" });
    assert.equal(input.value, "Notes");
    assert.equal(dialog.querySelector(".tile-switcher-row")?.dataset.commandId, undefined);
    switcher.dispose();
});

test("Pass 2 regressions: drawer view IDs, icon sanitization, center swap undo/redo, stage disposal/mid-await shells, overlay focus/scrim/trap, fast switcher >>/Tab, and editable shortcuts", async () => {
    // 1. Finding 1: sanitizeDrawerViewId, createDefaultDrawerState, activateDrawerView, and registerDrawerView.
    assert.equal(MAX_DRAWER_VIEW_ID_LENGTH, 80);
    assert.equal(sanitizeDrawerViewId("  outline\u0000\n\u001f\u007f "), "outline");
    assert.equal(sanitizeDrawerViewId(""), null);
    assert.equal(sanitizeDrawerViewId("   \n\t "), null);
    assert.equal(sanitizeDrawerViewId("__proto__"), null);
    assert.equal(sanitizeDrawerViewId("constructor"), null);
    assert.equal(sanitizeDrawerViewId("prototype"), null);
    assert.equal(sanitizeDrawerViewId(null), null);
    assert.equal(sanitizeDrawerViewId(42), null);
    const overlongId = "v".repeat(MAX_DRAWER_VIEW_ID_LENGTH + 25);
    assert.equal(sanitizeDrawerViewId(overlongId), "v".repeat(MAX_DRAWER_VIEW_ID_LENGTH));

    const defaultDrawerState = createDefaultDrawerState({
        activeBottomViewId: "__proto__",
        activeLeftViewId: `  left\u0000${"a".repeat(100)}`,
        activeRightViewId: "   \n ",
    });
    assert.equal(defaultDrawerState.activeBottomViewId, null);
    assert.equal(defaultDrawerState.activeLeftViewId?.length, MAX_DRAWER_VIEW_ID_LENGTH);
    assert.equal(defaultDrawerState.activeLeftViewId?.startsWith("lefta"), true);
    assert.equal(defaultDrawerState.activeRightViewId, null);

    const documentObject = createMockDocument();
    const drawerPatches = [];
    const store = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    const win1 = store.spawnWindow("mock-notes:doc", { workspaceId: 1 });
    const win2 = store.spawnWindow("mock-board:kanban", { workspaceId: 1 });
    assert.ok(win1 && win2);

    const shell = createWindowShell({
        callbacks: {
            onClose: () => {},
            onDrawerStateChange: (_id, patch) => drawerPatches.push(patch),
            onFocus: () => {},
            onOpenActionMenu: () => {},
            onStartDrawerResize: () => {},
            onStartWindowDrag: () => {},
            onToggleMaximize: () => {},
            onUpdateMeta: () => {},
        },
        documentObject,
        record: win1,
    });
    documentObject.body.appendChild(shell.root);

    // registerDrawerView rejects >80-char IDs and prototype keys while accepting 80-char IDs.
    const exactMaxId = "d".repeat(MAX_DRAWER_VIEW_ID_LENGTH);
    shell.windowShellApi.registerDrawerView("left", {
        id: "x".repeat(MAX_DRAWER_VIEW_ID_LENGTH + 1),
        mount: () => {},
        title: "Too long",
    });
    shell.windowShellApi.registerDrawerView("left", {
        id: "constructor",
        mount: () => {},
        title: "Unsafe",
    });
    assert.equal(
        shell.getDrawerAvailability().left,
        false,
        "registerDrawerView must reject IDs exceeding MAX_DRAWER_VIEW_ID_LENGTH and prototype keys"
    );
    shell.windowShellApi.registerDrawerView("left", {
        id: exactMaxId,
        mount(container) {
            container.textContent = "Exact max";
        },
        title: "Exact max",
    });
    assert.equal(shell.getDrawerAvailability().left, true);

    // activateDrawerView ignores invalid/empty/unsafe IDs and sanitizes/clamps valid IDs.
    const patchesBeforeActivate = drawerPatches.length;
    shell.windowShellApi.activateDrawerView("left", "");
    shell.windowShellApi.activateDrawerView("left", "   \n");
    shell.windowShellApi.activateDrawerView("left", "__proto__");
    shell.windowShellApi.activateDrawerView("left", "prototype");
    assert.equal(
        drawerPatches.length,
        patchesBeforeActivate,
        "activateDrawerView must ignore invalid/empty/prototype-unsafe IDs"
    );
    shell.windowShellApi.activateDrawerView("left", `  ${exactMaxId}\u0007extra  `);
    assert.equal(
        drawerPatches.at(-1)?.activeLeftViewId,
        exactMaxId,
        "activateDrawerView must sanitize control characters and clamp to MAX_DRAWER_VIEW_ID_LENGTH"
    );
    shell.dispose();

    // 2. Finding 2: icon sanitization/capping in hydrateState and updateWindowMeta.
    const serialized = store.serializeState();
    const dirtyIconSnapshot = JSON.parse(JSON.stringify(serialized));
    dirtyIconSnapshot.windows[0].icon = `custom\n\ticon-${"i".repeat(100)}`;
    dirtyIconSnapshot.windows[1].icon = "   \n\t ";
    const hydratedStore = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    assert.equal(hydratedStore.hydrateState(dirtyIconSnapshot), true);
    const hydratedWin1 = hydratedStore.getWindow(win1.windowId);
    const hydratedWin2 = hydratedStore.getWindow(win2.windowId);
    assert.equal(hydratedWin1?.icon.includes("\n"), false);
    assert.equal(hydratedWin1?.icon.length, 64, "hydrated window icon must be capped at 64 chars");
    assert.equal(
        hydratedWin2?.icon,
        "columns",
        "whitespace-only hydrated icon must fall back to typeSpec.icon"
    );
    assert.equal(
        hydratedStore.updateWindowMeta(win1.windowId, { icon: "   \n\t " }),
        false,
        "whitespace-only patch.icon must keep existing icon without emitting"
    );
    assert.equal(
        hydratedStore.updateWindowMeta(win1.windowId, { icon: `next\ricon-${"k".repeat(100)}` }),
        true
    );
    assert.equal(hydratedStore.getWindow(win1.windowId)?.icon.includes("\r"), false);
    assert.equal(hydratedStore.getWindow(win1.windowId)?.icon.length, 64);

    // 3. Finding 3: center swap with missing or cross-workspace target must not push undo or clear redo.
    const ws2Win = store.spawnWindow("mock-notes:doc", { workspaceId: 2 });
    assert.ok(ws2Win);
    assert.equal(store.balanceWorkspace(1), true);
    assert.equal(store.undoLastLayoutAction(), true);
    assert.equal(store.canRedo(), true, "precondition: redoStack must be populated");
    const undoBeforeInvalidSwap = store.canUndo();
    assert.equal(
        store.moveOrSwapWindow(win1.windowId, {
            kind: "leaf",
            placement: "center",
            previewRect: { height: 100, width: 100, x: 0, y: 0 },
            targetWindowId: "win-missing-target",
        }),
        false,
        "center swap with missing targetWindowId must return false"
    );
    assert.equal(
        store.moveOrSwapWindow(win1.windowId, {
            kind: "leaf",
            placement: "center",
            previewRect: { height: 100, width: 100, x: 0, y: 0 },
            targetWindowId: ws2Win.windowId,
        }),
        false,
        "center swap with cross-workspace targetWindowId must return false"
    );
    assert.equal(store.canUndo(), undoBeforeInvalidSwap, "no-op center swap must not push undo snapshot");
    assert.equal(store.canRedo(), true, "no-op center swap must preserve redoStack");

    // 4. Finding 4: stage disposed guard in reconcile/canCloseAllWindows, mid-await new/replaced shell checks, and iteration cap.
    const stageContainer = documentObject.createElement("main");
    documentObject.body.appendChild(stageContainer);
    const stageStore = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    const stageWinA = stageStore.spawnWindow("mock-notes:doc", { workspaceId: 1 });
    const stagePolicy = {
        effectiveMode: "tiled",
        gapPx: 6,
        gutterHitPx: 10,
        headerMode: "pinned",
        outerGapPx: 6,
    };
    const stageRect = { height: 600, width: 1000, x: 0, y: 0 };
    const stage = createTilingStage({
        container: stageContainer,
        documentObject,
        globalObject: createMockGlobalObject({ document: documentObject }),
        onFocusWindow: () => {},
        onKeyboardResizeSplit: () => {},
        onResetSplitRatio: () => {},
        onSpawnType: () => {},
        onStartDrawerResize: () => {},
        onStartGutterResize: () => {},
        onStartWindowDrag: () => {},
        onWindowAction: () => {},
        store: stageStore,
    });
    stage.reconcile(stageRect, stagePolicy);

    // 4a: Newly mounted shell mid-await must have its onBeforeClose guard evaluated.
    const shellA = stage.getWindowShell(stageWinA.windowId);
    assert.ok(shellA);
    let resolveStageGuardA = null;
    const unregisterStageGuardA = shellA.windowShellApi.onBeforeClose(
        () =>
            new Promise((resolve) => {
                resolveStageGuardA = resolve;
            })
    );
    const checkWithNewShellPromise = stage.canCloseAllWindows();
    const stageWinNew = stageStore.spawnWindow("mock-board:kanban", { workspaceId: 1 });
    stage.reconcile(stageRect, stagePolicy);
    const shellNew = stage.getWindowShell(stageWinNew.windowId);
    let newShellGuardCalled = false;
    shellNew.windowShellApi.onBeforeClose(() => {
        newShellGuardCalled = true;
        return false;
    });
    resolveStageGuardA(true);
    assert.equal(
        await checkWithNewShellPromise,
        false,
        "newly mounted shell mid-await must not bypass onBeforeClose guard"
    );
    assert.equal(newShellGuardCalled, true);
    unregisterStageGuardA();
    stageStore.closeWindow(stageWinNew.windowId, { recordUndo: false });
    stage.reconcile(stageRect, stagePolicy);

    // 4b: Pathological infinite shell replacement mid-await hits iteration cap and returns false.
    const infiniteStore = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    const infiniteStageContainer = documentObject.createElement("main");
    documentObject.body.appendChild(infiniteStageContainer);
    let spawnCount = 0;
    const infiniteStage = createTilingStage({
        container: infiniteStageContainer,
        documentObject,
        globalObject: createMockGlobalObject({ document: documentObject }),
        onFocusWindow: () => {},
        onKeyboardResizeSplit: () => {},
        onResetSplitRatio: () => {},
        onSpawnType: () => {},
        onStartDrawerResize: () => {},
        onStartGutterResize: () => {},
        onStartWindowDrag: () => {},
        onWindowAction: () => {},
        store: infiniteStore,
    });
    const attachRespawningGuard = (windowId) => {
        const currentShell = infiniteStage.getWindowShell(windowId);
        currentShell?.windowShellApi.onBeforeClose(async () => {
            spawnCount += 1;
            infiniteStore.closeWindow(windowId, { recordUndo: false });
            const nextWin = infiniteStore.spawnWindow("mock-notes:doc", { workspaceId: 1 });
            infiniteStage.reconcile(stageRect, stagePolicy);
            if (nextWin) {
                attachRespawningGuard(nextWin.windowId);
            }
            return true;
        });
    };
    const firstInfiniteWin = infiniteStore.spawnWindow("mock-notes:doc", { workspaceId: 1 });
    infiniteStage.reconcile(stageRect, stagePolicy);
    attachRespawningGuard(firstInfiniteWin.windowId);
    assert.equal(
        await infiniteStage.canCloseAllWindows(),
        false,
        "pathological infinite shell respawning must hit iteration cap and return false"
    );
    assert.equal(spawnCount, MAX_TOTAL_WINDOWS * 4);
    infiniteStage.dispose();

    // 4c: Disposing stage mid-await returns false and post-dispose reconcile/canCloseAllWindows are guarded.
    let resolveDisposeGuard = null;
    shellA.windowShellApi.onBeforeClose(
        () =>
            new Promise((resolve) => {
                resolveDisposeGuard = resolve;
            })
    );
    const closeDuringDisposePromise = stage.canCloseAllWindows();
    stage.dispose();
    resolveDisposeGuard?.(true);
    assert.equal(
        await closeDuringDisposePromise,
        false,
        "canCloseAllWindows must return false when stage is disposed mid-await"
    );
    assert.equal(
        await stage.canCloseAllWindows(),
        false,
        "canCloseAllWindows must return false on an already-disposed stage"
    );
    stage.reconcile(stageRect, stagePolicy);
    assert.equal(
        stage.getWindowShell(stageWinA.windowId),
        null,
        "reconcile must early-return after stage.dispose() without remounting shells"
    );

    // 5-8. Findings 5, 6, 7, 8: overlay right-drawer focus fallback, external-focus guard on resize,
    // tabindex="-1" trap inside overlay drawer, and overlayScrim pointerdown + root-focus restore.
    const overlayStore = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    const overlayRecord = overlayStore.spawnWindow("mock-notes:doc", {
        drawerState: { leftOpen: true, rightOpen: true },
        workspaceId: 1,
    });
    const overlayShell = createWindowShell({
        callbacks: {
            onClose: () => {},
            onDrawerStateChange: (id, patch) => overlayStore.updateWindowDrawerState(id, patch),
            onFocus: () => {},
            onOpenActionMenu: () => {},
            onStartDrawerResize: () => {},
            onStartWindowDrag: () => {},
            onToggleMaximize: () => {},
            onUpdateMeta: () => {},
        },
        documentObject,
        record: overlayRecord,
    });
    documentObject.body.appendChild(overlayShell.root);

    const externalModalButton = documentObject.createElement("button");
    externalModalButton.type = "button";
    documentObject.body.appendChild(externalModalButton);

    const surfaceInput = documentObject.createElement("input");
    overlayShell.root.querySelector(".tile-window-surface").appendChild(surfaceInput);

    let rightDrawerFirstBtn = null;
    let rightDrawerLastBtn = null;
    let rightDrawerNegTabEl = null;
    overlayShell.windowShellApi.registerDrawerView("right", {
        id: "inspector",
        mount(container) {
            rightDrawerFirstBtn = documentObject.createElement("button");
            rightDrawerFirstBtn.type = "button";
            rightDrawerNegTabEl = documentObject.createElement("div");
            rightDrawerNegTabEl.tabIndex = -1;
            rightDrawerNegTabEl.setAttribute("tabindex", "-1");
            rightDrawerLastBtn = documentObject.createElement("button");
            rightDrawerLastBtn.type = "button";
            container.append(rightDrawerFirstBtn, rightDrawerNegTabEl, rightDrawerLastBtn);
        },
        title: "Inspector",
    });

    // Finding 6: Start docked (wide), move focus to external element outside overlayShell.root,
    // then resize narrow into overlay mode -> MUST NOT steal focus from externalModalButton!
    overlayShell.applyGeometry({ height: 500, width: 900, x: 0, y: 0 }, { headerMode: "pinned" });
    externalModalButton.focus();
    assert.equal(documentObject.activeElement, externalModalButton);
    overlayShell.applyGeometry({ height: 500, width: 420, x: 0, y: 0 }, { headerMode: "pinned" });
    assert.equal(overlayShell.root.dataset.drawerMode, "overlay");
    assert.equal(
        documentObject.activeElement,
        externalModalButton,
        "entering overlay mode on resize must not steal active focus held outside the tile"
    );

    // Finding 5: leftOpen is true (no left views -> hidden), rightOpen is true (visible).
    // Calling focusTile() -> focusActiveOverlayDrawer() must focus visible right drawer, never hidden left drawer!
    overlayShell.focusTile();
    assert.equal(
        documentObject.activeElement,
        rightDrawerFirstBtn,
        "focusActiveOverlayDrawer must focus visible right drawer when left drawer is hidden"
    );

    // Finding 7: Focusing a tabindex="-1" descendant inside the overlay drawer must still trap Tab / Shift+Tab!
    const rightDrawerRoot = overlayShell.root.querySelector(".tile-drawer-right");
    rightDrawerNegTabEl.focus();
    assert.equal(documentObject.activeElement, rightDrawerNegTabEl);
    const tabFromNegTab = rightDrawerNegTabEl.dispatchEvent({ key: "Tab", type: "keydown" });
    assert.equal(tabFromNegTab.defaultPrevented, true, "Tab from tabindex=-1 inside overlay drawer must be trapped");
    assert.equal(documentObject.activeElement, rightDrawerFirstBtn);

    rightDrawerNegTabEl.focus();
    const shiftTabFromNegTab = rightDrawerNegTabEl.dispatchEvent({
        key: "Tab",
        shiftKey: true,
        type: "keydown",
    });
    assert.equal(
        shiftTabFromNegTab.defaultPrevented,
        true,
        "Shift+Tab from tabindex=-1 inside overlay drawer must be trapped"
    );
    assert.equal(documentObject.activeElement, rightDrawerLastBtn);

    // Finding 8: overlayScrim pointerdown calls preventDefault and clicking scrim restores preOverlayDrawerFocus even when activeElement === root.
    overlayShell.toggleDrawer("right", false);
    surfaceInput.focus();
    assert.equal(documentObject.activeElement, surfaceInput);
    overlayShell.toggleDrawer("right", true);
    assert.equal(documentObject.activeElement, rightDrawerFirstBtn);
    const overlayScrim = overlayShell.root.querySelector(".tile-drawer-scrim");
    assert.ok(overlayScrim && overlayScrim.hidden === false);
    const scrimPointerDown = overlayScrim.dispatchEvent({ type: "pointerdown" });
    assert.equal(
        scrimPointerDown.defaultPrevented,
        true,
        "overlayScrim pointerdown must call preventDefault to avoid shifting focus onto root"
    );
    overlayShell.root.focus();
    assert.equal(documentObject.activeElement, overlayShell.root);
    overlayScrim.click();
    assert.equal(rightDrawerRoot.hidden, true);
    assert.equal(
        documentObject.activeElement,
        surfaceInput,
        "clicking overlayScrim must restore preOverlayDrawerFocus even when activeElement === root"
    );
    overlayShell.dispose();

    // 9. Finding 9: Fast Switcher handles repeated >> prefix and Tab/Shift+Tab always exits > command mode.
    const switcher = createFastSwitcher({
        documentObject,
        getCommands: () => [{ id: "shell:run-notes", title: "Run notes command" }],
        onCloseWindow: () => {},
        onExecuteCommand: () => {},
        onFocusWindow: () => {},
        onMoveWindowToNextWorkspace: () => {},
        onSpawnType: () => {},
        store,
    });
    switcher.open({ initialScope: "launch" });
    const switcherDialog = documentObject.querySelector(".tile-switcher-dialog");
    const switcherInput = switcherDialog.querySelector(".tile-switcher-input");
    const scopeBtns = switcherDialog.querySelectorAll(".tile-switcher-scope-btn");

    switcherInput.value = ">>   Notes";
    switcherInput.dispatchEvent({ type: "input" });
    assert.equal(
        switcherDialog.querySelector(".tile-switcher-row")?.dataset.commandId,
        "shell:run-notes",
        "repeated >> prefix must still match command candidates"
    );

    // Prior scope was "launch"; pressing Tab in '>' mode must exit commands to "workspace" instead of advancing into "commands".
    switcherDialog.dispatchEvent({ key: "Tab", type: "keydown" });
    assert.equal(scopeBtns[0].getAttribute("aria-pressed"), "true", "Tab from '>' mode must cycle to workspace");
    assert.equal(switcherInput.value, "Notes");
    assert.equal(switcherDialog.querySelector(".tile-switcher-row")?.dataset.commandId, undefined);

    // Prior scope is now "workspace"; typing '>' and pressing Shift+Tab must exit commands to "launch" instead of wrapping into "commands".
    switcherInput.value = ">>Notes";
    switcherInput.dispatchEvent({ type: "input" });
    assert.equal(switcherDialog.querySelector(".tile-switcher-row")?.dataset.commandId, "shell:run-notes");
    switcherDialog.dispatchEvent({ key: "Tab", shiftKey: true, type: "keydown" });
    assert.equal(scopeBtns[2].getAttribute("aria-pressed"), "true", "Shift+Tab from '>' mode must cycle to launch");
    assert.equal(switcherInput.value, "Notes");
    assert.equal(switcherDialog.querySelector(".tile-switcher-row")?.dataset.commandId, undefined);
    switcher.dispose();

    // 10. Finding 10: shortcuts delegates editable detection to shared isEditableTarget (deep contenteditable + contenteditable=false islands + mock DOM inputs).
    let shortcutHelpCount = 0;
    let shortcutFlipCount = 0;
    const shortcutsBinding = bindTileShortcuts({
        actions: {
            balanceSplits: () => {},
            closeFocused: () => {},
            focusNeighbor: () => {},
            handleEscape: () => false,
            moveFocusedToWorkspace: () => {},
            openFastSwitcher: () => {},
            openShortcuts: () => {
                shortcutHelpCount += 1;
            },
            splitFocused: () => {},
            swapNeighbor: () => {},
            switchWorkspace: () => {},
            toggleFocusedDrawer: () => {},
            toggleHeaderVisibility: () => {},
            toggleMaximizeMode: () => {},
            toggleSplitAxis: () => {
                shortcutFlipCount += 1;
            },
            undoLayout: () => {},
        },
        documentObject,
        isModalOpen: () => false,
    });
    const editableHost = documentObject.createElement("div");
    editableHost.setAttribute("contenteditable", "true");
    const editableWrapper = documentObject.createElement("div");
    const deepEditableSpan = documentObject.createElement("span");
    editableWrapper.appendChild(deepEditableSpan);
    const nonEditableIsland = documentObject.createElement("div");
    nonEditableIsland.setAttribute("contenteditable", "false");
    const islandButton = documentObject.createElement("button");
    nonEditableIsland.appendChild(islandButton);
    editableHost.append(editableWrapper, nonEditableIsland);
    documentObject.body.appendChild(editableHost);

    // Deep descendant inside contenteditable="true" (2+ levels deep) must suppress '?' and Alt+R.
    deepEditableSpan.dispatchEvent({
        composedPath: () => [deepEditableSpan, editableWrapper, editableHost, documentObject.body],
        key: "?",
        type: "keydown",
    });
    deepEditableSpan.dispatchEvent({
        altKey: true,
        composedPath: () => [deepEditableSpan, editableWrapper, editableHost, documentObject.body],
        key: "r",
        type: "keydown",
    });
    assert.equal(shortcutHelpCount, 0, "deep descendant inside contenteditable must suppress '?'");
    assert.equal(shortcutFlipCount, 0, "deep descendant inside contenteditable must suppress Alt+R");

    // Non-editable island inside contenteditable="true" must allow '?' and Alt+R.
    islandButton.dispatchEvent({
        composedPath: () => [islandButton, nonEditableIsland, editableHost, documentObject.body],
        key: "?",
        type: "keydown",
    });
    islandButton.dispatchEvent({
        altKey: true,
        composedPath: () => [islandButton, nonEditableIsland, editableHost, documentObject.body],
        key: "r",
        type: "keydown",
    });
    assert.equal(shortcutHelpCount, 1, "contenteditable=false island must allow '?'");
    assert.equal(shortcutFlipCount, 1, "contenteditable=false island must allow Alt+R");

    // Plain mock DOM input event without composedPath must still suppress '?' and Alt+R.
    const plainInput = documentObject.createElement("input");
    documentObject.body.appendChild(plainInput);
    plainInput.dispatchEvent({ key: "?", type: "keydown" });
    plainInput.dispatchEvent({ altKey: true, key: "r", type: "keydown" });
    assert.equal(shortcutHelpCount, 1, "plain input without composedPath must suppress '?'");
    assert.equal(shortcutFlipCount, 1, "plain input without composedPath must suppress Alt+R");
    shortcutsBinding.dispose();
});

test("Pass 3 regressions: closeOverlayDrawers checks toggleDrawer result and window header syncs initial/updated/cleared badges", () => {
    const documentObject = createMockDocument();

    // 1. closeOverlayDrawers returns false when drawerState.leftOpen is true with zero registered left views.
    const drawerStateChanges = [];
    const emptyDrawerRecord = {
        badge: null,
        dirty: false,
        drawerState: createDefaultDrawerState({ leftOpen: true, rightOpen: false }),
        icon: "documents",
        pluginId: "mock-notes",
        subtitle: "",
        title: "Empty drawers",
        typeId: "mock-notes:doc",
        windowId: "win-p3-empty-overlay",
        workspaceId: 1,
    };
    const emptyDrawerShell = createWindowShell({
        callbacks: {
            onClose: () => {},
            onDrawerStateChange: (_windowId, patch) => drawerStateChanges.push(patch),
            onFocus: () => {},
            onOpenActionMenu: () => {},
            onStartDrawerResize: () => {},
            onStartWindowDrag: () => {},
            onToggleMaximize: () => {},
            onUpdateMeta: () => {},
        },
        documentObject,
        record: emptyDrawerRecord,
    });
    documentObject.body.appendChild(emptyDrawerShell.root);
    emptyDrawerShell.applyGeometry({ height: 500, width: 420, x: 0, y: 0 }, { headerMode: "pinned" });
    assert.equal(emptyDrawerShell.root.dataset.drawerMode, "overlay");
    assert.equal(
        emptyDrawerShell.closeOverlayDrawers(),
        false,
        "closeOverlayDrawers must return false when open drawer side has zero registered views"
    );
    assert.equal(
        drawerStateChanges.length,
        0,
        "closeOverlayDrawers must not emit drawer state patches when nothing could close"
    );

    // Positive control: once a left drawer view exists and is open in overlay mode, closeOverlayDrawers returns true.
    emptyDrawerShell.windowShellApi.registerDrawerView("left", {
        id: "outline",
        mount(container) {
            container.textContent = "Outline";
        },
        title: "Outline",
    });
    assert.equal(
        emptyDrawerShell.closeOverlayDrawers(),
        true,
        "closeOverlayDrawers must return true when closing an active registered overlay drawer"
    );
    assert.equal(emptyDrawerShell.getDrawerState().leftOpen, false);
    emptyDrawerShell.dispose();

    // 2. Window header applies initial record.badge and reconciles badge updates and clears via syncRecord.
    const metaUpdates = [];
    const badgeRecord = {
        badge: { text: "Syncing\nNow", tone: "warn" },
        dirty: false,
        drawerState: createDefaultDrawerState(),
        icon: "documents",
        pluginId: "mock-notes",
        subtitle: "",
        title: "Badge window",
        typeId: "mock-notes:doc",
        windowId: "win-p3-badge",
        workspaceId: 1,
    };
    const badgeShell = createWindowShell({
        callbacks: {
            onClose: () => {},
            onDrawerStateChange: () => {},
            onFocus: () => {},
            onOpenActionMenu: () => {},
            onStartDrawerResize: () => {},
            onStartWindowDrag: () => {},
            onToggleMaximize: () => {},
            onUpdateMeta: (_windowId, patch) => metaUpdates.push(patch),
        },
        documentObject,
        record: badgeRecord,
    });
    const badgeElement = badgeShell.root.querySelector(".tile-window-header-badge");
    assert.ok(badgeElement, "window header must render .tile-window-header-badge element");
    assert.equal(badgeElement.hidden, false, "initial record.badge must render visible on creation");
    assert.equal(badgeElement.textContent, "Syncing Now", "initial record.badge text must be sanitized");
    assert.equal(badgeElement.dataset.tone, "warn", "initial record.badge tone must be applied");

    badgeShell.syncRecord({
        ...badgeRecord,
        badge: { text: "3\tErrors", tone: "error" },
    });
    assert.equal(badgeElement.hidden, false);
    assert.equal(badgeElement.textContent, "3 Errors", "syncRecord must update badge text");
    assert.equal(badgeElement.dataset.tone, "error", "syncRecord must update badge tone");

    badgeShell.syncRecord({
        ...badgeRecord,
        badge: { text: "Fallback", tone: "unsupported-tone" },
    });
    assert.equal(badgeElement.hidden, false);
    assert.equal(badgeElement.textContent, "Fallback");
    assert.equal(badgeElement.dataset.tone, "info", "syncRecord must clamp unknown badge tones to info");

    badgeShell.syncRecord({
        ...badgeRecord,
        badge: null,
    });
    assert.equal(badgeElement.hidden, true, "syncRecord with badge: null must hide stale badge");
    assert.equal(badgeElement.textContent, "", "syncRecord with badge: null must clear badge text");
    assert.equal(
        badgeElement.dataset.tone,
        undefined,
        "syncRecord with badge: null must delete stale tone dataset attribute"
    );

    badgeShell.windowShellApi.setHeaderBadge("Saved", "success");
    assert.equal(badgeElement.hidden, false);
    assert.equal(badgeElement.textContent, "Saved");
    assert.equal(badgeElement.dataset.tone, "success");
    assert.deepEqual(metaUpdates.at(-1), { badge: { text: "Saved", tone: "success" } });

    badgeShell.syncRecord({
        ...badgeRecord,
        badge: null,
    });
    assert.equal(badgeElement.hidden, true, "syncRecord must clear badge previously set via setHeaderBadge");
    assert.equal(badgeElement.textContent, "");
    assert.equal(badgeElement.dataset.tone, undefined);
    badgeShell.dispose();

    // Blank initial badge remains hidden with no tone attribute.
    const blankBadgeShell = createWindowShell({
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
        record: { ...badgeRecord, badge: { text: "   \t\n ", tone: "error" }, windowId: "win-p3-blank-badge" },
    });
    const blankBadgeElement = blankBadgeShell.root.querySelector(".tile-window-header-badge");
    assert.equal(blankBadgeElement.hidden, true);
    assert.equal(blankBadgeElement.textContent, "");
    assert.equal(blankBadgeElement.dataset.tone, undefined);
    blankBadgeShell.dispose();
});

test("Pass 4 regressions: failed drawer view retries mount on reopen without activating unmounted view and drawer tab clicks detach on dispose", () => {
    const documentObject = createMockDocument();

    // 1. Finding 1: Closing a drawer evicts failed mount entries so reopening retries mount() and
    //    never invokes onActivate() on an unmounted/failed view.
    let flakyMountCalls = 0;
    let flakyActivateCalls = 0;
    let flakyCleanupCalls = 0;
    let alwaysBrokenMountCalls = 0;
    let alwaysBrokenActivateCalls = 0;
    const retryRecord = {
        badge: null,
        dirty: false,
        drawerState: createDefaultDrawerState({ leftOpen: false }),
        icon: "documents",
        pluginId: "mock-notes",
        subtitle: "",
        title: "Retry drawer",
        typeId: "mock-notes:doc",
        windowId: "win-p4-retry",
        workspaceId: 1,
    };
    const retryShell = createWindowShell({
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
        record: retryRecord,
    });
    documentObject.body.appendChild(retryShell.root);
    retryShell.windowShellApi.registerDrawerView("left", {
        default: true,
        id: "flaky-view",
        mount(container) {
            flakyMountCalls += 1;
            if (flakyMountCalls === 1) {
                throw new Error("Transient drawer error");
            }
            container.textContent = "Recovered drawer";
            return () => {
                flakyCleanupCalls += 1;
            };
        },
        onActivate() {
            flakyActivateCalls += 1;
        },
        order: 10,
        title: "Flaky",
    });
    retryShell.windowShellApi.registerDrawerView("left", {
        id: "always-broken",
        mount() {
            alwaysBrokenMountCalls += 1;
            throw new Error("Permanent drawer error");
        },
        onActivate() {
            alwaysBrokenActivateCalls += 1;
        },
        order: 20,
        title: "Broken",
    });

    // First open fails to mount; error card shows and onActivate must not fire.
    retryShell.toggleDrawer("left", true);
    assert.equal(flakyMountCalls, 1);
    assert.equal(flakyActivateCalls, 0, "failed drawer mount must not invoke onActivate");
    assert.ok(
        retryShell.root.querySelector(".tile-drawer-left .plugin-sandbox-error-card"),
        "failed drawer mount must render fallback error card"
    );

    // Closing drawer evicts failed pane container so reopening retries mount().
    retryShell.toggleDrawer("left", false);
    assert.equal(
        retryShell.root.querySelectorAll(".tile-drawer-left .tile-drawer-view-pane").length,
        0,
        "closing drawer must evict failed view panes"
    );

    // Reopening retries mount(), succeeds, and activates once.
    retryShell.toggleDrawer("left", true);
    assert.equal(flakyMountCalls, 2, "reopening drawer after failure must retry mount()");
    assert.equal(flakyActivateCalls, 1, "recovered drawer view must invoke onActivate once");
    assert.equal(
        retryShell.root.querySelector(".tile-drawer-left .plugin-sandbox-error-card"),
        null,
        "recovered drawer view must not show stale error card"
    );
    assert.equal(
        retryShell.root.querySelector('.tile-drawer-left .tile-drawer-view-pane[data-drawer-view-id="flaky-view"]')
            ?.textContent,
        "Recovered drawer"
    );

    // Persistent failure retries on close/reopen without ever calling onActivate().
    retryShell.windowShellApi.activateDrawerView("left", "always-broken");
    assert.equal(alwaysBrokenMountCalls, 1);
    assert.equal(alwaysBrokenActivateCalls, 0);
    retryShell.toggleDrawer("left", false);
    retryShell.toggleDrawer("left", true);
    assert.equal(alwaysBrokenMountCalls, 2, "reopening persistently failing view must retry mount()");
    assert.equal(
        alwaysBrokenActivateCalls,
        0,
        "reopening persistently failing view must never invoke onActivate()"
    );
    retryShell.dispose();
    assert.equal(flakyCleanupCalls, 1, "healthy drawer cleanup must still run on shell dispose");

    // 2. Finding 2: Drawer tab click handling uses one AbortSignal-bound delegated listener on
    //    .tile-drawer-tabs, clears tab DOM on dispose, and never fires onDrawerStateChange after dispose.
    const tabStateChanges = [];
    const tabRecord = {
        badge: null,
        dirty: false,
        drawerState: createDefaultDrawerState({ leftOpen: true }),
        icon: "documents",
        pluginId: "mock-notes",
        subtitle: "",
        title: "Delegated tabs",
        typeId: "mock-notes:doc",
        windowId: "win-p4-tabs",
        workspaceId: 1,
    };
    const tabShell = createWindowShell({
        callbacks: {
            onClose: () => {},
            onDrawerStateChange: (_windowId, patch) => tabStateChanges.push(patch),
            onFocus: () => {},
            onOpenActionMenu: () => {},
            onStartDrawerResize: () => {},
            onStartWindowDrag: () => {},
            onToggleMaximize: () => {},
            onUpdateMeta: () => {},
        },
        documentObject,
        record: tabRecord,
    });
    documentObject.body.appendChild(tabShell.root);
    tabShell.windowShellApi.registerDrawerView("left", {
        default: true,
        id: "tab-alpha",
        mount(container) {
            container.textContent = "Alpha";
        },
        order: 10,
        title: "Alpha",
    });
    tabShell.windowShellApi.registerDrawerView("left", {
        id: "tab-beta",
        mount(container) {
            container.textContent = "Beta";
        },
        order: 20,
        title: "Beta",
    });

    const tabsContainer = tabShell.root.querySelector(".tile-drawer-left .tile-drawer-tabs");
    const tabButtons = tabsContainer.querySelectorAll(".tile-drawer-tab");
    assert.equal(tabButtons.length, 2);
    assert.equal(
        tabsContainer.listenerCount(),
        1,
        "drawer tabs container must attach one delegated click listener"
    );
    assert.equal(
        tabButtons[0].listenerCount(),
        0,
        "individual drawer tab buttons must not attach per-button listeners"
    );
    assert.equal(
        tabButtons[1].listenerCount(),
        0,
        "individual drawer tab buttons must not attach per-button listeners"
    );

    // Clicking button directly and clicking a child icon inside button both switch active view.
    tabButtons[1].click();
    assert.equal(tabShell.getDrawerState().activeLeftViewId, "tab-beta");
    assert.deepEqual(tabStateChanges.at(-1), { activeLeftViewId: "tab-beta" });
    const liveTabButtons = tabsContainer.querySelectorAll(".tile-drawer-tab");
    const alphaIcon = liveTabButtons[0].children[0];
    assert.ok(alphaIcon, "tab button must contain an icon element");
    alphaIcon.click();
    assert.equal(tabShell.getDrawerState().activeLeftViewId, "tab-alpha");
    assert.deepEqual(tabStateChanges.at(-1), { activeLeftViewId: "tab-alpha" });

    // Dispose detaches the delegated listener via AbortSignal and clears rendered tab DOM.
    const retainedBetaTab = tabsContainer.querySelectorAll(".tile-drawer-tab")[1];
    const changesBeforeDispose = tabStateChanges.length;
    tabShell.dispose();
    assert.equal(
        tabsContainer.listenerCount(),
        0,
        "dispose must detach delegated drawer tab click listener via AbortSignal"
    );
    assert.equal(
        tabsContainer.children.length,
        0,
        "disposeDrawerSide must clear rendered tab buttons"
    );

    // Clicking a retained tab button reference or dispatching on tabs after dispose must be a no-op.
    retainedBetaTab.click();
    tabsContainer.dispatchEvent({ target: retainedBetaTab, type: "click" });
    assert.equal(
        tabStateChanges.length,
        changesBeforeDispose,
        "tab clicks after window dispose must never fire onDrawerStateChange"
    );
});

test("Pass 5 regression: drawer tab bar preserves button nodes on active switch and registerDrawerView disposer uses object identity", () => {
    const documentObject = createMockDocument();
    const record = {
        badge: null,
        dirty: false,
        drawerState: createDefaultDrawerState({ leftOpen: true }),
        icon: "documents",
        pluginId: "mock-notes",
        subtitle: "",
        title: "Pass 5 drawers",
        typeId: "mock-notes:doc",
        windowId: "win-p5-drawers",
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

    let cleanupACalls = 0;
    let cleanupBCalls = 0;
    const unregisterA = shell.windowShellApi.registerDrawerView("left", {
        default: true,
        id: "outline",
        mount(container) {
            container.textContent = "Outline A";
            return () => {
                cleanupACalls += 1;
            };
        },
        order: 1,
        title: "Outline",
    });
    const unregisterFiles = shell.windowShellApi.registerDrawerView("left", {
        id: "files",
        mount(container) {
            container.textContent = "Files";
        },
        order: 2,
        title: "Files",
    });

    // 1. Switching active tab updates aria-selected in place without destroying <button> nodes.
    const tabsBefore = shell.root.querySelectorAll(".tile-drawer-left .tile-drawer-tab");
    assert.equal(tabsBefore.length, 2);
    const outlineBtnBefore = tabsBefore[0];
    const filesBtnBefore = tabsBefore[1];
    filesBtnBefore.click();
    const tabsAfter = shell.root.querySelectorAll(".tile-drawer-left .tile-drawer-tab");
    assert.equal(tabsAfter[0], outlineBtnBefore, "tab switch must preserve first tab button DOM node");
    assert.equal(tabsAfter[1], filesBtnBefore, "tab switch must preserve second tab button DOM node");
    assert.equal(outlineBtnBefore.getAttribute("aria-selected"), "false");
    assert.equal(filesBtnBefore.getAttribute("aria-selected"), "true");

    // 2. Calling stale unregisterA() a second time must never remove replacement view B with the same viewId.
    unregisterA();
    assert.equal(cleanupACalls, 1);
    const unregisterB = shell.windowShellApi.registerDrawerView("left", {
        default: true,
        id: "outline",
        mount(container) {
            container.textContent = "Outline B";
            return () => {
                cleanupBCalls += 1;
            };
        },
        order: 1,
        title: "Outline B",
    });
    shell.windowShellApi.activateDrawerView("left", "outline");
    assert.equal(
        shell.root.querySelector('.tile-drawer-left .tile-drawer-view-pane[data-drawer-view-id="outline"]')
            ?.textContent,
        "Outline B"
    );

    unregisterA();
    assert.equal(cleanupBCalls, 0, "redundant stale unregisterA() must never dispose replacement view B");
    assert.equal(
        shell.root.querySelector('.tile-drawer-left .tile-drawer-view-pane[data-drawer-view-id="outline"]')
            ?.textContent,
        "Outline B",
        "replacement view B pane must remain mounted after redundant unregisterA()"
    );

    unregisterB();
    assert.equal(cleanupBCalls, 1);
    unregisterFiles();
    shell.dispose();
});

test("drawer tab bar adapts between full and compact icon modes, supports roving keyboard navigation, and disposes ResizeObserver", () => {
    const documentObject = createMockDocument();
    let observeCalls = 0;
    let disconnectCalls = 0;
    /** @type {Array<() => void>} */
    const resizeCallbacks = [];
    documentObject.defaultView = {
        ResizeObserver: class MockResizeObserver {
            constructor(callback) {
                resizeCallbacks.push(callback);
            }
            observe() {
                observeCalls += 1;
            }
            disconnect() {
                disconnectCalls += 1;
            }
        },
    };
    const stateChanges = [];
    const record = {
        badge: null,
        dirty: false,
        drawerState: createDefaultDrawerState({ leftOpen: true, rightOpen: true }),
        icon: "documents",
        pluginId: "app-docs",
        subtitle: "",
        title: "Adaptive drawer tabs",
        typeId: "app-docs:documents",
        windowId: "win-adaptive-tabs",
        workspaceId: 1,
    };
    const shell = createWindowShell({
        callbacks: {
            onClose: () => {},
            onDrawerStateChange: (_windowId, patch) => stateChanges.push(patch),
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
    try {
        shell.applyGeometry({ height: 700, width: 1100, x: 0, y: 0 }, { headerMode: "pinned" });
        // Left drawer: 2 short tabs fit in full mode at default 228px width.
        shell.windowShellApi.registerDrawerView("left", {
            default: true,
            icon: "folder",
            id: "files",
            mount(container) {
                container.textContent = "Files";
            },
            order: 10,
            title: "Files",
        });
        shell.windowShellApi.registerDrawerView("left", {
            icon: "search",
            id: "search",
            mount(container) {
                container.textContent = "Search";
            },
            order: 20,
            title: "Search",
        });

        // Right drawer: 4 tabs overflow 236px default width -> compact icon mode; fit at 360px -> full mode.
        for (const spec of [
            { default: true, icon: "links-in", id: "backlinks", order: 10, title: "Backlinks" },
            { default: false, icon: "links-out", id: "outgoing-links", order: 20, title: "Outgoing" },
            { default: false, icon: "outline", id: "blocks-outline", order: 30, title: "Outline" },
            { default: false, icon: "clock", id: "history", order: 40, title: "History" },
        ]) {
            shell.windowShellApi.registerDrawerView("right", {
                ...spec,
                mount(container) {
                    container.textContent = spec.title;
                },
            });
        }

        const leftTabs = shell.root.querySelector(".tile-drawer-left .tile-drawer-tabs");
        const rightTabs = shell.root.querySelector(".tile-drawer-right .tile-drawer-tabs");
        assert.equal(leftTabs.listenerCount(), 1, "left drawer tabs must keep single delegated click listener");
        assert.equal(rightTabs.listenerCount(), 1, "right drawer tabs must keep single delegated click listener");
        assert.equal(leftTabs.dataset.tabMode, "full", "two short tabs must render with full labels at 228px");
        assert.equal(
            rightTabs.dataset.tabMode,
            "icon-only",
            "four tabs exceeding 236px default width must switch to icon-only mode without clipping"
        );

        // Each tab must expose icon first, span.tile-drawer-tab-label second, aria-label, title, and roving tabindex.
        const rightButtons = rightTabs.querySelectorAll(".tile-drawer-tab");
        assert.equal(rightButtons.length, 4);
        assert.equal(rightButtons[0].getAttribute("aria-label"), "Backlinks");
        assert.equal(rightButtons[0].title, "Backlinks");
        assert.equal(rightButtons[0].getAttribute("tabindex"), "0");
        assert.equal(rightButtons[1].getAttribute("tabindex"), "-1");
        assert.equal(rightButtons[0].children[1]?.className, "tile-drawer-tab-label");
        assert.equal(rightButtons[0].children[1]?.textContent, "Backlinks");

        // Widening the right drawer live to 360px transitions seamlessly back to full labels.
        shell.setDrawerWidthLive("right", 360);
        assert.equal(
            rightTabs.dataset.tabMode,
            "full",
            "four concise tabs must render with full labels once drawer widens to 360px"
        );
        shell.setDrawerWidthLive("right", 220);
        assert.equal(
            rightTabs.dataset.tabMode,
            "icon-only",
            "shrinking right drawer back below full-label width must restore icon-only mode"
        );

        // Roving keyboard navigation: ArrowRight, End, Home, ArrowLeft wrap across tabs without rebuilding DOM nodes.
        const initialButtons = [...rightTabs.querySelectorAll(".tile-drawer-tab")];
        rightButtons[0].focus();
        shell.root.dispatchEvent({ key: "ArrowRight", target: rightButtons[0], type: "keydown" });
        assert.equal(shell.getDrawerState().activeRightViewId, "outgoing-links");
        assert.equal(documentObject.activeElement, initialButtons[1]);
        assert.equal(initialButtons[0].getAttribute("tabindex"), "-1");
        assert.equal(initialButtons[1].getAttribute("tabindex"), "0");

        shell.root.dispatchEvent({ key: "End", target: initialButtons[1], type: "keydown" });
        assert.equal(shell.getDrawerState().activeRightViewId, "history");
        assert.equal(documentObject.activeElement, initialButtons[3]);

        shell.root.dispatchEvent({ key: "ArrowRight", target: initialButtons[3], type: "keydown" });
        assert.equal(shell.getDrawerState().activeRightViewId, "backlinks");
        assert.equal(documentObject.activeElement, initialButtons[0]);

        shell.root.dispatchEvent({ key: "ArrowLeft", target: initialButtons[0], type: "keydown" });
        assert.equal(shell.getDrawerState().activeRightViewId, "history");
        assert.equal(documentObject.activeElement, initialButtons[3]);

        shell.root.dispatchEvent({ key: "Home", target: initialButtons[3], type: "keydown" });
        assert.equal(shell.getDrawerState().activeRightViewId, "backlinks");
        assert.equal(documentObject.activeElement, initialButtons[0]);

        assert.deepEqual(
            [...rightTabs.querySelectorAll(".tile-drawer-tab")],
            initialButtons,
            "keyboard tab navigation must preserve tab button DOM nodes"
        );
        assert.ok(stateChanges.length >= 5, "keyboard tab navigation must notify onDrawerStateChange");
        assert.equal(
            observeCalls,
            2,
            "window drawers must lazily observe only drawer sides with more than one view"
        );
    } finally {
        shell.dispose();
    }
    assert.equal(disconnectCalls, 1, "window shell dispose must disconnect ResizeObserver");
});

test("workspace store tracks per-window-type last Shell drawer toggle open state across window lifecycle, undo/redo, presets, and persistence", () => {
    const store = createWorkspaceStore({
        windowTypes: [
            { default: true, icon: "documents", id: "plugin-a:docs", order: 10, pluginId: "plugin-a", title: "Docs", windowMode: "multi" },
            { icon: "folder", id: "plugin-b:notes", order: 20, pluginId: "plugin-b", title: "Notes", windowMode: "multi" },
        ],
    });

    const docsWin1 = store.spawnWindow("plugin-a:docs");
    assert.equal(docsWin1.drawerState.leftOpen, false);
    assert.equal(docsWin1.drawerState.rightOpen, false);
    assert.equal(docsWin1.drawerState.bottomOpen, false);

    // Programmatic/non-Shell drawer updates (no recordLastDrawerOpenState flag) must NOT change future spawns.
    assert.equal(
        store.updateWindowDrawerState(docsWin1.windowId, {
            activeLeftViewId: "search",
            leftOpen: true,
            leftWidthPx: 320,
        }),
        true
    );
    assert.deepEqual(store.getLastDrawerOpenState("plugin-a:docs"), {
        bottomOpen: false,
        leftOpen: false,
        rightOpen: false,
    });
    const docsAfterProgrammatic = store.spawnWindow("plugin-a:docs");
    assert.equal(
        docsAfterProgrammatic.drawerState.leftOpen,
        false,
        "programmatic setDrawerOpen must not alter future window drawer defaults"
    );

    // Shell drawer toggle on docsWin2 opens Left and records it strictly for plugin-a:docs.
    assert.equal(
        store.updateWindowDrawerState(
            docsAfterProgrammatic.windowId,
            { leftOpen: true, leftWidthPx: 310, activeLeftViewId: "search" },
            { recordLastDrawerOpenState: true }
        ),
        true
    );
    assert.deepEqual(store.getLastDrawerOpenState("plugin-a:docs"), {
        bottomOpen: false,
        leftOpen: true,
        rightOpen: false,
    });
    assert.deepEqual(
        store.getLastDrawerOpenState("plugin-b:notes"),
        { bottomOpen: false, leftOpen: false, rightOpen: false },
        "per-window-type scope must keep other window types isolated"
    );

    // Opening a new plugin-a:docs inherits leftOpen=true but keeps default width and active tab; plugin-b:notes stays closed.
    const docsWin3 = store.spawnWindow("plugin-a:docs");
    assert.equal(docsWin3.drawerState.leftOpen, true);
    assert.equal(docsWin3.drawerState.rightOpen, false);
    assert.equal(docsWin3.drawerState.bottomOpen, false);
    assert.equal(docsWin3.drawerState.leftWidthPx, 228, "drawer width must stay default");
    assert.equal(docsWin3.drawerState.activeLeftViewId, null, "active drawer tab must stay default");

    const notesWin1 = store.spawnWindow("plugin-b:notes");
    assert.equal(notesWin1.drawerState.leftOpen, false, "other window type must not inherit plugin-a state");

    // Per-side independence: Shell toggle opens Right on docsWin1 while closing Left on docsWin3.
    store.updateWindowDrawerState(docsWin1.windowId, { rightOpen: true }, { recordLastDrawerOpenState: true });
    store.updateWindowDrawerState(docsWin3.windowId, { leftOpen: false }, { recordLastDrawerOpenState: true });
    assert.deepEqual(store.getLastDrawerOpenState("plugin-a:docs"), {
        bottomOpen: false,
        leftOpen: false,
        rightOpen: true,
    });

    // Focusing docsWin1 (which still has leftOpen=true) and closing docsWin3 must NOT overwrite last activity state.
    store.focusWindow(docsWin1.windowId);
    store.closeWindow(docsWin3.windowId);
    const docsWin4 = store.spawnWindow("plugin-a:docs", { workspaceId: 2 });
    assert.equal(docsWin4.drawerState.leftOpen, false, "last Shell toggle on Left (closed) must win over focused window");
    assert.equal(docsWin4.drawerState.rightOpen, true, "last Shell toggle on Right (open) must persist independently");

    // Closing ALL windows of plugin-a:docs still preserves its last Shell toggle state.
    for (const record of [...store.getAllWindows()]) {
        if (record.typeId === "plugin-a:docs") {
            store.closeWindow(record.windowId);
        }
    }
    assert.equal(store.getWindowCountByType("plugin-a:docs"), 0);
    const docsWinAfterEmpty = store.spawnWindow("plugin-a:docs");
    assert.equal(docsWinAfterEmpty.drawerState.leftOpen, false);
    assert.equal(docsWinAfterEmpty.drawerState.rightOpen, true);

    // Explicit spawnOptions.drawerState overrides only specified fields without mutating tracked state.
    const docsWithExplicit = store.spawnWindow("plugin-a:docs", { drawerState: { leftOpen: true } });
    assert.equal(docsWithExplicit.drawerState.leftOpen, true);
    assert.equal(docsWithExplicit.drawerState.rightOpen, true);
    assert.equal(store.getLastDrawerOpenState("plugin-a:docs").leftOpen, false);

    // Undo / Redo layout transitions preserve latest Shell drawer activity state.
    store.updateWindowDrawerState(
        docsWinAfterEmpty.windowId,
        { bottomOpen: true },
        { recordLastDrawerOpenState: true }
    );
    store.closeWindow(docsWithExplicit.windowId);
    store.updateWindowDrawerState(
        docsWinAfterEmpty.windowId,
        { bottomOpen: false },
        { recordLastDrawerOpenState: true }
    );
    assert.equal(store.undoLastLayoutAction(), true);
    assert.equal(
        store.getLastDrawerOpenState("plugin-a:docs").bottomOpen,
        false,
        "Undo must preserve latest Shell drawer click"
    );
    assert.equal(store.redoLastLayoutAction(), true);
    assert.equal(
        store.getLastDrawerOpenState("plugin-a:docs").bottomOpen,
        false,
        "Redo must preserve latest Shell drawer click"
    );

    // Layout preset application preserves latest Shell drawer activity state.
    store.saveLayoutPreset("Saved", 1);
    store.updateWindowDrawerState(
        docsWinAfterEmpty.windowId,
        { rightOpen: false },
        { recordLastDrawerOpenState: true }
    );
    assert.equal(store.applyLayoutPreset("Saved", 2), true);
    assert.equal(
        store.getLastDrawerOpenState("plugin-a:docs").rightOpen,
        false,
        "applying a layout preset must not revert latest Shell drawer click"
    );

    // Serialization + hydration round-trip (including prototype pollution guard, legacy fallback, and resetToEmpty).
    store.updateWindowDrawerState(notesWin1.windowId, { leftOpen: true }, { recordLastDrawerOpenState: true });
    const serialized = store.serializeState();
    assert.deepEqual(serialized.lastDrawerOpenStateByType, {
        "plugin-a:docs": { bottomOpen: false, leftOpen: false, rightOpen: false },
        "plugin-b:notes": { bottomOpen: false, leftOpen: true, rightOpen: false },
    });

    const restoredStore = createWorkspaceStore({
        windowTypes: [
            { default: true, icon: "documents", id: "plugin-a:docs", order: 10, pluginId: "plugin-a", title: "Docs", windowMode: "multi" },
            { icon: "folder", id: "plugin-b:notes", order: 20, pluginId: "plugin-b", title: "Notes", windowMode: "multi" },
        ],
    });
    const pollutedPayload = JSON.parse(
        JSON.stringify({
            ...serialized,
            lastDrawerOpenStateByType: {
                ...serialized.lastDrawerOpenStateByType,
                constructor: { leftOpen: true },
                prototype: { leftOpen: true },
            },
        }).replace('"constructor"', '"__proto__":{"leftOpen":true},"constructor"')
    );
    assert.equal(restoredStore.hydrateState(pollutedPayload), true);
    assert.equal(Object.prototype.leftOpen, undefined, "hydration must never pollute Object.prototype");
    assert.equal(restoredStore.getLastDrawerOpenState("plugin-b:notes").leftOpen, true);
    assert.equal(restoredStore.spawnWindow("plugin-b:notes").drawerState.leftOpen, true);

    // Legacy version:2 snapshot omitting lastDrawerOpenStateByType starts with default closed flags.
    const legacySnapshot = { ...serialized };
    delete legacySnapshot.lastDrawerOpenStateByType;
    assert.equal(restoredStore.hydrateState(legacySnapshot), true);
    assert.deepEqual(restoredStore.getLastDrawerOpenState("plugin-b:notes"), {
        bottomOpen: false,
        leftOpen: false,
        rightOpen: false,
    });

    // resetToEmpty clears tracked per-type drawer states.
    restoredStore.updateWindowDrawerState(
        restoredStore.getWorkspaceWindows(1)[0].windowId,
        { leftOpen: true },
        { recordLastDrawerOpenState: true }
    );
    restoredStore.resetToEmpty();
    assert.deepEqual(restoredStore.getLastDrawerOpenState("plugin-a:docs"), {
        bottomOpen: false,
        leftOpen: false,
        rightOpen: false,
    });

    // Bounded LRU cap (MAX_TRACKED_DRAWER_TYPES = 128): refreshing an older type preserves it while evicting the oldest unrefreshed type.
    const capStore = createWorkspaceStore();
    for (let i = 0; i < 130; i += 1) {
        const typeId = `cap-plugin:view-${i}`;
        capStore.registerWindowType({
            icon: "plug",
            id: typeId,
            pluginId: "cap-plugin",
            title: `View ${i}`,
            windowMode: "multi",
        });
        const win = capStore.spawnWindow(typeId);
        capStore.updateWindowDrawerState(
            win.windowId,
            { leftOpen: true },
            { recordLastDrawerOpenState: true }
        );
        if (i === 127) {
            // Refresh view-0 so view-1 becomes the oldest entry before inserting view-128 and view-129.
            const refreshed = capStore.spawnWindow("cap-plugin:view-0");
            capStore.updateWindowDrawerState(
                refreshed.windowId,
                { rightOpen: true },
                { recordLastDrawerOpenState: true }
            );
            capStore.closeWindow(refreshed.windowId);
        }
        capStore.closeWindow(win.windowId);
    }
    const capSerialized = capStore.serializeState();
    assert.equal(
        Object.keys(capSerialized.lastDrawerOpenStateByType).length,
        128,
        "lastDrawerOpenStateByType must cap tracked window types at 128"
    );
    assert.equal(
        capStore.getLastDrawerOpenState("cap-plugin:view-0").leftOpen,
        true,
        "recently refreshed type must survive LRU eviction"
    );
    assert.equal(
        capStore.getLastDrawerOpenState("cap-plugin:view-1").leftOpen,
        false,
        "oldest unrefreshed type must be evicted at cap"
    );
});

test("WindowShell distinguishes Shell drawer toggles from plugin setDrawerOpen and never clears unavailable opposite drawer sides", () => {
    const documentObject = createMockDocument();
    /** @type {Array<{ options: Record<string, unknown> | undefined, patch: Record<string, unknown> }>} */
    const drawerChanges = [];
    const record = {
        badge: null,
        dirty: false,
        drawerState: createDefaultDrawerState({ leftOpen: false, rightOpen: true }),
        icon: "documents",
        pluginId: "plugin-a",
        title: "Docs",
        typeId: "plugin-a:docs",
        windowId: "win-shell-toggle-source",
        workspaceId: 1,
    };

    const shell = createWindowShell({
        callbacks: {
            onClose() {},
            onDrawerStateChange(_windowId, patch, changeOptions) {
                drawerChanges.push({ options: changeOptions, patch });
            },
            onFocus() {},
            onOpenActionMenu() {},
            onStartDrawerResize() {},
            onStartWindowDrag() {},
            onToggleMaximize() {},
            onUpdateMeta() {},
        },
        documentObject,
        record,
    });
    documentObject.body.appendChild(shell.root);

    try {
        // Register ONLY a Left drawer (zero Right views registered), with narrow 420px tile geometry.
        shell.mountPlugin(
            {
                mount({ windowShell }) {
                    windowShell.registerDrawerView("left", {
                        default: true,
                        icon: "folder",
                        id: "files",
                        mount(container) {
                            container.textContent = "Files";
                        },
                        order: 10,
                        title: "Files",
                    });
                },
            },
            1
        );
        shell.applyGeometry({ height: 500, width: 420, x: 0, y: 0 }, { headerMode: "pinned", isMaximized: false });

        // Plugin programmatic setDrawerOpen must NOT mark recordLastDrawerOpenState.
        shell.windowShellApi.setDrawerOpen("left", true);
        assert.equal(drawerChanges.length, 1);
        assert.deepEqual(drawerChanges[0].patch, { leftOpen: true });
        assert.equal(
            Boolean(drawerChanges[0].options?.recordLastDrawerOpenState),
            false,
            "programmatic setDrawerOpen must not set recordLastDrawerOpenState"
        );
        assert.equal(
            shell.getDrawerState().rightOpen,
            true,
            "unavailable right drawer flag must never be cleared during narrow overlay exclusion"
        );

        // Header button click IS a Shell toggle -> sets recordLastDrawerOpenState=true.
        shell.root.querySelector(".tile-window-left-toggle").dispatchEvent({ type: "click" });
        assert.equal(drawerChanges.length, 2);
        assert.deepEqual(drawerChanges[1].patch, { leftOpen: false });
        assert.equal(
            drawerChanges[1].options?.recordLastDrawerOpenState,
            true,
            "header toggle click must mark recordLastDrawerOpenState=true"
        );

        // Direct shell.toggleDrawer (used by Alt+[, action menu) -> sets recordLastDrawerOpenState=true and preserves unavailable rightOpen.
        shell.toggleDrawer("left");
        assert.equal(drawerChanges.length, 3);
        assert.deepEqual(drawerChanges[2].patch, { leftOpen: true });
        assert.equal(drawerChanges[2].options?.recordLastDrawerOpenState, true);
        assert.equal(shell.getDrawerState().rightOpen, true);

        // Overlay scrim close -> closes only available Left drawer with recordLastDrawerOpenState=true.
        shell.closeOverlayDrawers();
        assert.equal(drawerChanges.length, 4);
        assert.deepEqual(drawerChanges[3].patch, { leftOpen: false });
        assert.equal(drawerChanges[3].options?.recordLastDrawerOpenState, true);

        // External drawer mirror preserves shellToggle=false for setDrawerOpen and shellToggle=true for toggleDrawer.
        const mirrorCommands = [];
        shell.setExternalDrawerMirror({
            availability: { bottom: false, left: true, right: false },
            onCommand: (command) => mirrorCommands.push(command),
            state: { bottomOpen: false, leftOpen: false, rightOpen: false },
        });
        shell.windowShellApi.setDrawerOpen("left", true);
        shell.toggleDrawer("left");
        assert.deepEqual(mirrorCommands, [
            { open: true, shellToggle: false, side: "left", type: "set-open" },
            { shellToggle: true, side: "left", type: "toggle" },
        ]);
        shell.setExternalDrawerMirror(null);
    } finally {
        shell.dispose();
    }
});

test("ribbon drag helpers validate keys, preserve hidden/other-zone items on merge, prune disabled plugins, and resolve vertical/horizontal drop targets", () => {
    assert.equal(
        buildRibbonWindowOrderKey("app-docs", "app-docs:documents"),
        "window:app-docs:app-docs:documents"
    );
    assert.equal(buildRibbonActionOrderKey("mock-ext", "quick-run"), "action:mock-ext:quick-run");
    assert.equal(buildRibbonWindowOrderKey("core", "documents"), null);
    assert.equal(buildRibbonWindowOrderKey("Bad_Id", "panel"), null);
    assert.equal(buildRibbonActionOrderKey("app-docs", "line\nbreak"), null);
    assert.equal(extractRibbonOrderPluginId("window:app-graph:app-graph:graph"), "app-graph");
    assert.equal(extractRibbonOrderPluginId("action:mock-ext:run"), "mock-ext");
    assert.equal(extractRibbonOrderPluginId("other:app-docs:documents"), null);

    // Single NOM scalar string normalizes to a 1-element array; duplicates, invalid entries, and >64 items are filtered/capped.
    assert.deepEqual(normalizeRibbonOrderList("window:app-docs:app-docs:documents"), [
        "window:app-docs:app-docs:documents",
    ]);
    const oversizedInput = [
        "window:app-docs:app-docs:documents",
        "window:app-docs:app-docs:documents",
        "window:core:forbidden",
        ...Array.from({ length: 70 }, (_, index) => `action:mock-ext:item-${index}`),
    ];
    const normalizedOversized = normalizeRibbonOrderList(oversizedInput);
    assert.equal(normalizedOversized.length, 64);
    assert.equal(normalizedOversized[0], "window:app-docs:app-docs:documents");

    // Sort puts saved order first, then unordered items by default (order, id).
    const sorted = sortRibbonItemsWithOrder(
        [
            { id: "a", order: 10, orderKey: "window:plugin-a:a" },
            { id: "b", order: 20, orderKey: "window:plugin-b:b" },
            { id: "c", order: 30, orderKey: "window:plugin-c:c" },
        ],
        ["window:plugin-c:c"]
    );
    assert.deepEqual(
        sorted.map((item) => item.id),
        ["c", "a", "b"]
    );

    // Zone merge keeps unloaded external plugin entries and other-zone entries untouched.
    const merged = mergeRibbonZoneOrder(
        [
            "window:vault-ext:vault-ext:panel",
            "window:app-docs:app-docs:documents",
            "window:app-log:app-log:logs",
        ],
        ["window:app-docs:app-docs:documents", "window:app-graph:app-graph:graph"],
        ["window:app-graph:app-graph:graph", "window:app-docs:app-docs:documents"]
    );
    assert.deepEqual(merged, [
        "window:vault-ext:vault-ext:panel",
        "window:app-graph:app-graph:graph",
        "window:app-docs:app-docs:documents",
        "window:app-log:app-log:logs",
    ]);

    // Pruning removes all entries owned by disabled plugins without disturbing others.
    assert.deepEqual(
        pruneRibbonOrderForPlugins(
            [
                "window:app-graph:app-graph:graph",
                "action:app-graph:refresh",
                "window:app-docs:app-docs:documents",
            ],
            ["app-graph"]
        ),
        ["window:app-docs:app-docs:documents"]
    );

    // Drop target resolution detects no-op, before, and after edges accurately.
    const metrics = [
        { end: 40, key: "k0", mid: 20, start: 0 },
        { end: 80, key: "k1", mid: 60, start: 40 },
        { end: 120, key: "k2", mid: 100, start: 80 },
    ];
    assert.equal(resolveRibbonDropTarget(metrics, 0, 15).moved, false);
    assert.equal(resolveRibbonDropTarget(metrics, 0, 50).moved, false);
    assert.deepEqual(resolveRibbonDropTarget(metrics, 0, 75), {
        destinationIndex: 1,
        indicatorEdge: "before",
        indicatorIndex: 2,
        insertIndex: 2,
        moved: true,
    });
    assert.deepEqual(resolveRibbonDropTarget(metrics, 0, 115), {
        destinationIndex: 2,
        indicatorEdge: "after",
        indicatorIndex: 2,
        insertIndex: 3,
        moved: true,
    });
    assert.deepEqual(resolveRibbonDropTarget(metrics, 2, 10), {
        destinationIndex: 0,
        indicatorEdge: "before",
        indicatorIndex: 0,
        insertIndex: 0,
        moved: true,
    });
});

test("ribbon bar supports vertical and horizontal pointer drag-and-drop reorder, click threshold, click suppression, zone isolation, and clean cancel/dispose", () => {
    const documentObject = createMockDocument();
    const pendingFrames = [];
    const globalObject = createMockGlobalObject({
        cancelAnimationFrame(id) {
            const index = pendingFrames.findIndex((frame) => frame.id === id);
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

    const appShell = documentObject.createElement("div");
    appShell.id = "app-shell";
    appShell.dataset.ribbonPlacement = "left";
    const ribbonContainer = documentObject.createElement("aside");
    const actionsHost = documentObject.createElement("div");
    actionsHost.id = "tile-ribbon-actions";
    const bottomHost = documentObject.createElement("div");
    bottomHost.id = "tile-ribbon-bottom-plugins";
    const settingsBtn = documentObject.createElement("button");
    settingsBtn.id = "ribbon-settings-button";
    settingsBtn.className = "tile-ribbon-btn";
    ribbonContainer.append(actionsHost, bottomHost, settingsBtn);
    appShell.appendChild(ribbonContainer);
    documentObject.body.appendChild(appShell);

    const store = createWorkspaceStore({
        windowTypes: [
            {
                icon: "file-text",
                order: 10,
                placement: "top",
                pluginId: "app-docs",
                title: "Documents",
                typeId: "app-docs:documents",
                windowMode: "multi",
            },
            {
                icon: "image",
                order: 20,
                placement: "top",
                pluginId: "app-gallery",
                title: "Gallery",
                typeId: "app-gallery:gallery",
                windowMode: "single",
            },
            {
                icon: "share-2",
                order: 30,
                placement: "top",
                pluginId: "app-graph",
                title: "Graph",
                typeId: "app-graph:graph",
                windowMode: "multi",
            },
            {
                icon: "terminal",
                order: 10,
                placement: "bottom",
                pluginId: "app-log",
                title: "Logs",
                typeId: "app-log:logs",
                windowMode: "single",
            },
            {
                icon: "activity",
                order: 20,
                placement: "bottom",
                pluginId: "app-sync",
                title: "Sync",
                typeId: "app-sync:sync",
                windowMode: "single",
            },
        ],
    });

    const launched = [];
    const reorderedOrders = [];
    const ribbon = createRibbonBar({
        container: ribbonContainer,
        documentObject,
        globalObject,
        onLaunchPlugin: (typeId) => launched.push(typeId),
        onOpenFastSwitcher: () => {},
        onReorderItems: (nextOrder) => reorderedOrders.push(nextOrder),
        store,
    });

    try {
        ribbon.render({ ribbonActions: [], ribbonBottomActions: [], ribbonOrder: [] });

        // Static shell button has no ribbonOrderKey and cannot start a drag.
        assert.equal(settingsBtn.dataset.ribbonOrderKey, undefined);

        const getTopButtons = () => [...actionsHost.children];
        const setVerticalBounds = () => {
            getTopButtons().forEach((button, index) => {
                button.setBoundingRect({
                    bottom: index * 40 + 32,
                    height: 32,
                    left: 6,
                    right: 38,
                    top: index * 40,
                    width: 32,
                });
            });
        };
        setVerticalBounds();

        // 1. Sub-threshold pointer movement (< 6px) does not activate drag or suppress clicks.
        const docsBtn = getTopButtons()[0];
        docsBtn.dispatchEvent({ button: 0, clientX: 20, clientY: 16, pointerId: 1, type: "pointerdown" });
        globalObject.dispatchEvent({ clientX: 22, clientY: 18, pointerId: 1, type: "pointermove" });
        globalObject.dispatchEvent({ clientX: 22, clientY: 18, pointerId: 1, type: "pointerup" });
        assert.equal(reorderedOrders.length, 0);
        docsBtn.click();
        assert.deepEqual(launched, ["app-docs:documents"]);

        // 2. Vertical drag moves Graph (index 2) before Documents (index 0) and suppresses immediate click.
        const graphBtn = getTopButtons()[2];
        graphBtn.dispatchEvent({ button: 0, clientX: 20, clientY: 96, pointerId: 2, type: "pointerdown" });
        globalObject.dispatchEvent({ clientX: 20, clientY: 8, pointerId: 2, type: "pointermove" });
        assert.equal(documentObject.body.classList.contains("tile-is-dragging"), true);
        assert.equal(graphBtn.classList.contains("is-ribbon-dragging-source"), true);
        assert.equal(pendingFrames.length, 1);
        pendingFrames.shift().callback();
        assert.equal(docsBtn.classList.contains("is-ribbon-drop-before"), true);
        const ghost = documentObject.querySelector(".tile-drag-ghost");
        assert.ok(ghost && !ghost.hidden && ghost.style.transform.startsWith("translate3d("));

        globalObject.dispatchEvent({ clientX: 20, clientY: 8, pointerId: 2, type: "pointerup" });
        assert.equal(documentObject.body.classList.contains("tile-is-dragging"), false);
        assert.equal(graphBtn.classList.contains("is-ribbon-dragging-source"), false);
        assert.equal(docsBtn.classList.contains("is-ribbon-drop-before"), false);
        assert.equal(ghost.hidden, true);
        assert.deepEqual(reorderedOrders, [
            [
                "window:app-graph:app-graph:graph",
                "window:app-docs:app-docs:documents",
                "window:app-gallery:app-gallery:gallery",
            ],
        ]);
        assert.deepEqual(
            getTopButtons().map((button) => button.dataset.typeId),
            ["app-graph:graph", "app-docs:documents", "app-gallery:gallery"]
        );

        // Post-drag click within CLICK_SUPPRESSION_MS must be suppressed.
        const suppressedClick = graphBtn.click();
        assert.equal(suppressedClick.defaultPrevented, true);
        assert.deepEqual(launched, ["app-docs:documents"]);

        // 3. Bottom zone drags independently and preserves top zone order.
        const bottomButtons = [...bottomHost.children];
        bottomButtons.forEach((button, index) => {
            button.setBoundingRect({
                bottom: index * 40 + 32,
                height: 32,
                left: 6,
                right: 38,
                top: index * 40,
                width: 32,
            });
        });
        bottomButtons[1].dispatchEvent({ button: 0, clientX: 20, clientY: 56, pointerId: 3, type: "pointerdown" });
        globalObject.dispatchEvent({ clientX: 20, clientY: 5, pointerId: 3, type: "pointermove" });
        globalObject.dispatchEvent({ clientX: 20, clientY: 5, pointerId: 3, type: "pointerup" });
        assert.deepEqual(
            [...bottomHost.children].map((button) => button.dataset.typeId),
            ["app-sync:sync", "app-log:logs"]
        );
        assert.deepEqual(reorderedOrders[1], [
            "window:app-graph:app-graph:graph",
            "window:app-docs:app-docs:documents",
            "window:app-gallery:app-gallery:gallery",
            "window:app-sync:app-sync:sync",
            "window:app-log:app-log:logs",
        ]);

        // 4. Horizontal mobile bottom bar placement reorders along the X axis with scrollLeft compensation.
        appShell.dataset.ribbonPlacement = "bottom";
        actionsHost.scrollLeft = 0;
        const horizontalButtons = getTopButtons();
        horizontalButtons.forEach((button, index) => {
            button.setBoundingRect({
                bottom: 50,
                height: 44,
                left: index * 50,
                right: index * 50 + 44,
                top: 6,
                width: 44,
            });
        });
        // Drag index 0 (Graph) past index 2 (Gallery) while container scrolls +20px.
        horizontalButtons[0].dispatchEvent({ button: 0, clientX: 22, clientY: 24, pointerId: 4, type: "pointerdown" });
        globalObject.dispatchEvent({ clientX: 115, clientY: 24, pointerId: 4, type: "pointermove" });
        actionsHost.scrollLeft = 20;
        globalObject.dispatchEvent({ clientX: 115, clientY: 24, pointerId: 4, type: "pointerup" });
        assert.deepEqual(
            getTopButtons().map((button) => button.dataset.typeId),
            ["app-docs:documents", "app-gallery:gallery", "app-graph:graph"]
        );

        // 5. Escape cancels an active drag without reordering.
        const countBeforeEscape = reorderedOrders.length;
        const firstBtn = getTopButtons()[0];
        firstBtn.dispatchEvent({ button: 0, clientX: 22, clientY: 24, pointerId: 5, type: "pointerdown" });
        globalObject.dispatchEvent({ clientX: 90, clientY: 24, pointerId: 5, type: "pointermove" });
        assert.equal(documentObject.body.classList.contains("tile-is-dragging"), true);
        globalObject.dispatchEvent({ key: "Escape", preventDefault() {}, type: "keydown" });
        assert.equal(documentObject.body.classList.contains("tile-is-dragging"), false);
        assert.equal(reorderedOrders.length, countBeforeEscape);
    } finally {
        ribbon.dispose();
    }
    assert.equal(documentObject.querySelector(".tile-drag-ghost"), null, "dispose must remove ribbon drag ghost");
    assert.equal(documentObject.listenerCount(), 0, "dispose must remove click suppression listeners");
});

test("fast switcher displays normalized distinct subtitles, omits empty/null/title-identical subtitles, and stays XSS-inert", (t) => {
    const documentObject = createMockDocument();
    const store = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    const distinctWindow = store.spawnWindow("mock-notes:doc", {
        subtitle: "  docs/design/architecture.nom\n\t  ",
        title: "Architecture",
    });
    store.spawnWindow("mock-notes:doc", {
        subtitle: "",
        title: "Scratch",
    });
    store.spawnWindow("mock-notes:doc", {
        subtitle: "   \t\n  ",
        title: "Gallery",
    });
    store.spawnWindow("mock-notes:doc", {
        subtitle: "diagram.png",
        title: "diagram.png",
    });
    store.spawnWindow("mock-notes:doc", {
        subtitle: "  Overview\n",
        title: "Overview",
    });
    const xssPayload = '<img src=x onerror="window.__xss=1"><script>evil()</script>';
    store.spawnWindow("mock-notes:doc", {
        subtitle: xssPayload,
        title: "Untrusted",
    });
    store.focusWindow(distinctWindow.windowId);

    const switcher = createFastSwitcher({
        documentObject,
        onCloseWindow: () => {},
        onFocusWindow: () => {},
        onMoveWindowToNextWorkspace: () => {},
        onSpawnType: () => {},
        store,
    });
    t.after(() => switcher.dispose());

    switcher.open({ initialScope: "workspace" });
    const dialog = documentObject.querySelector(".tile-switcher-dialog");
    const rowsByTitle = new Map();
    for (const row of dialog.querySelectorAll(".tile-switcher-row")) {
        const titleText = row.querySelector(".tile-switcher-row-title-text")?.textContent ?? "";
        rowsByTitle.set(titleText, row);
    }

    const distinctRow = rowsByTitle.get("Architecture");
    assert.ok(distinctRow, "distinct subtitle window row must render title inside .tile-switcher-row-title-text");
    const distinctSubtitle = distinctRow.querySelector(".tile-switcher-row-subtitle");
    assert.ok(distinctSubtitle, "distinct non-empty subtitle must render .tile-switcher-row-subtitle");
    assert.equal(distinctSubtitle.textContent, "docs/design/architecture.nom");
    assert.equal(distinctSubtitle.title, "docs/design/architecture.nom");
    assert.equal(
        distinctRow.querySelector(".tile-switcher-pill-accent")?.textContent,
        "Focused",
        "focused pill must remain intact alongside subtitle"
    );
    assert.equal(
        distinctRow.querySelector(".tile-switcher-row-meta")?.textContent,
        "WS 1 | mock-notes",
        "workspace and plugin metadata must stay intact below subtitle"
    );
    const infoChildren = [...distinctRow.querySelector(".tile-switcher-row-info").children].map(
        (child) => child.className
    );
    assert.deepEqual(
        infoChildren,
        ["tile-switcher-row-title", "tile-switcher-row-subtitle", "tile-switcher-row-meta"],
        "subtitle line must sit cleanly between title and metadata"
    );

    for (const omittedTitle of ["Scratch", "Gallery", "diagram.png", "Overview"]) {
        const row = rowsByTitle.get(omittedTitle);
        assert.ok(row, `window row for ${omittedTitle} must render`);
        assert.equal(
            row.querySelector(".tile-switcher-row-subtitle"),
            null,
            `subtitle must be omitted for ${omittedTitle}`
        );
    }

    const xssRow = rowsByTitle.get("Untrusted");
    assert.ok(xssRow, "XSS test window row must render");
    const xssSubtitle = xssRow.querySelector(".tile-switcher-row-subtitle");
    assert.ok(xssSubtitle, "XSS payload subtitle must render via textContent");
    assert.equal(xssSubtitle.textContent, xssPayload);
    assert.equal(xssSubtitle.children.length, 0, "XSS subtitle must not inject DOM children");
    assert.equal(xssRow.querySelector("img"), null, "XSS subtitle must not create img nodes");
    assert.equal(xssRow.querySelector("script"), null, "XSS subtitle must not create script nodes");

    // Verify null and undefined record.subtitle values from custom store records are also omitted safely.
    const nullRecord = {
        badge: null,
        dirty: false,
        drawerState: createDefaultDrawerState(),
        icon: "documents",
        pluginId: "mock-notes",
        subtitle: null,
        title: "NullSub",
        typeId: "mock-notes:doc",
        windowId: "win-null",
        workspaceId: 1,
    };
    const undefinedRecord = {
        badge: null,
        dirty: false,
        drawerState: createDefaultDrawerState(),
        icon: "documents",
        pluginId: "mock-notes",
        title: "UndefinedSub",
        typeId: "mock-notes:doc",
        windowId: "win-undef",
        workspaceId: 1,
    };
    const syntheticStore = {
        getActiveWorkspace: () => ({ focusedWindowId: "win-null", id: 1, label: null, mruWindowIds: ["win-null", "win-undef"] }),
        getActiveWorkspaceId: () => 1,
        getAllWindows: () => [nullRecord, undefinedRecord],
        getWindow: (id) => (id === "win-null" ? nullRecord : id === "win-undef" ? undefinedRecord : null),
        getWindowTypes: () => [],
        getWorkspace: () => ({ id: 1, label: null }),
        getWorkspaceWindows: () => [nullRecord, undefinedRecord],
        subscribe: () => () => {},
    };
    const syntheticDocument = createMockDocument();
    const syntheticSwitcher = createFastSwitcher({
        documentObject: syntheticDocument,
        onCloseWindow: () => {},
        onFocusWindow: () => {},
        onMoveWindowToNextWorkspace: () => {},
        onSpawnType: () => {},
        store: syntheticStore,
    });
    t.after(() => syntheticSwitcher.dispose());
    syntheticSwitcher.open({ initialScope: "workspace" });
    const syntheticRows = syntheticDocument.querySelectorAll(".tile-switcher-row");
    assert.equal(syntheticRows.length, 2);
    for (const row of syntheticRows) {
        assert.equal(
            row.querySelector(".tile-switcher-row-subtitle"),
            null,
            "null or undefined subtitle must be omitted cleanly"
        );
    }

    // Verify overlays.css enforces single-line ellipsis and non-shrinking pills/actions with Tier 2 tokens.
    const overlaysCss = fs.readFileSync(
        path.join(REPOSITORY_ROOT, "frontend", "styles", "overlays.css"),
        "utf8"
    );
    assert.match(
        overlaysCss,
        /\.tile-switcher-row-title-text\s*\{[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/s,
        "overlays.css must ellipsize long titles without displacing pills"
    );
    assert.match(
        overlaysCss,
        /\.tile-switcher-row-subtitle\s*\{[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;[^}]*color:\s*var\(--text-muted\);/s,
        "overlays.css must style .tile-switcher-row-subtitle with single-line ellipsis and Tier 2 --text-muted token"
    );
    assert.match(
        overlaysCss,
        /\.tile-switcher-row-actions\s*\{[^}]*flex-shrink:\s*0;/s,
        "overlays.css must keep row action buttons from shrinking on narrow viewports"
    );
    assert.match(
        overlaysCss,
        /\.tile-switcher-pill\s*\{[^}]*flex-shrink:\s*0;[^}]*white-space:\s*nowrap;/s,
        "overlays.css must keep switcher pills intact without wrapping or shrinking"
    );
});

test("fast switcher filters open windows by record.subtitle in workspace and all scopes without changing launch or commands scopes", (t) => {
    const documentObject = createMockDocument();
    const store = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    const alphaWindow = store.spawnWindow("mock-notes:doc", {
        subtitle: "projects/alpha/index.nom",
        title: "Index",
    });
    store.spawnWindow("mock-notes:doc", {
        subtitle: "archive/legacy/index.nom",
        title: "Index",
    });
    store.spawnWindow("mock-board:kanban", {
        subtitle: "/mnt/shared/q4-roadmap",
        title: "Tracker",
        workspaceId: 2,
    });
    store.focusWindow(alphaWindow.windowId);

    const switcher = createFastSwitcher({
        documentObject,
        getCommands: () => [{ id: "shell:open-settings", title: "Open settings" }],
        onCloseWindow: () => {},
        onExecuteCommand: () => {},
        onFocusWindow: () => {},
        onMoveWindowToNextWorkspace: () => {},
        onSpawnType: () => {},
        store,
    });
    t.after(() => switcher.dispose());

    switcher.open({ initialScope: "workspace" });
    const dialog = documentObject.querySelector(".tile-switcher-dialog");
    const input = dialog.querySelector(".tile-switcher-input");
    const scopeButtons = dialog.querySelectorAll(".tile-switcher-scope-btn");

    // Workspace scope: case-insensitive match against record.subtitle disambiguates same-title windows.
    input.value = "LEGACY";
    input.dispatchEvent({ type: "input" });
    const workspaceMatches = dialog.querySelectorAll(".tile-switcher-row");
    assert.equal(workspaceMatches.length, 1, "workspace scope must match only the window whose subtitle contains query");
    assert.equal(
        workspaceMatches[0].querySelector(".tile-switcher-row-subtitle")?.textContent,
        "archive/legacy/index.nom"
    );

    // Workspace scope does not include WS 2 windows even when subtitle matches.
    input.value = "q4-roadmap";
    input.dispatchEvent({ type: "input" });
    assert.equal(
        dialog.querySelectorAll(".tile-switcher-row").length,
        0,
        "workspace scope must not leak other-workspace subtitle matches"
    );

    // All workspaces scope: case-insensitive subtitle match finds WS 2 window.
    scopeButtons[1].click();
    input.value = "Q4-ROADMAP";
    input.dispatchEvent({ type: "input" });
    const allMatches = dialog.querySelectorAll(".tile-switcher-row");
    assert.equal(allMatches.length, 1, "all scope must match window subtitle across workspaces");
    assert.equal(allMatches[0].querySelector(".tile-switcher-row-subtitle")?.textContent, "/mnt/shared/q4-roadmap");
    assert.equal(allMatches[0].querySelector(".tile-switcher-row-meta")?.textContent, "WS 2 | mock-board");

    // Launch scope: must ignore open window subtitles and continue matching launchable window types.
    scopeButtons[2].click();
    input.value = "archive/legacy";
    input.dispatchEvent({ type: "input" });
    assert.equal(dialog.querySelectorAll(".tile-switcher-row").length, 0, "launch scope must not match window subtitles");
    input.value = "Task board";
    input.dispatchEvent({ type: "input" });
    assert.equal(dialog.querySelectorAll(".tile-switcher-row").length, 1, "launch scope must still match window types");

    // Commands scope and '>' prefix: must ignore open window subtitles and continue matching commands.
    scopeButtons[3].click();
    input.value = "archive/legacy";
    input.dispatchEvent({ type: "input" });
    assert.equal(dialog.querySelectorAll(".tile-switcher-row").length, 0, "commands scope must not match window subtitles");
    input.value = "> settings";
    input.dispatchEvent({ type: "input" });
    assert.equal(
        dialog.querySelector(".tile-switcher-row")?.dataset.commandId,
        "shell:open-settings",
        "commands prefix mode must still match commands"
    );
});

test("fast switcher re-renders subtitle and active filter results live on updateWindowMeta and windowShell.setSubtitle", (t) => {
    const documentObject = createMockDocument();
    const store = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    const targetWindow = store.spawnWindow("mock-notes:doc", {
        subtitle: "",
        title: "README",
    });
    const windowShell = createWindowShell({
        callbacks: {
            onClose: () => {},
            onDrawerStateChange: () => {},
            onFocus: () => {},
            onOpenActionMenu: () => {},
            onStartDrawerResize: () => {},
            onStartWindowDrag: () => {},
            onToggleMaximize: () => {},
            onUpdateMeta: (windowId, patch) => store.updateWindowMeta(windowId, patch),
        },
        documentObject,
        record: targetWindow,
    });
    t.after(() => windowShell.dispose());

    const switcher = createFastSwitcher({
        documentObject,
        onCloseWindow: () => {},
        onFocusWindow: () => {},
        onMoveWindowToNextWorkspace: () => {},
        onSpawnType: () => {},
        store,
    });
    t.after(() => switcher.dispose());

    switcher.open({ initialScope: "workspace" });
    const dialog = documentObject.querySelector(".tile-switcher-dialog");
    const input = dialog.querySelector(".tile-switcher-input");

    assert.equal(
        dialog.querySelector(".tile-switcher-row-subtitle"),
        null,
        "subtitle must initially be absent"
    );

    // Updating subtitle through windowShell.setSubtitle emits window-meta and updates open switcher live.
    windowShell.windowShellApi.setSubtitle("guides/intro/readme.nom");
    assert.equal(
        dialog.querySelector(".tile-switcher-row-subtitle")?.textContent,
        "guides/intro/readme.nom",
        "windowShell.setSubtitle must update open switcher live"
    );

    // Active subtitle filter updates live when subtitle changes via updateWindowMeta.
    input.value = "guides/intro";
    input.dispatchEvent({ type: "input" });
    assert.equal(dialog.querySelectorAll(".tile-switcher-row").length, 1);

    store.updateWindowMeta(targetWindow.windowId, { subtitle: "specs/final/readme.nom" });
    assert.equal(
        dialog.querySelectorAll(".tile-switcher-row").length,
        0,
        "stale subtitle filter must drop window live after subtitle changes"
    );

    input.value = "specs/final";
    input.dispatchEvent({ type: "input" });
    assert.equal(dialog.querySelectorAll(".tile-switcher-row").length, 1);
    assert.equal(
        dialog.querySelector(".tile-switcher-row-subtitle")?.textContent,
        "specs/final/readme.nom"
    );

    // Setting subtitle equal to title or clearing it removes the subtitle line live.
    input.value = "";
    input.dispatchEvent({ type: "input" });
    store.updateWindowMeta(targetWindow.windowId, { subtitle: "README" });
    assert.equal(
        dialog.querySelector(".tile-switcher-row-subtitle"),
        null,
        "title-identical subtitle update must hide subtitle line live"
    );

    store.updateWindowMeta(targetWindow.windowId, { subtitle: "docs/readme.nom" });
    assert.equal(dialog.querySelector(".tile-switcher-row-subtitle")?.textContent, "docs/readme.nom");

    windowShell.windowShellApi.setSubtitle(null);
    assert.equal(
        dialog.querySelector(".tile-switcher-row-subtitle"),
        null,
        "clearing subtitle via windowShell.setSubtitle(null) must remove subtitle line live"
    );
});

test("tiling stage desktop hover-to-focus focuses hovered tiles only in tiled mode with real mouse movement and strict guards", async (t) => {
    const documentObject = createMockDocument();
    let osWindowFocused = true;
    documentObject.hasFocus = () => osWindowFocused;
    const globalObject = createMockGlobalObject({ document: documentObject });
    const waitHoverDwell = async () => {
        await new Promise((resolve) => setTimeout(resolve, 45));
    };
    const stageContainer = documentObject.createElement("div");
    const outerButton = documentObject.createElement("button");
    const outerInput = documentObject.createElement("input");
    documentObject.body.append(outerButton, outerInput, stageContainer);

    const store = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    const win1 = store.spawnWindow("mock-notes:doc");
    const win2 = store.spawnWindow("mock-notes:doc");
    const iframeWin = store.spawnWindow("mock-board:kanban");

    /** @type {Array<string>} */
    const focusCalls = [];
    let hoverBlocked = false;
    let hoverBlockedChecks = 0;
    const stage = createTilingStage({
        container: stageContainer,
        documentObject,
        globalObject,
        isHoverFocusBlocked: () => {
            hoverBlockedChecks += 1;
            return hoverBlocked;
        },
        onFocusWindow: (windowId) => {
            focusCalls.push(windowId);
            store.focusWindow(windowId, { switchWorkspace: false });
        },
        onKeyboardResizeSplit: () => {},
        onResetSplitRatio: () => {},
        onSpawnType: () => {},
        onStartDrawerResize: () => {},
        onStartGutterResize: () => {},
        onStartWindowDrag: () => {},
        onWindowAction: () => {},
        store,
    });
    t.after(() => stage.dispose());

    const tiledPolicy = {
        effectiveMode: "tiled",
        gapPx: 6,
        gutterHitPx: 10,
        headerMode: "pinned",
        hoverFocusEnabled: true,
        outerGapPx: 6,
    };
    const stageRect = { height: 700, width: 1200, x: 0, y: 0 };
    stage.reconcile(stageRect, tiledPolicy);

    const shell1 = stage.getWindowShell(win1.windowId);
    const shell2 = stage.getWindowShell(win2.windowId);
    const shellIframe = stage.getWindowShell(iframeWin.windowId);
    assert.ok(shell1 && shell2 && shellIframe);
    const iframeElement = documentObject.createElement("iframe");
    shellIframe.root.querySelector(".tile-window-surface").appendChild(iframeElement);
    stage.registerWindowIframe(iframeWin.windowId, iframeElement);

    // Track focus({ preventScroll: true }) options on focusTile().
    /** @type {Array<unknown>} */
    const shell1FocusOptions = [];
    const origShell1Focus = shell1.root.focus.bind(shell1.root);
    shell1.root.focus = (focusOpts) => {
        shell1FocusOptions.push(focusOpts);
        origShell1Focus();
    };

    const moveMouseInTile = (target, x, y, dx = 8, dy = 2) => {
        target.dispatchEvent({
            bubbles: true,
            buttons: 0,
            clientX: x,
            clientY: y,
            pointerType: "mouse",
            type: "pointermove",
        });
        target.dispatchEvent({
            bubbles: true,
            buttons: 0,
            clientX: x + dx,
            clientY: y + dy,
            pointerType: "mouse",
            type: "pointermove",
        });
    };

    // Moving mouse over win1 (>= 4px across >= 2 moves) schedules dwell focus and focuses win1 after dwell (~28ms).
    moveMouseInTile(shell1.root, 120, 220);
    assert.deepEqual(focusCalls, [], "hover focus must coalesce behind dwell timer instead of flipping synchronously");
    await waitHoverDwell();
    assert.deepEqual(focusCalls, [win1.windowId]);
    assert.equal(store.getActiveWorkspace().focusedWindowId, win1.windowId);
    stage.reconcile(stageRect, tiledPolicy);

    // Touch and pen events must never trigger hover focus.
    shell2.root.dispatchEvent({
        bubbles: true,
        buttons: 0,
        clientX: 640,
        clientY: 220,
        pointerType: "touch",
        type: "pointermove",
    });
    shell2.root.dispatchEvent({
        bubbles: true,
        buttons: 0,
        clientX: 652,
        clientY: 220,
        pointerType: "touch",
        type: "pointermove",
    });
    shell2.root.dispatchEvent({
        bubbles: true,
        buttons: 0,
        clientX: 645,
        clientY: 220,
        pointerType: "pen",
        type: "pointermove",
    });
    shell2.root.dispatchEvent({
        bubbles: true,
        buttons: 0,
        clientX: 655,
        clientY: 220,
        pointerType: "pen",
        type: "pointermove",
    });
    await waitHoverDwell();
    assert.equal(store.getActiveWorkspace().focusedWindowId, win1.windowId);

    // Held mouse buttons (e.g. text selection or drag) must not switch focus.
    shell2.root.dispatchEvent({
        bubbles: true,
        buttons: 1,
        clientX: 650,
        clientY: 220,
        pointerType: "mouse",
        type: "pointermove",
    });
    shell2.root.dispatchEvent({
        bubbles: true,
        buttons: 1,
        clientX: 660,
        clientY: 220,
        pointerType: "mouse",
        type: "pointermove",
    });
    await waitHoverDwell();
    assert.equal(store.getActiveWorkspace().focusedWindowId, win1.windowId);

    // Real mouse move with buttons=0 onto win2 focuses win2 after dwell.
    moveMouseInTile(shell2.root, 660, 220);
    await waitHoverDwell();
    assert.equal(store.getActiveWorkspace().focusedWindowId, win2.windowId);
    stage.reconcile(stageRect, tiledPolicy);

    // Stationary or sub-4px pointer events must not steal focus.
    store.focusWindow(win1.windowId, { switchWorkspace: false });
    stage.reconcile(stageRect, tiledPolicy);
    shell2.root.dispatchEvent({
        bubbles: true,
        buttons: 0,
        clientX: 660,
        clientY: 220,
        pointerType: "mouse",
        type: "pointerover",
    });
    shell2.root.dispatchEvent({
        bubbles: true,
        buttons: 0,
        clientX: 660,
        clientY: 220,
        pointerType: "mouse",
        type: "pointermove",
    });
    shell2.root.dispatchEvent({
        bubbles: true,
        buttons: 0,
        clientX: 662,
        clientY: 221,
        pointerType: "mouse",
        type: "pointermove",
    });
    await waitHoverDwell();
    assert.equal(
        store.getActiveWorkspace().focusedWindowId,
        win1.windowId,
        "stationary or sub-deadband pointer events must not steal focus"
    );

    // Redundant capture pointerover must not flip focus; continuous pointermove over iframe tile focuses after dwell.
    iframeElement.dispatchEvent({
        bubbles: true,
        buttons: 0,
        clientX: 980,
        clientY: 420,
        pointerType: "mouse",
        type: "pointerover",
    });
    await waitHoverDwell();
    assert.equal(
        store.getActiveWorkspace().focusedWindowId,
        win1.windowId,
        "capture pointerover must not trigger redundant hover focus flips"
    );
    moveMouseInTile(iframeElement, 980, 420);
    await waitHoverDwell();
    assert.equal(
        store.getActiveWorkspace().focusedWindowId,
        iframeWin.windowId,
        "pointermove on an iframe tile after movement and dwell must focus that tile"
    );
    stage.reconcile(stageRect, tiledPolicy);

    // Blocked overlay/modal/drag state, unfocused OS window, and body drag classes must suppress hover focus.
    hoverBlocked = true;
    moveMouseInTile(shell1.root, 140, 260);
    await waitHoverDwell();
    assert.equal(store.getActiveWorkspace().focusedWindowId, iframeWin.windowId);
    hoverBlocked = false;

    // Stationary synthetic pointerover right after overlay closes must NOT steal focus.
    shell1.root.dispatchEvent({
        bubbles: true,
        buttons: 0,
        clientX: 140,
        clientY: 260,
        pointerType: "mouse",
        type: "pointerover",
    });
    await waitHoverDwell();
    assert.equal(
        store.getActiveWorkspace().focusedWindowId,
        iframeWin.windowId,
        "synthetic pointerover after overlay dismissal at same coords must be ignored"
    );

    // Open tile action menu must suppress hover focus.
    shellIframe.root.querySelector(".tile-window-menu-btn").click();
    moveMouseInTile(shell1.root, 145, 260);
    await waitHoverDwell();
    assert.equal(store.getActiveWorkspace().focusedWindowId, iframeWin.windowId);
    stage.closeActionMenu();

    // Unfocused OS window must suppress hover focus.
    osWindowFocused = false;
    moveMouseInTile(shell1.root, 150, 260);
    await waitHoverDwell();
    assert.equal(store.getActiveWorkspace().focusedWindowId, iframeWin.windowId);
    osWindowFocused = true;

    // Body drag class suppresses hover focus.
    documentObject.body.classList.add("tile-is-dragging");
    moveMouseInTile(shell1.root, 155, 260);
    await waitHoverDwell();
    assert.equal(store.getActiveWorkspace().focusedWindowId, iframeWin.windowId);
    documentObject.body.classList.remove("tile-is-dragging");

    // Maximum Mode disables hover focus and keeps tracking coordinates so exiting Max Mode does not jump focus.
    const maxPolicy = {
        effectiveMode: "maximized-user",
        gapPx: 0,
        gutterHitPx: 10,
        headerMode: "pinned",
        hoverFocusEnabled: false,
        outerGapPx: 0,
    };
    store.focusWindow(win1.windowId, { switchWorkspace: false });
    stage.reconcile(stageRect, maxPolicy);
    outerButton.focus();
    shell1.root.dispatchEvent({
        bubbles: true,
        buttons: 0,
        clientX: 700,
        clientY: 300,
        pointerType: "mouse",
        type: "pointermove",
    });
    await waitHoverDwell();
    assert.equal(
        documentObject.activeElement === outerButton,
        true,
        "Maximum Mode must not steal DOM focus from outer chrome on hover"
    );

    // Exit Maximum Mode back to tiled; synthetic pointerover at (700, 300) over win2 must NOT switch focus.
    stage.reconcile(stageRect, tiledPolicy);
    shell2.root.dispatchEvent({
        bubbles: true,
        buttons: 0,
        clientX: 700,
        clientY: 300,
        pointerType: "mouse",
        type: "pointerover",
    });
    await waitHoverDwell();
    assert.equal(
        store.getActiveWorkspace().focusedWindowId,
        win1.windowId,
        "exiting Maximum Mode with stationary cursor over sibling tile must not steal focus"
    );

    // Moving mouse onto already-focused win1 while outer non-editable chrome button holds focus reclaims focus with preventScroll.
    shell1FocusOptions.length = 0;
    outerButton.focus();
    moveMouseInTile(shell1.root, 160, 260);
    await waitHoverDwell();
    assert.equal(documentObject.activeElement === shell1.root, true);
    assert.deepEqual(shell1FocusOptions, [{ preventScroll: true }]);

    // Hot-path fast exit: moving inside already-focused win1 skips isHoverFocusBlocked and getBoundingClientRect entirely.
    let rectReadsDuringFocusedMove = 0;
    const origStageRect = stageContainer.getBoundingClientRect;
    stageContainer.getBoundingClientRect = () => {
        rectReadsDuringFocusedMove += 1;
        return { bottom: 700, height: 700, left: 0, right: 1200, top: 0, width: 1200 };
    };
    const checksBeforeInWindowMove = hoverBlockedChecks;
    shell1.root.dispatchEvent({
        bubbles: true,
        buttons: 0,
        clientX: 175,
        clientY: 265,
        pointerType: "mouse",
        type: "pointermove",
    });
    await waitHoverDwell();
    stageContainer.getBoundingClientRect = origStageRect;
    assert.equal(
        hoverBlockedChecks,
        checksBeforeInWindowMove,
        "moving pointer inside already-focused tile with DOM focus inside must skip suppression checks"
    );
    assert.equal(
        rectReadsDuringFocusedMove,
        0,
        "moving pointer inside already-focused tile with DOM focus inside must skip getBoundingClientRect layout reads"
    );

    // Outer editable input keeps focus when moving inside the already-focused tile.
    outerInput.focus();
    moveMouseInTile(shell1.root, 185, 260);
    await waitHoverDwell();
    assert.equal(documentObject.activeElement === outerInput, true);

    // Omitting hoverFocusEnabled from policy defaults safely to off.
    stage.reconcile(stageRect, {
        effectiveMode: "tiled",
        gapPx: 6,
        gutterHitPx: 10,
        headerMode: "pinned",
        outerGapPx: 6,
    });
    store.focusWindow(win1.windowId, { switchWorkspace: false });
    moveMouseInTile(shell2.root, 710, 305);
    await waitHoverDwell();
    assert.equal(
        store.getActiveWorkspace().focusedWindowId,
        win1.windowId,
        "omitting hoverFocusEnabled from policy must default hover-to-focus to off"
    );

    // Disposal detaches document hover listeners cleanly.
    const callsBeforeDispose = focusCalls.length;
    stage.dispose();
    shell2.root.dispatchEvent({
        bubbles: true,
        buttons: 0,
        clientX: 720,
        clientY: 310,
        pointerType: "mouse",
        type: "pointermove",
    });
    await waitHoverDwell();
    assert.equal(focusCalls.length, callsBeforeDispose);
});

test("tile drag controller exposes isDragging state across window drag lifecycle", (t) => {
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject({ document: documentObject });
    const stageElement = documentObject.createElement("div");
    stageElement.getBoundingClientRect = () => ({
        bottom: 600,
        height: 600,
        left: 0,
        right: 1000,
        top: 0,
        width: 1000,
    });
    const store = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    const win1 = store.spawnWindow("mock-notes:doc");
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
        record: win1,
    });
    t.after(() => shell.dispose());

    const drag = createTileDragController({
        documentObject,
        getActiveLayout: () => ({ gutters: [], leafRects: new Map(), splitRects: new Map() }),
        getSplitNodeById: () => null,
        getStageElement: () => stageElement,
        getWindowShell: () => shell,
        globalObject,
        onCommitDrawerWidth: () => {},
        onCommitSplitRatio: () => {},
        onDropWindow: () => {},
        onLiveSplitRatio: () => {},
        onUpdateDropPreview: () => {},
        store,
    });
    t.after(() => drag.dispose());

    assert.equal(drag.isDragging(), false);
    drag.startWindowDrag({ clientX: 100, clientY: 50, pointerId: 1 }, win1.windowId);
    assert.equal(drag.isDragging(), true);
    drag.cancel();
    assert.equal(drag.isDragging(), false);
});

test("ribbon top-left switcher button passes anchor element, stays non-draggable, and reflects open state", (t) => {
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject({ document: documentObject });
    const ribbonContainer = documentObject.createElement("nav");
    ribbonContainer.id = "tile-ribbon";
    const topZone = documentObject.createElement("div");
    topZone.id = "tile-ribbon-top";
    topZone.className = "tile-ribbon-top";
    const switcherBtn = documentObject.createElement("button");
    switcherBtn.id = "tile-ribbon-switcher-btn";
    switcherBtn.className = "tile-ribbon-btn tile-ribbon-switcher-btn";
    topZone.appendChild(switcherBtn);
    const actionsHost = documentObject.createElement("div");
    actionsHost.id = "tile-ribbon-actions";
    const bottomHost = documentObject.createElement("div");
    bottomHost.id = "tile-ribbon-bottom-plugins";
    ribbonContainer.append(topZone, actionsHost, bottomHost);
    documentObject.body.appendChild(ribbonContainer);

    const store = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    const anchorCalls = [];
    const reorderCalls = [];
    const ribbon = createRibbonBar({
        container: ribbonContainer,
        documentObject,
        globalObject,
        onLaunchPlugin: () => {},
        onOpenFastSwitcher: (anchor) => anchorCalls.push(anchor),
        onReorderItems: (order) => reorderCalls.push(order),
        store,
    });
    t.after(() => ribbon.dispose());

    ribbon.render({ ribbonActions: [], ribbonBottomActions: [] });
    assert.equal(
        switcherBtn.dataset.ribbonOrderKey === undefined,
        true,
        "pinned ribbon switcher button must never carry data-ribbon-order-key"
    );
    assert.equal(
        switcherBtn.childNodes.length,
        1,
        "ribbon switcher button must mount its icon"
    );

    // Dragging the pinned switcher button must not trigger ribbon reordering.
    switcherBtn.dispatchEvent({
        bubbles: true,
        button: 0,
        clientX: 20,
        clientY: 50,
        isPrimary: true,
        pointerId: 1,
        type: "pointerdown",
    });
    globalObject.dispatchEvent({
        clientX: 20,
        clientY: 160,
        pointerId: 1,
        type: "pointermove",
    });
    globalObject.dispatchEvent({
        clientX: 20,
        clientY: 160,
        pointerId: 1,
        type: "pointerup",
    });
    assert.equal(reorderCalls.length, 0, "dragging ribbon switcher button must never reorder items");

    // Clicking passes the trigger button as anchor and setSwitcherOpen updates aria-expanded.
    switcherBtn.click();
    assert.equal(anchorCalls.length, 1);
    assert.equal(
        anchorCalls[0] === switcherBtn,
        true,
        "clicking #tile-ribbon-switcher-btn must pass itself as the Fast Switcher anchor"
    );
    ribbon.setSwitcherOpen(true);
    assert.equal(switcherBtn.getAttribute("aria-expanded"), "true");
    ribbon.setSwitcherOpen(false);
    assert.equal(switcherBtn.getAttribute("aria-expanded"), "false");
});

test("fast switcher opens anchored beside ribbon trigger on click and centered on keyboard shortcut", (t) => {
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject({
        document: documentObject,
        innerHeight: 800,
        innerWidth: 1280,
    });
    const ribbon = documentObject.createElement("nav");
    ribbon.className = "tile-ribbon";
    ribbon.getBoundingClientRect = () => ({
        bottom: 800,
        height: 762,
        left: 0,
        right: 44,
        top: 38,
        width: 44,
    });
    const triggerBtn = documentObject.createElement("button");
    triggerBtn.id = "tile-ribbon-switcher-btn";
    triggerBtn.getBoundingClientRect = () => ({
        bottom: 78,
        height: 32,
        left: 6,
        right: 38,
        top: 46,
        width: 32,
    });
    ribbon.appendChild(triggerBtn);
    documentObject.body.appendChild(ribbon);

    const store = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    store.spawnWindow("mock-notes:doc");

    const switcher = createFastSwitcher({
        documentObject,
        globalObject,
        onCloseWindow: () => {},
        onFocusWindow: () => {},
        onMoveWindowToNextWorkspace: () => {},
        onSpawnType: () => {},
        store,
    });
    t.after(() => switcher.dispose());

    const backdrop = documentObject.querySelector(".tile-fast-switcher-backdrop");
    const dialog = documentObject.querySelector(".tile-switcher-dialog");

    // 1. Anchored opening from Ribbon trigger positions dialog next to the ribbon on desktop.
    switcher.open({ anchor: triggerBtn, initialScope: "workspace" });
    assert.equal(backdrop.hidden, false);
    assert.equal(backdrop.dataset.placement, "anchored");
    assert.equal(dialog.style.left, "52px", "dialog left must sit 8px right of the 44px ribbon");
    assert.equal(dialog.style.top, "46px", "dialog top must align with trigger button top");
    assert.ok(
        dialog.style.maxHeight.endsWith("px"),
        "anchored dialog must bound maxHeight within remaining viewport height"
    );

    // Viewport resize clamps anchored position safely when space narrows (including very short viewports).
    globalObject.innerWidth = 740;
    globalObject.innerHeight = 420;
    globalObject.dispatchEvent({ type: "resize" });
    assert.equal(dialog.style.maxHeight, "358px", "resize must recompute clamped anchored maxHeight");

    globalObject.innerHeight = 200;
    globalObject.dispatchEvent({ type: "resize" });
    assert.equal(dialog.style.top, "16px", "short viewport must clamp top to viewport margin");
    assert.equal(
        dialog.style.maxHeight,
        "168px",
        "short viewport must never allow maxHeight to overflow bottom viewport margin"
    );

    // Closing resets placement and clears inline anchor styles.
    switcher.close();
    assert.equal(backdrop.dataset.placement, "centered");
    assert.equal(dialog.style.left, "");
    assert.equal(dialog.style.top, "");
    assert.equal(dialog.style.maxHeight, "");

    // 2. Keyboard shortcut opening (no anchor) uses centered modal placement.
    globalObject.innerWidth = 1280;
    globalObject.innerHeight = 800;
    switcher.open({ initialScope: "workspace" });
    assert.equal(backdrop.dataset.placement, "centered");
    assert.equal(dialog.style.left, "");
    assert.equal(dialog.style.top, "");
    assert.equal(dialog.style.maxHeight, "");

    // 3. Narrow mobile viewport (< 720px) falls back to centered/bottom-sheet even with anchor.
    globalObject.innerWidth = 390;
    globalObject.innerHeight = 780;
    switcher.open({ anchor: triggerBtn, initialScope: "workspace" });
    assert.equal(backdrop.dataset.placement, "centered");
    assert.equal(dialog.style.left, "");
    assert.equal(dialog.style.top, "");
});

test("regression: drawer resize avoids clientWidth reflow, applyGeometry clamps bottom drawer height on height-only shrink, and layout preset undo restores evicted close states", (t) => {
    const documentObject = createMockDocument();
    const record = {
        badge: null,
        dirty: false,
        drawerState: createDefaultDrawerState({
            bottomHeightPx: 280,
            bottomOpen: true,
            leftOpen: true,
            leftWidthPx: 260,
        }),
        icon: "documents",
        launchParams: null,
        pluginId: "mock-notes",
        restoredState: null,
        subtitle: "",
        title: "Notes",
        typeId: "mock-notes:doc",
        windowId: "win-drawer-perf",
        workspaceId: 1,
    };

    const shell = createWindowShell({
        callbacks: {
            onClose() {},
            onDrawerStateChange() {},
            onFocus() {},
            onOpenActionMenu() {},
            onStartDrawerResize() {},
            onStartWindowDrag() {},
            onToggleMaximize() {},
            onUpdateMeta() {},
        },
        documentObject,
        record,
    });
    t.after(() => shell.dispose());
    documentObject.body.appendChild(shell.root);

    shell.windowShellApi.registerDrawerView("left", { id: "files", mount() {}, title: "Files" });
    shell.windowShellApi.registerDrawerView("left", { id: "tags", mount() {}, title: "Tags" });
    shell.windowShellApi.registerDrawerView("bottom", { id: "out", mount() {}, title: "Output" });
    shell.windowShellApi.registerDrawerView("bottom", { id: "diag", mount() {}, title: "Diagnostics" });

    shell.applyGeometry({ height: 600, width: 900, x: 0, y: 0 }, { headerMode: "pinned", isMaximized: false });
    assert.equal(shell.root.style.getPropertyValue("--tile-bottom-drawer-height"), "280px");

    // 1. Instrument clientWidth getters on both left and bottom drawer tab bars: setDrawerWidthLive must NOT read them!
    let tabClientWidthReads = 0;
    for (const tabBar of shell.root.querySelectorAll(".tile-drawer-tabs")) {
        Object.defineProperty(tabBar, "clientWidth", {
            configurable: true,
            get() {
                tabClientWidthReads += 1;
                return 220;
            },
        });
    }
    shell.setDrawerWidthLive("left", 180);
    assert.equal(
        tabClientWidthReads,
        0,
        "setDrawerWidthLive must avoid reading tabs.clientWidth for both side and bottom drawers"
    );

    // 2. Height-only shrink in applyGeometry clamps applied --tile-bottom-drawer-height while preserving drawerState.bottomHeightPx.
    shell.applyGeometry({ height: 260, width: 900, x: 0, y: 0 }, { headerMode: "pinned", isMaximized: false });
    assert.equal(
        shell.root.style.getPropertyValue("--tile-bottom-drawer-height"),
        "140px",
        "bottom drawer CSS height must clamp to height - MIN_CENTER_SURFACE_HEIGHT_PX (260 - 120 = 140px)"
    );
    assert.equal(
        shell.getDrawerState().bottomHeightPx,
        280,
        "drawerState.bottomHeightPx must be preserved across transient shrink"
    );

    // Re-expanding restores the full preserved bottom drawer height.
    shell.applyGeometry({ height: 600, width: 900, x: 0, y: 0 }, { headerMode: "pinned", isMaximized: false });
    assert.equal(shell.root.style.getPropertyValue("--tile-bottom-drawer-height"), "280px");

    // 3. workspaceStore.getLayoutPresetEvictedWindowIds excludes reused singletons and applyLayoutPreset preserves capturedStates on undo.
    const store = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    const winNotes = store.spawnWindow("mock-notes:doc", { workspaceId: 1 });
    const winLogs = store.spawnWindow("mock-logs:viewer", { workspaceId: 1 });
    assert.ok(winNotes && winLogs);
    const saved = store.saveLayoutPreset("Logs Only", 1);
    assert.ok(saved);

    // Save a preset containing ONLY the singleton logs window on WS 2, then apply it to WS 1 (which has notes + logs).
    const winBoardWs2 = store.spawnWindow("mock-board:kanban", { workspaceId: 2 });
    assert.ok(winBoardWs2);
    store.moveWindowToWorkspace(winLogs.windowId, 2);
    store.closeWindow(winBoardWs2.windowId);
    const logsPreset = store.saveLayoutPreset("Singleton Only", 2);
    assert.ok(logsPreset);
    store.moveWindowToWorkspace(winLogs.windowId, 1);

    const evicted = store.getLayoutPresetEvictedWindowIds(logsPreset.id, 1);
    assert.deepEqual(
        evicted,
        [winNotes.windowId],
        "evicted window list must include non-singleton notes window and exclude reused singleton logs window"
    );

    const capturedStates = new Map([[winNotes.windowId, { scrollTop: 420 }]]);
    assert.equal(store.applyLayoutPreset(logsPreset.id, 1, { capturedStates }), true);
    assert.equal(store.getWindow(winNotes.windowId), null);
    assert.equal(store.getWindow(winLogs.windowId) !== null, true);

    assert.equal(store.undoLastLayoutAction(), true);
    const restoredNotes = store.getWindow(winNotes.windowId);
    assert.ok(restoredNotes !== null);
    assert.deepEqual(
        restoredNotes.restoredState,
        { scrollTop: 420 },
        "undo after applyLayoutPreset must restore evicted window's captured close state"
    );
});

test("regression: fast_switcher command focus restore, context_menu chord/Tab/focus hardening, stage menu blur/resize/Tab/wsBtn nav, and path/link/info icons", (t) => {
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject({ innerHeight: 800, innerWidth: 1280 });

    // 1. fast_switcher: command execution restores focus to previousFocusElement BEFORE onExecuteCommand runs.
    const priorBtn = documentObject.createElement("button");
    documentObject.body.appendChild(priorBtn);
    priorBtn.focus();
    assert.equal(documentObject.activeElement === priorBtn, true);

    const store = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    let activeWasPriorDuringCommand = false;
    const switcher = createFastSwitcher({
        documentObject,
        getCommands: () => [{ id: "shell:toggle-theme", title: "Toggle theme" }],
        globalObject,
        onCloseWindow() {},
        onExecuteCommand() {
            activeWasPriorDuringCommand = documentObject.activeElement === priorBtn;
        },
        onFocusWindow() {},
        onMoveWindowToNextWorkspace() {},
        onSpawnType() {},
        store,
    });
    t.after(() => switcher.dispose());

    switcher.open({ initialScope: "commands" });
    const firstRow = documentObject.querySelector(".tile-switcher-row");
    assert.ok(firstRow !== null);
    firstRow.click();
    assert.equal(
        activeWasPriorDuringCommand,
        true,
        "command activation must restore focus to previousFocusElement before invoking onExecuteCommand"
    );
    assert.equal(documentObject.activeElement === priorBtn, true);

    // 2. context_menu: rejects modified chords, stops propagation on handled keys, traps/dismisses on Tab, restores focus.
    const menuTrigger = documentObject.createElement("button");
    documentObject.body.appendChild(menuTrigger);
    menuTrigger.focus();
    const menu = createContextMenu({ documentObject, globalObject });
    t.after(() => menu.dispose());

    let downstreamKeyCalls = 0;
    const downstreamListener = () => {
        downstreamKeyCalls += 1;
    };
    documentObject.addEventListener("keydown", downstreamListener);
    t.after(() => documentObject.removeEventListener("keydown", downstreamListener));

    menu.open(100, 100, [
        { label: "Alpha", onSelect() {} },
        { label: "Beta", onSelect() {} },
    ]);
    assert.equal(menu.isOpen(), true);

    // Modified chord (Ctrl+ArrowDown) must be ignored by context menu.
    const ctrlDownEvent = documentObject.dispatchEvent({ ctrlKey: true, key: "ArrowDown", type: "keydown" });
    assert.equal(ctrlDownEvent.defaultPrevented, false, "modified key chords must be ignored by context menu");

    // Plain ArrowDown must prevent default AND stop propagation so downstream listeners do not run.
    const callsBeforeArrow = downstreamKeyCalls;
    const arrowDownEvent = documentObject.dispatchEvent({ key: "ArrowDown", type: "keydown" });
    assert.equal(arrowDownEvent.defaultPrevented, true);
    assert.equal(downstreamKeyCalls, callsBeforeArrow, "handled context_menu keys must stopImmediatePropagation");

    // Tab dismisses menu, stops propagation, and restores focus to menuTrigger.
    const tabEvent = documentObject.dispatchEvent({ key: "Tab", type: "keydown" });
    assert.equal(tabEvent.defaultPrevented, true);
    assert.equal(menu.isOpen(), false, "Tab must dismiss classic context menu");
    assert.equal(documentObject.activeElement === menuTrigger, true, "Tab dismiss must restore previousActiveElement");

    // 3. stage.js: closes activeActionMenu unconditionally on blur & resize, traps/dismisses on Tab,
    //    and includes enabled wsBtn buttons in ArrowDown keyboard navigation.
    const stageContainer = documentObject.createElement("div");
    documentObject.body.appendChild(stageContainer);
    const stageStore = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    const win1 = stageStore.spawnWindow("mock-notes:doc", { workspaceId: 1 });
    assert.ok(win1);

    const stage = createTilingStage({
        container: stageContainer,
        documentObject,
        globalObject,
        onFocusWindow() {},
        onKeyboardResizeSplit() {},
        onResetSplitRatio() {},
        onSpawnType() {},
        onStartDrawerResize() {},
        onStartGutterResize() {},
        onStartWindowDrag() {},
        onWindowAction() {},
        store: stageStore,
    });
    t.after(() => stage.dispose());
    stage.reconcile(
        { height: 700, width: 1000, x: 0, y: 0 },
        { effectiveMode: "tiled", gapPx: 6, gutterHitPx: 10, headerMode: "pinned", outerGapPx: 6 }
    );

    const menuAnchor = stageContainer.querySelector(".tile-window-menu-btn");
    assert.ok(menuAnchor !== null);
    menuAnchor.getBoundingClientRect = () => ({ bottom: 40, height: 24, left: 200, right: 224, top: 16, width: 24 });

    // Open menu -> cycle ArrowDown through all items -> verify enabled wsBtn buttons (WS 2..5) receive focus, disabled WS 1 does not.
    menuAnchor.click();
    assert.equal(stage.isActionMenuOpen(), true);
    const visitedWsLabels = [];
    for (let step = 0; step < 20; step += 1) {
        const active = documentObject.activeElement;
        if (active?.classList?.contains?.("tile-action-ws-btn")) {
            visitedWsLabels.push(active.textContent);
        }
        documentObject.dispatchEvent({ key: "ArrowDown", type: "keydown" });
    }
    for (const expectedWs of ["2", "3", "4", "5"]) {
        assert.equal(
            visitedWsLabels.includes(expectedWs),
            true,
            `enabled workspace button WS ${expectedWs} must be reachable via ArrowDown`
        );
    }
    assert.equal(
        visitedWsLabels.includes("1"),
        false,
        "disabled current-workspace button WS 1 must not be in activeActionMenuItems"
    );

    // Tab traps/dismisses action menu and restores focus to anchor.
    const stageTab = documentObject.dispatchEvent({ key: "Tab", type: "keydown" });
    assert.equal(stageTab.defaultPrevented, true);
    assert.equal(stage.isActionMenuOpen(), false);
    assert.equal(documentObject.activeElement === menuAnchor, true, "Tab must restore focus to window menu anchor");

    // Unconditional close on window blur (even when activeElement is NOT an iframe) and resize.
    menuAnchor.click();
    assert.equal(stage.isActionMenuOpen(), true);
    documentObject.activeElement = documentObject.body;
    globalObject.dispatchEvent({ type: "blur" });
    assert.equal(stage.isActionMenuOpen(), false, "window blur must unconditionally close activeActionMenu");

    menuAnchor.click();
    assert.equal(stage.isActionMenuOpen(), true);
    globalObject.dispatchEvent({ type: "resize" });
    assert.equal(stage.isActionMenuOpen(), false, "window resize must unconditionally close activeActionMenu");

    // 4. icons.js: "path", "link", and "info" exist in ICON_DEFINITIONS and render distinct SVGs (not fallback "plug").
    const plugShapes = ICON_DEFINITIONS.get("plug");
    for (const iconName of ["path", "link", "info"]) {
        assert.equal(ICON_DEFINITIONS.has(iconName), true, `ICON_DEFINITIONS must include "${iconName}"`);
        assert.notDeepEqual(ICON_DEFINITIONS.get(iconName), plugShapes);
        const svg = createShellIcon(documentObject, iconName);
        assert.equal(svg.getAttribute("viewBox"), "0 0 24 24");
        assert.equal(svg.childNodes.length >= 2, true);
    }
});

test("window drawers coalesce ResizeObserver into 1 rAF restricted to resized side, cancel rAF on dispose, and support keyboard separator resizing", (t) => {
    const documentObject = createMockDocument();
    /** @type {Array<(entries: Array<{ target: HTMLElement }>) => void>} */
    const observerCallbacks = [];
    /** @type {Map<number, () => void>} */
    const pendingFrames = new Map();
    let nextFrameId = 1;
    let cancelCalls = 0;

    documentObject.defaultView = {
        ResizeObserver: class MockResizeObserver {
            constructor(callback) {
                observerCallbacks.push(callback);
            }
            observe() {}
            disconnect() {}
        },
        cancelAnimationFrame(frameId) {
            cancelCalls += 1;
            pendingFrames.delete(frameId);
        },
        requestAnimationFrame(callback) {
            const id = nextFrameId;
            nextFrameId += 1;
            pendingFrames.set(id, callback);
            return id;
        },
    };

    const stateChanges = [];
    const shell = createWindowShell({
        callbacks: {
            onClose: () => {},
            onDrawerStateChange: (_windowId, patch) => stateChanges.push(patch),
            onFocus: () => {},
            onOpenActionMenu: () => {},
            onStartDrawerResize: () => {},
            onStartWindowDrag: () => {},
            onToggleMaximize: () => {},
            onUpdateMeta: () => {},
        },
        documentObject,
        record: {
            badge: null,
            dirty: false,
            drawerState: createDefaultDrawerState({ bottomOpen: true, leftOpen: true, rightOpen: true }),
            icon: "documents",
            pluginId: "app-docs",
            subtitle: "",
            title: "Drawer a11y + rAF",
            typeId: "app-docs:documents",
            windowId: "win-drawer-raf",
            workspaceId: 1,
        },
    });
    documentObject.body.appendChild(shell.root);
    t.after(() => shell.dispose());

    shell.applyGeometry({ height: 700, width: 1200, x: 0, y: 0 }, { headerMode: "pinned" });
    for (const side of /** @type {const} */ (["left", "right", "bottom"])) {
        shell.windowShellApi.registerDrawerView(side, {
            default: true,
            icon: "folder",
            id: `${side}-1`,
            mount() {},
            order: 10,
            title: `${side} One`,
        });
        shell.windowShellApi.registerDrawerView(side, {
            icon: "search",
            id: `${side}-2`,
            mount() {},
            order: 20,
            title: `${side} Two`,
        });
    }

    const leftDrawer = shell.root.querySelector(".tile-drawer-left");
    const rightDrawer = shell.root.querySelector(".tile-drawer-right");
    const leftTabs = shell.root.querySelector(".tile-drawer-left .tile-drawer-tabs");
    const rightTabs = shell.root.querySelector(".tile-drawer-right .tile-drawer-tabs");
    assert.ok(leftDrawer !== null && rightDrawer !== null && leftTabs !== null && rightTabs !== null);

    let leftReads = 0;
    let rightReads = 0;
    Object.defineProperty(leftTabs, "clientWidth", {
        configurable: true,
        get() {
            leftReads += 1;
            return 220;
        },
    });
    Object.defineProperty(rightTabs, "clientWidth", {
        configurable: true,
        get() {
            rightReads += 1;
            return 220;
        },
    });

    // Fire multiple ResizeObserver callbacks targeting ONLY leftDrawer -> coalesced into ONE rAF and touches ONLY left!
    assert.equal(observerCallbacks.length, 1);
    observerCallbacks[0]([{ target: leftDrawer }]);
    observerCallbacks[0]([{ target: leftDrawer }]);
    assert.equal(pendingFrames.size, 1, "multiple ResizeObserver callbacks must coalesce into 1 rAF");
    assert.equal(leftReads, 0, "tab layout measurement must wait for rAF");

    for (const cb of [...pendingFrames.values()]) {
        pendingFrames.clear();
        cb();
    }
    assert.equal(leftReads >= 1, true, "rAF pass must sync resized left drawer");
    assert.equal(rightReads, 0, "rAF pass must NOT touch un-resized right drawer");

    // Keyboard resizing on left, right, and bottom drawer separator handles.
    const leftHandle = shell.root.querySelector(".tile-drawer-resize-left");
    const rightHandle = shell.root.querySelector(".tile-drawer-resize-right");
    const bottomHandle = shell.root.querySelector(".tile-drawer-resize-bottom");
    assert.ok(leftHandle !== null && rightHandle !== null && bottomHandle !== null);
    assert.equal(leftHandle.tabIndex, 0, "left drawer resize handle must be keyboard focusable");
    assert.equal(rightHandle.tabIndex, 0, "right drawer resize handle must be keyboard focusable");
    assert.equal(bottomHandle.tabIndex, 0, "bottom drawer resize handle must be keyboard focusable");
    assert.equal(leftHandle.getAttribute("role"), "separator");

    const initialLeft = shell.getDrawerState().leftWidthPx;
    leftHandle.dispatchEvent({ key: "ArrowRight", type: "keydown" });
    assert.equal(shell.getDrawerState().leftWidthPx, initialLeft + 16, "ArrowRight widens left drawer");
    leftHandle.dispatchEvent({ key: "ArrowLeft", shiftKey: true, type: "keydown" });
    assert.equal(shell.getDrawerState().leftWidthPx, initialLeft + 16 - 40, "Shift+ArrowLeft narrows by large step");
    leftHandle.dispatchEvent({ key: "Enter", type: "keydown" });
    assert.equal(shell.getDrawerState().leftWidthPx, 228, "Enter resets left drawer width to default");

    const initialRight = shell.getDrawerState().rightWidthPx;
    rightHandle.dispatchEvent({ key: "ArrowLeft", type: "keydown" });
    assert.equal(shell.getDrawerState().rightWidthPx, initialRight + 16, "ArrowLeft widens right drawer");
    rightHandle.dispatchEvent({ key: "Enter", type: "keydown" });
    assert.equal(shell.getDrawerState().rightWidthPx, 236, "Enter resets right drawer width to default");

    const initialBottom = shell.getDrawerState().bottomHeightPx;
    bottomHandle.dispatchEvent({ key: "ArrowUp", type: "keydown" });
    assert.equal(shell.getDrawerState().bottomHeightPx, initialBottom + 16, "ArrowUp grows bottom drawer");
    bottomHandle.dispatchEvent({ key: "ArrowDown", type: "keydown" });
    assert.equal(shell.getDrawerState().bottomHeightPx, initialBottom, "ArrowDown shrinks bottom drawer");
    bottomHandle.dispatchEvent({ key: "Enter", type: "keydown" });
    assert.equal(shell.getDrawerState().bottomHeightPx, 160, "Enter resets bottom drawer height to default");
    assert.equal(stateChanges.length >= 7, true, "keyboard drawer resize must persist via onDrawerStateChange");

    // Pending rAF is cancelled cleanly on dispose().
    observerCallbacks[0]([{ target: rightDrawer }]);
    assert.equal(pendingFrames.size, 1);
    shell.dispose();
    assert.equal(cancelCalls >= 1, true, "dispose() must cancel pending drawer resize rAF");
    assert.equal(pendingFrames.size, 0);
});

test("fast switcher wires combobox/listbox ARIA attributes and syncs Commands scope aria-pressed on > prefix", (t) => {
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject();
    const store = createWorkspaceStore({
        windowTypes: [
            { default: true, icon: "documents", id: "app-docs:documents", order: 10, pluginId: "app-docs", title: "Documents", windowMode: "multi" },
        ],
    });
    store.spawnWindow("app-docs:documents");
    store.spawnWindow("app-docs:documents");

    const switcher = createFastSwitcher({
        documentObject,
        getCommands: () => [
            { category: "Tiling", id: "shell:balance", title: "Balance splits" },
            { category: "Tiling", id: "shell:close", title: "Close focused window" },
        ],
        globalObject,
        onCloseWindow: () => {},
        onExecuteCommand: () => {},
        onFocusWindow: () => {},
        onMoveWindowToNextWorkspace: () => {},
        onSpawnType: () => {},
        store,
    });
    t.after(() => switcher.dispose());

    const input = documentObject.querySelector(".tile-switcher-input");
    const listHost = documentObject.querySelector(".tile-switcher-list");
    const scopeButtons = [...documentObject.querySelectorAll(".tile-switcher-scope-btn")];
    assert.ok(input !== null && listHost !== null && scopeButtons.length === 4);

    assert.equal(input.getAttribute("role"), "combobox");
    assert.equal(input.getAttribute("aria-controls"), listHost.id);
    assert.equal(input.getAttribute("aria-expanded"), "false");

    switcher.open({ initialScope: "workspace" });
    assert.equal(input.getAttribute("aria-expanded"), "true");

    const rows = [...documentObject.querySelectorAll(".tile-switcher-row")];
    assert.equal(rows.length, 2);
    assert.ok(rows[0].id.length > 0 && rows[1].id.length > 0 && rows[0].id !== rows[1].id);
    assert.equal(input.getAttribute("aria-activedescendant"), rows[0].id);

    const dialog = documentObject.querySelector(".tile-switcher-dialog");
    dialog.dispatchEvent({ key: "ArrowDown", type: "keydown" });
    assert.equal(input.getAttribute("aria-activedescendant"), rows[1].id);

    // Typing '>' in workspace scope syncs Commands button aria-pressed="true" and Current workspace="false".
    input.value = ">";
    input.dispatchEvent({ type: "input" });
    assert.equal(scopeButtons[0].getAttribute("aria-pressed"), "false", "workspace scope button unpressed on > prefix");
    assert.equal(scopeButtons[3].getAttribute("aria-pressed"), "true", "commands scope button pressed on > prefix");

    // Clearing '>' restores workspace scope aria-pressed="true".
    input.value = "";
    input.dispatchEvent({ type: "input" });
    assert.equal(scopeButtons[0].getAttribute("aria-pressed"), "true");
    assert.equal(scopeButtons[3].getAttribute("aria-pressed"), "false");

    switcher.close();
    assert.equal(input.getAttribute("aria-expanded"), "false");
    assert.equal(input.getAttribute("aria-activedescendant"), null);
});

test("shortcuts cheat-sheet includes Alt+Shift+\\ (Split below), uses .skit-kbd, and traps focus via attachModalFocusTrap", (t) => {
    const hasSplitBelow = SHORTCUT_CHEAT_SHEET.some((section) =>
        section.items.some(
            (item) => item.description === "Split below" && item.keys.includes("Alt+Shift+\\")
        )
    );
    assert.equal(hasSplitBelow, true, "SHORTCUT_CHEAT_SHEET must list Alt+Shift+\\ (Split below)");

    const documentObject = createMockDocument();
    const trigger = documentObject.createElement("button");
    trigger.textContent = "Help";
    documentObject.body.appendChild(trigger);
    trigger.focus();

    const modal = createShortcutsModal(documentObject);
    t.after(() => modal.dispose());

    const keycaps = [...documentObject.querySelectorAll(".tile-shortcuts-dialog kbd")];
    assert.equal(keycaps.length > 0, true);
    assert.equal(
        keycaps.every((el) => el.className === "skit-kbd"),
        true,
        "all shortcuts modal keycaps must use shared .skit-kbd class"
    );
    assert.equal(
        keycaps.some((el) => el.textContent === "Alt+Shift+\\"),
        true,
        "rendered shortcuts modal must show Alt+Shift+\\"
    );

    modal.open();
    const closeButton = documentObject.querySelector('.tile-shortcuts-dialog button[aria-label="Close shortcuts"]');
    assert.ok(closeButton !== null);
    assert.equal(documentObject.activeElement === closeButton, true);

    // Focus trap catches capture-phase Tab even if focus strayed outside the modal dialog.
    trigger.focus();
    const tabEvent = documentObject.dispatchEvent({ key: "Tab", type: "keydown" });
    assert.equal(tabEvent.defaultPrevented, true, "attachModalFocusTrap must trap document Tab");
    assert.equal(documentObject.activeElement === closeButton, true, "Tab must pull focus back inside modal");

    modal.close();
    assert.equal(documentObject.activeElement === trigger, true, "closing modal must restore previous focus");
});

test("window shell reports throwing onBeforeClose guard via onBeforeCloseError while still allowing close", async (t) => {
    const documentObject = createMockDocument();
    /** @type {Array<{ error: unknown, pluginId: string, windowId: string }>} */
    const guardErrors = [];
    const shell = createWindowShell({
        callbacks: {
            onBeforeCloseError: (windowId, pluginId, error) => {
                guardErrors.push({ error, pluginId, windowId });
            },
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
        record: {
            badge: null,
            dirty: false,
            drawerState: createDefaultDrawerState(),
            icon: "documents",
            pluginId: "flaky-plugin",
            subtitle: "",
            title: "Flaky",
            typeId: "flaky-plugin:main",
            windowId: "win-flaky-close",
            workspaceId: 1,
        },
    });
    t.after(() => shell.dispose());

    shell.windowShellApi.onBeforeClose(() => {
        throw new Error("Guard boom");
    });

    const allowed = await shell.canClose();
    assert.equal(allowed, true, "throwing onBeforeClose guard must not trap user from closing window");
    assert.equal(guardErrors.length, 1, "throwing onBeforeClose guard must invoke onBeforeCloseError");
    assert.equal(guardErrors[0].windowId, "win-flaky-close");
    assert.equal(guardErrors[0].pluginId, "flaky-plugin");
});

test("workspaceStore memoizes getMinSizeMap across focus changes and trimMemory strips old history capturedState", () => {
    const store = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    const w1 = store.spawnWindow("mock-notes:doc");
    const w2 = store.spawnWindow("mock-board:kanban");
    assert.ok(w1 && w2);

    const map1 = store.getMinSizeMap();
    store.focusWindow(w1.windowId, { switchWorkspace: false });
    const map2 = store.getMinSizeMap();
    assert.equal(map1 === map2, true, "non-structural focus change must reuse memoized minSizeMap");

    const w3 = store.spawnWindow("mock-notes:doc");
    assert.ok(w3);
    const map3 = store.getMinSizeMap();
    assert.equal(map3 !== map2, true, "topology change must invalidate memoized minSizeMap");

    // Push 6 closed windows with capturedState into undo history, then trimMemory().
    for (let i = 0; i < 6; i += 1) {
        const win = store.spawnWindow("mock-notes:doc");
        assert.ok(win);
        store.closeWindow(win.windowId, {
            capturedState: { payload: `state-${i}` },
        });
    }
    store.trimMemory();
    let retainedCapturedCount = 0;
    for (let i = 0; i < 6; i += 1) {
        if (!store.undoLastLayoutAction()) {
            break;
        }
        const restored = store.getAllWindows().find((entry) => entry.restoredState != null);
        if (restored) {
            retainedCapturedCount += 1;
            restored.restoredState = null;
        }
    }
    assert.equal(
        retainedCapturedCount <= 4,
        true,
        `workspaceStore.trimMemory() must strip capturedState from undo entries older than 4 (saw ${retainedCapturedCount})`
    );
});

test("tiling stage hover-to-focus rejects untrusted/non-primary/mismatched-rect pointermove, cancels stale dwell on pointerout, and supports sandboxed iframe hover", async (t) => {
    const documentObject = createMockDocument();
    documentObject.hasFocus = () => true;
    const globalObject = createMockGlobalObject({ document: documentObject });
    const waitHoverDwell = async () => {
        await new Promise((resolve) => setTimeout(resolve, 45));
    };
    const stageContainer = documentObject.createElement("div");
    stageContainer.getBoundingClientRect = () => ({
        bottom: 700,
        height: 700,
        left: 0,
        right: 1200,
        top: 0,
        width: 1200,
    });
    documentObject.body.appendChild(stageContainer);

    const store = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    const win1 = store.spawnWindow("mock-notes:doc");
    const win2 = store.spawnWindow("mock-board:kanban");
    assert.ok(win1 && win2);
    store.focusWindow(win1.windowId, { switchWorkspace: false });

    /** @type {Array<{ pointerSnapshot: Record<string, unknown> | null, trigger: string, windowId: string }>} */
    const focusEvents = [];
    const stage = createTilingStage({
        container: stageContainer,
        documentObject,
        globalObject,
        onFocusWindow: (windowId, meta) => {
            focusEvents.push({
                pointerSnapshot: meta?.pointerSnapshot ?? null,
                trigger: meta?.trigger ?? "",
                windowId,
            });
            store.focusWindow(windowId, { switchWorkspace: false });
        },
        onKeyboardResizeSplit: () => {},
        onResetSplitRatio: () => {},
        onSpawnType: () => {},
        onStartDrawerResize: () => {},
        onStartGutterResize: () => {},
        onStartWindowDrag: () => {},
        onWindowAction: () => {},
        store,
    });
    t.after(() => stage.dispose());

    const tiledPolicy = {
        effectiveMode: "tiled",
        gapPx: 6,
        gutterHitPx: 10,
        headerMode: "pinned",
        hoverFocusEnabled: true,
        outerGapPx: 6,
    };
    const stageRect = { height: 700, width: 1200, x: 0, y: 0 };
    stage.reconcile(stageRect, tiledPolicy);

    const shell1 = stage.getWindowShell(win1.windowId);
    const shell2 = stage.getWindowShell(win2.windowId);
    assert.ok(shell1 && shell2);
    const rect1 = stage.getLatestLayout().leafRects.get(win1.windowId);
    const rect2 = stage.getLatestLayout().leafRects.get(win2.windowId);
    assert.ok(rect1 && rect2);

    // 1. Untrusted and non-primary mouse pointermove must never schedule hover focus.
    shell2.root.dispatchEvent({
        bubbles: true,
        buttons: 0,
        clientX: rect2.x + 40,
        clientY: rect2.y + 40,
        isPrimary: true,
        isTrusted: false,
        pointerType: "mouse",
        type: "pointermove",
    });
    shell2.root.dispatchEvent({
        bubbles: true,
        buttons: 0,
        clientX: rect2.x + 80,
        clientY: rect2.y + 40,
        isPrimary: false,
        isTrusted: true,
        pointerType: "mouse",
        type: "pointermove",
    });
    await waitHoverDwell();
    assert.equal(focusEvents.length, 0, "untrusted and non-primary pointermove must be ignored");

    // 2. Geometric mismatch (target in win2 while coordinates lie inside win1) must be rejected.
    shell2.root.dispatchEvent({
        bubbles: true,
        buttons: 0,
        clientX: rect1.x + 30,
        clientY: rect1.y + 30,
        isPrimary: true,
        isTrusted: true,
        pointerType: "mouse",
        type: "pointermove",
    });
    await waitHoverDwell();
    assert.equal(
        focusEvents.length,
        0,
        "pointermove whose coordinates lie outside target tile bounds must be rejected"
    );

    // 3. pointerout leaving win2 into null (e.g. cross-origin iframe / viewport exit) cancels dwell and resets motion streak.
    shell2.root.dispatchEvent({
        bubbles: true,
        buttons: 0,
        clientX: rect2.x + 50,
        clientY: rect2.y + 50,
        isPrimary: true,
        isTrusted: true,
        movementX: 12,
        movementY: 0,
        pointerId: 1,
        pointerType: "mouse",
        screenX: rect2.x + 50,
        screenY: rect2.y + 86,
        type: "pointermove",
    });
    shell2.root.dispatchEvent({
        bubbles: true,
        buttons: 0,
        clientX: rect2.x + 62,
        clientY: rect2.y + 50,
        isPrimary: true,
        isTrusted: true,
        movementX: 12,
        movementY: 0,
        pointerId: 1,
        pointerType: "mouse",
        screenX: rect2.x + 62,
        screenY: rect2.y + 86,
        type: "pointermove",
    });
    shell2.root.dispatchEvent({
        bubbles: true,
        relatedTarget: null,
        type: "pointerout",
    });
    await waitHoverDwell();
    assert.equal(
        focusEvents.length,
        0,
        "pointerout leaving candidate tile before dwell completes must cancel pending hover focus"
    );

    // 3b. Stationary cursor defenses: single isolated event, oscillating +-2px jitter, cross-tile stale ping-pong,
    // scroll reset, and synthetic zero-movement (movementX=0, movementY=0) events must NEVER switch focus.
    // Single isolated event in win2 only seeds entry anchor.
    shell2.root.dispatchEvent({
        bubbles: true,
        buttons: 0,
        clientX: rect2.x + 70,
        clientY: rect2.y + 55,
        isPrimary: true,
        isTrusted: true,
        movementX: 10,
        movementY: 0,
        pointerId: 1,
        pointerType: "mouse",
        type: "pointermove",
    });
    await waitHoverDwell();
    assert.equal(focusEvents.length, 0, "single isolated pointermove must never trigger hover focus");

    // Oscillating +-2px jitter around entry anchor never reaches 4px confirmation threshold.
    for (const [dx, dy] of [[2, 0], [0, 2], [-2, 0], [1, -1], [2, 1]]) {
        shell2.root.dispatchEvent({
            bubbles: true,
            buttons: 0,
            clientX: rect2.x + 70 + dx,
            clientY: rect2.y + 55 + dy,
            isPrimary: true,
            isTrusted: true,
            movementX: dx || 1,
            movementY: dy,
            pointerId: 1,
            pointerType: "mouse",
            type: "pointermove",
        });
    }
    await waitHoverDwell();
    assert.equal(focusEvents.length, 0, "sub-4px oscillating jitter must never trigger hover focus");

    // Cross-tile stale-coordinate ping-pong between win1 and win2 never confirms motion in either tile.
    for (let i = 0; i < 6; i += 1) {
        shell1.root.dispatchEvent({
            bubbles: true,
            buttons: 0,
            clientX: rect1.x + 30,
            clientY: rect1.y + 30,
            isPrimary: true,
            isTrusted: true,
            movementX: 5,
            movementY: 0,
            pointerId: 1,
            pointerType: "mouse",
            type: "pointermove",
        });
        shell2.root.dispatchEvent({
            bubbles: true,
            buttons: 0,
            clientX: rect2.x + 120,
            clientY: rect2.y + 120,
            isPrimary: true,
            isTrusted: true,
            movementX: 5,
            movementY: 0,
            pointerId: 1,
            pointerType: "mouse",
            type: "pointermove",
        });
    }
    await waitHoverDwell();
    assert.equal(
        focusEvents.length,
        0,
        "alternating stale-coordinate ping-pong across tiles must never trigger hover focus"
    );

    // Zero-movement synthetic events (movementX=0, movementY=0) are rejected once non-zero movement was observed.
    shell2.root.dispatchEvent({
        bubbles: true,
        buttons: 0,
        clientX: rect2.x + 200,
        clientY: rect2.y + 200,
        isPrimary: true,
        isTrusted: true,
        movementX: 0,
        movementY: 0,
        pointerId: 1,
        pointerType: "mouse",
        type: "pointermove",
    });
    shell2.root.dispatchEvent({
        bubbles: true,
        buttons: 0,
        clientX: rect2.x + 260,
        clientY: rect2.y + 200,
        isPrimary: true,
        isTrusted: true,
        movementX: 0,
        movementY: 0,
        pointerId: 1,
        pointerType: "mouse",
        type: "pointermove",
    });
    await waitHoverDwell();
    assert.equal(
        focusEvents.length,
        0,
        "synthetic movementX=0, movementY=0 pointermove events must be rejected once real pointer motion was observed"
    );

    // Scroll resets hover motion streak so a single post-scroll move cannot confirm motion.
    shell2.root.dispatchEvent({
        bubbles: true,
        buttons: 0,
        clientX: rect2.x + 80,
        clientY: rect2.y + 60,
        isPrimary: true,
        isTrusted: true,
        movementX: 8,
        movementY: 0,
        pointerId: 1,
        pointerType: "mouse",
        type: "pointermove",
    });
    documentObject.dispatchEvent({ bubbles: false, type: "scroll" });
    shell2.root.dispatchEvent({
        bubbles: true,
        buttons: 0,
        clientX: rect2.x + 110,
        clientY: rect2.y + 60,
        isPrimary: true,
        isTrusted: true,
        movementX: 30,
        movementY: 0,
        pointerId: 1,
        pointerType: "mouse",
        type: "pointermove",
    });
    await waitHoverDwell();
    assert.equal(focusEvents.length, 0, "scroll must reset hover motion streak");

    // 4. Valid trusted primary continuous pointermove (>= 4px across >= 2 moves inside win2) commits and forwards pointerSnapshot telemetry.
    shell2.root.dispatchEvent({
        bubbles: true,
        buttons: 0,
        clientX: rect2.x + 50,
        clientY: rect2.y + 50,
        isPrimary: true,
        isTrusted: true,
        movementX: 10,
        movementY: 0,
        pointerId: 1,
        pointerType: "mouse",
        screenX: rect2.x + 50,
        screenY: rect2.y + 86,
        type: "pointermove",
    });
    shell2.root.dispatchEvent({
        bubbles: true,
        buttons: 0,
        clientX: rect2.x + 90,
        clientY: rect2.y + 60,
        isPrimary: true,
        isTrusted: true,
        movementX: 40,
        movementY: 10,
        pointerId: 1,
        pointerType: "mouse",
        screenX: rect2.x + 90,
        screenY: rect2.y + 96,
        type: "pointermove",
    });
    await waitHoverDwell();
    assert.equal(focusEvents.length, 1);
    assert.equal(focusEvents[0].windowId, win2.windowId);
    assert.equal(focusEvents[0].trigger, "hover-pointermove");
    assert.equal(focusEvents[0].pointerSnapshot?.x, Math.round(rect2.x + 90));
    assert.equal(focusEvents[0].pointerSnapshot?.y, Math.round(rect2.y + 60));
    assert.equal(focusEvents[0].pointerSnapshot?.mvX, 40);
    assert.equal(focusEvents[0].pointerSnapshot?.mvY, 10);
    assert.equal(focusEvents[0].pointerSnapshot?.hitWindowId, win2.windowId);
    assert.equal(focusEvents[0].pointerSnapshot?.trusted, 1);
    assert.equal(focusEvents[0].pointerSnapshot?.primary, 1);

    // 5. hoverFromSandbox requires >= 2 moving samples (>= 4px inside win2), rejects out-of-bounds
    // or cross-realm host<->sandbox ping-pong, and respects cancelHoverFromSandbox.
    focusEvents.length = 0;
    store.focusWindow(win1.windowId, { switchWorkspace: false });
    stage.reconcile(stageRect, tiledPolicy);

    // Out-of-bounds translated sandbox coordinates (lying inside win1) must be rejected.
    stage.hoverFromSandbox(win2.windowId, {
        clientX: rect1.x + 25,
        clientY: rect1.y + 25,
        movementX: 5,
        movementY: 0,
        translatedToHost: true,
    });
    stage.hoverFromSandbox(win2.windowId, {
        clientX: rect1.x + 35,
        clientY: rect1.y + 25,
        movementX: 10,
        movementY: 0,
        translatedToHost: true,
    });
    await waitHoverDwell();
    assert.equal(focusEvents.length, 0, "mismatched sandbox hover bounds must be rejected");

    // Cross-realm stale ping-pong (host win1 <-> sandbox win2) must never confirm motion.
    for (let i = 0; i < 4; i += 1) {
        shell1.root.dispatchEvent({
            bubbles: true,
            buttons: 0,
            clientX: rect1.x + 40,
            clientY: rect1.y + 40,
            isPrimary: true,
            isTrusted: true,
            movementX: 4,
            movementY: 0,
            pointerId: 1,
            pointerType: "mouse",
            type: "pointermove",
        });
        stage.hoverFromSandbox(win2.windowId, {
            clientX: rect2.x + 120,
            clientY: rect2.y + 120,
            movementX: 4,
            movementY: 0,
            translatedToHost: true,
        });
    }
    await waitHoverDwell();
    assert.equal(focusEvents.length, 0, "host<->sandbox stale coordinate ping-pong must not focus");

    // cancelHoverFromSandbox aborts pending dwell before commit.
    stage.hoverFromSandbox(win2.windowId, {
        clientX: rect2.x + 120,
        clientY: rect2.y + 120,
        movementX: 6,
        movementY: 0,
        translatedToHost: true,
    });
    stage.hoverFromSandbox(win2.windowId, {
        clientX: rect2.x + 132,
        clientY: rect2.y + 120,
        movementX: 12,
        movementY: 0,
        translatedToHost: true,
    });
    stage.cancelHoverFromSandbox(win2.windowId);
    await waitHoverDwell();
    assert.equal(focusEvents.length, 0, "cancelHoverFromSandbox must cancel pending dwell");

    // Valid continuous sandbox hover inside win2 focuses win2 after dwell.
    stage.hoverFromSandbox(win2.windowId, {
        clientX: rect2.x + 145,
        clientY: rect2.y + 135,
        movementX: 8,
        movementY: 2,
        pointerId: 1,
        translatedToHost: true,
    });
    stage.hoverFromSandbox(win2.windowId, {
        clientX: rect2.x + 160,
        clientY: rect2.y + 140,
        movementX: 15,
        movementY: 5,
        pointerId: 1,
        translatedToHost: true,
    });
    await waitHoverDwell();
    assert.equal(focusEvents.length, 1);
    assert.equal(focusEvents[0].windowId, win2.windowId);
    assert.equal(focusEvents[0].trigger, "hover-pointermove");

    // Stationary/sub-4px sandbox hover after explicit focus switch back to win1 must not steal focus.
    focusEvents.length = 0;
    store.focusWindow(win1.windowId, { switchWorkspace: false });
    stage.reconcile(stageRect, tiledPolicy);
    stage.hoverFromSandbox(win2.windowId, {
        clientX: rect2.x + 160,
        clientY: rect2.y + 140,
        movementX: 2,
        movementY: 0,
        translatedToHost: true,
    });
    stage.hoverFromSandbox(win2.windowId, {
        clientX: rect2.x + 162,
        clientY: rect2.y + 141,
        movementX: 2,
        movementY: 1,
        translatedToHost: true,
    });
    await waitHoverDwell();
    assert.equal(focusEvents.length, 0, "sub-4px sandbox hover must not steal focus");
});

test("launchFromRibbon uses Option A focus/cycle on plain click, spawns on forceNew, and preserves singleton hard cap", () => {
    const store = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    const stageRect = { height: 800, width: 1400 };

    // 1. 0 open -> plain launchFromRibbon spawns first instance on active workspace.
    const note1 = store.launchFromRibbon("mock-notes:doc", { stageRect });
    assert.ok(note1);
    assert.equal(note1.workspaceId, 1);
    assert.equal(store.getWindowCountByType("mock-notes:doc"), 1);

    // 2. 1 open -> plain click focuses it (even from another workspace) without spawning.
    const sameNote = store.launchFromRibbon("mock-notes:doc", { stageRect });
    assert.equal(sameNote?.windowId, note1.windowId);
    assert.equal(store.getWindowCountByType("mock-notes:doc"), 1);

    store.switchWorkspace(2);
    const jumpedSingle = store.launchFromRibbon("mock-notes:doc", { stageRect });
    assert.equal(jumpedSingle?.windowId, note1.windowId);
    assert.equal(store.getActiveWorkspaceId(), 1);
    assert.equal(store.getWindowCountByType("mock-notes:doc"), 1);

    // 3. forceNew: true spawns new instances on the active workspace regardless of existing count.
    const note2 = store.launchFromRibbon("mock-notes:doc", { forceNew: true, stageRect });
    assert.ok(note2 && note2.windowId !== note1.windowId);
    assert.equal(note2.workspaceId, 1);

    store.switchWorkspace(3);
    const note3 = store.launchFromRibbon("mock-notes:doc", { forceNew: true, stageRect });
    assert.ok(note3 && note3.workspaceId === 3);

    store.switchWorkspace(4);
    const note4 = store.launchFromRibbon("mock-notes:doc", { forceNew: true, stageRect });
    assert.ok(note4 && note4.workspaceId === 4);
    assert.equal(store.getWindowCountByType("mock-notes:doc"), 4);

    // 4. Unfocused entry with matching windows in active workspace picks active-workspace MRU.
    store.switchWorkspace(1);
    const board1 = store.spawnWindow("mock-board:kanban", { stageRect });
    assert.ok(board1);
    store.focusWindow(note2.windowId);
    store.focusWindow(board1.windowId);
    const activeWsMruPick = store.launchFromRibbon("mock-notes:doc", { stageRect });
    assert.equal(
        activeWsMruPick?.windowId,
        note2.windowId,
        "unfocused plain click must pick active-workspace MRU matching window"
    );
    assert.equal(store.getActiveWorkspaceId(), 1);

    // 5. Repeated plain clicks while focused on typeId advance round-robin across (WS 1..9, BSP order).
    const cycle1 = store.launchFromRibbon("mock-notes:doc", { stageRect });
    assert.equal(cycle1?.windowId, note3.windowId);
    assert.equal(store.getActiveWorkspaceId(), 3);

    const cycle2 = store.launchFromRibbon("mock-notes:doc", { stageRect });
    assert.equal(cycle2?.windowId, note4.windowId);
    assert.equal(store.getActiveWorkspaceId(), 4);

    const cycle3 = store.launchFromRibbon("mock-notes:doc", { stageRect });
    assert.equal(cycle3?.windowId, note1.windowId);
    assert.equal(store.getActiveWorkspaceId(), 1);

    const cycle4 = store.launchFromRibbon("mock-notes:doc", { stageRect });
    assert.equal(cycle4?.windowId, note2.windowId);
    assert.equal(store.getActiveWorkspaceId(), 1);

    // 6. Unfocused entry from a workspace with NO matching windows picks global MRU across workspaces.
    store.switchWorkspace(3); // note3 becomes active focused window globally.
    store.switchWorkspace(2); // empty workspace 2.
    const globalMruPick = store.launchFromRibbon("mock-notes:doc", { stageRect });
    assert.equal(
        globalMruPick?.windowId,
        note3.windowId,
        "plain click from workspace without matches must return to global MRU matching window"
    );
    assert.equal(store.getActiveWorkspaceId(), 3);

    // Subsequent click advances deterministically instead of ping-ponging.
    const afterGlobalMru = store.launchFromRibbon("mock-notes:doc", { stageRect });
    assert.equal(afterGlobalMru?.windowId, note4.windowId);
    assert.equal(store.getActiveWorkspaceId(), 4);

    // 7. Hydrated store returns to the restored active window on switch-away, and breaks equal
    // recency ties (when hydrated on a workspace with no matching window) by Workspace 1..9 BSP order.
    const snapshotOnWs4 = store.serializeState();
    const hydratedFromWs4 = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    assert.equal(hydratedFromWs4.hydrateState(snapshotOnWs4), true);
    hydratedFromWs4.switchWorkspace(5);
    const hydratedActiveReturn = hydratedFromWs4.launchFromRibbon("mock-notes:doc", { stageRect });
    assert.equal(
        hydratedActiveReturn?.windowId,
        note4.windowId,
        "hydrated store must return to the restored focused window after switching to an empty workspace"
    );
    assert.equal(hydratedFromWs4.getActiveWorkspaceId(), 4);

    const snapshotOnWs5 = { ...snapshotOnWs4, activeWorkspaceId: 5 };
    const hydratedFromWs5 = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    assert.equal(hydratedFromWs5.hydrateState(snapshotOnWs5), true);
    const hydratedTieBreak = hydratedFromWs5.launchFromRibbon("mock-notes:doc", { stageRect });
    assert.equal(
        hydratedTieBreak?.windowId,
        note1.windowId,
        "hydrated store with no prior matching focus sequence must fall back to Workspace 1 BSP first"
    );
    assert.equal(hydratedFromWs5.getActiveWorkspaceId(), 1);

    // 8. Closing and moving windows mid-cycle preserves moved-window global recency and updates traversal.
    store.focusWindow(note3.windowId, { switchWorkspace: true });
    store.moveWindowToWorkspace(note3.windowId, 2, { follow: false, stageRect });
    store.switchWorkspace(5);
    const movedMruPick = store.launchFromRibbon("mock-notes:doc", { stageRect });
    assert.equal(
        movedMruPick?.windowId,
        note3.windowId,
        "moving a recently focused window with follow: false must preserve its global recency"
    );
    assert.equal(store.getActiveWorkspaceId(), 2);

    store.closeWindow(note2.windowId);
    store.focusWindow(note1.windowId, { switchWorkspace: true });
    const afterMutation1 = store.launchFromRibbon("mock-notes:doc", { stageRect });
    assert.equal(afterMutation1?.windowId, note3.windowId);
    assert.equal(store.getActiveWorkspaceId(), 2);
    const afterMutation2 = store.launchFromRibbon("mock-notes:doc", { stageRect });
    assert.equal(afterMutation2?.windowId, note4.windowId);
    assert.equal(store.getActiveWorkspaceId(), 4);

    // 9. Singleton ignores forceNew and never spawns a second window.
    const log1 = store.launchFromRibbon("mock-logs:viewer", { stageRect });
    assert.ok(log1);
    store.switchWorkspace(5);
    const logForced = store.launchFromRibbon("mock-logs:viewer", { forceNew: true, stageRect });
    assert.equal(logForced?.windowId, log1.windowId);
    assert.equal(store.getActiveWorkspaceId(), log1.workspaceId);
    assert.equal(store.getWindowCountByType("mock-logs:viewer"), 1);
});

test("ribbon bar forwards ctrlKey as forceNew, updates multi-window tooltip, and drag controller ignores Ctrl+pointerdown", () => {
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject();
    const ribbonContainer = documentObject.createElement("aside");
    const actionsHost = documentObject.createElement("div");
    actionsHost.id = "tile-ribbon-actions";
    const bottomHost = documentObject.createElement("div");
    bottomHost.id = "tile-ribbon-bottom-plugins";
    ribbonContainer.append(actionsHost, bottomHost);
    documentObject.body.appendChild(ribbonContainer);

    const store = createWorkspaceStore({ windowTypes: SAMPLE_TYPES });
    /** @type {Array<{ forceNew: boolean, typeId: string }>} */
    const launches = [];
    let reorders = 0;
    const ribbon = createRibbonBar({
        container: ribbonContainer,
        documentObject,
        globalObject,
        onLaunchPlugin: (typeId, launchOptions) => {
            launches.push({
                forceNew: Boolean(launchOptions?.forceNew),
                typeId,
            });
        },
        onOpenFastSwitcher: () => {},
        onReorderItems: () => {
            reorders += 1;
        },
        store,
    });

    try {
        ribbon.render({ ribbonActions: [], ribbonBottomActions: [], ribbonOrder: [] });
        const notesBtn = actionsHost.querySelector('[data-type-id="mock-notes:doc"]');
        const logsBtn = actionsHost.querySelector('[data-type-id="mock-logs:viewer"]');
        assert.ok(notesBtn && logsBtn);

        assert.equal(
            notesBtn.title,
            "Notes (click to focus or open; Ctrl+Click for new window)"
        );
        assert.equal(
            logsBtn.title,
            "Diagnostic logs (single window; click to focus or open)"
        );

        notesBtn.dispatchEvent({ ctrlKey: false, type: "click" });
        notesBtn.dispatchEvent({ ctrlKey: true, type: "click" });
        assert.deepEqual(launches, [
            { forceNew: false, typeId: "mock-notes:doc" },
            { forceNew: true, typeId: "mock-notes:doc" },
        ]);

        // Holding Ctrl during pointerdown + pointermove >= 6px must not start a ribbon drag or suppress click.
        launches.length = 0;
        notesBtn.setBoundingRect({ bottom: 32, height: 32, left: 6, right: 38, top: 0, width: 32 });
        logsBtn.setBoundingRect({ bottom: 72, height: 32, left: 6, right: 38, top: 40, width: 32 });
        notesBtn.dispatchEvent({
            button: 0,
            clientX: 20,
            clientY: 16,
            ctrlKey: true,
            pointerId: 7,
            type: "pointerdown",
        });
        globalObject.dispatchEvent({
            clientX: 20,
            clientY: 64,
            ctrlKey: true,
            pointerId: 7,
            type: "pointermove",
        });
        assert.equal(
            documentObject.body.classList.contains("tile-is-dragging"),
            false,
            "Ctrl+pointerdown must not activate ribbon drag reordering"
        );
        globalObject.dispatchEvent({
            clientX: 20,
            clientY: 64,
            ctrlKey: true,
            pointerId: 7,
            type: "pointerup",
        });
        assert.equal(reorders, 0);
        notesBtn.dispatchEvent({ ctrlKey: true, type: "click" });
        assert.deepEqual(launches, [{ forceNew: true, typeId: "mock-notes:doc" }]);
    } finally {
        ribbon.dispose();
    }
});
