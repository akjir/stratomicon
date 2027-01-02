// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Integration tests for tab-free tiled workspace windows, file explorer, history, quick switcher, drawers, right panel, ribbon, and embedded server controls.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { mountApp as mountShellApp } from "../../frontend/app.js";
import { STRATOMICON_UI } from "../../frontend/stratomicon-ui/index.js";
import * as appBasePluginModule from "../../plugins/core/app-docs/ui/app-docs.js";
import {
    DEFAULT_HISTORY_CONFIG,
    MAX_REMOTE_ENTITY_BLOCKS_CACHE,
    createWorkspaceRuntime,
    getCachedRemoteEntityBlocks,
    logDocsDiagnostic,
    setCachedRemoteEntityBlocks,
} from "../../plugins/core/app-docs/ui/app_docs_runtime.js";
import { commitCatalogDeltaUi } from "../../plugins/core/app-docs/ui/catalog_store.js";
import { createConflictController } from "../../plugins/core/app-docs/ui/conflict_controller.js";
import { registerCoreEventHandlers } from "../../plugins/core/app-docs/ui/core_event_handlers.js";
import { attachPaneToDocument } from "../../plugins/core/app-docs/ui/document_pane_sync.js";
import { DOCUMENT_EVENTS, DOCUMENT_STATES } from "../../plugins/core/app-docs/ui/document_state_machine.js";
import { buildEditorSettingsDom } from "../../plugins/core/app-docs/ui/editor_settings_view.js";
import { renderFileTree } from "../../plugins/core/app-docs/ui/explorer_tree_controller.js";
import {
    refreshActiveEntityLinks,
    scheduleReactiveSync,
} from "../../plugins/core/app-docs/ui/external_conflict_sync.js";
import { copyFolderToFolder } from "../../plugins/core/app-docs/ui/file_actions.js";
import { openVaultFileByPath } from "../../plugins/core/app-docs/ui/pane_loader.js";
import { createReactiveSyncController } from "../../plugins/core/app-docs/ui/reactive_sync.js";
import {
    scrollToBlock,
    syncRightPanelViews,
    syncSearchFilters,
} from "../../plugins/core/app-docs/ui/search_inspector_controller.js";
import { applyTemplateQuickById } from "../../plugins/core/app-docs/ui/template_apply_flow.js";
import {
    syncWindowShellHeaderActions,
    syncWindowShellMeta,
} from "../../plugins/core/app-docs/ui/window_controller.js";
import { buildViewportDom } from "../../plugins/core/app-docs/ui/workspace_dom.js";
import {
    createWorkspaceState,
    ensureWindowPane,
    openEntityInWorkspace,
    removeEntityFromWorkspace,
} from "../../plugins/core/app-docs/ui/workspace_model.js";
import {
    createWorkspacePaneRuntime,
    resetPaneRuntimeState,
} from "../../plugins/core/app-docs/ui/workspace_pane_state.js";
import { createWorkspaceRenderer } from "../../plugins/core/app-docs/ui/workspace_renderer.js";
import { APP_BASE_STATE_VERSION } from "../../plugins/core/app-docs/ui/workspace_session_state.js";
import {
    CORE_DESIGN_ENTITY_ID,
    TASK_TEMPLATE_ENTITY_ID,
    WELCOME_ENTITY_ID,
    createFakeTransport,
    expandFileTreeFolder,
    mountApp,
} from "./helpers/app_base_harness.mjs";
import {
    MockElement,
    createMockDocumentFromIndexHtml,
    flushMicrotasks,
} from "./helpers/mock_dom.mjs";

test("tab-free tiled workspace windows, file tree, history navigation, and quick switcher manage multi-document workflow", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport();
    const app = mountApp({
        documentObject,
        globalObject: { addEventListener() {}, innerHeight: 860, innerWidth: 1344, removeEventListener() {} },
        transport,
    });

    try {
        await app.ready;

        // 1. Initial window renders Welcome document directly without an internal tabbar and tree shows folders + root file.
        assert.equal(
            documentObject.querySelector(".app-base-tabbar"),
            null,
            "app-base must not render an internal tabbar"
        );
        assert.ok(
            documentObject.querySelector(".tile-window-title")?.textContent.includes("Welcome to Stratomicon")
        );

        const folderButtons = documentObject
            .getElementById("document-list")
            .querySelectorAll(".tree-folder-row");
        assert.ok(folderButtons.length >= 2, "Sidebar file tree must render folders for nested paths");

        // 2. Spawning a new workspace window via workspace context menu -> "New window" shows empty-window quick actions.
        documentObject.getElementById("workspace-scroll").dispatchEvent({
            clientX: 480,
            clientY: 320,
            type: "contextmenu",
        });
        const menu = documentObject.body.querySelector(".context-menu");
        const workspaceMenuItems = menu.querySelectorAll(".context-menu-item");
        assert.equal(
            workspaceMenuItems.some((item) => item.textContent === "New tab"),
            false,
            "workspace context menu must not offer New tab"
        );
        workspaceMenuItems
            .find((item) => item.textContent === "New window")
            .dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const tiledWindows = () =>
            documentObject.querySelectorAll('.tile-window[data-type-id="app-docs:documents"]');
        assert.equal(tiledWindows().length, 2, "New window must spawn a second tiled app-base window");
        const winTwoId = tiledWindows()[1].dataset.windowId;
        assert.equal(documentObject.getElementById(`${winTwoId}-empty-state`).hidden, false);
        assert.equal(documentObject.getElementById(`${winTwoId}-workspace-body`).hidden, true);
        assert.equal(
            documentObject.getElementById(`${winTwoId}-view-header-empty-title`).textContent,
            "No file open"
        );
        assert.ok(documentObject.getElementById(`${winTwoId}-empty-window-note-button`));
        assert.ok(documentObject.getElementById(`${winTwoId}-empty-window-switcher-button`));

        // 3. Quick switcher (Go to file) opens a document in the focused new window via shell.showDialog.
        documentObject
            .getElementById(`${winTwoId}-empty-window-switcher-button`)
            .dispatchEvent({ type: "click" });
        const switcherInput = documentObject.getElementById("quick-switcher-input");
        assert.ok(switcherInput, "Quick Switcher dialog must mount #quick-switcher-input");
        switcherInput.value = "core";
        switcherInput.dispatchEvent({ type: "input" });
        switcherInput.dispatchEvent({ key: "Enter", type: "keydown" });
        await flushMicrotasks();

        assert.equal(
            documentObject.getElementById("quick-switcher-input"),
            null,
            "Quick Switcher dialog must close after selecting a candidate"
        );
        assert.equal(
            documentObject.getElementById(`${winTwoId}-doc-id-badge`).textContent,
            CORE_DESIGN_ENTITY_ID
        );
        assert.equal(documentObject.getElementById(`${winTwoId}-workspace-body`).hidden, false);

        // 4. Navigating to another entity inside Window 2 enables Back/Forward history.
        tiledWindows()[1].querySelector(".tile-window-left-toggle").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const winTwoTree = documentObject.getElementById(`${winTwoId}-document-list`);
        expandFileTreeFolder(winTwoTree, "templates");
        const templateFileButton = winTwoTree
            .querySelectorAll(".tree-file-item")
            .find((button) => button.textContent.includes("Structured task"));
        templateFileButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            documentObject.getElementById(`${winTwoId}-doc-id-badge`).textContent,
            TASK_TEMPLATE_ENTITY_ID
        );

        const backButton = documentObject.getElementById(`${winTwoId}-history-back-button`);
        const forwardButton = documentObject.getElementById(`${winTwoId}-history-forward-button`);
        assert.equal(backButton.disabled, false);
        assert.equal(forwardButton.disabled, true);

        backButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            documentObject.getElementById(`${winTwoId}-doc-id-badge`).textContent,
            CORE_DESIGN_ENTITY_ID
        );
        assert.equal(forwardButton.disabled, false);

        forwardButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            documentObject.getElementById(`${winTwoId}-doc-id-badge`).textContent,
            TASK_TEMPLATE_ENTITY_ID
        );

        // 5. Closing Window 2 leaves Window 1 active on WELCOME_ENTITY_ID.
        tiledWindows()[1].querySelector(".tile-window-close-btn").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(tiledWindows().length, 1);
        assert.equal(documentObject.getElementById("doc-id-badge").textContent, WELCOME_ENTITY_ID);

        // 6. Middle-click on a file in the tree opens it in a new tiled window while preserving Window 1's view mode.
        documentObject.getElementById("mode-raw-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(documentObject.getElementById("raw-pane").hidden, false);

        const middleClickTarget = documentObject
            .getElementById("document-list")
            .querySelectorAll(".tree-file-item")
            .find((button) => button.textContent.includes("Core architecture"));
        middleClickTarget.dispatchEvent({ button: 1, type: "auxclick" });
        await flushMicrotasks();
        assert.equal(tiledWindows().length, 2, "Middle-click must open a new tiled window");
        const thirdWinId = tiledWindows()[1].dataset.windowId;
        assert.equal(
            documentObject.getElementById(`${thirdWinId}-doc-id-badge`).textContent,
            CORE_DESIGN_ENTITY_ID
        );
        assert.equal(documentObject.getElementById(`${thirdWinId}-display-pane`).hidden, false);
        assert.equal(documentObject.getElementById("doc-id-badge").textContent, WELCOME_ENTITY_ID);
        assert.equal(documentObject.getElementById("raw-pane").hidden, false);

        // 7. Collapse/expand all folders lives in folder right-click context menu (not the toolbar).
        assert.equal(documentObject.getElementById("toggle-collapse-folders-button"), null);
        assert.equal(documentObject.getElementById("explorer-rebuild-index-button"), null);
        const firstFolderRow = documentObject
            .getElementById("document-list")
            .querySelector(".tree-folder-row");
        assert.ok(firstFolderRow, "Files tree must render folder rows");
        firstFolderRow.dispatchEvent({
            clientX: 40,
            clientY: 80,
            type: "contextmenu",
        });
        const collapseMenuItem = documentObject.body
            .querySelector(".context-menu")
            .querySelectorAll(".context-menu-item")
            .find((button) => button.textContent.includes("Collapse all folders"));
        assert.ok(collapseMenuItem, "Folder context menu must include Collapse all folders");
        collapseMenuItem.dispatchEvent({ type: "click" });
        assert.equal(
            documentObject.getElementById("document-list").querySelectorAll(".tree-file-item").length,
            1
        );
        const collapsedFolderRow = documentObject
            .getElementById("document-list")
            .querySelector(".tree-folder-row");
        collapsedFolderRow.dispatchEvent({
            clientX: 40,
            clientY: 80,
            type: "contextmenu",
        });
        const expandMenuItem = documentObject.body
            .querySelector(".context-menu")
            .querySelectorAll(".context-menu-item")
            .find((button) => button.textContent.includes("Expand all folders"));
        assert.ok(expandMenuItem, "Folder context menu must include Expand all folders");
        expandMenuItem.dispatchEvent({ type: "click" });
        assert.equal(
            documentObject.getElementById("document-list").querySelectorAll(".tree-file-item").length,
            3
        );

        // 8. Switching window Left drawer tab to Search mounts search pane cleanly and hides keep-alive Files pane.
        documentObject
            .querySelector('.tile-drawer-tab[data-drawer-view-id="search"]')
            .dispatchEvent({ type: "click" });
        assert.ok(documentObject.getElementById("search-input"));
        assert.equal(
            documentObject.querySelector('.tile-drawer-view-pane[data-drawer-view-id="files"]')?.hidden,
            true
        );
    } finally {
        app.dispose();
    }
});

