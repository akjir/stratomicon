// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Mandatory core `app-base` visual workspace plugin for Stratomicon.
 * Registers Explorer & Search (Left panel), Obsidian-style Backlinks / Outgoing links / Outline (Right panel),
 * a splittable tabbed `.nom` & vault-file Viewport (left/right panes), a single Ribbon app entry, and Status bar
 * vault stats purely via `context.shell` and `context.transport`.
 */

import { createLinkAutocomplete } from "./autocomplete.js";
import { registerCoreNomComponents } from "./block_components.js";
import { createBlockDragController } from "./block_drag.js";
import { resolveContextMenuItems } from "./context_menu_items.js";
import { createEditorSettingsController } from "./editor_settings_view.js";
import { createExplorerController } from "./explorer_controller.js";
import { createFileTreeDragController } from "./file_tree_drag.js";
import { createInlineController } from "./inline_controller.js";
import { createNavigationController } from "./navigation_controller.js";
import { DEFAULT_EDITOR_CONFIG } from "./raw_editor_editing.js";
import { createReactiveSyncController } from "./reactive_sync.js";
import { createSaveController } from "./save_controller.js";
import {
    addListener,
    bindFilesPaneListeners,
    bindSearchPaneListeners,
    bindViewportListeners,
} from "./workspace_bindings.js";
import {
    buildFilesPaneDom,
    buildQuickSwitcherDom,
    buildRightListPaneDom,
    buildSearchPaneDom,
    buildViewportDom,
} from "./workspace_dom.js";
import { focusAndPlaceCaret, formatErrorMessage, readSelectedText } from "./workspace_helpers.js";
import { createTabWorkspace, getActiveTab, getPaneTabs } from "./workspace_model.js";
import {
    createWorkspacePaneRuntime,
    syncPaneHeaderSplitButtons,
} from "./workspace_pane_state.js";
import { createWorkspaceRenderer } from "./workspace_renderer.js";
import {
    APP_BASE_STATE_VERSION,
    captureAppBaseWorkspaceState,
} from "./workspace_session_state.js";

const DEFAULT_AUTO_SAVE_DEBOUNCE_MS = 450;

/**
 * @typedef {import("./workspace_model.js").AppBaseContextMenuActions} AppBaseContextMenuActions
 * @typedef {import("./workspace_model.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_model.js").AppBasePaneRuntime} AppBasePaneRuntime
 * @typedef {import("./workspace_model.js").AppBaseRuntime} AppBaseRuntime
 * @typedef {import("./workspace_model.js").AppBaseState} AppBaseState
 */

/**
 * Activates the core `app-base` UI plugin inside the Stratomicon App Shell.
 * @param {ShellPluginContext} context Host-supplied plugin context (`shell`, `transport`, `documentObject`, `globalObject`).
 * @returns {{ dispose: () => void }}
 */
