// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Managed vault image URL resolver, `bytesBase64` Blob fallback, and `trimPluginMemory`
 * lifecycle registry shared across the `Image viewer` Tile Window, embedded viewer fallback,
 * and `.nom` `app-images::image` embed block.
 *
 * Security invariant: all images (including `.svg`) load exclusively through `<img>` element URLs
 * or Blob URLs and never inject raw SVG markup into the DOM.
 */

import { decodeBase64ToBytes, mimeTypeForImagePath } from "./image_model.js";

/**
 * @typedef {"lazy" | "workspace"} ImageLoaderScope
 * @typedef {{
 *   displayPath?: string,
 *   fileName?: string,
 *   fileUrl?: string | null,
 *   kind: "system",
 *   mimeType?: string,
 *   readBase64?: (() => Promise<{ bytesBase64?: string, mimeType?: string } | null>) | null,
 * }} SystemImageLoaderSource
 * @typedef {{ kind: "vault", relativePath: string } | SystemImageLoaderSource} ManagedImageSource
 * @typedef {{
 *   dispose: () => void,
 *   restoreIfTrimmed: () => void,
 *   scope: ImageLoaderScope,
 *   trimMemory: () => void,
 * }} ManagedImageEntry
 */

/** @type {Set<ManagedImageEntry>} */
const ACTIVE_MANAGED_LOADERS = new Set();

/** @type {Map<Document, { cleanup: () => void, count: number }>} */
const VISIBILITY_LISTENERS_BY_DOCUMENT = new Map();

/**
 * Creates a leak-safe image source controller bound to one `<img>` element and transport scope.
 * Resolves direct `stratomicon-plugin://` or `/api/files/raw/` URLs first, falling back to
 * `readVaultFileBase64` (`bytesBase64`) Blob URLs with monotonic generation cancellation and
 * automatic `trimPluginMemory()` / `visibilitychange` recovery.
 * @param {{
 *   globalObject?: StratomiconGlobalObject,
 *   imageElement: HTMLImageElement,
 *   onError?: (message: string) => void,
 *   onLoaded?: (metrics: { naturalHeight: number, naturalWidth: number }) => void,
 *   scope?: ImageLoaderScope,
 *   transport?: Readonly<ScopedPluginTransport> | StratomiconTransport | null,
 * }} options Controller dependencies.
 */
