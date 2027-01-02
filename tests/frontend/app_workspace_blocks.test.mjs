// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Integration tests for Display resting blocks, templates, drag handles, heading blocks, and scroll-fill states.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
    getBlockFieldBool,
    getBlockFieldInt,
    getBlockFieldString,
    getBlockFieldsByName,
} from "../../plugins/core/app-docs/ui/nom_ast_helpers.js";
import { autoSizeTextarea } from "../../plugins/core/app-docs/ui/views.js";
import {
    CORE_DESIGN_ENTITY_ID,
    WELCOME_ENTITY_ID,
    createFakeTransport,
    expandFileTreeFolder,
    makeBlock,
    mountApp,
} from "./helpers/app_base_harness.mjs";
import { createMockDocumentFromIndexHtml, flushMicrotasks } from "./helpers/mock_dom.mjs";

test("Notes and templates both support unlocked block add, remove, Up/Down, and pointer drag handles in Display mode", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport();
    const app = mountApp({
        documentObject,
        globalObject: { addEventListener() {}, innerHeight: 860, innerWidth: 1344, removeEventListener() {} },
        transport,
    });

    try {
        await app.ready;
        documentObject.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();

        // 1. Regular note (doc-welcome, templateId: tpl-note) allows Up/Down and pointer handles in Edit mode
        const displayBlocks = documentObject.getElementById("display-blocks");
        assert.equal(
            displayBlocks.querySelectorAll(".block-reorder-handle").length,
            3,
            "Display mode must render a reorder handle on every note block card"
        );
        assert.equal(
            displayBlocks.querySelector("[draggable]"),
            null,
            "Block reordering must use pointer handles rather than HTML5 draggable attributes"
        );

        const firstCard = displayBlocks.querySelector(".block-card");
        firstCard.querySelector(".inline-editable-cell").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const displayButtons = displayBlocks
            .querySelector(".block-card-editing")
            .querySelectorAll("button");
        const displayDownButton = displayButtons.find((button) => button.textContent === "Down");
        assert.ok(displayDownButton, "Documents must show expanded Display Down button without template lock");
        displayDownButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        assert.equal(transport.calls.saveEntity.length, 1);
        assert.deepEqual(
            transport.calls.saveEntity[0].entity.blocks.map((block) => block.id),
            ["tXt1", "pRp1", "lSt1"]
        );

        // 2. Adding a block in Display mode auto-saves on blur without a manual Save button
        documentObject.querySelector('[data-display-add-block="callout"]').dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const calloutCard = displayBlocks.querySelector(".block-card-editing");
        assert.ok(calloutCard);
        calloutCard.querySelector("textarea").dispatchEvent({
            relatedTarget: documentObject.getElementById("workspace-scroll"),
            type: "focusout",
        });
        await flushMicrotasks();
        assert.equal(transport.calls.saveEntity.length, 2);
        assert.equal(transport.calls.saveEntity[1].entity.blocks.length, 4);

        // 3. Template editing exposes reorder handles and does not claim linked-document propagation
        expandFileTreeFolder(documentObject, "templates");
        const templateButton = documentObject
            .getElementById("document-list")
            .querySelectorAll(".tree-file-item")
            .find((button) => button.textContent.includes("Structured task"));
        assert.ok(templateButton, "Template must appear in sidebar file tree");
        templateButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        assert.equal(
            displayBlocks.querySelectorAll(".block-reorder-handle").length,
            3,
            "Templates must render reorder handles for every block"
        );
        documentObject.querySelector('[data-display-add-block="callout"]').dispatchEvent({ type: "click" });
        await flushMicrotasks();
        displayBlocks.querySelector(".block-card-editing").querySelector("textarea").dispatchEvent({
            relatedTarget: documentObject.getElementById("workspace-scroll"),
            type: "focusout",
        });
        await flushMicrotasks();
        assert.equal(transport.calls.saveEntity.length, 3);
        assert.equal(
            (documentObject.querySelectorAll(".tile-toast-message").at(-1)?.textContent ?? "").includes(
                "linked document"
            ),
            false,
            "Saving a template must not report automatic propagation"
        );
    } finally {
        app.dispose();
    }
});

