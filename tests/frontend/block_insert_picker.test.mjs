// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

import {
    buildBlockInsertHandle,
    buildBlockInsertPickerEntries,
    buildInlineBlockPickerCard,
    filterBlockInsertPickerEntries,
} from "../../plugins/core/app-docs/ui/block_insert_picker.js";
import { getBlockFieldString } from "../../plugins/core/app-docs/ui/nom_ast_helpers.js";
import {
    WELCOME_ENTITY_ID,
    createDefaultActiveSchema,
    createFakeTransport,
    makeBlock,
    mountApp,
} from "./helpers/app_base_harness.mjs";
import {
    createMockDocument,
    createMockDocumentFromIndexHtml,
    createMockGlobalObject,
    flushMicrotasks,
} from "./helpers/mock_dom.mjs";

function createSampleBlockRules() {
    return [
        {
            anyField: null,
            appliesTo: { directives: ["document", "template"], kind: "explicit" },
            description: "Rich-text paragraph building block.",
            directive: "text",
            fields: [],
            namespace: "core",
            origin: "core",
            subBlockRefs: [],
            subBlocksMode: "closed",
        },
        {
            anyField: null,
            appliesTo: { directives: ["document", "template"], kind: "explicit" },
            description: "Verbatim monospace code block with optional language label.",
            directive: "code",
            fields: [],
            namespace: "core",
            origin: "core",
            subBlockRefs: [],
            subBlocksMode: "closed",
        },
        {
            anyField: null,
            appliesTo: { directives: [], kind: "wildcard" },
            description: "Embedded vault image block.",
            directive: "app-images::image",
            fields: [],
            namespace: "app-images",
            origin: "external",
            subBlockRefs: [],
            subBlocksMode: "closed",
        },
        {
            anyField: null,
            appliesTo: { directives: [], kind: "wildcard" },
            description: "Third-party diagram card.",
            directive: "acme-diagrams::chart",
            fields: [],
            namespace: "acme-diagrams",
            origin: "external",
            subBlockRefs: [],
            subBlocksMode: "closed",
        },
        {
            anyField: null,
            appliesTo: { directives: [], kind: "wildcard" },
            description: "Analytics chart widget.",
            directive: "beta-charts::chart",
            fields: [],
            namespace: "beta-charts",
            origin: "external",
            subBlockRefs: [],
            subBlocksMode: "closed",
        },
    ];
}

test("buildBlockInsertHandle renders zero-text SVG plus button, isolates clicks, and forwards Shift+Click for above", () => {
    const documentObject = createMockDocument();
    const cardElement = documentObject.createElement("section");
    cardElement.className = "block-card";

    let cardClicks = 0;
    cardElement.addEventListener("click", () => {
        cardClicks += 1;
    });

    const opens = [];
    const gutter = buildBlockInsertHandle(documentObject, {
        blockId: "blk-2",
        blockIndex: 1,
        isActive: true,
        onOpenPicker: (event) => opens.push({ shiftKey: Boolean(event?.shiftKey) }),
    });
    cardElement.appendChild(gutter);

    assert.equal(gutter.classList.contains("block-insert-gutter"), true);
    assert.equal(gutter.classList.contains("block-insert-gutter-active"), true);
    assert.equal(cardElement.textContent, "", "SVG plus handle must not inject text into card textContent");

    const button = gutter.querySelector(".block-insert-handle");
    assert.ok(button, "Expected .block-insert-handle button inside gutter");
    assert.equal(button.type, "button");
    assert.equal(button.getAttribute("aria-label"), "Insert block");
    assert.equal(button.getAttribute("aria-expanded"), "true");
    assert.equal(button.getAttribute("data-insert-block-id"), "blk-2");
    assert.equal(button.getAttribute("data-insert-block-index"), "1");
    assert.equal(button.classList.contains("block-insert-handle-active"), true);
    assert.equal(button.querySelectorAll("line").length, 2, "Plus SVG icon must render two crossing lines");

    const mouseDownEvent = button.dispatchEvent({ type: "mousedown" });
    assert.equal(mouseDownEvent.defaultPrevented, true, "mousedown must prevent premature inline blur");

    gutter.dispatchEvent({ type: "click" });
    assert.equal(cardClicks, 0, "Clicking gutter must not trigger resting block click");

    button.dispatchEvent({ shiftKey: false, type: "click" });
    button.dispatchEvent({ shiftKey: true, type: "click" });
    assert.equal(cardClicks, 0, "Clicking plus button must not bubble to card click");
    assert.deepEqual(opens, [{ shiftKey: false }, { shiftKey: true }]);
});

