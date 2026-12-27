// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Managed vault PDF iframe URL resolver, `bytesBase64` Blob fallback, binary byte reader,
 * and `trimPluginMemory` / `visibilitychange` lifecycle registry shared across the
 * multi-window `app-pdf:viewer` Tile Window and the embedded `<stratomicon-pdf-viewer>` fallback.
 */

import { PDF_MIME_TYPE, decodeBase64ToBytes } from "./pdf_model.js";

/**
 * @typedef {"lazy" | "workspace"} PdfLoaderScope
 * @typedef {{
 *   dispose: () => void,
 *   restoreIfTrimmed: () => void,
 *   scope: PdfLoaderScope,
 *   trimMemory: () => void,
 * }} ManagedPdfEntry
 */

/** @type {Set<ManagedPdfEntry>} */
const ACTIVE_MANAGED_LOADERS = new Set();

/** @type {Map<Document, { cleanup: () => void, count: number }>} */
const VISIBILITY_LISTENERS_BY_DOCUMENT = new Map();

/**
 * Creates a leak-safe PDF source controller managing iframe URL resolution, Blob URL revocation,
 * `about:blank` teardown, `trimPluginMemory`, and automatic `visibilitychange` recovery.
 * @param {{
 *   documentObject?: Document | null,
 *   globalObject?: StratomiconGlobalObject,
 *   onError?: (message: string) => void,
 *   onSourceReady?: (sourceUrl: string | null) => void,
 *   onTrimmed?: () => void,
 *   scope?: PdfLoaderScope,
 *   transport?: Readonly<ScopedPluginTransport> | StratomiconTransport | null,
 * }} options Controller dependencies.
 */