test("Display resting blocks show minimal content without metadata chrome and expand cleanly on click", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport();
    const app = mountApp({
        documentObject,
        globalObject: { addEventListener() {}, innerHeight: 860, innerWidth: 1344, removeEventListener() {} },
        transport,
    });

    try {
        await app.ready;
        documentObject.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const displayBlocks = documentObject.getElementById("display-blocks");
        const cards = displayBlocks.querySelectorAll(".block-card");
        assert.equal(cards.length, 3, "Default welcome document must render three block cards");

        // Resting blocks must omit headers, type pills, block ID chips, and inline add/action clutter
        assert.equal(
            displayBlocks.querySelector(".block-card-header"),
            null,
            "Resting blocks must not render header chrome"
        );
        assert.equal(
            displayBlocks.querySelector(".pill"),
            null,
            "Resting blocks must not show type badge pills"
        );
        assert.equal(
            displayBlocks.querySelector(".block-id-chip"),
            null,
            "Resting blocks must not show #blk-* ID chips"
        );
        assert.equal(
            displayBlocks.querySelector(".btn-inline-add"),
            null,
            "Resting properties block must not show Add property button"
        );
        assert.equal(
            displayBlocks.querySelector(".inline-quick-add-input"),
            null,
            "Resting list block must not show quick-add input chrome"
        );

        // Resting text block shows only its text content
        const textCard = cards[1];
        assert.equal(textCard.dataset.blockId, "tXt1");
        assert.equal(textCard.textContent.trim(), "Initial body text.");

        // Resting list checkbox still toggles immediately without entering edit mode
        const listCheckbox = cards[2].querySelector('input[type="checkbox"]');
        assert.ok(listCheckbox, "Resting list task item must keep live toggleable checkboxes");
        listCheckbox.dispatchEvent({ type: "change" });
        await flushMicrotasks();
        assert.equal(transport.calls.saveEntity.length, 1);
        assert.equal(
            getBlockFieldsByName(transport.calls.saveEntity[0].entity.blocks[2], "item")[0].arguments[1].value,
            "checked"
        );
        assert.equal(
            displayBlocks.querySelector(".block-card-editing"),
            null,
            "Toggling a resting list checkbox must stay in resting view"
        );

        // Clicking the text block opens a compact expanded edit view with Cancel/Done and no Save button
        displayBlocks.querySelector(".block-text-body").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const editingCard = displayBlocks.querySelector(".block-card-editing");
        assert.ok(editingCard, "Clicking a resting block must enter expanded edit mode");
        assert.equal(editingCard.querySelector(".pill").textContent, "Text");
        assert.equal(editingCard.querySelector(".block-id-chip").textContent, ":tXt1");
        assert.equal(
            editingCard.querySelector(".syntax-preview-strip"),
            null,
            "Expanded inline block editor must not show redundant syntax preview clutter"
        );

        const editingButtons = editingCard.querySelectorAll("button");
        assert.equal(
            editingButtons.filter((button) => button.textContent === "Cancel").length,
            1,
            "Expanded block editor must render exactly one Cancel button"
        );
        assert.equal(
            editingButtons.filter((button) => button.textContent === "Done").length,
            1,
            "Expanded block editor must render exactly one Done button"
        );
        assert.equal(
            editingButtons.filter((button) => button.textContent === "Save").length,
            0,
            "Expanded block editor must not render a manual Save button"
        );
        for (const formatLabel of ["Bold", "Italic", "Code", "Link"]) {
            assert.ok(
                editingButtons.some((button) => button.textContent === formatLabel),
                `Expanded block editor must expose ${formatLabel} formatting action`
            );
        }

        // Pressing Escape returns cleanly to minimal resting view without metadata chrome
        editingCard.querySelector("textarea").dispatchEvent({ key: "Escape", type: "keydown" });
        await flushMicrotasks();
        assert.equal(displayBlocks.querySelector(".block-card-editing"), null);
        assert.equal(displayBlocks.querySelector(".block-card-header"), null);
    } finally {
        app.dispose();
    }
});

test("Hover-reveal block drag handles reorder blocks up and down in Display mode", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport();
    const app = mountApp({
        documentObject,
        globalObject: { addEventListener() {}, innerHeight: 860, innerWidth: 1344, removeEventListener() {} },
        transport,
    });

    const assignStackedRects = (cards) => {
        cards.forEach((card, index) => {
            const top = 100 + index * 72;
            card.getBoundingClientRect = () => ({
                bottom: top + 60,
                height: 60,
                left: 60,
                right: 972,
                top,
                width: 912,
            });
        });
    };

    try {
        await app.ready;
        documentObject.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const displayBlocks = documentObject.getElementById("display-blocks");
        const initialCards = displayBlocks.querySelectorAll(".block-card");
        assert.equal(initialCards.length, 3);
        assert.equal(
            displayBlocks.querySelectorAll(".block-reorder-handle").length,
            3,
            "Display mode must render a reorder handle on every block card"
        );
        assignStackedRects(initialCards);

        // 1. Clicking a drag handle without moving must not open inline edit or trigger save
        const firstHandle = initialCards[0].querySelector(".block-reorder-handle");
        firstHandle.dispatchEvent({ button: 0, clientX: 40, clientY: 130, pointerId: 1, type: "pointerdown" });
        documentObject.body.dispatchEvent({ clientX: 40, clientY: 130, pointerId: 1, type: "pointerup" });
        firstHandle.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(displayBlocks.querySelector(".block-card-editing"), null);
        assert.equal(transport.calls.saveEntity.length, 0);

        // 2. Drag block 0 (pRp1) downward past block 2 (lSt1) -> persists [tXt1, lSt1, pRp1]
        firstHandle.dispatchEvent({ button: 0, clientX: 40, clientY: 130, pointerId: 2, type: "pointerdown" });
        documentObject.body.dispatchEvent({ clientX: 40, clientY: 295, pointerId: 2, type: "pointermove" });
        assert.equal(initialCards[0].classList.contains("block-card-dragging"), true);
        assert.equal(initialCards[2].classList.contains("block-card-drop-after"), true);
        documentObject.body.dispatchEvent({ clientX: 40, clientY: 295, pointerId: 2, type: "pointerup" });
        await flushMicrotasks();

        assert.equal(transport.calls.saveEntity.length, 1);
        assert.deepEqual(
            transport.calls.saveEntity[0].entity.blocks.map((block) => block.id),
            ["tXt1", "lSt1", "pRp1"]
        );

        // 3. Drag bottom block (pRp1, index 2) upward above top block (tXt1, index 0)
        const cardsAfterDown = displayBlocks.querySelectorAll(".block-card");
        assert.deepEqual(
            cardsAfterDown.map((card) => card.dataset.blockId),
            ["tXt1", "lSt1", "pRp1"]
        );
        assignStackedRects(cardsAfterDown);

        const bottomHandle = cardsAfterDown[2].querySelector(".block-reorder-handle");
        bottomHandle.dispatchEvent({ button: 0, clientX: 40, clientY: 274, pointerId: 3, type: "pointerdown" });
        documentObject.body.dispatchEvent({ clientX: 40, clientY: 112, pointerId: 3, type: "pointermove" });
        assert.equal(cardsAfterDown[0].classList.contains("block-card-drop-before"), true);
        documentObject.body.dispatchEvent({ clientX: 40, clientY: 112, pointerId: 3, type: "pointerup" });
        await flushMicrotasks();

        assert.equal(transport.calls.saveEntity.length, 2);
        assert.deepEqual(
            transport.calls.saveEntity[1].entity.blocks.map((block) => block.id),
            ["pRp1", "tXt1", "lSt1"]
        );

        // 4. Escape cancels an in-progress Display drag without saving
        const cardsAfterUp = displayBlocks.querySelectorAll(".block-card");
        assignStackedRects(cardsAfterUp);
        cardsAfterUp[0]
            .querySelector(".block-reorder-handle")
            .dispatchEvent({ button: 0, clientX: 40, clientY: 130, pointerId: 4, type: "pointerdown" });
        documentObject.body.dispatchEvent({ clientX: 40, clientY: 295, pointerId: 4, type: "pointermove" });
        assert.equal(cardsAfterUp[0].classList.contains("block-card-dragging"), true);
        documentObject.body.dispatchEvent({ key: "Escape", type: "keydown" });
        await flushMicrotasks();
        assert.equal(transport.calls.saveEntity.length, 2);
        assert.equal(cardsAfterUp[0].classList.contains("block-card-dragging"), false);

        // 5. Keyboard ArrowDown on handle reorders block and saves
        cardsAfterUp[0].querySelector(".block-reorder-handle").dispatchEvent({ key: "ArrowDown", type: "keydown" });
        await flushMicrotasks();
        assert.equal(transport.calls.saveEntity.length, 3);
        assert.deepEqual(
            transport.calls.saveEntity[2].entity.blocks.map((block) => block.id),
            ["tXt1", "pRp1", "lSt1"]
        );
    } finally {
        app.dispose();
    }
});

