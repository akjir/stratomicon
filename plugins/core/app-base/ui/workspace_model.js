// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure DOM-free Obsidian-style tab, navigation history, and hierarchical vault file tree model.
 */

import { rewriteFolderPrefix, splitFileNameStemExtension } from "./workspace_helpers.js";

/**
 * @typedef {{
 *   documentId: string | null,
 *   editMode: boolean,
 *   highlightedBlockId: string | null,
 *   history: Array<string>,
 *   historyIndex: number,
 *   id: string,
 *   rawMode: boolean,
 *   vaultFilePath: string | null,
 * }} WorkspaceTab
 */

/**
 * @typedef {{
 *   activeTabId: string,
 *   nextTabNumber: number,
 *   tabs: Array<WorkspaceTab>,
 * }} WorkspaceTabState
 */

/**
 * @typedef {{
 *   displayName: string,
 *   extension: string,
 *   extensionSuffix: string,
 *   fileName: string,
 *   isInvalidNom?: boolean,
 *   isVaultFile: true,
 *   relativePath: string,
 *   sizeBytes: number,
 * }} VaultTreeVaultFile
 */

/**
 * @typedef {DocumentSummary | VaultTreeVaultFile} VaultTreeFileEntry
 */

/**
 * @typedef {{
 *   files: Array<VaultTreeFileEntry>,
 *   folders: Array<VaultTreeFolder>,
 *   name: string,
 *   path: string,
 * }} VaultTreeFolder
 */

/**
 * @typedef {{
 *   files: Array<VaultTreeFileEntry>,
 *   folders: Array<VaultTreeFolder>,
 * }} VaultTreeRoot
 */

/**
 * @typedef {{
 *   blockId?: string | null,
 *   focusHint?: { entryIndex?: number, field?: string } | null,
 *   kind: "block" | "tags" | "title",
 * }} AppBaseInlineTarget
 */

/**
 * @typedef {{
 *   addBlock: (blockType: string, insertAfterIndex: number | null) => void,
 *   applyInlineFormat: (inputElement: HTMLInputElement | HTMLTextAreaElement, formatKind: "bold" | "code" | "italic" | "link") => boolean,
 *   closeOtherTabs: (keepTabId: string) => void,
 *   closeTab: (tabId: string) => void,
 *   copyInterlink: (token: string) => void,
 *   copyText: (text: string, label?: string) => void,
 *   createEmptyFile: (folderPath: string) => void,
 *   deleteDocument: (documentId: string) => void,
 *   duplicateBlock: (blockIndex: number) => void,
 *   formatRawSource: () => void,
 *   jumpToRawError: () => void,
 *   moveBlock: (blockIndex: number, delta: number) => void,
 *   navigateLink: (targetId: string, blockId: string | null) => void,
 *   newTab: () => void,
 *   openCreateDrawer: (preset: string, folderPath?: string) => void,
 *   openDocument: (documentId: string, inNewTab: boolean) => void,
 *   openEditorSettings: () => void,
 *   openFolderDrawer: (folderPath: string) => void,
 *   openQuickSwitcher: () => void,
 *   openVaultFile: (relativePath: string, inNewTab: boolean) => void,
 *   rebuildIndex: () => void,
 *   removeBlock: (blockIndex: number) => void,
 *   revealInExplorer: (relativePath: string) => void,
 *   revertRawDocument: () => void,
 *   saveRawDocument: () => void,
 *   setEditMode: (editMode: boolean) => void,
 *   setRawMode: (rawMode: boolean) => void,
 *   startInlineBlock: (blockId: string) => void,
 *   startInlineFileRename: (relativePath: string) => void,
 *   startInlineFolderRename: (folderPath: string) => void,
 *   toggleCollapseAllFolders: () => void,
 *   toggleColorTheme: () => void,
 *   toggleFolder: (folderPath: string) => void,
 * }} AppBaseContextMenuActions
 */

/**
 * @typedef {{
 *   onApplyFormat: (inputElement: HTMLInputElement | HTMLTextAreaElement, formatKind: "bold" | "code" | "italic" | "link") => void,
 *   onCancelInline: () => void,
 *   onCommitInline: () => void,
 *   onCommitInlineTags: (rawTags: string, fromBlur?: boolean) => void,
 *   onCopyDeepLink: (blockId: string) => void,
 *   onDirtyChange: () => void,
 *   onDraftTitleChange: (nextValue: string) => void,
 *   onInlineFocusOut: (editorRoot: HTMLElement, event: FocusEvent, commitAction: () => void) => void,
 *   onNavigateLink: (targetId: string, blockId: string | null) => void,
 *   onQuickDuplicateBlock: (blockIndex: number) => void,
 *   onQuickMoveBlock: (blockIndex: number, delta: number) => void,
 *   onQuickRemoveBlock: (blockIndex: number) => void,
 *   onQuickRemoveTag: (tagToRemove: string) => void,
 *   onRerender: (nextFocusHint?: { entryIndex?: number, field?: string } | null) => void,
 *   onStartBlockDrag: (event: PointerEvent, cardElement: HTMLElement, sourceIndex: number) => void,
 *   onStartInlineBlock: (blockId: string, focusHint?: { entryIndex?: number, field?: string } | null) => void,
 *   onStartInlineTags: () => void,
 *   onStartInlineTitle: () => void,
 *   onToggleChecklist: (blockIndex: number, itemIndex: number) => void,
 *   registerInlineField: (inputElement: HTMLInputElement | HTMLTextAreaElement, onValueChange: (nextValue: string) => void) => void,
 * }} AppBaseDisplayCallbacks
 */

