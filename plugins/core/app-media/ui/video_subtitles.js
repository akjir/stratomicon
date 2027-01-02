// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Leak-safe `<track>` lifecycle manager for `app-media` video viewports, supporting synchronous
 * companion `.vtt` URLs and bounded async single companion `.srt` conversions (both vault files
 * and out-of-vault desktop grants) via same-origin `blob:` URLs.
 */

import { decodeBase64ToBytes, extractLowercaseExtension } from "./media_model.js";
import { emitMediaLog } from "./media_playback_diagnostics.js";
import {
    MAX_COMPANION_SUBTITLE_TRACKS,
    canUseAnonymousCrossOriginForVideoUrl,
    isSafeLocalMediaUrl,
    isWithinBase64ByteCap,
} from "./media_security.js";
import {
    MAX_SUBTITLE_FILE_BYTES,
    convertSrtToWebVtt,
    decodeSubtitleBytes,
} from "./srt_converter.js";

const BASE64_WHITESPACE_PATTERN = /\s+/g;

/**
 * Creates a managed `<track>` controller handling synchronous companion `.vtt` URLs and bounded
 * async single companion `.srt` conversions with generation guards, signature-based no-flicker
 * updates, and deterministic `blob:` URL revocation.
 * @param {{
 *   documentObject: Document,
 *   globalObject: StratomiconGlobalObject,
 *   log?: Readonly<PluginLogApi> | null,
 *   onStateChanged: () => void,
 *   transport?: Readonly<ScopedPluginTransport> | StratomiconTransport | null,
 *   videoElement: HTMLVideoElement,
 * }} options Controller dependencies.
 */
