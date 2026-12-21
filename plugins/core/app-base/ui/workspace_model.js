// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure DOM-free dual-pane tab, navigation history, and hierarchical vault file tree model.
 */

import { rewriteFolderPrefix, splitFileNameStemExtension } from "./workspace_helpers.js";

/**
 * @typedef {{
 *   editMode: boolean,
 *   entityId: string | null,
 *   highlightedBlockId: string | null,
 *   history: Array<string>,
 *   historyIndex: number,
 *   id: string,
 *   rawMode: boolean,
 *   scrollTop: number,
 *   vaultFilePath: string | null,
 * }} WorkspaceTab
 */

/**
 * @typedef {{
 *   activeTabId: string,
 *   tabs: Array<WorkspaceTab>,
 * }} WorkspaceTabPane
 */

/**
 * @typedef {{
 *   focusedPaneId: ViewportPaneId,
 *   nextTabNumber: number,
 *   panes: {
 *     left: WorkspaceTabPane,
 *     right: WorkspaceTabPane,
 *   },
 *   split: boolean,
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
 * @typedef {EntitySummary | VaultTreeVaultFile} VaultTreeFileEntry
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
 *   activeDetail: EntityDetail | null,
 *   activeDisplayView: { dispose: () => void, updateTheme?: (nextTheme: string) => void } | null,
 *   activeInvalidNom: OpenedInvalidNomFile | null,
 *   activeLayer2Validation: ValidationReport | null,
 *   activeNomDiagnostic: NomDiagnostic | null,
 *   activePluginHost: { dispose: () => void } | null,
 *   activeRulesetErrors: Array<CompileError>,
 *   activeVaultFile: (OpenedVaultFile & { alwaysOpenExternally?: boolean }) | null,
 *   autoSaveTimerId: ReturnType<typeof setTimeout> | null,
 *   blockDragController: {
 *     beginDrag: (event: PointerEvent, dragOptions: { blockIndex: number, cardElement: HTMLElement, containerElement: HTMLElement, onReorder: (sourceIndex: number, destinationIndex: number) => void }) => void,
 *     cancel: () => void,
 *     dispose: () => void,
 *     isDragging: () => boolean,
 *   } | null,
 *   container: HTMLElement | null,
 *   displayRenderPromise: Promise<HTMLElement | null> | null,
 *   displayRenderSeq: number,
 *   disposers: Array<() => void>,
 *   draftFile: NomFile | null,
 *   draftTitle: string | null,
 *   editMode: boolean,
 *   externalChangeConflict: { deleted?: boolean, entityId?: string | null, message?: string, relativePath?: string } | null,
 *   highlightedBlockId: string | null,
 *   inlineAutoSaved: boolean,
 *   inlineBlurState: {
 *     pendingTask: {
 *       commitAction: () => void,
 *       editorRoot: HTMLElement,
 *       sourceTarget: EventTarget | null,
 *       targetReference: AppBaseInlineTarget | null,
 *     } | null,
 *     pendingTimerId: ReturnType<typeof setTimeout> | null,
 *   },
 *   inlineOriginFile: NomFile | null,
 *   inlineTarget: AppBaseInlineTarget | null,
 *   isCommittingInline: boolean,
 *   lastSavedRawSource: string,
 *   paneId: ViewportPaneId,
 *   rawLineNumbersCache: { activeLine: number, errorEndLine: number, errorStartLine: number, lineCount: number },
 *   rawMode: boolean,
 *   rawTextEditor: { getContent: () => string, isDirty: () => boolean, markSaved: (savedContent: string, savedSizeBytes?: number) => void, textarea: HTMLTextAreaElement } | null,
 *   rawValidationSeq: number,
 *   rawValidationTimerId: ReturnType<typeof setTimeout> | null,
 *   viewport: Record<string, any> | null,
 * }} AppBasePaneRuntime
 */

/**
 * @typedef {{
 *   addBlock: (blockDirective: string, insertAfterIndex: number | null, paneId?: ViewportPaneId) => void,
 *   applyInlineFormat: (inputElement: HTMLInputElement | HTMLTextAreaElement, formatKind: "bold" | "code" | "italic" | "link") => boolean,
 *   closeOtherTabs: (paneId: ViewportPaneId, keepTabId: string) => void,
 *   closeSplitPane: (paneId: ViewportPaneId) => void,
 *   closeTab: (paneId: ViewportPaneId, tabId: string) => void,
 *   copyInterlink: (token: string) => void,
 *   copyText: (text: string, label?: string) => void,
 *   createEmptyFile: (folderPath: string) => void,
 *   deleteEntity: (entityId: string) => void,
 *   duplicateBlock: (blockIndex: number, paneId?: ViewportPaneId) => void,
 *   formatRawSource: (paneId?: ViewportPaneId) => void,
 *   jumpToRawError: (paneId?: ViewportPaneId) => void,
 *   moveBlock: (blockIndex: number, delta: number, paneId?: ViewportPaneId) => void,
 *   moveTabToPane: (sourcePaneId: ViewportPaneId, tabId: string, targetPaneId: ViewportPaneId) => void,
 *   navigateLink: (targetId: string, blockId: string | null, paneId?: ViewportPaneId) => void,
 *   newTab: (paneId?: ViewportPaneId) => void,
 *   openCreateDrawer: (preset: string, folderPath?: string) => void,
 *   openEditorSettings: () => void,
 *   openEntity: (entityId: string, inNewTab: boolean, paneId?: ViewportPaneId) => void,
 *   openFolderDrawer: (folderPath: string) => void,
 *   openQuickSwitcher: () => void,
 *   openVaultFile: (relativePath: string, inNewTab: boolean, paneId?: ViewportPaneId) => void,
 *   rebuildIndex: () => void,
 *   removeBlock: (blockIndex: number, paneId?: ViewportPaneId) => void,
 *   revealInExplorer: (relativePath: string) => void,
 *   revertRawEntity: (paneId?: ViewportPaneId) => void,
 *   saveRawEntity: (paneId?: ViewportPaneId) => void,
 *   setEditMode: (editMode: boolean, paneId?: ViewportPaneId) => void,
 *   setRawMode: (rawMode: boolean, paneId?: ViewportPaneId) => void,
 *   splitPane: (sourcePaneId: ViewportPaneId, tabId?: string | null) => void,
 *   startInlineBlock: (blockId: string, paneId?: ViewportPaneId) => void,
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
 *   onCopyText: (text: string, label?: string) => Promise<boolean>,
 *   onCreateFromTemplate: (templateDetail: EntityDetail) => void,
 *   onDirtyChange: () => void,
 *   onDraftTitleChange: (nextValue: string) => void,
 *   onInlineFocusOut: (editorRoot: HTMLElement, event: FocusEvent, commitAction: () => void) => void,
 *   onInputFile: (updatedFile: NomFile) => void,
 *   onMutateBlock: (blockIndex: number, updatedBlock: NomBlock) => void,
 *   onMutateFile: (updatedFile: NomFile) => void,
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
 *   registerInlineField: (inputElement: HTMLInputElement | HTMLTextAreaElement, onValueChange: (nextValue: string) => void) => void,
 * }} AppBaseDisplayCallbacks
 */

