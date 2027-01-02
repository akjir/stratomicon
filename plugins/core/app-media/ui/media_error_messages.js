// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure privacy-safe container/codec display labels and human-readable error/warning message
 * builders shared across `app-media` diagnostics, stream/image loaders, and viewports.
 *
 * Strictly formats static container metadata, RFC 6381 codec tokens, DOM error constants, and
 * sanitized engine messages; never accepts or emits raw file paths, filenames, URLs, or tokens.
 */

export const CONTAINER_LABELS = new Map([
    ["3gp", "3GP"],
    ["adts_aac", "ADTS AAC"],
    ["asf", "ASF (WMV)"],
    ["avi", "AVI"],
    ["avif", "AVIF"],
    ["bmp", "BMP"],
    ["flac", "FLAC"],
    ["gif", "GIF"],
    ["heif", "HEIF"],
    ["ico", "ICO"],
    ["jpeg", "JPEG"],
    ["m4a", "M4A"],
    ["m4v", "M4V"],
    ["matroska", "Matroska (MKV)"],
    ["mov", "QuickTime (MOV)"],
    ["mp3", "MP3"],
    ["mp4", "MP4"],
    ["mpeg", "MPEG"],
    ["ogg", "Ogg"],
    ["png", "PNG"],
    ["realmedia", "RealMedia (RM)"],
    ["svg", "SVG"],
    ["wav", "WAV"],
    ["webm", "WebM"],
    ["webp", "WebP"],
]);

export const ISSUE_DIAGNOSTIC_LABELS = new Map([
    ["box_limit_exceeded", "Container header box limit exceeded"],
    ["container_extension_mismatch", "Container format does not match file extension"],
    ["corrupt_container_structure", "Container header structure is corrupt"],
    ["drm_encrypted_stream", "Media stream is DRM-encrypted and cannot be decoded"],
    ["empty_file", "File is empty"],
    ["forbidden_xml_construct", "SVG contains forbidden XML DOCTYPE or ENTITY declarations"],
    ["missing_moov", "Missing MP4 moov metadata atom"],
    ["moov_too_large", "MP4 moov atom exceeds header probe limit"],
    ["no_media_tracks", "Container contains no playable media tracks"],
    ["truncated_header", "Media container header is truncated"],
    ["unrecognized_container", "Unrecognized media or image container header"],
    ["unsupported_wav_format_tag", "WAV uses an unsupported non-PCM audio format tag"],
]);

const AUDIO_WARNING_PRIORITY = Object.freeze([
    "audio_codec_unsupported",
    "audio_track_unavailable",
    "audio_decode_stalled",
]);

const CONTAINER_WARNING_PRIORITY = Object.freeze([
    "container_issue",
    "container_unsupported",
    "no_playable_source",
]);

const MEDIA_ERROR_CODE_NAMES = Object.freeze({
    1: "MEDIA_ERR_ABORTED",
    2: "MEDIA_ERR_NETWORK",
    3: "MEDIA_ERR_DECODE",
    4: "MEDIA_ERR_SRC_NOT_SUPPORTED",
});

export const PLAYBACK_BREAKING_CONTAINER_ISSUES = new Set([
    "box_limit_exceeded",
    "corrupt_container_structure",
    "drm_encrypted_stream",
    "empty_file",
    "missing_moov",
    "moov_too_large",
    "no_media_tracks",
    "truncated_header",
    "unrecognized_container",
]);

const STALL_WARNING_PRIORITY = Object.freeze(["load_stalled", "playback_stalled"]);

const VIDEO_WARNING_PRIORITY = Object.freeze([
    "video_codec_unsupported",
    "video_track_unavailable",
    "video_decode_stalled",
]);

/**
 * Builds structured fields, machine reason code, and a precise Sentence-case diagnostic message
 * for an unsupported audio or video codec warning (`media.<kind>_audio_codec_unsupported` or
 * `media.video_codec_unsupported`).
 * @param {{
 *   capabilities: import("./media_playback_diagnostics.js").MediaCapabilitySnapshot | null,
 *   extension: string,
 *   mediaKind: "audio" | "video",
 *   report: MediaProbeReport,
 *   sourceKind: string,
 *   trackKind: "audio" | "video",
 * }} input Unsupported codec context.
 * @returns {{
 *   fields: Record<string, boolean | number | string>,
 *   message: string,
 *   reason: string,
 * }}
 */