test("workspace-scroll-fill toggles cleanly across Display, Raw .nom, raw text file, binary fallback, and empty tab states", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport({
        includeBinaryFile: true,
        includeRawTextFile: true,
    });
    const app = mountApp({
        documentObject,
        globalObject: { addEventListener() {}, innerHeight: 860, innerWidth: 1344, removeEventListener() {} },
        transport,
    });

    try {
        await app.ready;
        const workspaceScroll = documentObject.getElementById("workspace-scroll");
        assert.equal(
            workspaceScroll.classList.contains("workspace-scroll-fill"),
            false,
            "Display mode must not enable workspace-scroll-fill"
        );

        documentObject.getElementById("mode-raw-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            workspaceScroll.classList.contains("workspace-scroll-fill"),
            true,
            "Raw .nom mode must enable workspace-scroll-fill in Display mode too"
        );

        // Parse error when attempting to leave Edit + Raw mode must keep workspace-scroll-fill active
        documentObject.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const rawEditor = documentObject.getElementById("raw-nom-editor");
        rawEditor.value = "BROKEN_SYNTAX";
        rawEditor.dispatchEvent({ type: "input" });
        documentObject.getElementById("mode-raw-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            workspaceScroll.classList.contains("workspace-scroll-fill"),
            true,
            "Staying in Raw mode on syntax error must preserve workspace-scroll-fill"
        );

        // Fixing syntax, pressing Save, and toggling Raw off clears workspace-scroll-fill
        rawEditor.value = `NOM 1.0.0\n\ndocument ${WELCOME_ENTITY_ID} {\n    doc_spec 0.1.0\n}\n`;
        rawEditor.dispatchEvent({ type: "input" });
        documentObject.getElementById("raw-save-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        documentObject.getElementById("mode-raw-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            workspaceScroll.classList.contains("workspace-scroll-fill"),
            false,
            "Leaving Raw mode must clear workspace-scroll-fill"
        );

        // Switching to a New tab from Raw clears fill, and switching back restores it
        documentObject.getElementById("mode-raw-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(workspaceScroll.classList.contains("workspace-scroll-fill"), true);

        // Opening a new empty tiled window clears workspace-scroll-fill on the new window while Window 1 stays filled
        const workspaceContextTarget = documentObject.getElementById("workspace-scroll");
        workspaceContextTarget.dispatchEvent({ clientX: 520, clientY: 420, type: "contextmenu" });
        const menu = documentObject.body.querySelector(".context-menu");
        menu.querySelectorAll(".context-menu-item")
            .find((item) => item.textContent === "New window")
            .dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const emptyWin = documentObject.querySelectorAll('.tile-window[data-type-id="app-docs:documents"]')[1];
        assert.ok(emptyWin, "New window action must spawn an empty tiled window");
        assert.equal(
            documentObject.getElementById(`${emptyWin.dataset.windowId}-workspace-scroll`).classList.contains("workspace-scroll-fill"),
            false,
            "Empty tiled window must clear workspace-scroll-fill"
        );
        assert.equal(
            workspaceScroll.classList.contains("workspace-scroll-fill"),
            true,
            "Window 1 in Raw mode must keep workspace-scroll-fill"
        );

        // Non-.nom raw text file enables fill; binary fallback clears it
        expandFileTreeFolder(documentObject, "scratch");
        expandFileTreeFolder(documentObject, "dumps");
        const treeButtons = documentObject
            .getElementById("document-list")
            .querySelectorAll(".tree-file-item");
        const rawFileItem = treeButtons.find(
            (button) => button.dataset.vaultFilePath === "scratch/notes.txt"
        );
        const binaryFileItem = treeButtons.find(
            (button) => button.dataset.vaultFilePath === "dumps/archive.bin"
        );
        assert.ok(rawFileItem && binaryFileItem, "Expected raw text and binary files in vault tree");

        await new Promise((resolve) => setTimeout(resolve, 110));
        rawFileItem.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            workspaceScroll.classList.contains("workspace-scroll-fill"),
            true,
            "Non-.nom raw text file view must enable workspace-scroll-fill"
        );

        binaryFileItem.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            workspaceScroll.classList.contains("workspace-scroll-fill"),
            false,
            "Binary fallback card view must clear workspace-scroll-fill"
        );
    } finally {
        app.dispose();
    }
});

