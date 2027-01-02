// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Shared JSDoc type contracts for `app-base` multi-window views, file tree nodes, per-window
 * runtimes, and cross-controller interfaces.
 */

/**
 * @typedef {{
 *   editMode: boolean,
 *   entityId: string | null,
 *   highlightedBlockId: string | null,
 *   history: Array<string>,
 *   historyIndex: number,
 *   rawMode: boolean,
 *   scrollTop: number,
 *   vaultFilePath: string | null,
 * }} WorkspaceWindowView
 */

/**
 * @typedef {{
 *   focusedPaneId: string | null,
 *   panes: Record<string, WorkspaceWindowView>,
 * }} WorkspaceWindowState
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
 *   anchorBlockId?: string | null,
 *   blockId?: string | null,
 *   focusHint?: { entryIndex?: number, field?: string } | null,
 *   insertAfterIndex?: number | null,
 *   insertPosition?: "above" | "below" | null,
 *   kind: "aliases" | "block" | "insert_block" | "tags" | "title",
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
 *   announceBlock?: boolean,
 *   editMode?: boolean,
 *   entityId?: string | null,
 *   highlightedBlockId?: string | null,
 *   preloadedVaultFile?: (OpenedVaultFile & { alwaysOpenExternally?: boolean }) | OpenedInvalidNomFile | null,
 *   rawMode?: boolean,
 *   vaultFilePath?: string | null,
 * }} AppBaseWindowSeed
 */

/**
 * @typedef {{
 *   beginDrag: (event: PointerEvent, dragOptions: { displayName: string, dragKind?: "file" | "folder", entityId?: string | null, itemElement: HTMLElement, onDropToFolder: (sourceRelativePath: string, targetFolderPath: string) => void, relativePath: string }) => void,
 *   cancel: () => void,
 *   dispose: () => void,
 *   isDragging: () => boolean,
 *   shouldSuppressClick: () => boolean,
 * }} AppBaseFileDragController
 */

