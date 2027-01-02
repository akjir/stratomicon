// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Leak-free container/codec capability and runtime playback diagnostics watchdog bound to one
 * `HTMLMediaElement`. Detects unsupported containers and codecs, missing runtime video/audio
 * tracks, zero-dimension video output, zero-frame/zero-byte decode stalls, silent
 * `NETWORK_NO_SOURCE` drops, metadata load stalls, and frozen playback stalls while logging
 * every warning via `context.log` with strictly privacy-redacted technical metadata.
 */

import {
    PLAYBACK_BREAKING_CONTAINER_ISSUES,
    buildCodecUnsupportedDiagnostic,
    buildContainerUnsupportedDiagnostic,
    formatAudioTrackSummary,
    formatContainerDisplayLabel,
    formatProbeContextClause,
    formatVideoTrackSummary,
} from "./media_error_messages.js";

const DECODE_STALL_MIN_PROGRESS_SECONDS = 1.5;
const DEFAULT_LOAD_STALL_TIMEOUT_MS = 4_000;
const DEFAULT_PLAYBACK_STALL_TIMEOUT_MS = 3_000;
const PLAYBACK_PROGRESS_EPSILON_SECONDS = 0.05;

/**
 * @typedef {{
 *   activeCapabilities: import("./media_playback_diagnostics.js").MediaCapabilitySnapshot | null,
 *   activeReport: MediaProbeReport | null,
 *   activeSourceExtension: string,
 *   activeSourceKind: string,
 *   activeUrlScheme: string,
 *   mediaElement: HTMLMediaElement,
 *   mediaKind: "audio" | "video",
 * }} WatchdogDiagnosticContext
 */

/**
 * Creates a leak-free container, codec, and runtime playback watchdog bound to one
 * `HTMLMediaElement`. Emits every detected diagnostic warning to both `log` (`warn`) and
 * `onWarning`, and automatically clears transient warnings (`video_track_unavailable`,
 * `video_decode_stalled`, `load_stalled`, `playback_stalled`) if playback recovers.
 * @param {{
 *   globalObject?: StratomiconGlobalObject,
 *   loadStallTimeoutMs?: number | null,
 *   log: Readonly<PluginLogApi> | null,
 *   mediaElement: HTMLMediaElement,
 *   mediaKind: "audio" | "video",
 *   onClearWarning?: ((code: string) => void) | null,
 *   onWarning: (warning: import("./media_playback_diagnostics.js").MediaPlaybackDiagnosticWarning) => void,
 *   playbackStallTimeoutMs?: number | null,
 * }} options Watchdog dependencies.
 */
