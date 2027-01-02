// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Unit and integration tests for Documents Left Files panel multi-selection
 * (`Shift+Click`, `Ctrl/Cmd+Click`, `Ctrl+Shift+Click`, keyboard range/select-all/clear)
 * and batch move/copy/cut/paste/delete workflows.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
    createFileTreeDragController,
    createFileTreeDropTarget,
    resolveMultiFileDropTarget,
} from "../../plugins/core/app-docs/ui/file_tree_drag.js";
import { MAX_DROP_ENTRIES } from "../../plugins/core/app-docs/ui/file_tree_drop_model.js";
import { buildVaultFileTree } from "../../plugins/core/app-docs/ui/file_tree_model.js";
import {
    MAX_TRANSFER_DRAG_ENTRIES,
    buildCompactDragTransferMeta,
    collectVisibleTreeItemKeys,
    encodeTreeSelectionKey,
    parseTreeSelectionKey,
    pruneDescendantTreeSelections,
} from "../../plugins/core/app-docs/ui/file_tree_selection.js";
import {
    CORE_DESIGN_ENTITY_ID,
    TASK_TEMPLATE_ENTITY_ID,
    WELCOME_ENTITY_ID,
    createFakeTransport,
    expandFileTreeFolder,
    mountApp,
} from "./helpers/app_base_harness.mjs";
import {
    createMockDocumentFromIndexHtml,
    createMockGlobalObject,
    flushMicrotasks,
} from "./helpers/mock_dom.mjs";

