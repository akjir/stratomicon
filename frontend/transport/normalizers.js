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
    normalizeConfigSnapshot,
    normalizeCoreEventEnvelope,
    normalizeLogRecordResponse,
    normalizeLogSnapshot,
    normalizeMemoryTrimReport,
    normalizePlatformCapabilities,
    normalizePluginDescriptor,
    normalizePluginList,
    normalizeRuntimeStatus,
    normalizeServerStatus,
    normalizeWindowState,
    normalizeWorkspaceStateEntry,
    normalizeWorkspaceStateMutation,
    normalizeWorkspaceStateSnapshot,
} from "./norm_platform.js";
export {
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
    normalizeVaultMutationResult,
    normalizeVaultRegistrySnapshot,
    normalizeVaultSnapshot,
} from "./norm_vault_files.js";
