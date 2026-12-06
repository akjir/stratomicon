// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

import {
    MAX_OPEN_TABS,
    activateTab,
    allocateUntitledDocumentPath,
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
    openDocumentInWorkspace,
    openNewEmptyTab,
    parentFolderPath,
    removeDocumentFromWorkspace,
    setActiveTabEditMode,
    setActiveTabRawMode,
    setFocusedPane,
    splitPaneWithTab,
} from "../../plugins/core/app-base/ui/workspace_model.js";

test("tab workspace opens, switches, closes tabs, preserves per-tab edit and raw modes, and enforces MAX_OPEN_TABS", () => {
    const workspace = createTabWorkspace();
    const initialTab = getActiveTab(workspace);
    assert.ok(initialTab !== null);
    assert.equal(initialTab.documentId, null);
    assert.equal(initialTab.editMode, false);
    assert.equal(initialTab.rawMode, false);
    assert.equal(workspace.split, false);
    assert.equal(workspace.focusedPaneId, "left");
    assert.equal(getPaneTabs(workspace, "left").length, 1);

    // Opening first document populates the initial empty tab without creating a duplicate tab
    const firstOpen = openDocumentInWorkspace(workspace, "doc-welcome");
    assert.equal(firstOpen.opened, true);
    assert.equal(getPaneTabs(workspace, "left").length, 1);
    assert.equal(getActiveTab(workspace).documentId, "doc-welcome");

    // Per-tab editMode and rawMode stick independently to tab 1 and ignore non-boolean values
    setActiveTabEditMode(workspace, /** @type {any} */ ("edit"));
    assert.equal(getActiveTab(workspace).editMode, false);
    setActiveTabEditMode(workspace, true);
    assert.equal(getActiveTab(workspace).editMode, true);
    setActiveTabRawMode(workspace, /** @type {any} */ ("raw"));
    assert.equal(getActiveTab(workspace).rawMode, false);
    setActiveTabRawMode(workspace, true);
    assert.equal(getActiveTab(workspace).rawMode, true);

    // Opening a second document in a new tab creates tab 2 in read-only Display mode
    const secondOpen = openDocumentInWorkspace(workspace, "doc-core-design", {
        blockId: "blk-1",
        inNewTab: true,
    });
    assert.equal(secondOpen.opened, true);
    assert.equal(getPaneTabs(workspace, "left").length, 2);
    assert.equal(getActiveTab(workspace).documentId, "doc-core-design");
    assert.equal(getActiveTab(workspace).highlightedBlockId, "blk-1");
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
        openDocumentInWorkspace(workspace, "doc-overflow", { inNewTab: true }),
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
    assert.equal(getActiveTab(workspace).documentId, null);
});

