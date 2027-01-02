// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Full-resolution managed image source loader and `trimPluginMemory` lifecycle registry for
 * `app-media` (`<stratomicon-media-viewer>` vault and host-granted desktop `system` files).
 *
 * Resting `.nom` `app-media::image` blocks delegate downscaled thumbnails and animated raster
 * passthrough to the central `context.thumbnails` service; this loader handles full-resolution
 * direct viewing exclusively without WebView `<canvas>` downscaling.
 */

import {
    formatContainerIssueLogMessage,
    formatImageErrorLogMessage,
    formatImageLoadErrorMessage,
} from "./media_error_messages.js";
import {
    decodeBase64ToBytes,
    extractLowercaseExtension,
    mimeTypeForMediaPath,
} from "./media_model.js";
import {
    attachProbeFieldsToError,
    buildImageDebugLogPayload,
    emitMediaLog,
    measureMediaDurationMs,
    probeMediaSource,
    readMediaPerfNow,
} from "./media_playback_diagnostics.js";
import {
    MAX_MEDIA_BASE64_BYTES,
    isSafeLocalMediaUrl,
    isWithinBase64ByteCap,
    resolveSafeMediaBlobMime,
} from "./media_security.js";

/**
 * @typedef {"lazy" | "workspace"} ImageLoaderScope
 * @typedef {{
 *   displayPath?: string,
 *   fileName?: string,
 *   fileUrl?: string | null,
 *   kind: "system",
 *   mimeType?: string,
 *   probeMedia?: (() => Promise<MediaProbeReport>) | null,
 *   readBase64?: (() => Promise<{ bytesBase64?: string, mimeType?: string } | null>) | null,
 * }} SystemImageLoaderSource
 * @typedef {{ kind: "vault", relativePath: string } | SystemImageLoaderSource} ManagedImageSource
 * @typedef {{
 *   dispose: () => void,
 *   ownerDocument: Document | null,
 *   restoreIfTrimmed: () => void,
 *   restoreOnVisibilityChange: () => void,
 *   scope: ImageLoaderScope,
 *   trimMemory: () => void,
 * }} ManagedImageEntry
 */

/** @type {Set<ManagedImageEntry>} */
const ACTIVE_MANAGED_LOADERS = new Set();

/** @type {Map<Document, { cleanup: () => void, count: number }>} */
const VISIBILITY_LISTENERS_BY_DOCUMENT = new Map();

/**
 * Clears any legacy preview cache state (no-op now that thumbnails are cached centrally in core).
 */
export function clearImagePreviewCache() {
    // Disposable thumbnail disk cache is owned centrally by Stratomicon core.
}

/**
 * Creates a leak-safe full-resolution image loader bound to one `<img>` element and transport scope.
 * Resolves direct `stratomicon-plugin://` or `/api/files/raw/` URLs first, delegating managed
 * Base64 `Blob` URL fallback, `trimPluginMemory()`, and teardown to `context.files.createMediaUrlPool`
 * when available (preserving a standalone fallback for bare unit-test harnesses).
 * @param {{
 *   canRestore?: (() => boolean) | null,
 *   files?: Readonly<PluginFilesApi> | null,
 *   globalObject?: StratomiconGlobalObject,
 *   imageElement: HTMLImageElement,
 *   log?: Readonly<PluginLogApi> | null,
 *   maxBase64Bytes?: number,
 *   mediaUrlPool?: Readonly<PluginMediaUrlPool> | null,
 *   onError?: (message: string) => void,
 *   onLoaded?: (metrics: { naturalHeight: number, naturalWidth: number }) => void,
 *   onProbeReport?: (state: import("./media_playback_diagnostics.js").MediaProbeDiagnosticState) => void,
 *   scope?: ImageLoaderScope,
 *   signal?: AbortSignal | null,
 *   skipProbe?: boolean,
 *   transport?: Readonly<ScopedPluginTransport> | StratomiconTransport | null,
 * }} options Controller dependencies.
 */
