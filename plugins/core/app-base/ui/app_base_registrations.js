// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Fractal Tile Shell registrations (`app-base:nom-workspace` multi-window type with per-window
 * Left/Right drawers, Top Bar status items, Editor settings section), context-menu action map,
 * and global keyboard/overlay listeners for `app-base`.
 */

import { createBlockDragController } from "./block_drag.js";
import { buildStatusConflictIndicator } from "./conflict_view.js";
import { resolveContextMenuItems } from "./context_menu_items.js";
import { createEditorSettingsController } from "./editor_settings_view.js";
import { createFileTreeDragController } from "./file_tree_drag.js";
import { openOrRenderCachedSearch } from "./search_inspector_controller.js";
import {
    addListener,
    bindFilesPaneListeners,
    bindSearchPaneListeners,
    bindViewportListeners,
} from "./workspace_bindings.js";
import {
    buildFilesPaneDom,
    buildRightListPaneDom,
    buildSearchPaneDom,
    buildViewportDom,
} from "./workspace_dom.js";
import {
    focusAndPlaceCaret,
    formatErrorMessage,
    populateEntityCreateSelect,
    readSelectedText,
} from "./workspace_helpers.js";
import {
    ensureWindowPane,
    getActiveTab,
    removeWindowPane,
} from "./workspace_model.js";
import {
    createWorkspacePaneRuntime,
    resetPaneRuntimeState,
} from "./workspace_pane_state.js";

const PREFERRED_STARTER_ENTITY_ID = "4wElC0mE1a";

/**
 * @typedef {import("./workspace_types.js").AppBaseContextMenuActions} AppBaseContextMenuActions
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_pane_state.js").AppBasePaneRuntimeExtended} AppBasePaneRuntime
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 */

/**
 * Wires document- and window-level visibility, pointer blur, context menu, and shortcut listeners.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBaseContextMenuActions} contextMenuActions Context menu action callbacks.
 * @param {Array<() => void>} disposers Disposer bucket.
 */
export function bindGlobalWorkspaceListeners(runtime, controllers, contextMenuActions, disposers) {
    const { autocomplete, documentObject, globalObject, shell, state } = runtime;
    addListener(
        documentObject,
        "visibilitychange",
        () => {
            if (documentObject.visibilityState === "hidden") {
                void controllers.save.flushPendingAutoSave("all");
            }
        },
        disposers
    );

    const handlePointerDown = (event) => controllers.inline.handleCapturePointerDown(event);
    const handlePointerUp = () => controllers.inline.handleCapturePointerUp();
    addListener(documentObject, "mousedown", handlePointerDown, disposers, true);
    addListener(documentObject, "mouseup", handlePointerUp, disposers, true);
    addListener(documentObject, "click", handlePointerUp, disposers);
    if (typeof globalObject.addEventListener === "function") {
        addListener(globalObject, "mouseup", handlePointerUp, disposers);
        addListener(globalObject, "pointercancel", handlePointerUp, disposers);
        addListener(globalObject, "blur", handlePointerUp, disposers);
    }

    addListener(
        documentObject,
        "contextmenu",
        (event) => {
            const targetNode = event.target ?? null;
            if (
                shell.isModalOpen?.() ||
                !isTargetInsideContainers(runtime.ownedContainers, targetNode)
            ) {
                return;
            }
            const targetPane = runtime.resolvePaneForNode(targetNode);
            if (targetPane === null) {
                return;
            }
            event.preventDefault();
            autocomplete.close();
            const selectedText = readSelectedText(documentObject, globalObject, targetNode);
            const items = resolveContextMenuItems(targetNode, {
                actions: contextMenuActions,
                canRevealInExplorer: Boolean(
                    shell.getPlatformCapabilities?.()?.revealInExplorerSupported
                ),
                isRawDirty: controllers.save.isRawDirty(targetPane.paneId),
                pane: targetPane,
                paneId: targetPane.paneId,
                selectedText,
                state,
            });
            shell.showContextMenu(event.clientX, event.clientY, items);
        },
        disposers
    );
    addListener(
        documentObject,
        "keydown",
        (event) => handleGlobalKeydown(runtime, controllers, event),
        disposers
    );
}

/**
 * Wires modal dismiss, input filtering, and keyboard navigation listeners for Quick Switcher.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {Array<() => void>} disposers Disposer bucket.
 */