test("dual-pane workspace splits, focuses panes, moves/reorders tabs, and collapses cleanly when a pane empties", () => {
    const workspace = createTabWorkspace();
    openDocumentInWorkspace(workspace, "doc-a");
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
    assert.equal(getActiveTab(workspace, "right").documentId, "doc-a");
    assert.notEqual(getActiveTab(workspace, "right").id, firstTabId);

    // Open doc-b in focused right pane, then focus left and open doc-c in a new tab on left.
    openDocumentInWorkspace(workspace, "doc-b");
    assert.equal(getActiveTab(workspace, "right").documentId, "doc-b");
    assert.equal(setFocusedPane(workspace, "left"), true);
    assert.equal(workspace.focusedPaneId, "left");
    const tabC = openDocumentInWorkspace(workspace, "doc-c", { inNewTab: true }).tab;
    assert.equal(getPaneTabs(workspace, "left").length, 2);

    // Reorder within left pane: move tabC (index 1) to index 0.
    const reordered = moveTabBetweenPanes(workspace, tabC.id, "left", 0);
    assert.equal(reordered.moved, true);
    assert.equal(reordered.collapsed, false);
    assert.deepEqual(
        getPaneTabs(workspace, "left").map((tab) => tab.documentId),
        ["doc-c", "doc-a"]
    );

    // Move tabC from left to right at index 0 -> both panes remain populated, right gains focus.
    const movedToRight = moveTabBetweenPanes(workspace, tabC.id, "right", 0);
    assert.equal(movedToRight.moved, true);
    assert.equal(movedToRight.collapsed, false);
    assert.equal(workspace.focusedPaneId, "right");
    assert.deepEqual(
        getPaneTabs(workspace, "left").map((tab) => tab.documentId),
        ["doc-a"]
    );
    assert.deepEqual(
        getPaneTabs(workspace, "right").map((tab) => tab.documentId),
        ["doc-c", "doc-b"]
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
        getPaneTabs(workspace, "left").map((tab) => tab.documentId),
        ["doc-c", "doc-b", "doc-a"]
    );
    assert.equal(getActiveTab(workspace, "left").id, firstTabId);

    // Move tab from unsplit workspace with 3 tabs into right -> opens split cleanly.
    const splitMove = moveTabBetweenPanes(workspace, tabC.id, "right", 0);
    assert.equal(splitMove.moved, true);
    assert.equal(splitMove.openedSplit, true);
    assert.equal(workspace.split, true);
    assert.equal(workspace.focusedPaneId, "right");
    assert.deepEqual(
        getPaneTabs(workspace, "left").map((tab) => tab.documentId),
        ["doc-b", "doc-a"]
    );
    assert.deepEqual(
        getPaneTabs(workspace, "right").map((tab) => tab.documentId),
        ["doc-c"]
    );

    // closeSplitPane("left") promotes right into left and collapses split.
    const closedLeft = closeSplitPane(workspace, "left");
    assert.equal(closedLeft.closed, true);
    assert.equal(closedLeft.promotedRightToLeft, true);
    assert.equal(workspace.split, false);
    assert.deepEqual(
        getPaneTabs(workspace, "left").map((tab) => tab.documentId),
        ["doc-c"]
    );
});

test("tab history supports back/forward navigation, branch truncation, and clean deletion cleanup across panes", () => {
    const workspace = createTabWorkspace();
    assert.equal(canNavigateBack(getActiveTab(workspace)), false);
    assert.equal(canNavigateForward(getActiveTab(workspace)), false);

    openDocumentInWorkspace(workspace, "doc-welcome");
    openDocumentInWorkspace(workspace, "doc-core-design");
    openDocumentInWorkspace(workspace, "tpl-task");

    const active = getActiveTab(workspace);
    assert.equal(canNavigateBack(active), true);
    assert.equal(canNavigateForward(active), false);

    assert.equal(navigateTabHistory(workspace, -1), "doc-core-design");
    assert.equal(canNavigateBack(active), true);
    assert.equal(canNavigateForward(active), true);

    assert.equal(navigateTabHistory(workspace, -1), "doc-welcome");
    assert.equal(canNavigateBack(active), false);
    assert.equal(navigateTabHistory(workspace, -1), null);

    assert.equal(navigateTabHistory(workspace, 1), "doc-core-design");

    // Navigating to a new document from middle of history truncates forward stack
    openDocumentInWorkspace(workspace, "doc-branch");
    assert.equal(canNavigateForward(active), false);
    assert.deepEqual(active.history, ["doc-welcome", "doc-core-design", "doc-branch"]);

    // Open another tab showing doc-core-design in a split right pane, then delete doc-core-design
    openDocumentInWorkspace(workspace, "doc-core-design", { inNewTab: true, paneId: "right" });
    assert.equal(workspace.split, true);
    assert.equal(getPaneTabs(workspace, "right").length, 1);

    const removed = removeDocumentFromWorkspace(workspace, "doc-core-design");
    assert.equal(removed.collapsedSplit, true);
    assert.equal(workspace.split, false);
    assert.equal(getPaneTabs(workspace, "left").length, 1);
    assert.equal(getActiveTab(workspace, "left").documentId, "doc-branch");
    assert.deepEqual(getActiveTab(workspace, "left").history, ["doc-welcome", "doc-branch"]);
});