/**
 * @typedef {{
 *   activeSchema: ActiveSchema | null,
 *   allEntities: Array<EntitySummary>,
 *   backlinksFilter: string,
 *   collapsedFolders: Set<string>,
 *   editorConfig: import("./raw_editor_editing.js").EditorConfig,
 *   entityLookup: Map<string, EntitySummary>,
 *   fileTree: VaultTreeRoot,
 *   filterDirective: string,
 *   inFlightSavePromise: Promise<unknown> | null,
 *   isCommittingRename: boolean,
 *   outgoingFilter: string,
 *   outlineFilter: string,
 *   pendingActiveEntityRefresh: boolean,
 *   pendingActiveFileRefresh: boolean,
 *   pendingActiveLinksRefresh: boolean,
 *   quickSwitcherCandidates: Array<EntitySummary>,
 *   quickSwitcherIndex: number,
 *   quickSwitcherOpen: boolean,
 *   reactiveRefreshTimerId: ReturnType<typeof setTimeout> | null,
 *   renamingFilePath: string | null,
 *   renamingFolderPath: string | null,
 *   searchQuery: string,
 *   searchTimerId: ReturnType<typeof setTimeout> | null,
 *   splitRatio: number,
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
 *   getFocusedPane: () => AppBasePaneRuntime,
 *   getMountedPanes: () => Array<AppBasePaneRuntime>,
 *   getPane: (paneId?: ViewportPaneId | null) => AppBasePaneRuntime,
 *   getVisiblePanes: () => Array<AppBasePaneRuntime>,
 *   globalObject: StratomiconGlobalObject,
 *   importPluginModule: (url: string) => Promise<unknown>,
 *   markSessionStateDirty: () => void,
 *   ownedContainers: Set<HTMLElement>,
 *   panes: {
 *     left: AppBasePaneRuntime,
 *     right: AppBasePaneRuntime,
 *   },
 *   pluginId: string,
 *   pointerState: {
 *     pointerDown: boolean,
 *     pointerDownTarget: EventTarget | null,
 *   },
 *   resolvePaneForNode: (node: EventTarget | Node | null | undefined) => AppBasePaneRuntime,
 *   shell: ShellPluginApi,
 *   state: AppBaseState,
 *   stateApi: Readonly<PluginStateApi> | null,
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
 *   copyPlainText: (text: string, label?: string) => Promise<boolean>,
 *   createEmptyFileInFolder: (folderPath?: string) => Promise<void>,
 *   createFolderPath: (rawFolderPath: string) => Promise<void>,
 *   createFromTemplate: (templateDetail: EntityDetail, paneId?: ViewportPaneId) => Promise<void>,
 *   handleCreateEntitySubmit: (event: SubmitEvent) => Promise<void>,
 *   handleMoveEntitySubmit: (event: SubmitEvent, paneId?: ViewportPaneId) => Promise<void>,
 *   moveFileToFolder: (sourceRelativePath: string, targetFolderPath: string) => Promise<boolean>,
 *   moveVaultFileToPath: (oldRelativePath: string, newRelativePath: string, options?: { actionVerb?: string }) => Promise<boolean>,
 *   openCreateDrawer: (preset?: string, folderPrefix?: string) => void,
 *   openFolderDrawer: (folderPrefix?: string) => void,
 *   openQuickSwitcher: () => void,
 *   rebuildLookupAndSelectors: () => void,
 *   renameVaultFolder: (oldFolderPath: string, newFolderName: string, options?: { keepRenameOnError?: boolean }) => Promise<boolean>,
 *   renderFileTree: () => void,
 *   revealFileInExplorer: (relativePath: string) => Promise<void>,
 *   scrollToBlock: (blockId: string, paneId?: ViewportPaneId) => void,
 *   startInlineFileRename: (relativePath: string) => void,
 *   startInlineFolderRename: (folderPath: string) => void,
 *   syncRightPanelViews: () => void,
 *   syncSearchFilters: () => void,
 *   toggleCollapseAllFolders: () => void,
 *   toggleFolderCollapsed: (folderPath: string) => void,
 *   updateQuickSwitcherList: () => void,
 * }} AppBaseExplorerController
 */

/**
 * @typedef {{
 *   cancelInlineEdit: (paneId?: ViewportPaneId) => void,
 *   clearPendingInlineBlur: (paneId?: ViewportPaneId | "all") => void,
 *   commitInlineEdit: (paneId?: ViewportPaneId) => Promise<boolean>,
 *   commitInlineTags: (rawTags: string, fromBlur?: boolean, paneId?: ViewportPaneId) => Promise<void>,
 *   handleCapturePointerDown: (event: MouseEvent) => void,
 *   handleCapturePointerUp: () => void,
 *   handleDisplayAddBlock: (blockDirective: string, insertAfterIndex?: number | null, paneId?: ViewportPaneId) => Promise<void>,
 *   handleInlineFocusOut: (editorRoot: HTMLElement, event: FocusEvent, commitAction: () => void, paneId?: ViewportPaneId) => void,
 *   handleInputFile: (updatedFile: NomFile, paneId?: ViewportPaneId) => void,
 *   handleMutateBlock: (blockIndex: number, updatedBlock: NomBlock, paneId?: ViewportPaneId) => Promise<void>,
 *   handleMutateFile: (updatedFile: NomFile, paneId?: ViewportPaneId) => Promise<void>,
 *   handleQuickDuplicateBlock: (blockIndex: number, paneId?: ViewportPaneId) => Promise<void>,
 *   handleQuickMoveBlock: (blockIndex: number, delta: number, paneId?: ViewportPaneId) => Promise<void>,
 *   handleQuickRemoveBlock: (blockIndex: number, paneId?: ViewportPaneId) => Promise<void>,
 *   handleQuickRemoveTag: (tagToRemove: string, paneId?: ViewportPaneId) => Promise<void>,
 *   startInlineEdit: (nextTarget: AppBaseInlineTarget, paneId?: ViewportPaneId) => Promise<void>,
 * }} AppBaseInlineController
 */

