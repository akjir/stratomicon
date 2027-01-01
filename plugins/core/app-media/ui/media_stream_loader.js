// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Shared managed streaming `HTMLMediaElement` loader and `trimPluginMemory` lifecycle registry
 * used by both `video_source_loader.js` (`<video>`) and `audio_source_loader.js` (`<audio>`).
 *
 * Resolves direct byte-range URLs (`stratomicon-plugin://` or `/api/files/raw/`) first so large
 * media streams safely in bounded chunks without Base64 memory spikes, falling back to bounded
 * Base64 `Blob` URLs only when direct URLs are unavailable or fail on files `<= 32 MiB`.
 */

import {
    MAX_MEDIA_BLOB_FALLBACK_BYTES,
    decodeBase64ToBytes,
    extractLowercaseExtension,
    mimeTypeForMediaPath,
} from "./media_model.js";
import {
    attachProbeFieldsToError,
    buildTimedMediaDebugLogPayload,
    createAudioDecodeWatchdog,
    emitMediaLog,
    evaluateMediaCapabilities,
    probeMediaSource,
} from "./media_playback_diagnostics.js";

const MAX_NATIVE_ERROR_MESSAGE_CHARS = 256;
const MAX_RAW_NATIVE_ERROR_CHARS = 2048;
const MEDIA_ERROR_CODE_NAMES = Object.freeze({
    1: "MEDIA_ERR_ABORTED",
    2: "MEDIA_ERR_NETWORK",
    3: "MEDIA_ERR_DECODE",
    4: "MEDIA_ERR_SRC_NOT_SUPPORTED",
});
const NATIVE_ERROR_CONTROL_PATTERN =
    /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c]+/g;
