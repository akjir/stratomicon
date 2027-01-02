// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Unit and integration tests for sidepanel drag-and-drop file moves, inline rename with hidden extensions,
 * context-menu action boundaries, and desktop system explorer reveal.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
    createFileTreeDragController,
    createFileTreeDropTarget,
    resolveFileDropTarget,
} from "../../plugins/core/app-docs/ui/file_tree_drag.js";
import {
    buildMovedVaultFilePath,
    buildRenamedVaultFilePath,
    buildRenamedVaultFolderPath,
    isPathInsideFolder,
    rewriteFolderPrefix,
    splitFileNameStemExtension,
    validateVaultFileNameStem,
    validateVaultFolderName,
} from "../../plugins/core/app-docs/ui/workspace_helpers.js";
import {
    remapExpandedFoldersForRename,
    updateFolderPrefixInWorkspace,
} from "../../plugins/core/app-docs/ui/workspace_model.js";
import {
    CORE_DESIGN_ENTITY_ID,
    WELCOME_ENTITY_ID,
    createFakeTransport,
    expandFileTreeFolder,
    mountApp,
} from "./helpers/app_base_harness.mjs";
import { createMockDocumentFromIndexHtml, flushMicrotasks } from "./helpers/mock_dom.mjs";

test("pure file stem and path helpers hide extensions and preserve folders across moves and renames", () => {
    assert.deepEqual(splitFileNameStemExtension("Welcome.nom"), {
        displayName: "Welcome",
        extensionSuffix: ".nom",
    });
    assert.deepEqual(splitFileNameStemExtension("report.pdf"), {
        displayName: "report",
        extensionSuffix: ".pdf",
    });
    assert.deepEqual(splitFileNameStemExtension("archive.tar.gz"), {
        displayName: "archive.tar",
        extensionSuffix: ".gz",
    });
    assert.deepEqual(splitFileNameStemExtension("README"), {
        displayName: "README",
        extensionSuffix: "",
    });
    assert.deepEqual(splitFileNameStemExtension(".env"), {
        displayName: ".env",
        extensionSuffix: "",
    });

    assert.equal(buildMovedVaultFilePath("Welcome.nom", "projects"), "projects/Welcome.nom");
    assert.equal(buildMovedVaultFilePath("projects/notes.txt", ""), "notes.txt");
    assert.equal(buildMovedVaultFilePath("a/b/manual.pdf", "archive/2026"), "archive/2026/manual.pdf");

    assert.equal(buildRenamedVaultFilePath("Welcome.nom", "Overview"), "Overview.nom");
    assert.equal(buildRenamedVaultFilePath("notes/report.pdf", "Q4 Summary"), "notes/Q4 Summary.pdf");
    assert.equal(
        buildRenamedVaultFilePath("notes/archive.tar.gz", "backup.tar"),
        "notes/backup.tar.gz"
    );
    assert.equal(buildRenamedVaultFilePath("docs/README", "GUIDE"), "docs/GUIDE");

    assert.equal(validateVaultFileNameStem("Clean Name").valid, true);
    for (const badStem of [
        "",
        "   ",
        ".",
        "..",
        ".hidden",
        "trail.",
        "a/b",
        "a\\b",
        "a:b",
        "a*b",
        "bidi\u202Ename",
        "bidi\u2066name",
        "CON",
        "nul.txt",
        "COM1",
        "LPT9",
    ]) {
        assert.equal(
            validateVaultFileNameStem(badStem).valid,
            false,
            `Expected invalid stem to fail validation: ${JSON.stringify(badStem)}`
        );
    }
});

test("resolveFileDropTarget picks deepest folder, supports vault root, and suppresses no-ops", () => {
    const rootBounds = { bottom: 400, left: 0, right: 240, top: 0 };
    const folderMetrics = [
        { bottom: 180, depth: 1, folderPath: "projects", left: 8, right: 232, top: 40 },
        { bottom: 140, depth: 2, folderPath: "projects/q4", left: 20, right: 232, top: 90 },
        { bottom: 260, depth: 1, folderPath: "archive", left: 8, right: 232, top: 200 },
    ];

    // Dropping root file over nested subfolder selects deepest folder.
    assert.deepEqual(
        resolveFileDropTarget(folderMetrics, rootBounds, "Welcome.nom", 80, 110),
        { changed: true, targetFolderPath: "projects/q4", targetKind: "folder" }
    );
    // Dropping over outer expanded folder selects parent folder.
    assert.deepEqual(
        resolveFileDropTarget(folderMetrics, rootBounds, "Welcome.nom", 80, 60),
        { changed: true, targetFolderPath: "projects", targetKind: "folder" }
    );
    // Dropping nested file over empty root area moves back to vault root.
    assert.deepEqual(
        resolveFileDropTarget(folderMetrics, rootBounds, "projects/spec.pdf", 80, 320),
        { changed: true, targetFolderPath: "", targetKind: "root" }
    );
    // Dropping root file over root area is a no-op.
    assert.deepEqual(
        resolveFileDropTarget(folderMetrics, rootBounds, "Welcome.nom", 80, 320),
        { changed: false, targetFolderPath: "", targetKind: null }
    );
    // Dropping file onto its current parent folder is a no-op.
    assert.deepEqual(
        resolveFileDropTarget(folderMetrics, rootBounds, "projects/spec.pdf", 80, 60),
        { changed: false, targetFolderPath: "projects", targetKind: null }
    );
    // Dropping outside tree bounds is ignored.
    assert.deepEqual(
        resolveFileDropTarget(folderMetrics, rootBounds, "Welcome.nom", 350, 110),
        { changed: false, targetFolderPath: null, targetKind: null }
    );
});

test("createFileTreeDragController enforces threshold, updates highlights/ghost, suppresses trailing click, and cancels on Escape", () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const scrollContainer = documentObject.createElement("div");
    const treeContainer = documentObject.createElement("div");
    scrollContainer.getBoundingClientRect = () => ({ bottom: 400, left: 0, right: 240, top: 0 });
    treeContainer.getBoundingClientRect = () => ({ bottom: 400, left: 0, right: 240, top: 0 });

    const folderGroup = documentObject.createElement("div");
    folderGroup.className = "tree-folder-group";
    folderGroup.setAttribute("data-folder-group-path", "projects");
    folderGroup.getBoundingClientRect = () => ({ bottom: 140, left: 8, right: 232, top: 80 });

    const folderRow = documentObject.createElement("button");
    folderRow.className = "tree-folder-row";
    folderRow.setAttribute("data-folder-path", "projects");
    folderGroup.appendChild(folderRow);
    treeContainer.appendChild(folderGroup);

    const fileItem = documentObject.createElement("button");
    fileItem.className = "tree-file-item";
    treeContainer.appendChild(fileItem);
    scrollContainer.appendChild(treeContainer);
    documentObject.body.appendChild(scrollContainer);

    const drops = [];
    const controller = createFileTreeDragController({
        documentObject,
        globalObject: { addEventListener() {}, removeEventListener() {} },
        scrollContainer,
        treeContainer,
    });

    // 1. Movement below threshold (< 6px) must not activate drag, capture pointer, or fire drop.
    controller.beginDrag(
        { button: 0, clientX: 40, clientY: 20, currentTarget: fileItem, pointerId: 1 },
        {
            displayName: "Welcome",
            itemElement: fileItem,
            onDropToFolder: (src, dst) => drops.push([src, dst]),
            relativePath: "Welcome.nom",
        }
    );
    assert.deepEqual(
        fileItem.capturedPointers,
        [],
        "pointerdown below drag threshold must not capture pointer"
    );
    documentObject.dispatchEvent({ clientX: 42, clientY: 22, pointerId: 1, type: "pointermove" });
    assert.equal(controller.isDragging(), false);
    assert.deepEqual(fileItem.capturedPointers, []);
    documentObject.dispatchEvent({ clientX: 42, clientY: 22, pointerId: 1, type: "pointerup" });
    assert.deepEqual(drops, []);
    assert.equal(controller.shouldSuppressClick(), false);

    // 2. Movement >= 6px activates drag ghost, captures pointer, highlights target folder, commits drop, and suppresses click.
    controller.beginDrag(
        { button: 0, clientX: 40, clientY: 20, currentTarget: fileItem, pointerId: 2 },
        {
            displayName: "Welcome",
            itemElement: fileItem,
            onDropToFolder: (src, dst) => drops.push([src, dst]),
            relativePath: "Welcome.nom",
        }
    );
    assert.deepEqual(fileItem.capturedPointers, []);
    documentObject.dispatchEvent({ clientX: 50, clientY: 100, pointerId: 2, type: "pointermove" });
    assert.equal(controller.isDragging(), true);
    assert.deepEqual(fileItem.capturedPointers, [2]);
    assert.equal(fileItem.classList.contains("tree-file-dragging"), true);
    assert.equal(documentObject.body.classList.contains("is-dragging-file"), true);
    assert.equal(folderRow.classList.contains("tree-folder-drop-target"), true);
    const ghost = documentObject.body.querySelector(".tree-drag-ghost");
    assert.ok(ghost, "Active drag must mount a floating drag ghost");
    assert.equal(ghost.textContent, "Welcome");

    documentObject.dispatchEvent({ clientX: 50, clientY: 100, pointerId: 2, type: "pointerup" });
    assert.deepEqual(fileItem.releasedPointers, [2]);
    assert.equal(controller.isDragging(), false);
    assert.equal(folderRow.classList.contains("tree-folder-drop-target"), false);
    assert.equal(documentObject.body.querySelector(".tree-drag-ghost"), null);
    assert.deepEqual(drops, [["Welcome.nom", "projects"]]);
    assert.equal(controller.shouldSuppressClick(), true);
    assert.equal(controller.shouldSuppressClick(), false);

    // 3. Pressing Escape during drag cancels cleanly without invoking drop callback.
    controller.beginDrag(
        { button: 0, clientX: 40, clientY: 20, currentTarget: fileItem, pointerId: 3 },
        {
            displayName: "Welcome",
            itemElement: fileItem,
            onDropToFolder: (src, dst) => drops.push([src, dst]),
            relativePath: "Welcome.nom",
        }
    );
    documentObject.dispatchEvent({ clientX: 50, clientY: 100, pointerId: 3, type: "pointermove" });
    assert.equal(controller.isDragging(), true);
    documentObject.dispatchEvent({ key: "Escape", type: "keydown" });
    assert.equal(controller.isDragging(), false);
    assert.equal(folderRow.classList.contains("tree-folder-drop-target"), false);
    assert.equal(drops.length, 1);

    controller.dispose();
});

