// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Shared declarative RPC argument builders, DTO normalizer bindings, clipboard text validation,
 * and plugin/vault URL builders shared between the Tauri IPC and HTTP transport adapters.
 */

import {
    validateClipboardFilePaths,
    validateClipboardImageBase64,
    validateClipboardText,
} from "./clipboard.js";
import {
    TransportError,
    encodeRelativePathSegments,
    normalizeLogFields,
    normalizePluginLogBatchEntries,
    validatePluginIdForUrl,
} from "./errors.js";
import {
    normalizeCacheClearReport,
    normalizeCacheDeleteReport,
    normalizeCacheEntryMeta,
    normalizeCacheGetResponse,
    normalizeCacheList,
    normalizeCacheStats,
    normalizePluginCacheStats,
} from "./norm_cache.js";
import { normalizeMediaProbeReport } from "./norm_media_probe.js";
import {
    normalizeActiveSchema,
    normalizeChangeGroupSummary,
    normalizeDocumentHistoryList,
    normalizeEntityDetail,
    normalizeEntityList,
    normalizeEntityMutationResult,
    normalizeEntityPage,
    normalizeHistorySnapshot,
    normalizeIndexHealthSnapshot,
    normalizeIndexRepairReport,
    normalizeIndexStats,
    normalizeLinkGraph,
    normalizePurgeHistoryResult,
    normalizeRawNomSaveResult,
    normalizeRawNomValidation,
    normalizeRestoreDocumentVersionResult,
} from "./norm_nom.js";
import {
    normalizeLockTelemetrySnapshot,
    normalizeLogBatchRecordResponse,
    normalizeLogDeltaSnapshot,
    normalizeLogFileContent,
    normalizeLogFileList,
    normalizeLogRecordResponse,
    normalizeLogSnapshot,
    normalizeMemoryTrimReport,
    normalizePluginDescriptor,
    normalizePluginList,
    normalizeRuntimeStatus,
    normalizeServerStatus,
    normalizeSettingsReadResult,
    normalizeSettingsScopeSnapshot,
    normalizeSettingsSnapshot,
    normalizeWorkspaceStateEntry,
    normalizeWorkspaceStateMutation,
    normalizeWorkspaceStateSnapshot,
} from "./norm_platform.js";
import { normalizeQueryResult } from "./norm_query.js";
import {
    normalizeResolveSyncConflictResult,
    normalizeSyncConflictDetail,
    normalizeSyncConflictList,
    normalizeSyncCycleSummary,
    normalizeSyncStatus,
    normalizeWebdavConnectionTestResult,
    normalizeWebdavSyncConfig,
} from "./norm_sync.js";
import {
    normalizeFilePreview,
    normalizeThumbnailCacheStats,
    normalizeThumbnailClearReport,
    normalizeThumbnailResolution,
} from "./norm_thumbnails.js";
import {
    normalizeBatchUpdateVaultFileTagsResult,
    normalizeCopiedFolder,
    normalizeDeletedFolder,
    normalizeFileHandlerList,
    normalizeFolderList,
    normalizeLinkHandlerList,
    normalizeMovedVaultFile,
    normalizeOpenedVaultFile,
    normalizeRawTextFileDetail,
    normalizeRenamedFolder,
    normalizeSyncRules,
    normalizeVaultBinaryFile,
    normalizeVaultFileEntry,
    normalizeVaultFileList,
    normalizeVaultFilePage,
    normalizeVaultFileTagDetail,
    normalizeVaultFileTagsListing,
    normalizeVaultMutationResult,
    normalizeVaultRegistrySnapshot,
    normalizeVaultSnapshot,
} from "./norm_vault_files.js";

const DEFAULT_BYTE_RANGE_TIMEOUT_MS = 10_000;
const MAX_BOUNDED_BYTE_RANGE_BYTES = 2 * 1024 * 1024;
const MEDIA_STREAM_ORIGIN_PATTERN =
    /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/media\/[0-9A-Za-z]{44}$/;
/** @type {() => null} */
const NORMALIZE_NULL = () => null;
/** @type {(request: unknown) => Record<string, unknown>} */
const PASS_PLAIN_REQUEST = (request) =>
    typeof request === "object" && request !== null && !Array.isArray(request)
        ? /** @type {Record<string, unknown>} */ (request)
        : {};

/**
 * Declarative argument-coercion and response-normalization contracts for all RPC methods
 * shared verbatim across Tauri IPC and HTTP transport adapters.
 * @type {Readonly<Record<string, { buildArgs?: (...args: Array<any>) => any, getRequestOptions?: (...args: Array<any>) => { keepalive?: boolean } | null, normalize?: (payload: unknown, transportKind: string) => unknown }>>}
 */
