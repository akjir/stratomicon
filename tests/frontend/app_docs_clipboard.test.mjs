// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * End-to-end integration tests for unified clipboard workflows in `app-docs`:
 * - Copying a `.nom` file in Files and right-click pasting into a document text editor (interlink + `Paste as` actions)
 * - Copying a folder recursively via `files.copyFolder` (`Copy` -> `Paste`)
 * - Cutting and pasting a building block across positions with fresh Base62 IDs and post-commit cut removal
 * - Zero `Duplicate` menu items remaining in Files or block menus
 */

import assert from "node:assert/strict";
import test from "node:test";

import { createFakeTransport, mountApp } from "./helpers/app_base_harness.mjs";
import { createMockDocumentFromIndexHtml, createMockGlobalObject } from "./helpers/mock_dom.mjs";

function flushMicrotasks() {
    return new Promise((resolve) => setTimeout(resolve, 25));
}

function createWindowFocusMockGlobal(doc) {
    return createMockGlobalObject({
        document: doc,
        innerHeight: 800,
        innerWidth: 1280,
    });
}

function findMenuItemByLabel(doc, expectedLabel) {
    for (const item of doc.querySelectorAll(".context-menu-item")) {
        const labelNode = item.querySelector(".context-menu-label, .context-menu-item-label");
        const text = (labelNode?.textContent ?? item.textContent ?? "").trim();
        if (text === expectedLabel) {
            return item;
        }
    }
    return null;
}

test("app-docs unifies Files copy -> editor right-click paste, Paste as submenu, folder copy/paste, and block cut/paste", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const globalObject = createWindowFocusMockGlobal(doc);
    const copiedFolders = [];
    const baseTransport = createFakeTransport({
        extraFolders: ["archive", "notes"],
        includeRawTextFile: true,
    });
    const transport = {
        ...baseTransport,
        async pluginCopyFolder(pluginId, sourceRelativePath, targetRelativePath) {
            copiedFolders.push({ pluginId, sourceRelativePath, targetRelativePath });
            return {
                copiedEntities: 0,
                copiedFiles: 1,
                sourceRelativePath,
                targetRelativePath,
            };
        },
        async readClipboardFingerprint() {
            return { fingerprint: "empty", itemCount: 0, kind: "empty" };
        },
        async readClipboardSnapshot() {
            return { fingerprint: "empty", kind: "empty", paths: [], text: null };
        },
        async writeClipboardText() {
            return true;
        },
    };

    const app = mountApp({ documentObject: doc, globalObject, transport });
    try {
        await app.ready;
        await flushMicrotasks();

        const firstWin = doc.querySelector('.tile-window[data-type-id="app-docs:documents"]');
        firstWin.querySelector(".tile-window-left-toggle").dispatchEvent({ type: "click" });
        await flushMicrotasks();

        // 1. Copy a `.nom` document from the Files tree, then right-click a text input in Edit mode.
        const docRow = firstWin.querySelector('.tree-file-item[data-entity-id]');
        assert.ok(docRow, "Files tree must render at least one .nom entity row");
        const copiedEntityId = docRow.dataset.entityId;
        docRow.dispatchEvent({ clientX: 40, clientY: 50, type: "contextmenu" });
        await flushMicrotasks();
        assert.equal(findMenuItemByLabel(doc, "Duplicate"), null);
        const copyFileItem = findMenuItemByLabel(doc, "Copy");
        assert.ok(copyFileItem, "Files context menu must expose Copy");
        copyFileItem.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        // Switch document to Edit mode and open first text block editor.
        const modeToggle = firstWin.querySelector('[data-action="toggle-edit-mode"]') ??
            firstWin.querySelectorAll("button").find((btn) => btn.textContent?.trim() === "Edit");
        assert.ok(modeToggle, "Edit mode button must exist");
        modeToggle.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const textCard =
            firstWin.querySelector('#display-blocks .block-card[data-block-directive="text"]') ??
            firstWin.querySelectorAll("#display-blocks .block-card")[1] ??
            firstWin.querySelector("#display-blocks .block-card");
        assert.ok(textCard);
        textCard.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const textarea = firstWin.querySelector("#display-blocks textarea, #display-blocks input");
        assert.ok(textarea, "Editing block must render an editable field");
        textarea.value = "See ";
        textarea.selectionStart = 4;
        textarea.selectionEnd = 4;

        // Right-click textarea -> Paste inserts interlink `[[<entityId>|...]]` and Paste as submenu exists!
        textarea.dispatchEvent({ clientX: 120, clientY: 140, type: "contextmenu" });
        await flushMicrotasks();
        const pasteInputItem = findMenuItemByLabel(doc, "Paste");
        assert.ok(pasteInputItem, "Right-clicking editor input must offer Paste when file is copied");
        const pasteAsItem = findMenuItemByLabel(doc, "Paste as");
        assert.ok(pasteAsItem, "Right-clicking editor input must offer Paste as submenu");

        pasteInputItem.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.ok(
            textarea.value.includes(`[[${copiedEntityId}`),
            `Pasting copied .nom file into text editor must insert interlink, got: ${textarea.value}`
        );

        // 2. Folder Copy -> Paste invokes pluginCopyFolder cleanly.
        const archiveRow = firstWin.querySelector('.tree-folder-row[data-folder-path="archive"]');
        assert.ok(archiveRow);
        archiveRow.dispatchEvent({ clientX: 40, clientY: 70, type: "contextmenu" });
        await flushMicrotasks();
        assert.equal(findMenuItemByLabel(doc, "Duplicate"), null);
        findMenuItemByLabel(doc, "Copy").dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const notesRow = firstWin.querySelector('.tree-folder-row[data-folder-path="notes"]');
        assert.ok(notesRow);
        notesRow.dispatchEvent({ clientX: 40, clientY: 90, type: "contextmenu" });
        await flushMicrotasks();
        findMenuItemByLabel(doc, "Paste").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(copiedFolders.length, 1);
        assert.equal(copiedFolders[0].sourceRelativePath, "archive");
        assert.equal(copiedFolders[0].targetRelativePath, "notes/archive");

        // 3. Cut block -> Paste block below creates fresh ID and removes cut original block!
        const cardsBefore = firstWin.querySelectorAll("#display-blocks .block-card");
        assert.ok(cardsBefore.length >= 2);
        const sourceCard = cardsBefore[0];
        const sourceBlockId = sourceCard.dataset.blockId;
        const targetCard = cardsBefore[cardsBefore.length - 1];

        sourceCard.dispatchEvent({ clientX: 80, clientY: 80, type: "contextmenu" });
        await flushMicrotasks();
        assert.equal(findMenuItemByLabel(doc, "Duplicate block"), null);
        findMenuItemByLabel(doc, "Cut block").dispatchEvent({ type: "click" });
        await flushMicrotasks();

        targetCard.dispatchEvent({ clientX: 80, clientY: 160, type: "contextmenu" });
        await flushMicrotasks();
        const pasteBelow = findMenuItemByLabel(doc, "Paste block below");
        assert.ok(pasteBelow, "Block menu must offer Paste block below after Cut block");
        pasteBelow.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        await flushMicrotasks();

        const cardsAfter = firstWin.querySelectorAll("#display-blocks .block-card");
        assert.equal(cardsAfter.length, cardsBefore.length, "Cut + Paste must keep total block count");
        assert.equal(
            cardsAfter.some((card) => card.dataset.blockId === sourceBlockId),
            false,
            "Cut source block must be removed after paste commits"
        );
    } finally {
        app.dispose();
    }
});
