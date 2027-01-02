// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Tile Shell registrations (`app-docs:documents` multi-window type with per-window
 * Left/Right drawers, Editor and History settings section), context-menu action map,
 * and global keyboard listeners for `app-docs`.
 */

import { cancelRuntimeTimer, logDocsDiagnostic } from "./app_docs_runtime.js";
import { createBlockDragController } from "./block_drag.js";
import {
    buildPasteAsSubmenuItems,
    copyOrCutBlock,
    copyOrCutVaultEntries,
    copyOrCutVaultEntry,
    cutFromTextInput,
    importOsFilesIntoFolder,
    insertBlocksIntoPane,
    insertTextIntoInput,
    pasteBlocksIntoPane,
    pasteIntoFolder,
    pasteIntoTextInput,
    registerAppDocsClipboardActions,
    registerAppDocsWindowClipboardTarget,
} from "./clipboard_actions.js";
import { registerAppDocsContextActions } from "./context_menu_actions.js";
import { resolveContextMenuDescriptor } from "./context_menu_items.js";
import { createEditorSettingsController } from "./editor_settings_view.js";
import { createFileTreeDragController, createFileTreeDropTarget } from "./file_tree_drag.js";
import {
    buildCanonicalVaultPathMap,
    normalizeOsPathForVaultMatch,
    toAsciiLowerCase,
} from "./file_tree_drop_model.js";
import { buildHistoryDrawerDom, refreshHistoryDrawer } from "./history_drawer_view.js";
import { displayOpenedInvalidNom, displayOpenedVaultFile } from "./pane_loader.js";
import { openOrRenderCachedSearch } from "./search_inspector_controller.js";
import { toggleUnlinkedMentionsExpanded } from "./unlinked_mentions_controller.js";
import { buildUnlinkedMentionsSectionDom } from "./unlinked_mentions_view.js";
import { disposeVaultFileTreeCache, trimVaultFileTreeMemory } from "./views.js";
import { syncWindowShellHeaderActions } from "./window_controller.js";
import {
    addListener,
    bindFilesPaneListeners,
    bindSearchPaneListeners,
    bindViewportListeners,
} from "./workspace_bindings.js";
import {
    buildBookmarksPaneDom,
    buildFilesPaneDom,
    buildRightListPaneDom,
    buildSearchPaneDom,
    buildTagsPaneDom,
    buildViewportDom,
} from "./workspace_dom.js";
import {
    expandAncestorFolders,
    focusAndPlaceCaret,
    formatErrorMessage,
    normalizeVaultRelativePath,
    populateEntityCreateSelect,
    readSelectedText,
} from "./workspace_helpers.js";
import {
    ensureWindowPane,
    getActiveWindowView,
    removeWindowPane,
} from "./workspace_model.js";
import {
    createWorkspacePaneRuntime,
    resetPaneRuntimeState,
} from "./workspace_pane_state.js";

export const APP_DOCS_WINDOW_TYPE_ID = "app-docs:documents";
const DUPLICATE_SLASH_PATTERN = /\/{2,}/g;
const PREFERRED_STARTER_ENTITY_ID = "4wElC0mE1a";
const TRAILING_SLASH_PATTERN = /\/+$/;
const WINDOWS_OS_PATH_PATTERN = /^(?:[A-Za-z]:(?:\/|$)|\/\/[^/])/;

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
                controllers.hoverPreview?.close?.();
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
            controllers.hoverPreview?.close?.();
            const selectedText = readSelectedText(documentObject, globalObject, targetNode);
            const descriptor = resolveContextMenuDescriptor(targetNode, {
                actions: contextMenuActions,
                canRevealInExplorer: Boolean(
                    shell.getPlatformCapabilities?.()?.revealInExplorerSupported
                ),
                clipboardInfo: shell.clipboard?.getInfo?.() ?? null,
                isRawDirty: controllers.save.isRawDirty(targetPane.paneId),
                pane: targetPane,
                paneId: targetPane.paneId,
                selectedText,
                state,
            });
            if (typeof shell.openContextMenu === "function") {
                shell.openContextMenu({
                    clientX: event.clientX,
                    clientY: event.clientY,
                    context: descriptor.context,
                    items: descriptor.items,
                    trigger: event,
                });
                return;
            }
            shell.showContextMenu(event.clientX, event.clientY, descriptor.items);
        },
        disposers
    );
    registerAppDocsContextActions(runtime, contextMenuActions, disposers);
    registerAppDocsClipboardActions(runtime, controllers, disposers);
    addListener(
        documentObject,
        "keydown",
        (event) => handleGlobalKeydown(runtime, controllers, event),
        disposers
    );
    controllers.hoverPreview?.bindGlobalListeners?.(disposers);
}