export function createPlaybackDiagnosticsWatchdog(options) {
    const {
        log,
        mediaElement,
        mediaKind,
        onClearWarning = null,
        onWarning,
    } = options;
    const globalObject = options.globalObject ?? globalThis;
    const loadStallTimeoutMs = resolveOptionalTimeoutMs(
        options.loadStallTimeoutMs,
        DEFAULT_LOAD_STALL_TIMEOUT_MS
    );
    const playbackStallTimeoutMs = resolveOptionalTimeoutMs(
        options.playbackStallTimeoutMs,
        DEFAULT_PLAYBACK_STALL_TIMEOUT_MS
    );
    const setTimer =
        typeof globalObject?.setTimeout === "function"
            ? (callback, delay) => globalObject.setTimeout(callback, delay)
            : (callback, delay) => setTimeout(callback, delay);
    const clearTimer =
        typeof globalObject?.clearTimeout === "function"
            ? (timerId) => globalObject.clearTimeout(timerId)
            : (timerId) => clearTimeout(timerId);
    const mediaKindLabel = mediaKind === "audio" ? "Audio" : "Video";

    /** @type {import("./media_playback_diagnostics.js").MediaCapabilitySnapshot | null} */
    let activeCapabilities = null;
    /** @type {MediaProbeReport | null} */
    let activeReport = null;
    let activeSourceExtension = `.${mediaKind}`;
    let activeSourceKind = "unknown";
    let activeUrlScheme = "none";
    let disposed = false;
    let emittedAudioCodecUnsupported = false;
    let emittedAudioDecodeStalled = false;
    let emittedAudioTrackUnavailable = false;
    let emittedContainerUnsupported = false;
    let emittedLoadStalled = false;
    let emittedNoPlayableSource = false;
    let emittedPlaybackStalled = false;
    let emittedStalledDebugEvent = false;
    let emittedVideoCodecUnsupported = false;
    let emittedVideoDecodeStalled = false;
    let emittedVideoTrackUnavailable = false;
    let fatalErrorActive = false;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let loadStallTimerId = null;
    let metadataLoaded = false;
    let playbackStallAnchorSeconds = -1;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let playbackStallTimerId = null;
    let sourceActive = false;
    let unmutedAudioProgressStartSeconds = -1;
    let videoFrameProgressStartSeconds = -1;

    const getDiagnosticContext = () => ({
        activeCapabilities,
        activeReport,
        activeSourceExtension,
        activeSourceKind,
        activeUrlScheme,
        mediaElement,
        mediaKind,
    });

    const clearLoadStallTimer = () => {
        if (loadStallTimerId !== null) {
            clearTimer(loadStallTimerId);
            loadStallTimerId = null;
        }
    };

    const clearPlaybackStallTimer = () => {
        if (playbackStallTimerId !== null) {
            clearTimer(playbackStallTimerId);
            playbackStallTimerId = null;
        }
    };

    const recordWarning = (eventName, code, fields, message) => {
        if (typeof log?.warn === "function") {
            void log.warn(eventName, fields, message);
        }
        onWarning({ code, message, severity: "warn" });
    };

    const clearTransientWarning = (code) => {
        if (code === "video_track_unavailable" && emittedVideoTrackUnavailable) {
            emittedVideoTrackUnavailable = false;
            onClearWarning?.(code);
        } else if (code === "video_decode_stalled" && emittedVideoDecodeStalled) {
            emittedVideoDecodeStalled = false;
            onClearWarning?.(code);
        } else if (code === "load_stalled" && emittedLoadStalled) {
            emittedLoadStalled = false;
            onClearWarning?.(code);
        } else if (code === "playback_stalled" && emittedPlaybackStalled) {
            emittedPlaybackStalled = false;
            onClearWarning?.(code);
        }
    };

    const hasSpecificCodecOrContainerWarning = () => {
        if (
            emittedContainerUnsupported ||
            emittedVideoCodecUnsupported ||
            emittedAudioCodecUnsupported ||
            emittedNoPlayableSource
        ) {
            return true;
        }
        return Boolean(
            activeReport?.issues?.some((issue) => PLAYBACK_BREAKING_CONTAINER_ISSUES.has(issue))
        );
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
        if (!emittedAudioCodecUnsupported) {
            const primaryAudio = activeReport.audioTracks[0] ?? null;
            const hasWavTagIssue = activeReport.issues.includes("unsupported_wav_format_tag");
            const isAudioUnsupported =
                (primaryAudio !== null || hasWavTagIssue) &&
                (hasWavTagIssue ||
                    activeCapabilities?.audioCodecCanPlay === "unsupported" ||
                    activeCapabilities?.audioDecodingSupported === false);
            if (isAudioUnsupported) {
                emittedAudioCodecUnsupported = true;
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
            }
        }
        if (
            !emittedContainerUnsupported &&
            activeCapabilities?.containerCanPlay === "unsupported" &&
            activeReport.container &&
            activeReport.container !== "unknown"
        ) {
            const hasUncoveredVideoTrack =
                mediaKind === "video" &&
                activeReport.videoTracks.length > 0 &&
                !emittedVideoCodecUnsupported;
            const hasUncoveredAudioTrack =
                activeReport.audioTracks.length > 0 && !emittedAudioCodecUnsupported;
            const hasNoDeclaredTracks =
                activeReport.videoTracks.length === 0 && activeReport.audioTracks.length === 0;
            if (hasUncoveredVideoTrack || hasUncoveredAudioTrack || hasNoDeclaredTracks) {
                emittedContainerUnsupported = true;
                const diagnostic = buildContainerUnsupportedDiagnostic({
                    capabilities: activeCapabilities,
                    extension: activeSourceExtension,
                    mediaKind,
                    report: activeReport,
                    sourceKind: activeSourceKind,
                });
                recordWarning(
                    `media.${mediaKind}_container_unsupported`,
                    "container_unsupported",
                    diagnostic.fields,
                    diagnostic.message
                );
            }
        }
    };

    const checkRuntimeVideoTracks = (allowZeroDimensionsCheck) => {
        if (disposed || mediaKind !== "video" || fatalErrorActive) {
            return;
        }
        if (activeReport !== null && activeReport.videoTracks.length === 0) {
            return;
        }
        const videoElement = /** @type {HTMLVideoElement} */ (mediaElement);
        const hasNumericDims =
            typeof videoElement.videoWidth === "number" &&
            typeof videoElement.videoHeight === "number";
        if (
            hasNumericDims &&
            Number.isFinite(videoElement.videoWidth) &&
            Number.isFinite(videoElement.videoHeight) &&
            videoElement.videoWidth > 0 &&
            videoElement.videoHeight > 0
        ) {
            clearTransientWarning("video_track_unavailable");
            return;
        }
        if (emittedVideoTrackUnavailable) {
            return;
        }
        const readyState = readMediaStateInteger(mediaElement.readyState);
        const runtimeVideoCount = readRuntimeVideoTrackCount(mediaElement);
        const isZeroRuntimeTracks = runtimeVideoCount === 0 && readyState >= 1;
        const isZeroDecodedDimensions =
            allowZeroDimensionsCheck &&
            hasNumericDims &&
            (videoElement.videoWidth === 0 || videoElement.videoHeight === 0) &&
            (readyState >= 2 ||
                (mediaElement.paused === false &&
                    mediaElement.ended !== true &&
                    Number(mediaElement.currentTime ?? 0) > 0));
        if (!isZeroRuntimeTracks && !isZeroDecodedDimensions) {
            return;
        }
        emittedVideoTrackUnavailable = true;
        const payload = buildVideoTrackUnavailablePayload(getDiagnosticContext(), {
            hasNumericDims,
            isZeroRuntimeTracks,
            runtimeVideoCount,
        });
        recordWarning(
            "media.video_track_unavailable",
            "video_track_unavailable",
            payload.fields,
            payload.message
        );
    };

    const checkRuntimeAudioTracks = () => {
        if (disposed || emittedAudioTrackUnavailable || fatalErrorActive) {
            return;
        }
        const expectsAudioTrack =
            activeReport !== null
                ? activeReport.audioTracks.length > 0
                : mediaKind === "audio";
        if (!expectsAudioTrack || readRuntimeAudioTrackCount(mediaElement) !== 0) {
            return;
        }
        emittedAudioTrackUnavailable = true;
        const payload = buildAudioTrackUnavailablePayload(getDiagnosticContext());
        recordWarning(
            `media.${mediaKind}_audio_track_unavailable`,
            "audio_track_unavailable",
            payload.fields,
            payload.message
        );
    };

    const checkNoPlayableSource = (triggerEvent) => {
        if (
            disposed ||
            !sourceActive ||
            fatalErrorActive ||
            metadataLoaded ||
            emittedNoPlayableSource
        ) {
            return;
        }
        if (
            readMediaStateInteger(mediaElement.networkState) !== 3 ||
            readMediaStateInteger(mediaElement.readyState) > 0
        ) {
            return;
        }
        emittedNoPlayableSource = true;
        clearLoadStallTimer();
        clearPlaybackStallTimer();
        const payload = buildStallDiagnosticPayload(getDiagnosticContext(), {
            kind: "no_playable_source",
            reason: "network_no_source",
            triggerEvent,
        });
        recordWarning(
            `media.${mediaKind}_no_playable_source`,
            "no_playable_source",
            payload.fields,
            payload.message
        );
    };

    const emitLoadStalledWarning = (reason) => {
        if (
            disposed ||
            !sourceActive ||
            fatalErrorActive ||
            metadataLoaded ||
            emittedLoadStalled ||
            emittedNoPlayableSource ||
            readMediaStateInteger(mediaElement.readyState) > 0
        ) {
            return;
        }
        emittedLoadStalled = true;
        const payload = buildStallDiagnosticPayload(getDiagnosticContext(), {
            kind: "load_stalled",
            reason,
        });
        recordWarning(
            `media.${mediaKind}_load_stalled`,
            "load_stalled",
            payload.fields,
            payload.message
        );
    };

    const armLoadStallTimer = () => {
        clearLoadStallTimer();
        if (
            disposed ||
            !sourceActive ||
            fatalErrorActive ||
            metadataLoaded ||
            loadStallTimeoutMs <= 0 ||
            hasSpecificCodecOrContainerWarning()
        ) {
            return;
        }
        loadStallTimerId = setTimer(() => {
            loadStallTimerId = null;
            if (
                !disposed &&
                sourceActive &&
                !fatalErrorActive &&
                !metadataLoaded &&
                !hasSpecificCodecOrContainerWarning()
            ) {
                emitLoadStalledWarning("metadata_load_timeout");
            }
        }, loadStallTimeoutMs);
        /** @type {{ unref?: () => void } | null} */ (/** @type {unknown} */ (loadStallTimerId))?.unref?.();
    };

    const armPlaybackStallTimer = () => {
        clearPlaybackStallTimer();
        if (
            disposed ||
            !sourceActive ||
            fatalErrorActive ||
            emittedPlaybackStalled ||
            playbackStallTimeoutMs <= 0 ||
            mediaElement.paused !== false ||
            mediaElement.ended === true
        ) {
            return;
        }
        const currentSeconds = Number(mediaElement.currentTime ?? 0);
        playbackStallAnchorSeconds =
            Number.isFinite(currentSeconds) && currentSeconds >= 0 ? currentSeconds : 0;
        playbackStallTimerId = setTimer(() => {
            playbackStallTimerId = null;
            if (
                disposed ||
                !sourceActive ||
                fatalErrorActive ||
                emittedPlaybackStalled ||
                mediaElement.paused !== false ||
                mediaElement.ended === true
            ) {
                return;
            }
            const nowSeconds = Number(mediaElement.currentTime ?? 0);
            const delta =
                Number.isFinite(nowSeconds) && playbackStallAnchorSeconds >= 0
                    ? Math.abs(nowSeconds - playbackStallAnchorSeconds)
                    : 0;
            if (delta >= PLAYBACK_PROGRESS_EPSILON_SECONDS) {
                return;
            }
            emittedPlaybackStalled = true;
            const payload = buildStallDiagnosticPayload(getDiagnosticContext(), {
                currentSeconds: Number.isFinite(nowSeconds) ? nowSeconds : 0,
                kind: "playback_stalled",
                reason: "playback_time_frozen",
            });
            recordWarning(
                `media.${mediaKind}_playback_stalled`,
                "playback_stalled",
                payload.fields,
                payload.message
            );
        }, playbackStallTimeoutMs);
        /** @type {{ unref?: () => void } | null} */ (/** @type {unknown} */ (playbackStallTimerId))?.unref?.();
    };

    const checkVideoFrameDecodeProgress = (currentSeconds) => {
        if (disposed || mediaKind !== "video" || fatalErrorActive) {
            return;
        }
        if (activeReport !== null && activeReport.videoTracks.length === 0) {
            return;
        }
        if (mediaElement.paused !== false || mediaElement.ended === true) {
            videoFrameProgressStartSeconds = -1;
            return;
        }
        const frameMetric = readDecodedVideoFrameMetric(mediaElement);
        if (frameMetric === null) {
            return;
        }
        if (frameMetric.count > 0) {
            videoFrameProgressStartSeconds = -1;
            clearTransientWarning("video_decode_stalled");
            return;
        }
        if (emittedVideoDecodeStalled) {
            return;
        }
        if (
            videoFrameProgressStartSeconds < 0 ||
            currentSeconds < videoFrameProgressStartSeconds
        ) {
            videoFrameProgressStartSeconds = currentSeconds;
            return;
        }
        if (currentSeconds - videoFrameProgressStartSeconds < DECODE_STALL_MIN_PROGRESS_SECONDS) {
            return;
        }
        emittedVideoDecodeStalled = true;
        const payload = buildVideoDecodeStalledPayload(getDiagnosticContext(), {
            elapsedSeconds: Number((currentSeconds - videoFrameProgressStartSeconds).toFixed(2)),
            frameMetric,
        });
        recordWarning(
            "media.video_decode_stalled",
            "video_decode_stalled",
            payload.fields,
            payload.message
        );
    };

    const checkAudioDecodeProgress = (currentSeconds) => {
        if (disposed || emittedAudioDecodeStalled || fatalErrorActive) {
            return;
        }
        const expectsAudioTrack =
            activeReport !== null
                ? activeReport.audioTracks.length > 0
                : mediaKind === "audio";
        if (!expectsAudioTrack) {
            return;
        }
        const isAudiblyPlaying =
            mediaElement.paused === false &&
            mediaElement.ended !== true &&
            mediaElement.muted !== true &&
            Number(mediaElement.volume ?? 1) > 0;
        if (!isAudiblyPlaying) {
            unmutedAudioProgressStartSeconds = -1;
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
            unmutedAudioProgressStartSeconds = -1;
            return;
        }
        if (
            unmutedAudioProgressStartSeconds < 0 ||
            currentSeconds < unmutedAudioProgressStartSeconds
        ) {
            unmutedAudioProgressStartSeconds = currentSeconds;
            return;
        }
        if (
            currentSeconds - unmutedAudioProgressStartSeconds <
            DECODE_STALL_MIN_PROGRESS_SECONDS
        ) {
            return;
        }
        emittedAudioDecodeStalled = true;
        const payload = buildAudioDecodeStalledPayload(getDiagnosticContext(), {
            decodedBytes,
            elapsedSeconds: Number(
                (currentSeconds - unmutedAudioProgressStartSeconds).toFixed(2)
            ),
            hasMozAudioFlag,
            hasWebkitCounter,
            mozHasAudio,
        });
        recordWarning(
            `media.${mediaKind}_audio_decode_stalled`,
            "audio_decode_stalled",
            payload.fields,
            payload.message
        );
    };

    const handleLoadedMetadata = () => {
        if (disposed || fatalErrorActive) {
            return;
        }
        metadataLoaded = true;
        clearLoadStallTimer();
        clearTransientWarning("load_stalled");
        checkRuntimeVideoTracks(false);
        checkRuntimeAudioTracks();
    };

    const handleDecodedDataReady = () => {
        if (disposed || fatalErrorActive) {
            return;
        }
        metadataLoaded = true;
        clearLoadStallTimer();
        clearTransientWarning("load_stalled");
        checkRuntimeVideoTracks(true);
        checkRuntimeAudioTracks();
    };

    const handlePlayOrPlaying = (event) => {
        if (disposed || fatalErrorActive) {
            return;
        }
        checkNoPlayableSource(event?.type === "playing" ? "playing" : "play");
        checkRuntimeVideoTracks(event?.type === "playing");
        checkRuntimeAudioTracks();
        armPlaybackStallTimer();
    };

    const handlePauseOrEnded = () => {
        clearPlaybackStallTimer();
        unmutedAudioProgressStartSeconds = -1;
        videoFrameProgressStartSeconds = -1;
    };

    const handleResize = () => {
        if (disposed || mediaKind !== "video" || fatalErrorActive) {
            return;
        }
        const videoElement = /** @type {HTMLVideoElement} */ (mediaElement);
        if (
            typeof videoElement.videoWidth === "number" &&
            typeof videoElement.videoHeight === "number" &&
            Number.isFinite(videoElement.videoWidth) &&
            Number.isFinite(videoElement.videoHeight) &&
            videoElement.videoWidth > 0 &&
            videoElement.videoHeight > 0
        ) {
            clearTransientWarning("video_track_unavailable");
        }
    };

    const handleTimeUpdate = () => {
        if (disposed || fatalErrorActive) {
            return;
        }
        const currentSeconds = Number(mediaElement.currentTime ?? 0);
        if (!Number.isFinite(currentSeconds) || currentSeconds < 0) {
            return;
        }
        if (
            playbackStallAnchorSeconds >= 0 &&
            Math.abs(currentSeconds - playbackStallAnchorSeconds) >=
                PLAYBACK_PROGRESS_EPSILON_SECONDS
        ) {
            playbackStallAnchorSeconds = currentSeconds;
            clearPlaybackStallTimer();
            clearTransientWarning("playback_stalled");
        }
        if (currentSeconds > 0 && mediaElement.paused === false && mediaElement.ended !== true) {
            checkRuntimeVideoTracks(true);
        }
        checkVideoFrameDecodeProgress(currentSeconds);
        checkAudioDecodeProgress(currentSeconds);
    };

    const handleSuspend = () => {
        if (disposed || !sourceActive || fatalErrorActive || metadataLoaded) {
            return;
        }
        checkNoPlayableSource("suspend");
        if (emittedNoPlayableSource || hasSpecificCodecOrContainerWarning()) {
            return;
        }
        const readyState = readMediaStateInteger(mediaElement.readyState);
        const networkState = readMediaStateInteger(mediaElement.networkState);
        if (readyState === 0 && networkState === 1 && hasEmptyBufferedRanges(mediaElement)) {
            clearLoadStallTimer();
            emitLoadStalledWarning("suspended_without_metadata");
        }
    };

    const handleEmptied = () => {
        checkNoPlayableSource("emptied");
    };

    const handleStalled = () => {
        checkNoPlayableSource("stalled");
        if (
            disposed ||
            emittedStalledDebugEvent ||
            mediaElement.paused !== false ||
            mediaElement.ended === true
        ) {
            return;
        }
        emittedStalledDebugEvent = true;
        const currentTimeMs = Math.round(Math.max(0, Number(mediaElement.currentTime ?? 0)) * 1000);
        if (typeof log?.debug === "function") {
            void log.debug(
                `media.${mediaKind}_stalled`,
                {
                    container: activeReport?.container ?? "unknown",
                    currentTimeMs,
                    extension: activeReport?.extension || activeSourceExtension,
                    networkState: readMediaStateInteger(mediaElement.networkState),
                    readyState: readMediaStateInteger(mediaElement.readyState),
                    sourceKind: activeSourceKind,
                    urlScheme: activeUrlScheme,
                },
                `${mediaKindLabel} playback stalled waiting for buffered stream data.`
            );
        }
    };

    mediaElement.addEventListener("loadedmetadata", handleLoadedMetadata);
    mediaElement.addEventListener("loadeddata", handleDecodedDataReady);
    mediaElement.addEventListener("canplay", handleDecodedDataReady);
    mediaElement.addEventListener("play", handlePlayOrPlaying);
    mediaElement.addEventListener("playing", handlePlayOrPlaying);
    mediaElement.addEventListener("pause", handlePauseOrEnded);
    mediaElement.addEventListener("ended", handlePauseOrEnded);
    mediaElement.addEventListener("timeupdate", handleTimeUpdate);
    mediaElement.addEventListener("suspend", handleSuspend);
    mediaElement.addEventListener("emptied", handleEmptied);
    mediaElement.addEventListener("stalled", handleStalled);
    if (mediaKind === "video") {
        mediaElement.addEventListener("resize", handleResize);
    }

    return {
        dispose() {
            if (disposed) {
                return;
            }
            disposed = true;
            sourceActive = false;
            clearLoadStallTimer();
            clearPlaybackStallTimer();
            activeReport = null;
            activeCapabilities = null;
            mediaElement.removeEventListener("loadedmetadata", handleLoadedMetadata);
            mediaElement.removeEventListener("loadeddata", handleDecodedDataReady);
            mediaElement.removeEventListener("canplay", handleDecodedDataReady);
            mediaElement.removeEventListener("play", handlePlayOrPlaying);
            mediaElement.removeEventListener("playing", handlePlayOrPlaying);
            mediaElement.removeEventListener("pause", handlePauseOrEnded);
            mediaElement.removeEventListener("ended", handlePauseOrEnded);
            mediaElement.removeEventListener("timeupdate", handleTimeUpdate);
            mediaElement.removeEventListener("suspend", handleSuspend);
            mediaElement.removeEventListener("emptied", handleEmptied);
            mediaElement.removeEventListener("stalled", handleStalled);
            if (mediaKind === "video") {
                mediaElement.removeEventListener("resize", handleResize);
            }
        },
        onFatalError() {
            fatalErrorActive = true;
            sourceActive = false;
            clearLoadStallTimer();
            clearPlaybackStallTimer();
        },
        onMetadataLoaded() {
            metadataLoaded = true;
            clearLoadStallTimer();
            clearTransientWarning("load_stalled");
        },
        onSourceSet(urlScheme) {
            if (disposed) {
                return;
            }
            sourceActive = true;
            fatalErrorActive = false;
            if (typeof urlScheme === "string" && urlScheme.length > 0) {
                activeUrlScheme = urlScheme;
            }
            armLoadStallTimer();
        },
        onUnload() {
            sourceActive = false;
            clearLoadStallTimer();
            clearPlaybackStallTimer();
        },
        reset(meta) {
            activeCapabilities = null;
            activeReport = null;
            activeSourceExtension = meta?.extension || `.${mediaKind}`;
            activeSourceKind = meta?.sourceKind || "unknown";
            activeUrlScheme = meta?.urlScheme || "none";
            emittedAudioCodecUnsupported = false;
            emittedAudioDecodeStalled = false;
            emittedAudioTrackUnavailable = false;
            emittedContainerUnsupported = false;
            emittedLoadStalled = false;
            emittedNoPlayableSource = false;
            emittedPlaybackStalled = false;
            emittedStalledDebugEvent = false;
            emittedVideoCodecUnsupported = false;
            emittedVideoDecodeStalled = false;
            emittedVideoTrackUnavailable = false;
            fatalErrorActive = false;
            metadataLoaded = false;
            playbackStallAnchorSeconds = -1;
            sourceActive = false;
            unmutedAudioProgressStartSeconds = -1;
            videoFrameProgressStartSeconds = -1;
            clearLoadStallTimer();
            clearPlaybackStallTimer();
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
            if (hasSpecificCodecOrContainerWarning()) {
                clearLoadStallTimer();
            }
            const readyState = readMediaStateInteger(mediaElement.readyState);
            if (readyState >= 1) {
                checkRuntimeVideoTracks(readyState >= 2);
                checkRuntimeAudioTracks();
            }
        },
    };
}

