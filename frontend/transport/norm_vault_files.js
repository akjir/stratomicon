// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Wire DTO normalizers for vaults, folders, vault file metadata, classified file opens,
 * file-handler preferences, and declarative sync rules.
 */

import { TransportError, requireArray, requireRecord } from "./errors.js";
import {
    extractTitleFromRelativePath,
    normalizeEntityDetail,
    normalizeEntityList,
    normalizeIndexHealthSnapshot,
    normalizeIndexStats,
    normalizeIndexStatus,
    normalizeNomDiagnostic,
} from "./norm_nom.js";

/**
 * Validates a batch file tag update payload returned by `batchUpdateVaultFileTags` or
 * `pluginBatchUpdateVaultFileTags`.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {BatchUpdateVaultFileTagsResult}
 */
export function normalizeBatchUpdateVaultFileTagsResult(payload, transportKind) {
    const message = "Backend returned an invalid batch file tag update payload.";
    const record = requireRecord(payload, message, transportKind);
    const rawUpdated = requireArray(record.updated, message, transportKind);
    const rawFailed = requireArray(record.failed, message, transportKind);
    return {
        failed: rawFailed.map((item) => normalizeBatchFileTagFailure(item, transportKind)),
        updated: rawUpdated.map((item) => normalizeVaultFileTagDetail(item, transportKind)),
    };
}

/**
 * Validates a copied folder payload returned by `copyFolder` or `pluginCopyFolder`.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {CopiedFolder}
 */
export function normalizeCopiedFolder(payload, transportKind) {
    const message = "Backend returned an invalid copied folder payload.";
    const record = requireRecord(payload, message, transportKind);
    const hasValidCoreFields =
        typeof record.oldRelativePath === "string" &&
        typeof record.newRelativePath === "string" &&
        Number.isFinite(record.copiedFileCount) &&
        /** @type {number} */ (record.copiedFileCount) >= 0 &&
        Number.isFinite(record.copiedEntityCount) &&
        /** @type {number} */ (record.copiedEntityCount) >= 0;
    if (!hasValidCoreFields) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        copiedEntityCount: /** @type {number} */ (record.copiedEntityCount),
        copiedFileCount: /** @type {number} */ (record.copiedFileCount),
        folders: normalizeFolderList(record.folders, transportKind),
        indexStatus: normalizeIndexStatus(record.indexStatus, transportKind),
        newRelativePath: /** @type {string} */ (record.newRelativePath),
        oldRelativePath: /** @type {string} */ (record.oldRelativePath),
    };
}

/**
 * Validates a deleted folder payload returned by `deleteFolder` or `pluginDeleteFolder`.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {DeletedFolder}
 */
export function normalizeDeletedFolder(payload, transportKind) {
    const message = "Backend returned an invalid deleted folder payload.";
    const record = requireRecord(payload, message, transportKind);
    const hasValidCoreFields =
        typeof record.relativePath === "string" &&
        Number.isFinite(record.deletedEntityCount) &&
        /** @type {number} */ (record.deletedEntityCount) >= 0;
    if (!hasValidCoreFields) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        deletedEntityCount: /** @type {number} */ (record.deletedEntityCount),
        folders: normalizeFolderList(record.folders, transportKind),
        indexStatus: normalizeIndexStatus(record.indexStatus, transportKind),
        relativePath: /** @type {string} */ (record.relativePath),
    };
}

/**
 * Validates an array of local file handling preferences.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {Array<FileHandlerPreference>}
 */
export function normalizeFileHandlerList(payload, transportKind) {
    const rawEntries = requireArray(
        payload,
        "Backend returned an invalid file handler list.",
        transportKind
    );
    const entries = [];
    for (const entry of rawEntries) {
        entries.push(normalizeFileHandlerEntry(entry, transportKind));
    }
    return entries;
}

/**
 * Validates an array of normalized relative vault folder paths.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {Array<string>}
 */
export function normalizeFolderList(payload, transportKind) {
    const entries = requireArray(payload, "Backend returned an invalid folder list.", transportKind);
    if (!entries.every((entry) => typeof entry === "string")) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid folder list.",
            transportKind
        );
    }
    return /** @type {Array<string>} */ (entries);
}

/**
 * Validates an array of local external link handling preferences (`url`, `local_path`).
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {Array<LinkHandlerPreference>}
 */
