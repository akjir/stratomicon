// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Ambient TypeScript contracts for vault files, file handlers, sync rules,
 * external file drops, and desktop host filesystem (`context.systemFs`) APIs.
 */

/** Vault file tree entry DTO covering `.nom` and non-`.nom` files. */
interface VaultFileEntry {
    createdAtMs?: number | null;
    entityDirective: string | null;
    entityId: string | null;
    fileName: string;
    isHidden?: boolean;
    isNom: boolean;
    isSidecar?: boolean;
    mimeType?: string;
    modifiedAtMs?: number | null;
    relativePath: string;
    sizeBytes: number;
}

/** On-disk metadata source for vault image hierarchical tags. */
type FileTagSource = "embedded" | "none" | "sidecar";

/** Detailed hierarchical tag snapshot for one vault image file. */
interface VaultFileTagDetail {
    relativePath: string;
    sidecarPath: string | null;
    source: FileTagSource;
    tags: string[];
}

/** Filter parameters accepted by `listVaultFileTags` and `context.files.listVaultFileTags`. */
interface VaultFileTagFilter {
    folderPrefix?: string | null;
    includeUntagged?: boolean;
    tagPrefix?: string | null;
}

/** Indexed image tag summary row inside `VaultFileTagsListing`. */
interface VaultFileTagSummary {
    relativePath: string;
    sidecarPath: string | null;
    source: FileTagSource;
    tags: string[];
}

/** Rolled-up hierarchical tag count entry inside `VaultFileTagsListing`. */
interface VaultTagCount {
    count: number;
    key: string;
    tag: string;
}

/** Indexed vault image tags listing and rolled-up hierarchical counts. */
interface VaultFileTagsListing {
    files: VaultFileTagSummary[];
    indexStatus: IndexHealthStatus;
    tagCounts: VaultTagCount[];
}

/** Per-file failure item returned inside `BatchUpdateVaultFileTagsResult`. */
interface BatchFileTagFailure {
    code: string;
    message: string;
    relativePath: string;
}

/** Outcome returned after batch-updating tags across multiple vault images. */
interface BatchUpdateVaultFileTagsResult {
    failed: BatchFileTagFailure[];
    updated: VaultFileTagDetail[];
}

/** Filter and pagination parameters accepted by `listVaultFilesPage`. */
interface VaultFileFilter {
    cursor?: string | null;
    folderPrefix?: string | null;
    limit?: number | null;
    offset?: number | null;
    recursive?: boolean | null;
}

/** Paginated vault file listing DTO with deterministic continuation metadata. */
interface VaultFilePage {
    hasMore: boolean;
    items: VaultFileEntry[];
    limit: number;
    nextCursor: string | null;
    nextOffset: number | null;
    offset: number;
    totalCount: number;
}

/** Outcome DTO returned after recursively copying a folder inside the open vault. */
interface CopiedFolder {
    copiedEntityCount: number;
    copiedFileCount: number;
    folders: string[];
    indexStatus?: IndexHealthStatus;
    newRelativePath: string;
    oldRelativePath: string;
}

/** Outcome DTO returned after deleting a folder inside the open vault. */
interface DeletedFolder {
    deletedEntityCount: number;
    folders: string[];
    indexStatus?: IndexHealthStatus;
    relativePath: string;
}

/** OS well-known sidebar place or mount point DTO (`context.systemFs.listPlaces`). */
interface SystemPlaceEntry {
    availableBytes: number | null;
    busType: string | null;
    canEject: boolean;
    canUnmount: boolean;
    deviceId: string | null;
    freeBytes: number | null;
    fsType: string | null;
    icon: string;
    id: string;
    isReadOnly: boolean;
    isRemovable: boolean;
    kind: string;
    label: string;
    path: string;
    totalBytes: number | null;
    volumeLabel: string | null;
}

/** Disk space and mount filesystem metadata DTO (`context.systemFs.getDiskSpace`). */
interface SystemDiskSpace {
    availableBytes: number;
    freeBytes: number;
    fsType: string | null;
    isReadOnly: boolean;
    path: string;
    totalBytes: number;
}

/** Attached desktop storage or removable device DTO (`context.systemFs.listDevices`). */
interface SystemDeviceEntry {
    availableBytes: number | null;
    busType: string;
    canEject: boolean;
    canMount: boolean;
    canUnmount: boolean;
    deviceId: string;
    freeBytes: number | null;
    fsType: string | null;
    isMounted: boolean;
    isReadOnly: boolean;
    isRemovable: boolean;
    label: string;
    model: string | null;
    mountPath: string | null;
    totalBytes: number | null;
    volumeLabel: string | null;
}

/** OS filesystem entry metadata DTO (`context.systemFs`). */
interface SystemFsEntry {
    childCount: number | null;
    createdAtMs: number | null;
    extension: string;
    isDir: boolean;
    isExecutable: boolean;
    isHidden: boolean;
    isReadonly: boolean;
    isSymlink: boolean;
    mimeType: string;
    modifiedAtMs: number | null;
    name: string;
    path: string;
    permissionsMode: number | null;
    permissionsText: string | null;
    sizeBytes: number;
    symlinkTarget: string | null;
}