/**
 * Builds structured fields and message for `audio_decode_stalled` diagnostics.
 * @param {WatchdogDiagnosticContext} context Current watchdog context.
 * @param {{ decodedBytes: number, elapsedSeconds: number, hasMozAudioFlag: boolean, hasWebkitCounter: boolean, mozHasAudio: boolean }} metrics Audio stall metrics.
 * @returns {{ fields: Record<string, boolean | number | string>, message: string }}
 */
function buildAudioDecodeStalledPayload(context, metrics) {
    const primaryAudio = context.activeReport?.audioTracks?.[0] ?? null;
    /** @type {Record<string, boolean | number | string>} */
    const fields = {
        container: context.activeReport?.container ?? "unknown",
        elapsedSeconds: metrics.elapsedSeconds,
        extension: context.activeReport?.extension || context.activeSourceExtension,
        sourceKind: context.activeSourceKind,
    };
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
    }
    if (metrics.hasWebkitCounter) {
        fields.webkitAudioDecodedByteCount = metrics.decodedBytes;
    }
    if (metrics.hasMozAudioFlag) {
        fields.mozHasAudio = metrics.mozHasAudio;
    }
    const audioLabel =
        primaryAudio !== null
            ? formatAudioTrackSummary(primaryAudio, context.activeReport?.audioTracks.length ?? 1, {
                  includeContainerTag: true,
              })
            : "audio stream";
    const containerClause =
        context.activeReport && context.activeReport.container !== "unknown"
            ? ` in ${formatContainerDisplayLabel(context.activeReport.container)}`
            : "";
    return {
        fields,
        message: `No audio bytes were decoded for ${audioLabel}${containerClause} after ${metrics.elapsedSeconds}s of unmuted playback (likely missing codec decoder or silent audio decode failure).`,
    };
}

