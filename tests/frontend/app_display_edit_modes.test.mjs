// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Integration tests for orthogonal Display/Edit and Raw toggles, read-only Display mode,
 * selectable/copyable text and link display text, and read-only Raw source mode.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { handleDisplayAddBlock } from "../../plugins/core/app-docs/ui/block_mutation_actions.js";
import { buildReadOnlyBlockMenuItems } from "../../plugins/core/app-docs/ui/context_menu_editor.js";
import {
    getBlockFieldString,
    getBlockFieldsByName,
} from "../../plugins/core/app-docs/ui/nom_ast_helpers.js";
import {
    CORE_DESIGN_ENTITY_ID,
    TASK_TEMPLATE_ENTITY_ID,
    WELCOME_ENTITY_ID,
    createDefaultActiveSchema,
    createFakeTransport,
    expandFileTreeFolder,
    mountApp,
} from "./helpers/app_base_harness.mjs";
import { createMockDocumentFromIndexHtml, flushMicrotasks } from "./helpers/mock_dom.mjs";

function createClipboardGlobal(selectionRef = { text: "" }) {
    const copied = [];
    return {
        copied,
        globalObject: {
            addEventListener() {},
            getSelection() {
                const text = selectionRef.text;
                return {
                    isCollapsed: text.length === 0,
                    toString: () => text,
                };
            },
            innerHeight: 860,
            innerWidth: 1344,
            navigator: {
                clipboard: {
                    async writeText(value) {
                        copied.push(String(value));
                    },
                },
            },
            removeEventListener() {},
        },
    };
}