export function activate(context) {
    const runtime = createWorkspaceRuntime(context);
    registerCoreNomComponents(runtime.globalObject);
    const disposers = [];

    /** @type {AppBaseControllers} */
    const controllers = {
        explorer: null,
        inline: null,
        navigation: null,
        reactive: null,
        renderer: null,
        save: null,
    };
    controllers.save = createSaveController(runtime, controllers);
    controllers.inline = createInlineController(runtime, controllers);
    controllers.renderer = createWorkspaceRenderer(runtime, controllers);
    controllers.navigation = createNavigationController(runtime, controllers);
    controllers.explorer = createExplorerController(runtime, controllers);
    controllers.reactive = createReactiveSyncController(runtime, controllers);

    const contextMenuActions = buildContextMenuActions(runtime, controllers);
    runtime.contextMenuActions = contextMenuActions;
    registerStatusItems(runtime, controllers, disposers);
    registerEditorSettings(runtime, controllers, disposers);
    registerLeftPanelViews(runtime, controllers, disposers);
    registerRightPanelViews(runtime, controllers, disposers);
    registerRibbonActions(runtime, disposers);
    registerViewport(runtime, controllers, disposers);

    bindQuickSwitcherListeners(runtime, controllers, disposers);
    bindGlobalWorkspaceListeners(runtime, controllers, contextMenuActions, disposers);
    controllers.reactive.registerCoreEventHandlers(disposers);
    if (typeof context.state?.registerProvider === "function") {
        disposers.push(
            context.state.registerProvider({
                autoRestore: false,
                capture: () => captureAppBaseWorkspaceState(runtime),
                resetToDefault: () => controllers.reactive.openDefaultInitialTab(),
                restore: (saved) => controllers.reactive.restoreSavedWorkspaceState(saved),
                version: APP_BASE_STATE_VERSION,
            })
        );
    }
    void controllers.save.refreshEditorConfig();

    const initialVault = runtime.shell.getVaultSnapshot();
    if (initialVault) {
        void controllers.reactive.applyVaultSnapshot(initialVault);
    } else {
        void controllers.save.refreshActiveSchema();
    }

    return {
        dispose() {
            runtime.disposed = true;
            controllers.save.clearAutoSaveTimer("all");
            controllers.save.clearRawValidationTimer("all");
            controllers.inline.clearPendingInlineBlur("all");
            controllers.reactive.clearReactiveRefreshTimer();
            controllers.renderer.disposeActiveDisplayView("all");
            controllers.renderer.disposeActivePluginHost("all");
            for (const pane of [runtime.panes.left, runtime.panes.right]) {
                pane.blockDragController?.dispose();
                pane.blockDragController = null;
                for (const disposeListener of pane.disposers) {
                    disposeListener();
                }
                pane.disposers.length = 0;
                pane.viewport = null;
                pane.container = null;
            }
            runtime.fileDragController?.dispose();
            runtime.fileDragController = null;
            runtime.autocomplete.dispose();
            if (runtime.state.searchTimerId !== null) {
                clearTimeout(runtime.state.searchTimerId);
                runtime.state.searchTimerId = null;
            }
            const quickSwitcherOverlay = runtime.elements.quickSwitcher.quickSwitcherOverlay;
            if (quickSwitcherOverlay.parentNode) {
                quickSwitcherOverlay.parentNode.removeChild(quickSwitcherOverlay);
            }
            for (const disposeItem of disposers) {
                disposeItem();
            }
            disposers.length = 0;
        },
    };
}

/**
 * Registers all `app-base` `STRAT-PLUGIN 0.3.0` entity and block Custom Elements into `globalObject`.
 * @param {StratomiconGlobalObject} [globalObject] Target host global scope.
 */
export function registerNomComponents(globalObject) {
    registerCoreNomComponents(globalObject);
}

/**
 * Wires document- and window-level visibility, pointer blur, context menu, and shortcut listeners.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBaseContextMenuActions} contextMenuActions Context menu action callbacks.
 * @param {Array<() => void>} disposers Disposer bucket.
 */