/**
 * @typedef {{
 *   activeDetail: DocumentDetail | null,
 *   activeInvalidNom: OpenedInvalidNomFile | null,
 *   activeNomDiagnostic: NomDiagnostic | null,
 *   activePluginHost: { dispose: () => void } | null,
 *   activeVaultFile: (OpenedVaultFile & { alwaysOpenExternally?: boolean }) | null,
 *   allDocuments: Array<DocumentSummary>,
 *   autoSaveTimerId: ReturnType<typeof setTimeout> | null,
 *   backlinksFilter: string,
 *   collapsedFolders: Set<string>,
 *   documentLookup: Map<string, DocumentSummary>,
 *   draftDocument: NomDocument | null,
 *   draftTitle: string | null,
 *   editMode: boolean,
 *   editorConfig: import("./raw_editor_editing.js").EditorConfig,
 *   externalChangeConflict: { deleted?: boolean, documentId?: string, message?: string, relativePath?: string } | null,
 *   fileTree: VaultTreeRoot,
 *   filterKind: string,
 *   highlightedBlockId: string | null,
 *   inFlightSavePromise: Promise<unknown> | null,
 *   inlineAutoSaved: boolean,
 *   inlineOriginDocument: NomDocument | null,
 *   inlineTarget: AppBaseInlineTarget | null,
 *   isCommittingInline: boolean,
 *   isCommittingRename: boolean,
 *   lastSavedRawSource: string,
 *   outgoingFilter: string,
 *   outlineFilter: string,
 *   pendingActiveDocRefresh: boolean,
 *   pendingActiveFileRefresh: boolean,
 *   pendingActiveLinksRefresh: boolean,
 *   quickSwitcherCandidates: Array<DocumentSummary>,
 *   quickSwitcherIndex: number,
 *   quickSwitcherOpen: boolean,
 *   rawLineNumbersCache: { activeLine: number, errorEndLine: number, errorStartLine: number, lineCount: number },
 *   rawMode: boolean,
 *   rawTextEditor: { getContent: () => string, isDirty: () => boolean, markSaved: (savedContent: string, savedSizeBytes?: number) => void, textarea: HTMLTextAreaElement } | null,
 *   rawValidationSeq: number,
 *   rawValidationTimerId: ReturnType<typeof setTimeout> | null,
 *   reactiveRefreshTimerId: ReturnType<typeof setTimeout> | null,
 *   renamingFilePath: string | null,
 *   renamingFolderPath: string | null,
 *   searchTimerId: ReturnType<typeof setTimeout> | null,
 *   stats: IndexStats | null,
 *   vaultFiles: Array<VaultFileEntry>,
 *   vaultFolders: Array<string>,
 *   vaultGeneration: number,
 *   workspace: WorkspaceTabState,
 * }} AppBaseState
 */

/**
 * @typedef {{
 *   autoSaveDebounceMs: number,
 *   autocomplete: {
 *     applyFormatToField: (inputElement: HTMLInputElement | HTMLTextAreaElement, formatKind: "bold" | "code" | "italic" | "link") => boolean,
 *     close: () => void,
 *     containsNode: (node: Node | null | undefined) => boolean,
 *     dispose: () => void,
 *     isOpen: () => boolean,
 *     registerField: (inputElement: HTMLInputElement | HTMLTextAreaElement, onValueChange: (nextValue: string) => void) => void,
 *   },
 *   blockDragController: {
 *     beginDrag: (event: PointerEvent, dragOptions: { blockIndex: number, cardElement: HTMLElement, containerElement: HTMLElement, onReorder: (sourceIndex: number, destinationIndex: number) => void }) => void,
 *     cancel: () => void,
 *     dispose: () => void,
 *     isDragging: () => boolean,
 *   } | null,
 *   configApi: Readonly<PluginConfigApi> | null,
 *   contextMenuActions: AppBaseContextMenuActions | null,
 *   disposed: boolean,
 *   documentObject: Document,
 *   editorSettings: { mount: (container: HTMLElement) => () => void, sync: () => void } | null,
 *   elements: Record<string, any>,
 *   fileDragController: {
 *     beginDrag: (event: PointerEvent, dragOptions: { displayName: string, itemElement: HTMLElement, onDropToFolder: (sourceRelativePath: string, targetFolderPath: string) => void, relativePath: string }) => void,
 *     cancel: () => void,
 *     dispose: () => void,
 *     isDragging: () => boolean,
 *     shouldSuppressClick: () => boolean,
 *   } | null,
 *   filesApi: Readonly<PluginFilesApi> | null,
 *   globalObject: StratomiconGlobalObject,
 *   importPluginModule: (url: string) => Promise<unknown>,
 *   inlineBlurState: {
 *     pendingTask: {
 *       commitAction: () => void,
 *       editorRoot: HTMLElement,
 *       sourceTarget: EventTarget | null,
 *       targetReference: AppBaseInlineTarget | null,
 *     } | null,
 *     pendingTimerId: ReturnType<typeof setTimeout> | null,
 *     pointerDown: boolean,
 *     pointerDownTarget: EventTarget | null,
 *   },
 *   ownedContainers: Set<HTMLElement>,
 *   pluginId: string,
 *   shell: ShellPluginApi,
 *   state: AppBaseState,
 *   transport: Readonly<ScopedPluginTransport>,
 * }} AppBaseRuntime
 */

