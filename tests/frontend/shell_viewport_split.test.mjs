// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Unit and integration tests for App Shell vertical viewport split, pane focus,
 * split divider resizing, dual titlebar tab strips, and pointer tab drag-and-drop.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { mountApp } from "../../frontend/app.js";
import { createShellTabDragController, resolveTabDropTarget } from "../../frontend/shell_tab_drag.js";
import { createShellViewportController } from "../../frontend/shell_viewport.js";
import {
    clampSplitRatio,
    createViewportSplitResizeController,
    DEFAULT_SPLIT_RATIO,
    MAX_SPLIT_RATIO,
    MIN_SPLIT_RATIO,
} from "../../frontend/viewport_split_resize.js";
import {
    createMockDocumentFromIndexHtml,
    createMockGlobalObject,
    flushMicrotasks,
} from "./helpers/mock_dom.mjs";
import { createSandboxTestHarness, settleSandboxMessages } from "./helpers/sandbox_bridge.mjs";
import { createSkeletonTransport } from "./helpers/shell_harness.mjs";

test("clampSplitRatio enforces ratio and minimum pane width bounds across extreme inputs", () => {
    assert.equal(clampSplitRatio(Number.NaN, 1000), DEFAULT_SPLIT_RATIO);
    assert.equal(clampSplitRatio(Number.POSITIVE_INFINITY, 1000), DEFAULT_SPLIT_RATIO);
    assert.equal(clampSplitRatio(0.05, 1000), MIN_SPLIT_RATIO);
    assert.equal(clampSplitRatio(0.95, 1000), MAX_SPLIT_RATIO);
    assert.equal(clampSplitRatio(0.5, 1000), 0.5);

    // On a 500px container with 200px minimum pane width, allowed ratio shrinks to [0.4, 0.6].
    assert.equal(clampSplitRatio(0.25, 500), 0.4);
    assert.equal(clampSplitRatio(0.75, 500), 0.6);

    // On a very narrow container (< 2 * min pane width), clamp settles cleanly at 0.5.
    assert.equal(clampSplitRatio(0.2, 300), DEFAULT_SPLIT_RATIO);
    assert.equal(clampSplitRatio(0.8, 300), DEFAULT_SPLIT_RATIO);
});

test("createViewportSplitResizeController supports drag, Escape cancel, keyboard arrows, reset, and leak-free dispose", () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const globalObject = createMockGlobalObject();
    const appShell = documentObject.getElementById("app-shell");
    const viewportHost = documentObject.getElementById("viewport-host");
    const handle = documentObject.getElementById("viewport-split-resize-handle");
    assert.ok(handle, "index.html must define #viewport-split-resize-handle");

    viewportHost._rect = { bottom: 800, height: 760, left: 300, right: 1300, top: 40, width: 1000 };
    let splitOpen = true;
    const controller = createViewportSplitResizeController({
        documentObject,
        elements: {
            appShell,
            viewportHost,
            viewportSplitResizeHandle: handle,
        },
        globalObject,
        isSplit: () => splitOpen,
    });

    try {
        assert.equal(controller.getRatio(), DEFAULT_SPLIT_RATIO);
        assert.equal(appShell.style.getPropertyValue("--viewport-split-ratio"), "0.5");
        assert.equal(handle.getAttribute("aria-valuenow"), "50");

        // Drag divider +150px on 1000px container -> ratio 0.65.
        handle.dispatchEvent({ button: 0, clientX: 800, pointerId: 7, type: "pointerdown" });
        documentObject.dispatchEvent({ clientX: 950, pointerId: 7, type: "pointermove" });
        documentObject.dispatchEvent({ clientX: 950, pointerId: 7, type: "pointerup" });
        assert.equal(controller.getRatio(), 0.65);
        assert.equal(appShell.style.getPropertyValue("--viewport-split-ratio"), "0.65");
        assert.equal(handle.getAttribute("aria-valuenow"), "65");

        // Start drag and press Escape -> restores ratio 0.65.
        handle.dispatchEvent({ button: 0, clientX: 950, pointerId: 8, type: "pointerdown" });
        documentObject.dispatchEvent({ clientX: 700, pointerId: 8, type: "pointermove" });
        assert.equal(controller.getRatio(), 0.4);
        documentObject.dispatchEvent({ key: "Escape", type: "keydown" });
        assert.equal(controller.getRatio(), 0.65);

        // Keyboard Home / End / ArrowLeft / Enter reset.
        handle.dispatchEvent({ key: "Home", type: "keydown" });
        assert.equal(controller.getRatio(), MIN_SPLIT_RATIO);
        handle.dispatchEvent({ key: "End", type: "keydown" });
        assert.equal(controller.getRatio(), MAX_SPLIT_RATIO);
        handle.dispatchEvent({ key: "Enter", type: "keydown" });
        assert.equal(controller.getRatio(), DEFAULT_SPLIT_RATIO);
        handle.dispatchEvent({ key: "ArrowRight", shiftKey: true, type: "keydown" });
        assert.ok(controller.getRatio() > DEFAULT_SPLIT_RATIO);
        handle.dispatchEvent({ type: "dblclick" });
        assert.equal(controller.getRatio(), DEFAULT_SPLIT_RATIO);

        splitOpen = false;
        handle.dispatchEvent({ key: "ArrowRight", type: "keydown" });
        assert.equal(controller.getRatio(), DEFAULT_SPLIT_RATIO, "closed split must ignore resize");
    } finally {
        controller.dispose();
    }

    assert.equal(handle.listenerCount(), 0, "dispose must remove resize handle listeners");
    assert.equal(globalObject.listenerCount(), 0, "dispose must remove window resize listeners");
});