test("sidepanel hides extensions, renames .nom and non-.nom inline, drags onto folders and root, and exposes desktop reveal without Move", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport({
        includeBinaryFile: true,
        includeRawTextFile: true,
        platformCapabilities: { revealInExplorerSupported: true },
    });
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
        const documentList = documentObject.getElementById("document-list");
        const treeScroll = documentList.parentNode;
        treeScroll.getBoundingClientRect = () => ({ bottom: 600, left: 0, right: 260, top: 0 });
        documentList.getBoundingClientRect = () => ({ bottom: 600, left: 0, right: 260, top: 0 });

        // 1. Extensions are hidden on displayed file labels while badges remain visible.
        expandFileTreeFolder(documentList, "scratch");
        expandFileTreeFolder(documentList, "dumps");
        const rawFileItem = documentList
            .querySelectorAll(".tree-file-item")
            .find((button) => button.dataset.vaultFilePath === "scratch/notes.txt");
        const binaryFileItem = documentList
            .querySelectorAll(".tree-file-item")
            .find((button) => button.dataset.vaultFilePath === "dumps/archive.bin");
        assert.ok(rawFileItem && binaryFileItem);
        assert.equal(rawFileItem.querySelector(".tree-file-label").textContent, "notes");
        assert.equal(rawFileItem.querySelector(".tree-ext-badge").textContent, "TXT");
        assert.equal(binaryFileItem.querySelector(".tree-file-label").textContent, "archive");
        assert.equal(binaryFileItem.querySelector(".tree-ext-badge").textContent, "BIN");

        // 2. Context menu on .nom file exposes Rename + Reveal in system explorer and omits Move / Rename or move.
        const welcomeItem = documentList
            .querySelectorAll(".tree-file-item")
            .find((button) => button.dataset.entityId === WELCOME_ENTITY_ID);
        welcomeItem.dispatchEvent({ clientX: 120, clientY: 160, type: "contextmenu" });
        const menu = documentObject.body.querySelector(".context-menu");
        const nomLabels = menu.querySelectorAll(".context-menu-item").map((item) => item.textContent);
        assert.ok(nomLabels.includes("Rename"));
        assert.ok(nomLabels.includes("Reveal in system explorer"));
        assert.equal(nomLabels.includes("Move"), false);
        assert.equal(nomLabels.includes("Rename or move"), false);

        // Clicking Reveal in system explorer delegates to transport.revealFileInExplorer.
        menu.querySelectorAll(".context-menu-item")
            .find((item) => item.textContent === "Reveal in system explorer")
            .dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.deepEqual(transport.calls.revealFileInExplorer, ["Welcome to Stratomicon.nom"]);

        // 3. Inline rename of .nom file hides .nom extension and commits through permissioned pluginMoveVaultFile.
        welcomeItem.dispatchEvent({ clientX: 120, clientY: 160, type: "contextmenu" });
        menu.querySelectorAll(".context-menu-item")
            .find((item) => item.textContent === "Rename")
            .dispatchEvent({ type: "click" });
        const nomRenameInput = documentList.querySelector(".tree-rename-input");
        assert.ok(nomRenameInput, "Clicking Rename must mount inline textbox in sidepanel");
        assert.equal(nomRenameInput.value, "Welcome to Stratomicon");

        nomRenameInput.value = "Start Guide";
        nomRenameInput.dispatchEvent({ key: "Enter", type: "keydown" });
        await flushMicrotasks();

        assert.equal(transport.calls.pluginMoveVaultFile.length, 1);
        assert.deepEqual(transport.calls.pluginMoveVaultFile[0], {
            newRelativePath: "Start Guide.nom",
            oldRelativePath: "Welcome to Stratomicon.nom",
            pluginId: "app-docs",
        });
        assert.equal(documentList.querySelector(".tree-rename-input"), null);
        assert.equal(documentObject.getElementById("doc-path-button").textContent, "Start Guide.nom");

        // 4. Right-click non-.nom file -> inline rename hides .txt extension and preserves parent folder + .txt.
        const rawItemBeforeRename = documentList
            .querySelectorAll(".tree-file-item")
            .find((button) => button.dataset.vaultFilePath === "scratch/notes.txt");
        rawItemBeforeRename.dispatchEvent({ clientX: 120, clientY: 220, type: "contextmenu" });
        const rawLabels = menu.querySelectorAll(".context-menu-item").map((item) => item.textContent);
        assert.ok(rawLabels.includes("Rename"));
        assert.ok(rawLabels.includes("Reveal in system explorer"));
        assert.equal(rawLabels.includes("Move"), false);

        menu.querySelectorAll(".context-menu-item")
            .find((item) => item.textContent === "Rename")
            .dispatchEvent({ type: "click" });
        const rawRenameInput = documentList.querySelector(".tree-rename-input");
        assert.ok(rawRenameInput);
        assert.equal(rawRenameInput.value, "notes");

        rawRenameInput.value = "meeting notes";
        rawRenameInput.dispatchEvent({ key: "Enter", type: "keydown" });
        await flushMicrotasks();

        assert.deepEqual(transport.calls.pluginMoveVaultFile[1], {
            newRelativePath: "scratch/meeting notes.txt",
            oldRelativePath: "scratch/notes.txt",
            pluginId: "app-docs",
        });
        const renamedRawButton = documentList
            .querySelectorAll(".tree-file-item")
            .find((button) => button.dataset.vaultFilePath === "scratch/meeting notes.txt");
        assert.ok(renamedRawButton);
        assert.equal(renamedRawButton.querySelector(".tree-file-label").textContent, "meeting notes");

        // 5. Open renamed non-.nom file -> Window Shell title hides .txt extension and file context menu offers Open in new window, Rename, and Reveal.
        renamedRawButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const activeWindowTitle = documentObject.querySelector(".tile-window-title");
        assert.ok(activeWindowTitle.textContent.includes("meeting notes"));
        assert.equal(activeWindowTitle.textContent.includes(".txt"), false);

        const refreshedRenamedRawButton = documentList
            .querySelectorAll(".tree-file-item")
            .find((button) => button.dataset.vaultFilePath === "scratch/meeting notes.txt");
        refreshedRenamedRawButton.dispatchEvent({ clientX: 140, clientY: 220, type: "contextmenu" });
        const rawFileLabels = menu
            .querySelectorAll(".context-menu-item")
            .map((item) => item.textContent);
        assert.ok(rawFileLabels.includes("Open in new window"));
        assert.equal(rawFileLabels.includes("Open in new tab"), false);
        assert.ok(rawFileLabels.includes("Rename"));
        assert.ok(rawFileLabels.includes("Reveal in system explorer"));
        assert.equal(rawFileLabels.includes("Move"), false);
        assert.equal(rawFileLabels.includes("Rename or move"), false);
        documentObject.body.dispatchEvent({ key: "Escape", type: "keydown" });

        // 6. Drag-and-drop Start Guide.nom onto projects folder moves via pluginMoveVaultFile.
        const projectsGroup = documentList
            .querySelectorAll(".tree-folder-group")
            .find((group) => group.getAttribute("data-folder-group-path") === "projects");
        projectsGroup.getBoundingClientRect = () => ({ bottom: 260, left: 8, right: 240, top: 180 });
        const startGuideItem = documentList
            .querySelectorAll(".tree-file-item")
            .find((button) => button.dataset.entityId === WELCOME_ENTITY_ID);
        startGuideItem.dispatchEvent({
            button: 0,
            clientX: 40,
            clientY: 40,
            currentTarget: startGuideItem,
            pointerId: 7,
            type: "pointerdown",
        });
        documentObject.dispatchEvent({ clientX: 60, clientY: 210, pointerId: 7, type: "pointermove" });
        documentObject.dispatchEvent({ clientX: 60, clientY: 210, pointerId: 7, type: "pointerup" });
        await flushMicrotasks();

        assert.deepEqual(transport.calls.pluginMoveVaultFile[2], {
            newRelativePath: "projects/Start Guide.nom",
            oldRelativePath: "Start Guide.nom",
            pluginId: "app-docs",
        });

        // 7. Drag-and-drop active non-.nom file scratch/meeting notes.txt onto vault root updates open tab path.
        const refreshedProjectsGroup = documentList
            .querySelectorAll(".tree-folder-group")
            .find((group) => group.getAttribute("data-folder-group-path") === "projects");
        refreshedProjectsGroup.getBoundingClientRect = () => ({
            bottom: 260,
            left: 8,
            right: 240,
            top: 180,
        });
        const activeRawItem = documentList
            .querySelectorAll(".tree-file-item")
            .find((button) => button.dataset.vaultFilePath === "scratch/meeting notes.txt");
        activeRawItem.dispatchEvent({
            button: 0,
            clientX: 40,
            clientY: 300,
            currentTarget: activeRawItem,
            pointerId: 8,
            type: "pointerdown",
        });
        documentObject.dispatchEvent({ clientX: 60, clientY: 500, pointerId: 8, type: "pointermove" });
        documentObject.dispatchEvent({ clientX: 60, clientY: 500, pointerId: 8, type: "pointerup" });
        await flushMicrotasks();

        assert.deepEqual(transport.calls.pluginMoveVaultFile[3], {
            newRelativePath: "meeting notes.txt",
            oldRelativePath: "scratch/meeting notes.txt",
            pluginId: "app-docs",
        });
        const movedRootRawItem = documentList
            .querySelectorAll(".tree-file-item")
            .find((button) => button.dataset.vaultFilePath === "meeting notes.txt");
        assert.ok(movedRootRawItem, "Dragged file must appear at vault root after drop");
    } finally {
        app.dispose();
    }
});