test("sidepanel creates empty folders and new empty files and custom context menu opens files in new windows and works across tree and blocks", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport();
    const app = mountApp({
        documentObject,
        globalObject: { addEventListener() {}, innerHeight: 860, innerWidth: 1344, removeEventListener() {} },
        transport,
    });

    try {
        await app.ready;

        // 1. Create a new empty folder directly from the sidepanel toolbar
        documentObject.getElementById("explorer-new-folder-button").dispatchEvent({ type: "click" });
        const folderDrawer = documentObject.getElementById("create-folder-drawer");
        assert.equal(folderDrawer.hidden, false, "Folder drawer must open when clicking New folder");
        const folderInput = documentObject.getElementById("create-folder-input");
        folderInput.value = "inbox/daily";
        documentObject.getElementById("create-folder-form").dispatchEvent({ type: "submit" });
        await flushMicrotasks();

        assert.deepEqual(transport.calls.createFolder, ["inbox/daily"]);
        assert.equal(folderDrawer.hidden, true);
        const folderRows = documentObject
            .getElementById("document-list")
            .querySelectorAll(".tree-folder-row");
        assert.ok(
            folderRows.some((button) => button.dataset.folderPath === "inbox"),
            "Empty root folder must appear in file tree"
        );
        assert.ok(
            folderRows.some((button) => button.dataset.folderPath === "inbox/daily"),
            "Empty nested subfolder must appear in file tree"
        );

        // 2. Create a new empty file directly from the sidepanel toolbar
        documentObject
            .getElementById("explorer-new-empty-file-button")
            .dispatchEvent({ type: "click" });
        await flushMicrotasks();

        assert.equal(transport.calls.createEntity.length, 1);
        assert.equal(transport.calls.createEntity[0].directive, "document");
        assert.equal(transport.calls.createEntity[0].relativePath, "Untitled.nom");
        assert.equal(
            documentObject.getElementById("display-blocks").querySelectorAll(".block-card").length,
            0,
            "New empty file must start with zero blocks"
        );
        const untitledInput = documentObject.getElementById("display-title-slot").querySelector("input");
        assert.ok(
            untitledInput,
            "New empty file must focus inline title editor for immediate renaming"
        );
        assert.equal(untitledInput.value, "Untitled");

        // 3. Right-click on a folder in the sidepanel opens custom context menu (preventing native menu)
        const projectsFolderRow = documentObject
            .getElementById("document-list")
            .querySelectorAll(".tree-folder-row")
            .find((button) => button.dataset.folderPath === "projects");
        assert.ok(projectsFolderRow);
        const folderContextEvent = projectsFolderRow.dispatchEvent({
            clientX: 140,
            clientY: 220,
            type: "contextmenu",
        });
        assert.equal(
            folderContextEvent.defaultPrevented,
            true,
            "Custom context menu must suppress native browser menu"
        );

        const menu = documentObject.body.querySelector(".context-menu");
        assert.ok(menu, "Custom context menu element must exist in document body");
        assert.equal(menu.hidden, false);
        const folderMenuItems = menu.querySelectorAll(".context-menu-item");
        const folderMenuLabels = folderMenuItems.map((item) => item.textContent);
        assert.ok(folderMenuLabels.includes("New empty file"));
        assert.ok(folderMenuLabels.includes("New subfolder"));

        // Click "New empty file" inside projects folder context menu
        folderMenuItems
            .find((item) => item.textContent === "New empty file")
            .dispatchEvent({ type: "click" });
        await flushMicrotasks();

        assert.equal(menu.hidden, true, "Selecting a context menu action must close the menu");
        assert.equal(transport.calls.createEntity.length, 2);
        assert.equal(transport.calls.createEntity[1].relativePath, "projects/Untitled.nom");

        // 4. Right-click on a file item in the sidepanel -> "Open in new window" (no "Open in new tab").
        const welcomeTreeItem = documentObject
            .getElementById("document-list")
            .querySelectorAll(".tree-file-item")
            .find((button) => button.dataset.entityId === WELCOME_ENTITY_ID);
        assert.ok(welcomeTreeItem);
        const fileContextEvent = welcomeTreeItem.dispatchEvent({
            clientX: 160,
            clientY: 280,
            type: "contextmenu",
        });
        assert.equal(fileContextEvent.defaultPrevented, true);
        assert.equal(menu.hidden, false);
        const fileMenuLabels = menu
            .querySelectorAll(".context-menu-item")
            .map((item) => item.textContent);
        assert.equal(
            fileMenuLabels.includes("Open in new tab"),
            false,
            "file context menu must not offer Open in new tab"
        );
        assert.ok(
            fileMenuLabels.includes("Open in new window"),
            "file context menu must offer Open in new window"
        );
        assert.ok(
            fileMenuLabels.includes("Open to the right"),
            "file context menu must offer Open to the right"
        );
        menu.querySelectorAll(".context-menu-item")
            .find((item) => item.textContent === "Open in new window")
            .dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const tiledAfterOpen = documentObject.querySelectorAll(
            '.tile-window[data-type-id="app-docs:documents"]'
        );
        assert.equal(
            tiledAfterOpen.length,
            2,
            "Open in new window must spawn a second tiled app-base window"
        );
        const newWinId = tiledAfterOpen[1].dataset.windowId;
        assert.equal(
            documentObject.getElementById(`${newWinId}-doc-id-badge`).textContent,
            WELCOME_ENTITY_ID
        );

        // 5. Right-click on a block card in the newly opened Display window -> omits edit actions; Edit restores them
        const firstBlockCard = documentObject
            .getElementById(`${newWinId}-display-blocks`)
            .querySelector(".block-card");
        const readonlyBlockEvent = firstBlockCard.dispatchEvent({
            clientX: 480,
            clientY: 260,
            type: "contextmenu",
        });
        assert.equal(readonlyBlockEvent.defaultPrevented, true);
        assert.equal(menu.hidden, false);
        const readonlyBlockLabels = menu
            .querySelectorAll(".context-menu-item")
            .map((item) => item.textContent);
        assert.ok(readonlyBlockLabels.includes("Copy text"));
        assert.equal(readonlyBlockLabels.includes("Edit block"), false);
        documentObject.body.dispatchEvent({ key: "Escape", type: "keydown" });
        assert.equal(menu.hidden, true, "Escape must dismiss open context menu");

        documentObject
            .getElementById(`${newWinId}-mode-toggle-button`)
            .dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const editBlockCard = documentObject
            .getElementById(`${newWinId}-display-blocks`)
            .querySelector(".block-card");
        const blockContextEvent = editBlockCard.dispatchEvent({
            clientX: 480,
            clientY: 260,
            type: "contextmenu",
        });
        assert.equal(blockContextEvent.defaultPrevented, true);
        assert.equal(menu.hidden, false);
        const blockMenuLabels = menu
            .querySelectorAll(".context-menu-item")
            .map((item) => item.querySelector(".context-menu-label")?.textContent ?? item.textContent);
        assert.ok(blockMenuLabels.includes("Edit block"));
        assert.ok(blockMenuLabels.includes("Cut block"));
        assert.ok(blockMenuLabels.includes("Copy block"));
        assert.equal(blockMenuLabels.includes("Duplicate block"), false);
        assert.ok(blockMenuLabels.includes("Remove block"));

        documentObject.body.dispatchEvent({ key: "Escape", type: "keydown" });
        assert.equal(menu.hidden, true, "Escape must dismiss open context menu");

        // Close the second window before testing Window 1 workspace and empty Files drawer menus.
        tiledAfterOpen[1].querySelector(".tile-window-close-btn").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            documentObject.querySelectorAll('.tile-window[data-type-id="app-docs:documents"]').length,
            1
        );

        // 6. Right-click on workspace exposes Display mode, Edit mode, Raw .nom view, and New window without manual Save
        const workspaceScroll = documentObject.getElementById("workspace-scroll");
        workspaceScroll.dispatchEvent({ clientX: 520, clientY: 420, type: "contextmenu" });
        assert.equal(menu.hidden, false);
        const workspaceMenuLabels = menu
            .querySelectorAll(".context-menu-item")
            .map((item) => item.textContent);
        assert.ok(workspaceMenuLabels.includes("Display mode"));
        assert.ok(workspaceMenuLabels.includes("Edit mode"));
        assert.ok(workspaceMenuLabels.includes("Raw .nom view"));
        assert.ok(workspaceMenuLabels.includes("New window"));
        assert.equal(
            workspaceMenuLabels.some((label) => label.includes("Save document")),
            false
        );
        documentObject.body.dispatchEvent({ key: "Escape", type: "keydown" });

        // 8. Right-click on empty Files drawer space exposes New empty file and New folder actions
        const sidebarFilesPane = documentObject.getElementById("document-list").parentElement;
        const emptyPaneEvent = sidebarFilesPane.dispatchEvent({
            clientX: 120,
            clientY: 500,
            type: "contextmenu",
        });
        assert.equal(emptyPaneEvent.defaultPrevented, true);
        assert.equal(menu.hidden, false);
        const sidebarEmptyLabels = menu
            .querySelectorAll(".context-menu-item")
            .map((item) => item.textContent);
        assert.ok(sidebarEmptyLabels.includes("New empty file"));
        assert.ok(sidebarEmptyLabels.includes("New folder"));
        menu.querySelectorAll(".context-menu-item")
            .find((item) => item.textContent === "New folder")
            .dispatchEvent({ type: "click" });
        assert.equal(documentObject.getElementById("create-folder-drawer").hidden, false);
    } finally {
        app.dispose();
    }
});

test("embedded desktop server controls support manual start/stop and auto_start config while staying hidden on mobile", async () => {
    const mockGlobal = () => ({
        addEventListener() {},
        innerHeight: 860,
        innerWidth: 1344,
        removeEventListener() {},
    });
    const desktopDoc = createMockDocumentFromIndexHtml();
    const baseTransport = createFakeTransport();
    let serverRunning = false;
    let autoStart = false;
    let bindAddress = "127.0.0.1:3847";
    const configWrites = [];

    const desktopTransport = {
        ...baseTransport,
        async getServerStatus() {
            return {
                autoStart,
                bindAddress,
                listenAddress: serverRunning ? bindAddress : null,
                mcpEnabled: true,
                mcpUrl: serverRunning ? `http://${bindAddress}/mcp` : null,
                mode: "embedded",
                state: serverRunning ? "running" : "stopped",
            };
        },
        async settingsSet({ bucket, key, scope, value }) {
            configWrites.push({ bucket, key, scope, value });
            if (scope.kind === "global" && scope.name === "server" && key === "auto_start") {
                autoStart = Boolean(value);
            }
            if (scope.kind === "global" && scope.name === "server" && key === "bind_address") {
                bindAddress = String(value);
            }
            return {
                bucket: bucket ?? "device",
                bucketEntries: { [key]: value },
                effectiveEntries: { [key]: value },
                scope,
            };
        },
        async startServer() {
            serverRunning = true;
            return this.getServerStatus();
        },
        async stopServer() {
            serverRunning = false;
            return this.getServerStatus();
        },
    };

    const desktopApp = mountApp({
        documentObject: desktopDoc,
        globalObject: mockGlobal(),
        transport: desktopTransport,
    });
    try {
        await desktopApp.ready;
        const section = desktopDoc.getElementById("server-controls-section");
        const toggleButton = desktopDoc.getElementById("server-toggle-button");
        const statusBadge = desktopDoc.getElementById("server-status-badge");
        const autoStartCheckbox = desktopDoc.getElementById("server-autostart-checkbox");

        assert.equal(section.hidden, false, "desktop mode must show server controls");
        assert.equal(statusBadge.textContent, "Stopped");
        assert.equal(toggleButton.textContent, "Start server");

        toggleButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(serverRunning, true);
        assert.equal(toggleButton.textContent, "Stop server");
        assert.ok(statusBadge.textContent.includes("Running"));

        autoStartCheckbox.checked = true;
        autoStartCheckbox.dispatchEvent({ type: "change" });
        await flushMicrotasks();
        assert.equal(autoStart, true);
        assert.equal(configWrites[0].key, "auto_start");
        assert.deepEqual(configWrites[0].scope, { kind: "global", name: "server" });
        assert.equal(configWrites[0].value, true);
        assert.equal(configWrites[0].bucket, "device");

        toggleButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(serverRunning, false);
        assert.equal(toggleButton.textContent, "Start server");
    } finally {
        desktopApp.dispose();
    }

    // Mobile (Android): server status mode === "unavailable" keeps server controls completely hidden
    const mobileDoc = createMockDocumentFromIndexHtml();
    const mobileTransport = {
        ...createFakeTransport(),
        async getServerStatus() {
            return {
                autoStart: false,
                bindAddress: "127.0.0.1:3847",
                listenAddress: null,
                mcpEnabled: true,
                mcpUrl: null,
                mode: "unavailable",
                state: "unavailable",
            };
        },
    };
    const mobileApp = mountApp({
        documentObject: mobileDoc,
        globalObject: mockGlobal(),
        transport: mobileTransport,
    });
    try {
        await mobileApp.ready;
        assert.equal(
            mobileDoc.getElementById("server-controls-section").hidden,
            true,
            "mobile mode must hide embedded server controls"
        );
    } finally {
        mobileApp.dispose();
    }
});

test("app-base provides per-window Right drawer tabs for Backlinks, Outgoing links, and Blocks outline", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport();
    const app = mountApp({
        documentObject: doc,
        globalObject: { addEventListener() {}, innerHeight: 860, innerWidth: 1344, removeEventListener() {} },
        transport,
    });
    try {
        await app.ready;
        doc.querySelector(".tile-window-right-toggle").click();
        await flushMicrotasks();

        const backlinksTab = doc.querySelector('.tile-drawer-tab[data-drawer-view-id="backlinks"]');
        const outgoingTab = doc.querySelector('.tile-drawer-tab[data-drawer-view-id="outgoing-links"]');
        const outlineTab = doc.querySelector('.tile-drawer-tab[data-drawer-view-id="blocks-outline"]');

        assert.ok(backlinksTab && outgoingTab && outlineTab, "all 3 right-drawer tabs must mount");
        assert.equal(backlinksTab.getAttribute("aria-selected"), "true");
        assert.ok(doc.getElementById("backlinks-list"));

        outgoingTab.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.ok(doc.getElementById("outgoing-list"));
        const backlinksPane = doc.querySelector('.tile-drawer-view-pane[data-drawer-view-id="backlinks"]');
        assert.equal(
            backlinksPane?.hidden,
            true,
            "switching right-drawer tabs must hide inactive keep-alive panes"
        );

        doc.querySelector('.tile-drawer-tab[data-drawer-view-id="blocks-outline"]').dispatchEvent({
            type: "click",
        });
        await flushMicrotasks();
        assert.ok(doc.getElementById("block-outline-list").querySelectorAll(".outline-item").length >= 1);
    } finally {
        app.dispose();
    }
});