test("resolveTabDropTarget resolves within-pane reorder, cross-pane drop, and unsplit right-edge split", () => {
    const leftStripBounds = { bottom: 38, left: 300, right: 800, top: 0 };
    const rightStripBounds = { bottom: 38, left: 800, right: 1300, top: 0 };
    const leftPaneBounds = { bottom: 800, left: 300, right: 800, top: 38 };
    const rightPaneBounds = { bottom: 800, left: 800, right: 1300, top: 38 };
    const leftTabs = [
        { bottom: 38, id: "tab-1", index: 0, left: 310, right: 430, top: 4 },
        { bottom: 38, id: "tab-2", index: 1, left: 432, right: 552, top: 4 },
    ];
    const rightTabs = [
        { bottom: 38, id: "tab-3", index: 0, left: 810, right: 930, top: 4 },
    ];

    // 1. Reorder tab-1 after tab-2 inside left strip.
    const reorder = resolveTabDropTarget({
        leftPaneBounds,
        leftStripBounds,
        leftTabs,
        pointerX: 540,
        pointerY: 20,
        rightPaneBounds,
        rightStripBounds,
        rightTabs,
        sourceIndex: 0,
        sourcePaneId: "left",
        sourceTabCount: 2,
        sourceTabId: "tab-1",
        split: true,
        splittable: true,
    });
    assert.equal(reorder.changed, true);
    assert.equal(reorder.targetPaneId, "left");
    assert.equal(reorder.targetIndex, 2);

    // 2. Move tab-1 from left strip to before tab-3 in right strip.
    const crossStrip = resolveTabDropTarget({
        leftPaneBounds,
        leftStripBounds,
        leftTabs,
        pointerX: 830,
        pointerY: 20,
        rightPaneBounds,
        rightStripBounds,
        rightTabs,
        sourceIndex: 0,
        sourcePaneId: "left",
        sourceTabCount: 2,
        sourceTabId: "tab-1",
        split: true,
        splittable: true,
    });
    assert.equal(crossStrip.changed, true);
    assert.equal(crossStrip.targetPaneId, "right");
    assert.equal(crossStrip.targetIndex, 0);

    // 3. Move tab-3 from right strip onto left viewport pane body.
    const ontoLeftPane = resolveTabDropTarget({
        leftPaneBounds,
        leftStripBounds,
        leftTabs,
        pointerX: 500,
        pointerY: 300,
        rightPaneBounds,
        rightStripBounds,
        rightTabs,
        sourceIndex: 0,
        sourcePaneId: "right",
        sourceTabCount: 1,
        sourceTabId: "tab-3",
        split: true,
        splittable: true,
    });
    assert.equal(ontoLeftPane.changed, true);
    assert.equal(ontoLeftPane.targetPaneId, "left");
    assert.equal(ontoLeftPane.targetIndex, 2);
    assert.equal(ontoLeftPane.dropArea, "pane");

    // 4. Unsplit splittable viewport with 2 tabs: dropping on right half triggers right split.
    const fullViewportBounds = { bottom: 800, left: 300, right: 1300, top: 38 };
    const splitDrop = resolveTabDropTarget({
        leftPaneBounds: fullViewportBounds,
        leftStripBounds: { bottom: 38, left: 300, right: 1300, top: 0 },
        leftTabs,
        pointerX: 1120,
        pointerY: 260,
        rightPaneBounds: null,
        rightStripBounds: null,
        rightTabs: [],
        sourceIndex: 1,
        sourcePaneId: "left",
        sourceTabCount: 2,
        sourceTabId: "tab-2",
        split: false,
        splittable: true,
    });
    assert.equal(splitDrop.changed, true);
    assert.equal(splitDrop.targetPaneId, "right");
    assert.equal(splitDrop.targetIndex, 0);
    assert.equal(splitDrop.triggersSplit, true);

    // 5. Unsplit viewport with only 1 tab cannot move its sole tab to right split.
    const soleTabDrop = resolveTabDropTarget({
        leftPaneBounds: fullViewportBounds,
        leftStripBounds: { bottom: 38, left: 300, right: 1300, top: 0 },
        leftTabs: [leftTabs[0]],
        pointerX: 1120,
        pointerY: 260,
        rightPaneBounds: null,
        rightStripBounds: null,
        rightTabs: [],
        sourceIndex: 0,
        sourcePaneId: "left",
        sourceTabCount: 1,
        sourceTabId: "tab-1",
        split: false,
        splittable: true,
    });
    assert.equal(soleTabDrop.changed, false);

    // 6. Extreme NaN pointer coordinates return unchanged safely.
    const invalidCoords = resolveTabDropTarget({
        leftPaneBounds,
        leftStripBounds,
        leftTabs,
        pointerX: Number.NaN,
        pointerY: 20,
        rightPaneBounds,
        rightStripBounds,
        rightTabs,
        sourceIndex: 0,
        sourcePaneId: "left",
        sourceTabCount: 2,
        sourceTabId: "tab-1",
        split: true,
        splittable: true,
    });
    assert.equal(invalidCoords.changed, false);
});