const SHARED_RPC_SPECS = Object.freeze({
    appendBlock: {
        buildArgs: (request) => ({ request }),
        normalize: normalizeEntityMutationResult,
    },
    batchUpdateVaultFileTags: {
        buildArgs: (relativePaths, addTags = [], removeTags = []) => ({
            addTags: Array.isArray(addTags) ? addTags : [],
            relativePaths: Array.isArray(relativePaths) ? relativePaths : [],
            removeTags: Array.isArray(removeTags) ? removeTags : [],
        }),
        normalize: normalizeBatchUpdateVaultFileTagsResult,
    },
    beginChangeGroup: {
        buildArgs: (request) => ({ request }),
        normalize: normalizeChangeGroupSummary,
    },
    cancelChangeGroup: {
        buildArgs: (changeGroupId, reason = null) => ({ changeGroupId, reason }),
        normalize: normalizeChangeGroupSummary,
    },
    clearCache: {
        buildArgs: (scope = "persistent", vaultOnly = false) => ({
            scope,
            vaultOnly: Boolean(vaultOnly),
        }),
        normalize: normalizeCacheClearReport,
    },
    clearLogs: { normalize: normalizeLogSnapshot },
    clearThumbnailCache: { normalize: normalizeThumbnailClearReport },
    clearWorkspaceState: { normalize: normalizeWorkspaceStateMutation },
    closeVault: { normalize: normalizeRuntimeStatus },
    configureWebdavSync: {
        buildArgs: (request) => ({ request }),
        normalize: normalizeWebdavSyncConfig,
    },
    copyFolder: {
        buildArgs: (sourceRelativePath, targetRelativePath) => ({
            sourceRelativePath,
            targetRelativePath,
        }),
        normalize: normalizeCopiedFolder,
    },
    copyVaultFile: {
        buildArgs: (sourceRelativePath, targetRelativePath) => ({
            sourceRelativePath,
            targetRelativePath,
        }),
        normalize: normalizeVaultFileEntry,
    },
    createBinaryVaultFile: {
        buildArgs: (relativePath, bytesBase64) => ({ bytesBase64, relativePath }),
        normalize: normalizeVaultFileEntry,
    },
    createEntity: {
        buildArgs: (request) => ({ request }),
        normalize: normalizeEntityDetail,
    },
    createFolder: {
        buildArgs: (relativePath) => ({ relativePath }),
        normalize: normalizeFolderList,
    },
    createRawTextFile: {
        buildArgs: (relativePath, content = "") => ({ content, relativePath }),
        normalize: normalizeRawTextFileDetail,
    },
    createVault: {
        buildArgs: (parentPath, vaultName, seedIfEmpty = false) => ({
            parentPath,
            seedIfEmpty: Boolean(seedIfEmpty),
            vaultName,
        }),
        normalize: normalizeVaultMutationResult,
    },
    deleteBlock: {
        buildArgs: (request) => ({ request }),
        normalize: normalizeEntityMutationResult,
    },
    deleteEntity: {
        buildArgs: (entityId, expectedRevision = null) => ({ entityId, expectedRevision }),
        normalize: normalizeIndexStats,
    },
    deleteFolder: {
        buildArgs: (relativePath, recursive = false) => ({
            recursive: Boolean(recursive),
            relativePath,
        }),
        normalize: normalizeDeletedFolder,
    },
    deleteVaultFile: {
        buildArgs: (relativePath, expectedRevision = null) => ({
            expectedRevision,
            relativePath,
        }),
        normalize: normalizeIndexStats,
    },
    finishChangeGroup: {
        buildArgs: (changeGroupId) => ({ changeGroupId }),
        normalize: normalizeChangeGroupSummary,
    },
    getActiveSchema: { normalize: normalizeActiveSchema },
    getCacheStats: { normalize: normalizeCacheStats },
    getChangeGroup: {
        buildArgs: (changeGroupId) => ({ changeGroupId }),
        normalize: normalizeChangeGroupSummary,
    },
    getEntity: {
        buildArgs: (entityId) => ({ entityId }),
        normalize: normalizeEntityDetail,
    },
    getHistorySnapshot: {
        buildArgs: (entryId) => ({ entryId }),
        normalize: normalizeHistorySnapshot,
    },
    getIndexHealth: { normalize: normalizeIndexHealthSnapshot },
    getLinkGraph: {
        buildArgs: (request = {}) => ({ request }),
        normalize: normalizeLinkGraph,
    },
    getLockTelemetry: { normalize: normalizeLockTelemetrySnapshot },
    getLogs: { normalize: normalizeLogSnapshot },
    getRuntimeStatus: { normalize: normalizeRuntimeStatus },
    getServerStatus: { normalize: normalizeServerStatus },
    getSettings: { normalize: normalizeSettingsSnapshot },
    getSyncConflict: {
        buildArgs: (conflictId) => ({ conflictId }),
        normalize: normalizeSyncConflictDetail,
    },
    getSyncRulesFor: {
        buildArgs: (relativePath) => ({ relativePath }),
        normalize: normalizeSyncRules,
    },
    getSyncStatus: { normalize: normalizeSyncStatus },
    getThumbnailCacheStats: { normalize: normalizeThumbnailCacheStats },
    getVaultFileTags: {
        buildArgs: (relativePath) => ({ relativePath }),
        normalize: normalizeVaultFileTagDetail,
    },
    getVaultSnapshot: { normalize: normalizeVaultSnapshot },
    getVaultThumbnail: {
        buildArgs: (relativePath, size) => ({ relativePath, size }),
        normalize: normalizeThumbnailResolution,
    },
    getWebdavSyncConfig: { normalize: normalizeWebdavSyncConfig },
    getWorkspaceState: { normalize: normalizeWorkspaceStateSnapshot },
    insertBlockAfter: {
        buildArgs: (request) => ({ request }),
        normalize: normalizeEntityMutationResult,
    },
    inspectVaultFilePreview: {
        buildArgs: (relativePath) => ({ relativePath }),
        normalize: normalizeFilePreview,
    },
    invokePluginCommand: {
        buildArgs: (pluginId, command, payload = {}) => ({ command, payload, pluginId }),
    },
    listDocumentHistory: {
        buildArgs: (request = {}) => ({ request }),
        normalize: normalizeDocumentHistoryList,
    },
    listEntities: {
        buildArgs: (filter = {}) => ({ filter }),
        normalize: normalizeEntityList,
    },
    listEntitiesPage: {
        buildArgs: (filter = {}) => ({ filter }),
        normalize: normalizeEntityPage,
    },
    listFileHandlers: { normalize: normalizeFileHandlerList },
    listFolders: { normalize: normalizeFolderList },
    listLinkHandlers: { normalize: normalizeLinkHandlerList },
    listPlugins: { normalize: normalizePluginList },
    listSyncConflicts: { normalize: normalizeSyncConflictList },
    listVaultFileTags: {
        buildArgs: (filter = {}) => ({ filter }),
        normalize: normalizeVaultFileTagsListing,
    },
    listVaultFiles: { normalize: normalizeVaultFileList },
    listVaultFilesPage: {
        buildArgs: (filter = {}) => ({ filter }),
        normalize: normalizeVaultFilePage,
    },
    listVaults: { normalize: normalizeVaultRegistrySnapshot },
    logEvent: {
        buildArgs: (level, subsystem, event, fields = {}, message = null) => ({
            event,
            fields: normalizeLogFields(fields),
            level,
            message,
            subsystem,
        }),
        normalize: normalizeLogRecordResponse,
    },
    moveBlock: {
        buildArgs: (request) => ({ request }),
        normalize: normalizeEntityMutationResult,
    },
    moveEntity: {
        buildArgs: (entityId, newRelativePath, expectedRevision = null) => ({
            entityId,
            expectedRevision,
            newRelativePath,
        }),
        normalize: normalizeEntityDetail,
    },
    moveFolder: {
        buildArgs: (oldRelativePath, newRelativePath) => ({ newRelativePath, oldRelativePath }),
        normalize: normalizeRenamedFolder,
    },
    moveVault: {
        buildArgs: (vaultId, newParentPath) => ({ newParentPath, vaultId }),
        normalize: normalizeVaultMutationResult,
    },
    moveVaultFile: {
        buildArgs: (oldRelativePath, newRelativePath, expectedRevision = null) => ({
            expectedRevision,
            newRelativePath,
            oldRelativePath,
        }),
        normalize: normalizeMovedVaultFile,
    },
    openFileExternally: {
        buildArgs: (relativePath) => ({ relativePath }),
        normalize: NORMALIZE_NULL,
    },
    openVault: {
        buildArgs: (rawPath = null, seedIfEmpty = true, mustExist = false) => ({
            mustExist: Boolean(mustExist),
            rawPath,
            seedIfEmpty,
        }),
        normalize: normalizeVaultSnapshot,
    },
    openVaultFile: {
        buildArgs: (relativePath, mimeType = null) => ({ mimeType, relativePath }),
        normalize: normalizeOpenedVaultFile,
    },
    pluginBatchUpdateVaultFileTags: {
        buildArgs: (pluginId, relativePaths, addTags = [], removeTags = []) => ({
            addTags: Array.isArray(addTags) ? addTags : [],
            pluginId,
            relativePaths: Array.isArray(relativePaths) ? relativePaths : [],
            removeTags: Array.isArray(removeTags) ? removeTags : [],
        }),
        normalize: normalizeBatchUpdateVaultFileTagsResult,
    },
    pluginCacheClear: {
        buildArgs: (pluginId, scope = "persistent", expectedVaultEpoch = null) => ({
            expectedVaultEpoch,
            pluginId,
            scope,
        }),
        normalize: normalizeCacheClearReport,
    },
    pluginCacheDelete: {
        buildArgs: (pluginId, scope, key, expectedVaultEpoch = null) => ({
            expectedVaultEpoch,
            key,
            pluginId,
            scope,
        }),
        normalize: normalizeCacheDeleteReport,
    },
    pluginCacheGet: {
        buildArgs: (pluginId, scope, key) => ({ key, pluginId, scope }),
        normalize: normalizeCacheGetResponse,
    },
    pluginCacheList: {
        buildArgs: (pluginId, scope, prefix = null) => ({ pluginId, prefix, scope }),
        normalize: normalizeCacheList,
    },
    pluginCachePut: {
        buildArgs: (
            pluginId,
            scope,
            key,
            dataBase64,
            contentType = null,
            expectedVaultEpoch = null
        ) => ({
            contentType,
            dataBase64,
            expectedVaultEpoch,
            key,
            pluginId,
            scope,
        }),
        normalize: normalizeCacheEntryMeta,
    },
    pluginCacheStats: {
        buildArgs: (pluginId) => ({ pluginId }),
        normalize: normalizePluginCacheStats,
    },
    pluginClearLogs: {
        buildArgs: (pluginId) => ({ pluginId }),
        normalize: normalizeLogSnapshot,
    },
    pluginClearWorkspaceState: {
        buildArgs: (pluginId, expectedVaultEpoch = null) => ({ expectedVaultEpoch, pluginId }),
        normalize: normalizeWorkspaceStateMutation,
    },
    pluginCopyFolder: {
        buildArgs: (pluginId, sourceRelativePath, targetRelativePath) => ({
            pluginId,
            sourceRelativePath,
            targetRelativePath,
        }),
        normalize: normalizeCopiedFolder,
    },
    pluginCopyVaultFile: {
        buildArgs: (pluginId, sourceRelativePath, targetRelativePath) => ({
            pluginId,
            sourceRelativePath,
            targetRelativePath,
        }),
        normalize: normalizeVaultFileEntry,
    },
    pluginCreateBinaryVaultFile: {
        buildArgs: (pluginId, relativePath, bytesBase64) => ({
            bytesBase64,
            pluginId,
            relativePath,
        }),
        normalize: normalizeVaultFileEntry,
    },
    pluginCreateRawTextFile: {
        buildArgs: (pluginId, relativePath, content = "") => ({
            content,
            pluginId,
            relativePath,
        }),
        normalize: normalizeRawTextFileDetail,
    },
    pluginDeleteFolder: {
        buildArgs: (pluginId, relativePath, recursive = false) => ({
            pluginId,
            recursive: Boolean(recursive),
            relativePath,
        }),
        normalize: normalizeDeletedFolder,
    },
    pluginDeleteVaultFile: {
        buildArgs: (pluginId, relativePath, expectedRevision = null) => ({
            expectedRevision,
            pluginId,
            relativePath,
        }),
        normalize: normalizeIndexStats,
    },
    pluginGetLockTelemetry: {
        buildArgs: (pluginId) => ({ pluginId }),
        normalize: normalizeLockTelemetrySnapshot,
    },
    pluginGetLogs: {
        buildArgs: (pluginId) => ({ pluginId }),
        normalize: normalizeLogSnapshot,
    },
    pluginGetLogsSince: {
        buildArgs: (pluginId, afterSeq = 0) => ({
            afterSeq: Number.isSafeInteger(afterSeq) && afterSeq >= 0 ? afterSeq : 0,
            pluginId,
        }),
        normalize: normalizeLogDeltaSnapshot,
    },
    pluginGetSyncRulesFor: {
        buildArgs: (pluginId, relativePath) => ({ pluginId, relativePath }),
        normalize: normalizeSyncRules,
    },
    pluginGetVaultFileTags: {
        buildArgs: (pluginId, relativePath) => ({ pluginId, relativePath }),
        normalize: normalizeVaultFileTagDetail,
    },
    pluginGetVaultThumbnail: {
        buildArgs: (pluginId, relativePath, size) => ({ pluginId, relativePath, size }),
        normalize: normalizeThumbnailResolution,
    },
    pluginGetWorkspaceState: {
        buildArgs: (pluginId) => ({ pluginId }),
        normalize: normalizeWorkspaceStateEntry,
    },
    pluginInspectVaultFilePreview: {
        buildArgs: (pluginId, relativePath) => ({ pluginId, relativePath }),
        normalize: normalizeFilePreview,
    },
    pluginListLogFiles: {
        buildArgs: (pluginId) => ({ pluginId }),
        normalize: normalizeLogFileList,
    },
    pluginListVaultFileTags: {
        buildArgs: (pluginId, filter = {}) => ({ filter, pluginId }),
        normalize: normalizeVaultFileTagsListing,
    },
    pluginLogBatch: {
        buildArgs: (pluginId, entries = []) => ({
            entries: normalizePluginLogBatchEntries(entries),
            pluginId,
        }),
        normalize: normalizeLogBatchRecordResponse,
    },
    pluginLogEvent: {
        buildArgs: (pluginId, level, event, fields = {}, message = null) => ({
            event,
            fields: normalizeLogFields(fields),
            level,
            message,
            pluginId,
        }),
        normalize: normalizeLogRecordResponse,
    },
    pluginMoveFolder: {
        buildArgs: (pluginId, oldRelativePath, newRelativePath) => ({
            newRelativePath,
            oldRelativePath,
            pluginId,
        }),
        normalize: normalizeRenamedFolder,
    },
    pluginMoveVaultFile: {
        buildArgs: (pluginId, oldRelativePath, newRelativePath, expectedRevision = null) => ({
            expectedRevision,
            newRelativePath,
            oldRelativePath,
            pluginId,
        }),
        normalize: normalizeMovedVaultFile,
    },
    pluginProbeVaultMedia: {
        buildArgs: (pluginId, relativePath) => ({ pluginId, relativePath }),
        normalize: normalizeMediaProbeReport,
    },
    pluginReadLogFile: {
        buildArgs: (pluginId, fileName) => ({ fileName, pluginId }),
        normalize: normalizeLogFileContent,
    },
    pluginReadVaultFileBase64: {
        buildArgs: (pluginId, relativePath) => ({ pluginId, relativePath }),
        normalize: normalizeVaultBinaryFile,
    },
    pluginRenameFolder: {
        buildArgs: (pluginId, oldRelativePath, newName) => ({
            newName,
            oldRelativePath,
            pluginId,
        }),
        normalize: normalizeRenamedFolder,
    },
    pluginResetLockTelemetry: {
        buildArgs: (pluginId) => ({ pluginId }),
        normalize: normalizeLockTelemetrySnapshot,
    },
    pluginRevealLogsDirectory: {
        buildArgs: (pluginId) => ({ pluginId }),
        normalize: NORMALIZE_NULL,
    },
    pluginSaveRawTextFile: {
        buildArgs: (pluginId, relativePath, content, expectedRevision) => ({
            content,
            expectedRevision,
            pluginId,
            relativePath,
        }),
        normalize: normalizeRawTextFileDetail,
    },
    pluginSaveWorkspaceState: {
        buildArgs: (pluginId, version, data, expectedVaultEpoch = null) => ({
            data,
            expectedVaultEpoch,
            pluginId,
            version,
        }),
        getRequestOptions: (
            _pluginId,
            _version,
            _data,
            _expectedVaultEpoch = null,
            requestOptions = null
        ) => requestOptions,
        normalize: normalizeWorkspaceStateMutation,
    },
    pluginSetVaultFileTags: {
        buildArgs: (pluginId, relativePath, tags = []) => ({
            pluginId,
            relativePath,
            tags: Array.isArray(tags) ? tags : [],
        }),
        normalize: normalizeVaultFileTagDetail,
    },
    pluginSettingsGet: {
        buildArgs: PASS_PLAIN_REQUEST,
        normalize: normalizeSettingsReadResult,
    },
    pluginSettingsRemove: {
        buildArgs: PASS_PLAIN_REQUEST,
        normalize: normalizeSettingsScopeSnapshot,
    },
    pluginSettingsSet: {
        buildArgs: PASS_PLAIN_REQUEST,
        normalize: normalizeSettingsScopeSnapshot,
    },
    pluginSettingsSetBatch: {
        buildArgs: PASS_PLAIN_REQUEST,
        normalize: normalizeSettingsScopeSnapshot,
    },
    probeVaultMedia: {
        buildArgs: (relativePath) => ({ relativePath }),
        normalize: normalizeMediaProbeReport,
    },
    purgeDocumentHistory: {
        buildArgs: (request) => ({ request }),
        normalize: normalizePurgeHistoryResult,
    },
    purgeVaultHistory: { normalize: normalizePurgeHistoryResult },
    queryVault: {
        buildArgs: (query = {}) => ({ query }),
        normalize: normalizeQueryResult,
    },
    readVaultFileBase64: {
        buildArgs: (relativePath) => ({ relativePath }),
        normalize: normalizeVaultBinaryFile,
    },
    rebuildIndex: { normalize: normalizeIndexStats },
    reloadExternalPlugins: { normalize: normalizePluginList },
    removeEntityField: {
        buildArgs: (request) => ({ request }),
        normalize: normalizeEntityMutationResult,
    },
    removeVaultFromList: {
        buildArgs: (vaultId) => ({ vaultId }),
        normalize: normalizeVaultRegistrySnapshot,
    },
    renameFolder: {
        buildArgs: (oldRelativePath, newName) => ({ newName, oldRelativePath }),
        normalize: normalizeRenamedFolder,
    },
    renameVault: {
        buildArgs: (vaultId, newName) => ({ newName, vaultId }),
        normalize: normalizeVaultMutationResult,
    },
    repairIndex: {
        buildArgs: (forceRebuild = false) => ({ forceRebuild: Boolean(forceRebuild) }),
        normalize: normalizeIndexRepairReport,
    },
    resetLockTelemetry: { normalize: normalizeLockTelemetrySnapshot },
    resolveSyncConflict: {
        buildArgs: (request) => ({ request }),
        normalize: normalizeResolveSyncConflictResult,
    },
    restoreDocumentVersion: {
        buildArgs: (request) => ({ request }),
        normalize: normalizeRestoreDocumentVersionResult,
    },
    revealFileInExplorer: {
        buildArgs: (relativePath) => ({ relativePath }),
        normalize: NORMALIZE_NULL,
    },
    revealVaultInExplorer: {
        buildArgs: (vaultId) => ({ vaultId }),
        normalize: NORMALIZE_NULL,
    },
    saveEntity: {
        buildArgs: (file, expectedRevision, changeGroupId = null) =>
            changeGroupId === null || changeGroupId === undefined
                ? { expectedRevision, file }
                : { changeGroupId, expectedRevision, file },
        normalize: normalizeEntityDetail,
    },
    saveRawNom: {
        buildArgs: (entityId, rawSource, expectedRevision) => ({
            entityId,
            expectedRevision,
            rawSource,
        }),
        normalize: normalizeEntityDetail,
    },
    saveRawNomFile: {
        buildArgs: (relativePath, rawSource, expectedRevision) => ({
            expectedRevision,
            rawSource,
            relativePath,
        }),
        normalize: normalizeRawNomSaveResult,
    },
    saveRawTextFile: {
        buildArgs: (relativePath, content, expectedRevision) => ({
            content,
            expectedRevision,
            relativePath,
        }),
        normalize: normalizeRawTextFileDetail,
    },
    saveShellWorkspaceState: {
        buildArgs: (version, data, expectedVaultEpoch = null) => ({
            data,
            expectedVaultEpoch,
            version,
        }),
        getRequestOptions: (_version, _data, _expectedVaultEpoch = null, requestOptions = null) =>
            requestOptions,
        normalize: normalizeWorkspaceStateMutation,
    },
    saveWorkspaceStateBatch: {
        buildArgs: (update) => update ?? {},
        getRequestOptions: (_update, requestOptions = null) => requestOptions,
        normalize: normalizeWorkspaceStateMutation,
    },
    setAllowExternalPlugins: {
        buildArgs: (allowed) => ({ allowed: Boolean(allowed) }),
        normalize: normalizePluginList,
    },
    setEntityField: {
        buildArgs: (request) => ({ request }),
        normalize: normalizeEntityMutationResult,
    },
    setFileHandler: {
        buildArgs: (extension, handler) => ({ extension, handler }),
        normalize: normalizeFileHandlerList,
    },
    setGlobalWasmEnabled: {
        buildArgs: (enabled) => ({ enabled: Boolean(enabled) }),
        normalize: normalizePluginList,
    },
    setLinkHandler: {
        buildArgs: (target, handler) => ({ handler, target }),
        normalize: normalizeLinkHandlerList,
    },
    setPluginEnabled: {
        buildArgs: (pluginId, enabled) => ({ enabled: Boolean(enabled), pluginId }),
        normalize: normalizePluginDescriptor,
    },
    setPluginHostPermissions: {
        buildArgs: (pluginId, permissions) => ({
            permissions: Array.isArray(permissions) ? permissions : [],
            pluginId,
        }),
        normalize: normalizePluginDescriptor,
    },
    setPluginWasmApproval: {
        buildArgs: (pluginId, approved) => ({ approved: Boolean(approved), pluginId }),
        normalize: normalizePluginDescriptor,
    },
    setVaultFileTags: {
        buildArgs: (relativePath, tags = []) => ({
            relativePath,
            tags: Array.isArray(tags) ? tags : [],
        }),
        normalize: normalizeVaultFileTagDetail,
    },
    setVaultPath: {
        buildArgs: (rawPath) => ({ rawPath }),
        normalize: normalizeRuntimeStatus,
    },
    settingsGet: {
        buildArgs: PASS_PLAIN_REQUEST,
        normalize: normalizeSettingsReadResult,
    },
    settingsRemove: {
        buildArgs: PASS_PLAIN_REQUEST,
        normalize: normalizeSettingsScopeSnapshot,
    },
    settingsResetScope: {
        buildArgs: PASS_PLAIN_REQUEST,
        normalize: normalizeSettingsScopeSnapshot,
    },
    settingsSet: {
        buildArgs: PASS_PLAIN_REQUEST,
        normalize: normalizeSettingsScopeSnapshot,
    },
    settingsSetBatch: {
        buildArgs: PASS_PLAIN_REQUEST,
        normalize: normalizeSettingsScopeSnapshot,
    },
    startServer: { normalize: normalizeServerStatus },
    stopServer: { normalize: normalizeServerStatus },
    testWebdavConnection: {
        buildArgs: (request = {}) => ({ request }),
        normalize: normalizeWebdavConnectionTestResult,
    },
    triggerSync: { normalize: normalizeSyncCycleSummary },
    trimMemory: { normalize: normalizeMemoryTrimReport },
    updateBlock: {
        buildArgs: (request) => ({ request }),
        normalize: normalizeEntityMutationResult,
    },
    validateRawNom: {
        buildArgs: (rawSource, relativePath = null) => ({ rawSource, relativePath }),
        normalize: normalizeRawNomValidation,
    },
});