test("app-base places exactly one window launcher in the ribbon while keeping system ribbon buttons and left drawer controls", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const baseTransport = createFakeTransport();
    const otherAppModule = {
        activate(context) {
            const disposeWindow = context.shell.mountWindowSlot(
                "tasks-app-plugin:tasks-app",
                ({ container }) => {
                    const node = container.ownerDocument.createElement("div");
                    node.textContent = "External tasks app window";
                    container.replaceChildren(node);
                }
            );
            return { dispose: disposeWindow };
        },
    };
    const transport = {
        ...baseTransport,
        async listPlugins() {
            const basePlugins = await baseTransport.listPlugins();
            return [
                ...basePlugins,
                {
                    description: "Second app plugin.",
                    fileHandlers: [],
                    id: "tasks-app-plugin",
                    name: "Tasks",
                    origin: "core",
                    packageFormat: "directory",
                    permissions: [],
                    required: false,
                    riskCategory: "inspectable_script",
                    riskLabel: "Medium",
                    riskLevel: "medium",
                    status: "active",
                    sync: null,
                    ui: {
                        entry: "ui/tasks.js",
                        styles: null,
                        tagName: null,
                    },
                    uiSlots: [
                        {
                            default: false,
                            icon: "template",
                            id: "tasks-app",
                            order: 20,
                            placement: "top",
                            region: "window",
                            title: "Tasks",
                            windowMode: "multi",
                        },
                    ],
                    version: "0.1.0",
                    wasmArtifactAvailable: false,
                    wasmCommands: [],
                    wasmDeclared: false,
                    wasmEnabled: false,
                },
            ];
        },
    };
    const app = mountShellApp({
        documentObject: doc,
        globalObject: {
            HTMLElement: MockElement,
            addEventListener() {},
            customElements: doc.customElements,
            innerHeight: 860,
            innerWidth: 1344,
            removeEventListener() {},
        },
        importPluginModule: async (url) => {
            if (typeof url === "string" && url.endsWith("/app-docs/ui/app-docs.js")) {
                return appBasePluginModule;
            }
            if (typeof url === "string" && url.endsWith("/tasks-app-plugin/ui/tasks.js")) {
                return otherAppModule;
            }
            return null;
        },
        transport,
    });

    try {
        await app.ready;

        const ribbonActions = doc.getElementById("tile-ribbon-actions");
        const appBaseButtons = ribbonActions.querySelectorAll('[data-plugin-id="app-docs"]');
        assert.equal(
            appBaseButtons.length,
            1,
            "app-base must mount exactly one launcher icon in #tile-ribbon-actions"
        );
        const workspaceButton = ribbonActions.querySelector('[data-type-id="app-docs:documents"]');
        assert.ok(workspaceButton, "app-base must expose app-docs:documents ribbon launcher");
        assert.equal(workspaceButton.getAttribute("aria-pressed"), "true");

        for (const removedRibbonId of [
            "ribbon-new-note-button",
            "ribbon-quick-switcher-button",
            "ribbon-search-button",
            "ribbon-new-template-button",
            "rebuild-index-button",
        ]) {
            assert.equal(
                doc.getElementById(removedRibbonId),
                null,
                `app-base must remove legacy ribbon action ${removedRibbonId}`
            );
        }

        // System ribbon buttons remain anchored in tile-ribbon-bottom.
        assert.ok(doc.getElementById("ribbon-vault-button"), "Switch vault button must remain");
        assert.ok(doc.getElementById("ribbon-settings-button"), "Settings button must remain");

        // Needed workspace controls remain available in the window's Left drawer.
        assert.ok(doc.querySelector('.tile-drawer-tab[data-drawer-view-id="files"]'));
        assert.ok(doc.querySelector('.tile-drawer-tab[data-drawer-view-id="search"]'));
        for (const leftPanelControlId of [
            "explorer-new-empty-file-button",
            "explorer-new-folder-button",
            "toggle-create-drawer-button",
            "explorer-new-template-button",
        ]) {
            assert.ok(
                doc.getElementById(leftPanelControlId),
                `left drawer must keep ${leftPanelControlId}`
            );
        }

        // Another plugin mounts alongside app-base in #tile-ribbon-actions and tiles in the stage.
        const tasksButton = ribbonActions.querySelector('[data-type-id="tasks-app-plugin:tasks-app"]');
        assert.ok(tasksButton, "other app plugin must mount alongside app-base in #tile-ribbon-actions");
        assert.equal(tasksButton.getAttribute("data-plugin-id"), "tasks-app-plugin");
        assert.equal(tasksButton.getAttribute("aria-pressed"), "false");

        tasksButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.ok(doc.getElementById("tile-stage").textContent.includes("External tasks app window"));
        assert.equal(
            doc
                .getElementById("tile-ribbon-actions")
                .querySelector('[data-type-id="tasks-app-plugin:tasks-app"]')
                .getAttribute("aria-pressed"),
            "true"
        );
        assert.equal(doc.getElementById("doc-id-badge").textContent, WELCOME_ENTITY_ID);
    } finally {
        app.dispose();
    }
});

test("clicking an already-highlighted block in Blocks outline toggles the viewport and outline highlight off", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport();
    const app = mountApp({
        documentObject: doc,
        globalObject: { addEventListener() {}, innerHeight: 860, innerWidth: 1344, removeEventListener() {} },
        transport,
    });
    try {
        await app.ready;
        doc.querySelector(".tile-window-right-toggle").click();
        doc.querySelector('.tile-drawer-tab[data-drawer-view-id="blocks-outline"]').dispatchEvent({
            type: "click",
        });
        await flushMicrotasks();

        const outlineList = doc.getElementById("block-outline-list");
        const displayBlocks = doc.getElementById("display-blocks");
        const initialItems = outlineList.querySelectorAll(".outline-item");
        assert.ok(initialItems.length >= 2, "starter welcome doc must render multiple outline items");
        assert.equal(initialItems[0].getAttribute("aria-pressed"), "false");
        assert.equal(displayBlocks.querySelector(".block-card-highlighted"), null);

        // 1. Clicking first outline item highlights it in both outline and viewport.
        initialItems[0].dispatchEvent({ type: "click" });
        await flushMicrotasks();
        let currentItems = outlineList.querySelectorAll(".outline-item");
        assert.equal(currentItems[0].classList.contains("outline-item-active"), true);
        assert.equal(currentItems[0].getAttribute("aria-pressed"), "true");
        let highlightedCards = displayBlocks.querySelectorAll(".block-card-highlighted");
        assert.equal(highlightedCards.length, 1);
        assert.equal(highlightedCards[0].dataset.blockId, "pRp1");

        // 2. Clicking a different outline item moves the highlight to the second block.
        currentItems[1].dispatchEvent({ type: "click" });
        await flushMicrotasks();
        currentItems = outlineList.querySelectorAll(".outline-item");
        assert.equal(currentItems[0].classList.contains("outline-item-active"), false);
        assert.equal(currentItems[0].getAttribute("aria-pressed"), "false");
        assert.equal(currentItems[1].classList.contains("outline-item-active"), true);
        assert.equal(currentItems[1].getAttribute("aria-pressed"), "true");
        highlightedCards = displayBlocks.querySelectorAll(".block-card-highlighted");
        assert.equal(highlightedCards.length, 1);
        assert.equal(highlightedCards[0].dataset.blockId, "tXt1");

        // 3. Clicking the highlighted outline item again toggles the highlight off in place without scrolling or tearing down block DOM nodes.
        const secondCardBeforeToggle = displayBlocks
            .querySelectorAll("[data-block-id]")
            .find((card) => card.dataset.blockId === "tXt1");
        assert.ok(secondCardBeforeToggle, "second block card must exist");
        let scrollIntoViewCount = 0;
        secondCardBeforeToggle.scrollIntoView = () => {
            scrollIntoViewCount += 1;
        };
        currentItems[1].dispatchEvent({ type: "click" });
        await flushMicrotasks();
        currentItems = outlineList.querySelectorAll(".outline-item");
        assert.equal(currentItems[1].classList.contains("outline-item-active"), false);
        assert.equal(currentItems[1].getAttribute("aria-pressed"), "false");
        assert.equal(displayBlocks.querySelector(".block-card-highlighted"), null);
        assert.equal(scrollIntoViewCount, 0, "clearing highlight must not scroll the viewport");
        assert.equal(
            displayBlocks.querySelectorAll("[data-block-id]").find((card) => card.dataset.blockId === "tXt1") ===
                secondCardBeforeToggle,
            true,
            "toggling outline highlight must mutate classes in place without rebuilding block card DOM"
        );

        // Re-clicking selects again and triggers viewport scrolling in place.
        currentItems[1].dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(scrollIntoViewCount, 1, "re-selecting an outline item must scroll to the block");
        assert.equal(
            displayBlocks.querySelectorAll("[data-block-id]").find((card) => card.dataset.blockId === "tXt1") ===
                secondCardBeforeToggle,
            true,
            "re-selecting outline highlight must preserve exact block card DOM node"
        );
        currentItems = outlineList.querySelectorAll(".outline-item");
        currentItems[1].dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(scrollIntoViewCount, 1, "toggling off again must not scroll");
        assert.equal(displayBlocks.querySelector(".block-card-highlighted"), null);

        // 4. Navigating to another document and returning via history preserves the cleared highlight state.
        expandFileTreeFolder(doc, "projects");
        const coreTreeItem = doc
            .getElementById("document-list")
            .querySelector(`[data-entity-id="${CORE_DESIGN_ENTITY_ID}"]`);
        coreTreeItem.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(doc.getElementById("doc-id-badge").textContent, CORE_DESIGN_ENTITY_ID);
        doc.getElementById("history-back-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            doc.getElementById("doc-id-badge").textContent,
            WELCOME_ENTITY_ID,
            "navigating back must restore the initial document"
        );
        assert.equal(
            displayBlocks.querySelector(".block-card-highlighted"),
            null,
            "returning via history after toggling off outline highlight must keep highlight cleared"
        );
    } finally {
        app.dispose();
    }
});

test("slow async tab load cannot overwrite a newer tab selected before it resolves", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const baseTransport = createFakeTransport();
    let releaseSlowCoreGet = null;
    let delayCoreGet = false;

    const transport = {
        ...baseTransport,
        getEntity(entityId) {
            if (delayCoreGet && entityId === CORE_DESIGN_ENTITY_ID) {
                delayCoreGet = false;
                return new Promise((resolve) => {
                    releaseSlowCoreGet = async () => {
                        resolve(await baseTransport.getEntity(entityId));
                    };
                });
            }
            return baseTransport.getEntity(entityId);
        },
    };
    const app = mountApp({
        documentObject: doc,
        globalObject: { addEventListener() {}, innerHeight: 860, innerWidth: 1344, removeEventListener() {} },
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();

        expandFileTreeFolder(doc, "projects");
        expandFileTreeFolder(doc, "templates");
        const treeItems = doc.getElementById("document-list").querySelectorAll(".tree-file-item");
        const coreItem = treeItems.find((button) => button.dataset.entityId === CORE_DESIGN_ENTITY_ID);
        const templateItem = treeItems.find((button) => button.dataset.entityId === TASK_TEMPLATE_ENTITY_ID);
        assert.ok(coreItem && templateItem);

        // Click Core architecture (slow getEntity), then immediately click Task Template (fast getEntity).
        delayCoreGet = true;
        coreItem.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(typeof releaseSlowCoreGet, "function", "slow Core architecture getEntity must be in flight");

        templateItem.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            doc.getElementById("doc-id-badge").textContent,
            TASK_TEMPLATE_ENTITY_ID,
            "fast newer navigation must render Task Template"
        );

        // Now resolve the stale slow Core architecture fetch.
        await releaseSlowCoreGet();
        await flushMicrotasks();

        assert.equal(
            doc.getElementById("doc-id-badge").textContent,
            TASK_TEMPLATE_ENTITY_ID,
            "stale slow navigation must NOT overwrite the newer active tab"
        );
    } finally {
        app.dispose();
    }
});