function bindGlobalWorkspaceListeners(runtime, controllers, contextMenuActions, disposers) {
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
                shell.getActiveViewportId() !== "nom-workspace" ||
                shell.isModalOpen?.() ||
                !isTargetInsideContainers(runtime.ownedContainers, targetNode)
            ) {
                return;
            }
            event.preventDefault();
            autocomplete.close();
            const targetPane = runtime.resolvePaneForNode(targetNode);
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
function bindQuickSwitcherListeners(runtime, controllers, disposers) {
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
function buildContextMenuActions(runtime, controllers) {
    return {
        addBlock: (blockType, insertAfterIndex, paneId) =>
            void controllers.inline.handleDisplayAddBlock(blockType, insertAfterIndex, paneId),
        applyInlineFormat: (inputElement, formatKind) =>
            runtime.autocomplete.applyFormatToField(inputElement, formatKind),
        closeOtherTabs: (paneId, keepTabId) =>
            void controllers.navigation.handleCloseOtherTabs(paneId, keepTabId),
        closeSplitPane: (paneId) =>
            void controllers.navigation.handleCloseSplitPane(paneId),
        closeTab: (paneId, tabId) => void controllers.navigation.handleCloseTab(paneId, tabId),
        copyInterlink: (token) => void controllers.explorer.copyInterlinkToken(token),
        copyText: (text, label) => void controllers.explorer.copyPlainText(text, label),
        createEmptyFile: (folderPath) =>
            void controllers.explorer.createEmptyFileInFolder(folderPath),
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
        moveTabToPane: (sourcePaneId, tabId, targetPaneId) =>
            void controllers.navigation.handleMoveTab({
                sourcePaneId,
                tabId,
                targetIndex: getPaneTabs(runtime.state.workspace, targetPaneId).length,
                targetPaneId,
            }),
        navigateLink: (targetId, blockId, paneId) =>
            controllers.navigation.handleNavigateLink(targetId, blockId, paneId),
        newTab: (paneId) => void controllers.navigation.handleNewEmptyTab(paneId),
        openCreateDrawer: (preset, folderPath) =>
            controllers.explorer.openCreateDrawer(preset, folderPath),
        openEditorSettings: () => {
            if (typeof runtime.shell.openSettings === "function") {
                runtime.shell.openSettings("editor");
            }
        },
        openEntity: (entityId, inNewTab, paneId) =>
            void controllers.navigation.openEntityById(entityId, null, { inNewTab, paneId }),
        openFolderDrawer: (folderPath) => controllers.explorer.openFolderDrawer(folderPath),
        openQuickSwitcher: () => controllers.explorer.openQuickSwitcher(),
        openVaultFile: (relativePath, inNewTab, paneId) =>
            void controllers.navigation.openVaultFileByPath(relativePath, { inNewTab, paneId }),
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
        splitPane: (sourcePaneId, tabId = null) =>
            void controllers.navigation.handleSplitPane(sourcePaneId, tabId),
        startInlineBlock: (blockId, paneId) =>
            void controllers.inline.startInlineEdit(
                { blockId, focusHint: null, kind: "block" },
                paneId
            ),
        startInlineFileRename: (relativePath) =>
            controllers.explorer.startInlineFileRename(relativePath),
        startInlineFolderRename: (folderPath) =>
            controllers.explorer.startInlineFolderRename(folderPath),
        toggleCollapseAllFolders: () => controllers.explorer.toggleCollapseAllFolders(),
        toggleColorTheme: () => runtime.shell.toggleTheme(),
        toggleFolder: (folderPath) => controllers.explorer.toggleFolderCollapsed(folderPath),
    };
}

/**
 * Initializes the monomorphic shared runtime object for one `app-base` activation.
 * @param {ShellPluginContext} context Host-supplied plugin activation context.
 * @returns {AppBaseRuntime}
 */
function createWorkspaceRuntime(context) {
    const documentObject = context.documentObject ?? globalThis.document;
    const globalObject = context.globalObject ?? globalThis;
    const autoSaveDebounceMs =
        Number.isFinite(context.autoSaveDebounceMs) && context.autoSaveDebounceMs >= 0
            ? context.autoSaveDebounceMs
            : DEFAULT_AUTO_SAVE_DEBOUNCE_MS;

    /** @type {AppBaseState} */
    const state = {
        activeSchema: null,
        allEntities: [],
        backlinksFilter: "",
        collapsedFolders: new Set(),
        editorConfig: { ...DEFAULT_EDITOR_CONFIG },
        entityLookup: new Map(),
        fileTree: { files: [], folders: [] },
        filterDirective: "all",
        inFlightSavePromise: null,
        isCommittingRename: false,
        outgoingFilter: "",
        outlineFilter: "",
        pendingActiveEntityRefresh: false,
        pendingActiveFileRefresh: false,
        pendingActiveLinksRefresh: false,
        quickSwitcherCandidates: [],
        quickSwitcherIndex: 0,
        quickSwitcherOpen: false,
        reactiveRefreshTimerId: null,
        renamingFilePath: null,
        renamingFolderPath: null,
        searchQuery: "",
        searchTimerId: null,
        splitRatio: 0.5,
        stats: null,
        vaultFiles: [],
        vaultFolders: [],
        vaultGeneration: 0,
        workspace: createTabWorkspace(),
    };

    const panes = {
        left: createWorkspacePaneRuntime("left"),
        right: createWorkspacePaneRuntime("right"),
    };

    const elements = {
        backlinks: null,
        files: null,
        outgoing: null,
        outline: null,
        quickSwitcher: buildQuickSwitcherDom(documentObject),
        search: null,
        statsNode: null,
    };

    /**
     * Resolves a pane runtime by explicit ID or falls back to the currently focused pane.
     * @param {ViewportPaneId | null} [paneId] Optional pane ID.
     * @returns {AppBasePaneRuntime}
     */
    const getPane = (paneId = null) => {
        if (paneId === "right") {
            return panes.right;
        }
        if (paneId === "left") {
            return panes.left;
        }
        return state.workspace.split && state.workspace.focusedPaneId === "right"
            ? panes.right
            : panes.left;
    };

    const getFocusedPane = () => getPane(null);
    const getVisiblePanes = () => (state.workspace.split ? [panes.left, panes.right] : [panes.left]);
    const getMountedPanes = () => {
        const mounted = [];
        if (panes.left.viewport !== null) {
            mounted.push(panes.left);
        }
        if (panes.right.viewport !== null) {
            mounted.push(panes.right);
        }
        return mounted;
    };
    const resolvePaneForNode = (targetNode) => {
        if (
            targetNode &&
            panes.right.container &&
            (panes.right.container === targetNode ||
                (typeof panes.right.container.contains === "function" &&
                    panes.right.container.contains(/** @type {Node} */ (targetNode))))
        ) {
            return panes.right;
        }
        if (
            targetNode &&
            panes.left.container &&
            (panes.left.container === targetNode ||
                (typeof panes.left.container.contains === "function" &&
                    panes.left.container.contains(/** @type {Node} */ (targetNode))))
        ) {
            return panes.left;
        }
        return getFocusedPane();
    };

    const autocomplete = createLinkAutocomplete({
        documentObject,
        getContext: () => {
            const focusedPane = getFocusedPane();
            return {
                activeBlocks:
                    focusedPane.draftFile?.entity.blocks ??
                    focusedPane.activeDetail?.file.entity.blocks ??
                    [],
                activeEntityId: focusedPane.activeDetail?.file.entity.id ?? null,
                entities: state.allEntities,
            };
        },
        globalObject,
    });

    return {
        autoSaveDebounceMs,
        autocomplete,
        configApi: context.config ?? null,
        contextMenuActions: null,
        disposed: false,
        documentObject,
        editorSettings: null,
        elements,
        fileDragController: null,
        filesApi: context.files ?? null,
        getFocusedPane,
        getMountedPanes,
        getPane,
        getVisiblePanes,
        globalObject,
        importPluginModule: context.importPluginModule,
        markSessionStateDirty: () => {
            context.state?.markDirty();
        },
        ownedContainers: new Set([elements.quickSwitcher.quickSwitcherOverlay]),
        panes,
        pluginId: context.plugin?.id ?? "app-base",
        pointerState: {
            pointerDown: false,
            pointerDownTarget: null,
        },
        resolvePaneForNode,
        shell: context.shell,
        state,
        stateApi: context.state ?? null,
        transport: context.transport,
    };
}

/**
 * Handles global workspace keyboard shortcuts (`Escape`, `Ctrl/Cmd + O/T/W/N/S/\`) scoped to the focused pane.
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
    if (shell.getActiveViewportId() !== "nom-workspace" || shell.isModalOpen?.()) {
        return;
    }
    if (!(event.ctrlKey || event.metaKey) || event.altKey) {
        return;
    }
    const focusedPane = runtime.getFocusedPane();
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
        void controllers.navigation.handleSplitPane(focusedPane.paneId);
    } else if (key === "n") {
        event.preventDefault();
        controllers.explorer.openCreateDrawer("entity:document");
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
 * Registers the `Editor` settings section in the Settings modal for tab width and `.nom` auto-formatting.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {Array<() => void>} disposers Disposer bucket.
 */
function registerEditorSettings(runtime, controllers, disposers) {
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
            paneElementId: "settings-pane-editor",
            tabElementId: "settings-tab-editor",
            title: "Editor",
        })
    );
}

