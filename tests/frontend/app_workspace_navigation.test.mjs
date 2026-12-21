// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Integration tests for workspace tabs, file explorer, history, quick switcher, drawers, right panel, ribbon, and embedded server controls.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { mountApp as mountShellApp } from "../../frontend/app.js";
import * as appBasePluginModule from "../../plugins/core/app-base/ui/app-base.js";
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
        const initialTabs = documentObject.getElementById("tab-strip").querySelectorAll(".workspace-tab");
        assert.equal(initialTabs.length, 1);
        assert.ok(initialTabs[0].textContent.includes("Welcome to Stratomicon"));

        const folderButtons = documentObject
            .getElementById("document-list")
            .querySelectorAll(".tree-folder-row");
        assert.ok(folderButtons.length >= 2, "Sidebar file tree must render folders for nested paths");

        // 2. Clicking '+' opens an Obsidian-style empty New tab with quick actions
        documentObject.getElementById("new-tab-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(documentObject.getElementById("tab-strip").querySelectorAll(".workspace-tab").length, 2);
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
        const activeCloseButton = documentObject
            .getElementById("tab-strip")
            .querySelector(".workspace-tab-active")
            .querySelector(".workspace-tab-close");
        activeCloseButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(documentObject.getElementById("tab-strip").querySelectorAll(".workspace-tab").length, 1);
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
        assert.equal(documentObject.getElementById("tab-strip").querySelectorAll(".workspace-tab").length, 2);
        assert.equal(documentObject.getElementById("doc-id-badge").textContent, CORE_DESIGN_ENTITY_ID);
        assert.equal(documentObject.getElementById("display-pane").hidden, false);

        const firstTabElement = documentObject.getElementById("tab-strip").querySelectorAll(".workspace-tab")[0];
        const firstTabTitle = firstTabElement.querySelector(".workspace-tab-title");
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
        const secondTabElement = documentObject.getElementById("tab-strip").querySelectorAll(".workspace-tab")[1];
        const secondTabTitle = secondTabElement.querySelector(".workspace-tab-title");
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
        documentObject.getElementById("tab-strip").querySelectorAll(".workspace-tab-button")[0].dispatchEvent({ type: "click" });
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

        // 8. Switching sidebar tab to Search shows search pane cleanly
        documentObject.getElementById("sidebar-tab-search").dispatchEvent({ type: "click" });
        assert.equal(documentObject.getElementById("sidebar-search-pane").hidden, false);
        assert.equal(documentObject.getElementById("sidebar-files-pane").hidden, true);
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
            documentObject.getElementById("tab-strip").querySelectorAll(".workspace-tab").length,
            2
        );
        assert.equal(documentObject.getElementById("doc-id-badge").textContent, WELCOME_ENTITY_ID);

        // 5. Right-click on active workspace tab -> "Close other tabs"
        const activeTab = documentObject
            .getElementById("tab-strip")
            .querySelector(".workspace-tab-active");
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
            documentObject.getElementById("tab-strip").querySelectorAll(".workspace-tab").length,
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

        // 8. Right-click on empty sidepanel space exposes New empty file and New folder actions
        const sidebarFilesPane = documentObject.getElementById("sidebar-files-pane");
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

test("app-base provides Obsidian-style Right panel icon tabs for Backlinks, Outgoing links, and Blocks outline", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport();
    const app = mountApp({
        documentObject: doc,
        globalObject: { addEventListener() {}, innerHeight: 860, innerWidth: 1344, removeEventListener() {} },
        transport,
    });
    try {
        await app.ready;
        const backlinksTab = doc.getElementById("right-tab-backlinks");
        const outgoingTab = doc.getElementById("right-tab-outgoing");
        const outlineTab = doc.getElementById("right-tab-outline");
        const backlinksPane = doc.getElementById("right-pane-backlinks");
        const outgoingPane = doc.getElementById("right-pane-outgoing");
        const outlinePane = doc.getElementById("right-pane-outline");

        assert.ok(backlinksTab && outgoingTab && outlineTab, "all 3 right-panel icon tabs must mount");
        assert.equal(backlinksPane.hidden, false);
        assert.equal(outgoingPane.hidden, true);
        assert.equal(outlinePane.hidden, true);

        outgoingTab.dispatchEvent({ type: "click" });
        assert.equal(backlinksPane.hidden, true);
        assert.equal(outgoingPane.hidden, false);
        assert.equal(outlinePane.hidden, true);

        outlineTab.dispatchEvent({ type: "click" });
        assert.equal(backlinksPane.hidden, true);
        assert.equal(outgoingPane.hidden, true);
        assert.equal(outlinePane.hidden, false);
        assert.ok(doc.getElementById("block-outline-list").querySelectorAll(".outline-item").length >= 1);
    } finally {
        app.dispose();
    }
});