test("external deletion of a non-.nom file clears the matching window without disturbing sibling windows", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const baseTransport = createFakeTransport({ includeRawTextFile: true });
    let subscribedHandler = null;
    const transport = {
        ...baseTransport,
        subscribeEvents(handler) {
            subscribedHandler = handler;
            return () => {
                subscribedHandler = null;
            };
        },
    };
    const app = mountApp({
        documentObject: doc,
        globalObject: { addEventListener() {}, innerHeight: 860, innerWidth: 1344, removeEventListener() {} },
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();

        // Open scratch/notes.txt in a second tiled window via middle-click.
        expandFileTreeFolder(doc, "scratch");
        const rawTextItem = doc
            .getElementById("document-list")
            .querySelectorAll(".tree-file-item")
            .find((button) => button.dataset.vaultFilePath === "scratch/notes.txt");
        assert.ok(rawTextItem);
        rawTextItem.dispatchEvent({ button: 1, type: "auxclick" });
        await flushMicrotasks();

        const windows = doc.querySelectorAll('.tile-window[data-type-id="app-docs:documents"]');
        assert.equal(windows.length, 2, "Middle-click on non-.nom file must open it in a new tiled window");
        const secondWinId = windows[1].dataset.windowId;
        assert.equal(doc.getElementById(`${secondWinId}-vault-file-pane`).hidden, false);

        // Emit external deletion event for scratch/notes.txt.
        subscribedHandler({
            event: { changeKind: "deleted", relativePath: "scratch/notes.txt", type: "vault_file_changed" },
            seq: 1,
            source: "mcp",
            vaultEpoch: 1,
        });
        await flushMicrotasks();

        assert.equal(
            doc.getElementById(`${secondWinId}-empty-state`).hidden,
            false,
            "external deletion of a non-.nom file must clear its open window to empty state"
        );
        assert.equal(
            doc.getElementById(`${secondWinId}-vault-file-pane`).hidden,
            true,
            "external deletion must hide the deleted file pane"
        );
        assert.equal(
            doc.getElementById("doc-id-badge").textContent,
            WELCOME_ENTITY_ID,
            "sibling window viewing an unrelated document must remain unaffected"
        );
    } finally {
        app.dispose();
    }
});

test("app-base activate honors pre-aborted and live context.signal disposal", () => {
    const doc = createMockDocumentFromIndexHtml();
    const createStubContext = (signal) => {
        let registrations = 0;
        let disposedRegistrations = 0;
        const track = () => {
            registrations += 1;
            return () => {
                disposedRegistrations += 1;
            };
        };
        return {
            context: {
                config: null,
                documentObject: doc,
                files: null,
                globalObject: {
                    HTMLElement: MockElement,
                    addEventListener() {},
                    customElements: doc.customElements,
                    innerHeight: 860,
                    innerWidth: 1344,
                    removeEventListener() {},
                },
                importPluginModule: async () => null,
                plugin: { id: "app-base" },
                shell: {
                    createIcon: () => doc.createElement("span"),
                    getFocusedWindowId: () => null,
                    getOpenWindows: () => [],
                    getVaultSnapshot: () => null,
                    isContextMenuOpen: () => false,
                    mountWindowSlot: track,
                    notify() {},
                    on: track,
                    registerRibbonAction: track,
                    registerSettingsSection: track,
                    registerTopBarStatusItem: track,
                },
                signal,
                state: null,
                transport: createFakeTransport(),
            },
            getCounts: () => ({ disposedRegistrations, registrations }),
        };
    };

    // 1. Pre-aborted signal must early-return without registering anything.
    const preAbortedController = new AbortController();
    preAbortedController.abort();
    const preAborted = createStubContext(preAbortedController.signal);
    const preHandle = appBasePluginModule.activate(preAborted.context);
    assert.equal(
        preAborted.getCounts().registrations,
        0,
        "pre-aborted context.signal must not register shell views or event handlers"
    );
    preHandle.dispose();

    // 2. Live signal abort must invoke full disposal cleanly.
    const liveController = new AbortController();
    const live = createStubContext(liveController.signal);
    const liveHandle = appBasePluginModule.activate(live.context);
    assert.ok(live.getCounts().registrations > 0, "live activation must register views and listeners");

    liveController.abort();
    assert.equal(
        live.getCounts().disposedRegistrations,
        live.getCounts().registrations,
        "aborting context.signal must dispose all registered shell handles"
    );
    assert.equal(
        doc.body.querySelector("#quick-switcher-input"),
        null,
        "aborting context.signal must leave zero open quick switcher modals"
    );
    // Calling dispose again after abort must be idempotent.
    liveHandle.dispose();
    assert.equal(live.getCounts().disposedRegistrations, live.getCounts().registrations);
});

test("multi-window isolation guards getPane, broadcast helpers, rename state, drag cancel, Quick Switcher shortcuts, Search drawer cleanup, and template dropdown sync", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const runtime = createWorkspaceRuntime({
        documentObject: doc,
        globalObject: { addEventListener() {}, removeEventListener() {} },
        plugin: { id: "app-base" },
        shell: {
            createIcon: () => doc.createElement("span"),
            getFocusedWindowId: () => "win-1",
            isContextMenuOpen: () => false,
            isModalOpen: () => false,
            notify() {},
        },
        transport: createFakeTransport(),
    });
    const pane1 = createWorkspacePaneRuntime("win-1", {
        setDirty() {},
        setTitle() {},
    });
    const pane2 = createWorkspacePaneRuntime("win-2", {
        setDirty() {},
        setTitle() {},
    });
    let setTitleCalls = 0;
    pane1.windowShell = {
        setDirty() {},
        setTitle() {
            setTitleCalls += 1;
        },
    };
    pane1.viewport = {};
    pane1.drawers.files = {
        createTemplateSelect: doc.createElement("select"),
        documentList: doc.createElement("div"),
    };
    pane2.drawers.files = {
        createTemplateSelect: doc.createElement("select"),
        documentList: doc.createElement("div"),
    };
    pane1.drawers.search = {
        filterRow: doc.createElement("div"),
        searchInput: doc.createElement("input"),
        searchResultsList: doc.createElement("div"),
    };
    pane1.drawers.backlinks = {
        countNode: doc.createElement("span"),
        filterInput: doc.createElement("input"),
        listNode: doc.createElement("div"),
    };
    runtime.windows.set("win-1", pane1);
    runtime.windows.set("win-2", pane2);
    ensureWindowPane(runtime.state.workspace, "win-1");
    ensureWindowPane(runtime.state.workspace, "win-2");

    // 1. Explicit missing paneId returns null instead of falling back to focused pane.
    assert.equal(runtime.getPane("win-closed") === null, true, "explicit closed paneId must return null");
    assert.equal(runtime.getPane(null) === pane1, true, "null paneId must resolve focused pane");
    assert.equal(runtime.getPane(undefined) === pane1, true, "undefined paneId must resolve focused pane");

    // 2. Explicit missing paneId never broadcasts to sibling windows in syncWindowShellMeta / syncRightPanelViews / syncSearchFilters / renderFileTree.
    const dummyControllers = {
        explorer: { renderFileTree() {}, updateQuickSwitcherList() {} },
        navigation: { handleNavigateLink() {}, syncWindowShellMeta() {} },
        save: { isPaneNomDirty: () => false },
    };
    syncWindowShellMeta(runtime, dummyControllers, "win-closed");
    assert.equal(setTitleCalls, 0, "syncWindowShellMeta with closed paneId must not touch sibling win-1");
    pane1.drawers.backlinks.countNode.textContent = "keep";
    syncRightPanelViews(runtime, dummyControllers, "win-closed");
    assert.equal(pane1.drawers.backlinks.countNode.textContent, "keep");
    pane1.drawers.search.filterRow.replaceChildren();
    syncSearchFilters(runtime, dummyControllers, "win-closed");
    assert.equal(pane1.drawers.search.filterRow.childNodes.length, 0);
    pane1.drawers.files.documentList.replaceChildren();
    renderFileTree(runtime, dummyControllers, "win-closed");
    assert.equal(pane1.drawers.files.documentList.childNodes.length, 0);

    // 3. resetPaneRuntimeState cancels both blockDragController and fileDragController and clears per-pane rename paths.
    let blockCancelled = 0;
    let fileCancelled = 0;
    pane1.blockDragController = { beginDrag() {}, cancel() { blockCancelled += 1; }, dispose() {}, isDragging: () => false };
    pane1.fileDragController = { beginDrag() {}, cancel() { fileCancelled += 1; }, dispose() {}, isDragging: () => false, shouldSuppressClick: () => false };
    pane1.renamingFilePath = "Welcome.nom";
    pane1.renamingFolderPath = "projects";
    resetPaneRuntimeState(pane1);
    assert.equal(blockCancelled, 1, "resetPaneRuntimeState must cancel active blockDragController");
    assert.equal(fileCancelled, 1, "resetPaneRuntimeState must cancel active fileDragController");
    assert.equal(pane1.renamingFilePath, null);
    assert.equal(pane1.renamingFolderPath, null);

    // 4. commitCatalogDeltaUi updates createTemplateSelect in EVERY mounted pane with drawers.files.
    runtime.state.allEntities = [
        {
            blockCount: 1,
            directive: "template",
            fields: [],
            id: TASK_TEMPLATE_ENTITY_ID,
            modified: "2026-12-24T00:00:00Z",
            relativePath: "templates/Task.nom",
            titlePlain: "Task Template",
        },
    ];
    commitCatalogDeltaUi(runtime, dummyControllers, {
        changed: true,
        structureChanged: true,
        templateAffected: true,
    });
    assert.ok(
        pane1.drawers.files.createTemplateSelect.textContent.includes("Task Template"),
        "pane1 template select must update on template delta"
    );
    assert.ok(
        pane2.drawers.files.createTemplateSelect.textContent.includes("Task Template"),
        "pane2 template select must update on template delta"
    );

    // 5. removeEntityFromWorkspace returns activeChangedPanes separately from history-only touchedPanes.
    const workspace = createWorkspaceState();
    ensureWindowPane(workspace, "win-a");
    ensureWindowPane(workspace, "win-b");
    openEntityInWorkspace(workspace, CORE_DESIGN_ENTITY_ID, { paneId: "win-a" });
    openEntityInWorkspace(workspace, WELCOME_ENTITY_ID, { paneId: "win-a" });
    openEntityInWorkspace(workspace, CORE_DESIGN_ENTITY_ID, { paneId: "win-b" });
    const removed = removeEntityFromWorkspace(workspace, CORE_DESIGN_ENTITY_ID);
    assert.deepEqual(
        removed.activeChangedPanes,
        ["win-b"],
        "history-only removal in win-a must not mark win-a as activeChanged"
    );
    assert.deepEqual(workspace.panes["win-a"].history, [WELCOME_ENTITY_ID]);
    assert.equal(workspace.panes["win-b"].entityId, null);

    // 6. scrollToBlock matches [data-block-id] safely via dataset.blockId even with CSS metacharacters.
    const scrollHost = doc.createElement("div");
    const safeCard = doc.createElement("section");
    safeCard.dataset.blockId = 'blk"]quoted';
    let scrolledSafeCard = 0;
    safeCard.scrollIntoView = () => {
        scrolledSafeCard += 1;
    };
    scrollHost.appendChild(safeCard);
    pane1.viewport = { displayBlocks: scrollHost };
    scrollToBlock(runtime, 'blk"]quoted', "win-1");
    assert.equal(scrolledSafeCard, 1, "scrollToBlock must match dataset.blockId without CSS selector injection");

    // 7. mountPluginHostView overlapping mounts dispose stale hosts via monotonic pluginHostRenderSeq and catch rejections.
    let resolveFirstHost = null;
    let resolveSecondHost = null;
    let firstDisposed = 0;
    let secondDisposed = 0;
    let mountCallCount = 0;
    const noticeMessages = [];
    const hostRuntime = {
        ...runtime,
        shell: {
            ...runtime.shell,
            fileViews: {
                mountPluginHostView: () => {
                    mountCallCount += 1;
                    if (mountCallCount === 1) {
                        return new Promise((resolve) => {
                            resolveFirstHost = () => resolve({ dispose() { firstDisposed += 1; } });
                        });
                    }
                    if (mountCallCount === 2) {
                        return new Promise((resolve) => {
                            resolveSecondHost = () => resolve({ dispose() { secondDisposed += 1; } });
                        });
                    }
                    return Promise.reject(new Error("Host mount failed"));
                },
            },
        },
    };
    const hostPane = createWorkspacePaneRuntime("win-host", { setDirty() {}, setTitle() {} });
    hostPane.viewport = {
        binaryFallbackPane: doc.createElement("div"),
        moveFileForm: doc.createElement("form"),
        pluginHostPane: doc.createElement("div"),
        rawTextFilePane: doc.createElement("div"),
        vaultFilePane: doc.createElement("div"),
        viewHeaderActions: doc.createElement("div"),
        viewHeaderDocMeta: doc.createElement("div"),
        viewHeaderEmptyTitle: doc.createElement("span"),
        workspaceBody: doc.createElement("div"),
        emptyState: doc.createElement("div"),
        workspaceScroll: doc.createElement("div"),
    };
    hostRuntime.windows = new Map([["win-host", hostPane]]);
    hostRuntime.getPane = (id) => (id === "win-host" ? hostPane : null);
    hostRuntime.getVisiblePanes = () => [hostPane];
    const sharedPluginFile = {
        kind: "plugin_handled",
        pluginId: "pdf",
        relativePath: "docs/a.pdf",
    };
    hostPane.activeVaultFile = sharedPluginFile;
    const hostControllers = {
        explorer: { renderFileTree() {}, syncRightPanelViews() {} },
        navigation: { openExternalVaultFile() {}, refreshHistoryButtons() {}, syncWindowShellMeta() {} },
        save: {
            setNotice(msg, tone) {
                noticeMessages.push({ msg, tone });
            },
        },
    };
    const renderer = createWorkspaceRenderer(hostRuntime, hostControllers);
    renderer.renderActiveVaultFilePane("win-host");
    renderer.renderActiveVaultFilePane("win-host");
    resolveSecondHost();
    await flushMicrotasks();
    resolveFirstHost();
    await flushMicrotasks();
    assert.equal(firstDisposed, 1, "stale overlapping plugin host mount must be disposed immediately");
    assert.equal(secondDisposed, 0, "latest plugin host mount must remain active");

    // Rejected mountPluginHostView must be caught and reported via notice without unhandled rejection.
    renderer.renderActiveVaultFilePane("win-host");
    await flushMicrotasks();
    assert.equal(
        noticeMessages.some((entry) => entry.tone === "error" && entry.msg.includes("Host mount failed")),
        true,
        "rejected mountPluginHostView must be handled cleanly"
    );
    runtime.autocomplete.dispose();
});