export function bindQuickSwitcherListeners(runtime, controllers, disposers) {
    const quickSwitcher = runtime.elements.quickSwitcher;
    addListener(
        quickSwitcher.quickSwitcherClose,
        "click",
        () => controllers.explorer.closeQuickSwitcher(),
        disposers
    );
    addListener(
        quickSwitcher.quickSwitcherOverlay,
        "click",
        (event) => {
            if (event.target === quickSwitcher.quickSwitcherOverlay) {
                controllers.explorer.closeQuickSwitcher();
            }
        },
        disposers
    );
    addListener(
        quickSwitcher.quickSwitcherInput,
        "input",
        () => {
            runtime.state.quickSwitcherIndex = 0;
            controllers.explorer.updateQuickSwitcherList();
        },
        disposers
    );
    addListener(
        quickSwitcher.quickSwitcherInput,
        "keydown",
        (event) => handleQuickSwitcherKeydown(runtime, controllers, event),
        disposers
    );
}

/**
 * Builds the context-menu action callback map consumed by `resolveContextMenuItems` and `buildTabMenuItems`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {AppBaseContextMenuActions}
 */
export function buildContextMenuActions(runtime, controllers) {
    return {
        addBlock: (blockType, insertAfterIndex, paneId) =>
            void controllers.inline.handleDisplayAddBlock(blockType, insertAfterIndex, paneId),
        applyInlineFormat: (inputElement, formatKind) =>
            runtime.autocomplete.applyFormatToField(inputElement, formatKind),
        closeOtherTabs: (paneId, keepTabId) =>
            void controllers.navigation.handleCloseOtherTabs(paneId, keepTabId),
        closeTab: (paneId, tabId) => void controllers.navigation.handleCloseTab(paneId, tabId),
        closeWindow: (paneId) => void runtime.shell.closeWindow(paneId),
        copyInterlink: (token) => void controllers.explorer.copyInterlinkToken(token),
        copyText: (text, label) => void controllers.explorer.copyPlainText(text, label),
        createEmptyFile: (folderPath, paneId) =>
            void controllers.explorer.createEmptyFileInFolder(folderPath, paneId),
        deleteEntity: (entityId) => void controllers.navigation.deleteEntityById(entityId),
        duplicateBlock: (blockIndex, paneId) =>
            void controllers.inline.handleQuickDuplicateBlock(blockIndex, paneId),
        formatRawSource: (paneId) => {
            controllers.save.formatRawBuffer(paneId);
        },
        jumpToRawError: (paneId) => {
            controllers.save.jumpToRawError(paneId);
        },
        moveBlock: (blockIndex, delta, paneId) =>
            void controllers.inline.handleQuickMoveBlock(blockIndex, delta, paneId),
        navigateLink: (targetId, blockId, paneId) =>
            controllers.navigation.handleNavigateLink(targetId, blockId, paneId),
        newTab: (paneId) => void controllers.navigation.handleNewEmptyTab(paneId),
        openCreateDrawer: (preset, folderPath, paneId) =>
            controllers.explorer.openCreateDrawer(preset, folderPath, paneId),
        openEditorSettings: () => {
            if (typeof runtime.shell.openSettings === "function") {
                runtime.shell.openSettings("editor");
            }
        },
        openEntity: (entityId, inNewTab, paneId) =>
            void controllers.navigation.openEntityById(entityId, null, { inNewTab, paneId }),
        openEntityToSide: (entityId, placement = "right", sourcePaneId) =>
            controllers.navigation.openEntityToSide(entityId, placement, sourcePaneId),
        openFolderDrawer: (folderPath, paneId) =>
            controllers.explorer.openFolderDrawer(folderPath, paneId),
        openQuickSwitcher: () => controllers.explorer.openQuickSwitcher(),
        openVaultFile: (relativePath, inNewTab, paneId) =>
            void controllers.navigation.openVaultFileByPath(relativePath, { inNewTab, paneId }),
        openVaultFileToSide: (relativePath, placement = "right", sourcePaneId) =>
            controllers.navigation.openVaultFileToSide(relativePath, placement, sourcePaneId),
        rebuildIndex: () => {
            void (async () => {
                for (const pane of runtime.getVisiblePanes()) {
                    if (!(await controllers.save.ensureActiveChangesSaved(pane.paneId))) {
                        return;
                    }
                }
                await runtime.shell.rebuildIndex();
            })();
        },
        removeBlock: (blockIndex, paneId) =>
            void controllers.inline.handleQuickRemoveBlock(blockIndex, paneId),
        revealInExplorer: (relativePath) =>
            void controllers.explorer.revealFileInExplorer(relativePath),
        revertRawEntity: (paneId) => {
            controllers.save.revertRawEntity(paneId);
        },
        saveRawEntity: (paneId) =>
            void controllers.save.saveRawEntity({ fromAutoSave: false }, paneId),
        setEditMode: (nextEditMode, paneId) =>
            void controllers.navigation.setEditMode(nextEditMode, paneId),
        setRawMode: (nextRawMode, paneId) =>
            void controllers.navigation.setRawMode(nextRawMode, paneId),
        splitPane: (sourcePaneId, tabId = null, placement = "right") =>
            void controllers.navigation.handleSplitPane(sourcePaneId, tabId, placement),
        startInlineBlock: (blockId, paneId) =>
            void controllers.inline.startInlineEdit(
                { blockId, focusHint: null, kind: "block" },
                paneId
            ),
        startInlineFileRename: (relativePath, paneId) =>
            controllers.explorer.startInlineFileRename(relativePath, paneId),
        startInlineFolderRename: (folderPath, paneId) =>
            controllers.explorer.startInlineFolderRename(folderPath, paneId),
        toggleCollapseAllFolders: () => controllers.explorer.toggleCollapseAllFolders(),
        toggleColorTheme: () => runtime.shell.toggleTheme(),
        toggleFolder: (folderPath) => controllers.explorer.toggleFolderCollapsed(folderPath),
    };
}