export function createVideoSubtitleTrackController(options) {
    const {
        documentObject,
        globalObject,
        log = null,
        onStateChanged,
        transport = null,
        videoElement,
    } = options;

    const urlBridge =
        /** @type {{ createObjectURL?: (blob: Blob) => string, revokeObjectURL?: (url: string) => void } | null | undefined} */ (
            globalObject?.URL ?? globalThis.URL
        );

    let activeSubtitleIndex = -1;
    let captionsEnabled = false;
    let currentSignature = "";
    let disposed = false;
    let loadGeneration = 0;
    let trimmed = false;
    /** @type {AbortController | null} */
    let activeAbortController = null;
    /** @type {Array<{ blobUrl: string | null, element: HTMLTrackElement, onError: () => void, orderIndex: number, track: import("./media_model.js").CompanionSubtitleTrack }>} */
    let mountedEntries = [];
    /** @type {Array<import("./media_model.js").CompanionSubtitleTrack>} */
    let pendingVaultTracks = [];
    /** @type {{ readCompanionSubtitle: () => Promise<SystemFileBinary | null>, sourceKey: string } | null} */
    let pendingSystemSource = null;

    const abortInFlight = () => {
        if (activeAbortController !== null) {
            activeAbortController.abort();
            activeAbortController = null;
        }
    };

    const unmountDomTracks = () => {
        for (const mounted of mountedEntries) {
            mounted.element.removeEventListener?.("error", mounted.onError);
            mounted.element.remove();
            if (mounted.blobUrl !== null) {
                revokeObjectUrlSafely(urlBridge, mounted.blobUrl);
            }
        }
        mountedEntries = [];
    };

    const syncTrackModes = () => {
        const textTracks = /** @type {any} */ (videoElement).textTracks;
        if (textTracks && typeof textTracks.length === "number") {
            for (let index = 0; index < textTracks.length; index += 1) {
                const track = textTracks[index];
                if (track) {
                    track.mode =
                        captionsEnabled && index === activeSubtitleIndex ? "showing" : "disabled";
                }
            }
        }
        for (let index = 0; index < mountedEntries.length; index += 1) {
            const element = mountedEntries[index].element;
            const isActive = captionsEnabled && index === activeSubtitleIndex;
            element.setAttribute("data-active", isActive ? "true" : "false");
            if (element.track) {
                element.track.mode = isActive ? "showing" : "disabled";
            }
        }
        onStateChanged();
    };

    const appendMountedEntry = (entry, preferredRelativePath = null) => {
        const insertPosition = mountedEntries.findIndex(
            (existing) => existing.orderIndex > entry.orderIndex
        );
        if (insertPosition >= 0) {
            const anchorElement = mountedEntries[insertPosition].element;
            if (typeof videoElement.insertBefore === "function") {
                videoElement.insertBefore(entry.element, anchorElement);
            } else {
                videoElement.appendChild(entry.element);
            }
            mountedEntries.splice(insertPosition, 0, entry);
        } else {
            videoElement.appendChild(entry.element);
            mountedEntries.push(entry);
        }

        syncVideoCrossOriginIfSafe(videoElement);
        if (preferredRelativePath !== null) {
            const matchedIndex = mountedEntries.findIndex(
                (item) => item.track.relativePath === preferredRelativePath
            );
            if (matchedIndex >= 0) {
                activeSubtitleIndex = matchedIndex;
            }
        }
        if (activeSubtitleIndex < 0 || activeSubtitleIndex >= mountedEntries.length) {
            activeSubtitleIndex = 0;
        }
        syncTrackModes();
    };

    const mountConvertedSrtTrack = (
        bytes,
        trackInfo,
        orderIndex,
        sourceKind,
        generation,
        preferredRelativePath
    ) => {
        if (disposed || trimmed || generation !== loadGeneration) {
            return;
        }
        const blobResult = buildConvertedSrtBlobUrl({
            bytes,
            globalObject,
            log,
            orderIndex,
            sourceKind,
            srclang: trackInfo.srclang || "und",
            urlBridge,
        });
        if (blobResult === null) {
            return;
        }
        if (disposed || trimmed || generation !== loadGeneration) {
            revokeObjectUrlSafely(urlBridge, blobResult);
            return;
        }

        const { element, onError } = createTrackElement(
            documentObject,
            trackInfo,
            blobResult,
            ".srt",
            orderIndex,
            () => disposed,
            log
        );
        appendMountedEntry(
            {
                blobUrl: blobResult,
                element,
                onError,
                orderIndex,
                track: trackInfo,
            },
            preferredRelativePath
        );
    };

    const startVaultSrtLoad = (
        trackInfo,
        orderIndex,
        generation,
        signal,
        preferredRelativePath
    ) => {
        void readVaultSubtitleBytes(trackInfo, transport, signal, globalObject)
            .then((result) => {
                if (disposed || trimmed || generation !== loadGeneration || signal?.aborted) {
                    return;
                }
                if (result.errorCode === "aborted") {
                    return;
                }
                if (result.bytes === null) {
                    logSrtReadFailure(log, "vault", result.errorCode ?? "read_failed");
                    return;
                }
                mountConvertedSrtTrack(
                    result.bytes,
                    trackInfo,
                    orderIndex,
                    "vault",
                    generation,
                    preferredRelativePath
                );
            })
            .catch((error) => {
                if (disposed || trimmed || generation !== loadGeneration || signal?.aborted) {
                    return;
                }
                logSrtReadFailure(log, "vault", extractSafeSubtitleErrorCode(error));
            });
    };

    const loadSystemSubtitle = (readCompanionSubtitle, loadOptions = {}) => {
        if (disposed) {
            return;
        }
        const sourceKey = typeof loadOptions?.sourceKey === "string" ? loadOptions.sourceKey : "";
        const cacheBustToken = loadOptions?.cacheBustToken ?? null;
        const forceReload = Boolean(loadOptions?.forceReload);
        const signature = `system:${sourceKey}:${cacheBustToken ?? ""}`;
        if (!forceReload && !trimmed && signature === currentSignature && pendingSystemSource !== null) {
            return;
        }

        const preservedCaptionsEnabled =
            typeof loadOptions?.initialCaptionsEnabled === "boolean"
                ? loadOptions.initialCaptionsEnabled
                : captionsEnabled;
        loadGeneration += 1;
        const currentGeneration = loadGeneration;
        trimmed = false;
        abortInFlight();
        unmountDomTracks();
        pendingVaultTracks = [];
        pendingSystemSource =
            typeof readCompanionSubtitle === "function"
                ? { readCompanionSubtitle, sourceKey }
                : null;
        currentSignature = signature;

        if (pendingSystemSource === null) {
            activeSubtitleIndex = -1;
            captionsEnabled = false;
            onStateChanged();
            return;
        }

        captionsEnabled = preservedCaptionsEnabled;
        activeSubtitleIndex = -1;
        onStateChanged();

        void Promise.resolve(pendingSystemSource.readCompanionSubtitle())
            .then((binaryPayload) => {
                if (disposed || trimmed || currentGeneration !== loadGeneration) {
                    return;
                }
                if (binaryPayload === null || binaryPayload === undefined) {
                    captionsEnabled = false;
                    activeSubtitleIndex = -1;
                    onStateChanged();
                    return;
                }
                const decodedPayload = decodeBase64SubtitlePayload(binaryPayload, globalObject);
                if (decodedPayload.bytes === null) {
                    logSrtReadFailure(log, "system", decodedPayload.errorCode ?? "decode_failed");
                    return;
                }
                /** @type {import("./media_model.js").CompanionSubtitleTrack} */
                const systemTrack = {
                    format: "srt",
                    isDefault: true,
                    label: "Default",
                    relativePath: binaryPayload.fileName || "subtitles.srt",
                    sizeBytes: decodedPayload.bytes.byteLength,
                    srclang: "",
                };
                mountConvertedSrtTrack(
                    decodedPayload.bytes,
                    systemTrack,
                    0,
                    "system",
                    currentGeneration,
                    systemTrack.relativePath
                );
            })
            .catch((error) => {
                if (disposed || trimmed || currentGeneration !== loadGeneration) {
                    return;
                }
                logSrtReadFailure(log, "system", extractSafeSubtitleErrorCode(error));
            });
    };

    const setVaultTracks = (tracks, setOptions = {}) => {
        if (disposed) {
            return;
        }
        const rawTracks = Array.isArray(tracks)
            ? tracks.slice(0, MAX_COMPANION_SUBTITLE_TRACKS)
            : [];
        const cacheBustToken = setOptions?.cacheBustToken ?? null;
        const forceReload = Boolean(setOptions?.forceReload);
        const signature = buildTracksSignature(rawTracks, cacheBustToken);
        if (!forceReload && !trimmed && signature === currentSignature) {
            return;
        }

        const preferredRelativePath =
            typeof setOptions?.preferredRelativePath === "string"
                ? setOptions.preferredRelativePath
                : activeSubtitleIndex >= 0 && activeSubtitleIndex < mountedEntries.length
                  ? mountedEntries[activeSubtitleIndex].track.relativePath
                  : null;
        const preservedCaptionsEnabled =
            typeof setOptions?.initialCaptionsEnabled === "boolean"
                ? setOptions.initialCaptionsEnabled
                : captionsEnabled;

        loadGeneration += 1;
        const currentGeneration = loadGeneration;
        trimmed = false;
        abortInFlight();
        unmountDomTracks();
        pendingSystemSource = null;
        pendingVaultTracks = [...rawTracks];
        currentSignature = signature;

        if (rawTracks.length === 0) {
            activeSubtitleIndex = -1;
            captionsEnabled = false;
            onStateChanged();
            return;
        }

        captionsEnabled = preservedCaptionsEnabled;
        activeSubtitleIndex = -1;

        let mountedAnySrt = false;
        const abortController =
            typeof AbortController === "function" ? new AbortController() : null;
        activeAbortController = abortController;

        for (let index = 0; index < rawTracks.length; index += 1) {
            const trackInfo = rawTracks[index];
            if (resolveSubtitleFormat(trackInfo) === "srt") {
                if (mountedAnySrt) {
                    continue;
                }
                mountedAnySrt = true;
                startVaultSrtLoad(
                    trackInfo,
                    index,
                    currentGeneration,
                    abortController?.signal ?? null,
                    preferredRelativePath
                );
                continue;
            }

            const url =
                typeof transport?.resolveVaultFileUrl === "function"
                    ? transport.resolveVaultFileUrl(trackInfo.relativePath)
                    : null;
            if (typeof url !== "string" || url.length === 0) {
                continue;
            }
            if (!isSafeLocalMediaUrl(url)) {
                emitMediaLog(
                    log,
                    "warn",
                    "media.video_subtitle_url_blocked",
                    {
                        extension: ".vtt",
                        srclang: trackInfo.srclang || "und",
                        trackIndex: index,
                    },
                    "Blocked unsafe companion WebVTT subtitle track URL."
                );
                continue;
            }
            const { element, onError } = createTrackElement(
                documentObject,
                trackInfo,
                url,
                ".vtt",
                mountedEntries.length,
                () => disposed,
                log
            );
            videoElement.appendChild(element);
            mountedEntries.push({
                blobUrl: null,
                element,
                onError,
                orderIndex: index,
                track: trackInfo,
            });
        }

        if (mountedEntries.length === 0) {
            if (!mountedAnySrt) {
                activeSubtitleIndex = -1;
                captionsEnabled = false;
            }
            onStateChanged();
            return;
        }

        syncVideoCrossOriginIfSafe(videoElement);
        if (preferredRelativePath !== null) {
            const matchedIndex = mountedEntries.findIndex(
                (item) => item.track.relativePath === preferredRelativePath
            );
            activeSubtitleIndex = matchedIndex >= 0 ? matchedIndex : 0;
        } else if (activeSubtitleIndex < 0 || activeSubtitleIndex >= mountedEntries.length) {
            activeSubtitleIndex = 0;
        }
        syncTrackModes();
    };

    const clear = () => {
        loadGeneration += 1;
        trimmed = false;
        abortInFlight();
        unmountDomTracks();
        pendingVaultTracks = [];
        pendingSystemSource = null;
        currentSignature = "";
        activeSubtitleIndex = -1;
        captionsEnabled = false;
        onStateChanged();
    };

    return {
        clear,
        dispose() {
            if (disposed) {
                return;
            }
            disposed = true;
            loadGeneration += 1;
            abortInFlight();
            unmountDomTracks();
            pendingVaultTracks = [];
            pendingSystemSource = null;
            currentSignature = "";
            activeSubtitleIndex = -1;
            captionsEnabled = false;
        },
        getActiveIndex: () => activeSubtitleIndex,
        getActiveRelativePath: () =>
            activeSubtitleIndex >= 0 && activeSubtitleIndex < mountedEntries.length
                ? mountedEntries[activeSubtitleIndex].track.relativePath
                : null,
        getPendingTracks: () => [...pendingVaultTracks],
        getTracks: () => mountedEntries.map((entry) => entry.track),
        isCaptionsEnabled: () => captionsEnabled,
        loadSystemSubtitle,
        restoreIfTrimmed() {
            if (disposed || !trimmed) {
                return;
            }
            if (pendingSystemSource !== null) {
                loadSystemSubtitle(pendingSystemSource.readCompanionSubtitle, {
                    forceReload: true,
                    sourceKey: pendingSystemSource.sourceKey,
                });
                return;
            }
            if (pendingVaultTracks.length > 0) {
                setVaultTracks([...pendingVaultTracks], { forceReload: true });
                return;
            }
            trimmed = false;
        },
        setSelection(nextIndex, enabled) {
            if (mountedEntries.length === 0) {
                activeSubtitleIndex = -1;
                captionsEnabled = false;
                onStateChanged();
                return;
            }
            captionsEnabled = Boolean(enabled);
            if (captionsEnabled) {
                activeSubtitleIndex =
                    nextIndex >= 0 && nextIndex < mountedEntries.length ? nextIndex : 0;
            } else if (nextIndex >= 0 && nextIndex < mountedEntries.length) {
                activeSubtitleIndex = nextIndex;
            }
            syncTrackModes();
        },
        setVaultTracks,
        toggleCaptions() {
            if (mountedEntries.length === 0) {
                return;
            }
            captionsEnabled = !captionsEnabled;
            if (
                captionsEnabled &&
                (activeSubtitleIndex < 0 || activeSubtitleIndex >= mountedEntries.length)
            ) {
                activeSubtitleIndex = 0;
            }
            syncTrackModes();
        },
        trimMemory() {
            if (disposed) {
                return;
            }
            trimmed = true;
            loadGeneration += 1;
            abortInFlight();
            unmountDomTracks();
            onStateChanged();
        },
    };
}