test("end-to-end app-base fixes: Quick Switcher shortcut guard, Search drawer unmount & caching, per-pane rename, vault close reset, scoped delete/move, and memoized window title", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const baseTransport = createFakeTransport({ includeRawTextFile: true });
    let listEntitiesPageCalls = 0;
    let subscribedHandler = null;
    const transport = {
        ...baseTransport,
        async listEntitiesPage(filter) {
            listEntitiesPageCalls += 1;
            const items = await baseTransport.listEntities(filter);
            return {
                hasMore: false,
                items,
                limit: 50,
                nextCursor: null,
                nextOffset: null,
                offset: 0,
                totalCount: items.length,
            };
        },
        subscribeEvents(handler) {
            subscribedHandler = handler;
            return () => {
                subscribedHandler = null;
            };
        },
    };
    const app = mountApp({
        autoSaveDebounceMs: 500,
        documentObject: doc,
        globalObject: { addEventListener() {}, innerHeight: 860, innerWidth: 1344, removeEventListener() {} },
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();

        // 1. Quick Switcher open blocks background Ctrl+N / Ctrl+T shortcuts while Escape still closes it.
        doc.dispatchEvent({ ctrlKey: true, key: "o", type: "keydown" });
        assert.ok(doc.getElementById("quick-switcher-input"), "Ctrl+O must open Quick Switcher dialog");
        const windowsBefore = doc.querySelectorAll('.tile-window[data-type-id="app-docs:documents"]').length;
        doc.dispatchEvent({ ctrlKey: true, key: "t", type: "keydown" });
        doc.dispatchEvent({ ctrlKey: true, key: "n", type: "keydown" });
        await flushMicrotasks();
        assert.equal(
            doc.querySelectorAll('.tile-window[data-type-id="app-docs:documents"]').length,
            windowsBefore,
            "Ctrl+T must not spawn a window or tab while Quick Switcher is open"
        );
        assert.equal(
            doc.getElementById("create-doc-drawer").hidden,
            true,
            "Ctrl+N must not open Create drawer while Quick Switcher is open"
        );
        doc.dispatchEvent({ key: "Escape", type: "keydown" });
        assert.equal(
            doc.getElementById("quick-switcher-input"),
            null,
            "Escape must dismiss the Quick Switcher modal"
        );

        // 2. Search drawer caches results across Files <-> Search switches via keep-alive, and entity open highlights active row without refetching.
        const searchTabBtn = doc.querySelector('.tile-drawer-tab[data-drawer-view-id="search"]');
        const filesTabBtn = doc.querySelector('.tile-drawer-tab[data-drawer-view-id="files"]');
        searchTabBtn.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(listEntitiesPageCalls, 1, "first Search activation fetches page 1");
        const searchDrawerContainer = doc.getElementById("search-input").parentNode;
        assert.equal(searchDrawerContainer.classList.contains("sidebar-search-pane"), true);
        assert.equal(searchDrawerContainer.dataset.appBaseDrawer, "search");

        // Opening another entity updates active row highlighting WITHOUT refetching page 1!
        const coreSearchRow = doc
            .getElementById("search-results-list")
            .querySelector(`[data-entity-id="${CORE_DESIGN_ENTITY_ID}"]`);
        assert.ok(coreSearchRow);
        coreSearchRow.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            listEntitiesPageCalls,
            1,
            "opening an entity while Search is open must update active highlight without refetching page 1"
        );
        assert.equal(coreSearchRow.classList.contains("doc-item-active"), true);

        // Switching Search -> Files hides the keep-alive Search pane and shows Files.
        filesTabBtn.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            searchDrawerContainer.hidden,
            true,
            "switching Search -> Files must hide the keep-alive Search drawer pane"
        );
        const filesDrawerPane = doc.querySelector('.tile-drawer-view-pane[data-drawer-view-id="files"]');
        assert.equal(filesDrawerPane?.hidden, false);

        // Switching back to Search with unchanged query/filter reuses cached results without another RPC!
        searchTabBtn.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(searchDrawerContainer.hidden, false);
        assert.equal(
            listEntitiesPageCalls,
            1,
            "re-activating Search with unchanged query/filter must render cached searchResults"
        );
        assert.ok(
            doc.getElementById("search-results-list").querySelectorAll(".doc-item").length >= 2,
            "cached search results must render into remounted Search drawer"
        );
        filesTabBtn.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        // 3. Per-pane inline rename only renders rename input in the target window, not in sibling window.
        doc.getElementById("split-viewport-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const winTwo = doc.querySelectorAll(".tile-window")[1];
        const winTwoId = winTwo.dataset.windowId;
        const winTwoEl = (id) => doc.getElementById(`${winTwoId}-${id}`);
        winTwo.querySelector(".tile-window-left-toggle").dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const winOneWelcomeItem = doc
            .getElementById("document-list")
            .querySelector(`[data-entity-id="${WELCOME_ENTITY_ID}"]`);
        winOneWelcomeItem.dispatchEvent({ clientX: 80, clientY: 120, type: "contextmenu" });
        doc.body
            .querySelector(".context-menu")
            .querySelectorAll(".context-menu-item")
            .find((item) => item.textContent === "Rename")
            .dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.ok(
            doc.getElementById("document-list").querySelector(".tree-rename-input"),
            "Window 1 must render inline rename input"
        );
        assert.equal(
            winTwoEl("document-list").querySelector(".tree-rename-input"),
            null,
            "Window 2 must NOT render rename input when Window 1 is renaming"
        );
        // Cancel rename before proceeding.
        doc.getElementById("document-list").querySelector(".tree-rename-input").dispatchEvent({
            key: "Escape",
            type: "keydown",
        });

        // 4. Unsaved Raw .txt buffer in Window 2 survives moving an unrelated file in Window 1 AND per-keystroke Raw input skips redundant title rewrites!
        expandFileTreeFolder(winTwoEl("document-list"), "scratch");
        const winTwoTxtItem = winTwoEl("document-list")
            .querySelectorAll(".tree-file-item")
            .find((item) => item.dataset.vaultFilePath === "scratch/notes.txt");
        assert.ok(winTwoTxtItem);
        winTwoTxtItem.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const winTwoTxtArea = winTwoEl("raw-text-file-pane").querySelector("textarea");
        const winTwoTitleEl = winTwo.querySelector(".tile-window-title");
        let winTwoTitleWrites = 0;
        let currentWinTwoTitle = winTwoTitleEl.textContent;
        Object.defineProperty(winTwoTitleEl, "textContent", {
            configurable: true,
            get: () => currentWinTwoTitle,
            set: (value) => {
                winTwoTitleWrites += 1;
                currentWinTwoTitle = String(value);
            },
        });
        winTwoTxtArea.value = "Unsaved raw text buffer in Window 2";
        winTwoTxtArea.dispatchEvent({ type: "input" });
        winTwoTxtArea.value = "Unsaved raw text buffer in Window 2 still editing";
        winTwoTxtArea.dispatchEvent({ type: "input" });
        assert.equal(
            winTwoTitleWrites,
            0,
            "per-keystroke input must memoize Window Shell title and avoid rewriting unchanged title text"
        );

        // Move Welcome.nom in Window 1 -> Window 2's unsaved raw text buffer must remain untouched!
        const winOneMoveItem = doc
            .getElementById("document-list")
            .querySelector(`[data-entity-id="${WELCOME_ENTITY_ID}"]`);
        winOneMoveItem.dispatchEvent({ clientX: 80, clientY: 120, type: "contextmenu" });
        doc.body
            .querySelector(".context-menu")
            .querySelectorAll(".context-menu-item")
            .find((item) => item.textContent === "Rename")
            .dispatchEvent({ type: "click" });
        const renameInput = doc.getElementById("document-list").querySelector(".tree-rename-input");
        renameInput.value = "Welcome Renamed";
        renameInput.dispatchEvent({ key: "Enter", type: "keydown" });
        await flushMicrotasks();
        assert.equal(
            winTwoEl("raw-text-file-pane").querySelector("textarea").value,
            "Unsaved raw text buffer in Window 2 still editing",
            "moving/renaming an unrelated file in Window 1 must not clobber Window 2's unsaved .txt buffer"
        );

        // 5. Deleting an entity open ONLY in a sibling window does not reload Window 1 or hide its delete confirm UI.
        expandFileTreeFolder(doc, "templates");
        const templateItem = doc
            .getElementById("document-list")
            .querySelector(`[data-entity-id="${TASK_TEMPLATE_ENTITY_ID}"]`);
        templateItem.dispatchEvent({ button: 1, type: "auxclick" });
        await flushMicrotasks();
        const winThree = doc.querySelectorAll('.tile-window[data-type-id="app-docs:documents"]')[2];
        assert.ok(winThree, "Middle-click must open Task Template in a third window");
        assert.equal(doc.getElementById("doc-id-badge").textContent, CORE_DESIGN_ENTITY_ID);
        doc.getElementById("delete-doc-button").dispatchEvent({ type: "click" });
        assert.equal(doc.getElementById("delete-confirm-group").hidden, false);

        const winOneCardBeforeDelete = doc.getElementById("display-blocks").querySelector(".block-card");
        const templateTreeBtn = doc
            .getElementById("document-list")
            .querySelector(`[data-entity-id="${TASK_TEMPLATE_ENTITY_ID}"]`);
        templateTreeBtn.dispatchEvent({ clientX: 80, clientY: 160, type: "contextmenu" });
        doc.body
            .querySelector(".context-menu")
            .querySelectorAll(".context-menu-item")
            .find((item) => item.textContent === "Delete")
            .dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const confirmDeleteDialogBtn = doc.body.querySelector('[data-shell-dialog-confirm="true"]');
        assert.ok(confirmDeleteDialogBtn, "file tree Delete must require confirmation dialog");
        confirmDeleteDialogBtn.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        assert.equal(
            doc.getElementById(`${winThree.dataset.windowId}-empty-state`).hidden,
            false,
            "window viewing the deleted entity must clear to empty state"
        );
        assert.equal(
            doc.getElementById("delete-confirm-group").hidden,
            false,
            "deleting an unrelated entity must not hide Window 1's active delete confirmation"
        );
        assert.equal(
            doc.getElementById("display-blocks").querySelector(".block-card") ===
                winOneCardBeforeDelete,
            true,
            "deleting an entity open only in a sibling window must not reload Window 1"
        );

        // 6. Vault close clears searchQuery, searchResults, and mounted Search / Right drawer DOM.
        searchTabBtn.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        doc.getElementById("search-input").value = "Core";
        doc.getElementById("search-input").dispatchEvent({ type: "input" });
        doc.querySelector(".tile-window-right-toggle").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        subscribedHandler({
            event: { type: "vault_closed" },
            seq: 99,
            source: "ui",
            vaultEpoch: 2,
        });
        await flushMicrotasks();
        assert.equal(doc.getElementById("search-input").value, "", "vault close must clear search input");
        assert.equal(
            doc.getElementById("search-results-list").querySelectorAll(".doc-item").length,
            0,
            "vault close must clear mounted Search results DOM"
        );
        assert.equal(
            doc.getElementById("backlinks-count").textContent,
            "0",
            "vault close must reset Right drawer counts"
        );
    } finally {
        app.dispose();
    }
});