/**
 * Registers the `Editor` settings section in the Settings modal for tab width and `.nom` auto-formatting.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {Array<() => void>} disposers Disposer bucket.
 */
export function registerEditorSettings(runtime, controllers, disposers) {
    const { documentObject, shell, state } = runtime;
    runtime.editorSettings = createEditorSettingsController({
        documentObject,
        getEditorConfig: () => state.editorConfig,
        onUpdateOption: (key, value, successMessage) =>
            updateEditorConfigOption(runtime, controllers, key, value, successMessage),
    });
    if (typeof shell.registerSettingsSection !== "function") {
        return;
    }
    disposers.push(
        shell.registerSettingsSection({
            id: "editor",
            mount: runtime.editorSettings.mount,
            onActivate: () => {
                void controllers.save.refreshEditorConfig();
            },
            order: 20,
            title: "Editor",
        })
    );
}

/**
 * Registers the compact Top Bar conflict indicator and vault statistics items (Region A).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {Array<() => void>} disposers Disposer bucket.
 */
export function registerTopBarStatusItems(runtime, controllers, disposers) {
    const { documentObject, elements, shell } = runtime;
    disposers.push(
        shell.registerTopBarStatusItem({
            id: "sync-conflicts",
            mount(container) {
                const button = buildStatusConflictIndicator(documentObject, () => {
                    void controllers.conflict?.openConflictOverview();
                });
                container.replaceChildren(button);
                elements.syncConflictsStatusButton = button;
                controllers.conflict?.syncIndicators();
                return () => {
                    elements.syncConflictsStatusButton = null;
                };
            },
            order: 10,
        }),
        shell.registerTopBarStatusItem({
            id: "vault-stats",
            mount(container) {
                const span = documentObject.createElement("span");
                span.className = "status-meta";
                span.id = "stats-summary";
                span.textContent = "Loading index...";
                container.replaceChildren(span);
                elements.statsNode = span;
                controllers.save.refreshStatsBar();
                return () => {
                    elements.statsNode = null;
                };
            },
            order: 20,
        })
    );
}

/**
 * Registers the multi-window `app-base:nom-workspace` Tile Window type (`window_mode multi`,
 * `capabilities ["nom_entity_host"]`) with per-window Left (`files`, `search`) and Right
 * (`backlinks`, `outgoing-links`, `blocks-outline`) drawers.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {Array<() => void>} disposers Plugin-level disposer bucket.
 */