/** Recursive directory size measurement DTO (`context.systemFs.measureDirectorySize`). */
interface SystemDirectorySize {
    directoryCount: number;
    fileCount: number;
    path: string;
    sizeOnDiskBytes: number | null;
    symlinkCount: number;
    totalBytes: number;
    truncated: boolean;
    unreadableCount: number;
}

/** Directory listing response DTO (`context.systemFs.listDirectory`). */
interface SystemDirListing {
    entries: SystemFsEntry[];
    parentPath: string | null;
    path: string;
    truncated: boolean;
}

/** OS Trash / Recycle Bin entry DTO (`context.systemFs.listTrash`). */
interface SystemTrashEntry {
    deletedAtMs: number | null;
    id: string;
    isDir: boolean;
    name: string;
    originalPath: string;
    sizeBytes: number;
    trashPath: string;
}

/** OS installed application descriptor DTO (`context.systemFs.listOpenWithApps`). */
interface SystemAppInfo {
    id: string;
    isDefault: boolean;
    name: string;
}

/** Default OS application update result DTO (`context.systemFs.setDefaultApp`). */
interface SystemDefaultAppResult {
    id: string;
    isDefault: boolean;
    mimeType: string;
    name: string;
}

/** Platform and approval capability flags DTO (`context.systemFs.getCapabilities`). */
interface SystemFsCapabilities {
    canChmod: boolean;
    canCompress: boolean;
    canCreateSymlink: boolean;
    canDiskSpace: boolean;
    canEject: boolean;
    canExtract: boolean;
    canMountDevice: boolean;
    canOpenTerminal: boolean;
    canOpenWith: boolean;
    canRead: boolean;
    canReadDevices: boolean;
    canRecents: boolean;
    canSetDefaultApp: boolean;
    canTrash: boolean;
    canUnmount: boolean;
    canWatch: boolean;
    canWatchDevices: boolean;
    canWrite: boolean;
    pathSeparator: "/" | "\\";
    platform: string;
}

/** Per-item outcome DTO returned by `context.systemFs.moveEntries` and `copyEntries`. */
interface SystemFsBatchOutcome {
    destinationPath: string | null;
    errorCode: string | null;
    sourcePath: string;
    status: "error" | "ok" | "skipped" | string;
}

/** Options accepted by `context.systemFs.listDirectory`. */
interface SystemListDirectoryOptions {
    includeHidden?: boolean;
}

/** Options accepted by `context.systemFs.searchDirectory`. */
interface SystemSearchOptions {
    extensions?: string[];
    includeHidden?: boolean;
    jobId?: string;
    maxResults?: number;
    query?: string;
}

/** Options accepted by `context.systemFs.listRecents`. */
interface SystemRecentsOptions {
    limit?: number;
}

/** Options accepted by `context.systemFs.moveEntries` and `copyEntries`. */
interface SystemTransferOptions {
    conflictPolicy?: "fail" | "overwrite" | "rename" | "skip";
    jobId?: string;
}

/** Options accepted by `context.systemFs.deletePermanently`. */
interface SystemDeleteOptions {
    jobId?: string;
}

/** Canonical operation kind for tracked desktop System-FS jobs. */
type SystemFsJobOperation =
    | "compress"
    | "copy"
    | "delete"
    | "extract"
    | "measure"
    | "move"
    | "search"
    | "set_permissions";

/** Lifecycle phase for desktop System-FS job progress events. */
type SystemFsJobPhase = "cancelled" | "completed" | "failed" | "running" | "scanning";

/** Sanitized determinate or indeterminate job progress snapshot delivered to owning plugins. */
interface SystemFsJobProgress {
    bytesDone: number;
    bytesTotal: number | null;
    currentPath: string | null;
    errorCode: string | null;
    indeterminate: boolean;
    itemsDone: number;
    itemsTotal: number | null;
    jobId: string;
    operation: SystemFsJobOperation;
    phase: SystemFsJobPhase;
}

/** Host-side transport progress event carrying `pluginId` for strict per-plugin isolation. */
interface SystemFsJobProgressTransportEvent extends SystemFsJobProgress {
    pluginId: string;
}

/** Options accepted by `context.systemFs.compressEntries`. */
interface SystemCompressOptions {
    format?: "tar.gz" | "zip";
    jobId?: string;
}

/** Options accepted by `context.systemFs.createSymlink`. */
interface SystemCreateSymlinkOptions {
    targetKind?: "auto" | "directory" | "file" | null;
}

/** Options accepted by `context.systemFs.extractArchive`. */
interface SystemExtractOptions {
    conflictPolicy?: "fail" | "overwrite" | "rename" | "skip";
    format?: "tar" | "tar.gz" | "tgz" | "zip";
    jobId?: string;
    subfolderMode?: "always" | "auto" | "never";
}

/** Extraction summary DTO returned by `context.systemFs.extractArchive`. */
interface SystemFsExtractResult {
    destinationPath: string;
    entries: SystemFsEntry[];
    extractedDirs: number;
    extractedFiles: number;
    skippedEntries: number;
    totalBytes: number;
    truncated: boolean;
}

/** Options accepted by `context.systemFs.measureDirectorySize`. */
interface SystemMeasureDirectorySizeOptions {
    jobId?: string | null;
}

/** Options accepted by `context.systemFs.setPermissions`. */
interface SystemSetPermissionsOptions {
    fileMode?: number | null;
    jobId?: string | null;
    mode?: number | null;
    readonly?: boolean | null;
    recursive?: boolean;
}

