// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Wire DTO normalizer for bounded media and image container header probe reports.
 */

import { TransportError, requireArray, requireRecord } from "./errors.js";

const VALID_MEDIA_PROBE_KINDS = new Set(["audio", "image", "unknown", "video"]);

/**
 * Validates a privacy-safe media and image container header probe payload returned by
 * `probeVaultMedia`, `pluginProbeVaultMedia`, or `probeSystemFileGrantMedia`.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {MediaProbeReport}
 */
export function normalizeMediaProbeReport(payload, transportKind) {
    const message = "Backend returned an invalid media probe report.";
    const record = requireRecord(payload, message, transportKind);
    const hasValidCoreFields =
        typeof record.container === "string" &&
        typeof record.declaredMime === "string" &&
        typeof record.extension === "string" &&
        typeof record.extensionMismatch === "boolean" &&
        typeof record.mediaKind === "string" &&
        VALID_MEDIA_PROBE_KINDS.has(record.mediaKind) &&
        Number.isFinite(record.sizeBytes) &&
        /** @type {number} */ (record.sizeBytes) >= 0 &&
        Number.isInteger(record.subtitleTrackCount) &&
        /** @type {number} */ (record.subtitleTrackCount) >= 0;
    if (!hasValidCoreFields) {
        throw new TransportError("invalid_response", message, transportKind);
    }

    const rawAudioTracks = requireArray(record.audioTracks, message, transportKind);
    const rawVideoTracks = requireArray(record.videoTracks, message, transportKind);
    const rawIssues = requireArray(record.issues, message, transportKind);
    /** @type {Array<string>} */
    const issues = [];
    for (const issue of rawIssues) {
        if (typeof issue !== "string") {
            throw new TransportError("invalid_response", message, transportKind);
        }
        issues.push(issue);
    }

    return {
        audioTracks: rawAudioTracks.map((track) =>
            normalizeMediaProbeAudioTrack(track, transportKind)
        ),
        bitrateKbps: normalizeOptionalPositiveNumber(record.bitrateKbps),
        container: /** @type {string} */ (record.container),
        containerBrand: normalizeOptionalString(record.containerBrand),
        declaredMime: /** @type {string} */ (record.declaredMime),
        detectedMime: normalizeOptionalString(record.detectedMime),
        durationMs: normalizeOptionalNonNegativeNumber(record.durationMs),
        extension: /** @type {string} */ (record.extension),
        extensionMismatch: /** @type {boolean} */ (record.extensionMismatch),
        image:
            record.image === null || record.image === undefined
                ? null
                : normalizeMediaProbeImageInfo(record.image, transportKind),
        issues,
        mediaKind: /** @type {MediaProbeKind} */ (record.mediaKind),
        moovPlacement: normalizeOptionalString(record.moovPlacement),
        sizeBytes: /** @type {number} */ (record.sizeBytes),
        subtitleTrackCount: /** @type {number} */ (record.subtitleTrackCount),
        videoTracks: rawVideoTracks.map((track) =>
            normalizeMediaProbeVideoTrack(track, transportKind)
        ),
    };
}

/**
 * Validates one audio track entry inside a [`MediaProbeReport`].
 * @param {unknown} payload Raw track record.
 * @param {string} transportKind Origin transport identifier.
 * @returns {MediaProbeAudioTrack}
 */
function normalizeMediaProbeAudioTrack(payload, transportKind) {
    const message = "Backend returned an invalid media probe audio track.";
    const record = requireRecord(payload, message, transportKind);
    if (typeof record.codecId !== "string" || typeof record.codecName !== "string") {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        bitDepth: normalizeOptionalPositiveNumber(record.bitDepth),
        bitrateKbps: normalizeOptionalPositiveNumber(record.bitrateKbps),
        channels: normalizeOptionalPositiveNumber(record.channels),
        codecId: record.codecId,
        codecName: record.codecName,
        codecRfc6381: normalizeOptionalString(record.codecRfc6381),
        sampleRateHz: normalizeOptionalPositiveNumber(record.sampleRateHz),
    };
}

/**
 * Validates header-only image technical metadata inside a [`MediaProbeReport`].
 * @param {unknown} payload Raw image metadata record.
 * @param {string} transportKind Origin transport identifier.
 * @returns {MediaProbeImageInfo}
 */
function normalizeMediaProbeImageInfo(payload, transportKind) {
    const message = "Backend returned an invalid media probe image metadata block.";
    const record = requireRecord(payload, message, transportKind);
    if (typeof record.animated !== "boolean" || typeof record.format !== "string") {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        animated: record.animated,
        bitDepth: normalizeOptionalPositiveNumber(record.bitDepth),
        colorSpace: normalizeOptionalString(record.colorSpace),
        compression: normalizeOptionalString(record.compression),
        format: record.format,
        frameCountHint: normalizeOptionalPositiveNumber(record.frameCountHint),
        hasAlpha: typeof record.hasAlpha === "boolean" ? record.hasAlpha : null,
        height: normalizeOptionalPositiveNumber(record.height),
        width: normalizeOptionalPositiveNumber(record.width),
    };
}

/**
 * Validates one video track entry inside a [`MediaProbeReport`].
 * @param {unknown} payload Raw track record.
 * @param {string} transportKind Origin transport identifier.
 * @returns {MediaProbeVideoTrack}
 */
function normalizeMediaProbeVideoTrack(payload, transportKind) {
    const message = "Backend returned an invalid media probe video track.";
    const record = requireRecord(payload, message, transportKind);
    if (typeof record.codecId !== "string" || typeof record.codecName !== "string") {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        codecId: record.codecId,
        codecName: record.codecName,
        codecRfc6381: normalizeOptionalString(record.codecRfc6381),
        fpsX100: normalizeOptionalPositiveNumber(record.fpsX100),
        height: normalizeOptionalPositiveNumber(record.height),
        width: normalizeOptionalPositiveNumber(record.width),
    };
}

/**
 * Coerces an optional finite non-negative integer field to `number | null`.
 * @param {unknown} value Candidate numeric field.
 * @returns {number | null}
 */
function normalizeOptionalNonNegativeNumber(value) {
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Coerces an optional finite positive integer field to `number | null`.
 * @param {unknown} value Candidate numeric field.
 * @returns {number | null}
 */
function normalizeOptionalPositiveNumber(value) {
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * Coerces an optional non-empty string field to `string | null`.
 * @param {unknown} value Candidate string field.
 * @returns {string | null}
 */
function normalizeOptionalString(value) {
    return typeof value === "string" && value.length > 0 ? value : null;
}