/**
 * @typedef {{
 *   activeDetail: EntityDetail | null,
 *   activeDisplayView: {
 *     dispose: () => void,
 *     patchBlocks?: (options?: { catalogRevision?: number, detail?: EntityDetail, draftFile?: NomFile, draftTitle?: string | null, editingTarget?: AppBaseInlineTarget | null, entityLookup?: Map<string, EntitySummary>, highlightedBlockId?: string | null, readOnly?: boolean }) => { focusTarget: HTMLElement | null, handled: boolean, ready: Promise<HTMLElement | null> | null },
 *     rerenderEditingBlock?: (nextFocusHint?: { entryIndex?: number, field?: string } | null) => { focusTarget: HTMLElement | null, handled: boolean },
 *     setInlineTarget?: (nextEditingTarget: AppBaseInlineTarget | null, options?: { catalogRevision?: number, detail?: EntityDetail, draftFile?: NomFile, draftTitle?: string | null, entityLookup?: Map<string, EntitySummary>, highlightedBlockId?: string | null, readOnly?: boolean }) => { focusTarget: HTMLElement | null, handled: boolean, ready: Promise<HTMLElement | null> | null },
 *     trimMemory?: () => void,
 *     updateReadOnly?: (nextReadOnly: boolean, updateOptions?: { detail?: EntityDetail, draftFile?: NomFile, highlightedBlockId?: string | null }) => boolean,
 *     updateTheme?: (nextTheme: string) => void,
 *   } | null,
 *   activeInvalidNom: OpenedInvalidNomFile | null,
 *   activeLayer2Validation: ValidationReport | null,
 *   activeNomDiagnostic: NomDiagnostic | null,
 *   activePluginHost: { dispose: () => void, element?: HTMLElement | null, trimMemory?: () => void } | null,
 *   activeRulesetErrors: Array<CompileError>,
 *   activeVaultFile: (OpenedVaultFile & { alwaysOpenExternally?: boolean }) | null,
 *   autoSaveTimerId: ReturnType<typeof setTimeout> | null,
 *   backlinksFilter: string,
 *   blockDragController: {
 *     beginDrag: (event: PointerEvent, dragOptions: { allowedGapRange?: { max: number, min: number } | null, blockIndex: number, cardElement: HTMLElement, containerElement: HTMLElement, onReorder: (sourceIndex: number, destinationIndex: number) => void }) => void,
 *     cancel: () => void,
 *     dispose: () => void,
 *     isDragging: () => boolean,
 *   } | null,
 *   bookmarksFilter?: string,
 *   container: HTMLElement | null,
 *   displayRenderPromise: Promise<HTMLElement | null> | null,
 *   displayRenderSeq: number,
 *   displayTransitionSeq?: number,
 *   disposers: Array<() => void>,
 *   document: import("./document_store.js").DocumentInstance | null,
 *   documentKey: string | null,
 *   documentUnsubscribe: (() => void) | null,
 *   draftFile: NomFile | null,
 *   draftTitle: string | null,
 *   drawerContainers: {
 *     backlinks: HTMLElement | null,
 *     bookmarks?: HTMLElement | null,
 *     files: HTMLElement | null,
 *     history?: HTMLElement | null,
 *     outgoing: HTMLElement | null,
 *     outline: HTMLElement | null,
 *     search: HTMLElement | null,
 *     tags?: HTMLElement | null,
 *   },
 *   drawers: {
 *     backlinks: { countNode: HTMLElement, filterInput: HTMLInputElement, listNode: HTMLElement, scrollWrap?: HTMLElement, unlinkedMentions?: import("./unlinked_mentions_view.js").UnlinkedMentionsDom | null } | null,
 *     bookmarks?: Record<string, any> | null,
 *     files: Record<string, any> | null,
 *     history?: { countNode: HTMLElement, listNode: HTMLElement, refreshButton: HTMLButtonElement, statusNode: HTMLElement } | null,
 *     outgoing: { countNode: HTMLElement, filterInput: HTMLInputElement, listNode: HTMLElement, scrollWrap?: HTMLElement } | null,
 *     outline: { countNode: HTMLElement, filterInput: HTMLInputElement, listNode: HTMLElement, scrollWrap?: HTMLElement, toggleButton?: HTMLButtonElement | null } | null,
 *     search: { filterRow: HTMLDivElement, searchInput: HTMLInputElement, searchResultsList: HTMLElement, tagFilterInput?: HTMLInputElement } | null,
 *     tags?: Record<string, any> | null,
 *   },
 *   editMode: boolean,
 *   externalChangeConflict: AppBaseExternalConflict | null,
 *   fileDragController: AppBaseFileDragController | null,
 *   fileTreeCallbacks?: Record<string, any> | null,
 *   filterDirective: string,
 *   headerActionsPromoted?: boolean,
 *   highlightedBlockId: string | null,
 *   historyRequestSeq?: number,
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
 *   isApplyingTemplate?: boolean,
 *   isCommittingInline: boolean,
 *   isPreservingDisplayScroll?: boolean,
 *   isPrimaryDom: boolean,
 *   isTileHidden?: boolean,
 *   lastSavedRawSource: string,
 *   lastShellDirty: boolean | null,
 *   lastShellIcon?: string | null,
 *   lastShellSubtitle?: string | null,
 *   lastShellTitle: string | null,
 *   loadSequence: number,
 *   outgoingFilter: string,
 *   outlineFilter: string,
 *   outlineHeadingsOnly?: boolean,
 *   paneId: string,
 *   pendingHiddenFileTreeRefresh?: boolean,
 *   pendingHiddenLinksRefresh?: boolean,
 *   pendingHiddenRightPanelRefresh?: boolean,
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
 *     visualRowCounts?: Array<number> | null,
 *     wasWrapped?: boolean,
 *   },
 *   rawMode: boolean,
 *   rawTextEditor: { getContent: () => string, isDirty: () => boolean, markSaved: (savedContent: string, savedSizeBytes?: number) => void, textarea: HTMLTextAreaElement } | null,
 *   rawValidationSeq: number,
 *   rawValidationTimerId: ReturnType<typeof setTimeout> | null,
 *   rawWrapMeasureCache?: import("./raw_editor_wrap.js").RawWrapMeasureCache,
 *   rawWrapResizeObserver?: { disconnect: () => void } | null,
 *   renamingFilePath: string | null,
 *   renamingFolderPath: string | null,
 *   renderedDisplayEntityId?: string | null,
 *   searchHasMore?: boolean,
 *   searchLoading?: boolean,
 *   searchNextCursor?: string | null,
 *   searchNextOffset?: number | null,
 *   searchQuery?: string,
 *   searchRequestSeq?: number,
 *   searchResults?: Array<EntitySummary>,
 *   searchTagFilter?: string,
 *   searchTimerId?: ReturnType<typeof setTimeout> | null,
 *   searchTotalCount?: number,
 *   tagsFilter?: string,
 *   unlinkedMentionsCacheKey?: string | null,
 *   unlinkedMentionsExpanded?: boolean,
 *   unlinkedMentionsInFlightKey?: string | null,
 *   unlinkedMentionsItems?: Array<import("./wiki_aids_model.js").UnlinkedMentionOccurrence>,
 *   unlinkedMentionsLinkingEntityIds?: Set<string>,
 *   unlinkedMentionsLoading?: boolean,
 *   unlinkedMentionsRequestSeq?: number,
 *   unlinkedMentionsTermsKey?: string | null,
 *   unlinkedMentionsTruncated?: boolean,
 *   unsavedRawDialogHandle?: { close: () => void } | null,
 *   viewId: string,
 *   viewport: Record<string, any> | null,
 *   windowShell: WindowShellApi | null,
 *   wordCountPending?: boolean,
 *   wordCountTimerId?: ReturnType<typeof setTimeout> | null,
 * }} AppBasePaneRuntime
 */