/**
 * Builds the context-menu action callback map consumed by `resolveContextMenuItems`.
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
        applyTemplate: (paneId) =>
            void controllers.explorer.openApplyTemplateDialog?.(paneId),
        bookmarkActiveView: (paneId) =>
            controllers.bookmarksTags?.openBookmarkDialogForActiveView(paneId),
        bookmarkTarget: (target, paneId) =>
            controllers.bookmarksTags?.openBookmarkDialog(target, paneId),
        clearTreeSelection: (paneId) =>
            Boolean(controllers.explorer.clearTreeSelection?.(paneId)),
        copyBlock: (blockIndex, paneId) =>
            void copyOrCutBlock(runtime, controllers, blockIndex, "copy", paneId),
        copyInterlink: (token) => void controllers.explorer.copyInterlinkToken(token),
        copyText: (text, label) => void controllers.explorer.copyPlainText(text, label),
        copyVaultEntries: (entries) =>
            void copyOrCutVaultEntries(runtime, controllers, entries, "copy"),
        copyVaultEntry: (entry) => void copyOrCutVaultEntry(runtime, controllers, entry, "copy"),
        createBookmarkGroup: (parentGroupPath, paneId) =>
            void controllers.bookmarksTags?.promptCreateSubgroup(parentGroupPath, paneId),
        createEmptyFile: (folderPath, paneId) =>
            void controllers.explorer.createEmptyFileInFolder(folderPath, paneId),
        createFromTemplateById: (templateId, paneId) =>
            void controllers.explorer.openNewFromTemplateDialog?.({
                initialTemplateId: templateId,
                lockedTemplate: true,
                paneId,
            }),
        createPlainTextFile: (folderPath, paneId) =>
            void controllers.explorer.createPlainTextFileInFolder?.(folderPath, paneId),
        cutBlock: (blockIndex, paneId) =>
            void copyOrCutBlock(runtime, controllers, blockIndex, "cut", paneId),
        cutInputSelection: (inputElement) => void cutFromTextInput(runtime, inputElement),
        cutVaultEntries: (entries) =>
            void copyOrCutVaultEntries(runtime, controllers, entries, "cut"),
        cutVaultEntry: (entry) => void copyOrCutVaultEntry(runtime, controllers, entry, "cut"),
        deleteBookmarkGroup: (groupPath, paneId) =>
            void controllers.bookmarksTags?.promptDeleteGroup(groupPath, paneId),
        deleteEntity: (entityId) =>
            void controllers.navigation.deleteEntityById(entityId, { confirm: true }),
        deleteFolder: (folderPath) =>
            void controllers.explorer.deleteFolderByPath?.(folderPath),
        deleteSelectedTreeEntries: (entries, paneId) =>
            void controllers.explorer.deleteSelectedEntries?.(entries, paneId),
        deleteVaultFile: (relativePath) =>
            void controllers.explorer.deleteVaultFileByPath?.(relativePath),
        filterTagInSearch: (tagPath, paneId) =>
            controllers.bookmarksTags?.openTagInSearch(tagPath, paneId),
        formatRawSource: (paneId) => {
            controllers.save.formatRawBuffer(paneId);
        },
        jumpToRawError: (paneId) => {
            controllers.save.jumpToRawError(paneId);
        },
        moveBlock: (blockIndex, delta, paneId) =>
            void controllers.inline.handleQuickMoveBlock(blockIndex, delta, paneId),
        moveFolder: (folderPath, paneId) =>
            void controllers.explorer.promptMoveFolder?.(folderPath, paneId),
        moveSelectedTreeEntries: (entries, paneId) =>
            void controllers.explorer.promptMoveSelectedEntries?.(entries, paneId),
        navigateLink: (targetId, blockId, paneId, inNewWindow = false) =>
            controllers.navigation.handleNavigateLink(targetId, blockId, paneId, inNewWindow),
        newFromTemplate: (folderPath = "", paneId) =>
            void controllers.explorer.openNewFromTemplateDialog?.({
                folderPrefix: folderPath,
                paneId,
            }),
        newWindow: (sourcePaneId) => controllers.navigation.handleNewEmptyWindow(sourcePaneId),
        openBlockInsertPicker: (blockId, blockIndex, insertPosition = "above", paneId) =>
            void controllers.inline.handleOpenInlineBlockPicker(
                blockId,
                blockIndex,
                insertPosition,
                paneId,
                { allowToggleClose: false }
            ),
        openBookmarkTarget: (item, openInNewWindow, paneId) =>
            void controllers.bookmarksTags?.openBookmarkTarget(item, openInNewWindow, paneId),
        openCreateDrawer: (preset, folderPath, paneId) =>
            controllers.explorer.openCreateDrawer(preset, folderPath, paneId),
        openEditorSettings: () => {
            if (typeof runtime.shell.openSettings === "function") {
                runtime.shell.openSettings("editor");
            }
        },
        openEntity: (entityId, paneId) =>
            void controllers.navigation.openEntityById(entityId, null, { paneId }),
        openEntityInNewWindow: (entityId, placement = "auto", sourcePaneId, blockId = null) =>
            controllers.navigation.openEntityInNewWindow(entityId, placement, sourcePaneId, blockId),
        openExternalLink: (kind, target, label = null) => {
            if (typeof runtime.shell.openExternalLink === "function") {
                void runtime.shell.openExternalLink(kind, target, { label });
            }
        },
        openFolderDrawer: (folderPath, paneId) =>
            controllers.explorer.openFolderDrawer(folderPath, paneId),
        openQuickSwitcher: () => controllers.explorer.openQuickSwitcher(),
        openVaultFile: (relativePath, paneId) =>
            void controllers.navigation.openVaultFileByPath(relativePath, { paneId }),
        openVaultFileInNewWindow: (relativePath, placement = "auto", sourcePaneId) =>
            void controllers.navigation.openVaultFileInNewWindow(
                relativePath,
                placement,
                sourcePaneId
            ),
        pasteBlock: (insertIndex, paneId) =>
            void pasteBlocksIntoPane(runtime, controllers, paneId, insertIndex),
        pasteIntoFolder: (folderPath) =>
            void pasteIntoFolder(runtime, controllers, folderPath),
        pasteIntoInput: (inputElement, isPlainUnformatted = false) =>
            void pasteIntoTextInput(runtime, inputElement, isPlainUnformatted),
        resolvePasteAsItems: (surfaceContext) => {
            const paneId =
                typeof surfaceContext?.paneId === "string" ? surfaceContext.paneId : undefined;
            const insertIndex =
                typeof surfaceContext?.insertIndex === "number"
                    ? surfaceContext.insertIndex
                    : null;
            const folderPath =
                typeof surfaceContext?.folderPath === "string" ? surfaceContext.folderPath : "";
            const inputElement =
                /** @type {HTMLInputElement | HTMLTextAreaElement | null} */ (
                    surfaceContext?.inputElement ?? null
                );
            return buildPasteAsSubmenuItems(runtime, {
                importSystemFiles: (hostPaths) =>
                    importOsFilesIntoFolder(runtime, controllers, hostPaths, folderPath),
                insertBlocks: (blocks) =>
                    insertBlocksIntoPane(runtime, controllers, paneId, blocks, insertIndex),
                insertText:
                    inputElement !== null
                        ? (text) => insertTextIntoInput(inputElement, text)
                        : undefined,
                surface: surfaceContext?.surface ?? "global",
            });
        },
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
        removeBookmark: (kind, target) => controllers.bookmarksTags?.removeBookmark(kind, target),
        renameBookmarkGroup: (groupPath, paneId) =>
            void controllers.bookmarksTags?.promptRenameGroup(groupPath, paneId),
        revealFolderInFiles: (folderPath, paneId) =>
            controllers.bookmarksTags?.revealFolderInFiles(folderPath, paneId),
        revealInExplorer: (relativePath) =>
            void controllers.explorer.revealFileInExplorer(relativePath),
        revertRawEntity: (paneId) => {
            controllers.save.revertRawEntity(paneId);
        },
        saveAsTemplate: (entityId = null, paneId) =>
            void controllers.explorer.openSaveAsTemplateDialog?.({ entityId, paneId }),
        saveRawEntity: (paneId) =>
            void controllers.save.saveRawEntity({ fromAutoSave: false }, paneId),
        selectAllTreeItems: (paneId) => controllers.explorer.selectAllTreeItems?.(paneId),
        setBlockFixedMode: (blockIndex, nextMode, paneId) =>
            void controllers.inline.handleSetBlockFixedMode(blockIndex, nextMode, paneId),
        setEditMode: (nextEditMode, paneId) =>
            void controllers.navigation.setEditMode(nextEditMode, paneId),
        setRawMode: (nextRawMode, paneId) =>
            void controllers.navigation.setRawMode(nextRawMode, paneId),
        startInlineBlock: (blockId, paneId) =>
            void controllers.inline.startInlineEdit(
                { blockId, focusHint: null, kind: "block" },
                paneId
            ),
        startInlineFileRename: (relativePath, paneId) =>
            controllers.explorer.startInlineFileRename(relativePath, paneId),
        startInlineFolderRename: (folderPath, paneId) =>
            controllers.explorer.startInlineFolderRename(folderPath, paneId),
        toggleBookmarkGroup: (groupPath) =>
            controllers.bookmarksTags?.toggleGroupCollapsed(groupPath),
        toggleCollapseAllBookmarkGroups: () =>
            controllers.bookmarksTags?.toggleCollapseAllGroups(),
        toggleCollapseAllFolders: () => controllers.explorer.toggleCollapseAllFolders(),
        toggleCollapseAllTags: () => controllers.bookmarksTags?.toggleCollapseAllTags(),
        toggleColorTheme: () => runtime.shell.toggleTheme(),
        toggleFolder: (folderPath) => controllers.explorer.toggleFolderCollapsed(folderPath),
        toggleTagNode: (tagKey) => controllers.bookmarksTags?.toggleTagCollapsed(tagKey),
    };
}

