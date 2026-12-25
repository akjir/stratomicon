// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

import {
    MAX_OPEN_TABS,
    activateTab,
    allocateUntitledEntityPath,
    buildVaultFileTree,
    canNavigateBack,
    canNavigateForward,
    closeOtherTabs,
    closeTab,
    collectAncestorFolders,
    collectFolderPaths,
    countTotalOpenTabs,
    createTabWorkspace,
    ensureWindowPane,
    getActiveTab,
    getPaneTabs,
    moveTabBetweenPanes,
    navigateTabHistory,
    openEntityInWorkspace,
    openNewEmptyTab,
    parentFolderPath,
    removeEntityFromWorkspace,
    removeVaultFileFromWorkspace,
    removeWindowPane,
    setActiveTabEditMode,
    setActiveTabRawMode,
    setFocusedPane,
} from "../../plugins/core/app-base/ui/workspace_model.js";
import { renderVaultFileTree } from "../../plugins/core/app-base/ui/file_tree_view.js";
import {
    normalizeVaultRelativePath,
    uncollapseAncestorFolders,
    validateVaultFileNameStem,
    validateVaultFolderName,
} from "../../plugins/core/app-base/ui/workspace_helpers.js";
import {
    CORE_DESIGN_ENTITY_ID,
    TASK_TEMPLATE_ENTITY_ID,
    WELCOME_ENTITY_ID,
} from "./helpers/app_base_harness.mjs";
import { createMockDocumentFromIndexHtml } from "./helpers/mock_dom.mjs";

test("tab workspace opens, switches, closes tabs, preserves per-tab edit and raw modes, and enforces MAX_OPEN_TABS", () => {
    const workspace = createTabWorkspace();
    ensureWindowPane(workspace, "win-1");
    const initialTab = getActiveTab(workspace);
    assert.ok(initialTab !== null);
    assert.equal(initialTab.entityId, null);
    assert.equal(initialTab.editMode, false);
    assert.equal(initialTab.rawMode, false);
    assert.equal(workspace.focusedPaneId, "win-1");
    assert.equal(getPaneTabs(workspace, "win-1").length, 1);

    // Opening first entity populates the initial empty tab without creating a duplicate tab
    const firstOpen = openEntityInWorkspace(workspace, WELCOME_ENTITY_ID);
    assert.equal(firstOpen.opened, true);
    assert.equal(getPaneTabs(workspace, "win-1").length, 1);
    assert.equal(getActiveTab(workspace).entityId, WELCOME_ENTITY_ID);

    // Per-tab editMode and rawMode stick independently to tab 1 and ignore non-boolean values
    setActiveTabEditMode(workspace, /** @type {any} */ ("edit"));
    assert.equal(getActiveTab(workspace).editMode, false);
    setActiveTabEditMode(workspace, true);
    assert.equal(getActiveTab(workspace).editMode, true);
    setActiveTabRawMode(workspace, /** @type {any} */ ("raw"));
    assert.equal(getActiveTab(workspace).rawMode, false);
    setActiveTabRawMode(workspace, true);
    assert.equal(getActiveTab(workspace).rawMode, true);

    // Opening a second entity in a new tab creates tab 2 in read-only Display mode
    const secondOpen = openEntityInWorkspace(workspace, CORE_DESIGN_ENTITY_ID, {
        blockId: "dEs1",
        inNewTab: true,
    });
    assert.equal(secondOpen.opened, true);
    assert.equal(getPaneTabs(workspace, "win-1").length, 2);
    assert.equal(getActiveTab(workspace).entityId, CORE_DESIGN_ENTITY_ID);
    assert.equal(getActiveTab(workspace).highlightedBlockId, "dEs1");
    assert.equal(getActiveTab(workspace).editMode, false);
    assert.equal(getActiveTab(workspace).rawMode, false);

    // Switching back to tab 1 restores both editMode and rawMode
    assert.equal(activateTab(workspace, initialTab.id), true);
    assert.equal(getActiveTab(workspace).editMode, true);
    assert.equal(getActiveTab(workspace).rawMode, true);
    assert.equal(activateTab(workspace, "missing-tab"), false);

    // Exact MAX_OPEN_TABS boundary: N-1, N succeed; N+1 returns null / opened: false
    while (countTotalOpenTabs(workspace) < MAX_OPEN_TABS - 1) {
        assert.ok(openNewEmptyTab(workspace) !== null);
    }
    assert.equal(countTotalOpenTabs(workspace), MAX_OPEN_TABS - 1);
    assert.ok(openNewEmptyTab(workspace) !== null, "tab N must succeed");
    assert.equal(countTotalOpenTabs(workspace), MAX_OPEN_TABS);
    assert.equal(openNewEmptyTab(workspace), null, "tab N+1 must be rejected");
    assert.deepEqual(
        openEntityInWorkspace(workspace, "9oVeRfLoW1", { inNewTab: true }),
        { opened: false, paneId: "win-1", tab: null }
    );

    // Closing tabs collapses down to a fresh empty tab when the final tab closes
    while (getPaneTabs(workspace, "win-1").length > 1) {
        const tabs = getPaneTabs(workspace, "win-1");
        closeTab(workspace, tabs[tabs.length - 1].id);
    }
    assert.equal(getPaneTabs(workspace, "win-1").length, 1);
    const afterFinalClose = closeTab(workspace, getPaneTabs(workspace, "win-1")[0].id);
    assert.equal(afterFinalClose.closedActive, true);
    assert.equal(getPaneTabs(workspace, "win-1").length, 1);
    assert.equal(getActiveTab(workspace).entityId, null);
});