/**
 * @typedef {{
 *   addBlock: (blockDirective: string, insertAfterIndex: number | null, paneId?: string) => void,
 *   applyInlineFormat: (inputElement: HTMLInputElement | HTMLTextAreaElement, formatKind: "bold" | "code" | "highlight" | "italic" | "link" | "strikethrough") => boolean,
 *   applyTemplate?: (paneId?: string) => void,
 *   bookmarkActiveView?: (paneId?: string) => void,
 *   bookmarkTarget?: (target: { defaultTitle?: string, kind: "entity" | "file" | "folder", target: string }, paneId?: string) => void,
 *   closeWindow?: (paneId: string) => void,
 *   copyBlock?: (blockIndex: number, paneId?: string) => void,
 *   copyFolder?: (folderPath: string, paneId?: string) => void,
 *   copyInterlink: (token: string) => void,
 *   copyText: (text: string, label?: string) => void,
 *   copyVaultEntry?: (entry: { entityId?: string | null, isFolder: boolean, relativePath: string }, paneId?: string) => void,
 *   createBookmarkGroup?: (parentGroupPath: string, paneId?: string) => void,
 *   createEmptyFile: (folderPath: string, paneId?: string) => void,
 *   createFromTemplateById?: (templateId: string, paneId?: string) => void,
 *   createPlainTextFile?: (folderPath: string, paneId?: string) => void,
 *   cutBlock?: (blockIndex: number, paneId?: string) => void,
 *   cutInputSelection?: (inputElement: HTMLInputElement | HTMLTextAreaElement) => void,
 *   cutVaultEntry?: (entry: { entityId?: string | null, isFolder: boolean, relativePath: string }, paneId?: string) => void,
 *   deleteBookmarkGroup?: (groupPath: string, paneId?: string) => void,
 *   deleteEntity: (entityId: string) => void,
 *   deleteFolder?: (folderPath: string, paneId?: string) => void,
 *   deleteVaultFile?: (relativePath: string, paneId?: string) => void,
 *   filterTagInSearch?: (tagPath: string, paneId?: string) => void,
 *   formatRawSource: (paneId?: string) => void,
 *   jumpToRawError: (paneId?: string) => void,
 *   moveBlock: (blockIndex: number, delta: number, paneId?: string) => void,
 *   moveFolder?: (folderPath: string, paneId?: string) => void,
 *   navigateLink: (targetId: string, blockId: string | null, paneId?: string, inNewWindow?: boolean) => void,
 *   newFromTemplate?: (folderPath?: string, paneId?: string) => void,
 *   newWindow: (sourcePaneId?: string) => void,
 *   openBlockInsertPicker?: (blockId: string, blockIndex: number, insertPosition?: "above" | "below", paneId?: string) => void,
 *   openBookmarkTarget?: (item: { kind: "entity" | "file" | "folder", target: string }, openInNewWindow: boolean, paneId?: string) => void,
 *   openCreateDrawer: (preset: string, folderPath?: string, paneId?: string) => void,
 *   openEditorSettings: () => void,
 *   openEntity: (entityId: string, paneId?: string) => void,
 *   openEntityInNewWindow: (entityId: string, placement?: "auto" | "bottom" | "right", sourcePaneId?: string, blockId?: string | null) => void,
 *   openExternalLink?: (kind: LinkTargetKind, target: string, label?: string | null) => void,
 *   openFolderDrawer: (folderPath: string, paneId?: string) => void,
 *   openQuickSwitcher: () => void,
 *   openVaultFile: (relativePath: string, paneId?: string) => void,
 *   openVaultFileInNewWindow: (relativePath: string, placement?: "auto" | "bottom" | "right", sourcePaneId?: string) => void,
 *   pasteBlock?: (insertIndex: number | null, paneId?: string) => void,
 *   pasteIntoFolder?: (folderPath: string, paneId?: string) => void,
 *   pasteIntoInput?: (inputElement: HTMLInputElement | HTMLTextAreaElement, isPlainUnformatted?: boolean) => void,
 *   resolvePasteAsItems?: (surfaceContext: Record<string, unknown>) => Array<ContextMenuItem>,
 *   rebuildIndex: () => void,
 *   removeBlock: (blockIndex: number, paneId?: string) => void,
 *   removeBookmark?: (kind: "entity" | "file" | "folder", target: string) => void,
 *   renameBookmarkGroup?: (groupPath: string, paneId?: string) => void,
 *   revealFolderInFiles?: (folderPath: string, paneId?: string) => void,
 *   revealInExplorer: (relativePath: string) => void,
 *   revertRawEntity: (paneId?: string) => void,
 *   saveAsTemplate?: (entityId?: string | null, paneId?: string) => void,
 *   saveRawEntity: (paneId?: string) => void,
 *   setBlockFixedMode?: (blockIndex: number, nextMode: "bottom" | "lock" | "top" | null, paneId?: string) => void,
 *   setEditMode: (editMode: boolean, paneId?: string) => void,
 *   setRawMode: (rawMode: boolean, paneId?: string) => void,
 *   splitPane?: (sourcePaneId?: string, placement?: "bottom" | "right") => void,
 *   startInlineBlock: (blockId: string, paneId?: string) => void,
 *   startInlineFileRename: (relativePath: string, paneId?: string) => void,
 *   startInlineFolderRename: (folderPath: string, paneId?: string) => void,
 *   toggleBookmarkGroup?: (groupPath: string) => void,
 *   toggleCollapseAllBookmarkGroups?: () => void,
 *   toggleCollapseAllFolders: () => void,
 *   toggleCollapseAllTags?: () => void,
 *   toggleColorTheme: () => void,
 *   toggleFolder: (folderPath: string) => void,
 *   toggleTagNode?: (tagKey: string) => void,
 * }} AppBaseContextMenuActions
 */