/**
 * @typedef {{
 *   applySearchAndFilter: () => Promise<void>,
 *   cancelInlineFileRename: () => void,
 *   cancelInlineFolderRename: () => void,
 *   closeQuickSwitcher: () => void,
 *   commitInlineFileRename: (relativePath: string, rawNextDisplayName: string, options?: { fromBlur?: boolean }) => Promise<boolean>,
 *   commitInlineFolderRename: (folderPath: string, rawNextFolderName: string, options?: { fromBlur?: boolean }) => Promise<boolean>,
 *   copyInterlinkToken: (token: string) => Promise<void>,
 *   copyPlainText: (text: string, label?: string) => Promise<void>,
 *   createEmptyFileInFolder: (folderPath?: string) => Promise<void>,
 *   createFolderPath: (rawFolderPath: string) => Promise<void>,
 *   handleCreateDocumentSubmit: (event: SubmitEvent) => Promise<void>,
 *   handleMoveDocumentSubmit: (event: SubmitEvent) => Promise<void>,
 *   moveFileToFolder: (sourceRelativePath: string, targetFolderPath: string) => Promise<boolean>,
 *   moveVaultFileToPath: (oldRelativePath: string, newRelativePath: string, options?: { actionVerb?: string }) => Promise<boolean>,
 *   openCreateDrawer: (templatePreset?: string, folderPrefix?: string) => void,
 *   openFolderDrawer: (folderPrefix?: string) => void,
 *   openQuickSwitcher: () => void,
 *   rebuildLookupAndSelectors: () => void,
 *   renameVaultFolder: (oldFolderPath: string, newFolderName: string, options?: { keepRenameOnError?: boolean }) => Promise<boolean>,
 *   renderFileTree: () => void,
 *   revealFileInExplorer: (relativePath: string) => Promise<void>,
 *   scrollToBlock: (blockId: string) => void,
 *   startInlineFileRename: (relativePath: string) => void,
 *   startInlineFolderRename: (folderPath: string) => void,
 *   syncRightPanelViews: () => void,
 *   toggleCollapseAllFolders: () => void,
 *   toggleFolderCollapsed: (folderPath: string) => void,
 *   updateQuickSwitcherList: () => void,
 * }} AppBaseExplorerController
 */

/**
 * @typedef {{
 *   cancelInlineEdit: () => void,
 *   clearPendingInlineBlur: () => void,
 *   commitInlineEdit: () => Promise<boolean>,
 *   commitInlineTags: (rawTags: string, fromBlur?: boolean) => Promise<void>,
 *   handleCapturePointerDown: (event: MouseEvent) => void,
 *   handleCapturePointerUp: () => void,
 *   handleDisplayAddBlock: (blockType: string, insertAfterIndex?: number | null) => Promise<void>,
 *   handleInlineFocusOut: (editorRoot: HTMLElement, event: FocusEvent, commitAction: () => void) => void,
 *   handleQuickDuplicateBlock: (blockIndex: number) => Promise<void>,
 *   handleQuickMoveBlock: (blockIndex: number, delta: number) => Promise<void>,
 *   handleQuickRemoveBlock: (blockIndex: number) => Promise<void>,
 *   handleQuickRemoveTag: (tagToRemove: string) => Promise<void>,
 *   handleToggleChecklist: (blockIndex: number, itemIndex: number) => Promise<void>,
 *   startInlineEdit: (nextTarget: AppBaseInlineTarget) => Promise<void>,
 * }} AppBaseInlineController
 */

/**
 * @typedef {{
 *   deleteDocumentById: (targetId: string) => Promise<void>,
 *   handleCloseOtherTabs: (keepTabId: string) => Promise<void>,
 *   handleCloseTab: (tabId: string) => Promise<void>,
 *   handleNavigateHistory: (delta: number) => Promise<void>,
 *   handleNavigateLink: (targetId: string, blockId: string | null) => void,
 *   handleNewEmptyTab: () => Promise<void>,
 *   handleToggleAlwaysOpenExternally: (extension: string, enabled: boolean, checkboxElement: HTMLInputElement) => Promise<void>,
 *   loadActiveTabFromBackend: (announceBlock?: boolean) => Promise<void>,
 *   loadVaultFileIntoActiveTab: (relativePath: string) => Promise<void>,
 *   openDocumentById: (documentId: string, blockId?: string | null, openOptions?: { announceBlock?: boolean, inNewTab?: boolean }) => Promise<void>,
 *   openExternalVaultFile: (relativePath: string) => Promise<void>,
 *   openVaultFileByPath: (relativePath: string, openOptions?: { inNewTab?: boolean }) => Promise<void>,
 *   pushTabsToShell: () => void,
 *   refreshHistoryButtons: () => void,
 *   setEditMode: (nextEditMode: boolean) => Promise<void>,
 *   setRawMode: (nextRawMode: boolean) => Promise<void>,
 *   toggleEditMode: () => Promise<void>,
 *   toggleRawMode: () => Promise<void>,
 * }} AppBaseNavigationController
 */

/**
 * @typedef {{
 *   applyVaultSnapshot: (snapshot: VaultSnapshot | null | undefined) => Promise<void>,
 *   clearReactiveRefreshTimer: () => void,
 *   hideExternalChangeBanner: () => void,
 *   registerCoreEventHandlers: (disposers: Array<() => void>) => void,
 *   reloadActiveDocumentFromDisk: (reloadOptions?: { force?: boolean }) => Promise<void>,
 *   reloadActiveVaultFileFromDisk: (reloadOptions?: { force?: boolean }) => Promise<void>,
 * }} AppBaseReactiveController
 */