export function buildCodecUnsupportedDiagnostic(input) {
    const { capabilities, extension, mediaKind, report, sourceKind, trackKind } = input;
    const containerLabel = formatContainerDisplayLabel(report.container);
    const containerClause =
        report.container && report.container !== "unknown" ? ` in ${containerLabel}` : "";
    /** @type {Record<string, boolean | number | string>} */
    const fields = {
        container: report.container,
        extension: report.extension || extension,
        sourceKind,
    };
    if (report.containerBrand) {
        fields.containerBrand = report.containerBrand;
    }
    if (report.detectedMime) {
        fields.detectedMime = report.detectedMime;
    }
    if (report.issues.length > 0) {
        fields.issues = report.issues.join(",");
    }

    if (trackKind === "video") {
        const primaryVideo = report.videoTracks[0] ?? null;
        const canPlay = capabilities?.videoCodecCanPlay ?? "unavailable";
        const decodingSupported = capabilities?.videoDecodingSupported ?? null;
        const probedMime = capabilities?.videoProbedMime ?? "";
        const reason = resolveCapabilityFailureReason(canPlay, decodingSupported, false);
        fields.reason = reason;
        fields.videoCodec = primaryVideo?.codecName ?? "unknown";
        fields.videoCodecCanPlay = canPlay;
        if (primaryVideo?.codecId) {
            fields.videoCodecId = primaryVideo.codecId;
        }
        if (primaryVideo?.codecRfc6381) {
            fields.videoCodecRfc6381 = primaryVideo.codecRfc6381;
        }
        if (primaryVideo?.width && primaryVideo?.height) {
            fields.resolution = `${primaryVideo.width}x${primaryVideo.height}`;
        }
        if (primaryVideo?.fpsX100) {
            fields.fps = formatFpsValue(primaryVideo.fpsX100);
        }
        if (typeof decodingSupported === "boolean") {
            fields.videoDecodingSupported = decodingSupported;
        }
        if (probedMime.length > 0) {
            fields.probedMime = probedMime;
        }
        const videoLabel =
            primaryVideo !== null
                ? formatVideoTrackSummary(primaryVideo, report.videoTracks.length, {
                      includeContainerTag: true,
                  })
                : "Video stream";
        const evidence = formatCapabilityEvidence({
            canPlay,
            decodingSupported,
            impactHint: "missing video decoder or unsupported container/codec combination",
            probedMime,
            reason,
        });
        return {
            fields,
            message: `Video codec ${videoLabel}${containerClause} is unsupported by this WebView engine (${evidence}).`,
            reason,
        };
    }

    const primaryAudio = report.audioTracks[0] ?? null;
    const primaryVideo = report.videoTracks[0] ?? null;
    const hasWavTagIssue = report.issues.includes("unsupported_wav_format_tag");
    const canPlay = capabilities?.audioCodecCanPlay ?? "unavailable";
    const decodingSupported = capabilities?.audioDecodingSupported ?? null;
    const probedMime = capabilities?.audioProbedMime ?? "";
    const reason = resolveCapabilityFailureReason(canPlay, decodingSupported, hasWavTagIssue);
    fields.audioCodec = primaryAudio?.codecName ?? "unknown";
    fields.audioCodecCanPlay = canPlay;
    fields.reason = reason;
    if (primaryAudio?.codecId) {
        fields.audioCodecId = primaryAudio.codecId;
    }
    if (primaryAudio?.codecRfc6381) {
        fields.audioCodecRfc6381 = primaryAudio.codecRfc6381;
    }
    if (primaryAudio?.channels) {
        fields.audioChannels = primaryAudio.channels;
    }
    if (primaryAudio?.sampleRateHz) {
        fields.audioSampleRateHz = primaryAudio.sampleRateHz;
    }
    if (primaryAudio?.bitDepth) {
        fields.audioBitDepth = primaryAudio.bitDepth;
    }
    if (primaryAudio?.bitrateKbps) {
        fields.audioBitrateKbps = primaryAudio.bitrateKbps;
    }
    if (typeof decodingSupported === "boolean") {
        fields.audioDecodingSupported = decodingSupported;
    }
    if (probedMime.length > 0) {
        fields.probedMime = probedMime;
    }
    if (primaryVideo !== null) {
        fields.videoCodec = primaryVideo.codecName;
    }
    const audioLabel =
        primaryAudio !== null
            ? formatAudioTrackSummary(primaryAudio, report.audioTracks.length, {
                  includeContainerTag: true,
              })
            : "WAV audio stream";
    const impactHint =
        mediaKind === "video"
            ? "video may play without sound due to a missing codec decoder or unsupported container/codec combination"
            : "missing codec decoder or unsupported container/codec combination";
    const evidence = formatCapabilityEvidence({
        canPlay,
        decodingSupported,
        impactHint,
        probedMime,
        reason,
    });
    return {
        fields,
        message: `Audio codec ${audioLabel}${containerClause} is unsupported by this WebView engine (${evidence}).`,
        reason,
    };
}