/**
 * @typedef {{
 *   onApplyFormat: (inputElement: HTMLInputElement | HTMLTextAreaElement, formatKind: "bold" | "code" | "highlight" | "italic" | "link" | "strikethrough") => void,
 *   onCancelInline: () => void,
 *   onCommitInline: () => Promise<boolean> | void,
 *   onCommitInlineAliases?: (rawAlias: string, fromBlur?: boolean) => void,
 *   onCommitInlineTags: (rawTags: string, fromBlur?: boolean) => void,
 *   onCopyDeepLink: (blockId: string) => void,
 *   onCopyText: (text: string, label?: string) => Promise<boolean>,
 *   onCreateFromTemplate: (templateDetail: EntityDetail) => void,
 *   onDirtyChange: () => void,
 *   onDraftTitleChange: (nextValue: string) => void,
 *   onInlineFocusOut: (editorRoot: HTMLElement, event: FocusEvent, commitAction: () => void) => void,
 *   onInputBlock?: (blockIndex: number, updatedBlock: NomBlock, expectedBlockId?: string | null) => void,
 *   onInputFile: (updatedFile: NomFile) => void,
 *   onMutateBlock: (blockIndex: number, updatedBlock: NomBlock, expectedBlockId?: string | null) => Promise<boolean>,
 *   onMutateFile: (updatedFile: NomFile) => Promise<boolean> | void,
 *   onNavigateLink: (targetId: string, blockId: string | null) => void,
 *   onOpenExternalLink?: (kind: LinkTargetKind, target: string, options?: ShellOpenExternalLinkOptions) => Promise<boolean> | boolean,
 *   onOpenInlineBlockPicker?: (blockId: string, blockIndex: number, insertPosition?: "above" | "below", options?: { allowToggleClose?: boolean }) => void,
 *   onQuickCopyBlock?: (blockIndex: number) => void,
 *   onQuickCutBlock?: (blockIndex: number) => void,
 *   onQuickMoveBlock: (blockIndex: number, delta: number) => void,
 *   onQuickRemoveAlias?: (aliasToRemove: string) => void,
 *   onQuickRemoveBlock: (blockIndex: number) => void,
 *   onQuickRemoveTag: (tagToRemove: string) => void,
 *   onRerender: (nextFocusHint?: { entryIndex?: number, field?: string } | null) => void,
 *   onSelectInlineBlockPicker?: (blockDirective: string) => void,
 *   onSelectTag?: (tag: string) => void,
 *   onSetBlockFixedMode?: (blockIndex: number, nextMode: "bottom" | "lock" | "top" | null) => void,
 *   onShowBacklinks?: () => void,
 *   onStartBlockDrag: (event: PointerEvent, cardElement: HTMLElement, sourceIndex: number) => void,
 *   onStartInlineAliases?: () => void,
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
 *   bookmarks: import("./bookmarks_model.js").BookmarksStore,
 *   bookmarksCatalogVersion?: number,
 *   catalogResyncInFlight: Promise<void> | null,
 *   catalogResyncQueued: boolean,
 *   catalogRevision?: number,
 *   collapsedBookmarkGroups: Set<string>,
 *   collapsedTagKeys: Set<string>,
 *   editorConfig: import("./raw_editor_editing.js").EditorConfig,
 *   entityLookup: Map<string, EntitySummary>,
 *   entityPathLookup: Map<string, EntitySummary>,
 *   entityRevisions: Map<string, string>,
 *   expandedFolders: Set<string>,
 *   fileTree: VaultTreeRoot,
 *   filterDirective: string,
 *   historyConfig?: { enabled: boolean, maxAgeDays: number, maxEntriesPerDocument: number, maxTotalBytes: number },
 *   inFlightSavePromise: Promise<unknown> | null,
 *   indexRebuildSyncInFlight?: Promise<void> | null,
 *   isCommittingRename: boolean,
 *   lastHandledRebuildSeq?: number,
 *   lastIndexHealthStatus: IndexHealthStatus | null,
 *   lastObservedEventSeq: number,
 *   pendingActiveEntityRefresh: boolean,
 *   pendingActiveFileRefresh: boolean,
 *   pendingActiveLinksRefresh: boolean,
 *   pendingDefaultOpen: boolean,
 *   pendingFullCatalogResync: boolean,
 *   pendingHydrateEntityIds?: Set<string>,
 *   quickSwitcherCandidates: Array<any>,
 *   quickSwitcherIndex: number,
 *   quickSwitcherOpen: boolean,
 *   reactiveRefreshTimerId: ReturnType<typeof setTimeout> | null,
 *   saveQueueTail: Promise<void>,
 *   searchCacheEpoch?: number,
 *   searchHasMore: boolean,
 *   searchLoading: boolean,
 *   searchNextCursor: string | null,
 *   searchNextOffset: number | null,
 *   searchQuery: string,
 *   searchRequestSeq: number,
 *   searchResults: Array<EntitySummary>,
 *   searchTimerId: ReturnType<typeof setTimeout> | null,
 *   searchTotalCount: number,
 *   syncConflictCount?: number,
 *   syncConflicts?: Array<SyncConflictReport>,
 *   tagSortBy: "count" | "name",
 *   tagsVersion?: number,
 *   unlinkedMentionsCatalogSeq?: number,
 *   vaultFileTags?: Array<VaultFileTagSummary>,
 *   vaultFiles: Array<VaultFileEntry>,
 *   vaultFolders: Array<string>,
 *   vaultGeneration: number,
 *   wordWrapToggleSeq?: number,
 *   workspace: WorkspaceWindowState,
 * }} AppBaseState
 */