/**
 * @typedef {{
 *   disposeActivePluginHost: () => void,
 *   renderActiveVaultFilePane: () => void,
 *   renderActiveWorkspace: (optionsObject?: { focusInlineTarget?: boolean, scrollToError?: boolean, syncRawText?: boolean }) => void,
 *   syncDocumentChrome: (syncRawText?: boolean) => void,
 * }} AppBaseRendererController
 */

/**
 * @typedef {{
 *   applyEditorConfig: (rawSection: Record<string, unknown> | null | undefined) => void,
 *   clearAutoSaveTimer: () => void,
 *   clearRawError: () => void,
 *   clearRawValidationTimer: () => void,
 *   commitTitleRename: () => Promise<boolean>,
 *   ensureActiveChangesSaved: () => Promise<boolean>,
 *   flushPendingAutoSave: () => Promise<void>,
 *   formatRawBuffer: () => boolean,
 *   getActiveDocumentTitle: () => string,
 *   isRawDirty: () => boolean,
 *   isStructuredDirty: () => boolean,
 *   isTitleDirty: () => boolean,
 *   jumpToRawError: () => boolean,
 *   refreshCatalogAndStats: () => Promise<void>,
 *   refreshEditorConfig: () => Promise<void>,
 *   refreshRawMetrics: () => void,
 *   refreshStatsBar: () => void,
 *   revertRawDocument: () => boolean,
 *   saveActiveRawTextFile: (saveOptions?: { fromAutoSave?: boolean }) => Promise<boolean>,
 *   saveRawDocument: (saveOptions?: { fromAutoSave?: boolean }) => Promise<boolean>,
 *   saveStructuredDocument: (documentPayload: NomDocument, successMessage: string, undoDocument?: NomDocument | null) => Promise<boolean>,
 *   scheduleAutoSave: () => void,
 *   scheduleRawValidation: () => void,
 *   setNotice: (message: string, tone?: string, undoDocument?: NomDocument | null) => void,
 *   syncRawEditorVisuals: (options?: { scrollToError?: boolean }) => void,
 *   waitForInFlightSave: () => Promise<void>,
 * }} AppBaseSaveController
 */

/**
 * @typedef {{
 *   explorer: AppBaseExplorerController | null,
 *   inline: AppBaseInlineController | null,
 *   navigation: AppBaseNavigationController | null,
 *   reactive: AppBaseReactiveController | null,
 *   renderer: AppBaseRendererController | null,
 *   save: AppBaseSaveController | null,
 * }} AppBaseControllers
 */

export const MAX_OPEN_TABS = 24;

const PATH_SEPARATOR_PATTERN = /\\+/g;
const TRIM_SLASH_PATTERN = /^\/+|\/+$/g;

/**
 * Activates an existing workspace tab by ID.
 * @param {WorkspaceTabState} workspace Tab workspace state.
 * @param {string} tabId Target tab ID.
 * @returns {boolean}
 */
export function activateTab(workspace, tabId) {
    const exists = workspace.tabs.some((tab) => tab.id === tabId);
    if (!exists) {
        return false;
    }
    workspace.activeTabId = tabId;
    return true;
}

/**
 * Allocates the next unused `Untitled.nom` (or `Untitled <n>.nom`) path inside `rawFolderPath`.
 * @param {Array<{ relativePath?: string }>} documents Existing indexed vault documents.
 * @param {string} [rawFolderPath] Optional target folder path (empty string for vault root).
 * @returns {string}
 */
export function allocateUntitledDocumentPath(documents, rawFolderPath = "") {
    const folderPrefix = normalizeRelativePath(rawFolderPath);
    const existingPaths = new Set();
    for (const summary of documents ?? []) {
        const normalized = normalizeRelativePath(summary?.relativePath);
        if (normalized.length > 0) {
            existingPaths.add(normalized.toLowerCase());
        }
    }

    const prefix = folderPrefix.length > 0 ? `${folderPrefix}/` : "";
    let candidate = `${prefix}Untitled.nom`;
    let suffix = 1;
    while (existingPaths.has(candidate.toLowerCase())) {
        candidate = `${prefix}Untitled ${suffix}.nom`;
        suffix += 1;
    }
    return candidate;
}

/**
 * Builds a deterministic sorted hierarchical folder/file tree from indexed documents, disk folders, and non-`.nom` files.
 * @param {Array<DocumentSummary>} documents Indexed document summaries.
 * @param {Array<string>} [folders] Normalized relative folder paths discovered on disk.
 * @param {Array<VaultFileEntry>} [vaultFiles] Optional vault file entries including non-`.nom` files.
 * @returns {VaultTreeRoot}
 */