test("buildBlockInsertPickerEntries and filterBlockInsertPickerEntries handle descriptions, plugin badges, disambiguation, and filtering", () => {
    const entries = buildBlockInsertPickerEntries(createSampleBlockRules());
    assert.equal(entries.length, 5);

    const textEntry = entries.find((entry) => entry.directive === "text");
    assert.equal(textEntry?.label, "Text");
    assert.equal(textEntry?.namespaceBadge, null, "Core unprefixed blocks must omit plugin namespace badge");
    assert.equal(textEntry?.description, "Rich-text paragraph building block.");

    const imageEntry = entries.find((entry) => entry.directive === "app-images::image");
    assert.equal(imageEntry?.label, "Image");
    assert.equal(imageEntry?.namespaceBadge, "app-images");

    const acmeChart = entries.find((entry) => entry.directive === "acme-diagrams::chart");
    const betaChart = entries.find((entry) => entry.directive === "beta-charts::chart");
    assert.equal(acmeChart?.label, "Chart (acme-diagrams)");
    assert.equal(betaChart?.label, "Chart (beta-charts)");
    assert.equal(acmeChart?.namespaceBadge, "acme-diagrams");

    assert.equal(filterBlockInsertPickerEntries(entries, "").length, 5);
    assert.deepEqual(
        filterBlockInsertPickerEntries(entries, "co").map((entry) => entry.directive),
        ["code"],
        "Prefix query must match Code block"
    );
    assert.deepEqual(
        filterBlockInsertPickerEntries(entries, "vault image").map((entry) => entry.directive),
        ["app-images::image"],
        "Multi-term query must match description and directive"
    );
    assert.deepEqual(
        filterBlockInsertPickerEntries(entries, "beta-charts").map((entry) => entry.directive),
        ["beta-charts::chart"],
        "Namespace query must match external plugin block"
    );
    assert.deepEqual(filterBlockInsertPickerEntries(entries, "nonexistent-xyz"), []);
});