test("non-desktop platforms omit Reveal in system explorer while preserving inline Rename and F2/Escape behavior", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport({
        includeRawTextFile: true,
        platformCapabilities: {
            folderPickerSupported: false,
            platform: "android",
            revealInExplorerSupported: false,
        },
    });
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
        const documentList = documentObject.getElementById("document-list");
        const menu = documentObject.body.querySelector(".context-menu");

        const welcomeItem = documentList
            .querySelectorAll(".tree-file-item")
            .find((button) => button.dataset.entityId === WELCOME_ENTITY_ID);
        welcomeItem.dispatchEvent({ clientX: 120, clientY: 160, type: "contextmenu" });
        const nomLabels = menu.querySelectorAll(".context-menu-item").map((item) => item.textContent);
        assert.ok(nomLabels.includes("Rename"));
        assert.equal(nomLabels.includes("Reveal in system explorer"), false);
        assert.equal(nomLabels.includes("Move"), false);
        documentObject.body.dispatchEvent({ key: "Escape", type: "keydown" });

        expandFileTreeFolder(documentList, "scratch");
        const rawItem = documentList
            .querySelectorAll(".tree-file-item")
            .find((button) => button.dataset.vaultFilePath === "scratch/notes.txt");
        rawItem.dispatchEvent({ clientX: 120, clientY: 220, type: "contextmenu" });
        const rawLabels = menu.querySelectorAll(".context-menu-item").map((item) => item.textContent);
        assert.ok(rawLabels.includes("Rename"));
        assert.equal(rawLabels.includes("Reveal in system explorer"), false);
        documentObject.body.dispatchEvent({ key: "Escape", type: "keydown" });

        // F2 starts inline rename, invalid Enter keeps input open with error, Escape cancels, and blur commits valid rename.
        rawItem.dispatchEvent({ key: "F2", type: "keydown" });
        const renameInput = documentList.querySelector(".tree-rename-input");
        assert.ok(renameInput, "Pressing F2 on a file item must open inline rename");
        assert.equal(renameInput.value, "notes");

        renameInput.value = "bad/name";
        renameInput.dispatchEvent({ key: "Enter", type: "keydown" });
        await flushMicrotasks();
        assert.ok(
            documentList.querySelector(".tree-rename-input"),
            "Invalid filename on Enter must keep inline rename open for correction"
        );
        assert.equal(transport.calls.pluginMoveVaultFile.length, 0);

        renameInput.value = "aborted";
        renameInput.dispatchEvent({ key: "Escape", type: "keydown" });
        assert.equal(documentList.querySelector(".tree-rename-input"), null);
        assert.equal(transport.calls.pluginMoveVaultFile.length, 0);

        const refreshedRawItem = documentList
            .querySelectorAll(".tree-file-item")
            .find((button) => button.dataset.vaultFilePath === "scratch/notes.txt");
        refreshedRawItem.dispatchEvent({ key: "F2", type: "keydown" });
        const blurRenameInput = documentList.querySelector(".tree-rename-input");
        assert.ok(blurRenameInput);
        blurRenameInput.value = "blurred name";
        blurRenameInput.dispatchEvent({ type: "blur" });
        await flushMicrotasks();
        assert.deepEqual(transport.calls.pluginMoveVaultFile, [
            {
                newRelativePath: "scratch/blurred name.txt",
                oldRelativePath: "scratch/notes.txt",
                pluginId: "app-docs",
            },
        ]);
    } finally {
        app.dispose();
    }
});

test("reactive vault_file_moved core events update open non-.nom tab paths and displayed stems", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport({ includeRawTextFile: true });
    let subscribedHandler = null;
    transport.subscribeEvents = (handler) => {
        subscribedHandler = handler;
        return () => {
            subscribedHandler = null;
        };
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
        const documentList = documentObject.getElementById("document-list");
        expandFileTreeFolder(documentList, "scratch");
        const rawItem = documentList
            .querySelectorAll(".tree-file-item")
            .find((button) => button.dataset.vaultFilePath === "scratch/notes.txt");
        rawItem.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        assert.equal(typeof subscribedHandler, "function");
        await transport.moveVaultFile("scratch/notes.txt", "projects/external-moved.txt");
        subscribedHandler({
            event: {
                newRelativePath: "projects/external-moved.txt",
                oldRelativePath: "scratch/notes.txt",
                type: "vault_file_moved",
            },
            seq: 1,
            source: "mcp",
            vaultEpoch: 1,
        });
        await flushMicrotasks();

        const activeWindowTitle = documentObject.querySelector(".tile-window-title");
        assert.ok(activeWindowTitle.textContent.includes("external-moved"));
        assert.equal(activeWindowTitle.textContent.includes(".txt"), false);
    } finally {
        app.dispose();
    }
});

test("pure folder rename helpers validate names, rewrite prefixes strictly, and remap collapsed folders", () => {
    assert.equal(buildRenamedVaultFolderPath("projects", "initiatives"), "initiatives");
    assert.equal(buildRenamedVaultFolderPath("projects/q4", "q4-final"), "projects/q4-final");
    assert.equal(buildRenamedVaultFolderPath("", "invalid"), null);

    assert.equal(isPathInsideFolder("projects/doc.nom", "projects"), true);
    assert.equal(isPathInsideFolder("projects/sub/doc.nom", "projects"), true);
    assert.equal(isPathInsideFolder("projects-extra/doc.nom", "projects"), false);
    assert.equal(isPathInsideFolder("projects", "projects"), true);
    assert.equal(isPathInsideFolder("templates", "projects"), false);

    assert.equal(rewriteFolderPrefix("projects", "projects", "initiatives"), "initiatives");
    assert.equal(
        rewriteFolderPrefix("projects/q4/Plan.nom", "projects", "initiatives"),
        "initiatives/q4/Plan.nom"
    );
    assert.equal(rewriteFolderPrefix("projects-extra/Plan.nom", "projects", "initiatives"), null);

    assert.equal(validateVaultFolderName("Q4 Roadmap").valid, true);
    const invalidNames = [
        "",
        "   ",
        ".",
        "..",
        ".hidden",
        ".stratomicon",
        "trail.",
        "a/b",
        "a\\b",
        "a:b",
        "a*b",
        "a\u202Eb",
        "CON",
        "nul",
        "COM1",
        "LPT9.txt",
        "a".repeat(201),
    ];
    for (const badName of invalidNames) {
        assert.equal(
            validateVaultFolderName(badName).valid,
            false,
            `Expected invalid folder name to fail: ${JSON.stringify(badName)}`
        );
    }

    const expanded = new Set(["projects", "projects/q4", "projects-extra", "templates"]);
    remapExpandedFoldersForRename(expanded, "projects", "initiatives");
    assert.deepEqual([...expanded].sort(), [
        "initiatives",
        "initiatives/q4",
        "projects-extra",
        "templates",
    ]);

    const windowWorkspace = {
        focusedPaneId: "win-1",
        panes: {
            "win-1": { entityId: WELCOME_ENTITY_ID, vaultFilePath: null },
            "win-2": { entityId: null, vaultFilePath: "projects/sub/notes.txt" },
            "win-3": { entityId: null, vaultFilePath: "projects-extra/notes.txt" },
            "win-4": { entityId: null, vaultFilePath: "projects/brief.pdf" },
        },
    };
    assert.equal(updateFolderPrefixInWorkspace(windowWorkspace, "projects", "initiatives"), true);
    assert.equal(windowWorkspace.panes["win-1"].vaultFilePath, null);
    assert.equal(windowWorkspace.panes["win-2"].vaultFilePath, "initiatives/sub/notes.txt");
    assert.equal(windowWorkspace.panes["win-3"].vaultFilePath, "projects-extra/notes.txt");
    assert.equal(windowWorkspace.panes["win-4"].vaultFilePath, "initiatives/brief.pdf");
    assert.equal(updateFolderPrefixInWorkspace(windowWorkspace, "projects", "projects"), false);
});