/**
 * Permission-gated desktop host filesystem API exposed at `pluginContext.systemFs`.
 *
 * Optional methods are present strictly when the corresponding host permission is declared,
 * hash-approved, and supported by the active desktop transport (identical feature detection in
 * Core and sandboxed External iframes). `cancelJob` is bound whenever any of `system_fs:read`,
 * `system_fs:write`, or `system_fs:trash` is declared and approved.
 */
interface SystemFsHostApi {
    cancelJob?: (jobId: string) => Promise<boolean>;
    compressEntries?: (
        paths: string[],
        targetArchivePath: string,
        options?: SystemCompressOptions | null
    ) => Promise<SystemFsEntry>;
    copyEntries?: (
        sourcePaths: string[],
        targetDir: string,
        options?: SystemTransferOptions | null
    ) => Promise<SystemFsBatchOutcome[]>;
    createDirectory?: (parentPath: string, name: string) => Promise<SystemFsEntry>;
    createFile?: (parentPath: string, name: string) => Promise<SystemFsEntry>;
    createSymlink?: (
        parentPath: string,
        name: string,
        targetPath: string,
        options?: SystemCreateSymlinkOptions | null
    ) => Promise<SystemFsEntry>;
    deletePermanently?: (paths: string[], options?: SystemDeleteOptions | null) => Promise<null>;
    ejectDevice?: (deviceId: string) => Promise<null>;
    emptyTrash?: () => Promise<null>;
    extractArchive?: (
        archivePath: string,
        targetDir: string,
        options?: SystemExtractOptions | null
    ) => Promise<SystemFsExtractResult>;
    getCapabilities: () => Promise<SystemFsCapabilities>;
    getDiskSpace?: (path: string) => Promise<SystemDiskSpace>;
    listDevices?: () => Promise<SystemDeviceEntry[]>;
    listDirectory?: (
        path: string,
        options?: SystemListDirectoryOptions | null
    ) => Promise<SystemDirListing>;
    listOpenWithApps?: (path: string) => Promise<SystemAppInfo[]>;
    listPlaces?: () => Promise<SystemPlaceEntry[]>;
    listRecents?: (options?: SystemRecentsOptions | null) => Promise<SystemFsEntry[]>;
    listTrash?: () => Promise<SystemTrashEntry[]>;
    measureDirectorySize?: (
        path: string,
        options?: SystemMeasureDirectorySizeOptions | null
    ) => Promise<SystemDirectorySize>;
    mountDevice?: (deviceId: string) => Promise<SystemDeviceEntry>;
    moveEntries?: (
        sourcePaths: string[],
        targetDir: string,
        options?: SystemTransferOptions | null
    ) => Promise<SystemFsBatchOutcome[]>;
    onJobProgress?: (handler: (progress: SystemFsJobProgress) => void) => () => void;
    openTerminal?: (directoryPath: string) => Promise<null>;
    openWithApp?: (path: string, appId?: string | null) => Promise<null>;
    renameEntry?: (path: string, newName: string) => Promise<SystemFsEntry>;
    restoreTrashEntries?: (ids: string[]) => Promise<null>;
    searchDirectory?: (
        rootPath: string,
        options?: SystemSearchOptions | null
    ) => Promise<SystemFsEntry[]>;
    setDefaultApp?: (path: string, appId: string) => Promise<SystemDefaultAppResult>;
    setExecutable?: (path: string, executable: boolean) => Promise<SystemFsEntry>;
    setPermissions?: (
        path: string,
        options: SystemSetPermissionsOptions
    ) => Promise<SystemFsEntry>;
    statPath?: (path: string) => Promise<SystemFsEntry>;
    trashEntries?: (paths: string[]) => Promise<string[]>;
    unmountDevice?: (deviceId: string) => Promise<null>;
    unwatchDevices?: (watchId: string) => Promise<boolean>;
    unwatchDirectory?: (watchId: string) => Promise<boolean>;
    watchDevices?: () => Promise<string | null>;
    watchDirectory?: (path: string) => Promise<string | null>;
}

/** Normalized desktop OS external drag-and-drop payload from Tauri. */
interface ExternalFileDropTransportEvent {
    clientX: number;
    clientY: number;
    paths: string[];
    type: "drop" | "enter" | "leave" | "over";
}

/** Normalized desktop external drop payload delivered to Tile Window plugins. */
interface ExternalFileDropEvent {
    clientX: number;
    clientY: number;
    localX?: number;
    localY?: number;
    paths: string[];
    windowId: string | null;
}

/** Declarative synchronization rules declared in `plugin.nom`. */
interface SyncRuleSpec {
    memoryAuthority: string;
    onConflict: string;
    strategy: string;
    watchExternalChanges: string;
}

/** Declarative WASM `thumbnail_provider` manifest entry (`STRAT-PLUGIN`). */
interface ThumbnailProviderSpec {
    extensions: string[];
    id: string;
    mimeTypes: string[];
    priority: number;
    supportsSystemFiles: boolean;
    wasmCommand: string;
}

/** Discrete thumbnail size bucket (`sm`=64px, `md`=256px, `lg`=512px, `xl`=1024px). */
type ThumbnailSizeBucket = "lg" | "md" | "sm" | "xl";

/** Target descriptor accepted by `context.thumbnails` and `context.previews`. */
type ThumbnailTarget =
    | { kind: "system"; path: string }
    | { kind: "vault"; relativePath: string };

