// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

import {
    buildBlockReorderHandle,
    createBlockDragController,
    resolveBlockDropTarget,
} from "../../plugins/core/app-base/ui/block_drag.js";
import { createMockDocument, createMockGlobalObject, MockElement } from "./helpers/mock_dom.mjs";

function createMockDom() {
    return {
        documentObject: createMockDocument(),
        globalObject: createMockGlobalObject(),
    };
}

test("resolveBlockDropTarget maps pointer Y across all block slots and handles extreme bounds", () => {
    const metrics = [
        { height: 60, top: 100 }, // midpoint 130
        { height: 60, top: 172 }, // midpoint 202
        { height: 60, top: 244 }, // midpoint 274
        { height: 60, top: 316 }, // midpoint 346
    ];

    // Dragging index 1 upward above block 0 midpoint -> insert before index 0
    assert.deepEqual(resolveBlockDropTarget(metrics, 1, 129), {
        changed: true,
        destinationIndex: 0,
        indicatorEdge: "before",
        indicatorIndex: 0,
    });

    // Dragging index 1 within no-op slots (before itself or immediately after itself)
    assert.deepEqual(resolveBlockDropTarget(metrics, 1, 130), {
        changed: false,
        destinationIndex: 1,
        indicatorEdge: null,
        indicatorIndex: null,
    });
    assert.deepEqual(resolveBlockDropTarget(metrics, 1, 202), {
        changed: false,
        destinationIndex: 1,
        indicatorEdge: null,
        indicatorIndex: null,
    });
    assert.deepEqual(resolveBlockDropTarget(metrics, 1, 273), {
        changed: false,
        destinationIndex: 1,
        indicatorEdge: null,
        indicatorIndex: null,
    });

    // Dragging index 1 past block 2 midpoint -> insert after block 2 (destination index 2)
    assert.deepEqual(resolveBlockDropTarget(metrics, 1, 274), {
        changed: true,
        destinationIndex: 2,
        indicatorEdge: "after",
        indicatorIndex: 2,
    });

    // Dragging index 1 past last block midpoint -> insert after block 3 (destination index 3)
    assert.deepEqual(resolveBlockDropTarget(metrics, 1, 400), {
        changed: true,
        destinationIndex: 3,
        indicatorEdge: "after",
        indicatorIndex: 3,
    });

    // Dragging last block (index 3) to top (index 0) and index 2
    assert.deepEqual(resolveBlockDropTarget(metrics, 3, 50), {
        changed: true,
        destinationIndex: 0,
        indicatorEdge: "before",
        indicatorIndex: 0,
    });
    assert.deepEqual(resolveBlockDropTarget(metrics, 3, 250), {
        changed: true,
        destinationIndex: 2,
        indicatorEdge: "before",
        indicatorIndex: 2,
    });

    // Invalid and extreme inputs return clean no-op
    assert.equal(resolveBlockDropTarget([], 0, 100).changed, false);
    assert.equal(resolveBlockDropTarget([{ height: 60, top: 100 }], 0, 100).changed, false);
    assert.equal(resolveBlockDropTarget(metrics, -1, 100).changed, false);
    assert.equal(resolveBlockDropTarget(metrics, 4, 100).changed, false);
    assert.equal(resolveBlockDropTarget(metrics, 1.5, 100).changed, false);
    assert.equal(resolveBlockDropTarget(metrics, 1, Number.NaN).changed, false);
    assert.equal(resolveBlockDropTarget(metrics, 1, Number.POSITIVE_INFINITY).changed, false);
});

test("buildBlockReorderHandle renders zero-text SVG grip handle, isolates clicks, and supports keyboard arrows", () => {
    const { documentObject } = createMockDom();
    const cardElement = documentObject.createElement("section");
    cardElement.className = "block-card";

    let cardClicks = 0;
    cardElement.addEventListener("click", () => {
        cardClicks += 1;
    });

    const dragStarts = [];
    const keyboardMoves = [];
    const gutter = buildBlockReorderHandle(documentObject, {
        blockId: "blk-2",
        blockIndex: 1,
        cardElement,
        onKeyboardMove: (delta) => keyboardMoves.push(delta),
        onStartDrag: (event, card, index) => dragStarts.push({ card, clientY: event.clientY, index }),
    });
    cardElement.appendChild(gutter);

    assert.equal(gutter.className, "block-drag-gutter");
    assert.equal(cardElement.textContent, "", "SVG grip handle must not inject text into card textContent");

    const button = gutter.querySelectorAll(".block-reorder-handle")[0];
    assert.ok(button, "Expected .block-reorder-handle button inside gutter");
    assert.equal(button.type, "button");
    assert.equal(button.getAttribute("aria-label"), "Drag to reorder block");
    assert.equal(button.querySelectorAll("circle").length, 6, "Grip icon must render six dots");

    // Clicking handle or gutter must never trigger card click
    button.dispatchEvent({ type: "click" });
    gutter.dispatchEvent({ type: "click" });
    assert.equal(cardClicks, 0);

    // Right-click pointerdown must not start drag
    button.dispatchEvent({ button: 2, clientY: 180, pointerId: 1, type: "pointerdown" });
    assert.equal(dragStarts.length, 0);

    // Primary pointerdown starts drag and prevents default text selection
    const startEvent = button.dispatchEvent({
        button: 0,
        clientY: 180,
        pointerId: 1,
        type: "pointerdown",
    });
    assert.equal(startEvent.defaultPrevented, true);
    assert.deepEqual(dragStarts, [{ card: cardElement, clientY: 180, index: 1 }]);

    // Keyboard arrow shortcuts on focused handle move up and down
    button.dispatchEvent({ key: "ArrowUp", type: "keydown" });
    button.dispatchEvent({ key: "ArrowDown", type: "keydown" });
    assert.deepEqual(keyboardMoves, [-1, 1]);
});