/**
 * Persists one `section "editor"` setting in `config.nom` and notifies listeners.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} key Option key (`tab_width`, `auto_format`, or `auto_indent`).
 * @param {boolean | number} value Normalized option value.
 * @param {string} successMessage Status notice shown on success.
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

/**
 * Registers the Left Panel `files` and `search` views in the App Shell (Region 2).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {Array<() => void>} disposers Disposer bucket.
 */
function registerLeftPanelViews(runtime, controllers, disposers) {
    const { documentObject, elements, shell } = runtime;
    disposers.push(
        shell.registerPanelView("left", {
            default: true,
            icon: "folder",
            id: "files",
            mount(container) {
                runtime.ownedContainers.add(container);
                elements.files = buildFilesPaneDom(documentObject, container, shell.createIcon);
                runtime.fileDragController = createFileTreeDragController({
                    documentObject,
                    globalObject: runtime.globalObject,
                    scrollContainer: elements.files.treeScroll,
                    treeContainer: elements.files.documentList,
                });
                bindFilesPaneListeners(runtime, controllers, disposers);
                return () => {
                    runtime.ownedContainers.delete(container);
                    runtime.fileDragController?.dispose();
                    runtime.fileDragController = null;
                };
            },
            order: 10,
            paneElementId: "sidebar-files-pane",
            tabElementId: "sidebar-tab-files",
            title: "Files",
        }),
        shell.registerPanelView("left", {
            icon: "search",
            id: "search",
            mount(container) {
                runtime.ownedContainers.add(container);
                elements.search = buildSearchPaneDom(documentObject, container);
                bindSearchPaneListeners(runtime, controllers, disposers);
                controllers.explorer.syncSearchFilters();
                return () => {
                    runtime.ownedContainers.delete(container);
                };
            },
            onActivate() {
                void controllers.explorer.applySearchAndFilter();
                if (elements.search) {
                    focusAndPlaceCaret(elements.search.searchInput);
                }
            },
            order: 20,
            paneClassName: "sidebar-search-pane",
            paneElementId: "sidebar-search-pane",
            tabElementId: "sidebar-tab-search",
            title: "Search",
        })
    );
}

