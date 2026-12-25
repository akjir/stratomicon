// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Integration tests for workspace tabs, file explorer, history, quick switcher, drawers, right panel, ribbon, and embedded server controls.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { mountApp as mountShellApp } from "../../frontend/app.js";
import * as appBasePluginModule from "../../plugins/core/app-base/ui/app-base.js";
import { createWorkspaceRuntime } from "../../plugins/core/app-base/ui/app_base_runtime.js";
import { commitCatalogDeltaUi } from "../../plugins/core/app-base/ui/catalog_store.js";
import { registerCoreEventHandlers } from "../../plugins/core/app-base/ui/core_event_handlers.js";
import { attachPaneToDocument } from "../../plugins/core/app-base/ui/document_pane_sync.js";
import { renderFileTree } from "../../plugins/core/app-base/ui/explorer_tree_controller.js";
import { scheduleReactiveSync } from "../../plugins/core/app-base/ui/external_conflict_sync.js";
import { createReactiveSyncController } from "../../plugins/core/app-base/ui/reactive_sync.js";
import {
    scrollToBlock,
    syncRightPanelViews,
    syncSearchFilters,
} from "../../plugins/core/app-base/ui/search_inspector_controller.js";
import { pushTabsToShell } from "../../plugins/core/app-base/ui/tab_controller.js";
import {
    createTabWorkspace,
    ensureWindowPane,
    openEntityInWorkspace,
    removeEntityFromWorkspace,
} from "../../plugins/core/app-base/ui/workspace_model.js";
import {
    createWorkspacePaneRuntime,
    resetPaneRuntimeState,
} from "../../plugins/core/app-base/ui/workspace_pane_state.js";
import { createWorkspaceRenderer } from "../../plugins/core/app-base/ui/workspace_renderer.js";
import {
    CORE_DESIGN_ENTITY_ID,
    TASK_TEMPLATE_ENTITY_ID,
    WELCOME_ENTITY_ID,
    createFakeTransport,
    mountApp,
} from "./helpers/app_base_harness.mjs";
import {
    MockElement,
    createMockDocumentFromIndexHtml,
    flushMicrotasks,
} from "./helpers/mock_dom.mjs";

