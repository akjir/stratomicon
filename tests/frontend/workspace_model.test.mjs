// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

import { handleExternalFileDropInPane } from "../../plugins/core/app-docs/ui/app_docs_registrations.js";
import { renderVaultFileTree } from "../../plugins/core/app-docs/ui/file_tree_view.js";
import {
    isWindowsReservedDeviceName,
    normalizeVaultRelativePath,
    uncollapseAncestorFolders,
    validateVaultFileNameStem,
    validateVaultFolderName,
} from "../../plugins/core/app-docs/ui/workspace_helpers.js";
import {
    allocateUntitledEntityPath,
    buildVaultFileTree,
    canNavigateBack,
    canNavigateForward,
    collectAncestorFolders,
    collectFolderPaths,
    createWorkspaceState,
    ensureWindowPane,
    getActiveWindowView,
    navigateWindowHistory,
    openEntityInWorkspace,
    openVaultFileInWorkspace,
    parentFolderPath,
    removeEntityFromWorkspace,
    removeVaultFileFromWorkspace,
    removeWindowPane,
    setActiveViewEditMode,
    setActiveViewRawMode,
    setFocusedPane,
} from "../../plugins/core/app-docs/ui/workspace_model.js";
import {
    CORE_DESIGN_ENTITY_ID,
    TASK_TEMPLATE_ENTITY_ID,
    WELCOME_ENTITY_ID,
} from "./helpers/app_base_harness.mjs";
import { createMockDocumentFromIndexHtml } from "./helpers/mock_dom.mjs";

test("workspace model tracks one active document view per window, preserves per-window edit and raw modes, and removes closed windows cleanly", () => {
    const workspace = createWorkspaceState();
    ensureWindowPane(workspace, "win-1");
    const initialView = getActiveWindowView(workspace);
    assert.ok(initialView !== null);
    assert.equal(initialView.entityId, null);
    assert.equal(initialView.editMode, false);
    assert.equal(initialView.rawMode, false);
    assert.equal(workspace.focusedPaneId, "win-1");

    // Opening first entity populates win-1 cleanly.
    const firstOpen = openEntityInWorkspace(workspace, WELCOME_ENTITY_ID);
    assert.equal(firstOpen.opened, true);
    assert.equal(firstOpen.paneId, "win-1");
    assert.equal(getActiveWindowView(workspace).entityId, WELCOME_ENTITY_ID);

    // Per-window editMode and rawMode stick to win-1 and ignore non-boolean values.
    setActiveViewEditMode(workspace, /** @type {any} */ ("edit"));
    assert.equal(getActiveWindowView(workspace).editMode, false);
    setActiveViewEditMode(workspace, true);
    assert.equal(getActiveWindowView(workspace).editMode, true);
    setActiveViewRawMode(workspace, /** @type {any} */ ("raw"));
    assert.equal(getActiveWindowView(workspace).rawMode, false);
    setActiveViewRawMode(workspace, true);
    assert.equal(getActiveWindowView(workspace).rawMode, true);

    // A second tiled window tracks its own independent entity, block highlight, and default Display mode.
    ensureWindowPane(workspace, "win-2");
    const secondOpen = openEntityInWorkspace(workspace, CORE_DESIGN_ENTITY_ID, {
        blockId: "dEs1",
        paneId: "win-2",
    });
    assert.equal(secondOpen.opened, true);
    assert.equal(getActiveWindowView(workspace, "win-2").entityId, CORE_DESIGN_ENTITY_ID);
    assert.equal(getActiveWindowView(workspace, "win-2").highlightedBlockId, "dEs1");
    assert.equal(getActiveWindowView(workspace, "win-2").editMode, false);
    assert.equal(getActiveWindowView(workspace, "win-2").rawMode, false);

    // Win-1 preserves its independent Edit + Raw mode.
    setFocusedPane(workspace, "win-1");
    assert.equal(getActiveWindowView(workspace).entityId, WELCOME_ENTITY_ID);
    assert.equal(getActiveWindowView(workspace).editMode, true);
    assert.equal(getActiveWindowView(workspace).rawMode, true);
    assert.equal(setFocusedPane(workspace, "missing-window"), false);

    // Removing win-1 cleans up its slot and shifts focus to win-2.
    removeWindowPane(workspace, "win-1");
    assert.equal(workspace.panes["win-1"], undefined);
    assert.equal(workspace.focusedPaneId, "win-2");
    assert.equal(getActiveWindowView(workspace).entityId, CORE_DESIGN_ENTITY_ID);
});