/**
 * Builds structured fields and message for `audio_track_unavailable` diagnostics.
 * @param {WatchdogDiagnosticContext} context Current watchdog context.
 * @returns {{ fields: Record<string, boolean | number | string>, message: string }}
 */
function buildAudioTrackUnavailablePayload(context) {
    const primaryAudio = context.activeReport?.audioTracks?.[0] ?? null;
    /** @type {Record<string, boolean | number | string>} */
    const fields = {
        audioTrackCount: context.activeReport ? context.activeReport.audioTracks.length : 1,
        audioTrackRuntimeCount: 0,
        container: context.activeReport?.container ?? "unknown",
        extension: context.activeReport?.extension || context.activeSourceExtension,
        sourceKind: context.activeSourceKind,
    };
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
    }
    const message =
        primaryAudio !== null && context.activeReport !== null
            ? `${formatContainerDisplayLabel(context.activeReport.container)} declares audio ${formatAudioTrackSummary(primaryAudio, context.activeReport.audioTracks.length, { includeContainerTag: true })}, but the WebView media engine exposed 0 playable audio tracks (playback will be silent).`
            : "The WebView media engine exposed 0 playable audio tracks for this audio file (playback will be silent).";
    return { fields, message };
}

/**
 * Builds common privacy-safe container, codec, and DOM state fields for runtime warnings.
 * @param {WatchdogDiagnosticContext} context Current watchdog context.
 * @returns {Record<string, boolean | number | string>}
 */