export function registerWorkspaceWindowType(runtime, controllers, disposers) {
    const { documentObject, globalObject, shell, state } = runtime;
    disposers.push(
        shell.registerWindowType({
            capabilities: ["nom_entity_host"],
            default: true,
            description: "Edit .nom documents, vault files, interlinks, and outlines.",
            icon: "workspace",
            id: "app-base:nom-workspace",
            mount({ container, windowId, windowShell }) {
                const isPrimaryDom = ![...runtime.windows.values()].some(
                    (existing) => existing.isPrimaryDom
                );
                const idPrefix = isPrimaryDom ? "" : `${windowId}-`;

                const pane = createWorkspacePaneRuntime(windowId, windowShell);
                pane.isPrimaryDom = isPrimaryDom;
                pane.container = container;
                runtime.windows.set(windowId, pane);
                ensureWindowPane(state.workspace, windowId);
                runtime.ownedContainers.add(container);

                pane.viewport = buildViewportDom(
                    documentObject,
                    container,
                    shell.createIcon,
                    windowId,
                    idPrefix
                );
                pane.blockDragController = createBlockDragController({
                    documentObject,
                    globalObject,
                    scrollContainer: pane.viewport.workspaceScroll,
                });
                bindViewportListeners(runtime, controllers, pane);
                registerWindowDrawers(runtime, controllers, pane, idPrefix);

                pane.disposers.push(
                    windowShell.onBeforeClose(() =>
                        controllers.save.ensureActiveChangesSaved(windowId)
                    )
                );

                const shouldOpenDefault = state.pendingDefaultOpen;
                state.pendingDefaultOpen = false;
                const seed = runtime.pendingWindowSeed;
                if (seed !== null) {
                    runtime.pendingWindowSeed = null;
                    applyWindowSeed(runtime, controllers, pane, seed);
                } else if (shouldOpenDefault) {
                    void openDefaultTabInPane(runtime, controllers, pane);
                } else {
                    controllers.renderer.renderActiveWorkspace(windowId, { syncRawText: true });
                }

                return () => {
                    runtime.autocomplete.close();
                    pane.renamingFilePath = null;
                    pane.renamingFolderPath = null;
                    runtime.ownedContainers.delete(container);
                    for (const drawerContainer of Object.values(pane.drawerContainers)) {
                        if (drawerContainer) {
                            runtime.ownedContainers.delete(drawerContainer);
                        }
                    }
                    resetPaneRuntimeState(pane);
                    pane.blockDragController?.dispose();
                    pane.blockDragController = null;
                    pane.fileDragController?.dispose();
                    pane.fileDragController = null;
                    for (const disposeListener of pane.disposers) {
                        disposeListener();
                    }
                    pane.disposers.length = 0;
                    pane.viewport = null;
                    pane.container = null;
                    runtime.windows.delete(windowId);
                    removeWindowPane(state.workspace, windowId);
                    controllers.conflict?.syncIndicators();
                    if (!runtime.disposed) {
                        runtime.markSessionStateDirty();
                    }
                };
            },
            onOpenEntity({ blockId, entityId, windowId }) {
                if (typeof entityId === "string" && entityId.length > 0) {
                    void controllers.navigation.openEntityById(
                        entityId,
                        typeof blockId === "string" ? blockId : null,
                        { paneId: windowId }
                    );
                }
            },
            order: 10,
            placement: "top",
            title: "Workspace",
            windowMode: "multi",
        })
    );
}

/**
 * Seeds a freshly spawned tiled `app-base` window from a split or "Open to the right" request.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Newly mounted window runtime.
 * @param {import("./workspace_types.js").AppBaseWindowSeed} seed Seeded document or file descriptor.
 */
function applyWindowSeed(runtime, controllers, pane, seed) {
    const activeTab = getActiveTab(runtime.state.workspace, pane.paneId);
    if (activeTab === null) {
        return;
    }
    activeTab.entityId = seed.entityId ?? null;
    activeTab.vaultFilePath = seed.vaultFilePath ?? null;
    activeTab.highlightedBlockId = seed.highlightedBlockId ?? null;
    activeTab.editMode = Boolean(seed.editMode);
    activeTab.rawMode = Boolean(seed.rawMode);
    activeTab.history = seed.entityId ? [seed.entityId] : [];
    activeTab.historyIndex = seed.entityId ? 0 : -1;
    void controllers.navigation.loadActiveTabFromBackend(pane.paneId, false);
}

/**
 * Registers per-window Left (`files`, `search`) and Right (`backlinks`, `outgoing-links`,
 * `blocks-outline`) drawers on `pane.windowShell`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Mounted window runtime.
 * @param {string} idPrefix Window-scoped element ID prefix.
 */
