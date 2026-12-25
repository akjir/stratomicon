// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Shared JSDoc type contracts for `app-base` multi-window tabs, file tree nodes, per-window
 * runtimes, and cross-controller interfaces.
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
 *   focusedPaneId: string | null,
 *   nextTabNumber: number,
 *   panes: Record<string, WorkspaceTabPane>,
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
 *   editMode?: boolean,
 *   entityId?: string | null,
 *   highlightedBlockId?: string | null,
 *   rawMode?: boolean,
 *   vaultFilePath?: string | null,
 * }} AppBaseWindowSeed
 */

/**
 * @typedef {{
 *   beginDrag: (event: PointerEvent, dragOptions: { displayName: string, itemElement: HTMLElement, onDropToFolder: (sourceRelativePath: string, targetFolderPath: string) => void, relativePath: string }) => void,
 *   cancel: () => void,
 *   dispose: () => void,
 *   isDragging: () => boolean,
 *   shouldSuppressClick: () => boolean,
 * }} AppBaseFileDragController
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
 *   backlinksFilter: string,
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
 *   drawerContainers: {
 *     backlinks: HTMLElement | null,
 *     files: HTMLElement | null,
 *     outgoing: HTMLElement | null,
 *     outline: HTMLElement | null,
 *     search: HTMLElement | null,
 *   },
 *   drawers: {
 *     backlinks: { countNode: HTMLElement, filterInput: HTMLInputElement, listNode: HTMLElement } | null,
 *     files: Record<string, any> | null,
 *     outgoing: { countNode: HTMLElement, filterInput: HTMLInputElement, listNode: HTMLElement } | null,
 *     outline: { countNode: HTMLElement, filterInput: HTMLInputElement, listNode: HTMLElement } | null,
 *     search: { filterRow: HTMLDivElement, searchInput: HTMLInputElement, searchResultsList: HTMLElement } | null,
 *   },
 *   editMode: boolean,
 *   externalChangeConflict: AppBaseExternalConflict | null,
 *   fileDragController: AppBaseFileDragController | null,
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
 *   isPrimaryDom: boolean,
 *   lastSavedRawSource: string,
 *   lastShellDirty: boolean | null,
 *   lastShellTitle: string | null,
 *   lastTabStripSignature: string | null,
 *   loadSequence: number,
 *   outgoingFilter: string,
 *   outlineFilter: string,
 *   paneId: string,
 *   pluginHostRenderSeq: number,
 *   rawLineNumbersCache: {
 *     activeLine: number,
 *     errorEndLine: number,
 *     errorStartLine: number,
 *     lastCursorOffset?: number,
 *     lastDiagnostic?: NomDiagnostic | null,
 *     lastSelectionEnd?: number,
 *     lastText?: string | null,
 *     lineCount: number,
 *   },
 *   rawMode: boolean,
 *   rawTextEditor: { getContent: () => string, isDirty: () => boolean, markSaved: (savedContent: string, savedSizeBytes?: number) => void, textarea: HTMLTextAreaElement } | null,
 *   rawValidationSeq: number,
 *   rawValidationTimerId: ReturnType<typeof setTimeout> | null,
 *   renamingFilePath: string | null,
 *   renamingFolderPath: string | null,
 *   viewId: string,
 *   viewport: Record<string, any> | null,
 *   windowShell: WindowShellApi | null,
 * }} AppBasePaneRuntime
 */

