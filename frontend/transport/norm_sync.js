// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Wire DTO normalizers for persistent synchronization conflict reports, inspection details,
 * per-block diffs, and OCC-protected resolution results.
 */

import { TransportError, requireArray, requireRecord } from "./errors.js";
import { normalizeIndexStatus } from "./norm_nom.js";

const VALID_CREDENTIAL_STORAGE_BACKENDS = new Set(["environment", "os_keyring", "session_memory"]);

/**
 * Validates one persisted synchronization conflict report returned by `listSyncConflicts` or `getSyncConflict`.
 * @param {unknown} payload Raw deserialized conflict report.
 * @param {string} transportKind Origin transport identifier.
 * @returns {SyncConflictReport}
 */
export function normalizeSyncConflictReport(payload, transportKind) {
    const message = "Backend returned an invalid sync conflict report.";
    const record = requireRecord(payload, message, transportKind);
    if (
        typeof record.conflictId !== "string" ||
        record.conflictId.length === 0 ||
        typeof record.detectedAt !== "string" ||
        typeof record.detail !== "string" ||
        typeof record.handlerId !== "string" ||
        typeof record.kind !== "string" ||
        typeof record.relativePath !== "string"
    ) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    const blockIds = Array.isArray(record.blockIds)
        ? record.blockIds.filter((entry) => typeof entry === "string")
        : [];
    return {
        baseExcerpt: normalizeOptionalString(record.baseExcerpt),
        baseRevision: normalizeOptionalString(record.baseRevision),
        blockIds,
        conflictCopyPath: normalizeOptionalString(record.conflictCopyPath),
        conflictId: record.conflictId,
        detectedAt: record.detectedAt,
        detail: record.detail,
        entityId: normalizeOptionalString(record.entityId),
        handlerId: record.handlerId,
        kind: /** @type {SyncConflictKind} */ (record.kind),
        localExcerpt: normalizeOptionalString(record.localExcerpt),
        localPath: normalizeOptionalString(record.localPath),
        localRevision: normalizeOptionalString(record.localRevision),
        relativePath: record.relativePath,
        remoteEtag: normalizeOptionalString(record.remoteEtag),
        remoteExcerpt: normalizeOptionalString(record.remoteExcerpt),
        remotePath: normalizeOptionalString(record.remotePath),
        remoteRevision: normalizeOptionalString(record.remoteRevision),
    };
}

/**
 * Validates an array of persisted synchronization conflict reports returned by `listSyncConflicts`.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {Array<SyncConflictReport>}
 */
export function normalizeSyncConflictList(payload, transportKind) {
    const rawEntries = requireArray(
        payload,
        "Backend returned an invalid sync conflict list.",
        transportKind
    );
    const reports = [];
    for (const entry of rawEntries) {
        reports.push(normalizeSyncConflictReport(entry, transportKind));
    }
    return reports;
}

/**
 * Validates the detailed side-by-side sync conflict inspection payload returned by `getSyncConflict`.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {SyncConflictDetail}
 */
export function normalizeSyncConflictDetail(payload, transportKind) {
    const message = "Backend returned an invalid sync conflict detail payload.";
    const record = requireRecord(payload, message, transportKind);
    if (
        typeof record.currentLocalExists !== "boolean" ||
        typeof record.isBinary !== "boolean" ||
        typeof record.isNom !== "boolean" ||
        typeof record.localChangedSinceDetection !== "boolean"
    ) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    const rawStrategies = requireArray(record.allowedStrategies, message, transportKind);
    const allowedStrategies = /** @type {Array<SyncConflictResolutionStrategy>} */ (
        rawStrategies.filter((item) => typeof item === "string")
    );
    const rawBlockDiffs = Array.isArray(record.blockDiffs) ? record.blockDiffs : [];
    const blockDiffs = [];
    for (const entry of rawBlockDiffs) {
        blockDiffs.push(normalizeSyncConflictBlockDiff(entry, transportKind));
    }
    return {
        allowedStrategies,
        base: normalizeSyncConflictSide(record.base, transportKind),
        blockDiffs,
        currentLocalExists: record.currentLocalExists,
        currentLocalRevision: normalizeOptionalString(record.currentLocalRevision),
        isBinary: record.isBinary,
        isNom: record.isNom,
        local: normalizeSyncConflictSide(record.local, transportKind),
        localChangedSinceDetection: record.localChangedSinceDetection,
        remote: normalizeSyncConflictSide(record.remote, transportKind),
        report: normalizeSyncConflictReport(record.report, transportKind),
    };
}

/**
 * Validates the committed outcome payload returned by `resolveSyncConflict`.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {ResolveSyncConflictResult}
 */
