// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Public compatibility facade re-exporting all shared transport error, helper, and DTO normalizer
 * symbols from their domain-scoped transport normalizer modules.
 */

export {
    TransportError,
    buildPluginProtocolOrigin,
    dispatchTransportCall,
    encodeRelativePathSegments,
    normalizeBaseUrl,
    normalizeOptionalTrimmedString,
    normalizePickedPath,
    normalizePickedPathList,
    normalizeTimeoutMs,
    normalizeTransportError,
    requireArray,
    requirePlainObject,
    requireRecord,
    sanitizeFilePickerOptions,
    validatePluginIdForUrl,
} from "./errors.js";
export {
    normalizeCacheClearReport,
    normalizeCacheDeleteReport,
    normalizeCacheEntryMeta,
    normalizeCacheGetResponse,
    normalizeCacheList,
    normalizeCacheStats,
    normalizePluginCacheStats,
} from "./norm_cache.js";
export {
    normalizePluginDescriptor,
    normalizePluginList,
    normalizeSettingsReadResult,
    normalizeSettingsScopeSnapshot,
    normalizeSettingsSnapshot,
    normalizeWorkspaceStateEntry,
    normalizeWorkspaceStateMutation,
    normalizeWorkspaceStateSnapshot,
} from "./norm_config_plugins.js";
export { normalizeMediaProbeReport } from "./norm_media_probe.js";
export {
    normalizeActiveSchema,
    normalizeDocumentHistoryList,
    normalizeEntityDetail,
    normalizeEntityList,
    normalizeHistoryEntryMeta,
    normalizeHistorySnapshot,
    normalizeIndexHealthSnapshot,
    normalizeIndexRepairReport,
    normalizeIndexStats,
    normalizeIndexStatus,
    normalizeNomDiagnostic,
    normalizeNomFile,
    normalizePurgeHistoryResult,
    normalizeRawNomSaveResult,
    normalizeRawNomValidation,
    normalizeRestoreDocumentVersionResult,
    normalizeValidationReport,
} from "./norm_nom.js";
export {
    normalizeCoreEventEnvelope,
    normalizeLogRecordResponse,
    normalizeLogSnapshot,
    normalizeMemoryTrimReport,
    normalizeOsClipboardFingerprint,
    normalizeOsClipboardSnapshot,
    normalizePlatformCapabilities,
    normalizeRuntimeStatus,
    normalizeServerStatus,
    normalizeWindowState,
} from "./norm_platform.js";
export {
    normalizeBatchUpdateVaultFileTagsResult,
    normalizeCopiedFolder,
    normalizeDeletedFolder,
    normalizeFileHandlerList,
    normalizeFolderList,
    normalizeMovedVaultFile,
    normalizeOpenedVaultFile,
    normalizeRawTextFileDetail,
    normalizeRenamedFolder,
    normalizeSyncRules,
    normalizeVaultBinaryFile,
    normalizeVaultFileEntry,
    normalizeVaultFileList,
    normalizeVaultFileTagDetail,
    normalizeVaultFileTagsListing,
    normalizeVaultMutationResult,
    normalizeVaultRegistrySnapshot,
    normalizeVaultSnapshot,
} from "./norm_vault_files.js";