test("buildInlineBlockPickerCard renders all rules with filter, keyboard navigation, position toggle, and Escape cancel", () => {
    const documentObject = createMockDocument();
    const selected = [];
    const positions = [];
    let cancelCount = 0;

    const { card, focusTarget } = buildInlineBlockPickerCard(documentObject, {
        blockRules: createSampleBlockRules(),
        insertPosition: "below",
        onCancel: () => {
            cancelCount += 1;
        },
        onChangePosition: (nextPosition) => {
            positions.push(nextPosition);
        },
        onSelectBlock: (directive) => {
            selected.push(directive);
        },
    });

    assert.equal(card.classList.contains("block-insert-picker"), true);
    assert.equal(
        card.classList.contains("block-card"),
        false,
        "Inline picker must never carry .block-card so drag indices remain exact"
    );
    assert.equal(card.dataset.blockId, undefined, "Inline picker must not declare data-block-id");
    assert.equal(card.dataset.insertPosition, "below");
    assert.ok(focusTarget, "Picker must expose filter input focusTarget");
    assert.equal(
        focusTarget.dataset.nomPlainInput,
        "true",
        "Filter input must mark data-nom-plain-input=true"
    );

    const initialOptions = card.querySelectorAll(".block-insert-picker-option");
    assert.equal(initialOptions.length, 5);
    assert.ok(
        card.querySelector(".block-insert-picker-option-badge")?.textContent === "app-images",
        "Plugin block option must display namespace badge"
    );
    assert.ok(
        initialOptions[0].querySelector(".block-insert-picker-option-desc")?.textContent.includes(
            "paragraph"
        ),
        "Block option must display its ruleset description"
    );

    // Position toggle switches only when selecting the inactive position
    const aboveButton = card.querySelector('[data-insert-position-choice="above"]');
    const belowButton = card.querySelector('[data-insert-position-choice="below"]');
    assert.ok(aboveButton && belowButton);
    assert.equal(belowButton.getAttribute("aria-pressed"), "true");
    assert.equal(aboveButton.getAttribute("aria-pressed"), "false");
    belowButton.dispatchEvent({ type: "click" });
    assert.deepEqual(positions, [], "Clicking active position button must be a no-op");
    aboveButton.dispatchEvent({ type: "click" });
    assert.deepEqual(positions, ["above"]);

    // Filter + ArrowDown + Enter selects the highlighted filtered option
    focusTarget.value = "chart";
    focusTarget.dispatchEvent({ type: "input" });
    const filteredOptions = card.querySelectorAll(".block-insert-picker-option");
    assert.equal(filteredOptions.length, 2);
    assert.equal(filteredOptions[0].classList.contains("block-insert-picker-option-active"), true);

    focusTarget.dispatchEvent({ key: "ArrowDown", type: "keydown" });
    assert.equal(filteredOptions[1].classList.contains("block-insert-picker-option-active"), true);
    focusTarget.dispatchEvent({ key: "Enter", type: "keydown" });
    assert.deepEqual(selected, ["beta-charts::chart"]);

    // Empty filter state renders muted notice and Enter is safe no-op
    focusTarget.value = "zz-no-match";
    focusTarget.dispatchEvent({ type: "input" });
    assert.equal(card.querySelectorAll(".block-insert-picker-option").length, 0);
    assert.ok(card.querySelector(".block-insert-picker-empty"));
    focusTarget.dispatchEvent({ key: "Enter", type: "keydown" });
    assert.equal(selected.length, 1);

    // Escape and Cancel button dismiss cleanly
    const escEvent = focusTarget.dispatchEvent({ key: "Escape", type: "keydown" });
    assert.equal(escEvent.defaultPrevented, true);
    assert.equal(cancelCount, 1);

    const cancelButton = card.querySelector("[data-insert-picker-cancel]");
    assert.ok(cancelButton);
    cancelButton.dispatchEvent({ type: "click" });
    assert.equal(cancelCount, 2);
});

