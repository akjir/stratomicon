// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Wire DTO normalizers for central thumbnails, system thumbnail capability tokens,
 * disposable cache telemetry, and Tier B structured file previews.
 */

import { TransportError, requireArray, requireRecord } from "./errors.js";

const PREVIEW_KINDS = new Set([
    "archive",
    "audio",
    "binary",
    "document",
    "folder",
    "image",
    "pdf",
    "text",
    "video",
]);

/**
 * Validates a Tier B structured file or folder preview payload.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {FilePreview}
 */
export function normalizeFilePreview(payload, transportKind) {
    const message = "Backend returned an invalid file preview payload.";
    const record = requireRecord(payload, message, transportKind);
    const kind = typeof record.kind === "string" ? record.kind : "";
    if (
        !PREVIEW_KINDS.has(kind) ||
        typeof record.fileName !== "string" ||
        typeof record.title !== "string" ||
        typeof record.mimeType !== "string" ||
        !Number.isFinite(record.sizeBytes) ||
        /** @type {number} */ (record.sizeBytes) < 0
    ) {
        throw new TransportError("invalid_response", message, transportKind);
    }

    const rawExcerptLines = requireArray(
        record.excerptLines ?? [],
        message,
        transportKind
    );
    const excerptLines = [];
    for (const line of rawExcerptLines) {
        if (typeof line !== "string") {
            throw new TransportError("invalid_response", message, transportKind);
        }
        excerptLines.push(line);
    }

    const rawMetadata = requireArray(record.metadata ?? [], message, transportKind);
    const metadata = [];
    for (const item of rawMetadata) {
        const entry = requireRecord(item, message, transportKind);
        if (
            typeof entry.key !== "string" ||
            typeof entry.label !== "string" ||
            typeof entry.value !== "string"
        ) {
            throw new TransportError("invalid_response", message, transportKind);
        }
        metadata.push({
            key: entry.key,
            label: entry.label,
            value: entry.value,
        });
    }

    return {
        animated: Boolean(record.animated),
        coverRelativePath:
            typeof record.coverRelativePath === "string" && record.coverRelativePath.length > 0
                ? record.coverRelativePath
                : null,
        excerptLines,
        fileName: record.fileName,
        height: normalizeOptionalPositiveInt(record.height),
        kind: /** @type {FilePreviewKind} */ (kind),
        metadata,
        mimeType: record.mimeType,
        sizeBytes: /** @type {number} */ (record.sizeBytes),
        thumbnailSupported: Boolean(record.thumbnailSupported),
        title: record.title,
        width: normalizeOptionalPositiveInt(record.width),
    };
}

/**
 * Validates a desktop `pluginResolveSystemThumbnailToken` response payload.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {ResolvedSystemThumbnailToken}
 */
export function normalizeResolvedSystemThumbnailToken(payload, transportKind) {
    const message = "Backend returned an invalid system thumbnail token response.";
    const record = requireRecord(payload, message, transportKind);
    if (record.status === "vault_file") {
        if (typeof record.relativePath !== "string" || record.relativePath.length === 0) {
            throw new TransportError("invalid_response", message, transportKind);
        }
        return {
            relativePath: record.relativePath,
            status: "vault_file",
        };
    }
    if (record.status === "unsupported") {
        if (typeof record.mimeType !== "string") {
            throw new TransportError("invalid_response", message, transportKind);
        }
        return {
            animated: Boolean(record.animated),
            mimeType: record.mimeType,
            status: "unsupported",
        };
    }
    if (
        record.status !== "ready" ||
        typeof record.token !== "string" ||
        !/^[0-9A-Za-z]{44}$/.test(record.token) ||
        typeof record.contentType !== "string" ||
        typeof record.etag !== "string" ||
        typeof record.providerId !== "string" ||
        !Number.isFinite(record.width) ||
        !Number.isFinite(record.height)
    ) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        animated: Boolean(record.animated),
        cacheHit: Boolean(record.cacheHit),
        contentType: record.contentType,
        etag: record.etag,
        height: /** @type {number} */ (record.height),
        providerId: record.providerId,
        sourceHeight: normalizeOptionalPositiveInt(record.sourceHeight),
        sourceWidth: normalizeOptionalPositiveInt(record.sourceWidth),
        status: "ready",
        token: record.token,
        width: /** @type {number} */ (record.width),
    };
}

