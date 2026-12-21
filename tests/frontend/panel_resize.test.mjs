// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

import {
    clampPanelWidth,
    computeMaxPanelWidth,
    createPanelResizeController,
    DEFAULT_LEFT_PANEL_WIDTH_PX,
    DEFAULT_RIGHT_PANEL_WIDTH_PX,
    KEYBOARD_RESIZE_FAST_STEP_PX,
    KEYBOARD_RESIZE_STEP_PX,
    MAX_PANEL_WIDTH_PX,
    MIN_PANEL_WIDTH_PX,
    MIN_VIEWPORT_WIDTH_PX,
    RIBBON_WIDTH_PX,
} from "../../frontend/panel_resize.js";
import { createMockDocument, createMockGlobalObject, MockElement } from "./helpers/mock_dom.mjs";

function createMockHarness(options = {}) {
    const containerWidth = options.containerWidth ?? 1344;
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject({ innerWidth: containerWidth });
    const createSizedElement = (rectWidth = 0) =>
        new MockElement(documentObject, "div", { width: rectWidth });

    const elements = {
        appShell: createSizedElement(containerWidth),
        layoutGrid: createSizedElement(containerWidth),
        leftPanel: createSizedElement(DEFAULT_LEFT_PANEL_WIDTH_PX),
        leftPanelResizeHandle: createSizedElement(8),
        ribbon: createSizedElement(RIBBON_WIDTH_PX),
        rightPanel: createSizedElement(DEFAULT_RIGHT_PANEL_WIDTH_PX),
        rightPanelResizeHandle: createSizedElement(8),
    };

    return {
        documentObject,
        elements,
        globalObject,
        setContainerWidth(nextWidth) {
            globalObject.innerWidth = nextWidth;
            elements.layoutGrid.getBoundingClientRect = () => ({ width: nextWidth });
        },
    };
}

test("clampPanelWidth and computeMaxPanelWidth enforce exact bounds and non-finite guards", () => {
    assert.equal(clampPanelWidth(MIN_PANEL_WIDTH_PX - 1, MIN_PANEL_WIDTH_PX, 500), MIN_PANEL_WIDTH_PX);
    assert.equal(clampPanelWidth(MIN_PANEL_WIDTH_PX, MIN_PANEL_WIDTH_PX, 500), MIN_PANEL_WIDTH_PX);
    assert.equal(clampPanelWidth(MIN_PANEL_WIDTH_PX + 1, MIN_PANEL_WIDTH_PX, 500), MIN_PANEL_WIDTH_PX + 1);
    assert.equal(clampPanelWidth(499, MIN_PANEL_WIDTH_PX, 500), 499);
    assert.equal(clampPanelWidth(500, MIN_PANEL_WIDTH_PX, 500), 500);
    assert.equal(clampPanelWidth(501, MIN_PANEL_WIDTH_PX, 500), 500);
    assert.equal(clampPanelWidth(280.6, MIN_PANEL_WIDTH_PX, 500), 281);
    assert.equal(clampPanelWidth(Number.NaN, MIN_PANEL_WIDTH_PX, 500), MIN_PANEL_WIDTH_PX);
    assert.equal(clampPanelWidth(Number.POSITIVE_INFINITY, MIN_PANEL_WIDTH_PX, 500), MIN_PANEL_WIDTH_PX);

    // Wide container caps at MAX_PANEL_WIDTH_PX.
    assert.equal(computeMaxPanelWidth(1600, 264, RIBBON_WIDTH_PX), MAX_PANEL_WIDTH_PX);

    // Tighter container reserves ribbon + other open panel + MIN_VIEWPORT_WIDTH_PX.
    const expectedTightMax = 960 - RIBBON_WIDTH_PX - 264 - MIN_VIEWPORT_WIDTH_PX;
    assert.equal(computeMaxPanelWidth(960, 264, RIBBON_WIDTH_PX), expectedTightMax);

    // Closing the opposite panel frees its width up to MAX_PANEL_WIDTH_PX.
    const expectedOpenMax = Math.min(
        MAX_PANEL_WIDTH_PX,
        960 - RIBBON_WIDTH_PX - 0 - MIN_VIEWPORT_WIDTH_PX
    );
    assert.equal(computeMaxPanelWidth(960, 0, RIBBON_WIDTH_PX), expectedOpenMax);

    // Very narrow or non-finite container never produces a max below MIN_PANEL_WIDTH_PX.
    assert.equal(computeMaxPanelWidth(400, 264, RIBBON_WIDTH_PX), MIN_PANEL_WIDTH_PX);
    assert.equal(computeMaxPanelWidth(Number.NaN, 264, RIBBON_WIDTH_PX), MAX_PANEL_WIDTH_PX);
});

