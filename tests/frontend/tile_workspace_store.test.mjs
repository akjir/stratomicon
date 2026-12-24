// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

import { createWorkspaceStore } from "../../frontend/workspace_store.js";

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