test("App Shell manages plugin-controlled vertical viewport split, pane focus, dual tabs, tab dragging, and clean teardown", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const globalObject = createMockGlobalObject();
    const mountLog = [];
    const unmountLog = [];
    const focusLog = [];
    const splitEvents = [];
    const focusEvents = [];
    const tabActions = [];
    let splitShellApi = null;
    let nonSplitShellApi = null;

    const pluginModules = new Map([
        [
            "mock-plugin://dual-stage/ui/dual.js",
            {
                activate(context) {
                    splitShellApi = context.shell;
                    const paneState = {
                        left: {
                            activeTabId: "t-left-1",
                            tabs: [
                                { id: "t-left-1", title: "Left alpha" },
                                { id: "t-left-2", title: "Left beta" },
                            ],
                        },
                        right: {
                            activeTabId: "t-right-1",
                            tabs: [{ id: "t-right-1", title: "Right gamma" }],
                        },
                    };
                    const pushTabs = () => {
                        context.shell.setTabsState({
                            onActivate(paneId, tabId) {
                                tabActions.push({ kind: "activate", paneId, tabId });
                                paneState[paneId].activeTabId = tabId;
                                pushTabs();
                            },
                            onClose(paneId, tabId) {
                                tabActions.push({ kind: "close", paneId, tabId });
                            },
                            onContextMenu(paneId, tabId) {
                                tabActions.push({ kind: "contextmenu", paneId, tabId });
                            },
                            onMoveTab(request) {
                                tabActions.push({ kind: "move", ...request });
                            },
                            onNewTab(paneId) {
                                tabActions.push({ kind: "new", paneId });
                            },
                            panes: context.shell.isViewportSplit()
                                ? { left: paneState.left, right: paneState.right }
                                : { left: paneState.left, right: null },
                        });
                    };

                    const disposers = [
                        context.shell.on("viewport:split-changed", (payload) => {
                            splitEvents.push(payload);
                        }),
                        context.shell.on("viewport:focus-changed", (payload) => {
                            focusEvents.push(payload);
                        }),
                        context.shell.registerViewport({
                            default: true,
                            id: "dual-workspace",
                            mount({ container, paneId }) {
                                mountLog.push(paneId);
                                const marker = documentObject.createElement("div");
                                marker.className = `dual-pane-${paneId}`;
                                marker.textContent = `Pane ${paneId}`;
                                container.replaceChildren(marker);
                                pushTabs();
                                return () => {
                                    unmountLog.push(paneId);
                                    container.replaceChildren();
                                };
                            },
                            onFocusPane(paneId) {
                                focusLog.push(paneId);
                            },
                            order: 10,
                            splittable: true,
                            tabs: true,
                            title: "Dual workspace",
                        }),
                    ];
                    return {
                        dispose() {
                            disposers.forEach((dispose) => dispose());
                        },
                    };
                },
            },
        ],
        [
            "mock-plugin://single-stage/ui/single.js",
            {
                activate(context) {
                    nonSplitShellApi = context.shell;
                    const disposeViewport = context.shell.registerViewport({
                        default: false,
                        id: "single-only",
                        mount({ container, paneId }) {
                            mountLog.push(`single:${paneId}`);
                            const marker = documentObject.createElement("div");
                            marker.textContent = `Single ${paneId}`;
                            container.replaceChildren(marker);
                            return () => {
                                unmountLog.push(`single:${paneId}`);
                            };
                        },
                        order: 20,
                        splittable: false,
                        tabs: false,
                        title: "Single only",
                    });
                    return { dispose: disposeViewport };
                },
            },
        ],
    ]);

    let nonSplitContext = null;
    const harness = createSandboxTestHarness({
        baseGlobal: globalObject,
        modulesByPluginId: {
            "single-stage": {
                activate(context) {
                    if (nonSplitContext === null) {
                        nonSplitContext = context;
                    }
                    nonSplitShellApi = context.shell;
                    return { dispose() {} };
                },
            },
        },
    });

    const transport = createSkeletonTransport({
        async listPlugins() {
            return [
                {
                    id: "dual-stage",
                    name: "Dual stage",
                    origin: "core",
                    required: true,
                    riskLevel: "medium",
                    status: "active",
                    ui: { entry: "ui/dual.js", styles: null, tagName: null },
                    uiSlots: [{ default: true, id: "dual-workspace", region: "viewport", tabs: true, title: "Dual workspace" }],
                },
                {
                    id: "single-stage",
                    name: "Single stage",
                    origin: "external",
                    required: false,
                    riskLevel: "medium",
                    status: "active",
                    ui: { entry: "ui/single.js", styles: null, tagName: null },
                    uiSlots: [
                        { default: false, id: "single-only", region: "viewport", tabs: false, title: "Single only" },
                        { id: "single-status", order: 20, region: "status_bar", title: "Single" },
                    ],
                },
            ];
        },
    });

    const app = mountApp({
        documentObject,
        fetchPluginAssetText: harness.fetchPluginAssetText,
        globalObject: harness.globalObject,
        importPluginModule: async (url) => pluginModules.get(url),
        onSandboxIframeMounted: harness.onSandboxIframeMounted,
        transport,
    });

    try {
        await app.ready;
        await settleSandboxMessages(25);

        const appShell = documentObject.getElementById("app-shell");
        const leftPane = documentObject.getElementById("viewport-pane-left");
        const rightPane = documentObject.getElementById("viewport-pane-right");
        const leftTitlebar = documentObject.getElementById("titlebar-pane-left");
        const rightTitlebar = documentObject.getElementById("titlebar-pane-right");
        const splitHandle = documentObject.getElementById("viewport-split-resize-handle");

        // Initial state: unsplit, left pane mounted and focused.
        assert.deepEqual(mountLog, ["left"]);
        assert.equal(splitShellApi.isViewportSplit(), false);
        assert.equal(splitShellApi.getFocusedViewportPane(), "left");
        assert.equal(appShell.classList.contains("viewport-split"), false);
        assert.equal(rightPane.hidden, true);
        assert.equal(rightTitlebar.hidden, true);
        assert.equal(splitHandle.hidden, true);
        assert.equal(leftPane.getAttribute("data-focused"), "true");
        assert.equal(documentObject.getElementById("tab-strip").querySelectorAll(".workspace-tab").length, 2);

        // Legacy flat setTabsState shape must be rejected (zero backwards compatibility).
        assert.throws(
            () =>
                splitShellApi.setTabsState(
                    /** @type {any} */ ({
                        activeTabId: "t-left-1",
                        tabs: [{ id: "t-left-1", title: "Legacy" }],
                    })
                ),
            /panes/i
        );

        // Reserved split/focus topics cannot be forged via shell.emit.
        assert.throws(() => splitShellApi.emit("viewport:split-changed", {}), /reserved/i);
        assert.throws(() => splitShellApi.emit("viewport:focus-changed", {}), /reserved/i);

        // Inactive external plugin cannot toggle split or change focus on active viewport over plugin-bridge/1.
        await assert.rejects(
            () => nonSplitContext.bridge.request("shell.setViewportSplit", { split: true }),
            (err) => err?.code === "unknown_method"
        );
        await assert.rejects(
            () => nonSplitContext.bridge.request("shell.setFocusedViewportPane", { paneId: "right" }),
            (err) => err?.code === "unknown_method"
        );
        assert.equal(splitShellApi.isViewportSplit(), false);

        // Active plugin opens vertical split focusing right pane -> mounts right WITHOUT unmounting left.
        assert.equal(splitShellApi.setViewportSplit(true, { focusPane: "right" }), true);
        assert.deepEqual(mountLog, ["left", "right"]);
        assert.deepEqual(unmountLog, []);
        assert.equal(splitShellApi.isViewportSplit(), true);
        assert.equal(splitShellApi.getFocusedViewportPane(), "right");
        assert.equal(appShell.classList.contains("viewport-split"), true);
        assert.equal(rightPane.hidden, false);
        assert.equal(rightTitlebar.hidden, false);
        assert.equal(splitHandle.hidden, false);
        assert.equal(rightPane.getAttribute("data-focused"), "true");
        assert.equal(leftPane.getAttribute("data-focused"), "false");
        assert.equal(rightTitlebar.classList.contains("titlebar-pane-focused"), true);
        assert.equal(leftTitlebar.classList.contains("titlebar-pane-focused"), false);
        assert.equal(documentObject.getElementById("tab-strip-right").querySelectorAll(".workspace-tab").length, 1);
        assert.equal(splitEvents.at(-1).split, true);
        assert.equal(focusEvents.at(-1).paneId, "right");
        assert.deepEqual(focusLog, ["right"]);

        // Clicking inside left pane moves focus back to left and notifies plugin.
        leftPane.dispatchEvent({ bubbles: true, button: 0, type: "mousedown" });
        assert.equal(splitShellApi.getFocusedViewportPane(), "left");
        assert.equal(leftPane.getAttribute("data-focused"), "true");
        assert.equal(rightPane.getAttribute("data-focused"), "false");
        assert.deepEqual(focusLog, ["right", "left"]);

        // Clicking close button on right pane's tab does NOT steal focus from left pane.
        const rightCloseButton = documentObject
            .getElementById("tab-strip-right")
            .querySelector(".workspace-tab-close");
        rightCloseButton.dispatchEvent({ bubbles: true, button: 0, type: "mousedown" });
        rightCloseButton.dispatchEvent({ bubbles: true, type: "click" });
        assert.equal(splitShellApi.getFocusedViewportPane(), "left");
        assert.deepEqual(tabActions.at(-1), { kind: "close", paneId: "right", tabId: "t-right-1" });

        // Clicking right '+' button focuses right pane and calls onNewTab("right").
        documentObject.getElementById("new-tab-button-right").dispatchEvent({ type: "click" });
        assert.equal(splitShellApi.getFocusedViewportPane(), "right");
        assert.deepEqual(tabActions.at(-1), { kind: "new", paneId: "right" });

        // Tab-list popover for left pane lists left tabs and routes activation to "left".
        documentObject.getElementById("tab-list-button").dispatchEvent({ type: "click" });
        const popoverItems = documentObject
            .getElementById("tab-list-popover")
            .querySelectorAll(".tab-list-item");
        assert.deepEqual(
            popoverItems.map((item) => item.textContent),
            ["Left alpha", "Left beta"]
        );
        popoverItems[1].dispatchEvent({ type: "click" });
        assert.equal(splitShellApi.getFocusedViewportPane(), "left");
        assert.deepEqual(tabActions.at(-1), { kind: "activate", paneId: "left", tabId: "t-left-2" });

        // Clicking a tab via full pointerdown -> pointerup -> click must NOT capture pointer below drag threshold and must switch tabs.
        const inactiveLeftTab = documentObject
            .getElementById("tab-strip")
            .querySelectorAll(".workspace-tab")[0];
        const inactiveLeftTitle = inactiveLeftTab.querySelector(".workspace-tab-title");
        assert.ok(inactiveLeftTitle, "workspace tab must render .workspace-tab-title inside button");

        inactiveLeftTitle.dispatchEvent({
            bubbles: true,
            button: 0,
            clientX: 350,
            clientY: 20,
            pointerId: 21,
            type: "pointerdown",
        });
        assert.deepEqual(
            inactiveLeftTab.capturedPointers,
            [],
            "pointerdown below drag threshold must not call setPointerCapture on parent .workspace-tab"
        );
        documentObject.dispatchEvent({ clientX: 352, clientY: 21, pointerId: 21, type: "pointermove" });
        assert.deepEqual(
            inactiveLeftTab.capturedPointers,
            [],
            "sub-threshold pointermove (< 6px) must not call setPointerCapture"
        );
        documentObject.dispatchEvent({ clientX: 352, clientY: 21, pointerId: 21, type: "pointerup" });
        const resolvedClickTarget =
            inactiveLeftTab.capturedPointers.length > 0 ? inactiveLeftTab : inactiveLeftTitle;
        resolvedClickTarget.dispatchEvent({ bubbles: true, type: "click" });
        assert.deepEqual(tabActions.at(-1), { kind: "activate", paneId: "left", tabId: "t-left-1" });

        // Clicking directly on .workspace-tab outside .workspace-tab-close also activates the tab.
        const secondLeftTab = documentObject
            .getElementById("tab-strip")
            .querySelectorAll(".workspace-tab")[1];
        secondLeftTab.dispatchEvent({ bubbles: true, type: "click" });
        assert.deepEqual(tabActions.at(-1), { kind: "activate", paneId: "left", tabId: "t-left-2" });

        // Pointer drag a tab from left tab strip onto right tab strip invokes onMoveTab, acquires capture only after >= 6px, and suppresses trailing click.
        leftTitlebar._rect = { bottom: 38, left: 300, right: 800, top: 0, width: 500, height: 38 };
        rightTitlebar._rect = { bottom: 38, left: 800, right: 1300, top: 0, width: 500, height: 38 };
        leftPane._rect = { bottom: 800, left: 300, right: 800, top: 38, width: 500, height: 762 };
        rightPane._rect = { bottom: 800, left: 800, right: 1300, top: 38, width: 500, height: 762 };
        const leftTabElements = documentObject.getElementById("tab-strip").querySelectorAll(".workspace-tab");
        leftTabElements[0]._rect = { bottom: 38, left: 310, right: 430, top: 4, width: 120, height: 34 };
        leftTabElements[1]._rect = { bottom: 38, left: 432, right: 552, top: 4, width: 120, height: 34 };
        const rightTabElements = documentObject
            .getElementById("tab-strip-right")
            .querySelectorAll(".workspace-tab");
        rightTabElements[0]._rect = { bottom: 38, left: 810, right: 930, top: 4, width: 120, height: 34 };

        leftTabElements[0].dispatchEvent({ button: 0, clientX: 350, clientY: 20, pointerId: 3, type: "pointerdown" });
        assert.deepEqual(leftTabElements[0].capturedPointers, []);
        documentObject.dispatchEvent({ clientX: 900, clientY: 20, pointerId: 3, type: "pointermove" });
        assert.deepEqual(leftTabElements[0].capturedPointers, [3]);
        documentObject.dispatchEvent({ clientX: 900, clientY: 20, pointerId: 3, type: "pointerup" });
        assert.deepEqual(leftTabElements[0].releasedPointers, [3]);
        assert.deepEqual(tabActions.at(-1), {
            kind: "move",
            sourcePaneId: "left",
            tabId: "t-left-1",
            targetIndex: 1,
            targetPaneId: "right",
        });

        // No-op drag (>= 6px returning to same slot) suppresses trailing click on dragged tab, while sibling tab still clicks cleanly.
        const actionCountBeforeNoopDrag = tabActions.length;
        leftTabElements[0].dispatchEvent({ button: 0, clientX: 350, clientY: 20, pointerId: 4, type: "pointerdown" });
        documentObject.dispatchEvent({ clientX: 370, clientY: 20, pointerId: 4, type: "pointermove" });
        documentObject.dispatchEvent({ clientX: 355, clientY: 20, pointerId: 4, type: "pointerup" });
        leftTabElements[0].querySelector(".workspace-tab-button").dispatchEvent({ bubbles: true, type: "click" });
        assert.equal(
            tabActions.length,
            actionCountBeforeNoopDrag,
            "trailing click after a no-op drag must be suppressed"
        );

        // Closing split unmounts only right pane and keeps left pane mounted.
        assert.equal(splitShellApi.setViewportSplit(false), true);
        assert.deepEqual(unmountLog, ["right"]);
        assert.equal(splitShellApi.isViewportSplit(), false);
        assert.equal(splitShellApi.getFocusedViewportPane(), "left");
        assert.equal(rightPane.hidden, true);
        assert.equal(rightTitlebar.hidden, true);

        // Re-open split, then switch to non-splittable external viewport: both panes unmount cleanly and split is denied.
        assert.equal(splitShellApi.setViewportSplit(true), true);
        assert.equal(await nonSplitShellApi.activateViewport("single-only"), true);
        await settleSandboxMessages(20);
        assert.deepEqual(unmountLog, ["right", "right", "left"]);
        assert.equal(splitShellApi.isViewportSplit(), false);
        assert.equal(
            splitShellApi.setViewportSplit(true),
            false,
            "non-splittable viewport must not be permitted to split"
        );
    } finally {
        app.dispose();
        await settleSandboxMessages(20);
    }
});