/**
 * Decodes `.srt` bytes, converts to sanitized `WEBVTT`, and allocates a verified same-origin `blob:` URL.
 * @param {{
 *   bytes: Uint8Array,
 *   globalObject: StratomiconGlobalObject,
 *   log: Readonly<PluginLogApi> | null,
 *   orderIndex: number,
 *   sourceKind: "system" | "vault",
 *   srclang: string,
 *   urlBridge: { createObjectURL?: (blob: Blob) => string, revokeObjectURL?: (url: string) => void } | null | undefined,
 * }} params Conversion parameters.
 * @returns {string | null}
 */
function buildConvertedSrtBlobUrl(params) {
    const { bytes, globalObject, log, orderIndex, sourceKind, srclang, urlBridge } = params;
    const decoded = decodeSubtitleBytes(bytes);
    if (decoded.errorCode === "too_large") {
        logSrtReadFailure(log, sourceKind, "too_large");
        return null;
    }
    if (decoded.errorCode !== null || decoded.text === null) {
        emitMediaLog(
            log,
            "warn",
            "media.video_subtitle_parse_failed",
            {
                extension: ".srt",
                reason: decoded.errorCode ?? "decode_failed",
                sourceKind,
            },
            "Could not decode companion SRT subtitle payload."
        );
        return null;
    }

    const converted = convertSrtToWebVtt(decoded.text);
    if (converted.cueCount === 0 && decoded.text.trim().length > 0) {
        emitMediaLog(
            log,
            "warn",
            "media.video_subtitle_parse_failed",
            {
                extension: ".srt",
                reason: "no_valid_cues",
                sourceKind,
            },
            "Companion SRT subtitle contained no valid cue timestamps."
        );
        return null;
    }

    const BlobConstructor = /** @type {typeof Blob | undefined} */ (
        globalObject?.Blob ?? globalThis.Blob
    );
    const createObjectURL = urlBridge?.createObjectURL;
    if (typeof BlobConstructor !== "function" || typeof createObjectURL !== "function") {
        emitMediaLog(
            log,
            "warn",
            "media.video_subtitle_load_failed",
            {
                extension: ".srt",
                reason: "blob_url_unavailable",
                sourceKind,
            },
            "Could not allocate Blob URL for companion SRT subtitle."
        );
        return null;
    }

    const blob = new BlobConstructor([converted.vttText], {
        type: "text/vtt; charset=utf-8",
    });
    const blobUrl = createObjectURL.call(urlBridge, blob);
    if (!isSafeLocalMediaUrl(blobUrl)) {
        revokeObjectUrlSafely(urlBridge, blobUrl);
        emitMediaLog(
            log,
            "warn",
            "media.video_subtitle_url_blocked",
            {
                extension: ".srt",
                srclang,
                trackIndex: orderIndex,
            },
            "Blocked unsafe generated companion SRT subtitle Blob URL."
        );
        return null;
    }
    return blobUrl;
}