test("heading building blocks render H1 to H6 borderlessly with numbering, inline syntax, XSS safety, editor controls, outline, and context menu", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport();
    const makeHeading = (id, level, text, numbered, continuous) =>
        makeBlock("heading", id, [
            { arguments: [{ kind: "bare", value: String(level) }], name: "level" },
            { arguments: [{ kind: "quoted", value: text }], name: "text" },
            { arguments: [{ kind: "bare", value: String(numbered) }], name: "numbered" },
            { arguments: [{ kind: "bare", value: String(continuous) }], name: "continuous" },
        ]);
    const initialEntity = await transport.getEntity(WELCOME_ENTITY_ID);
    initialEntity.file.entity.blocks = [
        makeHeading("h1In", 1, `**Overview** & [[${CORE_DESIGN_ENTITY_ID}|Core Arch]]`, true, true),
        makeHeading("h2Aa", 2, "Sub `alpha` *beta*", true, true),
        makeHeading("h3Aa", 3, "Deep section", true, true),
        makeHeading("h4Un", 4, "H4 never numbered", true, true),
        makeHeading("h5Xs", 5, "<img src=x onerror=alert(1)><svg onload=alert(1)>", false, true),
        makeHeading("h2Rs", 2, "Restarted section", true, false),
        makeHeading("h6Em", 6, "", false, true),
    ];
    await transport.saveEntity(initialEntity.file);

    const app = mountApp({
        documentObject,
        globalObject: { addEventListener() {}, innerHeight: 900, innerWidth: 1366, removeEventListener() {} },
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();
        const displayBlocks = documentObject.getElementById("display-blocks");
        const readonlyCards = displayBlocks.querySelectorAll(".block-card");
        assert.equal(readonlyCards.length, 7);
        assert.equal(
            readonlyCards[0].classList.contains("block-card-readonly"),
            true,
            "Display mode renders borderless read-only heading cards"
        );
        assert.equal(readonlyCards[0].classList.contains("block-card-heading"), true);

        documentObject.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const cards = displayBlocks.querySelectorAll(".block-card");
        assert.equal(cards.length, 7);

        // 1. Verify resting semantic H1..H6 tags, borderless classes, data-heading-level, and numbering
        const expectedSpecs = [
            { cardIndex: 0, level: 1, number: "1.", tag: "H1" },
            { cardIndex: 1, level: 2, number: "1.1", tag: "H2" },
            { cardIndex: 2, level: 3, number: "1.1.1", tag: "H3" },
            { cardIndex: 3, level: 4, number: null, tag: "H4" },
            { cardIndex: 4, level: 5, number: null, tag: "H5" },
            { cardIndex: 5, level: 2, number: "1.1", tag: "H2" },
            { cardIndex: 6, level: 6, number: null, tag: "H6" },
        ];
        for (const spec of expectedSpecs) {
            const card = cards[spec.cardIndex];
            assert.equal(card.classList.contains("block-card-resting"), true, `card ${spec.cardIndex} resting`);
            assert.equal(card.classList.contains("block-card-heading"), true, `card ${spec.cardIndex} heading class`);
            assert.equal(
                card.classList.contains(`heading-level-${spec.level}`),
                true,
                `card ${spec.cardIndex} heading-level-${spec.level}`
            );
            assert.equal(card.getAttribute("data-heading-level"), String(spec.level));

            const titleNode = card.querySelector(".heading-block-title");
            assert.ok(titleNode, `card ${spec.cardIndex} must render .heading-block-title`);
            assert.equal(titleNode.tagName, spec.tag, `card ${spec.cardIndex} must render <${spec.tag.toLowerCase()}>`);

            const numberNode = titleNode.querySelector(".heading-block-number");
            if (spec.number === null) {
                assert.equal(numberNode, null, `card ${spec.cardIndex} must not render a number`);
            } else {
                assert.ok(numberNode, `card ${spec.cardIndex} must render number ${spec.number}`);
                assert.equal(numberNode.textContent, spec.number);
            }
        }

        // 2. Verify inline formatting (bold, code, italic, link) and empty placeholder
        assert.equal(cards[0].querySelector("strong")?.textContent, "Overview");
        const headingLink = cards[0].querySelector(".nom-link");
        assert.ok(headingLink, "heading must render clickable interlink chip");
        assert.equal(headingLink.textContent, "Core Arch");
        assert.equal(cards[1].querySelector("code")?.textContent, "alpha");
        assert.equal(cards[1].querySelector("em")?.textContent, "beta");
        assert.equal(cards[6].querySelector(".inline-placeholder")?.textContent, "Untitled heading");

        // 3. Verify XSS payload renders strictly as inert text (zero injected elements inside heading title)
        const xssHeadingTitle = cards[4].querySelector(".heading-block-title");
        assert.equal(xssHeadingTitle.querySelector("img"), null, "heading must never inject <img>");
        assert.equal(xssHeadingTitle.querySelector("svg"), null, "heading must never inject <svg>");
        assert.ok(
            xssHeadingTitle.textContent.includes("<img src=x onerror=alert(1)>"),
            "XSS payload must render verbatim as inert text"
        );

        // 4. Verify Right drawer Blocks outline shows level, optional number, and heading plain text
        documentObject.querySelector(".tile-window-right-toggle")?.click();
        documentObject.querySelector('.tile-drawer-tab[data-drawer-view-id="blocks-outline"]')?.click();
        await flushMicrotasks();
        const outlineItems = documentObject
            .getElementById("block-outline-list")
            .querySelectorAll(".outline-item");
        assert.equal(outlineItems.length, 7);
        assert.ok(outlineItems[0].textContent.includes("Heading (H1)"));
        assert.ok(outlineItems[0].textContent.includes("1."));
        assert.ok(outlineItems[0].textContent.includes("Overview & Core Arch"));
        assert.ok(outlineItems[3].textContent.includes("Heading (H4)"));
        assert.ok(outlineItems[3].textContent.includes("H4 never numbered"));
        assert.equal(outlineItems[3].querySelector(".outline-item-number"), null);

        // 5. Verify Add-block bar adds a default H2 heading and opens inline editor with level/numbered/continuous controls
        const addHeadingButton = documentObject.querySelector('[data-display-add-block="heading"]');
        assert.ok(addHeadingButton, "Add-block bar must include Heading button");
        addHeadingButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const editingCard = displayBlocks.querySelector(".block-card-editing");
        assert.ok(editingCard, "New heading block must open in editing mode");
        assert.equal(editingCard.classList.contains("block-card-heading"), false);

        const levelSelect = editingCard.querySelector("select");
        assert.ok(levelSelect, "Heading editor must expose level dropdown");
        assert.equal(levelSelect.querySelectorAll("option").length, 6);
        assert.equal(levelSelect.value || "2", "2");

        const switches = editingCard.querySelectorAll('button[role="switch"].skit-toggle');
        assert.equal(switches.length, 2, "Heading editor must expose Numbered and Continuous switches");
        const [numberedSwitch, continuousSwitch] = switches;
        assert.equal(numberedSwitch.disabled, false, "Numbered enabled for H2");
        assert.equal(numberedSwitch.checked, false);
        assert.equal(continuousSwitch.disabled, true, "Continuous disabled while unnumbered");
        assert.equal(continuousSwitch.checked, true);

        // Switching to H4 disables both switches and exposes subtle note
        levelSelect.value = "4";
        levelSelect.dispatchEvent({ type: "change" });
        assert.equal(numberedSwitch.disabled, true, "Numbered must disable for H4");
        assert.equal(continuousSwitch.disabled, true, "Continuous must disable for H4");
        assert.ok(
            editingCard.textContent.includes("Numbering applies to H1 to H3."),
            "Heading editor must show subtle note for H4..H6"
        );

        // Switching back to H3 enables Numbered; toggling Numbered enables Continuous
        levelSelect.value = "3";
        levelSelect.dispatchEvent({ type: "change" });
        assert.equal(numberedSwitch.disabled, false);
        assert.equal(continuousSwitch.disabled, true);
        numberedSwitch.checked = true;
        numberedSwitch.dispatchEvent({ type: "change" });
        assert.equal(continuousSwitch.disabled, false);

        const headingInput = editingCard.querySelector('input[type="text"]');
        assert.ok(headingInput, "Heading editor must expose heading text input");
        headingInput.value = "Added **numbered** H3";
        headingInput.dispatchEvent({ type: "input" });
        headingInput.dispatchEvent({ key: "Enter", type: "keydown" });
        await flushMicrotasks();

        const savedEntity = await transport.getEntity(WELCOME_ENTITY_ID);
        const addedBlock = savedEntity.file.entity.blocks[savedEntity.file.entity.blocks.length - 1];
        assert.equal(addedBlock.directive, "heading");
        assert.equal(getBlockFieldInt(addedBlock, "level", 0), 3);
        assert.equal(getBlockFieldBool(addedBlock, "numbered", false), true);
        assert.equal(getBlockFieldBool(addedBlock, "continuous", true), true);
        assert.equal(getBlockFieldString(addedBlock, "text", ""), "Added **numbered** H3");

        // 6. Verify block context menu exposes Insert block below... and opens inline block picker after block 0
        const firstCard = displayBlocks.querySelector(".block-card");
        firstCard.dispatchEvent({ clientX: 400, clientY: 200, type: "contextmenu" });
        const menu = documentObject.body.querySelector(".context-menu");
        assert.ok(menu, "Custom context menu must exist in document body");
        const blockMenuItems = menu.querySelectorAll(".context-menu-item");
        const insertBelowItem = blockMenuItems.find(
            (item) => item.textContent === "Insert block below..."
        );
        assert.ok(insertBelowItem, "Block context menu must include Insert block below...");
        insertBelowItem.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const inlinePicker = displayBlocks.querySelector(".block-insert-picker");
        assert.ok(inlinePicker, "Insert block below... must open the inline block picker");
        const pickHeadingOption = inlinePicker.querySelector(
            '[data-insert-block-directive="heading"]'
        );
        assert.ok(pickHeadingOption, "Inline block picker must expose Heading option");
        pickHeadingOption.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const insertedEditingCard = displayBlocks.querySelector(".block-card-editing");
        assert.ok(insertedEditingCard, "Selecting Heading from picker must open inserted heading inline");
        const insertedInput = insertedEditingCard.querySelector('input[type="text"]');
        insertedInput.value = "Inserted";
        insertedInput.selectionStart = 0;
        insertedInput.selectionEnd = 8;
        insertedInput.dispatchEvent({ type: "input" });
        const boldToolbarButton = insertedEditingCard
            .querySelector(".format-toolbar")
            .querySelectorAll("button")
            .find((button) => button.textContent === "Bold");
        assert.ok(boldToolbarButton, "Heading editor must expose Bold toolbar button");
        boldToolbarButton.dispatchEvent({ type: "click" });
        assert.equal(insertedInput.value, "**Inserted**");
        insertedInput.dispatchEvent({ key: "Enter", type: "keydown" });
        await flushMicrotasks();

        const entityAfterInsert = await transport.getEntity(WELCOME_ENTITY_ID);
        assert.equal(entityAfterInsert.file.entity.blocks[1].directive, "heading");
        assert.equal(getBlockFieldString(entityAfterInsert.file.entity.blocks[1], "text", ""), "**Inserted**");

        // 7. Clicking an interlink inside a resting heading navigates to the target entity
        const linkInHeading = displayBlocks.querySelector(".heading-block-title").querySelector(".nom-link");
        linkInHeading.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(documentObject.getElementById("doc-id-badge").textContent, CORE_DESIGN_ENTITY_ID);
    } finally {
        app.dispose();
    }
});

