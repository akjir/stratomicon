// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Ambient TypeScript contracts for Tauri v2 runtime bridges, vaults, server lifecycle,
 * native file pickers, and frontend-to-core transport adapters.
 */

/** Trace-level slow transport request telemetry event emitted to shell diagnostics. */
interface TransportPerfTraceEvent {
    durationMs: number;
    method?: string;
    ok: boolean;
    target: string;
    transport: "http" | "tauri";
}

/** Optional observer receiving slow transport invocations when trace diagnostics are enabled. */
interface TransportPerfTraceObserver {
    isEnabled: () => boolean;
    onSlowRequest: (event: TransportPerfTraceEvent) => void;
}

/** Minimal Tauri v2 `core` bridge contract exposed on `window.__TAURI__`. */
interface TauriCoreBridge {
    invoke: (command: string, payload?: Record<string, unknown>) => Promise<unknown>;
}

/** Minimal Tauri v2 `event` bridge contract exposed on `window.__TAURI__`. */
interface TauriEventBridge {
    listen: (
        channel: string,
        handler: (event: unknown) => void
    ) => Promise<() => void> | (() => void);
}

/** Minimal Tauri v2 global runtime bridge injected into WebViews. */
interface TauriGlobal {
    core?: TauriCoreBridge;
    event?: TauriEventBridge;
}

/** Host global/window shape accepted by transport and App Shell adapters. */
interface StratomiconGlobalObject {
    Blob?: typeof Blob;
    IntersectionObserver?: typeof IntersectionObserver;
    ResizeObserver?: typeof ResizeObserver;
    STRATOMICON_API_URL?: string;
    URL?: typeof URL;
    __TAURI__?: TauriGlobal;
    __TAURI_INTERNALS__?: Record<string, unknown>;
    addEventListener?: Window["addEventListener"];
    atob?: typeof atob;
    clearInterval?: typeof clearInterval;
    clearTimeout?: typeof clearTimeout;
    customElements?: CustomElementRegistry;
    document?: Document;
    fetch?: typeof fetch;
    innerHeight?: number;
    innerWidth?: number;
    location?: Location;
    navigator?: Navigator;
    open?: Window["open"];
    removeEventListener?: Window["removeEventListener"];
    setInterval?: typeof setInterval;
    setTimeout?: typeof setTimeout;
    [key: string]: unknown;
}

/** Augment global `Window` with optional Stratomicon and Tauri v2 bridge properties. */
interface Window {
    STRATOMICON_API_URL?: string;
    __TAURI__?: TauriGlobal;
    __TAURI_INTERNALS__?: Record<string, unknown>;
}

/** Augment ambient global scope for `globalThis` property access in transport adapters. */
declare var STRATOMICON_API_URL: string | undefined;
declare var __TAURI__: TauriGlobal | undefined;
declare var __TAURI_INTERNALS__: Record<string, unknown> | undefined;

/** Observable SQLite index consistency state token. */
type IndexHealthStatus = "current" | "degraded" | "dirty" | "rebuilding";

/** Detailed observable SQLite index consistency report DTO. */
interface IndexHealthSnapshot {
    dirtyPaths: string[];
    dirtyPrefixes: string[];
    fullRebuildRequired: boolean;
    lastError: string | null;
    recoveryRequired: boolean;
    revision: number;
    status: IndexHealthStatus;
}

/** Recovery action token returned by `repairIndex`. */
type IndexRepairAction = "full_rebuild" | "none" | "single_file_repair";

/** Structured SQLite index repair report DTO returned by `repairIndex`. */
interface IndexRepairReport {
    action: IndexRepairAction;
    health: IndexHealthSnapshot;
    repairedPaths: string[];
    stats: IndexStats;
}

/** Aggregate rule-blind SQLite index statistics DTO. */
interface IndexStats {
    blockCount: number;
    brokenLinkCount: number;
    entityCount: number;
    entityCountsByDirective: Record<string, number>;
    indexStatus?: IndexHealthStatus;
    linkCount: number;
}

interface MemoryTrimReport {
    clearedWasmModules: number;
    trimmedIndex: boolean;
}

/** Aggregated lock wait/hold latency statistics DTO. */
interface LockStats {
    avgHoldMs: number;
    avgWaitMs: number;
    count: number;
    maxHoldMs: number;
    maxWaitMs: number;
    p50HoldMs: number;
    p50WaitMs: number;
    p95HoldMs: number;
    p95WaitMs: number;
    p99HoldMs: number;
    p99WaitMs: number;
    sampleCount: number;
    totalHoldMs: number;
    totalWaitMs: number;
    waitOver20msCount: number;
    waitOver20msRatio: number;
    waitOver5msCount: number;
    waitOver5msRatio: number;
}

/** Per-operation lock wait/hold latency summary DTO. */
interface LockOperationStats extends LockStats {
    accessKind: "read" | "write" | string;
    operation: string;
}

/** Point-in-time `CoreBridge` lock telemetry snapshot DTO. */
interface LockTelemetrySnapshot {
    operationWindowCapacity: number;
    operations: LockOperationStats[];
    overall: LockStats;
    parallelReads?: LockStats;
    reads: LockStats;
    windowCapacity: number;
    writerLockedReads?: LockStats;
    writes: LockStats;
}

/** Non-superseded external plugin package load failure surfaced in runtime status. */
interface ExternalPluginLoadError {
    candidateName: string;
    errorCode: string;
    pluginId: string | null;
    reason: string;
    version: string | null;
}

/** Runtime status snapshot DTO returned across Tauri IPC and HTTP. */
interface RuntimeStatus {
    applicationName: string;
    coreVersion: string;
    eventSeq: number;
    externalPluginErrors?: ExternalPluginLoadError[];
    externalPluginsPath: string | null;
    health: string;
    indexHealth?: IndexHealthSnapshot | null;
    mode: string;
    vaultEpoch: number;
    vaultPath: string | null;
    vaultState: string;
}

/** Embedded or standalone HTTP/MCP server lifecycle status DTO. */
interface ServerStatus {
    allowRemoteVaultSwitch: boolean;
    autoStart: boolean;
    bindAddress: string;
    listenAddress: string | null;
    mcpEnabled: boolean;
    mcpUrl: string | null;
    mode: string;
    state: string;
}

/** Captured native Stratomicon main-window screenshot returned by `captureWindowScreenshot`. */
interface WindowScreenshotCapture {
    height: number;
    pngBase64: string;
    scaleFactor: number;
    width: number;
}