/**
 * Validates local clipboard file paths before writing through any transport adapter.
 * @param {unknown} paths Candidate local filesystem path list.
 * @param {string} transportKind Origin transport identifier.
 */
export function assertValidClipboardFilePaths(paths, transportKind) {
    const validation = validateClipboardFilePaths(paths);
    if (!validation.ok) {
        throw new TransportError(validation.code, validation.message, transportKind);
    }
}

/**
 * Validates clipboard text before writing through any transport adapter.
 * @param {unknown} text Candidate clipboard string.
 * @param {string} transportKind Origin transport identifier.
 */
/**
 * Validates a Base64-encoded PNG image payload before sending it to native clipboard IPC.
 * @param {unknown} pngBase64 Candidate PNG Base64 payload.
 * @param {string} transportKind Origin transport identifier.
 */
export function assertValidClipboardImageBase64(pngBase64, transportKind) {
    const validation = validateClipboardImageBase64(pngBase64);
    if (!validation.ok) {
        throw new TransportError(validation.code, validation.message, transportKind);
    }
}

export function assertValidClipboardText(text, transportKind) {
    const validation = validateClipboardText(text);
    if (!validation.ok) {
        throw new TransportError(validation.code, validation.message, transportKind);
    }
}

/**
 * Binds all shared core, vault, plugin, and workspace-state RPC methods onto an adapter
 * by pairing declarative argument/normalizer specs with transport-specific executors.
 * @param {string} transportKind Origin transport identifier (`"http"` or `"tauri"`).
 * @param {Record<string, (args: any, requestOptions: { keepalive?: boolean } | null) => Promise<unknown>>} executors Per-method backend executors.
 * @returns {Partial<StratomiconTransport>}
 */