/**
 * @typedef {{
 *   addBlock: (blockDirective: string, insertAfterIndex: number | null, paneId?: string) => void,
 *   applyInlineFormat: (inputElement: HTMLInputElement | HTMLTextAreaElement, formatKind: "bold" | "code" | "italic" | "link") => boolean,
 *   closeOtherTabs: (paneId: string, keepTabId: string) => void,
 *   closeTab: (paneId: string, tabId: string) => void,
 *   closeWindow: (paneId: string) => void,
 *   copyInterlink: (token: string) => void,
 *   copyText: (text: string, label?: string) => void,
 *   createEmptyFile: (folderPath: string, paneId?: string) => void,
 *   deleteEntity: (entityId: string) => void,
 *   duplicateBlock: (blockIndex: number, paneId?: string) => void,
 *   formatRawSource: (paneId?: string) => void,
 *   jumpToRawError: (paneId?: string) => void,
 *   moveBlock: (blockIndex: number, delta: number, paneId?: string) => void,
 *   navigateLink: (targetId: string, blockId: string | null, paneId?: string) => void,
 *   newTab: (paneId?: string) => void,
 *   openCreateDrawer: (preset: string, folderPath?: string, paneId?: string) => void,
 *   openEditorSettings: () => void,
 *   openEntity: (entityId: string, inNewTab: boolean, paneId?: string) => void,
 *   openEntityToSide: (entityId: string, placement?: "bottom" | "right", sourcePaneId?: string) => void,
 *   openFolderDrawer: (folderPath: string, paneId?: string) => void,
 *   openQuickSwitcher: () => void,
 *   openVaultFile: (relativePath: string, inNewTab: boolean, paneId?: string) => void,
 *   openVaultFileToSide: (relativePath: string, placement?: "bottom" | "right", sourcePaneId?: string) => void,
 *   rebuildIndex: () => void,
 *   removeBlock: (blockIndex: number, paneId?: string) => void,
 *   revealInExplorer: (relativePath: string) => void,
 *   revertRawEntity: (paneId?: string) => void,
 *   saveRawEntity: (paneId?: string) => void,
 *   setEditMode: (editMode: boolean, paneId?: string) => void,
 *   setRawMode: (rawMode: boolean, paneId?: string) => void,
 *   splitPane: (sourcePaneId: string, tabId?: string | null, placement?: "bottom" | "right") => void,
 *   startInlineBlock: (blockId: string, paneId?: string) => void,
 *   startInlineFileRename: (relativePath: string, paneId?: string) => void,
 *   startInlineFolderRename: (folderPath: string, paneId?: string) => void,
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
 *   onMutateBlock: (blockIndex: number, updatedBlock: NomBlock) => Promise<boolean>,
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
 *   pendingActiveEntityRefresh: boolean,
 *   pendingActiveFileRefresh: boolean,
 *   pendingActiveLinksRefresh: boolean,
 *   pendingDefaultOpen: boolean,
 *   pendingFullCatalogResync: boolean,
 *   quickSwitcherCandidates: Array<EntitySummary>,
 *   quickSwitcherIndex: number,
 *   quickSwitcherOpen: boolean,
 *   reactiveRefreshTimerId: ReturnType<typeof setTimeout> | null,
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
 *   filesApi: Readonly<PluginFilesApi> | null,
 *   getFocusedPane: () => AppBasePaneRuntime | null,
 *   getMountedPanes: () => Array<AppBasePaneRuntime>,
 *   getPane: (paneId?: string | null) => AppBasePaneRuntime | null,
 *   getVisiblePanes: () => Array<AppBasePaneRuntime>,
 *   globalObject: StratomiconGlobalObject,
 *   importPluginModule: (url: string) => Promise<unknown>,
 *   markSessionStateDirty: () => void,
 *   ownedContainers: Set<HTMLElement>,
 *   pendingWindowSeed: AppBaseWindowSeed | null,
 *   pluginId: string,
 *   pointerState: {
 *     pointerDown: boolean,
 *     pointerDownTarget: EventTarget | null,
 *   },
 *   resolvePaneForNode: (node: EventTarget | Node | null | undefined) => AppBasePaneRuntime | null,
 *   shell: ShellPluginApi,
 *   state: AppBaseState,
 *   stateApi: Readonly<PluginStateApi> | null,
 *   transport: Readonly<ScopedPluginTransport>,
 *   ui: StratomiconUiApi | null,
 *   windows: Map<string, AppBasePaneRuntime>,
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
 *   createEmptyFileInFolder: (folderPath?: string, paneId?: string) => Promise<void>,
 *   createFolderPath: (rawFolderPath: string, paneId?: string) => Promise<void>,
 *   createFromTemplate: (templateDetail: EntityDetail, paneId?: string) => Promise<void>,
 *   handleCreateEntitySubmit: (event: SubmitEvent, paneId?: string) => Promise<void>,
 *   handleMoveEntitySubmit: (event: SubmitEvent, paneId?: string) => Promise<void>,
 *   moveFileToFolder: (sourceRelativePath: string, targetFolderPath: string) => Promise<boolean>,
 *   moveVaultFileToPath: (oldRelativePath: string, newRelativePath: string, options?: { actionVerb?: string }) => Promise<boolean>,
 *   openCreateDrawer: (preset?: string, folderPrefix?: string, paneId?: string) => void,
 *   openFolderDrawer: (folderPrefix?: string, paneId?: string) => void,
 *   openQuickSwitcher: () => void,
 *   rebuildLookupAndSelectors: () => void,
 *   renameVaultFolder: (oldFolderPath: string, newFolderName: string, options?: { keepRenameOnError?: boolean }) => Promise<boolean>,
 *   renderFileTree: (paneId?: string) => void,
 *   revealFileInExplorer: (relativePath: string) => Promise<void>,
 *   scrollToBlock: (blockId: string, paneId?: string) => void,
 *   startInlineFileRename: (relativePath: string, paneId?: string) => void,
 *   startInlineFolderRename: (folderPath: string, paneId?: string) => void,
 *   syncRightPanelViews: (paneId?: string) => void,
 *   syncSearchFilters: (paneId?: string) => void,
 *   toggleCollapseAllFolders: () => void,
 *   toggleFolderCollapsed: (folderPath: string) => void,
 *   updateQuickSwitcherList: () => void,
 * }} AppBaseExplorerController
 */