/**
 * Computes a stable signature for a subtitle track list so unrelated vault refreshes avoid churn.
 * @param {ReadonlyArray<import("./media_model.js").CompanionSubtitleTrack>} tracks Candidate tracks.
 * @param {string | number | null} cacheBustToken Optional explicit cache-bust token.
 * @returns {string}
 */
function buildTracksSignature(tracks, cacheBustToken) {
    const parts = tracks.map(
        (track) =>
            `${track.relativePath}|${resolveSubtitleFormat(track)}|${track.label}|${track.srclang}|${track.modifiedAtMs ?? ""}|${track.sizeBytes ?? ""}`
    );
    return `vault:${cacheBustToken ?? ""}:${parts.join(";")}`;
}

/**
 * Builds one `<track kind="subtitles">` DOM element with redacted error logging.
 * @param {Document} documentObject DOM factory.
 * @param {import("./media_model.js").CompanionSubtitleTrack} trackInfo Track descriptor.
 * @param {string} trackUrl Verified local or `blob:` URL.
 * @param {string} extension Subtitle extension (`".vtt"` or `".srt"`).
 * @param {number} trackIndex Zero-based track index.
 * @param {() => boolean} isDisposed Disposal guard.
 * @param {Readonly<PluginLogApi> | null} log Optional diagnostic log sink.
 * @returns {{ element: HTMLTrackElement, onError: () => void }}
 */