export function bindSharedRpcMethods(transportKind, executors) {
    /** @type {Record<string, (...args: Array<any>) => Promise<any>>} */
    const boundMethods = {};
    for (const [methodName, spec] of Object.entries(SHARED_RPC_SPECS)) {
        const execute = executors[methodName];
        if (typeof execute !== "function") {
            continue;
        }
        boundMethods[methodName] = async (...callArgs) => {
            const payloadArgs = spec.buildArgs ? spec.buildArgs(...callArgs) : undefined;
            const requestOptions = spec.getRequestOptions
                ? spec.getRequestOptions(...callArgs)
                : null;
            const response = await execute(payloadArgs, requestOptions);
            return spec.normalize ? spec.normalize(response, transportKind) : response;
        };
    }
    return /** @type {Partial<StratomiconTransport>} */ (boundMethods);
}

/**
 * Fetches one bounded inclusive byte range `[start, end]` from a validated local/protocol URL
 * using HTTP `Range`, capping memory strictly at `2 MiB` even on `200 OK` full-body responses.
 * @param {{
 *   end: number,
 *   fetchFunction: typeof fetch | null | undefined,
 *   signal?: AbortSignal | null,
 *   start: number,
 *   timeoutMs?: number,
 *   url: string | null | undefined,
 * }} request Bounded range fetch parameters.
 * @returns {Promise<{ bytes: Uint8Array, totalBytes: number | null } | null>}
 */