test("Code block supports Add block bar, optional language, verbatim Display/Edit copy button, outline label, and plain context menus", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const nativeClipboardWrites = [];
    const transport = createFakeTransport();
    transport.writeClipboardText = async (text) => {
        nativeClipboardWrites.push(text);
        return true;
    };
    const app = mountApp({
        documentObject,
        globalObject: {
            addEventListener() {},
            innerHeight: 860,
            innerWidth: 1344,
            navigator: {},
            removeEventListener() {},
        },
        transport,
    });

    try {
        await app.ready;
        const modeButton = documentObject.getElementById("mode-toggle-button");
        const displayBlocks = documentObject.getElementById("display-blocks");
        documentObject.querySelector(".tile-window-right-toggle")?.click();
        documentObject.querySelector('.tile-drawer-tab[data-drawer-view-id="blocks-outline"]')?.click();
        await flushMicrotasks();
        const outlineList = documentObject.getElementById("block-outline-list");

        // 1. Switch to Edit mode and add a Code block via the Add block bar.
        modeButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const addCodeButton = documentObject.querySelector('[data-display-add-block="code"]');
        assert.ok(addCodeButton, "Add block bar must expose a Code block button");
        addCodeButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const editingCard = displayBlocks.querySelector(".block-card-editing");
        assert.ok(editingCard, "Adding a code block must open it inline");
        assert.equal(
            editingCard.querySelector(".format-toolbar"),
            null,
            "Code block editor must not show inline formatting toolbar"
        );
        const langInput = editingCard.querySelector(".code-language-input");
        const bodyArea = editingCard.querySelector(".code-body-area");
        assert.ok(langInput && bodyArea, "Code block editor must show language input and body textarea");

        // Context menu inside code textarea must omit inline formatting actions.
        bodyArea.dispatchEvent({ clientX: 240, clientY: 180, type: "contextmenu" });
        const inputMenuLabels = documentObject.body
            .querySelector(".context-menu")
            .querySelectorAll(".context-menu-item")
            .map((item) => item.textContent);
        assert.equal(inputMenuLabels.includes("Bold"), false);
        assert.equal(inputMenuLabels.includes("Insert interlink"), false);
        assert.equal(inputMenuLabels.includes("Select all"), true);

        const rustSnippet = "fn main() {\n    println!(\"**not bold** [[4wElC0mE1a]]\");\n}";
        langInput.value = "rust";
        langInput.dispatchEvent({ type: "input" });
        bodyArea.value = rustSnippet;
        bodyArea.dispatchEvent({ type: "input" });
        bodyArea.dispatchEvent({ ctrlKey: true, key: "Enter", type: "keydown" });
        await flushMicrotasks();

        const savedEntity = await transport.getEntity(WELCOME_ENTITY_ID);
        const codeBlock = savedEntity.file.entity.blocks[savedEntity.file.entity.blocks.length - 1];
        assert.equal(codeBlock.directive, "code");
        assert.equal(getBlockFieldString(codeBlock, "language", ""), "rust");
        assert.equal(getBlockFieldString(codeBlock, "body", ""), rustSnippet);

        // 2. Outline displays `Code (rust)` and Copy button works in Edit resting mode without opening edit.
        assert.ok(outlineList.textContent.includes("Code (rust)"));
        const codeCard = displayBlocks.querySelector('.block-card-code');
        assert.ok(codeCard);
        assert.equal(codeCard.querySelector(".code-block-language")?.textContent, "rust");
        const renderedCodeNode = codeCard.querySelector(".code-block-content");
        assert.equal(renderedCodeNode?.tagName, "CODE");
        assert.equal(renderedCodeNode?.textContent, rustSnippet);

        const editRestingCopyBtn = codeCard.querySelector(".code-block-copy-btn");
        editRestingCopyBtn.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.deepEqual(nativeClipboardWrites, [rustSnippet]);
        assert.equal(
            displayBlocks.querySelector(".block-card-editing"),
            null,
            "Clicking Copy in Edit resting mode must not open inline edit"
        );
        assert.ok(editRestingCopyBtn.textContent.includes("Copied"));

        // 3. Switch back to Display mode: Copy button and context menu both copy verbatim code.
        modeButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const displayCodeCard = displayBlocks.querySelector('.block-card-code');
        const displayCopyBtn = displayCodeCard.querySelector(".code-block-copy-btn");
        displayCopyBtn.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.deepEqual(nativeClipboardWrites, [rustSnippet, rustSnippet]);

        displayCodeCard.dispatchEvent({ clientX: 300, clientY: 220, type: "contextmenu" });
        const displayMenuItems = documentObject.body
            .querySelector(".context-menu")
            .querySelectorAll(".context-menu-item");
        const copyCodeMenuItem = displayMenuItems.find((item) => item.textContent === "Copy code");
        assert.ok(copyCodeMenuItem, "Read-only code block context menu must expose Copy code");
        copyCodeMenuItem.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.deepEqual(nativeClipboardWrites, [rustSnippet, rustSnippet, rustSnippet]);

        // 4. Clearing optional language omits the language badge and shows plain `Code` in outline.
        modeButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const editableCodeCard = displayBlocks.querySelector('.block-card-code');
        editableCodeCard.querySelector(".code-block-language").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const editingLangInput = displayBlocks.querySelector(".code-language-input");
        editingLangInput.value = "   ";
        editingLangInput.dispatchEvent({ type: "input" });
        editingLangInput.dispatchEvent({ key: "Enter", type: "keydown" });
        await flushMicrotasks();

        const clearedCodeCard = displayBlocks.querySelector('.block-card-code');
        assert.equal(clearedCodeCard.querySelector(".code-block-language"), null);
        const outlineLabels = outlineList
            .querySelectorAll(".outline-item-type")
            .map((node) => node.textContent);
        assert.equal(outlineLabels.includes("Code"), true);
        assert.equal(outlineLabels.includes("Code (rust)"), false);

        // 5. Clicking Copy on a resting code block while editing another block preserves focus and editor state.
        const textCard = displayBlocks.querySelector(".block-card-text");
        textCard.querySelector(".block-text-body").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const activeTextEditor = displayBlocks.querySelector(".block-card-editing");
        assert.equal(activeTextEditor?.dataset.blockDirective, "text");

        const restingCopyBtn = displayBlocks.querySelector(".code-block-copy-btn");
        let mouseDownPrevented = false;
        restingCopyBtn.dispatchEvent({
            preventDefault() {
                mouseDownPrevented = true;
            },
            type: "mousedown",
        });
        assert.equal(mouseDownPrevented, true);
        restingCopyBtn.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            displayBlocks.querySelector(".block-card-editing")?.dataset.blockDirective,
            "text",
            "Copying a resting code block must not close another actively edited block"
        );
        assert.ok(restingCopyBtn.textContent.includes("Copied"));

        // 6. IME composing Escape inside an editing block card must not cancel inline editing.
        activeTextEditor.dispatchEvent({ isComposing: true, key: "Escape", type: "keydown" });
        activeTextEditor.dispatchEvent({ key: "Escape", keyCode: 229, type: "keydown" });
        await flushMicrotasks();
        assert.equal(
            displayBlocks.querySelector(".block-card-editing")?.dataset.blockDirective,
            "text",
            "IME composing Escape must not cancel active block inline edit"
        );

        // 7. autoSizeTextarea reserves horizontal scrollbar height for overflowing code textareas.
        const horizontalTextarea = documentObject.createElement("textarea");
        documentObject.body.appendChild(horizontalTextarea);
        horizontalTextarea.scrollHeight = 90;
        horizontalTextarea.clientHeight = 76;
        horizontalTextarea.offsetHeight = 94;
        autoSizeTextarea(horizontalTextarea);
        assert.equal(horizontalTextarea.style.height, "108px");
        horizontalTextarea.remove();

        // 8. Code block registers STRAT-UI-014 .block-card-framed at rest and removes it while editing.
        const restingFramedCodeCard = displayBlocks.querySelector(".block-card-code");
        assert.equal(
            restingFramedCodeCard?.classList.contains("block-card-framed"),
            true,
            "Resting code block must opt into STRAT-UI-014 .block-card-framed chrome"
        );

        // 9. Drag-selecting text on document title <h1> in Edit mode does not open inline title editor.
        documentObject.getSelection = () => ({ isCollapsed: false, toString: () => "Welcome" });
        const titleHeading = documentObject.getElementById("display-title-slot").querySelector("h1");
        assert.ok(titleHeading);
        titleHeading.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            documentObject.getElementById("display-title-slot").querySelector(".inline-title-editor"),
            null,
            "Clicking document title with an active text selection must not open inline title editor"
        );
        documentObject.getSelection = () => ({ isCollapsed: true, toString: () => "" });
    } finally {
        app.dispose();
    }
});

