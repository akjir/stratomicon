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
    closeTab,
    collectAncestorFolders,
    collectFolderPaths,
    createTabWorkspace,
    getActiveTab,
    navigateTabHistory,
    openDocumentInWorkspace,
    openNewEmptyTab,
    parentFolderPath,
    removeDocumentFromWorkspace,
    setActiveTabEditMode,
    setActiveTabRawMode,
} from "../../plugins/core/app-base/ui/workspace_model.js";

test("tab workspace opens, switches, closes tabs, preserves per-tab edit and raw modes, and enforces MAX_OPEN_TABS", () => {
    const workspace = createTabWorkspace();
    const initialTab = getActiveTab(workspace);
    assert.ok(initialTab !== null);
    assert.equal(initialTab.documentId, null);
    assert.equal(initialTab.editMode, false);
    assert.equal(initialTab.rawMode, false);
    assert.equal(workspace.tabs.length, 1);

    // Opening first document populates the initial empty tab without creating a duplicate tab
    const firstOpen = openDocumentInWorkspace(workspace, "doc-welcome");
    assert.equal(firstOpen.opened, true);
    assert.equal(workspace.tabs.length, 1);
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
    assert.equal(workspace.tabs.length, 2);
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
    while (workspace.tabs.length < MAX_OPEN_TABS - 1) {
        assert.ok(openNewEmptyTab(workspace) !== null);
    }
    assert.equal(workspace.tabs.length, MAX_OPEN_TABS - 1);
    assert.ok(openNewEmptyTab(workspace) !== null, "tab N must succeed");
    assert.equal(workspace.tabs.length, MAX_OPEN_TABS);
    assert.equal(openNewEmptyTab(workspace), null, "tab N+1 must be rejected");
    assert.deepEqual(
        openDocumentInWorkspace(workspace, "doc-overflow", { inNewTab: true }),
        { opened: false, tab: null }
    );

    // Closing tabs collapses down to a fresh empty tab when the final tab closes
    while (workspace.tabs.length > 1) {
        closeTab(workspace, workspace.tabs[workspace.tabs.length - 1].id);
    }
    assert.equal(workspace.tabs.length, 1);
    const afterFinalClose = closeTab(workspace, workspace.tabs[0].id);
    assert.equal(afterFinalClose.closedActive, true);
    assert.equal(workspace.tabs.length, 1);
    assert.equal(getActiveTab(workspace).documentId, null);
});

test("tab history supports back/forward navigation, branch truncation, and clean deletion cleanup", () => {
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

    // Open another tab showing doc-core-design, then delete doc-core-design
    openDocumentInWorkspace(workspace, "doc-core-design", { inNewTab: true });
    assert.equal(workspace.tabs.length, 2);

    const removed = removeDocumentFromWorkspace(workspace, "doc-core-design");
    assert.equal(removed.activeDocumentChanged, true);
    assert.equal(workspace.tabs.length, 1);
    assert.equal(getActiveTab(workspace).documentId, "doc-branch");
    assert.deepEqual(getActiveTab(workspace).history, ["doc-welcome", "doc-branch"]);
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

test("allocateUntitledDocumentPath, parentFolderPath, and closeOtherTabs handle sidepanel and tab actions", () => {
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
    const keepId = workspace.tabs[1].id;
    assert.equal(closeOtherTabs(workspace, keepId), true);
    assert.equal(workspace.tabs.length, 1);
    assert.equal(getActiveTab(workspace).id, keepId);
    assert.equal(getActiveTab(workspace).documentId, "doc-b");
    assert.equal(closeOtherTabs(workspace, "missing-tab"), false);
});