/**
 * @typedef {{
 *   deleteEntityById: (targetId: string) => Promise<void>,
 *   handleActivateTab: (paneId: ViewportPaneId, tabId: string) => Promise<void>,
 *   handleCloseOtherTabs: (paneId: ViewportPaneId, keepTabId: string) => Promise<void>,
 *   handleCloseSplitPane: (paneId: ViewportPaneId) => Promise<void>,
 *   handleCloseTab: (paneId: ViewportPaneId, tabId: string) => Promise<void>,
 *   handleMoveTab: (moveRequest: ShellTabMoveRequest) => Promise<void>,
 *   handleNavigateHistory: (delta: number, paneId?: ViewportPaneId) => Promise<void>,
 *   handleNavigateLink: (targetId: string, blockId: string | null, paneId?: ViewportPaneId) => void,
 *   handleNewEmptyTab: (paneId?: ViewportPaneId) => Promise<void>,
 *   handleSplitPane: (sourcePaneId?: ViewportPaneId, sourceTabId?: string | null) => Promise<void>,
 *   handleToggleAlwaysOpenExternally: (extension: string, enabled: boolean, checkboxElement: HTMLInputElement, paneId?: ViewportPaneId) => Promise<void>,
 *   loadActiveTabFromBackend: (paneId?: ViewportPaneId, announceBlock?: boolean, loadOptions?: { fromRestore?: boolean }) => Promise<void>,
 *   loadVaultFileIntoActiveTab: (relativePath: string, paneId?: ViewportPaneId, loadOptions?: { fromRestore?: boolean }) => Promise<void>,
 *   openEntityById: (entityId: string, blockId?: string | null, openOptions?: { announceBlock?: boolean, inNewTab?: boolean, paneId?: ViewportPaneId }) => Promise<void>,
 *   openExternalVaultFile: (relativePath: string) => Promise<void>,
 *   openVaultFileByPath: (relativePath: string, openOptions?: { inNewTab?: boolean, paneId?: ViewportPaneId }) => Promise<void>,
 *   pushTabsToShell: () => void,
 *   refreshHistoryButtons: (paneId?: ViewportPaneId) => void,
 *   setEditMode: (nextEditMode: boolean, paneId?: ViewportPaneId) => Promise<void>,
 *   setRawMode: (nextRawMode: boolean, paneId?: ViewportPaneId) => Promise<void>,
 *   toggleEditMode: (paneId?: ViewportPaneId) => Promise<void>,
 *   toggleRawMode: (paneId?: ViewportPaneId) => Promise<void>,
 * }} AppBaseNavigationController
 */

/**
 * @typedef {{
 *   applyVaultSnapshot: (snapshot: VaultSnapshot | null | undefined) => Promise<void>,
 *   clearReactiveRefreshTimer: () => void,
 *   hideExternalChangeBanner: (paneId?: ViewportPaneId | "all") => void,
 *   openDefaultInitialTab: () => Promise<void>,
 *   registerCoreEventHandlers: (disposers: Array<() => void>) => void,
 *   reloadActiveEntityFromDisk: (reloadOptions?: { force?: boolean, paneId?: ViewportPaneId }) => Promise<void>,
 *   reloadActiveVaultFileFromDisk: (reloadOptions?: { force?: boolean, paneId?: ViewportPaneId }) => Promise<void>,
 *   restoreSavedWorkspaceState: (saved: { data: unknown, version: number }) => Promise<boolean>,
 *   showExternalChangeBanner: (paneId: ViewportPaneId, message: string, conflictInfo: { deleted?: boolean, entityId?: string | null, message?: string, relativePath?: string }) => void,
 * }} AppBaseReactiveController
 */

/**
 * @typedef {{
 *   disposeActiveDisplayView: (paneId?: ViewportPaneId | "all") => void,
 *   disposeActivePluginHost: (paneId?: ViewportPaneId | "all") => void,
 *   renderActiveVaultFilePane: (paneId?: ViewportPaneId) => void,
 *   renderActiveWorkspace: (paneId?: ViewportPaneId, optionsObject?: { focusInlineTarget?: boolean, scrollToError?: boolean, syncRawText?: boolean }) => void,
 *   syncEntityChrome: (paneId?: ViewportPaneId, syncRawText?: boolean) => void,
 *   updateActiveWorkspaceTheme: (paneId: ViewportPaneId | undefined, nextTheme: string) => void,
 * }} AppBaseRendererController
 */

/**
 * @typedef {{
 *   applyEditorConfig: (rawSection: Record<string, unknown> | null | undefined) => void,
 *   clearAutoSaveTimer: (paneId?: ViewportPaneId | "all") => void,
 *   clearRawError: (paneId?: ViewportPaneId) => void,
 *   clearRawValidationTimer: (paneId?: ViewportPaneId | "all") => void,
 *   commitTitleRename: (paneId?: ViewportPaneId) => Promise<boolean>,
 *   ensureActiveChangesSaved: (paneId?: ViewportPaneId) => Promise<boolean>,
 *   flushPendingAutoSave: (paneId?: ViewportPaneId | "all") => Promise<void>,
 *   formatRawBuffer: (paneId?: ViewportPaneId) => boolean,
 *   getActiveEntityTitle: (paneId?: ViewportPaneId) => string,
 *   isRawDirty: (paneId?: ViewportPaneId) => boolean,
 *   isStructuredDirty: (paneId?: ViewportPaneId) => boolean,
 *   isTitleDirty: (paneId?: ViewportPaneId) => boolean,
 *   jumpToRawError: (paneId?: ViewportPaneId) => boolean,
 *   refreshActiveSchema: () => Promise<void>,
 *   refreshCatalogAndStats: () => Promise<void>,
 *   refreshEditorConfig: () => Promise<void>,
 *   refreshRawMetrics: (paneId?: ViewportPaneId) => void,
 *   refreshStatsBar: () => void,
 *   revertRawEntity: (paneId?: ViewportPaneId) => boolean,
 *   saveActiveRawTextFile: (saveOptions?: { fromAutoSave?: boolean }, paneId?: ViewportPaneId) => Promise<boolean>,
 *   saveRawEntity: (saveOptions?: { fromAutoSave?: boolean }, paneId?: ViewportPaneId) => Promise<boolean>,
 *   saveStructuredEntity: (filePayload: NomFile, successMessage: string, undoFile?: NomFile | null, paneId?: ViewportPaneId) => Promise<boolean>,
 *   scheduleAutoSave: (paneId?: ViewportPaneId) => void,
 *   scheduleRawValidation: (paneId?: ViewportPaneId) => void,
 *   setNotice: (message: string, tone?: string, undoFile?: NomFile | null, paneId?: ViewportPaneId) => void,
 *   syncRawEditorVisuals: (options?: { scrollToError?: boolean }, paneId?: ViewportPaneId) => void,
 *   syncSiblingPaneAfterEntitySave: (sourcePane: AppBasePaneRuntime, savedDetail: EntityDetail) => void,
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
 * Activates an existing workspace tab by ID within `paneId` (or whichever pane holds `tabId`) and focuses that pane.
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
 * @param {string} tabId Target tab ID.
 * @param {ViewportPaneId | null} [paneId] Optional constraining pane ID.
 * @returns {boolean}
 */