const NATIVE_ERROR_PATH_PATTERN =
    /(?:[A-Za-z]:[\\/]|\\\\|(?<![A-Za-z0-9_.-])\/[A-Za-z0-9._-]+\/)[^\s"']+/g;
const NATIVE_ERROR_URL_PATTERN = /(?:stratomicon-plugin|https?|file|blob):\/\/[^\s"']+/gi;

/**
 * @typedef {"audio" | "video"} StreamMediaKind
 * @typedef {"lazy" | "workspace"} MediaStreamLoaderScope
 * @typedef {{
 *   displayPath?: string,
 *   fileName?: string,
 *   fileUrl?: string | null,
 *   kind: "system",
 *   mimeType?: string,
 *   probeMedia?: (() => Promise<MediaProbeReport>) | null,
 *   readBase64?: (() => Promise<{ bytesBase64?: string, mimeType?: string } | null>) | null,
 *   resolveMediaUrl?: (() => string | null | Promise<string | null>) | null,
 *   sizeBytes?: number,
 * }} SystemMediaStreamSource
 * @typedef {{ kind: "vault", relativePath: string, sizeBytes?: number } | SystemMediaStreamSource} ManagedMediaStreamSource
 * @typedef {{
 *   dispose: () => void,
 *   mediaKind: StreamMediaKind,
 *   ownerDocument: Document | null,
 *   restoreIfTrimmed: () => void,
 *   restoreOnVisibilityChange: () => void,
 *   scope: MediaStreamLoaderScope,
 *   trimMemory: () => void,
 * }} ManagedMediaStreamEntry
 */

/** @type {Set<ManagedMediaStreamEntry>} */
const ACTIVE_MANAGED_STREAM_LOADERS = new Set();

/** @type {Map<Document, { cleanup: () => void, count: number }>} */
const VISIBILITY_LISTENERS_BY_DOCUMENT = new Map();

/**
 * Creates a leak-safe streaming `<video>` or `<audio>` loader bound to one `HTMLMediaElement`.
 * @param {{
 *   canRestore?: (() => boolean) | null,
 *   files?: Readonly<PluginFilesApi> | null,
 *   globalObject?: StratomiconGlobalObject,
 *   log?: Readonly<PluginLogApi> | null,
 *   mediaElement: HTMLMediaElement,
 *   mediaKind: StreamMediaKind,
 *   mediaUrlPool?: Readonly<PluginMediaUrlPool> | null,
 *   onError?: (message: string) => void,
 *   onLoaded?: (metrics: { durationSeconds: number, naturalHeight: number, naturalWidth: number }) => void,
 *   onProbeReport?: (state: import("./media_playback_diagnostics.js").MediaProbeDiagnosticState) => void,
 *   scope?: MediaStreamLoaderScope,
 *   signal?: AbortSignal | null,
 *   transport?: Readonly<ScopedPluginTransport> | StratomiconTransport | null,
 * }} options Controller dependencies.
 */
export function createManagedMediaStreamLoader(options) {
    const canRestore = typeof options.canRestore === "function" ? options.canRestore : null;
    const globalObject = options.globalObject ?? globalThis;
    const log = options.log ?? null;
    const mediaElement = options.mediaElement;
    const mediaKind = options.mediaKind === "audio" ? "audio" : "video";
    const ownerDocument = mediaElement.ownerDocument ?? globalObject?.document ?? null;
    const scope = options.scope === "workspace" ? "workspace" : "lazy";
    const ownedMediaPool =
        !options.mediaUrlPool && typeof options.files?.createMediaUrlPool === "function"
            ? options.files.createMediaUrlPool({ signal: options.signal ?? null })
            : null;
    const mediaPool = options.mediaUrlPool ?? ownedMediaPool;

    /** @type {string | null} */
    let activeBlobUrl = null;
    /** @type {Readonly<PluginMediaUrlHandle> | null} */
    let activeMediaHandle = null;
    /** @type {ManagedMediaStreamSource | null} */
    let currentSource = null;
    let disposed = false;
    /** @type {string | null} */
    let expectedSrc = null;
    let fallbackAttempted = false;
    let generation = 0;
    /** @type {string | number | null} */
    let lastCacheBustToken = null;
    let pendingSeekSeconds = 0;
    let savedTimeSeconds = 0;
    let trimmed = false;
    let usedDirectUrl = false;
    let loadFailedForGeneration = false;
    let metadataLoadedForGeneration = false;
    let playbackInfoLoggedForGeneration = false;
    let loadedMetricsSnapshot = { durationSeconds: 0, naturalHeight: 0, naturalWidth: 0 };
    /** @type {import("./media_playback_diagnostics.js").MediaProbeDiagnosticState} */
    let probeState = {
        capabilities: null,
        diagnostics: [],
        errorCode: null,
        report: null,
    };

    const emitProbeState = () => {
        options.onProbeReport?.({
            capabilities: probeState.capabilities,
            diagnostics: [...probeState.diagnostics],
            errorCode: probeState.errorCode,
            report: probeState.report,
        });
    };

    const audioWatchdog = createAudioDecodeWatchdog({
        log,
        mediaElement,
        mediaKind,
        onWarning: (warning) => {
            if (!probeState.diagnostics.some((item) => item.code === warning.code)) {
                probeState.diagnostics.push(warning);
                emitProbeState();
            }
        },
    });

    const urlBridge = /** @type {{ createObjectURL?: (blob: Blob) => string, revokeObjectURL?: (url: string) => void } | null | undefined} */ (
        globalObject?.URL
    );

    const releaseActiveMediaHandle = () => {
        if (activeMediaHandle === null) {
            return;
        }
        const handleToRelease = activeMediaHandle;
        activeMediaHandle = null;
        try {
            handleToRelease.release();
        } catch {
            // Isolate handle release errors during teardown.
        }
    };

    const revokeActiveBlobUrl = () => {
        if (activeBlobUrl === null) {
            return;
        }
        const urlToRevoke = activeBlobUrl;
        activeBlobUrl = null;
        revokeObjectUrlSafely(urlBridge, urlToRevoke);
    };

    const clearMediaSrc = () => {
        expectedSrc = null;
        pauseMediaSafely(mediaElement);
        mediaElement.removeAttribute("src");
        loadMediaSafely(mediaElement);
    };

    const setMediaSrc = (nextSrc) => {
        if (!isSafeStreamMediaUrl(nextSrc)) {
            const meta = describeSourceMetadata(currentSource);
            emitMediaLog(
                log,
                "warn",
                `media.${mediaKind}_url_blocked`,
                {
                    extension: meta.extension,
                    sourceKind: meta.sourceKind,
                    urlScheme: extractSafeUrlScheme(typeof nextSrc === "string" ? nextSrc : null),
                },
                `Blocked unsafe ${mediaKind} source URL.`
            );
            clearMediaSrc();
            options.onError?.(`Blocked unsafe ${mediaKind} source URL.`);
            return;
        }
        expectedSrc = nextSrc;
        mediaElement.src = nextSrc;
        loadMediaSafely(mediaElement);
    };

    const matchesExpectedSrc = () => {
        if (expectedSrc === null) {
            return false;
        }
        const currentAttr =
            typeof mediaElement.getAttribute === "function"
                ? mediaElement.getAttribute("src")
                : mediaElement.src;
        return currentAttr === expectedSrc || mediaElement.src === expectedSrc;
    };

    const describeSourceMetadata = (source) => {
        const pathCandidate =
            source?.kind === "system"
                ? source.fileName || source.displayPath || ""
                : source?.relativePath || "";
        const extension = extractLowercaseExtension(pathCandidate) || `.${mediaKind}`;
        const mimeType =
            source !== null ? resolveBinaryMimeType(null, source) : "application/octet-stream";
        return { extension, mimeType, sourceKind: source?.kind ?? "unknown" };
    };

    const formatLoadErrorMessage = (source, errorCode) => {
        const { extension, mimeType } = describeSourceMetadata(source);
        if (errorCode === 3 || errorCode === 4) {
            const detail =
                errorCode === 3 ? "decode error" : "unsupported codec or container";
            return source?.kind === "system"
                ? `Could not play ${extension} (${mimeType}) in the built-in viewer (${detail}, code ${errorCode}).`
                : `Could not play ${extension} (${mimeType}) in the built-in viewer (${detail}, code ${errorCode}). Use Open externally to play it in your system player.`;
        }
        return source?.kind === "system"
            ? `Could not load system ${mediaKind} (${extension}, ${mimeType}).`
            : `Could not load vault ${mediaKind} (${extension}, ${mimeType}).`;
    };

    const mediaKindLabel = mediaKind === "audio" ? "Audio" : "Video";

    const buildPlaybackErrorDiagnostics = (source, errorCode, fallbackBlockedReason) => {
        const meta = describeSourceMetadata(source);
        const codeName = describeMediaErrorCode(errorCode);
        const canPlayType = readMediaCanPlayType(mediaElement, meta.mimeType);
        const errorMessage = readSafeNativeErrorMessage(mediaElement);
        const networkState = readMediaNumericState(mediaElement?.networkState);
        const readyState = readMediaNumericState(mediaElement?.readyState);
        const sizeBytes = readKnownSourceSize(source);
        const urlScheme = extractSafeUrlScheme(expectedSrc);
        /** @type {Record<string, boolean | number | string>} */
        const fields = {
            canPlayType,
            code: errorCode,
            codeName,
            extension: meta.extension,
            fallbackAttempted,
            fallbackBlockedReason,
            mimeType: meta.mimeType,
            networkState,
            readyState,
            sourceKind: meta.sourceKind,
            urlScheme,
            usedDirectUrl,
        };
        if (errorMessage.length > 0) {
            fields.errorMessage = errorMessage;
        }
        if (sizeBytes > 0) {
            fields.sizeBytes = sizeBytes;
        }
        attachProbeFieldsToError(fields, probeState.report, probeState.capabilities);
        const message = formatPlaybackErrorLogMessage({
            code: errorCode,
            codeName,
            errorMessage,
            extension: meta.extension,
            fallbackBlockedReason,
            mediaKindLabel,
            mimeType: meta.mimeType,
            urlScheme,
        });
        return { fields, message };
    };

    const logPlaybackError = (source, errorCode, fallbackBlockedReason) => {
        loadFailedForGeneration = true;
        if (source !== null) {
            maybeLogPlaybackInfo(source);
        }
        const diagnostics = buildPlaybackErrorDiagnostics(
            source,
            errorCode,
            fallbackBlockedReason
        );
        emitMediaLog(
            log,
            "error",
            `media.${mediaKind}_playback_error`,
            diagnostics.fields,
            diagnostics.message
        );
    };

    const maybeLogPlaybackInfo = (source) => {
        if (
            disposed ||
            trimmed ||
            playbackInfoLoggedForGeneration ||
            (!metadataLoadedForGeneration && !loadFailedForGeneration)
        ) {
            return;
        }
        if (probeState.report === null && probeState.errorCode === null) {
            return;
        }
        playbackInfoLoggedForGeneration = true;
        const meta = describeSourceMetadata(source);
        const debugPayload = buildTimedMediaDebugLogPayload({
            capabilities: probeState.capabilities,
            declaredMime: meta.mimeType,
            durationSeconds: loadedMetricsSnapshot.durationSeconds,
            extension: meta.extension,
            mediaElement,
            mediaKind,
            naturalHeight: loadedMetricsSnapshot.naturalHeight,
            naturalWidth: loadedMetricsSnapshot.naturalWidth,
            report: probeState.report,
            sourceKind: meta.sourceKind,
            urlScheme: extractSafeUrlScheme(expectedSrc),
            usedDirectUrl,
        });
        emitMediaLog(
            log,
            "debug",
            `media.${mediaKind}_playback_info`,
            debugPayload.fields,
            debugPayload.message
        );
    };

    const startHeaderProbe = (source, loadGeneration) => {
        const meta = describeSourceMetadata(source);
        audioWatchdog.reset({
            extension: meta.extension,
            sourceKind: meta.sourceKind,
            urlScheme: extractSafeUrlScheme(expectedSrc),
        });
        void probeMediaSource({
            files: options.files ?? null,
            source,
            transport: options.transport ?? null,
        }).then(async ({ error, report }) => {
            if (disposed || trimmed || loadGeneration !== generation) {
                return;
            }
            if (error !== null) {
                const errorCode =
                    typeof (/** @type {{ code?: unknown }} */ (error)?.code) === "string"
                        ? String(/** @type {{ code: string }} */ (error).code)
                        : "probe_failed";
                probeState.errorCode = errorCode;
                emitMediaLog(
                    log,
                    "warn",
                    `media.${mediaKind}_probe_failed`,
                    {
                        code: errorCode,
                        extension: meta.extension,
                        sourceKind: meta.sourceKind,
                    },
                    `${mediaKindLabel} header probe failed (${errorCode}).`
                );
                emitProbeState();
                maybeLogPlaybackInfo(source);
                return;
            }
            if (report === null) {
                return;
            }
            const capabilities = await evaluateMediaCapabilities(
                mediaElement,
                report,
                meta.mimeType,
                globalObject
            );
            if (disposed || trimmed || loadGeneration !== generation) {
                return;
            }
            probeState.report = report;
            probeState.capabilities = capabilities;
            if (report.issues.length > 0 || report.extensionMismatch) {
                emitMediaLog(
                    log,
                    "warn",
                    `media.${mediaKind}_container_issue`,
                    {
                        container: report.container,
                        extension: report.extension || meta.extension,
                        extensionMismatch: report.extensionMismatch,
                        issues: report.issues.join(","),
                        sourceKind: meta.sourceKind,
                    },
                    `${mediaKindLabel} container header reported issues (${report.issues.join(", ") || "extension mismatch"}).`
                );
            }
            audioWatchdog.setProbeResult(report, capabilities, extractSafeUrlScheme(expectedSrc));
            emitProbeState();
            maybeLogPlaybackInfo(source);
        });
    };

    const evaluateBoundedBlobFallback = (source, errorCode) => {
        if (source === null) {
            return { allowed: false, blockedReason: "none" };
        }
        if (fallbackAttempted) {
            return { allowed: false, blockedReason: "already_attempted" };
        }
        if (errorCode === 3) {
            return { allowed: false, blockedReason: "decode_error" };
        }
        const { extension, mimeType, sourceKind } = describeSourceMetadata(source);
        const canPlayType = readMediaCanPlayType(mediaElement, mimeType);
        if (errorCode === 4 && usedDirectUrl && canPlayType === "unsupported") {
            return { allowed: false, blockedReason: "unsupported_mime" };
        }
        const knownSize = readKnownSourceSize(source);
        if (knownSize > MAX_MEDIA_BLOB_FALLBACK_BYTES) {
            const urlScheme = extractSafeUrlScheme(expectedSrc);
            void log?.warn?.(
                `media.${mediaKind}_fallback_limit`,
                {
                    canPlayType,
                    code: errorCode,
                    codeName: describeMediaErrorCode(errorCode),
                    extension,
                    limitBytes: MAX_MEDIA_BLOB_FALLBACK_BYTES,
                    mimeType,
                    reason: "direct_stream_fallback_limit",
                    sizeBytes: knownSize,
                    sourceKind,
                    urlScheme,
                },
                `Skipped Base64 Blob fallback after direct ${mediaKind} stream failure because file exceeds 32 MiB limit.`
            );
            return { allowed: false, blockedReason: "size_limit" };
        }
        return { allowed: true, blockedReason: "none" };
    };

    const acquireFromMediaPool = async (source, loadGeneration, forceBlobFallback) => {
        if (mediaPool === null) {
            return;
        }
        const fallbackMimeType = resolveBinaryMimeType(null, source);
        const handle = forceBlobFallback
            ? await mediaPool.acquireBlobFallback(source, { mimeType: fallbackMimeType })
            : await mediaPool.acquire(source, {
                  cacheBustToken: lastCacheBustToken,
                  mimeType: fallbackMimeType,
              });
        if (disposed || trimmed || loadGeneration !== generation) {
            handle?.release();
            return;
        }
        if (handle === null || typeof handle.url !== "string" || handle.url.length === 0) {
            logPlaybackError(source, 0, "pool_empty_handle");
            options.onError?.(formatLoadErrorMessage(source, 0));
            return;
        }
        if (handle.isBlob) {
            fallbackAttempted = true;
            usedDirectUrl = false;
        }
        releaseActiveMediaHandle();
        revokeActiveBlobUrl();
        activeMediaHandle = handle;
        setMediaSrc(handle.url);
    };

    const loadFromBase64Fallback = async (source, loadGeneration) => {
        const binaryFile = await readBinaryFilePayload(options.transport, source);
        if (disposed || trimmed || loadGeneration !== generation) {
            return;
        }
        const rawBase64 =
            typeof binaryFile?.bytesBase64 === "string" ? binaryFile.bytesBase64 : null;
        if (rawBase64 === null || rawBase64.length === 0) {
            logPlaybackError(source, 0, "fallback_empty_payload");
            options.onError?.(formatLoadErrorMessage(source, 0));
            return;
        }
        const bytes = decodeBase64ToBytes(rawBase64, globalObject);
        const BlobCtor = /** @type {typeof Blob | undefined} */ (
            globalObject?.Blob ?? globalThis.Blob
        );
        const createObjectURL = urlBridge?.createObjectURL;
        if (
            bytes === null ||
            typeof BlobCtor !== "function" ||
            typeof createObjectURL !== "function"
        ) {
            logPlaybackError(source, 0, "fallback_decode_failed");
            options.onError?.(formatLoadErrorMessage(source, 0));
            return;
        }
        const mimeType = resolveBinaryMimeType(binaryFile, source);
        const blob = new BlobCtor([/** @type {BlobPart} */ (bytes)], { type: mimeType });
        const nextBlobUrl = createObjectURL.call(urlBridge, blob);
        if (disposed || trimmed || loadGeneration !== generation) {
            revokeObjectUrlSafely(urlBridge, nextBlobUrl);
            return;
        }
        usedDirectUrl = false;
        revokeActiveBlobUrl();
        activeBlobUrl = nextBlobUrl;
        setMediaSrc(nextBlobUrl);
    };

    const handleLoadedMetadata = () => {
        if (disposed || trimmed || !matchesExpectedSrc()) {
            return;
        }
        const rawDuration = Number(mediaElement.duration ?? 0);
        const durationSeconds =
            Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : 0;
        if (pendingSeekSeconds > 0) {
            const targetTime =
                durationSeconds > 0
                    ? Math.min(pendingSeekSeconds, Math.max(0, durationSeconds - 0.1))
                    : pendingSeekSeconds;
            pendingSeekSeconds = 0;
            try {
                mediaElement.currentTime = targetTime;
            } catch {
                // Ignore seek failures on non-seekable synthetic test elements.
            }
        }
        const videoElement = /** @type {HTMLVideoElement} */ (mediaElement);
        loadedMetricsSnapshot = {
            durationSeconds,
            naturalHeight: mediaKind === "video" ? Number(videoElement.videoHeight ?? 0) : 0,
            naturalWidth: mediaKind === "video" ? Number(videoElement.videoWidth ?? 0) : 0,
        };
        metadataLoadedForGeneration = true;
        if (currentSource !== null) {
            maybeLogPlaybackInfo(currentSource);
        }
        options.onLoaded?.(loadedMetricsSnapshot);
    };

    const handleError = () => {
        if (disposed || trimmed || !matchesExpectedSrc()) {
            return;
        }
        const source = currentSource;
        const loadGeneration = generation;
        const errorCode = Number(mediaElement.error?.code ?? 0);
        if (errorCode === 1) {
            return;
        }
        const fallbackDecision = usedDirectUrl
            ? evaluateBoundedBlobFallback(source, errorCode)
            : {
                  allowed: false,
                  blockedReason: fallbackAttempted ? "already_attempted" : "direct_url_unavailable",
              };
        if (fallbackDecision.allowed) {
            fallbackAttempted = true;
            const fallbackPromise =
                mediaPool !== null
                    ? acquireFromMediaPool(source, loadGeneration, true)
                    : loadFromBase64Fallback(source, loadGeneration);
            void fallbackPromise.catch(() => {
                if (!disposed && !trimmed && loadGeneration === generation) {
                    logPlaybackError(source, errorCode, "fallback_load_failed");
                    options.onError?.(formatLoadErrorMessage(source, errorCode));
                }
            });
            return;
        }
        logPlaybackError(source, errorCode, fallbackDecision.blockedReason);
        options.onError?.(formatLoadErrorMessage(source, errorCode));
    };

    const completeLoadWithDirectUrl = (directUrl, normalizedSource, loadGeneration) => {
        if (disposed || trimmed || loadGeneration !== generation) {
            return;
        }
        if (directUrl !== null) {
            usedDirectUrl = true;
            setMediaSrc(directUrl);
            return;
        }

        const knownSize = readKnownSourceSize(normalizedSource);
        if (knownSize > MAX_MEDIA_BLOB_FALLBACK_BYTES) {
            clearMediaSrc();
            const meta = describeSourceMetadata(normalizedSource);
            void log?.warn?.(
                `media.${mediaKind}_fallback_limit`,
                {
                    canPlayType: readMediaCanPlayType(mediaElement, meta.mimeType),
                    extension: meta.extension,
                    limitBytes: MAX_MEDIA_BLOB_FALLBACK_BYTES,
                    mimeType: meta.mimeType,
                    reason: "no_direct_url_limit",
                    sizeBytes: knownSize,
                    sourceKind: meta.sourceKind,
                    urlScheme: "none",
                },
                `${mediaKindLabel} exceeds 32 MiB Blob fallback limit and no direct streaming URL is available.`
            );
            options.onError?.(
                `This ${mediaKind} file exceeds the 32 MiB fallback limit when direct streaming is unavailable.`
            );
            return;
        }

        if (mediaPool !== null) {
            void acquireFromMediaPool(normalizedSource, loadGeneration, false).catch(() => {
                if (!disposed && !trimmed && loadGeneration === generation) {
                    logPlaybackError(normalizedSource, 0, "fallback_load_failed");
                    options.onError?.(formatLoadErrorMessage(normalizedSource, 0));
                }
            });
            return;
        }

        fallbackAttempted = true;
        void loadFromBase64Fallback(normalizedSource, loadGeneration).catch(() => {
            if (!disposed && !trimmed && loadGeneration === generation) {
                logPlaybackError(normalizedSource, 0, "fallback_load_failed");
                options.onError?.(formatLoadErrorMessage(normalizedSource, 0));
            }
        });
    };

    mediaElement.addEventListener("loadedmetadata", handleLoadedMetadata);
    mediaElement.addEventListener("error", handleError);

    const load = (sourceInput, loadOptions = {}) => {
        if (disposed) {
            return;
        }
        const normalizedSource = normalizeManagedStreamSource(sourceInput);
        if (
            normalizedSource !== null &&
            !(typeof normalizedSource.sizeBytes === "number" && normalizedSource.sizeBytes > 0) &&
            typeof loadOptions?.sizeBytes === "number" &&
            Number.isFinite(loadOptions.sizeBytes) &&
            loadOptions.sizeBytes > 0
        ) {
            normalizedSource.sizeBytes = loadOptions.sizeBytes;
        }
        const isRestoringSameSource = Boolean(loadOptions?.restoreTime);
        const explicitInitialSeek =
            typeof loadOptions?.initialSeekSeconds === "number" &&
            Number.isFinite(loadOptions.initialSeekSeconds) &&
            loadOptions.initialSeekSeconds > 0
                ? loadOptions.initialSeekSeconds
                : 0;
        currentSource = normalizedSource;
        lastCacheBustToken = loadOptions?.cacheBustToken ?? null;
        trimmed = false;
        fallbackAttempted = false;
        usedDirectUrl = false;
        loadFailedForGeneration = false;
        metadataLoadedForGeneration = false;
        playbackInfoLoggedForGeneration = false;
        loadedMetricsSnapshot = { durationSeconds: 0, naturalHeight: 0, naturalWidth: 0 };
        probeState = {
            capabilities: null,
            diagnostics: [],
            errorCode: null,
            report: null,
        };
        if (isRestoringSameSource) {
            pendingSeekSeconds = savedTimeSeconds;
        } else {
            pendingSeekSeconds = explicitInitialSeek;
            savedTimeSeconds = explicitInitialSeek;
        }
        const loadGeneration = ++generation;
        releaseActiveMediaHandle();
        revokeActiveBlobUrl();

        if (normalizedSource === null) {
            audioWatchdog.reset(null);
            emitProbeState();
            clearMediaSrc();
            return;
        }

        startHeaderProbe(normalizedSource, loadGeneration);

        const directResolution = resolveDirectMediaUrlOrPromise(
            options.transport,
            normalizedSource,
            lastCacheBustToken
        );
        if (isPromiseLike(directResolution)) {
            void directResolution.then(
                (resolvedUrl) => {
                    completeLoadWithDirectUrl(resolvedUrl, normalizedSource, loadGeneration);
                },
                () => {
                    const meta = describeSourceMetadata(normalizedSource);
                    emitMediaLog(
                        log,
                        "debug",
                        `media.${mediaKind}_direct_url_fallback`,
                        {
                            extension: meta.extension,
                            sourceKind: meta.sourceKind,
                        },
                        `Direct ${mediaKind} stream URL resolution rejected; falling back to default URL.`
                    );
                    const fallbackUrl = resolveFallbackDirectMediaUrl(
                        options.transport,
                        normalizedSource,
                        lastCacheBustToken
                    );
                    completeLoadWithDirectUrl(fallbackUrl, normalizedSource, loadGeneration);
                }
            );
            return;
        }
        completeLoadWithDirectUrl(directResolution, normalizedSource, loadGeneration);
    };

    const unload = () => {
        if (disposed || trimmed) {
            return;
        }
        const currentTime = Number(mediaElement.currentTime ?? 0);
        if (Number.isFinite(currentTime) && currentTime >= 0) {
            savedTimeSeconds = currentTime;
        }
        trimmed = true;
        generation += 1;
        releaseActiveMediaHandle();
        ownedMediaPool?.trimMemory();
        revokeActiveBlobUrl();
        clearMediaSrc();
    };

    const restoreIfTrimmed = () => {
        if (disposed || !trimmed || currentSource === null) {
            return;
        }
        if (canRestore !== null && !canRestore()) {
            return;
        }
        load(currentSource, {
            cacheBustToken: lastCacheBustToken,
            restoreTime: true,
        });
    };

    const restoreOnVisibilityChange = () => {
        if (mediaElement.isConnected === false || mediaElement.hidden === true) {
            return;
        }
        restoreIfTrimmed();
    };

    const dispose = () => {
        if (disposed) {
            return;
        }
        disposed = true;
        generation += 1;
        currentSource = null;
        pendingSeekSeconds = 0;
        savedTimeSeconds = 0;
        releaseActiveMediaHandle();
        ownedMediaPool?.dispose();
        revokeActiveBlobUrl();
        clearMediaSrc();
        audioWatchdog.dispose();
        mediaElement.removeEventListener("loadedmetadata", handleLoadedMetadata);
        mediaElement.removeEventListener("error", handleError);
        ACTIVE_MANAGED_STREAM_LOADERS.delete(entry);
        releaseVisibilityListener(ownerDocument);
    };

    /** @type {ManagedMediaStreamEntry} */
    const entry = {
        dispose,
        mediaKind,
        ownerDocument,
        restoreIfTrimmed,
        restoreOnVisibilityChange,
        scope,
        trimMemory: unload,
    };

    ACTIVE_MANAGED_STREAM_LOADERS.add(entry);
    retainVisibilityListener(ownerDocument);

    return {
        dispose,
        getProbeState: () => ({
            capabilities: probeState.capabilities,
            diagnostics: [...probeState.diagnostics],
            errorCode: probeState.errorCode,
            report: probeState.report,
        }),
        load,
        restoreIfTrimmed,
        trimMemory: unload,
        unload,
    };
}

/**
 * Releases live managed stream loaders matching `mediaKind` and `scope` (all when `null`).
 * @param {StreamMediaKind | null} [mediaKind] Optional media kind filter.
 * @param {MediaStreamLoaderScope | null} [scope] Optional scope filter (`"lazy"` or `"workspace"`).
 */
export function disposeAllMediaStreamLoaders(mediaKind = null, scope = null) {
    for (const entry of [...ACTIVE_MANAGED_STREAM_LOADERS]) {
        if (
            (mediaKind === null || entry.mediaKind === mediaKind) &&
            (scope === null || entry.scope === scope)
        ) {
            entry.dispose();
        }
    }
}

/**
 * Pauses, unloads decoder buffers, and revokes active Blob URLs across matching stream views.
 * @param {StreamMediaKind | null} [mediaKind] Optional media kind filter.
 * @param {MediaStreamLoaderScope | null} [scope] Optional scope filter (`"lazy"` or `"workspace"`).
 */
export function trimAllMediaStreamMemory(mediaKind = null, scope = null) {
    for (const entry of [...ACTIVE_MANAGED_STREAM_LOADERS]) {
        if (
            (mediaKind === null || entry.mediaKind === mediaKind) &&
            (scope === null || entry.scope === scope)
        ) {
            entry.trimMemory();
        }
    }
}

/**
 * Validates that a resolved media URL uses an allowlisted local/streaming scheme without
 * control characters, protocol-relative hosts, or embedded credentials.
 * @param {unknown} rawUrl Candidate media URL.
 * @returns {rawUrl is string}
 */
function isSafeStreamMediaUrl(rawUrl) {
    if (typeof rawUrl !== "string") {
        return false;
    }
    const candidate = rawUrl.trim();
    if (candidate.length === 0 || candidate.length > 4096) {
        return false;
    }
    for (let index = 0; index < candidate.length; index += 1) {
        const code = candidate.charCodeAt(index);
        if (code <= 0x1f || code === 0x7f) {
            return false;
        }
    }
    if (candidate.startsWith("/")) {
        return !candidate.startsWith("//");
    }
    try {
        const parsed = new URL(candidate);
        if (parsed.username.length > 0 || parsed.password.length > 0) {
            return false;
        }
        return (
            parsed.protocol === "stratomicon-plugin:" ||
            parsed.protocol === "blob:" ||
            parsed.protocol === "http:" ||
            parsed.protocol === "https:"
        );
    } catch {
        return false;
    }
}

/**
 * Calls `mediaElement.load()` safely without throwing in minimal DOM test mocks.
 * @param {HTMLMediaElement} mediaElement Target media element.
 */
function loadMediaSafely(mediaElement) {
    if (typeof mediaElement?.load === "function") {
        try {
            mediaElement.load();
        } catch {
            // Isolate media reset errors in minimal DOM harnesses.
        }
    }
}

/**
 * Normalizes a vault path string or host-granted system media descriptor.
 * @param {string | ManagedMediaStreamSource | null | undefined} rawSource Candidate loader source.
 * @returns {ManagedMediaStreamSource | null}
 */
function normalizeManagedStreamSource(rawSource) {
    if (typeof rawSource === "string") {
        const trimmedPath = rawSource.trim();
        return trimmedPath.length > 0
            ? { kind: "vault", relativePath: trimmedPath, sizeBytes: 0 }
            : null;
    }
    if (rawSource && typeof rawSource === "object" && rawSource.kind === "vault") {
        const trimmedPath =
            typeof rawSource.relativePath === "string" ? rawSource.relativePath.trim() : "";
        return trimmedPath.length > 0
            ? {
                  kind: "vault",
                  relativePath: trimmedPath,
                  sizeBytes:
                      typeof rawSource.sizeBytes === "number" &&
                      Number.isFinite(rawSource.sizeBytes)
                          ? rawSource.sizeBytes
                          : 0,
              }
            : null;
    }
    if (rawSource && typeof rawSource === "object" && rawSource.kind === "system") {
        const fileUrl =
            typeof rawSource.fileUrl === "string" && rawSource.fileUrl.length > 0
                ? rawSource.fileUrl
                : null;
        const readBase64 = typeof rawSource.readBase64 === "function" ? rawSource.readBase64 : null;
        const resolveMediaUrl =
            typeof rawSource.resolveMediaUrl === "function" ? rawSource.resolveMediaUrl : null;
        if (fileUrl === null && resolveMediaUrl === null && readBase64 === null) {
            return null;
        }
        return {
            displayPath: typeof rawSource.displayPath === "string" ? rawSource.displayPath : "",
            fileName: typeof rawSource.fileName === "string" ? rawSource.fileName : "",
            fileUrl,
            kind: "system",
            mimeType: typeof rawSource.mimeType === "string" ? rawSource.mimeType : "",
            probeMedia: typeof rawSource.probeMedia === "function" ? rawSource.probeMedia : null,
            readBase64,
            resolveMediaUrl,
            sizeBytes:
                typeof rawSource.sizeBytes === "number" && Number.isFinite(rawSource.sizeBytes)
                    ? rawSource.sizeBytes
                    : 0,
        };
    }
    return null;
}

/**
 * Pauses `mediaElement` safely without throwing in minimal DOM test mocks.
 * @param {HTMLMediaElement} mediaElement Target media element.
 */
function pauseMediaSafely(mediaElement) {
    if (typeof mediaElement?.pause === "function") {
        try {
            mediaElement.pause();
        } catch {
            // Ignore pause errors during teardown.
        }
    }
}

/**
 * Reads bounded binary bytes for either a vault media file or a host-granted system media file.
 * @param {any} transport Transport adapter.
 * @param {ManagedMediaStreamSource} source Normalized media source.
 * @returns {Promise<{ bytesBase64?: string, mimeType?: string } | null>}
 */
async function readBinaryFilePayload(transport, source) {
    if (source.kind === "system") {
        return typeof source.readBase64 === "function" ? source.readBase64() : null;
    }
    if (typeof transport?.readVaultFileBase64 === "function") {
        return /** @type {any} */ (await transport.readVaultFileBase64(source.relativePath));
    }
    if (typeof transport?.call === "function") {
        return /** @type {any} */ (
            await transport.call("read_vault_file_base64", { relativePath: source.relativePath })
        );
    }
    return null;
}

/**
 * Decrements the per-document `visibilitychange` reference count and removes the listener at zero.
 * @param {Document | null} documentObject Host document.
 */
function releaseVisibilityListener(documentObject) {
    if (!documentObject) {
        return;
    }
    const record = VISIBILITY_LISTENERS_BY_DOCUMENT.get(documentObject);
    if (!record) {
        return;
    }
    record.count -= 1;
    if (record.count <= 0) {
        VISIBILITY_LISTENERS_BY_DOCUMENT.delete(documentObject);
        record.cleanup();
    }
}

/**
 * Resolves the canonical MIME type for a base64 fallback payload.
 * @param {{ mimeType?: string } | null} binaryFile Binary payload.
 * @param {ManagedMediaStreamSource} source Normalized media source.
 * @returns {string}
 */
function resolveBinaryMimeType(binaryFile, source) {
    if (typeof binaryFile?.mimeType === "string" && binaryFile.mimeType.trim().length > 0) {
        return binaryFile.mimeType.trim();
    }
    if (source.kind === "system") {
        return source.mimeType || mimeTypeForMediaPath(source.fileName || source.displayPath || "");
    }
    return mimeTypeForMediaPath(source.relativePath);
}

/**
 * Appends an optional cache-bust query parameter onto a direct vault media URL.
 * @param {string | null} baseUrl Base URL.
 * @param {string | number | null} cacheBustToken Optional cache-bust token.
 * @returns {string | null}
 */
function appendCacheBustParam(baseUrl, cacheBustToken) {
    if (typeof baseUrl !== "string" || baseUrl.length === 0) {
        return null;
    }
    if (cacheBustToken === null || cacheBustToken === undefined) {
        return baseUrl;
    }
    const separator = baseUrl.includes("?") ? "&" : "?";
    return `${baseUrl}${separator}v=${encodeURIComponent(String(cacheBustToken))}`;
}

/**
 * Maps an `HTMLMediaElement.error.code` integer to its canonical DOM constant name.
 * @param {number} errorCode Media error code.
 * @returns {string}
 */
function describeMediaErrorCode(errorCode) {
    return MEDIA_ERROR_CODE_NAMES[/** @type {1 | 2 | 3 | 4} */ (errorCode)] ?? "UNKNOWN";
}

/**
 * Extracts a privacy-safe URL scheme label without host, port, path, query, or grant token.
 * @param {string | null} rawUrl Active media `src` URL.
 * @returns {string}
 */
function extractSafeUrlScheme(rawUrl) {
    if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
        return "none";
    }
    const trimmed = rawUrl.trim();
    if (trimmed.startsWith("/")) {
        return "relative";
    }
    try {
        return new URL(trimmed).protocol || "unknown";
    } catch {
        return "unknown";
    }
}

/**
 * Formats a concise factual Sentence-case log message summarizing a media playback failure.
 * @param {{
 *   code: number,
 *   codeName: string,
 *   errorMessage: string,
 *   extension: string,
 *   fallbackBlockedReason: string,
 *   mediaKindLabel: string,
 *   mimeType: string,
 *   urlScheme: string,
 * }} details Sanitized error summary fields.
 * @returns {string}
 */
function formatPlaybackErrorLogMessage(details) {
    const base = `${details.mediaKindLabel} playback failed (${details.codeName}, code ${details.code}) on ${details.urlScheme} (${details.extension}, ${details.mimeType})`;
    const suffixParts = [];
    if (details.fallbackBlockedReason !== "none") {
        suffixParts.push(`fallback blocked (${details.fallbackBlockedReason})`);
    }
    if (details.errorMessage.length > 0) {
        suffixParts.push(`engine detail: ${details.errorMessage}`);
    }
    return suffixParts.length > 0 ? `${base}; ${suffixParts.join("; ")}.` : `${base}.`;
}

/**
 * Returns true when `value` is a Promise or thenable.
 * @param {unknown} value Candidate value.
 * @returns {value is PromiseLike<string | null>}
 */
function isPromiseLike(value) {
    return (
        value !== null &&
        (typeof value === "object" || typeof value === "function") &&
        typeof (/** @type {{ then?: unknown }} */ (value).then) === "function"
    );
}

/**
 * Returns the known positive byte size of `source` or `0` when unknown.
 * @param {ManagedMediaStreamSource | null} source Normalized media source.
 * @returns {number}
 */
function readKnownSourceSize(source) {
    return typeof source?.sizeBytes === "number" && Number.isFinite(source.sizeBytes)
        ? source.sizeBytes
        : 0;
}

/**
 * Evaluates `mediaElement.canPlayType(mimeType)` safely as a non-empty diagnostic token.
 * @param {HTMLMediaElement} mediaElement Target media element.
 * @param {string} mimeType Candidate media MIME type.
 * @returns {string}
 */
function readMediaCanPlayType(mediaElement, mimeType) {
    if (typeof mediaElement?.canPlayType !== "function") {
        return "unavailable";
    }
    try {
        const result = String(mediaElement.canPlayType(mimeType) ?? "").trim();
        return result.length > 0 ? result : "unsupported";
    } catch {
        return "unavailable";
    }
}

/**
 * Normalizes a DOM media state enum (`networkState` / `readyState`) to a finite integer.
 * @param {unknown} rawValue Raw numeric state.
 * @returns {number}
 */
function readMediaNumericState(rawValue) {
    const parsed = Number(rawValue);
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : -1;
}

/**
 * Extracts and redacts `mediaElement.error?.message` so logs never leak URLs, tokens, or OS paths.
 * @param {HTMLMediaElement} mediaElement Target media element.
 * @returns {string}
 */
function readSafeNativeErrorMessage(mediaElement) {
    const raw = typeof mediaElement?.error?.message === "string" ? mediaElement.error.message : "";
    if (raw.trim().length === 0) {
        return "";
    }
    const bounded =
        raw.length > MAX_RAW_NATIVE_ERROR_CHARS ? raw.slice(0, MAX_RAW_NATIVE_ERROR_CHARS) : raw;
    const sanitized = bounded
        .replace(NATIVE_ERROR_CONTROL_PATTERN, " ")
        .replace(NATIVE_ERROR_URL_PATTERN, "[redacted-url]")
        .replace(NATIVE_ERROR_PATH_PATTERN, "[redacted-path]")
        .replace(/\s+/g, " ")
        .trim();
    return sanitized.length > MAX_NATIVE_ERROR_MESSAGE_CHARS
        ? sanitized.slice(0, MAX_NATIVE_ERROR_MESSAGE_CHARS)
        : sanitized;
}

/**
 * Resolves the synchronous fallback direct URL (`stratomicon-plugin://` or `/api/files/raw/`).
 * @param {any} transport Transport adapter.
 * @param {ManagedMediaStreamSource} source Normalized media source.
 * @param {string | number | null} cacheBustToken Optional cache-bust token.
 * @returns {string | null}
 */
function resolveFallbackDirectMediaUrl(transport, source, cacheBustToken) {
    if (source.kind === "system") {
        return typeof source.fileUrl === "string" && source.fileUrl.length > 0
            ? source.fileUrl
            : null;
    }
    if (typeof transport?.resolveVaultFileUrl !== "function") {
        return null;
    }
    return appendCacheBustParam(transport.resolveVaultFileUrl(source.relativePath), cacheBustToken);
}

/**
 * Resolves a direct streaming media URL synchronously when cached/non-Linux, or lazily as a
 * Promise when Linux WebKitGTK initializes its loopback media streaming origin on first playback.
 * @param {any} transport Transport adapter.
 * @param {ManagedMediaStreamSource} source Normalized media source.
 * @param {string | number | null} cacheBustToken Optional cache-bust token.
 * @returns {string | null | Promise<string | null>}
 */
function resolveDirectMediaUrlOrPromise(transport, source, cacheBustToken) {
    if (source.kind === "system") {
        if (typeof source.resolveMediaUrl === "function") {
            const candidate = source.resolveMediaUrl();
            if (isPromiseLike(candidate)) {
                return Promise.resolve(candidate).then((resolved) =>
                    typeof resolved === "string" && resolved.length > 0
                        ? resolved
                        : resolveFallbackDirectMediaUrl(transport, source, cacheBustToken)
                );
            }
            if (typeof candidate === "string" && candidate.length > 0) {
                return candidate;
            }
        }
        return resolveFallbackDirectMediaUrl(transport, source, cacheBustToken);
    }
    if (typeof transport?.resolveVaultMediaUrl === "function") {
        const candidate = transport.resolveVaultMediaUrl(source.relativePath);
        if (isPromiseLike(candidate)) {
            return Promise.resolve(candidate).then((resolved) =>
                typeof resolved === "string" && resolved.length > 0
                    ? appendCacheBustParam(resolved, cacheBustToken)
                    : resolveFallbackDirectMediaUrl(transport, source, cacheBustToken)
            );
        }
        if (typeof candidate === "string" && candidate.length > 0) {
            return appendCacheBustParam(candidate, cacheBustToken);
        }
    }
    return resolveFallbackDirectMediaUrl(transport, source, cacheBustToken);
}

/**
 * Reference-counts one `visibilitychange` listener per `Document` to restore trimmed streams cleanly.
 * @param {Document | null} documentObject Host document.
 */
function retainVisibilityListener(documentObject) {
    if (!documentObject || typeof documentObject.addEventListener !== "function") {
        return;
    }
    const existing = VISIBILITY_LISTENERS_BY_DOCUMENT.get(documentObject);
    if (existing) {
        existing.count += 1;
        return;
    }
    const handleVisibilityChange = () => {
        if (documentObject.visibilityState === "visible") {
            for (const entry of [...ACTIVE_MANAGED_STREAM_LOADERS]) {
                if (entry.ownerDocument === documentObject) {
                    entry.restoreOnVisibilityChange();
                }
            }
        }
    };
    documentObject.addEventListener("visibilitychange", handleVisibilityChange);
    VISIBILITY_LISTENERS_BY_DOCUMENT.set(documentObject, {
        cleanup: () => documentObject.removeEventListener("visibilitychange", handleVisibilityChange),
        count: 1,
    });
}

/**
 * Revokes an ObjectURL safely without throwing in minimal DOM environments.
 * @param {{ revokeObjectURL?: (url: string) => void } | null | undefined} urlBridge URL bridge.
 * @param {string} blobUrl ObjectURL to revoke.
 */
function revokeObjectUrlSafely(urlBridge, blobUrl) {
    if (typeof urlBridge?.revokeObjectURL === "function") {
        try {
            urlBridge.revokeObjectURL(blobUrl);
        } catch {
            // Ignore already-revoked object URLs during teardown.
        }
    }
}