test("window history supports back/forward navigation, branch truncation, and clean deletion cleanup across windows", () => {
    const workspace = createWorkspaceState();
    ensureWindowPane(workspace, "win-1");
    assert.equal(canNavigateBack(getActiveWindowView(workspace)), false);
    assert.equal(canNavigateForward(getActiveWindowView(workspace)), false);

    openEntityInWorkspace(workspace, WELCOME_ENTITY_ID);
    openEntityInWorkspace(workspace, CORE_DESIGN_ENTITY_ID);
    openEntityInWorkspace(workspace, TASK_TEMPLATE_ENTITY_ID);

    const active = getActiveWindowView(workspace);
    assert.equal(canNavigateBack(active), true);
    assert.equal(canNavigateForward(active), false);

    assert.equal(navigateWindowHistory(workspace, -1), CORE_DESIGN_ENTITY_ID);
    assert.equal(canNavigateBack(active), true);
    assert.equal(canNavigateForward(active), true);

    assert.equal(navigateWindowHistory(workspace, -1), WELCOME_ENTITY_ID);
    assert.equal(canNavigateBack(active), false);
    assert.equal(navigateWindowHistory(workspace, -1), null);

    assert.equal(navigateWindowHistory(workspace, 1), CORE_DESIGN_ENTITY_ID);

    // Navigating to a new entity from middle of history truncates forward stack.
    openEntityInWorkspace(workspace, "8bRaNcHeNt");
    assert.equal(canNavigateForward(active), false);
    assert.deepEqual(active.history, [WELCOME_ENTITY_ID, CORE_DESIGN_ENTITY_ID, "8bRaNcHeNt"]);

    // Open CORE_DESIGN_ENTITY_ID in win-2, then delete it.
    ensureWindowPane(workspace, "win-2");
    openEntityInWorkspace(workspace, CORE_DESIGN_ENTITY_ID, { paneId: "win-2" });

    const removed = removeEntityFromWorkspace(workspace, CORE_DESIGN_ENTITY_ID);
    assert.deepEqual(removed.activeChangedPanes, ["win-2"]);
    assert.equal(removed.touchedPanes.includes("win-2"), true);
    assert.equal(getActiveWindowView(workspace, "win-1").entityId, "8bRaNcHeNt");
    assert.deepEqual(getActiveWindowView(workspace, "win-1").history, [
        WELCOME_ENTITY_ID,
        "8bRaNcHeNt",
    ]);
    assert.equal(getActiveWindowView(workspace, "win-2").entityId, null);
    assert.deepEqual(getActiveWindowView(workspace, "win-2").history, []);
});