export async function fetchBoundedByteRange(request) {
    if (
        typeof request?.fetchFunction !== "function" ||
        !isSafeByteRangeUrl(request.url) ||
        !Number.isSafeInteger(request.start) ||
        !Number.isSafeInteger(request.end) ||
        request.start < 0 ||
        request.end < request.start
    ) {
        return null;
    }
    const requestedLength = request.end - request.start + 1;
    if (requestedLength <= 0 || requestedLength > MAX_BOUNDED_BYTE_RANGE_BYTES) {
        return null;
    }
    const callerSignal = request.signal ?? null;
    if (callerSignal?.aborted) {
        return null;
    }

    const timeoutMs =
        typeof request.timeoutMs === "number" &&
        Number.isFinite(request.timeoutMs) &&
        request.timeoutMs > 0
            ? Math.min(request.timeoutMs, 30_000)
            : DEFAULT_BYTE_RANGE_TIMEOUT_MS;
    const controller = new AbortController();
    const onCallerAbort = () => controller.abort();
    if (callerSignal && typeof callerSignal.addEventListener === "function") {
        callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }
    const timerId = setTimeout(() => controller.abort(), timeoutMs);

    try {
        const { fetchFunction } = request;
        const response = await fetchFunction(request.url, {
            cache: "no-store",
            headers: {
                Range: `bytes=${request.start}-${request.end}`,
            },
            method: "GET",
            signal: controller.signal,
        });
        if (controller.signal.aborted) {
            await cancelResponseBodySafely(response);
            return null;
        }
        if (response.status !== 206 && response.status !== 200) {
            await cancelResponseBodySafely(response);
            return null;
        }
        const declaredLength = parseNonNegativeIntHeader(response.headers?.get?.("content-length"));
        if (declaredLength !== null && declaredLength > MAX_BOUNDED_BYTE_RANGE_BYTES) {
            await cancelResponseBodySafely(response);
            return null;
        }
        const rawBytes = await readBoundedResponseBytes(
            response,
            MAX_BOUNDED_BYTE_RANGE_BYTES,
            controller.signal
        );
        if (rawBytes === null || controller.signal.aborted) {
            return null;
        }
        if (response.status === 206) {
            const parsedRange = parseContentRangeHeader(response.headers?.get?.("content-range"));
            if (parsedRange !== null && parsedRange.start !== request.start) {
                return null;
            }
            return {
                bytes:
                    rawBytes.length > requestedLength
                        ? rawBytes.subarray(0, requestedLength)
                        : rawBytes,
                totalBytes: parsedRange?.totalBytes ?? null,
            };
        }
        if (request.start >= rawBytes.length) {
            return null;
        }
        const sliceEnd = Math.min(rawBytes.length, request.end + 1);
        return {
            bytes: rawBytes.slice(request.start, sliceEnd),
            totalBytes: rawBytes.length,
        };
    } catch {
        return null;
    } finally {
        clearTimeout(timerId);
        if (callerSignal && typeof callerSignal.removeEventListener === "function") {
            callerSignal.removeEventListener("abort", onCallerAbort);
        }
    }
}