test("folder rename rekeys DocumentStore, pluginHostRenderSeq disposes stale hosts and catches errors, and restore queries mounted Search drawer", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const listeners = new Map();
    const notices = [];
    const mountRequests = [];

    const runtime = createWorkspaceRuntime({
        documentObject: doc,
        globalObject: globalThis,
        plugin: { id: "app-base" },
        shell: {
            createIcon: () => doc.createElement("span"),
            emit: () => {},
            fileViews: {
                mountPluginHostView: (_container, file) =>
                    new Promise((resolve, reject) => {
                        mountRequests.push({ file, reject, resolve });
                    }),
            },
            getFocusedWindowId: () => "win-1",
            isContextMenuOpen: () => false,
            isModalOpen: () => false,
            isNodeInContextMenu: () => false,
            notify: () => {},
            on: (eventName, handler) => {
                if (!listeners.has(eventName)) {
                    listeners.set(eventName, new Set());
                }
                listeners.get(eventName).add(handler);
                return () => listeners.get(eventName)?.delete(handler);
            },
        },
        transport: {},
    });

    const pane = createWorkspacePaneRuntime("win-1");
    pane.viewport = {
        binaryFallbackPane: doc.createElement("div"),
        emptyState: doc.createElement("div"),
        moveFileForm: doc.createElement("form"),
        pluginHostPane: doc.createElement("div"),
        rawTextFilePane: doc.createElement("div"),
        vaultFilePane: doc.createElement("div"),
        viewHeaderActions: doc.createElement("div"),
        viewHeaderDocMeta: doc.createElement("div"),
        viewHeaderEmptyTitle: doc.createElement("span"),
        workspaceBody: doc.createElement("div"),
        workspaceScroll: doc.createElement("div"),
    };
    pane.drawers.search = {
        searchInput: doc.createElement("input"),
        searchResultsList: doc.createElement("div"),
    };
    runtime.windows.set("win-1", pane);
    ensureWindowPane(runtime.state.workspace, "win-1");

    let searchQueries = 0;
    const controllers = {
        conflict: {
            closeActiveDialog: () => {},
            refreshSyncConflicts: () => Promise.resolve(),
            syncIndicators: () => {},
        },
        explorer: {
            applySearchAndFilter: async () => {
                searchQueries += 1;
            },
            closeQuickSwitcher: () => {},
            rebuildLookupAndSelectors: () => {},
            renderFileTree: () => {},
            syncRightPanelViews: () => {},
            syncSearchFilters: () => {},
        },
        inline: { clearPendingInlineBlur: () => {} },
        navigation: {
            loadActiveViewFromBackend: async () => {},
            refreshHistoryButtons: () => {},
            syncWindowShellMeta: () => {},
        },
        reactive: {
            applyVaultSnapshot: async () => {},
            clearReactiveRefreshTimer: () => {},
            hideExternalChangeBanner: () => {},
        },
        renderer: null,
        save: {
            applyEditorConfig: () => {},
            clearAutoSaveTimer: () => {},
            clearRawValidationTimer: () => {},
            refreshActiveSchema: async () => {},
            refreshEditorConfig: async () => {},
            setNotice: (message, tone) => notices.push({ message, tone }),
        },
    };
    const renderer = createWorkspaceRenderer(runtime, controllers);
    controllers.renderer = renderer;
    const reactive = createReactiveSyncController(runtime, controllers);

    // 1. Overlapping mountPluginHostView disposes stale host and catches rejections without unhandled rejection.
    const fileOne = { kind: "plugin_handled", relativePath: "notes/a.pdf" };
    const fileTwo = { kind: "plugin_handled", relativePath: "notes/b.pdf" };
    pane.activeVaultFile = fileOne;
    renderer.renderActiveVaultFilePane("win-1");
    pane.activeVaultFile = fileTwo;
    renderer.renderActiveVaultFilePane("win-1");
    assert.equal(mountRequests.length, 2);

    let staleDisposed = 0;
    let activeDisposed = 0;
    mountRequests[0].resolve({ dispose: () => (staleDisposed += 1) });
    mountRequests[1].resolve({ dispose: () => (activeDisposed += 1) });
    await flushMicrotasks();
    assert.equal(staleDisposed, 1, "stale overlapping plugin host mount must be disposed immediately");
    assert.equal(activeDisposed, 0, "current plugin host must stay mounted");

    const fileThree = { kind: "plugin_handled", relativePath: "notes/broken.pdf" };
    pane.activeVaultFile = fileThree;
    renderer.renderActiveVaultFilePane("win-1");
    assert.equal(activeDisposed, 1, "previous plugin host must dispose when switching files");
    mountRequests[2].reject(new Error("Plugin view exploded"));
    await flushMicrotasks();
    assert.ok(
        notices.some((entry) => entry.tone === "error" && entry.message.includes("Plugin view exploded")),
        "rejected mountPluginHostView must surface error notice cleanly"
    );

    // 2. core:folder:renamed rekeys pane.document in DocumentStore so old path is removed and new path resolves.
    const disposers = [];
    registerCoreEventHandlers(runtime, controllers, disposers);
    runtime.state.vaultFolders = ["notes"];
    runtime.state.vaultFiles = [
        {
            extension: "txt",
            folderPath: "notes",
            isNom: false,
            relativePath: "notes/readme.txt",
            sizeBytes: 5,
        },
    ];
    const { instance: sharedDoc } = runtime.documentStore.acquire({
        kind: "raw_text",
        relativePath: "notes/readme.txt",
    });
    sharedDoc.updateMetadata({
        relativePath: "notes/readme.txt",
        vaultFile: { content: "hello", kind: "raw_text", relativePath: "notes/readme.txt", sizeBytes: 5 },
    });
    attachPaneToDocument(runtime, controllers, pane, sharedDoc);
    assert.equal(runtime.documentStore.findByPath("notes/readme.txt") === sharedDoc, true);

    for (const handler of listeners.get("core:folder:renamed") ?? []) {
        handler({
            event: { newRelativePath: "archive", oldRelativePath: "notes", type: "folder_renamed" },
            source: "mcp",
        });
    }
    assert.equal(
        runtime.documentStore.findByPath("notes/readme.txt"),
        null,
        "folder rename must unindex old relative path from DocumentStore"
    );
    assert.equal(
        runtime.documentStore.findByPath("archive/readme.txt") === sharedDoc,
        true,
        "folder rename must rekey DocumentStore under new relative path"
    );

    // 3. restoreSavedWorkspaceState triggers applySearchAndFilter when a pane has a mounted Search drawer.
    runtime.state.vaultFiles = [
        {
            extension: "txt",
            folderPath: "archive",
            isNom: false,
            relativePath: "archive/readme.txt",
            sizeBytes: 5,
        },
    ];
    searchQueries = 0;
    const restored = await reactive.restoreSavedWorkspaceState({
        data: {
            expandedFolders: [],
            explorer: { filterDirective: "all", searchQuery: "readme" },
            windows: {
                "win-1": {
                    rightPanelFilters: { backlinks: "", outgoing: "", outline: "" },
                    view: {
                        editMode: false,
                        kind: "vault_file",
                        rawMode: false,
                        scrollTop: 0,
                        vaultFilePath: "archive/readme.txt",
                    },
                },
            },
        },
        version: APP_BASE_STATE_VERSION,
    });
    assert.equal(restored, true);
    assert.equal(
        searchQueries,
        1,
        "restoreSavedWorkspaceState must run applySearchAndFilter once when a Search drawer is mounted"
    );

    for (const dispose of disposers) {
        dispose();
    }
    reactive.clearReactiveRefreshTimer();
    resetPaneRuntimeState(pane);
    runtime.documentStore.closeAll();

    // 4. scheduleReactiveSync must not arm timers after runtime disposal.
    runtime.disposed = true;
    scheduleReactiveSync(runtime, controllers, {
        fullCatalogResync: true,
        refreshActiveEntity: true,
    });
    assert.equal(
        runtime.state.reactiveRefreshTimerId,
        null,
        "scheduleReactiveSync must be a no-op once runtime.disposed is true"
    );
});

test("non-.nom file context menu, middle-click, Quick Switcher Ctrl+Enter open new tiled windows and Ctrl+T/W tab shortcuts are removed", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const baseTransport = createFakeTransport();
    const openVaultFileCalls = [];
    const transport = {
        ...baseTransport,
        async listVaultFiles() {
            const baseFiles = await baseTransport.listVaultFiles();
            return [
                ...baseFiles,
                {
                    entityDirective: null,
                    entityId: null,
                    fileName: "scratch.txt",
                    isNom: false,
                    relativePath: "notes/scratch.txt",
                    sizeBytes: 12,
                },
            ];
        },
        async openVaultFile(relativePath) {
            openVaultFileCalls.push(relativePath);
            if (relativePath === "notes/scratch.txt") {
                return {
                    content: "Hello window",
                    fileName: "scratch.txt",
                    folderPath: "notes",
                    kind: "raw_text",
                    relativePath: "notes/scratch.txt",
                    revision: "rev-scratch-1",
                    sizeBytes: 12,
                };
            }
            return baseTransport.openVaultFile(relativePath);
        },
    };
    const app = mountApp({ documentObject, transport });

    try {
        await app.ready;
        await flushMicrotasks();

        // 1. Ctrl+T and Ctrl+W no longer trigger internal tab actions in app-base.
        const ctrlT = documentObject.dispatchEvent({ ctrlKey: true, key: "t", type: "keydown" });
        const ctrlW = documentObject.dispatchEvent({ ctrlKey: true, key: "w", type: "keydown" });
        assert.equal(ctrlT.defaultPrevented, false, "Ctrl+T must not be hijacked as New tab");
        assert.equal(ctrlW.defaultPrevented, false, "Ctrl+W must not be hijacked as Close tab");
        assert.equal(
            documentObject.querySelectorAll('.tile-window[data-type-id="app-docs:documents"]').length,
            1
        );

        // 2. Right-click on non-.nom vault file exposes Open in new window + Open to the right (no Open in new tab).
        expandFileTreeFolder(documentObject, "notes");
        const vaultFileButton = documentObject
            .getElementById("document-list")
            .querySelectorAll(".tree-file-item")
            .find((button) => button.dataset.vaultFilePath === "notes/scratch.txt");
        assert.ok(vaultFileButton, "scratch.txt must render in the file tree");
        vaultFileButton.dispatchEvent({ clientX: 160, clientY: 220, type: "contextmenu" });
        const menu = documentObject.body.querySelector(".context-menu");
        const vaultMenuLabels = menu
            .querySelectorAll(".context-menu-item")
            .map((item) => item.textContent);
        assert.ok(vaultMenuLabels.includes("Open"));
        assert.ok(vaultMenuLabels.includes("Open in new window"));
        assert.ok(vaultMenuLabels.includes("Open to the right"));
        assert.equal(vaultMenuLabels.includes("Open in new tab"), false);

        menu.querySelectorAll(".context-menu-item")
            .find((item) => item.textContent === "Open in new window")
            .dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const afterVaultOpen = documentObject.querySelectorAll(
            '.tile-window[data-type-id="app-docs:documents"]'
        );
        assert.equal(afterVaultOpen.length, 2, "Open in new window must spawn a second tiled window");
        assert.deepEqual(
            openVaultFileCalls,
            ["notes/scratch.txt"],
            "Preloaded vault file seed must avoid double-fetching openVaultFile"
        );
        assert.equal(afterVaultOpen[1].querySelector(".tile-window-title")?.textContent, "scratch");
        const spawnedWinId = afterVaultOpen[1].dataset.windowId;
        assert.equal(
            documentObject.getElementById(`${spawnedWinId}-vault-file-pane`).querySelector("textarea")
                ?.value,
            "Hello window"
        );

        // 3. Middle-click on a .nom file tree item opens a new tiled window.
        expandFileTreeFolder(documentObject, "projects");
        const coreButton = documentObject
            .getElementById("document-list")
            .querySelectorAll(".tree-file-item")
            .find((button) => button.dataset.entityId === CORE_DESIGN_ENTITY_ID);
        coreButton.dispatchEvent({ button: 1, type: "auxclick" });
        await flushMicrotasks();
        const afterAuxClick = documentObject.querySelectorAll(
            '.tile-window[data-type-id="app-docs:documents"]'
        );
        assert.equal(afterAuxClick.length, 3, "Middle-click on file tree must spawn a new tiled window");
        const auxWinId = afterAuxClick[2].dataset.windowId;
        assert.equal(
            documentObject.getElementById(`${auxWinId}-doc-id-badge`).textContent,
            CORE_DESIGN_ENTITY_ID
        );

        // 4. Quick Switcher Ctrl+Enter opens the selected document in a new tiled window.
        documentObject.dispatchEvent({ ctrlKey: true, key: "o", type: "keydown" });
        const switcherInput = documentObject.getElementById("quick-switcher-input");
        switcherInput.value = "Core architecture";
        switcherInput.dispatchEvent({ type: "input" });
        switcherInput.dispatchEvent({ ctrlKey: true, key: "Enter", type: "keydown" });
        await flushMicrotasks();
        const afterQuickSwitcher = documentObject.querySelectorAll(
            '.tile-window[data-type-id="app-docs:documents"]'
        );
        assert.equal(
            afterQuickSwitcher.length,
            4,
            "Quick Switcher Ctrl+Enter must spawn a new tiled window"
        );
    } finally {
        app.dispose();
    }
});

