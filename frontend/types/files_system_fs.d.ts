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
    mimeType?: string;
    modifiedAtMs?: number | null;
    relativePath: string;
    sizeBytes: number;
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

/** Outcome DTO returned after deleting a folder inside the open vault. */
interface DeletedFolder {
    deletedEntityCount: number;
    folders: string[];
    indexStatus?: IndexHealthStatus;
    relativePath: string;
}

/** OS well-known sidebar place or mount point DTO (`context.systemFs.listPlaces`). */
interface SystemPlaceEntry {
    icon: string;
    id: string;
    kind: string;
    label: string;
    path: string;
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
    permissionsText: string | null;
    sizeBytes: number;
    symlinkTarget: string | null;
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

/** Platform and approval capability flags DTO (`context.systemFs.getCapabilities`). */
interface SystemFsCapabilities {
    canChmod: boolean;
    canCompress: boolean;
    canOpenTerminal: boolean;
    canOpenWith: boolean;
    canRead: boolean;
    canRecents: boolean;
    canTrash: boolean;
    canWatch: boolean;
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

/** Options accepted by `context.systemFs.compressEntries`. */
interface SystemCompressOptions {
    format?: "tar.gz" | "zip";
    jobId?: string;
}

/** Permission-gated desktop host filesystem API exposed at `pluginContext.systemFs`. */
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
    deletePermanently?: (paths: string[], options?: SystemDeleteOptions | null) => Promise<null>;
    emptyTrash?: () => Promise<null>;
    getCapabilities: () => Promise<SystemFsCapabilities>;
    listDirectory?: (
        path: string,
        options?: SystemListDirectoryOptions | null
    ) => Promise<SystemDirListing>;
    listOpenWithApps?: (path: string) => Promise<SystemAppInfo[]>;
    listPlaces?: () => Promise<SystemPlaceEntry[]>;
    listRecents?: (options?: SystemRecentsOptions | null) => Promise<SystemFsEntry[]>;
    listTrash?: () => Promise<SystemTrashEntry[]>;
    moveEntries?: (
        sourcePaths: string[],
        targetDir: string,
        options?: SystemTransferOptions | null
    ) => Promise<SystemFsBatchOutcome[]>;
    openTerminal?: (directoryPath: string) => Promise<null>;
    openWithApp?: (path: string, appId?: string | null) => Promise<null>;
    renameEntry?: (path: string, newName: string) => Promise<SystemFsEntry>;
    restoreTrashEntries?: (ids: string[]) => Promise<null>;
    searchDirectory?: (
        rootPath: string,
        options?: SystemSearchOptions | null
    ) => Promise<SystemFsEntry[]>;
    setExecutable?: (path: string, executable: boolean) => Promise<SystemFsEntry>;
    statPath?: (path: string) => Promise<SystemFsEntry>;
    trashEntries?: (paths: string[]) => Promise<null>;
    unwatchDirectory?: (watchId: string) => Promise<boolean>;
    watchDirectory?: (path: string) => Promise<string | null>;
}

/** Normalized desktop OS external drag-and-drop payload from Tauri. */
interface ExternalFileDropTransportEvent {
    clientX: number;
    clientY: number;
    paths: string[];
    type: "drop" | "enter" | "leave" | "over";
}

/** Normalized desktop external drop payload delivered to active Viewport plugins. */
interface ExternalFileDropEvent {
    clientX: number;
    clientY: number;
    paneId: ViewportPaneId;
    paths: string[];
}

/** Declarative synchronization rules declared in `plugin.nom`. */
interface SyncRuleSpec {
    memoryAuthority: string;
    onConflict: string;
    strategy: string;
    watchExternalChanges: string;
}

/** Effective resolved sync rules returned for a vault file path. */
interface ResolvedSyncRules {
    pluginId: string | null;
    rules: SyncRuleSpec;
}

/** Declarative file handler entry declared by a plugin manifest. */
interface FileHandlerSpec {
    extensions: string[];
    mimeTypes: string[];
    mode: string;
    priority: number;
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

/** Base64-encoded binary vault file DTO for plugin previews. */
interface VaultBinaryFile {
    bytesBase64: string;
    fileName: string;
    mimeType: string;
    relativePath: string;
    revision: string;
    sizeBytes: number;
}