/** Options accepted by `context.thumbnails.request`. */
interface ThumbnailRequestOptions {
    cacheBustToken?: string | number | null;
    preserveAnimation?: boolean;
    signal?: AbortSignal | null;
    size?: ThumbnailSizeBucket;
    target: ThumbnailTarget;
}

/** Ready or unsupported wire RPC payload returned by `getVaultThumbnail` / `pluginGetSystemThumbnail`. */
type ThumbnailResolution =
    | {
          animated: boolean;
          bytesBase64: string;
          cacheHit: boolean;
          contentType: string;
          etag: string;
          height: number;
          providerId: string;
          sourceHeight: number | null;
          sourceWidth: number | null;
          status: "ready";
          width: number;
      }
    | {
          animated: boolean;
          mimeType: string;
          status: "unsupported";
      };

/** Ready or unsupported client result returned by `context.thumbnails.request`. */
type ThumbnailClientResult =
    | {
          animated: boolean;
          cacheHit: boolean;
          contentType: string;
          etag: string;
          height: number;
          providerId: string;
          release: () => void;
          sourceHeight: number | null;
          sourceWidth: number | null;
          status: "ready";
          url: string;
          width: number;
      }
    | {
          animated: boolean;
          mimeType: string;
          status: "unsupported";
      };

/** Desktop capability-token response returned by `pluginResolveSystemThumbnailToken`. */
type ResolvedSystemThumbnailToken =
    | {
          animated: boolean;
          cacheHit: boolean;
          contentType: string;
          etag: string;
          height: number;
          providerId: string;
          sourceHeight: number | null;
          sourceWidth: number | null;
          status: "ready";
          token: string;
          width: number;
      }
    | {
          animated: boolean;
          mimeType: string;
          status: "unsupported";
      }
    | {
          relativePath: string;
          status: "vault_file";
      };

/** Cache storage lifetime partition (`persistent` or session-ephemeral `temp`). */
type CacheScope = "persistent" | "temp";

/** Target scope accepted when clearing cache partitions (`persistent`, `temp`, or `all`). */
type CacheClearScope = "all" | "persistent" | "temp";

/** Summary returned by `clearCache` and `pluginCacheClear`. */
interface CacheClearReport {
    removedBytes: number;
    removedEntries: number;
    scope: CacheClearScope;
}

/** Outcome returned by `pluginCacheDelete`. */
interface CacheDeleteReport {
    deleted: boolean;
    key: string;
}

/** Full cached entry returned inside `CacheGetResponse`. */
interface CacheEntry {
    contentType: string;
    dataBase64: string;
    key: string;
    sizeBytes: number;
    updatedAtMs: number;
}

/** Lightweight header metadata returned by `pluginCachePut` and `pluginCacheList`. */
interface CacheEntryMeta {
    contentType: string;
    key: string;
    sizeBytes: number;
    updatedAtMs: number;
}

/** Envelope returned by `pluginCacheGet` (`entry: null` on miss). */
interface CacheGetResponse {
    entry: CacheEntry | null;
}

/** Metadata listing returned by `pluginCacheList`. */
interface CacheListResult {
    entries: CacheEntryMeta[];
    totalBytes: number;
}

/** Per-plugin cache usage breakdown inside `CacheStats`. */
interface PluginCachePartitionStats {
    persistentBytes: number;
    persistentEntries: number;
    pluginId: string;
    tempBytes: number;
    tempEntries: number;
}

/** Host-wide and active-vault cache disk telemetry returned by `getCacheStats`. */
interface CacheStats {
    persistentBytes: number;
    persistentEntries: number;
    persistentQuotaBytes: number;
    pluginPartitions: PluginCachePartitionStats[];
    tempBytes: number;
    tempEntries: number;
    vaultPersistentBytes: number;
    vaultPersistentEntries: number;
    vaultTempBytes: number;
    vaultTempEntries: number;
}

/** Isolated per-plugin cache disk usage telemetry returned by `pluginCacheStats`. */
interface PluginCacheStats {
    persistentBytes: number;
    persistentEntries: number;
    persistentQuotaBytes: number;
    pluginId: string;
    tempBytes: number;
    tempEntries: number;
    tempQuotaBytes: number;
}

/** Scope option accepted by `context.cache.get` and `context.cache.delete`. */
interface PluginCacheOptions {
    expectedVaultEpoch?: number | null;
    scope?: CacheScope;
}

/** Options accepted by `context.cache.put`. */
interface PluginCachePutOptions {
    contentType?: string | null;
    expectedVaultEpoch?: number | null;
    scope?: CacheScope;
}

/** Options accepted by `context.cache.list`. */
interface PluginCacheListOptions {
    prefix?: string | null;
    scope?: CacheScope;
}

/** Options accepted by `context.cache.clear`. */
interface PluginCacheClearOptions {
    expectedVaultEpoch?: number | null;
    scope?: CacheClearScope;
}