/**
 * Handles OS external file drops onto a mounted `app-docs` window by opening matching vault files.
 * Strips Windows extended-length verbatim prefixes (`\\?\`, `\\?\UNC\`) and falls back to ASCII
 * case-insensitive vault path resolution when the active vault root is a Windows drive or UNC path.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target window runtime.
 * @param {ExternalFileDropEvent} dropEvent Host-delivered file drop payload.
 */
export function handleExternalFileDropInPane(runtime, controllers, pane, dropEvent) {
    const paths = Array.isArray(dropEvent?.paths) ? dropEvent.paths : [];
    if (paths.length === 0) {
        return;
    }
    const vaultPath = runtime.shell.getVaultSnapshot?.()?.vaultPath ?? "";
    const normalizedVaultRoot = normalizeOsPathForVaultMatch(vaultPath).replace(
        TRAILING_SLASH_PATTERN,
        ""
    );
    const caseInsensitiveVault = WINDOWS_OS_PATH_PATTERN.test(normalizedVaultRoot);
    const rootPrefix = normalizedVaultRoot.length > 0 ? `${normalizedVaultRoot}/` : "";
    const loweredRootPrefix = caseInsensitiveVault ? toAsciiLowerCase(rootPrefix) : "";
    /** @type {Map<string, string> | null} */
    let canonicalPathByLower = null;

    /**
     * Resolves a normalized candidate path to its canonical vault path (exact first, then Windows ASCII fold).
     * @param {string} candidate Normalized vault-relative candidate path.
     * @returns {string | null}
     */
    const resolveExistingVaultPath = (candidate) => {
        if (candidate.length === 0) {
            return null;
        }
        if (runtime.state.entityPathLookup?.has(candidate)) {
            return candidate;
        }
        const exactFile = runtime.state.vaultFiles.find((file) => file.relativePath === candidate);
        if (exactFile) {
            return exactFile.relativePath;
        }
        if (!caseInsensitiveVault) {
            return null;
        }
        if (canonicalPathByLower === null) {
            canonicalPathByLower = buildCanonicalVaultPathMap(
                runtime.state.vaultFiles,
                runtime.state.entityPathLookup
            );
        }
        return canonicalPathByLower.get(toAsciiLowerCase(candidate)) ?? null;
    };

    let openedAny = false;
    for (const rawPath of paths) {
        if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
            continue;
        }
        const normalizedDrop = normalizeOsPathForVaultMatch(rawPath);
        const matchesVaultRoot =
            rootPrefix.length > 0 &&
            (caseInsensitiveVault
                ? toAsciiLowerCase(normalizedDrop).startsWith(loweredRootPrefix)
                : normalizedDrop.startsWith(rootPrefix));
        /** @type {string | null} */
        let relativePath = null;
        if (matchesVaultRoot) {
            const extracted = normalizeVaultRelativePath(
                normalizedDrop.slice(rootPrefix.length).replace(DUPLICATE_SLASH_PATTERN, "/")
            );
            if (extracted.length > 0) {
                relativePath = resolveExistingVaultPath(extracted) ?? extracted;
            }
        } else {
            const candidate = normalizeVaultRelativePath(
                normalizedDrop.replace(DUPLICATE_SLASH_PATTERN, "/")
            );
            relativePath = resolveExistingVaultPath(candidate);
        }
        if (relativePath !== null && relativePath.length > 0) {
            void controllers.navigation.openVaultFileByPath(relativePath, {
                inNewWindow: openedAny,
                paneId: pane.paneId,
            });
            openedAny = true;
        }
    }
    if (!openedAny) {
        controllers.save.setNotice(
            "Dropped files must be located inside the active vault to open them.",
            "info"
        );
    }
}

/**
 * Registers the `Editor` settings section in the Settings modal for tab width, `.nom`
 * auto-formatting, and document version history retention.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {Array<() => void>} disposers Disposer bucket.
 */
export function registerEditorSettings(runtime, controllers, disposers) {
    const { documentObject, shell, state } = runtime;
    runtime.editorSettings = createEditorSettingsController({
        documentObject,
        getEditorConfig: () => state.editorConfig,
        getHistoryConfig: () => state.historyConfig,
        onUpdateHistoryOption: (key, value, successMessage) =>
            updateHistoryConfigOption(runtime, controllers, key, value, successMessage),
        onUpdateOption: (key, value, successMessage) =>
            updateEditorConfigOption(runtime, controllers, key, value, successMessage),
        ui: runtime.ui ?? null,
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
                void controllers.save.refreshHistoryConfig?.();
            },
            order: 20,
            title: "Editor",
        })
    );
}

/**
 * Registers the multi-window `app-docs:documents` Tile Window type (`window_mode multi`,
 * `capabilities ["nom_entity_host", "vault_file_host"]`) with per-window Left (`files`, `search`)
 * and Right (`backlinks`, `outgoing-links`, `blocks-outline`, `history`) drawers.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {Array<() => void>} disposers Plugin-level disposer bucket.
 */