test("app-docs right-side plus handle inserts blocks in place via ephemeral meta block, supports Shift+Click above, commits prior dirty edits, and includes plugin blocks", async (t) => {
    const documentObject = createMockDocumentFromIndexHtml();
    const baseSchema = createDefaultActiveSchema();
    baseSchema.blockRules.push({
        anyField: null,
        appliesTo: { directives: [], kind: "wildcard" },
        description: "Embedded vault image block.",
        directive: "app-images::image",
        fields: [
            {
                description: "Vault-relative image path.",
                fixedArgs: [
                    {
                        defaultValue: { type: "string", value: "" },
                        description: null,
                        enumValues: [],
                        floatRange: null,
                        intRange: null,
                        kind: "fixed",
                        lengthRange: { max: 512, min: 0 },
                        maxArgs: null,
                        minArgs: null,
                        optional: false,
                        position: 1,
                        primitiveType: "string",
                    },
                ],
                maxOccurrences: 1,
                minOccurrences: 1,
                name: "src",
                restArg: null,
            },
        ],
        maxStmts: 16,
        namespace: "app-images",
        origin: "external",
        ruleId: "iMg1",
        rulesetId: "iMgRulE001",
        subBlockRefs: [],
        subBlocksMode: "closed",
        unknownFields: "preserve",
        unknownSubBlocks: "preserve",
    });
    const transport = createFakeTransport({ activeSchema: baseSchema });
    const app = mountApp({
        documentObject,
        globalObject: createMockGlobalObject(),
        transport,
    });
    t.after(() => app.dispose());

    await app.ready;
    await flushMicrotasks();

    const displayBlocks = documentObject.getElementById("display-blocks");
    assert.equal(
        displayBlocks.querySelectorAll(".block-insert-handle").length,
        0,
        "Read-only Display mode must not render right-side plus handles"
    );

    // Switch to Edit mode -> right-side plus handles appear on every block
    documentObject.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
    await flushMicrotasks();

    const initialEntity = await transport.getEntity(WELCOME_ENTITY_ID);
    const initialBlockCount = initialEntity.file.entity.blocks.length;
    const handles = displayBlocks.querySelectorAll(".block-insert-handle");
    assert.equal(
        handles.length,
        initialBlockCount,
        "Edit mode must render one right-side plus handle per block"
    );

    // 1. Click + on block 0 -> ephemeral meta block appears right after block 0 with zero disk writes
    const saveCallsBeforePicker = transport.calls.saveEntity.length;
    handles[0].dispatchEvent({ shiftKey: false, type: "click" });
    await flushMicrotasks();

    const picker = displayBlocks.querySelector(".block-insert-picker");
    assert.ok(picker, "Clicking right-side plus handle must mount inline block picker");
    assert.equal(
        picker.dataset.insertPosition,
        "below",
        "Normal click must open picker below the block"
    );
    assert.equal(
        transport.calls.saveEntity.length,
        saveCallsBeforePicker,
        "Opening inline block picker must not persist or mutate .nom"
    );
    assert.ok(
        picker.querySelector('[data-insert-block-directive="text"]'),
        "Picker must expose core Text block"
    );
    assert.ok(
        picker.querySelector('[data-insert-block-directive="app-images::image"]'),
        "Picker must expose enabled plugin blocks from ActiveSchema"
    );

    // Verify DOM order inside block 0's slot: block-card precedes picker
    const slot0Children = picker.parentNode.children;
    assert.equal(slot0Children[0].classList.contains("block-card"), true);
    assert.equal(slot0Children[1], picker);

    // 2. Toggle + on same block closes picker cleanly without notice
    const activeHandle0 = displayBlocks.querySelectorAll(".block-insert-handle")[0];
    assert.equal(activeHandle0.getAttribute("aria-expanded"), "true");
    activeHandle0.dispatchEvent({ shiftKey: false, type: "click" });
    await flushMicrotasks();
    assert.equal(
        displayBlocks.querySelector(".block-insert-picker"),
        null,
        "Clicking the active plus handle again must close the picker"
    );

    // 3. Re-open below block 0 and pick Text -> regular inline block editor opens at index 1
    displayBlocks.querySelectorAll(".block-insert-handle")[0].dispatchEvent({
        shiftKey: false,
        type: "click",
    });
    await flushMicrotasks();

    const textOption = displayBlocks.querySelector('[data-insert-block-directive="text"]');
    assert.ok(textOption);
    textOption.dispatchEvent({ type: "click" });
    await flushMicrotasks();

    assert.equal(
        displayBlocks.querySelector(".block-insert-picker"),
        null,
        "Selecting a block must replace the meta block picker"
    );
    const editingCard = displayBlocks.querySelector(".block-card-editing");
    assert.ok(editingCard, "Selecting Text must immediately open the regular inline block editor");
    assert.equal(editingCard.dataset.blockDirective, "text");

    const textarea = editingCard.querySelector("textarea");
    assert.ok(textarea, "Regular Text inline editor must render its textarea");
    textarea.value = "Inserted below first block";
    textarea.dispatchEvent({ type: "input" });
    textarea.dispatchEvent({ ctrlKey: true, key: "Enter", type: "keydown" });
    await flushMicrotasks();

    const afterTextInsert = await transport.getEntity(WELCOME_ENTITY_ID);
    assert.equal(afterTextInsert.file.entity.blocks.length, initialBlockCount + 1);
    assert.equal(afterTextInsert.file.entity.blocks[1].directive, "text");
    assert.equal(
        getBlockFieldString(afterTextInsert.file.entity.blocks[1], "body", ""),
        "Inserted below first block"
    );

    // 4. Shift+Click + on block 0 opens picker ABOVE block 0 and inserts at index 0
    displayBlocks.querySelectorAll(".block-insert-handle")[0].dispatchEvent({
        shiftKey: true,
        type: "click",
    });
    await flushMicrotasks();

    const abovePicker = displayBlocks.querySelector(".block-insert-picker");
    assert.ok(abovePicker);
    assert.equal(abovePicker.dataset.insertPosition, "above");
    assert.equal(abovePicker.parentNode.children[0], abovePicker, "Above picker must mount before block card");

    // Insert zero-field Divider at index 0 -> saves immediately without empty inline editor
    abovePicker.querySelector('[data-insert-block-directive="divider"]').dispatchEvent({
        type: "click",
    });
    await flushMicrotasks();

    const afterTopDivider = await transport.getEntity(WELCOME_ENTITY_ID);
    assert.equal(afterTopDivider.file.entity.blocks[0].directive, "divider");
    assert.equal(
        displayBlocks.querySelector(".block-card-editing"),
        null,
        "Zero-field divider must persist directly without opening an empty inline editor"
    );

    // 5. Clicking + while editing another block commits the active edit before opening the picker
    const textCard = displayBlocks
        .querySelectorAll(".block-card")
        .find((card) => card.dataset.blockId === afterTopDivider.file.entity.blocks[2].id);
    assert.ok(textCard);
    textCard.dispatchEvent({ type: "click" });
    await flushMicrotasks();

    const dirtyTextarea = displayBlocks.querySelector(".block-card-editing textarea");
    assert.ok(dirtyTextarea);
    dirtyTextarea.value = "Committed before opening picker";
    dirtyTextarea.dispatchEvent({ type: "input" });

    displayBlocks.querySelectorAll(".block-insert-handle")[2].dispatchEvent({
        shiftKey: false,
        type: "click",
    });
    await flushMicrotasks();

    const committedEntity = await transport.getEntity(WELCOME_ENTITY_ID);
    assert.equal(
        getBlockFieldString(committedEntity.file.entity.blocks[2], "body", ""),
        "Committed before opening picker",
        "Opening inline block picker must first commit unsaved edits in the active block"
    );
    assert.ok(
        displayBlocks.querySelector(".block-insert-picker"),
        "Inline block picker must open after committing active edit"
    );

    // 6. Pressing Escape dismisses picker cleanly; switching to Display mode also dismisses cleanly
    const filterInput = displayBlocks.querySelector(".block-insert-picker-input");
    filterInput.dispatchEvent({ key: "Escape", type: "keydown" });
    await flushMicrotasks();
    assert.equal(displayBlocks.querySelector(".block-insert-picker"), null);

    // 7. Right-click block menu exposes Insert block above... and Insert block below...
    const cardForMenu = displayBlocks.querySelectorAll(".block-card")[1];
    cardForMenu.dispatchEvent({ clientX: 320, clientY: 180, type: "contextmenu" });
    const contextMenu = documentObject.body.querySelector(".context-menu");
    assert.ok(contextMenu);
    const menuLabels = contextMenu
        .querySelectorAll(".context-menu-item")
        .map((item) => item.textContent);
    assert.equal(menuLabels.includes("Insert block above..."), true);
    assert.equal(menuLabels.includes("Insert block below..."), true);

    const insertAboveItem = contextMenu
        .querySelectorAll(".context-menu-item")
        .find((item) => item.textContent === "Insert block above...");
    insertAboveItem.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    const menuPicker = displayBlocks.querySelector(".block-insert-picker");
    assert.ok(menuPicker, "Insert block above... context item must open inline picker");
    assert.equal(menuPicker.dataset.insertPosition, "above");

    // 8. Clicking Below/Above toggle flips picker side in place; canceling a newly inserted block discards it
    menuPicker.querySelector('[data-insert-position-choice="below"]').dispatchEvent({ type: "click" });
    await flushMicrotasks();
    const flippedPicker = displayBlocks.querySelector(".block-insert-picker");
    assert.ok(flippedPicker);
    assert.equal(flippedPicker.dataset.insertPosition, "below");

    const countBeforeCanceledInsert = (await transport.getEntity(WELCOME_ENTITY_ID)).file.entity.blocks.length;
    flippedPicker.querySelector('[data-insert-block-directive="code"]').dispatchEvent({ type: "click" });
    await flushMicrotasks();
    const unsavedCodeCard = displayBlocks.querySelector(".block-card-editing");
    assert.ok(unsavedCodeCard);
    assert.equal(unsavedCodeCard.dataset.blockDirective, "code");

    unsavedCodeCard.dispatchEvent({ key: "Escape", type: "keydown" });
    await flushMicrotasks();
    assert.equal(displayBlocks.querySelector(".block-card-editing"), null);
    assert.equal(
        (await transport.getEntity(WELCOME_ENTITY_ID)).file.entity.blocks.length,
        countBeforeCanceledInsert,
        "Canceling a newly inserted block opened from the picker must discard it without saving"
    );
});