/** Capability-scoped, per-plugin isolated Cache API exposed at `context.cache`. */
interface PluginCacheApi {
    clear: (
        options?: PluginCacheClearOptions | CacheClearScope | null
    ) => Promise<CacheClearReport>;
    delete: (
        key: string,
        options?: PluginCacheOptions | CacheScope | null
    ) => Promise<CacheDeleteReport>;
    get: (
        key: string,
        options?: PluginCacheOptions | CacheScope | null
    ) => Promise<CacheEntry | null>;
    list: (
        options?: PluginCacheListOptions | CacheScope | null
    ) => Promise<CacheListResult>;
    put: (
        key: string,
        data: string | Uint8Array,
        options?: PluginCachePutOptions | CacheScope | null
    ) => Promise<CacheEntryMeta>;
    stats: () => Promise<PluginCacheStats>;
}

/** Observable disk usage statistics across both segregated thumbnail cache partitions. */
interface ThumbnailCacheStats {
    maxCacheBytes: number;
    systemBytes: number;
    systemEntries: number;
    totalBytes: number;
    totalEntries: number;
    vaultBytes: number;
    vaultEntries: number;
}

/** Summary returned by `clearThumbnailCache`. */
interface ThumbnailClearReport {
    removedBytes: number;
    removedEntries: number;
}

/** Semantic category of a Tier B structured `FilePreview`. */
type FilePreviewKind =
    | "archive"
    | "audio"
    | "binary"
    | "document"
    | "folder"
    | "image"
    | "pdf"
    | "text"
    | "video";

/** One metadata chip attached to a Tier B `FilePreview`. */
interface PreviewMetadataItem {
    key: string;
    label: string;
    value: string;
}

/** Structured pure-data Tier B preview returned by `context.previews.inspect`. */
interface FilePreview {
    animated: boolean;
    coverRelativePath: string | null;
    excerptLines: string[];
    fileName: string;
    height: number | null;
    kind: FilePreviewKind;
    metadata: PreviewMetadataItem[];
    mimeType: string;
    sizeBytes: number;
    thumbnailSupported: boolean;
    title: string;
    width: number | null;
}

/** Options accepted by `context.thumbnails.bindImage`. */
interface ThumbnailBindImageOptions {
    cacheBustToken?: string | number | null;
    lazy?: boolean;
    onError?: (error: unknown) => void;
    onLoaded?: (meta: {
        animated: boolean;
        cacheHit: boolean;
        contentType: string;
        etag: string;
        height: number;
        providerId: string;
        sourceHeight: number | null;
        sourceWidth: number | null;
        url: string;
        width: number;
    }) => void;
    onUnsupported?: (info: { animated: boolean; mimeType: string }) => void;
    preserveAnimation?: boolean;
    signal?: AbortSignal | null;
    size?: ThumbnailSizeBucket;
    target: ThumbnailTarget;
}

/** Lifecycle controller returned by `context.thumbnails.bindImage`. */
interface ThumbnailImageBinding {
    dispose: () => void;
    reload: (nextOptions?: Partial<ThumbnailBindImageOptions>) => void;
    restoreIfTrimmed: () => void;
    trimMemory: () => void;
}

/** Configuration options accepted by `context.thumbnails.createPool`. */
interface PluginThumbnailPoolOptions {
    maxConcurrent?: number;
    maxEntries?: number;
}

/** Scheduling options accepted by `PluginThumbnailPool.acquire`. */
interface PluginThumbnailPoolAcquireOptions {
    priority?: "high" | "low";
    signal?: AbortSignal | null;
}

/** Options accepted by `PluginThumbnailPool.prefetch`. */
interface PluginThumbnailPoolPrefetchOptions {
    signal?: AbortSignal | null;
}

/** Options accepted by `PluginThumbnailPool.bindImage`. */
interface PluginThumbnailPoolBindOptions {
    lazy?: boolean;
    onError?: ThumbnailBindImageOptions["onError"];
    onLoaded?: ThumbnailBindImageOptions["onLoaded"];
    onUnsupported?: ThumbnailBindImageOptions["onUnsupported"];
    priority?: "high" | "low";
    signal?: AbortSignal | null;
}

/** Pinned cache handle returned by `PluginThumbnailPool.acquire`. */
interface PluginThumbnailPoolHandle {
    readonly key: string;
    release: () => void;
    readonly result: Readonly<Extract<ThumbnailClientResult, { status: "ready" }>>;
    readonly url: string;
}

/** Frozen diagnostic counters returned by `PluginThumbnailPool.getStats`. */
interface PluginThumbnailPoolStats {
    readonly activeCount: number;
    readonly cacheSize: number;
    readonly maxConcurrent: number;
    readonly maxEntries: number;
    readonly pinnedCount: number;
    readonly queuedCount: number;
}

/** Bounded, singleflight, ref-counted LRU thumbnail pool returned by `context.thumbnails.createPool`. */
interface PluginThumbnailPool {
    acquire: (
        request: ThumbnailRequestOptions,
        options?: PluginThumbnailPoolAcquireOptions
    ) => Promise<Readonly<PluginThumbnailPoolHandle> | null>;
    bindImage: (
        imageElement: HTMLImageElement,
        request: ThumbnailRequestOptions | ThumbnailBindImageOptions,
        options?: PluginThumbnailPoolBindOptions
    ) => ThumbnailImageBinding;
    dispose: () => void;
    getStats: () => Readonly<PluginThumbnailPoolStats>;
    prefetch: (
        request: ThumbnailRequestOptions,
        options?: PluginThumbnailPoolPrefetchOptions
    ) => Promise<boolean>;
    trimMemory: () => void;
}