test("pointer drag widens panels toward center, narrows away from center, and enforces bounds symmetrically", () => {
    const harness = createMockHarness({ containerWidth: 1344 });
    let leftOpen = true;
    let rightOpen = true;

    const controller = createPanelResizeController({
        documentObject: harness.documentObject,
        elements: harness.elements,
        globalObject: harness.globalObject,
        isPanelOpen: (side) => (side === "left" ? leftOpen : rightOpen),
    });

    try {
        assert.equal(controller.getPanelWidth("left"), DEFAULT_LEFT_PANEL_WIDTH_PX);
        assert.equal(controller.getPanelWidth("right"), DEFAULT_RIGHT_PANEL_WIDTH_PX);
        assert.equal(
            harness.elements.appShell.style.getPropertyValue("--left-panel-width"),
            `${DEFAULT_LEFT_PANEL_WIDTH_PX}px`
        );
        assert.equal(
            harness.elements.appShell.style.getPropertyValue("--right-panel-width"),
            `${DEFAULT_RIGHT_PANEL_WIDTH_PX}px`
        );

        // Left panel: dragging right (toward center) widens it; dragging left (away from center) narrows it.
        harness.elements.leftPanelResizeHandle.dispatchEvent({
            button: 0,
            clientX: 302,
            pointerId: 11,
            type: "pointerdown",
        });
        assert.equal(harness.documentObject.body.classList.contains("is-resizing-panel"), true);
        assert.equal(harness.elements.leftPanelResizeHandle.classList.contains("is-resizing"), true);
        assert.deepEqual(harness.elements.leftPanelResizeHandle.capturedPointers, [11]);

        // Unrelated pointerId must be ignored during active drag.
        harness.documentObject.dispatchEvent({ clientX: 600, pointerId: 99, type: "pointermove" });
        assert.equal(controller.getPanelWidth("left"), DEFAULT_LEFT_PANEL_WIDTH_PX);

        harness.documentObject.dispatchEvent({ clientX: 382, pointerId: 11, type: "pointermove" });
        assert.equal(controller.getPanelWidth("left"), DEFAULT_LEFT_PANEL_WIDTH_PX + 80);
        assert.equal(
            harness.elements.appShell.style.getPropertyValue("--left-panel-width"),
            `${DEFAULT_LEFT_PANEL_WIDTH_PX + 80}px`
        );
        assert.equal(
            harness.elements.leftPanelResizeHandle.getAttribute("aria-valuenow"),
            String(DEFAULT_LEFT_PANEL_WIDTH_PX + 80)
        );

        // Dragging far left clamps at MIN_PANEL_WIDTH_PX.
        harness.documentObject.dispatchEvent({ clientX: 50, pointerId: 11, type: "pointermove" });
        assert.equal(controller.getPanelWidth("left"), MIN_PANEL_WIDTH_PX);

        // Dragging back right toward center and releasing commits the dragged session width.
        harness.documentObject.dispatchEvent({ clientX: 362, pointerId: 11, type: "pointermove" });
        harness.documentObject.dispatchEvent({ clientX: 362, pointerId: 11, type: "pointerup" });
        assert.equal(controller.getPanelWidth("left"), DEFAULT_LEFT_PANEL_WIDTH_PX + 60);
        assert.equal(harness.documentObject.body.classList.contains("is-resizing-panel"), false);
        assert.equal(harness.elements.leftPanelResizeHandle.classList.contains("is-resizing"), false);
        assert.deepEqual(harness.elements.leftPanelResizeHandle.releasedPointers, [11]);

        // Non-primary mouse button must not initiate a drag.
        harness.elements.rightPanelResizeHandle.dispatchEvent({
            button: 2,
            clientX: 1080,
            pointerId: 12,
            type: "pointerdown",
        });
        assert.equal(harness.documentObject.body.classList.contains("is-resizing-panel"), false);

        // Right panel: dragging left (toward center) widens it; dragging right (away from center) narrows it.
        harness.elements.rightPanelResizeHandle.dispatchEvent({
            button: 0,
            clientX: 1080,
            pointerId: 13,
            type: "pointerdown",
        });
        harness.documentObject.dispatchEvent({ clientX: 980, pointerId: 13, type: "pointermove" });
        assert.equal(controller.getPanelWidth("right"), DEFAULT_RIGHT_PANEL_WIDTH_PX + 100);
        assert.equal(
            harness.elements.appShell.style.getPropertyValue("--right-panel-width"),
            `${DEFAULT_RIGHT_PANEL_WIDTH_PX + 100}px`
        );

        harness.documentObject.dispatchEvent({ clientX: 1140, pointerId: 13, type: "pointermove" });
        assert.equal(controller.getPanelWidth("right"), DEFAULT_RIGHT_PANEL_WIDTH_PX - 60);
        harness.documentObject.dispatchEvent({ clientX: 1140, pointerId: 13, type: "pointerup" });
        assert.equal(controller.getPanelWidth("right"), DEFAULT_RIGHT_PANEL_WIDTH_PX - 60);

        // Double-click resets each panel back to its default width.
        harness.elements.leftPanelResizeHandle.dispatchEvent({ type: "dblclick" });
        harness.elements.rightPanelResizeHandle.dispatchEvent({ type: "dblclick" });
        assert.equal(controller.getPanelWidth("left"), DEFAULT_LEFT_PANEL_WIDTH_PX);
        assert.equal(controller.getPanelWidth("right"), DEFAULT_RIGHT_PANEL_WIDTH_PX);
    } finally {
        controller.dispose();
    }

    assert.equal(harness.documentObject.listenerCount(), 0);
    assert.equal(harness.globalObject.listenerCount(), 0);
    assert.equal(harness.elements.leftPanelResizeHandle.listenerCount(), 0);
    assert.equal(harness.elements.rightPanelResizeHandle.listenerCount(), 0);
});