function buildRuntimeBaseFields(context) {
    const report = context.activeReport;
    /** @type {Record<string, boolean | number | string>} */
    const fields = {
        container: report?.container ?? "unknown",
        extension: report?.extension || context.activeSourceExtension,
        networkState: readMediaStateInteger(context.mediaElement.networkState),
        readyState: readMediaStateInteger(context.mediaElement.readyState),
        sourceKind: context.activeSourceKind,
        urlScheme: context.activeUrlScheme,
    };
    if (report?.containerBrand) {
        fields.containerBrand = report.containerBrand;
    }
    if (report?.detectedMime) {
        fields.detectedMime = report.detectedMime;
    }
    const primaryVideo = report?.videoTracks?.[0] ?? null;
    if (primaryVideo !== null) {
        fields.videoCodec = primaryVideo.codecName;
        if (primaryVideo.codecId) {
            fields.videoCodecId = primaryVideo.codecId;
        }
        if (primaryVideo.codecRfc6381) {
            fields.videoCodecRfc6381 = primaryVideo.codecRfc6381;
        }
    }
    const primaryAudio = report?.audioTracks?.[0] ?? null;
    if (primaryAudio !== null) {
        fields.audioCodec = primaryAudio.codecName;
        if (primaryAudio.codecId) {
            fields.audioCodecId = primaryAudio.codecId;
        }
        if (primaryAudio.codecRfc6381) {
            fields.audioCodecRfc6381 = primaryAudio.codecRfc6381;
        }
    }
    if (context.activeCapabilities?.containerCanPlay) {
        fields.containerCanPlay = context.activeCapabilities.containerCanPlay;
    }
    return fields;
}