test("Obsidian-style tabs, file tree, history navigation, and quick switcher manage multi-document workflow", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport();
    const app = mountApp({
        documentObject,
        globalObject: { addEventListener() {}, innerHeight: 860, innerWidth: 1344, removeEventListener() {} },
        transport,
    });

    try {
        await app.ready;

        // 1. Initial tab shows Welcome document and hierarchical tree shows folders + root file
        const tabBar = () => documentObject.querySelector(".app-base-tabbar");
        const initialTabs = tabBar().querySelectorAll(".app-base-tab");
        assert.equal(initialTabs.length, 1);
        assert.ok(initialTabs[0].textContent.includes("Welcome to Stratomicon"));

        const folderButtons = documentObject
            .getElementById("document-list")
            .querySelectorAll(".tree-folder-row");
        assert.ok(folderButtons.length >= 2, "Sidebar file tree must render folders for nested paths");

        // 2. Clicking '+' opens an Obsidian-style empty New tab with quick actions
        tabBar().querySelector(".app-base-tab-add").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(tabBar().querySelectorAll(".app-base-tab").length, 2);
        assert.equal(documentObject.getElementById("empty-state").hidden, false);
        assert.equal(documentObject.getElementById("workspace-body").hidden, true);
        assert.ok(documentObject.getElementById("new-tab-note-button"));
        assert.ok(documentObject.getElementById("new-tab-switcher-button"));

        // 3. Quick switcher (Go to file) opens a document in the active tab
        documentObject.getElementById("new-tab-switcher-button").dispatchEvent({ type: "click" });
        const switcherOverlay = documentObject.getElementById("quick-switcher-overlay");
        assert.equal(switcherOverlay.hidden, false);
        const switcherInput = documentObject.getElementById("quick-switcher-input");
        switcherInput.value = "core";
        switcherInput.dispatchEvent({ type: "input" });
        switcherInput.dispatchEvent({ key: "Enter", type: "keydown" });
        await flushMicrotasks();

        assert.equal(switcherOverlay.hidden, true);
        assert.equal(documentObject.getElementById("doc-id-badge").textContent, CORE_DESIGN_ENTITY_ID);
        assert.equal(documentObject.getElementById("workspace-body").hidden, false);

        // 4. Navigating to another entity inside tab 2 enables Back/Forward history
        const templateFileButton = documentObject
            .getElementById("document-list")
            .querySelectorAll(".tree-file-item")
            .find((button) => button.textContent.includes("Structured task"));
        templateFileButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(documentObject.getElementById("doc-id-badge").textContent, TASK_TEMPLATE_ENTITY_ID);

        const backButton = documentObject.getElementById("history-back-button");
        const forwardButton = documentObject.getElementById("history-forward-button");
        assert.equal(backButton.disabled, false);
        assert.equal(forwardButton.disabled, true);

        backButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(documentObject.getElementById("doc-id-badge").textContent, CORE_DESIGN_ENTITY_ID);
        assert.equal(forwardButton.disabled, false);

        forwardButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(documentObject.getElementById("doc-id-badge").textContent, TASK_TEMPLATE_ENTITY_ID);

        // 5. Closing active tab returns to tab 1 (WELCOME_ENTITY_ID)
        const activeCloseButton = tabBar()
            .querySelector('.app-base-tab[aria-selected="true"]')
            .querySelector(".app-base-tab-close");
        activeCloseButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(tabBar().querySelectorAll(".app-base-tab").length, 1);
        assert.equal(documentObject.getElementById("doc-id-badge").textContent, WELCOME_ENTITY_ID);

        // 6. Ctrl+Click on a file in the tree opens it in a new tab while preserving tab 1's view mode
        documentObject.getElementById("mode-raw-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(documentObject.getElementById("raw-pane").hidden, false);

        const ctrlClickTarget = documentObject
            .getElementById("document-list")
            .querySelectorAll(".tree-file-item")
            .find((button) => button.textContent.includes("Core architecture"));
        ctrlClickTarget.dispatchEvent({ ctrlKey: true, type: "click" });
        await flushMicrotasks();
        assert.equal(tabBar().querySelectorAll(".app-base-tab").length, 2);
        assert.equal(documentObject.getElementById("doc-id-badge").textContent, CORE_DESIGN_ENTITY_ID);
        assert.equal(documentObject.getElementById("display-pane").hidden, false);

        const firstTabElement = tabBar().querySelectorAll(".app-base-tab")[0];
        const firstTabTitle = firstTabElement.querySelector(".app-base-tab-title");
        firstTabTitle.dispatchEvent({
            bubbles: true,
            button: 0,
            clientX: 340,
            clientY: 20,
            pointerId: 5,
            type: "pointerdown",
        });
        documentObject.dispatchEvent({ clientX: 340, clientY: 20, pointerId: 5, type: "pointerup" });
        const clickTarget =
            firstTabElement.capturedPointers.length > 0 ? firstTabElement : firstTabTitle;
        clickTarget.dispatchEvent({ bubbles: true, type: "click" });
        await flushMicrotasks();
        assert.equal(documentObject.getElementById("doc-id-badge").textContent, WELCOME_ENTITY_ID);
        assert.equal(documentObject.getElementById("raw-pane").hidden, false);

        // Switching back to Tab 2 via full pointer sequence also succeeds.
        const secondTabElement = tabBar().querySelectorAll(".app-base-tab")[1];
        const secondTabTitle = secondTabElement.querySelector(".app-base-tab-title");
        secondTabTitle.dispatchEvent({
            bubbles: true,
            button: 0,
            clientX: 460,
            clientY: 20,
            pointerId: 6,
            type: "pointerdown",
        });
        documentObject.dispatchEvent({ clientX: 460, clientY: 20, pointerId: 6, type: "pointerup" });
        const secondClickTarget =
            secondTabElement.capturedPointers.length > 0 ? secondTabElement : secondTabTitle;
        secondClickTarget.dispatchEvent({ bubbles: true, type: "click" });
        await flushMicrotasks();
        assert.equal(documentObject.getElementById("doc-id-badge").textContent, CORE_DESIGN_ENTITY_ID);
        assert.equal(documentObject.getElementById("display-pane").hidden, false);

        // Return to Tab 1 to keep subsequent assertions aligned.
        tabBar().querySelectorAll(".app-base-tab")[0].dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(documentObject.getElementById("doc-id-badge").textContent, WELCOME_ENTITY_ID);
        assert.equal(documentObject.getElementById("raw-pane").hidden, false);

        // 7. Collapse/expand all folders toggles nested file visibility cleanly
        const collapseButton = documentObject.getElementById("toggle-collapse-folders-button");
        collapseButton.dispatchEvent({ type: "click" });
        assert.equal(
            documentObject.getElementById("document-list").querySelectorAll(".tree-file-item").length,
            1
        );
        collapseButton.dispatchEvent({ type: "click" });
        assert.equal(
            documentObject.getElementById("document-list").querySelectorAll(".tree-file-item").length,
            3
        );

        // 8. Switching window Left drawer tab to Search mounts search pane cleanly
        documentObject
            .querySelector('.tile-drawer-tab[data-drawer-view-id="search"]')
            .dispatchEvent({ type: "click" });
        assert.ok(documentObject.getElementById("search-input"));
        assert.equal(documentObject.getElementById("document-list"), null);
    } finally {
        app.dispose();
    }
});