test("existing documents open in read-only Display mode with minimalist header chrome, promoted WindowShell actions, More popover Delete, and interactive checkboxes", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport();
    const { globalObject } = createClipboardGlobal();
    const app = mountApp({ documentObject, globalObject, transport });

    try {
        await app.ready;

        const modeToggleButton = documentObject.getElementById("mode-toggle-button");
        const modeRawButton = documentObject.getElementById("mode-raw-button");
        assert.ok(modeToggleButton, "mode-toggle-button must exist");
        assert.equal(
            documentObject.getElementById("mode-display-button"),
            null,
            "Display and Edit must be combined into one button"
        );
        assert.equal(
            documentObject.getElementById("mode-edit-button"),
            null,
            "Display and Edit must be combined into one button"
        );
        assert.ok(modeRawButton, "mode-raw-button must exist");
        assert.equal(modeToggleButton.textContent, "Edit");
        assert.equal(modeToggleButton.dataset.mode, "display");
        assert.equal(modeToggleButton.getAttribute("aria-pressed"), null);
        assert.equal(modeRawButton.getAttribute("aria-pressed"), "false");

        const displayPane = documentObject.getElementById("display-pane");
        assert.equal(displayPane.hidden, false);
        assert.equal(displayPane.classList.contains("display-pane-readonly"), true);
        assert.equal(displayPane.dataset.mode, "display");
        assert.equal(documentObject.getElementById("raw-pane").hidden, true);

        // No add-block bar, no add-tag/remove-tag buttons, no drag handles; Delete is always visible
        assert.equal(
            documentObject.getElementById("display-add-block-bar").hidden,
            true,
            "Display mode must hide Add block bar"
        );
        const displayHeader = displayPane.querySelector(".doc-display-header");
        const displayBlocks = documentObject.getElementById("display-blocks");
        const headerMetaSlot = documentObject.getElementById("display-header-meta-slot");
        const tagsSlot = headerMetaSlot?.querySelector(".doc-tags-line") ?? null;
        assert.ok(displayHeader, "Display header must exist");
        assert.ok(headerMetaSlot, "Header metadata slot must exist inside .doc-display-header");
        assert.equal(
            headerMetaSlot.parentNode,
            displayHeader,
            "Tags header slot must sit directly inside .doc-display-header above the divider"
        );
        assert.ok(tagsSlot, "Tags line must render inside .doc-display-header under the title");
        assert.equal(
            displayBlocks.querySelector(".doc-tags-line"),
            null,
            "Tags line must not render below the header divider inside #display-blocks"
        );
        assert.equal(headerMetaSlot.hidden, false, "Tags header slot stays visible when document has tags");
        assert.equal(tagsSlot.hidden, false, "Tags line stays visible when document has tags");
        assert.equal(tagsSlot.querySelector(".tag-chip-add"), null, "Display mode must omit + Add tag");
        assert.equal(
            tagsSlot.querySelector(".tag-chip-remove"),
            null,
            "Display mode must omit tag remove buttons"
        );
        assert.ok(tagsSlot.textContent.includes("#guide"));

        assert.equal(
            displayBlocks.querySelectorAll(".block-reorder-handle").length,
            0,
            "Display mode must not render block drag handles"
        );
        // Minimalist header chrome: window-level actions promote into WindowShell header,
        // redundant path chip demotes when matching subtitle, and destructive Delete stays in More popover.
        const firstTileWindow = documentObject.querySelector('.tile-window[data-type-id="app-docs:documents"]');
        const headerActionsSlot = firstTileWindow?.querySelector(".tile-window-plugin-actions") ?? null;
        assert.equal(Boolean(headerActionsSlot), true, "WindowShell header actions slot must exist");
        assert.equal(
            Boolean(headerActionsSlot?.querySelector("#history-back-button")),
            true,
            "Back button must be promoted into WindowShell header actions"
        );
        assert.equal(
            Boolean(headerActionsSlot?.querySelector("#history-forward-button")),
            true,
            "Forward button must be promoted into WindowShell header actions"
        );
        assert.equal(
            Boolean(headerActionsSlot?.querySelector("#bookmark-toggle-button")),
            true,
            "Bookmark button must be promoted into WindowShell header actions"
        );
        assert.equal(
            Boolean(headerActionsSlot?.querySelector("#split-viewport-button")),
            true,
            "Split right button must be promoted into WindowShell header actions"
        );
        const moreButton = headerActionsSlot?.querySelector("#doc-more-actions-button") ?? null;
        assert.equal(Boolean(moreButton), true, "More overflow button must be promoted into WindowShell header actions");
        assert.equal(
            documentObject.getElementById("workspace-actions").hidden,
            true,
            "Inline delete confirmation bar must stay hidden at rest instead of exposing a permanent red Delete button"
        );
        assert.equal(
            documentObject.getElementById("doc-more-popover").hidden,
            true,
            "More popover must remain closed at rest"
        );
        const docPathButton = documentObject.getElementById("doc-path-button");
        assert.equal(
            docPathButton.dataset.demotedBySubtitle,
            "true",
            "Redundant path chip must demote when identical to WindowShell subtitle"
        );
        assert.equal(docPathButton.hidden, true, "Demoted path chip must be hidden");
        assert.equal(docPathButton.disabled, true, "Display mode path chip must be read-only");
        docPathButton.dispatchEvent({ type: "click" });
        assert.equal(
            documentObject.getElementById("move-file-form").hidden,
            true,
            "Clicking path chip in Display mode must not open Move form"
        );

        // Clicking title, text, properties, or list item text does not enter inline edit
        const titleHeading = documentObject.getElementById("display-title-slot").querySelector("h1");
        assert.equal(titleHeading.classList.contains("doc-title"), true);
        assert.equal(titleHeading.classList.contains("doc-title-readonly"), true);
        titleHeading.dispatchEvent({ type: "click" });
        titleHeading.dispatchEvent({ key: "Enter", type: "keydown" });
        assert.equal(
            documentObject.getElementById("display-title-slot").querySelector("input"),
            null,
            "Display title must not open inline editor"
        );

        const textBody = displayBlocks.querySelector(".block-text-body");
        textBody.dispatchEvent({ type: "click" });
        textBody.dispatchEvent({ key: "Enter", type: "keydown" });
        const propertyValue = displayBlocks.querySelector("dd");
        propertyValue.dispatchEvent({ type: "click" });
        const listItemText = displayBlocks.querySelector(".list-block-item-text");
        listItemText.dispatchEvent({ type: "click" });
        assert.equal(
            displayBlocks.querySelector(".block-card-editing"),
            null,
            "Clicking blocks in Display mode must never open inline edit"
        );

        // Checkboxes stay interactive and toggleable directly in Display mode without entering Edit mode
        const checkbox = displayBlocks.querySelector('input[type="checkbox"]');
        assert.equal(checkbox.disabled, false, "Display list checkboxes must stay clickable");
        assert.equal(checkbox.checked, false);
        checkbox.dispatchEvent({ type: "change" });
        await flushMicrotasks();
        assert.equal(
            transport.calls.saveEntity.length,
            1,
            "Toggling a list checkbox in Display mode must persist changes"
        );
        assert.equal(
            getBlockFieldsByName(transport.calls.saveEntity[0].entity.blocks[2], "item")[0].arguments[1].value,
            "checked"
        );
        assert.equal(
            modeToggleButton.textContent,
            "Edit",
            "Toggling a checkbox must keep Display mode active"
        );
        assert.equal(modeToggleButton.dataset.mode, "display");
        assert.equal(
            displayBlocks.querySelector(".block-card-editing"),
            null,
            "Toggling a checkbox in Display mode must not open inline edit"
        );
        assert.equal(displayBlocks.querySelector('input[type="checkbox"]').checked, true);

        // Unchecking in Display mode persists cleanly too
        displayBlocks.querySelector('input[type="checkbox"]').dispatchEvent({ type: "change" });
        await flushMicrotasks();
        assert.equal(transport.calls.saveEntity.length, 2);
        assert.equal(
            getBlockFieldsByName(transport.calls.saveEntity[1].entity.blocks[2], "item")[0].arguments[1].value,
            "unchecked"
        );
        assert.equal(displayBlocks.querySelector('input[type="checkbox"]').checked, false);

        // Clicking single toggle switches into Edit mode and restores editing controls
        modeToggleButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const editTagsSlot = documentObject
            .getElementById("display-header-meta-slot")
            .querySelector(".doc-tags-line");
        assert.equal(modeToggleButton.textContent, "Display");
        assert.equal(modeToggleButton.dataset.mode, "edit");
        assert.equal(modeToggleButton.getAttribute("aria-pressed"), null);
        assert.equal(displayPane.classList.contains("display-pane-readonly"), false);
        assert.equal(documentObject.getElementById("display-add-block-bar").hidden, false);
        const editAddTagButton = editTagsSlot.querySelector(".tag-chip-add");
        assert.ok(editAddTagButton, "Edit mode must restore + Add tag");
        assert.equal(
            editAddTagButton.classList.contains("tag-chip"),
            true,
            "+ Add tag button must carry .tag-chip styling class"
        );
        assert.equal(editAddTagButton.textContent, "+ Add tag");
        assert.ok(editTagsSlot.querySelector(".tag-chip-remove"), "Edit mode must restore tag remove button");
        assert.equal(displayBlocks.querySelectorAll(".block-reorder-handle").length, 3);
        assert.equal(
            displayBlocks.querySelectorAll(".block-card")[0].classList.contains("block-card-properties"),
            true,
            "Edit resting cards must share block-type classes with Display mode for identical styling"
        );
        assert.equal(
            displayBlocks.querySelectorAll(".block-card")[1].classList.contains("block-card-text"),
            true
        );
        assert.equal(
            documentObject.getElementById("workspace-actions").hidden,
            true,
            "Edit mode must keep destructive Delete tucked inside More popover at rest"
        );
        assert.equal(docPathButton.disabled, false);
        assert.equal(displayBlocks.querySelector('input[type="checkbox"]').disabled, false);

        // Opening More popover in Edit mode exposes Rename / move and Delete, and Escape dismisses it cleanly.
        moreButton.dispatchEvent({ type: "click" });
        assert.equal(documentObject.getElementById("doc-more-popover").hidden, false);
        assert.equal(documentObject.getElementById("rename-doc-button").disabled, false);
        documentObject.dispatchEvent({ key: "Escape", type: "keydown" });
        assert.equal(documentObject.getElementById("doc-more-popover").hidden, true);

        // Clicking Rename / move inside More opens #move-file-form and closes popover.
        moreButton.dispatchEvent({ type: "click" });
        documentObject.getElementById("rename-doc-button").dispatchEvent({ type: "click" });
        assert.equal(documentObject.getElementById("doc-more-popover").hidden, true);
        assert.equal(documentObject.getElementById("move-file-form").hidden, false);
        documentObject.getElementById("cancel-move-button").dispatchEvent({ type: "click" });
        assert.equal(documentObject.getElementById("move-file-form").hidden, true);
    } finally {
        app.dispose();
    }
});

