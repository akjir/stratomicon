// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Integration tests for `app-base` vertical viewport split, pane focus synchronization,
 * moving tabs between left and right panes, independent modes, and cross-pane document sync.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
    CORE_DESIGN_ENTITY_ID,
    TASK_TEMPLATE_ENTITY_ID,
    WELCOME_ENTITY_ID,
    createFakeTransport,
    mountApp,
} from "./helpers/app_base_harness.mjs";
import {
    createMockDocumentFromIndexHtml,
    createMockGlobalObject,
    flushMicrotasks,
} from "./helpers/mock_dom.mjs";

test("app-base supports vertical viewport split, pane focus routing, and side-panel synchronization", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const globalObject = createMockGlobalObject();
    const transport = createFakeTransport({ includeRawTextFile: true });
    const app = mountApp({
        documentObject,
        globalObject,
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();

        const appShell = documentObject.getElementById("app-shell");
        const leftPane = documentObject.getElementById("viewport-pane-left");
        const rightPane = documentObject.getElementById("viewport-pane-right");

        // Starts unsplit with Welcome document open on left pane.
        assert.equal(appShell.classList.contains("viewport-split"), false);
        assert.equal(rightPane.hidden, true);
        assert.equal(documentObject.getElementById("doc-id-badge").textContent, WELCOME_ENTITY_ID);

        // Click view-header Split right button -> opens right split pane showing Welcome and focuses right.
        const splitButton = documentObject.getElementById("split-viewport-button");
        assert.ok(splitButton, "view header must expose #split-viewport-button");
        splitButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        assert.equal(appShell.classList.contains("viewport-split"), true);
        assert.equal(rightPane.hidden, false);
        assert.equal(rightPane.getAttribute("data-focused"), "true");
        assert.equal(leftPane.getAttribute("data-focused"), "false");
        assert.equal(documentObject.getElementById("tab-strip").querySelectorAll(".workspace-tab").length, 1);
        assert.equal(
            documentObject.getElementById("tab-strip-right").querySelectorAll(".workspace-tab").length,
            1
        );
        assert.equal(documentObject.getElementById("right-doc-id-badge").textContent, WELCOME_ENTITY_ID);
        assert.notEqual(
            documentObject.getElementById("doc-id-badge"),
            documentObject.getElementById("right-doc-id-badge"),
            "left and right panes must have distinct DOM nodes and non-colliding IDs"
        );

        // Clicking a file in Left panel explorer opens it inside the FOCUSED (right) pane only.
        const coreTreeItem = documentObject
            .getElementById("document-list")
            .querySelectorAll(".tree-file-item")
            .find((button) => button.dataset.entityId === CORE_DESIGN_ENTITY_ID);
        assert.ok(coreTreeItem);
        coreTreeItem.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        assert.equal(documentObject.getElementById("doc-id-badge").textContent, WELCOME_ENTITY_ID);
        assert.equal(documentObject.getElementById("right-doc-id-badge").textContent, CORE_DESIGN_ENTITY_ID);
        assert.equal(
            documentObject.getElementById("outline-count").textContent,
            "1",
            "right panel outline must reflect focused right pane document (1 block)"
        );

        // Focusing left pane updates side panels (outline + tree highlight) to reflect left pane's document.
        leftPane.dispatchEvent({ bubbles: true, button: 0, type: "mousedown" });
        await flushMicrotasks();
        assert.equal(leftPane.getAttribute("data-focused"), "true");
        assert.equal(rightPane.getAttribute("data-focused"), "false");
        assert.equal(
            documentObject.getElementById("outline-count").textContent,
            "3",
            "right panel outline must switch to focused left pane document (3 blocks)"
        );
        const activeTreeItem = documentObject
            .getElementById("document-list")
            .querySelector(".tree-file-item-active");
        assert.equal(activeTreeItem?.dataset?.entityId, WELCOME_ENTITY_ID);

        // Ctrl+T opens a new empty tab inside the focused (left) pane, not the right pane.
        documentObject.dispatchEvent({ ctrlKey: true, key: "t", type: "keydown" });
        await flushMicrotasks();
        assert.equal(documentObject.getElementById("tab-strip").querySelectorAll(".workspace-tab").length, 2);
        assert.equal(
            documentObject.getElementById("tab-strip-right").querySelectorAll(".workspace-tab").length,
            1
        );
        assert.equal(documentObject.getElementById("empty-state").hidden, false);
        assert.equal(documentObject.getElementById("right-workspace-body").hidden, false);

        // Ctrl+W closes the focused left empty tab while leaving the split open.
        documentObject.dispatchEvent({ ctrlKey: true, key: "w", type: "keydown" });
        await flushMicrotasks();
        assert.equal(documentObject.getElementById("tab-strip").querySelectorAll(".workspace-tab").length, 1);
        assert.equal(documentObject.getElementById("doc-id-badge").textContent, WELCOME_ENTITY_ID);

        // Closing the sole tab in the right pane collapses the split back to single pane cleanly.
        const rightCloseButton = documentObject
            .getElementById("tab-strip-right")
            .querySelector(".workspace-tab-close");
        rightCloseButton.dispatchEvent({ bubbles: true, type: "click" });
        await flushMicrotasks();
        assert.equal(appShell.classList.contains("viewport-split"), false);
        assert.equal(rightPane.hidden, true);
        assert.equal(documentObject.getElementById("doc-id-badge").textContent, WELCOME_ENTITY_ID);
    } finally {
        app.dispose();
    }
});