/**
 * @typedef {{
 *   autoSaveDebounceMs: number,
 *   autocomplete: {
 *     applyFormatToField: (inputElement: HTMLInputElement | HTMLTextAreaElement, formatKind: "bold" | "code" | "highlight" | "italic" | "link" | "strikethrough") => boolean,
 *     close: () => void,
 *     containsNode: (node: Node | null | undefined) => boolean,
 *     dispose: () => void,
 *     isOpen: () => boolean,
 *     registerField: (inputElement: HTMLInputElement | HTMLTextAreaElement, onValueChange: (nextValue: string) => void, fieldOptions?: { disableFormatShortcuts?: boolean }) => void,
 *   },
 *   bookmarkDialogHandle?: { close: () => void } | null,
 *   contextMenuActions: AppBaseContextMenuActions | null,
 *   disposed: boolean,
 *   documentObject: Document,
 *   documentStore?: import("./document_store.js").DocumentStore,
 *   editorSettings: { mount: (container: HTMLElement) => () => void, sync: () => void, syncHistoryConfig?: (nextConfig?: { enabled: boolean, maxAgeDays: number, maxEntriesPerDocument: number, maxTotalBytes: number }) => void } | null,
 *   elements: Record<string, any>,
 *   filesApi: Readonly<PluginFilesApi> | null,
 *   getFocusedPane: () => AppBasePaneRuntime | null,
 *   getMountedPanes: () => Array<AppBasePaneRuntime>,
 *   getPane: (paneId?: string | null) => AppBasePaneRuntime | null,
 *   getVisiblePanes: () => Array<AppBasePaneRuntime>,
 *   globalObject: StratomiconGlobalObject,
 *   importPluginModule: (url: string) => Promise<unknown>,
 *   log?: Readonly<PluginLogApi> | null,
 *   markSessionStateDirty: () => void,
 *   ownedContainers: Set<HTMLElement>,
 *   pluginId: string,
 *   pointerState: {
 *     pointerDown: boolean,
 *     pointerDownTarget: EventTarget | null,
 *   },
 *   preloadedVaultFilesByPath?: Map<string, unknown>,
 *   quickSwitcherDialogHandle?: { close: () => void } | null,
 *   remoteEntityBlocksCache?: Map<string, Array<NomBlock>>,
 *   resolvePaneForNode: (node: EventTarget | Node | null | undefined) => AppBasePaneRuntime | null,
 *   setCreateStubLinkHandler?: (handler: ((target: { relativePath: string, title: string }) => Promise<{ entityId: string } | null> | { entityId: string } | null) | null) => void,
 *   settingsApi: ShellPluginContext["settings"] | null,
 *   shell: ShellPluginApi,
 *   state: AppBaseState,
 *   stateApi: Readonly<PluginStateApi> | null,
 *   templateDialogHandle?: { close: () => void } | null,
 *   thumbnails?: Readonly<PluginThumbnailsApi> | null,
 *   transport: Readonly<ScopedPluginTransport>,
 *   ui: StratomiconUiApi | null,
 *   windows: Map<string, AppBasePaneRuntime>,
 *   wordCountDebounceMs?: number,
 * }} AppBaseRuntime
 */

/**
 * @typedef {{
 *   applySearchAndFilter: (paneId?: string) => Promise<void>,
 *   applyTemplateQuickById?: (templateId: string, paneId?: string) => Promise<void>,
 *   cancelInlineFileRename: () => void,
 *   cancelInlineFolderRename: () => void,
 *   closeQuickSwitcher: () => void,
 *   closeTemplateDialog?: () => void,
 *   commitInlineFileRename: (relativePath: string, rawNextDisplayName: string, options?: { fromBlur?: boolean }) => Promise<boolean>,
 *   commitInlineFolderRename: (folderPath: string, rawNextFolderName: string, options?: { fromBlur?: boolean }) => Promise<boolean>,
 *   copyFileToFolder?: (sourceRelativePath: string, targetFolderPath: string) => Promise<boolean>,
 *   copyFolderToFolder?: (sourceFolderPath: string, targetParentFolderPath: string) => Promise<boolean>,
 *   copyInterlinkToken: (token: string) => Promise<void>,
 *   copyPlainText: (text: string, label?: string) => Promise<boolean>,
 *   createEmptyFileInFolder: (folderPath?: string, paneId?: string) => Promise<void>,
 *   createFolderPath: (rawFolderPath: string, paneId?: string) => Promise<void>,
 *   createFromTemplate: (templateDetail: EntityDetail, paneId?: string) => Promise<void>,
 *   createPlainTextFileInFolder?: (folderPath?: string, paneId?: string) => Promise<boolean>,
 *   createStubEntityForLink?: (target: { relativePath: string, title: string }) => Promise<{ entityId: string, relativePath: string, title: string } | null>,
 *   deleteFolderByPath?: (folderPath: string, paneId?: string) => Promise<boolean>,
 *   deleteVaultFileByPath?: (relativePath: string, paneId?: string) => Promise<boolean>,
 *   handleCreateEntitySubmit: (event: SubmitEvent, paneId?: string) => Promise<void>,
 *   handleMoveEntitySubmit: (event: SubmitEvent, paneId?: string) => Promise<void>,
 *   invalidateUnlinkedMentions?: (changedEntityId?: string | null, options?: { skipRefresh?: boolean }) => void,
 *   moveFileToFolder: (sourceRelativePath: string, targetFolderPath: string) => Promise<boolean>,
 *   moveFolderToFolder?: (sourceFolderPath: string, targetParentFolderPath: string) => Promise<boolean>,
 *   moveVaultFileToPath: (oldRelativePath: string, newRelativePath: string, options?: { actionVerb?: string }) => Promise<boolean>,
 *   openApplyTemplateDialog?: (paneId?: string, options?: { initialTemplateDetail?: EntityDetail | null, initialTemplateId?: string | null }) => Promise<void>,
 *   openCreateDrawer: (preset?: string, folderPrefix?: string, paneId?: string) => void,
 *   openFolderDrawer: (folderPrefix?: string, paneId?: string) => void,
 *   openNewFromTemplateDialog?: (options?: { folderPrefix?: string, initialTemplateDetail?: EntityDetail | null, initialTemplateId?: string | null, initialTitle?: string, lockedTemplate?: boolean, paneId?: string }) => Promise<void>,
 *   openQuickSwitcher: () => void,
 *   openSaveAsTemplateDialog?: (options?: { entityId?: string | null, paneId?: string }) => Promise<void>,
 *   promptMoveFolder?: (folderPath: string, paneId?: string) => Promise<boolean>,
 *   rebuildIndex?: () => Promise<void>,
 *   rebuildLookupAndSelectors: () => void,
 *   refreshHistoryDrawer?: (paneId?: string | null) => Promise<void>,
 *   refreshUnlinkedMentions?: (paneId?: string | null, options?: { force?: boolean }) => Promise<void>,
 *   renameVaultFolder: (oldFolderPath: string, newFolderName: string, options?: { keepRenameOnError?: boolean }) => Promise<boolean>,
 *   renderFileTree: (paneId?: string) => void,
 *   revealFileInExplorer: (relativePath: string) => Promise<void>,
 *   scrollToBlock: (blockId: string, paneId?: string) => void,
 *   startInlineFileRename: (relativePath: string, paneId?: string) => void,
 *   startInlineFolderRename: (folderPath: string, paneId?: string) => void,
 *   syncCreateDrawerTemplateDefaults?: (paneId?: string) => void,
 *   syncRightPanelViews: (paneId?: string) => void,
 *   syncSearchFilters: (paneId?: string) => void,
 *   toggleCollapseAllFolders: () => void,
 *   toggleFolderCollapsed: (folderPath: string) => void,
 *   toggleOutlineHeadingsOnly?: (paneId?: string | null) => void,
 *   updateQuickSwitcherList: () => void,
 * }} AppBaseExplorerController
 */