function registerWindowDrawers(runtime, controllers, pane, idPrefix) {
    const { documentObject, shell, state } = runtime;
    const windowShell = pane.windowShell;
    if (!windowShell) {
        return;
    }

    pane.disposers.push(
        windowShell.registerDrawerView("left", {
            default: true,
            icon: "folder",
            id: "files",
            mount(drawerContainer) {
                /** @type {Array<() => void>} */
                const drawerDisposers = [];
                runtime.ownedContainers.add(drawerContainer);
                pane.drawerContainers.files = drawerContainer;
                pane.drawers.files = buildFilesPaneDom(
                    documentObject,
                    drawerContainer,
                    shell.createIcon,
                    idPrefix
                );
                pane.fileDragController = createFileTreeDragController({
                    documentObject,
                    globalObject: runtime.globalObject,
                    scrollContainer: pane.drawers.files.treeScroll,
                    treeContainer: pane.drawers.files.documentList,
                });
                bindFilesPaneListeners(controllers, pane, drawerDisposers);
                populateEntityCreateSelect(
                    documentObject,
                    pane.drawers.files.createTemplateSelect,
                    state.activeSchema,
                    state.allEntities
                );
                controllers.explorer.renderFileTree(pane.paneId);
                controllers.conflict?.syncIndicators();
                return () => {
                    for (const disposeFn of drawerDisposers) {
                        disposeFn();
                    }
                    drawerDisposers.length = 0;
                    pane.renamingFilePath = null;
                    pane.renamingFolderPath = null;
                    delete drawerContainer.dataset.appBaseDrawer;
                    pane.fileDragController?.dispose();
                    pane.fileDragController = null;
                    pane.drawers.files = null;
                    pane.drawerContainers.files = null;
                    runtime.ownedContainers.delete(drawerContainer);
                };
            },
            order: 10,
            title: "Files",
        }),
        windowShell.registerDrawerView("left", {
            icon: "search",
            id: "search",
            mount(drawerContainer) {
                /** @type {Array<() => void>} */
                const drawerDisposers = [];
                runtime.ownedContainers.add(drawerContainer);
                pane.drawerContainers.search = drawerContainer;
                pane.drawers.search = buildSearchPaneDom(documentObject, drawerContainer, idPrefix);
                pane.drawers.search.searchInput.value = state.searchQuery ?? "";
                bindSearchPaneListeners(runtime, controllers, pane, drawerDisposers);
                controllers.explorer.syncSearchFilters(pane.paneId);
                return () => {
                    for (const disposeFn of drawerDisposers) {
                        disposeFn();
                    }
                    drawerDisposers.length = 0;
                    drawerContainer.classList.remove("sidebar-search-pane");
                    delete drawerContainer.dataset.appBaseDrawer;
                    pane.drawers.search = null;
                    pane.drawerContainers.search = null;
                    runtime.ownedContainers.delete(drawerContainer);
                };
            },
            onActivate() {
                void openOrRenderCachedSearch(runtime, controllers, pane.paneId);
                if (pane.drawers.search) {
                    focusAndPlaceCaret(pane.drawers.search.searchInput);
                }
            },
            order: 20,
            title: "Search",
        })
    );

    registerWindowRightDrawer(runtime, controllers, pane, idPrefix, {
        default: true,
        domConfig: {
            countId: "backlinks-count",
            filterPlaceholder: "Filter backlinks...",
            heading: "Incoming backlinks",
            listClassName: "link-list",
            listId: "backlinks-list",
        },
        drawerKey: "backlinks",
        filterKey: "backlinksFilter",
        icon: "links-in",
        id: "backlinks",
        order: 10,
        title: "Backlinks",
    });
    registerWindowRightDrawer(runtime, controllers, pane, idPrefix, {
        default: false,
        domConfig: {
            countId: "outgoing-count",
            filterPlaceholder: "Filter outgoing links...",
            heading: "Outgoing interlinks",
            listClassName: "link-list",
            listId: "outgoing-list",
        },
        drawerKey: "outgoing",
        filterKey: "outgoingFilter",
        icon: "links-out",
        id: "outgoing-links",
        order: 20,
        title: "Outgoing links",
    });
    registerWindowRightDrawer(runtime, controllers, pane, idPrefix, {
        default: false,
        domConfig: {
            countId: "outline-count",
            filterPlaceholder: "Filter blocks...",
            heading: "Blocks outline",
            listClassName: "outline-list",
            listId: "block-outline-list",
        },
        drawerKey: "outline",
        filterKey: "outlineFilter",
        icon: "outline",
        id: "blocks-outline",
        order: 30,
        title: "Blocks outline",
    });
}