export function normalizeLinkHandlerList(payload, transportKind) {
    const rawEntries = requireArray(
        payload,
        "Backend returned an invalid link handler list.",
        transportKind
    );
    const entries = [];
    for (const entry of rawEntries) {
        entries.push(normalizeLinkHandlerEntry(entry, transportKind));
    }
    return entries;
}

/**
 * Validates a moved or renamed vault file payload returned by `moveVaultFile` or `pluginMoveVaultFile`.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {MovedVaultFile}
 */
export function normalizeMovedVaultFile(payload, transportKind) {
    const message = "Backend returned an invalid moved vault file payload.";
    const record = requireRecord(payload, message, transportKind);
    const hasValidCoreFields =
        typeof record.fileName === "string" &&
        typeof record.isNom === "boolean" &&
        typeof record.newRelativePath === "string" &&
        typeof record.oldRelativePath === "string" &&
        Number.isFinite(record.sizeBytes);
    const hasValidEntityId =
        record.entityId === null ||
        record.entityId === undefined ||
        typeof record.entityId === "string";
    if (!hasValidCoreFields || !hasValidEntityId) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    const entityDetail =
        record.entity !== null && record.entity !== undefined
            ? normalizeEntityDetail(record.entity, transportKind)
            : null;
    return {
        entity: entityDetail,
        entityId: /** @type {string | null} */ (record.entityId ?? null),
        fileName: /** @type {string} */ (record.fileName),
        indexStatus: normalizeIndexStatus(
            record.indexStatus ?? entityDetail?.indexStatus,
            transportKind
        ),
        isNom: /** @type {boolean} */ (record.isNom),
        newRelativePath: /** @type {string} */ (record.newRelativePath),
        oldRelativePath: /** @type {string} */ (record.oldRelativePath),
        sizeBytes: /** @type {number} */ (record.sizeBytes),
    };
}

/**
 * Validates the six-way classified vault file payload returned by `openVaultFile`.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {OpenedVaultFile}
 */
export function normalizeOpenedVaultFile(payload, transportKind) {
    const message = "Backend returned an invalid vault file payload.";
    const record = requireRecord(payload, message, transportKind);
    if (typeof record.kind !== "string" || typeof record.relativePath !== "string") {
        throw new TransportError("invalid_response", message, transportKind);
    }
    if (record.kind === "invalid_nom") {
        return normalizeOpenedInvalidNom(record, transportKind);
    }
    if (record.kind === "nom_entity") {
        return {
            detail: normalizeEntityDetail(record.detail, transportKind),
            kind: "nom_entity",
            relativePath: record.relativePath,
        };
    }
    if (record.kind === "plugin_handled") {
        return normalizeOpenedPluginHandled(record, transportKind);
    }
    if (record.kind === "raw_text") {
        return normalizeOpenedRawText(record, transportKind);
    }
    if (record.kind === "binary_unsupported") {
        return normalizeOpenedBinaryUnsupported(record, transportKind);
    }
    if (record.kind === "external_open") {
        return normalizeOpenedExternal(record, transportKind);
    }
    throw new TransportError(
        "invalid_response",
        "Backend returned an unrecognized vault file classification.",
        transportKind
    );
}

/**
 * Validates a saved raw-text file payload.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {RawTextFileDetail}
 */
export function normalizeRawTextFileDetail(payload, transportKind) {
    const message = "Backend returned an invalid raw text save payload.";
    const record = requireRecord(payload, message, transportKind);
    if (
        typeof record.content !== "string" ||
        typeof record.relativePath !== "string" ||
        typeof record.revision !== "string" ||
        record.revision.length === 0 ||
        !Number.isFinite(record.sizeBytes)
    ) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return /** @type {RawTextFileDetail} */ (/** @type {unknown} */ (record));
}

/**
 * Validates a renamed folder payload returned by `renameFolder` or `pluginRenameFolder`.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {RenamedFolder}
 */
export function normalizeRenamedFolder(payload, transportKind) {
    const message = "Backend returned an invalid renamed folder payload.";
    const record = requireRecord(payload, message, transportKind);
    const hasValidCoreFields =
        typeof record.oldRelativePath === "string" &&
        typeof record.newRelativePath === "string" &&
        Number.isFinite(record.movedEntityCount) &&
        /** @type {number} */ (record.movedEntityCount) >= 0;
    if (!hasValidCoreFields) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        folders: normalizeFolderList(record.folders, transportKind),
        indexStatus: normalizeIndexStatus(record.indexStatus, transportKind),
        movedEntityCount: /** @type {number} */ (record.movedEntityCount),
        newRelativePath: /** @type {string} */ (record.newRelativePath),
        oldRelativePath: /** @type {string} */ (record.oldRelativePath),
    };
}