test("Display mode renders selectable links that copy display text and omits mutating context menu actions", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport();
    const welcome = await transport.getEntity(WELCOME_ENTITY_ID);
    welcome.file.entity.blocks[1].children[0].arguments[0].value =
        `Review [[${CORE_DESIGN_ENTITY_ID}]] and [[${CORE_DESIGN_ENTITY_ID}|Architecture Guide]] carefully.`;
    await transport.saveEntity(welcome.file);
    transport.calls.saveEntity.length = 0;

    const selectionRef = { text: "" };
    const { copied, globalObject } = createClipboardGlobal(selectionRef);
    const app = mountApp({ documentObject, globalObject, transport });

    try {
        await app.ready;
        await flushMicrotasks();

        const displayBlocks = documentObject.getElementById("display-blocks");
        const links = displayBlocks.querySelector(".block-text-body").querySelectorAll(".nom-link");
        assert.equal(links.length, 2, "Text block must render both interlinks");
        assert.equal(
            links[0].tagName,
            "SPAN",
            "Interlinks must render as inline <span> elements for seamless text selection"
        );
        assert.equal(links[0].getAttribute("role"), "link");
        assert.equal(links[0].textContent, "Core architecture");
        assert.equal(links[1].textContent, "Architecture Guide");
        assert.equal(
            displayBlocks.querySelector(".block-text-body").textContent,
            "Review Core architecture and Architecture Guide carefully.",
            "Rendered block text must expose only display text for links"
        );

        // Drag-selecting across a link suppresses navigation on mouseup click
        selectionRef.text = "Core architecture";
        links[0].dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            documentObject.getElementById("doc-id-badge").textContent,
            WELCOME_ENTITY_ID,
            "Clicking a link while text is selected must not navigate away"
        );

        // Right-clicking a link in Display mode offers Copy (selection), Copy link text, and Open link
        links[1].dispatchEvent({ clientX: 320, clientY: 220, type: "contextmenu" });
        const menu = documentObject.body.querySelector(".context-menu");
        assert.equal(menu.hidden, false);
        const linkMenuItems = menu.querySelectorAll(".context-menu-item");
        const linkLabels = linkMenuItems.map((item) => item.textContent);
        assert.ok(linkLabels.some((label) => label.includes("Copy")));
        assert.ok(linkLabels.includes("Copy link text"));
        assert.ok(linkLabels.includes("Open link"));
        assert.ok(linkLabels.includes("Open link in new window"));
        assert.equal(linkLabels.includes("Edit block"), false);
        assert.equal(linkLabels.includes("Remove block"), false);

        linkMenuItems
            .find((item) => item.textContent === "Copy link text")
            .dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.deepEqual(copied, ["Architecture Guide"]);

        // Clicking "Open link in new window" opens the linked entity in a second tiled window
        links[1].dispatchEvent({ clientX: 320, clientY: 220, type: "contextmenu" });
        menu.querySelectorAll(".context-menu-item")
            .find((item) => item.textContent === "Open link in new window")
            .dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const linkSpawnedWindows = documentObject.querySelectorAll(
            '.tile-window[data-type-id="app-docs:documents"]'
        );
        assert.equal(
            linkSpawnedWindows.length,
            2,
            "Open link in new window must spawn a second tiled app-base window"
        );
        const linkedWindowId = linkSpawnedWindows[1].dataset.windowId;
        assert.equal(
            documentObject.getElementById(`${linkedWindowId}-doc-id-badge`).textContent,
            CORE_DESIGN_ENTITY_ID
        );
        linkSpawnedWindows[1].querySelector(".tile-window-close-btn").dispatchEvent({ type: "click" });
        await flushMicrotasks();

        // Right-clicking a block card in Display mode copies plain display text (links as display text)
        selectionRef.text = "";
        const textCard = displayBlocks.querySelectorAll(".block-card")[1];
        textCard.dispatchEvent({ clientX: 360, clientY: 240, type: "contextmenu" });
        const blockMenuItems = menu.querySelectorAll(".context-menu-item");
        const blockLabels = blockMenuItems.map((item) => item.textContent);
        assert.ok(blockLabels.includes("Copy text"));
        assert.equal(blockLabels.includes("Edit block"), false);
        assert.equal(blockLabels.includes("Duplicate block"), false);
        assert.equal(blockLabels.includes("Remove block"), false);

        blockMenuItems
            .find((item) => item.textContent === "Copy text")
            .dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            copied[copied.length - 1],
            "Review Core architecture and Architecture Guide carefully."
        );

        // Plain click on link with empty selection navigates cleanly
        links[0].dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(documentObject.getElementById("doc-id-badge").textContent, CORE_DESIGN_ENTITY_ID);
    } finally {
        app.dispose();
    }
});

test("Raw toggle works independently in Display (read-only copyable) and Edit (manual-save) modes", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport();
    const { copied, globalObject } = createClipboardGlobal();
    const app = mountApp({ documentObject, globalObject, transport });

    try {
        await app.ready;

        const modeToggleButton = documentObject.getElementById("mode-toggle-button");
        const modeRawButton = documentObject.getElementById("mode-raw-button");
        const rawPane = documentObject.getElementById("raw-pane");
        const displayPane = documentObject.getElementById("display-pane");
        const rawEditor = documentObject.getElementById("raw-nom-editor");
        const rawNote = documentObject.getElementById("raw-mode-note");

        // 1. Toggle Raw ON while in Display mode -> read-only source view
        modeRawButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(rawPane.hidden, false);
        assert.equal(displayPane.hidden, true);
        assert.equal(modeRawButton.getAttribute("aria-pressed"), "true");
        assert.equal(modeToggleButton.textContent, "Edit");
        assert.equal(modeToggleButton.dataset.mode, "display");
        assert.equal(rawEditor.readOnly, true, "Raw editor must be readOnly in Display mode");
        assert.equal(rawEditor.getAttribute("aria-readonly"), "true");
        assert.equal(rawEditor.classList.contains("raw-nom-editor-readonly"), true);
        assert.ok(rawNote.textContent.includes("Read-only"));

        // Synthetic input/blur in Display + Raw mode must not persist or mutate canonical source
        const originalRaw = rawEditor.value;
        rawEditor.value = "ATTEMPTED_EDIT";
        rawEditor.dispatchEvent({ type: "input" });
        rawEditor.dispatchEvent({ type: "focusout" });
        await flushMicrotasks();
        assert.equal(transport.calls.saveRawNomFile.length, 0);
        assert.equal(rawEditor.value, originalRaw);

        // Right-click on read-only Raw textarea offers Copy and Select all without formatting actions
        rawEditor.setSelectionRange(0, 8);
        rawEditor.dispatchEvent({ clientX: 400, clientY: 300, type: "contextmenu" });
        const menu = documentObject.body.querySelector(".context-menu");
        const rawMenuItems = menu.querySelectorAll(".context-menu-item");
        const rawLabels = rawMenuItems.map((item) => item.textContent);
        assert.ok(rawLabels.some((label) => label.includes("Copy")));
        assert.ok(rawLabels.some((label) => label.includes("Select all")));
        assert.equal(rawLabels.some((label) => label.includes("Bold")), false);
        assert.equal(rawLabels.some((label) => label.includes("Insert interlink")), false);
        rawMenuItems
            .find((item) => item.textContent.includes("Copy"))
            .dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(copied[0], originalRaw.slice(0, 8));

        // 2. Switch to Edit while Raw stays ON -> editable raw source
        modeToggleButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(rawPane.hidden, false, "Switching Display -> Edit must keep Raw active");
        assert.equal(modeToggleButton.textContent, "Display");
        assert.equal(modeToggleButton.dataset.mode, "edit");
        assert.equal(modeRawButton.getAttribute("aria-pressed"), "true");
        assert.equal(rawEditor.readOnly, false, "Raw editor must be editable in Edit mode");
        assert.equal(rawEditor.getAttribute("aria-readonly"), "false");
        assert.equal(rawEditor.classList.contains("raw-nom-editor-readonly"), false);

        // Unsaved Raw Edit changes refuse silent auto-save when switching Edit -> Display
        rawEditor.value = `NOM 1.0.0\n\ndocument ${WELCOME_ENTITY_ID} {\n    BROKEN_SYNTAX\n}\n`;
        rawEditor.dispatchEvent({ type: "input" });
        const rawSaveButton = documentObject.getElementById("raw-save-button");
        assert.equal(rawSaveButton.disabled, false, "Save button must enable when Raw buffer is dirty");
        modeToggleButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            transport.calls.saveRawNomFile.length,
            0,
            "Switching modes in Raw Edit mode must not silently auto-save"
        );
        assert.equal(modeToggleButton.dataset.mode, "edit");

        // Clicking Save persists faulty .nom, locking Raw and highlighting the error, then Edit -> Display works
        rawSaveButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(transport.calls.saveRawNomFile.length, 1);
        modeToggleButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(modeToggleButton.textContent, "Edit");
        assert.equal(modeToggleButton.dataset.mode, "display");
        assert.equal(rawPane.hidden, false, "Invalid .nom must remain in Raw mode");
        assert.equal(rawEditor.readOnly, true);
        assert.equal(modeRawButton.disabled, true, "Raw toggle must stay locked while error exists");
        assert.equal(documentObject.getElementById("raw-error-banner").hidden, false);
        assert.equal(
            documentObject.getElementById("raw-editor-highlights").querySelector(".raw-error-mark")
                ?.textContent,
            "BROKEN_SYNTAX"
        );
        assert.equal(rawEditor.value, `NOM 1.0.0\n\ndocument ${WELCOME_ENTITY_ID} {\n    BROKEN_SYNTAX\n}\n`);

        // Attempting to turn Raw OFF while faulty keeps Raw locked
        modeRawButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(rawPane.hidden, false);
        assert.equal(displayPane.hidden, true);

        // Switching back to Edit, fixing syntax, clicking Save, and clicking Display saves cleanly and unlocks Raw
        modeToggleButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        rawEditor.value = `NOM 1.0.0\n\ndocument ${WELCOME_ENTITY_ID} {\n    doc_spec 0.1.0\n    tags "saved"\n}\n`;
        rawEditor.dispatchEvent({ type: "input" });
        rawSaveButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        modeToggleButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(transport.calls.saveRawNomFile.length, 2);
        assert.equal(documentObject.getElementById("raw-error-banner").hidden, true);
        assert.equal(
            documentObject.getElementById("raw-editor-highlights").querySelector(".raw-error-mark"),
            null
        );
        assert.equal(modeRawButton.disabled, false, "Fixing .nom errors must unlock Raw toggle");
        assert.equal(rawPane.hidden, false);
        assert.equal(modeToggleButton.textContent, "Edit");
        assert.equal(modeToggleButton.dataset.mode, "display");
        assert.equal(modeRawButton.getAttribute("aria-pressed"), "true");
        assert.equal(rawEditor.readOnly, true);

        // 3. Clicking Raw again toggles Raw OFF back to rendered Display view
        modeRawButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(rawPane.hidden, true);
        assert.equal(displayPane.hidden, false);
        assert.equal(modeRawButton.getAttribute("aria-pressed"), "false");
        assert.equal(modeToggleButton.textContent, "Edit");
        assert.equal(modeToggleButton.dataset.mode, "display");
    } finally {
        app.dispose();
    }
});