/**
 * Builds structured fields, machine reason code, and a factual Sentence-case diagnostic message
 * when the media container MIME itself is reported unsupported by `HTMLMediaElement.canPlayType`
 * (`media.<kind>_container_unsupported`).
 * @param {{
 *   capabilities: import("./media_playback_diagnostics.js").MediaCapabilitySnapshot | null,
 *   extension: string,
 *   mediaKind: "audio" | "video",
 *   report: MediaProbeReport,
 *   sourceKind: string,
 * }} input Unsupported container context.
 * @returns {{
 *   fields: Record<string, boolean | number | string>,
 *   message: string,
 *   reason: string,
 * }}
 */
export function buildContainerUnsupportedDiagnostic(input) {
    const { capabilities, extension, mediaKind, report, sourceKind } = input;
    const containerLabel = formatContainerDisplayLabel(report.container);
    const containerMime = report.detectedMime || report.declaredMime || "";
    const primaryVideo = report.videoTracks[0] ?? null;
    const primaryAudio = report.audioTracks[0] ?? null;
    /** @type {Record<string, boolean | number | string>} */
    const fields = {
        container: report.container,
        containerCanPlay: capabilities?.containerCanPlay ?? "unsupported",
        extension: report.extension || extension,
        reason: "container_can_play_unsupported",
        sourceKind,
    };
    if (report.containerBrand) {
        fields.containerBrand = report.containerBrand;
    }
    if (containerMime.length > 0) {
        fields.detectedMime = containerMime;
    }
    if (report.issues.length > 0) {
        fields.issues = report.issues.join(",");
    }

    const trackParts = [];
    if (primaryVideo !== null) {
        fields.videoCodec = primaryVideo.codecName;
        if (primaryVideo.codecId) {
            fields.videoCodecId = primaryVideo.codecId;
        }
        if (primaryVideo.codecRfc6381) {
            fields.videoCodecRfc6381 = primaryVideo.codecRfc6381;
        }
        trackParts.push(
            `video ${formatVideoTrackSummary(primaryVideo, report.videoTracks.length, {
                includeContainerTag: true,
            })}`
        );
    }
    if (primaryAudio !== null) {
        fields.audioCodec = primaryAudio.codecName;
        if (primaryAudio.codecId) {
            fields.audioCodecId = primaryAudio.codecId;
        }
        if (primaryAudio.codecRfc6381) {
            fields.audioCodecRfc6381 = primaryAudio.codecRfc6381;
        }
        trackParts.push(
            `audio ${formatAudioTrackSummary(primaryAudio, report.audioTracks.length, {
                includeContainerTag: true,
            })}`
        );
    }

    const trackClause = trackParts.length > 0 ? ` (${trackParts.join(", ")})` : "";
    const mimeSuffix = containerMime.length > 0 ? ` for ${containerMime}` : "";
    const impactHint =
        mediaKind === "video"
            ? "playback may show no picture or sound due to an unsupported container format"
            : "playback may produce no sound due to an unsupported container format";
    return {
        fields,
        message: `${containerLabel} container${trackClause} is unsupported by this WebView engine (canPlayType=unsupported${mimeSuffix}; ${impactHint}).`,
        reason: "container_can_play_unsupported",
    };
}

/**
 * Maps an `HTMLMediaElement.error.code` integer to its canonical DOM constant name.
 * @param {number} errorCode Media error code.
 * @returns {string}
 */
export function describeMediaErrorCode(errorCode) {
    return MEDIA_ERROR_CODE_NAMES[/** @type {1 | 2 | 3 | 4} */ (errorCode)] ?? "UNKNOWN";
}

/**
 * Formats one probed audio track into a compact technical summary string.
 * @param {MediaProbeAudioTrack} track Primary audio track.
 * @param {number} totalTracks Total audio track count in the container.
 * @param {{ includeContainerTag?: boolean }} [options] Optional container-tag display flag.
 * @returns {string}
 */