test("Blocks outline highlight toggles in place without tearing down active inline editors or block DOM nodes", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport();
    const app = mountApp({
        documentObject,
        globalObject: { addEventListener() {}, innerHeight: 860, innerWidth: 1344, removeEventListener() {} },
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();
        documentObject.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        documentObject.querySelector(".tile-window-right-toggle").click();
        documentObject
            .querySelector('.tile-drawer-tab[data-drawer-view-id="blocks-outline"]')
            .dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const displayBlocks = documentObject.getElementById("display-blocks");
        displayBlocks.querySelector(".block-text-body").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const editingTextarea = displayBlocks.querySelector(".block-card-editing")?.querySelector("textarea");
        assert.ok(editingTextarea, "text block inline editor must be active");
        editingTextarea.value = "In-progress unsaved edit";

        const outlineItems = documentObject
            .getElementById("block-outline-list")
            .querySelectorAll(".outline-item");
        assert.ok(outlineItems.length >= 2);
        outlineItems[0].dispatchEvent({ type: "click" });
        await flushMicrotasks();

        assert.equal(
            displayBlocks.querySelector(".block-card-editing")?.querySelector("textarea") ===
                editingTextarea,
            true,
            "toggling outline highlight must not tear down active inline editor DOM"
        );
        assert.equal(editingTextarea.value, "In-progress unsaved edit");
        assert.equal(
            displayBlocks.querySelector(".block-card-highlighted")?.dataset.blockId,
            "pRp1"
        );
        assert.equal(outlineItems[0].classList.contains("outline-item-active"), true);
    } finally {
        app.dispose();
    }
});

