// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Targeted regression tests for `frontend/shared/radial_menu.js`, `frontend/shared/radial_gesture.js`,
 * and `frontend/shared/context_menu.js`:
 * - Active radial `menuitem` button receives focus on keyboard open and Arrow navigation
 * - `onError(topic, error)` hooks report throwing `onSelect` callbacks cleanly
 * - rAF-coalesced `pointermove`, single deadline `setTimeout` dwell armed ONLY on submenu sectors
 *   (zero `setInterval`), `null` snapshot on `"none"`, and persistent center DOM node reuse
 */

import assert from "node:assert/strict";
import test from "node:test";

import { createContextMenu } from "../../frontend/shared/context_menu.js";
import { createRadialGestureState } from "../../frontend/shared/radial_gesture.js";
import { createRadialContextMenu } from "../../frontend/shared/radial_menu.js";
import { createMockDocument, createMockGlobalObject } from "./helpers/mock_dom.mjs";

test("radial_gesture skips snapshot cloning on 'none' and exposes pending dwell delay only on submenu sectors", () => {
    const gesture = createRadialGestureState({
        dwellCommitMs: 180,
        markingMode: true,
        submenuCommitDistancePx: 100,
    });

    const idleMove = gesture.handlePointerMove({
        clientX: 10,
        clientY: 10,
        nowMs: 100,
        viewportHeight: 800,
        viewportWidth: 1200,
    });
    assert.equal(idleMove.action, "none");
    assert.equal(idleMove.snapshot, null, "idle 'none' move must skip getSnapshot() cloning");

    const idleKey = gesture.handleKeyDown("z", { viewportHeight: 800, viewportWidth: 1200 });
    assert.equal(idleKey.action, "none");
    assert.equal(idleKey.snapshot, null);

    gesture.open({
        clientX: 400,
        clientY: 400,
        items: [
            { actionId: "a", label: "North Leaf" },
            {
                actionId: "b",
                children: [{ actionId: "b1", label: "Child" }],
                label: "South Sub",
            },
        ],
        markingActive: true,
        nowMs: 1000,
        viewportHeight: 800,
        viewportWidth: 1200,
    });

    // At center -> no dwell deadline armed.
    assert.equal(gesture.getPendingDwellDelayMs(1000), null);

    // Move onto North leaf (index 0, y < 400) far past threshold -> still NO dwell timer (not a submenu).
    gesture.handlePointerMove({
        clientX: 400,
        clientY: 250,
        nowMs: 1050,
        viewportHeight: 800,
        viewportWidth: 1200,
    });
    assert.equal(gesture.getPendingDwellDelayMs(1050), null);

    // Move onto South submenu (index 1, y > 400) past commit distance -> arms single deadline.
    gesture.handlePointerMove({
        clientX: 400,
        clientY: 540,
        nowMs: 1100,
        viewportHeight: 800,
        viewportWidth: 1200,
    });
    assert.equal(gesture.getPendingDwellDelayMs(1100), 180);
    assert.equal(gesture.getPendingDwellDelayMs(1150), 130);

    // Early dwell tick returns 'none' with snapshot === null.
    const earlyDwell = gesture.handleDwellTick({
        nowMs: 1150,
        viewportHeight: 800,
        viewportWidth: 1200,
    });
    assert.equal(earlyDwell.action, "none");
    assert.equal(earlyDwell.snapshot, null);

    // Dwell tick at deadline enters submenu.
    const commitDwell = gesture.handleDwellTick({
        nowMs: 1290,
        viewportHeight: 800,
        viewportWidth: 1200,
    });
    assert.equal(commitDwell.action, "enter_submenu");
    assert.equal(commitDwell.snapshot?.rings.length, 2);
});