test("hidden tile visibility defers getEntity refreshes until visible, activate().trimMemory() clears caches & forwards to custom blocks, and remoteEntityBlocksCache enforces LRU + eviction", async (t) => {
    // 1. LRU bound (64) and recency promotion on remoteEntityBlocksCache.
    const lruCache = new Map();
    assert.equal(MAX_REMOTE_ENTITY_BLOCKS_CACHE, 64);
    for (let index = 0; index < MAX_REMOTE_ENTITY_BLOCKS_CACHE; index += 1) {
        setCachedRemoteEntityBlocks(lruCache, `ent-${index}`, [{ directive: "text", id: `b${index}` }]);
    }
    assert.equal(lruCache.size, 64);
    // Touch ent-0 so ent-1 becomes the least recently used entry.
    assert.equal(getCachedRemoteEntityBlocks(lruCache, "ent-0")?.[0]?.id, "b0");
    setCachedRemoteEntityBlocks(lruCache, "ent-64", [{ directive: "text", id: "b64" }]);
    assert.equal(lruCache.size, 64);
    assert.equal(getCachedRemoteEntityBlocks(lruCache, "ent-1"), null, "LRU entry ent-1 must evict at >64");
    assert.equal(getCachedRemoteEntityBlocks(lruCache, "ent-0")?.[0]?.id, "b0", "touched ent-0 must stay cached");

    // 2. Hidden pane defers getEntity in refreshActiveEntityLinks and flushes once when visible again.
    const doc = createMockDocumentFromIndexHtml();
    const baseTransport = createFakeTransport();
    let getEntityCalls = 0;
    const transport = {
        ...baseTransport,
        async getEntity(entityId) {
            getEntityCalls += 1;
            return baseTransport.getEntity(entityId);
        },
    };
    const app = mountApp({ documentObject: doc, transport });
    t.after(() => app.dispose());
    await app.ready;
    await flushMicrotasks();

    const firstWin = doc.querySelector('.tile-window[data-type-id="app-docs:documents"]');
    const contentHost = firstWin?.querySelector(".tile-window-surface") ?? null;
    assert.equal(Boolean(contentHost), true);

    const callsBeforeHidden = getEntityCalls;
    contentHost.dispatchEvent({ bubbles: true, detail: { hidden: true }, type: "stratomicon:tile-visibility" });
    await flushMicrotasks();

    // Emit external entity update on a DIFFERENT entity to trigger refreshActiveEntityLinks.
    const pane = createWorkspacePaneRuntime("win-hidden-unit");
    pane.isTileHidden = true;
    pane.activeDetail = await baseTransport.getEntity(WELCOME_ENTITY_ID);
    let unitGetEntityCount = 0;
    let unitRightPanelSyncs = 0;
    const unitRuntime = /** @type {any} */ ({
        disposed: false,
        getPane: () => pane,
        getVisiblePanes: () => [pane],
        state: {
            inFlightSavePromise: null,
            remoteEntityBlocksCache: new Map([["e1", [{ id: "b1" }]]]),
            vaultGeneration: 1,
        },
        transport: {
            async getEntity() {
                unitGetEntityCount += 1;
                return pane.activeDetail;
            },
        },
    });
    const unitControllers = /** @type {any} */ ({
        explorer: {
            syncRightPanelViews() {
                unitRightPanelSyncs += 1;
            },
        },
    });
    await refreshActiveEntityLinks(unitRuntime, unitControllers);
    assert.equal(unitGetEntityCount, 0, "hidden pane must defer getEntity during refreshActiveEntityLinks");
    assert.equal(pane.pendingHiddenLinksRefresh, true, "hidden pane must record pendingHiddenLinksRefresh");
    assert.equal(unitRightPanelSyncs, 0);

    pane.isTileHidden = false;
    await refreshActiveEntityLinks(unitRuntime, unitControllers, pane.paneId);
    assert.equal(unitGetEntityCount, 1, "restored visible pane must flush deferred getEntity once");
    assert.equal(pane.pendingHiddenLinksRefresh, false);
    assert.equal(unitRightPanelSyncs, 1);
    assert.equal(getEntityCalls, callsBeforeHidden);

    // 3. Direct activate() check: trimMemory() clears hover-preview cache, remoteEntityBlocksCache,
    //    calls thumbnails.trimMemory(), forwards to mounted custom block elements, and applyVaultSnapshot clears cache.
    const eventListeners = new Map();
    const registeredWindowTypes = new Map();
    let thumbnailsTrimmed = 0;
    let blockTrimCalls = 0;
    let hostTrimCalls = 0;
    const fakeTransport = createFakeTransport();
    const mockShell = /** @type {any} */ ({
        clipboard: {
            registerAction: () => () => {},
            resolvePasteMenuSync: () => [],
        },
        createIcon: () => doc.createElement("span"),
        emit: () => {},
        focusWindow: () => {},
        getFocusedWindowId: () => "win-trim-1",
        getVaultSnapshot: () => null,
        isContextMenuOpen: () => false,
        isModalOpen: () => false,
        isNodeInContextMenu: () => false,
        mountDrawerSlot: () => () => {},
        mountSettingsSlot: () => () => {},
        mountSlot: () => () => {},
        mountWindowSlot: () => () => {},
        notify: () => {},
        on: (topic, handler) => {
            if (!eventListeners.has(topic)) {
                eventListeners.set(topic, new Set());
            }
            eventListeners.get(topic).add(handler);
            return () => eventListeners.get(topic)?.delete(handler);
        },
        registerCommand: () => () => {},
        registerDrawerView: () => () => {},
        registerSettingsPanel: () => () => {},
        registerWindowType: (typeId, def) => {
            registeredWindowTypes.set(typeId, def);
            return () => registeredWindowTypes.delete(typeId);
        },
        showContextMenu: () => {},
        showDialog: () => ({ close() {} }),
    });
    const activation = appBasePluginModule.activate(
        /** @type {any} */ ({
            documentObject: doc,
            files: null,
            globalObject: { addEventListener() {}, innerHeight: 800, innerWidth: 1200, removeEventListener() {} },
            log: { error() {}, info() {}, warn() {} },
            plugin: { id: "app-docs" },
            shell: mockShell,
            thumbnails: {
                bindImage: () => ({ dispose() {} }),
                invalidateFile: () => {},
                trimMemory: () => {
                    thumbnailsTrimmed += 1;
                },
            },
            transport: fakeTransport,
            ui: STRATOMICON_UI,
        })
    );
    t.after(() => activation.dispose());
    assert.equal(typeof activation.trimMemory, "function", "activate() must return trimMemory()");

    // Verify mounted custom block trimMemory forwarding through display_view + activate().trimMemory().
    const { renderDisplayWorkspace } = await import("../../plugins/core/app-docs/ui/display_view.js");
    const blocksContainer = doc.createElement("div");
    const titleContainer = doc.createElement("div");
    const blockMountEl = doc.createElement("div");
    /** @type {any} */ (blockMountEl).trimMemory = () => {
        blockTrimCalls += 1;
    };
    const welcomeDetailForTrim = await fakeTransport.getEntity(WELCOME_ENTITY_ID);
    const displayView = renderDisplayWorkspace(
        { blocksContainer, titleContainer },
        welcomeDetailForTrim,
        welcomeDetailForTrim.file,
        /** @type {any} */ ({
            editingTarget: null,
            highlightedBlockId: null,
            nomViews: {
                resolveBlockHandler: () => ({ pluginId: "test-media" }),
                resolveEntityHandler: () => null,
                async mountBlockView() {
                    return {
                        dispose() {},
                        element: blockMountEl,
                        trimMemory() {
                            hostTrimCalls += 1;
                        },
                    };
                },
            },
            readOnly: true,
        }),
        new Map(),
        /** @type {any} */ ({
            onNavigateLink: () => {},
        })
    );
    await displayView.ready;
    displayView.trimMemory();
    assert.equal(blockTrimCalls >= 1, true, "displayView.trimMemory must forward to mounted block element trimMemory()");
    assert.equal(hostTrimCalls >= 1, true, "displayView.trimMemory must forward to mounted handle trimMemory()");
    displayView.dispose();

    activation.trimMemory();
    assert.equal(thumbnailsTrimmed, 1, "activate().trimMemory() must forward to context.thumbnails.trimMemory()");

    // 4. applyVaultSnapshot and core:entity:updated / core:entity:deleted evict remoteEntityBlocksCache.
    const cacheRuntime = createWorkspaceRuntime(
        /** @type {any} */ ({
            documentObject: doc,
            globalObject: { addEventListener() {}, innerHeight: 800, innerWidth: 1200, removeEventListener() {} },
            plugin: { id: "app-docs" },
            shell: mockShell,
            transport: fakeTransport,
        })
    );
    setCachedRemoteEntityBlocks(cacheRuntime.remoteEntityBlocksCache, WELCOME_ENTITY_ID, [{ id: "b1" }]);
    setCachedRemoteEntityBlocks(cacheRuntime.remoteEntityBlocksCache, CORE_DESIGN_ENTITY_ID, [{ id: "b2" }]);
    const noopControllers = /** @type {any} */ ({
        conflict: { closeActiveDialog() {}, refreshSyncConflicts: async () => {}, syncIndicators() {} },
        explorer: {
            applySearchAndFilter: async () => {},
            closeQuickSwitcher() {},
            rebuildLookupAndSelectors() {},
            renderFileTree() {},
            syncRightPanelViews() {},
            syncSearchFilters() {},
        },
        inline: { clearPendingInlineBlur() {} },
        navigation: {
            loadActiveViewFromBackend: async () => {},
            refreshHistoryButtons() {},
            syncWindowShellMeta() {},
        },
        reactive: {
            applyVaultSnapshot: async () => {},
            clearReactiveRefreshTimer() {},
            hideExternalChangeBanner() {},
        },
        renderer: { renderActiveWorkspace() {} },
        save: {
            applyEditorConfig() {},
            clearAutoSaveTimer() {},
            clearRawValidationTimer() {},
            refreshActiveSchema: async () => {},
            refreshEditorConfig: async () => {},
            refreshHistoryConfig: async () => {},
            setNotice() {},
        },
    });
    const cacheDisposers = [];
    registerCoreEventHandlers(cacheRuntime, noopControllers, cacheDisposers);
    t.after(() => {
        for (const fn of cacheDisposers) {
            fn();
        }
    });
    for (const handler of eventListeners.get("core:entity:updated") ?? []) {
        handler({
            event: { entityId: WELCOME_ENTITY_ID, relativePath: "Welcome.nom", revision: "rev-2", type: "entity_updated" },
            source: "mcp",
        });
    }
    assert.equal(
        cacheRuntime.remoteEntityBlocksCache.has(WELCOME_ENTITY_ID),
        false,
        "core:entity:updated must evict entityId from remoteEntityBlocksCache"
    );
    assert.equal(
        cacheRuntime.remoteEntityBlocksCache.has(CORE_DESIGN_ENTITY_ID),
        true,
        "core:entity:updated must not evict unrelated cached entities"
    );

    const cacheReactive = createReactiveSyncController(cacheRuntime, noopControllers);
    await cacheReactive.applyVaultSnapshot({
        entities: [],
        files: [],
        folders: [],
        stats: { blockCount: 0, brokenLinkCount: 0, entityCount: 0, entityCountsByDirective: {}, linkCount: 0 },
        vaultPath: "/tmp/vault-b",
    });
    assert.equal(
        cacheRuntime.remoteEntityBlocksCache.size,
        0,
        "applyVaultSnapshot (Vault A -> Vault B) must clear remoteEntityBlocksCache completely"
    );
    cacheReactive.clearReactiveRefreshTimer();
});

test("DEFAULT_HISTORY_CONFIG matches Rust defaults (30d, 50 entries, 64 MiB), editor_settings_view renders via context.ui.components, and header actions fall back gracefully without windowShell", () => {
    assert.deepEqual(DEFAULT_HISTORY_CONFIG, {
        enabled: true,
        maxAgeDays: 30,
        maxEntriesPerDocument: 50,
        maxTotalBytes: 64 * 1024 * 1024,
    });

    const doc = createMockDocumentFromIndexHtml();
    const ui = STRATOMICON_UI;
    const host = doc.createElement("div");
    const dom = buildEditorSettingsDom(doc, ui);
    host.appendChild(dom.fragment);

    assert.equal(host.querySelectorAll(".skit-section").length >= 3, true, "must use createSection");
    assert.equal(host.querySelectorAll(".skit-toggle").length >= 4, true, "must use createToggle");
    assert.equal(host.querySelectorAll(".skit-field").length >= 7, true, "must use createField");
    assert.equal(host.querySelectorAll(".skit-input").length >= 3, true, "must use createInput");
    assert.equal(host.querySelectorAll(".skit-select").length >= 1, true, "must use createSelect");
    assert.equal(host.querySelectorAll(".skit-badge").length >= 2, true, "must use createBadge");
    assert.equal(dom.historyAgeDaysInput.value, "30");
    assert.equal(dom.historyMaxEntriesInput.value, "50");
    assert.equal(dom.historyMaxTotalMbInput.value, "64");
    assert.equal(dom.autoFormatCheckbox.id, "settings-editor-auto-format");
    assert.equal(dom.autoFormatCheckbox.checked, true);

    // Clicking the skit-toggle button updates .checked and emits change cleanly.
    let changeEvents = 0;
    dom.autoFormatCheckbox.addEventListener("change", () => {
        changeEvents += 1;
    });
    dom.autoFormatCheckbox.dispatchEvent({ type: "click" });
    assert.equal(dom.autoFormatCheckbox.checked, false);
    assert.equal(changeEvents, 1);

    // Standalone header actions fallback when windowShell is absent must keep nav/pane actions visible in-pane.
    const standalonePane = createWorkspacePaneRuntime("win-standalone");
    standalonePane.viewport = buildViewportDom(
        doc,
        doc.createElement("div"),
        () => doc.createElement("span"),
        "win-standalone"
    );
    standalonePane.windowShell = null;
    syncWindowShellHeaderActions(standalonePane);
    assert.equal(standalonePane.headerActionsPromoted, false);
    assert.equal(standalonePane.viewport.historyGroup.hidden, false);
    assert.equal(standalonePane.viewport.viewHeaderPaneActions.hidden, false);
    assert.equal(standalonePane.viewport.viewHeader.classList.contains("view-header-promoted"), false);
});