export function buildVaultFileTree(documents, folders = [], vaultFiles = []) {
    /** @type {VaultTreeRoot} */
    const root = { files: [], folders: [] };
    /** @type {Map<string, VaultTreeFolder>} */
    const folderMap = new Map();

    for (const rawFolderPath of folders ?? []) {
        const normalizedFolder = normalizeRelativePath(rawFolderPath);
        if (normalizedFolder.length === 0) {
            continue;
        }
        ensureFolderChain(root, normalizedFolder.split("/"), folderMap);
    }

    /** @type {Set<string>} */
    const indexedNomPaths = new Set();
    for (const summary of documents ?? []) {
        const normalizedPath = normalizeRelativePath(summary.relativePath);
        if (normalizedPath.length > 0) {
            indexedNomPaths.add(normalizedPath);
        }
        const segments = normalizedPath.length > 0 ? normalizedPath.split("/") : [];
        const folderSegments = segments.slice(0, Math.max(0, segments.length - 1));
        const parentNode = ensureFolderChain(root, folderSegments, folderMap);
        parentNode.files.push(summary);
    }

    for (const fileEntry of vaultFiles ?? []) {
        if (!fileEntry) {
            continue;
        }
        const normalizedPath = normalizeRelativePath(fileEntry.relativePath);
        if (normalizedPath.length === 0) {
            continue;
        }
        const isInvalidNom = Boolean(fileEntry.isNom) && !fileEntry.documentId;
        if (fileEntry.isNom && (!isInvalidNom || indexedNomPaths.has(normalizedPath))) {
            continue;
        }
        const segments = normalizedPath.split("/");
        const folderSegments = segments.slice(0, Math.max(0, segments.length - 1));
        const parentNode = ensureFolderChain(root, folderSegments, folderMap);
        const fileName = fileEntry.fileName || segments[segments.length - 1];
        const { displayName, extensionSuffix } = splitFileNameStemExtension(fileName);
        parentNode.files.push({
            displayName,
            extension: isInvalidNom ? "ERR" : extractExtensionBadge(fileName),
            extensionSuffix,
            fileName,
            isInvalidNom,
            isVaultFile: true,
            relativePath: normalizedPath,
            sizeBytes: Number.isFinite(fileEntry.sizeBytes) ? fileEntry.sizeBytes : 0,
        });
    }

    sortTreeNode(root);
    return root;
}

/**
 * Returns true when `tab` can step backward in its document navigation history.
 * @param {WorkspaceTab | null} tab Tab state.
 * @returns {boolean}
 */
export function canNavigateBack(tab) {
    return tab !== null && Number.isInteger(tab.historyIndex) && tab.historyIndex > 0;
}

/**
 * Returns true when `tab` can step forward in its document navigation history.
 * @param {WorkspaceTab | null} tab Tab state.
 * @returns {boolean}
 */
export function canNavigateForward(tab) {
    return (
        tab !== null &&
        Number.isInteger(tab.historyIndex) &&
        tab.historyIndex >= 0 &&
        tab.historyIndex < tab.history.length - 1
    );
}

/**
 * Closes every tab except `keepTabId` and activates the preserved tab.
 * @param {WorkspaceTabState} workspace Tab workspace state.
 * @param {string} keepTabId Tab ID to retain.
 * @returns {boolean}
 */
export function closeOtherTabs(workspace, keepTabId) {
    const targetTab = workspace.tabs.find((tab) => tab.id === keepTabId) ?? null;
    if (targetTab === null) {
        return false;
    }
    workspace.tabs = [targetTab];
    workspace.activeTabId = targetTab.id;
    return true;
}

/**
 * Closes a tab by ID, preserving at least one empty tab when the last remaining tab closes.
 * @param {WorkspaceTabState} workspace Tab workspace state.
 * @param {string} tabId Target tab ID.
 * @returns {{ closedActive: boolean, nextActiveTab: WorkspaceTab | null }}
 */
export function closeTab(workspace, tabId) {
    const tabIndex = workspace.tabs.findIndex((tab) => tab.id === tabId);
    if (tabIndex === -1) {
        return {
            closedActive: false,
            nextActiveTab: getActiveTab(workspace),
        };
    }

    const closedActive = workspace.activeTabId === tabId;
    workspace.tabs.splice(tabIndex, 1);

    if (workspace.tabs.length === 0) {
        const replacement = createEmptyTab(workspace);
        workspace.tabs.push(replacement);
        workspace.activeTabId = replacement.id;
        return {
            closedActive: true,
            nextActiveTab: replacement,
        };
    }

    if (closedActive) {
        const nextIndex = Math.max(0, tabIndex - 1);
        workspace.activeTabId = workspace.tabs[nextIndex].id;
    }

    return {
        closedActive,
        nextActiveTab: getActiveTab(workspace),
    };
}

/**
 * Extracts all ancestor folder paths for a normalized relative `.nom` file path.
 * @param {string} relativePath Relative `.nom` path (e.g. `archive/2026/item.nom`).
 * @returns {Array<string>}
 */
export function collectAncestorFolders(relativePath) {
    const normalized = normalizeRelativePath(relativePath);
    if (normalized.length === 0) {
        return [];
    }
    const segments = normalized.split("/");
    const ancestors = [];
    let prefix = "";
    for (let i = 0; i < segments.length - 1; i += 1) {
        prefix = prefix.length === 0 ? segments[i] : `${prefix}/${segments[i]}`;
        ancestors.push(prefix);
    }
    return ancestors;
}

/**
 * Collects every folder path inside a vault file tree in depth-first pre-order.
 * @param {VaultTreeRoot} tree Root file tree node.
 * @returns {Array<string>}
 */
export function collectFolderPaths(tree) {
    const paths = [];
    const stack = [...(tree?.folders ?? [])].reverse();
    while (stack.length > 0) {
        const folder = stack.pop();
        paths.push(folder.path);
        const childFolders = folder.folders ?? [];
        for (let i = childFolders.length - 1; i >= 0; i -= 1) {
            stack.push(childFolders[i]);
        }
    }
    return paths;
}