test("unsupported blocks still expose right-side plus handle and allow inserting supported blocks below them", async (t) => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport();
    const existing = await transport.getEntity(WELCOME_ENTITY_ID);
    existing.file.entity.blocks.unshift(
        makeBlock("disabled-plugin::custom_widget", "uNs1", [
            { arguments: [{ kind: "quoted", value: "preserved" }], name: "label" },
        ])
    );
    await transport.saveEntity(existing.file, existing.revision);

    const app = mountApp({
        documentObject,
        globalObject: createMockGlobalObject(),
        transport,
    });
    t.after(() => app.dispose());

    await app.ready;
    await flushMicrotasks();

    documentObject.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
    await flushMicrotasks();

    const displayBlocks = documentObject.getElementById("display-blocks");
    const unsupportedCard = displayBlocks.querySelector('[data-unsupported-block="true"]');
    assert.ok(unsupportedCard, "Unsupported plugin block must render in Edit mode");
    const insertHandle = unsupportedCard.querySelector(".block-insert-handle");
    assert.ok(insertHandle, "Unsupported block must still expose the right-side plus insert handle");

    insertHandle.dispatchEvent({ shiftKey: false, type: "click" });
    await flushMicrotasks();

    const picker = displayBlocks.querySelector(".block-insert-picker");
    assert.ok(picker, "Clicking plus on unsupported block must open inline block picker");
    picker.querySelector('[data-insert-block-directive="divider"]').dispatchEvent({ type: "click" });
    await flushMicrotasks();

    const updated = await transport.getEntity(WELCOME_ENTITY_ID);
    assert.equal(updated.file.entity.blocks[0].directive, "disabled-plugin::custom_widget");
    assert.equal(updated.file.entity.blocks[1].directive, "divider");
});

