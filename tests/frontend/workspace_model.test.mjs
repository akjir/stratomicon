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
    closeSplitPane,
    closeTab,
    collectAncestorFolders,
    collectFolderPaths,
    countTotalOpenTabs,
    createTabWorkspace,
    getActiveTab,
    getPaneTabs,
    moveTabBetweenPanes,
    navigateTabHistory,
    openEntityInWorkspace,
    openNewEmptyTab,
    parentFolderPath,
    removeEntityFromWorkspace,
    removeVaultFileFromWorkspace,
    setActiveTabEditMode,
    setActiveTabRawMode,
    setFocusedPane,
    splitPaneWithTab,
} from "../../plugins/core/app-base/ui/workspace_model.js";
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

test("tab workspace opens, switches, closes tabs, preserves per-tab edit and raw modes, and enforces MAX_OPEN_TABS", () => {
    const workspace = createTabWorkspace();
    const initialTab = getActiveTab(workspace);
    assert.ok(initialTab !== null);
    assert.equal(initialTab.entityId, null);
    assert.equal(initialTab.editMode, false);
    assert.equal(initialTab.rawMode, false);
    assert.equal(workspace.split, false);
    assert.equal(workspace.focusedPaneId, "left");
    assert.equal(getPaneTabs(workspace, "left").length, 1);

    // Opening first entity populates the initial empty tab without creating a duplicate tab
    const firstOpen = openEntityInWorkspace(workspace, WELCOME_ENTITY_ID);
    assert.equal(firstOpen.opened, true);
    assert.equal(getPaneTabs(workspace, "left").length, 1);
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
    assert.equal(getPaneTabs(workspace, "left").length, 2);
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
        { opened: false, paneId: "left", splitChanged: false, tab: null }
    );

    // Closing tabs collapses down to a fresh empty tab when the final tab closes
    while (getPaneTabs(workspace, "left").length > 1) {
        const tabs = getPaneTabs(workspace, "left");
        closeTab(workspace, tabs[tabs.length - 1].id);
    }
    assert.equal(getPaneTabs(workspace, "left").length, 1);
    const afterFinalClose = closeTab(workspace, getPaneTabs(workspace, "left")[0].id);
    assert.equal(afterFinalClose.closedActive, true);
    assert.equal(getPaneTabs(workspace, "left").length, 1);
    assert.equal(getActiveTab(workspace).entityId, null);
});

test("dual-pane workspace splits, focuses panes, moves/reorders tabs, and collapses cleanly when a pane empties", () => {
    const workspace = createTabWorkspace();
    openEntityInWorkspace(workspace, "1eNtItYa01");
    const firstTabId = getActiveTab(workspace, "left").id;

    // Cannot move sole tab of unsplit workspace to right pane.
    const blockedSoleMove = moveTabBetweenPanes(workspace, firstTabId, "right", 0);
    assert.equal(blockedSoleMove.moved, false);
    assert.equal(workspace.split, false);

    // Split right duplicates current tab into right pane and focuses right.
    const splitResult = splitPaneWithTab(workspace, "left", firstTabId);
    assert.equal(splitResult.opened, true);
    assert.equal(splitResult.splitChanged, true);
    assert.equal(workspace.split, true);
    assert.equal(workspace.focusedPaneId, "right");
    assert.equal(getActiveTab(workspace, "right").entityId, "1eNtItYa01");
    assert.notEqual(getActiveTab(workspace, "right").id, firstTabId);

    // Open entity B in focused right pane, then focus left and open entity C in a new tab on left.
    openEntityInWorkspace(workspace, "2eNtItYb02");
    assert.equal(getActiveTab(workspace, "right").entityId, "2eNtItYb02");
    assert.equal(setFocusedPane(workspace, "left"), true);
    assert.equal(workspace.focusedPaneId, "left");
    const tabC = openEntityInWorkspace(workspace, "3eNtItYc03", { inNewTab: true }).tab;
    assert.equal(getPaneTabs(workspace, "left").length, 2);

    // Reorder within left pane: move tabC (index 1) to index 0.
    const reordered = moveTabBetweenPanes(workspace, tabC.id, "left", 0);
    assert.equal(reordered.moved, true);
    assert.equal(reordered.collapsed, false);
    assert.deepEqual(
        getPaneTabs(workspace, "left").map((tab) => tab.entityId),
        ["3eNtItYc03", "1eNtItYa01"]
    );

    // Move tabC from left to right at index 0 -> both panes remain populated, right gains focus.
    const movedToRight = moveTabBetweenPanes(workspace, tabC.id, "right", 0);
    assert.equal(movedToRight.moved, true);
    assert.equal(movedToRight.collapsed, false);
    assert.equal(workspace.focusedPaneId, "right");
    assert.deepEqual(
        getPaneTabs(workspace, "left").map((tab) => tab.entityId),
        ["1eNtItYa01"]
    );
    assert.deepEqual(
        getPaneTabs(workspace, "right").map((tab) => tab.entityId),
        ["3eNtItYc03", "2eNtItYb02"]
    );
    assert.equal(getActiveTab(workspace, "right").id, tabC.id);

    // Move the ONLY remaining tab in left (firstTabId) into right -> collapses split and promotes right -> left.
    const movedLastLeft = moveTabBetweenPanes(workspace, firstTabId, "right", 2);
    assert.equal(movedLastLeft.moved, true);
    assert.equal(movedLastLeft.collapsed, true);
    assert.equal(movedLastLeft.promotedRightToLeft, true);
    assert.equal(workspace.split, false);
    assert.equal(workspace.focusedPaneId, "left");
    assert.deepEqual(
        getPaneTabs(workspace, "left").map((tab) => tab.entityId),
        ["3eNtItYc03", "2eNtItYb02", "1eNtItYa01"]
    );
    assert.equal(getActiveTab(workspace, "left").id, firstTabId);

    // Move tab from unsplit workspace with 3 tabs into right -> opens split cleanly.
    const splitMove = moveTabBetweenPanes(workspace, tabC.id, "right", 0);
    assert.equal(splitMove.moved, true);
    assert.equal(splitMove.openedSplit, true);
    assert.equal(workspace.split, true);
    assert.equal(workspace.focusedPaneId, "right");
    assert.deepEqual(
        getPaneTabs(workspace, "left").map((tab) => tab.entityId),
        ["2eNtItYb02", "1eNtItYa01"]
    );
    assert.deepEqual(
        getPaneTabs(workspace, "right").map((tab) => tab.entityId),
        ["3eNtItYc03"]
    );

    // closeSplitPane("left") promotes right into left and collapses split.
    const closedLeft = closeSplitPane(workspace, "left");
    assert.equal(closedLeft.closed, true);
    assert.equal(closedLeft.promotedRightToLeft, true);
    assert.equal(workspace.split, false);
    assert.deepEqual(
        getPaneTabs(workspace, "left").map((tab) => tab.entityId),
        ["3eNtItYc03"]
    );
});