/**
 * Initializes a workspace containing one fresh empty `New tab`.
 * @returns {WorkspaceTabState}
 */
export function createTabWorkspace() {
    /** @type {WorkspaceTabState} */
    const workspace = {
        activeTabId: "",
        nextTabNumber: 1,
        tabs: [],
    };
    const initialTab = createEmptyTab(workspace);
    workspace.tabs.push(initialTab);
    workspace.activeTabId = initialTab.id;
    return workspace;
}

/**
 * Returns the currently active tab object, or `null` when unavailable.
 * @param {WorkspaceTabState} workspace Tab workspace state.
 * @returns {WorkspaceTab | null}
 */
export function getActiveTab(workspace) {
    return workspace.tabs.find((tab) => tab.id === workspace.activeTabId) ?? null;
}

/**
 * Steps backward (`-1`) or forward (`1`) through the active tab's navigation history.
 * @param {WorkspaceTabState} workspace Tab workspace state.
 * @param {number} delta History offset (`-1` or `1`).
 * @returns {string | null}
 */
export function navigateTabHistory(workspace, delta) {
    const activeTab = getActiveTab(workspace);
    if (activeTab === null || !Number.isInteger(delta) || delta === 0) {
        return null;
    }
    const nextIndex = activeTab.historyIndex + delta;
    if (nextIndex < 0 || nextIndex >= activeTab.history.length) {
        return null;
    }
    activeTab.historyIndex = nextIndex;
    activeTab.documentId = activeTab.history[nextIndex];
    activeTab.vaultFilePath = null;
    activeTab.highlightedBlockId = null;
    return activeTab.documentId;
}

/**
 * Opens a document in the active tab or in a newly appended tab when `options.inNewTab` is true.
 * @param {WorkspaceTabState} workspace Tab workspace state.
 * @param {string} documentId Stable document identifier.
 * @param {{ blockId?: string | null, inNewTab?: boolean }} [options] Open behavior options.
 * @returns {{ opened: boolean, tab: WorkspaceTab | null }}
 */
export function openDocumentInWorkspace(workspace, documentId, options = {}) {
    const blockId = options.blockId ?? null;
    const inNewTab = Boolean(options.inNewTab);

    if (inNewTab) {
        if (workspace.tabs.length >= MAX_OPEN_TABS) {
            return { opened: false, tab: null };
        }
        const nextTab = createEmptyTab(workspace);
        nextTab.documentId = documentId;
        nextTab.vaultFilePath = null;
        nextTab.highlightedBlockId = blockId;
        nextTab.history = [documentId];
        nextTab.historyIndex = 0;
        workspace.tabs.push(nextTab);
        workspace.activeTabId = nextTab.id;
        return { opened: true, tab: nextTab };
    }

    const activeTab = getActiveTab(workspace) ?? openNewEmptyTab(workspace);
    if (activeTab === null) {
        return { opened: false, tab: null };
    }

    if (activeTab.documentId === documentId && activeTab.vaultFilePath === null) {
        activeTab.highlightedBlockId = blockId;
        return { opened: true, tab: activeTab };
    }

    const truncatedHistory =
        activeTab.historyIndex >= 0
            ? activeTab.history.slice(0, activeTab.historyIndex + 1)
            : [];
    truncatedHistory.push(documentId);

    activeTab.documentId = documentId;
    activeTab.vaultFilePath = null;
    activeTab.highlightedBlockId = blockId;
    activeTab.history = truncatedHistory;
    activeTab.historyIndex = truncatedHistory.length - 1;
    return { opened: true, tab: activeTab };
}

/**
 * Opens a non-`.nom` vault file in the active tab or in a new tab when `options.inNewTab` is true.
 * @param {WorkspaceTabState} workspace Tab workspace state.
 * @param {string} relativePath Normalized relative vault file path.
 * @param {{ inNewTab?: boolean }} [options] Open behavior options.
 * @returns {{ opened: boolean, tab: WorkspaceTab | null }}
 */
export function openVaultFileInWorkspace(workspace, relativePath, options = {}) {
    const normalizedPath = normalizeRelativePath(relativePath);
    if (normalizedPath.length === 0) {
        return { opened: false, tab: null };
    }
    const inNewTab = Boolean(options.inNewTab);
    if (inNewTab) {
        if (workspace.tabs.length >= MAX_OPEN_TABS) {
            return { opened: false, tab: null };
        }
        const nextTab = createEmptyTab(workspace);
        nextTab.vaultFilePath = normalizedPath;
        workspace.tabs.push(nextTab);
        workspace.activeTabId = nextTab.id;
        return { opened: true, tab: nextTab };
    }

    const activeTab = getActiveTab(workspace) ?? openNewEmptyTab(workspace);
    if (activeTab === null) {
        return { opened: false, tab: null };
    }
    activeTab.documentId = null;
    activeTab.highlightedBlockId = null;
    activeTab.vaultFilePath = normalizedPath;
    return { opened: true, tab: activeTab };
}

/**
 * Appends and activates a new empty `New tab` when below [`MAX_OPEN_TABS`].
 * @param {WorkspaceTabState} workspace Tab workspace state.
 * @returns {WorkspaceTab | null}
 */
export function openNewEmptyTab(workspace) {
    if (workspace.tabs.length >= MAX_OPEN_TABS) {
        return null;
    }
    const nextTab = createEmptyTab(workspace);
    workspace.tabs.push(nextTab);
    workspace.activeTabId = nextTab.id;
    return nextTab;
}

