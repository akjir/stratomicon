// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Wire DTO normalizers for persistent synchronization conflict reports, inspection details,
 * per-block diffs, and OCC-protected resolution results.
 */

import { TransportError, requireArray, requireRecord } from "./transport_errors.js";
import { normalizeIndexStatus } from "./transport_norm_nom.js";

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
 * Coerces an optional string wire property to `string | null`.
 * @param {unknown} value Candidate property value.
 * @returns {string | null}
 */
function normalizeOptionalString(value) {
    return typeof value === "string" ? value : null;
}