/**
 * Validates a host-issued Linux loopback media stream origin prefix
 * (`http://127.0.0.1:<port>/media/<44-char-base62-session>`).
 * @param {unknown} rawOrigin Candidate origin prefix returned by `get_media_stream_origin`.
 * @returns {string | null}
 */
export function normalizeMediaStreamOrigin(rawOrigin) {
    if (typeof rawOrigin !== "string") {
        return null;
    }
    const trimmed = rawOrigin.trim();
    const match = MEDIA_STREAM_ORIGIN_PATTERN.exec(trimmed);
    if (match === null) {
        return null;
    }
    const port = Number.parseInt(match[1], 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return null;
    }
    return trimmed;
}

/**
 * Validates `pluginId` and encodes `assetPath` to assemble a safe plugin asset URL.
 * @param {string} basePrefix Trusted origin/route prefix without trailing slash.
 * @param {string} assetPathPrefix Optional segment inserted between plugin ID and asset path.
 * @param {unknown} pluginId Candidate plugin identifier.
 * @param {unknown} assetPath Candidate relative asset path.
 * @param {string} transportKind Origin transport identifier.
 * @returns {string | null}
 */
export function resolvePluginAssetUrl(
    basePrefix,
    assetPathPrefix,
    pluginId,
    assetPath,
    transportKind
) {
    const validPluginId = validatePluginIdForUrl(pluginId, transportKind);
    const encodedAsset = encodeRelativePathSegments(assetPath);
    if (!encodedAsset) {
        return null;
    }
    return `${basePrefix}/${validPluginId}${assetPathPrefix}/${encodedAsset}`;
}