export function formatAudioTrackSummary(track, totalTracks, options = {}) {
    const baseName = track.codecName || track.codecId || "Unknown";
    const qualifier = buildCodecQualifier(
        baseName,
        track.codecRfc6381,
        track.codecId,
        Boolean(options?.includeContainerTag)
    );
    const parts = [qualifier.length > 0 ? `${baseName} (${qualifier})` : baseName];
    if (track.channels) {
        parts.push(track.channels === 1 ? "1ch" : `${track.channels}ch`);
    }
    if (track.sampleRateHz) {
        const khz =
            track.sampleRateHz % 1000 === 0
                ? `${track.sampleRateHz / 1000} kHz`
                : `${(track.sampleRateHz / 1000).toFixed(1)} kHz`;
        parts.push(khz);
    }
    if (track.bitDepth) {
        parts.push(`${track.bitDepth}-bit`);
    }
    if (track.bitrateKbps) {
        parts.push(`${track.bitrateKbps} kbps`);
    }
    if (totalTracks > 1) {
        parts.push(`(+${totalTracks - 1} more)`);
    }
    return parts.join(" · ");
}

/**
 * Formats a canonical lowercase container identifier for display.
 * @param {string} container Canonical container name.
 * @returns {string}
 */
export function formatContainerDisplayLabel(container) {
    const key = String(container ?? "").toLowerCase();
    return CONTAINER_LABELS.get(key) ?? (key.length > 0 ? key.toUpperCase() : "Unknown");
}

/**
 * Formats a human-readable Sentence-case `media.<kind>_container_issue` log message.
 * @param {string} mediaKindLabel Capitalized kind label (`"Audio"`, `"Image"`, or `"Video"`).
 * @param {MediaProbeReport} report Probed container report.
 * @param {string} fallbackExtension Extension fallback when absent on `report`.
 * @returns {string}
 */
export function formatContainerIssueLogMessage(mediaKindLabel, report, fallbackExtension) {
    const containerLabel = formatContainerDisplayLabel(report.container);
    const extension = report.extension || fallbackExtension;
    const issueDescriptions = [];
    const seenLabels = new Set();
    for (const code of report.issues) {
        const label = ISSUE_DIAGNOSTIC_LABELS.get(code) ?? code;
        if (!seenLabels.has(label)) {
            seenLabels.add(label);
            issueDescriptions.push(label);
        }
    }
    if (report.extensionMismatch && issueDescriptions.length === 0) {
        issueDescriptions.push("Container format does not match file extension");
    }
    const headerContext = report.extensionMismatch
        ? `detected ${containerLabel}${report.detectedMime ? ` (${report.detectedMime})` : ""}, declared ${extension}`
        : `${containerLabel} (${extension})`;
    return `${mediaKindLabel} container header reported issues for ${headerContext}: ${issueDescriptions.join("; ")}.`;
}

/**
 * Formats a scaled frame rate (`fpsX100`) cleanly without trailing `.00`.
 * @param {number} fpsX100 Frame rate multiplied by 100.
 * @returns {string}
 */
export function formatFpsValue(fpsX100) {
    if (fpsX100 % 100 === 0) {
        return String(fpsX100 / 100);
    }
    return (fpsX100 / 100).toFixed(2).replace(/0$/, "");
}

/**
 * Formats a precise privacy-safe `media.image_load_error` log message enriched with probed format
 * and issue context.
 * @param {{
 *   extension: string,
 *   mimeType: string,
 *   reason: string,
 *   report: MediaProbeReport | null,
 *   urlScheme: string,
 * }} details Image error context.
 * @returns {string}
 */
export function formatImageErrorLogMessage(details) {
    const base = `Image load failed (${details.extension}, ${details.mimeType}, ${details.reason}) on ${details.urlScheme}`;
    const report = details.report;
    if (report === null) {
        return `${base}.`;
    }
    const contextParts = [];
    if (report.container && report.container !== "unknown") {
        const formatLabel = formatContainerDisplayLabel(report.image?.format || report.container);
        const compression = report.image?.compression ? ` (${report.image.compression})` : "";
        contextParts.push(`detected ${formatLabel}${compression}`);
    }
    if (report.extensionMismatch) {
        contextParts.push("extension mismatch");
    }
    if (report.issues.length > 0) {
        contextParts.push(`issues: ${report.issues.join(", ")}`);
    }
    return contextParts.length > 0 ? `${base}; ${contextParts.join("; ")}.` : `${base}.`;
}

/**
 * Formats a user-facing Sentence-case UI error banner message when an image fails to load,
 * incorporating probed container format, compression, mismatch, and structural issues.
 * @param {{
 *   extension: string,
 *   mimeType: string,
 *   probeState: import("./media_playback_diagnostics.js").MediaProbeDiagnosticState | null,
 *   reason: string,
 *   sourceKind: string,
 * }} details Image UI error context.
 * @returns {string}
 */