function createTrackElement(
    documentObject,
    trackInfo,
    trackUrl,
    extension,
    trackIndex,
    isDisposed,
    log
) {
    const trackElement = documentObject.createElement("track");
    trackElement.kind = "subtitles";
    trackElement.setAttribute("kind", "subtitles");
    trackElement.label = trackInfo.label;
    trackElement.setAttribute("label", trackInfo.label);
    if (trackInfo.srclang) {
        trackElement.srclang = trackInfo.srclang;
        trackElement.setAttribute("srclang", trackInfo.srclang);
    }
    trackElement.src = trackUrl;
    trackElement.setAttribute("src", trackUrl);
    const srclang = trackInfo.srclang || "und";
    const onError = () => {
        if (isDisposed()) {
            return;
        }
        emitMediaLog(
            log,
            "warn",
            "media.video_subtitle_load_failed",
            {
                extension,
                srclang,
                trackIndex,
            },
            `Could not load companion subtitle track (${extension}, ${srclang}).`
        );
    };
    trackElement.addEventListener?.("error", onError);
    return { element: trackElement, onError };
}

/**
 * Validates and decodes a Base64 binary subtitle payload under `MAX_SUBTITLE_FILE_BYTES`,
 * stripping Base64 whitespace prior to length checking and decoding.
 * @param {{ bytesBase64?: string, sizeBytes?: number } | null | undefined} binaryPayload Raw IPC/transport binary payload.
 * @param {StratomiconGlobalObject} globalObject Target global scope.
 * @returns {{ bytes: Uint8Array | null, errorCode: string | null }}
 */