function createTestGlobal(doc) {
    return createMockGlobalObject({
        document: doc,
        innerHeight: 860,
        innerWidth: 1344,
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

function findTreeFileRow(documentList, relativePath) {
    return (
        documentList
            .querySelectorAll(".tree-file-item")
            .find((button) => button.getAttribute("data-relative-path") === relativePath) ?? null
    );
}

function findTreeFolderRow(documentList, folderPath) {
    return (
        documentList
            .querySelectorAll(".tree-folder-row")
            .find((button) => button.getAttribute("data-folder-path") === folderPath) ?? null
    );
}

function flushSyntheticTrailingDragClick(doc) {
    doc.body?.dispatchEvent({ type: "click" });
}

function getSelectedRowKeys(documentList) {
    return documentList
        .querySelectorAll(".tree-item-selected")
        .map((row) => row.getAttribute("data-tree-item-key") ?? "");
}

function openPrimaryFilesDrawer(doc) {
    const firstWin = doc.querySelector('.tile-window[data-type-id="app-docs:documents"]');
    const leftToggle = firstWin?.querySelector(".tile-window-left-toggle") ?? null;
    if (leftToggle && leftToggle.getAttribute("aria-pressed") !== "true") {
        leftToggle.dispatchEvent({ type: "click" });
    }
}

test("pure file_tree_selection helpers encode keys, traverse visible order, and prune nested descendants", () => {
    assert.equal(encodeTreeSelectionKey("file", "projects/Core.nom"), "file:projects/Core.nom");
    assert.equal(encodeTreeSelectionKey("folder", "/projects/sub/"), "folder:projects/sub");
    assert.equal(encodeTreeSelectionKey("file", ""), null);
    assert.equal(encodeTreeSelectionKey("folder", "   "), null);

    assert.deepEqual(parseTreeSelectionKey("file:projects/Core.nom"), {
        kind: "file",
        relativePath: "projects/Core.nom",
    });
    assert.deepEqual(parseTreeSelectionKey("folder:projects/sub"), {
        kind: "folder",
        relativePath: "projects/sub",
    });
    assert.equal(parseTreeSelectionKey("unknown:foo"), null);
    assert.equal(parseTreeSelectionKey("file:"), null);

    const tree = buildVaultFileTree(
        [
            { id: "e1", relativePath: "Alpha.nom", titlePlain: "Alpha" },
            { id: "e2", relativePath: "projects/Beta.nom", titlePlain: "Beta" },
            { id: "e3", relativePath: "projects/Gamma.nom", titlePlain: "Gamma" },
            { id: "e4", relativePath: "projects/sub/Delta.nom", titlePlain: "Delta" },
            { id: "e5", relativePath: "projects-extra/Keep.nom", titlePlain: "Keep" },
        ],
        ["archive", "projects/sub", "projects-extra"],
        []
    );

    // Collapsed root shows top-level folders then root files.
    assert.deepEqual(collectVisibleTreeItemKeys(tree, new Set()), [
        "folder:archive",
        "folder:projects",
        "folder:projects-extra",
        "file:Alpha.nom",
    ]);

    // Expanding `projects` with a leaf limit of 1 shows subfolder + first visible leaf only.
    assert.deepEqual(
        collectVisibleTreeItemKeys(tree, new Set(["projects"]), {
            maxVisibleFilesPerFolder: 1,
        }),
        [
            "folder:archive",
            "folder:projects",
            "folder:projects/sub",
            "file:projects/Beta.nom",
            "folder:projects-extra",
            "file:Alpha.nom",
        ]
    );

    // Descendant pruning drops nested folders/files under selected `projects`, while keeping `projects-extra`.
    const pruned = pruneDescendantTreeSelections([
        { kind: "folder", relativePath: "projects" },
        { kind: "folder", relativePath: "projects/sub" },
        { kind: "file", relativePath: "projects/Beta.nom" },
        { kind: "file", relativePath: "projects/sub/Delta.nom" },
        { kind: "file", relativePath: "projects-extra/Keep.nom" },
        { kind: "file", relativePath: "Alpha.nom" },
    ]);
    assert.deepEqual(pruned, [
        { kind: "folder", relativePath: "projects" },
        { kind: "file", relativePath: "projects-extra/Keep.nom" },
        { kind: "file", relativePath: "Alpha.nom" },
    ]);

    // Compact drag metadata caps serialized size well below 32 KiB even for 200 long paths.
    const longEntries = [];
    for (let index = 0; index < 200; index += 1) {
        const segment = `nested-folder-${String(index).padStart(3, "0")}-${"x".repeat(120)}`;
        longEntries.push({ kind: "folder", relativePath: `${segment}/leaf` });
    }
    const compactMeta = buildCompactDragTransferMeta(longEntries);
    assert.equal(compactMeta.count, 200);
    assert.equal(compactMeta.truncated, true);
    assert.ok(
        Buffer.byteLength(JSON.stringify(compactMeta), "utf8") < 16_384,
        "Compact samePluginMeta must remain bounded below 16 KiB"
    );
});

test("resolveMultiFileDropTarget validates mixed entries, partial no-ops, and rejects selected folders or descendants", () => {
    const rootBounds = { bottom: 400, left: 0, right: 240, top: 0 };
    const folderMetrics = [
        { bottom: 180, depth: 1, folderPath: "projects", left: 8, right: 232, top: 40 },
        { bottom: 140, depth: 2, folderPath: "projects/sub", left: 20, right: 232, top: 90 },
        { bottom: 260, depth: 1, folderPath: "archive", left: 8, right: 232, top: 200 },
    ];

    const mixedEntries = [
        { kind: "folder", parentFolder: "", relativePath: "projects" },
        { kind: "file", parentFolder: "", relativePath: "Welcome.nom" },
    ];

    // Dropping selected folder + root file onto `archive` is valid.
    assert.deepEqual(
        resolveMultiFileDropTarget(folderMetrics, rootBounds, mixedEntries, 80, 220),
        { changed: true, targetFolderPath: "archive", targetKind: "folder" }
    );

    // Dropping onto a selected folder itself (`projects`) is rejected.
    assert.deepEqual(
        resolveMultiFileDropTarget(folderMetrics, rootBounds, mixedEntries, 80, 60),
        { changed: false, targetFolderPath: "projects", targetKind: null }
    );

    // Dropping onto a descendant of a selected folder (`projects/sub`) is rejected.
    assert.deepEqual(
        resolveMultiFileDropTarget(folderMetrics, rootBounds, mixedEntries, 80, 110),
        { changed: false, targetFolderPath: "projects/sub", targetKind: null }
    );

    // Dropping when ALL entries are already at root is a no-op.
    assert.deepEqual(
        resolveMultiFileDropTarget(folderMetrics, rootBounds, mixedEntries, 80, 320),
        { changed: false, targetFolderPath: "", targetKind: null }
    );

    // Partial no-op: one file is already in `projects`, another is at root -> valid drop into `projects`.
    const partialEntries = [
        { kind: "file", parentFolder: "projects", relativePath: "projects/Core.nom" },
        { kind: "file", parentFolder: "", relativePath: "Welcome.nom" },
    ];
    assert.deepEqual(
        resolveMultiFileDropTarget(folderMetrics, rootBounds, partialEntries, 80, 60),
        { changed: true, targetFolderPath: "projects", targetKind: "folder" }
    );

    // Copy mode allows dropping files onto their own parent folder.
    const sameParentFiles = [
        { kind: "file", parentFolder: "projects", relativePath: "projects/Core.nom" },
        { kind: "file", parentFolder: "projects", relativePath: "projects/Spec.nom" },
    ];
    assert.deepEqual(
        resolveMultiFileDropTarget(folderMetrics, rootBounds, sameParentFiles, 80, 60, 0, true),
        { changed: true, targetFolderPath: "projects", targetKind: "folder" }
    );
});

test("Shift+Click, Ctrl+Click, Ctrl+Shift+Click, keyboard shortcuts, and folder collapse manage multi-selection with O(1) DOM reuse", async (testContext) => {
    const doc = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport({
        extraFolders: ["archive"],
        includeBinaryFile: true,
        includeRawTextFile: true,
        includeRootReadmeFile: true,
    });
    const app = mountApp({
        documentObject: doc,
        globalObject: createTestGlobal(doc),
        transport,
    });
    testContext.after(() => app.dispose());

    await app.ready;
    await flushMicrotasks(6);
    openPrimaryFilesDrawer(doc);

    const documentList = doc.getElementById("document-list");
    assert.equal(documentList.getAttribute("aria-multiselectable"), "true");

    expandFileTreeFolder(documentList, "projects");
    expandFileTreeFolder(documentList, "scratch");
    await flushMicrotasks(4);

    const selectionBar = doc.getElementById("file-tree-selection-bar");
    assert.ok(selectionBar !== null, "Files drawer must render selection bar");
    assert.equal(selectionBar.hidden, true, "Selection bar stays hidden until >= 2 items selected");

    const archiveRow = findTreeFolderRow(documentList, "archive");
    const coreRow = findTreeFileRow(documentList, "projects/Core architecture.nom");
    const notesRow = findTreeFileRow(documentList, "scratch/notes.txt");
    const readmeRow = findTreeFileRow(documentList, "README");
    const welcomeRow = findTreeFileRow(documentList, "Welcome to Stratomicon.nom");
    assert.ok(archiveRow && coreRow && notesRow && readmeRow && welcomeRow);

    // 1. Ctrl+Click toggles individual items (files + folders) without opening them, collapsing folders, or spawning windows.
    coreRow.dispatchEvent({ ctrlKey: true, type: "click" });
    await flushMicrotasks(4);
    assert.equal(
        doc.querySelectorAll('.tile-window[data-type-id="app-docs:documents"]').length,
        1,
        "Ctrl+Click in Files tree must not spawn a new tiled window"
    );
    assert.equal(
        doc.getElementById("doc-id-badge").textContent,
        WELCOME_ENTITY_ID,
        "Ctrl+Click must not navigate away from active document"
    );
    assert.deepEqual(getSelectedRowKeys(documentList), ["file:projects/Core architecture.nom"]);
    assert.equal(coreRow.getAttribute("aria-selected"), "true");
    assert.equal(selectionBar.hidden, true);

    notesRow.dispatchEvent({ ctrlKey: true, type: "click" });
    archiveRow.dispatchEvent({ ctrlKey: true, type: "click" });
    await flushMicrotasks(4);
    assert.deepEqual(getSelectedRowKeys(documentList), [
        "folder:archive",
        "file:projects/Core architecture.nom",
        "file:scratch/notes.txt",
    ]);
    assert.equal(selectionBar.hidden, false);
    assert.equal(
        doc.getElementById("file-tree-selection-count")?.textContent,
        "3 selected"
    );

    // O(1) DOM node preservation: exact row elements remain mounted across selection toggles.
    assert.ok(
        findTreeFileRow(documentList, "projects/Core architecture.nom") === coreRow,
        "Multi-select must update rows in place without rebuilding tree DOM"
    );

    // Ctrl+Click on an already selected row deselects only that row.
    notesRow.dispatchEvent({ ctrlKey: true, type: "click" });
    await flushMicrotasks(4);
    assert.deepEqual(getSelectedRowKeys(documentList), [
        "folder:archive",
        "file:projects/Core architecture.nom",
    ]);

    // 2. Shift+Click selects a contiguous visible range from anchor to target (and Ctrl+Shift+Click adds a second range).
    coreRow.dispatchEvent({ type: "click" });
    await flushMicrotasks(4);
    assert.equal(doc.getElementById("doc-id-badge").textContent, CORE_DESIGN_ENTITY_ID);
    assert.equal(selectionBar.hidden, true);

    notesRow.dispatchEvent({ shiftKey: true, type: "click" });
    await flushMicrotasks(4);
    const rangeKeys = getSelectedRowKeys(documentList);
    assert.ok(rangeKeys.includes("file:projects/Core architecture.nom"));
    assert.ok(rangeKeys.includes("folder:scratch"));
    assert.ok(rangeKeys.includes("file:scratch/notes.txt"));
    assert.equal(rangeKeys.includes("file:Welcome to Stratomicon.nom"), false);

    // Ctrl+Shift+Click from README -> Welcome adds them without clearing earlier range?
    // First Ctrl+Click README to set anchor on README, then Ctrl+Shift+Click Welcome to add [README, Welcome].
    readmeRow.dispatchEvent({ ctrlKey: true, type: "click" });
    welcomeRow.dispatchEvent({ ctrlKey: true, shiftKey: true, type: "click" });
    await flushMicrotasks(4);
    const combinedKeys = getSelectedRowKeys(documentList);
    assert.ok(combinedKeys.includes("file:projects/Core architecture.nom"));
    assert.ok(combinedKeys.includes("file:scratch/notes.txt"));
    assert.ok(combinedKeys.includes("file:README"));
    assert.ok(combinedKeys.includes("file:Welcome to Stratomicon.nom"));

    // 3. Collapsing a folder prunes hidden descendants from selection so hidden items are never invisibly moved.
    const scratchFolderRow = findTreeFolderRow(documentList, "scratch");
    assert.ok(scratchFolderRow !== null);
    // Use Shift+Click selection inside scratch, then collapse scratch via ArrowLeft on folder row.
    expandFileTreeFolder(documentList, "projects");
    coreRow.dispatchEvent({ ctrlKey: false, shiftKey: false, type: "click" });
    await flushMicrotasks(4);
    const freshNotesRow = findTreeFileRow(documentList, "scratch/notes.txt");
    const freshWelcomeRow = findTreeFileRow(documentList, "Welcome to Stratomicon.nom");
    freshNotesRow.dispatchEvent({ ctrlKey: true, type: "click" });
    freshWelcomeRow.dispatchEvent({ ctrlKey: true, type: "click" });
    assert.ok(getSelectedRowKeys(documentList).includes("file:scratch/notes.txt"));
    scratchFolderRow.dispatchEvent({ key: "ArrowLeft", type: "keydown" });
    await flushMicrotasks(4);
    assert.equal(
        getSelectedRowKeys(documentList).includes("file:scratch/notes.txt"),
        false,
        "Collapsing a folder must prune hidden descendants from multi-selection"
    );

    // 4. Keyboard Shift+ArrowDown extends selection, Ctrl+A selects all visible, Escape clears selection.
    const currentReadme = findTreeFileRow(documentList, "README");
    assert.ok(currentReadme !== null);
    currentReadme.dispatchEvent({ type: "click" });
    await flushMicrotasks(4);
    currentReadme.dispatchEvent({ key: "ArrowDown", shiftKey: true, type: "keydown" });
    await flushMicrotasks(4);
    assert.deepEqual(getSelectedRowKeys(documentList), [
        "file:README",
        "file:Welcome to Stratomicon.nom",
    ]);

    currentReadme.dispatchEvent({ ctrlKey: true, key: "a", type: "keydown" });
    await flushMicrotasks(4);
    assert.ok(
        getSelectedRowKeys(documentList).length >= 5,
        "Ctrl+A inside focused tree must select all visible rows"
    );

    currentReadme.dispatchEvent({ key: "Escape", type: "keydown" });
    await flushMicrotasks(4);
    assert.deepEqual(getSelectedRowKeys(documentList), []);
    assert.equal(selectionBar.hidden, true);

    // 5. Clicking empty space in `.file-tree-scroll` clears multi-selection.
    findTreeFileRow(documentList, "README").dispatchEvent({ ctrlKey: true, type: "click" });
    findTreeFileRow(documentList, "Welcome to Stratomicon.nom").dispatchEvent({
        ctrlKey: true,
        type: "click",
    });
    assert.equal(getSelectedRowKeys(documentList).length, 2);
    const treeScroll = documentList.parentNode;
    treeScroll.dispatchEvent({ target: treeScroll, type: "click" });
    await flushMicrotasks(4);
    assert.deepEqual(getSelectedRowKeys(documentList), []);

    // 6. Programmatic navigation clears stale single-active selection without leaving phantom highlight.
    const readmeAgain = findTreeFileRow(documentList, "README");
    readmeAgain.dispatchEvent({ type: "click" });
    await flushMicrotasks(4);
    doc.getElementById("history-back-button")?.dispatchEvent({ type: "click" });
    await flushMicrotasks(6);
    assert.deepEqual(
        getSelectedRowKeys(documentList),
        [],
        "Programmatic history navigation must not leave stale single-active row highlighted as multi-selected"
    );

    // 7. Middle-click on a file row still opens in a new tiled window.
    findTreeFileRow(documentList, "Welcome to Stratomicon.nom").dispatchEvent({
        button: 1,
        type: "auxclick",
    });
    await flushMicrotasks(6);
    assert.equal(
        doc.querySelectorAll('.tile-window[data-type-id="app-docs:documents"]').length,
        2,
        "Middle-click in Files tree must still open the file in a new tiled window"
    );
});

test("multi-select drag-and-drop moves selected files and folders, prunes descendants, copies on Ctrl-drag, and handles partial failures", async (testContext) => {
    const doc = createMockDocumentFromIndexHtml();
    const recordedLogs = [];
    const baseTransport = createFakeTransport({
        extraFolders: ["archive", "inbox"],
        includeRawTextFile: true,
        includeRootReadmeFile: true,
    });
    const transport = {
        ...baseTransport,
        pluginLogEvent(pluginId, level, event, fields, message) {
            recordedLogs.push({ event, fields, level, message, pluginId });
            return Promise.resolve();
        },
    };
    const app = mountApp({
        documentObject: doc,
        globalObject: createTestGlobal(doc),
        transport,
    });
    testContext.after(() => app.dispose());

    await app.ready;
    await flushMicrotasks(6);
    openPrimaryFilesDrawer(doc);

    const documentList = doc.getElementById("document-list");
    const treeScroll = documentList.parentNode;
    const setTreeBounds = () => {
        treeScroll.getBoundingClientRect = () => ({ bottom: 600, left: 0, right: 260, top: 0 });
        documentList.getBoundingClientRect = () => ({ bottom: 600, left: 0, right: 260, top: 0 });
        const archiveGroup = documentList
            .querySelectorAll(".tree-folder-group")
            .find((group) => group.getAttribute("data-folder-group-path") === "archive");
        const inboxGroup = documentList
            .querySelectorAll(".tree-folder-group")
            .find((group) => group.getAttribute("data-folder-group-path") === "inbox");
        const projectsGroup = documentList
            .querySelectorAll(".tree-folder-group")
            .find((group) => group.getAttribute("data-folder-group-path") === "projects");
        if (archiveGroup) {
            archiveGroup.getBoundingClientRect = () => ({ bottom: 140, left: 8, right: 240, top: 80 });
        }
        if (inboxGroup) {
            inboxGroup.getBoundingClientRect = () => ({ bottom: 220, left: 8, right: 240, top: 160 });
        }
        if (projectsGroup) {
            projectsGroup.getBoundingClientRect = () => ({ bottom: 320, left: 8, right: 240, top: 240 });
        }
    };

    expandFileTreeFolder(documentList, "projects");
    expandFileTreeFolder(documentList, "scratch");
    setTreeBounds();

    // 1. Select `folder:projects`, its child `file:projects/Core architecture.nom`, and `file:README`.
    // Dragging `README` onto `archive` must prune the child and move only `projects` folder + `README`.
    findTreeFolderRow(documentList, "projects").dispatchEvent({ ctrlKey: true, type: "click" });
    findTreeFileRow(documentList, "projects/Core architecture.nom").dispatchEvent({
        ctrlKey: true,
        type: "click",
    });
    const readmeRow = findTreeFileRow(documentList, "README");
    readmeRow.dispatchEvent({ ctrlKey: true, type: "click" });
    await flushMicrotasks(4);

    // Dragging onto selected folder `projects` itself must be rejected.
    readmeRow.dispatchEvent({
        button: 0,
        clientX: 40,
        clientY: 400,
        currentTarget: readmeRow,
        pointerId: 50,
        type: "pointerdown",
    });
    doc.dispatchEvent({ clientX: 80, clientY: 270, pointerId: 50, type: "pointermove" });
    const projectsRowDuringDrag = findTreeFolderRow(documentList, "projects");
    assert.equal(
        projectsRowDuringDrag.classList.contains("tree-folder-drop-target"),
        false,
        "Selected folder must reject drops of a selection containing itself"
    );
    doc.dispatchEvent({ clientX: 80, clientY: 270, pointerId: 50, type: "pointerup" });
    flushSyntheticTrailingDragClick(doc);
    await flushMicrotasks(8);
    assert.equal(baseTransport.calls.pluginMoveFolder.length, 0);
    assert.equal(baseTransport.calls.pluginMoveVaultFile.length, 0);

    // Now drag the same selection onto `archive`.
    setTreeBounds();
    const readmeRowForArchive = findTreeFileRow(documentList, "README");
    readmeRowForArchive.dispatchEvent({
        button: 0,
        clientX: 40,
        clientY: 400,
        currentTarget: readmeRowForArchive,
        pointerId: 51,
        type: "pointerdown",
    });
    doc.dispatchEvent({ clientX: 80, clientY: 110, pointerId: 51, type: "pointermove" });
    assert.equal(
        findTreeFolderRow(documentList, "archive").classList.contains("tree-folder-drop-target"),
        true
    );
    assert.equal(
        findTreeFolderRow(documentList, "projects").classList.contains("tree-file-dragging"),
        true,
        "All effective dragged rows must dim during multi-drag"
    );
    doc.dispatchEvent({ clientX: 80, clientY: 110, pointerId: 51, type: "pointerup" });
    flushSyntheticTrailingDragClick(doc);
    await flushMicrotasks(12);

    assert.deepEqual(baseTransport.calls.pluginMoveFolder, [
        {
            newRelativePath: "archive/projects",
            oldRelativePath: "projects",
            pluginId: "app-docs",
        },
    ]);
    assert.deepEqual(baseTransport.calls.pluginMoveVaultFile, [
        {
            newRelativePath: "archive/README",
            oldRelativePath: "README",
            pluginId: "app-docs",
        },
    ]);
    assert.deepEqual(getSelectedRowKeys(documentList), []);

    // 2. Dragging an UNSELECTED item while a multi-selection is active moves only the unselected item.
    expandFileTreeFolder(documentList, "templates");
    findTreeFileRow(documentList, "scratch/notes.txt").dispatchEvent({ ctrlKey: true, type: "click" });
    findTreeFileRow(documentList, "Welcome to Stratomicon.nom").dispatchEvent({
        ctrlKey: true,
        type: "click",
    });
    assert.equal(getSelectedRowKeys(documentList).length, 2);

    setTreeBounds();
    const templateRow = findTreeFileRow(documentList, "templates/Structured task.nom");
    assert.ok(templateRow !== null);
    templateRow.dispatchEvent({
        button: 0,
        clientX: 40,
        clientY: 360,
        currentTarget: templateRow,
        pointerId: 52,
        type: "pointerdown",
    });
    doc.dispatchEvent({ clientX: 80, clientY: 190, pointerId: 52, type: "pointermove" });
    doc.dispatchEvent({ clientX: 80, clientY: 190, pointerId: 52, type: "pointerup" });
    flushSyntheticTrailingDragClick(doc);
    await flushMicrotasks(12);

    assert.equal(baseTransport.calls.pluginMoveVaultFile.length, 2);
    assert.deepEqual(baseTransport.calls.pluginMoveVaultFile[1], {
        newRelativePath: "inbox/Structured task.nom",
        oldRelativePath: "templates/Structured task.nom",
        pluginId: "app-docs",
    });

    // 3. Ctrl-drag of the already multi-selected files copies ALL selected files to destination folder.
    setTreeBounds();
    assert.deepEqual(getSelectedRowKeys(documentList), [
        "file:scratch/notes.txt",
        "file:Welcome to Stratomicon.nom",
    ]);
    const welcomeForCopy = findTreeFileRow(documentList, "Welcome to Stratomicon.nom");
    welcomeForCopy.dispatchEvent({
        button: 0,
        clientX: 40,
        clientY: 420,
        ctrlKey: true,
        currentTarget: welcomeForCopy,
        pointerId: 53,
        type: "pointerdown",
    });
    doc.dispatchEvent({ clientX: 80, clientY: 190, ctrlKey: true, pointerId: 53, type: "pointermove" });
    doc.dispatchEvent({ clientX: 80, clientY: 190, ctrlKey: true, pointerId: 53, type: "pointerup" });
    flushSyntheticTrailingDragClick(doc);
    await flushMicrotasks(12);

    assert.equal(baseTransport.calls.pluginCopyVaultFile.length, 2);
    assert.deepEqual(
        baseTransport.calls.pluginCopyVaultFile.map((entry) => entry.targetRelativePath).sort(),
        ["inbox/Welcome to Stratomicon.nom", "inbox/notes.txt"]
    );

    // 4. Partial-failure handling during multi-item move reports warning toast and logs diagnostic.
    setTreeBounds();
    const originalMove = transport.pluginMoveVaultFile;
    transport.pluginMoveVaultFile = async (pluginId, oldPath, newPath) => {
        if (oldPath === "scratch/notes.txt") {
            throw new Error("A file with that name already exists.");
        }
        return originalMove(pluginId, oldPath, newPath);
    };
    const welcomeForPartial = findTreeFileRow(documentList, "Welcome to Stratomicon.nom");
    welcomeForPartial.dispatchEvent({
        button: 0,
        clientX: 40,
        clientY: 420,
        currentTarget: welcomeForPartial,
        pointerId: 54,
        type: "pointerdown",
    });
    doc.dispatchEvent({ clientX: 80, clientY: 110, pointerId: 54, type: "pointermove" });
    doc.dispatchEvent({ clientX: 80, clientY: 110, pointerId: 54, type: "pointerup" });
    flushSyntheticTrailingDragClick(doc);
    await flushMicrotasks(12);

    const latestToast = doc.querySelectorAll(".tile-toast").at(-1);
    const toastMessage = latestToast?.querySelector(".tile-toast-message")?.textContent ?? "";
    assert.ok(
        toastMessage.includes("Moved 1 of 2 items"),
        `Expected partial-failure summary toast, got: ${toastMessage}`
    );
    const partialLog =
        recordedLogs.find((entry) => entry?.event === "docs.batch_move_partial_failure") ?? null;
    assert.ok(
        partialLog !== null,
        "Partial batch move failure must emit diagnostic log"
    );
    assert.equal(partialLog.pluginId, "app-docs");
    assert.equal(partialLog.level, "warn");
    assert.equal(String(partialLog.fields?.failedCount), "1");
    assert.equal(String(partialLog.fields?.movedCount), "1");
});

test("multi-select context menu, selection bar Move prompt, multi Cut/Copy/Paste dimming, and batch Delete work end to end", async (testContext) => {
    const doc = createMockDocumentFromIndexHtml();
    const baseTransport = createFakeTransport({
        extraFolders: ["archive", "target"],
        includeRawTextFile: true,
        includeRootReadmeFile: true,
    });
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
    const app = mountApp({
        documentObject: doc,
        globalObject: createTestGlobal(doc),
        transport,
    });
    testContext.after(() => app.dispose());

    await app.ready;
    await flushMicrotasks(6);
    openPrimaryFilesDrawer(doc);

    const documentList = doc.getElementById("document-list");
    expandFileTreeFolder(documentList, "projects");
    expandFileTreeFolder(documentList, "scratch");
    await flushMicrotasks(4);

    // 1. Right-click inside multi-selection preserves selection and opens multi-select menu.
    findTreeFileRow(documentList, "projects/Core architecture.nom").dispatchEvent({
        ctrlKey: true,
        type: "click",
    });
    const notesRow = findTreeFileRow(documentList, "scratch/notes.txt");
    notesRow.dispatchEvent({ ctrlKey: true, type: "click" });
    notesRow.dispatchEvent({ clientX: 90, clientY: 160, type: "contextmenu" });
    await flushMicrotasks(4);

    assert.equal(getSelectedRowKeys(documentList).length, 2);
    assert.ok(findMenuItemByLabel(doc, "Cut 2 items") !== null);
    assert.ok(findMenuItemByLabel(doc, "Copy 2 items") !== null);
    assert.ok(findMenuItemByLabel(doc, "Move 2 items...") !== null);
    assert.ok(findMenuItemByLabel(doc, "Delete 2 items") !== null);

    // Cut 2 items -> both rows receive `.is-clipboard-cut`, Paste into `archive` moves both.
    findMenuItemByLabel(doc, "Cut 2 items").dispatchEvent({ type: "click" });
    await flushMicrotasks(8);

    const cutRows = documentList
        .querySelectorAll(".is-clipboard-cut")
        .map((row) => row.getAttribute("data-relative-path") ?? "")
        .sort();
    assert.deepEqual(cutRows, ["projects/Core architecture.nom", "scratch/notes.txt"]);

    const archiveRow = findTreeFolderRow(documentList, "archive");
    archiveRow.dispatchEvent({ clientX: 90, clientY: 100, type: "contextmenu" });
    await flushMicrotasks(4);
    const pasteItem = findMenuItemByLabel(doc, "Paste");
    assert.ok(pasteItem !== null);
    pasteItem.dispatchEvent({ type: "click" });
    await flushMicrotasks(12);

    assert.deepEqual(
        baseTransport.calls.pluginMoveVaultFile.map((entry) => entry.newRelativePath).sort(),
        ["archive/Core architecture.nom", "archive/notes.txt"]
    );
    assert.equal(documentList.querySelectorAll(".is-clipboard-cut").length, 0);

    // 2. Selection bar `Move...` button moves multi-selected items via prompt dialog.
    findTreeFileRow(documentList, "README").dispatchEvent({ ctrlKey: true, type: "click" });
    findTreeFileRow(documentList, "Welcome to Stratomicon.nom").dispatchEvent({
        ctrlKey: true,
        type: "click",
    });
    const moveBarButton = doc.getElementById("file-tree-selection-move");
    assert.ok(moveBarButton !== null);
    moveBarButton.dispatchEvent({ type: "click" });
    await flushMicrotasks(4);

    const promptInput = doc.querySelector(".shell-dialog-input");
    assert.ok(promptInput !== null, "Selection bar Move button must open destination folder prompt");
    promptInput.value = "target";
    const promptConfirm = doc.querySelector('[data-shell-dialog-confirm="true"]');
    assert.ok(promptConfirm !== null);
    promptConfirm.dispatchEvent({ type: "click" });
    await flushMicrotasks(12);

    assert.deepEqual(
        baseTransport.calls.pluginMoveVaultFile.slice(-2).map((entry) => entry.newRelativePath).sort(),
        ["target/README", "target/Welcome to Stratomicon.nom"]
    );

    // 3. Right-click on an UNSELECTED row clears multi-selection and opens single-item menu.
    expandFileTreeFolder(documentList, "target");
    findTreeFileRow(documentList, "target/README").dispatchEvent({ ctrlKey: true, type: "click" });
    findTreeFileRow(documentList, "target/Welcome to Stratomicon.nom").dispatchEvent({
        ctrlKey: true,
        type: "click",
    });
    assert.equal(getSelectedRowKeys(documentList).length, 2);

    expandFileTreeFolder(documentList, "templates");
    const unselectedTemplate = findTreeFileRow(documentList, "templates/Structured task.nom");
    unselectedTemplate.dispatchEvent({ clientX: 90, clientY: 220, type: "contextmenu" });
    await flushMicrotasks(4);
    assert.equal(findMenuItemByLabel(doc, "Move 2 items..."), null);
    assert.ok(findMenuItemByLabel(doc, "Rename") !== null);
    doc.body.dispatchEvent({ key: "Escape", type: "keydown" });

    // 4. Multi-select Delete prompts once and deletes all selected items.
    findTreeFileRow(documentList, "target/README").dispatchEvent({ ctrlKey: true, type: "click" });
    const targetWelcome = findTreeFileRow(documentList, "target/Welcome to Stratomicon.nom");
    targetWelcome.dispatchEvent({ ctrlKey: true, type: "click" });
    targetWelcome.dispatchEvent({ clientX: 90, clientY: 180, type: "contextmenu" });
    await flushMicrotasks(4);

    findMenuItemByLabel(doc, "Delete 2 items").dispatchEvent({ type: "click" });
    await flushMicrotasks(4);
    const deleteConfirm = doc.querySelector('[data-shell-dialog-confirm="true"]');
    assert.ok(deleteConfirm !== null, "Batch delete must show one confirmation dialog");
    deleteConfirm.dispatchEvent({ type: "click" });
    await flushMicrotasks(12);

    assert.ok(
        baseTransport.calls.pluginDeleteVaultFile.some(
            (entry) => entry.relativePath === "target/README"
        )
    );
    assert.ok(baseTransport.calls.deleteEntity.includes(WELCOME_ENTITY_ID));
    assert.equal(findTreeFileRow(documentList, "target/README"), null);
    assert.equal(findTreeFileRow(documentList, "target/Welcome to Stratomicon.nom"), null);
});

test("createFileTreeDragController standalone fallback supports multi-entry drag ghost and onDropEntriesToFolder", () => {
    const doc = createMockDocumentFromIndexHtml();
    const scrollContainer = doc.createElement("div");
    const treeContainer = doc.createElement("div");
    scrollContainer.getBoundingClientRect = () => ({ bottom: 400, left: 0, right: 240, top: 0 });
    treeContainer.getBoundingClientRect = () => ({ bottom: 400, left: 0, right: 240, top: 0 });

    const folderGroup = doc.createElement("div");
    folderGroup.className = "tree-folder-group";
    folderGroup.setAttribute("data-folder-group-path", "archive");
    folderGroup.getBoundingClientRect = () => ({ bottom: 140, left: 8, right: 232, top: 80 });
    const folderRow = doc.createElement("button");
    folderRow.className = "tree-folder-row";
    folderRow.setAttribute("data-folder-path", "archive");
    folderGroup.appendChild(folderRow);
    treeContainer.appendChild(folderGroup);

    const firstFile = doc.createElement("button");
    const secondFile = doc.createElement("button");
    treeContainer.append(firstFile, secondFile);
    scrollContainer.appendChild(treeContainer);
    doc.body.appendChild(scrollContainer);

    const droppedBatches = [];
    const controller = createFileTreeDragController({
        documentObject: doc,
        globalObject: { addEventListener() {}, removeEventListener() {} },
        scrollContainer,
        treeContainer,
    });
    try {
        controller.beginDrag(
            /** @type {any} */ ({ button: 0, clientX: 40, clientY: 20, currentTarget: firstFile, pointerId: 9 }),
            {
                displayName: "First",
                entries: [
                    { displayName: "First", itemElement: firstFile, kind: "file", relativePath: "First.nom" },
                    { displayName: "Second", itemElement: secondFile, kind: "file", relativePath: "Second.nom" },
                ],
                itemElement: firstFile,
                onDropEntriesToFolder: (entries, targetFolder) => {
                    droppedBatches.push({
                        paths: entries.map((entry) => entry.relativePath),
                        targetFolder,
                    });
                },
                onDropToFolder: () => {},
                relativePath: "First.nom",
            }
        );
        doc.dispatchEvent({ clientX: 60, clientY: 110, pointerId: 9, type: "pointermove" });
        assert.equal(firstFile.classList.contains("tree-file-dragging"), true);
        assert.equal(secondFile.classList.contains("tree-file-dragging"), true);
        const ghost = doc.body.querySelector(".tree-drag-ghost");
        assert.ok(ghost !== null);
        assert.equal(ghost.textContent, "2 items");
        doc.dispatchEvent({ clientX: 60, clientY: 110, pointerId: 9, type: "pointerup" });
        assert.equal(firstFile.classList.contains("tree-file-dragging"), false);
        assert.equal(secondFile.classList.contains("tree-file-dragging"), false);
        assert.deepEqual(droppedBatches, [
            { paths: ["First.nom", "Second.nom"], targetFolder: "archive" },
        ]);
    } finally {
        controller.dispose();
    }
});

test("createFileTreeDropTarget reconciles multi-entry move, folder Ctrl-copy, sibling viewport multi-open, and transfer cap", async () => {
    assert.equal(
        MAX_TRANSFER_DRAG_ENTRIES,
        MAX_DROP_ENTRIES,
        "Documents multi-drag entry cap must align with MAX_DROP_ENTRIES (256)"
    );

    const doc = createMockDocumentFromIndexHtml();
    const viewport = doc.createElement("div");
    viewport.getBoundingClientRect = () => ({ bottom: 400, height: 400, left: 0, right: 400, top: 0, width: 400 });
    const tree = doc.createElement("div");
    tree.getBoundingClientRect = () => ({ bottom: 400, height: 400, left: 0, right: 200, top: 0, width: 200 });
    const archiveGroup = doc.createElement("div");
    archiveGroup.className = "tree-folder-group";
    archiveGroup.setAttribute("data-folder-group-path", "archive");
    archiveGroup.getBoundingClientRect = () => ({ bottom: 150, height: 60, left: 10, right: 190, top: 90, width: 180 });
    const archiveRow = doc.createElement("button");
    archiveRow.className = "tree-folder-row";
    archiveRow.setAttribute("data-folder-path", "archive");
    archiveGroup.appendChild(archiveRow);
    tree.appendChild(archiveGroup);

    const projectsGroup = doc.createElement("div");
    projectsGroup.className = "tree-folder-group";
    projectsGroup.setAttribute("data-folder-group-path", "projects");
    projectsGroup.getBoundingClientRect = () => ({ bottom: 230, height: 60, left: 10, right: 190, top: 170, width: 180 });
    const projectsRow = doc.createElement("button");
    projectsRow.className = "tree-folder-row";
    projectsRow.setAttribute("data-folder-path", "projects");
    projectsGroup.appendChild(projectsRow);
    tree.appendChild(projectsGroup);

    const movedBatches = [];
    const copiedBatches = [];
    const openedFiles = [];
    const target = createFileTreeDropTarget({
        getScrollContainer: () => null,
        getTreeContainer: () => tree,
        getViewportContainer: () => viewport,
        onCopyEntriesToFolder: async (entries, targetFolder) => {
            copiedBatches.push({
                entries: entries.map((entry) => `${entry.kind}:${entry.relativePath}`),
                targetFolder,
            });
            return true;
        },
        onCopyFileToFolder: () => false,
        onCopyFolderToFolder: () => false,
        onMoveEntriesToFolder: async (entries, targetFolder) => {
            movedBatches.push({
                paths: entries.map((entry) => entry.relativePath),
                targetFolder,
            });
            return true;
        },
        onMoveFileToFolder: () => false,
        onMoveFolderToFolder: () => false,
        onOpenDroppedFile: (entry) => {
            openedFiles.push(entry);
        },
    });

    // 1. Hover over sibling viewport with 2 files accepts with plural Open label and opens both files.
    const viewportOver = target.onDragOver(
        /** @type {any} */ ({
            allowedEffects: ["move", "copy"],
            clientX: 300,
            clientY: 200,
            hints: { hasFiles: true, hasFolders: false, itemCount: 2, kinds: ["file"] },
            isSamePlugin: true,
            isSameWindow: false,
            itemCount: 2,
            localX: 300,
            localY: 200,
            requestedEffect: "move",
            samePluginMeta: {
                count: 2,
                folderPaths: [],
                hasFiles: true,
                hasFolders: false,
                truncated: false,
                uniqueParentFolders: [""],
            },
            sessionId: 1,
            sourceOrigin: "internal",
            sourcePluginId: "app-docs",
            sourceWindowId: "w-1",
            types: ["stratomicon/vault-files"],
        })
    );
    assert.equal(viewportOver.accepted, true);
    assert.equal(viewportOver.label, "Open 2 files");

    const viewportDrop = await target.onDrop(
        /** @type {any} */ ({
            allowedEffects: ["move", "copy"],
            clientX: 300,
            clientY: 200,
            effect: "copy",
            hints: { hasFiles: true, hasFolders: false, itemCount: 2, kinds: ["file"] },
            isSamePlugin: true,
            isSameWindow: false,
            itemCount: 2,
            localX: 300,
            localY: 200,
            payload: {
                entries: [
                    { entityId: WELCOME_ENTITY_ID, kind: "file", relativePath: "Welcome.nom" },
                    { entityId: TASK_TEMPLATE_ENTITY_ID, kind: "file", relativePath: "Task.nom" },
                ],
            },
            requestedEffect: "copy",
            sessionId: 1,
            sourceOrigin: "internal",
            sourcePluginId: "app-docs",
            sourceWindowId: "w-1",
            types: ["stratomicon/vault-files"],
        })
    );
    assert.equal(viewportDrop.accepted, true);
    assert.deepEqual(openedFiles, [
        { entityId: WELCOME_ENTITY_ID, inNewWindow: false, relativePath: "Welcome.nom" },
        { entityId: TASK_TEMPLATE_ENTITY_ID, inNewWindow: true, relativePath: "Task.nom" },
    ]);

    // 2. Hover over sibling viewport with mixed folder + file selection is rejected.
    const mixedViewportOver = target.onDragOver(
        /** @type {any} */ ({
            allowedEffects: ["move", "copy"],
            clientX: 300,
            clientY: 200,
            hints: { hasFiles: true, hasFolders: true, itemCount: 2, kinds: ["file", "folder"] },
            isSamePlugin: true,
            isSameWindow: false,
            itemCount: 2,
            localX: 300,
            localY: 200,
            requestedEffect: "move",
            samePluginMeta: {
                count: 2,
                folderPaths: ["projects"],
                hasFiles: true,
                hasFolders: true,
                truncated: false,
                uniqueParentFolders: [""],
            },
            sessionId: 2,
            sourceOrigin: "internal",
            sourcePluginId: "app-docs",
            sourceWindowId: "w-1",
            types: ["stratomicon/vault-files"],
        })
    );
    assert.equal(mixedViewportOver.accepted, false);

    // 3. Hovering a selected folder itself (`projects`) rejects even with compact samePluginMeta.
    const selfFolderOver = target.onDragOver(
        /** @type {any} */ ({
            allowedEffects: ["move", "copy"],
            clientX: 80,
            clientY: 200,
            hints: { hasFiles: true, hasFolders: true, itemCount: 2, kinds: ["file", "folder"] },
            isSamePlugin: true,
            isSameWindow: true,
            itemCount: 2,
            localX: 80,
            localY: 200,
            requestedEffect: "move",
            samePluginMeta: {
                count: 2,
                folderPaths: ["projects"],
                hasFiles: true,
                hasFolders: true,
                truncated: false,
                uniqueParentFolders: [""],
            },
            sessionId: 3,
            sourceOrigin: "internal",
            sourcePluginId: "app-docs",
            sourceWindowId: "w-1",
            types: ["stratomicon/vault-files"],
        })
    );
    assert.equal(selfFolderOver.accepted, false);

    // 4. Hover over `archive` folder accepts and shows plural Move label; drop commits batch move.
    const treeOver = target.onDragOver(
        /** @type {any} */ ({
            allowedEffects: ["move", "copy"],
            clientX: 80,
            clientY: 110,
            hints: { hasFiles: true, hasFolders: false, itemCount: 2, kinds: ["file"] },
            isSamePlugin: true,
            isSameWindow: true,
            itemCount: 2,
            localX: 80,
            localY: 110,
            requestedEffect: "move",
            samePluginMeta: {
                count: 2,
                folderPaths: [],
                hasFiles: true,
                hasFolders: false,
                truncated: false,
                uniqueParentFolders: [""],
            },
            sessionId: 4,
            sourceOrigin: "internal",
            sourcePluginId: "app-docs",
            sourceWindowId: "w-1",
            types: ["stratomicon/vault-files"],
        })
    );
    assert.equal(treeOver.accepted, true);
    assert.equal(treeOver.label, "Move 2 items to archive");

    const dropResult = await target.onDrop(
        /** @type {any} */ ({
            allowedEffects: ["move", "copy"],
            clientX: 80,
            clientY: 110,
            effect: "move",
            hints: { hasFiles: true, hasFolders: false, itemCount: 2, kinds: ["file"] },
            isSamePlugin: true,
            isSameWindow: true,
            itemCount: 2,
            localX: 80,
            localY: 110,
            payload: {
                entries: [
                    { entityId: WELCOME_ENTITY_ID, kind: "file", relativePath: "Welcome.nom" },
                    { entityId: TASK_TEMPLATE_ENTITY_ID, kind: "file", relativePath: "Task.nom" },
                ],
            },
            requestedEffect: "move",
            samePluginMeta: {
                count: 2,
                folderPaths: [],
                hasFiles: true,
                hasFolders: false,
                truncated: false,
                uniqueParentFolders: [""],
            },
            sessionId: 4,
            sourceOrigin: "internal",
            sourcePluginId: "app-docs",
            sourceWindowId: "w-1",
            types: ["stratomicon/vault-files"],
        })
    );
    assert.equal(dropResult.accepted, true);
    assert.deepEqual(movedBatches, [
        { paths: ["Welcome.nom", "Task.nom"], targetFolder: "archive" },
    ]);

    // 5. Ctrl-drag copy of mixed folder + file selection onto `archive` accepts and calls onCopyEntriesToFolder.
    const copyFolderOver = target.onDragOver(
        /** @type {any} */ ({
            allowedEffects: ["move", "copy"],
            clientX: 80,
            clientY: 110,
            hints: { hasFiles: true, hasFolders: true, itemCount: 2, kinds: ["file", "folder"] },
            isSamePlugin: true,
            isSameWindow: true,
            itemCount: 2,
            localX: 80,
            localY: 110,
            requestedEffect: "copy",
            samePluginMeta: {
                count: 2,
                folderPaths: ["projects"],
                hasFiles: true,
                hasFolders: true,
                truncated: false,
                uniqueParentFolders: [""],
            },
            sessionId: 5,
            sourceOrigin: "internal",
            sourcePluginId: "app-docs",
            sourceWindowId: "w-1",
            types: ["stratomicon/vault-files"],
        })
    );
    assert.equal(copyFolderOver.accepted, true);
    assert.equal(copyFolderOver.effect, "copy");
    assert.equal(copyFolderOver.label, "Copy 2 items to archive");

    const copyFolderDrop = await target.onDrop(
        /** @type {any} */ ({
            allowedEffects: ["move", "copy"],
            clientX: 80,
            clientY: 110,
            effect: "copy",
            hints: { hasFiles: true, hasFolders: true, itemCount: 2, kinds: ["file", "folder"] },
            isSamePlugin: true,
            isSameWindow: true,
            itemCount: 2,
            localX: 80,
            localY: 110,
            payload: {
                entries: [
                    { entityId: WELCOME_ENTITY_ID, kind: "file", relativePath: "Welcome.nom" },
                    { entityId: null, kind: "folder", relativePath: "projects" },
                ],
            },
            requestedEffect: "copy",
            samePluginMeta: {
                count: 2,
                folderPaths: ["projects"],
                hasFiles: true,
                hasFolders: true,
                truncated: false,
                uniqueParentFolders: [""],
            },
            sessionId: 5,
            sourceOrigin: "internal",
            sourcePluginId: "app-docs",
            sourceWindowId: "w-1",
            types: ["stratomicon/vault-files"],
        })
    );
    assert.equal(copyFolderDrop.accepted, true);
    assert.equal(copyFolderDrop.effect, "copy");
    assert.deepEqual(copiedBatches, [
        { entries: ["folder:projects", "file:Welcome.nom"], targetFolder: "archive" },
    ]);
});

test("end-to-end app-docs multi-select supports folder+file Ctrl-drag copy and sibling viewport multi-file open", async (testContext) => {
    const doc = createMockDocumentFromIndexHtml();
    const stageElement = doc.getElementById("tile-stage");
    stageElement.getBoundingClientRect = () => ({
        bottom: 800,
        height: 762,
        left: 44,
        right: 1200,
        top: 38,
        width: 1156,
    });
    /** @type {Array<{ pluginId: string, sourceRelativePath: string, targetRelativePath: string }>} */
    const copiedFolders = [];
    const baseTransport = createFakeTransport({
        extraFolders: ["archive"],
        includeRawTextFile: true,
        includeRootReadmeFile: true,
    });
    const transport = {
        ...baseTransport,
        async pluginCopyFolder(pluginId, sourceRelativePath, targetRelativePath) {
            copiedFolders.push({ pluginId, sourceRelativePath, targetRelativePath });
            return {
                copiedEntities: 1,
                copiedFiles: 1,
                sourceRelativePath,
                targetRelativePath,
            };
        },
    };
    const app = mountApp({
        documentObject: doc,
        globalObject: createTestGlobal(doc),
        transport,
    });
    testContext.after(() => app.dispose());

    await app.ready;
    await flushMicrotasks(8);

    // Split into two side-by-side Documents windows.
    doc.getElementById("split-viewport-button").dispatchEvent({ type: "click" });
    await flushMicrotasks(12);
    const windows = doc.querySelectorAll('.tile-window[data-type-id="app-docs:documents"]');
    assert.equal(windows.length, 2);
    const firstWindowRoot = windows[0];
    const secondWindowRoot = windows[1];
    const secondWindowId = secondWindowRoot.dataset.windowId;
    assert.equal(typeof secondWindowId, "string");

    for (const [windowRoot, leftOffset, listId] of [
        [firstWindowRoot, 44, "document-list"],
        [secondWindowRoot, 625, `${secondWindowId}-document-list`],
    ]) {
        const leftToggle = windowRoot.querySelector(".tile-window-left-toggle");
        if (leftToggle && leftToggle.getAttribute("aria-pressed") !== "true") {
            leftToggle.click();
        }
        const listElement = doc.getElementById(listId);
        const scrollElement = listElement?.parentNode ?? null;
        const surfaceElement = windowRoot.querySelector(".tile-window-surface");
        assert.equal(
            listElement !== null && scrollElement !== null && surfaceElement !== null,
            true
        );
        scrollElement.getBoundingClientRect = () => ({
            bottom: 760,
            height: 690,
            left: leftOffset,
            right: leftOffset + 220,
            top: 70,
            width: 220,
        });
        listElement.getBoundingClientRect = () => ({
            bottom: 760,
            height: 690,
            left: leftOffset,
            right: leftOffset + 220,
            top: 70,
            width: 220,
        });
        surfaceElement.getBoundingClientRect = () => ({
            bottom: 760,
            height: 690,
            left: leftOffset + 224,
            right: leftOffset + 570,
            top: 70,
            width: 346,
        });
    }
    await flushMicrotasks(8);

    const firstWindowList = doc.getElementById("document-list");
    expandFileTreeFolder(firstWindowList, "projects");
    expandFileTreeFolder(firstWindowList, "scratch");
    await flushMicrotasks(4);

    // 1. Multi-select two files in Window 1 and drop onto Window 2 viewport -> opens both across windows.
    const coreRow = findTreeFileRow(firstWindowList, "projects/Core architecture.nom");
    const notesRow = findTreeFileRow(firstWindowList, "scratch/notes.txt");
    assert.equal(coreRow !== null && notesRow !== null, true);
    coreRow.dispatchEvent({ ctrlKey: true, type: "click" });
    notesRow.dispatchEvent({ ctrlKey: true, type: "click" });
    await flushMicrotasks(4);

    coreRow.dispatchEvent({
        button: 0,
        clientX: 90,
        clientY: 200,
        currentTarget: coreRow,
        pointerId: 71,
        type: "pointerdown",
    });
    doc.dispatchEvent({ clientX: 960, clientY: 240, pointerId: 71, type: "pointermove" });
    doc.dispatchEvent({ clientX: 960, clientY: 240, pointerId: 71, type: "pointerup" });
    flushSyntheticTrailingDragClick(doc);
    await flushMicrotasks(16);

    const windowsAfterOpen = doc.querySelectorAll('.tile-window[data-type-id="app-docs:documents"]');
    assert.equal(
        windowsAfterOpen.length,
        3,
        "Dropping 2 files onto sibling viewport must open first in target window and second in a new window"
    );
    const titlesAfterOpen = windowsAfterOpen.map(
        (windowNode) => windowNode.querySelector(".tile-window-title")?.textContent ?? ""
    );
    assert.equal(
        titlesAfterOpen.some((title) => title.includes("Core architecture")),
        true
    );
    assert.equal(
        titlesAfterOpen.some((title) => title.includes("notes")),
        true
    );

    // 2. Multi-select `folder:projects` + `file:README` and Ctrl-drag onto `archive` -> copies both.
    const archiveGroup = firstWindowList
        .querySelectorAll(".tree-folder-group")
        .find((group) => group.getAttribute("data-folder-group-path") === "archive");
    assert.equal(archiveGroup !== undefined, true);
    archiveGroup.getBoundingClientRect = () => ({
        bottom: 150,
        height: 60,
        left: 48,
        right: 256,
        top: 90,
        width: 208,
    });

    // Clear prior selection via Escape, then select `folder:projects` and `file:README`.
    findTreeFileRow(firstWindowList, "README").dispatchEvent({ key: "Escape", type: "keydown" });
    await flushMicrotasks(4);
    findTreeFolderRow(firstWindowList, "projects").dispatchEvent({ ctrlKey: true, type: "click" });
    const readmeRow = findTreeFileRow(firstWindowList, "README");
    readmeRow.dispatchEvent({ ctrlKey: true, type: "click" });
    await flushMicrotasks(4);

    readmeRow.dispatchEvent({
        button: 0,
        clientX: 90,
        clientY: 360,
        ctrlKey: true,
        currentTarget: readmeRow,
        pointerId: 72,
        type: "pointerdown",
    });
    doc.dispatchEvent({ clientX: 120, clientY: 120, ctrlKey: true, pointerId: 72, type: "pointermove" });
    doc.dispatchEvent({ clientX: 120, clientY: 120, ctrlKey: true, pointerId: 72, type: "pointerup" });
    flushSyntheticTrailingDragClick(doc);
    await flushMicrotasks(16);

    assert.deepEqual(copiedFolders, [
        {
            pluginId: "app-docs",
            sourceRelativePath: "projects",
            targetRelativePath: "archive/projects",
        },
    ]);
    assert.deepEqual(baseTransport.calls.pluginCopyVaultFile, [
        {
            pluginId: "app-docs",
            sourceRelativePath: "README",
            targetRelativePath: "archive/README",
        },
    ]);
});