export function formatImageLoadErrorMessage(details) {
    const sourceLabel = details.sourceKind === "system" ? "system image" : "vault image";
    const report = details.probeState?.report ?? null;
    const causes = [];
    if (report !== null) {
        const issues = report.issues;
        if (issues.includes("empty_file")) {
            causes.push("file is empty");
        } else if (issues.includes("unrecognized_container")) {
            causes.push("unrecognized image container header");
        } else if (report.extensionMismatch && report.container !== "unknown") {
            const detectedLabel = formatContainerDisplayLabel(report.image?.format || report.container);
            const compression = report.image?.compression ? ` (${report.image.compression})` : "";
            causes.push(`file header is ${detectedLabel}${compression} rather than ${details.extension}`);
        }
        if (issues.includes("truncated_header")) {
            causes.push("image container header is truncated");
        }
        if (issues.includes("corrupt_container_structure")) {
            causes.push("image header structure is corrupt");
        }
        if (causes.length === 0 && report.image !== null) {
            const formatLabel = formatContainerDisplayLabel(report.image.format || report.container);
            const compression = report.image.compression ? ` (${report.image.compression})` : "";
            causes.push(`${formatLabel}${compression} could not be decoded by this WebView engine`);
        }
    }
    if (
        details.reason === "fallback_empty_payload" ||
        details.reason === "fallback_decode_failed" ||
        details.reason === "fallback_load_failed" ||
        details.reason === "pool_empty_handle"
    ) {
        causes.push(`image fallback failed (${details.reason})`);
    }
    if (causes.length === 0) {
        return `Could not load ${sourceLabel} (${details.extension}, ${details.mimeType}).`;
    }
    return `Could not load ${sourceLabel} (${details.extension}): ${causes.join("; ")}.`;
}

/**
 * Formats a concise container + codec + capability clause from a probe report for error logs.
 * @param {MediaProbeReport | null} report Optional probed container report.
 * @param {import("./media_playback_diagnostics.js").MediaCapabilitySnapshot | null} capabilities Optional capability snapshot.
 * @returns {string}
 */
export function formatProbeContextClause(report, capabilities) {
    if (report === null) {
        return "";
    }
    const parts = [];
    if (report.container && report.container !== "unknown") {
        const qualifiers = [report.containerBrand, report.moovPlacement].filter(Boolean);
        const containerLabel = formatContainerDisplayLabel(report.container);
        parts.push(
            qualifiers.length > 0
                ? `container ${containerLabel} (${qualifiers.join(", ")})`
                : `container ${containerLabel}`
        );
    }
    if (report.videoTracks.length > 0) {
        const videoDesc = formatVideoTrackSummary(report.videoTracks[0], report.videoTracks.length, {
            includeContainerTag: true,
        });
        const videoUnsupported =
            capabilities?.videoCodecCanPlay === "unsupported" ||
            capabilities?.videoDecodingSupported === false;
        parts.push(`video ${videoDesc}${videoUnsupported ? " [unsupported]" : ""}`);
    }
    if (report.audioTracks.length > 0) {
        const audioDesc = formatAudioTrackSummary(report.audioTracks[0], report.audioTracks.length, {
            includeContainerTag: true,
        });
        const audioUnsupported =
            capabilities?.audioCodecCanPlay === "unsupported" ||
            capabilities?.audioDecodingSupported === false ||
            report.issues.includes("unsupported_wav_format_tag");
        parts.push(`audio ${audioDesc}${audioUnsupported ? " [unsupported]" : ""}`);
    }
    if (report.extensionMismatch) {
        parts.push("extension mismatch");
    }
    if (report.issues.length > 0) {
        parts.push(`issues: ${report.issues.join(", ")}`);
    }
    return parts.join(", ");
}

/**
 * Formats a concise factual Sentence-case `media.<kind>_playback_error` log message enriched with
 * probed container/codec details, fallback reason, and redacted engine error detail.
 * @param {{
 *   capabilities: import("./media_playback_diagnostics.js").MediaCapabilitySnapshot | null,
 *   code: number,
 *   codeName: string,
 *   errorMessage: string,
 *   extension: string,
 *   fallbackBlockedReason: string,
 *   mediaKindLabel: string,
 *   mimeType: string,
 *   report: MediaProbeReport | null,
 *   urlScheme: string,
 * }} details Sanitized playback error details.
 * @returns {string}
 */