/**
 * @typedef {{
 *   cancelInlineEdit: (paneId?: string) => void,
 *   clearPendingInlineBlur: (paneId?: string | "all") => void,
 *   commitInlineAliases: (rawAlias: string, fromBlur?: boolean, paneId?: string) => Promise<boolean>,
 *   commitInlineEdit: (paneId?: string) => Promise<boolean>,
 *   commitInlineTags: (rawTags: string, fromBlur?: boolean, paneId?: string) => Promise<boolean>,
 *   ensureInlineCommitted?: (paneId?: string) => Promise<boolean>,
 *   handleCapturePointerDown: (event: MouseEvent) => void,
 *   handleCapturePointerUp: () => void,
 *   handleDisplayAddBlock: (blockDirective: string, insertAfterIndex?: number | null, paneId?: string) => Promise<void>,
 *   handleInlineFocusOut: (editorRoot: HTMLElement, event: FocusEvent, commitAction: () => void, paneId?: string) => void,
 *   handleInputBlock: (blockIndex: number, updatedBlock: NomBlock, paneId?: string, expectedBlockId?: string | null) => void,
 *   handleInputFile: (updatedFile: NomFile, paneId?: string) => void,
 *   handleMutateBlock: (blockIndex: number, updatedBlock: NomBlock, paneId?: string, expectedBlockId?: string | null) => Promise<boolean>,
 *   handleMutateFile: (updatedFile: NomFile, paneId?: string) => Promise<boolean>,
 *   handleOpenInlineBlockPicker: (anchorBlockId: string, blockIndex: number, insertPosition?: "above" | "below", paneId?: string, options?: { allowToggleClose?: boolean }) => Promise<void>,
 *   handleQuickMoveBlock: (blockIndex: number, delta: number, paneId?: string) => Promise<void>,
 *   handleQuickRemoveAlias: (aliasToRemove: string, paneId?: string) => Promise<void>,
 *   handleQuickRemoveBlock: (blockIndex: number, paneId?: string) => Promise<void>,
 *   handleQuickRemoveTag: (tagToRemove: string, paneId?: string) => Promise<void>,
 *   handleSelectInlineBlockPicker: (blockDirective: string, paneId?: string) => Promise<void>,
 *   handleSetBlockFixedMode: (blockIndex: number, nextMode: "bottom" | "lock" | "top" | null, paneId?: string) => Promise<boolean>,
 *   startInlineEdit: (nextTarget: AppBaseInlineTarget, paneId?: string) => Promise<void>,
 * }} AppBaseInlineController
 */

