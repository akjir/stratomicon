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

/**
 * @typedef {"audio" | "video"} StreamMediaKind
 * @typedef {"lazy" | "workspace"} MediaStreamLoaderScope
 * @typedef {{
 *   displayPath?: string,
 *   fileName?: string,
 *   fileUrl?: string | null,
 *   kind: "system",
 *   mimeType?: string,
 *   readBase64?: (() => Promise<{ bytesBase64?: string, mimeType?: string } | null>) | null,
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

    const logPlaybackError = (source, errorCode) => {
        const meta = describeSourceMetadata(source);
        void log?.warn?.(`media.${mediaKind}_playback_error`, {
            code: errorCode,
            extension: meta.extension,
            mimeType: meta.mimeType,
            sourceKind: meta.sourceKind,
        });
    };

    const canAttemptBoundedBlobFallback = (source, errorCode) => {
        if (fallbackAttempted || source === null) {
            return false;
        }
        if (errorCode === 3) {
            return false;
        }
        const { extension, mimeType } = describeSourceMetadata(source);
        if (
            errorCode === 4 &&
            usedDirectUrl &&
            typeof mediaElement.canPlayType === "function" &&
            mediaElement.canPlayType(mimeType) === ""
        ) {
            return false;
        }
        const knownSize =
            typeof source.sizeBytes === "number" && Number.isFinite(source.sizeBytes)
                ? source.sizeBytes
                : 0;
        if (knownSize > MAX_MEDIA_BLOB_FALLBACK_BYTES) {
            void log?.warn?.(`media.${mediaKind}_fallback_limit`, {
                extension,
                mimeType,
                sizeBytes: knownSize,
            });
            return false;
        }
        return true;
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
        options.onLoaded?.({
            durationSeconds,
            naturalHeight: mediaKind === "video" ? Number(videoElement.videoHeight ?? 0) : 0,
            naturalWidth: mediaKind === "video" ? Number(videoElement.videoWidth ?? 0) : 0,
        });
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
        if (usedDirectUrl && canAttemptBoundedBlobFallback(source, errorCode)) {
            fallbackAttempted = true;
            const fallbackPromise =
                mediaPool !== null
                    ? acquireFromMediaPool(source, loadGeneration, true)
                    : loadFromBase64Fallback(source, loadGeneration);
            void fallbackPromise.catch(() => {
                if (!disposed && !trimmed && loadGeneration === generation) {
                    logPlaybackError(source, errorCode);
                    options.onError?.(formatLoadErrorMessage(source, errorCode));
                }
            });
            return;
        }
        logPlaybackError(source, errorCode);
        options.onError?.(formatLoadErrorMessage(source, errorCode));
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
            clearMediaSrc();
            return;
        }

        const directUrl = resolveDirectMediaUrl(
            options.transport,
            normalizedSource,
            lastCacheBustToken
        );
        if (directUrl !== null) {
            usedDirectUrl = true;
            setMediaSrc(directUrl);
            return;
        }

        if (normalizedSource.sizeBytes > MAX_MEDIA_BLOB_FALLBACK_BYTES) {
            clearMediaSrc();
            const meta = describeSourceMetadata(normalizedSource);
            void log?.warn?.(`media.${mediaKind}_fallback_limit`, {
                extension: meta.extension,
                mimeType: meta.mimeType,
                sizeBytes: normalizedSource.sizeBytes,
            });
            options.onError?.(
                `This ${mediaKind} file exceeds the 32 MiB fallback limit when direct streaming is unavailable.`
            );
            return;
        }

        if (mediaPool !== null) {
            void acquireFromMediaPool(normalizedSource, loadGeneration, false).catch(() => {
                if (!disposed && !trimmed && loadGeneration === generation) {
                    logPlaybackError(normalizedSource, 0);
                    options.onError?.(formatLoadErrorMessage(normalizedSource, 0));
                }
            });
            return;
        }

        fallbackAttempted = true;
        void loadFromBase64Fallback(normalizedSource, loadGeneration).catch(() => {
            if (!disposed && !trimmed && loadGeneration === generation) {
                logPlaybackError(normalizedSource, 0);
                options.onError?.(formatLoadErrorMessage(normalizedSource, 0));
            }
        });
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
        if (fileUrl === null && readBase64 === null) {
            return null;
        }
        return {
            displayPath: typeof rawSource.displayPath === "string" ? rawSource.displayPath : "",
            fileName: typeof rawSource.fileName === "string" ? rawSource.fileName : "",
            fileUrl,
            kind: "system",
            mimeType: typeof rawSource.mimeType === "string" ? rawSource.mimeType : "",
            readBase64,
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
 * Resolves a direct streaming media URL (`stratomicon-plugin://` or `/api/files/raw/`).
 * @param {any} transport Transport adapter.
 * @param {ManagedMediaStreamSource} source Normalized media source.
 * @param {string | number | null} cacheBustToken Optional cache-bust token.
 * @returns {string | null}
 */
function resolveDirectMediaUrl(transport, source, cacheBustToken) {
    if (source.kind === "system") {
        return typeof source.fileUrl === "string" && source.fileUrl.length > 0
            ? source.fileUrl
            : null;
    }
    if (typeof transport?.resolveVaultFileUrl !== "function") {
        return null;
    }
    const baseUrl = transport.resolveVaultFileUrl(source.relativePath);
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