export function registerWorkspaceWindowType(runtime, controllers, disposers) {
    const { documentObject, globalObject, shell, state } = runtime;
    disposers.push(
        shell.mountWindowSlot(APP_DOCS_WINDOW_TYPE_ID, {
            mount({ container, launchParams = null, restoredState = null, windowId, windowShell }) {
                const isPrimaryDom = ![...runtime.windows.values()].some(
                    (existing) => existing.isPrimaryDom
                );
                const idPrefix = isPrimaryDom ? "" : `${windowId}-`;

                const pane = createWorkspacePaneRuntime(
                    windowId,
                    windowShell,
                    runtime.ui?.selection ?? null
                );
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
                syncWindowShellHeaderActions(pane);
                registerWindowDrawers(runtime, controllers, pane, idPrefix);

                const handleVisibilityChanged = (visible) => {
                    pane.isTileHidden = !visible;
                    if (!visible || runtime.disposed || runtime.windows.get(windowId) !== pane) {
                        return;
                    }
                    const needsFileTreeRefresh = Boolean(pane.pendingHiddenFileTreeRefresh);
                    const needsLinksRefresh = Boolean(pane.pendingHiddenLinksRefresh);
                    const needsRightPanelRefresh = Boolean(pane.pendingHiddenRightPanelRefresh);
                    pane.pendingHiddenFileTreeRefresh = false;
                    pane.pendingHiddenLinksRefresh = false;
                    pane.pendingHiddenRightPanelRefresh = false;
                    if (needsFileTreeRefresh) {
                        controllers.explorer.renderFileTree(pane.paneId);
                    }
                    if (needsLinksRefresh) {
                        void controllers.reactive.refreshActiveEntityLinks?.(pane.paneId);
                    } else if (needsRightPanelRefresh) {
                        controllers.explorer.syncRightPanelViews(pane.paneId);
                    }
                };
                if (typeof runtime.ui?.dom?.observeTileVisibility === "function") {
                    const visibilityHandle = runtime.ui.dom.observeTileVisibility(container, {
                        onTrim: () => {
                            pane.activeDisplayView?.trimMemory?.();
                            const releaseDom = Boolean(
                                pane.isTileHidden || pane.drawerContainers?.files?.hidden === true
                            );
                            if (
                                trimVaultFileTreeMemory(pane.drawers.files?.documentList, {
                                    releaseDom,
                                }) &&
                                releaseDom
                            ) {
                                pane.pendingHiddenFileTreeRefresh = true;
                            }
                        },
                        onVisibilityChange: handleVisibilityChanged,
                    });
                    pane.disposers.push(() => visibilityHandle.dispose());
                } else if (typeof container?.addEventListener === "function") {
                    const onTileVisibilityEvent = (event) => {
                        const detail = event?.detail ?? null;
                        const nextHidden =
                            detail && typeof detail.hidden === "boolean"
                                ? detail.hidden
                                : detail && typeof detail.visible === "boolean"
                                  ? !detail.visible
                                  : false;
                        handleVisibilityChanged(!nextHidden);
                    };
                    container.addEventListener("stratomicon:tile-visibility", onTileVisibilityEvent);
                    pane.disposers.push(() =>
                        container.removeEventListener(
                            "stratomicon:tile-visibility",
                            onTileVisibilityEvent
                        )
                    );
                }

                pane.disposers.push(
                    windowShell.onBeforeClose(() =>
                        controllers.save.ensureActiveChangesSaved(windowId)
                    )
                );
                if (typeof windowShell.onCaptureCloseState === "function") {
                    pane.disposers.push(
                        windowShell.onCaptureCloseState(() =>
                            captureWindowCloseState(runtime, pane)
                        )
                    );
                }
                if (typeof windowShell.onExternalFileDrop === "function") {
                    pane.disposers.push(
                        windowShell.onExternalFileDrop((dropEvent) =>
                            handleExternalFileDropInPane(runtime, controllers, pane, dropEvent)
                        )
                    );
                }
                if (typeof windowShell.registerDropTarget === "function") {
                    pane.disposers.push(
                        windowShell.registerDropTarget(
                            createFileTreeDropTarget({
                                getScrollContainer: () => pane.drawers.files?.treeScroll ?? null,
                                getTreeContainer: () => pane.drawers.files?.documentList ?? null,
                                getVaultContext: () => ({
                                    entityPathLookup: runtime.state.entityPathLookup,
                                    vaultFiles: runtime.state.vaultFiles,
                                    vaultFolders: runtime.state.vaultFolders,
                                    vaultPath: runtime.shell.getVaultSnapshot?.()?.vaultPath ?? "",
                                }),
                                getVaultGeneration: () => runtime.state.vaultGeneration,
                                getViewportContainer: () => pane.container ?? null,
                                isDisposed: () => runtime.disposed,
                                onBatchComplete: (summary) => {
                                    if (summary.targetFolderPath.length > 0) {
                                        expandAncestorFolders(
                                            runtime.state.expandedFolders,
                                            `${summary.targetFolderPath}/_`
                                        );
                                    }
                                    const skippedOutsideCount =
                                        summary.skippedOutsideEntries.length;
                                    const totalSucceeded =
                                        summary.movedCount +
                                        summary.copiedCount +
                                        summary.importedCount;
                                    if (
                                        summary.totalRequested > 1 ||
                                        summary.importedCount > 0 ||
                                        skippedOutsideCount > 0 ||
                                        summary.failedCount > 0
                                    ) {
                                        logDocsDiagnostic(
                                            runtime,
                                            summary.failedCount > 0 ? "warn" : "info",
                                            "docs.drop_batch_completed",
                                            null,
                                            {
                                                copiedCount: summary.copiedCount,
                                                failedCount: summary.failedCount,
                                                importedCount: summary.importedCount,
                                                movedCount: summary.movedCount,
                                                skippedCount: summary.skippedCount,
                                                skippedOutsideCount,
                                                totalRequested: summary.totalRequested,
                                            }
                                        );
                                    }
                                    if (totalSucceeded === 0 && skippedOutsideCount > 0) {
                                        controllers.save.setNotice(
                                            skippedOutsideCount === 1
                                                ? "Skipped 1 unsupported external item (folders and external .nom files cannot be imported directly)."
                                                : `Skipped ${skippedOutsideCount} unsupported external items (folders and external .nom files cannot be imported directly).`,
                                            "info"
                                        );
                                        return;
                                    }
                                    if (
                                        summary.totalRequested <= 1 &&
                                        summary.importedCount === 0 &&
                                        skippedOutsideCount === 0
                                    ) {
                                        return;
                                    }
                                    const targetLabel =
                                        summary.targetFolderPath.length > 0
                                            ? summary.targetFolderPath
                                            : "Vault root";
                                    const parts = [];
                                    if (summary.movedCount > 0) {
                                        parts.push(
                                            summary.movedCount === 1
                                                ? "Moved 1 item"
                                                : `Moved ${summary.movedCount} items`
                                        );
                                    }
                                    if (summary.copiedCount > 0) {
                                        parts.push(
                                            summary.copiedCount === 1
                                                ? "Copied 1 item"
                                                : `Copied ${summary.copiedCount} items`
                                        );
                                    }
                                    if (summary.importedCount > 0) {
                                        parts.push(
                                            summary.importedCount === 1
                                                ? "Imported 1 file"
                                                : `Imported ${summary.importedCount} files`
                                        );
                                    }
                                    if (parts.length === 0) {
                                        return;
                                    }
                                    const suffix =
                                        skippedOutsideCount > 0
                                            ? ` (${skippedOutsideCount} unsupported skipped)`
                                            : "";
                                    controllers.save.setNotice(
                                        `${parts.join(", ")} to ${targetLabel}${suffix}.`,
                                        "success"
                                    );
                                },
                                onCopyEntriesToFolder: (entries, targetFolderPath) =>
                                    controllers.explorer.copyEntriesToFolder?.(
                                        entries,
                                        targetFolderPath
                                    ) ?? false,
                                onCopyFileToFolder: (sourceRelativePath, targetFolderPath, options) =>
                                    controllers.explorer.copyFileToFolder?.(
                                        sourceRelativePath,
                                        targetFolderPath,
                                        options
                                    ) ?? false,
                                onCopyFolderToFolder: (sourceFolderPath, targetFolderPath, options) =>
                                    controllers.explorer.copyFolderToFolder?.(
                                        sourceFolderPath,
                                        targetFolderPath,
                                        options
                                    ) ?? false,
                                onImportSystemFilesToFolder: (hostPaths, targetFolderPath) =>
                                    importOsFilesIntoFolder(
                                        runtime,
                                        controllers,
                                        hostPaths,
                                        targetFolderPath,
                                        { silentNotice: true }
                                    ),
                                onMoveEntriesToFolder: (entries, targetFolderPath) =>
                                    controllers.explorer.moveEntriesToFolder?.(
                                        entries,
                                        targetFolderPath
                                    ) ?? false,
                                onMoveFileToFolder: (sourceRelativePath, targetFolderPath, options) =>
                                    controllers.explorer.moveFileToFolder(
                                        sourceRelativePath,
                                        targetFolderPath,
                                        options
                                    ),
                                onMoveFolderToFolder: (sourceFolderPath, targetFolderPath, options) =>
                                    controllers.explorer.moveFolderToFolder?.(
                                        sourceFolderPath,
                                        targetFolderPath,
                                        options
                                    ) ?? false,
                                onOpenDroppedFile: ({ entityId, inNewWindow = false, relativePath }) => {
                                    const resolvedEntityId =
                                        entityId ??
                                        runtime.state.allEntities.find(
                                            (summary) => summary.relativePath === relativePath
                                        )?.id ??
                                        null;
                                    if (resolvedEntityId !== null) {
                                        return controllers.navigation.openEntityById(
                                            resolvedEntityId,
                                            null,
                                            { inNewWindow, paneId: windowId }
                                        );
                                    }
                                    return controllers.navigation.openVaultFileByPath(
                                        relativePath,
                                        { inNewWindow, paneId: windowId }
                                    );
                                },
                            })
                        )
                    );
                }
                pane.disposers.push(registerAppDocsWindowClipboardTarget(runtime, controllers, pane));

                const shouldOpenDefault = state.pendingDefaultOpen;
                state.pendingDefaultOpen = false;
                const seed = extractWindowSeedFromContext(launchParams, restoredState);
                if (seed !== null) {
                    applyWindowSeed(runtime, controllers, pane, seed);
                } else if (shouldOpenDefault) {
                    void openDefaultViewInPane(runtime, controllers, pane);
                } else {
                    controllers.renderer.renderActiveWorkspace(windowId, { syncRawText: true });
                }

                return () => {
                    runtime.autocomplete.close();
                    controllers.hoverPreview?.close?.();
                    pane.unsavedRawDialogHandle?.close?.();
                    pane.unsavedRawDialogHandle = null;
                    pane.renamingFilePath = null;
                    pane.renamingFolderPath = null;
                    if (pane.searchTimerId !== null) {
                        cancelRuntimeTimer(runtime, pane.searchTimerId);
                        pane.searchTimerId = null;
                    }
                    runtime.ownedContainers.delete(container);
                    for (const drawerContainer of Object.values(pane.drawerContainers)) {
                        if (drawerContainer) {
                            runtime.ownedContainers.delete(drawerContainer);
                        }
                    }
                    resetPaneRuntimeState(pane, runtime);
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
                    pane.lastReportedActiveEntityKey = "";
                    shell.setWindowActiveEntity?.(windowId, null);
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
            onOpenVaultFile({ opened, relativePath, windowId }) {
                if (typeof relativePath === "string" && relativePath.length > 0) {
                    void controllers.navigation.openVaultFileByPath(relativePath, {
                        fromShellRouter: true,
                        opened: opened ?? null,
                        paneId: windowId,
                    });
                }
            },
        })
    );

    if (typeof shell.registerCommand === "function") {
        disposers.push(
            shell.registerCommand({
                category: "Documents",
                description: "Add or edit a bookmark for the active document or vault file.",
                icon: "bookmark",
                id: "app-docs:bookmark-active",
                keywords: ["bookmark", "star", "favorite", "pin", "group"],
                run: () => {
                    controllers.bookmarksTags?.openBookmarkDialogForActiveView();
                },
                title: "Bookmark active file",
                when: () => runtime.getFocusedPane() !== null,
            }),
            shell.registerCommand({
                category: "Documents",
                description: "Open the Bookmarks drawer in the focused Documents window.",
                icon: "bookmark",
                id: "app-docs:open-bookmarks",
                keywords: ["bookmarks", "starred", "favorites", "groups"],
                run: () => {
                    controllers.bookmarksTags?.openBookmarksDrawer();
                },
                title: "Show Bookmarks panel",
                when: () => runtime.getFocusedPane() !== null,
            }),
            shell.registerCommand({
                category: "Documents",
                description: "Open the hierarchical Tags drawer in the focused Documents window.",
                icon: "tag",
                id: "app-docs:open-tags",
                keywords: ["tags", "hierarchy", "subtag", "labels"],
                run: () => {
                    controllers.bookmarksTags?.openTagsDrawer();
                },
                title: "Show Tags panel",
                when: () => runtime.getFocusedPane() !== null,
            }),
            shell.registerCommand({
                category: "Documents",
                description: "Toggle headings-only table of contents mode in the Blocks outline drawer.",
                icon: "outline",
                id: "app-docs:toggle-outline-headings",
                keywords: ["outline", "headings", "toc", "table of contents", "blocks"],
                run: () => {
                    const focusedPane = runtime.getFocusedPane();
                    if (!focusedPane) {
                        return;
                    }
                    focusedPane.windowShell?.setDrawerOpen("right", true);
                    focusedPane.windowShell?.activateDrawerView("right", "blocks-outline");
                    controllers.explorer.toggleOutlineHeadingsOnly?.(focusedPane.paneId);
                },
                title: "Toggle outline headings only",
                when: () => runtime.getFocusedPane() !== null,
            }),
            shell.registerCommand({
                category: "Templates",
                description: "Create a new document or entity from a vault template with placeholder expansion.",
                icon: "template",
                id: "app-docs:new-from-template",
                keywords: ["template", "new", "create", "daily", "scaffold"],
                run: () => {
                    void controllers.explorer.openNewFromTemplateDialog?.();
                },
                shortcut: "Ctrl+Shift+N",
                title: "New from template...",
                when: () => runtime.getFocusedPane() !== null,
            }),
            shell.registerCommand({
                category: "Templates",
                description: "Insert or replace blocks on the active document from a compatible template.",
                icon: "template",
                id: "app-docs:apply-template",
                keywords: ["template", "apply", "insert", "snippet"],
                run: () => {
                    void controllers.explorer.openApplyTemplateDialog?.();
                },
                title: "Apply template to active document...",
                when: () => {
                    const pane = runtime.getFocusedPane();
                    return Boolean(
                        pane?.activeDetail &&
                            !pane.rawMode &&
                            pane.activeDetail.file.entity.directive !== "template"
                    );
                },
            }),
            shell.registerCommand({
                category: "Templates",
                description: "Convert the active .nom document or entity into a reusable template.",
                icon: "template",
                id: "app-docs:save-as-template",
                keywords: ["template", "save", "convert", "blueprint"],
                run: () => {
                    void controllers.explorer.openSaveAsTemplateDialog?.();
                },
                title: "Save active document as template...",
                when: () => Boolean(runtime.getFocusedPane()?.activeDetail),
            })
        );
    }
}

/**
 * Captures per-window view state before closing so Tile Shell Undo (`Alt+Z`) restores the exact
 * document, file, mode, history, and scroll position.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBasePaneRuntime} pane Closing window runtime.
 * @returns {Record<string, unknown> | null}
 */
function captureWindowCloseState(runtime, pane) {
    const view = getActiveWindowView(runtime.state.workspace, pane.paneId);
    if (view === null) {
        return null;
    }
    const scrollTop = Number.isFinite(pane.viewport?.workspaceScroll?.scrollTop)
        ? Math.max(0, Math.round(pane.viewport.workspaceScroll.scrollTop))
        : view.scrollTop ?? 0;
    return {
        editMode: Boolean(view.editMode),
        entityId: view.entityId ?? null,
        highlightedBlockId: view.highlightedBlockId ?? null,
        history: Array.isArray(view.history) ? [...view.history] : [],
        historyIndex: Number.isInteger(view.historyIndex) ? view.historyIndex : -1,
        rawMode: Boolean(view.rawMode),
        scrollTop,
        vaultFilePath: view.vaultFilePath ?? null,
    };
}

/**
 * Extracts a structured window seed from `windowContext.launchParams` or `windowContext.restoredState`.
 * @param {unknown} launchParams Explicit spawn launch parameters.
 * @param {unknown} restoredState State captured before closing a window (for `Alt+Z` undo).
 * @returns {Record<string, any> | null}
 */
function extractWindowSeedFromContext(launchParams, restoredState) {
    const raw =
        launchParams && typeof launchParams === "object"
            ? launchParams
            : restoredState && typeof restoredState === "object"
              ? restoredState
              : null;
    if (raw === null) {
        return null;
    }
    const record = /** @type {Record<string, any>} */ (raw);
    if (
        typeof record.entityId !== "string" &&
        typeof record.vaultFilePath !== "string"
    ) {
        return null;
    }
    return record;
}

/**
 * Seeds a freshly spawned or restored tiled `app-docs` window from `launchParams` or `restoredState`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Newly mounted window runtime.
 * @param {Record<string, any>} seed Seeded document or file descriptor.
 */
function applyWindowSeed(runtime, controllers, pane, seed) {
    const activeView = getActiveWindowView(runtime.state.workspace, pane.paneId);
    if (activeView === null) {
        return;
    }
    activeView.entityId = typeof seed.entityId === "string" ? seed.entityId : null;
    activeView.vaultFilePath = typeof seed.vaultFilePath === "string" ? seed.vaultFilePath : null;
    activeView.highlightedBlockId =
        typeof seed.highlightedBlockId === "string" ? seed.highlightedBlockId : null;
    activeView.editMode = Boolean(seed.editMode);
    activeView.rawMode = Boolean(seed.rawMode);
    activeView.scrollTop = Number.isFinite(seed.scrollTop) ? Math.max(0, Math.round(seed.scrollTop)) : 0;
    if (Array.isArray(seed.history) && seed.history.length > 0) {
        activeView.history = seed.history.filter((entry) => typeof entry === "string");
        const maxIdx = activeView.history.length - 1;
        activeView.historyIndex = Number.isInteger(seed.historyIndex)
            ? Math.min(maxIdx, Math.max(0, seed.historyIndex))
            : maxIdx;
    } else {
        activeView.history = activeView.entityId ? [activeView.entityId] : [];
        activeView.historyIndex = activeView.entityId ? 0 : -1;
    }
    const preloaded =
        activeView.vaultFilePath !== null
            ? (runtime.preloadedVaultFilesByPath?.get(activeView.vaultFilePath) ?? null)
            : null;
    if (preloaded !== null && activeView.vaultFilePath !== null) {
        runtime.preloadedVaultFilesByPath.delete(activeView.vaultFilePath);
        if (/** @type {any} */ (preloaded).kind === "invalid_nom") {
            displayOpenedInvalidNom(
                runtime,
                controllers,
                pane.paneId,
                /** @type {any} */ (preloaded)
            );
        } else {
            displayOpenedVaultFile(
                runtime,
                controllers,
                pane.paneId,
                /** @type {any} */ (preloaded)
            );
        }
        return;
    }
    void controllers.navigation.loadActiveViewFromBackend(
        pane.paneId,
        Boolean(seed.announceBlock)
    );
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
                    windowShell,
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
                    controllers.hoverPreview?.close?.();
                    disposeVaultFileTreeCache(pane.drawers.files?.documentList);
                    for (const disposeFn of drawerDisposers) {
                        disposeFn();
                    }
                    drawerDisposers.length = 0;
                    pane.renamingFilePath = null;
                    pane.renamingFolderPath = null;
                    pane.fileTreeCallbacks = null;
                    pane.pendingHiddenFileTreeRefresh = false;
                    delete drawerContainer.dataset.appBaseDrawer;
                    pane.fileDragController?.dispose();
                    pane.fileDragController = null;
                    pane.drawers.files = null;
                    pane.drawerContainers.files = null;
                    runtime.ownedContainers.delete(drawerContainer);
                };
            },
            onActivate() {
                if (
                    pane.pendingHiddenFileTreeRefresh ||
                    (pane.drawers.files?.documentList?.childNodes?.length ?? 0) === 0
                ) {
                    controllers.explorer.renderFileTree(pane.paneId);
                }
            },
            order: 10,
            title: "Files",
        }),
        windowShell.registerDrawerView("left", {
            icon: "bookmark",
            id: "bookmarks",
            mount(drawerContainer) {
                /** @type {Array<() => void>} */
                const drawerDisposers = [];
                runtime.ownedContainers.add(drawerContainer);
                pane.drawerContainers.bookmarks = drawerContainer;
                pane.drawers.bookmarks = buildBookmarksPaneDom(
                    documentObject,
                    drawerContainer,
                    shell.createIcon,
                    idPrefix
                );
                pane.drawers.bookmarks.filterInput.value = pane.bookmarksFilter ?? "";
                controllers.bookmarksTags?.bindBookmarksPaneListeners(pane, drawerDisposers);
                controllers.bookmarksTags?.renderBookmarksDrawers(pane.paneId);
                return () => {
                    controllers.hoverPreview?.close?.();
                    for (const disposeFn of drawerDisposers) {
                        disposeFn();
                    }
                    drawerDisposers.length = 0;
                    drawerContainer.classList.remove("sidebar-bookmarks-pane");
                    delete drawerContainer.dataset.appBaseDrawer;
                    pane.drawers.bookmarks = null;
                    pane.drawerContainers.bookmarks = null;
                    runtime.ownedContainers.delete(drawerContainer);
                };
            },
            onActivate() {
                controllers.bookmarksTags?.renderBookmarksDrawers(pane.paneId);
            },
            order: 15,
            title: "Bookmarks",
        }),
        windowShell.registerDrawerView("left", {
            icon: "tag",
            id: "tags",
            mount(drawerContainer) {
                /** @type {Array<() => void>} */
                const drawerDisposers = [];
                runtime.ownedContainers.add(drawerContainer);
                pane.drawerContainers.tags = drawerContainer;
                pane.drawers.tags = buildTagsPaneDom(documentObject, drawerContainer, idPrefix);
                pane.drawers.tags.filterInput.value = pane.tagsFilter ?? "";
                controllers.bookmarksTags?.bindTagsPaneListeners(pane, drawerDisposers);
                controllers.bookmarksTags?.renderTagsDrawers(pane.paneId);
                return () => {
                    controllers.hoverPreview?.close?.();
                    for (const disposeFn of drawerDisposers) {
                        disposeFn();
                    }
                    drawerDisposers.length = 0;
                    drawerContainer.classList.remove("sidebar-tags-pane");
                    delete drawerContainer.dataset.appBaseDrawer;
                    pane.drawers.tags = null;
                    pane.drawerContainers.tags = null;
                    runtime.ownedContainers.delete(drawerContainer);
                };
            },
            onActivate() {
                controllers.bookmarksTags?.renderTagsDrawers(pane.paneId);
            },
            order: 18,
            title: "Tags",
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
                if (!pane.searchQuery && state.searchQuery) {
                    pane.searchQuery = state.searchQuery;
                }
                if (pane.filterDirective === "all" && state.filterDirective && state.filterDirective !== "all") {
                    pane.filterDirective = state.filterDirective;
                }
                pane.drawers.search.searchInput.value = pane.searchQuery ?? "";
                if (pane.drawers.search.tagFilterInput) {
                    pane.drawers.search.tagFilterInput.value = pane.searchTagFilter ?? "";
                }
                bindSearchPaneListeners(runtime, controllers, pane, drawerDisposers);
                controllers.explorer.syncSearchFilters(pane.paneId);
                return () => {
                    controllers.hoverPreview?.close?.();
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
        title: "Outgoing",
    });
    registerWindowRightDrawer(runtime, controllers, pane, idPrefix, {
        default: false,
        domConfig: {
            countId: "outline-count",
            filterPlaceholder: "Filter blocks...",
            heading: "Blocks outline",
            listClassName: "outline-list",
            listId: "block-outline-list",
            toggleButton: {
                ariaLabel: "Show headings only",
                className: "btn btn-xs outline-headings-toggle",
                id: "outline-headings-toggle",
                label: "Headings",
                title: "Show headings only (table of contents)",
            },
        },
        drawerKey: "outline",
        filterKey: "outlineFilter",
        icon: "outline",
        id: "blocks-outline",
        order: 30,
        title: "Outline",
    });
    pane.disposers.push(
        pane.windowShell.registerDrawerView("right", {
            default: false,
            icon: "clock",
            id: "history",
            mount(drawerContainer) {
                /** @type {Array<() => void>} */
                const drawerDisposers = [];
                runtime.ownedContainers.add(drawerContainer);
                pane.drawerContainers.history = drawerContainer;
                const historyElements = buildHistoryDrawerDom(
                    documentObject,
                    drawerContainer,
                    shell.createIcon,
                    idPrefix
                );
                pane.drawers.history = historyElements;
                addListener(
                    historyElements.refreshButton,
                    "click",
                    () => void refreshHistoryDrawer(runtime, controllers, pane.paneId),
                    drawerDisposers
                );
                void refreshHistoryDrawer(runtime, controllers, pane.paneId);
                return () => {
                    controllers.hoverPreview?.close?.();
                    for (const disposeFn of drawerDisposers) {
                        disposeFn();
                    }
                    drawerDisposers.length = 0;
                    drawerContainer.classList.remove("right-view-pane", "history-view-pane");
                    pane.drawers.history = null;
                    pane.drawerContainers.history = null;
                    runtime.ownedContainers.delete(drawerContainer);
                };
            },
            onActivate() {
                void refreshHistoryDrawer(runtime, controllers, pane.paneId);
            },
            order: 40,
            title: "History",
        })
    );
}