/**
 * @typedef {{
 *   deleteEntityById: (targetId: string, options?: { confirm?: boolean }) => Promise<void>,
 *   handleNavigateHistory: (delta: number, paneId?: string) => Promise<void>,
 *   handleNavigateLink: (targetId: string, blockId: string | null, paneId?: string, inNewWindow?: boolean) => void,
 *   handleNewEmptyWindow: (sourcePaneId?: string | null) => void,
 *   handleSplitPane: (sourcePaneId?: string | null, placement?: "bottom" | "right") => void,
 *   handleToggleAlwaysOpenExternally: (extension: string, enabled: boolean, checkboxElement: HTMLInputElement, paneId?: string) => Promise<void>,
 *   loadActiveViewFromBackend: (paneId?: string, announceBlock?: boolean, loadOptions?: { fromRestore?: boolean, preserveFolderExpansion?: boolean }) => Promise<void>,
 *   loadVaultFileIntoActiveView: (relativePath: string, paneId?: string, loadOptions?: { fromRestore?: boolean, preserveFolderExpansion?: boolean }) => Promise<void>,
 *   openEntityById: (entityId: string, blockId?: string | null, openOptions?: { announceBlock?: boolean, inNewWindow?: boolean, paneId?: string, placement?: "auto" | "bottom" | "right", preserveFolderExpansion?: boolean }) => Promise<void>,
 *   openEntityInNewWindow: (entityId: string, placement?: "auto" | "bottom" | "right", sourcePaneId?: string, blockId?: string | null, announceBlock?: boolean) => void,
 *   openExternalVaultFile: (relativePath: string) => Promise<void>,
 *   openVaultFileByPath: (relativePath: string, openOptions?: { fromShellRouter?: boolean, inNewWindow?: boolean, opened?: (OpenedVaultFile & { alwaysOpenExternally?: boolean }) | null, paneId?: string, placement?: "auto" | "bottom" | "right", preserveFolderExpansion?: boolean }) => Promise<void>,
 *   openVaultFileInNewWindow: (relativePath: string, placement?: "auto" | "bottom" | "right", sourcePaneId?: string) => Promise<void>,
 *   refreshHistoryButtons: (paneId?: string) => void,
 *   setEditMode: (nextEditMode: boolean, paneId?: string) => Promise<void>,
 *   setRawMode: (nextRawMode: boolean, paneId?: string) => Promise<void>,
 *   syncWindowShellMeta: (paneId?: string) => void,
 *   toggleEditMode: (paneId?: string) => Promise<void>,
 *   toggleRawMode: (paneId?: string) => Promise<void>,
 * }} AppBaseNavigationController
 */

/**
 * @typedef {{
 *   applyVaultSnapshot: (snapshot: VaultSnapshot | null | undefined) => Promise<void>,
 *   clearReactiveRefreshTimer: () => void,
 *   hideExternalChangeBanner: (paneId?: string | "all") => void,
 *   openDefaultInitialView: () => Promise<void>,
 *   refreshActiveEntityLinks?: (paneId?: string | null) => Promise<void>,
 *   registerCoreEventHandlers: (disposers: Array<() => void>) => void,
 *   reloadActiveEntityFromDisk: (reloadOptions?: { force?: boolean, paneId?: string }) => Promise<void>,
 *   reloadActiveVaultFileFromDisk: (reloadOptions?: { force?: boolean, paneId?: string }) => Promise<void>,
 *   restoreSavedWorkspaceState: (saved: { data: unknown, version: number }) => Promise<boolean>,
 *   scheduleReactiveSync?: (syncOptions?: { fullCatalogResync?: boolean, hydrateEntityId?: string | null, refreshActiveEntity?: boolean, refreshActiveFile?: boolean, refreshActiveLinks?: boolean }) => void,
 *   showExternalChangeBanner: (paneId: string, message: string, conflictInfo: AppBaseExternalConflict) => void,
 * }} AppBaseReactiveController
 */

/**
 * @typedef {{
 *   disposeActiveDisplayView: (paneId?: string | "all") => void,
 *   disposeActivePluginHost: (paneId?: string | "all") => void,
 *   renderActiveVaultFilePane: (paneId?: string) => void,
 *   renderActiveWorkspace: (paneId?: string, optionsObject?: { focusInlineTarget?: boolean, inlineTransitionOnly?: boolean, modeToggleOnly?: boolean, preserveScroll?: boolean, restoreActiveViewScroll?: boolean, scrollToError?: boolean, syncRawText?: boolean }) => void,
 *   syncEntityChrome: (paneId?: string, syncRawText?: boolean) => void,
 *   syncStubTemplateBar?: (paneId?: string) => void,
 *   syncWordCount?: (paneId?: string, options?: { debounced?: boolean }) => void,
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
 *   isAliasesDirty: (paneId?: string) => boolean,
 *   isPaneNomDirty: (paneId?: string) => boolean,
 *   isRawDirty: (paneId?: string) => boolean,
 *   isStructuredDirty: (paneId?: string) => boolean,
 *   isTagsDirty: (paneId?: string) => boolean,
 *   isTitleDirty: (paneId?: string) => boolean,
 *   jumpToRawError: (paneId?: string) => boolean,
 *   refreshActiveSchema: () => Promise<void>,
 *   refreshCatalogAndStats: (preloadedSnapshot?: VaultSnapshot | null) => Promise<void>,
 *   refreshEditorConfig: () => Promise<void>,
 *   refreshHistoryConfig?: () => Promise<void>,
 *   refreshRawMetrics: (paneId?: string) => void,
 *   revertRawEntity: (paneId?: string) => boolean,
 *   saveActiveRawTextFile: (saveOptions?: { fromAutoSave?: boolean }, paneId?: string) => Promise<boolean>,
 *   saveRawEntity: (saveOptions?: { fromAutoSave?: boolean }, paneId?: string) => Promise<boolean>,
 *   saveStructuredEntity: (filePayload: NomFile, successMessage: string, undoFile?: NomFile | null, paneId?: string, saveOptions?: { changeGroupId?: string | null, skipUndoRecord?: boolean }) => Promise<boolean>,
 *   scheduleAutoSave: (paneId?: string) => void,
 *   scheduleRawValidation: (paneId?: string) => void,
 *   setNotice: (message: string, tone?: string, undoFile?: NomFile | null, paneId?: string) => void,
 *   syncRawEditorVisuals: (options?: { scrollToError?: boolean, skipLineNumbers?: boolean }, paneId?: string) => void,
 *   syncSiblingPaneAfterEntitySave: (sourcePane: AppBasePaneRuntime, savedDetail: EntityDetail) => void,
 *   toggleRawWordWrap?: () => Promise<void>,
 *   waitForInFlightSave: () => Promise<void>,
 * }} AppBaseSaveController
 */

