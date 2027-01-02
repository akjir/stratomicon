// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Privacy-safe media and image container header probing, WebView codec capability inspection,
 * silent audio-codec failure detection, play-rejection logging, and Inspector metadata formatting
 * shared across `app-media` loaders, viewports, `.nom` blocks, and the Right `Inspector` drawer.
 */

import {
    ISSUE_DIAGNOSTIC_LABELS,
    buildCodecUnsupportedDiagnostic,
    formatAudioTrackSummary,
    formatContainerDisplayLabel,
    formatFpsValue,
    formatProbeContextClause,
    formatVideoTrackSummary,
} from "./media_error_messages.js";
import { extractLowercaseExtension } from "./media_model.js";

const AUDIO_STALL_MIN_PROGRESS_SECONDS = 1.5;
const MAX_PLAY_ERROR_MESSAGE_CHARS = 240;
const PLAY_ERROR_CONTROL_PATTERN =
    /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c]+/g;
const PLAY_ERROR_PATH_PATTERN =
    /(?:[A-Za-z]:[\\/]|\\\\|(?<![A-Za-z0-9_.-])\/[A-Za-z0-9._-]+\/)[^\s"']+/g;
const PLAY_ERROR_URL_PATTERN = /(?:stratomicon-plugin|https?|file|blob):\/\/[^\s"']+/gi;

/**
 * @typedef {{
 *   audioCodecCanPlay: string,
 *   audioDecodingSupported: boolean | null,
 *   audioProbedMime?: string,
 *   containerCanPlay: string,
 *   videoCodecCanPlay: string,
 *   videoDecodingSupported: boolean | null,
 *   videoProbedMime?: string,
 * }} MediaCapabilitySnapshot
 * @typedef {{
 *   code: string,
 *   message: string,
 *   severity: "error" | "warn",
 * }} MediaPlaybackDiagnosticWarning
 * @typedef {{
 *   capabilities: MediaCapabilitySnapshot | null,
 *   diagnostics: Array<MediaPlaybackDiagnosticWarning>,
 *   errorCode: string | null,
 *   report: MediaProbeReport | null,
 * }} MediaProbeDiagnosticState
 */

/**
 * Enriches an error-field bag with probed container, primary codec, and issue metadata without
 * ever overwriting caller-provided fields or leaking paths.
 * @param {Record<string, boolean | number | string>} targetFields Mutable log fields object.
 * @param {MediaProbeReport | null} report Optional probed container report.
 * @param {MediaCapabilitySnapshot | null} [capabilities] Optional WebView capability snapshot.
 */
export function attachProbeFieldsToError(targetFields, report, capabilities = null) {
    if (report !== null) {
        targetFields.container = report.container;
        if (report.containerBrand) {
            targetFields.containerBrand = report.containerBrand;
        }
        if (report.detectedMime) {
            targetFields.detectedMime = report.detectedMime;
        }
        if (report.extensionMismatch) {
            targetFields.extensionMismatch = true;
        }
        if (report.moovPlacement) {
            targetFields.moovPlacement = report.moovPlacement;
        }
        if (report.videoTracks.length > 0) {
            const primaryVideo = report.videoTracks[0];
            targetFields.videoCodec = primaryVideo.codecName;
            if (primaryVideo.codecId) {
                targetFields.videoCodecId = primaryVideo.codecId;
            }
            if (primaryVideo.codecRfc6381) {
                targetFields.videoCodecRfc6381 = primaryVideo.codecRfc6381;
            }
        }
        if (report.audioTracks.length > 0) {
            const primaryAudio = report.audioTracks[0];
            targetFields.audioCodec = primaryAudio.codecName;
            if (primaryAudio.codecId) {
                targetFields.audioCodecId = primaryAudio.codecId;
            }
            if (primaryAudio.codecRfc6381) {
                targetFields.audioCodecRfc6381 = primaryAudio.codecRfc6381;
            }
            if (primaryAudio.channels) {
                targetFields.audioChannels = primaryAudio.channels;
            }
            if (primaryAudio.sampleRateHz) {
                targetFields.audioSampleRateHz = primaryAudio.sampleRateHz;
            }
        }
        if (report.issues.length > 0) {
            targetFields.issues = report.issues.join(",");
        }
    }
    if (capabilities !== null) {
        if (capabilities.videoCodecCanPlay !== "none") {
            targetFields.videoCodecCanPlay = capabilities.videoCodecCanPlay;
        }
        if (capabilities.audioCodecCanPlay !== "none") {
            targetFields.audioCodecCanPlay = capabilities.audioCodecCanPlay;
        }
        if (typeof capabilities.videoDecodingSupported === "boolean") {
            targetFields.videoDecodingSupported = capabilities.videoDecodingSupported;
        }
        if (typeof capabilities.audioDecodingSupported === "boolean") {
            targetFields.audioDecodingSupported = capabilities.audioDecodingSupported;
        }
        if (capabilities.videoProbedMime) {
            targetFields.videoProbedMime = capabilities.videoProbedMime;
        }
        if (capabilities.audioProbedMime) {
            targetFields.audioProbedMime = capabilities.audioProbedMime;
        }
    }
}

/**
 * Builds privacy-safe structured diagnostic fields and a factual Sentence-case summary message
 * for `DEBUG` `media.image_load_info` logs without leaking paths, filenames, URLs, or tokens.
 * @param {{
 *   declaredMime: string,
 *   extension: string,
 *   naturalHeight: number,
 *   naturalWidth: number,
 *   report: MediaProbeReport | null,
 *   sourceKind: string,
 *   urlScheme: string,
 *   usedDirectUrl: boolean,
 * }} input Image load telemetry snapshot.
 * @returns {{ fields: Record<string, boolean | number | string>, message: string }}
 */
export function buildImageDebugLogPayload(input) {
    const report = input.report;
    const imageInfo = report?.image ?? null;
    const width = input.naturalWidth > 0 ? input.naturalWidth : (imageInfo?.width ?? 0);
    const height = input.naturalHeight > 0 ? input.naturalHeight : (imageInfo?.height ?? 0);
    const container = report?.container ?? "unknown";
    const imageFormat = imageInfo?.format ?? container;
    /** @type {Record<string, boolean | number | string>} */
    const fields = {
        container,
        declaredMime: report?.declaredMime || input.declaredMime || "application/octet-stream",
        extension: report?.extension || input.extension || ".image",
        extensionMismatch: Boolean(report?.extensionMismatch),
        imageFormat,
        sourceKind: input.sourceKind || "unknown",
        urlScheme: input.urlScheme || "none",
        usedDirectUrl: Boolean(input.usedDirectUrl),
    };
    if (report?.containerBrand) {
        fields.containerBrand = report.containerBrand;
    }
    if (report?.detectedMime) {
        fields.detectedMime = report.detectedMime;
    }
    if (report && report.sizeBytes > 0) {
        fields.sizeBytes = report.sizeBytes;
    }
    if (width > 0 && height > 0) {
        fields.resolution = `${width}x${height}`;
    }
    if (imageInfo !== null) {
        fields.animated = Boolean(imageInfo.animated);
        if (typeof imageInfo.bitDepth === "number" && imageInfo.bitDepth > 0) {
            fields.bitDepth = imageInfo.bitDepth;
        }
        if (imageInfo.colorSpace) {
            fields.colorSpace = imageInfo.colorSpace;
        }
        if (imageInfo.compression) {
            fields.compression = imageInfo.compression;
        }
        if (typeof imageInfo.hasAlpha === "boolean") {
            fields.hasAlpha = imageInfo.hasAlpha;
        }
        if (typeof imageInfo.frameCountHint === "number" && imageInfo.frameCountHint > 0) {
            fields.frameCountHint = imageInfo.frameCountHint;
        }
    }
    if (report && report.issues.length > 0) {
        fields.issues = report.issues.join(",");
    }

    const parts = [formatContainerDisplayLabel(imageFormat)];
    if (width > 0 && height > 0) {
        parts.push(`${width}x${height}`);
    }
    if (imageInfo?.colorSpace) {
        parts.push(imageInfo.colorSpace);
    }
    if (imageInfo?.bitDepth) {
        parts.push(`${imageInfo.bitDepth}-bit`);
    }
    if (imageInfo?.compression) {
        parts.push(imageInfo.compression);
    }
    if (imageInfo?.animated) {
        parts.push(
            imageInfo.frameCountHint ? `animated (${imageInfo.frameCountHint} frames)` : "animated"
        );
    }
    if (report?.extensionMismatch) {
        parts.push("extension mismatch");
    }
    return {
        fields,
        message: `Image load info: ${parts.join(", ")}.`,
    };
}

/**
 * Formats probed container, video/audio codec, image detail, and diagnostic warning rows for
 * `app-media`'s collapsible Right `Inspector` drawer (`createKeyValueList`).
 * @param {MediaProbeDiagnosticState | null | undefined} probeState Current probed technical state.
 * @param {"audio" | "image" | "video"} mediaKind Active viewer media kind.
 * @returns {Array<UiKeyValueItem>}
 */
export function buildInspectorProbeMetadataRows(probeState, mediaKind) {
    if (!probeState || (!probeState.report && !probeState.errorCode && probeState.diagnostics.length === 0)) {
        return [];
    }
    /** @type {Array<UiKeyValueItem>} */
    const rows = [];
    const report = probeState.report;
    const capabilities = probeState.capabilities;
    const audioWarning = probeState.diagnostics.find((item) =>
        item.code.startsWith("audio_")
    );
    const videoWarning = probeState.diagnostics.find((item) =>
        item.code.startsWith("video_")
    );

    if (report !== null) {
        const containerParts = [formatContainerDisplayLabel(report.container)];
        const qualifierParts = [];
        if (report.containerBrand) {
            qualifierParts.push(report.containerBrand);
        }
        if (report.moovPlacement) {
            qualifierParts.push(report.moovPlacement);
        }
        if (qualifierParts.length > 0) {
            containerParts.push(`(${qualifierParts.join(", ")})`);
        }
        if (report.extensionMismatch) {
            containerParts.push("· extension mismatch");
        }
        rows.push({
            label: "Container",
            mono: true,
            tone: report.extensionMismatch ? "warn" : undefined,
            value: containerParts.join(" "),
        });

        if (mediaKind === "video" || report.videoTracks.length > 0) {
            if (report.videoTracks.length > 0) {
                const primaryVideo = report.videoTracks[0];
                const videoSummary = formatVideoTrackSummary(
                    primaryVideo,
                    report.videoTracks.length
                );
                const videoUnsupported =
                    videoWarning !== undefined ||
                    capabilities?.videoCodecCanPlay === "unsupported" ||
                    capabilities?.videoDecodingSupported === false;
                rows.push({
                    label: "Video codec",
                    mono: true,
                    tone: videoUnsupported ? "warn" : undefined,
                    value: videoUnsupported ? `${videoSummary} · unsupported` : videoSummary,
                });
            }
        }

        if (mediaKind === "video" || mediaKind === "audio" || report.audioTracks.length > 0) {
            if (report.audioTracks.length > 0) {
                const primaryAudio = report.audioTracks[0];
                const audioSummary = formatAudioTrackSummary(
                    primaryAudio,
                    report.audioTracks.length
                );
                const audioFailed =
                    audioWarning !== undefined ||
                    capabilities?.audioCodecCanPlay === "unsupported" ||
                    capabilities?.audioDecodingSupported === false ||
                    report.issues.includes("unsupported_wav_format_tag");
                rows.push({
                    label: "Audio codec",
                    mono: true,
                    tone: audioFailed ? "warn" : undefined,
                    value: audioFailed ? `${audioSummary} · playback issue` : audioSummary,
                });
            } else if (mediaKind === "video" && report.container !== "unknown") {
                rows.push({
                    label: "Audio codec",
                    mono: true,
                    value: "None (no audio track)",
                });
            }
        }

        if (report.subtitleTrackCount > 0) {
            rows.push({
                label: "Subtitles",
                mono: true,
                tabular: true,
                value:
                    report.subtitleTrackCount === 1
                        ? "1 embedded track"
                        : `${report.subtitleTrackCount} embedded tracks`,
            });
        }

        if (report.image !== null) {
            const detailSummary = formatImageInfoSummary(report.image);
            if (detailSummary.length > 0) {
                rows.push({
                    label: "Image details",
                    mono: true,
                    value: detailSummary,
                });
            }
        }
    }

    const diagnosticMessages = collectHumanDiagnosticMessages(probeState);
    if (diagnosticMessages.length > 0) {
        const hasError = probeState.diagnostics.some((item) => item.severity === "error");
        rows.push({
            label: "Diagnostics",
            tone: hasError ? "danger" : "warn",
            value: diagnosticMessages.join("; "),
        });
    }

    return rows;
}

/**
 * Builds privacy-safe structured diagnostic fields and a factual Sentence-case summary message
 * for `DEBUG` `media.{video,audio}_playback_info` logs.
 * @param {{
 *   capabilities: MediaCapabilitySnapshot | null,
 *   declaredMime: string,
 *   durationSeconds: number,
 *   extension: string,
 *   mediaElement: HTMLMediaElement,
 *   mediaKind: "audio" | "video",
 *   naturalHeight: number,
 *   naturalWidth: number,
 *   report: MediaProbeReport | null,
 *   sourceKind: string,
 *   urlScheme: string,
 *   usedDirectUrl: boolean,
 * }} input Timed-media playback snapshot.
 * @returns {{ fields: Record<string, boolean | number | string>, message: string }}
 */
export function buildTimedMediaDebugLogPayload(input) {
    const report = input.report;
    const capabilities = input.capabilities;
    const mediaKindLabel = input.mediaKind === "audio" ? "Audio" : "Video";
    const container = report?.container ?? "unknown";
    const primaryVideo = report?.videoTracks?.[0] ?? null;
    const primaryAudio = report?.audioTracks?.[0] ?? null;
    const width = input.naturalWidth > 0 ? input.naturalWidth : (primaryVideo?.width ?? 0);
    const height = input.naturalHeight > 0 ? input.naturalHeight : (primaryVideo?.height ?? 0);
    const durationMs =
        report?.durationMs !== null && report?.durationMs !== undefined
            ? report.durationMs
            : input.durationSeconds > 0
              ? Math.round(input.durationSeconds * 1000)
              : 0;
    const runtimeAudioTrackCount = readRuntimeAudioTrackCount(input.mediaElement);

    /** @type {Record<string, boolean | number | string>} */
    const fields = {
        audioTrackCount: report ? report.audioTracks.length : 0,
        container,
        declaredMime: report?.declaredMime || input.declaredMime || "application/octet-stream",
        extension: report?.extension || input.extension || `.${input.mediaKind}`,
        extensionMismatch: Boolean(report?.extensionMismatch),
        sourceKind: input.sourceKind || "unknown",
        subtitleTrackCount: report ? report.subtitleTrackCount : 0,
        urlScheme: input.urlScheme || "none",
        usedDirectUrl: Boolean(input.usedDirectUrl),
        videoTrackCount: report ? report.videoTracks.length : 0,
    };
    if (report?.containerBrand) {
        fields.containerBrand = report.containerBrand;
    }
    if (report?.detectedMime) {
        fields.detectedMime = report.detectedMime;
    }
    if (report?.moovPlacement) {
        fields.moovPlacement = report.moovPlacement;
    }
    if (report && report.sizeBytes > 0) {
        fields.sizeBytes = report.sizeBytes;
    }
    if (durationMs > 0) {
        fields.durationMs = durationMs;
    }
    if (report?.bitrateKbps) {
        fields.bitrateKbps = report.bitrateKbps;
    }
    if (primaryVideo !== null) {
        fields.videoCodec = primaryVideo.codecName;
        if (primaryVideo.codecId) {
            fields.videoCodecId = primaryVideo.codecId;
        }
        if (primaryVideo.codecRfc6381) {
            fields.videoCodecRfc6381 = primaryVideo.codecRfc6381;
        }
        if (primaryVideo.fpsX100) {
            fields.fps = formatFpsValue(primaryVideo.fpsX100);
        }
    }
    if (width > 0 && height > 0) {
        fields.resolution = `${width}x${height}`;
    }
    if (primaryAudio !== null) {
        fields.audioCodec = primaryAudio.codecName;
        if (primaryAudio.codecId) {
            fields.audioCodecId = primaryAudio.codecId;
        }
        if (primaryAudio.codecRfc6381) {
            fields.audioCodecRfc6381 = primaryAudio.codecRfc6381;
        }
        if (primaryAudio.channels) {
            fields.audioChannels = primaryAudio.channels;
        }
        if (primaryAudio.sampleRateHz) {
            fields.audioSampleRateHz = primaryAudio.sampleRateHz;
        }
        if (primaryAudio.bitDepth) {
            fields.audioBitDepth = primaryAudio.bitDepth;
        }
        if (primaryAudio.bitrateKbps) {
            fields.audioBitrateKbps = primaryAudio.bitrateKbps;
        }
    }
    if (runtimeAudioTrackCount !== null) {
        fields.audioTrackRuntimeCount = runtimeAudioTrackCount;
    }
    if (capabilities !== null) {
        fields.containerCanPlay = capabilities.containerCanPlay;
        if (capabilities.videoCodecCanPlay !== "none") {
            fields.videoCodecCanPlay = capabilities.videoCodecCanPlay;
        }
        if (capabilities.audioCodecCanPlay !== "none") {
            fields.audioCodecCanPlay = capabilities.audioCodecCanPlay;
        }
        if (typeof capabilities.videoDecodingSupported === "boolean") {
            fields.videoDecodingSupported = capabilities.videoDecodingSupported;
        }
        if (typeof capabilities.audioDecodingSupported === "boolean") {
            fields.audioDecodingSupported = capabilities.audioDecodingSupported;
        }
    }
    if (report && report.issues.length > 0) {
        fields.issues = report.issues.join(",");
    }

    const summaryParts = [formatContainerDisplayLabel(container)];
    if (report?.containerBrand || report?.moovPlacement) {
        const qualifiers = [report.containerBrand, report.moovPlacement].filter(Boolean);
        summaryParts[0] = `${summaryParts[0]} (${qualifiers.join(", ")})`;
    }
    if (primaryVideo !== null) {
        summaryParts.push(`video ${formatVideoTrackSummary(primaryVideo, report?.videoTracks.length ?? 1)}`);
    } else if (width > 0 && height > 0) {
        summaryParts.push(`video ${width}x${height}`);
    }
    if (primaryAudio !== null) {
        const audioDesc = formatAudioTrackSummary(primaryAudio, report?.audioTracks.length ?? 1);
        const unsupportedTag =
            capabilities?.audioCodecCanPlay === "unsupported" ||
            capabilities?.audioDecodingSupported === false
                ? " [unsupported by WebView]"
                : "";
        summaryParts.push(`audio ${audioDesc}${unsupportedTag}`);
    } else if (input.mediaKind === "video" && report !== null) {
        summaryParts.push("audio none");
    }
    return {
        fields,
        message: `${mediaKindLabel} playback info: ${summaryParts.join(", ")}.`,
    };
}

/**
 * Creates a leak-free runtime audio-codec and playback-stall watchdog bound to one
 * `HTMLMediaElement`. Uses playback `currentTime` delta on `timeupdate` (zero interval timers)
 * so active unmuted playback with zero decoded audio bytes logs `media.<kind>_audio_decode_stalled`.
 * @param {{
 *   log: Readonly<PluginLogApi> | null,
 *   mediaElement: HTMLMediaElement,
 *   mediaKind: "audio" | "video",
 *   onWarning: (warning: MediaPlaybackDiagnosticWarning) => void,
 * }} options Watchdog dependencies.
 */
export function createAudioDecodeWatchdog(options) {
    const { log, mediaElement, mediaKind, onWarning } = options;

    /** @type {MediaCapabilitySnapshot | null} */
    let activeCapabilities = null;
    /** @type {MediaProbeReport | null} */
    let activeReport = null;
    let activeSourceExtension = `.${mediaKind}`;
    let activeSourceKind = "unknown";
    let activeUrlScheme = "none";
    let disposed = false;
    let emittedCodecUnsupported = false;
    let emittedDecodeStalled = false;
    let emittedStalledEvent = false;
    let emittedTrackUnavailable = false;
    let emittedVideoCodecUnsupported = false;
    let unmutedProgressStartSeconds = -1;

    const recordWarning = (eventName, code, fields, message) => {
        emitMediaLog(log, "warn", eventName, fields, message);
        onWarning({ code, message, severity: "warn" });
    };

    const checkCodecCapabilities = () => {
        if (disposed || activeReport === null) {
            return;
        }
        if (mediaKind === "video" && !emittedVideoCodecUnsupported) {
            const primaryVideo = activeReport.videoTracks[0] ?? null;
            const isVideoUnsupported =
                primaryVideo !== null &&
                (activeCapabilities?.videoCodecCanPlay === "unsupported" ||
                    activeCapabilities?.videoDecodingSupported === false);
            if (isVideoUnsupported) {
                emittedVideoCodecUnsupported = true;
                const diagnostic = buildCodecUnsupportedDiagnostic({
                    capabilities: activeCapabilities,
                    extension: activeSourceExtension,
                    mediaKind,
                    report: activeReport,
                    sourceKind: activeSourceKind,
                    trackKind: "video",
                });
                recordWarning(
                    "media.video_codec_unsupported",
                    "video_codec_unsupported",
                    diagnostic.fields,
                    diagnostic.message
                );
            }
        }
        if (emittedCodecUnsupported) {
            return;
        }
        const primaryAudio = activeReport.audioTracks[0] ?? null;
        const hasWavTagIssue = activeReport.issues.includes("unsupported_wav_format_tag");
        if (primaryAudio === null && !hasWavTagIssue) {
            return;
        }
        const isUnsupported =
            hasWavTagIssue ||
            activeCapabilities?.audioCodecCanPlay === "unsupported" ||
            activeCapabilities?.audioDecodingSupported === false;
        if (!isUnsupported) {
            return;
        }
        emittedCodecUnsupported = true;
        const diagnostic = buildCodecUnsupportedDiagnostic({
            capabilities: activeCapabilities,
            extension: activeSourceExtension,
            mediaKind,
            report: activeReport,
            sourceKind: activeSourceKind,
            trackKind: "audio",
        });
        recordWarning(
            `media.${mediaKind}_audio_codec_unsupported`,
            "audio_codec_unsupported",
            diagnostic.fields,
            diagnostic.message
        );
    };

    const checkRuntimeAudioTracks = () => {
        if (disposed || emittedTrackUnavailable || activeReport === null) {
            return;
        }
        if (activeReport.audioTracks.length === 0) {
            return;
        }
        const runtimeCount = readRuntimeAudioTrackCount(mediaElement);
        if (runtimeCount !== 0) {
            return;
        }
        emittedTrackUnavailable = true;
        const primaryAudio = activeReport.audioTracks[0];
        /** @type {Record<string, boolean | number | string>} */
        const fields = {
            audioCodec: primaryAudio.codecName,
            audioTrackCount: activeReport.audioTracks.length,
            audioTrackRuntimeCount: 0,
            container: activeReport.container,
            extension: activeReport.extension || activeSourceExtension,
            sourceKind: activeSourceKind,
        };
        if (primaryAudio.codecId) {
            fields.audioCodecId = primaryAudio.codecId;
        }
        if (primaryAudio.codecRfc6381) {
            fields.audioCodecRfc6381 = primaryAudio.codecRfc6381;
        }
        if (primaryAudio.channels) {
            fields.audioChannels = primaryAudio.channels;
        }
        if (primaryAudio.sampleRateHz) {
            fields.audioSampleRateHz = primaryAudio.sampleRateHz;
        }
        const audioLabel = formatAudioTrackSummary(primaryAudio, activeReport.audioTracks.length, {
            includeContainerTag: true,
        });
        const containerLabel = formatContainerDisplayLabel(activeReport.container);
        recordWarning(
            `media.${mediaKind}_audio_track_unavailable`,
            "audio_track_unavailable",
            fields,
            `${containerLabel} declares audio ${audioLabel}, but the WebView media engine exposed 0 playable audio tracks (playback will be silent).`
        );
    };

    const handleTimeUpdate = () => {
        if (disposed || emittedDecodeStalled || activeReport === null) {
            return;
        }
        if (activeReport.audioTracks.length === 0) {
            return;
        }
        const isAudiblyPlaying =
            mediaElement.paused === false &&
            mediaElement.ended !== true &&
            mediaElement.muted !== true &&
            Number(mediaElement.volume ?? 1) > 0;
        if (!isAudiblyPlaying) {
            unmutedProgressStartSeconds = -1;
            return;
        }
        const mediaAny = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (mediaElement));
        const hasWebkitCounter = typeof mediaAny.webkitAudioDecodedByteCount === "number";
        const hasMozAudioFlag = typeof mediaAny.mozHasAudio === "boolean";
        if (!hasWebkitCounter && !hasMozAudioFlag) {
            return;
        }
        const decodedBytes = hasWebkitCounter ? Number(mediaAny.webkitAudioDecodedByteCount) : -1;
        const mozHasAudio = hasMozAudioFlag ? Boolean(mediaAny.mozHasAudio) : true;
        if ((hasWebkitCounter && decodedBytes > 0) || (!hasWebkitCounter && mozHasAudio)) {
            unmutedProgressStartSeconds = -1;
            return;
        }
        const currentSeconds = Number(mediaElement.currentTime ?? 0);
        if (!Number.isFinite(currentSeconds) || currentSeconds < 0) {
            return;
        }
        if (unmutedProgressStartSeconds < 0 || currentSeconds < unmutedProgressStartSeconds) {
            unmutedProgressStartSeconds = currentSeconds;
            return;
        }
        if (currentSeconds - unmutedProgressStartSeconds < AUDIO_STALL_MIN_PROGRESS_SECONDS) {
            return;
        }
        emittedDecodeStalled = true;
        const primaryAudio = activeReport.audioTracks[0];
        /** @type {Record<string, boolean | number | string>} */
        const fields = {
            audioCodec: primaryAudio.codecName,
            container: activeReport.container,
            elapsedSeconds: Number((currentSeconds - unmutedProgressStartSeconds).toFixed(2)),
            extension: activeReport.extension || activeSourceExtension,
            sourceKind: activeSourceKind,
        };
        if (primaryAudio.codecId) {
            fields.audioCodecId = primaryAudio.codecId;
        }
        if (primaryAudio.codecRfc6381) {
            fields.audioCodecRfc6381 = primaryAudio.codecRfc6381;
        }
        if (primaryAudio.channels) {
            fields.audioChannels = primaryAudio.channels;
        }
        if (primaryAudio.sampleRateHz) {
            fields.audioSampleRateHz = primaryAudio.sampleRateHz;
        }
        if (hasWebkitCounter) {
            fields.webkitAudioDecodedByteCount = decodedBytes;
        }
        if (hasMozAudioFlag) {
            fields.mozHasAudio = mozHasAudio;
        }
        const audioLabel = formatAudioTrackSummary(primaryAudio, activeReport.audioTracks.length, {
            includeContainerTag: true,
        });
        const containerLabel = formatContainerDisplayLabel(activeReport.container);
        recordWarning(
            `media.${mediaKind}_audio_decode_stalled`,
            "audio_decode_stalled",
            fields,
            `No audio bytes were decoded for ${audioLabel} in ${containerLabel} after ${fields.elapsedSeconds}s of unmuted playback (likely missing codec decoder or silent audio decode failure).`
        );
    };

    const handleLoadedOrPlay = () => {
        checkRuntimeAudioTracks();
    };

    const handleStalled = () => {
        if (
            disposed ||
            emittedStalledEvent ||
            mediaElement.paused !== false ||
            mediaElement.ended === true
        ) {
            return;
        }
        emittedStalledEvent = true;
        const currentTimeMs = Math.round(Math.max(0, Number(mediaElement.currentTime ?? 0)) * 1000);
        emitMediaLog(
            log,
            "debug",
            `media.${mediaKind}_stalled`,
            {
                container: activeReport?.container ?? "unknown",
                currentTimeMs,
                extension: activeReport?.extension || activeSourceExtension,
                networkState: Number(mediaElement.networkState ?? -1),
                readyState: Number(mediaElement.readyState ?? -1),
                sourceKind: activeSourceKind,
                urlScheme: activeUrlScheme,
            },
            `${mediaKind === "audio" ? "Audio" : "Video"} playback stalled waiting for buffered stream data.`
        );
    };

    mediaElement.addEventListener("loadedmetadata", handleLoadedOrPlay);
    mediaElement.addEventListener("play", handleLoadedOrPlay);
    mediaElement.addEventListener("timeupdate", handleTimeUpdate);
    mediaElement.addEventListener("stalled", handleStalled);

    return {
        dispose() {
            if (disposed) {
                return;
            }
            disposed = true;
            activeReport = null;
            activeCapabilities = null;
            mediaElement.removeEventListener("loadedmetadata", handleLoadedOrPlay);
            mediaElement.removeEventListener("play", handleLoadedOrPlay);
            mediaElement.removeEventListener("timeupdate", handleTimeUpdate);
            mediaElement.removeEventListener("stalled", handleStalled);
        },
        reset(meta) {
            activeCapabilities = null;
            activeReport = null;
            activeSourceExtension = meta?.extension || `.${mediaKind}`;
            activeSourceKind = meta?.sourceKind || "unknown";
            activeUrlScheme = meta?.urlScheme || "none";
            emittedCodecUnsupported = false;
            emittedDecodeStalled = false;
            emittedStalledEvent = false;
            emittedTrackUnavailable = false;
            emittedVideoCodecUnsupported = false;
            unmutedProgressStartSeconds = -1;
        },
        setProbeResult(report, capabilities, urlScheme) {
            if (disposed) {
                return;
            }
            activeReport = report;
            activeCapabilities = capabilities;
            if (typeof urlScheme === "string" && urlScheme.length > 0) {
                activeUrlScheme = urlScheme;
            }
            checkCodecCapabilities();
            if (Number(mediaElement.readyState ?? 0) >= 1) {
                checkRuntimeAudioTracks();
            }
        },
    };
}

/**
 * Emits a structured `app-media` log entry with safe fallback to `log.warn` when a minimal test
 * mock omits `log.error`.
 * @param {Readonly<PluginLogApi> | null | undefined} log Scoped plugin logger.
 * @param {"debug" | "error" | "info" | "trace" | "warn"} level Severity level.
 * @param {string} event Dotted diagnostic event identifier.
 * @param {Record<string, boolean | number | string>} fields Sanitized scalar fields.
 * @param {string | null} [message] Optional Sentence-case summary message.
 */
export function emitMediaLog(log, level, event, fields, message = null) {
    if (!log) {
        return;
    }
    if (level === "trace") {
        if (typeof log.trace === "function") {
            void Promise.resolve(log.trace(event, fields, message)).catch(() => {});
        }
        return;
    }
    if (level === "error") {
        if (typeof log.error === "function") {
            void log.error(event, fields, message);
            return;
        }
        if (typeof log.warn === "function") {
            void log.warn(event, fields, message);
        }
        return;
    }
    if (level === "warn") {
        if (typeof log.warn === "function") {
            void log.warn(event, fields, message);
        }
        return;
    }
    if (level === "info") {
        if (typeof log.info === "function") {
            void log.info(event, fields, message);
        }
        return;
    }
    if (level === "debug" && typeof log.debug === "function") {
        void log.debug(event, fields, message);
    }
}

/**
 * Reads a monotonic high-resolution timestamp in milliseconds for `trace` performance metrics.
 * @param {StratomiconGlobalObject | null | undefined} [globalObject] Optional realm providing `performance`.
 * @returns {number}
 */
export function readMediaPerfNow(globalObject = globalThis) {
    const perf = /** @type {{ now?: () => number } | null | undefined} */ (
        globalObject?.performance ?? globalThis.performance
    );
    if (typeof perf?.now === "function") {
        return perf.now();
    }
    return Date.now();
}

/**
 * Computes a non-negative elapsed duration in milliseconds rounded to two decimal places.
 * @param {number} startedAtMs Start timestamp from `readMediaPerfNow`.
 * @param {StratomiconGlobalObject | null | undefined} [globalObject] Optional realm providing `performance`.
 * @returns {number}
 */
export function measureMediaDurationMs(startedAtMs, globalObject = globalThis) {
    const elapsed = readMediaPerfNow(globalObject) - startedAtMs;
    if (!Number.isFinite(elapsed) || elapsed <= 0) {
        return 0;
    }
    return Math.round(elapsed * 100) / 100;
}

/**
 * Evaluates WebView container and RFC 6381 video/audio codec playback capability using
 * `HTMLMediaElement.canPlayType` and optional `navigator.mediaCapabilities.decodingInfo`.
 * @param {HTMLMediaElement} mediaElement Target `<video>` or `<audio>` element.
 * @param {MediaProbeReport | null} report Optional probed container report.
 * @param {string} fallbackMime Extension-derived fallback MIME type.
 * @param {StratomiconGlobalObject} [globalObject] Host window scope.
 * @returns {Promise<MediaCapabilitySnapshot>}
 */
export async function evaluateMediaCapabilities(
    mediaElement,
    report,
    fallbackMime,
    globalObject = globalThis
) {
    const containerMime = report?.detectedMime || report?.declaredMime || fallbackMime || "";
    const containerCanPlay = readCanPlayToken(mediaElement, containerMime);
    const primaryVideo = report?.videoTracks?.[0] ?? null;
    const primaryAudio = report?.audioTracks?.[0] ?? null;

    let videoCodecCanPlay = "none";
    let videoProbedMime = "";
    if (primaryVideo !== null) {
        if (primaryVideo.codecRfc6381 && containerMime.length > 0) {
            videoProbedMime = `${containerMime}; codecs="${primaryVideo.codecRfc6381}"`;
            videoCodecCanPlay = readCanPlayToken(mediaElement, videoProbedMime);
        } else {
            videoCodecCanPlay = "unavailable";
        }
    }

    let audioCodecCanPlay = "none";
    let audioProbedMime = "";
    if (primaryAudio !== null) {
        if (primaryAudio.codecRfc6381) {
            const candidateMimes = buildAudioCodecProbeMimes(
                report?.container ?? "",
                containerMime,
                primaryAudio.codecRfc6381
            );
            audioProbedMime = candidateMimes[0] ?? "";
            audioCodecCanPlay = evaluateBestCanPlay(mediaElement, candidateMimes);
        } else {
            audioCodecCanPlay = "unavailable";
        }
    }

    let videoDecodingSupported = null;
    let audioDecodingSupported = null;
    const mediaCapabilities = /** @type {{ decodingInfo?: (config: Record<string, unknown>) => Promise<{ supported?: boolean }> } | undefined} */ (
        /** @type {any} */ (globalObject?.navigator)?.mediaCapabilities
    );
    if (typeof mediaCapabilities?.decodingInfo === "function") {
        if (primaryVideo !== null && videoProbedMime.length > 0) {
            try {
                const videoInfo = await mediaCapabilities.decodingInfo({
                    type: "file",
                    video: {
                        bitrate: (report?.bitrateKbps ?? 1000) * 1000,
                        contentType: videoProbedMime,
                        framerate: primaryVideo.fpsX100 ? primaryVideo.fpsX100 / 100 : 30,
                        height: primaryVideo.height ?? 720,
                        width: primaryVideo.width ?? 1280,
                    },
                });
                if (typeof videoInfo?.supported === "boolean") {
                    videoDecodingSupported = videoInfo.supported;
                }
            } catch {
                // MediaCapabilities queries reject unsupported syntax on some engines; keep null.
            }
        }
        if (primaryAudio !== null && audioProbedMime.length > 0) {
            try {
                const audioInfo = await mediaCapabilities.decodingInfo({
                    audio: {
                        bitrate: (primaryAudio.bitrateKbps ?? 128) * 1000,
                        channels: String(primaryAudio.channels ?? 2),
                        contentType: audioProbedMime,
                        samplerate: primaryAudio.sampleRateHz ?? 48_000,
                    },
                    type: "file",
                });
                if (typeof audioInfo?.supported === "boolean") {
                    audioDecodingSupported = audioInfo.supported;
                }
            } catch {
                // MediaCapabilities audio query rejected; keep null.
            }
        }
    }

    return {
        audioCodecCanPlay,
        audioDecodingSupported,
        audioProbedMime,
        containerCanPlay,
        videoCodecCanPlay,
        videoDecodingSupported,
        videoProbedMime,
    };
}

/**
 * Logs an `HTMLMediaElement.play()` Promise rejection with severity matched to its cause
 * (`ERROR` for `NotSupportedError`, `DEBUG` for `AbortError`/`NotAllowedError`, `WARN` otherwise).
 * @param {{
 *   error: unknown,
 *   log: Readonly<PluginLogApi> | null | undefined,
 *   mediaKind: "audio" | "video",
 *   probeCapabilities?: MediaCapabilitySnapshot | null,
 *   probeReport?: MediaProbeReport | null,
 *   source?: { displayPath?: string, fileName?: string, kind?: string, relativePath?: string, sourceKind?: string } | null,
 * }} input Rejection context.
 */
export function logMediaPlayRejection(input) {
    const {
        error,
        log,
        mediaKind,
        probeCapabilities = null,
        probeReport = null,
        source = null,
    } = input;
    if (!log) {
        return;
    }
    const errorRecord =
        error !== null && typeof error === "object"
            ? /** @type {{ message?: unknown, name?: unknown }} */ (error)
            : null;
    const errorName =
        typeof errorRecord?.name === "string" && errorRecord.name.trim().length > 0
            ? errorRecord.name.trim()
            : "PlayError";
    const errorMessage = sanitizePlayErrorMessage(
        typeof errorRecord?.message === "string" ? errorRecord.message : ""
    );
    const level =
        errorName === "NotSupportedError"
            ? "error"
            : errorName === "NotAllowedError" || errorName === "AbortError"
              ? "debug"
              : "warn";
    const pathCandidate = source?.fileName || source?.displayPath || source?.relativePath || "";
    /** @type {Record<string, boolean | number | string>} */
    const fields = {
        errorName,
        extension: extractLowercaseExtension(pathCandidate) || `.${mediaKind}`,
        sourceKind: source?.sourceKind || source?.kind || "unknown",
    };
    if (errorMessage.length > 0) {
        fields.errorMessage = errorMessage;
    }
    attachProbeFieldsToError(fields, probeReport, probeCapabilities);
    const kindLabel = mediaKind === "audio" ? "Audio" : "Video";
    const probeClause = formatProbeContextClause(probeReport, probeCapabilities);
    const probeSuffix = probeClause.length > 0 ? ` (${probeClause})` : "";
    const detail = errorMessage.length > 0 ? `: ${errorMessage}` : "";
    emitMediaLog(
        log,
        level,
        `media.${mediaKind}_play_rejected`,
        fields,
        `${kindLabel} play() rejected (${errorName})${probeSuffix}${detail}.`
    );
}

/**
 * Probes container, codec, and image header metadata for either a vault file or a host-granted
 * out-of-vault system file. Returns `{ error: null, report: null }` when no probe bridge exists.
 * @param {{
 *   files?: Readonly<PluginFilesApi> | null,
 *   source: { kind: "system", probeMedia?: (() => Promise<MediaProbeReport>) | null } | { kind: "vault", relativePath: string } | null,
 *   transport?: Readonly<ScopedPluginTransport> | StratomiconTransport | null,
 * }} input Probe source dependencies.
 * @returns {Promise<{ error: unknown, report: MediaProbeReport | null }>}
 */
export async function probeMediaSource(input) {
    const { files = null, source = null, transport = null } = input;
    if (source === null) {
        return { error: null, report: null };
    }
    try {
        if (source.kind === "system") {
            if (typeof source.probeMedia !== "function") {
                return { error: null, report: null };
            }
            const report = await source.probeMedia();
            return { error: null, report: report ?? null };
        }
        if (typeof files?.probeVaultMedia === "function") {
            const report = await files.probeVaultMedia(source.relativePath);
            return { error: null, report: report ?? null };
        }
        if (typeof transport?.probeVaultMedia === "function") {
            const report = await transport.probeVaultMedia(source.relativePath);
            return { error: null, report: report ?? null };
        }
        return { error: null, report: null };
    } catch (error) {
        return { error, report: null };
    }
}

/**
 * Builds candidate container+codec MIME strings for `canPlayType` audio codec probing.
 * @param {string} container Canonical container name.
 * @param {string} containerMime Detected or declared container MIME type.
 * @param {string} codecRfc6381 RFC 6381 audio codec token.
 * @returns {Array<string>}
 */
function buildAudioCodecProbeMimes(container, containerMime, codecRfc6381) {
    /** @type {Array<string>} */
    const candidates = [];
    const pushUnique = (mimePrefix) => {
        if (typeof mimePrefix === "string" && mimePrefix.length > 0) {
            const full = `${mimePrefix}; codecs="${codecRfc6381}"`;
            if (!candidates.includes(full)) {
                candidates.push(full);
            }
        }
    };
    if (
        container === "mp4" ||
        container === "m4v" ||
        container === "m4a" ||
        container === "mov" ||
        container === "3gp"
    ) {
        pushUnique("audio/mp4");
        pushUnique("video/mp4");
    } else if (container === "webm") {
        pushUnique("audio/webm");
        pushUnique("video/webm");
    } else if (container === "ogg") {
        pushUnique("audio/ogg");
    } else if (container === "matroska") {
        pushUnique("audio/x-matroska");
        pushUnique("video/x-matroska");
    }
    pushUnique(containerMime);
    return candidates;
}

/**
 * Collects deduplicated human-readable diagnostic messages from probe issues and runtime warnings.
 * @param {MediaProbeDiagnosticState} probeState Current probed technical state.
 * @returns {Array<string>}
 */
function collectHumanDiagnosticMessages(probeState) {
    /** @type {Array<string>} */
    const messages = [];
    const pushUnique = (text) => {
        if (typeof text === "string" && text.length > 0 && !messages.includes(text)) {
            messages.push(text);
        }
    };
    if (probeState.errorCode) {
        pushUnique(`Header probe failed (${probeState.errorCode})`);
    }
    for (const warning of probeState.diagnostics) {
        pushUnique(warning.message.replace(/\.$/, ""));
    }
    const issues = probeState.report?.issues ?? [];
    for (const code of issues) {
        const mapped = ISSUE_DIAGNOSTIC_LABELS.get(code);
        pushUnique(mapped ?? code);
    }
    return messages;
}

/**
 * Evaluates a list of MIME+codec candidates and returns the strongest support level.
 * @param {HTMLMediaElement} mediaElement Target media element.
 * @param {Array<string>} candidates Candidate MIME strings.
 * @returns {string}
 */
function evaluateBestCanPlay(mediaElement, candidates) {
    if (typeof mediaElement?.canPlayType !== "function" || candidates.length === 0) {
        return "unavailable";
    }
    let best = "unsupported";
    for (const mime of candidates) {
        const token = readCanPlayToken(mediaElement, mime);
        if (token === "probably") {
            return "probably";
        }
        if (token === "maybe") {
            best = "maybe";
        } else if (token === "unavailable" && best === "unsupported") {
            best = "unavailable";
        }
    }
    return best;
}

/**
 * Formats header-only image technical metadata into a compact Inspector summary string.
 * @param {MediaProbeImageInfo} info Probed image info.
 * @returns {string}
 */
function formatImageInfoSummary(info) {
    const parts = [];
    if (info.colorSpace) {
        parts.push(info.colorSpace);
    }
    if (info.bitDepth) {
        parts.push(`${info.bitDepth}-bit`);
    }
    if (info.compression) {
        parts.push(info.compression);
    }
    if (info.hasAlpha === true) {
        parts.push("Alpha");
    } else if (info.hasAlpha === false) {
        parts.push("Opaque");
    }
    if (info.animated) {
        parts.push(
            info.frameCountHint ? `Animated (${info.frameCountHint} frames)` : "Animated"
        );
    }
    return parts.join(" · ");
}

/**
 * Evaluates `mediaElement.canPlayType(mime)` safely as `"probably" | "maybe" | "unsupported" | "unavailable"`.
 * @param {HTMLMediaElement} mediaElement Target media element.
 * @param {string} mime Candidate MIME string.
 * @returns {string}
 */
function readCanPlayToken(mediaElement, mime) {
    if (typeof mediaElement?.canPlayType !== "function" || mime.length === 0) {
        return "unavailable";
    }
    try {
        const result = String(mediaElement.canPlayType(mime) ?? "").trim();
        return result.length > 0 ? result : "unsupported";
    } catch {
        return "unavailable";
    }
}

/**
 * Reads `mediaElement.audioTracks.length` when exposed by the WebView engine (WebKit/Safari).
 * @param {HTMLMediaElement} mediaElement Target media element.
 * @returns {number | null}
 */
function readRuntimeAudioTrackCount(mediaElement) {
    const tracks = /** @type {{ length?: unknown } | undefined} */ (
        /** @type {any} */ (mediaElement)?.audioTracks
    );
    return tracks !== undefined && typeof tracks.length === "number" && Number.isInteger(tracks.length)
        ? tracks.length
        : null;
}

/**
 * Sanitizes a browser `play()` error message so URLs, tokens, and OS paths are never logged.
 * @param {string} rawMessage Candidate error message.
 * @returns {string}
 */
function sanitizePlayErrorMessage(rawMessage) {
    if (rawMessage.trim().length === 0) {
        return "";
    }
    const sanitized = rawMessage
        .slice(0, 1024)
        .replace(PLAY_ERROR_CONTROL_PATTERN, " ")
        .replace(PLAY_ERROR_URL_PATTERN, "[redacted-url]")
        .replace(PLAY_ERROR_PATH_PATTERN, "[redacted-path]")
        .replace(/\s+/g, " ")
        .trim();
    return sanitized.length > MAX_PLAY_ERROR_MESSAGE_CHARS
        ? sanitized.slice(0, MAX_PLAY_ERROR_MESSAGE_CHARS)
        : sanitized;
}