test("sidepanel folder context menu and F2 rename folders inline and handle file, folder, and validation errors cleanly", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport({
        extraFolders: ["projects/sub"],
        includeRawTextFile: true,
        includeRootReadmeFile: true,
    });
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
        const documentList = documentObject.getElementById("document-list");
        const latestToast = () => documentObject.querySelectorAll(".tile-toast").at(-1);
        const latestToastText = () =>
            latestToast()?.querySelector(".tile-toast-message")?.textContent ?? "";
        const menu = documentObject.body.querySelector(".context-menu");

        // Open a .nom document inside projects/ so we verify active path chip updates after rename.
        expandFileTreeFolder(documentList, "projects");
        const coreDocItem = documentList
            .querySelectorAll(".tree-file-item")
            .find((button) => button.dataset.entityId === CORE_DESIGN_ENTITY_ID);
        coreDocItem.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            documentObject.getElementById("doc-path-button").textContent,
            "projects/Core architecture.nom"
        );

        // 1. Folder context menu exposes Rename and mounts inline input without data-folder-path.
        const projectsRow = documentList
            .querySelectorAll(".tree-folder-row")
            .find((row) => row.dataset.folderPath === "projects");
        assert.ok(projectsRow, "projects folder row must render");
        projectsRow.dispatchEvent({ clientX: 100, clientY: 140, type: "contextmenu" });
        const folderMenuLabels = menu
            .querySelectorAll(".context-menu-item")
            .map((item) => item.textContent);
        assert.ok(folderMenuLabels.includes("Rename"));

        menu.querySelectorAll(".context-menu-item")
            .find((item) => item.textContent === "Rename")
            .dispatchEvent({ type: "click" });

        const renameInput = documentList.querySelector(".tree-rename-input");
        assert.ok(renameInput, "Clicking Rename on folder must mount inline input");
        assert.equal(renameInput.value, "projects");
        const renamingRow = documentList.querySelector(".tree-folder-row-renaming");
        assert.equal(renamingRow.dataset.renamingFolderPath, "projects");
        assert.equal(renamingRow.dataset.folderPath, undefined);

        // Right-clicking the inline rename input must open input text menu, NOT folder menu.
        renameInput.dispatchEvent({ clientX: 110, clientY: 145, type: "contextmenu" });
        const inputMenuLabels = menu
            .querySelectorAll(".context-menu-item")
            .map((item) => item.textContent);
        assert.ok(inputMenuLabels.includes("Select all"));
        assert.equal(inputMenuLabels.includes("New note here"), false);
        assert.equal(inputMenuLabels.includes("Rename"), false);
        documentObject.body.dispatchEvent({ key: "Escape", type: "keydown" });

        // 2. Client-side invalid folder name on Enter keeps input open and skips backend call.
        renameInput.value = "bad/name";
        renameInput.dispatchEvent({ key: "Enter", type: "keydown" });
        await flushMicrotasks();
        assert.ok(documentList.querySelector(".tree-rename-input"));
        assert.equal(transport.calls.pluginRenameFolder.length, 0);
        assert.equal(latestToast()?.dataset.tone, "error");

        // 3. Backend collision with existing folder (case-insensitive) keeps input open on Enter.
        renameInput.value = "TEMPLATES";
        renameInput.dispatchEvent({ key: "Enter", type: "keydown" });
        await flushMicrotasks();
        assert.ok(
            documentList.querySelector(".tree-rename-input"),
            "Folder collision on Enter must keep inline input open for correction"
        );
        assert.equal(
            latestToastText(),
            "A folder with that name already exists in this location."
        );
        assert.equal(latestToast()?.dataset.tone, "error");

        // 4. Backend collision with existing file (case-insensitive) keeps input open on Enter.
        renameInput.value = "readme";
        renameInput.dispatchEvent({ key: "Enter", type: "keydown" });
        await flushMicrotasks();
        assert.ok(
            documentList.querySelector(".tree-rename-input"),
            "File collision on Enter must keep inline input open for correction"
        );
        assert.equal(
            latestToastText(),
            "A file with that name already exists in this location."
        );

        // 5. Backend collision on blur exits inline rename cleanly while displaying error.
        renameInput.value = "Welcome to Stratomicon.nom";
        renameInput.dispatchEvent({ type: "blur" });
        await flushMicrotasks();
        assert.equal(documentList.querySelector(".tree-rename-input"), null);
        assert.equal(
            latestToastText(),
            "A file with that name already exists in this location."
        );

        // 6. Expand projects/sub, press F2 on projects, test Escape, then rename to initiatives.
        const subRow = documentList
            .querySelectorAll(".tree-folder-row")
            .find((row) => row.dataset.folderPath === "projects/sub");
        assert.ok(subRow);
        subRow.dispatchEvent({ type: "click" });
        const expandedSubGroup = documentList
            .querySelectorAll(".tree-folder-group")
            .find((group) => group.getAttribute("data-folder-group-path") === "projects/sub");
        assert.equal(expandedSubGroup.getAttribute("aria-expanded"), "true");

        const refreshedProjectsRow = documentList
            .querySelectorAll(".tree-folder-row")
            .find((row) => row.dataset.folderPath === "projects");
        refreshedProjectsRow.dispatchEvent({ key: "F2", type: "keydown" });
        const f2Input = documentList.querySelector(".tree-rename-input");
        assert.ok(f2Input, "Pressing F2 on a folder row must open inline rename");
        f2Input.value = "cancelled";
        f2Input.dispatchEvent({ key: "Escape", type: "keydown" });
        assert.equal(documentList.querySelector(".tree-rename-input"), null);

        const secondF2Row = documentList
            .querySelectorAll(".tree-folder-row")
            .find((row) => row.dataset.folderPath === "projects");
        secondF2Row.dispatchEvent({ key: "F2", type: "keydown" });
        const commitInput = documentList.querySelector(".tree-rename-input");
        commitInput.value = "initiatives";
        commitInput.dispatchEvent({ key: "Enter", type: "keydown" });
        await flushMicrotasks();

        const lastCall = transport.calls.pluginRenameFolder.at(-1);
        assert.deepEqual(lastCall, {
            newName: "initiatives",
            oldRelativePath: "projects",
            pluginId: "app-docs",
        });
        assert.equal(documentList.querySelector(".tree-rename-input"), null);
        assert.equal(
            documentObject.getElementById("doc-path-button").textContent,
            "initiatives/Core architecture.nom"
        );
        const renamedSubGroup = documentList
            .querySelectorAll(".tree-folder-group")
            .find((group) => group.getAttribute("data-folder-group-path") === "initiatives/sub");
        assert.ok(renamedSubGroup, "Nested subfolder must appear under renamed parent");
        assert.equal(
            renamedSubGroup.getAttribute("aria-expanded"),
            "true",
            "Expanded state must be preserved across folder rename"
        );

        // 7. Open non-.nom file inside scratch/, rename scratch -> drafts, and confirm active tab updates.
        expandFileTreeFolder(documentList, "scratch");
        const scratchFileItem = documentList
            .querySelectorAll(".tree-file-item")
            .find((button) => button.dataset.vaultFilePath === "scratch/notes.txt");
        scratchFileItem.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const scratchRow = documentList
            .querySelectorAll(".tree-folder-row")
            .find((row) => row.dataset.folderPath === "scratch");
        scratchRow.dispatchEvent({ key: "F2", type: "keydown" });
        const scratchInput = documentList.querySelector(".tree-rename-input");
        scratchInput.value = "drafts";
        scratchInput.dispatchEvent({ key: "Enter", type: "keydown" });
        await flushMicrotasks();

        const updatedScratchFile = documentList
            .querySelectorAll(".tree-file-item")
            .find((button) => button.dataset.vaultFilePath === "drafts/notes.txt");
        assert.ok(updatedScratchFile, "Raw text file path in tree must update after parent folder rename");
        assert.equal(
            updatedScratchFile.classList.contains("tree-file-item-active"),
            true,
            "Active raw text file inside renamed folder must remain selected"
        );
    } finally {
        app.dispose();
    }
});

test("reactive folder_renamed core events update file tree, active .nom path chip, and active non-.nom tab", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport({ includeRawTextFile: true });
    let subscribedHandler = null;
    transport.subscribeEvents = (handler) => {
        subscribedHandler = handler;
        return () => {
            subscribedHandler = null;
        };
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
        const documentList = documentObject.getElementById("document-list");
        expandFileTreeFolder(documentList, "projects");
        const coreDocItem = documentList
            .querySelectorAll(".tree-file-item")
            .find((button) => button.dataset.entityId === CORE_DESIGN_ENTITY_ID);
        coreDocItem.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        assert.equal(typeof subscribedHandler, "function");
        await transport.renameFolder("projects", "roadmap");
        subscribedHandler({
            event: {
                newRelativePath: "roadmap",
                oldRelativePath: "projects",
                type: "folder_renamed",
            },
            seq: 1,
            source: "mcp",
            vaultEpoch: 1,
        });
        await flushMicrotasks();
        await new Promise((resolve) => setTimeout(resolve, 100));
        await flushMicrotasks();

        assert.equal(
            documentObject.getElementById("doc-path-button").textContent,
            "roadmap/Core architecture.nom"
        );
        const renamedRow = documentList
            .querySelectorAll(".tree-folder-row")
            .find((row) => row.dataset.folderPath === "roadmap");
        assert.ok(renamedRow, "External folder_renamed must refresh folder tree row");
    } finally {
        app.dispose();
    }
});

test("vault file tree reuses exact DOM nodes via O(1) active toggle and delegated listeners on entity switch", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport({
        includeBinaryFile: false,
        includeRawTextFile: true,
    });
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
        const documentList = documentObject.getElementById("document-list");
        expandFileTreeFolder(documentList, "projects");
        const welcomeBefore = documentList
            .querySelectorAll(".tree-file-item")
            .find((button) => button.dataset.entityId === WELCOME_ENTITY_ID);
        const coreDocBefore = documentList
            .querySelectorAll(".tree-file-item")
            .find((button) => button.dataset.entityId === CORE_DESIGN_ENTITY_ID);
        assert.ok(welcomeBefore && coreDocBefore);
        assert.equal(welcomeBefore.classList.contains("tree-file-item-active"), true);
        assert.equal(coreDocBefore.classList.contains("tree-file-item-active"), false);

        // Clicking a sibling entity uses delegated click and updates active class without rebuilding tree DOM.
        coreDocBefore.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const welcomeAfter = documentList
            .querySelectorAll(".tree-file-item")
            .find((button) => button.dataset.entityId === WELCOME_ENTITY_ID);
        const coreDocAfter = documentList
            .querySelectorAll(".tree-file-item")
            .find((button) => button.dataset.entityId === CORE_DESIGN_ENTITY_ID);
        assert.equal(welcomeAfter, welcomeBefore, "active switch must preserve exact welcome row DOM node");
        assert.equal(coreDocAfter, coreDocBefore, "active switch must preserve exact target row DOM node");
        assert.equal(welcomeAfter.classList.contains("tree-file-item-active"), false);
        assert.equal(coreDocAfter.classList.contains("tree-file-item-active"), true);

        // Delegated F2 keydown enters inline rename mode cleanly.
        coreDocAfter.dispatchEvent({ key: "F2", type: "keydown" });
        await flushMicrotasks();
        const renameInput = documentList.querySelector(".tree-rename-input");
        assert.ok(renameInput, "delegated F2 must enter inline file rename mode");
    } finally {
        app.dispose();
    }
});