/**
 * Registers one filterable Right-drawer view on `pane.windowShell`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target window runtime.
 * @param {string} idPrefix Window-scoped element ID prefix.
 * @param {{ default: boolean, domConfig: { countId: string, filterPlaceholder: string, heading: string, listClassName: string, listId: string, toggleButton?: { ariaLabel: string, className?: string, id: string, label: string, title?: string } | null }, drawerKey: "backlinks" | "outgoing" | "outline", filterKey: "backlinksFilter" | "outgoingFilter" | "outlineFilter", icon: string, id: string, order: number, title: string }} descriptor Drawer view descriptor.
 */
function registerWindowRightDrawer(runtime, controllers, pane, idPrefix, descriptor) {
    const { documentObject, shell } = runtime;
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
                if (descriptor.drawerKey === "backlinks") {
                    const unlinkedMentions = buildUnlinkedMentionsSectionDom(
                        documentObject,
                        shell.createIcon,
                        idPrefix
                    );
                    paneElements.scrollWrap.appendChild(unlinkedMentions.sectionNode);
                    pane.drawers.backlinks = {
                        ...paneElements,
                        unlinkedMentions,
                    };
                    addListener(
                        unlinkedMentions.toggleButton,
                        "click",
                        () => toggleUnlinkedMentionsExpanded(runtime, controllers, pane),
                        drawerDisposers
                    );
                    addListener(
                        unlinkedMentions.refreshButton,
                        "click",
                        () =>
                            void controllers.explorer.refreshUnlinkedMentions?.(pane.paneId, {
                                force: true,
                            }),
                        drawerDisposers
                    );
                } else {
                    pane.drawers[descriptor.drawerKey] = paneElements;
                }
                if (descriptor.drawerKey === "outline" && paneElements.toggleButton) {
                    addListener(
                        paneElements.toggleButton,
                        "click",
                        () => controllers.explorer.toggleOutlineHeadingsOnly?.(pane.paneId),
                        drawerDisposers
                    );
                }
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
                    controllers.hoverPreview?.close?.();
                    for (const disposeFn of drawerDisposers) {
                        disposeFn();
                    }
                    drawerDisposers.length = 0;
                    pane.drawers[descriptor.drawerKey] = null;
                    pane.drawerContainers[descriptor.drawerKey] = null;
                    runtime.ownedContainers.delete(drawerContainer);
                };
            },
            onActivate() {
                if (descriptor.drawerKey === "backlinks") {
                    void controllers.explorer.refreshUnlinkedMentions?.(pane.paneId);
                }
            },
            order: descriptor.order,
            title: descriptor.title,
        })
    );
}