function decodeBase64SubtitlePayload(binaryPayload, globalObject) {
    if (!binaryPayload || typeof binaryPayload !== "object") {
        return { bytes: null, errorCode: "empty_payload" };
    }
    if (
        typeof binaryPayload.sizeBytes === "number" &&
        Number.isFinite(binaryPayload.sizeBytes) &&
        binaryPayload.sizeBytes > MAX_SUBTITLE_FILE_BYTES
    ) {
        return { bytes: null, errorCode: "too_large" };
    }
    const rawBase64 = typeof binaryPayload.bytesBase64 === "string" ? binaryPayload.bytesBase64 : "";
    const compactBase64 = rawBase64.replace(BASE64_WHITESPACE_PATTERN, "");
    if (!isWithinBase64ByteCap(compactBase64, MAX_SUBTITLE_FILE_BYTES)) {
        return { bytes: null, errorCode: "too_large" };
    }
    const decoded = decodeBase64ToBytes(compactBase64, globalObject);
    if (decoded === null) {
        return { bytes: null, errorCode: "invalid_base64" };
    }
    if (decoded.byteLength > MAX_SUBTITLE_FILE_BYTES) {
        return { bytes: null, errorCode: "too_large" };
    }
    return { bytes: decoded, errorCode: null };
}

/**
 * Extracts a safe string error code from an unknown error without exposing numeric `DOMException.code`.
 * @param {unknown} error Caught error object.
 * @returns {string}
 */
function extractSafeSubtitleErrorCode(error) {
    const candidate = /** @type {{ code?: unknown, name?: unknown } | null | undefined} */ (error);
    if (typeof candidate?.code === "string" && candidate.code.length > 0) {
        return candidate.code;
    }
    if (typeof candidate?.name === "string" && candidate.name.length > 0) {
        return candidate.name;
    }
    return "read_failed";
}

/**
 * Emits a privacy-redacted warning when reading a companion `.srt` subtitle fails or exceeds limits.
 * @param {Readonly<PluginLogApi> | null} log Optional diagnostic log sink.
 * @param {"system" | "vault"} sourceKind Active media source kind.
 * @param {string} reason Semantic error code.
 */
function logSrtReadFailure(log, sourceKind, reason) {
    if (reason === "too_large" || reason === "binary_file_too_large") {
        emitMediaLog(
            log,
            "warn",
            "media.video_subtitle_too_large",
            {
                extension: ".srt",
                limitBytes: MAX_SUBTITLE_FILE_BYTES,
                sourceKind,
            },
            "Skipped companion SRT subtitle because file exceeds 2 MiB limit."
        );
        return;
    }
    emitMediaLog(
        log,
        "warn",
        "media.video_subtitle_read_failed",
        {
            extension: ".srt",
            reason,
            sourceKind,
        },
        `Could not read companion SRT subtitle (${sourceKind}).`
    );
}

