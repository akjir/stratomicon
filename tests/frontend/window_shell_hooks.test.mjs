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

test("WindowShell flicker fixes: excludes IFRAME from lastFocusedDescendant, falls back on CSS-hidden candidate, suppresses programmatic focusin recursion, avoids double drag-zone onFocus, passes preventScroll on overlay drawer focus, syncs stale drawer view ID, and focuses B before blurring A", async (t) => {
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject({ document: documentObject });
    documentObject.defaultView = globalObject;
    /** @type {Set<object>} */
    const hiddenByCss = new Set();
    globalObject.getComputedStyle = (el) => ({
        display: hiddenByCss.has(el) ? "none" : "block",
        visibility: "visible",
    });

    const stageContainer = documentObject.createElement("div");
    documentObject.body.appendChild(stageContainer);

    const store = createWorkspaceStore({
        windowTypes: [
            {
                default: true,
                icon: "file-text",
                id: "demo:panel",
                mount({ container, windowShell }) {
                    const iframe = documentObject.createElement("iframe");
                    const hiddenBtn = documentObject.createElement("button");
                    container.append(iframe, hiddenBtn);
                    windowShell.registerDrawerView("left", {
                        default: true,
                        icon: "folder",
                        id: "valid-left",
                        mount(drawerContainer) {
                            const drawerBtn = documentObject.createElement("button");
                            drawerContainer.appendChild(drawerBtn);
                        },
                        title: "Valid left",
                    });
                },
                order: 10,
                pluginId: "demo",
                title: "Demo",
                windowMode: "multi",
            },
        ],
    });
    const winA = store.spawnWindow("demo:panel");
    const winB = store.spawnWindow("demo:panel");
    assert.ok(winA && winB);

    /** @type {string[]} */
    const onFocusCalls = [];
    const stage = createTilingStage({
        container: stageContainer,
        documentObject,
        globalObject,
        onFocusWindow: (windowId) => {
            onFocusCalls.push(windowId);
            store.focusWindow(windowId, { switchWorkspace: false });
        },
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
            gutterHitPx: 10,
            headerMode: "pinned",
            hoverFocusEnabled: false,
            outerGapPx: 6,
        }
    );

    const shellA = stage.getWindowShell(winA.windowId);
    const shellB = stage.getWindowShell(winB.windowId);
    assert.ok(shellA && shellB);

    // 1. IFRAME must never be stored in lastFocusedDescendant.
    const iframeA = shellA.root.querySelector("iframe");
    assert.ok(iframeA);
    shellA.root.dispatchEvent({ bubbles: true, target: iframeA, type: "focusin" });
    onFocusCalls.length = 0;
    shellA.focusTile();
    assert.equal(documentObject.activeElement === shellA.root, true, "focusTile must focus root instead of IFRAME");
    assert.equal(onFocusCalls.length, 0, "programmatic focusTile must suppress recursive onFocus");

    // 2. CSS-hidden lastFocusedDescendant must fall back to root.focus({ preventScroll: true }).
    const btnA = shellA.root.querySelector(".tile-window-surface button");
    assert.ok(btnA);
    btnA.focus();
    shellA.root.dispatchEvent({ bubbles: true, target: btnA, type: "focusin" });
    hiddenByCss.add(btnA);
    /** @type {unknown[]} */
    const rootFocusOpts = [];
    const origRootFocus = shellA.root.focus.bind(shellA.root);
    shellA.root.focus = (opts) => {
        rootFocusOpts.push(opts);
        origRootFocus();
    };
    shellA.focusTile();
    assert.equal(documentObject.activeElement === shellA.root, true, "CSS-hidden candidate must fall back to root");
    assert.deepEqual(rootFocusOpts, [{ preventScroll: true }]);

    // 3. Clicking .tile-window-drag-zone must invoke onFocus at most once (no duplicate bubble call).
    onFocusCalls.length = 0;
    const dragZoneB = shellB.root.querySelector(".tile-window-drag-zone");
    assert.ok(dragZoneB);
    dragZoneB.dispatchEvent({ bubbles: true, button: 0, clientX: 700, clientY: 12, type: "pointerdown" });
    assert.equal(onFocusCalls.length, 1, "drag-zone pointerdown must not double-fire onFocus");

    // 4. applyFocusChange moves focus to B BEFORE unfocusing A, and skips blurring A when activeElement already moved to B.
    shellA.focusTile();
    /** @type {string[]} */
    const order = [];
    let blurACount = 0;
    const origFocusB = shellB.focusTile.bind(shellB);
    const origSetFocusedA = shellA.setFocused.bind(shellA);
    const origRootABlur = shellA.root.blur.bind(shellA.root);
    shellA.root.blur = () => {
        blurACount += 1;
        return origRootABlur();
    };
    shellB.focusTile = () => {
        order.push("focus:B");
        return origFocusB();
    };
    shellA.setFocused = (focused) => {
        if (!focused) {
            order.push("unfocus:A");
        }
        return origSetFocusedA(focused);
    };
    const applied = stage.applyFocusChange(winA.windowId, winB.windowId, { focusNewTile: true });
    assert.equal(applied, true);
    assert.deepEqual(order, ["focus:B", "unfocus:A"]);
    assert.equal(blurACount, 0, "A must not blur after focus already landed on B");
    assert.equal(documentObject.activeElement === shellB.root, true, "focus must land on B without falling to body");

    // 5. Overlay drawer focus passes { preventScroll: true } and stale activeLeftViewId syncs via onDrawerStateChange.
    /** @type {Array<Record<string, unknown>>} */
    const drawerChanges = [];
    const narrowShell = createWindowShell({
        callbacks: {
            onClose() {},
            onDrawerStateChange: (_id, patch) => drawerChanges.push(patch),
            onFocus() {},
            onOpenActionMenu() {},
            onStartDrawerResize() {},
            onStartWindowDrag() {},
            onToggleMaximize() {},
            onUpdateMeta() {},
        },
        documentObject,
        record: {
            badge: null,
            dirty: false,
            drawerState: {
                activeBottomViewId: null,
                activeLeftViewId: "stale-removed-view",
                activeRightViewId: null,
                bottomHeightPx: 180,
                bottomOpen: false,
                leftOpen: true,
                leftWidthPx: 228,
                rightOpen: false,
                rightWidthPx: 236,
            },
            icon: "file-text",
            pluginId: "demo",
            subtitle: "",
            title: "Narrow",
            typeId: "demo:panel",
            windowId: "win-narrow",
            workspaceId: 1,
        },
    });
    t.after(() => narrowShell.dispose());
    /** @type {unknown[]} */
    const drawerFocusOpts = [];
    narrowShell.windowShellApi.registerDrawerView("left", {
        default: true,
        icon: "folder",
        id: "valid-view",
        mount(drawerContainer) {
            const input = documentObject.createElement("button");
            const origFocus = input.focus.bind(input);
            input.focus = (opts) => {
                drawerFocusOpts.push(opts);
                origFocus();
            };
            drawerContainer.appendChild(input);
        },
        title: "Valid",
    });
    assert.equal(
        drawerChanges.some((patch) => patch.activeLeftViewId === "valid-view"),
        true,
        "stale activeLeftViewId must sync back via onDrawerStateChange"
    );
    documentObject.body.appendChild(narrowShell.root);
    narrowShell.applyGeometry({ height: 500, width: 420, x: 0, y: 0 }, { headerMode: "pinned", isMaximized: false });
    const leftDrawerRoot = narrowShell.root.querySelector(".tile-drawer-left");
    assert.ok(leftDrawerRoot);
    for (const button of leftDrawerRoot.querySelectorAll("button")) {
        const origFocus = button.focus.bind(button);
        button.focus = (opts) => {
            drawerFocusOpts.push(opts);
            origFocus();
        };
    }
    narrowShell.focusTile();
    narrowShell.toggleDrawer("left", false);
    narrowShell.toggleDrawer("left", true);
    assert.equal(
        drawerFocusOpts.some((opt) => opt && typeof opt === "object" && /** @type {any} */ (opt).preventScroll === true),
        true,
        "overlay drawer focus must pass { preventScroll: true }"
    );
});