test("createBlockDragController activates past threshold, tracks drop indicators, reorders on drop, and cancels cleanly", () => {
    const { documentObject, globalObject } = createMockDom();
    const scrollContainer = new MockElement(documentObject, "div", {
        bottom: 500,
        height: 440,
        left: 0,
        right: 1000,
        top: 60,
        width: 1000,
    });
    const stack = documentObject.createElement("div");
    stack.className = "blocks-stack";
    scrollContainer.appendChild(stack);
    documentObject.body.appendChild(scrollContainer);

    const card0 = new MockElement(documentObject, "section", {
        bottom: 160,
        height: 60,
        left: 44,
        right: 956,
        top: 100,
        width: 912,
    });
    card0.className = "block-card";
    const card1 = new MockElement(documentObject, "section", {
        bottom: 232,
        height: 60,
        left: 44,
        right: 956,
        top: 172,
        width: 912,
    });
    card1.className = "block-card";
    const card2 = new MockElement(documentObject, "section", {
        bottom: 304,
        height: 60,
        left: 44,
        right: 956,
        top: 244,
        width: 912,
    });
    card2.className = "block-card";
    stack.appendChild(card0);
    stack.appendChild(card1);
    stack.appendChild(card2);

    const reorders = [];
    const controller = createBlockDragController({
        documentObject,
        globalObject,
        scrollContainer,
    });

    try {
        // 1. Sub-threshold movement does not activate drag or call onReorder
        controller.beginDrag(
            { button: 0, clientX: 24, clientY: 130, pointerId: 1 },
            {
                blockIndex: 0,
                cardElement: card0,
                containerElement: stack,
                onReorder: (from, to) => reorders.push({ from, to }),
            }
        );
        documentObject.dispatchEvent({ clientX: 24, clientY: 132, pointerId: 1, type: "pointermove" });
        assert.equal(controller.isDragging(), false);
        assert.equal(card0.classList.contains("block-card-dragging"), false);
        documentObject.dispatchEvent({ clientX: 24, clientY: 132, pointerId: 1, type: "pointerup" });
        assert.equal(reorders.length, 0);
        assert.equal(documentObject.listenerCount(), 0);

        // 2. Drag block 0 downward past block 2 midpoint -> drops at index 2 with indicator feedback
        controller.beginDrag(
            { button: 0, clientX: 24, clientY: 130, pointerId: 2 },
            {
                blockIndex: 0,
                cardElement: card0,
                containerElement: stack,
                onReorder: (from, to) => reorders.push({ from, to }),
            }
        );
        // Unrelated secondary pointer is ignored
        documentObject.dispatchEvent({ clientX: 24, clientY: 290, pointerId: 99, type: "pointermove" });
        assert.equal(controller.isDragging(), false);

        documentObject.dispatchEvent({ clientX: 24, clientY: 290, pointerId: 2, type: "pointermove" });
        assert.equal(controller.isDragging(), true);
        assert.equal(card0.classList.contains("block-card-dragging"), true);
        assert.equal(documentObject.body.classList.contains("is-dragging-block"), true);
        assert.equal(card0.style.transform, "translateY(160px)");
        assert.equal(card2.classList.contains("block-card-drop-after"), true);

        documentObject.dispatchEvent({ clientX: 24, clientY: 290, pointerId: 2, type: "pointerup" });
        assert.deepEqual(reorders, [{ from: 0, to: 2 }]);
        assert.equal(controller.isDragging(), false);
        assert.equal(card0.classList.contains("block-card-dragging"), false);
        assert.equal(card2.classList.contains("block-card-drop-after"), false);
        assert.equal(documentObject.body.classList.contains("is-dragging-block"), false);
        assert.equal(card0.style.transform, "");
        assert.equal(documentObject.listenerCount(), 0);
        assert.equal(globalObject.listenerCount(), 0);

        // 3. Drag block 2 upward above block 0 midpoint, then press Escape -> cancels cleanly
        controller.beginDrag(
            { button: 0, clientX: 24, clientY: 274, pointerId: 3 },
            {
                blockIndex: 2,
                cardElement: card2,
                containerElement: stack,
                onReorder: (from, to) => reorders.push({ from, to }),
            }
        );
        documentObject.dispatchEvent({ clientX: 24, clientY: 110, pointerId: 3, type: "pointermove" });
        assert.equal(card0.classList.contains("block-card-drop-before"), true);
        const escapeEvent = documentObject.dispatchEvent({ key: "Escape", type: "keydown" });
        assert.equal(escapeEvent.defaultPrevented, true);
        assert.equal(controller.isDragging(), false);
        assert.equal(card0.classList.contains("block-card-drop-before"), false);
        assert.equal(card2.classList.contains("block-card-dragging"), false);
        assert.equal(reorders.length, 1);
        assert.equal(documentObject.listenerCount(), 0);

        // 4. Browser NodeList-like querySelectorAll output (without .map) works cleanly
        const originalQuerySelectorAll = stack.querySelectorAll.bind(stack);
        stack.querySelectorAll = (selector) => {
            const list = originalQuerySelectorAll(selector);
            return {
                [Symbol.iterator]: () => list[Symbol.iterator](),
                length: list.length,
            };
        };
        controller.beginDrag(
            { button: 0, clientX: 24, clientY: 274, pointerId: 4 },
            {
                blockIndex: 2,
                cardElement: card2,
                containerElement: stack,
                onReorder: (from, to) => reorders.push({ from, to }),
            }
        );
        documentObject.dispatchEvent({ clientX: 24, clientY: 110, pointerId: 4, type: "pointermove" });
        documentObject.dispatchEvent({ clientX: 24, clientY: 110, pointerId: 4, type: "pointerup" });
        assert.deepEqual(reorders[1], { from: 2, to: 0 });
    } finally {
        controller.dispose();
    }
});