test("newly created empty files and documents open directly in Edit mode and Display hides empty tag bar", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport();
    const { globalObject } = createClipboardGlobal();
    const app = mountApp({ documentObject, globalObject, transport });

    try {
        await app.ready;
        const modeToggleButton = documentObject.getElementById("mode-toggle-button");
        assert.equal(modeToggleButton.textContent, "Edit");
        assert.equal(modeToggleButton.dataset.mode, "display");

        // Create empty file -> switches tab directly into Edit mode with inline title focused
        documentObject
            .getElementById("explorer-new-empty-file-button")
            .dispatchEvent({ type: "click" });
        await flushMicrotasks();

        assert.equal(
            modeToggleButton.textContent,
            "Display",
            "New empty file must open in Edit mode showing the Display switch button"
        );
        assert.equal(modeToggleButton.dataset.mode, "edit");
        assert.equal(
            documentObject.getElementById("mode-raw-button").getAttribute("aria-pressed"),
            "false"
        );
        assert.ok(
            documentObject.getElementById("display-title-slot").querySelector("input"),
            "New empty file must focus inline title input"
        );
        const headerMetaSlot = documentObject.getElementById("display-header-meta-slot");
        assert.equal(
            headerMetaSlot.hidden,
            false,
            "Edit mode keeps header tags slot visible for adding first tag"
        );
        assert.equal(
            headerMetaSlot.querySelector(".doc-tags-line").hidden,
            false,
            "Edit mode keeps tags bar visible for adding first tag"
        );
        assert.equal(
            documentObject.getElementById("display-blocks").querySelector(".doc-tags-line"),
            null,
            "Tags bar must not render inside #display-blocks"
        );

        // Switching to Display mode hides empty tag bar and add-block bar
        modeToggleButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(modeToggleButton.textContent, "Edit");
        assert.equal(modeToggleButton.dataset.mode, "display");
        assert.equal(
            headerMetaSlot.hidden,
            true,
            "Display mode must hide header tags slot when document has zero tags"
        );
        assert.equal(
            headerMetaSlot.querySelector(".doc-tags-line").hidden,
            true,
            "Display mode must hide tags slot when document has zero tags"
        );
        assert.equal(
            documentObject.getElementById("display-blocks").querySelector(".empty-blocks-hint").textContent,
            "This document has no building blocks yet."
        );

        // Create document from drawer -> opens directly in Edit mode
        documentObject.getElementById("toggle-create-drawer-button").dispatchEvent({ type: "click" });
        documentObject.getElementById("create-title-input").value = "New From Drawer";
        documentObject.getElementById("create-doc-form").dispatchEvent({ type: "submit" });
        await flushMicrotasks();
        assert.equal(
            modeToggleButton.textContent,
            "Display",
            "New document created from drawer must open in Edit mode"
        );
        assert.equal(modeToggleButton.dataset.mode, "edit");
        assert.equal(
            documentObject.getElementById("mode-raw-button").getAttribute("aria-pressed"),
            "false"
        );
    } finally {
        app.dispose();
    }
});