export function createManagedImageLoader(options) {
    const canRestore = typeof options.canRestore === "function" ? options.canRestore : null;
    const globalObject = options.globalObject ?? globalThis;
    const imageElement = options.imageElement;
    const log = options.log ?? null;
    const maxBase64Bytes =
        typeof options.maxBase64Bytes === "number" &&
        Number.isFinite(options.maxBase64Bytes) &&
        options.maxBase64Bytes > 0
            ? Math.min(MAX_MEDIA_BASE64_BYTES, Math.floor(options.maxBase64Bytes))
            : MAX_MEDIA_BASE64_BYTES;
    const ownerDocument = imageElement.ownerDocument ?? globalObject?.document ?? null;
    const scope = options.scope === "workspace" ? "workspace" : "lazy";
    const skipProbe = Boolean(options.skipProbe);
    const ownedMediaPool =
        !options.mediaUrlPool && typeof options.files?.createMediaUrlPool === "function"
            ? options.files.createMediaUrlPool({ signal: options.signal ?? null })
            : null;
    const mediaPool = options.mediaUrlPool ?? ownedMediaPool;

    /** @type {string | null} */
    let activeBlobUrl = null;
    /** @type {Readonly<PluginMediaUrlHandle> | null} */
    let activeMediaHandle = null;
    /** @type {ManagedImageSource | null} */
    let currentSource = null;
    let disposed = false;
    /** @type {string | null} */
    let expectedSrc = null;
    let fallbackAttempted = false;
    let generation = 0;
    /** @type {string | number | null} */
    let lastCacheBustToken = null;
    let trimmed = false;
    let loadFailedForGeneration = false;
    /** @type {{ emittedMessage: string, reason: string } | null} */
    let lastErrorForGeneration = null;
    let imageLoadedForGeneration = false;
    let imageInfoLoggedForGeneration = false;
    let loadStartedAtMs = 0;
    let usedDirectUrl = false;
    let loadedMetricsSnapshot = { naturalHeight: 0, naturalWidth: 0 };
    /** @type {import("./media_playback_diagnostics.js").MediaProbeDiagnosticState} */
    let probeState = {
        capabilities: null,
        diagnostics: [],
        errorCode: null,
        report: null,
    };

    const emitProbeState = () => {
        options.onProbeReport?.({
            capabilities: null,
            diagnostics: [...probeState.diagnostics],
            errorCode: probeState.errorCode,
            report: probeState.report,
        });
    };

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

    const setImageSrc = (nextSrc) => {
        if (!isSafeLocalMediaUrl(nextSrc)) {
            const pathCandidate =
                currentSource?.kind === "system"
                    ? currentSource.fileName || currentSource.displayPath || ""
                    : currentSource?.relativePath || "";
            const extension = extractLowercaseExtension(pathCandidate) || ".image";
            emitMediaLog(
                log,
                "warn",
                "media.image_url_blocked",
                {
                    extension,
                    sourceKind: currentSource?.kind ?? "unknown",
                    urlScheme: extractSafeImageUrlScheme(
                        typeof nextSrc === "string" ? nextSrc : null
                    ),
                },
                "Blocked unsafe image source URL."
            );
            loadFailedForGeneration = true;
            clearImageSrc();
            options.onError?.("Blocked unsafe image source URL.");
            return;
        }
        if (imageElement.crossOrigin !== "anonymous") {
            imageElement.crossOrigin = "anonymous";
        }
        expectedSrc = nextSrc;
        imageElement.src = nextSrc;
    };

    const clearImageSrc = () => {
        expectedSrc = null;
        imageElement.removeAttribute("src");
    };

    const matchesExpectedSrc = () => {
        if (expectedSrc === null) {
            return false;
        }
        const currentAttr =
            typeof imageElement.getAttribute === "function"
                ? imageElement.getAttribute("src")
                : imageElement.src;
        return currentAttr === expectedSrc || imageElement.src === expectedSrc;
    };

    const formatCurrentImageErrorMessage = (source, reason) => {
        const pathCandidate =
            source?.kind === "system"
                ? source.fileName || source.displayPath || ""
                : source?.relativePath || "";
        const extension = extractLowercaseExtension(pathCandidate) || ".image";
        const mimeType =
            source !== null ? resolveBinaryMimeType(null, source) : "application/octet-stream";
        return formatImageLoadErrorMessage({
            extension,
            mimeType,
            probeState,
            reason,
            sourceKind: source?.kind ?? "unknown",
        });
    };

    const emitLoadError = (source, reason = "decode_or_network_error") => {
        loadFailedForGeneration = true;
        if (source !== null) {
            maybeLogImageInfo(source);
        }
        const pathCandidate =
            source?.kind === "system"
                ? source.fileName || source.displayPath || ""
                : source?.relativePath || "";
        const extension = extractLowercaseExtension(pathCandidate) || ".image";
        const mimeType =
            source !== null ? resolveBinaryMimeType(null, source) : "application/octet-stream";
        const urlScheme = extractSafeImageUrlScheme(expectedSrc);
        /** @type {Record<string, boolean | number | string>} */
        const fields = {
            extension,
            fallbackAttempted,
            mimeType,
            reason,
            sourceKind: source?.kind ?? "unknown",
            urlScheme,
            usedDirectUrl,
        };
        attachProbeFieldsToError(fields, probeState.report, null);
        emitMediaLog(
            log,
            "error",
            "media.image_load_error",
            fields,
            formatImageErrorLogMessage({
                extension,
                mimeType,
                reason,
                report: probeState.report,
                urlScheme,
            })
        );
        const uiMessage = formatCurrentImageErrorMessage(source, reason);
        lastErrorForGeneration = { emittedMessage: uiMessage, reason };
        options.onError?.(uiMessage);
    };

    const maybeLogImageInfo = (source) => {
        if (
            disposed ||
            trimmed ||
            imageInfoLoggedForGeneration ||
            (!imageLoadedForGeneration && !loadFailedForGeneration)
        ) {
            return;
        }
        if (probeState.report === null && probeState.errorCode === null) {
            return;
        }
        imageInfoLoggedForGeneration = true;
        const pathCandidate =
            source?.kind === "system"
                ? source.fileName || source.displayPath || ""
                : source?.relativePath || "";
        const payload = buildImageDebugLogPayload({
            declaredMime:
                source !== null ? resolveBinaryMimeType(null, source) : "application/octet-stream",
            extension: extractLowercaseExtension(pathCandidate) || ".image",
            naturalHeight: loadedMetricsSnapshot.naturalHeight,
            naturalWidth: loadedMetricsSnapshot.naturalWidth,
            report: probeState.report,
            sourceKind: source?.kind ?? "unknown",
            urlScheme: extractSafeImageUrlScheme(expectedSrc),
            usedDirectUrl,
        });
        emitMediaLog(log, "debug", "media.image_load_info", payload.fields, payload.message);
    };

    const startImageHeaderProbe = (source, loadGeneration) => {
        const pathCandidate =
            source?.kind === "system"
                ? source.fileName || source.displayPath || ""
                : source?.relativePath || "";
        const extension = extractLowercaseExtension(pathCandidate) || ".image";
        void probeMediaSource({
            files: options.files ?? null,
            source,
            transport: options.transport ?? null,
        }).then(({ error, report }) => {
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
                    "media.image_probe_failed",
                    {
                        code: errorCode,
                        extension,
                        sourceKind: source.kind,
                    },
                    `Image header probe failed (${errorCode}).`
                );
                emitProbeState();
                maybeLogImageInfo(source);
                return;
            }
            if (report === null) {
                return;
            }
            probeState.report = report;
            if (report.issues.length > 0 || report.extensionMismatch) {
                /** @type {Record<string, boolean | number | string>} */
                const issueFields = {
                    container: report.container,
                    extension: report.extension || extension,
                    extensionMismatch: report.extensionMismatch,
                    issues: report.issues.join(","),
                    sourceKind: source.kind,
                };
                if (report.containerBrand) {
                    issueFields.containerBrand = report.containerBrand;
                }
                if (report.detectedMime) {
                    issueFields.detectedMime = report.detectedMime;
                }
                emitMediaLog(
                    log,
                    "warn",
                    "media.image_container_issue",
                    issueFields,
                    formatContainerIssueLogMessage("Image", report, extension)
                );
            }
            emitProbeState();
            maybeLogImageInfo(source);
            if (loadFailedForGeneration && lastErrorForGeneration !== null) {
                const refinedMessage = formatCurrentImageErrorMessage(
                    source,
                    lastErrorForGeneration.reason
                );
                if (refinedMessage !== lastErrorForGeneration.emittedMessage) {
                    lastErrorForGeneration.emittedMessage = refinedMessage;
                    options.onError?.(refinedMessage);
                }
            }
        });
    };

    const acquireFromMediaPool = async (source, loadGeneration, forceBlobFallback) => {
        if (mediaPool === null) {
            return;
        }
        const pathCandidate =
            source.kind === "system"
                ? source.fileName || source.displayPath || ""
                : source.relativePath;
        const fallbackMimeType = resolveSafeMediaBlobMime(
            "image",
            source.kind === "system" ? source.mimeType : null,
            pathCandidate
        );
        const safePoolSource = buildSafeImagePoolSource(
            source,
            pathCandidate,
            globalObject,
            maxBase64Bytes
        );
        const handle = forceBlobFallback
            ? await mediaPool.acquireBlobFallback(safePoolSource, { mimeType: fallbackMimeType })
            : await mediaPool.acquire(safePoolSource, {
                  cacheBustToken: lastCacheBustToken,
                  mimeType: fallbackMimeType,
              });
        if (disposed || trimmed || loadGeneration !== generation) {
            handle?.release();
            return;
        }
        if (handle === null || typeof handle.url !== "string" || handle.url.length === 0) {
            emitLoadError(source, "pool_empty_handle");
            return;
        }
        if (!isSafeLocalMediaUrl(handle.url)) {
            handle.release();
            setImageSrc(handle.url);
            return;
        }
        if (handle.isBlob) {
            fallbackAttempted = true;
            usedDirectUrl = false;
        }
        releaseActiveMediaHandle();
        revokeActiveBlobUrl();
        activeMediaHandle = handle;
        setImageSrc(handle.url);
    };

    const loadFromBase64Fallback = async (source, loadGeneration) => {
        const binaryFile = await readBinaryFilePayload(options.transport, source);
        if (disposed || trimmed || loadGeneration !== generation) {
            return;
        }
        const rawBase64 =
            typeof binaryFile?.bytesBase64 === "string" ? binaryFile.bytesBase64 : null;
        if (rawBase64 === null || rawBase64.length === 0) {
            emitLoadError(source, "fallback_empty_payload");
            return;
        }
        const pathCandidate =
            source.kind === "system"
                ? source.fileName || source.displayPath || ""
                : source.relativePath;
        if (!isWithinBase64ByteCap(rawBase64, maxBase64Bytes)) {
            emitMediaLog(
                log,
                "warn",
                "media.image_fallback_limit",
                {
                    extension: extractLowercaseExtension(pathCandidate) || ".image",
                    limitBytes: maxBase64Bytes,
                    reason: "base64_length_exceeded",
                    sourceKind: source.kind,
                },
                "Skipped Base64 Blob fallback because image payload exceeds byte limit."
            );
            emitLoadError(source, "fallback_size_limit");
            return;
        }
        const bytes = decodeBase64ToBytes(rawBase64, globalObject);
        const BlobCtor = /** @type {typeof Blob | undefined} */ (
            globalObject?.Blob ?? globalThis.Blob
        );
        const createObjectURL = urlBridge?.createObjectURL;
        if (
            bytes === null ||
            bytes.byteLength > maxBase64Bytes ||
            typeof BlobCtor !== "function" ||
            typeof createObjectURL !== "function"
        ) {
            emitLoadError(source, "fallback_decode_failed");
            return;
        }
        const mimeType = resolveSafeMediaBlobMime(
            "image",
            binaryFile?.mimeType ?? (source.kind === "system" ? source.mimeType : null),
            pathCandidate,
            bytes
        );
        const blob = new BlobCtor([/** @type {BlobPart} */ (bytes)], { type: mimeType });
        const nextBlobUrl = createObjectURL.call(urlBridge, blob);
        if (disposed || trimmed || loadGeneration !== generation) {
            revokeObjectUrlSafely(urlBridge, nextBlobUrl);
            return;
        }
        usedDirectUrl = false;
        revokeActiveBlobUrl();
        activeBlobUrl = nextBlobUrl;
        setImageSrc(nextBlobUrl);
    };

    const handleLoad = () => {
        if (disposed || trimmed || !matchesExpectedSrc()) {
            return;
        }
        loadedMetricsSnapshot = {
            naturalHeight: Number(imageElement.naturalHeight ?? 0),
            naturalWidth: Number(imageElement.naturalWidth ?? 0),
        };
        imageLoadedForGeneration = true;
        if (currentSource !== null) {
            maybeLogImageInfo(currentSource);
        }
        emitMediaLog(log, "trace", "media.image.load", {
            duration_ms: measureMediaDurationMs(loadStartedAtMs, globalObject),
            naturalHeight: loadedMetricsSnapshot.naturalHeight,
            naturalWidth: loadedMetricsSnapshot.naturalWidth,
            sourceKind: currentSource?.kind ?? "unknown",
            usedDirectUrl,
        });
        options.onLoaded?.(loadedMetricsSnapshot);
    };

    const handleError = () => {
        if (disposed || trimmed || !matchesExpectedSrc()) {
            return;
        }
        const source = currentSource;
        const loadGeneration = generation;
        if (!fallbackAttempted && source !== null) {
            fallbackAttempted = true;
            const fallbackPromise =
                mediaPool !== null
                    ? acquireFromMediaPool(source, loadGeneration, true)
                    : loadFromBase64Fallback(source, loadGeneration);
            void fallbackPromise.catch(() => {
                if (!disposed && !trimmed && loadGeneration === generation) {
                    emitLoadError(source, "fallback_load_failed");
                }
            });
            return;
        }
        emitLoadError(source);
    };

    imageElement.addEventListener("load", handleLoad);
    imageElement.addEventListener("error", handleError);

    const load = (sourceInput, loadOptions = {}) => {
        if (disposed) {
            return;
        }
        const normalizedSource = normalizeManagedImageSource(sourceInput);
        currentSource = normalizedSource;
        lastCacheBustToken = loadOptions?.cacheBustToken ?? null;
        trimmed = false;
        fallbackAttempted = false;
        loadFailedForGeneration = false;
        lastErrorForGeneration = null;
        imageLoadedForGeneration = false;
        imageInfoLoggedForGeneration = false;
        loadStartedAtMs = readMediaPerfNow(globalObject);
        usedDirectUrl = false;
        loadedMetricsSnapshot = { naturalHeight: 0, naturalWidth: 0 };
        probeState = {
            capabilities: null,
            diagnostics: [],
            errorCode: null,
            report: null,
        };
        const loadGeneration = ++generation;
        releaseActiveMediaHandle();
        revokeActiveBlobUrl();

        if (normalizedSource === null) {
            emitProbeState();
            clearImageSrc();
            return;
        }

        if (!skipProbe) {
            startImageHeaderProbe(normalizedSource, loadGeneration);
        }

        const directUrl = resolveDirectImageUrl(
            options.transport,
            normalizedSource,
            lastCacheBustToken
        );
        if (directUrl !== null) {
            usedDirectUrl = true;
            setImageSrc(directUrl);
            return;
        }

        if (mediaPool !== null) {
            void acquireFromMediaPool(normalizedSource, loadGeneration, false).catch(() => {
                if (!disposed && !trimmed && loadGeneration === generation) {
                    emitLoadError(normalizedSource);
                }
            });
            return;
        }

        fallbackAttempted = true;
        void loadFromBase64Fallback(normalizedSource, loadGeneration).catch(() => {
            if (!disposed && !trimmed && loadGeneration === generation) {
                emitLoadError(normalizedSource);
            }
        });
    };

    const unload = () => {
        if (disposed || trimmed) {
            return;
        }
        trimmed = true;
        generation += 1;
        releaseActiveMediaHandle();
        ownedMediaPool?.trimMemory();
        revokeActiveBlobUrl();
        clearImageSrc();
    };

    const restoreIfTrimmed = () => {
        if (disposed || !trimmed || currentSource === null) {
            return;
        }
        if (canRestore !== null && !canRestore()) {
            return;
        }
        load(currentSource, { cacheBustToken: lastCacheBustToken });
    };

    const restoreOnVisibilityChange = () => {
        if (imageElement.isConnected === false || imageElement.hidden === true) {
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
        releaseActiveMediaHandle();
        ownedMediaPool?.dispose();
        revokeActiveBlobUrl();
        clearImageSrc();
        imageElement.removeEventListener("load", handleLoad);
        imageElement.removeEventListener("error", handleError);
        ACTIVE_MANAGED_LOADERS.delete(entry);
        releaseVisibilityListener(ownerDocument);
    };

    /** @type {ManagedImageEntry} */
    const entry = {
        dispose,
        ownerDocument,
        restoreIfTrimmed,
        restoreOnVisibilityChange,
        scope,
        trimMemory: unload,
    };

    ACTIVE_MANAGED_LOADERS.add(entry);
    retainVisibilityListener(ownerDocument);

    return {
        dispose,
        getProbeState: () => ({
            capabilities: null,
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
 * Releases live managed image loaders (all scopes when `scope` is omitted or `null`).
 * @param {ImageLoaderScope | null} [scope] Optional scope filter (`"lazy"` or `"workspace"`).
 */
export function disposeAllImageLoaders(scope = null) {
    for (const entry of [...ACTIVE_MANAGED_LOADERS]) {
        if (scope === null || entry.scope === scope) {
            entry.dispose();
        }
    }
}

/**
 * Reclaims active Blob URLs and detached image decode buffers across live views.
 * @param {ImageLoaderScope | null} [scope] Optional scope filter (`"lazy"` or `"workspace"`).
 */
export function trimAllImageMemory(scope = null) {
    for (const entry of [...ACTIVE_MANAGED_LOADERS]) {
        if (scope === null || entry.scope === scope) {
            entry.trimMemory();
        }
    }
}

/**
 * Wraps a system image source before handing it to `PluginMediaUrlPool` so oversized Base64
 * payloads or disallowed active MIME types cannot bypass `media_security.js` guards.
 * @param {ManagedImageSource} source Normalized image source.
 * @param {string} pathCandidate File path or filename for extension correlation.
 * @param {StratomiconGlobalObject} globalObject Realm providing `atob`.
 * @param {number} [maxBase64Bytes] Maximum decoded binary byte ceiling.
 * @returns {PluginMediaUrlSource}
 */
function buildSafeImagePoolSource(
    source,
    pathCandidate,
    globalObject,
    maxBase64Bytes = MAX_MEDIA_BASE64_BYTES
) {
    const validateDecodedBytes = (bytes, payloadMime) =>
        resolveSafeMediaBlobMime(
            "image",
            payloadMime ?? (source.kind === "system" ? source.mimeType : null),
            pathCandidate,
            bytes
        );
    if (source.kind !== "system") {
        return {
            kind: "vault",
            maxBase64Bytes,
            mimeType: resolveSafeMediaBlobMime("image", null, pathCandidate),
            relativePath: source.relativePath,
            validateDecodedBytes,
        };
    }
    const safeInitialMime = resolveSafeMediaBlobMime("image", source.mimeType, pathCandidate);
    return {
        displayPath: source.displayPath,
        fileName: source.fileName,
        fileUrl: source.fileUrl,
        kind: "system",
        maxBase64Bytes,
        mimeType: safeInitialMime,
        readBase64:
            typeof source.readBase64 === "function"
                ? async () => {
                      const payload = await source.readBase64();
                      if (
                          !payload ||
                          typeof payload.bytesBase64 !== "string" ||
                          payload.bytesBase64.length === 0 ||
                          !isWithinBase64ByteCap(payload.bytesBase64, maxBase64Bytes)
                      ) {
                          return null;
                      }
                      const compactPrefix = payload.bytesBase64
                          .slice(0, 1024)
                          .replace(/\s+/g, "")
                          .slice(0, 768);
                      const paddedPrefix = compactPrefix.slice(
                          0,
                          compactPrefix.length - (compactPrefix.length % 4)
                      );
                      const sniffBytes =
                          paddedPrefix.length > 0
                              ? decodeBase64ToBytes(paddedPrefix, globalObject)
                              : null;
                      const safeMime = resolveSafeMediaBlobMime(
                          "image",
                          payload.mimeType ?? source.mimeType,
                          pathCandidate,
                          sniffBytes
                      );
                      return {
                          bytesBase64: payload.bytesBase64,
                          mimeType: safeMime,
                      };
                  }
                : null,
        validateDecodedBytes,
    };
}

/**
 * Normalizes a vault path string or host-granted system image descriptor.
 * @param {string | ManagedImageSource | null | undefined} rawSource Candidate loader source.
 * @returns {ManagedImageSource | null}
 */
function normalizeManagedImageSource(rawSource) {
    if (typeof rawSource === "string") {
        const trimmedPath = rawSource.trim();
        return trimmedPath.length > 0 ? { kind: "vault", relativePath: trimmedPath } : null;
    }
    if (rawSource && typeof rawSource === "object" && rawSource.kind === "vault") {
        const trimmedPath =
            typeof rawSource.relativePath === "string" ? rawSource.relativePath.trim() : "";
        return trimmedPath.length > 0 ? { kind: "vault", relativePath: trimmedPath } : null;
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
            probeMedia: typeof rawSource.probeMedia === "function" ? rawSource.probeMedia : null,
            readBase64,
        };
    }
    return null;
}

/**
 * Extracts a privacy-safe URL scheme label without host, port, path, query, or token.
 * @param {string | null} rawUrl Active image `src` URL.
 * @returns {string}
 */
function extractSafeImageUrlScheme(rawUrl) {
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
 * Reads bounded binary bytes for either a vault file or a host-granted system file.
 * @param {any} transport Transport adapter.
 * @param {ManagedImageSource} source Normalized image source.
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
 * Resolves the canonical MIME type for a base64 fallback payload.
 * @param {{ mimeType?: string } | null} binaryFile Binary payload.
 * @param {ManagedImageSource} source Normalized image source.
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
 * Resolves a direct image URL (`stratomicon-plugin://` or `/api/files/raw/`).
 * @param {any} transport Transport adapter.
 * @param {ManagedImageSource} source Normalized image source.
 * @param {string | number | null} cacheBustToken Optional cache-bust token.
 * @returns {string | null}
 */
function resolveDirectImageUrl(transport, source, cacheBustToken) {
    if (source.kind === "system") {
        return source.fileUrl ?? null;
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
 * Reference-counts one `visibilitychange` listener per `Document` to restore trimmed images cleanly.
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
            for (const entry of [...ACTIVE_MANAGED_LOADERS]) {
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