test("createBlockDragController measures card and scroll bounds once on drag activation and tracks scrollTop delta without layout thrashing", () => {
    const { documentObject, globalObject } = createMockDom();
    let scrollRectCalls = 0;
    const scrollContainer = new MockElement(documentObject, "div", {
        bottom: 600,
        height: 520,
        left: 0,
        right: 1000,
        top: 80,
        width: 1000,
    });
    const baseScrollRect = scrollContainer.getBoundingClientRect.bind(scrollContainer);
    scrollContainer.getBoundingClientRect = () => {
        scrollRectCalls += 1;
        return baseScrollRect();
    };
    scrollContainer.clientHeight = 520;
    scrollContainer.scrollHeight = 1400;
    scrollContainer.scrollTop = 0;

    const stack = new MockElement(documentObject, "div");
    const cardRectCalls = [0, 0, 0, 0];
    const cards = [0, 1, 2, 3].map((index) => {
        const top = 100 + index * 72;
        const card = new MockElement(documentObject, "section", {
            bottom: top + 60,
            height: 60,
            left: 44,
            right: 956,
            top,
            width: 912,
        });
        card.className = "block-card";
        const baseRect = card.getBoundingClientRect.bind(card);
        card.getBoundingClientRect = () => {
            cardRectCalls[index] += 1;
            return baseRect();
        };
        stack.appendChild(card);
        return card;
    });

    const reorders = [];
    const controller = createBlockDragController({
        documentObject,
        globalObject,
        scrollContainer,
    });

    try {
        controller.beginDrag(
            { button: 0, clientX: 24, clientY: 130, pointerId: 7 },
            {
                blockIndex: 0,
                cardElement: cards[0],
                containerElement: stack,
                onReorder: (from, to) => reorders.push({ from, to }),
            }
        );

        // Sub-threshold movement must not measure sibling cards.
        documentObject.dispatchEvent({ clientX: 24, clientY: 132, pointerId: 7, type: "pointermove" });
        assert.deepEqual(cardRectCalls, [0, 0, 0, 0]);
        assert.equal(scrollRectCalls, 0);

        // First move crossing threshold measures all cards and scroll container once.
        documentObject.dispatchEvent({ clientX: 24, clientY: 185, pointerId: 7, type: "pointermove" });
        assert.equal(controller.isDragging(), true);
        assert.deepEqual(cardRectCalls, [1, 1, 1, 1]);
        assert.equal(scrollRectCalls, 1);

        // Subsequent pointermoves (including while scrollTop advances) must NOT re-read getBoundingClientRect.
        documentObject.dispatchEvent({ clientX: 24, clientY: 215, pointerId: 7, type: "pointermove" });
        documentObject.dispatchEvent({ clientX: 24, clientY: 230, pointerId: 7, type: "pointermove" });
        // Scroll down by 144px: viewport Y=230 now corresponds to original document Y=374 (past card 3 midpoint 346).
        scrollContainer.scrollTop = 144;
        documentObject.dispatchEvent({ clientX: 24, clientY: 230, pointerId: 7, type: "pointermove" });
        assert.equal(cards[3].classList.contains("block-card-drop-after"), true);

        documentObject.dispatchEvent({ clientX: 24, clientY: 230, pointerId: 7, type: "pointerup" });
        assert.deepEqual(reorders, [{ from: 0, to: 3 }]);
        assert.deepEqual(
            cardRectCalls,
            [1, 1, 1, 1],
            "block card getBoundingClientRect must run only once per drag session"
        );
        assert.equal(
            scrollRectCalls,
            1,
            "scrollContainer getBoundingClientRect must run only once per drag session"
        );
    } finally {
        controller.dispose();
    }
});