test("switching Edit -> Display saves dirty inline edits, guards validation errors, preserves per-tab modes, and routes checkbox right-clicks to block menu", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport();
    const { globalObject } = createClipboardGlobal();
    const app = mountApp({ documentObject, globalObject, transport });

    try {
        await app.ready;
        const displayBlocks = documentObject.getElementById("display-blocks");
        const modeToggleButton = documentObject.getElementById("mode-toggle-button");
        const modeRawButton = documentObject.getElementById("mode-raw-button");

        // 1. Right-clicking checklist checkbox in Display mode opens block read-only menu, not input menu
        const checkbox = displayBlocks.querySelector('input[type="checkbox"]');
        checkbox.dispatchEvent({ clientX: 310, clientY: 260, type: "contextmenu" });
        const menu = documentObject.body.querySelector(".context-menu");
        const checkboxMenuLabels = menu
            .querySelectorAll(".context-menu-item")
            .map((item) => item.textContent);
        assert.ok(checkboxMenuLabels.includes("Copy text"));
        assert.equal(checkboxMenuLabels.includes("Select all"), false);
        documentObject.body.dispatchEvent({ key: "Escape", type: "keydown" });

        // 2. Edit block inline then click toggle -> auto-saves and switches to Display
        modeToggleButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        displayBlocks.querySelector(".block-text-body").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const textarea = displayBlocks.querySelector("textarea");
        textarea.value = "Saved on Display switch";
        textarea.dispatchEvent({ type: "input" });
        modeToggleButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        assert.equal(transport.calls.saveEntity.length, 1);
        assert.equal(
            getBlockFieldString(transport.calls.saveEntity[0].entity.blocks[1], "body", ""),
            "Saved on Display switch"
        );
        assert.equal(modeToggleButton.textContent, "Edit");
        assert.equal(modeToggleButton.dataset.mode, "display");
        assert.equal(displayBlocks.querySelector(".block-card-editing"), null);

        // 3. Invalid inline property edit blocks leaving Edit -> Display so unsaved work is not lost
        modeToggleButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        displayBlocks.querySelector(".inline-editable-cell").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const keyInput = displayBlocks.querySelector(".prop-key-input");
        keyInput.value = "Bad Key";
        keyInput.dispatchEvent({ type: "input" });
        modeToggleButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            modeToggleButton.textContent,
            "Display",
            "Validation error must keep Edit mode active"
        );
        assert.equal(modeToggleButton.dataset.mode, "edit");
        assert.equal(documentObject.querySelectorAll(".tile-toast").at(-1)?.dataset.tone, "error");
        keyInput.dispatchEvent({ key: "Escape", type: "keydown" });
        await flushMicrotasks();

        // 4. Per-tab mode persistence: Tab 1 stays Edit + Raw ON while Ctrl+Click Tab 2 opens in Display + Raw OFF
        modeRawButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(modeToggleButton.textContent, "Display");
        assert.equal(modeToggleButton.dataset.mode, "edit");
        assert.equal(modeRawButton.getAttribute("aria-pressed"), "true");
        assert.equal(documentObject.getElementById("raw-nom-editor").readOnly, false);

        // Middle-click opens Core architecture in a new tiled window in Display mode while Window 1 stays Edit + Raw ON
        expandFileTreeFolder(documentObject, "projects");
        const coreFileButton = documentObject
            .getElementById("document-list")
            .querySelectorAll(".tree-file-item")
            .find((button) => button.dataset.entityId === CORE_DESIGN_ENTITY_ID);
        coreFileButton.dispatchEvent({ button: 1, type: "auxclick" });
        await flushMicrotasks();

        const tiledWindows = documentObject.querySelectorAll('.tile-window[data-type-id="app-docs:documents"]');
        assert.equal(tiledWindows.length, 2, "Middle-click must open the file in a new tiled window");
        const secondWindowId = tiledWindows[1].dataset.windowId;
        assert.equal(documentObject.getElementById(`${secondWindowId}-mode-toggle-button`).textContent, "Edit");
        assert.equal(documentObject.getElementById(`${secondWindowId}-mode-toggle-button`).dataset.mode, "display");
        assert.equal(
            documentObject.getElementById(`${secondWindowId}-mode-raw-button`).getAttribute("aria-pressed"),
            "false"
        );
        assert.equal(documentObject.getElementById(`${secondWindowId}-display-pane`).hidden, false);

        // Window 1 keeps Edit + Raw ON independently
        assert.equal(modeToggleButton.textContent, "Display");
        assert.equal(modeToggleButton.dataset.mode, "edit");
        assert.equal(modeRawButton.getAttribute("aria-pressed"), "true");
        assert.equal(documentObject.getElementById("raw-pane").hidden, false);
        assert.equal(documentObject.getElementById("raw-nom-editor").readOnly, false);

        // 5. Two-step Delete works directly from More popover in Display mode too
        modeRawButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        modeToggleButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(modeToggleButton.textContent, "Edit");
        assert.equal(modeToggleButton.dataset.mode, "display");
        assert.equal(documentObject.getElementById("workspace-actions").hidden, true);
        documentObject.getElementById("doc-more-actions-button").dispatchEvent({ type: "click" });
        assert.equal(documentObject.getElementById("doc-more-popover").hidden, false);
        assert.equal(
            documentObject.getElementById("rename-doc-button").disabled,
            true,
            "Rename / move inside More popover must be disabled in Display mode"
        );
        documentObject.getElementById("delete-doc-button").dispatchEvent({ type: "click" });
        assert.equal(documentObject.getElementById("doc-more-popover").hidden, true);
        assert.equal(documentObject.getElementById("workspace-actions").hidden, false);
        assert.equal(documentObject.getElementById("delete-confirm-group").hidden, false);
        documentObject.getElementById("cancel-delete-button").dispatchEvent({ type: "click" });
        assert.equal(documentObject.getElementById("delete-confirm-group").hidden, true);
        assert.equal(documentObject.getElementById("workspace-actions").hidden, true);
    } finally {
        app.dispose();
    }
});

test("adding, duplicating, and reordering blocks never leaves a persistent highlight border in Edit or Display mode", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport();
    const { globalObject } = createClipboardGlobal();
    const app = mountApp({ documentObject, globalObject, transport });

    try {
        await app.ready;
        const displayBlocks = documentObject.getElementById("display-blocks");
        const modeToggleButton = documentObject.getElementById("mode-toggle-button");

        // Switch into Edit mode
        modeToggleButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        // Add a text block, write content, and commit via Done
        const addTextButton = documentObject
            .getElementById("display-add-block-bar")
            .querySelectorAll("button")
            .find((button) => button.getAttribute("data-display-add-block") === "text");
        addTextButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const textarea = displayBlocks.querySelector("textarea");
        textarea.value = "Newly added paragraph";
        textarea.dispatchEvent({ type: "input" });
        const doneButton = displayBlocks
            .querySelectorAll("button")
            .find((button) => button.textContent === "Done");
        doneButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        assert.equal(
            displayBlocks.querySelector(".block-card-highlighted"),
            null,
            "Newly added text block must not keep a highlight border after finishing edit"
        );

        // Add a list block, switch straight to Display mode -> no highlight border
        const addListButton = documentObject
            .getElementById("display-add-block-bar")
            .querySelectorAll("button")
            .find((button) => button.getAttribute("data-display-add-block") === "list");
        addListButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        modeToggleButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            displayBlocks.querySelector(".block-card-highlighted"),
            null,
            "Switching to Display mode after adding a block must leave zero highlighted borders"
        );

        // Copy/Paste and reorder blocks in Edit mode -> no persistent highlight border
        modeToggleButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const lastCard = displayBlocks.querySelectorAll(".block-card").at(-1);
        lastCard.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            displayBlocks
                .querySelectorAll("button")
                .find((button) => button.textContent === "Duplicate"),
            undefined,
            "Duplicate button must be removed from block editor toolbar"
        );
        const copyButton = displayBlocks
            .querySelectorAll("button")
            .find((button) => button.textContent === "Copy");
        assert.ok(copyButton, "Copy button must appear in block editor toolbar");
        copyButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const activeCard = displayBlocks.querySelectorAll(".block-card").at(-1);
        activeCard.dispatchEvent({ clientX: 60, clientY: 60, type: "contextmenu" });
        await flushMicrotasks();
        const pasteBelowItem = documentObject
            .querySelectorAll(".context-menu-item")
            .find((item) => item.textContent?.includes("Paste block below"));
        assert.ok(pasteBelowItem, "Paste block below must appear after copying a block");
        pasteBelowItem.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            displayBlocks.querySelector(".block-card-highlighted"),
            null,
            "Pasting a block must not leave a stuck highlight border"
        );

        const pastedCard = displayBlocks.querySelectorAll(".block-card").at(-1);
        pastedCard.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const upButton = displayBlocks
            .querySelectorAll("button")
            .find((button) => button.textContent === "Up");
        upButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const finishMoveButton = displayBlocks
            .querySelectorAll("button")
            .find((button) => button.textContent === "Done");
        finishMoveButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            displayBlocks.querySelector(".block-card-highlighted"),
            null,
            "Reordering a block must not leave a stuck highlight border"
        );
    } finally {
        app.dispose();
    }
});