/**
 * Registers one filterable Right-drawer view on `pane.windowShell`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target window runtime.
 * @param {string} idPrefix Window-scoped element ID prefix.
 * @param {{ default: boolean, domConfig: { countId: string, filterPlaceholder: string, heading: string, listClassName: string, listId: string }, drawerKey: "backlinks" | "outgoing" | "outline", filterKey: "backlinksFilter" | "outgoingFilter" | "outlineFilter", icon: string, id: string, order: number, title: string }} descriptor Drawer view descriptor.
 */
function registerWindowRightDrawer(runtime, controllers, pane, idPrefix, descriptor) {
    const { documentObject } = runtime;
    pane.disposers.push(
        pane.windowShell.registerDrawerView("right", {
            default: descriptor.default,
            icon: descriptor.icon,
            id: descriptor.id,
            mount(drawerContainer) {
                /** @type {Array<() => void>} */
                const drawerDisposers = [];
                runtime.ownedContainers.add(drawerContainer);
                pane.drawerContainers[descriptor.drawerKey] = drawerContainer;
                const paneElements = buildRightListPaneDom(
                    documentObject,
                    drawerContainer,
                    descriptor.domConfig,
                    idPrefix
                );
                paneElements.filterInput.value = pane[descriptor.filterKey] ?? "";
                pane.drawers[descriptor.drawerKey] = paneElements;
                addListener(
                    paneElements.filterInput,
                    "input",
                    () => {
                        pane[descriptor.filterKey] = paneElements.filterInput.value ?? "";
                        controllers.explorer.syncRightPanelViews(pane.paneId);
                        runtime.markSessionStateDirty();
                    },
                    drawerDisposers
                );
                controllers.explorer.syncRightPanelViews(pane.paneId);
                return () => {
                    for (const disposeFn of drawerDisposers) {
                        disposeFn();
                    }
                    drawerDisposers.length = 0;
                    pane.drawers[descriptor.drawerKey] = null;
                    pane.drawerContainers[descriptor.drawerKey] = null;
                    runtime.ownedContainers.delete(drawerContainer);
                };
            },
            order: descriptor.order,
            title: descriptor.title,
        })
    );
}

/**
 * Handles global workspace keyboard shortcuts (`Escape`, `Ctrl/Cmd + O/T/W/N/S/\`) when an `app-base` window is focused.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {KeyboardEvent} event Keydown event.
 */
function handleGlobalKeydown(runtime, controllers, event) {
    const { shell, state } = runtime;
    const key = String(event.key ?? "").toLowerCase();
    if (event.key === "Escape" && state.quickSwitcherOpen) {
        event.preventDefault();
        controllers.explorer.closeQuickSwitcher();
        return;
    }
    if (state.quickSwitcherOpen || shell.isModalOpen?.()) {
        return;
    }
    const focusedWindowId = shell.getFocusedWindowId?.() ?? null;
    const focusedPane =
        focusedWindowId !== null ? (runtime.windows.get(focusedWindowId) ?? null) : null;
    if (focusedPane === null) {
        return;
    }
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) {
        return;
    }
    if (key === "o") {
        event.preventDefault();
        controllers.explorer.openQuickSwitcher();
    } else if (key === "t") {
        event.preventDefault();
        void controllers.navigation.handleNewEmptyTab(focusedPane.paneId);
    } else if (key === "w") {
        event.preventDefault();
        const activeTab = getActiveTab(state.workspace, focusedPane.paneId);
        if (activeTab !== null) {
            void controllers.navigation.handleCloseTab(focusedPane.paneId, activeTab.id);
        }
    } else if (key === "\\") {
        event.preventDefault();
        void controllers.navigation.handleSplitPane(focusedPane.paneId, null, "right");
    } else if (key === "n") {
        event.preventDefault();
        controllers.explorer.openCreateDrawer("entity:document", "", focusedPane.paneId);
    } else if (key === "s") {
        if (
            focusedPane.editMode &&
            focusedPane.rawMode &&
            (focusedPane.activeDetail !== null || focusedPane.activeInvalidNom !== null)
        ) {
            event.preventDefault();
            void controllers.save.saveRawEntity({ fromAutoSave: false }, focusedPane.paneId);
        } else if (focusedPane.activeVaultFile?.kind === "raw_text") {
            event.preventDefault();
            void controllers.save.saveActiveRawTextFile(
                { fromAutoSave: false },
                focusedPane.paneId
            );
        }
    }
}