test("multi-window folder rename updates relativePath and header chrome across ALL sibling panes", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport({ includeRawTextFile: true });
    let subscribedHandler = null;
    transport.subscribeEvents = (handler) => {
        subscribedHandler = handler;
        return () => {
            subscribedHandler = null;
        };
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

        // Open projects/Core architecture.nom in Window 1 and split into Window 2 (shared DocumentInstance).
        expandFileTreeFolder(documentObject, "projects");
        const coreItem = documentObject
            .getElementById("document-list")
            .querySelectorAll(".tree-file-item")
            .find((button) => button.dataset.entityId === CORE_DESIGN_ENTITY_ID);
        assert.ok(coreItem);
        coreItem.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        documentObject.getElementById("split-viewport-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const secondWindowId = documentObject.querySelectorAll(".tile-window")[1]?.dataset.windowId;
        assert.ok(secondWindowId);
        const secondEl = (id) => documentObject.getElementById(`${secondWindowId}-${id}`);

        assert.equal(
            documentObject.getElementById("doc-path-button").textContent,
            "projects/Core architecture.nom"
        );
        assert.equal(
            secondEl("doc-path-button").textContent,
            "projects/Core architecture.nom"
        );

        // 1. Local UI folder rename (file_actions.js path) updates BOTH Window 1 and Window 2 even if
        // background detail reload fails (proving syncWorkspaceAfterFolderRename updates all sibling panes).
        const originalGetEntity = transport.getEntity;
        transport.getEntity = async () => {
            throw new Error("transient_reload_failure");
        };
        const projectsRow = documentObject
            .getElementById("document-list")
            .querySelectorAll(".tree-folder-row")
            .find((row) => row.dataset.folderPath === "projects");
        assert.ok(projectsRow);
        projectsRow.dispatchEvent({ key: "F2", type: "keydown" });
        const renameInput = documentObject
            .getElementById("document-list")
            .querySelector(".tree-rename-input");
        assert.ok(renameInput);
        renameInput.value = "initiatives";
        renameInput.dispatchEvent({ key: "Enter", type: "keydown" });
        await flushMicrotasks();
        transport.getEntity = originalGetEntity;

        assert.equal(
            documentObject.getElementById("doc-path-button").textContent,
            "initiatives/Core architecture.nom"
        );
        assert.equal(
            secondEl("doc-path-button").textContent,
            "initiatives/Core architecture.nom",
            "local UI folder rename must update sibling window doc-path-button"
        );
        assert.equal(
            secondEl("move-path-input").value,
            "initiatives/Core architecture.nom",
            "local UI folder rename must update sibling window move-path-input"
        );

        // Put Window 2 into Edit -> Raw mode with unsaved edit before external folder_renamed so
        // reactive reload skips dirty panes and core_event_handlers.js directly updates sibling DOM.
        secondEl("mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        secondEl("mode-raw-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const secondRaw = secondEl("raw-nom-editor");
        const unsavedRawText = `${secondRaw.value}# unsaved sibling note\n`;
        secondRaw.value = unsavedRawText;
        secondRaw.dispatchEvent({ type: "input" });
        await flushMicrotasks();

        // 2. External core:folder:renamed event (core_event_handlers.js path) updates BOTH Window 1 and Window 2.
        await transport.pluginRenameFolder("app-docs", "initiatives", "roadmap");
        subscribedHandler({
            event: {
                newRelativePath: "roadmap",
                oldRelativePath: "initiatives",
                type: "folder_renamed",
            },
            seq: 1,
            source: "mcp",
            vaultEpoch: 1,
        });
        await flushMicrotasks();
        await new Promise((resolve) => setTimeout(resolve, 115));

        assert.equal(
            documentObject.getElementById("doc-path-button").textContent,
            "roadmap/Core architecture.nom"
        );
        assert.equal(
            secondEl("doc-path-button").textContent,
            "roadmap/Core architecture.nom",
            "external folder_renamed event must update sibling window doc-path-button"
        );
        assert.equal(
            secondEl("move-path-input").value,
            "roadmap/Core architecture.nom",
            "external folder_renamed event must update sibling window move-path-input"
        );
        assert.equal(
            secondEl("raw-nom-editor").value,
            unsavedRawText,
            "external folder_renamed event must preserve sibling window unsaved raw edits"
        );
    } finally {
        app.dispose();
    }
});

test("createFileTreeDragController caches folder and scroll bounds on drag activation, tracks scrollTop delta, and positions ghost via translate3d", () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const scrollContainer = documentObject.createElement("div");
    const treeContainer = documentObject.createElement("div");
    let scrollRectCalls = 0;
    let folderRectCalls = 0;
    let treeQueryCalls = 0;

    scrollContainer.scrollTop = 0;
    scrollContainer.scrollHeight = 800;
    scrollContainer.clientHeight = 300;
    scrollContainer.getBoundingClientRect = () => {
        scrollRectCalls += 1;
        return { bottom: 300, left: 0, right: 240, top: 0 };
    };
    treeContainer.getBoundingClientRect = () => ({ bottom: 800, left: 0, right: 240, top: 0 });

    const makeFolder = (folderPath, top, bottom) => {
        const group = documentObject.createElement("div");
        group.className = "tree-folder-group";
        group.setAttribute("data-folder-group-path", folderPath);
        group.getBoundingClientRect = () => {
            folderRectCalls += 1;
            return { bottom, left: 8, right: 232, top };
        };
        const row = documentObject.createElement("button");
        row.className = "tree-folder-row";
        row.setAttribute("data-folder-path", folderPath);
        group.appendChild(row);
        treeContainer.appendChild(group);
        return { group, row };
    };

    const projects = makeFolder("projects", 80, 140);
    const archive = makeFolder("archive", 320, 380);

    const fileItem = documentObject.createElement("button");
    fileItem.className = "tree-file-item";
    treeContainer.appendChild(fileItem);
    scrollContainer.appendChild(treeContainer);
    documentObject.body.appendChild(scrollContainer);

    const originalQuerySelectorAll = treeContainer.querySelectorAll.bind(treeContainer);
    treeContainer.querySelectorAll = (selector) => {
        treeQueryCalls += 1;
        return originalQuerySelectorAll(selector);
    };

    const drops = [];
    const controller = createFileTreeDragController({
        documentObject,
        globalObject: { addEventListener() {}, removeEventListener() {} },
        scrollContainer,
        treeContainer,
    });

    try {
        controller.beginDrag(
            { button: 0, clientX: 40, clientY: 20, currentTarget: fileItem, pointerId: 11 },
            {
                displayName: "Welcome",
                itemElement: fileItem,
                onDropToFolder: (src, dst) => drops.push([src, dst]),
                relativePath: "Welcome.nom",
            }
        );

        // Activate drag over `projects` (y=100).
        documentObject.dispatchEvent({ clientX: 50, clientY: 100, pointerId: 11, type: "pointermove" });
        assert.equal(controller.isDragging(), true);
        assert.equal(projects.row.classList.contains("tree-folder-drop-target"), true);
        assert.equal(scrollRectCalls, 1);
        assert.equal(folderRectCalls, 2);
        const queryCallsAfterActivation = treeQueryCalls;

        const ghost = documentObject.body.querySelector(".tree-drag-ghost");
        assert.ok(ghost, "active drag must mount drag ghost");
        assert.equal(
            ghost.style.transform,
            "translate3d(64px, 112px, 0)",
            "drag ghost must position using GPU-composited translate3d"
        );
        assert.notEqual(ghost.style.left, "64px");
        assert.notEqual(ghost.style.top, "112px");

        // Move multiple times and scroll down by 180px so `archive` (320..380) is under viewport Y=170 (170+180=350).
        documentObject.dispatchEvent({ clientX: 55, clientY: 110, pointerId: 11, type: "pointermove" });
        scrollContainer.scrollTop = 180;
        documentObject.dispatchEvent({ clientX: 60, clientY: 170, pointerId: 11, type: "pointermove" });
        assert.equal(archive.row.classList.contains("tree-folder-drop-target"), true);
        assert.equal(projects.row.classList.contains("tree-folder-drop-target"), false);
        assert.equal(ghost.style.transform, "translate3d(74px, 182px, 0)");

        // Commit drop onto scrolled-into-view `archive` folder.
        documentObject.dispatchEvent({ clientX: 60, clientY: 170, pointerId: 11, type: "pointerup" });
        assert.deepEqual(drops, [["Welcome.nom", "archive"]]);
        assert.equal(scrollRectCalls, 1, "scrollContainer bounds must be measured only once");
        assert.equal(folderRectCalls, 2, "folder rects must be measured only once on drag activation");
        assert.equal(
            treeQueryCalls,
            queryCallsAfterActivation,
            "pointermove and pointerup must not re-query DOM inside treeContainer"
        );
    } finally {
        controller.dispose();
    }
});

