// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Runtime DTO normalizers for Stratomicon's central Cache API (`LOCAL_CACHE` persistent and
 * `LOCAL_TEMP` session-ephemeral partitions).
 */

import { TransportError, requireArray, requireRecord } from "./errors.js";

/**
 * Validates a `clearCache` or `pluginCacheClear` summary payload.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {CacheClearReport}
 */
export function normalizeCacheClearReport(payload, transportKind) {
    const message = "Backend returned an invalid cache clear report.";
    const record = requireRecord(payload, message, transportKind);
    if (
        !isNonNegativeFiniteNumber(record.removedBytes) ||
        !isNonNegativeFiniteNumber(record.removedEntries) ||
        (record.scope !== "persistent" && record.scope !== "temp" && record.scope !== "all")
    ) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        removedBytes: /** @type {number} */ (record.removedBytes),
        removedEntries: /** @type {number} */ (record.removedEntries),
        scope: record.scope,
    };
}

/**
 * Validates a `pluginCacheDelete` summary payload.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {CacheDeleteReport}
 */
export function normalizeCacheDeleteReport(payload, transportKind) {
    const message = "Backend returned an invalid cache delete report.";
    const record = requireRecord(payload, message, transportKind);
    if (typeof record.deleted !== "boolean" || typeof record.key !== "string") {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        deleted: record.deleted,
        key: record.key,
    };
}

/**
 * Validates lightweight cache entry metadata returned by `pluginCachePut` and `pluginCacheList`.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {CacheEntryMeta}
 */
export function normalizeCacheEntryMeta(payload, transportKind) {
    const message = "Backend returned invalid cache entry metadata.";
    const record = requireRecord(payload, message, transportKind);
    if (
        typeof record.contentType !== "string" ||
        typeof record.key !== "string" ||
        !isNonNegativeFiniteNumber(record.sizeBytes) ||
        !isNonNegativeFiniteNumber(record.updatedAtMs)
    ) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        contentType: record.contentType,
        key: record.key,
        sizeBytes: /** @type {number} */ (record.sizeBytes),
        updatedAtMs: /** @type {number} */ (record.updatedAtMs),
    };
}

/**
 * Validates a `pluginCacheGet` response envelope (`{ entry: CacheEntry | null }`).
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {CacheGetResponse}
 */
export function normalizeCacheGetResponse(payload, transportKind) {
    const message = "Backend returned an invalid cache get response.";
    const record = requireRecord(payload, message, transportKind);
    if (record.entry === null || record.entry === undefined) {
        return { entry: null };
    }
    const entry = requireRecord(record.entry, message, transportKind);
    if (
        typeof entry.contentType !== "string" ||
        typeof entry.dataBase64 !== "string" ||
        typeof entry.key !== "string" ||
        !isNonNegativeFiniteNumber(entry.sizeBytes) ||
        !isNonNegativeFiniteNumber(entry.updatedAtMs)
    ) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        entry: {
            contentType: entry.contentType,
            dataBase64: entry.dataBase64,
            key: entry.key,
            sizeBytes: /** @type {number} */ (entry.sizeBytes),
            updatedAtMs: /** @type {number} */ (entry.updatedAtMs),
        },
    };
}

/**
 * Validates a `pluginCacheList` metadata listing payload.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {CacheListResult}
 */
export function normalizeCacheList(payload, transportKind) {
    const message = "Backend returned an invalid cache listing payload.";
    const record = requireRecord(payload, message, transportKind);
    if (!isNonNegativeFiniteNumber(record.totalBytes)) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    const rawEntries = requireArray(record.entries, message, transportKind);
    const entries = rawEntries.map((item) => normalizeCacheEntryMeta(item, transportKind));
    return {
        entries,
        totalBytes: /** @type {number} */ (record.totalBytes),
    };
}

/**
 * Validates host-wide and active-vault cache disk usage statistics returned by `getCacheStats`.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {CacheStats}
 */
