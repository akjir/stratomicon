// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Integration tests for Display inline editing, focus/blur and debounced auto-save, and filename-as-title renames.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { createLinkAutocomplete } from "../../plugins/core/app-docs/ui/autocomplete.js";
import {
    getBlockFieldString,
    getBlockFieldsByName,
    getEntityTags,
} from "../../plugins/core/app-docs/ui/nom_ast_helpers.js";
import { autoSizeTextarea, syncAutoSizeTextareas } from "../../plugins/core/app-docs/ui/views.js";
import { focusInlineTargetPreservingScroll } from "../../plugins/core/app-docs/ui/workspace_helpers.js";
import {
    CORE_DESIGN_ENTITY_ID,
    WELCOME_ENTITY_ID,
    createFakeTransport,
    expandFileTreeFolder,
    makeBlock,
    mountApp,
} from "./helpers/app_base_harness.mjs";
import {
    createMockDocument,
    createMockDocumentFromIndexHtml,
    createMockGlobalObject,
    flushMicrotasks,
    REPOSITORY_ROOT,
} from "./helpers/mock_dom.mjs";

function createVirtualClock() {
    let nowMs = 0;
    let nextId = 1;
    /** @type {Map<number, { callback: () => void, dueMs: number }>} */
    const entries = new Map();
    return {
        advance(deltaMs) {
            nowMs += Math.max(0, Number(deltaMs) || 0);
            while (true) {
                let earliestId = null;
                let earliestDue = Number.POSITIVE_INFINITY;
                for (const [id, entry] of entries.entries()) {
                    if (entry.dueMs <= nowMs && entry.dueMs < earliestDue) {
                        earliestDue = entry.dueMs;
                        earliestId = id;
                    }
                }
                if (earliestId === null) {
                    break;
                }
                const entry = entries.get(earliestId);
                entries.delete(earliestId);
                entry?.callback();
            }
        },
        clearTimeout(id) {
            entries.delete(id);
        },
        setTimeout(callback, delayMs = 0) {
            const id = nextId;
            nextId += 1;
            const safeDelay = Number.isFinite(delayMs) && delayMs > 0 ? delayMs : 0;
            entries.set(id, { callback, dueMs: nowMs + safeDelay });
            return /** @type {any} */ (id);
        },
    };
}

function waitMacrotask() {
    return new Promise((resolve) => setTimeout(resolve, 0));
}