test("buildVaultFileTree groups nested folders alphabetically before files and extracts ancestor paths", () => {
    const entities = [
        {
            blockCount: 1,
            directive: "document",
            fields: [],
            id: "1dOcZeRo01",
            relativePath: "Welcome.nom",
            titlePlain: "Welcome",
            updatedAt: "2026-12-06T00:00:00Z",
        },
        {
            blockCount: 1,
            directive: "document",
            fields: [],
            id: "2dOcAlPh02",
            relativePath: "tasks/Move demo.nom",
            titlePlain: "Move demo",
            updatedAt: "2026-12-06T00:00:00Z",
        },
        {
            blockCount: 1,
            directive: "document",
            fields: [],
            id: "3dOcBeTa03",
            relativePath: "archive/2026/Sprint 1.nom",
            titlePlain: "Sprint 1",
            updatedAt: "2026-12-06T00:00:00Z",
        },
        {
            blockCount: 1,
            directive: "template",
            fields: [],
            id: TASK_TEMPLATE_ENTITY_ID,
            relativePath: "templates/Structured task.nom",
            titlePlain: "Structured task",
            updatedAt: "2026-12-06T00:00:00Z",
        },
        {
            blockCount: 1,
            directive: "document",
            fields: [],
            id: CORE_DESIGN_ENTITY_ID,
            relativePath: "projects/Core architecture.nom",
            titlePlain: "Core architecture",
            updatedAt: "2026-12-06T00:00:00Z",
        },
    ];

    const tree = buildVaultFileTree(entities);
    assert.deepEqual(
        tree.folders.map((folder) => folder.name),
        ["archive", "projects", "tasks", "templates"]
    );
    assert.deepEqual(
        tree.files.map((file) => ("id" in file ? file.id : file.relativePath)),
        ["1dOcZeRo01"]
    );
    assert.deepEqual(
        tree.folders[0].folders.map((folder) => folder.path),
        ["archive/2026"]
    );
    assert.deepEqual(
        tree.folders[0].folders[0].files.map((file) => ("id" in file ? file.id : file.relativePath)),
        ["3dOcBeTa03"]
    );

    assert.deepEqual(collectFolderPaths(tree), [
        "archive",
        "archive/2026",
        "projects",
        "tasks",
        "templates",
    ]);
    assert.deepEqual(collectAncestorFolders("archive/2026/Sprint 1.nom"), [
        "archive",
        "archive/2026",
    ]);
    assert.deepEqual(collectAncestorFolders("Welcome.nom"), []);
    assert.deepEqual(buildVaultFileTree([]), { files: [], folders: [] });

    // Empty disk folders appear in the tree alongside entity folders
    const treeWithEmptyFolders = buildVaultFileTree(entities, ["inbox", "inbox/daily", "projects"]);
    assert.deepEqual(
        treeWithEmptyFolders.folders.map((folder) => folder.name),
        ["archive", "inbox", "projects", "tasks", "templates"]
    );
    const inboxFolder = treeWithEmptyFolders.folders[1];
    assert.deepEqual(inboxFolder.files, []);
    assert.deepEqual(
        inboxFolder.folders.map((folder) => folder.path),
        ["inbox/daily"]
    );
});

test("allocateUntitledEntityPath and parentFolderPath handle folder-scoped file creation", () => {
    const existing = [
        { relativePath: "Untitled.nom" },
        { relativePath: "projects/untitled.nom" },
        { relativePath: "projects/Untitled 1.nom" },
    ];
    assert.equal(allocateUntitledEntityPath([], ""), "Untitled.nom");
    assert.equal(allocateUntitledEntityPath(existing, ""), "Untitled 1.nom");
    assert.equal(allocateUntitledEntityPath(existing, "projects"), "projects/Untitled 2.nom");
    assert.equal(allocateUntitledEntityPath(existing, "inbox/"), "inbox/Untitled.nom");

    assert.equal(parentFolderPath("projects/core.nom"), "projects");
    assert.equal(parentFolderPath("archive/2026/item.nom"), "archive/2026");
    assert.equal(parentFolderPath("welcome.nom"), "");
});

test("removeVaultFileFromWorkspace clears matching vault file windows and shared path helpers normalize cleanly", () => {
    const workspace = createWorkspaceState();
    ensureWindowPane(workspace, "win-1");
    ensureWindowPane(workspace, "win-2");
    setFocusedPane(workspace, "win-1");
    openEntityInWorkspace(workspace, WELCOME_ENTITY_ID, { paneId: "win-1" });
    openVaultFileInWorkspace(workspace, "scratch/notes.txt", { paneId: "win-2" });

    const removed = removeVaultFileFromWorkspace(workspace, "/scratch\\notes.txt/");
    assert.equal(removed.removedAny, true);
    assert.deepEqual(removed.touchedPanes, ["win-2"]);
    assert.equal(getActiveWindowView(workspace, "win-1").entityId, WELCOME_ENTITY_ID);
    assert.equal(getActiveWindowView(workspace, "win-2").vaultFilePath, null);

    // Shared path normalization, ancestor uncollapsing, and stem/folder validation helpers.
    assert.equal(normalizeVaultRelativePath(" /projects\\\\sub/doc.nom/ "), "projects/sub/doc.nom");
    assert.equal(normalizeVaultRelativePath(null), "");
    const collapsed = new Set(["projects", "projects/sub", "other"]);
    uncollapseAncestorFolders(collapsed, "projects/sub/doc.nom");
    assert.deepEqual([...collapsed], ["other"]);
    assert.equal(validateVaultFileNameStem("CON").valid, false);
    assert.equal(validateVaultFileNameStem("CON").message, "File name uses a reserved system name.");
    assert.equal(validateVaultFolderName("a/b").valid, false);
    assert.equal(
        validateVaultFolderName("a/b").message,
        "Folder name contains invalid folder characters."
    );
});