export function activateTab(workspace, tabId, paneId = null) {
    const location = findTabLocation(workspace, tabId);
    if (location === null) {
        return false;
    }
    if (paneId !== null && location.paneId !== paneId) {
        return false;
    }
    location.pane.activeTabId = tabId;
    workspace.focusedPaneId = location.paneId;
    return true;
}

/**
 * Allocates the next unused `Untitled.nom` (or `Untitled <n>.nom`) path inside `rawFolderPath`.
 * @param {Array<{ relativePath?: string }>} entities Existing indexed vault entities or files.
 * @param {string} [rawFolderPath] Optional target folder path (empty string for vault root).
 * @returns {string}
 */
export function allocateUntitledEntityPath(entities, rawFolderPath = "") {
    const folderPrefix = normalizeRelativePath(rawFolderPath);
    const existingPaths = new Set();
    for (const summary of entities ?? []) {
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
 * Builds a deterministic sorted hierarchical folder/file tree from indexed entities, disk folders, and non-`.nom` files.
 * @param {Array<EntitySummary>} entities Indexed entity summaries.
 * @param {Array<string>} [folders] Normalized relative folder paths discovered on disk.
 * @param {Array<VaultFileEntry>} [vaultFiles] Optional vault file entries including non-`.nom` files.
 * @returns {VaultTreeRoot}
 */
export function buildVaultFileTree(entities, folders = [], vaultFiles = []) {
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
    for (const summary of entities ?? []) {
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
        const isInvalidNom = Boolean(fileEntry.isNom) && !fileEntry.entityId;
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
 * Closes every tab in the target pane except `keepTabId` without touching the sibling split pane.
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
 * @param {string} keepTabId Tab ID to retain.
 * @param {ViewportPaneId | null} [paneId] Optional target pane ID.
 * @returns {boolean}
 */
export function closeOtherTabs(workspace, keepTabId, paneId = null) {
    const location = findTabLocation(workspace, keepTabId);
    if (location === null) {
        return false;
    }
    if (paneId !== null && location.paneId !== paneId) {
        return false;
    }
    location.pane.tabs = [location.tab];
    location.pane.activeTabId = location.tab.id;
    return true;
}

/**
 * Closes an entire split pane (`"left"` or `"right"`), promoting `"right"` into `"left"` when `"left"` closes.
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
 * @param {ViewportPaneId} paneId Pane slot to close.
 * @returns {{ closed: boolean, promotedRightToLeft: boolean }}
 */
export function closeSplitPane(workspace, paneId) {
    if (!workspace.split || (paneId !== "left" && paneId !== "right")) {
        return { closed: false, promotedRightToLeft: false };
    }
    if (paneId === "left") {
        workspace.panes.left.tabs = workspace.panes.right.tabs;
        workspace.panes.left.activeTabId = workspace.panes.right.activeTabId;
        workspace.panes.right.tabs = [];
        workspace.panes.right.activeTabId = "";
        workspace.split = false;
        workspace.focusedPaneId = "left";
        ensurePrimaryPaneNonEmpty(workspace);
        return { closed: true, promotedRightToLeft: true };
    }
    workspace.panes.right.tabs = [];
    workspace.panes.right.activeTabId = "";
    workspace.split = false;
    workspace.focusedPaneId = "left";
    ensurePrimaryPaneNonEmpty(workspace);
    return { closed: true, promotedRightToLeft: false };
}

/**
 * Closes a tab by ID, collapsing the split when a split pane empties or preserving one empty tab when unsplit.
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
 * @param {string} tabId Target tab ID.
 * @param {ViewportPaneId | null} [paneId] Optional constraining pane ID.
 * @returns {{ closedActive: boolean, collapsedSplit: boolean, nextActiveTab: WorkspaceTab | null, paneId: ViewportPaneId | null, promotedRightToLeft: boolean }}
 */
export function closeTab(workspace, tabId, paneId = null) {
    const location = findTabLocation(workspace, tabId);
    if (location === null || (paneId !== null && location.paneId !== paneId)) {
        return {
            closedActive: false,
            collapsedSplit: false,
            nextActiveTab: getActiveTab(workspace),
            paneId: null,
            promotedRightToLeft: false,
        };
    }

    const { index: tabIndex, pane, paneId: owningPaneId } = location;
    const closedActive = pane.activeTabId === tabId;
    pane.tabs.splice(tabIndex, 1);

    if (pane.tabs.length === 0) {
        if (workspace.split) {
            const collapse = closeSplitPane(workspace, owningPaneId);
            return {
                closedActive: true,
                collapsedSplit: true,
                nextActiveTab: getActiveTab(workspace, "left"),
                paneId: owningPaneId,
                promotedRightToLeft: collapse.promotedRightToLeft,
            };
        }
        const replacement = createEmptyTab(workspace);
        pane.tabs.push(replacement);
        pane.activeTabId = replacement.id;
        return {
            closedActive: true,
            collapsedSplit: false,
            nextActiveTab: replacement,
            paneId: "left",
            promotedRightToLeft: false,
        };
    }

    if (closedActive) {
        const nextIndex = Math.max(0, tabIndex - 1);
        pane.activeTabId = pane.tabs[nextIndex].id;
    }

    return {
        closedActive,
        collapsedSplit: false,
        nextActiveTab: getActiveTab(workspace, owningPaneId),
        paneId: owningPaneId,
        promotedRightToLeft: false,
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
        pushReversedFolders(stack, folder.folders ?? []);
    }
    return paths;
}

/**
 * Returns the total count of open tabs across both `"left"` and `"right"` panes.
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
 * @returns {number}
 */
export function countTotalOpenTabs(workspace) {
    return workspace.panes.left.tabs.length + workspace.panes.right.tabs.length;
}

/**
 * Initializes an unsplit workspace containing one fresh empty `New tab` in the left pane.
 * @returns {WorkspaceTabState}
 */
export function createTabWorkspace() {
    /** @type {WorkspaceTabState} */
    const workspace = {
        focusedPaneId: "left",
        nextTabNumber: 1,
        panes: {
            left: { activeTabId: "", tabs: [] },
            right: { activeTabId: "", tabs: [] },
        },
        split: false,
    };
    const initialTab = createEmptyTab(workspace);
    workspace.panes.left.tabs.push(initialTab);
    workspace.panes.left.activeTabId = initialTab.id;
    return workspace;
}

/**
 * Locates `tabId` across visible workspace panes, returning its pane ID, pane record, index, and tab object.
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
 * @param {string} tabId Target tab ID.
 * @returns {{ index: number, pane: WorkspaceTabPane, paneId: ViewportPaneId, tab: WorkspaceTab } | null}
 */
export function findTabLocation(workspace, tabId) {
    const paneIds = workspace.split ? /** @type {const} */ (["left", "right"]) : /** @type {const} */ (["left"]);
    for (const paneId of paneIds) {
        const pane = workspace.panes[paneId];
        const index = pane.tabs.findIndex((tab) => tab.id === tabId);
        if (index !== -1) {
            return { index, pane, paneId, tab: pane.tabs[index] };
        }
    }
    return null;
}

/**
 * Returns the active tab in `paneId` (defaulting to `workspace.focusedPaneId`), or `null` when unavailable.
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
 * @param {ViewportPaneId | null} [paneId] Optional target pane ID.
 * @returns {WorkspaceTab | null}
 */
export function getActiveTab(workspace, paneId = null) {
    const resolvedPaneId = resolveReadablePaneId(workspace, paneId);
    const pane = workspace.panes[resolvedPaneId];
    return pane.tabs.find((tab) => tab.id === pane.activeTabId) ?? null;
}

/**
 * Returns the ordered tab array belonging to `paneId`.
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
 * @param {ViewportPaneId} paneId Target pane ID.
 * @returns {Array<WorkspaceTab>}
 */
export function getPaneTabs(workspace, paneId) {
    if (paneId !== "left" && paneId !== "right") {
        return [];
    }
    return workspace.panes[paneId].tabs;
}

/**
 * Moves or reorders `tabId` into `targetPaneId` at `targetIndex`, opening or collapsing a vertical split as needed.
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
 * @param {string} tabId Tab ID being moved.
 * @param {ViewportPaneId} targetPaneId Destination pane ID (`"left"` or `"right"`).
 * @param {number} targetIndex Target insertion index before removal adjustment.
 * @returns {{ collapsed: boolean, moved: boolean, openedSplit: boolean, promotedRightToLeft: boolean, sourceActiveChanged: boolean, sourcePaneId: ViewportPaneId | null, targetPaneId: ViewportPaneId }}
 */
export function moveTabBetweenPanes(workspace, tabId, targetPaneId, targetIndex) {
    const location = findTabLocation(workspace, tabId);
    if (location === null || (targetPaneId !== "left" && targetPaneId !== "right")) {
        return {
            collapsed: false,
            moved: false,
            openedSplit: false,
            promotedRightToLeft: false,
            sourceActiveChanged: false,
            sourcePaneId: null,
            targetPaneId: targetPaneId === "right" ? "right" : "left",
        };
    }

    const { index: sourceIndex, pane: sourcePane, paneId: sourcePaneId, tab: movingTab } = location;
    const rawTargetIndex = Number.isInteger(targetIndex) ? targetIndex : 0;

    if (sourcePaneId === targetPaneId) {
        const clampedTarget = Math.max(0, Math.min(sourcePane.tabs.length, rawTargetIndex));
        const adjustedIndex = sourceIndex < clampedTarget ? clampedTarget - 1 : clampedTarget;
        if (adjustedIndex === sourceIndex) {
            return {
                collapsed: false,
                moved: false,
                openedSplit: false,
                promotedRightToLeft: false,
                sourceActiveChanged: false,
                sourcePaneId,
                targetPaneId,
            };
        }
        sourcePane.tabs.splice(sourceIndex, 1);
        sourcePane.tabs.splice(adjustedIndex, 0, movingTab);
        return {
            collapsed: false,
            moved: true,
            openedSplit: false,
            promotedRightToLeft: false,
            sourceActiveChanged: false,
            sourcePaneId,
            targetPaneId,
        };
    }

    if (!workspace.split && targetPaneId === "right") {
        if (sourcePane.tabs.length <= 1) {
            return {
                collapsed: false,
                moved: false,
                openedSplit: false,
                promotedRightToLeft: false,
                sourceActiveChanged: false,
                sourcePaneId,
                targetPaneId,
            };
        }
        const sourceWasActive = sourcePane.activeTabId === tabId;
        sourcePane.tabs.splice(sourceIndex, 1);
        if (sourceWasActive) {
            sourcePane.activeTabId = sourcePane.tabs[Math.max(0, sourceIndex - 1)].id;
        }
        workspace.split = true;
        workspace.panes.right.tabs = [movingTab];
        workspace.panes.right.activeTabId = movingTab.id;
        workspace.focusedPaneId = "right";
        return {
            collapsed: false,
            moved: true,
            openedSplit: true,
            promotedRightToLeft: false,
            sourceActiveChanged: sourceWasActive,
            sourcePaneId,
            targetPaneId: "right",
        };
    }

    const targetPane = workspace.panes[targetPaneId];
    const sourceWasActive = sourcePane.activeTabId === tabId;
    sourcePane.tabs.splice(sourceIndex, 1);
    const clampedInsert = Math.max(0, Math.min(targetPane.tabs.length, rawTargetIndex));
    targetPane.tabs.splice(clampedInsert, 0, movingTab);
    targetPane.activeTabId = movingTab.id;

    if (sourcePane.tabs.length === 0) {
        if (sourcePaneId === "left") {
            workspace.panes.left.tabs = targetPane.tabs;
            workspace.panes.left.activeTabId = movingTab.id;
            workspace.panes.right.tabs = [];
            workspace.panes.right.activeTabId = "";
            workspace.split = false;
            workspace.focusedPaneId = "left";
            return {
                collapsed: true,
                moved: true,
                openedSplit: false,
                promotedRightToLeft: true,
                sourceActiveChanged: true,
                sourcePaneId,
                targetPaneId: "left",
            };
        }
        workspace.panes.right.tabs = [];
        workspace.panes.right.activeTabId = "";
        workspace.split = false;
        workspace.focusedPaneId = "left";
        return {
            collapsed: true,
            moved: true,
            openedSplit: false,
            promotedRightToLeft: false,
            sourceActiveChanged: true,
            sourcePaneId,
            targetPaneId: "left",
        };
    }

    if (sourceWasActive) {
        sourcePane.activeTabId = sourcePane.tabs[Math.max(0, sourceIndex - 1)].id;
    }
    workspace.focusedPaneId = targetPaneId;
    return {
        collapsed: false,
        moved: true,
        openedSplit: false,
        promotedRightToLeft: false,
        sourceActiveChanged: sourceWasActive,
        sourcePaneId,
        targetPaneId,
    };
}

/**
 * Steps backward (`-1`) or forward (`1`) through the active tab's navigation history in `paneId`.
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
 * @param {number} delta History offset (`-1` or `1`).
 * @param {ViewportPaneId | null} [paneId] Optional target pane ID.
 * @returns {string | null}
 */
export function navigateTabHistory(workspace, delta, paneId = null) {
    const activeTab = getActiveTab(workspace, paneId);
    if (activeTab === null || !Number.isInteger(delta) || delta === 0) {
        return null;
    }
    const nextIndex = activeTab.historyIndex + delta;
    if (nextIndex < 0 || nextIndex >= activeTab.history.length) {
        return null;
    }
    activeTab.historyIndex = nextIndex;
    activeTab.entityId = activeTab.history[nextIndex];
    activeTab.vaultFilePath = null;
    activeTab.highlightedBlockId = null;
    activeTab.scrollTop = 0;
    return activeTab.entityId;
}

/**
 * Opens an entity in the target pane's active tab or in a newly appended tab, opening a split when targeting `"right"`.
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
 * @param {string} entityId Stable entity identifier.
 * @param {{ blockId?: string | null, inNewTab?: boolean, paneId?: ViewportPaneId | null }} [options] Open behavior options.
 * @returns {{ opened: boolean, paneId: ViewportPaneId, splitChanged: boolean, tab: WorkspaceTab | null }}
 */
export function openEntityInWorkspace(workspace, entityId, options = {}) {
    const blockId = options.blockId ?? null;
    const inNewTab = Boolean(options.inNewTab);
    const targetPaneId = resolveWritablePaneId(workspace, options.paneId ?? null);

    if (targetPaneId === "right" && !workspace.split) {
        if (countTotalOpenTabs(workspace) >= MAX_OPEN_TABS) {
            return { opened: false, paneId: "right", splitChanged: false, tab: null };
        }
        const nextTab = createEmptyTab(workspace);
        nextTab.entityId = entityId;
        nextTab.vaultFilePath = null;
        nextTab.highlightedBlockId = blockId;
        nextTab.history = [entityId];
        nextTab.historyIndex = 0;
        workspace.split = true;
        workspace.panes.right.tabs = [nextTab];
        workspace.panes.right.activeTabId = nextTab.id;
        workspace.focusedPaneId = "right";
        return { opened: true, paneId: "right", splitChanged: true, tab: nextTab };
    }

    const targetPane = workspace.panes[targetPaneId];
    if (inNewTab) {
        if (countTotalOpenTabs(workspace) >= MAX_OPEN_TABS) {
            return { opened: false, paneId: targetPaneId, splitChanged: false, tab: null };
        }
        const nextTab = createEmptyTab(workspace);
        nextTab.entityId = entityId;
        nextTab.vaultFilePath = null;
        nextTab.highlightedBlockId = blockId;
        nextTab.history = [entityId];
        nextTab.historyIndex = 0;
        targetPane.tabs.push(nextTab);
        targetPane.activeTabId = nextTab.id;
        workspace.focusedPaneId = targetPaneId;
        return { opened: true, paneId: targetPaneId, splitChanged: false, tab: nextTab };
    }

    const activeTab = getActiveTab(workspace, targetPaneId) ?? openNewEmptyTab(workspace, targetPaneId);
    if (activeTab === null) {
        return { opened: false, paneId: targetPaneId, splitChanged: false, tab: null };
    }
    workspace.focusedPaneId = targetPaneId;

    if (activeTab.entityId === entityId && activeTab.vaultFilePath === null) {
        activeTab.highlightedBlockId = blockId;
        return { opened: true, paneId: targetPaneId, splitChanged: false, tab: activeTab };
    }

    const truncatedHistory =
        activeTab.historyIndex >= 0
            ? activeTab.history.slice(0, activeTab.historyIndex + 1)
            : [];
    truncatedHistory.push(entityId);

    activeTab.entityId = entityId;
    activeTab.vaultFilePath = null;
    activeTab.highlightedBlockId = blockId;
    activeTab.history = truncatedHistory;
    activeTab.historyIndex = truncatedHistory.length - 1;
    activeTab.scrollTop = 0;
    return { opened: true, paneId: targetPaneId, splitChanged: false, tab: activeTab };
}

/**
 * Opens a non-`.nom` vault file in the target pane's active tab or a new tab, opening a split when targeting `"right"`.
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
 * @param {string} relativePath Normalized relative vault file path.
 * @param {{ inNewTab?: boolean, paneId?: ViewportPaneId | null }} [options] Open behavior options.
 * @returns {{ opened: boolean, paneId: ViewportPaneId, splitChanged: boolean, tab: WorkspaceTab | null }}
 */
export function openVaultFileInWorkspace(workspace, relativePath, options = {}) {
    const normalizedPath = normalizeRelativePath(relativePath);
    const targetPaneId = resolveWritablePaneId(workspace, options.paneId ?? null);
    if (normalizedPath.length === 0) {
        return { opened: false, paneId: targetPaneId, splitChanged: false, tab: null };
    }

    if (targetPaneId === "right" && !workspace.split) {
        if (countTotalOpenTabs(workspace) >= MAX_OPEN_TABS) {
            return { opened: false, paneId: "right", splitChanged: false, tab: null };
        }
        const nextTab = createEmptyTab(workspace);
        nextTab.vaultFilePath = normalizedPath;
        workspace.split = true;
        workspace.panes.right.tabs = [nextTab];
        workspace.panes.right.activeTabId = nextTab.id;
        workspace.focusedPaneId = "right";
        return { opened: true, paneId: "right", splitChanged: true, tab: nextTab };
    }

    const targetPane = workspace.panes[targetPaneId];
    if (Boolean(options.inNewTab)) {
        if (countTotalOpenTabs(workspace) >= MAX_OPEN_TABS) {
            return { opened: false, paneId: targetPaneId, splitChanged: false, tab: null };
        }
        const nextTab = createEmptyTab(workspace);
        nextTab.vaultFilePath = normalizedPath;
        targetPane.tabs.push(nextTab);
        targetPane.activeTabId = nextTab.id;
        workspace.focusedPaneId = targetPaneId;
        return { opened: true, paneId: targetPaneId, splitChanged: false, tab: nextTab };
    }

    const activeTab = getActiveTab(workspace, targetPaneId) ?? openNewEmptyTab(workspace, targetPaneId);
    if (activeTab === null) {
        return { opened: false, paneId: targetPaneId, splitChanged: false, tab: null };
    }
    workspace.focusedPaneId = targetPaneId;
    if (activeTab.vaultFilePath !== normalizedPath || activeTab.entityId !== null) {
        activeTab.scrollTop = 0;
    }
    activeTab.entityId = null;
    activeTab.highlightedBlockId = null;
    activeTab.vaultFilePath = normalizedPath;
    return { opened: true, paneId: targetPaneId, splitChanged: false, tab: activeTab };
}

/**
 * Appends and activates a new empty `New tab` in `paneId` (defaulting to focused pane) when below [`MAX_OPEN_TABS`].
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
 * @param {ViewportPaneId | null} [paneId] Optional target pane ID.
 * @returns {WorkspaceTab | null}
 */
export function openNewEmptyTab(workspace, paneId = null) {
    if (countTotalOpenTabs(workspace) >= MAX_OPEN_TABS) {
        return null;
    }
    const targetPaneId = resolveWritablePaneId(workspace, paneId);
    if (targetPaneId === "right" && !workspace.split) {
        workspace.split = true;
    }
    const targetPane = workspace.panes[targetPaneId];
    const nextTab = createEmptyTab(workspace);
    targetPane.tabs.push(nextTab);
    targetPane.activeTabId = nextTab.id;
    workspace.focusedPaneId = targetPaneId;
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
 * Purges a deleted entity ID from all open tabs and history stacks across both panes cleanly.
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
 * @param {string} entityId Deleted entity ID.
 * @returns {{ activeEntityChanged: boolean, activeTab: WorkspaceTab | null, collapsedSplit: boolean, promotedRightToLeft: boolean, touchedPanes: Array<ViewportPaneId> }}
 */
export function removeEntityFromWorkspace(workspace, entityId) {
    const previousActiveEntityId = getActiveTab(workspace)?.entityId ?? null;
    /** @type {Array<string>} */
    const tabsToClose = [];
    /** @type {Set<ViewportPaneId>} */
    const touchedSet = new Set();

    collectDeletedTabsInPane(workspace.panes.right, "right", entityId, tabsToClose, touchedSet);
    collectDeletedTabsInPane(workspace.panes.left, "left", entityId, tabsToClose, touchedSet);

    let collapsedSplit = false;
    let promotedRightToLeft = false;
    for (const tabId of tabsToClose) {
        const closed = closeTab(workspace, tabId);
        if (closed.collapsedSplit) {
            collapsedSplit = true;
            promotedRightToLeft = promotedRightToLeft || closed.promotedRightToLeft;
        }
    }

    const activeTab = getActiveTab(workspace);
    return {
        activeEntityChanged: (activeTab?.entityId ?? null) !== previousActiveEntityId,
        activeTab,
        collapsedSplit,
        promotedRightToLeft,
        touchedPanes: Array.from(touchedSet),
    };
}

/**
 * Updates the active tab's persisted editing mode (`false` for Display, `true` for Edit) in `paneId`.
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
 * @param {boolean} editMode Target editing flag.
 * @param {ViewportPaneId | null} [paneId] Optional target pane ID.
 */
export function setActiveTabEditMode(workspace, editMode, paneId = null) {
    if (typeof editMode !== "boolean") {
        return;
    }
    const activeTab = getActiveTab(workspace, paneId);
    if (activeTab !== null) {
        activeTab.editMode = editMode;
    }
}

/**
 * Updates the active tab's persisted raw source mode (`false` for rendered view, `true` for Raw `.nom`) in `paneId`.
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
 * @param {boolean} rawMode Target raw source flag.
 * @param {ViewportPaneId | null} [paneId] Optional target pane ID.
 */
export function setActiveTabRawMode(workspace, rawMode, paneId = null) {
    if (typeof rawMode !== "boolean") {
        return;
    }
    const activeTab = getActiveTab(workspace, paneId);
    if (activeTab !== null) {
        activeTab.rawMode = rawMode;
    }
}

/**
 * Sets the focused pane ID when valid (`"right"` requires an active split).
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
 * @param {ViewportPaneId} paneId Target pane ID.
 * @returns {boolean}
 */
export function setFocusedPane(workspace, paneId) {
    if (paneId !== "left" && paneId !== "right") {
        return false;
    }
    if (paneId === "right" && !workspace.split) {
        return false;
    }
    workspace.focusedPaneId = paneId;
    return true;
}

/**
 * Splits the workspace by duplicating `sourceTabId` (or the active tab of `sourcePaneId`) into the opposite pane.
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
 * @param {ViewportPaneId | null} [sourcePaneId] Pane owning the tab to duplicate.
 * @param {string | null} [sourceTabId] Optional explicit tab ID to duplicate.
 * @returns {{ opened: boolean, paneId: ViewportPaneId, splitChanged: boolean, tab: WorkspaceTab | null }}
 */
export function splitPaneWithTab(workspace, sourcePaneId = null, sourceTabId = null) {
    const resolvedSourcePaneId = resolveReadablePaneId(workspace, sourcePaneId);
    const targetPaneId = !workspace.split
        ? "right"
        : resolvedSourcePaneId === "left"
          ? "right"
          : "left";
    if (countTotalOpenTabs(workspace) >= MAX_OPEN_TABS) {
        return { opened: false, paneId: targetPaneId, splitChanged: false, tab: null };
    }
    const sourcePane = workspace.panes[resolvedSourcePaneId];
    const sourceTab =
        (sourceTabId ? sourcePane.tabs.find((tab) => tab.id === sourceTabId) : null) ??
        getActiveTab(workspace, resolvedSourcePaneId);
    const clonedTab = createEmptyTab(workspace);
    if (sourceTab !== null) {
        clonedTab.entityId = sourceTab.entityId;
        clonedTab.vaultFilePath = sourceTab.vaultFilePath;
        clonedTab.highlightedBlockId = sourceTab.highlightedBlockId;
        clonedTab.history = sourceTab.entityId ? [sourceTab.entityId] : [];
        clonedTab.historyIndex = sourceTab.entityId ? 0 : -1;
    }
    const splitChanged = !workspace.split;
    workspace.split = true;
    workspace.panes[targetPaneId].tabs.push(clonedTab);
    workspace.panes[targetPaneId].activeTabId = clonedTab.id;
    workspace.focusedPaneId = targetPaneId;
    return {
        opened: true,
        paneId: targetPaneId,
        splitChanged,
        tab: clonedTab,
    };
}

/**
 * Updates `vaultFilePath` across all open tabs in both panes nested under `oldFolderPath`.
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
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
    const leftUpdated = rewriteFolderPrefixInPane(workspace.panes.left, normalizedOld, normalizedNew);
    const rightUpdated = rewriteFolderPrefixInPane(workspace.panes.right, normalizedOld, normalizedNew);
    return leftUpdated || rightUpdated;
}

/**
 * Updates `vaultFilePath` across all open tabs in both panes matching `oldRelativePath`.
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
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
    const leftUpdated = rewriteVaultFilePathInPane(workspace.panes.left, normalizedOld, normalizedNew);
    const rightUpdated = rewriteVaultFilePathInPane(workspace.panes.right, normalizedOld, normalizedNew);
    return leftUpdated || rightUpdated;
}

/**
 * Collects tab IDs matching `deletedEntityId` and scrubs history across one pane's tabs.
 * @param {WorkspaceTabPane} pane Pane tab container.
 * @param {ViewportPaneId} paneId Pane identifier.
 * @param {string} deletedEntityId Deleted entity identifier.
 * @param {Array<string>} tabsToClose Mutable list of tab IDs to close.
 * @param {Set<ViewportPaneId>} touchedSet Mutable set of affected pane IDs.
 */
function collectDeletedTabsInPane(pane, paneId, deletedEntityId, tabsToClose, touchedSet) {
    for (const tab of pane.tabs) {
        scrubHistoryForDeletedEntity(tab, deletedEntityId);
        if (tab.entityId === deletedEntityId) {
            tabsToClose.push(tab.id);
            touchedSet.add(paneId);
        }
    }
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
        editMode: false,
        entityId: null,
        highlightedBlockId: null,
        history: [],
        historyIndex: -1,
        id: tabId,
        rawMode: false,
        scrollTop: 0,
        vaultFilePath: null,
    };
}

/**
 * Ensures the primary left pane always contains at least one tab and a valid `activeTabId`.
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
 */
function ensurePrimaryPaneNonEmpty(workspace) {
    const leftPane = workspace.panes.left;
    if (leftPane.tabs.length === 0) {
        const replacement = createEmptyTab(workspace);
        leftPane.tabs.push(replacement);
        leftPane.activeTabId = replacement.id;
        return;
    }
    if (!leftPane.tabs.some((tab) => tab.id === leftPane.activeTabId)) {
        leftPane.activeTabId = leftPane.tabs[0].id;
    }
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
 * Resolves a readable pane ID constrained to active panes (`"right"` falls back to `"left"` when unsplit).
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
 * @param {ViewportPaneId | null} paneId Candidate pane ID.
 * @returns {ViewportPaneId}
 */
function resolveReadablePaneId(workspace, paneId) {
    const candidate = paneId === "left" || paneId === "right" ? paneId : workspace.focusedPaneId;
    if (candidate === "right" && !workspace.split) {
        return "left";
    }
    return candidate === "right" ? "right" : "left";
}

/**
 * Resolves a destination pane ID where explicit `"right"` is allowed even before split opens.
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
 * @param {ViewportPaneId | null} paneId Candidate pane ID.
 * @returns {ViewportPaneId}
 */
function resolveWritablePaneId(workspace, paneId) {
    if (paneId === "left" || paneId === "right") {
        return paneId;
    }
    return workspace.split && workspace.focusedPaneId === "right" ? "right" : "left";
}

/**
 * Pushes child folders onto a DFS traversal stack in reverse order.
 * @param {Array<VaultTreeFolder>} stack Mutable DFS folder stack.
 * @param {Array<VaultTreeFolder>} childFolders Child folder array.
 */
function pushReversedFolders(stack, childFolders) {
    for (let index = childFolders.length - 1; index >= 0; index -= 1) {
        stack.push(childFolders[index]);
    }
}

/**
 * Rewrites `vaultFilePath` across all tabs in one pane nested under `normalizedOld`.
 * @param {WorkspaceTabPane} pane Target pane.
 * @param {string} normalizedOld Previous normalized folder prefix.
 * @param {string} normalizedNew Updated normalized folder prefix.
 * @returns {boolean}
 */
function rewriteFolderPrefixInPane(pane, normalizedOld, normalizedNew) {
    let updated = false;
    for (const tab of pane.tabs) {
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
 * Rewrites `vaultFilePath` across all tabs in one pane matching `normalizedOld`.
 * @param {WorkspaceTabPane} pane Target pane.
 * @param {string} normalizedOld Previous normalized relative path.
 * @param {string} normalizedNew Updated normalized relative path.
 * @returns {boolean}
 */
function rewriteVaultFilePathInPane(pane, normalizedOld, normalizedNew) {
    let updated = false;
    for (const tab of pane.tabs) {
        if (tab.vaultFilePath === normalizedOld) {
            tab.vaultFilePath = normalizedNew;
            updated = true;
        }
    }
    return updated;
}

/**
 * Removes all occurrences of `deletedEntityId` from one tab's navigation history while keeping `historyIndex` valid.
 * @param {WorkspaceTab} tab Target tab object.
 * @param {string} deletedEntityId Deleted entity identifier.
 */
function scrubHistoryForDeletedEntity(tab, deletedEntityId) {
    const nextHistory = [];
    let nextIndex = -1;

    for (let i = 0; i < tab.history.length; i += 1) {
        const entry = tab.history[i];
        if (entry === deletedEntityId) {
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
 * Appends child folders onto the sort traversal queue.
 * @param {Array<VaultTreeRoot | VaultTreeFolder>} pending Pending traversal queue.
 * @param {Array<VaultTreeFolder>} folders Child folders to enqueue.
 */
function enqueueSortFolders(pending, folders) {
    for (const childFolder of folders) {
        pending.push(childFolder);
    }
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
        enqueueSortFolders(pending, node.folders);
    }
}