/** Central capability-scoped thumbnail API exposed at `context.thumbnails`. */
interface PluginThumbnailsApi {
    bindImage: (
        imageElement: HTMLImageElement,
        options: ThumbnailBindImageOptions
    ) => ThumbnailImageBinding;
    createPool: (poolOptions?: PluginThumbnailPoolOptions) => Readonly<PluginThumbnailPool>;
    request: (options: ThumbnailRequestOptions) => Promise<ThumbnailClientResult>;
    trimMemory: () => void;
}

/** Central capability-scoped Tier B structured preview API exposed at `context.previews`. */
interface PluginPreviewsApi {
    inspect: (request: { target: ThumbnailTarget } | ThumbnailTarget) => Promise<FilePreview>;
}

/** Isolation scope for a plugin-owned secret (`"vault"` default or `"device"`). */
type PluginSecretScope = "device" | "vault";

/** Optional scope selector accepted by `context.secrets` methods. */
interface PluginSecretOptions {
    scope?: PluginSecretScope;
}

/** Capability-scoped, per-plugin isolated secret storage API exposed at `context.secrets`. */
interface PluginSecretsApi {
    delete: (
        key: string,
        options?: PluginSecretOptions | PluginSecretScope | null
    ) => Promise<boolean>;
    get: (
        key: string,
        options?: PluginSecretOptions | PluginSecretScope | null
    ) => Promise<string | null>;
    getStorageStatus: (
        options?: PluginSecretOptions | PluginSecretScope | null
    ) => Promise<CredentialStorageStatus>;
    has: (
        key: string,
        options?: PluginSecretOptions | PluginSecretScope | null
    ) => Promise<boolean>;
    set: (
        key: string,
        value: string,
        options?: PluginSecretOptions | PluginSecretScope | null
    ) => Promise<CredentialStorageStatus>;
}

/** Effective resolved sync rules returned for a vault file path. */
interface ResolvedSyncRules {
    pluginId: string | null;
    rules: SyncRuleSpec;
}

/** Classification of a persistent multi-device synchronization conflict. */
type SyncConflictKind =
    | "binary_conflict"
    | "block_content_conflict"
    | "corrupt_remote_file"
    | "deletion_conflict"
    | "duplicate_entity_id"
    | "entity_mismatch"
    | "expired_tombstone"
    | "file_edit_delete_conflict"
    | "path_conflict"
    | "plugin_conflict"
    | "sync_generation_rollback";

/** Deterministic user-selected conflict resolution strategy. */
type SyncConflictResolutionStrategy =
    | "apply_manual_merge"
    | "keep_both"
    | "keep_local"
    | "keep_remote";

/** Per-block user selection when manually merging a `.nom` sync conflict. */
type SyncBlockMergeChoice = "delete" | "local" | "remote";

/** Per-block divergence classification inside a `.nom` sync conflict detail payload. */
type SyncConflictBlockStatus =
    | "added_both"
    | "deleted_locally_edited_remotely"
    | "edited_locally_deleted_remotely"
    | "modified_both"
    | "only_local"
    | "only_remote";

/** Persisted synchronization conflict summary report DTO. */
interface SyncConflictReport {
    baseExcerpt: string | null;
    baseRevision: string | null;
    blockIds: string[];
    conflictCopyPath: string | null;
    conflictId: string;
    detectedAt: string;
    detail: string;
    entityId: string | null;
    handlerId: string;
    kind: SyncConflictKind;
    localExcerpt: string | null;
    localPath: string | null;
    localRevision: string | null;
    relativePath: string;
    remoteEtag: string | null;
    remoteExcerpt: string | null;
    remotePath: string | null;
    remoteRevision: string | null;
}

/** Inspectable side snapshot (`base`, `local`, or `remote`) inside `SyncConflictDetail`. */
interface SyncConflictSideSnapshot {
    byteSize: number | null;
    exists: boolean;
    isBinary: boolean;
    path: string | null;
    revision: string | null;
    text: string | null;
    truncated: boolean;
}

/** Per-block diff record inside a `.nom` `SyncConflictDetail`. */
interface SyncConflictBlockDiff {
    baseText: string | null;
    blockId: string;
    directive: string | null;
    localDeletedAt: string | null;
    localModified: string | null;
    localText: string | null;
    remoteDeletedAt: string | null;
    remoteModified: string | null;
    remoteText: string | null;
    status: SyncConflictBlockStatus;
}

/** Detailed sync conflict inspection payload returned by `getSyncConflict`. */
interface SyncConflictDetail {
    allowedStrategies: SyncConflictResolutionStrategy[];
    base: SyncConflictSideSnapshot;
    blockDiffs: SyncConflictBlockDiff[];
    currentLocalExists: boolean;
    currentLocalRevision: string | null;
    isBinary: boolean;
    isNom: boolean;
    local: SyncConflictSideSnapshot;
    localChangedSinceDetection: boolean;
    remote: SyncConflictSideSnapshot;
    report: SyncConflictReport;
}

/** Request payload accepted by `resolveSyncConflict`. */
interface ResolveSyncConflictRequest {
    blockResolutions?: Record<string, SyncBlockMergeChoice> | null;
    conflictId: string;
    expectedRevision?: string | null;
    mergedContent?: string | null;
    strategy: SyncConflictResolutionStrategy;
}