test("viewport mount error resets activeViewportId so ensureActiveViewport recovers, and tabs honor closable/dirty/icon/Escape/clamping", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const globalObject = createMockGlobalObject({ innerHeight: 300, innerWidth: 400 });
    const elements = {
        appShell: doc.getElementById("app-shell"),
        titlebarSurfaceTitle: doc.getElementById("titlebar-surface-title"),
        titlebarSurfaceTitleRight: doc.getElementById("titlebar-surface-title-right"),
        viewportHost: doc.getElementById("viewport-host"),
        viewportPaneLeft: doc.getElementById("viewport-pane-left"),
        viewportPaneLeftHost: doc.getElementById("viewport-pane-left-host"),
        viewportPaneRight: doc.getElementById("viewport-pane-right"),
        viewportPaneRightHost: doc.getElementById("viewport-pane-right-host"),
        viewportSplitDropOverlay: doc.getElementById("viewport-split-drop-overlay"),
        viewportSplitResizeHandle: doc.getElementById("viewport-split-resize-handle"),
    };
    const fallbackMounts = [];
    const state = {
        activeViewportId: null,
        focusedViewportPane: "left",
        tabsState: null,
        transport: null,
        viewportPaneCleanups: { left: null, right: null },
        viewportSplit: false,
        viewports: [
            {
                default: false,
                id: "broken-vp",
                mount() {
                    throw new Error("Boom during mount");
                },
                order: 10,
                origin: "external",
                pluginId: "broken-plugin",
                splittable: false,
                tabs: false,
                title: "Broken",
            },
            {
                default: true,
                id: "healthy-vp",
                mount({ container }) {
                    fallbackMounts.push("healthy");
                    container.textContent = "Healthy";
                },
                order: 20,
                origin: "core",
                pluginId: "healthy-plugin",
                splittable: false,
                tabs: false,
                title: "Healthy",
            },
        ],
    };

    const viewportController = createShellViewportController({
        documentObject: doc,
        elements,
        emit() {},
        findViewport: (id) => state.viewports.find((entry) => entry.id === id) ?? null,
        globalObject,
        renderRibbonActions() {},
        renderTabsBar() {},
        renderTitlebarSlot() {},
        state,
        syncActivePluginSurfaces() {},
    });

    assert.throws(() => viewportController.activateViewport("broken-vp"), /Boom during mount/);
    assert.equal(state.activeViewportId, null, "failed viewport mount must reset activeViewportId to null");
    viewportController.ensureActiveViewport();
    assert.equal(state.activeViewportId, "healthy-vp", "ensureActiveViewport must recover to healthy fallback");
    assert.deepEqual(fallbackMounts, ["healthy"]);
    viewportController.dispose();

    // Test ShellTabEntry fields (closable: false, dirty: true, icon) + Escape + viewport edge clamping on tab-list popover.
    const tabDoc = createMockDocumentFromIndexHtml();
    const tabGlobal = createMockGlobalObject({ innerHeight: 280, innerWidth: 360 });
    const closedTabIds = [];
    let tabsShellApi = null;
    const tabApp = mountApp({
        documentObject: tabDoc,
        globalObject: tabGlobal,
        importPluginModule: async () => ({
            activate(context) {
                tabsShellApi = context.shell;
                context.shell.registerViewport({
                    default: true,
                    id: "tabs-contract-vp",
                    mount() {
                        context.shell.setTabsState({
                            onActivate() {},
                            onClose(_pane, tabId) {
                                closedTabIds.push(tabId);
                            },
                            panes: {
                                left: {
                                    activeTabId: "pinned-tab",
                                    tabs: [
                                        {
                                            closable: false,
                                            dirty: true,
                                            icon: "file-text",
                                            id: "pinned-tab",
                                            title: "Pinned draft",
                                        },
                                        {
                                            closable: true,
                                            dirty: false,
                                            id: "normal-tab",
                                            title: "Normal",
                                        },
                                    ],
                                },
                            },
                        });
                    },
                    tabs: true,
                    title: "Tabs contract",
                });
                return { dispose() {} };
            },
        }),
        transport: createSkeletonTransport({
            async listPlugins() {
                return [
                    {
                        active: true,
                        enabled: true,
                        id: "tabs-tester",
                        name: "Tabs tester",
                        origin: "core",
                        permissions: [],
                        required: true,
                        riskLevel: "low",
                        status: "active",
                        ui: { entry: "ui/tabs.js", styles: null, tagName: null },
                        uiSlots: [{ default: true, id: "tabs-contract-vp", region: "viewport", tabs: true, title: "Tabs" }],
                        wasmMode: "none",
                    },
                ];
            },
        }),
    });

    try {
        await tabApp.ready;
        assert.ok(tabsShellApi);
        const tabs = tabDoc.getElementById("tab-strip").querySelectorAll(".workspace-tab");
        assert.equal(tabs.length, 2);

        const pinnedTab = tabs[0];
        assert.equal(pinnedTab.querySelector(".workspace-tab-close"), null, "closable: false must omit close button");
        assert.equal(pinnedTab.classList.contains("workspace-tab-dirty"), true, "dirty: true must add dirty class");
        assert.equal(pinnedTab.getAttribute("data-tab-dirty"), "true");
        const pinnedIcon = pinnedTab.querySelector(".workspace-tab-icon");
        assert.ok(pinnedIcon && pinnedIcon.tagName.toLowerCase() === "svg", "valid icon token must render SVG icon");

        // Middle-click on closable: false tab must NOT invoke onClose; normal tab MUST invoke onClose.
        pinnedTab.dispatchEvent({ button: 1, type: "auxclick" });
        assert.deepEqual(closedTabIds, []);
        tabs[1].dispatchEvent({ button: 1, type: "auxclick" });
        assert.deepEqual(closedTabIds, ["normal-tab"]);

        // Tab-list popover clamps right/bottom edges and closes on Escape.
        const tabListButton = tabDoc.getElementById("tab-list-button");
        tabListButton.setBoundingRect({ bottom: 260, height: 24, left: 330, right: 355, top: 236, width: 25 });
        const tabListPopover = tabDoc.getElementById("tab-list-popover");
        tabListPopover.setBoundingRect({ bottom: 0, height: 180, left: 0, right: 240, top: 0, width: 240 });
        tabListButton.dispatchEvent({ type: "click" });
        assert.equal(tabListPopover.hidden, false);
        const clampedLeft = Number.parseInt(tabListPopover.style.left, 10);
        const clampedTop = Number.parseInt(tabListPopover.style.top, 10);
        assert.ok(clampedLeft + 240 <= 360 - 8, `popover right edge must clamp within viewport (left=${clampedLeft})`);
        assert.ok(clampedTop + 180 <= 280 - 8, `popover bottom edge must clamp within viewport (top=${clampedTop})`);

        tabDoc.dispatchEvent({ key: "Escape", type: "keydown" });
        assert.equal(tabListPopover.hidden, true, "Escape must dismiss tab-list popover");
    } finally {
        tabApp.dispose();
    }
});