test("app-base places exactly one app icon in the ribbon while keeping system ribbon buttons and left panel controls", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const baseTransport = createFakeTransport();
    const otherAppModule = {
        activate(context) {
            const disposeViewport = context.shell.registerViewport({
                id: "tasks-app",
                mount({ container }) {
                    const node = container.ownerDocument.createElement("div");
                    node.textContent = "External tasks app viewport";
                    container.replaceChildren(node);
                },
                order: 20,
                splittable: false,
                tabs: false,
                title: "Tasks",
            });
            const disposeRibbon = context.shell.registerRibbonAction({
                icon: "template",
                id: "tasks",
                isActive: () => context.shell.getActiveViewportId() === "tasks-app",
                onClick: () => {
                    context.shell.activateViewport("tasks-app");
                },
                order: 20,
                title: "Tasks",
            });
            return {
                dispose() {
                    disposeRibbon();
                    disposeViewport();
                },
            };
        },
    };
    const transport = {
        ...baseTransport,
        async listPlugins() {
            const basePlugins = await baseTransport.listPlugins();
            return [
                ...basePlugins,
                {
                    description: "External tasks app plugin.",
                    fileHandlers: [],
                    id: "tasks-app-plugin",
                    name: "Tasks",
                    origin: "external",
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
                            id: "tasks-app",
                            order: 20,
                            region: "viewport",
                            tabs: false,
                            title: "Tasks",
                        },
                        {
                            default: false,
                            icon: "template",
                            id: "tasks",
                            order: 20,
                            region: "ribbon",
                            tabs: false,
                            title: "Tasks",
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

        const ribbonActions = doc.getElementById("ribbon-actions");
        const appBaseButtons = ribbonActions.querySelectorAll('[data-plugin-id="app-base"]');
        assert.equal(
            appBaseButtons.length,
            1,
            "app-base must mount exactly one app icon in #ribbon-actions"
        );
        const workspaceButton = doc.getElementById("ribbon-workspace-button");
        assert.ok(workspaceButton, "app-base must expose #ribbon-workspace-button");
        assert.equal(workspaceButton.getAttribute("data-ribbon-action-id"), "workspace");
        assert.equal(
            workspaceButton.title,
            "Workspace",
            "app-base ribbon button tooltip must be Workspace"
        );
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

        // System ribbon buttons remain anchored in ribbon-bottom.
        assert.ok(doc.getElementById("ribbon-vault-button"), "Switch vault button must remain");
        assert.ok(doc.getElementById("ribbon-settings-button"), "Settings button must remain");

        // Needed workspace controls remain available in the left panel.
        for (const leftPanelControlId of [
            "sidebar-tab-files",
            "sidebar-tab-search",
            "explorer-new-empty-file-button",
            "explorer-new-folder-button",
            "toggle-create-drawer-button",
            "explorer-new-template-button",
        ]) {
            assert.ok(
                doc.getElementById(leftPanelControlId),
                `left panel must keep ${leftPanelControlId}`
            );
        }

        // Another plugin can place itself in the ribbon as an app and switch viewports back and forth.
        const tasksButton = ribbonActions.querySelector('[data-ribbon-action-id="tasks"]');
        assert.ok(tasksButton, "other app plugin must mount alongside app-base in #ribbon-actions");
        assert.equal(tasksButton.getAttribute("data-plugin-id"), "tasks-app-plugin");
        assert.equal(tasksButton.getAttribute("aria-pressed"), "false");

        tasksButton.dispatchEvent({ type: "click" });
        assert.equal(doc.getElementById("titlebar-tabs-group").hidden, true);
        assert.ok(doc.getElementById("viewport-host").textContent.includes("External tasks app viewport"));
        assert.equal(doc.getElementById("ribbon-workspace-button").getAttribute("aria-pressed"), "false");
        assert.equal(
            doc.getElementById("ribbon-actions").querySelector('[data-ribbon-action-id="tasks"]').getAttribute("aria-pressed"),
            "true"
        );

        // Clicking app-base's ribbon icon returns to the tabbed Workspace viewport.
        doc.getElementById("ribbon-workspace-button").dispatchEvent({ type: "click" });
        assert.equal(doc.getElementById("titlebar-tabs-group").hidden, false);
        assert.equal(doc.getElementById("doc-id-badge").textContent, WELCOME_ENTITY_ID);
        assert.equal(doc.getElementById("ribbon-workspace-button").getAttribute("aria-pressed"), "true");
        assert.equal(
            doc.getElementById("ribbon-actions").querySelector('[data-ribbon-action-id="tasks"]').getAttribute("aria-pressed"),
            "false"
        );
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
        doc.getElementById("right-tab-outline").dispatchEvent({ type: "click" });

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

        // 3. Clicking the highlighted outline item again toggles the highlight off without scrolling.
        let scrollQueryCount = 0;
        const originalQuerySelector = displayBlocks.querySelector.bind(displayBlocks);
        displayBlocks.querySelector = (selector) => {
            if (typeof selector === "string" && selector.includes("data-block-id")) {
                scrollQueryCount += 1;
            }
            return originalQuerySelector(selector);
        };
        currentItems[1].dispatchEvent({ type: "click" });
        await flushMicrotasks();
        currentItems = outlineList.querySelectorAll(".outline-item");
        assert.equal(currentItems[1].classList.contains("outline-item-active"), false);
        assert.equal(currentItems[1].getAttribute("aria-pressed"), "false");
        assert.equal(displayBlocks.querySelector(".block-card-highlighted"), null);
        assert.equal(scrollQueryCount, 0, "clearing highlight must not scroll the viewport");

        // Re-clicking selects again and triggers viewport scrolling.
        currentItems[1].dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(scrollQueryCount, 1, "re-selecting an outline item must scroll to the block");
        currentItems = outlineList.querySelectorAll(".outline-item");
        currentItems[1].dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(scrollQueryCount, 1, "toggling off again must not scroll");
        assert.equal(displayBlocks.querySelector(".block-card-highlighted"), null);

        // 4. Switching tabs and returning preserves the cleared highlight state.
        doc.getElementById("new-tab-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(doc.getElementById("empty-state").hidden, false);
        const firstTab = doc.getElementById("tab-strip").querySelectorAll(".workspace-tab")[0];
        firstTab.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            doc.getElementById("empty-state").hidden,
            true,
            "clicking first .workspace-tab must hide empty-state and restore the initial document tab"
        );
        assert.equal(
            doc.getElementById("workspace-body").hidden,
            false,
            "clicking first .workspace-tab must show workspace-body for the initial document tab"
        );
        assert.equal(
            doc.getElementById("doc-id-badge").textContent,
            WELCOME_ENTITY_ID,
            "clicking first .workspace-tab must switch back to the initial document tab"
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

        assert.equal(doc.getElementById("tab-strip").querySelectorAll(".workspace-tab").length, 2);
        assert.equal(doc.getElementById("vault-file-pane").hidden, false);

        // Emit external deletion event for scratch/notes.txt.
        subscribedHandler({
            event: { changeKind: "deleted", relativePath: "scratch/notes.txt", type: "vault_file_changed" },
            seq: 1,
            source: "mcp",
            vaultEpoch: 1,
        });
        await flushMicrotasks();

        const remainingTabs = doc.getElementById("tab-strip").querySelectorAll(".workspace-tab");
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
                    getActivePanelViewId: () => "files",
                    getActiveViewportId: () => "nom-workspace",
                    getVaultSnapshot: () => null,
                    isContextMenuOpen: () => false,
                    on: track,
                    registerPanelView: track,
                    registerRibbonAction: track,
                    registerSettingsSection: track,
                    registerStatusItem: track,
                    registerViewport: track,
                    setStatus() {},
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