test("resting list checkbox optimistic toggle reverts state when app-base saveEntity fails", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const baseTransport = createFakeTransport();
    const transport = {
        ...baseTransport,
        async saveEntity() {
            throw new Error("Simulated disk write failure");
        },
    };
    const app = mountApp({
        documentObject,
        globalObject: {
            addEventListener() {},
            innerHeight: 860,
            innerWidth: 1344,
            removeEventListener() {},
        },
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();

        const displayBlocks = documentObject.getElementById("display-blocks");
        const listCard = displayBlocks.querySelector(".block-card-list");
        assert.ok(listCard, "Welcome document must render a list block");
        const firstRow = listCard.querySelector(".list-block-row");
        const firstCheckbox = firstRow?.querySelector('input[type="checkbox"]');
        assert.ok(firstRow && firstCheckbox);
        const initialChecked = firstCheckbox.checked;

        firstCheckbox.checked = !initialChecked;
        firstCheckbox.dispatchEvent({ type: "change" });
        await flushMicrotasks();
        await new Promise((resolve) => setTimeout(resolve, 0));
        await flushMicrotasks();

        assert.equal(
            firstCheckbox.checked,
            initialChecked,
            "resting list checkbox must revert when app-base saveEntity rejects"
        );
        assert.equal(
            firstRow.classList.contains("list-block-row-done"),
            initialChecked,
            "resting list row done class must revert on save failure"
        );
    } finally {
        app.dispose();
    }
});