export function formatStreamErrorLogMessage(details) {
    const base = `${details.mediaKindLabel} playback failed (${details.codeName}, code ${details.code}) on ${details.urlScheme} (${details.extension}, ${details.mimeType})`;
    const suffixParts = [];
    const probeClause = formatProbeContextClause(details.report, details.capabilities);
    if (probeClause.length > 0) {
        suffixParts.push(probeClause);
    }
    if (details.fallbackBlockedReason !== "none") {
        suffixParts.push(`fallback blocked (${details.fallbackBlockedReason})`);
    }
    if (details.errorMessage.length > 0) {
        suffixParts.push(`engine detail: ${details.errorMessage}`);
    }
    return suffixParts.length > 0 ? `${base}; ${suffixParts.join("; ")}.` : `${base}.`;
}

/**
 * Formats a user-facing Sentence-case UI error banner message when video or audio playback fails,
 * explaining the exact probed codec, container mismatch, or structural cause when available.
 * @param {{
 *   errorCode: number,
 *   extension: string,
 *   fallbackBlockedReason?: string,
 *   mediaKind: "audio" | "video",
 *   mimeType: string,
 *   nativeErrorMessage?: string,
 *   probeState: import("./media_playback_diagnostics.js").MediaProbeDiagnosticState | null,
 *   sourceKind: string,
 * }} details Timed-media UI error context.
 * @returns {string}
 */
export function formatStreamLoadErrorMessage(details) {
    const report = details.probeState?.report ?? null;
    const capabilities = details.probeState?.capabilities ?? null;
    const causes = collectTimedMediaFailureCauses(report, capabilities, details.extension);
    if (details.fallbackBlockedReason === "size_limit") {
        causes.push("direct stream failed and file exceeds 32 MiB fallback limit");
    } else if (
        details.fallbackBlockedReason === "fallback_empty_payload" ||
        details.fallbackBlockedReason === "fallback_decode_failed" ||
        details.fallbackBlockedReason === "fallback_load_failed" ||
        details.fallbackBlockedReason === "pool_empty_handle"
    ) {
        causes.push(`fallback stream could not be loaded (${details.fallbackBlockedReason})`);
    }

    const codeName = describeMediaErrorCode(details.errorCode);
    const codeTag = details.errorCode > 0 ? ` (${codeName}, code ${details.errorCode})` : "";
    const engineSuffix =
        typeof details.nativeErrorMessage === "string" && details.nativeErrorMessage.length > 0
            ? `; engine detail: ${details.nativeErrorMessage}`
            : "";
    const openExternalHint =
        details.sourceKind !== "system" && (details.errorCode === 3 || details.errorCode === 4)
            ? " Use Open externally to play it in your system player."
            : "";

    if (causes.length > 0) {
        return `Could not play ${details.extension} in the built-in viewer: ${causes.join("; ")}${codeTag}${engineSuffix}.${openExternalHint}`;
    }
    if (details.errorCode === 2) {
        return `Could not load ${details.sourceKind === "system" ? "system" : "vault"} ${details.mediaKind} (${details.extension}, ${details.mimeType}): network or stream read error${codeTag}${engineSuffix}.`;
    }
    if (details.errorCode === 3 || details.errorCode === 4) {
        const detail =
            details.errorCode === 3 ? "decode error" : "unsupported codec or container";
        return `Could not play ${details.extension} (${details.mimeType}) in the built-in viewer (${detail}, ${codeName}, code ${details.errorCode})${engineSuffix}.${openExternalHint}`;
    }
    return `Could not load ${details.sourceKind === "system" ? "system" : "vault"} ${details.mediaKind} (${details.extension}, ${details.mimeType})${engineSuffix}.`;
}

/**
 * Formats one probed video track into a compact technical summary string.
 * @param {MediaProbeVideoTrack} track Primary video track.
 * @param {number} totalTracks Total video track count in the container.
 * @param {{ includeContainerTag?: boolean }} [options] Optional container-tag display flag.
 * @returns {string}
 */
export function formatVideoTrackSummary(track, totalTracks, options = {}) {
    const baseName = track.codecName || track.codecId || "Unknown";
    const qualifier = buildCodecQualifier(
        baseName,
        track.codecRfc6381,
        track.codecId,
        Boolean(options?.includeContainerTag)
    );
    const parts = [qualifier.length > 0 ? `${baseName} (${qualifier})` : baseName];
    if (track.width && track.height) {
        parts.push(`${track.width}x${track.height}`);
    }
    if (track.fpsX100) {
        parts.push(`${formatFpsValue(track.fpsX100)} fps`);
    }
    if (totalTracks > 1) {
        parts.push(`(+${totalTracks - 1} more)`);
    }
    return parts.join(" · ");
}

