// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Shared JSDoc type contracts for `app-base` workspace tabs, file tree nodes, per-pane runtimes,
 * and cross-controller interfaces.
 */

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
 *   deleted?: boolean,
 *   entityId?: string | null,
 *   message?: string,
 *   relativePath?: string,
 *   revisionConflict?: boolean,
 * }} AppBaseExternalConflict
 */

/**
 * @typedef {{
 *   preservedExternalChangeMessage: string | null,
 *   preservedRawText: string | null,
 *   preservedRawTextDirty: boolean,
 *   preservedRawTextFileContent: string | null,
 * }} AppBaseTransferredPaneState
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
 *   document: import("./document_store.js").DocumentInstance | null,
 *   documentKey: string | null,
 *   documentUnsubscribe: (() => void) | null,
 *   draftFile: NomFile | null,
 *   draftTitle: string | null,
 *   editMode: boolean,
 *   externalChangeConflict: AppBaseExternalConflict | null,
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
 *   loadSequence: number,
 *   paneId: ViewportPaneId,
 *   rawLineNumbersCache: { activeLine: number, errorEndLine: number, errorStartLine: number, lineCount: number },
 *   rawMode: boolean,
 *   rawTextEditor: { getContent: () => string, isDirty: () => boolean, markSaved: (savedContent: string, savedSizeBytes?: number) => void, textarea: HTMLTextAreaElement } | null,
 *   rawValidationSeq: number,
 *   rawValidationTimerId: ReturnType<typeof setTimeout> | null,
 *   viewId: string,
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
 *   catalogResyncInFlight: Promise<void> | null,
 *   catalogResyncQueued: boolean,
 *   collapsedFolders: Set<string>,
 *   editorConfig: import("./raw_editor_editing.js").EditorConfig,
 *   entityLookup: Map<string, EntitySummary>,
 *   entityPathLookup: Map<string, EntitySummary>,
 *   entityRevisions: Map<string, string>,
 *   fileTree: VaultTreeRoot,
 *   filterDirective: string,
 *   inFlightSavePromise: Promise<unknown> | null,
 *   isCommittingRename: boolean,
 *   lastIndexHealthStatus: IndexHealthStatus | null,
 *   lastObservedEventSeq: number,
 *   outgoingFilter: string,
 *   outlineFilter: string,
 *   pendingActiveEntityRefresh: boolean,
 *   pendingActiveFileRefresh: boolean,
 *   pendingActiveLinksRefresh: boolean,
 *   pendingFullCatalogResync: boolean,
 *   quickSwitcherCandidates: Array<EntitySummary>,
 *   quickSwitcherIndex: number,
 *   quickSwitcherOpen: boolean,
 *   reactiveRefreshTimerId: ReturnType<typeof setTimeout> | null,
 *   renamingFilePath: string | null,
 *   renamingFolderPath: string | null,
 *   saveQueueTail: Promise<void>,
 *   searchHasMore: boolean,
 *   searchLoading: boolean,
 *   searchNextCursor: string | null,
 *   searchNextOffset: number | null,
 *   searchQuery: string,
 *   searchRequestSeq: number,
 *   searchResults: Array<EntitySummary>,
 *   searchTimerId: ReturnType<typeof setTimeout> | null,
 *   searchTotalCount: number,
 *   splitRatio: number,
 *   stats: IndexStats | null,
 *   syncConflicts: Array<SyncConflictReport>,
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
 *   documentStore?: import("./document_store.js").DocumentStore,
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
 *   ui: StratomiconUiApi | null,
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
 *   collapseSplitInShell: (promotedRightToLeft: boolean) => void,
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
 *   showExternalChangeBanner: (paneId: ViewportPaneId, message: string, conflictInfo: AppBaseExternalConflict) => void,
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
 *   isPaneNomDirty: (paneId?: ViewportPaneId) => boolean,
 *   isRawDirty: (paneId?: ViewportPaneId) => boolean,
 *   isStructuredDirty: (paneId?: ViewportPaneId) => boolean,
 *   isTagsDirty: (paneId?: ViewportPaneId) => boolean,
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
 *   closeActiveDialog: () => void,
 *   dispose: () => void,
 *   openConflictOverview: () => Promise<void>,
 *   openOccConflictDialog: (paneId?: ViewportPaneId, options?: { fromOverview?: boolean }) => Promise<void>,
 *   openSyncConflictDialog: (conflictId: string, options?: { fromOverview?: boolean }) => Promise<void>,
 *   refreshSyncConflicts: () => Promise<Array<SyncConflictReport>>,
 *   syncIndicators: () => void,
 * }} AppBaseConflictController
 */

/**
 * @typedef {{
 *   conflict: AppBaseConflictController | null,
 *   explorer: AppBaseExplorerController | null,
 *   inline: AppBaseInlineController | null,
 *   navigation: AppBaseNavigationController | null,
 *   reactive: AppBaseReactiveController | null,
 *   renderer: AppBaseRendererController | null,
 *   save: AppBaseSaveController | null,
 * }} AppBaseControllers
 */

export {};