test("multi-window workspace tracks independent dynamic windows, moves/reorders tabs, and removes closed windows cleanly", () => {
    const workspace = createTabWorkspace();
    ensureWindowPane(workspace, "win-1");
    ensureWindowPane(workspace, "win-2");
    setFocusedPane(workspace, "win-1");

    openEntityInWorkspace(workspace, "1eNtItYa01", { paneId: "win-1" });
    const firstTabId = getActiveTab(workspace, "win-1").id;
    openEntityInWorkspace(workspace, "2eNtItYb02", { paneId: "win-2" });
    assert.equal(getActiveTab(workspace, "win-2").entityId, "2eNtItYb02");

    const tabC = openEntityInWorkspace(workspace, "3eNtItYc03", {
        inNewTab: true,
        paneId: "win-1",
    }).tab;
    assert.equal(getPaneTabs(workspace, "win-1").length, 2);

    // Reorder within win-1: move tabC (index 1) to index 0.
    const reordered = moveTabBetweenPanes(workspace, tabC.id, "win-1", 0);
    assert.equal(reordered.moved, true);
    assert.deepEqual(
        getPaneTabs(workspace, "win-1").map((tab) => tab.entityId),
        ["3eNtItYc03", "1eNtItYa01"]
    );

    // Move tabC from win-1 to win-2 at index 0 -> both windows stay populated, win-2 gains focus.
    const movedToWin2 = moveTabBetweenPanes(workspace, tabC.id, "win-2", 0);
    assert.equal(movedToWin2.moved, true);
    assert.equal(workspace.focusedPaneId, "win-2");
    assert.deepEqual(
        getPaneTabs(workspace, "win-1").map((tab) => tab.entityId),
        ["1eNtItYa01"]
    );
    assert.deepEqual(
        getPaneTabs(workspace, "win-2").map((tab) => tab.entityId),
        ["3eNtItYc03", "2eNtItYb02"]
    );
    assert.equal(getActiveTab(workspace, "win-2").id, tabC.id);

    // Removing win-1 cleans up its tabs and shifts focus to win-2.
    removeWindowPane(workspace, "win-1");
    assert.equal(workspace.panes["win-1"], undefined);
    assert.equal(workspace.focusedPaneId, "win-2");
    assert.equal(firstTabId.length > 0, true);
});