test("inline Display editing supports title, text with autocomplete, list quick-add, validation, Undo, Raw error guard, and safe delete", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport();
    const app = mountApp({
        documentObject,
        globalObject: { addEventListener() {}, innerHeight: 860, innerWidth: 1344, removeEventListener() {} },
        transport,
    });

    try {
        await app.ready;

        // 1. Toggle into Edit mode and verify no manual Save controls exist
        assert.ok(documentObject.getElementById("save-state-badge") === null, "save-state-badge must be removed");
        assert.ok(documentObject.getElementById("save-active-button") === null, "save-active-button must be removed");
        assert.ok(documentObject.getElementById("mode-toggle-button") !== null, "mode-toggle-button must exist");
        assert.ok(documentObject.getElementById("mode-display-button") === null, "Display/Edit must be a single toggle button");
        assert.ok(documentObject.getElementById("mode-edit-button") === null, "Display/Edit must be a single toggle button");
        assert.ok(documentObject.getElementById("mode-raw-button") !== null, "mode-raw-button must exist");
        assert.ok(documentObject.getElementById("discard-changes-button") === null, "discard-changes-button must be removed");

        documentObject.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const titleHeading = documentObject.getElementById("display-title-slot").querySelector("h1");
        assert.ok(titleHeading, "Edit mode must render clickable document title");
        assert.equal(titleHeading.textContent, "Welcome to Stratomicon");
        titleHeading.dispatchEvent({ type: "click" });

        const titleInput = documentObject.getElementById("display-title-slot").querySelector("input");
        assert.equal(titleInput.value, "Welcome to Stratomicon");
        assert.equal(
            documentObject.getElementById("display-title-slot").querySelector(".format-toolbar"),
            null,
            "Filename title editor must not render an inline formatting toolbar"
        );
        titleInput.value = "Updated Welcome";
        titleInput.dispatchEvent({ type: "input" });
        assert.ok(
            documentObject.querySelector(".tile-window-dirty-dot")?.hidden === true,
            "Auto-saving tabs must not render an unsaved dirty indicator"
        );
        titleInput.dispatchEvent({ key: "Enter", type: "keydown" });
        await flushMicrotasks();

        assert.equal(transport.calls.moveEntity.length, 1);
        assert.deepEqual(transport.calls.moveEntity[0], {
            entityId: WELCOME_ENTITY_ID,
            newRelativePath: "Updated Welcome.nom",
        });
        assert.equal(transport.calls.saveEntity.length, 0);
        assert.equal(documentObject.getElementById("doc-path-button").textContent, "Updated Welcome.nom");

        // 2. Inline text block edit with live `[[` autocomplete and Ctrl+Enter save
        const textSurface = documentObject.getElementById("display-blocks").querySelector(".block-text-body");
        textSurface.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const textarea = documentObject.getElementById("display-blocks").querySelector("textarea");
        assert.ok(textarea, "Clicking text block must open inline textarea");
        textarea.value = "Link to [[core";
        textarea.setSelectionRange(14, 14);
        textarea.dispatchEvent({ type: "input" });

        const autocompletePopover = documentObject.body.querySelector(".link-autocomplete");
        assert.equal(autocompletePopover.hidden, false, "Typing [[core must open autocomplete popover");
        textarea.dispatchEvent({ key: "Enter", type: "keydown" });
        assert.equal(textarea.value, `Link to [[${CORE_DESIGN_ENTITY_ID}]]`);
        assert.equal(autocompletePopover.hidden, true, "Accepting suggestion must close popover");

        textarea.dispatchEvent({ ctrlKey: true, key: "Enter", type: "keydown" });
        await flushMicrotasks();
        assert.equal(transport.calls.saveEntity.length, 1);
        assert.equal(
            getBlockFieldString(transport.calls.saveEntity[0].entity.blocks[1], "body", ""),
            `Link to [[${CORE_DESIGN_ENTITY_ID}]]`
        );

        // 3. Inline list block edit and adding a task item via quick-add button
        const listText = documentObject
            .getElementById("display-blocks")
            .querySelector(".list-block-item-text");
        listText.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const addListTaskButton = documentObject
            .getElementById("display-blocks")
            .querySelector(".block-card-editing")
            .querySelector('button[data-list-add-kind="unchecked"]');
        assert.ok(addListTaskButton, "Expanded list editor must expose + Task button");
        addListTaskButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const listInputs = documentObject
            .getElementById("display-blocks")
            .querySelector(".block-card-editing")
            .querySelectorAll('input[type="text"]');
        const secondItemInput = listInputs[listInputs.length - 1];
        secondItemInput.value = "Second **step**";
        secondItemInput.dispatchEvent({ type: "input" });
        secondItemInput.dispatchEvent({ key: "Enter", type: "keydown" });
        await flushMicrotasks();
        assert.equal(transport.calls.saveEntity.length, 2);
        const savedListItems = getBlockFieldsByName(
            transport.calls.saveEntity[1].entity.blocks[2],
            "item"
        );
        assert.equal(savedListItems.length, 2);
        assert.equal(savedListItems[1].arguments[1].value, "unchecked");
        assert.equal(savedListItems[1].arguments[2].value, "Second **step**");

        // 4. Inline property validation rejects invalid key and keeps inline editor open
        const propertyCell = documentObject
            .getElementById("display-blocks")
            .querySelector(".inline-editable-cell");
        propertyCell.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const addPropertyButton = documentObject
            .getElementById("display-blocks")
            .querySelector(".block-card-editing")
            .querySelectorAll("button")
            .find((button) => button.textContent === "Add property");
        assert.ok(addPropertyButton, "Expanded properties editor must expose Add property button");
        addPropertyButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const keyInputs = documentObject.getElementById("display-blocks").querySelectorAll(".prop-key-input");
        const newKeyInput = keyInputs[keyInputs.length - 1];
        newKeyInput.value = "Bad Key";
        newKeyInput.dispatchEvent({ type: "input" });
        newKeyInput.dispatchEvent({ key: "Enter", type: "keydown" });
        await flushMicrotasks();

        assert.equal(transport.calls.saveEntity.length, 2, "Invalid property key must block save");
        assert.equal(documentObject.querySelectorAll(".tile-toast").at(-1)?.dataset.tone, "error");
        newKeyInput.value = "priority";
        newKeyInput.dispatchEvent({ type: "input" });
        newKeyInput.dispatchEvent({ key: "Enter", type: "keydown" });
        await flushMicrotasks();
        assert.equal(transport.calls.saveEntity.length, 3);

        // 5. Block removal from expanded editor enables one-click Undo restoration
        const firstPropertyCell = documentObject
            .getElementById("display-blocks")
            .querySelector(".inline-editable-cell");
        firstPropertyCell.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const removeButton = documentObject
            .getElementById("display-blocks")
            .querySelector(".block-card-editing")
            .querySelectorAll("button")
            .find((button) => button.textContent === "Remove");
        assert.ok(removeButton, "Expanded block editor must expose Remove button");
        removeButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(transport.calls.saveEntity.length, 4);
        assert.equal(transport.calls.saveEntity[3].entity.blocks.length, 2);
        const undoButton = documentObject.querySelector(".tile-toast-undo");
        assert.ok(undoButton, "Removing a block must offer Undo");
        undoButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(transport.calls.saveEntity.length, 5);
        assert.equal(transport.calls.saveEntity[4].entity.blocks.length, 3);

        // 6. Raw Edit mode requires manual Save, locks Raw on faulty saves, and does not auto-save on blur
        documentObject.getElementById("mode-raw-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(documentObject.getElementById("raw-pane").hidden, false);

        const rawEditor = documentObject.getElementById("raw-nom-editor");
        const rawSaveButton = documentObject.getElementById("raw-save-button");
        rawEditor.value = "BROKEN_SYNTAX";
        rawEditor.dispatchEvent({ type: "input" });
        documentObject.getElementById("mode-raw-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            transport.calls.saveRawNomFile.length,
            0,
            "Toggling Raw off with unsaved edits must not auto-save"
        );
        assert.equal(documentObject.getElementById("raw-pane").hidden, false);

        rawSaveButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(transport.calls.saveRawNomFile.length, 1);
        assert.equal(
            documentObject.getElementById("raw-pane").hidden,
            false,
            "Invalid raw .nom must stay locked in Raw mode instead of switching to rendered view"
        );
        assert.equal(documentObject.getElementById("mode-raw-button").disabled, true);
        assert.equal(documentObject.getElementById("raw-error-banner").hidden, false);
        assert.equal(rawEditor.value, "BROKEN_SYNTAX");

        rawEditor.value = `NOM 1.0.0\n\ndocument ${WELCOME_ENTITY_ID} {\n    doc_spec 0.1.0\n}\n`;
        rawEditor.dispatchEvent({ type: "input" });
        rawEditor.dispatchEvent({
            relatedTarget: documentObject.getElementById("workspace-scroll"),
            type: "focusout",
        });
        await flushMicrotasks();
        assert.equal(
            transport.calls.saveRawNomFile.length,
            1,
            "Focus loss in Raw Edit mode must not trigger auto-save"
        );
        rawSaveButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(transport.calls.saveRawNomFile.length, 2);
        assert.equal(documentObject.getElementById("raw-error-banner").hidden, true);
        assert.equal(documentObject.getElementById("mode-raw-button").disabled, false);

        // 7. Two-step Delete protects against accidental clicks
        const deleteButton = documentObject.getElementById("delete-doc-button");
        const confirmGroup = documentObject.getElementById("delete-confirm-group");
        deleteButton.dispatchEvent({ type: "click" });
        assert.equal(transport.calls.deleteEntity.length, 0);
        assert.equal(confirmGroup.hidden, false);
        documentObject.getElementById("cancel-delete-button").dispatchEvent({ type: "click" });
        assert.equal(confirmGroup.hidden, true);

        deleteButton.dispatchEvent({ type: "click" });
        documentObject.getElementById("confirm-delete-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.deepEqual(transport.calls.deleteEntity, [WELCOME_ENTITY_ID]);
    } finally {
        app.dispose();
    }
});

test("Display inline list item edit, tag add/remove, add-block cancel/save, Ctrl+B, and Display-to-Raw auto-save", async () => {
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

        // 1. Inline list item text edit inside expanded list editor
        const displayBlocks = documentObject.getElementById("display-blocks");
        const listText = displayBlocks.querySelector(".list-block-item-text");
        listText.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const itemInput = displayBlocks
            .querySelector(".block-card-editing")
            .querySelector('input[type="text"]');
        assert.equal(itemInput.value, "First step");
        itemInput.value = "First **updated** step";
        itemInput.dispatchEvent({ type: "input" });
        itemInput.dispatchEvent({ key: "Enter", type: "keydown" });
        await flushMicrotasks();
        assert.equal(transport.calls.saveEntity.length, 1);
        assert.equal(
            getBlockFieldsByName(transport.calls.saveEntity[0].entity.blocks[2], "item")[0].arguments[2].value,
            "First **updated** step"
        );

        // 2. Inline tag add, cancel, remove, and canonical .nom persistence in header under title
        const displayHeader = documentObject
            .getElementById("display-pane")
            .querySelector(".doc-display-header");
        const headerMetaSlot = documentObject.getElementById("display-header-meta-slot");
        const addTagButton = headerMetaSlot.querySelector(".tag-chip-add");
        assert.ok(addTagButton, "+ Add tag button must render in header under title");
        assert.equal(addTagButton.classList.contains("tag-chip"), true);
        assert.equal(addTagButton.textContent, "+ Add tag");
        assert.equal(headerMetaSlot.parentNode, displayHeader);
        assert.equal(displayBlocks.querySelector(".tag-chip-add"), null);

        addTagButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const tagForm = headerMetaSlot.querySelector(".inline-tag-form");
        assert.ok(tagForm, "Inline tag editor must use .inline-tag-form styling class");
        const tagCancelButton = tagForm
            .querySelectorAll("button")
            .find((button) => button.textContent === "Cancel");
        assert.ok(tagCancelButton, "Inline tag editor must include a Cancel button");
        tagCancelButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(headerMetaSlot.querySelector(".inline-tag-input"), null);
        assert.equal(transport.calls.saveEntity.length, 1, "Canceling inline tag editor must not save");

        headerMetaSlot.querySelector(".tag-chip-add").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const tagInput = headerMetaSlot.querySelector(".inline-tag-input");
        tagInput.value = "#sprint, review";
        tagInput.parentNode.dispatchEvent({ type: "submit" });
        await flushMicrotasks();
        assert.equal(transport.calls.saveEntity.length, 2);
        assert.deepEqual(
            getEntityTags(transport.calls.saveEntity[1].entity.fields),
            ["guide", "sprint", "review"]
        );
        assert.ok(
            documentObject
                .getElementById("raw-nom-editor")
                .value.includes('tags "guide" "sprint" "review"'),
            "Saved tags must persist into canonical .nom source"
        );
        assert.equal(
            headerMetaSlot.querySelector(".tag-chip-add").textContent,
            "+ Add tag",
            "+ Add tag label must remain consistent when tags exist"
        );

        headerMetaSlot.querySelector(".tag-chip-remove").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(transport.calls.saveEntity.length, 3);
        assert.deepEqual(
            getEntityTags(transport.calls.saveEntity[2].entity.fields),
            ["sprint", "review"]
        );
        assert.ok(
            documentObject.getElementById("raw-nom-editor").value.includes('tags "sprint" "review"')
        );

        // 3. Add block inline then Escape cancels cleanly without saving
        const addCalloutButton = documentObject.querySelector('[data-display-add-block="callout"]');
        addCalloutButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const calloutHeadingInput = displayBlocks
            .querySelector(".block-card-editing")
            .querySelector("input");
        assert.ok(calloutHeadingInput, "New callout block must open inline immediately");
        calloutHeadingInput.dispatchEvent({ key: "Escape", type: "keydown" });
        await flushMicrotasks();
        assert.equal(transport.calls.saveEntity.length, 3, "Canceling new block must not save");
        assert.equal(displayBlocks.querySelectorAll(".block-card").length, 3);

        // 4. Ctrl+B inline formatting + Display -> Raw switch auto-saves cleanly
        const textSurface = displayBlocks.querySelector(".block-text-body");
        textSurface.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const textarea = displayBlocks.querySelector("textarea");
        textarea.value = "Make bold text";
        textarea.setSelectionRange(5, 9);
        textarea.dispatchEvent({ ctrlKey: true, key: "b", type: "keydown" });
        assert.equal(textarea.value, "Make **bold** text");

        // Switching to Raw mode automatically persists inline edits
        documentObject.getElementById("mode-raw-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(transport.calls.saveEntity.length, 4);
        assert.equal(
            getBlockFieldString(transport.calls.saveEntity[3].entity.blocks[1], "body", ""),
            "Make **bold** text"
        );
        assert.equal(documentObject.getElementById("raw-pane").hidden, false);

        // Toggling Raw off returns to rendered Edit view
        documentObject.getElementById("mode-raw-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(documentObject.getElementById("display-pane").hidden, false);
    } finally {
        app.dispose();
    }
});

test("Display inline editors auto-save on focus loss while preserving Cancel, Escape, formatting, and one-click block switching", async () => {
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

        const titleSlot = documentObject.getElementById("display-title-slot");
        const displayBlocks = documentObject.getElementById("display-blocks");
        const workspaceScroll = documentObject.getElementById("workspace-scroll");

        // 1. Title: blur after editing renames the .nom file automatically and restores minimal heading
        titleSlot.querySelector("h1").dispatchEvent({ type: "click" });
        const titleInput = titleSlot.querySelector("input");
        titleInput.value = "Auto-saved Title";
        titleInput.dispatchEvent({ type: "input" });
        titleInput.dispatchEvent({ relatedTarget: workspaceScroll, type: "focusout" });
        await flushMicrotasks();

        assert.equal(transport.calls.moveEntity.length, 1);
        assert.deepEqual(transport.calls.moveEntity[0], {
            entityId: WELCOME_ENTITY_ID,
            newRelativePath: "Auto-saved Title.nom",
        });
        assert.equal(transport.calls.saveEntity.length, 0);
        assert.ok(titleSlot.querySelector("h1"), "Title must return to minimal heading after blur rename");
        assert.equal(titleSlot.querySelector("h1").textContent, "Auto-saved Title");
        assert.equal(titleSlot.querySelector("input"), null);

        // 2. Title: blur without edits closes cleanly without calling moveEntity
        titleSlot.querySelector("h1").dispatchEvent({ type: "click" });
        titleSlot.querySelector("input").dispatchEvent({ relatedTarget: workspaceScroll, type: "focusout" });
        await flushMicrotasks();
        assert.equal(transport.calls.moveEntity.length, 1, "Unchanged blur must not trigger a redundant rename");
        assert.ok(titleSlot.querySelector("h1"));

        // 3. Title: clicking Cancel (mousedown + focusout + mouseup + click) cancels without blur-renaming
        titleSlot.querySelector("h1").dispatchEvent({ type: "click" });
        const cancelTitleInput = titleSlot.querySelector("input");
        cancelTitleInput.value = "Should be canceled";
        cancelTitleInput.dispatchEvent({ type: "input" });
        const titleCancelButton = titleSlot
            .querySelectorAll("button")
            .find((button) => button.textContent === "Cancel");
        titleCancelButton.dispatchEvent({ type: "mousedown" });
        cancelTitleInput.dispatchEvent({ relatedTarget: null, type: "focusout" });
        titleCancelButton.dispatchEvent({ type: "mouseup" });
        titleCancelButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        assert.equal(transport.calls.moveEntity.length, 1, "Clicking Cancel must not trigger blur rename");
        assert.equal(titleSlot.querySelector("h1").textContent, "Auto-saved Title");

        // 4. Title: clicking Done (mousedown + focusout + mouseup + click) renames once without a Save button
        titleSlot.querySelector("h1").dispatchEvent({ type: "click" });
        const doneTitleInput = titleSlot.querySelector("input");
        doneTitleInput.value = "Explicit Done";
        doneTitleInput.dispatchEvent({ type: "input" });
        const titleButtons = titleSlot.querySelectorAll("button");
        assert.equal(
            titleButtons.some((button) => button.textContent.includes("Save")),
            false,
            "Inline title editor must not render a manual Save button"
        );
        const doneTitleButton = titleButtons.find((button) => button.textContent === "Done");
        doneTitleButton.dispatchEvent({ type: "mousedown" });
        doneTitleInput.dispatchEvent({ relatedTarget: null, type: "focusout" });
        doneTitleButton.dispatchEvent({ type: "mouseup" });
        doneTitleButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        assert.equal(transport.calls.moveEntity.length, 2, "Done click must rename exactly once");
        assert.deepEqual(transport.calls.moveEntity[1], {
            entityId: WELCOME_ENTITY_ID,
            newRelativePath: "Explicit Done.nom",
        });

        // 5. Text block: blur outside saves automatically; clicking Bold inside editor keeps editor open
        displayBlocks.querySelector(".block-text-body").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const textarea = displayBlocks.querySelector("textarea");
        textarea.value = "Focus save";
        textarea.setSelectionRange(0, 5);
        textarea.dispatchEvent({ type: "input" });
        const boldButton = displayBlocks
            .querySelector(".block-card-editing")
            .querySelectorAll("button")
            .find((button) => button.textContent === "Bold");
        boldButton.dispatchEvent({ type: "mousedown" });
        boldButton.dispatchEvent({ type: "click" });
        assert.equal(textarea.value, "**Focus** save");
        assert.ok(displayBlocks.querySelector(".block-card-editing"), "Formatting toolbar must keep block open");

        textarea.dispatchEvent({ relatedTarget: workspaceScroll, type: "focusout" });
        await flushMicrotasks();
        assert.equal(transport.calls.saveEntity.length, 1);
        assert.equal(
            getBlockFieldString(transport.calls.saveEntity[0].entity.blocks[1], "body", ""),
            "**Focus** save"
        );
        assert.equal(displayBlocks.querySelector(".block-card-editing"), null);

        // 6. One-click switching from editing block 2 to block 1 commits block 2 and opens block 1
        displayBlocks.querySelector(".block-text-body").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const secondEditTextarea = displayBlocks.querySelector("textarea");
        secondEditTextarea.value = "Edited before switching";
        secondEditTextarea.dispatchEvent({ type: "input" });

        const propCell = displayBlocks.querySelector(".inline-editable-cell");
        propCell.dispatchEvent({ type: "mousedown" });
        secondEditTextarea.dispatchEvent({ relatedTarget: null, type: "focusout" });
        propCell.dispatchEvent({ type: "mouseup" });
        propCell.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        assert.equal(transport.calls.saveEntity.length, 2, "Switching blocks must auto-save previous block");
        assert.equal(
            getBlockFieldString(transport.calls.saveEntity[1].entity.blocks[1], "body", ""),
            "Edited before switching"
        );
        const activeEditingCard = displayBlocks.querySelector(".block-card-editing");
        assert.ok(activeEditingCard, "Clicked target block must open immediately in one click");
        assert.equal(activeEditingCard.dataset.blockId, "pRp1");

        // 7. Invalid property edit on blur stays open with error instead of losing changes
        const propKeyInput = activeEditingCard.querySelector(".prop-key-input");
        propKeyInput.value = "Invalid Key";
        propKeyInput.dispatchEvent({ type: "input" });
        propKeyInput.dispatchEvent({ relatedTarget: workspaceScroll, type: "focusout" });
        await flushMicrotasks();
        assert.equal(transport.calls.saveEntity.length, 2, "Invalid edit on blur must not save");
        assert.equal(documentObject.querySelectorAll(".tile-toast").at(-1)?.dataset.tone, "error");
        assert.ok(displayBlocks.querySelector(".block-card-editing"), "Invalid block must remain open");
        propKeyInput.dispatchEvent({ key: "Escape", type: "keydown" });
        await flushMicrotasks();
        assert.equal(displayBlocks.querySelector(".block-card-editing"), null);

        // 8. Tags: blur with text auto-saves tags; blur while empty closes cleanly
        const headerMetaSlot = documentObject.getElementById("display-header-meta-slot");
        headerMetaSlot.querySelector(".tag-chip-add").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const tagInput = headerMetaSlot.querySelector(".inline-tag-input");
        tagInput.value = "calm, focus";
        tagInput.dispatchEvent({ relatedTarget: workspaceScroll, type: "focusout" });
        await flushMicrotasks();
        assert.equal(transport.calls.saveEntity.length, 3);
        assert.deepEqual(
            getEntityTags(transport.calls.saveEntity[2].entity.fields),
            ["guide", "calm", "focus"]
        );

        headerMetaSlot.querySelector(".tag-chip-add").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        headerMetaSlot.querySelector(".inline-tag-input").dispatchEvent({
            relatedTarget: workspaceScroll,
            type: "focusout",
        });
        await flushMicrotasks();
        assert.equal(transport.calls.saveEntity.length, 3, "Empty tag blur must not trigger a save");
        assert.equal(headerMetaSlot.querySelector(".inline-tag-input"), null);

        // 9. Holding mouse down on inline Cancel button does not trigger blur auto-save before click
        displayBlocks.querySelector(".block-text-body").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const cancelTextarea = displayBlocks.querySelector("textarea");
        cancelTextarea.value = "Draft to cancel";
        cancelTextarea.dispatchEvent({ type: "input" });
        const blockCancelButton = displayBlocks
            .querySelector(".block-card-editing")
            .querySelectorAll("button")
            .find((button) => button.textContent === "Cancel");
        assert.ok(blockCancelButton);
        blockCancelButton.dispatchEvent({ type: "mousedown" });
        cancelTextarea.dispatchEvent({ relatedTarget: blockCancelButton, type: "focusout" });
        await flushMicrotasks();
        assert.equal(
            transport.calls.saveEntity.length,
            3,
            "Blur during pointer press on Cancel must wait for click instead of auto-saving"
        );
        blockCancelButton.dispatchEvent({ type: "mouseup" });
        blockCancelButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(transport.calls.saveEntity.length, 3);
        assert.equal(displayBlocks.querySelector(".block-card-editing"), null);

        // 10. Removing a newly added unsaved block cancels cleanly without saving
        documentObject.querySelector('[data-display-add-block="text"]').dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const newBlockCard = displayBlocks.querySelector(".block-card-editing");
        assert.ok(newBlockCard);
        const removeNewBlockButton = newBlockCard
            .querySelectorAll("button")
            .find((button) => button.textContent === "Remove");
        removeNewBlockButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(transport.calls.saveEntity.length, 3, "Removing unsaved new block must not save");
        assert.equal(displayBlocks.querySelectorAll(".block-card").length, 3);
    } finally {
        app.dispose();
    }
});

test("Debounced auto-save persists Display inline edits and non-.nom raw text files while Raw .nom requires manual Save", async () => {
    assert.equal(
        fs.existsSync(path.join(REPOSITORY_ROOT, "frontend", "edit_view.js")),
        false,
        "frontend/edit_view.js must be deleted after removing Edit mode"
    );

    const documentObject = createMockDocumentFromIndexHtml();
    const clock = createVirtualClock();
    const transport = createFakeTransport({ includeRawTextFile: true });
    const app = mountApp({
        autoSaveDebounceMs: 8,
        documentObject,
        globalObject: {
            addEventListener() {},
            clearTimeout: clock.clearTimeout,
            innerHeight: 860,
            innerWidth: 1344,
            removeEventListener() {},
            setTimeout: clock.setTimeout,
        },
        transport,
    });

    try {
        await app.ready;
        documentObject.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const displayBlocks = documentObject.getElementById("display-blocks");
        const workspaceScroll = documentObject.getElementById("workspace-scroll");

        // 1. Display inline edit auto-saves silently after debounce without closing or replacing textarea
        displayBlocks.querySelector(".block-text-body").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const activeTextarea = displayBlocks.querySelector("textarea");
        activeTextarea.value = "Debounced inline text";
        activeTextarea.dispatchEvent({ type: "input" });
        clock.advance(10);
        await flushMicrotasks();

        assert.equal(transport.calls.saveEntity.length, 1);
        assert.equal(
            getBlockFieldString(transport.calls.saveEntity[0].entity.blocks[1], "body", ""),
            "Debounced inline text"
        );
        assert.equal(
            displayBlocks.querySelector("textarea"),
            activeTextarea,
            "Background auto-save must keep the same textarea mounted without stealing focus"
        );

        // Blurring after background auto-save closes cleanly without redundant duplicate write
        activeTextarea.dispatchEvent({ relatedTarget: workspaceScroll, type: "focusout" });
        clock.advance(0);
        await flushMicrotasks();
        assert.equal(transport.calls.saveEntity.length, 1);
        assert.equal(displayBlocks.querySelector(".block-card-editing") === null, true);

        // 2. Escape after debounced auto-save reverts both UI and persisted entity back to pre-edit state
        displayBlocks.querySelector(".block-text-body").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const revertTextarea = displayBlocks.querySelector("textarea");
        revertTextarea.value = "Temporary accidental edit";
        revertTextarea.dispatchEvent({ type: "input" });
        clock.advance(10);
        await flushMicrotasks();
        assert.equal(transport.calls.saveEntity.length, 2);
        assert.equal(
            getBlockFieldString(transport.calls.saveEntity[1].entity.blocks[1], "body", ""),
            "Temporary accidental edit"
        );

        revertTextarea.dispatchEvent({ key: "Escape", type: "keydown" });
        await flushMicrotasks();
        assert.equal(displayBlocks.querySelector(".block-card-editing"), null);
        assert.equal(transport.calls.saveEntity.length, 3);
        assert.equal(
            getBlockFieldString(transport.calls.saveEntity[2].entity.blocks[1], "body", ""),
            "Debounced inline text"
        );

        // 3. Raw .nom Edit mode disables auto-save and persists only when Save is pressed
        documentObject.getElementById("mode-raw-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const rawEditor = documentObject.getElementById("raw-nom-editor");
        const rawSaveButton = documentObject.getElementById("raw-save-button");
        rawEditor.value = `NOM 1.0.0\n\ndocument ${WELCOME_ENTITY_ID} {\ndoc_spec 0.1.0\n}\n`;
        rawEditor.dispatchEvent({ type: "input" });
        clock.advance(35);
        await flushMicrotasks();
        assert.equal(
            transport.calls.saveRawNomFile.length,
            0,
            "Raw .nom Edit mode must not auto-save after debounce"
        );
        assert.equal(documentObject.getElementById("raw-dirty-badge").textContent, "Unsaved");
        assert.equal(rawSaveButton.disabled, false);

        rawSaveButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(transport.calls.saveRawNomFile.length, 1);
        assert.equal(
            rawEditor.value,
            `NOM 1.0.0\n\ndocument ${WELCOME_ENTITY_ID} {\n    doc_spec 0.1.0\n}\n`
        );
        assert.equal(documentObject.getElementById("raw-dirty-badge").textContent, "Saved");
        assert.equal(documentObject.getElementById("raw-error-banner").hidden, true);
        assert.equal(documentObject.getElementById("raw-pane").hidden, false);

        // 4. Non-.nom raw text file auto-saves on debounced input without recreating textarea
        expandFileTreeFolder(documentObject, "scratch");
        const rawFileTreeItem = documentObject
            .getElementById("document-list")
            .querySelectorAll(".tree-file-item")
            .find((button) => button.dataset.vaultFilePath === "scratch/notes.txt");
        assert.ok(rawFileTreeItem, "Raw text file must appear in vault tree");
        rawFileTreeItem.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const rawTextPane = documentObject.getElementById("raw-text-file-pane");
        assert.equal(rawTextPane.hidden, false);
        assert.ok(rawTextPane.querySelector('[data-action="save-raw-text"]') === null, "Raw text file view must not render a manual Save button");
        const rawTextArea = rawTextPane.querySelector("textarea");
        rawTextArea.value = "Auto-saved plain text";
        rawTextArea.dispatchEvent({ type: "input" });
        clock.advance(80);
        await flushMicrotasks();

        assert.equal(transport.calls.saveRawTextFile.length, 1);
        assert.equal(transport.calls.saveRawTextFile[0].content, "Auto-saved plain text");
        assert.equal(
            rawTextPane.querySelector("textarea"),
            rawTextArea,
            "Auto-saving raw text file must preserve the active textarea element"
        );
    } finally {
        app.dispose();
    }
});

test("filename-as-title renames .nom files preserving parent folder and stable ID while updating interlinks, tabs, tree, and rejecting invalid names", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport();
    const welcomeDetail = await transport.getEntity(WELCOME_ENTITY_ID);
    welcomeDetail.file.entity.blocks[1].children[0].arguments[0].value =
        `See [[${CORE_DESIGN_ENTITY_ID}]] for design.`;
    await transport.saveEntity(welcomeDetail.file);
    transport.calls.saveEntity.length = 0;

    const clock = createVirtualClock();
    const app = mountApp({
        autoSaveDebounceMs: 20,
        documentObject,
        globalObject: {
            addEventListener() {},
            clearTimeout: clock.clearTimeout,
            innerHeight: 900,
            innerWidth: 1366,
            removeEventListener() {},
            setTimeout: clock.setTimeout,
        },
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();
        const displayBlocks = documentObject.getElementById("display-blocks");
        const titleSlot = documentObject.getElementById("display-title-slot");

        // 1. Welcome renders [[CORE_DESIGN_ENTITY_ID]] using its live filename stem
        const initialLinkChip = displayBlocks.querySelector(".block-text-body").querySelector(".nom-link");
        assert.ok(initialLinkChip, "Welcome must render interlink chip to Core architecture");
        assert.equal(initialLinkChip.textContent, "Core architecture");

        // 2. Navigate to Core architecture, enter Edit mode, and verify plain-text title editing
        initialLinkChip.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(documentObject.getElementById("doc-id-badge").textContent, CORE_DESIGN_ENTITY_ID);
        assert.equal(titleSlot.querySelector("h1").textContent, "Core architecture");
        documentObject.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();

        titleSlot.querySelector("h1").dispatchEvent({ type: "click" });
        const titleInput = titleSlot.querySelector("input");
        assert.ok(titleInput, "Clicking Display title must open plain filename input");
        assert.equal(titleSlot.querySelector(".format-toolbar"), null);

        // Typing [[ inside title must NOT open link autocomplete popover
        titleInput.value = "[[doc";
        titleInput.setSelectionRange(5, 5);
        titleInput.dispatchEvent({ type: "input" });
        const autocompletePopover = documentObject.body.querySelector(".link-autocomplete");
        assert.equal(
            autocompletePopover.hidden,
            true,
            "Filename title input must not open interlink autocomplete"
        );

        // Context menu on filename title input must omit inline formatting items
        titleInput.dispatchEvent({ clientX: 300, clientY: 120, type: "contextmenu" });
        const menu = documentObject.body.querySelector(".context-menu");
        const menuLabels = menu.querySelectorAll(".context-menu-item").map((item) => item.textContent);
        assert.equal(menuLabels.includes("Bold"), false);
        assert.equal(menuLabels.includes("Insert interlink"), false);
        assert.equal(menuLabels.includes("Select all"), true);

        // Debounced auto-save must NOT rename file mid-typing while editing title
        titleInput.value = "Partial Name";
        titleInput.dispatchEvent({ type: "input" });
        clock.advance(80);
        await flushMicrotasks();
        assert.equal(
            transport.calls.moveEntity.length,
            0,
            "Debounced auto-save must not rename file mid-keystroke"
        );

        // 3. Invalid filename characters are rejected with an error notice without calling moveEntity
        for (const badName of ["   ", ".hidden", "Bad*Name", "sub/path", "has:colon"]) {
            titleInput.value = badName;
            titleInput.dispatchEvent({ type: "input" });
            titleInput.dispatchEvent({ key: "Enter", type: "keydown" });
            await flushMicrotasks();
            assert.equal(
                transport.calls.moveEntity.length,
                0,
                `Invalid filename ${JSON.stringify(badName)} must not call moveEntity`
            );
            assert.equal(
                documentObject.querySelectorAll(".tile-toast").at(-1)?.dataset.tone,
                "error"
            );
        }

        // 4. Committing valid new title renames file inside projects/ preserving entity ID
        titleInput.value = "System Architecture";
        titleInput.dispatchEvent({ type: "input" });
        titleInput.dispatchEvent({ key: "Enter", type: "keydown" });
        await flushMicrotasks();

        assert.equal(transport.calls.moveEntity.length, 1);
        assert.deepEqual(transport.calls.moveEntity[0], {
            entityId: CORE_DESIGN_ENTITY_ID,
            newRelativePath: "projects/System Architecture.nom",
        });
        assert.equal(titleSlot.querySelector("h1").textContent, "System Architecture");
        assert.equal(
            documentObject.getElementById("doc-path-button").textContent,
            "projects/System Architecture.nom"
        );
        assert.ok(
            documentObject.getElementById("document-list").textContent.includes("System Architecture"),
            "File tree must display renamed filename stem"
        );
        assert.ok(
            documentObject.querySelector(".tile-window-title")?.textContent.includes("System Architecture"),
            "Active window header title must display renamed filename stem"
        );

        // 5. Navigating back to Welcome renders [[CORE_DESIGN_ENTITY_ID]] with the new filename immediately
        documentObject.getElementById("history-back-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(documentObject.getElementById("doc-id-badge").textContent, WELCOME_ENTITY_ID);
        const updatedLinkChip = displayBlocks.querySelector(".block-text-body").querySelector(".nom-link");
        assert.equal(updatedLinkChip.textContent, "System Architecture");
        documentObject.querySelector(".tile-window-right-toggle")?.click();
        documentObject.querySelector('.tile-drawer-tab[data-drawer-view-id="outgoing-links"]')?.click();
        await flushMicrotasks();
        assert.ok(
            documentObject.getElementById("outgoing-list").textContent.includes("System Architecture"),
            "Outgoing links pane must display renamed target filename"
        );
    } finally {
        app.dispose();
    }
});

test("text and callout blocks fit full multiline content on open in Edit mode, grow and shrink live, and re-measure on container resize", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport();
    const longParagraph = Array.from({ length: 14 }, (_, index) => `Line ${index + 1} of the text block`).join("\n");
    const calloutBody = Array.from({ length: 8 }, (_, index) => `Callout line ${index + 1}`).join("\n");

    const welcomeDetail = await transport.getEntity(WELCOME_ENTITY_ID);
    welcomeDetail.file.entity.blocks[1].children[0].arguments[0].value = longParagraph;
    welcomeDetail.file.entity.blocks.push(
        makeBlock("callout", "cAl1", [
            { arguments: [{ kind: "bare", value: "info" }], name: "tone" },
            { arguments: [{ kind: "quoted", value: "Long note" }], name: "heading" },
            { arguments: [{ kind: "quoted", value: calloutBody }], name: "body" },
        ])
    );
    await transport.saveEntity(welcomeDetail.file);
    transport.calls.saveEntity.length = 0;

    const observedTargets = [];
    let activeResizeCallback = null;
    let disconnectCount = 0;
    class FakeResizeObserver {
        constructor(callback) {
            activeResizeCallback = callback;
        }
        observe(target) {
            observedTargets.push(target);
        }
        disconnect() {
            disconnectCount += 1;
            activeResizeCallback = null;
        }
    }

    const globalObject = createMockGlobalObject({
        ResizeObserver: FakeResizeObserver,
    });
    const app = mountApp({
        documentObject,
        globalObject,
        transport,
    });

    try {
        await app.ready;
        documentObject.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const displayBlocks = documentObject.getElementById("display-blocks");
        assert.equal(
            observedTargets.includes(displayBlocks),
            true,
            "viewport mount must observe #display-blocks for width changes"
        );

        // 1. Opening a 14-line text block fits its full height immediately on mount
        displayBlocks.querySelector(".block-text-body").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const textarea = displayBlocks.querySelector("textarea");
        assert.ok(textarea, "clicking text block must mount inline textarea");
        assert.equal(textarea.isConnected, true);
        assert.equal(textarea.classList.contains("block-auto-textarea"), true);
        assert.equal(textarea.classList.contains("block-text-area"), true);
        assert.equal(textarea.rows, 1, "auto-sizing text block must start from single-row baseline");
        assert.equal(
            textarea.style.height,
            `${14 + 14 * 25 + 2}px`,
            "text block textarea must immediately size to full mounted scrollHeight on open"
        );

        // 2. Growing by adding lines expands textarea height; shrinking collapses back to 72px floor
        textarea.value = `${longParagraph}\nLine 15\nLine 16\nLine 17`;
        textarea.dispatchEvent({ type: "input" });
        assert.equal(
            textarea.style.height,
            `${14 + 17 * 25 + 2}px`,
            "adding lines must grow textarea height immediately"
        );

        textarea.value = "Short line";
        textarea.dispatchEvent({ type: "input" });
        assert.equal(
            textarea.style.height,
            "72px",
            "deleting text must shrink textarea back to the 72px minimum height"
        );

        // 3. Inline formatting / link insertion updates height via registered inline field callback
        textarea.value = "First\nSecond\nThird\nFourth";
        textarea.setSelectionRange(0, 5);
        const boldButton = displayBlocks
            .querySelector(".block-card-editing")
            .querySelectorAll("button")
            .find((button) => button.textContent === "Bold");
        boldButton.dispatchEvent({ type: "mousedown" });
        boldButton.dispatchEvent({ type: "click" });
        assert.equal(
            textarea.style.height,
            `${14 + 4 * 25 + 2}px`,
            "formatting toolbar mutation must keep textarea height synchronized"
        );

        // 4. Container width change via ResizeObserver re-measures active textarea height
        textarea.scrollHeight = 460;
        activeResizeCallback([{ contentRect: { height: 500, width: 620 } }]);
        assert.equal(
            textarea.style.height,
            "462px",
            "narrowing #display-blocks must re-run auto-size to fit newly wrapped lines"
        );

        // Same-width height-only ResizeObserver notifications do not re-trigger redundant resize
        textarea.scrollHeight = 520;
        activeResizeCallback([{ contentRect: { height: 560, width: 620 } }]);
        assert.equal(
            textarea.style.height,
            "462px",
            "height-only ResizeObserver callbacks at unchanged width must not thrash layout"
        );

        // Returning from hidden (width 0) back to visible width re-measures cleanly
        activeResizeCallback([{ contentRect: { height: 0, width: 0 } }]);
        activeResizeCallback([{ contentRect: { height: 560, width: 620 } }]);
        assert.equal(
            textarea.style.height,
            "522px",
            "becoming visible again after width 0 must re-measure active textarea"
        );

        // 5. Callout body textarea also fits full multiline content immediately on open
        textarea.dispatchEvent({ key: "Escape", type: "keydown" });
        await flushMicrotasks();
        const calloutSurface = displayBlocks.querySelector(".callout-resting-body");
        assert.ok(calloutSurface);
        calloutSurface.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const calloutTextarea = displayBlocks.querySelector("textarea");
        assert.ok(calloutTextarea);
        assert.equal(calloutTextarea.classList.contains("block-auto-textarea"), true);
        assert.equal(calloutTextarea.classList.contains("callout-body-area"), true);
        assert.equal(
            calloutTextarea.style.height,
            `${14 + 8 * 25 + 2}px`,
            "callout textarea must immediately fit its full multiline body on open"
        );
    } finally {
        app.dispose();
    }
    assert.equal(
        disconnectCount,
        observedTargets.length,
        "disposing app must disconnect every ResizeObserver including #display-blocks"
    );
});

test("autoSizeTextarea preserves workspace scroll position, resets internal scroll, follows growing bottom caret, and guards edge bounds", () => {
    const documentObject = createMockDocument();
    documentObject.defaultView = {
        getComputedStyle() {
            return {
                borderBottomWidth: "1px",
                borderTopWidth: "1px",
                boxSizing: "border-box",
            };
        },
    };

    const scrollContainer = documentObject.createElement("div");
    scrollContainer.className = "workspace-scroll";
    scrollContainer._rect = { bottom: 600, height: 500, left: 0, right: 900, top: 100, width: 900 };
    scrollContainer.scrollTop = 320;

    const textarea = documentObject.createElement("textarea");
    textarea.className = "text-area block-auto-textarea block-text-area";
    textarea.value = "Line 1\nLine 2\nLine 3\nLine 4";

    // Detached textarea must be a safe no-op
    autoSizeTextarea(textarea);
    assert.equal(textarea.style.height, "", "detached textarea must not lock a bogus zero height");

    // Null, undefined, and non-finite metrics must never throw
    autoSizeTextarea(null);
    autoSizeTextarea(undefined);
    syncAutoSizeTextareas(null);

    scrollContainer.appendChild(textarea);
    documentObject.body.appendChild(scrollContainer);

    // Simulate browser clamping scrollContainer.scrollTop when textarea temporarily collapses to height: auto
    let currentHeight = "";
    Object.defineProperty(textarea.style, "height", {
        configurable: true,
        get() {
            return currentHeight;
        },
        set(nextValue) {
            currentHeight = nextValue;
            if (nextValue === "auto") {
                scrollContainer.scrollTop = 40;
            }
        },
    });

    // 1. Initial auto-size sets exact border-box height, resets textarea.scrollTop, and restores ancestor scrollTop
    textarea.scrollHeight = 300;
    textarea.scrollTop = 28;
    autoSizeTextarea(textarea);
    assert.equal(textarea.style.height, "302px");
    assert.equal(textarea.scrollTop, 0, "autoSizeTextarea must reset stale internal textarea scrollTop");
    assert.equal(
        scrollContainer.scrollTop,
        320,
        "autoSizeTextarea must restore workspace scrollTop after temporary height collapse"
    );

    // 2. Editing in the middle of a tall block does NOT jump scrollContainer to the bottom
    textarea.focus();
    textarea.setSelectionRange(6, 6);
    textarea.scrollHeight = 350;
    textarea._rect = { bottom: 720, height: 352, left: 40, right: 860, top: 368, width: 820 };
    autoSizeTextarea(textarea);
    assert.equal(textarea.style.height, "352px");
    assert.equal(
        scrollContainer.scrollTop,
        320,
        "growing while editing in the middle must keep workspace scrollTop anchored"
    );

    // 3. Typing at the very end when textarea grows below viewport fold advances scrollContainer smoothly
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    textarea.scrollHeight = 380;
    textarea._rect = { bottom: 620, height: 382, left: 40, right: 860, top: 238, width: 820 };
    autoSizeTextarea(textarea);
    assert.equal(textarea.style.height, "382px");
    assert.equal(
        scrollContainer.scrollTop,
        356,
        "growing at the end below the viewport bottom must scroll down cleanly with 16px margin"
    );

    // 4. Non-finite and zero scrollHeight fall back cleanly without corrupting scrollTop
    textarea.scrollHeight = Number.NaN;
    autoSizeTextarea(textarea);
    assert.equal(textarea.style.height, "auto");
    assert.equal(scrollContainer.scrollTop, 356);

    textarea.scrollHeight = 0;
    autoSizeTextarea(textarea);
    assert.equal(textarea.style.height, "auto");
    assert.equal(scrollContainer.scrollTop, 356);

    // 5. content-box skips adding vertical border pixels
    documentObject.defaultView = {
        getComputedStyle() {
            return {
                borderBottomWidth: "2px",
                borderTopWidth: "2px",
                boxSizing: "content-box",
            };
        },
    };
    textarea.scrollHeight = 200;
    autoSizeTextarea(textarea);
    assert.equal(textarea.style.height, "200px");
});

test("viewport falls back to window resize listener when ResizeObserver is unavailable and disposes cleanly", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport();
    const globalObject = createMockGlobalObject();
    const app = mountApp({
        documentObject,
        globalObject,
        transport,
    });

    try {
        await app.ready;
        documentObject.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const displayBlocks = documentObject.getElementById("display-blocks");
        displayBlocks.querySelector(".block-text-body").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const textarea = displayBlocks.querySelector("textarea");
        textarea.scrollHeight = 310;
        globalObject.dispatchEvent({ type: "resize" });
        assert.equal(
            textarea.style.height,
            "312px",
            "window resize fallback must re-measure active auto-sizing textarea"
        );
    } finally {
        app.dispose();
    }
    assert.equal(
        globalObject.listenerCount(),
        0,
        "disposing app must remove the window resize fallback listener"
    );
});

test("generic schema_form_view edits entity fields and variadic tags without mutating saved baseline or failing empty-string validation", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const baseTransport = createFakeTransport();
    const strictTransport = {
        ...baseTransport,
        async listPlugins() {
            const plugins = await baseTransport.listPlugins();
            return plugins.map((plugin) =>
                plugin.id === "app-docs" ? { ...plugin, entityHandlers: [] } : plugin
            );
        },
        async saveEntity(file) {
            const tagsField = file.entity.fields.find((field) => field.name === "tags");
            if (
                tagsField &&
                tagsField.arguments.some(
                    (token) => token.kind !== "quoted" || String(token.value ?? "").length < 1
                )
            ) {
                throw new Error("String scalar length falls outside the declared bounds.");
            }
            return baseTransport.saveEntity(file);
        },
    };
    const clock = createVirtualClock();
    const app = mountApp({
        autoSaveDebounceMs: 10,
        documentObject,
        globalObject: {
            addEventListener() {},
            clearTimeout: clock.clearTimeout,
            innerHeight: 860,
            innerWidth: 1344,
            removeEventListener() {},
            setTimeout: clock.setTimeout,
        },
        transport: strictTransport,
    });

    try {
        await app.ready;
        await flushMicrotasks();

        // Remove existing tags first via Edit mode in generic schema_form_view.
        documentObject.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const displayBlocks = documentObject.getElementById("display-blocks");
        assert.ok(
            displayBlocks.querySelector(".schema-entity-fields-panel"),
            "Entity without entity_handler must render generic schema_form_view"
        );
        const removeTagsButton = displayBlocks
            .querySelectorAll(".schema-field-row")
            .find((row) => row.textContent.includes("Tags"))
            ?.querySelectorAll("button")
            .find((button) => button.textContent === "Remove");
        assert.ok(removeTagsButton, "Optional tags field must be removable in generic view");
        removeTagsButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(baseTransport.calls.saveEntity.length, 1);
        assert.deepEqual(getEntityTags(baseTransport.calls.saveEntity[0].entity.fields), []);

        // Adding + Tags must NOT immediately call saveEntity with an invalid empty string.
        const addTagsButton = displayBlocks
            .querySelector(".schema-add-field-bar")
            .querySelectorAll("button")
            .find((button) => button.textContent === "+ Tags");
        assert.ok(addTagsButton, "Generic view must expose + Tags button when tags field is absent");
        addTagsButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            baseTransport.calls.saveEntity.length,
            1,
            "Clicking + Tags must open an editable row before attempting a backend save"
        );
        assert.notEqual(
            documentObject.querySelectorAll(".tile-toast").at(-1)?.dataset.tone,
            "error",
            "Clicking + Tags must not trigger a schema_validation_failed error"
        );

        const tagsRow = displayBlocks
            .querySelectorAll(".schema-field-row")
            .find((row) => row.textContent.includes("Tags"));
        assert.ok(tagsRow, "Clicking + Tags must render an editable Tags row immediately");
        const firstTagInput = tagsRow.querySelector("input");
        assert.ok(firstTagInput);
        firstTagInput.value = "alpha";
        firstTagInput.dispatchEvent({ type: "input" });

        // Add a second variadic tag value in generic view and commit via Enter.
        const addArgButton = tagsRow
            .querySelectorAll("button")
            .find((button) => button.textContent === "+ Value");
        assert.ok(addArgButton, "Variadic arg rest field must expose + Value button");
        addArgButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const tagInputs = displayBlocks
            .querySelectorAll(".schema-field-row")
            .find((row) => row.textContent.includes("Tags"))
            .querySelectorAll("input");
        assert.equal(tagInputs.length, 2);
        tagInputs[1].value = "beta";
        tagInputs[1].dispatchEvent({ type: "input" });
        tagInputs[1].dispatchEvent({ key: "Enter", type: "keydown" });
        await flushMicrotasks();

        assert.equal(baseTransport.calls.saveEntity.length, 2);
        assert.deepEqual(
            getEntityTags(baseTransport.calls.saveEntity[1].entity.fields),
            ["alpha", "beta"]
        );
        assert.ok(
            documentObject.getElementById("raw-nom-editor").value.includes('tags "alpha" "beta"')
        );

        // Editing an existing value in generic view must save via autosave cleanly (without corrupting baseline).
        const updatedInputs = displayBlocks
            .querySelectorAll(".schema-field-row")
            .find((row) => row.textContent.includes("Tags"))
            .querySelectorAll("input");
        updatedInputs[1].value = "gamma";
        updatedInputs[1].dispatchEvent({ type: "input" });
        clock.advance(70);
        await flushMicrotasks();

        assert.equal(baseTransport.calls.saveEntity.length, 3);
        assert.deepEqual(
            getEntityTags(baseTransport.calls.saveEntity[2].entity.fields),
            ["alpha", "gamma"]
        );
    } finally {
        app.dispose();
    }
});