/**
 * Reads bounded bytes (`<= 2 MiB`) for a vault `.srt` track via byte-range or Base64 fallback.
 * @param {import("./media_model.js").CompanionSubtitleTrack} track Subtitle descriptor.
 * @param {Readonly<ScopedPluginTransport> | StratomiconTransport | null} transport Active transport.
 * @param {AbortSignal | null} signal Optional abort signal.
 * @param {StratomiconGlobalObject} globalObject Target global scope.
 * @returns {Promise<{ bytes: Uint8Array | null, errorCode: string | null }>}
 */
async function readVaultSubtitleBytes(track, transport, signal, globalObject) {
    if (
        typeof track.sizeBytes === "number" &&
        Number.isFinite(track.sizeBytes) &&
        track.sizeBytes > MAX_SUBTITLE_FILE_BYTES
    ) {
        return { bytes: null, errorCode: "too_large" };
    }
    if (typeof transport?.readVaultFileRange === "function") {
        const rangeResult = await transport.readVaultFileRange(
            track.relativePath,
            0,
            MAX_SUBTITLE_FILE_BYTES - 1,
            { signal }
        );
        if (signal?.aborted) {
            return { bytes: null, errorCode: "aborted" };
        }
        if (rangeResult !== null) {
            if (
                typeof rangeResult.totalBytes === "number" &&
                Number.isFinite(rangeResult.totalBytes) &&
                rangeResult.totalBytes > MAX_SUBTITLE_FILE_BYTES
            ) {
                return { bytes: null, errorCode: "too_large" };
            }
            if (rangeResult.bytes instanceof Uint8Array) {
                if (rangeResult.bytes.byteLength > MAX_SUBTITLE_FILE_BYTES) {
                    return { bytes: null, errorCode: "too_large" };
                }
                return { bytes: rangeResult.bytes, errorCode: null };
            }
        }
    }
    const readBase64 =
        typeof transport?.readVaultFileBase64 === "function"
            ? transport.readVaultFileBase64.bind(transport)
            : null;
    if (readBase64 !== null) {
        const binary = await readBase64(track.relativePath);
        if (signal?.aborted) {
            return { bytes: null, errorCode: "aborted" };
        }
        return decodeBase64SubtitlePayload(binary, globalObject);
    }
    return { bytes: null, errorCode: "reader_unavailable" };
}

/**
 * Classifies a companion subtitle track descriptor as `"srt"` or `"vtt"`.
 * @param {import("./media_model.js").CompanionSubtitleTrack} track Subtitle descriptor.
 * @returns {"srt" | "vtt"}
 */
function resolveSubtitleFormat(track) {
    if (track.format === "srt" || track.format === "vtt") {
        return track.format;
    }
    return extractLowercaseExtension(track.relativePath) === ".srt" ? "srt" : "vtt";
}

/**
 * Revokes an allocated `blob:` URL defensively without propagating mock/runtime errors.
 * @param {{ revokeObjectURL?: (url: string) => void } | null | undefined} urlBridge Global URL bridge.
 * @param {string} blobUrl Allocated Blob URL.
 */
function revokeObjectUrlSafely(urlBridge, blobUrl) {
    if (typeof urlBridge?.revokeObjectURL === "function") {
        try {
            urlBridge.revokeObjectURL(blobUrl);
        } catch {
            // Ignore synthetic revoke errors during teardown.
        }
    }
}

/**
 * Enables `crossOrigin = "anonymous"` on `videoElement` only when safe for the active video URL.
 * @param {HTMLVideoElement} videoElement Target video element.
 */
function syncVideoCrossOriginIfSafe(videoElement) {
    const activeVideoSrc =
        typeof videoElement.getAttribute === "function"
            ? (videoElement.getAttribute("src") ?? videoElement.src)
            : videoElement.src;
    if (canUseAnonymousCrossOriginForVideoUrl(activeVideoSrc)) {
        videoElement.crossOrigin = "anonymous";
    }
}