/** Committed outcome returned by `resolveSyncConflict`. */
interface ResolveSyncConflictResult {
    conflictCopyPath: string | null;
    conflictId: string;
    entityId: string | null;
    indexStatus?: IndexHealthStatus;
    relativePath: string;
    remainingConflictCount: number;
    revision: string | null;
    strategy: SyncConflictResolutionStrategy;
}

/** Configured WebDAV synchronization trigger mode. */
type WebDavSyncMode = "interval" | "manual";

/** Non-secret discriminator for the active credential storage backend. */
type CredentialStorageBackend = "environment" | "os_keyring" | "session_memory";

/** Non-secret status metadata describing where credentials or plugin secrets are stored and whether fallback is active. */
interface CredentialStorageStatus {
    backend: CredentialStorageBackend;
    fallbackActive: boolean;
    fallbackReason: string | null;
    persistent: boolean;
}

/** Aggregate vault synchronization and WebDAV runtime status DTO returned by `getSyncStatus`. */
interface SyncStatus {
    baselineEntryCount: number;
    configured: boolean;
    credentialStorage?: CredentialStorageStatus;
    enabled: boolean;
    hasCredentials: boolean;
    lastError: string | null;
    lastSyncGeneration: number;
    lastSyncedAt: string | null;
    syncInProgress: boolean;
    syncIntervalSeconds: number;
    syncMode: WebDavSyncMode;
    unresolvedConflictCount: number;
}

/** Deterministic summary returned by one `triggerSync` cycle. */
interface SyncCycleSummary {
    conflicts: SyncConflictReport[];
    deferredLocalOcc: string[];
    deletedLocal: string[];
    deletedRemote: string[];
    merged: string[];
    movedLocal: string[];
    movedRemote: string[];
    pulled: string[];
    pushed: string[];
    unchanged: string[];
}

/** Sanitized vault-local WebDAV sync configuration DTO (never contains secrets). */
interface WebDavSyncConfig {
    allowInsecureLocalHttp: boolean;
    basePath: string;
    configured: boolean;
    credentialStorage?: CredentialStorageStatus;
    enabled: boolean;
    hasCredentials: boolean;
    syncIntervalSeconds: number;
    syncMode: WebDavSyncMode;
    url: string;
    username: string;
}

/** Request payload accepted by `configureWebdavSync`. */
interface ConfigureWebDavSyncRequest {
    allowInsecureLocalHttp?: boolean;
    basePath?: string;
    bearerToken?: string | null;
    clearCredentials?: boolean;
    enabled: boolean;
    password?: string | null;
    syncIntervalSeconds?: number;
    syncMode?: WebDavSyncMode;
    url: string;
    username?: string;
}

/** Optional unsaved override payload accepted by `testWebdavConnection`. */
interface TestWebDavConnectionRequest {
    allowInsecureLocalHttp?: boolean | null;
    basePath?: string | null;
    bearerToken?: string | null;
    password?: string | null;
    url?: string | null;
    username?: string | null;
}

/** Diagnostic outcome returned by `testWebdavConnection`. */
interface WebDavConnectionTestResult {
    baseCollectionExists: boolean;
    basePath: string;
    davHeader: string | null;
    endpointUrl: string;
    errorCode: string | null;
    httpStatus: number | null;
    latencyMs: number;
    message: string;
    ok: boolean;
}

/** Declarative file handler entry declared by a plugin manifest. */
interface FileHandlerSpec {
    extensions: string[];
    mimeTypes: string[];
    mode: string;
    priority: number;
    windowSlot?: string | null;
}

/** Active plugin file handler choice for a known file extension. */
interface FileHandlerPluginOption {
    handlerId: string;
    origin: string;
    pluginId: string;
    pluginName: string;
}

/** Local per-device file handling preference row DTO. */
interface FileHandlerPreference {
    availablePlugins: FileHandlerPluginOption[];
    configuredHandler: string | null;
    defaultPluginId: string | null;
    effectiveHandler: string;
    extension: string;
    isBinary: boolean;
}

/** Supported external link target categories routed through Shell link handlers. */
type LinkTargetKind = "local_path" | "url";

/** Declarative external link handler entry declared by a plugin manifest. */
interface LinkHandlerSpec {
    priority: number;
    targets: LinkTargetKind[];
    windowSlot: string;
}

/** Active plugin link handler choice for a link target (`url` or `local_path`). */
interface LinkHandlerPluginOption {
    handlerId: string;
    origin: string;
    pluginId: string;
    pluginName: string;
    windowSlot: string;
}

/** Local per-device external link handling preference row DTO. */
interface LinkHandlerPreference {
    availablePlugins: LinkHandlerPluginOption[];
    configuredHandler: string | null;
    defaultPluginId: string | null;
    effectiveHandler: string;
    target: LinkTargetKind;
}

/** Outcome DTO returned after moving or renaming any `.nom` or non-`.nom` vault file. */
interface MovedVaultFile {
    entity: EntityDetail | null;
    entityId: string | null;
    fileName: string;
    indexStatus?: IndexHealthStatus;
    isNom: boolean;
    newRelativePath: string;
    oldRelativePath: string;
    sizeBytes: number;
}

/** Classified `openVaultFile` DTO for malformed or duplicate-ID `.nom` files. */
interface OpenedInvalidNomFile {
    diagnostic: NomDiagnostic;
    fileName: string;
    kind: "invalid_nom";
    rawNom: string;
    relativePath: string;
    revision: string;
    sizeBytes: number;
    title: string;
}