test("save serializer executes 3 overlapping saves strictly sequentially in FIFO order", async () => {
    const { createSaveController } = await import(
        "../../plugins/core/app-docs/ui/save_controller.js"
    );
    const { createWorkspacePaneRuntime } = await import(
        "../../plugins/core/app-docs/ui/workspace_pane_state.js"
    );
    const { createWorkspaceState } = await import(
        "../../plugins/core/app-docs/ui/workspace_model.js"
    );

    const baseTransport = createFakeTransport();
    const initialDetail = await baseTransport.getEntity(WELCOME_ENTITY_ID);
    const events = [];
    let activeSaves = 0;
    let maxConcurrency = 0;
    const resolvers = [];

    const transport = {
        ...baseTransport,
        saveEntity(file) {
            const label = getBlockFieldString(file.entity.blocks[1], "body", "");
            events.push(`start:${label}`);
            activeSaves += 1;
            maxConcurrency = Math.max(maxConcurrency, activeSaves);
            return new Promise((resolve) => {
                resolvers.push(async () => {
                    const result = await baseTransport.saveEntity(file);
                    activeSaves -= 1;
                    events.push(`end:${label}`);
                    resolve(result);
                });
            });
        },
    };

    const leftPane = createWorkspacePaneRuntime("left");
    leftPane.activeDetail = initialDetail;
    leftPane.draftFile = JSON.parse(JSON.stringify(initialDetail.file));
    leftPane.editMode = true;
    const rightPane = createWorkspacePaneRuntime("right");

    const runtime = {
        autoSaveDebounceMs: 20,
        disposed: false,
        elements: {},
        getFocusedPane: () => leftPane,
        getMountedPanes: () => [],
        getPane: (paneId) => (paneId === "right" ? rightPane : leftPane),
        getVisiblePanes: () => [leftPane],
        panes: { left: leftPane, right: rightPane },
        shell: {
            notify() {},
        },
        state: {
            allEntities: [],
            expandedFolders: new Set(),
            editorConfig: { autoFormat: true, autoIndent: true, tabWidth: 4 },
            entityRevisions: new Map([[initialDetail.file.entity.id, initialDetail.revision]]),
            inFlightSavePromise: null,
            saveQueueTail: Promise.resolve(),
            vaultFiles: [],
            vaultFolders: [],
            vaultGeneration: 1,
            workspace: createWorkspaceState(),
        },
        transport,
    };

    const controllers = {
        explorer: { rebuildLookupAndSelectors() {}, syncRightPanelViews() {} },
        inline: null,
        navigation: { syncWindowShellMeta() {} },
        reactive: { hideExternalChangeBanner() {} },
        renderer: { renderActiveWorkspace() {} },
        save: null,
    };
    controllers.save = createSaveController(runtime, controllers);

    const makePayload = (text) => {
        const cloned = JSON.parse(JSON.stringify(initialDetail.file));
        cloned.entity.blocks[1].children[0].arguments[0].value = text;
        return cloned;
    };

    const save1 = controllers.save.saveStructuredEntity(makePayload("first"), "Saved 1", null, "left");
    const save2 = controllers.save.saveStructuredEntity(makePayload("second"), "Saved 2", null, "left");
    const save3 = controllers.save.saveStructuredEntity(makePayload("third"), "Saved 3", null, "left");

    await flushMicrotasks();
    assert.equal(resolvers.length, 1, "only save 1 may enter transport while in flight");
    assert.equal(maxConcurrency, 1, "initial concurrency must be 1");

    await resolvers.shift()();
    await flushMicrotasks();
    assert.equal(resolvers.length, 1, "save 2 must enter transport without save 3 running concurrently");
    assert.equal(maxConcurrency, 1, "save 2 and save 3 must never overlap after save 1 resolves");

    await resolvers.shift()();
    await flushMicrotasks();
    assert.equal(resolvers.length, 1, "save 3 must run after save 2 completes");
    assert.equal(maxConcurrency, 1);

    await resolvers.shift()();
    await Promise.all([save1, save2, save3]);

    assert.equal(maxConcurrency, 1, "serialized saves must maintain concurrency <= 1");
    assert.deepEqual(events, [
        "start:first",
        "end:first",
        "start:second",
        "end:second",
        "start:third",
        "end:third",
    ]);
});