/**
 * Builds structured fields and message for `no_playable_source`, `load_stalled`, and
 * `playback_stalled` runtime warnings.
 * @param {WatchdogDiagnosticContext} context Current watchdog context.
 * @param {{
 *   currentSeconds?: number,
 *   kind: "load_stalled" | "no_playable_source" | "playback_stalled",
 *   reason: string,
 *   triggerEvent?: string,
 * }} details Stall details.
 * @returns {{ fields: Record<string, boolean | number | string>, message: string }}
 */
function buildStallDiagnosticPayload(context, details) {
    const mediaKindLabel = context.mediaKind === "audio" ? "Audio" : "Video";
    const fields = buildRuntimeBaseFields(context);
    fields.reason = details.reason;
    if (typeof details.triggerEvent === "string" && details.triggerEvent.length > 0) {
        fields.trigger = details.triggerEvent;
    }
    if (details.kind === "playback_stalled") {
        fields.currentTimeMs = Math.round(Math.max(0, details.currentSeconds ?? 0) * 1000);
        if (context.mediaKind === "video") {
            const videoElement = /** @type {HTMLVideoElement} */ (context.mediaElement);
            if (typeof videoElement.videoWidth === "number") {
                fields.videoWidth = Math.max(0, Math.trunc(videoElement.videoWidth));
            }
            if (typeof videoElement.videoHeight === "number") {
                fields.videoHeight = Math.max(0, Math.trunc(videoElement.videoHeight));
            }
        }
    }
    const probeClause = formatProbeContextClause(context.activeReport, context.activeCapabilities);
    const probeSuffix = probeClause.length > 0 ? ` (${probeClause})` : "";
    if (details.kind === "no_playable_source") {
        return {
            fields,
            message: `${mediaKindLabel} source could not be loaded by this WebView engine (NETWORK_NO_SOURCE, readyState=HAVE_NOTHING)${probeSuffix}.`,
        };
    }
    if (details.kind === "load_stalled") {
        return {
            fields,
            message: `${mediaKindLabel} metadata did not load in this WebView engine (readyState=HAVE_NOTHING; container or codecs may be unsupported)${probeSuffix}.`,
        };
    }
    return {
        fields,
        message: `${mediaKindLabel} playback started but produced no progress in this WebView engine (no picture or audio decoded; codec or container may be unsupported)${probeSuffix}.`,
    };
}