/**
 * Handles global workspace keyboard shortcuts (`Escape`, `Ctrl/Cmd + O/N/S`) when an `app-base` window is focused.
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
    const hasPrimaryMod = Boolean(event.ctrlKey || event.metaKey) && !event.altKey;
    if (!hasPrimaryMod) {
        return;
    }
    const inEditableInput = isEditableKeyboardTarget(event.target);
    if (key === "z" && !inEditableInput && !focusedPane.rawMode) {
        if (event.shiftKey) {
            if (controllers.undo?.canRedo(focusedPane.paneId)) {
                event.preventDefault();
                void controllers.undo.redo(focusedPane.paneId);
            }
        } else if (controllers.undo?.canUndo(focusedPane.paneId)) {
            event.preventDefault();
            void controllers.undo.undo(focusedPane.paneId);
        }
        return;
    }
    if (key === "y" && !event.shiftKey && !inEditableInput && !focusedPane.rawMode) {
        if (controllers.undo?.canRedo(focusedPane.paneId)) {
            event.preventDefault();
            void controllers.undo.redo(focusedPane.paneId);
        }
        return;
    }
    if (event.shiftKey) {
        if (key === "n") {
            event.preventDefault();
            void controllers.explorer.openNewFromTemplateDialog?.({ paneId: focusedPane.paneId });
        }
        return;
    }
    if (key === "o") {
        event.preventDefault();
        controllers.explorer.openQuickSwitcher();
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

function isEditableKeyboardTarget(target) {
    if (!target || typeof target !== "object") {
        return false;
    }
    const tag = String(/** @type {any} */ (target).tagName ?? "").toUpperCase();
    return (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        Boolean(/** @type {any} */ (target).isContentEditable)
    );
}