export function normalizeResolveSyncConflictResult(payload, transportKind) {
    const message = "Backend returned an invalid sync conflict resolution result.";
    const record = requireRecord(payload, message, transportKind);
    if (
        typeof record.conflictId !== "string" ||
        record.conflictId.length === 0 ||
        typeof record.relativePath !== "string" ||
        typeof record.strategy !== "string" ||
        !Number.isFinite(record.remainingConflictCount) ||
        /** @type {number} */ (record.remainingConflictCount) < 0
    ) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        conflictCopyPath: normalizeOptionalString(record.conflictCopyPath),
        conflictId: record.conflictId,
        entityId: normalizeOptionalString(record.entityId),
        indexStatus: normalizeIndexStatus(record.indexStatus, transportKind),
        relativePath: record.relativePath,
        remainingConflictCount: /** @type {number} */ (record.remainingConflictCount),
        revision: normalizeOptionalString(record.revision),
        strategy: /** @type {SyncConflictResolutionStrategy} */ (record.strategy),
    };
}

/**
 * Validates one `.nom` per-block diff record inside a sync conflict detail payload.
 * @param {unknown} payload Raw block diff entry.
 * @param {string} transportKind Origin transport identifier.
 * @returns {SyncConflictBlockDiff}
 */
function normalizeSyncConflictBlockDiff(payload, transportKind) {
    const message = "Backend returned an invalid sync conflict block diff.";
    const record = requireRecord(payload, message, transportKind);
    if (typeof record.blockId !== "string" || typeof record.status !== "string") {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        baseText: normalizeOptionalString(record.baseText),
        blockId: record.blockId,
        directive: normalizeOptionalString(record.directive),
        localDeletedAt: normalizeOptionalString(record.localDeletedAt),
        localModified: normalizeOptionalString(record.localModified),
        localText: normalizeOptionalString(record.localText),
        remoteDeletedAt: normalizeOptionalString(record.remoteDeletedAt),
        remoteModified: normalizeOptionalString(record.remoteModified),
        remoteText: normalizeOptionalString(record.remoteText),
        status: /** @type {SyncConflictBlockStatus} */ (record.status),
    };
}

/**
 * Validates one side snapshot (`base`, `local`, or `remote`) inside a sync conflict detail payload.
 * @param {unknown} payload Raw side snapshot object.
 * @param {string} transportKind Origin transport identifier.
 * @returns {SyncConflictSideSnapshot}
 */
function normalizeSyncConflictSide(payload, transportKind) {
    const message = "Backend returned an invalid sync conflict side snapshot.";
    const record = requireRecord(payload, message, transportKind);
    if (
        typeof record.exists !== "boolean" ||
        typeof record.isBinary !== "boolean" ||
        typeof record.truncated !== "boolean"
    ) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    const byteSize =
        typeof record.byteSize === "number" && Number.isFinite(record.byteSize)
            ? record.byteSize
            : null;
    return {
        byteSize,
        exists: record.exists,
        isBinary: record.isBinary,
        path: normalizeOptionalString(record.path),
        revision: normalizeOptionalString(record.revision),
        text: normalizeOptionalString(record.text),
        truncated: record.truncated,
    };
}

/**
 * Validates the aggregate synchronization status payload returned by `getSyncStatus`.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {SyncStatus}
 */
export function normalizeSyncStatus(payload, transportKind) {
    const message = "Backend returned an invalid sync status payload.";
    const record = requireRecord(payload, message, transportKind);
    if (
        !Number.isFinite(record.baselineEntryCount) ||
        /** @type {number} */ (record.baselineEntryCount) < 0 ||
        typeof record.configured !== "boolean" ||
        typeof record.enabled !== "boolean" ||
        typeof record.hasCredentials !== "boolean" ||
        !Number.isFinite(record.lastSyncGeneration) ||
        /** @type {number} */ (record.lastSyncGeneration) < 0 ||
        typeof record.syncInProgress !== "boolean" ||
        !Number.isFinite(record.syncIntervalSeconds) ||
        /** @type {number} */ (record.syncIntervalSeconds) < 0 ||
        (record.syncMode !== "manual" && record.syncMode !== "interval") ||
        !Number.isFinite(record.unresolvedConflictCount) ||
        /** @type {number} */ (record.unresolvedConflictCount) < 0
    ) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        baselineEntryCount: /** @type {number} */ (record.baselineEntryCount),
        configured: record.configured,
        credentialStorage: normalizeCredentialStorageStatus(record.credentialStorage),
        enabled: record.enabled,
        hasCredentials: record.hasCredentials,
        lastError: normalizeOptionalString(record.lastError),
        lastSyncGeneration: /** @type {number} */ (record.lastSyncGeneration),
        lastSyncedAt: normalizeOptionalString(record.lastSyncedAt),
        syncInProgress: record.syncInProgress,
        syncIntervalSeconds: /** @type {number} */ (record.syncIntervalSeconds),
        syncMode: /** @type {WebDavSyncMode} */ (record.syncMode),
        unresolvedConflictCount: /** @type {number} */ (record.unresolvedConflictCount),
    };
}

/**
 * Validates the synchronization cycle summary returned by `triggerSync`.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {SyncCycleSummary}
 */