test("logDocsDiagnostic and catch paths emit structured secret-free diagnostics for load, file action, conflict, external reload, and template apply failures", async () => {
    const capturedLogs = [];
    const mockLog = {
        error(event, meta, message) {
            capturedLogs.push({ event, level: "error", message, meta });
        },
        info(event, meta, message) {
            capturedLogs.push({ event, level: "info", message, meta });
        },
        warn(event, meta, message) {
            capturedLogs.push({ event, level: "warn", message, meta });
        },
    };

    // 1. Direct secret redaction + allowlist check on logDocsDiagnostic.
    const baseRuntime = /** @type {any} */ ({
        disposed: false,
        log: mockLog,
        state: {
            allEntities: [],
            entityLookup: new Map(),
            entityPathLookup: new Map(),
            entityRevisions: new Map(),
            expandedFolders: new Set(),
            vaultFiles: [],
            vaultFolders: [],
            vaultGeneration: 1,
        },
    });
    logDocsDiagnostic(
        baseRuntime,
        "error",
        "docs.unit_probe",
        new Error("Authorization: Bearer super-secret-token\nfailed"),
        {
            action: "probe",
            body: "PRIVATE DOCUMENT CONTENT MUST NOT APPEAR",
            entityId: WELCOME_ENTITY_ID,
            password: "never-log-password",
            relativePath: "notes/Secret.nom",
        }
    );
    assert.equal(capturedLogs.length, 1);
    assert.equal(capturedLogs[0].event, "docs.unit_probe");
    assert.equal(capturedLogs[0].meta.entityId, WELCOME_ENTITY_ID);
    assert.equal(capturedLogs[0].meta.action, "probe");
    assert.equal("body" in capturedLogs[0].meta, false, "unallowlisted body field must be stripped");
    assert.equal("password" in capturedLogs[0].meta, false, "unallowlisted password field must be stripped");
    assert.equal(
        String(capturedLogs[0].meta.errorMessage).includes("super-secret-token"),
        false,
        "Bearer tokens must be redacted from errorMessage"
    );

    const noopControllers = /** @type {any} */ ({
        explorer: {
            rebuildLookupAndSelectors() {},
            renderFileTree() {},
            syncRightPanelViews() {},
        },
        navigation: {
            openEntityInNewWindow() {},
            syncWindowShellMeta() {},
        },
        reactive: { hideExternalChangeBanner() {} },
        renderer: {
            disposeActiveDisplayView() {},
            renderActiveVaultFilePane() {},
            renderActiveWorkspace() {},
        },
        save: {
            clearAutoSaveTimer() {},
            clearRawValidationTimer() {},
            ensureActiveChangesSaved: async () => true,
            refreshCatalogAndStats: async () => {},
            saveStructuredEntity: async () => {
                throw new Error("Template save exploded");
            },
            setNotice() {},
        },
    });

    // 2. pane_loader.js -> docs.load_failed
    const loaderPane = createWorkspacePaneRuntime("win-log-1");
    const loaderRuntime = /** @type {any} */ ({
        ...baseRuntime,
        autocomplete: { close() {} },
        getPane: () => loaderPane,
        shell: { focusWindow() {}, openVaultFile: async () => false },
        transport: {
            openVaultFile: async () => {
                throw new Error("Disk read failed");
            },
        },
        windows: new Map([["win-log-1", loaderPane]]),
    });
    await openVaultFileByPath(loaderRuntime, noopControllers, "notes/Broken.nom", { paneId: "win-log-1" });
    assert.equal(
        capturedLogs.some((entry) => entry.event === "docs.load_failed"),
        true,
        "pane_loader catch must emit docs.load_failed"
    );

    // 3. file_actions.js -> docs.file_action_failed
    const fileActionRuntime = /** @type {any} */ ({
        ...baseRuntime,
        filesApi: {
            copyFolder: async () => {
                throw new Error("Permission denied");
            },
        },
        state: {
            ...baseRuntime.state,
            isCommittingRename: false,
            vaultFolders: ["protected"],
        },
    });
    const copiedFolder = await copyFolderToFolder(fileActionRuntime, noopControllers, "protected", "");
    assert.equal(copiedFolder, false);
    assert.equal(
        capturedLogs.some((entry) => entry.event === "docs.file_action_failed"),
        true,
        "file_actions catch must emit docs.file_action_failed"
    );

    // 4. conflict_controller.js -> docs.conflict_failed
    const conflictDoc = /** @type {any} */ ({
        key: `entity:${WELCOME_ENTITY_ID}`,
        loadSeq: 0,
        state: {
            entityId: WELCOME_ENTITY_ID,
            kind: "nom_entity",
            relativePath: "Welcome.nom",
        },
        status: DOCUMENT_STATES.CLEAN,
        transition(event) {
            if (
                event.type === DOCUMENT_EVENTS.RELOAD_REQUESTED ||
                event.type === DOCUMENT_EVENTS.DISCARD_REQUESTED
            ) {
                conflictDoc.status = DOCUMENT_STATES.LOADING;
                conflictDoc.loadSeq = 1;
            }
            return { accepted: true, loadSeq: 1 };
        },
    });
    loaderPane.document = conflictDoc;
    const conflictRuntime = /** @type {any} */ ({
        ...baseRuntime,
        documentStore: {
            listActive: () => [conflictDoc],
        },
        getPane: () => loaderPane,
        getVisiblePanes: () => [loaderPane],
        shell: { showDialog: () => ({ close() {} }) },
        state: {
            ...baseRuntime.state,
            inFlightSavePromise: null,
            syncConflictCount: 0,
        },
        transport: {
            getEntity: async () => {
                throw new Error("Conflict reload failed");
            },
        },
    });
    const conflictCtrl = createConflictController(conflictRuntime, noopControllers);
    await conflictCtrl.handleSyncConflictResolved({
        entityId: WELCOME_ENTITY_ID,
        relativePath: "Welcome.nom",
        remainingConflictCount: 0,
        revision: "rev-resolved-2",
    });
    assert.equal(
        capturedLogs.some((entry) => entry.event === "docs.conflict_failed"),
        true,
        "conflict_controller catch must emit docs.conflict_failed"
    );

    // 5. external_conflict_sync.js -> docs.external_reload_failed
    loaderPane.activeDetail = /** @type {any} */ ({
        file: { entity: { id: WELCOME_ENTITY_ID } },
        relativePath: "Welcome.nom",
        revision: "rev-1",
    });
    const externalRuntime = /** @type {any} */ ({
        ...baseRuntime,
        getPane: () => loaderPane,
        getVisiblePanes: () => [loaderPane],
        state: {
            ...baseRuntime.state,
            inFlightSavePromise: null,
        },
        transport: {
            getEntity: async () => {
                throw new Error("Link refresh IPC failed");
            },
        },
    });
    await refreshActiveEntityLinks(externalRuntime, noopControllers);
    assert.equal(
        capturedLogs.some((entry) => entry.event === "docs.external_reload_failed"),
        true,
        "external_conflict_sync catch must emit docs.external_reload_failed"
    );

    // 6. template_apply_flow.js -> docs.template_apply_failed
    const templatePane = createWorkspacePaneRuntime("win-tpl-1");
    templatePane.activeDetail = /** @type {any} */ ({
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
    });
    const templateRuntime = /** @type {any} */ ({
        ...baseRuntime,
        getPane: () => templatePane,
        transport: {
            getEntity: async () => {
                throw new Error("Template load failed");
            },
        },
        windows: new Map([["win-tpl-1", templatePane]]),
    });
    await applyTemplateQuickById(
        templateRuntime,
        noopControllers,
        TASK_TEMPLATE_ENTITY_ID,
        "win-tpl-1"
    );
    assert.equal(
        capturedLogs.some((entry) => entry.event === "docs.template_apply_failed"),
        true,
        "template_apply_flow catch must emit docs.template_apply_failed"
    );
});

test("app-docs Files tree starts all-collapsed even with nested initial file, cascades subfolder collapse, and defers hidden drawer renders", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const baseTransport = createFakeTransport({
        extraFolders: ["projects/sub", "projects/sub/deep", "projects-extra"],
    });
    // Remove root Welcome entity so the first default-opened entity resides inside projects/.
    await baseTransport.deleteEntity(WELCOME_ENTITY_ID);

    const app = mountApp({
        documentObject,
        globalObject: {
            addEventListener() {},
            innerHeight: 860,
            innerWidth: 1344,
            removeEventListener() {},
        },
        transport: baseTransport,
    });

    try {
        await app.ready;
        await flushMicrotasks();

        const tree = documentObject.getElementById("document-list");
        assert.ok(tree);

        // 1. All folders start collapsed even though the initial opened entity lives inside projects/.
        const initialGroups = tree.querySelectorAll(".tree-folder-group");
        assert.ok(initialGroups.length >= 2);
        assert.equal(
            initialGroups.every((group) => group.getAttribute("aria-expanded") === "false"),
            true,
            "All folders must start collapsed by default on fresh vault launch"
        );
        assert.equal(
            tree.querySelectorAll(".tree-file-item").length,
            0,
            "No nested file rows may render while all folders are collapsed"
        );

        // Context menu offers Expand all folders while all folders are collapsed.
        const firstFolderRow = tree.querySelector(".tree-folder-row");
        firstFolderRow.dispatchEvent({ clientX: 40, clientY: 80, type: "contextmenu" });
        const expandAllItem = documentObject.body
            .querySelector(".context-menu")
            .querySelectorAll(".context-menu-item")
            .find((item) => item.textContent === "Expand all folders");
        assert.ok(expandAllItem, "Folder context menu must show Expand all folders when all are collapsed");
        documentObject.body.dispatchEvent({ key: "Escape", type: "keydown" });

        // 2. Expand projects, projects/sub, projects/sub/deep, and sibling projects-extra.
        expandFileTreeFolder(tree, "projects/sub/deep");
        expandFileTreeFolder(tree, "projects-extra");
        assert.equal(
            tree.querySelector('[data-folder-group-path="projects/sub"]')?.getAttribute("aria-expanded"),
            "true"
        );
        assert.equal(
            tree.querySelector('[data-folder-group-path="projects/sub/deep"]')?.getAttribute("aria-expanded"),
            "true"
        );
        assert.equal(
            tree.querySelector('[data-folder-group-path="projects-extra"]')?.getAttribute("aria-expanded"),
            "true"
        );

        // 3. Collapsing projects cascades to projects/sub and projects/sub/deep without touching projects-extra.
        const projectsRow = tree.querySelector('[data-folder-path="projects"]');
        projectsRow.dispatchEvent({ type: "click" });
        assert.equal(
            tree.querySelector('[data-folder-group-path="projects"]')?.getAttribute("aria-expanded"),
            "false"
        );
        assert.equal(tree.querySelector('[data-folder-path="projects/sub"]') === null, true);
        assert.equal(
            tree.querySelector('[data-folder-group-path="projects-extra"]')?.getAttribute("aria-expanded"),
            "true",
            "Collapsing projects must not affect sibling projects-extra"
        );

        // 4. Re-expanding projects keeps projects/sub collapsed.
        projectsRow.dispatchEvent({ type: "click" });
        assert.equal(
            tree.querySelector('[data-folder-group-path="projects"]')?.getAttribute("aria-expanded"),
            "true"
        );
        assert.equal(
            tree.querySelector('[data-folder-group-path="projects/sub"]')?.getAttribute("aria-expanded"),
            "false",
            "Subfolder must remain collapsed after parent collapse and re-expand"
        );
        assert.equal(tree.querySelector('[data-folder-path="projects/sub/deep"]') === null, true);

        // 5. Switching to Search hides Files pane and defers tree DOM work until Files reactivates.
        documentObject
            .querySelector('.tile-drawer-tab[data-drawer-view-id="search"]')
            .dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            documentObject.querySelector('.tile-drawer-view-pane[data-drawer-view-id="files"]')?.hidden,
            true
        );

        // Create a folder via toolbar action while Files is hidden; tree DOM stays untouched until activated.
        let hiddenTreeAppendCount = 0;
        const origReplaceChildren = tree.replaceChildren.bind(tree);
        tree.replaceChildren = (...nodes) => {
            hiddenTreeAppendCount += 1;
            return origReplaceChildren(...nodes);
        };
        documentObject.getElementById("create-folder-input").value = "deferred-folder";
        documentObject.getElementById("create-folder-form").dispatchEvent({
            preventDefault() {},
            type: "submit",
        });
        await flushMicrotasks();
        assert.equal(
            hiddenTreeAppendCount,
            0,
            "Hidden Files drawer must defer DOM rebuilds while another Left drawer view is active"
        );

        // Activating Files drawer flushes the pending render cleanly.
        documentObject
            .querySelector('.tile-drawer-tab[data-drawer-view-id="files"]')
            .dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            tree.querySelector('[data-folder-path="deferred-folder"]') !== null,
            true,
            "Re-activating Files drawer must flush deferred tree updates"
        );
    } finally {
        app.dispose();
    }
});