async function updateHistoryConfigOption(runtime, controllers, key, value, successMessage) {
    const { settingsApi } = runtime;
    if (typeof settingsApi?.set !== "function") {
        return;
    }
    const bucket =
        typeof runtime.shell?.getVaultSnapshot === "function" &&
        runtime.shell.getVaultSnapshot() === null
            ? "device"
            : "vault_local";
    try {
        await settingsApi.set(key, value, { bucket, global: "history" });
        await controllers.save.refreshHistoryConfig?.();
        controllers.save.setNotice(successMessage, "success");
    } catch (error) {
        controllers.save.setNotice(formatErrorMessage(error), "error");
        await controllers.save.refreshHistoryConfig?.();
    }
}

/**
 * Returns true when `targetNode` resides inside one of `app-docs`'s mounted containers.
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
 * Opens the vault's default initial document or empty view inside one newly mounted window
 * without resetting or disturbing existing sibling windows.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Newly mounted window runtime.
 * @returns {Promise<void>}
 */
async function openDefaultViewInPane(runtime, controllers, pane) {
    const { state } = runtime;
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
            preserveFolderExpansion: true,
        });
    } else if (firstInvalidNom !== null) {
        await controllers.navigation.openVaultFileByPath(firstInvalidNom.relativePath, {
            paneId: pane.paneId,
            preserveFolderExpansion: true,
        });
    } else {
        await controllers.navigation.loadActiveViewFromBackend(pane.paneId, false, {
            preserveFolderExpansion: true,
        });
    }
}