test("sidepanel creates empty folders and new empty files and custom context menu works across tree, tabs, and blocks", async () => {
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

        // 4. Right-click on a file item in the sidepanel -> "Open in new tab"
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
        menu.querySelectorAll(".context-menu-item")
            .find((item) => item.textContent === "Open in new tab")
            .dispatchEvent({ type: "click" });
        await flushMicrotasks();

        assert.equal(
            documentObject.querySelector(".app-base-tabbar").querySelectorAll(".app-base-tab").length,
            2
        );
        assert.equal(documentObject.getElementById("doc-id-badge").textContent, WELCOME_ENTITY_ID);

        // 5. Right-click on active workspace tab -> "Close other tabs"
        const activeTab = documentObject
            .querySelector(".app-base-tabbar")
            .querySelector('.app-base-tab[aria-selected="true"]');
        const tabContextEvent = activeTab.dispatchEvent({
            clientX: 340,
            clientY: 20,
            type: "contextmenu",
        });
        assert.equal(tabContextEvent.defaultPrevented, true);
        assert.equal(menu.hidden, false);
        menu.querySelectorAll(".context-menu-item")
            .find((item) => item.textContent === "Close other tabs")
            .dispatchEvent({ type: "click" });
        await flushMicrotasks();

        assert.equal(
            documentObject.querySelector(".app-base-tabbar").querySelectorAll(".app-base-tab").length,
            1
        );
        assert.equal(documentObject.getElementById("doc-id-badge").textContent, WELCOME_ENTITY_ID);

        // 6. Right-click on a block card -> Display omits edit actions; Edit exposes block edit actions
        const firstBlockCard = documentObject
            .getElementById("display-blocks")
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

        documentObject.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const editBlockCard = documentObject
            .getElementById("display-blocks")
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
            .map((item) => item.textContent);
        assert.ok(blockMenuLabels.includes("Edit block"));
        assert.ok(blockMenuLabels.includes("Duplicate block"));
        assert.ok(blockMenuLabels.includes("Remove block"));

        documentObject.body.dispatchEvent({ key: "Escape", type: "keydown" });
        assert.equal(menu.hidden, true, "Escape must dismiss open context menu");

        // 7. Right-click on workspace exposes Display mode, Edit mode, and Raw .nom view without manual Save
        const workspaceScroll = documentObject.getElementById("workspace-scroll");
        workspaceScroll.dispatchEvent({ clientX: 520, clientY: 420, type: "contextmenu" });
        assert.equal(menu.hidden, false);
        const workspaceMenuLabels = menu
            .querySelectorAll(".context-menu-item")
            .map((item) => item.textContent);
        assert.ok(workspaceMenuLabels.includes("Display mode"));
        assert.ok(workspaceMenuLabels.includes("Edit mode"));
        assert.ok(workspaceMenuLabels.includes("Raw .nom view"));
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
        async setConfigOption(scope, key, value) {
            configWrites.push({ key, scope, value });
            if (scope.kind === "module" && scope.name === "server" && key === "auto_start") {
                autoStart = Boolean(value);
            }
            if (scope.kind === "module" && scope.name === "server" && key === "bind_address") {
                bindAddress = String(value);
            }
            return { configPath: "/tmp/config.nom", modules: {}, plugins: {}, rawNom: "" };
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
        assert.deepEqual(configWrites[0], {
            key: "auto_start",
            scope: { kind: "module", name: "server" },
            value: true,
        });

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
        assert.equal(doc.getElementById("backlinks-list"), null);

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
            const disposeWindow = context.shell.registerWindowType({
                icon: "template",
                id: "tasks-app-plugin:tasks-app",
                mount({ container }) {
                    const node = container.ownerDocument.createElement("div");
                    node.textContent = "External tasks app window";
                    container.replaceChildren(node);
                },
                order: 20,
                placement: "top",
                title: "Tasks",
                windowMode: "multi",
            });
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
            if (typeof url === "string" && url.endsWith("/app-base/ui/app-base.js")) {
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
        const appBaseButtons = ribbonActions.querySelectorAll('[data-plugin-id="app-base"]');
        assert.equal(
            appBaseButtons.length,
            1,
            "app-base must mount exactly one launcher icon in #tile-ribbon-actions"
        );
        const workspaceButton = ribbonActions.querySelector('[data-type-id="app-base:nom-workspace"]');
        assert.ok(workspaceButton, "app-base must expose app-base:nom-workspace ribbon launcher");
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

        // 4. Switching tabs and returning preserves the cleared highlight state.
        doc.querySelector(".app-base-tab-add").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(doc.getElementById("empty-state").hidden, false);
        const firstTab = doc.querySelector(".app-base-tabbar").querySelectorAll(".app-base-tab")[0];
        firstTab.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            doc.getElementById("empty-state").hidden,
            true,
            "clicking first .app-base-tab must hide empty-state and restore the initial document tab"
        );
        assert.equal(
            doc.getElementById("workspace-body").hidden,
            false,
            "clicking first .app-base-tab must show workspace-body for the initial document tab"
        );
        assert.equal(
            doc.getElementById("doc-id-badge").textContent,
            WELCOME_ENTITY_ID,
            "clicking first .app-base-tab must switch back to the initial document tab"
        );
        assert.equal(
            displayBlocks.querySelector(".block-card-highlighted"),
            null,
            "returning to a tab after toggling off outline highlight must keep highlight cleared"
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

test("external deletion of a non-.nom file closes matching tabs and updates shell tab strip", async () => {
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

        // Open scratch/notes.txt in a second tab.
        const rawTextItem = doc
            .getElementById("document-list")
            .querySelectorAll(".tree-file-item")
            .find((button) => button.dataset.vaultFilePath === "scratch/notes.txt");
        assert.ok(rawTextItem);
        rawTextItem.dispatchEvent({ ctrlKey: true, type: "click" });
        await flushMicrotasks();

        assert.equal(doc.querySelector(".app-base-tabbar").querySelectorAll(".app-base-tab").length, 2);
        assert.equal(doc.getElementById("vault-file-pane").hidden, false);

        // Emit external deletion event for scratch/notes.txt.
        subscribedHandler({
            event: { changeKind: "deleted", relativePath: "scratch/notes.txt", type: "vault_file_changed" },
            seq: 1,
            source: "mcp",
            vaultEpoch: 1,
        });
        await flushMicrotasks();

        const remainingTabs = doc.querySelector(".app-base-tabbar").querySelectorAll(".app-base-tab");
        assert.equal(
            remainingTabs.length,
            1,
            "external deletion of a non-.nom file must close its open tab rather than leaving an orphan"
        );
        assert.equal(
            doc.getElementById("doc-id-badge").textContent,
            WELCOME_ENTITY_ID,
            "closing the deleted vault file tab must restore the neighboring tab"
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
                    notify() {},
                    on: track,
                    registerRibbonAction: track,
                    registerSettingsSection: track,
                    registerTopBarStatusItem: track,
                    registerWindowType: track,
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

    // 2. Live signal abort must invoke full disposal and remove quick-switcher overlay.
    const liveController = new AbortController();
    const live = createStubContext(liveController.signal);
    const liveHandle = appBasePluginModule.activate(live.context);
    assert.ok(live.getCounts().registrations > 0, "live activation must register views and listeners");
    assert.ok(doc.body.querySelector("#quick-switcher-overlay"), "quick switcher overlay must mount");

    liveController.abort();
    assert.equal(
        live.getCounts().disposedRegistrations,
        live.getCounts().registrations,
        "aborting context.signal must dispose all registered shell handles"
    );
    assert.equal(
        doc.body.querySelector("#quick-switcher-overlay"),
        null,
        "aborting context.signal must clean up quick switcher overlay"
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
    pane1.viewport = { tabList: doc.createElement("div") };
    pane1.drawers.files = {
        createTemplateSelect: doc.createElement("select"),
        documentList: doc.createElement("div"),
        toggleCollapseFoldersButton: doc.createElement("button"),
    };
    pane2.drawers.files = {
        createTemplateSelect: doc.createElement("select"),
        documentList: doc.createElement("div"),
        toggleCollapseFoldersButton: doc.createElement("button"),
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

    // 2. Explicit missing paneId never broadcasts to sibling windows in pushTabsToShell / syncRightPanelViews / syncSearchFilters / renderFileTree.
    const dummyControllers = {
        explorer: { renderFileTree() {}, updateQuickSwitcherList() {} },
        navigation: { handleNavigateLink() {}, pushTabsToShell() {} },
        save: { isPaneNomDirty: () => false },
    };
    pushTabsToShell(runtime, dummyControllers, "win-closed");
    assert.equal(setTitleCalls, 0, "pushTabsToShell with closed paneId must not touch sibling win-1");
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

    // 5. removeEntityFromWorkspace returns activeChangedPanes separately from background touchedPanes.
    const workspace = createTabWorkspace();
    ensureWindowPane(workspace, "win-a");
    ensureWindowPane(workspace, "win-b");
    openEntityInWorkspace(workspace, WELCOME_ENTITY_ID, { paneId: "win-a" });
    openEntityInWorkspace(workspace, CORE_DESIGN_ENTITY_ID, { inNewTab: true, paneId: "win-a" });
    // Activate tab 1 (WELCOME) in win-a so CORE_DESIGN is a background tab only!
    workspace.panes["win-a"].activeTabId = workspace.panes["win-a"].tabs[0].id;
    openEntityInWorkspace(workspace, CORE_DESIGN_ENTITY_ID, { paneId: "win-b" });
    const removed = removeEntityFromWorkspace(workspace, CORE_DESIGN_ENTITY_ID);
    assert.deepEqual(removed.touchedPanes.sort(), ["win-a", "win-b"]);
    assert.deepEqual(
        removed.activeChangedPanes,
        ["win-b"],
        "background-only removal in win-a must not mark win-a as activeChanged"
    );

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
        navigation: { openExternalVaultFile() {}, pushTabsToShell() {}, refreshHistoryButtons() {} },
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

test("end-to-end app-base fixes: Quick Switcher shortcut guard, Search drawer unmount & caching, per-pane rename, vault close reset, scoped delete/move, and memoized tab strip", async () => {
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

        // 1. Quick Switcher open blocks background Ctrl+T / Ctrl+W shortcuts while Escape still closes it.
        doc.dispatchEvent({ ctrlKey: true, key: "o", type: "keydown" });
        assert.equal(doc.getElementById("quick-switcher-overlay").hidden, false);
        const tabsBefore = doc.querySelector(".app-base-tabbar").querySelectorAll(".app-base-tab").length;
        doc.dispatchEvent({ ctrlKey: true, key: "t", type: "keydown" });
        await flushMicrotasks();
        assert.equal(
            doc.querySelector(".app-base-tabbar").querySelectorAll(".app-base-tab").length,
            tabsBefore,
            "Ctrl+T must not open a background tab while Quick Switcher is open"
        );
        doc.dispatchEvent({ key: "Escape", type: "keydown" });
        assert.equal(doc.getElementById("quick-switcher-overlay").hidden, true);

        // 2. Search drawer caches results across Files <-> Search switches, cleans up container class/dataset on unmount, and entity open highlights active row without refetching.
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

        // Switching Search -> Files removes sidebar-search-pane class and data-app-base-drawer="search".
        filesTabBtn.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            searchDrawerContainer.classList.contains("sidebar-search-pane"),
            false,
            "unmounting Search drawer must remove .sidebar-search-pane"
        );
        assert.equal(searchDrawerContainer.dataset.appBaseDrawer, "files");

        // Switching back to Search with unchanged query/filter reuses cached results without another RPC!
        searchTabBtn.dispatchEvent({ type: "click" });
        await flushMicrotasks();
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

        // 4. Unsaved Raw .txt buffer in Window 2 survives moving an unrelated file in Window 1 AND per-keystroke Raw input skips rebuilding tab strip DOM!
        const winTwoTxtItem = winTwoEl("document-list")
            .querySelectorAll(".tree-file-item")
            .find((item) => item.dataset.vaultFilePath === "scratch/notes.txt");
        assert.ok(winTwoTxtItem);
        winTwoTxtItem.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const winTwoTxtArea = winTwoEl("raw-text-file-pane").querySelector("textarea");
        const tabElBeforeTyping = winTwoEl("app-base-tab-list").querySelector(".app-base-tab");
        winTwoTxtArea.value = "Unsaved raw text buffer in Window 2";
        winTwoTxtArea.dispatchEvent({ type: "input" });
        winTwoTxtArea.value = "Unsaved raw text buffer in Window 2 still editing";
        winTwoTxtArea.dispatchEvent({ type: "input" });
        assert.equal(
            winTwoEl("app-base-tab-list").querySelector(".app-base-tab") === tabElBeforeTyping,
            true,
            "per-keystroke input must memoize tab strip and avoid rebuilding tab DOM nodes"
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

        // 5. Deleting an entity open ONLY in a background tab of Window 1 does not reload Window 1 or hide its delete confirm UI.
        // Open Task Template in Window 1 tab 2, switch back to tab 1 (Core Design), show delete confirm on Core Design, then delete Task Template from context menu.
        const templateItem = doc
            .getElementById("document-list")
            .querySelector(`[data-entity-id="${TASK_TEMPLATE_ENTITY_ID}"]`);
        templateItem.dispatchEvent({ ctrlKey: true, type: "click" });
        await flushMicrotasks();
        doc.getElementById("app-base-tab-list").querySelectorAll(".app-base-tab")[0].dispatchEvent({
            type: "click",
        });
        await flushMicrotasks();
        assert.equal(doc.getElementById("doc-id-badge").textContent, CORE_DESIGN_ENTITY_ID);
        doc.getElementById("delete-doc-button").dispatchEvent({ type: "click" });
        assert.equal(doc.getElementById("delete-confirm-group").hidden, false);

        const winOneCardBeforeBgDelete = doc.getElementById("display-blocks").querySelector(".block-card");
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

        assert.equal(
            doc.getElementById("app-base-tab-list").querySelectorAll(".app-base-tab").length,
            1,
            "background tab for deleted entity must close"
        );
        assert.equal(
            doc.getElementById("delete-confirm-group").hidden,
            false,
            "deleting an unrelated entity must not hide Window 1's active delete confirmation"
        );
        assert.equal(
            doc.getElementById("display-blocks").querySelector(".block-card") ===
                winOneCardBeforeBgDelete,
            true,
            "background-only entity removal must not reload Window 1's active tab"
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
            loadActiveTabFromBackend: async () => {},
            pushTabsToShell: () => {},
            refreshHistoryButtons: () => {},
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
            refreshStatsBar: () => {},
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
            collapsedFolders: [],
            explorer: { filterDirective: "all", searchQuery: "readme" },
            nextTabNumber: 2,
            windows: {
                "win-1": {
                    activeTabIndex: 0,
                    rightPanelFilters: { backlinks: "", outgoing: "", outline: "" },
                    tabs: [
                        {
                            editMode: false,
                            kind: "vault_file",
                            rawMode: false,
                            scrollTop: 0,
                            vaultFilePath: "archive/readme.txt",
                        },
                    ],
                },
            },
        },
        version: 2,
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