/** Classified `openVaultFile` DTO for Layer-1-valid `.nom` entity files. */
interface OpenedNomEntityFile {
    detail: EntityDetail;
    kind: "nom_entity";
    relativePath: string;
}

/** Classified `openVaultFile` DTO for plugin-handled files. */
interface OpenedPluginHandledFile {
    fileName: string;
    handler: FileHandlerSpec;
    hasWasm: boolean;
    kind: "plugin_handled";
    pluginId: string;
    relativePath: string;
    sizeBytes: number;
    syncRules: ResolvedSyncRules;
    uiEntry: string | null;
    uiStyles: string | null;
    uiTagName: string | null;
    wasmEnabled: boolean;
}

/** Classified `openVaultFile` DTO for raw UTF-8 text files. */
interface OpenedRawTextFile {
    content: string;
    fileName: string;
    kind: "raw_text";
    relativePath: string;
    revision: string;
    sizeBytes: number;
    syncRules: ResolvedSyncRules;
}

/** Classified `openVaultFile` DTO for unsupported binary files. */
interface OpenedBinaryUnsupportedFile {
    detectedType: string;
    extension: string | null;
    fileName: string;
    folderPath: string;
    isKnownExtension: boolean;
    kind: "binary_unsupported";
    relativePath: string;
    sizeBytes: number;
    syncRules: ResolvedSyncRules;
}

/** Classified `openVaultFile` DTO for files configured to always open externally. */
interface OpenedExternalOpenFile {
    detectedType: string;
    extension: string | null;
    fileName: string;
    folderPath: string;
    kind: "external_open";
    relativePath: string;
    sizeBytes: number;
    syncRules: ResolvedSyncRules | null;
}

/** Classified vault file payload union returned by `openVaultFile`. */
type OpenedVaultFile =
    | OpenedBinaryUnsupportedFile
    | OpenedExternalOpenFile
    | OpenedInvalidNomFile
    | OpenedNomEntityFile
    | OpenedPluginHandledFile
    | OpenedRawTextFile;

/** Detail DTO returned after saving a plain-text non-`.nom` vault file. */
interface RawTextFileDetail {
    content: string;
    fileName: string;
    relativePath: string;
    revision: string;
    sizeBytes: number;
    syncRules: ResolvedSyncRules;
}

/** Outcome DTO returned after renaming a folder inside the open vault. */
interface RenamedFolder {
    folders: string[];
    indexStatus?: IndexHealthStatus;
    movedEntityCount: number;
    newRelativePath: string;
    oldRelativePath: string;
}

/** Broad media classification derived from probed container headers. */
type MediaProbeKind = "audio" | "image" | "unknown" | "video";

/** Technical metadata extracted for one video track inside a probed media container. */
interface MediaProbeVideoTrack {
    codecId: string;
    codecName: string;
    codecRfc6381: string | null;
    fpsX100: number | null;
    height: number | null;
    width: number | null;
}

/** Technical metadata extracted for one audio track inside a probed media container. */
interface MediaProbeAudioTrack {
    bitDepth: number | null;
    bitrateKbps: number | null;
    channels: number | null;
    codecId: string;
    codecName: string;
    codecRfc6381: string | null;
    sampleRateHz: number | null;
}

/** Header-only technical metadata extracted for a probed raster or vector image container. */
interface MediaProbeImageInfo {
    animated: boolean;
    bitDepth: number | null;
    colorSpace: string | null;
    compression: string | null;
    format: string;
    frameCountHint: number | null;
    hasAlpha: boolean | null;
    height: number | null;
    width: number | null;
}

/** Privacy-safe media and image container header probe report. */
interface MediaProbeReport {
    audioTracks: MediaProbeAudioTrack[];
    bitrateKbps: number | null;
    container: string;
    containerBrand: string | null;
    declaredMime: string;
    detectedMime: string | null;
    durationMs: number | null;
    extension: string;
    extensionMismatch: boolean;
    image: MediaProbeImageInfo | null;
    issues: string[];
    mediaKind: MediaProbeKind;
    moovPlacement: string | null;
    sizeBytes: number;
    subtitleTrackCount: number;
    videoTracks: MediaProbeVideoTrack[];
}

/** Base64-encoded binary vault file DTO for plugin previews. */
interface VaultBinaryFile {
    bytesBase64: string;
    fileName: string;
    mimeType: string;
    relativePath: string;
    revision: string;
    sizeBytes: number;
}

/** Classified out-of-vault or in-vault desktop file open resolution DTO. */
type ResolvedSystemFileOpen =
    | {
          absolutePath: string;
          fileName: string;
          kind: "external_open";
          mimeType: string;
      }
    | {
          displayPath: string;
          fileName: string;
          grantToken: string;
          kind: "plugin_handled";
          mimeType: string;
          pluginId: string;
          siblingCount?: number;
          siblingIndex?: number;
          sizeBytes: number;
          windowSlot: string;
      }
    | {
          kind: "unhandled";
      }
    | {
          kind: "vault_file";
          relativePath: string;
      };

/** Base64-encoded binary desktop system file payload scoped strictly to one capability grant. */
interface SystemFileBinary {
    bytesBase64: string;
    fileName: string;
    mimeType: string;
    sizeBytes: number;
}