test("status-bar Undo refuses cross-vault saves and preserves another active entity in the same vault", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const baseTransport = createFakeTransport();
    let subscribedHandler = null;
    const transport = {
        ...baseTransport,
        subscribeEvents(handler) {
            subscribedHandler = handler;
            return () => {
                subscribedHandler = null;
            };
        },
    };
    const app = mountApp({
        documentObject,
        globalObject: { addEventListener() {}, innerHeight: 860, innerWidth: 1344, removeEventListener() {} },
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();

        // Enter Edit mode on Welcome, click text block to expand controls, and remove it to arm Status-bar Undo.
        documentObject.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const textSurface = documentObject.getElementById("display-blocks").querySelector(".block-text-body");
        textSurface.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const removeButton = documentObject
            .getElementById("display-blocks")
            .querySelector(".block-card-editing")
            .querySelectorAll("button")
            .find((button) => button.textContent === "Remove");
        assert.ok(removeButton, "expanded block card must expose Remove button");
        removeButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        assert.equal(baseTransport.calls.saveEntity.length, 1);
        const undoButton = documentObject.querySelectorAll(".tile-toast-undo").at(-1);
        assert.ok(undoButton, "removing a block must expose Toast Undo");

        // Switch to Core architecture in the SAME vault, then click Undo.
        expandFileTreeFolder(documentObject, "projects");
        const coreItem = documentObject
            .getElementById("document-list")
            .querySelectorAll(".tree-file-item")
            .find((button) => button.dataset.entityId === CORE_DESIGN_ENTITY_ID);
        coreItem.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(documentObject.getElementById("doc-id-badge").textContent, CORE_DESIGN_ENTITY_ID);

        undoButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        assert.equal(
            baseTransport.calls.saveEntity.length,
            2,
            "Undo in the same vault must still persist restored Entity A on disk"
        );
        assert.equal(baseTransport.calls.saveEntity[1].entity.id, WELCOME_ENTITY_ID);
        assert.equal(
            documentObject.getElementById("doc-id-badge").textContent,
            CORE_DESIGN_ENTITY_ID,
            "Undo for Entity A must NOT overwrite Entity B currently displayed in the active pane"
        );

        // Tab stays in Edit mode on Core architecture: click its text block and remove it to arm Undo again.
        const coreTextSurface = documentObject.getElementById("display-blocks").querySelector(".block-text-body");
        coreTextSurface.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const coreRemove = documentObject
            .getElementById("display-blocks")
            .querySelector(".block-card-editing")
            .querySelectorAll("button")
            .find((button) => button.textContent === "Remove");
        coreRemove.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(baseTransport.calls.saveEntity.length, 3);
        const secondUndoButton = documentObject.querySelectorAll(".tile-toast-undo").at(-1);
        assert.ok(secondUndoButton);

        // Simulate vault close + new vault generation before Undo is clicked.
        subscribedHandler({
            event: { type: "vault_closed" },
            seq: 1,
            source: "ui",
            vaultEpoch: 2,
        });
        await flushMicrotasks();

        secondUndoButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        assert.equal(
            baseTransport.calls.saveEntity.length,
            3,
            "Status-bar Undo must refuse to save an entity from a previous vault generation"
        );
    } finally {
        app.dispose();
    }
});