/**
 * Validates resolved declarative sync rules returned for a vault path.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {ResolvedSyncRules}
 */
export function normalizeSyncRules(payload, transportKind) {
    const message = "Backend returned invalid sync rules.";
    const record = requireRecord(payload, message, transportKind);
    if (typeof record.rules !== "object" || record.rules === null) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return /** @type {ResolvedSyncRules} */ (/** @type {unknown} */ (record));
}

/**
 * Validates a base64 binary vault file payload.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {VaultBinaryFile}
 */
export function normalizeVaultBinaryFile(payload, transportKind) {
    const message = "Backend returned an invalid binary file payload.";
    const record = requireRecord(payload, message, transportKind);
    if (
        typeof record.bytesBase64 !== "string" ||
        typeof record.relativePath !== "string" ||
        typeof record.revision !== "string" ||
        record.revision.length === 0 ||
        !Number.isFinite(record.sizeBytes)
    ) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return /** @type {VaultBinaryFile} */ (/** @type {unknown} */ (record));
}

/**
 * Validates a single vault file entry (`.nom` or non-`.nom`) including Vault v1 metadata fields.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {VaultFileEntry}
 */
export function normalizeVaultFileEntry(payload, transportKind) {
    const message = "Backend returned an invalid vault file entry.";
    const record = requireRecord(payload, message, transportKind);
    if (
        typeof record.fileName !== "string" ||
        typeof record.isNom !== "boolean" ||
        typeof record.relativePath !== "string" ||
        !Number.isFinite(record.sizeBytes)
    ) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        createdAtMs: Number.isFinite(record.createdAtMs)
            ? /** @type {number} */ (record.createdAtMs)
            : null,
        entityDirective: typeof record.entityDirective === "string" ? record.entityDirective : null,
        entityId: typeof record.entityId === "string" ? record.entityId : null,
        fileName: record.fileName,
        isHidden: Boolean(record.isHidden),
        isNom: record.isNom,
        isSidecar: Boolean(record.isSidecar),
        mimeType: typeof record.mimeType === "string" ? record.mimeType : "",
        modifiedAtMs: Number.isFinite(record.modifiedAtMs)
            ? /** @type {number} */ (record.modifiedAtMs)
            : null,
        relativePath: record.relativePath,
        sizeBytes: /** @type {number} */ (record.sizeBytes),
    };
}

/**
 * Validates an array of vault file entries (`.nom` and non-`.nom`).
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {Array<VaultFileEntry>}
 */
export function normalizeVaultFileList(payload, transportKind) {
    const entries = requireArray(
        payload,
        "Backend returned an invalid vault file list.",
        transportKind
    );
    return entries.map((entry) => normalizeVaultFileEntry(entry, transportKind));
}

/**
 * Validates a paginated vault file response returned by `listVaultFilesPage`.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {VaultFilePage}
 */
export function normalizeVaultFilePage(payload, transportKind) {
    const message = "Backend returned an invalid paginated vault file response.";
    const record = requireRecord(payload, message, transportKind);
    const hasValidMeta =
        typeof record.hasMore === "boolean" &&
        Number.isFinite(record.limit) &&
        Number.isFinite(record.offset) &&
        Number.isFinite(record.totalCount) &&
        (record.nextCursor === null ||
            record.nextCursor === undefined ||
            typeof record.nextCursor === "string") &&
        (record.nextOffset === null ||
            record.nextOffset === undefined ||
            Number.isFinite(record.nextOffset));
    if (!hasValidMeta) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        hasMore: /** @type {boolean} */ (record.hasMore),
        items: normalizeVaultFileList(record.items, transportKind),
        limit: /** @type {number} */ (record.limit),
        nextCursor: /** @type {string | null} */ (record.nextCursor ?? null),
        nextOffset:
            record.nextOffset === null || record.nextOffset === undefined
                ? null
                : /** @type {number} */ (record.nextOffset),
        offset: /** @type {number} */ (record.offset),
        totalCount: /** @type {number} */ (record.totalCount),
    };
}