/** Desktop or mobile window frame state DTO. */
interface WindowState {
    available: boolean;
    decorated: boolean;
    frameMode: string;
    fullscreen?: boolean;
    maximized: boolean;
    platform: string;
}

/** Native OS dialog, external opener, and desktop watcher capabilities DTO. */
interface PlatformCapabilities {
    externalOpenSupported: boolean;
    fileChooserSupported: boolean;
    folderPickerSupported: boolean;
    iosArchitectedUntested: boolean;
    platform: string;
    revealInExplorerSupported: boolean;
    vaultWatcherSupported?: boolean;
}

/** Registered local vault metadata DTO. */
interface VaultEntry {
    id: string;
    name: string;
    parentPath: string;
    path: string;
}

/** Known-vault registry snapshot DTO. */
interface VaultRegistrySnapshot {
    activeVaultId: string | null;
    activeVaultPath: string | null;
    vaults: VaultEntry[];
}

/** Optional abort parameters accepted by bounded byte-range transport readers. */
interface TransportByteRangeOptions {
    signal?: AbortSignal | null;
}

/** Bounded byte-range slice returned by `readVaultFileRange` and `readSystemFileRange`. */
interface TransportByteRangeResult {
    bytes: Uint8Array;
    totalBytes: number | null;
}

/** High-level vault snapshot DTO returned when opening or switching a vault. */
interface VaultSnapshot {
    entities: EntitySummary[];
    files: VaultFileEntry[];
    folders: string[];
    indexHealth?: IndexHealthSnapshot | null;
    stats: IndexStats;
    vaultPath: string;
}

/** Response DTO returned after creating, renaming, or moving a registered vault. */
interface VaultMutationResult {
    activeVaultChanged: boolean;
    registry: VaultRegistrySnapshot;
    snapshot: VaultSnapshot | null;
    vault: VaultEntry;
}

/** Metadata-only native OS clipboard freshness fingerprint DTO. */
interface OsClipboardFingerprint {
    byteLength: number;
    fingerprint: string;
    itemCount: number;
    kind: "empty" | "files" | "text";
}

/** Bounded native OS clipboard snapshot DTO returned on explicit paste/read. */
interface OsClipboardSnapshot extends OsClipboardFingerprint {
    paths: string[] | null;
    text: string | null;
}

/** Native OS file dialog filter group. */
interface FilePickerFilter {
    extensions: string[];
    name: string;
}

/** Options accepted by native OS file open and save dialogs. */
interface FilePickerOptions {
    defaultFileName?: string | null;
    filters?: FilePickerFilter[];
    initialPath?: string | null;
    title?: string | null;
}

/** Live connection state reported by reactive event stream subscriptions. */
type CoreEventConnectionState = "connected" | "disconnected" | "reconnecting";

/** Structured diagnostic event emitted by frontend transport event subscribers. */
interface TransportEventDiagnostic {
    eventName: string;
    fields: Record<string, boolean | number | string>;
    level: "debug" | "error" | "info" | "trace" | "warn";
    message: string | null;
}

/** Options accepted by `StratomiconTransport.subscribeEvents`. */
interface SubscribeCoreEventsOptions {
    initialVaultEpoch?: number;
    onConnectionStateChange?: (state: CoreEventConnectionState) => void;
    onDiagnostic?: (diagnostic: TransportEventDiagnostic) => void;
    retryDelayMs?: number;
    since?: number;
}

/** Unsubscribe handle returned by `subscribeEvents` with optional immediate HTTP SSE reconnect. */
interface CoreEventSubscriptionDispose {
    (): void;
    reconnectNow?: () => void;
    resetSequence?: (nextSeq: number, nextVaultEpoch?: number) => void;
}