test("renderVaultFileTree keeps O(1) active-row fast path for collapsed folders while revealing targets hidden in truncated expanded folders", () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const container = documentObject.createElement("div");

    const entities = [
        {
            blockCount: 1,
            directive: "document",
            fields: [],
            id: "1rOoT00001",
            relativePath: "Root.nom",
            titlePlain: "Root",
        },
        {
            blockCount: 1,
            directive: "document",
            fields: [],
            id: "2cOlL00001",
            relativePath: "collapsed/HiddenInCollapsed.nom",
            titlePlain: "HiddenInCollapsed",
        },
        ...Array.from({ length: 12 }, (_, index) => {
            const suffix = String(index + 1).padStart(2, "0");
            return {
                blockCount: 1,
                directive: "document",
                fields: [],
                id: `3bIgEnT0${suffix}`,
                relativePath: `big/Note ${suffix}.nom`,
                titlePlain: `Note ${suffix}`,
            };
        }),
    ];
    const vaultFiles = [
        {
            entityDirective: null,
            entityId: null,
            fileName: "Zebra.txt",
            isNom: false,
            relativePath: "big/Zebra.txt",
            sizeBytes: 12,
        },
        {
            entityDirective: null,
            entityId: null,
            fileName: "CollapsedNote.txt",
            isNom: false,
            relativePath: "collapsed/CollapsedNote.txt",
            sizeBytes: 10,
        },
    ];

    const originalLocaleCompare = String.prototype.localeCompare;
    let localeCompareCalls = 0;
    String.prototype.localeCompare = function (...args) {
        localeCompareCalls += 1;
        return originalLocaleCompare.apply(this, args);
    };
    let tree;
    try {
        tree = buildVaultFileTree(entities, ["big", "collapsed"], vaultFiles);
    } finally {
        String.prototype.localeCompare = originalLocaleCompare;
    }
    assert.equal(
        localeCompareCalls,
        0,
        "buildVaultFileTree must sort using hoisted Intl.Collator instead of per-comparison localeCompare"
    );

    const collapsedFolders = new Set(["collapsed"]);
    const callbacks = {
        onSelectEntity() {},
        onSelectVaultFile() {},
        onToggleFolder() {},
    };

    renderVaultFileTree(
        container,
        tree,
        {
            activeEntityId: "1rOoT00001",
            collapsedFolders,
            maxVisibleFilesPerFolder: 5,
        },
        callbacks
    );

    const initialRootButton = container.querySelector('[data-entity-id="1rOoT00001"]');
    const initialFirstBigButton = container.querySelector('[data-entity-id="3bIgEnT001"]');
    assert.ok(initialRootButton);
    assert.ok(initialFirstBigButton);
    assert.equal(
        container.querySelector('[data-entity-id="3bIgEnT009"]'),
        null,
        "item beyond page size inside expanded truncated folder must start hidden"
    );

    // Selecting an entity inside a COLLAPSED folder must NOT trigger a full tree rebuild.
    renderVaultFileTree(
        container,
        tree,
        {
            activeEntityId: "2cOlL00001",
            collapsedFolders,
            maxVisibleFilesPerFolder: 5,
        },
        callbacks
    );
    assert.equal(
        container.querySelector('[data-entity-id="1rOoT00001"]'),
        initialRootButton,
        "active entity inside a collapsed folder must preserve O(1) fast path without rebuilding tree DOM"
    );
    assert.equal(
        container.querySelector('[data-entity-id="3bIgEnT001"]'),
        initialFirstBigButton,
        "truncated sibling folder rows must remain untouched on collapsed-folder selection"
    );

    // Selecting a non-.nom file inside a COLLAPSED folder must also preserve O(1) fast path.
    renderVaultFileTree(
        container,
        tree,
        {
            activeEntityId: null,
            activeVaultFilePath: "collapsed/CollapsedNote.txt",
            collapsedFolders,
            maxVisibleFilesPerFolder: 5,
        },
        callbacks
    );
    assert.equal(
        container.querySelector('[data-entity-id="1rOoT00001"]'),
        initialRootButton,
        "active vault file inside a collapsed folder must preserve O(1) fast path"
    );

    // Selecting an entity hidden past the visible slice INSIDE expanded truncated folder `big` MUST reveal it.
    renderVaultFileTree(
        container,
        tree,
        {
            activeEntityId: "3bIgEnT009",
            collapsedFolders,
            maxVisibleFilesPerFolder: 5,
        },
        callbacks
    );
    const revealedEntityButton = container.querySelector('[data-entity-id="3bIgEnT009"]');
    assert.ok(revealedEntityButton, "hidden target inside expanded truncated folder must be revealed");
    assert.equal(revealedEntityButton.classList.contains("tree-file-item-active"), true);

    // Selecting a hidden non-.nom file past the expanded slice inside `big` MUST also reveal it.
    renderVaultFileTree(
        container,
        tree,
        {
            activeEntityId: null,
            activeVaultFilePath: "big/Zebra.txt",
            collapsedFolders,
            maxVisibleFilesPerFolder: 5,
        },
        callbacks
    );
    const revealedFileButton = container.querySelector('[data-vault-file-path="big/Zebra.txt"]');
    assert.ok(revealedFileButton, "hidden vault file inside expanded truncated folder must be revealed");
    assert.equal(revealedFileButton.classList.contains("tree-file-item-active"), true);
});