test("initial startup with closed runtime vaultEpoch 0 and subsequent vault switches mount custom document view immediately", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const baseTransport = createFakeTransport();
    let backendVaultEpoch = 0;
    let currentVaultPath = null;
    const startupTransport = {
        ...baseTransport,
        async getRuntimeStatus() {
            return {
                applicationName: "Stratomicon",
                coreVersion: "0.1.0",
                eventSeq: 0,
                externalPluginsPath: null,
                health: "ready",
                mode: "local_vault",
                vaultEpoch: backendVaultEpoch,
                vaultPath: currentVaultPath,
                vaultState: currentVaultPath === null ? "closed" : "open",
            };
        },
        async listVaults() {
            return {
                activeVaultId: currentVaultPath === "/tmp/second-vault" ? "vlt-two" : "vlt-one",
                activeVaultPath: currentVaultPath,
                vaults: [
                    {
                        id: "vlt-one",
                        name: "Primary",
                        parentPath: "/tmp",
                        path: "/tmp/demo-vault",
                    },
                    {
                        id: "vlt-two",
                        name: "Secondary",
                        parentPath: "/tmp",
                        path: "/tmp/second-vault",
                    },
                ],
            };
        },
        async openVault(rawPath, seedIfEmpty, mustExist) {
            // Simulate real CoreApi vault epoch progression: closed -> open (+1), open -> close + open (+2).
            backendVaultEpoch += currentVaultPath === null ? 1 : 2;
            currentVaultPath = rawPath ?? "/tmp/demo-vault";
            const snapshot = await baseTransport.openVault(currentVaultPath, seedIfEmpty, mustExist);
            return { ...snapshot, vaultPath: currentVaultPath };
        },
    };

    const { globalObject } = createClipboardGlobal();
    const app = mountApp({ documentObject, globalObject, transport: startupTransport });

    try {
        await app.ready;
        await flushMicrotasks();

        const displayBlocks = documentObject.getElementById("display-blocks");
        assert.ok(
            displayBlocks.querySelector("stratomicon-document-view"),
            "Initial document on app startup must mount <stratomicon-document-view> immediately"
        );
        assert.equal(
            displayBlocks.querySelector(".schema-entity-fields-panel"),
            null,
            "Initial document on app startup must not fall back to generic schema_form_view"
        );
        assert.ok(
            documentObject.getElementById("display-header-meta-slot").textContent.includes("#guide"),
            "Initial document tags must render inside .doc-display-header on startup"
        );

        // Switch to second vault (backend epoch jumps 1 -> 3 while app-base vaultGeneration increments 1 -> 2).
        documentObject.getElementById("ribbon-vault-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const vaultRows = documentObject
            .getElementById("vault-manager-list")
            .querySelectorAll(".vault-list-item-btn");
        assert.equal(vaultRows.length, 2);
        vaultRows[1].dispatchEvent({ type: "click" });
        await flushMicrotasks();
        await flushMicrotasks();

        assert.equal(backendVaultEpoch, 3);
        const switchedDisplayBlocks = documentObject.getElementById("display-blocks");
        assert.ok(
            switchedDisplayBlocks?.querySelector("stratomicon-document-view"),
            "Switching vaults (+2 backend vaultEpoch jump) must still mount <stratomicon-document-view>"
        );
        assert.equal(
            switchedDisplayBlocks?.querySelector(".schema-entity-fields-panel"),
            null,
            "Switching vaults must not fall back to generic schema_form_view"
        );
    } finally {
        app.dispose();
    }
});

test("setEditMode and setRawMode abort cleanly if vaultGeneration changes or pane closes while awaiting save", async () => {
    const { setEditMode, setRawMode } = await import(
        "../../plugins/core/app-docs/ui/pane_mode_actions.js"
    );

    let renderCalls = 0;
    let markDirtyCalls = 0;
    const makeRuntimeAndControllers = (onEnsureSave) => {
        const pane = {
            activeDetail: { file: { entity: { id: WELCOME_ENTITY_ID } }, relativePath: "Welcome.nom" },
            activeInvalidNom: null,
            draftTitle: null,
            editMode: true,
            highlightedBlockId: null,
            inlineAutoSaved: false,
            inlineOriginFile: null,
            inlineTarget: null,
            paneId: "win-1",
            rawMode: false,
            viewport: { moveFileForm: { hidden: false } },
        };
        const windows = new Map([["win-1", pane]]);
        const runtime = {
            autocomplete: { close() {} },
            disposed: false,
            getPane: (id) => windows.get(id ?? "win-1") ?? null,
            markSessionStateDirty: () => {
                markDirtyCalls += 1;
            },
            state: {
                vaultGeneration: 1,
                workspace: {
                    focusedPaneId: "win-1",
                    panes: {
                        "win-1": {
                            editMode: true,
                            entityId: WELCOME_ENTITY_ID,
                            highlightedBlockId: null,
                            history: [WELCOME_ENTITY_ID],
                            historyIndex: 0,
                            rawMode: false,
                            scrollTop: 0,
                            vaultFilePath: null,
                        },
                    },
                },
            },
            windows,
        };
        const controllers = {
            inline: { clearPendingInlineBlur() {} },
            renderer: {
                renderActiveWorkspace() {
                    renderCalls += 1;
                },
            },
            save: {
                clearAutoSaveTimer() {},
                clearRawValidationTimer() {},
                ensureActiveChangesSaved: async () => onEnsureSave(runtime, pane),
                isRawDirty: () => false,
                setNotice() {},
            },
        };
        return { controllers, pane, runtime };
    };

    // 1. setEditMode(false) while vaultGeneration advances during ensureActiveChangesSaved -> must bail out.
    const editCase = makeRuntimeAndControllers((rt) => {
        rt.state.vaultGeneration = 2;
        return true;
    });
    await setEditMode(editCase.runtime, editCase.controllers, false, "win-1");
    assert.equal(
        editCase.pane.editMode,
        true,
        "setEditMode must not mutate pane.editMode after vaultGeneration changes"
    );
    assert.equal(renderCalls, 0);
    assert.equal(markDirtyCalls, 0);

    // 2. setRawMode(true) while pane is closed/unmounted during ensureActiveChangesSaved -> must bail out.
    const rawCase = makeRuntimeAndControllers((rt) => {
        rt.windows.delete("win-1");
        return true;
    });
    await setRawMode(rawCase.runtime, rawCase.controllers, true, "win-1");
    assert.equal(
        rawCase.pane.rawMode,
        false,
        "setRawMode must not mutate pane.rawMode after pane closes during await"
    );
    assert.equal(renderCalls, 0);
    assert.equal(markDirtyCalls, 0);
});