/**
 * Persists one `global:editor` setting in `vault_shared` (or `device` when no vault is open) and
 * notifies listeners.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} key Option key (`tab_width`, `auto_format`, `auto_indent`, or `word_wrap`).
 * @param {boolean | number} value Normalized option value.
 * @param {string} successMessage Toast notice shown on success.
 * @returns {Promise<void>}
 */
async function updateEditorConfigOption(runtime, controllers, key, value, successMessage) {
    const { settingsApi } = runtime;
    if (typeof settingsApi?.set !== "function") {
        return;
    }
    const bucket =
        typeof runtime.shell?.getVaultSnapshot === "function" &&
        runtime.shell.getVaultSnapshot() === null
            ? "device"
            : "vault_shared";
    try {
        const snapshot = await settingsApi.set(key, value, {
            bucket,
            global: "editor",
        });
        const updatedEntries =
            snapshot && typeof snapshot === "object"
                ? (snapshot.effectiveEntries ?? snapshot.bucketEntries ?? null)
                : null;
        controllers.save.applyEditorConfig(
            updatedEntries && typeof updatedEntries === "object"
                ? /** @type {Record<string, unknown>} */ (updatedEntries)
                : {
                      auto_format:
                          key === "auto_format"
                              ? Boolean(value)
                              : runtime.state.editorConfig.autoFormat,
                      auto_indent:
                          key === "auto_indent"
                              ? Boolean(value)
                              : runtime.state.editorConfig.autoIndent,
                      tab_width:
                          key === "tab_width"
                              ? Number(value)
                              : runtime.state.editorConfig.tabWidth,
                      word_wrap:
                          key === "word_wrap"
                              ? Boolean(value)
                              : runtime.state.editorConfig.wordWrap,
                  }
        );
        controllers.save.setNotice(successMessage, "success");
    } catch (error) {
        controllers.save.setNotice(formatErrorMessage(error), "error");
        await controllers.save.refreshEditorConfig();
    }
}