/**
 * Selects the highest-priority non-fatal playback warning message from `probeState.diagnostics`
 * to display in the media viewer status banner when playback is degraded or silent/black.
 * Combines active video and audio warnings when both streams fail simultaneously.
 * @param {import("./media_playback_diagnostics.js").MediaProbeDiagnosticState | null | undefined} probeState Current probe state.
 * @returns {string}
 */
export function selectPrimaryProbeWarningMessage(probeState) {
    const diagnostics = probeState?.diagnostics;
    if (!Array.isArray(diagnostics) || diagnostics.length === 0) {
        return "";
    }
    const messageByCode = new Map();
    for (const item of diagnostics) {
        if (
            typeof item?.code === "string" &&
            typeof item?.message === "string" &&
            item.message.length > 0 &&
            !messageByCode.has(item.code)
        ) {
            messageByCode.set(item.code, item.message);
        }
    }
    for (const code of CONTAINER_WARNING_PRIORITY) {
        const message = messageByCode.get(code);
        if (typeof message === "string") {
            return message;
        }
    }
    let videoMessage = "";
    for (const code of VIDEO_WARNING_PRIORITY) {
        const message = messageByCode.get(code);
        if (typeof message === "string") {
            videoMessage = message;
            break;
        }
    }
    let audioMessage = "";
    for (const code of AUDIO_WARNING_PRIORITY) {
        const message = messageByCode.get(code);
        if (typeof message === "string") {
            audioMessage = message;
            break;
        }
    }
    if (videoMessage.length > 0 && audioMessage.length > 0) {
        return `${videoMessage} ${audioMessage}`;
    }
    if (videoMessage.length > 0) {
        return videoMessage;
    }
    if (audioMessage.length > 0) {
        return audioMessage;
    }
    for (const code of STALL_WARNING_PRIORITY) {
        const message = messageByCode.get(code);
        if (typeof message === "string") {
            return message;
        }
    }
    return "";
}

/**
 * Builds the parenthesized codec technical token (`vorbis`, `vorbis, tag mp4a.DD`, or `tag A_AC3`).
 * @param {string} baseName Human-readable codec name.
 * @param {string | null | undefined} codecRfc6381 Optional RFC 6381 token.
 * @param {string | null | undefined} codecId Optional raw container codec identifier.
 * @param {boolean} includeContainerTag Whether to include distinct raw container tag.
 * @returns {string}
 */
function buildCodecQualifier(baseName, codecRfc6381, codecId, includeContainerTag) {
    const tokens = [];
    if (codecRfc6381 && codecRfc6381 !== baseName) {
        tokens.push(codecRfc6381);
    }
    if (
        includeContainerTag &&
        codecId &&
        codecId !== baseName &&
        codecId !== codecRfc6381 &&
        codecId.toLowerCase() !== baseName.toLowerCase()
    ) {
        tokens.push(`tag ${codecId}`);
    }
    return tokens.join(", ");
}

/**
 * Extracts ordered human-readable failure causes from a timed-media probe report and WebView
 * capability snapshot.
 * @param {MediaProbeReport | null} report Optional probed report.
 * @param {import("./media_playback_diagnostics.js").MediaCapabilitySnapshot | null} capabilities Optional capabilities.
 * @param {string} extension Declared file extension.
 * @returns {Array<string>}
 */