/**
 * Validates disposable thumbnail cache disk statistics.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {ThumbnailCacheStats}
 */
export function normalizeThumbnailCacheStats(payload, transportKind) {
    const message = "Backend returned invalid thumbnail cache statistics.";
    const record = requireRecord(payload, message, transportKind);
    const fields = [
        "maxCacheBytes",
        "systemBytes",
        "systemEntries",
        "totalBytes",
        "totalEntries",
        "vaultBytes",
        "vaultEntries",
    ];
    for (const field of fields) {
        if (!Number.isFinite(record[field]) || /** @type {number} */ (record[field]) < 0) {
            throw new TransportError("invalid_response", message, transportKind);
        }
    }
    return {
        maxCacheBytes: /** @type {number} */ (record.maxCacheBytes),
        systemBytes: /** @type {number} */ (record.systemBytes),
        systemEntries: /** @type {number} */ (record.systemEntries),
        totalBytes: /** @type {number} */ (record.totalBytes),
        totalEntries: /** @type {number} */ (record.totalEntries),
        vaultBytes: /** @type {number} */ (record.vaultBytes),
        vaultEntries: /** @type {number} */ (record.vaultEntries),
    };
}

/**
 * Validates a `clearThumbnailCache` summary payload.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {ThumbnailClearReport}
 */
export function normalizeThumbnailClearReport(payload, transportKind) {
    const message = "Backend returned an invalid thumbnail clear report.";
    const record = requireRecord(payload, message, transportKind);
    if (
        !Number.isFinite(record.removedBytes) ||
        /** @type {number} */ (record.removedBytes) < 0 ||
        !Number.isFinite(record.removedEntries) ||
        /** @type {number} */ (record.removedEntries) < 0
    ) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        removedBytes: /** @type {number} */ (record.removedBytes),
        removedEntries: /** @type {number} */ (record.removedEntries),
    };
}

/**
 * Validates an RPC `ThumbnailResolutionDto` payload (`ready` with base64 bytes or `unsupported`).
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {ThumbnailResolution}
 */
export function normalizeThumbnailResolution(payload, transportKind) {
    const message = "Backend returned an invalid thumbnail resolution payload.";
    const record = requireRecord(payload, message, transportKind);
    if (record.status === "unsupported") {
        if (typeof record.mimeType !== "string") {
            throw new TransportError("invalid_response", message, transportKind);
        }
        return {
            animated: Boolean(record.animated),
            mimeType: record.mimeType,
            status: "unsupported",
        };
    }
    if (
        record.status !== "ready" ||
        typeof record.bytesBase64 !== "string" ||
        record.bytesBase64.length === 0 ||
        typeof record.contentType !== "string" ||
        typeof record.etag !== "string" ||
        typeof record.providerId !== "string" ||
        !Number.isFinite(record.width) ||
        !Number.isFinite(record.height)
    ) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        animated: Boolean(record.animated),
        bytesBase64: record.bytesBase64,
        cacheHit: Boolean(record.cacheHit),
        contentType: record.contentType,
        etag: record.etag,
        height: /** @type {number} */ (record.height),
        providerId: record.providerId,
        sourceHeight: normalizeOptionalPositiveInt(record.sourceHeight),
        sourceWidth: normalizeOptionalPositiveInt(record.sourceWidth),
        status: "ready",
        width: /** @type {number} */ (record.width),
    };
}

/**
 * Normalizes an optional positive integer dimension field.
 * @param {unknown} value Candidate dimension.
 * @returns {number | null}
 */
function normalizeOptionalPositiveInt(value) {
    return typeof value === "number" && Number.isFinite(value) && value > 0
        ? Math.round(value)
        : null;
}