/**
 * Registers the Ribbon app entry for the base workspace (Region 4).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {Array<() => void>} disposers Disposer bucket.
 */
function registerRibbonActions(runtime, disposers) {
    const { shell } = runtime;
    disposers.push(
        shell.registerRibbonAction({
            elementId: "ribbon-workspace-button",
            icon: "workspace",
            id: "workspace",
            isActive: () => shell.getActiveViewportId() === "nom-workspace",
            onClick: () => shell.activateViewport("nom-workspace"),
            order: 10,
            title: "Workspace",
            tooltip: "Workspace",
        })
    );
}

/**
 * Registers one filterable right-panel list view and binds its filter input to `stateKey`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {Array<() => void>} disposers Disposer bucket.
 * @param {{ default: boolean, domConfig: { countId: string, filterPlaceholder: string, heading: string, listClassName: string, listId: string }, elementKey: string, filterStateKey: "backlinksFilter" | "outgoingFilter" | "outlineFilter", icon: string, id: string, order: number, paneElementId: string, tabElementId: string, title: string }} descriptor Right-panel view registration descriptor.
 */
function registerRightListPanelView(runtime, controllers, disposers, descriptor) {
    const { documentObject, elements, shell, state } = runtime;
    disposers.push(
        shell.registerPanelView("right", {
            default: descriptor.default,
            icon: descriptor.icon,
            id: descriptor.id,
            mount(container) {
                runtime.ownedContainers.add(container);
                const paneElements = buildRightListPaneDom(
                    documentObject,
                    container,
                    descriptor.domConfig
                );
                elements[descriptor.elementKey] = paneElements;
                addListener(
                    paneElements.filterInput,
                    "input",
                    () => {
                        state[descriptor.filterStateKey] = paneElements.filterInput.value ?? "";
                        controllers.explorer.syncRightPanelViews();
                        runtime.markSessionStateDirty();
                    },
                    disposers
                );
                return () => {
                    runtime.ownedContainers.delete(container);
                };
            },
            order: descriptor.order,
            paneClassName: "right-view-pane",
            paneElementId: descriptor.paneElementId,
            tabElementId: descriptor.tabElementId,
            title: descriptor.title,
        })
    );
}

/**
 * Registers the Right Panel `backlinks`, `outgoing-links`, and `blocks-outline` views (Region 3).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {Array<() => void>} disposers Disposer bucket.
 */
function registerRightPanelViews(runtime, controllers, disposers) {
    registerRightListPanelView(runtime, controllers, disposers, {
        default: true,
        domConfig: {
            countId: "backlinks-count",
            filterPlaceholder: "Filter backlinks...",
            heading: "Incoming backlinks",
            listClassName: "link-list",
            listId: "backlinks-list",
        },
        elementKey: "backlinks",
        filterStateKey: "backlinksFilter",
        icon: "links-in",
        id: "backlinks",
        order: 10,
        paneElementId: "right-pane-backlinks",
        tabElementId: "right-tab-backlinks",
        title: "Backlinks",
    });
    registerRightListPanelView(runtime, controllers, disposers, {
        default: false,
        domConfig: {
            countId: "outgoing-count",
            filterPlaceholder: "Filter outgoing links...",
            heading: "Outgoing interlinks",
            listClassName: "link-list",
            listId: "outgoing-list",
        },
        elementKey: "outgoing",
        filterStateKey: "outgoingFilter",
        icon: "links-out",
        id: "outgoing-links",
        order: 20,
        paneElementId: "right-pane-outgoing",
        tabElementId: "right-tab-outgoing",
        title: "Outgoing links",
    });
    registerRightListPanelView(runtime, controllers, disposers, {
        default: false,
        domConfig: {
            countId: "outline-count",
            filterPlaceholder: "Filter blocks...",
            heading: "Blocks outline",
            listClassName: "outline-list",
            listId: "block-outline-list",
        },
        elementKey: "outline",
        filterStateKey: "outlineFilter",
        icon: "outline",
        id: "blocks-outline",
        order: 30,
        paneElementId: "right-pane-outline",
        tabElementId: "right-tab-outline",
        title: "Blocks outline",
    });
}

