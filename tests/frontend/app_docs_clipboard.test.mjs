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

import { buildContextMenuActions } from "../../plugins/core/app-docs/ui/app_docs_registrations.js";
import {
    insertBlocksIntoPane,
    registerAppDocsClipboardActions,
    registerAppDocsWindowClipboardTarget,
} from "../../plugins/core/app-docs/ui/clipboard_actions.js";
import { copyFolderToFolder } from "../../plugins/core/app-docs/ui/file_actions.js";
import {
    CORE_DESIGN_ENTITY_ID,
    WELCOME_ENTITY_ID,
    createFakeTransport,
    expandFileTreeFolder,
    mountApp,
} from "./helpers/app_base_harness.mjs";
import { createMockDocumentFromIndexHtml, createMockGlobalObject } from "./helpers/mock_dom.mjs";

function flushMicrotasks() {
    return new Promise((resolve) => setTimeout(resolve, 0));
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

test("handleCutBlockConsumed sends expectedRevision for non-open entities, preserves dirty raw/inline panes, and syncCutDimmingClasses persists .is-clipboard-cut across re-renders", async (t) => {
    const doc = createMockDocumentFromIndexHtml();
    const globalObject = createWindowFocusMockGlobal(doc);
    const deleteBlockCalls = [];
    const baseTransport = createFakeTransport({
        enableEntityPatches: true,
        enforceOcc: true,
        extraFolders: ["archive"],
    });
    const transport = {
        ...baseTransport,
        async deleteBlock(request) {
            deleteBlockCalls.push(JSON.parse(JSON.stringify(request)));
            if (typeof request.expectedRevision !== "string" || request.expectedRevision.length === 0) {
                throw new Error("Missing mandatory expectedRevision");
            }
            return baseTransport.deleteBlock(request);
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
    t.after(() => app.dispose());
    await app.ready;
    await flushMicrotasks();

    const firstWin = doc.querySelector('.tile-window[data-type-id="app-docs:documents"]');
    assert.equal(Boolean(firstWin), true);
    if (firstWin.querySelector(".tile-drawer-left")?.hidden) {
        firstWin.querySelector(".tile-window-left-toggle").dispatchEvent({ type: "click" });
        await flushMicrotasks();
    }

    // 1. Cut a file and folder in Files tree -> verify .is-clipboard-cut dimming and re-render persistence.
    const docRow = firstWin.querySelector(`.tree-file-item[data-entity-id="${WELCOME_ENTITY_ID}"]`);
    assert.equal(Boolean(docRow), true);
    docRow.dispatchEvent({ clientX: 40, clientY: 50, type: "contextmenu" });
    await flushMicrotasks();
    const cutFileItem = findMenuItemByLabel(doc, "Cut");
    assert.equal(Boolean(cutFileItem), true);
    cutFileItem.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(
        firstWin
            .querySelector(`.tree-file-item[data-entity-id="${WELCOME_ENTITY_ID}"]`)
            ?.classList.contains("is-clipboard-cut"),
        true,
        "Cut file row must carry .is-clipboard-cut"
    );

    const archiveRow = firstWin.querySelector('.tree-folder-row[data-folder-path="archive"]');
    assert.equal(Boolean(archiveRow), true);
    archiveRow.dispatchEvent({ clientX: 40, clientY: 70, type: "contextmenu" });
    await flushMicrotasks();
    findMenuItemByLabel(doc, "Cut").dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(
        firstWin
            .querySelector(`.tree-file-item[data-entity-id="${WELCOME_ENTITY_ID}"]`)
            ?.classList.contains("is-clipboard-cut"),
        false,
        "Cutting another entry must clear prior file .is-clipboard-cut class"
    );
    assert.equal(
        firstWin
            .querySelector('.tree-folder-row[data-folder-path="archive"]')
            ?.classList.contains("is-clipboard-cut"),
        true,
        "Cut folder row must carry .is-clipboard-cut"
    );

    // Collapse/expand folder re-renders the Files tree -> .is-clipboard-cut must survive re-render!
    archiveRow.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(
        firstWin
            .querySelector('.tree-folder-row[data-folder-path="archive"]')
            ?.classList.contains("is-clipboard-cut"),
        true,
        "Cut folder dimming must persist across file tree re-renders"
    );

    // 2. Cut a block from Welcome, verify .is-clipboard-cut on [data-block-id], navigate to Core Design
    //    (so Welcome is no longer open in any pane), and Paste -> cross-entity deleteBlock receives expectedRevision!
    const modeToggle = firstWin.querySelector("#mode-toggle-button");
    modeToggle.dispatchEvent({ type: "click" });
    await flushMicrotasks();

    const welcomeBefore = await transport.getEntity(WELCOME_ENTITY_ID);
    const cutSourceBlockId = welcomeBefore.file.entity.blocks[0].id;
    const sourceCard = firstWin.querySelector(`[data-block-id="${cutSourceBlockId}"]`);
    assert.equal(Boolean(sourceCard), true);
    sourceCard.dispatchEvent({ clientX: 80, clientY: 80, type: "contextmenu" });
    await flushMicrotasks();
    findMenuItemByLabel(doc, "Cut block").dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(
        firstWin
            .querySelector(`[data-block-id="${cutSourceBlockId}"]`)
            ?.classList.contains("is-clipboard-cut"),
        true,
        "Cut block card must carry .is-clipboard-cut"
    );

    // Navigate same pane to Core Design (Welcome is now closed) and paste the cut block there.
    expandFileTreeFolder(firstWin, "projects");
    const coreRow = firstWin.querySelector(`.tree-file-item[data-entity-id="${CORE_DESIGN_ENTITY_ID}"]`);
    assert.equal(Boolean(coreRow), true);
    coreRow.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    await flushMicrotasks();

    const coreCard = firstWin.querySelector("#display-blocks .block-card");
    assert.equal(Boolean(coreCard), true);
    coreCard.dispatchEvent({ clientX: 80, clientY: 120, type: "contextmenu" });
    await flushMicrotasks();
    const pasteBelowCore = findMenuItemByLabel(doc, "Paste block below");
    assert.equal(Boolean(pasteBelowCore), true);
    pasteBelowCore.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    await flushMicrotasks();

    const crossEntityDelete = deleteBlockCalls.find(
        (call) => call.entityId === WELCOME_ENTITY_ID && call.blockId === cutSourceBlockId
    );
    assert.equal(
        Boolean(crossEntityDelete),
        true,
        "Cross-entity cut paste must call transport.deleteBlock on the non-open source entity"
    );
    assert.equal(
        crossEntityDelete.expectedRevision,
        welcomeBefore.revision,
        "Cross-entity deleteBlock must include mandatory expectedRevision from sourceDetail"
    );
    const welcomeAfter = await transport.getEntity(WELCOME_ENTITY_ID);
    assert.equal(
        welcomeAfter.file.entity.blocks.some((block) => block.id === cutSourceBlockId),
        false,
        "Non-open source entity must have the cut block removed"
    );

    // 3. Direct handler test: dirty Raw pane aborts cut-consume without overwriting; open inline edit flushes first.
    const listeners = new Map();
    const makeMockPane = (overrides) => ({
        activeDetail: {
            file: {
                deleted: [],
                entity: {
                    blocks: [
                        {
                            children: [{ arguments: [{ kind: "quoted", value: "Cut me" }], kind: "field", name: "body" }],
                            directive: "text",
                            id: "blkCut1",
                            modified: "2026-12-30T00:00:00Z",
                        },
                        {
                            children: [{ arguments: [{ kind: "quoted", value: "Edited inline" }], kind: "field", name: "body" }],
                            directive: "text",
                            id: "blkKeep1",
                            modified: "2026-12-30T00:00:00Z",
                        },
                    ],
                    directive: "document",
                    fields: [{ arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" }],
                    id: "9tEsTeNt01",
                    modified: "2026-12-30T00:00:00Z",
                },
                nomVersion: "1.0.0",
            },
            revision: "rev-open-1",
        },
        editMode: true,
        inlineTarget: null,
        paneId: "win-mock",
        rawMode: false,
        ...overrides,
    });

    const rawDirtySaves = [];
    const rawDirtyPane = makeMockPane({ rawMode: true });
    const rawDisposers = [];
    registerAppDocsClipboardActions(
        /** @type {any} */ ({
            disposed: false,
            getVisiblePanes: () => [rawDirtyPane],
            ownedContainers: new Set(),
            shell: {
                on(topic, handler) {
                    listeners.set(topic, handler);
                    return () => listeners.delete(topic);
                },
            },
            state: { entityRevisions: new Map(), inFlightSavePromise: null, vaultGeneration: 1 },
            transport: {},
        }),
        /** @type {any} */ ({
            inline: {},
            save: {
                isRawDirty: (paneId) => paneId === "win-mock",
                async saveStructuredEntity(file) {
                    rawDirtySaves.push(file);
                    return true;
                },
            },
        }),
        rawDisposers
    );
    await listeners.get("clipboard:consumed")({
        samePluginMeta: { blockId: "blkCut1", entityId: "9tEsTeNt01", kind: "nom-block" },
        sourcePluginId: "app-docs",
    });
    assert.equal(
        rawDirtySaves.length,
        0,
        "Dirty raw pane must prevent handleCutBlockConsumed from overwriting unsaved Raw edits"
    );

    // Open structured pane with active inline edit must flush ensureInlineCommitted before deleting cut block.
    const inlineEvents = [];
    const structuredPane = makeMockPane({
        inlineTarget: { blockId: "blkKeep1", focusHint: null, kind: "block" },
    });
    const structuredListeners = new Map();
    const structuredDisposers = [];
    registerAppDocsClipboardActions(
        /** @type {any} */ ({
            disposed: false,
            getVisiblePanes: () => [structuredPane],
            ownedContainers: new Set(),
            shell: {
                on(topic, handler) {
                    structuredListeners.set(topic, handler);
                    return () => structuredListeners.delete(topic);
                },
            },
            state: { entityRevisions: new Map(), inFlightSavePromise: null, vaultGeneration: 1 },
            transport: {},
        }),
        /** @type {any} */ ({
            inline: {
                async ensureInlineCommitted(paneId) {
                    inlineEvents.push(`flush:${paneId}`);
                    structuredPane.activeDetail.file.entity.blocks[1].children[0].arguments[0].value =
                        "Committed before cut delete";
                    structuredPane.inlineTarget = null;
                    return true;
                },
            },
            save: {
                isRawDirty: () => false,
                isStructuredDirty: () => false,
                async saveStructuredEntity(file) {
                    inlineEvents.push(
                        `save:${file.entity.blocks.map((b) => `${b.id}=${b.children[0].arguments[0].value}`).join(",")}`
                    );
                    return true;
                },
            },
        }),
        structuredDisposers
    );
    await structuredListeners.get("clipboard:consumed")({
        samePluginMeta: { blockId: "blkCut1", entityId: "9tEsTeNt01", kind: "nom-block" },
        sourcePluginId: "app-docs",
    });
    assert.deepEqual(
        inlineEvents,
        ["flush:win-mock", "save:blkKeep1=Committed before cut delete"],
        "Open structured pane must flush active inline edits before deleting the cut block"
    );
});

test("Paste as -> Paste interlink on nom-editor persists a text block and importSystemFiles forwards folderPath", async (t) => {
    const doc = createMockDocumentFromIndexHtml();
    const globalObject = createWindowFocusMockGlobal(doc);
    const baseTransport = createFakeTransport({ enableEntityPatches: true, enforceOcc: true });
    const transport = {
        ...baseTransport,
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
    t.after(() => app.dispose());
    await app.ready;
    await flushMicrotasks();

    const firstWin = doc.querySelector('.tile-window[data-type-id="app-docs:documents"]');
    if (firstWin.querySelector(".tile-drawer-left")?.hidden) {
        firstWin.querySelector(".tile-window-left-toggle").dispatchEvent({ type: "click" });
        await flushMicrotasks();
    }

    // 1. Copy Core Design document in Files tree.
    expandFileTreeFolder(firstWin, "projects");
    const coreRow = firstWin.querySelector(`.tree-file-item[data-entity-id="${CORE_DESIGN_ENTITY_ID}"]`);
    assert.equal(Boolean(coreRow), true);
    coreRow.dispatchEvent({ clientX: 40, clientY: 50, type: "contextmenu" });
    await flushMicrotasks();
    findMenuItemByLabel(doc, "Copy").dispatchEvent({ type: "click" });
    await flushMicrotasks();

    // 2. Switch Welcome to Edit mode and open a block context menu -> Paste as -> Paste interlink!
    firstWin.querySelector("#mode-toggle-button").dispatchEvent({ type: "click" });
    await flushMicrotasks();

    const welcomeBefore = await transport.getEntity(WELCOME_ENTITY_ID);
    const initialCount = welcomeBefore.file.entity.blocks.length;
    const firstBlockCard = firstWin.querySelector("#display-blocks .block-card");
    assert.equal(Boolean(firstBlockCard), true);
    firstBlockCard.dispatchEvent({ clientX: 80, clientY: 90, type: "contextmenu" });
    await flushMicrotasks();

    const pasteAsMenu = findMenuItemByLabel(doc, "Paste as");
    assert.equal(Boolean(pasteAsMenu), true, "Block menu must expose Paste as submenu");
    pasteAsMenu.dispatchEvent({ type: "mouseenter" });
    await flushMicrotasks();
    const pasteInterlinkItem = findMenuItemByLabel(doc, "Paste interlink");
    assert.equal(Boolean(pasteInterlinkItem), true, "Paste as submenu must include Paste interlink");
    pasteInterlinkItem.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    await flushMicrotasks();

    const welcomeAfter = await transport.getEntity(WELCOME_ENTITY_ID);
    assert.equal(
        welcomeAfter.file.entity.blocks.length,
        initialCount + 1,
        "Paste as -> Paste interlink on nom-editor must insert and persist a new text block"
    );
    const insertedBlock = welcomeAfter.file.entity.blocks[1];
    assert.equal(insertedBlock.directive, "text");
    assert.equal(
        insertedBlock.children[0].arguments[0].value,
        `[[${CORE_DESIGN_ENTITY_ID}|Core architecture]]`
    );

    // 3. Verify resolvePasteAsItems forwards surfaceContext.folderPath to importSystemFiles
    //    and leaves insertText undefined when inputElement is absent.
    const capturedSurfaceContexts = [];
    const importedCalls = [];
    const actions = buildContextMenuActions(
        /** @type {any} */ ({
            disposed: false,
            filesApi: {
                async importVaultFile(hostPath, targetPath) {
                    importedCalls.push({ hostPath, targetPath });
                    return { relativePath: targetPath };
                },
            },
            shell: {
                clipboard: {
                    resolvePasteMenuSync(surfaceContext) {
                        capturedSurfaceContexts.push(surfaceContext);
                        return [
                            {
                                actionId: "test:import",
                                icon: null,
                                label: "Import",
                                run: () => surfaceContext.importSystemFiles(["/tmp/spec.pdf"]),
                            },
                        ];
                    },
                },
            },
            state: { allEntities: [], vaultFiles: [], vaultGeneration: 1 },
        }),
        /** @type {any} */ ({
            save: {
                async refreshCatalogAndStats() {},
                setNotice() {},
            },
        })
    );
    const menuItems = actions.resolvePasteAsItems({
        folderPath: "docs/specs",
        insertIndex: 0,
        paneId: "win-1",
        surface: "nom-editor",
    });
    assert.equal(capturedSurfaceContexts.length, 1);
    assert.equal(
        capturedSurfaceContexts[0].insertText,
        undefined,
        "nom-editor without inputElement must leave insertText undefined so insertBlocks runs"
    );
    menuItems[0].onSelect();
    await flushMicrotasks();
    assert.deepEqual(
        importedCalls,
        [{ hostPath: "/tmp/spec.pdf", targetPath: "docs/specs/spec.pdf" }],
        "importSystemFiles must target surfaceContext.folderPath"
    );
});

test("copyFolderToFolder allocates collision-free '<name> Copy' suffix from state.vaultFolders and ancestor file prefixes", async () => {
    const copyCalls = [];
    const runtime = /** @type {any} */ ({
        disposed: false,
        filesApi: {
            async copyFolder(sourceRelativePath, targetRelativePath) {
                copyCalls.push({ sourceRelativePath, targetRelativePath });
                return {
                    copiedEntities: 0,
                    copiedFiles: 1,
                    sourceRelativePath,
                    targetRelativePath,
                };
            },
        },
        state: {
            allEntities: [{ relativePath: "implicit/sub/Note.nom" }],
            expandedFolders: new Set(),
            isCommittingRename: false,
            vaultFiles: [{ relativePath: "implicit Copy/readme.txt" }],
            vaultFolders: ["archive", "projects/alpha", "projects/alpha Copy"],
            vaultGeneration: 1,
        },
    });
    const controllers = /** @type {any} */ ({
        save: {
            async refreshCatalogAndStats() {},
            setNotice() {},
        },
    });

    assert.equal(await copyFolderToFolder(runtime, controllers, "archive", ""), true);
    assert.equal(await copyFolderToFolder(runtime, controllers, "projects/alpha", "projects"), true);
    assert.equal(await copyFolderToFolder(runtime, controllers, "implicit", ""), true);
    assert.deepEqual(copyCalls, [
        { sourceRelativePath: "archive", targetRelativePath: "archive Copy" },
        { sourceRelativePath: "projects/alpha", targetRelativePath: "projects/alpha Copy 2" },
        { sourceRelativePath: "implicit", targetRelativePath: "implicit Copy 2" },
    ]);
});

test("registerAppDocsWindowClipboardTarget dispatches copied vault media in Edit mode to highest-priority nom-editor paste action while keeping Display mode and cut fallback on folder paste", async () => {
    const pastedFiles = [];
    const insertedBlocks = [];
    const resolvedSurfaces = [];

    let registeredTarget = null;
    const pane = /** @type {any} */ ({
        activeDetail: {
            file: {
                deleted: [],
                entity: {
                    blocks: [],
                    directive: "document",
                    fields: [{ arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" }],
                    id: WELCOME_ENTITY_ID,
                    modified: "2026-12-30T00:00:00Z",
                },
                nomVersion: "1.0.0",
            },
            relativePath: "notes/Draft.nom",
            revision: "rev-1",
        },
        activeVaultFile: null,
        editMode: true,
        inlineTarget: null,
        paneId: "win-media-paste",
        rawMode: false,
        windowShell: {
            registerClipboardTarget(config) {
                registeredTarget = config;
                return () => {};
            },
        },
    });

    let capturedPasteMenu = [];
    const runtime = /** @type {any} */ ({
        disposed: false,
        filesApi: {
            async copyVaultFile(sourceRelativePath, targetRelativePath) {
                pastedFiles.push({ kind: "copy", sourceRelativePath, targetRelativePath });
                return { relativePath: targetRelativePath };
            },
            async moveVaultFile(sourceRelativePath, targetRelativePath) {
                pastedFiles.push({ kind: "move", sourceRelativePath, targetRelativePath });
                return { relativePath: targetRelativePath };
            },
        },
        getPane: () => pane,
        shell: {
            clipboard: {
                resolvePasteMenuSync(surfaceContext) {
                    resolvedSurfaces.push({
                        folderPath: surfaceContext.folderPath,
                        hasInsertBlocks: typeof surfaceContext.insertBlocks === "function",
                        surface: surfaceContext.surface,
                    });
                    return capturedPasteMenu.map((item) => ({
                        ...item,
                        run: () => item.run(surfaceContext),
                    }));
                },
            },
        },
        state: {
            activeSchema: {
                blockRules: [
                    {
                        appliesTo: { kind: "wildcard" },
                        directive: "app-media::image",
                        fields: [
                            { fixedArgs: [{ primitiveType: "string" }], name: "src" },
                            {
                                fixedArgs: [{ enumValues: ["left", "center", "right"], primitiveType: "enum" }],
                                name: "align",
                            },
                        ],
                    },
                    {
                        appliesTo: { kind: "wildcard" },
                        directive: "app-media::video",
                        fields: [
                            { fixedArgs: [{ primitiveType: "string" }], name: "src" },
                            { fixedArgs: [{ primitiveType: "bool" }], name: "loop" },
                            { fixedArgs: [{ primitiveType: "float" }], name: "start" },
                        ],
                    },
                    {
                        appliesTo: { kind: "wildcard" },
                        directive: "app-media::audio",
                        fields: [
                            { fixedArgs: [{ primitiveType: "string" }], name: "src" },
                            { fixedArgs: [{ primitiveType: "string" }], name: "caption" },
                            { fixedArgs: [{ primitiveType: "bool" }], name: "loop" },
                            { fixedArgs: [{ primitiveType: "float" }], name: "start" },
                        ],
                    },
                ],
                entityRules: [
                    {
                        allowBlocks: ["app-media::image", "app-media::video", "app-media::audio"],
                        blocksMode: "open",
                        directive: "document",
                    },
                ],
            },
            allEntities: [],
            vaultFiles: [
                { relativePath: "assets/clip.mp4" },
                { relativePath: "assets/photo.png" },
                { relativePath: "assets/podcast.mp3" },
            ],
            vaultFolders: ["assets", "notes"],
            vaultGeneration: 1,
        },
    });
    const controllers = /** @type {any} */ ({
        explorer: {
            async copyFileToFolder(sourceRelativePath, targetFolder) {
                const name = sourceRelativePath.split("/").pop();
                const targetRelativePath = targetFolder ? `${targetFolder}/${name}` : name;
                pastedFiles.push({ kind: "copy", sourceRelativePath, targetRelativePath });
                return true;
            },
            async moveFileToFolder(sourceRelativePath, targetFolder) {
                const name = sourceRelativePath.split("/").pop();
                const targetRelativePath = targetFolder ? `${targetFolder}/${name}` : name;
                pastedFiles.push({ kind: "move", sourceRelativePath, targetRelativePath });
                return true;
            },
        },
        inline: {
            async commitInlineEdit() {
                return true;
            },
        },
        save: {
            async refreshCatalogAndStats() {},
            async saveStructuredEntity(filePayload) {
                insertedBlocks.push(JSON.parse(JSON.stringify(filePayload.entity.blocks)));
                pane.activeDetail.file = JSON.parse(JSON.stringify(filePayload));
                return true;
            },
            setNotice() {},
        },
    });

    registerAppDocsWindowClipboardTarget(runtime, controllers, pane);
    assert.equal(Boolean(registeredTarget), true, "window clipboard target must register");

    // 1. Edit mode + copied vault image -> dispatches highest-priority insert-image-block action (not folder copy).
    capturedPasteMenu = [
        {
            actionId: "app-media:insert-image-block",
            label: "Insert image block",
            priority: 40,
            run: async (surfaceContext) => {
                await surfaceContext.insertBlocks([
                    {
                        directive: "app-media::image",
                        fields: { align: "center", src: "assets/photo.png" },
                    },
                ]);
                return { accepted: true, consumeCut: false, effect: "copy" };
            },
        },
    ];
    const imagePasteResult = await registeredTarget.onPaste({
        dataByType: {
            "stratomicon/vault-files": { entries: [{ isDir: false, relativePath: "assets/photo.png" }] },
        },
        effect: "copy",
        types: ["stratomicon/vault-files"],
    });
    assert.equal(imagePasteResult.accepted, true);
    assert.equal(pastedFiles.length, 0, "Edit-mode media copy paste must not duplicate vault file");
    assert.equal(insertedBlocks.length, 1);
    assert.equal(insertedBlocks[0][0].directive, "app-media::image");
    assert.deepEqual(resolvedSurfaces[0], {
        folderPath: "notes",
        hasInsertBlocks: true,
        surface: "nom-editor",
    });

    // 2. Edit mode + copied vault video -> dispatches insert-video-block and encodes bare bool/number fields.
    capturedPasteMenu = [
        {
            actionId: "app-media:insert-video-block",
            label: "Insert video block",
            priority: 40,
            run: async (surfaceContext) => {
                await surfaceContext.insertBlocks([
                    {
                        directive: "app-media::video",
                        fields: { loop: true, src: "assets/clip.mp4", start: 15 },
                    },
                ]);
                return { accepted: true, consumeCut: false, effect: "copy" };
            },
        },
    ];
    const videoPasteResult = await registeredTarget.onPaste({
        dataByType: {
            "stratomicon/vault-files": { entries: [{ isDir: false, relativePath: "assets/clip.mp4" }] },
        },
        effect: "copy",
        types: ["stratomicon/vault-files"],
    });
    assert.equal(videoPasteResult.accepted, true);
    assert.equal(pastedFiles.length, 0, "Edit-mode video copy paste must not duplicate vault file");
    const lastVideoBlock = insertedBlocks.at(-1).at(-1);
    assert.equal(lastVideoBlock.directive, "app-media::video");
    assert.deepEqual(
        lastVideoBlock.children.map((field) => [field.name, field.arguments[0]]),
        [
            ["loop", { kind: "bare", value: "true" }],
            ["src", { kind: "quoted", value: "assets/clip.mp4" }],
            ["start", { kind: "bare", value: "15" }],
        ]
    );

    // 2a. Edit mode + copied vault .wmv video -> dispatches insert-video-block without duplicating vault file.
    capturedPasteMenu = [
        {
            actionId: "app-media:insert-video-block",
            label: "Insert video block",
            priority: 40,
            run: async (surfaceContext) => {
                await surfaceContext.insertBlocks([
                    {
                        directive: "app-media::video",
                        fields: { src: "assets/legacy.wmv" },
                    },
                ]);
                return { accepted: true, consumeCut: false, effect: "copy" };
            },
        },
    ];
    const wmvPasteResult = await registeredTarget.onPaste({
        dataByType: {
            "stratomicon/vault-files": { entries: [{ isDir: false, relativePath: "assets/legacy.wmv" }] },
        },
        effect: "copy",
        types: ["stratomicon/vault-files"],
    });
    assert.equal(wmvPasteResult.accepted, true);
    assert.equal(pastedFiles.length, 0, "Edit-mode .wmv video copy paste must not duplicate vault file");
    assert.equal(insertedBlocks.at(-1).at(-1).directive, "app-media::video");

    for (const legacyPath of [
        "assets/legacy.avi",
        "assets/disc.mpg",
        "assets/disc.mpeg",
        "assets/mobile.3gp",
        "assets/stream.rm",
    ]) {
        capturedPasteMenu = [
            {
                actionId: "app-media:insert-video-block",
                label: "Insert video block",
                priority: 40,
                run: async (surfaceContext) => {
                    await surfaceContext.insertBlocks([
                        {
                            directive: "app-media::video",
                            fields: { src: legacyPath },
                        },
                    ]);
                    return { accepted: true, consumeCut: false, effect: "copy" };
                },
            },
        ];
        const legacyPasteResult = await registeredTarget.onPaste({
            dataByType: {
                "stratomicon/vault-files": { entries: [{ isDir: false, relativePath: legacyPath }] },
            },
            effect: "copy",
            types: ["stratomicon/vault-files"],
        });
        assert.equal(legacyPasteResult.accepted, true, `expected paste acceptance for ${legacyPath}`);
        assert.equal(pastedFiles.length, 0, `Edit-mode ${legacyPath} copy paste must not duplicate vault file`);
    }

    // 2b. Edit mode + copied vault audio -> dispatches insert-audio-block without duplicating vault file.
    capturedPasteMenu = [
        {
            actionId: "app-media:insert-audio-block",
            label: "Insert audio block",
            priority: 40,
            run: async (surfaceContext) => {
                await surfaceContext.insertBlocks([
                    {
                        directive: "app-media::audio",
                        fields: { caption: "podcast", loop: true, src: "assets/podcast.mp3", start: 10 },
                    },
                ]);
                return { accepted: true, consumeCut: false, effect: "copy" };
            },
        },
    ];
    const audioPasteResult = await registeredTarget.onPaste({
        dataByType: {
            "stratomicon/vault-files": { entries: [{ isDir: false, relativePath: "assets/podcast.mp3" }] },
        },
        effect: "copy",
        types: ["stratomicon/vault-files"],
    });
    assert.equal(audioPasteResult.accepted, true);
    assert.equal(pastedFiles.length, 0, "Edit-mode audio copy paste must not duplicate vault file");
    const lastAudioBlock = insertedBlocks.at(-1).at(-1);
    assert.equal(lastAudioBlock.directive, "app-media::audio");
    assert.deepEqual(
        lastAudioBlock.children.map((field) => [field.name, field.arguments[0]]),
        [
            ["caption", { kind: "quoted", value: "podcast" }],
            ["loop", { kind: "bare", value: "true" }],
            ["src", { kind: "quoted", value: "assets/podcast.mp3" }],
            ["start", { kind: "bare", value: "10" }],
        ]
    );

    // 3. Cut media file (`effect: "cut"`) falls back to folder move instead of inserting a block.
    const cutResult = await registeredTarget.onPaste({
        dataByType: {
            "stratomicon/vault-files": { entries: [{ isDir: false, relativePath: "assets/photo.png" }] },
        },
        effect: "cut",
        types: ["stratomicon/vault-files"],
    });
    assert.equal(cutResult.accepted, true);
    assert.equal(pastedFiles.length, 1);
    assert.equal(pastedFiles[0].kind, "move");
    assert.equal(pastedFiles[0].targetRelativePath, "notes/photo.png");

    // 4. Display mode (`editMode: false`) falls back to folder copy.
    pane.editMode = false;
    const displayPasteResult = await registeredTarget.onPaste({
        dataByType: {
            "stratomicon/vault-files": { entries: [{ isDir: false, relativePath: "assets/clip.mp4" }] },
        },
        effect: "copy",
        types: ["stratomicon/vault-files"],
    });
    assert.equal(displayPasteResult.accepted, true);
    assert.equal(pastedFiles.length, 2);
    assert.equal(pastedFiles[1].kind, "copy");
    assert.equal(pastedFiles[1].targetRelativePath, "notes/clip.mp4");
});

test("insertBlocksIntoPane encodes booleans, finite numbers, and schema enums as bare tokens while skipping non-finite numbers and quoting strings", async () => {
    const savedFiles = [];
    const pane = /** @type {any} */ ({
        activeDetail: {
            file: {
                deleted: [],
                entity: {
                    blocks: [],
                    directive: "document",
                    fields: [{ arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" }],
                    id: WELCOME_ENTITY_ID,
                    modified: "2026-12-30T00:00:00Z",
                },
                nomVersion: "1.0.0",
            },
            relativePath: "Welcome.nom",
            revision: "rev-1",
        },
        editMode: true,
        inlineTarget: null,
        paneId: "win-ast",
        rawMode: false,
    });
    const runtime = /** @type {any} */ ({
        disposed: false,
        getPane: () => pane,
        state: {
            activeSchema: {
                blockRules: [
                    {
                        appliesTo: { kind: "wildcard" },
                        directive: "app-media::video",
                        fields: [
                            { fixedArgs: [{ primitiveType: "string" }], name: "src" },
                            { fixedArgs: [{ primitiveType: "string" }], name: "caption" },
                            { fixedArgs: [{ primitiveType: "bool" }], name: "loop" },
                            { fixedArgs: [{ primitiveType: "bool" }], name: "muted" },
                            { fixedArgs: [{ primitiveType: "float" }], name: "start" },
                            { fixedArgs: [{ primitiveType: "float" }], name: "end" },
                            { fixedArgs: [{ primitiveType: "float" }], name: "bad_nan" },
                            { fixedArgs: [{ primitiveType: "float" }], name: "bad_inf" },
                            {
                                fixedArgs: [{ enumValues: ["left", "center", "right"], primitiveType: "enum" }],
                                name: "align",
                            },
                        ],
                    },
                ],
                entityRules: [
                    {
                        allowBlocks: ["app-media::video"],
                        blocksMode: "open",
                        directive: "document",
                    },
                ],
            },
            vaultGeneration: 1,
        },
    });
    const controllers = /** @type {any} */ ({
        inline: { async commitInlineEdit() { return true; } },
        save: {
            async saveStructuredEntity(filePayload) {
                savedFiles.push(JSON.parse(JSON.stringify(filePayload)));
                return true;
            },
            setNotice() {},
        },
    });

    const ok = await insertBlocksIntoPane(runtime, controllers, "win-ast", [
        {
            directive: "app-media::video",
            fields: {
                align: "center",
                bad_inf: Number.POSITIVE_INFINITY,
                bad_nan: Number.NaN,
                caption: "Demo reel",
                end: 42.5,
                loop: true,
                muted: false,
                src: "media/demo.mp4",
                start: 15,
            },
        },
    ]);
    assert.equal(ok, true);
    assert.equal(savedFiles.length, 1);
    const block = savedFiles[0].entity.blocks[0];
    const encoded = new Map(block.children.map((field) => [field.name, field.arguments[0]]));
    assert.deepEqual(encoded.get("loop"), { kind: "bare", value: "true" });
    assert.deepEqual(encoded.get("muted"), { kind: "bare", value: "false" });
    assert.deepEqual(encoded.get("start"), { kind: "bare", value: "15" });
    assert.deepEqual(encoded.get("end"), { kind: "bare", value: "42.5" });
    assert.deepEqual(encoded.get("align"), { kind: "bare", value: "center" });
    assert.deepEqual(encoded.get("src"), { kind: "quoted", value: "media/demo.mp4" });
    assert.deepEqual(encoded.get("caption"), { kind: "quoted", value: "Demo reel" });
    assert.equal(encoded.has("bad_nan"), false, "NaN must be omitted instead of emitting invalid bare token");
    assert.equal(encoded.has("bad_inf"), false, "Infinity must be omitted instead of emitting invalid bare token");
});