function collectTimedMediaFailureCauses(report, capabilities, extension) {
    if (report === null) {
        return [];
    }
    /** @type {Array<string>} */
    const causes = [];
    const issues = report.issues;
    const containerLabel = formatContainerDisplayLabel(report.container);
    const containerClause =
        report.container && report.container !== "unknown" ? ` in ${containerLabel}` : "";

    if (issues.includes("empty_file")) {
        causes.push("file is empty");
    }
    if (issues.includes("unrecognized_container")) {
        causes.push("unrecognized media container header");
    }
    if (report.extensionMismatch && report.container !== "unknown") {
        causes.push(`file header is ${containerLabel} rather than ${extension}`);
    }
    if (issues.includes("missing_moov")) {
        causes.push("missing MP4 moov metadata atom");
    }
    if (issues.includes("moov_too_large")) {
        causes.push("MP4 moov metadata atom exceeds header probe limit");
    }
    if (issues.includes("truncated_header")) {
        causes.push("media container header is truncated");
    }
    if (issues.includes("corrupt_container_structure")) {
        causes.push("container header structure is corrupt");
    }
    if (issues.includes("drm_encrypted_stream")) {
        causes.push("media stream is DRM-encrypted and cannot be decoded");
    }
    if (issues.includes("no_media_tracks")) {
        causes.push("container contains no playable media tracks");
    }
    if (issues.includes("unsupported_wav_format_tag")) {
        const audioName = report.audioTracks[0]?.codecName || "non-PCM stream";
        causes.push(`WAV uses unsupported non-PCM audio format ${audioName}`);
    }

    let hasUnsupportedCodecCause = false;
    const primaryVideo = report.videoTracks[0] ?? null;
    if (
        primaryVideo !== null &&
        (capabilities?.videoCodecCanPlay === "unsupported" ||
            capabilities?.videoDecodingSupported === false)
    ) {
        hasUnsupportedCodecCause = true;
        const videoDesc = formatVideoTrackSummary(primaryVideo, report.videoTracks.length, {
            includeContainerTag: true,
        });
        causes.push(`unsupported video codec ${videoDesc}${containerClause}`);
    }

    const primaryAudio = report.audioTracks[0] ?? null;
    if (
        primaryAudio !== null &&
        !issues.includes("unsupported_wav_format_tag") &&
        (capabilities?.audioCodecCanPlay === "unsupported" ||
            capabilities?.audioDecodingSupported === false)
    ) {
        hasUnsupportedCodecCause = true;
        const audioDesc = formatAudioTrackSummary(primaryAudio, report.audioTracks.length, {
            includeContainerTag: true,
        });
        causes.push(`unsupported audio codec ${audioDesc}${containerClause}`);
    }

    if (
        !hasUnsupportedCodecCause &&
        report.container &&
        report.container !== "unknown" &&
        capabilities?.containerCanPlay === "unsupported"
    ) {
        const trackParts = [];
        if (primaryVideo !== null) {
            trackParts.push(
                `video ${formatVideoTrackSummary(primaryVideo, report.videoTracks.length, {
                    includeContainerTag: true,
                })}`
            );
        }
        if (primaryAudio !== null) {
            trackParts.push(
                `audio ${formatAudioTrackSummary(primaryAudio, report.audioTracks.length, {
                    includeContainerTag: true,
                })}`
            );
        }
        const trackSuffix = trackParts.length > 0 ? ` (${trackParts.join(", ")})` : "";
        causes.push(`${containerLabel} container is not supported by this WebView engine${trackSuffix}`);
    }

    return causes;
}

/**
 * Formats capability-probe evidence explaining why a codec was reported unsupported.
 * @param {{
 *   canPlay: string,
 *   decodingSupported: boolean | null,
 *   impactHint: string,
 *   probedMime: string,
 *   reason: string,
 * }} input Capability check result.
 * @returns {string}
 */
function formatCapabilityEvidence(input) {
    if (input.reason === "unsupported_wav_format_tag") {
        return "non-PCM WAV format tag is not supported by browsers";
    }
    const probedSuffix = input.probedMime.length > 0 ? ` for ${input.probedMime}` : "";
    if (input.reason === "can_play_and_decoding_unsupported") {
        return `canPlayType=unsupported, decodingInfo=false${probedSuffix}; ${input.impactHint}`;
    }
    if (input.reason === "decoding_info_unsupported") {
        return `canPlayType=${input.canPlay}, decodingInfo=false${probedSuffix}; stream profile or channel layout rejected`;
    }
    return `canPlayType=${input.canPlay}${probedSuffix}; ${input.impactHint}`;
}

/**
 * Resolves the canonical machine-readable reason code for an unsupported codec diagnostic.
 * @param {string} canPlay `HTMLMediaElement.canPlayType` result token.
 * @param {boolean | null} decodingSupported `MediaCapabilities.decodingInfo` boolean or null.
 * @param {boolean} hasWavTagIssue True when WAV uses a browser-unsupported format tag.
 * @returns {string}
 */
function resolveCapabilityFailureReason(canPlay, decodingSupported, hasWavTagIssue) {
    if (hasWavTagIssue) {
        return "unsupported_wav_format_tag";
    }
    if (canPlay === "unsupported" && decodingSupported === false) {
        return "can_play_and_decoding_unsupported";
    }
    if (canPlay === "unsupported") {
        return "can_play_unsupported";
    }
    return "decoding_info_unsupported";
}