test("Edit mode immediately persists added divider block, opens list block on starter item, and formats Display copy text cleanly", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport();
    const { copied, globalObject } = createClipboardGlobal();
    const app = mountApp({ documentObject, globalObject, transport });
    try {
        await app.ready;
        await flushMicrotasks();

        const modeToggleButton = documentObject.getElementById("mode-toggle-button");
        modeToggleButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const initialSaves = transport.calls.saveEntity.length;
        const addDividerButton = documentObject
            .getElementById("display-add-block-bar")
            .querySelectorAll("button")
            .find((button) => button.getAttribute("data-display-add-block") === "divider");
        assert.ok(addDividerButton, "Add block bar must expose Divider button");
        addDividerButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        assert.equal(
            transport.calls.saveEntity.length,
            initialSaves + 1,
            "adding zero-field divider block must persist immediately without opening an empty inline editor"
        );
        const displayBlocks = documentObject.getElementById("display-blocks");
        assert.equal(
            displayBlocks.querySelector(".block-card-editing"),
            null,
            "adding divider must not leave an open empty inline editor"
        );
        const dividerCard = displayBlocks.querySelector('.block-card[data-block-directive="divider"]');
        assert.ok(dividerCard, "persisted divider card must render");
        assert.ok(dividerCard.querySelector("hr.divider-block-rule"), "divider card must render <hr>");

        // Adding a list block opens inline edit with starter item input ready.
        const addListButton = documentObject
            .getElementById("display-add-block-bar")
            .querySelectorAll("button")
            .find((button) => button.getAttribute("data-display-add-block") === "list");
        assert.ok(addListButton, "Add block bar must expose List button");
        addListButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const editingListCard = displayBlocks.querySelector(
            '.block-card-editing[data-block-directive="list"]'
        );
        assert.ok(editingListCard, "adding list block must open inline editor");
        const firstListInput = editingListCard.querySelector("input.text-input");
        assert.ok(firstListInput, "new list block editor must expose starter item input");
        firstListInput.value = `Parent [[${CORE_DESIGN_ENTITY_ID}]]`;
        firstListInput.dispatchEvent({ type: "input" });
        const doneButton = editingListCard
            .querySelectorAll("button")
            .find((button) => button.textContent === "Done");
        doneButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        // Display context menu formats list display text and omits Copy text for divider.
        const savedEntity = transport.calls.saveEntity.at(-1).entity;
        const savedDivider = savedEntity.blocks.find((block) => block.directive === "divider");
        const savedList = savedEntity.blocks.find((block) => block.directive === "list" && block.id !== "lSt1");
        savedList.children.push({
            arguments: [
                { kind: "bare", value: "1" },
                { kind: "bare", value: "bullet" },
                { kind: "quoted", value: "Nested child" },
            ],
            kind: "field",
            name: "item",
        });

        const menuContext = {
            actions: {
                copyText(text) {
                    copied.push(text);
                },
                navigateLink() {},
                setEditMode() {},
                setRawMode() {},
            },
            pane: {
                activeDetail: { file: { deleted: [], entity: savedEntity, nomVersion: "1.0.0" } },
                activeInvalidNom: null,
                draftFile: null,
                editMode: false,
                rawMode: false,
            },
            paneId: "win-1",
            state: {
                entityLookup: new Map([
                    [CORE_DESIGN_ENTITY_ID, { id: CORE_DESIGN_ENTITY_ID, titlePlain: "Core architecture" }],
                ]),
            },
        };
        const dividerMenu = buildReadOnlyBlockMenuItems(savedDivider.id, null, menuContext);
        assert.equal(
            dividerMenu.some((item) => item.label === "Copy text"),
            false,
            "divider Display context menu must omit Copy text"
        );

        const listMenu = buildReadOnlyBlockMenuItems(savedList.id, null, menuContext);
        const copyListAction = listMenu.find((item) => item.label === "Copy text");
        assert.ok(copyListAction, "list Display context menu must expose Copy text");
        copyListAction.onSelect();
        assert.equal(copied.at(-1), "- Parent Core architecture\n  - Nested child");
    } finally {
        app.dispose();
    }
});