test("renderBlockOutline memoizes unchanged block lists in place while updating highlight and latest callback", async () => {
    const { renderBlockOutline } = await import(
        "../../plugins/core/app-docs/ui/inspector_views.js"
    );
    const { createMockDocument } = await import("./helpers/mock_dom.mjs");
    const documentObject = createMockDocument();
    const container = documentObject.createElement("div");

    const blocks = [
        {
            children: [
                { arguments: [{ kind: "bare", value: "1" }], kind: "field", name: "level" },
                { arguments: [{ kind: "quoted", value: "Intro" }], kind: "field", name: "text" },
            ],
            directive: "heading",
            id: "h1",
        },
        {
            children: [{ arguments: [{ kind: "quoted", value: "Body" }], kind: "field", name: "body" }],
            directive: "text",
            id: "t1",
        },
    ];

    const clicks = [];
    renderBlockOutline(container, blocks, "h1", (id) => clicks.push(`first:${id}`));
    const firstItemNode = container.childNodes[0];
    const secondItemNode = container.childNodes[1];
    assert.ok(firstItemNode && secondItemNode);
    assert.equal(firstItemNode.classList.contains("outline-item-active"), true);
    assert.equal(secondItemNode.classList.contains("outline-item-active"), false);

    // Re-render with identical blocks, shifted highlight, and new callback -> must reuse exact DOM nodes!
    renderBlockOutline(container, blocks, "t1", (id) => clicks.push(`second:${id}`));
    assert.equal(
        container.childNodes[0],
        firstItemNode,
        "unchanged outline must reuse exact DOM button nodes"
    );
    assert.equal(container.childNodes[1], secondItemNode);
    assert.equal(firstItemNode.classList.contains("outline-item-active"), false);
    assert.equal(secondItemNode.classList.contains("outline-item-active"), true);
    assert.equal(secondItemNode.getAttribute("aria-pressed"), "true");

    secondItemNode.dispatchEvent({ type: "click" });
    assert.deepEqual(
        clicks,
        ["second:t1"],
        "reused memoized outline item must invoke the latest onSelectBlock callback"
    );

    // Mutate heading text -> signature changes and DOM updates cleanly.
    const updatedBlocks = [
        {
            children: [
                { arguments: [{ kind: "bare", value: "1" }], kind: "field", name: "level" },
                { arguments: [{ kind: "quoted", value: "Renamed Intro" }], kind: "field", name: "text" },
            ],
            directive: "heading",
            id: "h1",
        },
        blocks[1],
    ];
    renderBlockOutline(container, updatedBlocks, "t1", (id) => clicks.push(`third:${id}`));
    assert.ok(container.childNodes[0].textContent.includes("Renamed Intro"));
});