/**
 * @typedef {{
 *   cancelInlineEdit: (paneId?: string) => void,
 *   clearPendingInlineBlur: (paneId?: string | "all") => void,
 *   commitInlineEdit: (paneId?: string) => Promise<boolean>,
 *   commitInlineTags: (rawTags: string, fromBlur?: boolean, paneId?: string) => Promise<void>,
 *   handleCapturePointerDown: (event: MouseEvent) => void,
 *   handleCapturePointerUp: () => void,
 *   handleDisplayAddBlock: (blockDirective: string, insertAfterIndex?: number | null, paneId?: string) => Promise<void>,
 *   handleInlineFocusOut: (editorRoot: HTMLElement, event: FocusEvent, commitAction: () => void, paneId?: string) => void,
 *   handleInputFile: (updatedFile: NomFile, paneId?: string) => void,
 *   handleMutateBlock: (blockIndex: number, updatedBlock: NomBlock, paneId?: string) => Promise<boolean>,
 *   handleMutateFile: (updatedFile: NomFile, paneId?: string) => Promise<void>,
 *   handleQuickDuplicateBlock: (blockIndex: number, paneId?: string) => Promise<void>,
 *   handleQuickMoveBlock: (blockIndex: number, delta: number, paneId?: string) => Promise<void>,
 *   handleQuickRemoveBlock: (blockIndex: number, paneId?: string) => Promise<void>,
 *   handleQuickRemoveTag: (tagToRemove: string, paneId?: string) => Promise<void>,
 *   startInlineEdit: (nextTarget: AppBaseInlineTarget, paneId?: string) => Promise<void>,
 * }} AppBaseInlineController
 */

/**
 * @typedef {{
 *   deleteEntityById: (targetId: string) => Promise<void>,
 *   handleActivateTab: (paneId: string, tabId: string) => Promise<void>,
 *   handleCloseOtherTabs: (paneId: string, keepTabId: string) => Promise<void>,
 *   handleCloseTab: (paneId: string, tabId: string) => Promise<void>,
 *   handleNavigateHistory: (delta: number, paneId?: string) => Promise<void>,
 *   handleNavigateLink: (targetId: string, blockId: string | null, paneId?: string) => void,
 *   handleNewEmptyTab: (paneId?: string) => Promise<void>,
 *   handleSplitPane: (sourcePaneId?: string, sourceTabId?: string | null, placement?: "bottom" | "right") => Promise<void>,
 *   handleToggleAlwaysOpenExternally: (extension: string, enabled: boolean, checkboxElement: HTMLInputElement, paneId?: string) => Promise<void>,
 *   loadActiveTabFromBackend: (paneId?: string, announceBlock?: boolean, loadOptions?: { fromRestore?: boolean }) => Promise<void>,
 *   loadVaultFileIntoActiveTab: (relativePath: string, paneId?: string, loadOptions?: { fromRestore?: boolean }) => Promise<void>,
 *   openEntityById: (entityId: string, blockId?: string | null, openOptions?: { announceBlock?: boolean, inNewTab?: boolean, paneId?: string }) => Promise<void>,
 *   openEntityToSide: (entityId: string, placement?: "bottom" | "right", sourcePaneId?: string) => void,
 *   openExternalVaultFile: (relativePath: string) => Promise<void>,
 *   openVaultFileByPath: (relativePath: string, openOptions?: { inNewTab?: boolean, paneId?: string }) => Promise<void>,
 *   openVaultFileToSide: (relativePath: string, placement?: "bottom" | "right", sourcePaneId?: string) => void,
 *   pushTabsToShell: (paneId?: string) => void,
 *   refreshHistoryButtons: (paneId?: string) => void,
 *   setEditMode: (nextEditMode: boolean, paneId?: string) => Promise<void>,
 *   setRawMode: (nextRawMode: boolean, paneId?: string) => Promise<void>,
 *   toggleEditMode: (paneId?: string) => Promise<void>,
 *   toggleRawMode: (paneId?: string) => Promise<void>,
 * }} AppBaseNavigationController
 */