/**
 * Handles keyboard navigation and selection inside the Quick Switcher input.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {KeyboardEvent} event Keydown event.
 */
function handleQuickSwitcherKeydown(runtime, controllers, event) {
    const { state } = runtime;
    if (event.key === "Escape") {
        event.preventDefault();
        controllers.explorer.closeQuickSwitcher();
        return;
    }
    if (event.key === "ArrowDown" && state.quickSwitcherCandidates.length > 0) {
        event.preventDefault();
        state.quickSwitcherIndex =
            (state.quickSwitcherIndex + 1) % state.quickSwitcherCandidates.length;
        controllers.explorer.updateQuickSwitcherList();
        return;
    }
    if (event.key === "ArrowUp" && state.quickSwitcherCandidates.length > 0) {
        event.preventDefault();
        state.quickSwitcherIndex =
            (state.quickSwitcherIndex - 1 + state.quickSwitcherCandidates.length) %
            state.quickSwitcherCandidates.length;
        controllers.explorer.updateQuickSwitcherList();
        return;
    }
    if (event.key === "Enter") {
        event.preventDefault();
        const chosen = state.quickSwitcherCandidates[state.quickSwitcherIndex] ?? null;
        if (chosen !== null) {
            controllers.explorer.closeQuickSwitcher();
            void controllers.navigation.openEntityById(chosen.id, null, {
                inNewTab: Boolean(event.ctrlKey || event.metaKey),
            });
        }
    }
}

/**
 * Returns true when `targetNode` resides inside one of `app-base`'s mounted containers.
 * @param {Set<HTMLElement>} containers Plugin-owned DOM container set.
 * @param {EventTarget | Node | null} targetNode Candidate event target.
 * @returns {boolean}
 */
function isTargetInsideContainers(containers, targetNode) {
    if (!targetNode) {
        return false;
    }
    for (const container of containers) {
        if (
            container === targetNode ||
            (typeof container?.contains === "function" &&
                container.contains(/** @type {Node} */ (targetNode)))
        ) {
            return true;
        }
    }
    return false;
}

/**
 * Opens the vault's default initial document or empty tab inside one newly mounted window
 * without resetting or disturbing existing sibling windows.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Newly mounted window runtime.
 * @returns {Promise<void>}
 */
async function openDefaultTabInPane(runtime, controllers, pane) {
    const { state } = runtime;
    if (pane.windowShell?.getMetrics?.()?.sizeClass !== "compact") {
        pane.windowShell?.setDrawerOpen("left", true);
    }
    const preferred =
        state.allEntities.find((entry) => entry.id === PREFERRED_STARTER_ENTITY_ID) ??
        state.allEntities[0] ??
        null;
    const firstInvalidNom =
        preferred === null
            ? (state.vaultFiles.find((entry) => entry?.isNom && !entry.entityId) ?? null)
            : null;
    if (preferred !== null) {
        await controllers.navigation.openEntityById(preferred.id, null, {
            paneId: pane.paneId,
        });
    } else if (firstInvalidNom !== null) {
        await controllers.navigation.openVaultFileByPath(firstInvalidNom.relativePath, {
            paneId: pane.paneId,
        });
    } else {
        await controllers.navigation.loadActiveTabFromBackend(pane.paneId, false);
    }
}

/**
 * Persists one `section "editor"` setting in `config.nom` and notifies listeners.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} key Option key (`tab_width`, `auto_format`, or `auto_indent`).
 * @param {boolean | number} value Normalized option value.
 * @param {string} successMessage Toast notice shown on success.
 * @returns {Promise<void>}
 */
async function updateEditorConfigOption(runtime, controllers, key, value, successMessage) {
    const { configApi } = runtime;
    if (typeof configApi?.setOption !== "function") {
        return;
    }
    try {
        const updatedSection = await configApi.setOption(key, value, {
            kind: "module",
            name: "editor",
        });
        controllers.save.applyEditorConfig(
            updatedSection && typeof updatedSection === "object"
                ? /** @type {Record<string, unknown>} */ (updatedSection)
                : null
        );
        controllers.save.setNotice(successMessage, "success");
    } catch (error) {
        controllers.save.setNotice(formatErrorMessage(error), "error");
        await controllers.save.refreshEditorConfig();
    }
}