test("external entity sync preserves edits typed while getEntity is in flight and treats dirty inline tags as dirty", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const baseTransport = createFakeTransport();
    let subscribedHandler = null;
    let releaseDelayedGet = null;
    let interceptNextGet = false;

    const transport = {
        ...baseTransport,
        getEntity(entityId) {
            if (interceptNextGet && entityId === WELCOME_ENTITY_ID) {
                interceptNextGet = false;
                return new Promise((resolve) => {
                    releaseDelayedGet = async () => {
                        resolve(await baseTransport.getEntity(entityId));
                    };
                });
            }
            return baseTransport.getEntity(entityId);
        },
        subscribeEvents(handler) {
            subscribedHandler = handler;
            return () => {
                subscribedHandler = null;
            };
        },
    };
    const clock = createVirtualClock();
    const app = mountApp({
        autoSaveDebounceMs: 500,
        documentObject,
        globalObject: {
            addEventListener() {},
            clearTimeout: clock.clearTimeout,
            innerHeight: 860,
            innerWidth: 1344,
            removeEventListener() {},
            setTimeout: clock.setTimeout,
        },
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();

        // Enter Edit mode on Welcome.
        documentObject.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();

        // 1. Trigger external update with delayed getEntity, then type into text block while IPC is in flight.
        interceptNextGet = true;
        subscribedHandler({
            event: { entityId: WELCOME_ENTITY_ID, type: "entity_updated" },
            seq: 1,
            source: "mcp",
            vaultEpoch: 1,
        });
        clock.advance(115);
        await flushMicrotasks();
        assert.equal(typeof releaseDelayedGet, "function", "external sync must be awaiting getEntity");

        const textSurface = documentObject.getElementById("display-blocks").querySelector(".block-text-body");
        textSurface.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const textarea = documentObject.getElementById("display-blocks").querySelector("textarea");
        textarea.value = "Typed during getEntity round-trip";
        textarea.dispatchEvent({ type: "input" });

        await releaseDelayedGet();
        await flushMicrotasks();

        const currentTextarea = documentObject.getElementById("display-blocks").querySelector("textarea");
        assert.ok(currentTextarea, "active inline editor must not be torn down by stale external reload");
        assert.equal(
            currentTextarea.value,
            "Typed during getEntity round-trip",
            "draft typed while getEntity was in flight must be preserved"
        );
        assert.equal(
            documentObject.getElementById("external-change-banner").hidden,
            false,
            "conflict banner must appear instead of overwriting draft typed during IPC"
        );

        // Dismiss banner and cancel text edit cleanly.
        documentObject.getElementById("external-change-keep-button").dispatchEvent({ type: "click" });
        currentTextarea.dispatchEvent({ key: "Escape", type: "keydown" });
        await flushMicrotasks();

        // 2. Open inline tags, type an uncommitted tag, then trigger external update.
        const addTagButton = documentObject.getElementById("display-header-meta-slot").querySelector(".tag-chip-add");
        assert.ok(addTagButton, "Edit mode must expose + Add tag button");
        addTagButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const tagInput = documentObject.getElementById("display-header-meta-slot").querySelector(".inline-tag-input");
        assert.ok(tagInput, "clicking + Tag must open .inline-tag-input");
        tagInput.value = "unsaved_tag";
        tagInput.dispatchEvent({ type: "input" });

        subscribedHandler({
            event: { entityId: WELCOME_ENTITY_ID, type: "entity_updated" },
            seq: 2,
            source: "mcp",
            vaultEpoch: 1,
        });
        clock.advance(115);
        await flushMicrotasks();

        assert.equal(
            documentObject.getElementById("external-change-banner").hidden,
            false,
            "dirty .inline-tag-input must surface conflict banner on external update"
        );
        const survivingTagInput = documentObject
            .getElementById("display-header-meta-slot")
            .querySelector(".inline-tag-input");
        assert.ok(survivingTagInput, "external update must not wipe active .inline-tag-input");
        assert.equal(survivingTagInput.value, "unsaved_tag");
    } finally {
        app.dispose();
    }
});

test("adding a block commits unsaved inline tags and post-await inline actions survive vault close", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const baseTransport = createFakeTransport();
    let subscribedHandler = null;
    let releaseSlowSave = null;
    let pauseNextSave = false;

    const transport = {
        ...baseTransport,
        saveEntity(file) {
            if (pauseNextSave) {
                pauseNextSave = false;
                return new Promise((resolve) => {
                    releaseSlowSave = async () => {
                        resolve(await baseTransport.saveEntity(file));
                    };
                });
            }
            return baseTransport.saveEntity(file);
        },
        subscribeEvents(handler) {
            subscribedHandler = handler;
            return () => {
                subscribedHandler = null;
            };
        },
    };
    const clock = createVirtualClock();
    const app = mountApp({
        autoSaveDebounceMs: 500,
        documentObject,
        globalObject: {
            addEventListener() {},
            clearTimeout: clock.clearTimeout,
            innerHeight: 860,
            innerWidth: 1344,
            removeEventListener() {},
            setTimeout: clock.setTimeout,
        },
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();

        documentObject.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();

        // 1. Open inline tags, enter a new tag without pressing Enter, then click "+ Text" in Add block bar.
        const addTagButton = documentObject.getElementById("display-header-meta-slot").querySelector(".tag-chip-add");
        assert.ok(addTagButton, "Edit mode must expose + Add tag button");
        addTagButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const tagInput = documentObject.getElementById("display-header-meta-slot").querySelector(".inline-tag-input");
        tagInput.value = "priority";
        tagInput.dispatchEvent({ type: "input" });

        const addTextBlockButton = documentObject.querySelector('[data-display-add-block="text"]');
        assert.ok(addTextBlockButton, "display-add-block-bar must expose text block button");
        addTextBlockButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        assert.equal(
            baseTransport.calls.saveEntity.length,
            1,
            "Add block must commit unsaved inline tags before inserting the new block"
        );
        assert.ok(
            getEntityTags(baseTransport.calls.saveEntity[0].entity.fields).includes("priority"),
            "unsaved tag entered in .inline-tag-input must be saved rather than discarded"
        );
        assert.ok(
            documentObject.getElementById("display-blocks").querySelector(".block-card-editing"),
            "newly added block must open in inline edit mode after tags commit"
        );

        // 2. Trigger a slow inline commit via move block up while closing the vault mid-await -> zero TypeError.
        const editingTextarea = documentObject.getElementById("display-blocks").querySelector("textarea");
        editingTextarea.value = "Draft before vault close";
        editingTextarea.dispatchEvent({ type: "input" });

        pauseNextSave = true;
        const moveUpButton = documentObject
            .getElementById("display-blocks")
            .querySelector(".block-card-editing")
            .querySelectorAll("button")
            .find((button) => button.textContent === "Up");
        assert.ok(moveUpButton);
        moveUpButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        subscribedHandler({
            event: { type: "vault_closed" },
            seq: 1,
            source: "ui",
            vaultEpoch: 2,
        });
        await flushMicrotasks();

        if (typeof releaseSlowSave === "function") {
            await releaseSlowSave();
        }
        await flushMicrotasks();
        assert.equal(documentObject.getElementById("empty-state").hidden, false);
    } finally {
        app.dispose();
    }
});