/** Unified frontend-to-core transport contract implemented by Tauri IPC and HTTP adapters. */
interface StratomiconTransport {
    call: (command: string, argumentsObject?: Record<string, unknown>) => Promise<unknown>;
    appendBlock?: (request: AppendBlockRequest) => Promise<EntityMutationResult>;
    batchUpdateVaultFileTags?: (
        relativePaths: string[],
        addTags?: string[],
        removeTags?: string[]
    ) => Promise<BatchUpdateVaultFileTagsResult>;
    beginChangeGroup?: (request: BeginChangeGroupRequest) => Promise<ChangeGroupSummary>;
    captureWindowScreenshot?: () => Promise<WindowScreenshotCapture>;
    cancelChangeGroup?: (
        changeGroupId: string,
        reason?: string | null
    ) => Promise<ChangeGroupSummary>;
    clearCache?: (scope?: CacheClearScope, vaultOnly?: boolean) => Promise<CacheClearReport>;
    clearLogs: () => Promise<LogSnapshot>;
    clearThumbnailCache?: () => Promise<ThumbnailClearReport>;
    clearWorkspaceState?: () => Promise<WorkspaceStateMutation>;
    closeVault: () => Promise<RuntimeStatus>;
    closeWindow: () => Promise<null>;
    configureWebdavSync?: (request: ConfigureWebDavSyncRequest) => Promise<WebDavSyncConfig>;
    copyFolder?: (
        sourceRelativePath: string,
        targetRelativePath: string
    ) => Promise<CopiedFolder>;
    copyVaultFile?: (
        sourceRelativePath: string,
        targetRelativePath: string
    ) => Promise<VaultFileEntry>;
    createBinaryVaultFile?: (relativePath: string, bytesBase64: string) => Promise<VaultFileEntry>;
    createEntity: (request: CreateEntityRequest) => Promise<EntityDetail>;
    createFolder: (relativePath: string) => Promise<string[]>;
    createRawTextFile?: (relativePath: string, content?: string) => Promise<RawTextFileDetail>;
    createVault: (
        parentPath: string,
        vaultName: string,
        seedIfEmpty?: boolean
    ) => Promise<VaultMutationResult>;
    deleteBlock?: (request: DeleteBlockRequest) => Promise<EntityMutationResult>;
    deleteEntity: (entityId: string, expectedRevision?: string | null) => Promise<IndexStats>;
    deleteFolder?: (relativePath: string, recursive?: boolean) => Promise<DeletedFolder>;
    deleteVaultFile?: (
        relativePath: string,
        expectedRevision?: string | null
    ) => Promise<IndexStats>;
    finishChangeGroup?: (changeGroupId: string) => Promise<ChangeGroupSummary>;
    getActiveSchema: () => Promise<ActiveSchema>;
    getCacheStats?: () => Promise<CacheStats>;
    getChangeGroup?: (changeGroupId: string) => Promise<ChangeGroupSummary>;
    getEntity: (entityId: string) => Promise<EntityDetail>;
    getHistorySnapshot?: (entryId: string) => Promise<HistorySnapshot>;
    getIndexHealth?: () => Promise<IndexHealthSnapshot>;
    getLinkGraph: (request?: LinkGraphRequest) => Promise<LinkGraph>;
    getLockTelemetry?: () => Promise<LockTelemetrySnapshot>;
    getLogs: () => Promise<LogSnapshot>;
    getMediaStreamOrigin?: () => Promise<string | null>;
    getPlatformCapabilities: () => Promise<PlatformCapabilities>;
    getRuntimeStatus: () => Promise<RuntimeStatus>;
    getServerStatus: () => Promise<ServerStatus>;
    getSettings: () => Promise<SettingsSnapshot>;
    getSyncConflict?: (conflictId: string) => Promise<SyncConflictDetail>;
    getSyncRulesFor: (relativePath: string) => Promise<ResolvedSyncRules>;
    getSyncStatus?: () => Promise<SyncStatus>;
    getThumbnailCacheStats?: () => Promise<ThumbnailCacheStats>;
    getVaultFileTags?: (relativePath: string) => Promise<VaultFileTagDetail>;
    getVaultSnapshot?: () => Promise<VaultSnapshot>;
    getVaultThumbnail?: (
        relativePath: string,
        size?: ThumbnailSizeBucket
    ) => Promise<ThumbnailResolution>;
    getWebdavSyncConfig?: () => Promise<WebDavSyncConfig>;
    getWindowState: () => Promise<WindowState>;
    getWorkspaceState?: () => Promise<WorkspaceStateSnapshot>;
    insertBlockAfter?: (request: InsertBlockAfterRequest) => Promise<EntityMutationResult>;
    inspectVaultFilePreview?: (relativePath: string) => Promise<FilePreview>;
    invokePluginCommand: (
        pluginId: string,
        command: string,
        payload?: Record<string, unknown>
    ) => Promise<unknown>;
    kind: "http" | "tauri" | string;
    listDocumentHistory?: (request?: ListDocumentHistoryRequest) => Promise<DocumentHistoryList>;
    listEntities: (filter?: EntityFilter) => Promise<EntitySummary[]>;
    listEntitiesPage?: (filter?: EntityFilter) => Promise<EntityPage>;
    listFileHandlers: () => Promise<FileHandlerPreference[]>;
    listFolders: () => Promise<string[]>;
    listLinkHandlers?: () => Promise<LinkHandlerPreference[]>;
    listPlugins: () => Promise<PluginDescriptor[]>;
    listSyncConflicts?: () => Promise<SyncConflictReport[]>;
    listVaultFileTags?: (filter?: VaultFileTagFilter) => Promise<VaultFileTagsListing>;
    listVaultFiles: () => Promise<VaultFileEntry[]>;
    listVaultFilesPage?: (filter?: VaultFileFilter) => Promise<VaultFilePage>;
    listVaults: () => Promise<VaultRegistrySnapshot>;
    logEvent: (
        level: string,
        subsystem: string,
        event: string,
        fields?: Record<string, unknown>,
        message?: string | null
    ) => Promise<LogRecordResponse>;
    minimizeWindow: () => Promise<null>;
    moveBlock?: (request: MoveBlockRequest) => Promise<EntityMutationResult>;
    moveEntity: (
        entityId: string,
        newRelativePath: string,
        expectedRevision?: string | null
    ) => Promise<EntityDetail>;
    moveFolder?: (oldRelativePath: string, newRelativePath: string) => Promise<RenamedFolder>;
    moveVault: (vaultId: string, newParentPath: string) => Promise<VaultMutationResult>;
    moveVaultFile: (
        oldRelativePath: string,
        newRelativePath: string,
        expectedRevision?: string | null
    ) => Promise<MovedVaultFile>;
    openExternalUrl?: (url: string) => Promise<null>;
    openFileExternally: (relativePath: string) => Promise<null>;
    openLocalPathInFileManager?: (path: string) => Promise<null>;
    openVault: (
        rawPath?: string | null,
        seedIfEmpty?: boolean,
        mustExist?: boolean
    ) => Promise<VaultSnapshot>;
    openVaultFile: (relativePath: string, mimeType?: string | null) => Promise<OpenedVaultFile>;
    pickFile: (options?: FilePickerOptions) => Promise<string | null>;
    pickFiles: (options?: FilePickerOptions) => Promise<string[]>;
    pickFolder: (initialPath?: string | null, title?: string | null) => Promise<string | null>;
    pluginBatchUpdateVaultFileTags?: (
        pluginId: string,
        relativePaths: string[],
        addTags?: string[],
        removeTags?: string[]
    ) => Promise<BatchUpdateVaultFileTagsResult>;
    pluginCacheClear?: (
        pluginId: string,
        scope?: CacheClearScope,
        expectedVaultEpoch?: number | null
    ) => Promise<CacheClearReport>;
    pluginCacheDelete?: (
        pluginId: string,
        scope: CacheScope,
        key: string,
        expectedVaultEpoch?: number | null
    ) => Promise<CacheDeleteReport>;
    pluginCacheGet?: (
        pluginId: string,
        scope: CacheScope,
        key: string
    ) => Promise<CacheGetResponse>;
    pluginCacheList?: (
        pluginId: string,
        scope: CacheScope,
        prefix?: string | null
    ) => Promise<CacheListResult>;
    pluginCachePut?: (
        pluginId: string,
        scope: CacheScope,
        key: string,
        dataBase64: string,
        contentType?: string | null,
        expectedVaultEpoch?: number | null
    ) => Promise<CacheEntryMeta>;
    pluginCacheStats?: (pluginId: string) => Promise<PluginCacheStats>;
    pluginClearLogs: (pluginId: string) => Promise<LogSnapshot>;
    pluginClearWorkspaceState?: (
        pluginId: string,
        expectedVaultEpoch?: number | null
    ) => Promise<WorkspaceStateMutation>;
    pluginCopyFolder?: (
        pluginId: string,
        sourceRelativePath: string,
        targetRelativePath: string
    ) => Promise<CopiedFolder>;
    pluginCopyVaultFile?: (
        pluginId: string,
        sourceRelativePath: string,
        targetRelativePath: string
    ) => Promise<VaultFileEntry>;
    pluginCreateBinaryVaultFile?: (
        pluginId: string,
        relativePath: string,
        bytesBase64: string
    ) => Promise<VaultFileEntry>;
    pluginCreateRawTextFile?: (
        pluginId: string,
        relativePath: string,
        content?: string
    ) => Promise<RawTextFileDetail>;
    pluginDeleteFolder?: (
        pluginId: string,
        relativePath: string,
        recursive?: boolean
    ) => Promise<DeletedFolder>;
    pluginDeleteSecret?: (
        pluginId: string,
        key: string,
        scope?: PluginSecretScope | null
    ) => Promise<boolean>;
    pluginDeleteVaultFile?: (
        pluginId: string,
        relativePath: string,
        expectedRevision?: string | null
    ) => Promise<IndexStats>;
    pluginGetLockTelemetry?: (pluginId: string) => Promise<LockTelemetrySnapshot>;
    pluginGetLogs: (pluginId: string) => Promise<LogSnapshot>;
    pluginGetLogsSince?: (pluginId: string, afterSeq?: number) => Promise<LogDeltaSnapshot>;
    pluginGetSecret?: (
        pluginId: string,
        key: string,
        scope?: PluginSecretScope | null
    ) => Promise<string | null>;
    pluginGetSyncRulesFor: (pluginId: string, relativePath: string) => Promise<ResolvedSyncRules>;
    pluginGetSystemThumbnail?: (
        pluginId: string,
        path: string,
        size?: ThumbnailSizeBucket,
        preserveAnimation?: boolean
    ) => Promise<ThumbnailResolution>;
    pluginGetVaultFileTags?: (
        pluginId: string,
        relativePath: string
    ) => Promise<VaultFileTagDetail>;
    pluginGetVaultThumbnail?: (
        pluginId: string,
        relativePath: string,
        size?: ThumbnailSizeBucket
    ) => Promise<ThumbnailResolution>;
    pluginGetWorkspaceState?: (pluginId: string) => Promise<WorkspaceStateEntry | null>;
    pluginHasSecret?: (
        pluginId: string,
        key: string,
        scope?: PluginSecretScope | null
    ) => Promise<boolean>;
    pluginImportVaultFile?: (
        pluginId: string,
        sourcePath: string,
        targetRelativePath: string
    ) => Promise<VaultFileEntry>;
    pluginInspectSystemFilePreview?: (pluginId: string, path: string) => Promise<FilePreview>;
    pluginInspectVaultFilePreview?: (
        pluginId: string,
        relativePath: string
    ) => Promise<FilePreview>;
    pluginListLogFiles?: (pluginId: string) => Promise<LogFileSummary[]>;
    pluginListVaultFileTags?: (
        pluginId: string,
        filter?: VaultFileTagFilter
    ) => Promise<VaultFileTagsListing>;
    pluginLogBatch?: (
        pluginId: string,
        entries: PluginLogBatchEntry[]
    ) => Promise<LogBatchRecordResponse>;
    pluginLogEvent: (
        pluginId: string,
        level: string,
        event: string,
        fields?: Record<string, unknown>,
        message?: string | null
    ) => Promise<LogRecordResponse>;
    pluginMoveFolder?: (
        pluginId: string,
        oldRelativePath: string,
        newRelativePath: string
    ) => Promise<RenamedFolder>;
    pluginMoveVaultFile: (
        pluginId: string,
        oldRelativePath: string,
        newRelativePath: string,
        expectedRevision?: string | null
    ) => Promise<MovedVaultFile>;
    pluginProbeVaultMedia?: (
        pluginId: string,
        relativePath: string
    ) => Promise<MediaProbeReport>;
    pluginReadLogFile?: (pluginId: string, fileName: string) => Promise<LogFileContent>;
    pluginReadVaultFileBase64: (pluginId: string, relativePath: string) => Promise<VaultBinaryFile>;
    pluginRenameFolder: (
        pluginId: string,
        oldRelativePath: string,
        newName: string
    ) => Promise<RenamedFolder>;
    pluginResetLockTelemetry?: (pluginId: string) => Promise<LockTelemetrySnapshot>;
    pluginResolveSystemFileOpen?: (
        pluginId: string,
        path: string,
        mimeType?: string | null,
        siblings?: string[] | null
    ) => Promise<ResolvedSystemFileOpen>;
    pluginResolveSystemThumbnailToken?: (
        pluginId: string,
        path: string,
        size?: ThumbnailSizeBucket,
        preserveAnimation?: boolean
    ) => Promise<ResolvedSystemThumbnailToken>;
    pluginRevealLogsDirectory?: (pluginId: string) => Promise<null>;
    pluginSaveRawTextFile: (
        pluginId: string,
        relativePath: string,
        content: string,
        expectedRevision: string
    ) => Promise<RawTextFileDetail>;
    pluginSaveWorkspaceState?: (
        pluginId: string,
        version: number,
        data: unknown,
        expectedVaultEpoch?: number | null,
        requestOptions?: { keepalive?: boolean } | null
    ) => Promise<WorkspaceStateMutation>;
    pluginSecretStorageStatus?: (
        pluginId: string,
        scope?: PluginSecretScope | null
    ) => Promise<CredentialStorageStatus>;
    pluginSetSecret?: (
        pluginId: string,
        key: string,
        value: string,
        scope?: PluginSecretScope | null
    ) => Promise<CredentialStorageStatus>;
    pluginSetVaultFileTags?: (
        pluginId: string,
        relativePath: string,
        tags: string[]
    ) => Promise<VaultFileTagDetail>;
    pluginSettingsGet: (request: PluginSettingsGetRequest) => Promise<SettingsReadResult>;
    pluginSettingsRemove: (
        request: PluginSettingsRemoveRequest
    ) => Promise<SettingsScopeSnapshot>;
    pluginSettingsSet: (request: PluginSettingsSetRequest) => Promise<SettingsScopeSnapshot>;
    pluginSettingsSetBatch: (
        request: PluginSettingsSetBatchRequest
    ) => Promise<SettingsScopeSnapshot>;
    pluginSystemFsCancelJob?: (pluginId: string, jobId: string) => Promise<boolean>;
    pluginSystemFsCompressEntries?: (
        pluginId: string,
        paths: string[],
        targetArchivePath: string,
        options?: SystemCompressOptions | null
    ) => Promise<SystemFsEntry>;
    pluginSystemFsCopyEntries?: (
        pluginId: string,
        sourcePaths: string[],
        targetDir: string,
        options?: SystemTransferOptions | null
    ) => Promise<SystemFsBatchOutcome[]>;
    pluginSystemFsCreateDirectory?: (
        pluginId: string,
        parentPath: string,
        name: string
    ) => Promise<SystemFsEntry>;
    pluginSystemFsCreateFile?: (
        pluginId: string,
        parentPath: string,
        name: string
    ) => Promise<SystemFsEntry>;
    pluginSystemFsCreateSymlink?: (
        pluginId: string,
        parentPath: string,
        name: string,
        targetPath: string,
        options?: SystemCreateSymlinkOptions | null
    ) => Promise<SystemFsEntry>;
    pluginSystemFsDeletePermanently?: (
        pluginId: string,
        paths: string[],
        options?: SystemDeleteOptions | null
    ) => Promise<null>;
    pluginSystemFsEjectDevice?: (pluginId: string, deviceId: string) => Promise<null>;
    pluginSystemFsEmptyTrash?: (pluginId: string) => Promise<null>;
    pluginSystemFsExtractArchive?: (
        pluginId: string,
        archivePath: string,
        targetDir: string,
        options?: SystemExtractOptions | null
    ) => Promise<SystemFsExtractResult>;
    pluginSystemFsGetCapabilities?: (pluginId: string) => Promise<SystemFsCapabilities>;
    pluginSystemFsGetDiskSpace?: (pluginId: string, path: string) => Promise<SystemDiskSpace>;
    pluginSystemFsListDevices?: (pluginId: string) => Promise<SystemDeviceEntry[]>;
    pluginSystemFsListDirectory?: (
        pluginId: string,
        path: string,
        options?: SystemListDirectoryOptions | null
    ) => Promise<SystemDirListing>;
    pluginSystemFsListOpenWithApps?: (pluginId: string, path: string) => Promise<SystemAppInfo[]>;
    pluginSystemFsListPlaces?: (pluginId: string) => Promise<SystemPlaceEntry[]>;
    pluginSystemFsListRecents?: (
        pluginId: string,
        options?: SystemRecentsOptions | null
    ) => Promise<SystemFsEntry[]>;
    pluginSystemFsListTrash?: (pluginId: string) => Promise<SystemTrashEntry[]>;
    pluginSystemFsMeasureDirectorySize?: (
        pluginId: string,
        path: string,
        options?: SystemMeasureDirectorySizeOptions | null
    ) => Promise<SystemDirectorySize>;
    pluginSystemFsMountDevice?: (pluginId: string, deviceId: string) => Promise<SystemDeviceEntry>;
    pluginSystemFsMoveEntries?: (
        pluginId: string,
        sourcePaths: string[],
        targetDir: string,
        options?: SystemTransferOptions | null
    ) => Promise<SystemFsBatchOutcome[]>;
    pluginSystemFsOpenTerminal?: (pluginId: string, directoryPath: string) => Promise<null>;
    pluginSystemFsOpenWithApp?: (
        pluginId: string,
        path: string,
        appId?: string | null
    ) => Promise<null>;
    pluginSystemFsRenameEntry?: (
        pluginId: string,
        path: string,
        newName: string
    ) => Promise<SystemFsEntry>;
    pluginSystemFsRestoreTrashEntries?: (pluginId: string, ids: string[]) => Promise<null>;
    pluginSystemFsSearchDirectory?: (
        pluginId: string,
        rootPath: string,
        options?: SystemSearchOptions | null
    ) => Promise<SystemFsEntry[]>;
    pluginSystemFsSetDefaultApp?: (
        pluginId: string,
        path: string,
        appId: string
    ) => Promise<SystemDefaultAppResult>;
    pluginSystemFsSetExecutable?: (
        pluginId: string,
        path: string,
        executable: boolean
    ) => Promise<SystemFsEntry>;
    pluginSystemFsSetPermissions?: (
        pluginId: string,
        path: string,
        options: SystemSetPermissionsOptions
    ) => Promise<SystemFsEntry>;
    pluginSystemFsStatPath?: (pluginId: string, path: string) => Promise<SystemFsEntry>;
    pluginSystemFsTrashEntries?: (pluginId: string, paths: string[]) => Promise<string[]>;
    pluginSystemFsUnmountDevice?: (pluginId: string, deviceId: string) => Promise<null>;
    pluginSystemFsUnwatchDevices?: (pluginId: string, watchId: string) => Promise<boolean>;
    pluginSystemFsUnwatchDirectory?: (pluginId: string, watchId: string) => Promise<boolean>;
    pluginSystemFsWatchDevices?: (pluginId: string) => Promise<string | null>;
    pluginSystemFsWatchDirectory?: (pluginId: string, path: string) => Promise<string | null>;
    probeSystemFileGrantMedia?: (token: string) => Promise<MediaProbeReport>;
    probeVaultMedia?: (relativePath: string) => Promise<MediaProbeReport>;
    purgeDocumentHistory?: (request: PurgeDocumentHistoryRequest) => Promise<PurgeHistoryResult>;
    purgeVaultHistory?: () => Promise<PurgeHistoryResult>;
    queryVault: (query?: VaultQuery) => Promise<QueryResult>;
    readSystemFileGrantBase64?: (token: string) => Promise<SystemFileBinary>;
    readSystemFileGrantCompanionSubtitle?: (token: string) => Promise<SystemFileBinary | null>;
    readSystemFileRange?: (
        token: string,
        start: number,
        end: number,
        options?: TransportByteRangeOptions | null
    ) => Promise<TransportByteRangeResult | null>;
    readClipboardFingerprint?: () => Promise<OsClipboardFingerprint | null>;
    readClipboardSnapshot?: () => Promise<OsClipboardSnapshot | null>;
    readVaultFileBase64: (relativePath: string) => Promise<VaultBinaryFile>;
    readVaultFileRange?: (
        relativePath: string,
        start: number,
        end: number,
        options?: TransportByteRangeOptions | null
    ) => Promise<TransportByteRangeResult | null>;
    rebuildIndex: () => Promise<IndexStats>;
    reloadExternalPlugins: () => Promise<PluginDescriptor[]>;
    removeEntityField?: (request: RemoveEntityFieldRequest) => Promise<EntityMutationResult>;
    removeVaultFromList: (vaultId: string) => Promise<VaultRegistrySnapshot>;
    renameFolder: (oldRelativePath: string, newName: string) => Promise<RenamedFolder>;
    renameVault: (vaultId: string, newName: string) => Promise<VaultMutationResult>;
    repairIndex?: (forceRebuild?: boolean) => Promise<IndexRepairReport>;
    resetLockTelemetry?: () => Promise<LockTelemetrySnapshot>;
    resolveSyncConflict?: (
        request: ResolveSyncConflictRequest
    ) => Promise<ResolveSyncConflictResult>;
    restoreDocumentVersion?: (
        request: RestoreDocumentVersionRequest
    ) => Promise<RestoreDocumentVersionResult>;
    resolvePluginAssetUrl: (pluginId: string, assetPath: string) => string | null;
    resolveSandboxFrameUrl?: () => string | null;
    resolveSystemFileUrl?: (token: string) => string | null;
    resolveSystemMediaUrl?: (token: string) => string | null | Promise<string | null>;
    resolveSystemThumbnailUrl?: (token: string) => string | null;
    resolveVaultFileUrl: (relativePath: string) => string | null;
    resolveVaultMediaUrl?: (relativePath: string) => string | null | Promise<string | null>;
    resolveVaultThumbnailUrl?: (
        bucket: ThumbnailSizeBucket,
        relativePath: string
    ) => string | null;
    revealFileInExplorer: (relativePath: string) => Promise<null>;
    revealVaultInExplorer: (vaultId: string) => Promise<null>;
    revokeSystemFileGrant?: (token: string) => Promise<boolean>;
    stepSystemFileGrantSibling?: (
        token: string,
        offset: -1 | 1
    ) => Promise<ResolvedSystemFileOpen>;
    saveEntity: (
        file: NomFile,
        expectedRevision: string,
        changeGroupId?: string | null
    ) => Promise<EntityDetail>;
    /** Clear active native OS media session state (no-op in HTTP browser mode). */
    clearOsMediaSession?: () => Promise<null>;
    saveFile: (options?: FilePickerOptions) => Promise<string | null>;
    /** Register or clear an optional trace-level slow request observer. */
    setPerfTraceObserver?: (observer: TransportPerfTraceObserver | null) => void;
    setWindowFullscreen?: (fullscreen: boolean) => Promise<WindowState>;
    saveRawNom: (
        entityId: string,
        rawSource: string,
        expectedRevision: string
    ) => Promise<EntityDetail>;
    saveRawNomFile: (
        relativePath: string,
        rawSource: string,
        expectedRevision: string
    ) => Promise<RawNomSaveResult>;
    saveRawTextFile: (
        relativePath: string,
        content: string,
        expectedRevision: string
    ) => Promise<RawTextFileDetail>;
    saveShellWorkspaceState?: (
        version: number,
        data: unknown,
        expectedVaultEpoch?: number | null,
        requestOptions?: { keepalive?: boolean } | null
    ) => Promise<WorkspaceStateMutation>;
    saveWorkspaceStateBatch?: (
        update: WorkspaceStateBatchUpdate,
        requestOptions?: { keepalive?: boolean } | null
    ) => Promise<WorkspaceStateMutation>;
    setAllowExternalPlugins: (allowed: boolean) => Promise<PluginDescriptor[]>;
    setEntityField?: (request: SetEntityFieldRequest) => Promise<EntityMutationResult>;
    setFileHandler: (extension: string, handler: string) => Promise<FileHandlerPreference[]>;
    setGlobalWasmEnabled: (enabled: boolean) => Promise<PluginDescriptor[]>;
    setLinkHandler?: (target: LinkTargetKind, handler: string) => Promise<LinkHandlerPreference[]>;
    setPluginEnabled: (pluginId: string, enabled: boolean) => Promise<PluginDescriptor>;
    setPluginHostPermissions?: (
        pluginId: string,
        permissions: string[]
    ) => Promise<PluginDescriptor>;
    setPluginWasmApproval: (pluginId: string, approved: boolean) => Promise<PluginDescriptor>;
    setVaultFileTags?: (relativePath: string, tags: string[]) => Promise<VaultFileTagDetail>;
    setVaultPath: (rawPath: string) => Promise<RuntimeStatus>;
    settingsGet: (request: SettingsGetRequest) => Promise<SettingsReadResult>;
    settingsRemove: (request: SettingsRemoveRequest) => Promise<SettingsScopeSnapshot>;
    settingsResetScope: (request: SettingsResetScopeRequest) => Promise<SettingsScopeSnapshot>;
    settingsSet: (request: SettingsSetRequest) => Promise<SettingsScopeSnapshot>;
    settingsSetBatch: (request: SettingsSetBatchRequest) => Promise<SettingsScopeSnapshot>;
    startServer: () => Promise<ServerStatus>;
    startWindowDragging: () => Promise<null>;
    stopServer: () => Promise<ServerStatus>;
    subscribeEvents: (
        handler: (envelope: CoreEventEnvelope) => void,
        options?: SubscribeCoreEventsOptions
    ) => CoreEventSubscriptionDispose;
    subscribeExternalFileDrop?: (
        handler: (event: ExternalFileDropTransportEvent) => void
    ) => () => void;
    subscribeOsMediaSessionCommand?: (
        handler: (command: OsMediaSessionCommandEvent) => void
    ) => () => void;
    subscribeSystemFsJobProgress?: (
        handler: (event: SystemFsJobProgressTransportEvent) => void
    ) => () => void;
    subscribeWindowCloseRequested?: (handler: () => void) => () => void;
    subscribeWindowStateChanged?: (handler: (windowState: WindowState) => void) => () => void;
    testWebdavConnection?: (
        request?: TestWebDavConnectionRequest
    ) => Promise<WebDavConnectionTestResult>;
    toggleMaximizeWindow: () => Promise<WindowState>;
    triggerSync?: () => Promise<SyncCycleSummary>;
    trimMemory?: () => Promise<MemoryTrimReport>;
    updateBlock?: (request: UpdateBlockRequest) => Promise<EntityMutationResult>;
    /** Push active Media Link playback metadata and state to native OS media controls. */
    updateOsMediaSession?: (stateUpdate: OsMediaSessionUpdatePayload) => Promise<null>;
    validateRawNom: (
        rawSource: string,
        relativePath?: string | null
    ) => Promise<RawNomValidation>;
    writeClipboardFiles?: (paths: string[]) => Promise<boolean>;
    writeClipboardImage?: (pngBase64: string) => Promise<boolean>;
    writeClipboardText?: (text: string) => Promise<boolean>;
}