test("radial_menu focuses active menuitem on keyboard open and Arrow navigation, rAF-coalesces moves, uses deadline timeout only on submenus, and reuses center DOM", (t) => {
    const documentObject = createMockDocument();
    /** @type {Array<() => void>} */
    const rafCallbacks = [];
    /** @type {Map<number, { delayMs: number, fn: () => void }>} */
    const pendingTimeouts = new Map();
    let intervalCalls = 0;
    let nextRafId = 1;
    let nextTimeoutId = 1;

    const globalObject = createMockGlobalObject({
        cancelAnimationFrame() {
            rafCallbacks.length = 0;
        },
        clearInterval() {},
        clearTimeout(id) {
            pendingTimeouts.delete(id);
        },
        requestAnimationFrame(cb) {
            rafCallbacks.push(cb);
            return nextRafId++;
        },
        setInterval() {
            intervalCalls += 1;
            return 999;
        },
        setTimeout(fn, delayMs) {
            const id = nextTimeoutId++;
            pendingTimeouts.set(id, { delayMs, fn });
            return id;
        },
    });
    const flushRaf = () => {
        for (const cb of rafCallbacks.splice(0, rafCallbacks.length)) {
            cb();
        }
    };

    const reportedErrors = [];
    const menu = createRadialContextMenu({
        documentObject,
        globalObject,
        isMarkingModeEnabled: () => true,
        onError: (topic, error) => reportedErrors.push({ message: String(error?.message ?? error), topic }),
    });
    t.after(() => menu.dispose());

    // 1. Keyboard open focuses first menuitem; Arrow navigation focuses newly active menuitem.
    menu.open(
        400,
        400,
        [
            {
                actionId: "act:one",
                label: "First",
                onSelect() {
                    throw new Error("boom-radial");
                },
            },
            {
                actionId: "act:two",
                children: [{ actionId: "act:sub", label: "Sub leaf" }],
                label: "Second",
            },
        ],
        "app-docs",
        { altKey: false, buttons: 0, ctrlKey: false, metaKey: false, shiftKey: false, source: "keyboard" }
    );
    const buttons = documentObject.body.querySelectorAll("button.radial-menu-node");
    assert.equal(buttons.length, 2);
    assert.equal(documentObject.activeElement === buttons[0], true, "keyboard open must focus active menuitem");

    documentObject.dispatchEvent({ key: "ArrowRight", type: "keydown" });
    assert.equal(documentObject.activeElement === buttons[1], true, "ArrowRight must move DOM focus to next menuitem");

    documentObject.dispatchEvent({ key: "ArrowLeft", type: "keydown" });
    assert.equal(documentObject.activeElement === buttons[0], true, "ArrowLeft must move DOM focus back to previous menuitem");

    // Enter executes throwing action and reports via onError.
    documentObject.dispatchEvent({ key: "Enter", type: "keydown" });
    assert.equal(menu.isOpen(), false);
    assert.equal(reportedErrors.length, 1);
    assert.equal(reportedErrors[0].topic, "radial_menu.select:act:one");
    assert.equal(reportedErrors[0].message, "boom-radial");

    // 2. Marking mode: zero setInterval; rAF-coalesced pointermove; persistent center children; deadline setTimeout ONLY on submenu.
    menu.open(
        400,
        400,
        [
            { actionId: "act:north", label: "North" },
            {
                actionId: "act:south-sub",
                children: [{ actionId: "act:child", label: "Child" }],
                label: "South Sub",
            },
        ],
        "app-docs",
        { altKey: false, buttons: 2, ctrlKey: false, metaKey: false, shiftKey: false, source: "pointer" }
    );
    assert.equal(intervalCalls, 0, "radial_menu must never use 60ms dwell setInterval");
    assert.equal(pendingTimeouts.size, 0, "no dwell timeout armed at center");

    const centerBtn = documentObject.body.querySelector("button.radial-menu-center");
    assert.ok(centerBtn);
    const initialIcon = centerBtn.querySelector(".radial-menu-center-icon");
    const initialLabel = centerBtn.querySelector(".radial-menu-center-label");
    assert.ok(initialIcon && initialLabel);

    // Burst of pointermoves coalesces into 1 rAF; hovering leaf (North) arms NO timeout and reuses center DOM.
    documentObject.dispatchEvent({ clientX: 400, clientY: 320, type: "pointermove" });
    documentObject.dispatchEvent({ clientX: 400, clientY: 250, type: "pointermove" });
    assert.equal(rafCallbacks.length, 1, "pointermove burst must coalesce into single rAF");
    flushRaf();
    assert.equal(pendingTimeouts.size, 0, "leaf sector must not arm dwell timeout");
    assert.equal(
        centerBtn.querySelector(".radial-menu-center-icon") === initialIcon,
        true,
        "center icon node must persist across hover changes"
    );
    assert.equal(
        centerBtn.querySelector(".radial-menu-center-label") === initialLabel,
        true,
        "center label node must persist across hover changes"
    );
    assert.equal(initialLabel.textContent, "North");
    assert.equal(initialLabel.hidden, false);

    // Moving back to center from leaf restores icon without replacing DOM nodes.
    documentObject.dispatchEvent({ clientX: 400, clientY: 400, type: "pointermove" });
    flushRaf();
    assert.equal(centerBtn.querySelector(".radial-menu-center-icon") === initialIcon, true);
    assert.equal(initialLabel.hidden, true);

    // Hovering submenu sector (South) past threshold arms ONE deadline setTimeout; Escape clears it.
    documentObject.dispatchEvent({ clientX: 400, clientY: 540, type: "pointermove" });
    flushRaf();
    assert.equal(pendingTimeouts.size, 1, "submenu sector past threshold must arm single deadline setTimeout");
    documentObject.dispatchEvent({ key: "Escape", type: "keydown" });
    assert.equal(pendingTimeouts.size, 0, "closing menu must clear armed dwell timeout");
});

test("classic context_menu reports throwing onSelect callbacks through onError hook", (t) => {
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject();
    const errors = [];
    const menu = createContextMenu({
        documentObject,
        globalObject,
        onError: (topic, error) => errors.push({ message: String(error?.message ?? error), topic }),
    });
    t.after(() => menu.dispose());

    menu.open(100, 100, [
        {
            actionId: "demo:fail",
            label: "Fail item",
            onSelect() {
                throw new Error("classic-boom");
            },
        },
    ]);
    const itemBtn = documentObject.body.querySelector("button.context-menu-item");
    assert.ok(itemBtn);
    itemBtn.click();
    assert.equal(menu.isOpen(), false);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].topic, "context_menu.select:demo:fail");
    assert.equal(errors[0].message, "classic-boom");
});