/**
 * Validates a 44-character Base62 host-brokered system-file capability token onto a trusted URL prefix.
 * @param {string} basePrefix Trusted origin/route prefix without trailing slash.
 * @param {unknown} token Candidate capability grant token.
 * @returns {string | null}
 */
export function resolveSystemFileUrl(basePrefix, token) {
    if (typeof token !== "string" || !/^[0-9A-Za-z]{44}$/.test(token)) {
        return null;
    }
    return `${basePrefix}/${token}`;
}

/**
 * Validates a 44-character Base62 host-brokered system thumbnail capability token onto a trusted URL prefix.
 * @param {string} basePrefix Trusted origin/route prefix without trailing slash.
 * @param {unknown} token Candidate capability grant token.
 * @returns {string | null}
 */
export function resolveSystemThumbnailUrl(basePrefix, token) {
    return resolveSystemFileUrl(basePrefix, token);
}

/**
 * Encodes a vault-relative file path onto a trusted URL prefix, rejecting traversal.
 * @param {string} basePrefix Trusted origin/route prefix without trailing slash.
 * @param {unknown} relativePath Candidate relative vault file path.
 * @returns {string | null}
 */
export function resolveVaultFileUrl(basePrefix, relativePath) {
    const encodedPath = encodeRelativePathSegments(relativePath);
    if (!encodedPath) {
        return null;
    }
    return `${basePrefix}/${encodedPath}`;
}