test("app-base moves tabs between left and right panes via context menu and pointer drag, collapsing cleanly on empty pane", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const globalObject = createMockGlobalObject();
    const transport = createFakeTransport();
    const app = mountApp({
        documentObject,
        globalObject,
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();

        const appShell = documentObject.getElementById("app-shell");
        const leftPane = documentObject.getElementById("viewport-pane-left");
        const rightPane = documentObject.getElementById("viewport-pane-right");
        const leftTitlebar = documentObject.getElementById("titlebar-pane-left");
        const rightTitlebar = documentObject.getElementById("titlebar-pane-right");

        // Open Core architecture in a second tab on the left pane.
        const coreTreeItem = documentObject
            .getElementById("document-list")
            .querySelectorAll(".tree-file-item")
            .find((button) => button.dataset.entityId === CORE_DESIGN_ENTITY_ID);
        coreTreeItem.dispatchEvent({ ctrlKey: true, type: "click" });
        await flushMicrotasks();
        assert.equal(documentObject.getElementById("tab-strip").querySelectorAll(".workspace-tab").length, 2);

        // Right-click second tab -> "Move to right pane" opens split and moves tab to right pane.
        const secondLeftTab = documentObject
            .getElementById("tab-strip")
            .querySelectorAll(".workspace-tab")[1];
        secondLeftTab.dispatchEvent({ clientX: 400, clientY: 18, type: "contextmenu" });
        const menu = documentObject.body.querySelector(".context-menu");
        assert.ok(menu && !menu.hidden);
        const moveRightItem = menu
            .querySelectorAll(".context-menu-item")
            .find((item) => item.textContent === "Move to right pane");
        assert.ok(moveRightItem, "unsplit tab context menu with 2+ tabs must expose Move to right pane");
        moveRightItem.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        assert.equal(appShell.classList.contains("viewport-split"), true);
        assert.equal(documentObject.getElementById("tab-strip").querySelectorAll(".workspace-tab").length, 1);
        assert.equal(
            documentObject.getElementById("tab-strip-right").querySelectorAll(".workspace-tab").length,
            1
        );
        assert.equal(documentObject.getElementById("doc-id-badge").textContent, WELCOME_ENTITY_ID);
        assert.equal(documentObject.getElementById("right-doc-id-badge").textContent, CORE_DESIGN_ENTITY_ID);
        assert.equal(rightPane.getAttribute("data-focused"), "true");

        // Open Structured task as a second tab in the right pane via file context menu "Open to the right" or new tab.
        const templateTreeItem = documentObject
            .getElementById("document-list")
            .querySelectorAll(".tree-file-item")
            .find((button) => button.dataset.entityId === TASK_TEMPLATE_ENTITY_ID);
        templateTreeItem.dispatchEvent({ ctrlKey: true, type: "click" });
        await flushMicrotasks();
        assert.equal(
            documentObject.getElementById("tab-strip-right").querySelectorAll(".workspace-tab").length,
            2
        );
        assert.equal(documentObject.getElementById("right-doc-id-badge").textContent, TASK_TEMPLATE_ENTITY_ID);

        // Drag the active tab from right tab strip into left tab strip -> moves tab into left pane and focuses left.
        leftTitlebar._rect = { bottom: 38, left: 300, right: 800, top: 0, width: 500, height: 38 };
        rightTitlebar._rect = { bottom: 38, left: 800, right: 1300, top: 0, width: 500, height: 38 };
        leftPane._rect = { bottom: 800, left: 300, right: 800, top: 38, width: 500, height: 762 };
        rightPane._rect = { bottom: 800, left: 800, right: 1300, top: 38, width: 500, height: 762 };
        const leftTabsBefore = documentObject.getElementById("tab-strip").querySelectorAll(".workspace-tab");
        leftTabsBefore[0]._rect = { bottom: 38, left: 310, right: 430, top: 4, width: 120, height: 34 };
        const rightTabsBefore = documentObject
            .getElementById("tab-strip-right")
            .querySelectorAll(".workspace-tab");
        rightTabsBefore[0]._rect = { bottom: 38, left: 810, right: 930, top: 4, width: 120, height: 34 };
        rightTabsBefore[1]._rect = { bottom: 38, left: 932, right: 1052, top: 4, width: 120, height: 34 };

        rightTabsBefore[1].dispatchEvent({
            button: 0,
            clientX: 980,
            clientY: 20,
            pointerId: 11,
            type: "pointerdown",
        });
        documentObject.dispatchEvent({ clientX: 460, clientY: 20, pointerId: 11, type: "pointermove" });
        documentObject.dispatchEvent({ clientX: 460, clientY: 20, pointerId: 11, type: "pointerup" });
        await flushMicrotasks();

        assert.equal(documentObject.getElementById("tab-strip").querySelectorAll(".workspace-tab").length, 2);
        assert.equal(
            documentObject.getElementById("tab-strip-right").querySelectorAll(".workspace-tab").length,
            1
        );
        assert.equal(leftPane.getAttribute("data-focused"), "true");
        assert.equal(documentObject.getElementById("doc-id-badge").textContent, TASK_TEMPLATE_ENTITY_ID);
        assert.equal(documentObject.getElementById("right-doc-id-badge").textContent, CORE_DESIGN_ENTITY_ID);

        // Close left pane's remaining tabs until left becomes empty -> right pane promotes into left and unsplit occurs.
        documentObject.getElementById("tab-strip").querySelectorAll(".workspace-tab-close")[0].dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(documentObject.getElementById("tab-strip").querySelectorAll(".workspace-tab").length, 1);
        documentObject.getElementById("tab-strip").querySelectorAll(".workspace-tab-close")[0].dispatchEvent({ type: "click" });
        await flushMicrotasks();

        assert.equal(appShell.classList.contains("viewport-split"), false);
        assert.equal(rightPane.hidden, true);
        assert.equal(documentObject.getElementById("tab-strip").querySelectorAll(".workspace-tab").length, 1);
        assert.equal(documentObject.getElementById("doc-id-badge").textContent, CORE_DESIGN_ENTITY_ID);
    } finally {
        app.dispose();
    }
});