test("tab history supports back/forward navigation, branch truncation, and clean deletion cleanup across windows", () => {
    const workspace = createTabWorkspace();
    ensureWindowPane(workspace, "win-1");
    assert.equal(canNavigateBack(getActiveTab(workspace)), false);
    assert.equal(canNavigateForward(getActiveTab(workspace)), false);

    openEntityInWorkspace(workspace, WELCOME_ENTITY_ID);
    openEntityInWorkspace(workspace, CORE_DESIGN_ENTITY_ID);
    openEntityInWorkspace(workspace, TASK_TEMPLATE_ENTITY_ID);

    const active = getActiveTab(workspace);
    assert.equal(canNavigateBack(active), true);
    assert.equal(canNavigateForward(active), false);

    assert.equal(navigateTabHistory(workspace, -1), CORE_DESIGN_ENTITY_ID);
    assert.equal(canNavigateBack(active), true);
    assert.equal(canNavigateForward(active), true);

    assert.equal(navigateTabHistory(workspace, -1), WELCOME_ENTITY_ID);
    assert.equal(canNavigateBack(active), false);
    assert.equal(navigateTabHistory(workspace, -1), null);

    assert.equal(navigateTabHistory(workspace, 1), CORE_DESIGN_ENTITY_ID);

    // Navigating to a new entity from middle of history truncates forward stack
    openEntityInWorkspace(workspace, "8bRaNcHeNt");
    assert.equal(canNavigateForward(active), false);
    assert.deepEqual(active.history, [WELCOME_ENTITY_ID, CORE_DESIGN_ENTITY_ID, "8bRaNcHeNt"]);

    // Open another tab showing CORE_DESIGN_ENTITY_ID in win-2, then delete it
    ensureWindowPane(workspace, "win-2");
    openEntityInWorkspace(workspace, CORE_DESIGN_ENTITY_ID, { paneId: "win-2" });
    assert.equal(getPaneTabs(workspace, "win-2").length, 1);

    const removed = removeEntityFromWorkspace(workspace, CORE_DESIGN_ENTITY_ID);
    assert.equal(removed.touchedPanes.includes("win-2"), true);
    assert.equal(getPaneTabs(workspace, "win-1").length, 1);
    assert.equal(getActiveTab(workspace, "win-1").entityId, "8bRaNcHeNt");
    assert.deepEqual(getActiveTab(workspace, "win-1").history, [WELCOME_ENTITY_ID, "8bRaNcHeNt"]);
    assert.equal(getActiveTab(workspace, "win-2").entityId, null);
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

test("allocateUntitledEntityPath, parentFolderPath, and closeOtherTabs handle sidepanel and per-pane tab actions", () => {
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

    const workspace = createTabWorkspace();
    ensureWindowPane(workspace, "win-1");
    ensureWindowPane(workspace, "win-2");
    setFocusedPane(workspace, "win-1");
    openEntityInWorkspace(workspace, "1eNtItYa01", { paneId: "win-1" });
    openEntityInWorkspace(workspace, "2eNtItYb02", { inNewTab: true, paneId: "win-1" });
    openEntityInWorkspace(workspace, "3eNtItYc03", { inNewTab: true, paneId: "win-1" });
    openEntityInWorkspace(workspace, "4eNtItYd04", { paneId: "win-2" });

    const keepId = getPaneTabs(workspace, "win-1")[1].id;
    assert.equal(closeOtherTabs(workspace, keepId, "win-1"), true);
    assert.equal(getPaneTabs(workspace, "win-1").length, 1);
    assert.equal(getActiveTab(workspace, "win-1").id, keepId);
    assert.equal(getActiveTab(workspace, "win-1").entityId, "2eNtItYb02");
    assert.equal(
        getPaneTabs(workspace, "win-2").length,
        1,
        "closeOtherTabs on win-1 must preserve win-2 tabs"
    );
    assert.equal(closeOtherTabs(workspace, "missing-tab"), false);
});

test("removeVaultFileFromWorkspace closes matching vault file tabs across windows and shared path helpers normalize cleanly", () => {
    const workspace = createTabWorkspace();
    ensureWindowPane(workspace, "win-1");
    ensureWindowPane(workspace, "win-2");
    setFocusedPane(workspace, "win-1");
    openEntityInWorkspace(workspace, WELCOME_ENTITY_ID, { paneId: "win-1" });
    const leftTabsBefore = getPaneTabs(workspace, "win-1");
    assert.equal(leftTabsBefore.length, 1);

    // Open a vault file in tab 2 on win-1 and in win-2.
    const openedWin1 = openNewEmptyTab(workspace, "win-1");
    assert.ok(openedWin1);
    openedWin1.vaultFilePath = "scratch/notes.txt";
    const openedWin2 = getActiveTab(workspace, "win-2");
    assert.ok(openedWin2);
    openedWin2.vaultFilePath = "scratch/notes.txt";

    const removed = removeVaultFileFromWorkspace(workspace, "/scratch\\notes.txt/");
    assert.equal(removed.removedAny, true);
    assert.equal(getPaneTabs(workspace, "win-1").length, 1);
    assert.equal(getActiveTab(workspace, "win-1").entityId, WELCOME_ENTITY_ID);
    assert.equal(getActiveTab(workspace, "win-2").vaultFilePath, null);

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