/**
 * Validates a discrete thumbnail bucket (`sm`, `md`, `lg`, `xl`) and encodes a vault-relative path.
 * @param {string} basePrefix Trusted origin/route prefix without trailing slash.
 * @param {unknown} bucket Candidate thumbnail size bucket.
 * @param {unknown} relativePath Candidate relative vault file path.
 * @returns {string | null}
 */
export function resolveVaultThumbnailUrl(basePrefix, bucket, relativePath) {
    if (bucket !== "sm" && bucket !== "md" && bucket !== "lg" && bucket !== "xl") {
        return null;
    }
    const encodedPath = encodeRelativePathSegments(relativePath);
    if (!encodedPath) {
        return null;
    }
    return `${basePrefix}/${bucket}/${encodedPath}`;
}

/**
 * Cancels an unread `Response.body` stream safely without throwing during error/abort exits.
 * @param {Response | null | undefined} response Fetch response object.
 */
async function cancelResponseBodySafely(response) {
    try {
        if (response?.body && typeof response.body.cancel === "function") {
            await response.body.cancel();
        }
    } catch {
        // Ignore already-closed or synthetic response body errors.
    }
}

/**
 * Validates that a byte-range fetch target uses an allowlisted local/protocol URL without credentials.
 * @param {unknown} rawUrl Candidate URL.
 * @returns {rawUrl is string}
 */
function isSafeByteRangeUrl(rawUrl) {
    if (typeof rawUrl !== "string") {
        return false;
    }
    const candidate = rawUrl.trim();
    if (candidate.length === 0 || candidate.length > 4096) {
        return false;
    }
    for (let index = 0; index < candidate.length; index += 1) {
        const code = candidate.charCodeAt(index);
        if (code <= 0x1f || code === 0x7f) {
            return false;
        }
    }
    if (candidate.startsWith("/")) {
        return !candidate.startsWith("//");
    }
    try {
        const parsed = new URL(candidate);
        if (parsed.username.length > 0 || parsed.password.length > 0) {
            return false;
        }
        return (
            parsed.protocol === "stratomicon-plugin:" ||
            parsed.protocol === "http:" ||
            parsed.protocol === "https:"
        );
    } catch {
        return false;
    }
}

/**
 * Extracts validated start offset and total resource byte length from RFC 9110 `Content-Range`
 * (`bytes <start>-<end>/<total|*>`) or returns `null` when absent/unrecognized.
 * @param {string | null | undefined} rawHeader Header value.
 * @returns {{ start: number, totalBytes: number | null } | null}
 */
function parseContentRangeHeader(rawHeader) {
    if (typeof rawHeader !== "string") {
        return null;
    }
    const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(rawHeader.trim());
    if (match === null) {
        return null;
    }
    const start = Number.parseInt(match[1], 10);
    const end = Number.parseInt(match[2], 10);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) {
        return null;
    }
    if (match[3] === "*") {
        return { start, totalBytes: null };
    }
    const totalBytes = Number.parseInt(match[3], 10);
    return Number.isSafeInteger(totalBytes) && totalBytes > end
        ? { start, totalBytes }
        : { start, totalBytes: null };
}

/**
 * Parses a strict decimal non-negative integer HTTP header value.
 * @param {string | null | undefined} rawHeader Header value.
 * @returns {number | null}
 */
function parseNonNegativeIntHeader(rawHeader) {
    if (typeof rawHeader !== "string") {
        return null;
    }
    const trimmed = rawHeader.trim();
    if (!/^\d+$/.test(trimmed)) {
        return null;
    }
    const parsed = Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * Reads a fetch response body strictly up to `maxBytes`, aborting oversized streams cleanly.
 * @param {Response} response Fetch response.
 * @param {number} maxBytes Hard byte ceiling.
 * @param {AbortSignal} signal Active abort signal.
 * @returns {Promise<Uint8Array | null>}
 */
async function readBoundedResponseBytes(response, maxBytes, signal) {
    if (response.body && typeof response.body.getReader === "function") {
        const reader = response.body.getReader();
        /** @type {Array<Uint8Array>} */
        const chunks = [];
        let total = 0;
        try {
            while (!signal.aborted) {
                const step = await reader.read();
                if (step.done) {
                    break;
                }
                const value = step.value;
                if (!(value instanceof Uint8Array)) {
                    continue;
                }
                total += value.byteLength;
                if (total > maxBytes) {
                    await reader.cancel().catch(() => {});
                    return null;
                }
                chunks.push(value);
            }
        } catch {
            return null;
        }
        if (signal.aborted) {
            await reader.cancel().catch(() => {});
            return null;
        }
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
            merged.set(chunk, offset);
            offset += chunk.byteLength;
        }
        return merged;
    }
    if (typeof response.arrayBuffer === "function") {
        const buffer = await response.arrayBuffer();
        if (signal.aborted || buffer.byteLength > maxBytes) {
            return null;
        }
        return new Uint8Array(buffer);
    }
    return null;
}