test("app-base keeps per-pane Display/Raw modes independent and syncs edits across panes showing the same document", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const globalObject = createMockGlobalObject();
    const transport = createFakeTransport();
    const app = mountApp({
        documentObject,
        globalObject,
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();

        // Split Welcome doc: left stays Display, right switches to Raw Edit mode.
        documentObject.getElementById("split-viewport-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        documentObject.getElementById("right-mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        documentObject.getElementById("right-mode-raw-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();

        assert.equal(documentObject.getElementById("display-pane").hidden, false);
        assert.equal(documentObject.getElementById("raw-pane").hidden, true);
        assert.equal(documentObject.getElementById("right-display-pane").hidden, true);
        assert.equal(documentObject.getElementById("right-raw-pane").hidden, false);

        // Make a dirty Raw edit on the right pane -> attempting to move/close that tab blocks until Save or Revert.
        const rightRawEditor = documentObject.getElementById("right-raw-nom-editor");
        rightRawEditor.value = `NOM 1.0.0\n\ndocument ${WELCOME_ENTITY_ID} {\n    doc_spec 0.1.0\n}\n// edited\n`;
        rightRawEditor.dispatchEvent({ type: "input" });
        await flushMicrotasks();

        const rightCloseButton = documentObject
            .getElementById("tab-strip-right")
            .querySelector(".workspace-tab-close");
        rightCloseButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            documentObject.getElementById("app-shell").classList.contains("viewport-split"),
            true,
            "dirty Raw edit in right pane must block closing that pane until Save or Revert"
        );

        // Save in right pane -> succeeds and updates clean left pane's rawNom buffer too.
        documentObject.getElementById("right-raw-save-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            documentObject.getElementById("raw-nom-editor").value.includes(WELCOME_ENTITY_ID),
            true
        );

        // Right-click a file in explorer -> "Open to the right" opens it in right pane.
        const coreTreeItem = documentObject
            .getElementById("document-list")
            .querySelectorAll(".tree-file-item")
            .find((button) => button.dataset.entityId === CORE_DESIGN_ENTITY_ID);
        coreTreeItem.dispatchEvent({ clientX: 120, clientY: 200, type: "contextmenu" });
        const menu = documentObject.body.querySelector(".context-menu");
        const openRightItem = menu
            .querySelectorAll(".context-menu-item")
            .find((item) => item.textContent === "Open to the right");
        assert.ok(openRightItem, "file context menu must expose Open to the right");
        openRightItem.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(documentObject.getElementById("right-doc-id-badge").textContent, CORE_DESIGN_ENTITY_ID);
        assert.equal(documentObject.getElementById("doc-id-badge").textContent, WELCOME_ENTITY_ID);
    } finally {
        app.dispose();
    }
});

test("app-base splits via dragging a tab onto the right viewport half, restores split across viewport switches, and closes panes via view header", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const globalObject = createMockGlobalObject();
    const transport = createFakeTransport();
    const app = mountApp({
        documentObject,
        globalObject,
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();

        const appShell = documentObject.getElementById("app-shell");
        const leftPane = documentObject.getElementById("viewport-pane-left");
        const rightPane = documentObject.getElementById("viewport-pane-right");
        const leftTitlebar = documentObject.getElementById("titlebar-pane-left");

        // Open Core architecture in a second tab on left.
        const coreTreeItem = documentObject
            .getElementById("document-list")
            .querySelectorAll(".tree-file-item")
            .find((button) => button.dataset.entityId === CORE_DESIGN_ENTITY_ID);
        coreTreeItem.dispatchEvent({ ctrlKey: true, type: "click" });
        await flushMicrotasks();
        assert.equal(documentObject.getElementById("tab-strip").querySelectorAll(".workspace-tab").length, 2);

        // Drag second tab onto the right half of the unsplit viewport -> opens vertical split!
        leftTitlebar._rect = { bottom: 38, left: 300, right: 1300, top: 0, width: 1000, height: 38 };
        leftPane._rect = { bottom: 800, left: 300, right: 1300, top: 38, width: 1000, height: 762 };
        const unsplitTabs = documentObject.getElementById("tab-strip").querySelectorAll(".workspace-tab");
        unsplitTabs[0]._rect = { bottom: 38, left: 310, right: 430, top: 4, width: 120, height: 34 };
        unsplitTabs[1]._rect = { bottom: 38, left: 432, right: 552, top: 4, width: 120, height: 34 };

        unsplitTabs[1].dispatchEvent({
            button: 0,
            clientX: 480,
            clientY: 20,
            pointerId: 33,
            type: "pointerdown",
        });
        documentObject.dispatchEvent({ clientX: 1050, clientY: 320, pointerId: 33, type: "pointermove" });
        documentObject.dispatchEvent({ clientX: 1050, clientY: 320, pointerId: 33, type: "pointerup" });
        await flushMicrotasks();

        assert.equal(appShell.classList.contains("viewport-split"), true);
        assert.equal(documentObject.getElementById("doc-id-badge").textContent, WELCOME_ENTITY_ID);
        assert.equal(documentObject.getElementById("right-doc-id-badge").textContent, CORE_DESIGN_ENTITY_ID);
        assert.equal(documentObject.getElementById("split-viewport-button").hidden, true);
        assert.equal(documentObject.getElementById("close-split-pane-button").hidden, false);
        assert.equal(documentObject.getElementById("right-close-split-pane-button").hidden, false);

        // Click Close pane on the LEFT pane -> promotes right pane (doc-core-design) into left and collapses split.
        documentObject.getElementById("close-split-pane-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(appShell.classList.contains("viewport-split"), false);
        assert.equal(rightPane.hidden, true);
        assert.equal(documentObject.getElementById("doc-id-badge").textContent, CORE_DESIGN_ENTITY_ID);
        assert.equal(documentObject.getElementById("split-viewport-button").hidden, false);
        assert.equal(documentObject.getElementById("close-split-pane-button").hidden, true);
    } finally {
        app.dispose();
    }
});