/**
 * Builds structured fields and message for `video_decode_stalled` diagnostics.
 * @param {WatchdogDiagnosticContext} context Current watchdog context.
 * @param {{ elapsedSeconds: number, frameMetric: { count: number, fieldName: "totalVideoFrames" | "webkitDecodedFrameCount" } }} metrics Video stall metrics.
 * @returns {{ fields: Record<string, boolean | number | string>, message: string }}
 */
function buildVideoDecodeStalledPayload(context, metrics) {
    const primaryVideo = context.activeReport?.videoTracks?.[0] ?? null;
    const fields = buildRuntimeBaseFields(context);
    fields.elapsedSeconds = metrics.elapsedSeconds;
    fields.reason = "zero_decoded_video_frames";
    fields[metrics.frameMetric.fieldName] = metrics.frameMetric.count;
    const videoLabel =
        primaryVideo !== null
            ? formatVideoTrackSummary(primaryVideo, context.activeReport?.videoTracks.length ?? 1, {
                  includeContainerTag: true,
              })
            : "video stream";
    const containerClause =
        context.activeReport && context.activeReport.container !== "unknown"
            ? ` in ${formatContainerDisplayLabel(context.activeReport.container)}`
            : "";
    return {
        fields,
        message: `No video frames were decoded for ${videoLabel}${containerClause} after ${metrics.elapsedSeconds}s of playback (missing video decoder or silent video decode failure).`,
    };
}

/**
 * Builds structured fields and message for `video_track_unavailable` diagnostics.
 * @param {WatchdogDiagnosticContext} context Current watchdog context.
 * @param {{ hasNumericDims: boolean, isZeroRuntimeTracks: boolean, runtimeVideoCount: number | null }} details Video track failure metrics.
 * @returns {{ fields: Record<string, boolean | number | string>, message: string }}
 */