/**
 * Validates a single vault image tag detail payload returned by `getVaultFileTags` or
 * `setVaultFileTags` (and their `plugin*` counterparts).
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {VaultFileTagDetail}
 */
export function normalizeVaultFileTagDetail(payload, transportKind) {
    const message = "Backend returned an invalid vault file tag detail payload.";
    const record = requireRecord(payload, message, transportKind);
    const hasValidSidecar =
        record.sidecarPath === null ||
        record.sidecarPath === undefined ||
        typeof record.sidecarPath === "string";
    if (typeof record.relativePath !== "string" || !hasValidSidecar) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        relativePath: record.relativePath,
        sidecarPath: /** @type {string | null} */ (record.sidecarPath ?? null),
        source: normalizeFileTagSource(record.source, transportKind),
        tags: normalizeTagStringArray(record.tags, message, transportKind),
    };
}

/**
 * Validates an indexed vault image tags listing returned by `listVaultFileTags` or
 * `pluginListVaultFileTags`.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {VaultFileTagsListing}
 */
export function normalizeVaultFileTagsListing(payload, transportKind) {
    const message = "Backend returned an invalid vault file tags listing payload.";
    const record = requireRecord(payload, message, transportKind);
    const rawFiles = requireArray(record.files, message, transportKind);
    const rawTagCounts = requireArray(record.tagCounts, message, transportKind);
    return {
        files: rawFiles.map((item) => normalizeVaultFileTagDetail(item, transportKind)),
        indexStatus: normalizeIndexStatus(record.indexStatus, transportKind),
        tagCounts: rawTagCounts.map((item) => normalizeVaultTagCount(item, transportKind)),
    };
}

/**
 * Validates a vault mutation payload returned by `createVault`, `renameVault`, or `moveVault`.
 * @param {unknown} payload Raw deserialized mutation payload.
 * @param {string} transportKind Origin transport identifier.
 * @returns {VaultMutationResult}
 */
export function normalizeVaultMutationResult(payload, transportKind) {
    const message = "Backend returned an invalid vault mutation payload.";
    const record = requireRecord(payload, message, transportKind);
    if (typeof record.activeVaultChanged !== "boolean") {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        activeVaultChanged: record.activeVaultChanged,
        registry: normalizeVaultRegistrySnapshot(record.registry, transportKind),
        snapshot:
            record.snapshot === null || record.snapshot === undefined
                ? null
                : normalizeVaultSnapshot(record.snapshot, transportKind),
        vault: normalizeVaultEntry(record.vault, transportKind),
    };
}

/**
 * Validates a known-vault registry snapshot payload returned by `listVaults` or `removeVaultFromList`.
 * @param {unknown} payload Raw deserialized vault registry snapshot.
 * @param {string} transportKind Origin transport identifier.
 * @returns {VaultRegistrySnapshot}
 */
export function normalizeVaultRegistrySnapshot(payload, transportKind) {
    const message = "Backend returned an invalid vault registry snapshot.";
    const record = requireRecord(payload, message, transportKind);
    const validIds =
        (record.activeVaultId === null ||
            record.activeVaultId === undefined ||
            typeof record.activeVaultId === "string") &&
        (record.activeVaultPath === null ||
            record.activeVaultPath === undefined ||
            typeof record.activeVaultPath === "string") &&
        Array.isArray(record.vaults);
    if (!validIds) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    const rawVaults = /** @type {Array<unknown>} */ (record.vaults);
    return {
        activeVaultId: /** @type {string | null} */ (record.activeVaultId ?? null),
        activeVaultPath: /** @type {string | null} */ (record.activeVaultPath ?? null),
        vaults: rawVaults.map((entry) => normalizeVaultEntry(entry, transportKind)),
    };
}

/**
 * Validates a vault snapshot payload returned by `openVault`.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {VaultSnapshot}
 */
export function normalizeVaultSnapshot(payload, transportKind) {
    const message = "Backend returned an invalid vault snapshot.";
    const record = requireRecord(payload, message, transportKind);
    if (typeof record.vaultPath !== "string") {
        throw new TransportError("invalid_response", message, transportKind);
    }

    const files =
        record.files === undefined ? [] : normalizeVaultFileList(record.files, transportKind);
    const folders =
        record.folders === undefined
            ? []
            : normalizeFolderList(record.folders, transportKind);

    const indexHealth =
        record.indexHealth === undefined || record.indexHealth === null
            ? null
            : normalizeIndexHealthSnapshot(record.indexHealth, transportKind);

    return {
        entities: normalizeEntityList(record.entities, transportKind),
        files,
        folders,
        indexHealth,
        stats: normalizeIndexStats(record.stats, transportKind),
        vaultPath: record.vaultPath,
    };
}