test("tab drag and viewport split resize ignore unrelated pointercancel, use passive pointermove, and batch DOM reads before writes", () => {
    const doc = createMockDocumentFromIndexHtml();
    const globalObject = createMockGlobalObject();
    const registeredOptions = [];
    const origDocAdd = doc.addEventListener.bind(doc);
    doc.addEventListener = (type, handler, opts) => {
        registeredOptions.push({ opts, type });
        return origDocAdd(type, handler, opts);
    };

    // 1. Viewport split resize: passive pointermove & unrelated pointercancel ignored.
    const viewportHost = doc.getElementById("viewport-host");
    const splitHandle = doc.getElementById("viewport-split-resize-handle");
    viewportHost._rect = { bottom: 800, height: 760, left: 0, right: 1000, top: 40, width: 1000 };
    const splitController = createViewportSplitResizeController({
        documentObject: doc,
        elements: {
            appShell: doc.getElementById("app-shell"),
            viewportHost,
            viewportSplitResizeHandle: splitHandle,
        },
        globalObject,
        isSplit: () => true,
    });
    splitHandle.dispatchEvent({ button: 0, clientX: 500, pointerId: 10, type: "pointerdown" });
    const splitMoveReg = registeredOptions.find((entry) => entry.type === "pointermove");
    assert.equal(splitMoveReg?.opts?.passive, true, "viewport split pointermove must be passive");

    doc.dispatchEvent({ clientX: 650, pointerId: 10, type: "pointermove" });
    assert.equal(splitController.getRatio(), 0.65);
    doc.dispatchEvent({ pointerId: 99, type: "pointercancel" });
    assert.equal(splitController.getRatio(), 0.65, "unrelated pointercancel must not abort split resize");
    doc.dispatchEvent({ pointerId: 10, type: "pointercancel" });
    assert.equal(splitController.getRatio(), 0.5, "matching pointercancel must abort and restore split ratio");
    splitController.dispose();

    // 2. Tab drag: passive pointermove, unrelated pointercancel ignored, DOM reads batched BEFORE ghost writes.
    registeredOptions.length = 0;
    const operationOrder = [];
    const titlebarLeft = doc.getElementById("titlebar-pane-left");
    const viewportLeft = doc.getElementById("viewport-pane-left");
    const tabStrip = doc.getElementById("tab-strip");
    titlebarLeft.getBoundingClientRect = () => {
        operationOrder.push("read");
        return { bottom: 38, height: 38, left: 0, right: 500, top: 0, width: 500 };
    };
    viewportLeft.getBoundingClientRect = () => {
        operationOrder.push("read");
        return { bottom: 800, height: 762, left: 0, right: 500, top: 38, width: 500 };
    };
    const origCreate = doc.createElement.bind(doc);
    doc.createElement = (tagName) => {
        const node = origCreate(tagName);
        let leftVal = "";
        let topVal = "";
        Object.defineProperty(node.style, "left", {
            get: () => leftVal,
            set: (val) => {
                if (node.className === "tab-drag-ghost") {
                    operationOrder.push("write-ghost");
                }
                leftVal = val;
            },
        });
        Object.defineProperty(node.style, "top", {
            get: () => topVal,
            set: (val) => {
                if (node.className === "tab-drag-ghost") {
                    operationOrder.push("write-ghost");
                }
                topVal = val;
            },
        });
        return node;
    };

    const dragController = createShellTabDragController({
        documentObject: doc,
        elements: {
            tabStrip,
            tabStripRight: doc.getElementById("tab-strip-right"),
            titlebarPaneLeft: titlebarLeft,
            titlebarPaneRight: doc.getElementById("titlebar-pane-right"),
            viewportPaneLeft: viewportLeft,
            viewportPaneRight: doc.getElementById("viewport-pane-right"),
            viewportSplitDropOverlay: doc.getElementById("viewport-split-drop-overlay"),
        },
        globalObject,
        isSplit: () => false,
        isSplittable: () => true,
    });

    const tabEl = origCreate("div");
    dragController.beginDrag(
        { button: 0, clientX: 50, clientY: 20, currentTarget: tabEl, pointerId: 42 },
        {
            onMoveTab() {},
            sourceIndex: 0,
            sourcePaneId: "left",
            sourceTabCount: 2,
            tabElement: tabEl,
            tabId: "t1",
            title: "Alpha",
        }
    );
    const dragMoveReg = registeredOptions.find((entry) => entry.type === "pointermove");
    assert.equal(dragMoveReg?.opts?.passive, true, "tab drag pointermove must be passive");

    doc.dispatchEvent({ clientX: 70, clientY: 20, pointerId: 42, type: "pointermove" });
    assert.equal(dragController.isDragging(), true);

    // Measure order on subsequent pointermove: ALL reads MUST precede ghost writes!
    operationOrder.length = 0;
    doc.dispatchEvent({ clientX: 90, clientY: 20, pointerId: 42, type: "pointermove" });
    const firstWriteIndex = operationOrder.indexOf("write-ghost");
    const lastReadIndex = operationOrder.lastIndexOf("read");
    assert.ok(firstWriteIndex > lastReadIndex && lastReadIndex >= 0, `reads must precede ghost writes: ${operationOrder.join(",")}`);

    // Unrelated pointercancel must NOT cancel active tab drag.
    doc.dispatchEvent({ pointerId: 999, type: "pointercancel" });
    assert.equal(dragController.isDragging(), true, "unrelated pointercancel must not cancel tab drag");
    doc.dispatchEvent({ pointerId: 42, type: "pointercancel" });
    assert.equal(dragController.isDragging(), false, "matching pointercancel must cancel tab drag");
    dragController.dispose();
});