test("app-docs transfers vault files and folders between two tiled windows (move, Ctrl copy, viewport open, and folder rejection)", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const stageElement = documentObject.getElementById("tile-stage");
    stageElement.getBoundingClientRect = () => ({
        bottom: 800,
        height: 762,
        left: 44,
        right: 1200,
        top: 38,
        width: 1156,
    });

    const transport = createFakeTransport({ includeRawTextFile: true });
    const app = mountApp({
        documentObject,
        globalObject: {
            addEventListener() {},
            innerHeight: 800,
            innerWidth: 1200,
            removeEventListener() {},
        },
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks(8);

        // Spawn a second side-by-side app-docs window via split button.
        documentObject.getElementById("split-viewport-button").dispatchEvent({ type: "click" });
        await flushMicrotasks(12);
        const windows = documentObject.querySelectorAll(".tile-window");
        assert.equal(windows.length >= 2, true, "Expected two app-docs windows after split");
        const firstWindowId = windows[0].dataset.windowId;
        const secondWindowId = windows[1].dataset.windowId;
        const win1Root = documentObject.querySelector(`[data-window-id="${firstWindowId}"]`);
        const win2Root = documentObject.querySelector(`[data-window-id="${secondWindowId}"]`);
        assert.ok(win1Root && win2Root);

        // Open Files drawer on both windows and assign non-overlapping bounding boxes.
        for (const [winRoot, leftOffset, listId] of [
            [win1Root, 44, "document-list"],
            [win2Root, 625, `${secondWindowId}-document-list`],
        ]) {
            const leftToggle = winRoot.querySelector(".tile-window-left-toggle");
            if (leftToggle && leftToggle.getAttribute("aria-pressed") !== "true") {
                leftToggle.click();
            }
            const documentList = documentObject.getElementById(listId);
            const treeScroll = documentList?.parentNode ?? null;
            const surface = winRoot.querySelector(".tile-window-surface");
            assert.ok(treeScroll && documentList && surface);
            treeScroll.getBoundingClientRect = () => ({
                bottom: 760,
                height: 690,
                left: leftOffset,
                right: leftOffset + 220,
                top: 70,
                width: 220,
            });
            documentList.getBoundingClientRect = () => ({
                bottom: 760,
                height: 690,
                left: leftOffset,
                right: leftOffset + 220,
                top: 70,
                width: 220,
            });
            surface.getBoundingClientRect = () => ({
                bottom: 760,
                height: 690,
                left: leftOffset + 224,
                right: leftOffset + 570,
                top: 70,
                width: 346,
            });
        }
        await flushMicrotasks(8);

        const win1List = documentObject.getElementById("document-list");
        const win2List = documentObject.getElementById(`${secondWindowId}-document-list`);
        const setWin2FolderRects = () => {
            const projectsGroup = win2List
                .querySelectorAll(".tree-folder-group")
                .find((group) => group.getAttribute("data-folder-group-path") === "projects");
            const scratchGroup = win2List
                .querySelectorAll(".tree-folder-group")
                .find((group) => group.getAttribute("data-folder-group-path") === "scratch");
            if (projectsGroup) {
                projectsGroup.getBoundingClientRect = () => ({
                    bottom: 240,
                    height: 80,
                    left: 630,
                    right: 840,
                    top: 160,
                    width: 210,
                });
            }
            if (scratchGroup) {
                scratchGroup.getBoundingClientRect = () => ({
                    bottom: 360,
                    height: 80,
                    left: 630,
                    right: 840,
                    top: 280,
                    width: 210,
                });
            }
        };
        setWin2FolderRects();

        // 1. Cross-window MOVE: drag Welcome.nom from Window 1 Files drawer onto Window 2 projects folder.
        const welcomeItem = win1List
            .querySelectorAll(".tree-file-item")
            .find((button) => button.dataset.entityId === WELCOME_ENTITY_ID);
        assert.ok(welcomeItem);
        welcomeItem.dispatchEvent({
            button: 0,
            clientX: 90,
            clientY: 120,
            currentTarget: welcomeItem,
            pointerId: 31,
            type: "pointerdown",
        });
        documentObject.dispatchEvent({ clientX: 700, clientY: 200, pointerId: 31, type: "pointermove" });
        await flushMicrotasks(4);
        const win2ProjectsRow = win2List
            .querySelectorAll(".tree-folder-row")
            .find((row) => row.getAttribute("data-folder-path") === "projects");
        assert.equal(
            win2ProjectsRow?.classList.contains("tree-folder-drop-target"),
            true,
            "Hovering Window 2 folder during cross-window drag must highlight Window 2 folder row"
        );
        documentObject.dispatchEvent({ clientX: 700, clientY: 200, pointerId: 31, type: "pointerup" });
        await flushMicrotasks(12);
        assert.equal(transport.calls.pluginMoveVaultFile.length, 1);
        assert.deepEqual(transport.calls.pluginMoveVaultFile[0], {
            newRelativePath: "projects/Welcome to Stratomicon.nom",
            oldRelativePath: "Welcome to Stratomicon.nom",
            pluginId: "app-docs",
        });

        // 2. Cross-window CTRL COPY: drag projects/Welcome.nom with Ctrl onto Window 2 scratch folder.
        setWin2FolderRects();
        const movedWelcomeItem = win1List
            .querySelectorAll(".tree-file-item")
            .find((button) => button.dataset.entityId === WELCOME_ENTITY_ID);
        assert.ok(movedWelcomeItem);
        movedWelcomeItem.dispatchEvent({
            button: 0,
            clientX: 90,
            clientY: 190,
            ctrlKey: true,
            currentTarget: movedWelcomeItem,
            pointerId: 32,
            type: "pointerdown",
        });
        documentObject.dispatchEvent({
            clientX: 700,
            clientY: 310,
            ctrlKey: true,
            pointerId: 32,
            type: "pointermove",
        });
        documentObject.dispatchEvent({
            clientX: 700,
            clientY: 310,
            ctrlKey: true,
            pointerId: 32,
            type: "pointerup",
        });
        await flushMicrotasks(12);
        assert.equal(transport.calls.pluginCopyVaultFile.length, 1);
        assert.deepEqual(transport.calls.pluginCopyVaultFile[0], {
            pluginId: "app-docs",
            sourceRelativePath: "projects/Welcome to Stratomicon.nom",
            targetRelativePath: "scratch/Welcome to Stratomicon.nom",
        });

        // 3. Cross-window FILE DROP ON VIEWPORT: drag Core architecture.nom onto Window 2 central surface opens it in Window 2.
        expandFileTreeFolder(win1List, "projects");
        const coreItem = win1List
            .querySelectorAll(".tree-file-item")
            .find((button) => button.dataset.entityId === CORE_DESIGN_ENTITY_ID);
        assert.ok(coreItem);
        coreItem.dispatchEvent({
            button: 0,
            clientX: 90,
            clientY: 210,
            currentTarget: coreItem,
            pointerId: 33,
            type: "pointerdown",
        });
        documentObject.dispatchEvent({ clientX: 960, clientY: 240, pointerId: 33, type: "pointermove" });
        documentObject.dispatchEvent({ clientX: 960, clientY: 240, pointerId: 33, type: "pointerup" });
        await flushMicrotasks(16);
        const win2Title = win2Root.querySelector(".tile-window-title")?.textContent ?? "";
        assert.ok(
            win2Title.includes("Core architecture"),
            `Expected Window 2 to open dragged file, got title: ${win2Title}`
        );

        // 4. Cross-window FOLDER DROP ON VIEWPORT is explicitly rejected (no moveFolder call).
        setWin2FolderRects();
        const scratchFolderRow = win1List
            .querySelectorAll(".tree-folder-row")
            .find((row) => row.getAttribute("data-folder-path") === "scratch");
        assert.ok(scratchFolderRow);
        scratchFolderRow.dispatchEvent({
            button: 0,
            clientX: 90,
            clientY: 280,
            currentTarget: scratchFolderRow,
            pointerId: 34,
            type: "pointerdown",
        });
        documentObject.dispatchEvent({ clientX: 960, clientY: 240, pointerId: 34, type: "pointermove" });
        documentObject.dispatchEvent({ clientX: 960, clientY: 240, pointerId: 34, type: "pointerup" });
        await flushMicrotasks(10);
        assert.equal(
            transport.calls.pluginMoveFolder.length,
            0,
            "Dropping a folder onto sibling viewport must be rejected"
        );

        // 5. Cross-window FOLDER MOVE onto Window 2 projects folder succeeds.
        setWin2FolderRects();
        scratchFolderRow.dispatchEvent({
            button: 0,
            clientX: 90,
            clientY: 280,
            currentTarget: scratchFolderRow,
            pointerId: 35,
            type: "pointerdown",
        });
        documentObject.dispatchEvent({ clientX: 700, clientY: 200, pointerId: 35, type: "pointermove" });
        documentObject.dispatchEvent({ clientX: 700, clientY: 200, pointerId: 35, type: "pointerup" });
        await flushMicrotasks(12);
        assert.equal(transport.calls.pluginMoveFolder.length, 1);
        assert.deepEqual(transport.calls.pluginMoveFolder[0], {
            newRelativePath: "projects/scratch",
            oldRelativePath: "scratch",
            pluginId: "app-docs",
        });
    } finally {
        app.dispose();
    }
});

test("shell-backed file drag waits for 6px threshold and file tree drop target rejects hidden viewports", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const rowElement = documentObject.createElement("div");
    let resolveStartDrag = null;
    const controller = createFileTreeDragController({
        documentObject,
        windowShell: /** @type {any} */ ({
            startDrag: () =>
                new Promise((resolve) => {
                    resolveStartDrag = resolve;
                }),
        }),
    });

    controller.beginDrag(
        /** @type {any} */ ({
            button: 0,
            clientX: 40,
            clientY: 40,
            currentTarget: rowElement,
            pointerId: 5,
            type: "pointerdown",
        }),
        {
            displayName: "Note",
            dragKind: "file",
            itemElement: rowElement,
            onDropToFolder: () => {},
            relativePath: "Note.nom",
        }
    );
    assert.equal(controller.isDragging(), false, "Drag must not activate before 6px threshold");
    assert.equal(rowElement.classList.contains("tree-file-dragging"), false);

    documentObject.dispatchEvent({ clientX: 43, clientY: 40, pointerId: 5, type: "pointermove" });
    assert.equal(controller.isDragging(), false);
    assert.equal(rowElement.classList.contains("tree-file-dragging"), false);

    documentObject.dispatchEvent({ clientX: 50, clientY: 40, pointerId: 5, type: "pointermove" });
    assert.equal(controller.isDragging(), true);
    assert.equal(rowElement.classList.contains("tree-file-dragging"), true);

    resolveStartDrag?.({ accepted: false, cancelled: true, effect: "none", targetWindowId: null });
    await flushMicrotasks(4);
    assert.equal(controller.isDragging(), false);
    assert.equal(rowElement.classList.contains("tree-file-dragging"), false);
    controller.dispose();

    const hiddenViewport = documentObject.createElement("div");
    hiddenViewport.hidden = true;
    hiddenViewport.getBoundingClientRect = () => ({
        bottom: 400,
        height: 400,
        left: 0,
        right: 400,
        top: 0,
        width: 400,
    });
    let openedCount = 0;
    const dropTarget = createFileTreeDropTarget({
        getScrollContainer: () => null,
        getTreeContainer: () => null,
        getViewportContainer: () => hiddenViewport,
        onCopyFileToFolder: () => false,
        onMoveFileToFolder: () => false,
        onMoveFolderToFolder: () => false,
        onOpenDroppedFile: () => {
            openedCount += 1;
        },
    });
    const overResult = dropTarget.onDragOver(
        /** @type {any} */ ({
            allowedEffects: ["move", "copy"],
            clientX: 120,
            clientY: 120,
            hints: { kinds: ["file"] },
            isSamePlugin: true,
            isSameWindow: false,
            itemCount: 1,
            localX: 120,
            localY: 120,
            requestedEffect: "move",
            sessionId: 9,
            sourcePluginId: "app-docs",
            sourceWindowId: "w-1",
            types: ["stratomicon/vault-files"],
        })
    );
    assert.equal(overResult.accepted, false, "Hidden viewport must reject onDragOver");
    const dropResult = await dropTarget.onDrop(
        /** @type {any} */ ({
            allowedEffects: ["move", "copy"],
            clientX: 120,
            clientY: 120,
            effect: "move",
            hints: { kinds: ["file"] },
            isSamePlugin: true,
            isSameWindow: false,
            itemCount: 1,
            localX: 120,
            localY: 120,
            payload: { entries: [{ kind: "file", relativePath: "Note.nom" }] },
            requestedEffect: "move",
            sessionId: 9,
            sourcePluginId: "app-docs",
            sourceWindowId: "w-1",
            types: ["stratomicon/vault-files"],
        })
    );
    assert.equal(dropResult.accepted, false, "Hidden viewport must reject onDrop");
    assert.equal(openedCount, 0);
});