test("Ctrl+Shift+B/I/E and IME composing shortcuts do not hijack inline text formatting", async () => {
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

        const textSurface = documentObject.getElementById("display-blocks").querySelector(".block-text-body");
        textSurface.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const textarea = documentObject.getElementById("display-blocks").querySelector("textarea");
        textarea.value = "hello";
        textarea.setSelectionRange(0, 5);

        for (const key of ["I", "B", "E"]) {
            let prevented = false;
            textarea.dispatchEvent({
                ctrlKey: true,
                key,
                preventDefault() {
                    prevented = true;
                },
                shiftKey: true,
                type: "keydown",
            });
            assert.equal(prevented, false, `Ctrl+Shift+${key} must not be hijacked by inline formatting`);
            assert.equal(textarea.value, "hello", `Ctrl+Shift+${key} must not mutate textarea value`);
        }

        let composingPrevented = false;
        textarea.dispatchEvent({
            ctrlKey: true,
            isComposing: true,
            key: "b",
            preventDefault() {
                composingPrevented = true;
            },
            shiftKey: false,
            type: "keydown",
        });
        assert.equal(composingPrevented, false, "IME composing Ctrl+B must not trigger formatting");
        assert.equal(textarea.value, "hello");

        // Plain Ctrl+B still applies bold formatting.
        let boldPrevented = false;
        textarea.dispatchEvent({
            ctrlKey: true,
            isComposing: false,
            key: "b",
            preventDefault() {
                boldPrevented = true;
            },
            shiftKey: false,
            type: "keydown",
        });
        assert.equal(boldPrevented, true, "plain Ctrl+B must still format bold");
        assert.equal(textarea.value, "**hello**");

        // Ctrl+Shift+X and Ctrl+Shift+H format strikethrough and highlight while respecting IME composition.
        textarea.value = "note";
        textarea.setSelectionRange(0, 4);
        let composingStrikePrevented = false;
        textarea.dispatchEvent({
            ctrlKey: true,
            isComposing: true,
            key: "X",
            preventDefault() {
                composingStrikePrevented = true;
            },
            shiftKey: true,
            type: "keydown",
        });
        assert.equal(composingStrikePrevented, false, "IME composing Ctrl+Shift+X must not trigger strikethrough");
        assert.equal(textarea.value, "note");

        let strikePrevented = false;
        textarea.dispatchEvent({
            ctrlKey: true,
            isComposing: false,
            key: "X",
            preventDefault() {
                strikePrevented = true;
            },
            shiftKey: true,
            type: "keydown",
        });
        assert.equal(strikePrevented, true, "Ctrl+Shift+X must format strikethrough");
        assert.equal(textarea.value, "~~note~~");

        textarea.value = "key";
        textarea.setSelectionRange(0, 3);
        let highlightPrevented = false;
        textarea.dispatchEvent({
            ctrlKey: true,
            isComposing: false,
            key: "H",
            preventDefault() {
                highlightPrevented = true;
            },
            shiftKey: true,
            type: "keydown",
        });
        assert.equal(highlightPrevented, true, "Ctrl+Shift+H must format highlight");
        assert.equal(textarea.value, "==key==");

        // Toolbar buttons and input context menu expose Strikethrough and Highlight.
        const toolbarLabels = documentObject
            .getElementById("display-blocks")
            .querySelector(".format-toolbar")
            .querySelectorAll("button")
            .map((button) => button.textContent);
        assert.equal(toolbarLabels.includes("Strikethrough"), true);
        assert.equal(toolbarLabels.includes("Highlight"), true);

        textarea.dispatchEvent({ clientX: 200, clientY: 160, type: "contextmenu" });
        const menuItems = documentObject.body
            .querySelector(".context-menu")
            .querySelectorAll(".context-menu-item");
        const strikeItem = menuItems.find(
            (item) =>
                item.textContent.includes("Strikethrough") &&
                item.textContent.includes("Ctrl+Shift+X")
        );
        const highlightItem = menuItems.find(
            (item) =>
                item.textContent.includes("Highlight") &&
                item.textContent.includes("Ctrl+Shift+H")
        );
        assert.ok(strikeItem, "input context menu must expose Strikethrough (Ctrl+Shift+X)");
        assert.ok(highlightItem, "input context menu must expose Highlight (Ctrl+Shift+H)");
        textarea.value = "menu";
        textarea.setSelectionRange(0, 4);
        strikeItem.dispatchEvent({ type: "click" });
        assert.equal(textarea.value, "~~menu~~");
    } finally {
        app.dispose();
    }
});

test("createLinkAutocomplete skips redundant keyup refreshes for typing keys and refreshes on caret navigation keys", () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const textarea = documentObject.createElement("textarea");
    documentObject.body.appendChild(textarea);

    let getContextCalls = 0;
    const autocomplete = createLinkAutocomplete({
        documentObject,
        getContext: () => {
            getContextCalls += 1;
            return {
                activeBlocks: [],
                activeEntityId: WELCOME_ENTITY_ID,
                entities: [
                    {
                        blockCount: 1,
                        directive: "document",
                        fields: [],
                        id: CORE_DESIGN_ENTITY_ID,
                        relativePath: "projects/Core architecture.nom",
                        titlePlain: "Core architecture",
                    },
                ],
            };
        },
        globalObject: { addEventListener() {}, innerHeight: 860, innerWidth: 1344, removeEventListener() {} },
    });

    try {
        autocomplete.registerField(textarea, () => {});

        // Typing characters fires input (triggers refresh) + keyup (must NOT double-refresh).
        textarea.value = "[[core";
        textarea.setSelectionRange(6, 6);
        textarea.dispatchEvent({ type: "input" });
        assert.equal(getContextCalls, 1);
        assert.equal(autocomplete.isOpen(), true);

        for (const nonCaretKey of ["e", "a", "Backspace", "Shift", "Control", "ArrowDown", "ArrowUp", "Enter"]) {
            textarea.dispatchEvent({ key: nonCaretKey, type: "keyup" });
        }
        assert.equal(
            getContextCalls,
            1,
            "non-caret keyup events must not trigger redundant autocomplete context scans"
        );

        // Caret navigation keys (ArrowLeft, ArrowRight, Home, End) DO refresh autocomplete.
        textarea.setSelectionRange(0, 0);
        textarea.dispatchEvent({ key: "Home", type: "keyup" });
        assert.equal(autocomplete.isOpen(), false, "moving caret to Home outside [[ must close popover");
        assert.equal(getContextCalls, 1, "closing popover when no [[ trigger exists avoids wasted getContext");

        textarea.setSelectionRange(6, 6);
        textarea.dispatchEvent({ key: "End", type: "keyup" });
        assert.equal(getContextCalls, 2);
        assert.equal(autocomplete.isOpen(), true, "moving caret to End inside [[core must reopen popover");

        textarea.setSelectionRange(5, 5);
        textarea.dispatchEvent({ key: "ArrowLeft", type: "keyup" });
        textarea.setSelectionRange(6, 6);
        textarea.dispatchEvent({ key: "ArrowRight", type: "keyup" });
        assert.equal(getContextCalls, 4);
    } finally {
        autocomplete.dispose();
    }
});

test("createLinkAutocomplete supports one-click stub creation with ordering, keyboard selection, async lock, stale-input guard, and readOnly guard", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const textarea = documentObject.createElement("textarea");
    documentObject.body.appendChild(textarea);

    const createRequests = [];
    let resolvePendingCreate = null;
    let createMode = "immediate";

    const autocomplete = createLinkAutocomplete({
        documentObject,
        getContext: () => ({
            activeBlocks: [],
            activeEntityId: WELCOME_ENTITY_ID,
            entities: [
                {
                    blockCount: 1,
                    directive: "document",
                    fields: [],
                    id: CORE_DESIGN_ENTITY_ID,
                    relativePath: "projects/Core architecture.nom",
                    titlePlain: "Core architecture",
                },
            ],
            vaultFiles: [],
        }),
        globalObject: { addEventListener() {}, innerHeight: 860, innerWidth: 1344, removeEventListener() {} },
        onCreateStubEntity: (target) => {
            createRequests.push(target);
            if (createMode === "pending") {
                return new Promise((resolve) => {
                    resolvePendingCreate = resolve;
                });
            }
            if (createMode === "fail") {
                return Promise.resolve(null);
            }
            return Promise.resolve({ entityId: "9sTuB00001" });
        },
    });

    const emittedValues = [];
    try {
        autocomplete.registerField(textarea, (nextValue) => {
            emittedValues.push(nextValue);
        });

        // Read-only field must never open autocomplete.
        textarea.readOnly = true;
        textarea.value = "[[Planned Note";
        textarea.setSelectionRange(textarea.value.length, textarea.value.length);
        textarea.dispatchEvent({ type: "input" });
        assert.equal(autocomplete.isOpen(), false, "readOnly field must not open autocomplete");
        textarea.readOnly = false;

        // Partial match places existing entity first (index 0) and create action second.
        textarea.value = "See [[Core";
        textarea.setSelectionRange(textarea.value.length, textarea.value.length);
        textarea.dispatchEvent({ type: "input" });
        assert.equal(autocomplete.isOpen(), true);
        const popover = documentObject.body.querySelector(".link-autocomplete");
        assert.ok(popover, "autocomplete popover must mount");
        let items = popover.querySelectorAll(".link-autocomplete-item");
        assert.equal(items.length, 2, "must list matching entity plus trailing create option");
        assert.equal(items[0].dataset.candidateKind, "entity");
        assert.equal(items[1].dataset.candidateKind, "create");
        assert.equal(items[1].className.includes("link-autocomplete-item-create"), true);

        // Zero existing matches makes the create option the sole pre-selected candidate.
        textarea.value = "See [[Planned Architecture";
        textarea.setSelectionRange(textarea.value.length, textarea.value.length);
        textarea.dispatchEvent({ type: "input" });
        items = popover.querySelectorAll(".link-autocomplete-item");
        assert.equal(items.length, 1);
        assert.equal(items[0].dataset.candidateKind, "create");

        // Pressing Enter invokes onCreateStubEntity once, inserts canonical [[<id>]], and notifies onValueChange.
        let prevented = false;
        textarea.dispatchEvent({
            key: "Enter",
            preventDefault() {
                prevented = true;
            },
            stopPropagation() {},
            type: "keydown",
        });
        assert.equal(prevented, true);
        await flushMicrotasks();
        assert.deepEqual(createRequests, [
            { relativePath: "Planned Architecture.nom", title: "Planned Architecture" },
        ]);
        assert.equal(textarea.value, "See [[9sTuB00001]]");
        assert.equal(emittedValues.at(-1), "See [[9sTuB00001]]");
        assert.equal(autocomplete.isOpen(), false);

        // Pending async creation guards against double-submit and stale input mutation.
        createMode = "pending";
        textarea.value = "Draft [[Deferred Target";
        textarea.setSelectionRange(textarea.value.length, textarea.value.length);
        textarea.dispatchEvent({ type: "input" });
        const createButton = popover.querySelector('[data-candidate-kind="create"]');
        assert.ok(createButton, "create button must render");
        createButton.dispatchEvent({ type: "click" });
        // Rapid duplicate trigger while first create is still pending must not start a second creation.
        textarea.dispatchEvent({
            key: "Enter",
            preventDefault() {},
            stopPropagation() {},
            type: "keydown",
        });
        assert.equal(createRequests.length, 2, "must not launch duplicate stub creation while in flight");

        // Mutating the field while creation is in flight must suppress stale link overwrite.
        textarea.value = "Draft user kept typing something else";
        resolvePendingCreate({ entityId: "9sTuB00002" });
        await flushMicrotasks();
        assert.equal(
            textarea.value,
            "Draft user kept typing something else",
            "stale create resolution must not overwrite newer user edits"
        );

        // External close() (for example window switch or vault close) cancels in-flight insertion
        // and immediately unlocks autocomplete for subsequent input.
        createMode = "pending";
        textarea.value = "Cancel [[In Flight";
        textarea.setSelectionRange(textarea.value.length, textarea.value.length);
        textarea.dispatchEvent({ type: "input" });
        popover.querySelector('[data-candidate-kind="create"]').dispatchEvent({ type: "click" });
        const canceledResolver = resolvePendingCreate;
        autocomplete.close();
        canceledResolver({ entityId: "9sTuB00003" });
        await flushMicrotasks();
        assert.equal(
            textarea.value,
            "Cancel [[In Flight",
            "external close() must cancel stale in-flight link insertion"
        );

        // Failed creation leaves text untouched and unlocks subsequent attempts.
        createMode = "fail";
        textarea.value = "Retry [[Will Fail";
        textarea.setSelectionRange(textarea.value.length, textarea.value.length);
        textarea.dispatchEvent({ type: "input" });
        popover.querySelector('[data-candidate-kind="create"]').dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(textarea.value, "Retry [[Will Fail");

        createMode = "immediate";
        textarea.value = "Retry [[Works Now";
        textarea.setSelectionRange(textarea.value.length, textarea.value.length);
        textarea.dispatchEvent({ type: "input" });
        popover.querySelector('[data-candidate-kind="create"]').dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(textarea.value, "Retry [[9sTuB00001]]");
    } finally {
        autocomplete.dispose();
    }
});