/**
 * Extracts the parent folder path for a normalized relative file path (or `""` for root files).
 * @param {string} relativePath Relative `.nom` file path.
 * @returns {string}
 */
export function parentFolderPath(relativePath) {
    const normalized = normalizeRelativePath(relativePath);
    const slashIndex = normalized.lastIndexOf("/");
    return slashIndex === -1 ? "" : normalized.slice(0, slashIndex);
}

/**
 * Remaps collapsed folder paths in `collapsedFolders` matching `oldFolderPath` or nested beneath it.
 * @param {Set<string>} collapsedFolders Mutable set of collapsed folder paths.
 * @param {string} oldFolderPath Previous normalized relative folder path.
 * @param {string} newFolderPath Updated normalized relative folder path.
 * @returns {boolean}
 */
export function remapCollapsedFoldersForRename(collapsedFolders, oldFolderPath, newFolderPath) {
    const normalizedOld = normalizeRelativePath(oldFolderPath);
    const normalizedNew = normalizeRelativePath(newFolderPath);
    if (normalizedOld.length === 0 || normalizedNew.length === 0 || normalizedOld === normalizedNew) {
        return false;
    }
    const nextEntries = [];
    let changed = false;
    for (const folderPath of collapsedFolders) {
        const rewritten = rewriteFolderPrefix(folderPath, normalizedOld, normalizedNew);
        if (rewritten !== null) {
            nextEntries.push(rewritten);
            changed = true;
        } else {
            nextEntries.push(folderPath);
        }
    }
    if (changed) {
        collapsedFolders.clear();
        for (const folderPath of nextEntries) {
            collapsedFolders.add(folderPath);
        }
    }
    return changed;
}

/**
 * Purges a deleted document ID from all open tabs and history stacks cleanly.
 * @param {WorkspaceTabState} workspace Tab workspace state.
 * @param {string} documentId Deleted document ID.
 * @returns {{ activeDocumentChanged: boolean, activeTab: WorkspaceTab | null }}
 */
export function removeDocumentFromWorkspace(workspace, documentId) {
    const previousActiveDocumentId = getActiveTab(workspace)?.documentId ?? null;
    const tabsToClose = [];

    for (const tab of workspace.tabs) {
        scrubHistoryForDeletedDocument(tab, documentId);
        if (tab.documentId === documentId) {
            tabsToClose.push(tab.id);
        }
    }

    for (const tabId of tabsToClose) {
        closeTab(workspace, tabId);
    }

    const activeTab = getActiveTab(workspace);
    return {
        activeDocumentChanged: (activeTab?.documentId ?? null) !== previousActiveDocumentId,
        activeTab,
    };
}

/**
 * Updates the active tab's persisted editing mode (`false` for Display, `true` for Edit).
 * @param {WorkspaceTabState} workspace Tab workspace state.
 * @param {boolean} editMode Target editing flag.
 */
export function setActiveTabEditMode(workspace, editMode) {
    if (typeof editMode !== "boolean") {
        return;
    }
    const activeTab = getActiveTab(workspace);
    if (activeTab !== null) {
        activeTab.editMode = editMode;
    }
}

/**
 * Updates the active tab's persisted raw source mode (`false` for rendered view, `true` for Raw `.nom`).
 * @param {WorkspaceTabState} workspace Tab workspace state.
 * @param {boolean} rawMode Target raw source flag.
 */
export function setActiveTabRawMode(workspace, rawMode) {
    if (typeof rawMode !== "boolean") {
        return;
    }
    const activeTab = getActiveTab(workspace);
    if (activeTab !== null) {
        activeTab.rawMode = rawMode;
    }
}

/**
 * Updates `vaultFilePath` across all open tabs nested under `oldFolderPath`.
 * @param {WorkspaceTabState} workspace Tab workspace state.
 * @param {string} oldFolderPath Previous normalized relative folder path.
 * @param {string} newFolderPath Updated normalized relative folder path.
 * @returns {boolean}
 */
export function updateFolderPrefixInWorkspace(workspace, oldFolderPath, newFolderPath) {
    const normalizedOld = normalizeRelativePath(oldFolderPath);
    const normalizedNew = normalizeRelativePath(newFolderPath);
    if (normalizedOld.length === 0 || normalizedNew.length === 0 || normalizedOld === normalizedNew) {
        return false;
    }
    let updated = false;
    for (const tab of workspace.tabs) {
        if (typeof tab.vaultFilePath !== "string" || tab.vaultFilePath.length === 0) {
            continue;
        }
        const rewritten = rewriteFolderPrefix(tab.vaultFilePath, normalizedOld, normalizedNew);
        if (rewritten !== null) {
            tab.vaultFilePath = rewritten;
            updated = true;
        }
    }
    return updated;
}

/**
 * Updates `vaultFilePath` across all open tabs matching `oldRelativePath`.
 * @param {WorkspaceTabState} workspace Tab workspace state.
 * @param {string} oldRelativePath Previous normalized relative path.
 * @param {string} newRelativePath Updated normalized relative path.
 * @returns {boolean}
 */