export function normalizeCacheStats(payload, transportKind) {
    const message = "Backend returned invalid cache statistics.";
    const record = requireRecord(payload, message, transportKind);
    const numericFields = [
        "persistentBytes",
        "persistentEntries",
        "persistentQuotaBytes",
        "tempBytes",
        "tempEntries",
        "vaultPersistentBytes",
        "vaultPersistentEntries",
        "vaultTempBytes",
        "vaultTempEntries",
    ];
    for (const field of numericFields) {
        if (!isNonNegativeFiniteNumber(record[field])) {
            throw new TransportError("invalid_response", message, transportKind);
        }
    }
    const rawPartitions = requireArray(record.pluginPartitions, message, transportKind);
    const pluginPartitions = rawPartitions.map((item) =>
        normalizePluginCachePartitionStats(item, transportKind)
    );
    return {
        persistentBytes: /** @type {number} */ (record.persistentBytes),
        persistentEntries: /** @type {number} */ (record.persistentEntries),
        persistentQuotaBytes: /** @type {number} */ (record.persistentQuotaBytes),
        pluginPartitions,
        tempBytes: /** @type {number} */ (record.tempBytes),
        tempEntries: /** @type {number} */ (record.tempEntries),
        vaultPersistentBytes: /** @type {number} */ (record.vaultPersistentBytes),
        vaultPersistentEntries: /** @type {number} */ (record.vaultPersistentEntries),
        vaultTempBytes: /** @type {number} */ (record.vaultTempBytes),
        vaultTempEntries: /** @type {number} */ (record.vaultTempEntries),
    };
}

/**
 * Validates isolated per-plugin cache disk usage telemetry returned by `pluginCacheStats`.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {PluginCacheStats}
 */
export function normalizePluginCacheStats(payload, transportKind) {
    const message = "Backend returned invalid plugin cache statistics.";
    const record = requireRecord(payload, message, transportKind);
    const numericFields = [
        "persistentBytes",
        "persistentEntries",
        "persistentQuotaBytes",
        "tempBytes",
        "tempEntries",
        "tempQuotaBytes",
    ];
    if (typeof record.pluginId !== "string" || record.pluginId.length === 0) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    for (const field of numericFields) {
        if (!isNonNegativeFiniteNumber(record[field])) {
            throw new TransportError("invalid_response", message, transportKind);
        }
    }
    return {
        persistentBytes: /** @type {number} */ (record.persistentBytes),
        persistentEntries: /** @type {number} */ (record.persistentEntries),
        persistentQuotaBytes: /** @type {number} */ (record.persistentQuotaBytes),
        pluginId: record.pluginId,
        tempBytes: /** @type {number} */ (record.tempBytes),
        tempEntries: /** @type {number} */ (record.tempEntries),
        tempQuotaBytes: /** @type {number} */ (record.tempQuotaBytes),
    };
}

/**
 * Returns `true` when `value` is a finite non-negative number.
 * @param {unknown} value Candidate number.
 * @returns {boolean}
 */
function isNonNegativeFiniteNumber(value) {
    return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * Validates one per-plugin breakdown record inside `CacheStats.pluginPartitions`.
 * @param {unknown} payload Raw partition record.
 * @param {string} transportKind Origin transport identifier.
 * @returns {PluginCachePartitionStats}
 */
function normalizePluginCachePartitionStats(payload, transportKind) {
    const message = "Backend returned invalid plugin cache partition statistics.";
    const record = requireRecord(payload, message, transportKind);
    if (
        typeof record.pluginId !== "string" ||
        record.pluginId.length === 0 ||
        !isNonNegativeFiniteNumber(record.persistentBytes) ||
        !isNonNegativeFiniteNumber(record.persistentEntries) ||
        !isNonNegativeFiniteNumber(record.tempBytes) ||
        !isNonNegativeFiniteNumber(record.tempEntries)
    ) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        persistentBytes: /** @type {number} */ (record.persistentBytes),
        persistentEntries: /** @type {number} */ (record.persistentEntries),
        pluginId: record.pluginId,
        tempBytes: /** @type {number} */ (record.tempBytes),
        tempEntries: /** @type {number} */ (record.tempEntries),
    };
}
