// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Regression tests for `window_shell.js`, `window_shell_drawers.js`, `stage.js`, and `ribbon_bar.js`:
 * - `onError(topic, error)` diagnostic hooks across mount, drawer, drop, cleanup, and ribbon callbacks
 * - Zero synchronous `tabs.clientWidth` layout reflows during `applyGeometry()` / stage drag/resize frames
 */

import assert from "node:assert/strict";
import test from "node:test";

import { createRibbonBar } from "../../frontend/tiling/ribbon_bar.js";
import { createTilingStage } from "../../frontend/tiling/stage.js";
import { createWindowShell } from "../../frontend/tiling/window_shell.js";
import { createWorkspaceStore } from "../../frontend/tiling/workspace_store.js";
import { createMockDocument, createMockGlobalObject, flushMicrotasks } from "./helpers/mock_dom.mjs";

test("window_shell, window_shell_drawers, stage, and ribbon_bar report callback failures through onError", async (t) => {
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject();
    const reported = [];
    const onError = (topic, error) =>
        reported.push({ message: String(error?.message ?? error), topic });

    // 1. Window shell + drawers via stage.
    const stageContainer = documentObject.createElement("div");
    documentObject.body.appendChild(stageContainer);
    const store = createWorkspaceStore({
        windowTypes: [
            {
                default: true,
                icon: "file-text",
                id: "demo:panel",
                mount({ windowShell }) {
                    windowShell.onCaptureCloseState(() => {
                        throw new Error("capture-boom");
                    });
                    windowShell.onExternalFileDrop(() => {
                        throw new Error("drop-boom");
                    });
                    windowShell.registerDrawerView("left", {
                        default: true,
                        icon: "folder",
                        id: "bad-drawer",
                        mount() {
                            throw new Error("drawer-mount-boom");
                        },
                        title: "Bad Drawer",
                    });
                    windowShell.registerDrawerView("right", {
                        default: true,
                        icon: "search",
                        id: "ok-drawer",
                        mount() {
                            return () => Promise.reject(new Error("drawer-cleanup-async-boom"));
                        },
                        onActivate() {
                            throw new Error("drawer-activate-boom");
                        },
                        title: "Ok Drawer",
                    });
                    windowShell.setDrawerOpen("left", true);
                    windowShell.setDrawerOpen("right", true);
                    return () => {
                        throw new Error("window-cleanup-boom");
                    };
                },
                order: 10,
                pluginId: "demo",
                title: "Demo",
                windowMode: "multi",
            },
        ],
    });
    const win = store.spawnWindow("demo:panel");
    assert.ok(win);

    const stage = createTilingStage({
        container: stageContainer,
        documentObject,
        globalObject,
        onError,
        onFocusWindow() {},
        onKeyboardResizeSplit() {},
        onResetSplitRatio() {},
        onSpawnType() {},
        onStartDrawerResize() {},
        onStartGutterResize() {},
        onStartWindowDrag() {},
        onWindowAction() {},
        store,
    });
    t.after(() => stage.dispose());

    stage.reconcile(
        { height: 700, width: 1200, x: 0, y: 0 },
        {
            breakpoint: "desktop",
            effectiveMode: "tiled",
            gapPx: 6,
            gutterHitPx: 12,
            headerMode: "pinned",
            hoverFocusEnabled: false,
            outerGapPx: 6,
            ribbonPlacement: "left",
            splitWidthMultiplier: 1,
        }
    );
    const shell = stage.getWindowShell(win.windowId);
    assert.ok(shell);
    assert.equal(shell.captureCloseState(), null);
    shell.deliverExternalFileDrop({
        clientX: 10,
        clientY: 10,
        paths: ["/tmp/a.txt"],
        windowId: win.windowId,
    });
    stage.dispose();
    await flushMicrotasks();

    const topics = reported.map((entry) => entry.topic);
    assert.equal(topics.includes("drawer.mount:left:bad-drawer"), true);
    assert.equal(topics.includes("drawer.activate:right:ok-drawer"), true);
    assert.equal(topics.includes(`window.capture_close_state:demo:${win.windowId}`), true);
    assert.equal(topics.includes(`window.external_file_drop:demo:${win.windowId}`), true);
    assert.equal(topics.includes("drawer.cleanup_async:right:ok-drawer"), true);
    assert.equal(topics.includes(`window.cleanup:demo:${win.windowId}`), true);

    // 2. Ribbon bar reports throwing onClick, isActive, and ribbonVisible hooks.
    const ribbonContainer = documentObject.createElement("aside");
    const actionsDiv = documentObject.createElement("div");
    actionsDiv.id = "tile-ribbon-actions";
    const bottomDiv = documentObject.createElement("div");
    bottomDiv.id = "tile-ribbon-bottom-plugins";
    ribbonContainer.append(actionsDiv, bottomDiv);
    documentObject.body.appendChild(ribbonContainer);

    const ribbonStore = createWorkspaceStore({
        windowTypes: [
            {
                icon: "file-text",
                id: "demo:vis-throw",
                order: 10,
                pluginId: "demo",
                ribbonVisible() {
                    throw new Error("ribbon-visible-boom");
                },
                title: "Vis",
                windowMode: "multi",
            },
        ],
    });
    const ribbonErrors = [];
    const ribbon = createRibbonBar({
        container: ribbonContainer,
        documentObject,
        globalObject,
        onError: (topic, error) => ribbonErrors.push({ message: String(error?.message ?? error), topic }),
        onLaunchPlugin() {},
        onOpenFastSwitcher() {},
        store: ribbonStore,
    });
    t.after(() => ribbon.dispose());

    ribbon.render({
        ribbonActions: [
            {
                icon: "search",
                id: "boom-act",
                isActive() {
                    throw new Error("active-boom");
                },
                onClick() {
                    throw new Error("click-boom");
                },
                order: 10,
                pluginId: "demo",
                title: "Boom",
            },
        ],
    });
    const actionBtn = actionsDiv.querySelector("button.tile-ribbon-btn");
    assert.ok(actionBtn);
    actionBtn.click();

    const ribbonTopics = ribbonErrors.map((entry) => entry.topic);
    assert.equal(ribbonTopics.includes("ribbon.visible:demo:demo:vis-throw"), true);
    assert.equal(ribbonTopics.includes("ribbon.is_active:demo:boom-act"), true);
    assert.equal(ribbonTopics.includes("ribbon.action:demo:boom-act"), true);
});