test("tab history supports back/forward navigation, branch truncation, and clean deletion cleanup across panes", () => {
    const workspace = createTabWorkspace();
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

    // Open another tab showing CORE_DESIGN_ENTITY_ID in a split right pane, then delete it
    openEntityInWorkspace(workspace, CORE_DESIGN_ENTITY_ID, { inNewTab: true, paneId: "right" });
    assert.equal(workspace.split, true);
    assert.equal(getPaneTabs(workspace, "right").length, 1);

    const removed = removeEntityFromWorkspace(workspace, CORE_DESIGN_ENTITY_ID);
    assert.equal(removed.collapsedSplit, true);
    assert.equal(workspace.split, false);
    assert.equal(getPaneTabs(workspace, "left").length, 1);
    assert.equal(getActiveTab(workspace, "left").entityId, "8bRaNcHeNt");
    assert.deepEqual(getActiveTab(workspace, "left").history, [WELCOME_ENTITY_ID, "8bRaNcHeNt"]);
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
    openEntityInWorkspace(workspace, "1eNtItYa01");
    openEntityInWorkspace(workspace, "2eNtItYb02", { inNewTab: true });
    openEntityInWorkspace(workspace, "3eNtItYc03", { inNewTab: true });
    openEntityInWorkspace(workspace, "4eNtItYd04", { inNewTab: true, paneId: "right" });

    const keepId = getPaneTabs(workspace, "left")[1].id;
    assert.equal(closeOtherTabs(workspace, keepId, "left"), true);
    assert.equal(getPaneTabs(workspace, "left").length, 1);
    assert.equal(getActiveTab(workspace, "left").id, keepId);
    assert.equal(getActiveTab(workspace, "left").entityId, "2eNtItYb02");
    assert.equal(
        getPaneTabs(workspace, "right").length,
        1,
        "closeOtherTabs on left pane must preserve right split pane tabs"
    );
    assert.equal(closeOtherTabs(workspace, "missing-tab"), false);
});

test("removeVaultFileFromWorkspace closes matching vault file tabs across panes and shared path helpers normalize cleanly", () => {
    const workspace = createTabWorkspace();
    openEntityInWorkspace(workspace, WELCOME_ENTITY_ID);
    const leftTabsBefore = getPaneTabs(workspace, "left");
    assert.equal(leftTabsBefore.length, 1);

    // Open a vault file in tab 2 on left and in a split right pane.
    const openedLeft = openNewEmptyTab(workspace, "left");
    assert.ok(openedLeft);
    openedLeft.vaultFilePath = "scratch/notes.txt";
    const split = splitPaneWithTab(workspace, "left", openedLeft.id);
    assert.equal(split.opened, true);
    assert.equal(workspace.split, true);

    const removed = removeVaultFileFromWorkspace(workspace, "/scratch\\notes.txt/");
    assert.equal(removed.removedAny, true);
    assert.equal(removed.collapsedSplit, true);
    assert.equal(workspace.split, false);
    assert.equal(getPaneTabs(workspace, "left").length, 1);
    assert.equal(getActiveTab(workspace, "left").entityId, WELCOME_ENTITY_ID);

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