function buildVideoTrackUnavailablePayload(context, details) {
    const videoElement = /** @type {HTMLVideoElement} */ (context.mediaElement);
    const primaryVideo = context.activeReport?.videoTracks?.[0] ?? null;
    const fields = buildRuntimeBaseFields(context);
    fields.reason = details.isZeroRuntimeTracks
        ? "zero_runtime_video_tracks"
        : "zero_video_dimensions";
    fields.videoTrackCount = context.activeReport ? context.activeReport.videoTracks.length : 1;
    if (details.runtimeVideoCount !== null) {
        fields.videoTrackRuntimeCount = details.runtimeVideoCount;
    }
    if (details.hasNumericDims) {
        fields.videoWidth = Math.max(0, Math.trunc(videoElement.videoWidth));
        fields.videoHeight = Math.max(0, Math.trunc(videoElement.videoHeight));
    }
    const containerLabel =
        context.activeReport && context.activeReport.container !== "unknown"
            ? formatContainerDisplayLabel(context.activeReport.container)
            : "";
    const videoLabel =
        primaryVideo !== null
            ? formatVideoTrackSummary(primaryVideo, context.activeReport?.videoTracks.length ?? 1, {
                  includeContainerTag: true,
              })
            : "";
    if (details.isZeroRuntimeTracks) {
        return {
            fields,
            message:
                containerLabel.length > 0 && videoLabel.length > 0
                    ? `${containerLabel} declares video ${videoLabel}, but the WebView media engine exposed 0 playable video tracks (video will play without picture).`
                    : "The WebView media engine exposed 0 playable video tracks for this video (video will play without picture).",
        };
    }
    return {
        fields,
        message:
            containerLabel.length > 0 && videoLabel.length > 0
                ? `${containerLabel} declares video ${videoLabel}, but the WebView media engine decoded 0x0 video dimensions (no picture available; missing video decoder or unsupported stream).`
                : "The WebView media engine decoded 0x0 video dimensions for this video (no picture available; missing video decoder or unsupported stream).",
    };
}

/**
 * Returns true when `mediaElement.buffered` is absent or contains zero buffered ranges.
 * @param {HTMLMediaElement} mediaElement Target media element.
 * @returns {boolean}
 */
function hasEmptyBufferedRanges(mediaElement) {
    const buffered = mediaElement?.buffered;
    return !buffered || typeof buffered.length !== "number" || buffered.length === 0;
}

/**
 * Reads an engine-exposed decoded video frame count when available without inventing values.
 * @param {HTMLMediaElement} mediaElement Target video element.
 * @returns {{ count: number, fieldName: "totalVideoFrames" | "webkitDecodedFrameCount" } | null}
 */
function readDecodedVideoFrameMetric(mediaElement) {
    const videoAny = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (mediaElement));
    if (typeof videoAny.getVideoPlaybackQuality === "function") {
        try {
            const quality = /** @type {{ totalVideoFrames?: unknown } | null} */ (
                /** @type {() => unknown} */ (videoAny.getVideoPlaybackQuality).call(mediaElement)
            );
            if (
                typeof quality?.totalVideoFrames === "number" &&
                Number.isFinite(quality.totalVideoFrames) &&
                quality.totalVideoFrames >= 0
            ) {
                return {
                    count: Math.trunc(quality.totalVideoFrames),
                    fieldName: "totalVideoFrames",
                };
            }
        } catch {
            // Isolate engine playback-quality query errors.
        }
    }
    if (
        typeof videoAny.webkitDecodedFrameCount === "number" &&
        Number.isFinite(videoAny.webkitDecodedFrameCount) &&
        videoAny.webkitDecodedFrameCount >= 0
    ) {
        return {
            count: Math.trunc(videoAny.webkitDecodedFrameCount),
            fieldName: "webkitDecodedFrameCount",
        };
    }
    return null;
}

/**
 * Normalizes a DOM media state integer (`networkState` or `readyState`).
 * @param {unknown} rawValue Raw DOM numeric state.
 * @returns {number}
 */
function readMediaStateInteger(rawValue) {
    const parsed = Number(rawValue);
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : -1;
}

/**
 * Reads `mediaElement.audioTracks.length` when exposed by the WebView engine.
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
 * Reads `mediaElement.videoTracks.length` when exposed by the WebView engine.
 * @param {HTMLMediaElement} mediaElement Target media element.
 * @returns {number | null}
 */
function readRuntimeVideoTrackCount(mediaElement) {
    const tracks = /** @type {{ length?: unknown } | undefined} */ (
        /** @type {any} */ (mediaElement)?.videoTracks
    );
    return tracks !== undefined && typeof tracks.length === "number" && Number.isInteger(tracks.length)
        ? tracks.length
        : null;
}

/**
 * Normalizes an optional millisecond watchdog timeout (`0` disables timer, null/undefined uses default).
 * @param {number | null | undefined} candidate Candidate timeout override.
 * @param {number} fallback Default millisecond timeout.
 * @returns {number}
 */
function resolveOptionalTimeoutMs(candidate, fallback) {
    if (candidate === null || candidate === undefined) {
        return fallback;
    }
    return typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0
        ? candidate
        : fallback;
}