test("Escape or blur cancels an active resize and restores prior width; keyboard arrows resize directionally", () => {
    const harness = createMockHarness({ containerWidth: 1344 });
    const controller = createPanelResizeController({
        documentObject: harness.documentObject,
        elements: harness.elements,
        globalObject: harness.globalObject,
        isPanelOpen: () => true,
    });

    try {
        controller.setPanelWidth("left", 310);
        harness.elements.leftPanel.getBoundingClientRect = () => ({ width: 310 });

        // Escape restores width from before pointerdown.
        harness.elements.leftPanelResizeHandle.dispatchEvent({
            button: 0,
            clientX: 350,
            pointerId: 5,
            type: "pointerdown",
        });
        harness.documentObject.dispatchEvent({ clientX: 470, pointerId: 5, type: "pointermove" });
        assert.equal(controller.getPanelWidth("left"), 430);
        harness.documentObject.dispatchEvent({ key: "Escape", type: "keydown" });
        assert.equal(controller.getPanelWidth("left"), 310);
        assert.equal(harness.documentObject.body.classList.contains("is-resizing-panel"), false);

        // Window blur also cancels safely and restores prior width.
        harness.elements.rightPanelResizeHandle.dispatchEvent({
            button: 0,
            clientX: 1080,
            pointerId: 6,
            type: "pointerdown",
        });
        harness.documentObject.dispatchEvent({ clientX: 960, pointerId: 6, type: "pointermove" });
        assert.equal(controller.getPanelWidth("right"), DEFAULT_RIGHT_PANEL_WIDTH_PX + 120);
        harness.globalObject.dispatchEvent({ type: "blur" });
        assert.equal(controller.getPanelWidth("right"), DEFAULT_RIGHT_PANEL_WIDTH_PX);

        // Keyboard controls on left separator: ArrowRight widens, Shift+ArrowLeft narrows, Enter resets.
        harness.elements.leftPanelResizeHandle.dispatchEvent({ key: "ArrowRight", type: "keydown" });
        assert.equal(controller.getPanelWidth("left"), 310 + KEYBOARD_RESIZE_STEP_PX);
        harness.elements.leftPanelResizeHandle.dispatchEvent({
            key: "ArrowLeft",
            shiftKey: true,
            type: "keydown",
        });
        assert.equal(
            controller.getPanelWidth("left"),
            310 + KEYBOARD_RESIZE_STEP_PX - KEYBOARD_RESIZE_FAST_STEP_PX
        );
        harness.elements.leftPanelResizeHandle.dispatchEvent({ key: "Home", type: "keydown" });
        assert.equal(controller.getPanelWidth("left"), MIN_PANEL_WIDTH_PX);
        harness.elements.leftPanelResizeHandle.dispatchEvent({ key: "End", type: "keydown" });
        assert.equal(controller.getPanelWidth("left"), MAX_PANEL_WIDTH_PX);
        harness.elements.leftPanelResizeHandle.dispatchEvent({ key: "Enter", type: "keydown" });
        assert.equal(controller.getPanelWidth("left"), DEFAULT_LEFT_PANEL_WIDTH_PX);

        // Keyboard controls on right separator: ArrowLeft widens (toward center), ArrowRight narrows.
        harness.elements.rightPanelResizeHandle.dispatchEvent({ key: "ArrowLeft", type: "keydown" });
        assert.equal(
            controller.getPanelWidth("right"),
            DEFAULT_RIGHT_PANEL_WIDTH_PX + KEYBOARD_RESIZE_STEP_PX
        );
        harness.elements.rightPanelResizeHandle.dispatchEvent({
            key: "ArrowRight",
            type: "keydown",
        });
        assert.equal(controller.getPanelWidth("right"), DEFAULT_RIGHT_PANEL_WIDTH_PX);
    } finally {
        controller.dispose();
    }
});