/**
 * @typedef {{
 *   closeActiveDialog: () => void,
 *   dispose: () => void,
 *   handleSyncConflictResolved?: (payload: Record<string, unknown>) => void,
 *   openConflictOverview: () => Promise<void>,
 *   openOccConflictDialog: (paneId?: string, options?: { fromOverview?: boolean }) => Promise<void>,
 *   setSyncConflictCount?: (count: number) => void,
 *   syncIndicators: () => void,
 * }} AppBaseConflictController
 */

/**
 * @typedef {{
 *   canRedo: (paneId?: string) => boolean,
 *   canUndo: (paneId?: string) => boolean,
 *   clearAll: () => void,
 *   clearEntity: (entityId: string) => void,
 *   recordMutation: (entry: { afterFile: NomFile, beforeFile: NomFile, changeGroupId?: string | null, entityId: string, label: string }) => void,
 *   redo: (paneId?: string) => Promise<boolean>,
 *   trimMemory?: (keepEntityIds?: Iterable<string> | null) => void,
 *   undo: (paneId?: string) => Promise<boolean>,
 * }} AppBaseUndoController
 */

/**
 * @typedef {{
 *   bindBookmarksPaneListeners: (pane: AppBasePaneRuntime, disposers: Array<() => void>) => void,
 *   bindTagsPaneListeners: (pane: AppBasePaneRuntime, disposers: Array<() => void>) => void,
 *   createGroupFromInput: (rawGroupPath: string, paneId?: string) => boolean,
 *   dispose: () => void,
 *   handleFileMoved: (oldRelativePath: string, newRelativePath: string) => void,
 *   handleFolderRenamed: (oldFolderPath: string, newFolderPath: string) => void,
 *   isTargetBookmarked: (kind: "entity" | "file" | "folder", target: string) => boolean,
 *   loadBookmarksFromConfig: (options?: { ignoreWhileSaving?: boolean }) => Promise<void>,
 *   loadVaultFileTags?: () => Promise<void>,
 *   openBookmarkDialog: (targetSpec: { defaultTitle?: string, kind: "entity" | "file" | "folder", target: string }, paneId?: string) => void,
 *   openBookmarkDialogForActiveView: (paneId?: string) => void,
 *   openBookmarkTarget: (item: { kind: "entity" | "file" | "folder", target: string }, openInNewWindow?: boolean, paneId?: string) => Promise<void>,
 *   openBookmarksDrawer: (paneId?: string) => void,
 *   openTagInSearch: (rawTagPath: string, paneId?: string) => void,
 *   openTagsDrawer: (paneId?: string) => void,
 *   promptCreateSubgroup: (parentGroupPath: string, paneId?: string) => Promise<void>,
 *   promptDeleteGroup: (groupPath: string, paneId?: string) => Promise<void>,
 *   promptRenameGroup: (groupPath: string, paneId?: string) => Promise<void>,
 *   recordVaultFileTagsOverride?: (relativePath: string, summary: VaultFileTagSummary | null) => void,
 *   removeBookmark: (kind: "entity" | "file" | "folder", target: string) => void,
 *   renderBookmarksDrawers: (paneId?: string | null, options?: { includeHidden?: boolean }) => void,
 *   renderTagsDrawers: (paneId?: string | null, options?: { includeHidden?: boolean }) => void,
 *   resetForVaultClose: () => void,
 *   revealFolderInFiles: (folderPath: string, paneId?: string) => void,
 *   syncHeaderBookmarkButton: (paneId?: string | null) => void,
 *   toggleCollapseAllGroups: () => void,
 *   toggleCollapseAllTags: () => void,
 *   toggleGroupCollapsed: (groupPath: string) => void,
 *   toggleTagCollapsed: (tagKey: string) => void,
 *   toggleTagSort: () => void,
 * }} AppBaseBookmarksTagsController
 */

/**
 * @typedef {{
 *   bindGlobalListeners: (disposers: Array<() => void>) => void,
 *   clearCache: () => void,
 *   close: () => void,
 *   dispose: () => void,
 *   invalidateEntity: (entityId: string, options?: { closeIfShowing?: boolean }) => void,
 *   invalidateMediaFile?: (relativePath: string, options?: { closeIfShowing?: boolean }) => void,
 *   isOpen: () => boolean,
 *   trimMemory?: () => void,
 * }} AppBaseHoverPreviewController
 */

/**
 * @typedef {{
 *   bookmarksTags?: AppBaseBookmarksTagsController | null,
 *   conflict: AppBaseConflictController | null,
 *   explorer: AppBaseExplorerController | null,
 *   hoverPreview?: AppBaseHoverPreviewController | null,
 *   inline: AppBaseInlineController | null,
 *   navigation: AppBaseNavigationController | null,
 *   reactive: AppBaseReactiveController | null,
 *   renderer: AppBaseRendererController | null,
 *   save: AppBaseSaveController | null,
 *   undo?: AppBaseUndoController | null,
 * }} AppBaseControllers
 */

export {};