test("isWindowsReservedDeviceName and vault segment validators reject trailing-space DOS device stems", () => {
    for (const reservedSegment of ["CON .nom", "NUL .txt", "COM1 .md", "lpt9   .pdf", "prn "]) {
        assert.equal(
            isWindowsReservedDeviceName(reservedSegment),
            true,
            `${JSON.stringify(reservedSegment)} must be detected as a Windows reserved device name`
        );
        const fileResult = validateVaultFileNameStem(reservedSegment);
        assert.equal(
            fileResult.valid,
            false,
            `${JSON.stringify(reservedSegment)} must be rejected by validateVaultFileNameStem`
        );
        assert.equal(fileResult.message, "File name uses a reserved system name.");

        const folderResult = validateVaultFolderName(reservedSegment);
        assert.equal(
            folderResult.valid,
            false,
            `${JSON.stringify(reservedSegment)} must be rejected by validateVaultFolderName`
        );
        assert.equal(folderResult.message, "Folder name uses a reserved system name.");
    }

    assert.equal(isWindowsReservedDeviceName("CONTEST.nom"), false);
    assert.equal(isWindowsReservedDeviceName("CON 1.nom"), false);
    assert.equal(isWindowsReservedDeviceName("Notes .nom"), false);
});

test("handleExternalFileDropInPane strips Windows verbatim prefixes and resolves canonical vault casing on Windows roots", () => {
    const createDropContext = (vaultPath, vaultFilePaths, entityPaths = []) => {
        const opened = [];
        const notices = [];
        const runtime = {
            shell: {
                getVaultSnapshot: () => ({ vaultPath }),
            },
            state: {
                entityPathLookup: new Map(
                    entityPaths.map((relativePath) => [relativePath, { id: "eNt1234567", relativePath }])
                ),
                vaultFiles: vaultFilePaths.map((relativePath) => ({ relativePath })),
            },
        };
        const controllers = {
            navigation: {
                async openVaultFileByPath(relativePath, options) {
                    opened.push({ options, relativePath });
                },
            },
            save: {
                setNotice(message, tone) {
                    notices.push({ message, tone });
                },
            },
        };
        const pane = { paneId: "win-docs-drop" };
        return { controllers, notices, opened, pane, runtime };
    };

    // 1. Verbatim \\?\C:\... drop against C:\... root opens exact vault file.
    {
        const context = createDropContext(
            "C:\\Users\\Alice\\Vault",
            ["Notes/Welcome.nom"],
            ["Notes/Welcome.nom"]
        );
        handleExternalFileDropInPane(context.runtime, context.controllers, context.pane, {
            paths: ["\\\\?\\C:\\Users\\Alice\\Vault\\Notes\\Welcome.nom"],
        });
        assert.deepEqual(context.opened, [
            {
                options: { inNewWindow: false, paneId: "win-docs-drop" },
                relativePath: "Notes/Welcome.nom",
            },
        ]);
        assert.equal(context.notices.length, 0);
    }

    // 2. Case-differing Windows drop under verbatim vaultPath resolves canonical vault casing.
    {
        const context = createDropContext(
            "\\\\?\\C:\\Users\\Alice\\Vault\\",
            ["Notes/Welcome.nom", "Docs/Spec.txt"],
            ["Notes/Welcome.nom"]
        );
        handleExternalFileDropInPane(context.runtime, context.controllers, context.pane, {
            paths: [
                "c:\\users\\alice\\vault\\notes\\welcome.nom",
                "//?/C:/Users/Alice/Vault/DOCS/SPEC.TXT",
            ],
        });
        assert.deepEqual(context.opened, [
            {
                options: { inNewWindow: false, paneId: "win-docs-drop" },
                relativePath: "Notes/Welcome.nom",
            },
            {
                options: { inNewWindow: true, paneId: "win-docs-drop" },
                relativePath: "Docs/Spec.txt",
            },
        ]);
    }

    // 3. Verbatim UNC paths (\\?\UNC\... and //?/UNC/...) resolve canonical vault paths.
    {
        const context = createDropContext(
            "\\\\?\\UNC\\fileserver\\share\\Vault\\",
            ["Docs/Spec.nom"],
            ["Docs/Spec.nom"]
        );
        handleExternalFileDropInPane(context.runtime, context.controllers, context.pane, {
            paths: ["\\\\fileserver\\SHARE\\vault\\DOCS\\spec.nom"],
        });
        assert.deepEqual(context.opened, [
            {
                options: { inNewWindow: false, paneId: "win-docs-drop" },
                relativePath: "Docs/Spec.nom",
            },
        ]);
    }
    {
        const context = createDropContext(
            "\\\\fileserver\\share\\Vault",
            ["Docs/Spec.nom"],
            ["Docs/Spec.nom"]
        );
        handleExternalFileDropInPane(context.runtime, context.controllers, context.pane, {
            paths: ["//?/UNC/fileserver/share/Vault/docs/spec.nom"],
        });
        assert.deepEqual(context.opened, [
            {
                options: { inNewWindow: false, paneId: "win-docs-drop" },
                relativePath: "Docs/Spec.nom",
            },
        ]);
    }

    // 4. Case-differing relative drop under Windows vault root resolves canonical casing; exact match wins first.
    {
        const context = createDropContext(
            "C:\\Users\\Alice\\Vault",
            ["Notes/Welcome.nom", "notes/welcome.nom"],
            ["Notes/Welcome.nom"]
        );
        handleExternalFileDropInPane(context.runtime, context.controllers, context.pane, {
            paths: ["notes\\welcome.nom", "NOTES\\WELCOME.NOM"],
        });
        assert.deepEqual(context.opened, [
            {
                options: { inNewWindow: false, paneId: "win-docs-drop" },
                relativePath: "notes/welcome.nom",
            },
            {
                options: { inNewWindow: true, paneId: "win-docs-drop" },
                relativePath: "Notes/Welcome.nom",
            },
        ]);
    }

    // 5. Sibling directory outside vault root is rejected with an info notice.
    {
        const context = createDropContext("C:\\Users\\Alice\\Vault", ["Notes/Welcome.nom"]);
        handleExternalFileDropInPane(context.runtime, context.controllers, context.pane, {
            paths: ["\\\\?\\C:\\Users\\Alice\\VaultOther\\Notes\\Welcome.nom"],
        });
        assert.equal(context.opened.length, 0);
        assert.equal(context.notices.length, 1);
        assert.equal(context.notices[0].tone, "info");
    }

    // 6. POSIX vault root keeps strict case sensitivity.
    {
        const context = createDropContext("/home/alice/Vault", ["Notes/Welcome.nom"]);
        handleExternalFileDropInPane(context.runtime, context.controllers, context.pane, {
            paths: ["/home/alice/vault/Notes/Welcome.nom", "notes/welcome.nom"],
        });
        assert.equal(context.opened.length, 0, "POSIX drops must not match case-differing vault roots or relative paths");
        assert.equal(context.notices.length, 1);
    }
});