export function createManagedPdfLoader(options) {
    const globalObject = options.globalObject ?? globalThis;
    const ownerDocument = options.documentObject ?? globalObject?.document ?? null;
    const scope = options.scope === "workspace" ? "workspace" : "lazy";

    /** @type {string | null} */
    let activeBlobUrl = null;
    let currentRelativePath = "";
    let disposed = false;
    let generation = 0;
    /** @type {string | number | null} */
    let lastCacheBustToken = null;
    let trimmed = false;
    let visibilityRetained = false;

    const detachVisibility = () => {
        if (visibilityRetained) {
            visibilityRetained = false;
            releaseVisibilityListener(ownerDocument);
        }
    };

    const attachVisibility = () => {
        if (!visibilityRetained) {
            visibilityRetained = true;
            retainVisibilityListener(ownerDocument);
        }
    };

    const urlBridge = /** @type {{ createObjectURL?: (blob: Blob) => string, revokeObjectURL?: (url: string) => void } | null | undefined} */ (
        globalObject?.URL ?? globalThis.URL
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

    const loadFromBase64Fallback = async (relativePath, loadGeneration) => {
        try {
            const bytes = await readVaultPdfBytes(options.transport, relativePath, globalObject);
            if (disposed || trimmed || loadGeneration !== generation) {
                return;
            }
            const BlobCtor = /** @type {typeof Blob | undefined} */ (
                globalObject?.Blob ?? globalThis.Blob
            );
            const createObjectURL = urlBridge?.createObjectURL;
            if (
                bytes === null ||
                typeof BlobCtor !== "function" ||
                typeof createObjectURL !== "function"
            ) {
                options.onSourceReady?.(null);
                return;
            }
            revokeActiveBlobUrl();
            const blob = new BlobCtor([/** @type {BlobPart} */ (bytes)], { type: PDF_MIME_TYPE });
            const blobUrl = createObjectURL(blob);
            if (disposed || trimmed || loadGeneration !== generation) {
                if (typeof urlBridge?.revokeObjectURL === "function") {
                    urlBridge.revokeObjectURL(blobUrl);
                }
                return;
            }
            activeBlobUrl = blobUrl;
            options.onSourceReady?.(blobUrl);
        } catch (error) {
            if (disposed || trimmed || loadGeneration !== generation) {
                return;
            }
            const detail =
                error instanceof Error && error.message.trim().length > 0
                    ? error.message.trim()
                    : "Could not load this PDF from the vault.";
            options.onError?.(detail);
            options.onSourceReady?.(null);
        }
    };

    /**
     * Loads `relativePath`, cancelling any prior in-flight request.
     * @param {string} relativePath Vault-relative PDF path.
     * @param {{ cacheBustToken?: string | number | null }} [loadOptions] Optional reload cache token.
     */
    const load = (relativePath, loadOptions = {}) => {
        if (disposed) {
            return;
        }
        generation += 1;
        const loadGeneration = generation;
        currentRelativePath = String(relativePath ?? "").trim();
        lastCacheBustToken = loadOptions.cacheBustToken ?? null;
        trimmed = false;
        detachVisibility();
        revokeActiveBlobUrl();

        if (currentRelativePath.length === 0) {
            options.onSourceReady?.(null);
            return;
        }

        const directUrl = resolveDirectVaultPdfUrl(
            options.transport,
            currentRelativePath,
            lastCacheBustToken
        );
        if (directUrl !== null) {
            options.onSourceReady?.(directUrl);
            return;
        }

        void loadFromBase64Fallback(currentRelativePath, loadGeneration);
    };

    const trimMemory = () => {
        if (disposed || currentRelativePath.length === 0) {
            revokeActiveBlobUrl();
            return;
        }
        generation += 1;
        trimmed = true;
        revokeActiveBlobUrl();
        options.onTrimmed?.();
        attachVisibility();
    };

    const unload = () => {
        if (disposed) {
            return;
        }
        generation += 1;
        currentRelativePath = "";
        lastCacheBustToken = null;
        trimmed = false;
        detachVisibility();
        revokeActiveBlobUrl();
        options.onTrimmed?.();
    };

    const restoreIfTrimmed = () => {
        if (disposed || !trimmed || currentRelativePath.length === 0) {
            return;
        }
        load(currentRelativePath, { cacheBustToken: lastCacheBustToken });
    };

    const dispose = () => {
        if (disposed) {
            return;
        }
        disposed = true;
        generation += 1;
        trimmed = false;
        ACTIVE_MANAGED_LOADERS.delete(registryEntry);
        detachVisibility();
        revokeActiveBlobUrl();
        options.onTrimmed?.();
    };

    /** @type {ManagedPdfEntry} */
    const registryEntry = { dispose, restoreIfTrimmed, scope, trimMemory };
    ACTIVE_MANAGED_LOADERS.add(registryEntry);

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
 * Disposes managed PDF loaders matching `scopeFilter` (or all loaders when omitted).
 * @param {PdfLoaderScope | null} [scopeFilter] Optional scope filter (`"lazy"` or `"workspace"`).
 */
export function disposeAllPdfLoaders(scopeFilter = null) {
    for (const entry of [...ACTIVE_MANAGED_LOADERS]) {
        if (scopeFilter === null || entry.scope === scopeFilter) {
            entry.dispose();
        }
    }
}

/**
 * Reads a vault PDF file's raw binary bytes via `readVaultFileBase64` or `transport.call`.
 * @param {Readonly<ScopedPluginTransport> | StratomiconTransport | null | undefined} transport Transport adapter.
 * @param {string} relativePath Vault-relative PDF path.
 * @param {StratomiconGlobalObject} [globalObject] Optional realm providing `atob`.
 * @returns {Promise<Uint8Array<ArrayBuffer> | null>}
 */
export async function readVaultPdfBytes(transport, relativePath, globalObject = globalThis) {
    /** @type {{ bytesBase64?: string } | null} */
    let binaryFile = null;
    if (typeof transport?.readVaultFileBase64 === "function") {
        binaryFile = /** @type {any} */ (await transport.readVaultFileBase64(relativePath));
    } else if (typeof transport?.call === "function") {
        binaryFile = /** @type {any} */ (
            await transport.call("read_vault_file_base64", { relativePath })
        );
    }
    const rawBase64 = typeof binaryFile?.bytesBase64 === "string" ? binaryFile.bytesBase64 : null;
    if (rawBase64 === null || rawBase64.length === 0) {
        return null;
    }
    return decodeBase64ToBytes(rawBase64, globalObject);
}

/**
 * Resolves a direct vault PDF URL (`stratomicon-plugin://` or `/api/files/raw/`) with optional
 * cache-busting query token on reload.
 * @param {Readonly<ScopedPluginTransport> | StratomiconTransport | null | undefined} transport Transport adapter.
 * @param {string} relativePath Vault-relative PDF path.
 * @param {string | number | null} [cacheBustToken] Optional cache-busting reload token.
 * @returns {string | null}
 */
export function resolveDirectVaultPdfUrl(transport, relativePath, cacheBustToken = null) {
    if (typeof transport?.resolveVaultFileUrl !== "function") {
        return null;
    }
    const baseUrl = transport.resolveVaultFileUrl(relativePath);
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
 * Reclaims active PDF iframe sources and Blob URLs across all live PDF views.
 */
export function trimAllPdfMemory() {
    for (const entry of [...ACTIVE_MANAGED_LOADERS]) {
        entry.trimMemory();
    }
}

/**
 * Decrements the per-document `visibilitychange` reference count and detaches the listener at zero.
 * @param {Document | null} documentObject Owning document.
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
 * Reference-counts one `visibilitychange` listener per `Document` to restore trimmed PDF frames.
 * @param {Document | null} documentObject Owning document.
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