export function updateVaultFilePathInWorkspace(workspace, oldRelativePath, newRelativePath) {
    const normalizedOld = normalizeRelativePath(oldRelativePath);
    const normalizedNew = normalizeRelativePath(newRelativePath);
    if (normalizedOld.length === 0 || normalizedNew.length === 0 || normalizedOld === normalizedNew) {
        return false;
    }
    let updated = false;
    for (const tab of workspace.tabs) {
        if (tab.vaultFilePath === normalizedOld) {
            tab.vaultFilePath = normalizedNew;
            updated = true;
        }
    }
    return updated;
}

/**
 * Creates a fresh empty tab record and increments `workspace.nextTabNumber`.
 * @param {{ nextTabNumber: number }} workspace Tab workspace state.
 * @returns {WorkspaceTab}
 */
function createEmptyTab(workspace) {
    const tabId = `tab-${workspace.nextTabNumber}`;
    workspace.nextTabNumber += 1;
    return {
        documentId: null,
        editMode: false,
        highlightedBlockId: null,
        history: [],
        historyIndex: -1,
        id: tabId,
        rawMode: false,
        vaultFilePath: null,
    };
}

/**
 * Extracts a short uppercase extension badge (for example `PDF` or `TXT`) from a file name.
 * @param {string} fileName Base file name.
 * @returns {string}
 */
function extractExtensionBadge(fileName) {
    const dotIndex = fileName.lastIndexOf(".");
    if (dotIndex <= 0 || dotIndex + 1 >= fileName.length) {
        return "FILE";
    }
    return fileName.slice(dotIndex + 1, dotIndex + 6).toUpperCase();
}

/**
 * Ensures every nested folder along `folderSegments` exists in `root` and returns the deepest folder node.
 * @param {VaultTreeRoot} root Tree root node.
 * @param {Array<string>} folderSegments Ordered folder path segments.
 * @param {Map<string, VaultTreeFolder>} folderMap Lookup map of full folder path to node.
 * @returns {VaultTreeRoot | VaultTreeFolder}
 */
function ensureFolderChain(root, folderSegments, folderMap) {
    /** @type {VaultTreeRoot | VaultTreeFolder} */
    let parentNode = root;
    let accumulatedPath = "";

    for (const segment of folderSegments) {
        accumulatedPath = accumulatedPath.length === 0 ? segment : `${accumulatedPath}/${segment}`;
        let folderNode = folderMap.get(accumulatedPath) ?? null;
        if (folderNode === null) {
            folderNode = {
                files: [],
                folders: [],
                name: segment,
                path: accumulatedPath,
            };
            folderMap.set(accumulatedPath, folderNode);
            parentNode.folders.push(folderNode);
        }
        parentNode = folderNode;
    }
    return parentNode;
}

/**
 * Normalizes path separators and trims leading or trailing slashes from a relative path.
 * @param {unknown} rawPath Candidate relative path.
 * @returns {string}
 */
function normalizeRelativePath(rawPath) {
    if (typeof rawPath !== "string") {
        return "";
    }
    return rawPath.trim().replace(PATH_SEPARATOR_PATTERN, "/").replace(TRIM_SLASH_PATTERN, "");
}

/**
 * Removes all occurrences of `deletedDocumentId` from one tab's navigation history while keeping `historyIndex` valid.
 * @param {WorkspaceTab} tab Target tab object.
 * @param {string} deletedDocumentId Deleted document identifier.
 */
function scrubHistoryForDeletedDocument(tab, deletedDocumentId) {
    const nextHistory = [];
    let nextIndex = -1;

    for (let i = 0; i < tab.history.length; i += 1) {
        const entry = tab.history[i];
        if (entry === deletedDocumentId) {
            continue;
        }
        if (nextHistory.length > 0 && nextHistory[nextHistory.length - 1] === entry) {
            if (i <= tab.historyIndex) {
                nextIndex = nextHistory.length - 1;
            }
            continue;
        }
        nextHistory.push(entry);
        if (i <= tab.historyIndex) {
            nextIndex = nextHistory.length - 1;
        }
    }

    tab.history = nextHistory;
    tab.historyIndex = nextHistory.length === 0 ? -1 : Math.max(0, nextIndex);
}

/**
 * Recursively sorts folders and files alphabetically within a vault file tree node.
 * @param {VaultTreeRoot} rootNode Root tree node.
 */
function sortTreeNode(rootNode) {
    /** @type {Array<VaultTreeRoot | VaultTreeFolder>} */
    const pending = [rootNode];
    while (pending.length > 0) {
        const node = pending.pop();
        node.folders.sort((left, right) =>
            left.name.localeCompare(right.name, undefined, { sensitivity: "base" })
        );
        node.files.sort((left, right) => {
            const leftLabel =
                ("titlePlain" in left && left.titlePlain) ||
                ("displayName" in left && left.displayName) ||
                ("fileName" in left && left.fileName) ||
                ("id" in left && left.id) ||
                left.relativePath;
            const rightLabel =
                ("titlePlain" in right && right.titlePlain) ||
                ("displayName" in right && right.displayName) ||
                ("fileName" in right && right.fileName) ||
                ("id" in right && right.id) ||
                right.relativePath;
            const labelOrder = leftLabel.localeCompare(rightLabel, undefined, {
                sensitivity: "base",
            });
            if (labelOrder !== 0) {
                return labelOrder;
            }
            const leftKey = "id" in left && left.id ? left.id : left.relativePath;
            const rightKey = "id" in right && right.id ? right.id : right.relativePath;
            return String(leftKey).localeCompare(String(rightKey));
        });
        for (const childFolder of node.folders) {
            pending.push(childFolder);
        }
    }
}