test("buildVaultFileTree groups nested folders alphabetically before files and extracts ancestor paths", () => {
    const documents = [
        { id: "doc-z", kind: "note", relativePath: "welcome.nom", titlePlain: "Welcome" },
        {
            id: "doc-a",
            kind: "note",
            relativePath: "tasks/move-file-demo.nom",
            titlePlain: "Move demo",
        },
        {
            id: "doc-b",
            kind: "note",
            relativePath: "archive/2026/sprint-1.nom",
            titlePlain: "Sprint 1",
        },
        {
            id: "tpl-task",
            kind: "template",
            relativePath: "templates/task.nom",
            titlePlain: "Structured task",
        },
        {
            id: "doc-c",
            kind: "note",
            relativePath: "projects/core-architecture.nom",
            titlePlain: "Core architecture",
        },
    ];

    const tree = buildVaultFileTree(documents);
    assert.deepEqual(
        tree.folders.map((folder) => folder.name),
        ["archive", "projects", "tasks", "templates"]
    );
    assert.deepEqual(
        tree.files.map((file) => file.id),
        ["doc-z"]
    );
    assert.deepEqual(
        tree.folders[0].folders.map((folder) => folder.path),
        ["archive/2026"]
    );
    assert.deepEqual(
        tree.folders[0].folders[0].files.map((file) => file.id),
        ["doc-b"]
    );

    assert.deepEqual(collectFolderPaths(tree), [
        "archive",
        "archive/2026",
        "projects",
        "tasks",
        "templates",
    ]);
    assert.deepEqual(collectAncestorFolders("archive/2026/sprint-1.nom"), [
        "archive",
        "archive/2026",
    ]);
    assert.deepEqual(collectAncestorFolders("welcome.nom"), []);
    assert.deepEqual(buildVaultFileTree([]), { files: [], folders: [] });

    // Empty disk folders appear in the tree alongside document folders
    const treeWithEmptyFolders = buildVaultFileTree(documents, ["inbox", "inbox/daily", "projects"]);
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

test("allocateUntitledDocumentPath, parentFolderPath, and closeOtherTabs handle sidepanel and per-pane tab actions", () => {
    const existing = [
        { relativePath: "Untitled.nom" },
        { relativePath: "projects/untitled.nom" },
        { relativePath: "projects/Untitled 1.nom" },
    ];
    assert.equal(allocateUntitledDocumentPath([], ""), "Untitled.nom");
    assert.equal(allocateUntitledDocumentPath(existing, ""), "Untitled 1.nom");
    assert.equal(allocateUntitledDocumentPath(existing, "projects"), "projects/Untitled 2.nom");
    assert.equal(allocateUntitledDocumentPath(existing, "inbox/"), "inbox/Untitled.nom");

    assert.equal(parentFolderPath("projects/core.nom"), "projects");
    assert.equal(parentFolderPath("archive/2026/item.nom"), "archive/2026");
    assert.equal(parentFolderPath("welcome.nom"), "");

    const workspace = createTabWorkspace();
    openDocumentInWorkspace(workspace, "doc-a");
    openDocumentInWorkspace(workspace, "doc-b", { inNewTab: true });
    openDocumentInWorkspace(workspace, "doc-c", { inNewTab: true });
    openDocumentInWorkspace(workspace, "doc-right", { inNewTab: true, paneId: "right" });

    const keepId = getPaneTabs(workspace, "left")[1].id;
    assert.equal(closeOtherTabs(workspace, keepId, "left"), true);
    assert.equal(getPaneTabs(workspace, "left").length, 1);
    assert.equal(getActiveTab(workspace, "left").id, keepId);
    assert.equal(getActiveTab(workspace, "left").documentId, "doc-b");
    assert.equal(
        getPaneTabs(workspace, "right").length,
        1,
        "closeOtherTabs on left pane must preserve right split pane tabs"
    );
    assert.equal(closeOtherTabs(workspace, "missing-tab"), false);
});