/**
 * Validates one per-file failure item inside a batch file tag update payload.
 * @param {unknown} payload Raw failure entry.
 * @param {string} transportKind Origin transport identifier.
 * @returns {BatchFileTagFailure}
 */
function normalizeBatchFileTagFailure(payload, transportKind) {
    const message = "Backend returned an invalid batch file tag failure entry.";
    const record = requireRecord(payload, message, transportKind);
    if (
        typeof record.code !== "string" ||
        typeof record.message !== "string" ||
        typeof record.relativePath !== "string"
    ) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        code: record.code,
        message: record.message,
        relativePath: record.relativePath,
    };
}

/**
 * Validates one local file handling preference entry returned by `listFileHandlers` or `setFileHandler`.
 * @param {unknown} payload Raw deserialized preference row.
 * @param {string} transportKind Origin transport identifier.
 * @returns {FileHandlerPreference}
 */
function normalizeFileHandlerEntry(payload, transportKind) {
    const message = "Backend returned an invalid file handler preference.";
    const record = requireRecord(payload, message, transportKind);
    const hasValidStrings =
        typeof record.extension === "string" &&
        typeof record.effectiveHandler === "string" &&
        typeof record.isBinary === "boolean" &&
        Array.isArray(record.availablePlugins);
    const hasValidOptional =
        (record.configuredHandler === null ||
            record.configuredHandler === undefined ||
            typeof record.configuredHandler === "string") &&
        (record.defaultPluginId === null ||
            record.defaultPluginId === undefined ||
            typeof record.defaultPluginId === "string");
    if (!hasValidStrings || !hasValidOptional) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    const rawAvailablePlugins = /** @type {Array<unknown>} */ (record.availablePlugins);
    const availablePlugins = [];
    for (const option of rawAvailablePlugins) {
        availablePlugins.push(normalizeFileHandlerOption(option, transportKind));
    }
    return {
        availablePlugins,
        configuredHandler: /** @type {string | null} */ (record.configuredHandler ?? null),
        defaultPluginId: /** @type {string | null} */ (record.defaultPluginId ?? null),
        effectiveHandler: /** @type {string} */ (record.effectiveHandler),
        extension: /** @type {string} */ (record.extension),
        isBinary: /** @type {boolean} */ (record.isBinary),
    };
}

/**
 * Validates one active plugin handler choice inside a file handler preference entry.
 * @param {unknown} payload Raw deserialized plugin option.
 * @param {string} transportKind Origin transport identifier.
 * @returns {{ handlerId: string, origin: string, pluginId: string, pluginName: string }}
 */
function normalizeFileHandlerOption(payload, transportKind) {
    const message = "Backend returned an invalid file handler plugin option.";
    const record = requireRecord(payload, message, transportKind);
    if (
        typeof record.handlerId !== "string" ||
        typeof record.origin !== "string" ||
        typeof record.pluginId !== "string" ||
        typeof record.pluginName !== "string"
    ) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        handlerId: record.handlerId,
        origin: record.origin,
        pluginId: record.pluginId,
        pluginName: record.pluginName,
    };
}

/**
 * Validates an image tag metadata source discriminator (`"sidecar"`, `"embedded"`, or `"none"`).
 * @param {unknown} rawSource Candidate source value.
 * @param {string} transportKind Origin transport identifier.
 * @returns {FileTagSource}
 */
function normalizeFileTagSource(rawSource, transportKind) {
    if (rawSource === "sidecar" || rawSource === "embedded" || rawSource === "none") {
        return rawSource;
    }
    throw new TransportError(
        "invalid_response",
        "Backend returned an unrecognized image tag source.",
        transportKind
    );
}

/**
 * Validates one local link handling preference entry returned by `listLinkHandlers` or `setLinkHandler`.
 * @param {unknown} payload Raw deserialized preference row.
 * @param {string} transportKind Origin transport identifier.
 * @returns {LinkHandlerPreference}
 */