test("app-docs forward-link workflow creates minimal vault-root document stubs in Display inline edit, Ctrl+L, and Raw edit modes without navigating away", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport();
    const app = mountApp({
        documentObject,
        globalObject: { addEventListener() {}, innerHeight: 860, innerWidth: 1344, removeEventListener() {} },
        transport,
    });

    try {
        await app.ready;

        // Switch active Welcome document into Edit mode and open inline text block editor.
        documentObject.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const textSurface = documentObject
            .getElementById("display-blocks")
            .querySelector(".block-text-body");
        assert.ok(textSurface, "expected starter text block surface");
        textSurface.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const textarea = documentObject.getElementById("display-blocks").querySelector("textarea");
        assert.ok(textarea, "text block inline textarea must open");

        // 1. Type [[Future Roadmap and press Enter to create a vault-root stub without navigating away.
        textarea.value = "Next step: [[Future Roadmap";
        textarea.setSelectionRange(textarea.value.length, textarea.value.length);
        textarea.dispatchEvent({ type: "input" });

        const popover = documentObject.body.querySelector(".link-autocomplete");
        assert.ok(popover && !popover.hidden, "autocomplete popover must open for unresolved target");
        const createOption = popover.querySelector('[data-candidate-kind="create"]');
        assert.ok(createOption, "create stub candidate must render");
        assert.equal(createOption.textContent.includes('Create "Future Roadmap"'), true);
        assert.equal(createOption.textContent.includes("Future Roadmap.nom"), true);

        textarea.dispatchEvent({
            key: "Enter",
            preventDefault() {},
            stopPropagation() {},
            type: "keydown",
        });
        await flushMicrotasks();

        assert.equal(transport.calls.createEntity.length, 1, "must invoke createEntity once");
        const createdRequest = transport.calls.createEntity[0];
        assert.equal(createdRequest.directive, "document");
        assert.equal(createdRequest.title, "Future Roadmap");
        assert.equal(createdRequest.relativePath, "Future Roadmap.nom");
        assert.deepEqual(createdRequest.blocks, []);
        assert.deepEqual(createdRequest.fields, [
            { arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" },
        ]);

        const createdSummary = (await transport.listEntities({})).find(
            (entry) => entry.relativePath === "Future Roadmap.nom"
        );
        assert.ok(createdSummary, "stub entity must exist in vault catalog");
        assert.equal(
            textarea.value,
            `Next step: [[${createdSummary.id}]]`,
            "must insert canonical Base62 link at caret"
        );
        assert.equal(
            documentObject.getElementById("doc-id-badge").textContent,
            WELCOME_ENTITY_ID,
            "creating a stub must not navigate away from the active document"
        );

        // 2. Selecting text and pressing Ctrl+L opens autocomplete with explicit folder stub creation.
        textarea.value = "See notes/Sub Plan";
        textarea.setSelectionRange(4, textarea.value.length);
        textarea.dispatchEvent({
            ctrlKey: true,
            key: "l",
            preventDefault() {},
            shiftKey: false,
            type: "keydown",
        });
        assert.equal(textarea.value, "See [[notes/Sub Plan");
        const folderCreateOption = popover.querySelector('[data-candidate-kind="create"]');
        assert.ok(folderCreateOption, "Ctrl+L on unresolved path must show create stub action");
        assert.equal(folderCreateOption.textContent.includes("notes/Sub Plan.nom"), true);

        folderCreateOption.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(transport.calls.createEntity.length, 2);
        assert.equal(transport.calls.createEntity[1].relativePath, "notes/Sub Plan.nom");
        assert.equal(transport.calls.createEntity[1].title, "Sub Plan");
        const folderStub = (await transport.listEntities({})).find(
            (entry) => entry.relativePath === "notes/Sub Plan.nom"
        );
        assert.ok(folderStub);
        assert.equal(textarea.value, `See [[${folderStub.id}]]`);

        // Commit inline edit and verify the inserted link renders as a resolved clickable chip.
        textarea.dispatchEvent({ ctrlKey: true, key: "Enter", type: "keydown" });
        await flushMicrotasks();
        const resolvedChip = documentObject
            .getElementById("display-blocks")
            .querySelector(`.nom-link[data-link-target-id="${folderStub.id}"]`);
        assert.ok(resolvedChip, "created stub link must render as a resolved .nom-link chip");
        assert.equal(resolvedChip.className.includes("nom-link-broken"), false);
        assert.equal(resolvedChip.textContent, "Sub Plan");

        // 3. Switch to Raw .nom edit mode and verify forward-link stub creation works in Raw editor too.
        documentObject.getElementById("mode-raw-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const rawEditor = documentObject.getElementById("raw-nom-editor");
        assert.equal(rawEditor.readOnly, false);
        const beforeRaw = rawEditor.value;
        const rawDraft =
            `${beforeRaw.trimEnd().slice(0, -1)}` +
            `    text tXtRaw 2026-12-06T00:00:00Z {\n` +
            `        body "See [[Raw Stub Target"\n` +
            `    }\n}\n`;
        rawEditor.value = rawDraft;
        const caretPos = rawDraft.indexOf("[[Raw Stub Target") + "[[Raw Stub Target".length;
        rawEditor.setSelectionRange(caretPos, caretPos);
        rawEditor.dispatchEvent({ type: "input" });

        const rawCreateOption = popover.querySelector('[data-candidate-kind="create"]');
        assert.ok(rawCreateOption, "Raw edit mode must offer create stub action");
        const rawEnterEvent = rawEditor.dispatchEvent({ key: "Enter", type: "keydown" });
        assert.equal(rawEnterEvent.defaultPrevented, true, "autocomplete Enter must prevent Raw smart-Enter");
        await flushMicrotasks();

        assert.equal(transport.calls.createEntity.length, 3);
        const rawStub = (await transport.listEntities({})).find(
            (entry) => entry.relativePath === "Raw Stub Target.nom"
        );
        assert.ok(rawStub);
        assert.equal(
            rawEditor.value.includes(`body "See [[${rawStub.id}]]"`),
            true,
            "Raw editor must insert canonical Base62 link for created stub"
        );

        // Read-only Raw mode must never open autocomplete even on caret navigation.
        rawEditor.value = beforeRaw;
        rawEditor.dispatchEvent({ type: "input" });
        documentObject.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(rawEditor.readOnly, true);
        rawEditor.value = `${beforeRaw}[[Should Not Open`;
        rawEditor.setSelectionRange(rawEditor.value.length, rawEditor.value.length);
        rawEditor.dispatchEvent({ key: "End", type: "keyup" });
        assert.equal(popover.hidden, true, "read-only Raw editor must not open autocomplete");

        // Clicking the resolved chip back in Display mode navigates cleanly to the stub document.
        rawEditor.value = beforeRaw;
        documentObject.getElementById("mode-raw-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const chipToOpen = documentObject
            .getElementById("display-blocks")
            .querySelector(`.nom-link[data-link-target-id="${folderStub.id}"]`);
        assert.ok(chipToOpen);
        chipToOpen.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            documentObject.getElementById("doc-id-badge").textContent,
            folderStub.id,
            "clicking created stub link must open the new stub entity"
        );
    } finally {
        app.dispose();
    }
});

test("list and properties quick-add/Remove rerender in place without spurious focusout commits or scroll jumps", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport({
        extraEntities: [
            {
                file: {
                    deleted: [],
                    entity: {
                        blocks: [
                            makeBlock("properties", "pRp1", [
                                { arguments: [{ kind: "quoted", value: "active" }], name: "status" },
                                { arguments: [{ kind: "quoted", value: "high" }], name: "priority" },
                            ]),
                            makeBlock("text", "tXt1", [
                                { arguments: [{ kind: "quoted", value: "Top prose block." }], name: "body" },
                            ]),
                            makeBlock("list", "lSt2", [
                                {
                                    arguments: [
                                        { kind: "bare", value: "0" },
                                        { kind: "bare", value: "unchecked" },
                                        { kind: "quoted", value: "Check one" },
                                    ],
                                    name: "item",
                                },
                                {
                                    arguments: [
                                        { kind: "bare", value: "0" },
                                        { kind: "bare", value: "unchecked" },
                                        { kind: "quoted", value: "Check two" },
                                    ],
                                    name: "item",
                                },
                            ]),
                            makeBlock("list", "lSt1", [
                                {
                                    arguments: [
                                        { kind: "bare", value: "0" },
                                        { kind: "bare", value: "bullet" },
                                        { kind: "quoted", value: "First item" },
                                    ],
                                    name: "item",
                                },
                                {
                                    arguments: [
                                        { kind: "bare", value: "0" },
                                        { kind: "bare", value: "bullet" },
                                        { kind: "quoted", value: "Second item" },
                                    ],
                                    name: "item",
                                },
                            ]),
                        ],
                        directive: "document",
                        fields: [{ arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" }],
                        id: WELCOME_ENTITY_ID,
                        modified: "2026-12-06T00:00:00Z",
                    },
                    nomVersion: "1.0.0",
                },
                relativePath: "Welcome.nom",
                title: "Welcome",
            },
        ],
    });
    const app = mountApp({
        documentObject,
        globalObject: createMockGlobalObject(),
        transport,
    });

    try {
        await app.ready;
        const workspaceScroll = documentObject.getElementById("workspace-scroll");
        const displayBlocks = documentObject.getElementById("display-blocks");
        displayBlocks.offsetHeight = 1400;

        // Simulate real browser detach-blur and empty-container scrollTop clamping.
        let scrollClampCount = 0;
        const wrapDetachHooks = (node) => {
            const origRemoveChild = node.removeChild.bind(node);
            node.removeChild = (child) => {
                const active = documentObject.activeElement;
                if (active && child.contains?.(active)) {
                    active.dispatchEvent({ bubbles: true, relatedTarget: null, type: "focusout" });
                    documentObject.activeElement = documentObject.body;
                }
                const result = origRemoveChild(child);
                if (displayBlocks.childNodes.length === 0 && !displayBlocks.style.minHeight) {
                    if (workspaceScroll.scrollTop !== 0) {
                        scrollClampCount += 1;
                        workspaceScroll.scrollTop = 0;
                        workspaceScroll.dispatchEvent({ type: "scroll" });
                    }
                }
                return result;
            };
            const origReplaceChildren = node.replaceChildren.bind(node);
            node.replaceChildren = (...nextNodes) => {
                const active = documentObject.activeElement;
                if (active && node.contains?.(active)) {
                    active.dispatchEvent({ bubbles: true, relatedTarget: null, type: "focusout" });
                    documentObject.activeElement = documentObject.body;
                }
                const result = origReplaceChildren(...nextNodes);
                if (displayBlocks.childNodes.length === 0 && !displayBlocks.style.minHeight) {
                    if (workspaceScroll.scrollTop !== 0) {
                        scrollClampCount += 1;
                        workspaceScroll.scrollTop = 0;
                        workspaceScroll.dispatchEvent({ type: "scroll" });
                    }
                }
                return result;
            };
        };
        wrapDetachHooks(displayBlocks);

        // Enter Edit mode and scroll down to the list block.
        documentObject.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        workspaceScroll.scrollTop = 780;
        workspaceScroll.dispatchEvent({ type: "scroll" });

        // Open inline editor on the list block.
        const listText = displayBlocks.querySelector('[data-block-id="lSt1"] .list-block-item-text');
        assert.ok(listText, "list block must render resting item text");
        listText.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const listHost = displayBlocks.querySelector('[data-block-id="lSt1"] stratomicon-list-block');
        assert.ok(listHost, "mounted list block custom element must exist");
        wrapDetachHooks(listHost);
        const siblingCardBefore = displayBlocks.querySelector('[data-block-id="tXt1"]');
        assert.ok(siblingCardBefore, "sibling text block card must be mounted");
        assert.equal(workspaceScroll.scrollTop, 780, "opening list editor must keep scrollTop anchored");

        // Click + Bullet with full mouse sequence and wait past deferred blur tick.
        const addItemButton = displayBlocks
            .querySelector('[data-block-id="lSt1"].block-card-editing')
            .querySelector('button[data-list-add-kind="bullet"]');
        assert.ok(addItemButton, "list editor must render + Bullet quick-add button");
        addItemButton.dispatchEvent({ type: "mousedown" });
        addItemButton.dispatchEvent({ type: "mouseup" });
        addItemButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        await waitMacrotask();

        const editingListCard = displayBlocks.querySelector('[data-block-id="lSt1"].block-card-editing');
        assert.ok(editingListCard, "+ Bullet must keep list inline editor open after deferred blur tick");
        assert.equal(transport.calls.saveEntity.length, 0, "+ Bullet must not trigger spurious blur commit");
        assert.equal(
            displayBlocks.querySelector('[data-block-id="tXt1"]'),
            siblingCardBefore,
            "in-place list rerender must not tear down or remount sibling blocks"
        );
        const listInputs = editingListCard.querySelectorAll('input[type="text"]');
        assert.equal(listInputs.length, 3, "+ Bullet must append a third list item input");
        assert.equal(
            documentObject.activeElement,
            listInputs[2],
            "+ Bullet must focus the newly appended list item input"
        );
        assert.equal(workspaceScroll.scrollTop, 780, "+ Bullet must preserve workspace scrollTop");
        assert.equal(scrollClampCount, 0, "+ Bullet must never collapse displayBlocks height");

        // Indent and remove items in place without losing edit session or scroll position.
        listInputs[2].value = "Third item";
        listInputs[2].dispatchEvent({ type: "input" });
        listInputs[2].dispatchEvent({ key: "Tab", preventDefault() {}, shiftKey: false, type: "keydown" });
        await flushMicrotasks();
        await waitMacrotask();
        assert.ok(
            displayBlocks.querySelector('[data-block-id="lSt1"].block-card-editing'),
            "Tab indent must keep list inline editor open"
        );
        assert.equal(workspaceScroll.scrollTop, 780, "Tab indent must preserve scrollTop");

        // Commit list edit with Done: saves and stays at the same scroll position.
        const doneButton = displayBlocks
            .querySelector('[data-block-id="lSt1"].block-card-editing')
            .querySelectorAll("button")
            .find((button) => button.textContent === "Done");
        doneButton.dispatchEvent({ type: "mousedown" });
        doneButton.dispatchEvent({ type: "mouseup" });
        doneButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        await waitMacrotask();
        assert.equal(transport.calls.saveEntity.length, 1, "Done must save list edits");
        assert.equal(workspaceScroll.scrollTop, 780, "saving with Done must preserve scrollTop");
        assert.equal(displayBlocks.style.minHeight, "", "minHeight lock must release after save render settles");

        // Task list block: + Task and Remove stay in place, focus adjacent item / + Bullet when empty, preserve scroll.
        const taskListText = displayBlocks.querySelector('[data-block-id="lSt2"] .list-block-item-text');
        taskListText.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const taskListHost = displayBlocks.querySelector(
            '[data-block-id="lSt2"] stratomicon-list-block'
        );
        wrapDetachHooks(taskListHost);
        const addTaskBtn = displayBlocks
            .querySelector('[data-block-id="lSt2"].block-card-editing')
            .querySelector('button[data-list-add-kind="unchecked"]');
        addTaskBtn.dispatchEvent({ type: "mousedown" });
        addTaskBtn.dispatchEvent({ type: "mouseup" });
        addTaskBtn.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        await waitMacrotask();
        const taskListCard = displayBlocks.querySelector('[data-block-id="lSt2"].block-card-editing');
        assert.ok(taskListCard, "+ Task must keep editor open");
        const taskListInputs = taskListCard.querySelectorAll('input[type="text"]');
        assert.equal(taskListInputs.length, 3);
        assert.equal(documentObject.activeElement, taskListInputs[2]);
        assert.equal(workspaceScroll.scrollTop, 780, "+ Task must preserve scrollTop");

        // Removing the 3rd task item focuses the adjacent 2nd item instead of jumping to item 0.
        const removeButtons = taskListCard
            .querySelectorAll("button")
            .filter((button) => button.getAttribute("aria-label") === "Remove list item");
        removeButtons[2].dispatchEvent({ type: "mousedown" });
        removeButtons[2].dispatchEvent({ type: "mouseup" });
        removeButtons[2].dispatchEvent({ type: "click" });
        await flushMicrotasks();
        await waitMacrotask();
        const remainingTaskInputs = displayBlocks
            .querySelector('[data-block-id="lSt2"].block-card-editing')
            .querySelectorAll('input[type="text"]');
        assert.equal(remainingTaskInputs.length, 2);
        assert.equal(
            documentObject.activeElement,
            remainingTaskInputs[1],
            "removing a list item must focus its adjacent sibling rather than jumping to item 0"
        );
        assert.equal(workspaceScroll.scrollTop, 780, "removing a list item must preserve scrollTop");

        // Removing all remaining list items focuses + Bullet button cleanly.
        for (let step = 0; step < 2; step += 1) {
            const nextRemove = displayBlocks
                .querySelector('[data-block-id="lSt2"].block-card-editing')
                .querySelectorAll("button")
                .find((button) => button.getAttribute("aria-label") === "Remove list item");
            nextRemove.dispatchEvent({ type: "click" });
            await flushMicrotasks();
        }
        const emptyListAddButton = displayBlocks
            .querySelector('[data-block-id="lSt2"].block-card-editing')
            .querySelector('button[data-list-add-kind="bullet"]');
        assert.equal(
            documentObject.activeElement,
            emptyListAddButton,
            "empty list editor must focus + Bullet button"
        );
    } finally {
        app.dispose();
    }
});

test("same-entity saves, cancels, mode switches, and resting toggles preserve scrollTop while cross-entity navigation resets to 0", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport();
    const app = mountApp({
        documentObject,
        globalObject: createMockGlobalObject(),
        transport,
    });

    try {
        await app.ready;
        const workspaceScroll = documentObject.getElementById("workspace-scroll");
        const displayBlocks = documentObject.getElementById("display-blocks");
        displayBlocks.offsetHeight = 1600;

        // Simulate real browser detach-blur and height-collapse clamping on displayBlocks.
        let collapsedDuringSameEntityRender = 0;
        const origRemoveChild = displayBlocks.removeChild.bind(displayBlocks);
        displayBlocks.removeChild = (child) => {
            const active = documentObject.activeElement;
            if (active && child.contains?.(active)) {
                active.dispatchEvent({ bubbles: true, relatedTarget: null, type: "focusout" });
                documentObject.activeElement = documentObject.body;
            }
            const res = origRemoveChild(child);
            if (displayBlocks.childNodes.length === 0 && !displayBlocks.style.minHeight) {
                if (workspaceScroll.scrollTop !== 0) {
                    collapsedDuringSameEntityRender += 1;
                    workspaceScroll.scrollTop = 0;
                    workspaceScroll.dispatchEvent({ type: "scroll" });
                }
            }
            return res;
        };

        // Scroll down in Display mode.
        workspaceScroll.scrollTop = 640;
        workspaceScroll.dispatchEvent({ type: "scroll" });

        // 1. Toggle Display -> Edit preserves scrollTop without height collapse.
        documentObject.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(workspaceScroll.scrollTop, 640, "Display -> Edit must preserve scrollTop");
        assert.equal(displayBlocks.style.minHeight, "", "minHeight must clear after Display -> Edit");
        assert.equal(collapsedDuringSameEntityRender, 0, "Display -> Edit must lock height during remount");

        // 2. Resting list checkbox toggle saves and preserves scrollTop.
        const restingCheckbox = displayBlocks.querySelector('.list-block-row input[type="checkbox"]');
        assert.ok(restingCheckbox, "resting list checkbox must render");
        restingCheckbox.checked = true;
        restingCheckbox.dispatchEvent({ type: "change" });
        await flushMicrotasks();
        assert.equal(transport.calls.saveEntity.length, 1, "resting list checkbox toggle must save");
        assert.equal(workspaceScroll.scrollTop, 640, "resting list checkbox save must preserve scrollTop");
        assert.equal(displayBlocks.style.minHeight, "");

        // 3. Starting inline edit and canceling with Escape preserves scrollTop.
        displayBlocks.querySelector(".block-text-body").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(workspaceScroll.scrollTop, 640, "starting inline text edit must preserve scrollTop");
        const textarea = displayBlocks.querySelector("textarea");
        textarea.value = "Temporary unsaved edit";
        textarea.dispatchEvent({ type: "input" });
        textarea.dispatchEvent({ key: "Escape", preventDefault() {}, type: "keydown" });
        await flushMicrotasks();
        assert.equal(workspaceScroll.scrollTop, 640, "canceling inline edit must preserve scrollTop");
        assert.equal(displayBlocks.style.minHeight, "");

        // 4. Switching directly from one inline editor to another does not commit/close the new target on stale focusout.
        displayBlocks.querySelector(".block-text-body").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        displayBlocks.querySelector(".inline-editable-cell").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        await waitMacrotask();
        assert.equal(
            displayBlocks.querySelector(".block-card-editing")?.dataset.blockId,
            "pRp1",
            "switching inline targets must ignore teardown focusout and keep new target open"
        );
        assert.equal(workspaceScroll.scrollTop, 640, "switching inline targets must preserve scrollTop");
        displayBlocks
            .querySelector(".block-card-editing input")
            .dispatchEvent({ key: "Escape", preventDefault() {}, type: "keydown" });
        await flushMicrotasks();

        // 5. Display -> Raw -> Display preserves the Display scroll position even without a scroll event.
        workspaceScroll.scrollTop = 640;
        documentObject.getElementById("mode-raw-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        workspaceScroll.scrollTop = 0;
        workspaceScroll.dispatchEvent({ type: "scroll" });
        documentObject.getElementById("mode-raw-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(workspaceScroll.scrollTop, 640, "Raw -> Display round-trip must restore Display scrollTop");

        // 5b. Starting inline title edit while scrolled down keeps title input visible after displayHandle.ready settles.
        workspaceScroll.getBoundingClientRect = () => ({
            bottom: 600,
            height: 500,
            left: 0,
            right: 900,
            top: 100,
            width: 900,
        });
        const titleSlot = documentObject.getElementById("display-title-slot");
        const titleHeading = titleSlot.querySelector("h1");
        assert.ok(titleHeading, "document title heading must render");
        const origTitleReplace = titleSlot.replaceChildren.bind(titleSlot);
        titleSlot.replaceChildren = (...nodes) => {
            const res = origTitleReplace(...nodes);
            const titleInputNode = titleSlot.querySelector("input");
            if (titleInputNode) {
                titleInputNode.getBoundingClientRect = () => ({
                    bottom: 64,
                    height: 34,
                    left: 40,
                    right: 600,
                    top: 30,
                    width: 560,
                });
            }
            return res;
        };
        titleHeading.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.ok(titleSlot.querySelector("input"), "title inline input must mount");
        assert.equal(
            workspaceScroll.scrollTop,
            554,
            "inline title focus must nudge scrollTop upward after displayHandle.ready rather than snapping back down"
        );
        titleSlot.querySelector("input").dispatchEvent({
            key: "Escape",
            preventDefault() {},
            type: "keydown",
        });
        await flushMicrotasks();
        workspaceScroll.scrollTop = 640;
        workspaceScroll.dispatchEvent({ type: "scroll" });

        // 6. Toggle Edit -> Display preserves scrollTop.
        documentObject.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(workspaceScroll.scrollTop, 640, "Edit -> Display must preserve scrollTop");
        assert.equal(collapsedDuringSameEntityRender, 0, "same-entity Display renders must never collapse scrollTop");

        // 7. Navigating to a different entity resets scrollTop to 0 and clears minHeight.
        expandFileTreeFolder(documentObject, "projects");
        const coreTreeButton = documentObject
            .querySelectorAll(".tree-file-item")
            .find((button) => button.dataset.entityId === CORE_DESIGN_ENTITY_ID);
        assert.ok(coreTreeButton, "Core architecture tree item must render");
        coreTreeButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            documentObject.getElementById("doc-id-badge").textContent,
            CORE_DESIGN_ENTITY_ID,
            "clicking Core architecture must open that entity"
        );
        assert.equal(workspaceScroll.scrollTop, 0, "navigating to a different entity must reset scrollTop to 0");
        assert.equal(displayBlocks.style.minHeight, "", "minHeight must remain empty after entity navigation");
    } finally {
        app.dispose();
    }
});

test("focusInlineTargetPreservingScroll focuses with preventScroll and nudges scrollTop only when target is outside bounds", () => {
    const documentObject = createMockDocument();
    const scrollContainer = documentObject.createElement("div");
    const targetInput = documentObject.createElement("input");
    targetInput.value = "Item text";
    scrollContainer.appendChild(targetInput);
    documentObject.body.appendChild(scrollContainer);

    /** @type {Array<unknown>} */
    const focusCalls = [];
    targetInput.focus = (options) => {
        focusCalls.push(options ?? null);
        documentObject.activeElement = targetInput;
    };
    let selectionRange = null;
    targetInput.setSelectionRange = (start, end) => {
        selectionRange = [start, end];
    };

    scrollContainer.getBoundingClientRect = () => ({ bottom: 600, height: 500, left: 0, right: 800, top: 100, width: 800 });

    // 1. Target already comfortably inside viewport: 0px scroll movement.
    scrollContainer.scrollTop = 500;
    targetInput.getBoundingClientRect = () => ({ bottom: 340, height: 32, left: 40, right: 600, top: 308, width: 560 });
    focusInlineTargetPreservingScroll(targetInput, scrollContainer);
    assert.deepEqual(focusCalls[0], { preventScroll: true });
    assert.deepEqual(selectionRange, [9, 9]);
    assert.equal(scrollContainer.scrollTop, 500, "visible target must not shift scrollTop");

    // 2. Target extends below bottom edge: nudges downward by exact overflow + 16px margin.
    targetInput.getBoundingClientRect = () => ({ bottom: 624, height: 32, left: 40, right: 600, top: 592, width: 560 });
    focusInlineTargetPreservingScroll(targetInput, scrollContainer);
    assert.equal(scrollContainer.scrollTop, 540, "target overflowing bottom must scroll down minimally");

    // 3. Target above top edge: nudges upward by exact overflow + 16px margin.
    scrollContainer.scrollTop = 500;
    targetInput.getBoundingClientRect = () => ({ bottom: 112, height: 32, left: 40, right: 600, top: 80, width: 560 });
    focusInlineTargetPreservingScroll(targetInput, scrollContainer);
    assert.equal(scrollContainer.scrollTop, 464, "target above top must scroll up minimally");

    // 4. Zero-height fallback geometry leaves scrollTop untouched without throwing.
    scrollContainer.scrollTop = 220;
    targetInput.getBoundingClientRect = () => ({ bottom: 0, height: 0, left: 0, right: 0, top: 0, width: 0 });
    focusInlineTargetPreservingScroll(targetInput, scrollContainer);
    assert.equal(scrollContainer.scrollTop, 220, "zero-height mock rect must not corrupt scrollTop");

    // 5. Compact viewport (<= 32px height) clamps vertical margin so visibleTop <= visibleBottom.
    scrollContainer.scrollTop = 100;
    scrollContainer.getBoundingClientRect = () => ({ bottom: 124, height: 24, left: 0, right: 800, top: 100, width: 800 });
    targetInput.getBoundingClientRect = () => ({ bottom: 118, height: 10, left: 40, right: 600, top: 108, width: 560 });
    focusInlineTargetPreservingScroll(targetInput, scrollContainer);
    assert.equal(scrollContainer.scrollTop, 100, "compact viewport with centered target must not shift scrollTop");
    targetInput.getBoundingClientRect = () => ({ bottom: 102, height: 10, left: 40, right: 600, top: 92, width: 560 });
    focusInlineTargetPreservingScroll(targetInput, scrollContainer);
    assert.equal(scrollContainer.scrollTop, 86, "compact viewport clamps margin to floor(height / 4) = 6px");
});