export function createManagedImageLoader(options) {
    const globalObject = options.globalObject ?? globalThis;
    const imageElement = options.imageElement;
    const ownerDocument = imageElement.ownerDocument ?? globalObject?.document ?? null;
    const scope = options.scope === "workspace" ? "workspace" : "lazy";

    /** @type {string | null} */
    let activeBlobUrl = null;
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

    const urlBridge = /** @type {{ createObjectURL?: (blob: Blob) => string, revokeObjectURL?: (url: string) => void } | null | undefined} */ (
        globalObject?.URL
    );

    const revokeActiveBlobUrl = () => {
        if (activeBlobUrl === null) {
            return;
        }
        const urlToRevoke = activeBlobUrl;
        activeBlobUrl = null;
        if (typeof urlBridge?.revokeObjectURL === "function") {
            try {
                urlBridge.revokeObjectURL(urlToRevoke);
            } catch {
                // Ignore mock or already-revoked object URLs during teardown.
            }
        }
    };

    const setImageSrc = (nextSrc) => {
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

    const loadErrorMessage = (source) =>
        source?.kind === "system"
            ? "Could not load this system image."
            : "Could not load this image from the vault.";

    const loadFromBase64Fallback = async (source, loadGeneration) => {
        const binaryFile =
            source.kind === "system"
                ? typeof source.readBase64 === "function"
                    ? await source.readBase64()
                    : null
                : await readBinaryFilePayload(options.transport, source.relativePath);
        if (disposed || trimmed || loadGeneration !== generation) {
            return;
        }
        const rawBase64 =
            typeof binaryFile?.bytesBase64 === "string" ? binaryFile.bytesBase64 : null;
        if (rawBase64 === null || rawBase64.length === 0) {
            options.onError?.(loadErrorMessage(source));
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
            options.onError?.("Could not decode binary image data in this environment.");
            return;
        }

        const fallbackPath =
            source.kind === "system"
                ? source.fileName || source.displayPath || ""
                : source.relativePath;
        const mimeType =
            typeof binaryFile?.mimeType === "string" && binaryFile.mimeType.length > 0
                ? binaryFile.mimeType
                : source.kind === "system" &&
                    typeof source.mimeType === "string" &&
                    source.mimeType.length > 0
                  ? source.mimeType
                  : mimeTypeForImagePath(fallbackPath);
        revokeActiveBlobUrl();
        const blob = new BlobCtor([/** @type {BlobPart} */ (bytes)], { type: mimeType });
        const blobUrl = createObjectURL(blob);
        if (disposed || trimmed || loadGeneration !== generation) {
            if (typeof urlBridge?.revokeObjectURL === "function") {
                urlBridge.revokeObjectURL(blobUrl);
            }
            return;
        }
        activeBlobUrl = blobUrl;
        setImageSrc(blobUrl);
    };

    const handleImageLoad = () => {
        if (disposed || trimmed || currentSource === null || !matchesExpectedSrc()) {
            return;
        }
        options.onLoaded?.({
            naturalHeight: Number(imageElement.naturalHeight ?? 0),
            naturalWidth: Number(imageElement.naturalWidth ?? 0),
        });
    };

    const handleImageError = () => {
        if (disposed || trimmed || currentSource === null || !matchesExpectedSrc()) {
            return;
        }
        const sourceSnapshot = currentSource;
        if (fallbackAttempted) {
            options.onError?.(loadErrorMessage(sourceSnapshot));
            return;
        }
        fallbackAttempted = true;
        const loadGeneration = generation;
        clearImageSrc();
        void loadFromBase64Fallback(sourceSnapshot, loadGeneration).catch(() => {
            if (!disposed && !trimmed && loadGeneration === generation) {
                options.onError?.(loadErrorMessage(sourceSnapshot));
            }
        });
    };

    imageElement.addEventListener("load", handleImageLoad);
    imageElement.addEventListener("error", handleImageError);

    /**
     * Loads a vault-relative path or host-brokered system image descriptor into the bound `<img>`,
     * cancelling any earlier in-flight request.
     * @param {string | SystemImageLoaderSource | null | undefined} source Vault path or system descriptor.
     * @param {{ cacheBustToken?: string | number | null }} [loadOptions] Optional reload cache token.
     */
    const load = (source, loadOptions = {}) => {
        if (disposed) {
            return;
        }
        generation += 1;
        const loadGeneration = generation;
        currentSource = normalizeManagedImageSource(source);
        lastCacheBustToken = loadOptions.cacheBustToken ?? null;
        fallbackAttempted = false;
        trimmed = false;
        revokeActiveBlobUrl();

        if (currentSource === null) {
            clearImageSrc();
            return;
        }

        const directUrl =
            currentSource.kind === "system"
                ? appendCacheBustQuery(currentSource.fileUrl, lastCacheBustToken)
                : resolveDirectVaultImageUrl(
                      options.transport,
                      currentSource.relativePath,
                      lastCacheBustToken
                  );
        if (directUrl !== null) {
            setImageSrc(directUrl);
            return;
        }

        const sourceSnapshot = currentSource;
        clearImageSrc();
        fallbackAttempted = true;
        void loadFromBase64Fallback(sourceSnapshot, loadGeneration).catch(() => {
            if (!disposed && !trimmed && loadGeneration === generation) {
                options.onError?.(loadErrorMessage(sourceSnapshot));
            }
        });
    };

    const trimMemory = () => {
        if (disposed || currentSource === null) {
            revokeActiveBlobUrl();
            return;
        }
        generation += 1;
        trimmed = true;
        revokeActiveBlobUrl();
        clearImageSrc();
    };

    const unload = () => {
        if (disposed) {
            return;
        }
        generation += 1;
        currentSource = null;
        lastCacheBustToken = null;
        trimmed = false;
        revokeActiveBlobUrl();
        clearImageSrc();
    };

    const restoreIfTrimmed = () => {
        if (disposed || !trimmed || currentSource === null) {
            return;
        }
        const sourceToRestore =
            currentSource.kind === "vault" ? currentSource.relativePath : currentSource;
        load(sourceToRestore, { cacheBustToken: lastCacheBustToken });
    };

    const dispose = () => {
        if (disposed) {
            return;
        }
        disposed = true;
        generation += 1;
        trimmed = false;
        ACTIVE_MANAGED_LOADERS.delete(registryEntry);
        releaseVisibilityListener(ownerDocument);
        imageElement.removeEventListener("load", handleImageLoad);
        imageElement.removeEventListener("error", handleImageError);
        revokeActiveBlobUrl();
        clearImageSrc();
    };

    /** @type {ManagedImageEntry} */
    const registryEntry = { dispose, restoreIfTrimmed, scope, trimMemory };
    ACTIVE_MANAGED_LOADERS.add(registryEntry);
    retainVisibilityListener(ownerDocument);

    return {
        dispose,
        getActiveBlobUrl: () => activeBlobUrl,
        isTrimmed: () => trimmed,
        load,
        restoreIfTrimmed,
        trimMemory,
        unload,
    };
}

/**
 * Disposes managed image loaders matching `scopeFilter` (or all loaders when omitted).
 * @param {ImageLoaderScope | null} [scopeFilter] Optional scope filter (`"lazy"` or `"workspace"`).
 */
export function disposeAllImageLoaders(scopeFilter = null) {
    for (const entry of [...ACTIVE_MANAGED_LOADERS]) {
        if (scopeFilter === null || entry.scope === scopeFilter) {
            entry.dispose();
        }
    }
}

/**
 * Resolves a direct vault image URL (`stratomicon-plugin://` or `/api/files/raw/`) with optional
 * cache-busting query parameter on live reload after external modification.
 * @param {Readonly<ScopedPluginTransport> | StratomiconTransport | null | undefined} transport Transport adapter.
 * @param {string} relativePath Vault-relative image path.
 * @param {string | number | null} [cacheBustToken] Optional cache-busting reload token.
 * @returns {string | null}
 */
export function resolveDirectVaultImageUrl(transport, relativePath, cacheBustToken = null) {
    if (typeof transport?.resolveVaultFileUrl !== "function") {
        return null;
    }
    const baseUrl = transport.resolveVaultFileUrl(relativePath);
    return appendCacheBustQuery(baseUrl, cacheBustToken);
}

/**
 * Appends an optional `?v=` cache-busting parameter to a non-empty trusted image URL.
 * @param {string | null | undefined} baseUrl Trusted image URL.
 * @param {string | number | null} [cacheBustToken] Optional cache-busting token.
 * @returns {string | null}
 */
function appendCacheBustQuery(baseUrl, cacheBustToken = null) {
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
 * Normalizes a vault path string or host-granted system image descriptor.
 * @param {string | SystemImageLoaderSource | null | undefined} rawSource Candidate loader source.
 * @returns {ManagedImageSource | null}
 */
function normalizeManagedImageSource(rawSource) {
    if (typeof rawSource === "string") {
        const trimmedPath = rawSource.trim();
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
            readBase64,
        };
    }
    return null;
}

/**
 * Reclaims active Blob URLs and detached image decode buffers across all live image views.
 */
export function trimAllImageMemory() {
    for (const entry of [...ACTIVE_MANAGED_LOADERS]) {
        entry.trimMemory();
    }
}

/**
 * Reads a bounded binary vault file via `readVaultFileBase64` or `transport.call`.
 * @param {Readonly<ScopedPluginTransport> | StratomiconTransport | null | undefined} transport Transport adapter.
 * @param {string} relativePath Vault-relative image path.
 * @returns {Promise<{ bytesBase64?: string, mimeType?: string } | null>}
 */
async function readBinaryFilePayload(transport, relativePath) {
    if (typeof transport?.readVaultFileBase64 === "function") {
        return /** @type {any} */ (await transport.readVaultFileBase64(relativePath));
    }
    if (typeof transport?.call === "function") {
        return /** @type {any} */ (
            await transport.call("read_vault_file_base64", { relativePath })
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
 * Reference-counts one `visibilitychange` listener per `Document` to restore trimmed buffers cleanly.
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
                entry.restoreIfTrimmed();
            }
        }
    };
    documentObject.addEventListener("visibilitychange", handleVisibilityChange);
    VISIBILITY_LISTENERS_BY_DOCUMENT.set(documentObject, {
        cleanup: () => documentObject.removeEventListener("visibilitychange", handleVisibilityChange),
        count: 1,
    });
}