test("handleDisplayAddBlock guards post-await scrollToBlock when saving a zero-field divider fails or pane becomes stale", async () => {
    const activeSchema = createDefaultActiveSchema();
    const makeHarness = (onSave) => {
        const scrolled = [];
        const pane = {
            activeDetail: {
                file: {
                    deleted: [],
                    entity: {
                        blocks: [],
                        directive: "document",
                        fields: [{ arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" }],
                        id: WELCOME_ENTITY_ID,
                    },
                    nomVersion: "1.0.0",
                },
            },
            draftFile: null,
            editMode: true,
            highlightedBlockId: null,
            inlineBlurState: {
                generation: 0,
                pendingTask: null,
                pendingTimerId: null,
            },
            inlineTarget: null,
            paneId: "win-1",
            rawMode: false,
            viewId: "app-docs:document",
        };
        const windows = new Map([["win-1", pane]]);
        const runtime = {
            disposed: false,
            getPane: (id) => windows.get(id ?? "win-1") ?? null,
            state: {
                activeSchema,
                inFlightSavePromise: null,
                vaultGeneration: 1,
            },
            windows,
        };
        const controllers = {
            explorer: {
                scrollToBlock(blockId, paneId) {
                    scrolled.push({ blockId, paneId });
                },
            },
            save: {
                clearAutoSaveTimer() {},
                saveStructuredEntity: async () => onSave(runtime, pane),
            },
        };
        return { controllers, runtime, scrolled };
    };

    // 1. Failed save must not call scrollToBlock.
    const failedCase = makeHarness(() => false);
    await handleDisplayAddBlock(failedCase.runtime, failedCase.controllers, "divider", null, "win-1");
    assert.deepEqual(failedCase.scrolled, []);

    // 2. Vault generation changing during await must skip scrollToBlock even when save resolved true.
    const staleCase = makeHarness((rt) => {
        rt.state.vaultGeneration = 2;
        return true;
    });
    await handleDisplayAddBlock(staleCase.runtime, staleCase.controllers, "divider", null, "win-1");
    assert.deepEqual(staleCase.scrolled, []);

    // 3. Active pane with successful save scrolls to the newly persisted divider block.
    const okCase = makeHarness(() => true);
    await handleDisplayAddBlock(okCase.runtime, okCase.controllers, "divider", null, "win-1");
    assert.equal(okCase.scrolled.length, 1);
    assert.equal(okCase.scrolled[0].paneId, "win-1");
});

test("Display <-> Edit toggle updates document and template views synchronously in place without detaching mounted DOM nodes", async (t) => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport();
    const { globalObject } = createClipboardGlobal();
    const app = mountApp({ documentObject, globalObject, transport });
    t.after(() => app.dispose());

    await app.ready;
    await flushMicrotasks();

    const modeToggleButton = documentObject.getElementById("mode-toggle-button");
    const displayPane = documentObject.getElementById("display-pane");
    const displayBlocks = documentObject.getElementById("display-blocks");
    const headerMetaSlot = documentObject.getElementById("display-header-meta-slot");

    const entityViewBefore = displayBlocks.querySelector("stratomicon-document-view");
    const blockCardsBefore = displayBlocks.querySelectorAll(".block-card");
    const blockHostsBefore = blockCardsBefore.map((card) =>
        card.querySelector(".nom-plugin-mounted-element")
    );
    assert.ok(entityViewBefore, "initial document view must be mounted");
    assert.equal(blockCardsBefore.length, 3, "Welcome document must render 3 block cards");
    assert.ok(
        blockHostsBefore.every((host) => host !== null),
        "each block card must host a mounted Web Component"
    );

    // Display -> Edit must update synchronously before any microtask flush without detaching nodes.
    modeToggleButton.dispatchEvent({ type: "click" });

    assert.equal(
        displayBlocks.querySelector("stratomicon-document-view"),
        entityViewBefore,
        "Display -> Edit must preserve the mounted <stratomicon-document-view> node in place"
    );
    const blockCardsEdit = displayBlocks.querySelectorAll(".block-card");
    assert.equal(blockCardsEdit.length, blockCardsBefore.length);
    for (let index = 0; index < blockCardsBefore.length; index += 1) {
        assert.equal(
            blockCardsEdit[index],
            blockCardsBefore[index],
            `Display -> Edit must preserve block card #${index} DOM identity`
        );
        assert.equal(
            blockCardsEdit[index].querySelector(".nom-plugin-mounted-element"),
            blockHostsBefore[index],
            `Display -> Edit must preserve mounted block Web Component #${index} DOM identity`
        );
        assert.equal(blockCardsEdit[index].classList.contains("block-card-resting"), true);
        assert.equal(blockCardsEdit[index].classList.contains("block-card-readonly"), false);
    }
    assert.equal(modeToggleButton.textContent, "Display");
    assert.equal(displayPane.classList.contains("display-pane-readonly"), false);
    assert.equal(documentObject.getElementById("display-add-block-bar").hidden, false);
    assert.equal(displayBlocks.querySelectorAll(".block-reorder-handle").length, 3);
    assert.equal(displayBlocks.querySelectorAll(".block-insert-handle").length, 3);
    assert.ok(
        headerMetaSlot.querySelector(".tag-chip-add"),
        "Display -> Edit must reveal + Add tag synchronously"
    );
    assert.ok(
        headerMetaSlot.querySelector(".alias-chip-add"),
        "Display -> Edit must reveal + Add alias synchronously"
    );

    // Edit -> Display (when no inline editor is open) must also preserve DOM identity synchronously.
    modeToggleButton.dispatchEvent({ type: "click" });
    await flushMicrotasks();

    assert.equal(
        displayBlocks.querySelector("stratomicon-document-view"),
        entityViewBefore,
        "Edit -> Display must preserve <stratomicon-document-view> node in place"
    );
    for (let index = 0; index < blockCardsBefore.length; index += 1) {
        assert.equal(
            displayBlocks.querySelectorAll(".block-card")[index],
            blockCardsBefore[index],
            `Edit -> Display must preserve block card #${index} DOM identity`
        );
        assert.equal(
            displayBlocks.querySelectorAll(".block-card")[index].querySelector(".nom-plugin-mounted-element"),
            blockHostsBefore[index],
            `Edit -> Display must preserve mounted block Web Component #${index} DOM identity`
        );
        assert.equal(
            displayBlocks.querySelectorAll(".block-card")[index].classList.contains("block-card-readonly"),
            true
        );
    }
    assert.equal(displayBlocks.querySelectorAll(".block-reorder-handle").length, 0);
    assert.equal(displayBlocks.querySelectorAll(".block-insert-handle").length, 0);
    assert.equal(headerMetaSlot.querySelector(".tag-chip-add"), null);
    assert.equal(headerMetaSlot.querySelector(".alias-chip-add"), null);

    // Re-entering Edit mode must keep inline editing fully clickable on preserved cards.
    modeToggleButton.dispatchEvent({ type: "click" });
    blockCardsBefore[1].dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.ok(
        displayBlocks.querySelector(".block-card-editing"),
        "clicking a preserved resting block card in Edit mode must open its inline editor"
    );

    // Template entities must also preserve <stratomicon-template-view> and block nodes while updating template header controls.
    expandFileTreeFolder(documentObject, "templates");
    const templateItem = documentObject
        .getElementById("document-list")
        .querySelectorAll(".tree-file-item")
        .find((button) => button.dataset.entityId === TASK_TEMPLATE_ENTITY_ID);
    assert.ok(templateItem, "starter template item must exist in document-list");
    templateItem.dispatchEvent({ type: "click" });
    await flushMicrotasks();

    const templateViewBefore = displayBlocks.querySelector("stratomicon-template-view");
    const templateCardsBefore = displayBlocks.querySelectorAll(".block-card");
    const templateHostsBefore = templateCardsBefore.map((card) =>
        card.querySelector(".nom-plugin-mounted-element")
    );
    assert.ok(templateViewBefore, "template view must mount");
    assert.ok(
        templateViewBefore.querySelector(".template-target-select"),
        "template inherits active Edit mode when opened from an Edit pane"
    );

    // Edit -> Display on template preserves <stratomicon-template-view> and blocks while hiding edit controls.
    modeToggleButton.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(
        displayBlocks.querySelector("stratomicon-template-view"),
        templateViewBefore,
        "Edit -> Display on template must preserve <stratomicon-template-view> in place"
    );
    assert.equal(
        templateViewBefore.querySelector(".template-target-select"),
        null,
        "template Display mode must hide target select"
    );

    // Display -> Edit on template updates synchronously in place without detaching nodes.
    modeToggleButton.dispatchEvent({ type: "click" });
    assert.equal(
        displayBlocks.querySelector("stratomicon-template-view"),
        templateViewBefore,
        "Display -> Edit on template must preserve <stratomicon-template-view> in place"
    );
    assert.ok(
        templateViewBefore.querySelector(".template-target-select"),
        "Display -> Edit on template must render target select synchronously"
    );
    for (let index = 0; index < templateCardsBefore.length; index += 1) {
        assert.equal(
            displayBlocks.querySelectorAll(".block-card")[index],
            templateCardsBefore[index],
            `template Display -> Edit must preserve block card #${index}`
        );
        assert.equal(
            displayBlocks.querySelectorAll(".block-card")[index].querySelector(".nom-plugin-mounted-element"),
            templateHostsBefore[index],
            `template Display -> Edit must preserve block Web Component #${index}`
        );
    }
});