test("window_shell_drawers avoids synchronous tabs.clientWidth layout reads during applyGeometry drag/resize frames", (t) => {
    const documentObject = createMockDocument();
    const store = createWorkspaceStore({
        windowTypes: [
            {
                default: true,
                icon: "file-text",
                id: "demo:multi",
                order: 10,
                pluginId: "demo",
                title: "Multi",
                windowMode: "multi",
            },
        ],
    });
    const record = store.spawnWindow("demo:multi");
    assert.ok(record);
    record.drawerState.leftOpen = true;
    record.drawerState.rightOpen = true;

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

    shell.windowShellApi.registerDrawerView("left", { icon: "folder", id: "l1", mount() {}, title: "Files" });
    shell.windowShellApi.registerDrawerView("left", { icon: "search", id: "l2", mount() {}, title: "Search" });
    shell.windowShellApi.registerDrawerView("right", { icon: "link", id: "r1", mount() {}, title: "Backlinks" });
    shell.windowShellApi.registerDrawerView("right", { icon: "link", id: "r2", mount() {}, title: "Outgoing" });

    const leftTabs = shell.root.querySelector(".tile-drawer-left .tile-drawer-tabs");
    const rightTabs = shell.root.querySelector(".tile-drawer-right .tile-drawer-tabs");
    assert.ok(leftTabs && rightTabs);

    let syncClientWidthReads = 0;
    for (const tabsEl of [leftTabs, rightTabs]) {
        Object.defineProperty(tabsEl, "clientWidth", {
            configurable: true,
            get() {
                syncClientWidthReads += 1;
                return 220;
            },
        });
    }

    // Simulate 5 drag/resize geometry frames.
    for (const width of [900, 950, 1000, 1050, 1100]) {
        shell.applyGeometry(
            { height: 700, width, x: 0, y: 0 },
            { headerMode: "pinned", isMaximized: false }
        );
    }

    assert.equal(
        syncClientWidthReads,
        0,
        "applyGeometry/syncDrawerLayoutMode must pass explicitInnerWidthPx and perform zero synchronous clientWidth reads"
    );
});