/**
 * Registers the Status Bar vault statistics item (Region 1).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {Array<() => void>} disposers Disposer bucket.
 */
function registerStatusItems(runtime, controllers, disposers) {
    const { documentObject, elements, shell } = runtime;
    disposers.push(
        shell.registerStatusItem({
            align: "right",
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
            order: 10,
        })
    );
}

/**
 * Registers the splittable central tabbed `nom-workspace` Viewport (Region 5, tabs opt-in in Region 6).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {Array<() => void>} disposers Plugin-level disposer bucket.
 */
function registerViewport(runtime, controllers, disposers) {
    const { autocomplete, documentObject, globalObject, shell, state } = runtime;
    disposers.push(
        shell.registerViewport({
            default: true,
            id: "nom-workspace",
            mount({ container, paneId }) {
                const resolvedPaneId = paneId === "right" ? "right" : "left";
                const pane = runtime.getPane(resolvedPaneId);
                runtime.ownedContainers.add(container);
                pane.container = container;
                pane.viewport = buildViewportDom(
                    documentObject,
                    container,
                    shell.createIcon,
                    resolvedPaneId
                );
                pane.blockDragController = createBlockDragController({
                    documentObject,
                    globalObject,
                    scrollContainer: pane.viewport.workspaceScroll,
                });
                bindViewportListeners(runtime, controllers, pane);
                syncPaneHeaderSplitButtons(runtime);

                if (pane.activeVaultFile !== null) {
                    controllers.navigation.pushTabsToShell();
                    controllers.renderer.renderActiveVaultFilePane(resolvedPaneId);
                } else {
                    controllers.renderer.renderActiveWorkspace(resolvedPaneId, {
                        syncRawText: true,
                    });
                }
                const mountedActiveTab = getActiveTab(state.workspace, resolvedPaneId);
                if (
                    mountedActiveTab !== null &&
                    mountedActiveTab.highlightedBlockId === null &&
                    Number.isFinite(mountedActiveTab.scrollTop) &&
                    mountedActiveTab.scrollTop > 0 &&
                    pane.viewport?.workspaceScroll
                ) {
                    pane.viewport.workspaceScroll.scrollTop = mountedActiveTab.scrollTop;
                }

                if (
                    resolvedPaneId === "left" &&
                    state.workspace.split &&
                    !shell.isViewportSplit?.()
                ) {
                    shell.setViewportSplit(true, {
                        focusPane: state.workspace.focusedPaneId,
                        ratio: state.splitRatio,
                    });
                }

                return () => {
                    const activeTabOnUnmount = getActiveTab(state.workspace, resolvedPaneId);
                    if (
                        activeTabOnUnmount !== null &&
                        Number.isFinite(pane.viewport?.workspaceScroll?.scrollTop)
                    ) {
                        activeTabOnUnmount.scrollTop = Math.max(
                            0,
                            Math.round(pane.viewport.workspaceScroll.scrollTop)
                        );
                    }
                    runtime.ownedContainers.delete(container);
                    controllers.renderer.disposeActiveDisplayView(resolvedPaneId);
                    controllers.renderer.disposeActivePluginHost(resolvedPaneId);
                    pane.blockDragController?.dispose();
                    pane.blockDragController = null;
                    for (const disposeListener of pane.disposers) {
                        disposeListener();
                    }
                    pane.disposers.length = 0;
                    pane.viewport = null;
                    pane.container = null;
                };
            },
            onFocusPane(paneId) {
                const resolvedPaneId = paneId === "right" ? "right" : "left";
                state.workspace.focusedPaneId = resolvedPaneId;
                autocomplete.close();
                controllers.explorer.syncRightPanelViews();
                controllers.explorer.renderFileTree();
                runtime.markSessionStateDirty();
            },
            order: 10,
            splittable: true,
            tabs: true,
            title: "Workspace",
        })
    );
}