test("createFileTreeDropTarget handles multi-selection vault-files and system-fs-entries (move, copy, nested prune, inside-vault vs import)", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const treeContainer = documentObject.createElement("div");
    treeContainer.getBoundingClientRect = () => ({
        bottom: 400,
        height: 400,
        left: 0,
        right: 240,
        top: 0,
        width: 240,
    });
    const projectsGroup = documentObject.createElement("div");
    projectsGroup.className = "tree-folder-group";
    projectsGroup.setAttribute("data-folder-group-path", "projects");
    projectsGroup.getBoundingClientRect = () => ({
        bottom: 200,
        height: 100,
        left: 0,
        right: 240,
        top: 100,
        width: 240,
    });
    const projectsRow = documentObject.createElement("div");
    projectsRow.className = "tree-folder-row";
    projectsRow.setAttribute("data-folder-path", "projects");
    projectsGroup.appendChild(projectsRow);
    treeContainer.appendChild(projectsGroup);

    /** @type {Array<string>} */
    const ops = [];
    const dropTarget = createFileTreeDropTarget({
        getScrollContainer: () => treeContainer,
        getTreeContainer: () => treeContainer,
        getVaultContext: () => ({
            entityPathLookup: new Map([["a.nom", { id: "eNt0000001", relativePath: "a.nom" }]]),
            vaultFiles: [
                { relativePath: "a.nom" },
                { relativePath: "b.png" },
                { relativePath: "docs/child.nom" },
                { relativePath: "projects/stay.nom" },
            ],
            vaultFolders: ["docs", "docs/sub", "projects"],
            vaultPath: "/home/alice/Vault",
        }),
        getViewportContainer: () => null,
        onCopyFileToFolder: async (source, target) => {
            ops.push(`copy-file:${source}->${target}`);
            return true;
        },
        onCopyFolderToFolder: async (source, target) => {
            ops.push(`copy-folder:${source}->${target}`);
            return true;
        },
        onImportSystemFilesToFolder: async (hostPaths, target) => {
            ops.push(`import:${hostPaths.join(",")}->${target}`);
            return hostPaths.map((path) => `${target}/${path.split("/").pop()}`);
        },
        onMoveFileToFolder: async (source, target) => {
            ops.push(`move-file:${source}->${target}`);
            return true;
        },
        onMoveFolderToFolder: async (source, target) => {
            ops.push(`move-folder:${source}->${target}`);
            return true;
        },
        onOpenDroppedFile: () => {},
    });

    assert.equal(dropTarget.accepts.includes("stratomicon/vault-files"), true);
    assert.equal(dropTarget.accepts.includes("stratomicon/system-fs-entries"), true);

    // 1. Multi-selection vault-files MOVE: prunes child inside selected folder and skips same-parent no-op.
    const hoverMultiVault = dropTarget.onDragOver(
        /** @type {any} */ ({
            allowedEffects: ["move", "copy"],
            clientX: 80,
            clientY: 140,
            hints: { hasFiles: true, hasFolders: true, itemCount: 4 },
            isSamePlugin: false,
            isSameWindow: false,
            itemCount: 4,
            localX: 80,
            localY: 140,
            requestedEffect: "move",
            sessionId: 101,
            sourceOrigin: "internal",
            sourcePluginId: "files",
            sourceWindowId: "w-files",
            types: ["stratomicon/vault-files"],
        })
    );
    assert.equal(hoverMultiVault.accepted, true);
    assert.equal(hoverMultiVault.effect, "move");
    assert.equal(hoverMultiVault.label, "Move 4 items to projects");

    const dropMultiVault = await dropTarget.onDrop(
        /** @type {any} */ ({
            allowedEffects: ["move", "copy"],
            clientX: 80,
            clientY: 140,
            effect: "move",
            isSamePlugin: false,
            isSameWindow: false,
            itemCount: 4,
            localX: 80,
            localY: 140,
            payload: {
                entries: [
                    { kind: "file", relativePath: "a.nom" },
                    { kind: "folder", relativePath: "docs" },
                    { kind: "file", relativePath: "docs/child.nom" },
                    { kind: "file", relativePath: "projects/stay.nom" },
                ],
            },
            requestedEffect: "move",
            sessionId: 101,
            sourceOrigin: "internal",
            sourcePluginId: "files",
            sourceWindowId: "w-files",
            types: ["stratomicon/vault-files"],
        })
    );
    assert.equal(dropMultiVault.accepted, true);
    assert.equal(dropMultiVault.effect, "move");
    assert.deepEqual(ops, ["move-folder:docs->projects", "move-file:a.nom->projects"]);

    // 2. Multi-selection vault-files COPY supports both files and folders.
    ops.length = 0;
    const dropMultiCopy = await dropTarget.onDrop(
        /** @type {any} */ ({
            allowedEffects: ["move", "copy"],
            clientX: 80,
            clientY: 140,
            dataByType: {
                "stratomicon/vault-files": {
                    entries: [
                        { isDir: false, relativePath: "b.png" },
                        { isDir: true, relativePath: "docs" },
                    ],
                },
            },
            effect: "copy",
            isSamePlugin: false,
            isSameWindow: false,
            itemCount: 2,
            localX: 80,
            localY: 140,
            payload: null,
            requestedEffect: "copy",
            sessionId: 102,
            sourceOrigin: "internal",
            sourcePluginId: "files",
            sourceWindowId: "w-files",
            types: ["stratomicon/vault-files"],
        })
    );
    assert.equal(dropMultiCopy.accepted, true);
    assert.equal(dropMultiCopy.effect, "copy");
    assert.deepEqual(ops, ["copy-folder:docs->projects", "copy-file:b.png->projects"]);

    // 3. Multi-selection system-fs-entries from Files plugin: inside-vault paths move via CoreApi.
    ops.length = 0;
    const dropInsideSystem = await dropTarget.onDrop(
        /** @type {any} */ ({
            allowedEffects: ["move", "copy"],
            clientX: 80,
            clientY: 140,
            effect: "move",
            isSamePlugin: false,
            isSameWindow: false,
            itemCount: 3,
            localX: 80,
            localY: 140,
            payload: {
                entries: [
                    { isDir: false, name: "a.nom", path: "/home/alice/Vault/a.nom" },
                    { isDir: false, name: "b.png", path: "/home/alice/Vault/b.png" },
                    { isDir: true, name: "docs", path: "/home/alice/Vault/docs" },
                ],
            },
            requestedEffect: "move",
            sessionId: 103,
            sourceOrigin: "internal",
            sourcePluginId: "files",
            sourceWindowId: "w-files",
            types: ["stratomicon/system-fs-entries"],
        })
    );
    assert.equal(dropInsideSystem.accepted, true);
    assert.equal(dropInsideSystem.effect, "move");
    assert.deepEqual(ops, [
        "move-folder:docs->projects",
        "move-file:a.nom->projects",
        "move-file:b.png->projects",
    ]);

    // 4. Multi-selection system-fs-entries from outside vault imports files and returns honest "copy" effect.
    ops.length = 0;
    const dropOutsideSystem = await dropTarget.onDrop(
        /** @type {any} */ ({
            allowedEffects: ["move", "copy"],
            clientX: 80,
            clientY: 140,
            effect: "move",
            isSamePlugin: false,
            isSameWindow: false,
            itemCount: 3,
            localX: 80,
            localY: 140,
            payload: {
                entries: [
                    { isDir: false, name: "photo1.png", path: "/home/alice/Downloads/photo1.png" },
                    { isDir: false, name: "photo2.jpg", path: "/home/alice/Downloads/photo2.jpg" },
                    { isDir: true, name: "album", path: "/home/alice/Downloads/album" },
                ],
            },
            requestedEffect: "move",
            sessionId: 104,
            sourceOrigin: "internal",
            sourcePluginId: "files",
            sourceWindowId: "w-files",
            types: ["stratomicon/system-fs-entries"],
        })
    );
    assert.equal(dropOutsideSystem.accepted, true);
    assert.equal(
        dropOutsideSystem.effect,
        "copy",
        "importing outside-vault OS files must honestly report copy effect"
    );
    assert.deepEqual(ops, [
        "import:/home/alice/Downloads/photo1.png,/home/alice/Downloads/photo2.jpg->projects",
    ]);

    // 5. OS inbound multi-file drag highlights hovered folder and copies/imports without deleting OS sources.
    ops.length = 0;
    const hoverOs = dropTarget.onDragOver(
        /** @type {any} */ ({
            allowedEffects: ["copy", "move"],
            clientX: 80,
            clientY: 140,
            hints: { itemCount: 2, sourceOrigin: "os" },
            isSamePlugin: false,
            isSameWindow: false,
            itemCount: 2,
            localX: 80,
            localY: 140,
            requestedEffect: "copy",
            sessionId: 105,
            sourceOrigin: "os",
            sourcePluginId: "os",
            sourceWindowId: "os",
            types: ["stratomicon/system-fs-entries"],
        })
    );
    assert.equal(hoverOs.accepted, true);
    assert.equal(hoverOs.effect, "copy");
    assert.equal(hoverOs.label, "Import 2 items to projects");
    assert.equal(projectsRow.classList.contains("tree-folder-drop-target"), true);

    const dropOs = await dropTarget.onDrop(
        /** @type {any} */ ({
            allowedEffects: ["copy", "move"],
            clientX: 80,
            clientY: 140,
            effect: "copy",
            isSamePlugin: false,
            isSameWindow: false,
            itemCount: 2,
            localX: 80,
            localY: 140,
            payload: {
                entries: [
                    { isDir: false, name: "a.nom", path: "/home/alice/Vault/a.nom" },
                    { isDir: false, name: "ext.pdf", path: "/tmp/ext.pdf" },
                ],
            },
            requestedEffect: "copy",
            sessionId: 105,
            sourceOrigin: "os",
            sourcePluginId: "os",
            sourceWindowId: "os",
            types: ["stratomicon/system-fs-entries"],
        })
    );
    assert.equal(dropOs.accepted, true);
    assert.equal(dropOs.effect, "copy");
    assert.deepEqual(ops, ["copy-file:a.nom->projects", "import:/tmp/ext.pdf->projects"]);

    // 6. Windows verbatim paths inside a Windows vault match case-insensitively and move via CoreApi.
    const winOps = [];
    const winDropTarget = createFileTreeDropTarget({
        getScrollContainer: () => treeContainer,
        getTreeContainer: () => treeContainer,
        getVaultContext: () => ({
            entityPathLookup: new Map([
                ["Notes/Alpha.nom", { id: "eNt0000010", relativePath: "Notes/Alpha.nom" }],
            ]),
            vaultFiles: [{ relativePath: "Notes/Alpha.nom" }, { relativePath: "Assets/Img.png" }],
            vaultFolders: ["Notes", "Assets", "projects"],
            vaultPath: "C:\\Users\\Alice\\Vault",
        }),
        getViewportContainer: () => null,
        onCopyFileToFolder: async () => false,
        onMoveFileToFolder: async (source, target) => {
            winOps.push(`move-file:${source}->${target}`);
            return true;
        },
        onMoveFolderToFolder: async (source, target) => {
            winOps.push(`move-folder:${source}->${target}`);
            return true;
        },
        onOpenDroppedFile: () => {},
    });
    const dropWin = await winDropTarget.onDrop(
        /** @type {any} */ ({
            allowedEffects: ["move", "copy"],
            clientX: 80,
            clientY: 140,
            effect: "move",
            isSamePlugin: false,
            isSameWindow: false,
            itemCount: 2,
            localX: 80,
            localY: 140,
            payload: {
                entries: [
                    { isDir: false, name: "alpha.nom", path: "\\\\?\\c:\\users\\alice\\vault\\notes\\alpha.nom" },
                    { isDir: false, name: "img.png", path: "C:\\Users\\Alice\\Vault\\ASSETS\\img.png" },
                ],
            },
            requestedEffect: "move",
            sessionId: 106,
            sourceOrigin: "internal",
            sourcePluginId: "files",
            sourceWindowId: "w-files",
            types: ["stratomicon/system-fs-entries"],
        })
    );
    assert.equal(dropWin.accepted, true);
    assert.equal(dropWin.effect, "move");
    assert.deepEqual(winOps, [
        "move-file:Notes/Alpha.nom->projects",
        "move-file:Assets/Img.png->projects",
    ]);

    // 7. Internal .stratomicon paths (any casing) inside a vault are excluded and never imported.
    const internalImported = [];
    const internalDropTarget = createFileTreeDropTarget({
        getScrollContainer: () => treeContainer,
        getTreeContainer: () => treeContainer,
        getVaultContext: () => ({
            entityPathLookup: new Map(),
            vaultFiles: [],
            vaultFolders: ["projects"],
            vaultPath: "C:\\Users\\Alice\\Vault",
        }),
        getViewportContainer: () => null,
        onCopyFileToFolder: async () => false,
        onImportSystemFilesToFolder: async (paths) => {
            internalImported.push(...paths);
            return paths;
        },
        onMoveFileToFolder: async () => false,
        onMoveFolderToFolder: async () => false,
        onOpenDroppedFile: () => {},
    });
    const dropInternal = await internalDropTarget.onDrop(
        /** @type {any} */ ({
            allowedEffects: ["move", "copy"],
            clientX: 80,
            clientY: 140,
            effect: "copy",
            isSamePlugin: false,
            isSameWindow: false,
            itemCount: 2,
            localX: 80,
            localY: 140,
            payload: {
                entries: [
                    { isDir: false, name: "settings.nom", path: "C:\\Users\\Alice\\Vault\\.STRATOMICON\\settings.nom" },
                    { isDir: false, name: "settings.json", path: "C:\\Users\\Alice\\Vault\\.stratomicon\\settings.json" },
                ],
            },
            requestedEffect: "copy",
            sessionId: 107,
            sourceOrigin: "internal",
            sourcePluginId: "files",
            sourceWindowId: "w-files",
            types: ["stratomicon/system-fs-entries"],
        })
    );
    assert.equal(dropInternal.accepted, false);
    assert.equal(internalImported.length, 0, "internal .stratomicon files must never route to external import");
});