test("window resize clamps wide panels to preserve minimum central viewport width", () => {
    const harness = createMockHarness({ containerWidth: 1600 });
    const controller = createPanelResizeController({
        documentObject: harness.documentObject,
        elements: harness.elements,
        globalObject: harness.globalObject,
        isPanelOpen: () => true,
    });

    try {
        controller.setPanelWidth("left", 580);
        controller.setPanelWidth("right", 520);
        assert.equal(controller.getPanelWidth("left"), 580);
        assert.equal(controller.getPanelWidth("right"), 520);

        harness.setContainerWidth(1000);
        harness.globalObject.dispatchEvent({ type: "resize" });

        const combined =
            controller.getPanelWidth("left") +
            controller.getPanelWidth("right") +
            RIBBON_WIDTH_PX;
        assert.ok(
            1000 - combined >= MIN_VIEWPORT_WIDTH_PX,
            `viewport width (${1000 - combined}px) must stay >= ${MIN_VIEWPORT_WIDTH_PX}px after window shrink`
        );
    } finally {
        controller.dispose();
    }
});

test("panel resize registers passive pointermove and ignores unrelated pointercancel", () => {
    const harness = createMockHarness({ containerWidth: 1344 });
    const listenerRegistrations = [];
    const origAdd = harness.documentObject.addEventListener.bind(harness.documentObject);
    harness.documentObject.addEventListener = (type, handler, opts) => {
        listenerRegistrations.push({ opts, type });
        return origAdd(type, handler, opts);
    };

    const controller = createPanelResizeController({
        documentObject: harness.documentObject,
        elements: harness.elements,
        globalObject: harness.globalObject,
        isPanelOpen: () => true,
    });

    try {
        harness.elements.leftPanelResizeHandle.dispatchEvent({
            button: 0,
            clientX: 300,
            pointerId: 17,
            type: "pointerdown",
        });
        const moveReg = listenerRegistrations.find((entry) => entry.type === "pointermove");
        assert.equal(moveReg?.opts?.passive, true, "panel resize pointermove must be passive");

        harness.documentObject.dispatchEvent({ clientX: 360, pointerId: 17, type: "pointermove" });
        assert.equal(controller.getPanelWidth("left"), DEFAULT_LEFT_PANEL_WIDTH_PX + 60);

        harness.documentObject.dispatchEvent({ pointerId: 99, type: "pointercancel" });
        assert.equal(
            controller.getPanelWidth("left"),
            DEFAULT_LEFT_PANEL_WIDTH_PX + 60,
            "unrelated pointercancel must not cancel active panel resize"
        );

        harness.documentObject.dispatchEvent({ pointerId: 17, type: "pointercancel" });
        assert.equal(
            controller.getPanelWidth("left"),
            DEFAULT_LEFT_PANEL_WIDTH_PX,
            "matching pointercancel must cancel and restore start width"
        );
    } finally {
        controller.dispose();
    }
});