/** External OS media session command emitted over `stratomicon://media-session-command`. */
interface OsMediaSessionCommandEvent {
    action:
        | "next"
        | "pause"
        | "play"
        | "play_pause"
        | "previous"
        | "raise"
        | "seek_by"
        | "seek_to"
        | "stop";
    seconds?: number;
}

/** Sanitized playback metadata pushed from Media Link to native OS media session providers. */
interface OsMediaSessionUpdatePayload {
    canNext: boolean;
    canPrevious: boolean;
    canSeek: boolean;
    currentTimeSeconds: number;
    durationSeconds: number;
    kind: "audio" | "video";
    playbackRate: number;
    playing: boolean;
    subtitle: string;
    title: string;
}

/** Capability-scoped transport proxy exposed to UI plugins and file-handler Web Components. */
interface ScopedPluginTransport {
    appendBlock?: (request: AppendBlockRequest) => Promise<EntityMutationResult>;
    beginChangeGroup?: (request: BeginChangeGroupRequest) => Promise<ChangeGroupSummary>;
    captureWindowScreenshot?: () => Promise<WindowScreenshotCapture>;
    call: (command: string, argumentsObject?: Record<string, unknown>) => Promise<unknown>;
    cancelChangeGroup?: (
        changeGroupId: string,
        reason?: string | null
    ) => Promise<ChangeGroupSummary>;
    configureWebdavSync?: (request: ConfigureWebDavSyncRequest) => Promise<WebDavSyncConfig>;
    createBinaryVaultFile?: (relativePath: string, bytesBase64: string) => Promise<VaultFileEntry>;
    createEntity?: (request: CreateEntityRequest) => Promise<EntityDetail>;
    createFolder?: (relativePath: string) => Promise<string[]>;
    createRawTextFile?: (relativePath: string, content?: string) => Promise<RawTextFileDetail>;
    deleteBlock?: (request: DeleteBlockRequest) => Promise<EntityMutationResult>;
    deleteEntity?: (
        entityId: string,
        expectedRevision?: string | null,
        changeGroupId?: string | null
    ) => Promise<IndexStats>;
    finishChangeGroup?: (changeGroupId: string) => Promise<ChangeGroupSummary>;
    getActiveSchema?: () => Promise<ActiveSchema>;
    getChangeGroup?: (changeGroupId: string) => Promise<ChangeGroupSummary>;
    getEntity?: (entityId: string) => Promise<EntityDetail>;
    getHistorySnapshot?: (entryId: string) => Promise<HistorySnapshot>;
    getIndexHealth?: () => Promise<IndexHealthSnapshot>;
    getLinkGraph?: (request?: LinkGraphRequest) => Promise<LinkGraph>;
    getSyncConflict?: (conflictId: string) => Promise<SyncConflictDetail>;
    getSyncRulesFor?: (relativePath: string) => Promise<ResolvedSyncRules>;
    getSyncStatus?: () => Promise<SyncStatus>;
    getVaultSnapshot?: () => Promise<VaultSnapshot>;
    getWebdavSyncConfig?: () => Promise<WebDavSyncConfig>;
    hasEventStream?: boolean;
    insertBlockAfter?: (request: InsertBlockAfterRequest) => Promise<EntityMutationResult>;
    invokePluginCommand: (
        pluginId: string,
        command: string,
        payload?: Record<string, unknown>
    ) => Promise<unknown>;
    kind: "http" | "tauri" | string;
    listDocumentHistory?: (request?: ListDocumentHistoryRequest) => Promise<DocumentHistoryList>;
    listEntities?: (filter?: EntityFilter) => Promise<EntitySummary[]>;
    listEntitiesPage?: (filter?: EntityFilter) => Promise<EntityPage>;
    listFolders?: () => Promise<string[]>;
    listPlugins?: () => Promise<PluginDescriptor[]>;
    listSyncConflicts?: () => Promise<SyncConflictReport[]>;
    listVaultFiles?: () => Promise<VaultFileEntry[]>;
    listVaultFilesPage?: (filter?: VaultFileFilter) => Promise<VaultFilePage>;
    moveBlock?: (request: MoveBlockRequest) => Promise<EntityMutationResult>;
    moveEntity?: (
        entityId: string,
        newRelativePath: string,
        expectedRevision?: string | null,
        changeGroupId?: string | null
    ) => Promise<EntityDetail>;
    openFileExternally?: (relativePath: string) => Promise<null>;
    openVaultFile?: (relativePath: string, mimeType?: string | null) => Promise<OpenedVaultFile>;
    pluginBatchUpdateVaultFileTags: (
        pluginId: string,
        relativePaths: string[],
        addTags?: string[],
        removeTags?: string[]
    ) => Promise<BatchUpdateVaultFileTagsResult>;
    pluginClearLogs: (pluginId: string) => Promise<LogSnapshot>;
    pluginClearWorkspaceState?: (
        pluginId: string,
        expectedVaultEpoch?: number | null
    ) => Promise<WorkspaceStateMutation>;
    pluginCopyFolder: (
        pluginId: string,
        sourceRelativePath: string,
        targetRelativePath: string
    ) => Promise<CopiedFolder>;
    pluginCopyVaultFile: (
        pluginId: string,
        sourceRelativePath: string,
        targetRelativePath: string
    ) => Promise<VaultFileEntry>;
    pluginCreateBinaryVaultFile?: (
        pluginId: string,
        relativePath: string,
        bytesBase64?: string
    ) => Promise<VaultFileEntry>;
    pluginCreateRawTextFile: (
        pluginId: string,
        relativePath: string,
        content?: string
    ) => Promise<RawTextFileDetail>;
    pluginDeleteFolder: (
        pluginId: string,
        relativePath: string,
        recursive?: boolean
    ) => Promise<DeletedFolder>;
    pluginDeleteVaultFile: (
        pluginId: string,
        relativePath: string,
        expectedRevision?: string | null
    ) => Promise<IndexStats>;
    pluginGetLockTelemetry?: (pluginId: string) => Promise<LockTelemetrySnapshot>;
    pluginGetLogs: (pluginId: string) => Promise<LogSnapshot>;
    pluginGetLogsSince?: (pluginId: string, afterSeq?: number) => Promise<LogDeltaSnapshot>;
    pluginGetSyncRulesFor: (pluginId: string, relativePath: string) => Promise<ResolvedSyncRules>;
    pluginGetSystemThumbnail?: (
        pluginId: string,
        path: string,
        size?: ThumbnailSizeBucket,
        preserveAnimation?: boolean
    ) => Promise<ThumbnailResolution>;
    pluginGetVaultFileTags: (
        pluginId: string,
        relativePath: string
    ) => Promise<VaultFileTagDetail>;
    pluginGetVaultThumbnail?: (
        pluginId: string,
        relativePath: string,
        size?: ThumbnailSizeBucket
    ) => Promise<ThumbnailResolution>;
    pluginGetWorkspaceState?: (pluginId: string) => Promise<WorkspaceStateEntry | null>;
    pluginImportVaultFile?: (
        pluginId: string,
        sourcePath: string,
        targetRelativePath: string
    ) => Promise<VaultFileEntry>;
    pluginInspectSystemFilePreview?: (pluginId: string, path: string) => Promise<FilePreview>;
    pluginInspectVaultFilePreview?: (
        pluginId: string,
        relativePath: string
    ) => Promise<FilePreview>;
    pluginListLogFiles?: (pluginId: string) => Promise<LogFileSummary[]>;
    pluginListVaultFileTags: (
        pluginId: string,
        filter?: VaultFileTagFilter
    ) => Promise<VaultFileTagsListing>;
    pluginLogBatch?: (
        pluginId: string,
        entries: PluginLogBatchEntry[]
    ) => Promise<LogBatchRecordResponse>;
    pluginLogEvent: (
        pluginId: string,
        level: string,
        event: string,
        fields?: Record<string, unknown>,
        message?: string | null
    ) => Promise<LogRecordResponse>;
    pluginMoveFolder: (
        pluginId: string,
        oldRelativePath: string,
        newRelativePath: string
    ) => Promise<RenamedFolder>;
    pluginMoveVaultFile: (
        pluginId: string,
        oldRelativePath: string,
        newRelativePath: string,
        expectedRevision?: string | null
    ) => Promise<MovedVaultFile>;
    pluginProbeVaultMedia: (
        pluginId: string,
        relativePath: string
    ) => Promise<MediaProbeReport>;
    pluginReadLogFile?: (pluginId: string, fileName: string) => Promise<LogFileContent>;
    pluginReadVaultFileBase64: (pluginId: string, relativePath: string) => Promise<VaultBinaryFile>;
    pluginRenameFolder: (
        pluginId: string,
        oldRelativePath: string,
        newName: string
    ) => Promise<RenamedFolder>;
    pluginResetLockTelemetry?: (pluginId: string) => Promise<LockTelemetrySnapshot>;
    pluginResolveSystemFileOpen?: (
        pluginId: string,
        path: string,
        mimeType?: string | null,
        siblings?: string[] | null
    ) => Promise<ResolvedSystemFileOpen>;
    pluginResolveSystemThumbnailToken?: (
        pluginId: string,
        path: string,
        size?: ThumbnailSizeBucket,
        preserveAnimation?: boolean
    ) => Promise<ResolvedSystemThumbnailToken>;
    pluginRevealLogsDirectory?: (pluginId: string) => Promise<null>;
    pluginSaveRawTextFile: (
        pluginId: string,
        relativePath: string,
        content: string,
        expectedRevision: string
    ) => Promise<RawTextFileDetail>;
    pluginSaveWorkspaceState?: (
        pluginId: string,
        version: number,
        data: unknown,
        expectedVaultEpoch?: number | null,
        requestOptions?: { keepalive?: boolean } | null
    ) => Promise<WorkspaceStateMutation>;
    pluginSetVaultFileTags: (
        pluginId: string,
        relativePath: string,
        tags: string[]
    ) => Promise<VaultFileTagDetail>;
    pluginSettingsGet: (request: PluginSettingsGetRequest) => Promise<SettingsReadResult>;
    pluginSettingsRemove: (
        request: PluginSettingsRemoveRequest
    ) => Promise<SettingsScopeSnapshot>;
    pluginSettingsSet: (request: PluginSettingsSetRequest) => Promise<SettingsScopeSnapshot>;
    pluginSettingsSetBatch: (
        request: PluginSettingsSetBatchRequest
    ) => Promise<SettingsScopeSnapshot>;
    probeVaultMedia?: (relativePath: string) => Promise<MediaProbeReport>;
    queryVault?: (query?: VaultQuery) => Promise<QueryResult>;
    readVaultFileBase64?: (relativePath: string) => Promise<VaultBinaryFile>;
    readVaultFileRange?: (
        relativePath: string,
        start: number,
        end: number,
        options?: TransportByteRangeOptions | null
    ) => Promise<TransportByteRangeResult | null>;
    removeEntityField?: (request: RemoveEntityFieldRequest) => Promise<EntityMutationResult>;
    resolvePluginAssetUrl: (pluginId: string, assetPath: string) => string | null;
    resolveSyncConflict?: (
        request: ResolveSyncConflictRequest
    ) => Promise<ResolveSyncConflictResult>;
    resolveVaultFileUrl?: (relativePath: string) => string | null;
    resolveVaultMediaUrl?: (relativePath: string) => string | null | Promise<string | null>;
    resolveVaultThumbnailUrl?: (
        bucket: ThumbnailSizeBucket,
        relativePath: string
    ) => string | null;
    restoreDocumentVersion?: (
        request: RestoreDocumentVersionRequest
    ) => Promise<RestoreDocumentVersionResult>;
    revealFileInExplorer?: (relativePath: string) => Promise<null>;
    saveEntity?: (
        file: NomFile,
        expectedRevision: string,
        changeGroupId?: string | null
    ) => Promise<EntityDetail>;
    saveRawNom?: (
        entityId: string,
        rawSource: string,
        expectedRevision: string,
        changeGroupId?: string | null
    ) => Promise<EntityDetail>;
    saveRawNomFile?: (
        relativePath: string,
        rawSource: string,
        expectedRevision: string
    ) => Promise<RawNomSaveResult>;
    saveRawTextFile?: (
        relativePath: string,
        content: string,
        expectedRevision: string
    ) => Promise<RawTextFileDetail>;
    setEntityField?: (request: SetEntityFieldRequest) => Promise<EntityMutationResult>;
    testWebdavConnection?: (
        request?: TestWebDavConnectionRequest
    ) => Promise<WebDavConnectionTestResult>;
    triggerSync?: () => Promise<SyncCycleSummary>;
    updateBlock?: (request: UpdateBlockRequest) => Promise<EntityMutationResult>;
    validateRawNom?: (
        rawSource: string,
        relativePath?: string | null
    ) => Promise<RawNomValidation>;
}