export function normalizeSyncCycleSummary(payload, transportKind) {
    const message = "Backend returned an invalid sync cycle summary.";
    const record = requireRecord(payload, message, transportKind);
    const conflicts = normalizeSyncConflictList(record.conflicts ?? [], transportKind);
    return {
        conflicts,
        deferredLocalOcc: normalizeStringArray(record.deferredLocalOcc, message, transportKind),
        deletedLocal: normalizeStringArray(record.deletedLocal, message, transportKind),
        deletedRemote: normalizeStringArray(record.deletedRemote, message, transportKind),
        merged: normalizeStringArray(record.merged, message, transportKind),
        movedLocal: normalizeStringArray(record.movedLocal, message, transportKind),
        movedRemote: normalizeStringArray(record.movedRemote, message, transportKind),
        pulled: normalizeStringArray(record.pulled, message, transportKind),
        pushed: normalizeStringArray(record.pushed, message, transportKind),
        unchanged: normalizeStringArray(record.unchanged, message, transportKind),
    };
}

/**
 * Validates the sanitized WebDAV sync configuration returned by `getWebdavSyncConfig` or `configureWebdavSync`.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {WebDavSyncConfig}
 */
export function normalizeWebdavSyncConfig(payload, transportKind) {
    const message = "Backend returned an invalid WebDAV sync configuration.";
    const record = requireRecord(payload, message, transportKind);
    if (
        typeof record.allowInsecureLocalHttp !== "boolean" ||
        typeof record.basePath !== "string" ||
        typeof record.configured !== "boolean" ||
        typeof record.enabled !== "boolean" ||
        typeof record.hasCredentials !== "boolean" ||
        !Number.isFinite(record.syncIntervalSeconds) ||
        /** @type {number} */ (record.syncIntervalSeconds) < 0 ||
        (record.syncMode !== "manual" && record.syncMode !== "interval") ||
        typeof record.url !== "string" ||
        typeof record.username !== "string"
    ) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        allowInsecureLocalHttp: record.allowInsecureLocalHttp,
        basePath: record.basePath,
        configured: record.configured,
        credentialStorage: normalizeCredentialStorageStatus(record.credentialStorage),
        enabled: record.enabled,
        hasCredentials: record.hasCredentials,
        syncIntervalSeconds: /** @type {number} */ (record.syncIntervalSeconds),
        syncMode: /** @type {WebDavSyncMode} */ (record.syncMode),
        url: record.url,
        username: record.username,
    };
}

/**
 * Validates the diagnostic connection probe outcome returned by `testWebdavConnection`.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {WebDavConnectionTestResult}
 */
export function normalizeWebdavConnectionTestResult(payload, transportKind) {
    const message = "Backend returned an invalid WebDAV connection test result.";
    const record = requireRecord(payload, message, transportKind);
    if (
        typeof record.baseCollectionExists !== "boolean" ||
        typeof record.basePath !== "string" ||
        typeof record.endpointUrl !== "string" ||
        !Number.isFinite(record.latencyMs) ||
        /** @type {number} */ (record.latencyMs) < 0 ||
        typeof record.message !== "string" ||
        typeof record.ok !== "boolean"
    ) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    const httpStatus =
        typeof record.httpStatus === "number" && Number.isFinite(record.httpStatus)
            ? record.httpStatus
            : null;
    return {
        baseCollectionExists: record.baseCollectionExists,
        basePath: record.basePath,
        davHeader: normalizeOptionalString(record.davHeader),
        endpointUrl: record.endpointUrl,
        errorCode: normalizeOptionalString(record.errorCode),
        httpStatus,
        latencyMs: /** @type {number} */ (record.latencyMs),
        message: record.message,
        ok: record.ok,
    };
}

/**
 * Validates optional non-secret credential storage backend metadata with safe defaults.
 * @param {unknown} payload Candidate `credentialStorage` object.
 * @returns {CredentialStorageStatus}
 */
export function normalizeCredentialStorageStatus(payload) {
    if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
        return {
            backend: "session_memory",
            fallbackActive: false,
            fallbackReason: null,
            persistent: false,
        };
    }
    const record = /** @type {Record<string, unknown>} */ (payload);
    const backend =
        typeof record.backend === "string" && VALID_CREDENTIAL_STORAGE_BACKENDS.has(record.backend)
            ? /** @type {CredentialStorageBackend} */ (record.backend)
            : "session_memory";
    const fallbackActive = record.fallbackActive === true;
    const persistent =
        typeof record.persistent === "boolean"
            ? record.persistent
            : backend === "os_keyring" || backend === "environment";
    return {
        backend,
        fallbackActive,
        fallbackReason: normalizeOptionalString(record.fallbackReason),
        persistent,
    };
}

/**
 * Coerces an optional string wire property to `string | null`.
 * @param {unknown} value Candidate property value.
 * @returns {string | null}
 */
function normalizeOptionalString(value) {
    return typeof value === "string" ? value : null;
}

/**
 * Validates a required array of strings on a sync payload.
 * @param {unknown} value Candidate array property.
 * @param {string} message Error message when invalid.
 * @param {string} transportKind Origin transport identifier.
 * @returns {Array<string>}
 */
function normalizeStringArray(value, message, transportKind) {
    const raw = requireArray(value, message, transportKind);
    return raw.filter((entry) => typeof entry === "string");
}