function normalizeLinkHandlerEntry(payload, transportKind) {
    const message = "Backend returned an invalid link handler preference.";
    const record = requireRecord(payload, message, transportKind);
    const hasValidCore =
        (record.target === "url" || record.target === "local_path") &&
        typeof record.effectiveHandler === "string" &&
        record.effectiveHandler.length > 0 &&
        Array.isArray(record.availablePlugins);
    const hasValidOptional =
        (record.configuredHandler === null ||
            record.configuredHandler === undefined ||
            typeof record.configuredHandler === "string") &&
        (record.defaultPluginId === null ||
            record.defaultPluginId === undefined ||
            typeof record.defaultPluginId === "string");
    if (!hasValidCore || !hasValidOptional) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    const rawAvailablePlugins = /** @type {Array<unknown>} */ (record.availablePlugins);
    const availablePlugins = [];
    for (const option of rawAvailablePlugins) {
        availablePlugins.push(normalizeLinkHandlerOption(option, transportKind));
    }
    return {
        availablePlugins,
        configuredHandler: /** @type {string | null} */ (record.configuredHandler ?? null),
        defaultPluginId: /** @type {string | null} */ (record.defaultPluginId ?? null),
        effectiveHandler: /** @type {string} */ (record.effectiveHandler),
        target: /** @type {LinkTargetKind} */ (record.target),
    };
}

/**
 * Validates one active plugin handler choice inside a link handler preference entry.
 * @param {unknown} payload Raw deserialized plugin option.
 * @param {string} transportKind Origin transport identifier.
 * @returns {LinkHandlerPluginOption}
 */
function normalizeLinkHandlerOption(payload, transportKind) {
    const message = "Backend returned an invalid link handler plugin option.";
    const record = requireRecord(payload, message, transportKind);
    if (
        typeof record.handlerId !== "string" ||
        typeof record.origin !== "string" ||
        typeof record.pluginId !== "string" ||
        typeof record.pluginName !== "string" ||
        typeof record.windowSlot !== "string" ||
        record.windowSlot.trim().length === 0
    ) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        handlerId: record.handlerId,
        origin: record.origin,
        pluginId: record.pluginId,
        pluginName: record.pluginName,
        windowSlot: record.windowSlot.trim(),
    };
}

/**
 * Validates the `binary_unsupported` branch of `normalizeOpenedVaultFile`.
 * @param {Record<string, unknown>} record Validated outer object record.
 * @param {string} transportKind Origin transport identifier.
 * @returns {OpenedBinaryUnsupportedFile}
 */
function normalizeOpenedBinaryUnsupported(record, transportKind) {
    if (typeof record.detectedType !== "string" || !Number.isFinite(record.sizeBytes)) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid binary fallback payload.",
            transportKind
        );
    }
    return /** @type {OpenedBinaryUnsupportedFile} */ (/** @type {unknown} */ ({
        ...record,
        extension: typeof record.extension === "string" ? record.extension : null,
        folderPath: typeof record.folderPath === "string" ? record.folderPath : "",
        isKnownExtension: Boolean(record.isKnownExtension),
    }));
}

/**
 * Validates the `external_open` branch of `normalizeOpenedVaultFile`.
 * @param {Record<string, unknown>} record Validated outer object record.
 * @param {string} transportKind Origin transport identifier.
 * @returns {OpenedExternalOpenFile}
 */
function normalizeOpenedExternal(record, transportKind) {
    if (typeof record.detectedType !== "string" || !Number.isFinite(record.sizeBytes)) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid external open payload.",
            transportKind
        );
    }
    return {
        detectedType: record.detectedType,
        extension: typeof record.extension === "string" ? record.extension : null,
        fileName: typeof record.fileName === "string" ? record.fileName : "",
        folderPath: typeof record.folderPath === "string" ? record.folderPath : "",
        kind: "external_open",
        relativePath: /** @type {string} */ (record.relativePath),
        sizeBytes: /** @type {number} */ (record.sizeBytes),
        syncRules: /** @type {ResolvedSyncRules | null} */ (record.syncRules ?? null),
    };
}

/**
 * Validates the `invalid_nom` branch of `normalizeOpenedVaultFile`.
 * @param {Record<string, unknown>} record Validated outer object record.
 * @param {string} transportKind Origin transport identifier.
 * @returns {OpenedInvalidNomFile}
 */