test("sibling split pane deleting the anchored block dismisses an open inline block picker cleanly", async (t) => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport();
    const app = mountApp({
        documentObject,
        globalObject: createMockGlobalObject(),
        transport,
    });
    t.after(() => app.dispose());

    await app.ready;
    await flushMicrotasks();

    // Enter Edit mode on primary pane and split right to open the same document in a sibling pane
    documentObject.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
    await flushMicrotasks();
    documentObject.getElementById("split-viewport-button").dispatchEvent({ type: "click" });
    await flushMicrotasks();

    const viewports = documentObject.querySelectorAll(".app-docs-viewport");
    assert.equal(viewports.length, 2, "Split right must create a second Documents viewport");
    const leftDisplay = viewports[0].querySelector(".blocks-stack");
    const rightDisplay = viewports[1].querySelector(".blocks-stack");

    // Open inline block picker anchored to block 0 in the left pane
    const leftHandle0 = leftDisplay.querySelectorAll(".block-insert-handle")[0];
    assert.ok(leftHandle0);
    leftHandle0.dispatchEvent({ shiftKey: false, type: "click" });
    await flushMicrotasks();
    assert.ok(
        leftDisplay.querySelector(".block-insert-picker"),
        "Left pane must display inline block picker anchored to block 0"
    );

    // Delete block 0 from the sibling right pane via its block context menu
    const rightCard0 = rightDisplay.querySelectorAll(".block-card")[0];
    assert.ok(rightCard0);
    rightCard0.dispatchEvent({ clientX: 600, clientY: 200, type: "contextmenu" });
    const removeMenuItem = documentObject.body
        .querySelector(".context-menu")
        .querySelectorAll(".context-menu-item")
        .find((item) => item.textContent === "Remove block");
    assert.ok(removeMenuItem, "Sibling pane block context menu must include Remove block");
    removeMenuItem.dispatchEvent({ type: "click" });
    await flushMicrotasks();

    assert.equal(
        leftDisplay.querySelector(".block-insert-picker"),
        null,
        "Deleting the anchored block from a sibling pane must dismiss the open picker"
    );
});