/**
 * @typedef {{
 *   applyVaultSnapshot: (snapshot: VaultSnapshot | null | undefined) => Promise<void>,
 *   clearReactiveRefreshTimer: () => void,
 *   hideExternalChangeBanner: (paneId?: string | "all") => void,
 *   openDefaultInitialTab: () => Promise<void>,
 *   registerCoreEventHandlers: (disposers: Array<() => void>) => void,
 *   reloadActiveEntityFromDisk: (reloadOptions?: { force?: boolean, paneId?: string }) => Promise<void>,
 *   reloadActiveVaultFileFromDisk: (reloadOptions?: { force?: boolean, paneId?: string }) => Promise<void>,
 *   restoreSavedWorkspaceState: (saved: { data: unknown, version: number }) => Promise<boolean>,
 *   scheduleReactiveSync?: (syncOptions?: { fullCatalogResync?: boolean, refreshActiveEntity?: boolean, refreshActiveFile?: boolean, refreshActiveLinks?: boolean }) => void,
 *   showExternalChangeBanner: (paneId: string, message: string, conflictInfo: AppBaseExternalConflict) => void,
 * }} AppBaseReactiveController
 */

/**
 * @typedef {{
 *   disposeActiveDisplayView: (paneId?: string | "all") => void,
 *   disposeActivePluginHost: (paneId?: string | "all") => void,
 *   renderActiveVaultFilePane: (paneId?: string) => void,
 *   renderActiveWorkspace: (paneId?: string, optionsObject?: { focusInlineTarget?: boolean, scrollToError?: boolean, syncRawText?: boolean }) => void,
 *   syncEntityChrome: (paneId?: string, syncRawText?: boolean) => void,
 *   updateActiveWorkspaceTheme: (paneId: string | undefined, nextTheme: string) => void,
 * }} AppBaseRendererController
 */

/**
 * @typedef {{
 *   applyEditorConfig: (rawSection: Record<string, unknown> | null | undefined) => void,
 *   clearAutoSaveTimer: (paneId?: string | "all") => void,
 *   clearRawError: (paneId?: string) => void,
 *   clearRawValidationTimer: (paneId?: string | "all") => void,
 *   commitTitleRename: (paneId?: string) => Promise<boolean>,
 *   ensureActiveChangesSaved: (paneId?: string) => Promise<boolean>,
 *   flushPendingAutoSave: (paneId?: string | "all") => Promise<void>,
 *   formatRawBuffer: (paneId?: string) => boolean,
 *   getActiveEntityTitle: (paneId?: string) => string,
 *   isPaneNomDirty: (paneId?: string) => boolean,
 *   isRawDirty: (paneId?: string) => boolean,
 *   isStructuredDirty: (paneId?: string) => boolean,
 *   isTagsDirty: (paneId?: string) => boolean,
 *   isTitleDirty: (paneId?: string) => boolean,
 *   jumpToRawError: (paneId?: string) => boolean,
 *   refreshActiveSchema: () => Promise<void>,
 *   refreshCatalogAndStats: () => Promise<void>,
 *   refreshEditorConfig: () => Promise<void>,
 *   refreshRawMetrics: (paneId?: string) => void,
 *   refreshStatsBar: () => void,
 *   revertRawEntity: (paneId?: string) => boolean,
 *   saveActiveRawTextFile: (saveOptions?: { fromAutoSave?: boolean }, paneId?: string) => Promise<boolean>,
 *   saveRawEntity: (saveOptions?: { fromAutoSave?: boolean }, paneId?: string) => Promise<boolean>,
 *   saveStructuredEntity: (filePayload: NomFile, successMessage: string, undoFile?: NomFile | null, paneId?: string) => Promise<boolean>,
 *   scheduleAutoSave: (paneId?: string) => void,
 *   scheduleRawValidation: (paneId?: string) => void,
 *   setNotice: (message: string, tone?: string, undoFile?: NomFile | null, paneId?: string) => void,
 *   syncRawEditorVisuals: (options?: { scrollToError?: boolean, skipLineNumbers?: boolean }, paneId?: string) => void,
 *   syncSiblingPaneAfterEntitySave: (sourcePane: AppBasePaneRuntime, savedDetail: EntityDetail) => void,
 *   waitForInFlightSave: () => Promise<void>,
 * }} AppBaseSaveController
 */

/**
 * @typedef {{
 *   closeActiveDialog: () => void,
 *   dispose: () => void,
 *   openConflictOverview: () => Promise<void>,
 *   openOccConflictDialog: (paneId?: string, options?: { fromOverview?: boolean }) => Promise<void>,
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