test("app-docs accepts multi-file OS drag-and-drop onto a folder in Files drawer and imports all files", async (t) => {
    const documentObject = createMockDocumentFromIndexHtml();
    const stageElement = documentObject.getElementById("tile-stage");
    stageElement.getBoundingClientRect = () => ({
        bottom: 800,
        height: 762,
        left: 44,
        right: 1200,
        top: 38,
        width: 1156,
    });

    /** @type {Array<{ sourcePath: string, targetRelativePath: string }>} */
    const importedCalls = [];
    let emitExternalDrop = null;
    const baseTransport = createFakeTransport({ includeRawTextFile: true });
    const transport = {
        ...baseTransport,
        async pluginImportVaultFile(_pluginId, sourcePath, targetRelativePath) {
            importedCalls.push({ sourcePath, targetRelativePath });
            return {
                entityId: null,
                fileName: targetRelativePath.split("/").pop(),
                isNom: false,
                isSidecar: false,
                relativePath: targetRelativePath,
                sizeBytes: 64,
            };
        },
        subscribeExternalFileDrop(handler) {
            emitExternalDrop = handler;
            return () => {
                emitExternalDrop = null;
            };
        },
    };

    const app = mountApp({
        documentObject,
        globalObject: {
            addEventListener() {},
            innerHeight: 800,
            innerWidth: 1200,
            removeEventListener() {},
        },
        transport,
    });
    t.after(() => app.dispose());
    await app.ready;
    await flushMicrotasks(8);

    const winRoot = documentObject.querySelector(".tile-window");
    const leftToggle = winRoot.querySelector(".tile-window-left-toggle");
    if (leftToggle && leftToggle.getAttribute("aria-pressed") !== "true") {
        leftToggle.click();
    }
    const documentList = documentObject.getElementById("document-list");
    const treeScroll = documentList?.parentNode ?? null;
    treeScroll.getBoundingClientRect = () => ({
        bottom: 760,
        height: 690,
        left: 44,
        right: 264,
        top: 70,
        width: 220,
    });
    documentList.getBoundingClientRect = () => ({
        bottom: 760,
        height: 690,
        left: 44,
        right: 264,
        top: 70,
        width: 220,
    });
    const projectsGroup = documentList
        .querySelectorAll(".tree-folder-group")
        .find((group) => group.getAttribute("data-folder-group-path") === "projects");
    projectsGroup.getBoundingClientRect = () => ({
        bottom: 240,
        height: 80,
        left: 48,
        right: 256,
        top: 160,
        width: 208,
    });
    const projectsRow = documentList
        .querySelectorAll(".tree-folder-row")
        .find((row) => row.getAttribute("data-folder-path") === "projects");

    emitExternalDrop({
        clientX: 120,
        clientY: 200,
        paths: ["/tmp/alpha.png", "/tmp/beta.pdf"],
        type: "enter",
    });
    await flushMicrotasks(4);
    assert.equal(
        projectsRow.classList.contains("tree-folder-drop-target"),
        true,
        "hovering a Documents folder during OS file drag must highlight the folder row"
    );

    emitExternalDrop({
        clientX: 120,
        clientY: 200,
        paths: ["/tmp/alpha.png", "/tmp/beta.pdf"],
        type: "drop",
    });
    await flushMicrotasks(16);
    assert.deepEqual(importedCalls, [
        { sourcePath: "/tmp/alpha.png", targetRelativePath: "projects/alpha.png" },
        { sourcePath: "/tmp/beta.pdf", targetRelativePath: "projects/beta.pdf" },
    ]);
    assert.equal(projectsRow.classList.contains("tree-folder-drop-target"), false);

    // Dropping an already-in-vault OS file onto the central viewport still falls back to opening it.
    const surface = winRoot.querySelector(".tile-window-surface");
    surface.getBoundingClientRect = () => ({
        bottom: 760,
        height: 690,
        left: 268,
        right: 1190,
        top: 70,
        width: 922,
    });
    emitExternalDrop({
        clientX: 600,
        clientY: 300,
        paths: ["/tmp/demo-vault/projects/Core architecture.nom"],
        type: "drop",
    });
    await flushMicrotasks(16);
    const activeTitle = winRoot.querySelector(".tile-window-title")?.textContent ?? "";
    assert.equal(
        activeTitle.includes("Core architecture"),
        true,
        `OS drop on central viewport must still open vault file, got title: ${activeTitle}`
    );
});