function normalizeOpenedInvalidNom(record, transportKind) {
    if (
        typeof record.rawNom !== "string" ||
        typeof record.revision !== "string" ||
        record.revision.length === 0 ||
        !Number.isFinite(record.sizeBytes)
    ) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid malformed .nom payload.",
            transportKind
        );
    }
    const relativePath = /** @type {string} */ (record.relativePath);
    const title =
        typeof record.title === "string" && record.title.length > 0
            ? record.title
            : extractTitleFromRelativePath(relativePath);
    const fileName =
        typeof record.fileName === "string" && record.fileName.length > 0
            ? record.fileName
            : relativePath.split("/").pop() ?? relativePath;
    return {
        diagnostic: normalizeNomDiagnostic(record.diagnostic, transportKind),
        fileName,
        kind: "invalid_nom",
        rawNom: record.rawNom,
        relativePath,
        revision: record.revision,
        sizeBytes: /** @type {number} */ (record.sizeBytes),
        title,
    };
}

/**
 * Validates the `plugin_handled` branch of `normalizeOpenedVaultFile`.
 * @param {Record<string, unknown>} record Validated outer object record.
 * @param {string} transportKind Origin transport identifier.
 * @returns {OpenedPluginHandledFile}
 */
function normalizeOpenedPluginHandled(record, transportKind) {
    if (typeof record.pluginId !== "string" || !Number.isFinite(record.sizeBytes)) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid plugin file payload.",
            transportKind
        );
    }
    const rawHandler =
        record.handler && typeof record.handler === "object" && !Array.isArray(record.handler)
            ? /** @type {Record<string, unknown>} */ (record.handler)
            : null;
    if (rawHandler === null) {
        return /** @type {OpenedPluginHandledFile} */ (/** @type {unknown} */ (record));
    }
    const windowSlot =
        typeof rawHandler.windowSlot === "string" && rawHandler.windowSlot.trim().length > 0
            ? rawHandler.windowSlot.trim()
            : null;
    return /** @type {OpenedPluginHandledFile} */ (
        /** @type {unknown} */ ({
            ...record,
            handler: {
                ...rawHandler,
                windowSlot,
            },
        })
    );
}

/**
 * Validates the `raw_text` branch of `normalizeOpenedVaultFile`.
 * @param {Record<string, unknown>} record Validated outer object record.
 * @param {string} transportKind Origin transport identifier.
 * @returns {OpenedRawTextFile}
 */
function normalizeOpenedRawText(record, transportKind) {
    if (
        typeof record.content !== "string" ||
        typeof record.revision !== "string" ||
        record.revision.length === 0 ||
        !Number.isFinite(record.sizeBytes)
    ) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid raw text payload.",
            transportKind
        );
    }
    return /** @type {OpenedRawTextFile} */ (/** @type {unknown} */ (record));
}

/**
 * Validates an array of hierarchical tag strings.
 * @param {unknown} payload Candidate tags list.
 * @param {string} message Error message on validation failure.
 * @param {string} transportKind Origin transport identifier.
 * @returns {Array<string>}
 */
function normalizeTagStringArray(payload, message, transportKind) {
    const entries = requireArray(payload, message, transportKind);
    if (!entries.every((entry) => typeof entry === "string")) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return /** @type {Array<string>} */ (entries);
}

/**
 * Validates one registered vault entry returned by vault management endpoints.
 * @param {unknown} payload Raw deserialized vault entry.
 * @param {string} transportKind Origin transport identifier.
 * @returns {VaultEntry}
 */
function normalizeVaultEntry(payload, transportKind) {
    const message = "Backend returned an invalid vault entry.";
    const record = requireRecord(payload, message, transportKind);
    if (
        typeof record.id !== "string" ||
        typeof record.name !== "string" ||
        typeof record.parentPath !== "string" ||
        typeof record.path !== "string"
    ) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        id: record.id,
        name: record.name,
        parentPath: record.parentPath,
        path: record.path,
    };
}

/**
 * Validates one rolled-up hierarchical tag count entry inside a vault file tags listing.
 * @param {unknown} payload Raw tag count entry.
 * @param {string} transportKind Origin transport identifier.
 * @returns {VaultTagCount}
 */
function normalizeVaultTagCount(payload, transportKind) {
    const message = "Backend returned an invalid vault tag count entry.";
    const record = requireRecord(payload, message, transportKind);
    if (
        typeof record.key !== "string" ||
        typeof record.tag !== "string" ||
        !Number.isFinite(record.count) ||
        /** @type {number} */ (record.count) < 0
    ) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        count: /** @type {number} */ (record.count),
        key: record.key,
        tag: record.tag,
    };
}
