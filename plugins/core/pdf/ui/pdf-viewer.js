// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Vanilla HTML Web Component for Stratomicon's core `pdf` plugin.
 * Communicates exclusively through `context.transport` without direct Tauri IPC access,
 * guards concurrent renders against Blob URL leaks, catches external-open failures cleanly,
 * and exposes `disposePluginRuntime()` / `trimPluginMemory()` for deterministic resource cleanup.
 */

/**
 * @typedef {PluginFileHostContext & { signal?: AbortSignal | null }} PdfPluginHostContext
 */

/** @type {Set<StratomiconPdfViewer>} */
const ACTIVE_PDF_VIEWERS = new Set();
/** @type {typeof HTMLElement} */
const BASE_HTML_ELEMENT =
    typeof globalThis.HTMLElement === "function"
        ? globalThis.HTMLElement
        : /** @type {typeof HTMLElement} */ (/** @type {unknown} */ (class {}));
const PDF_MIME_TYPE = "application/pdf";
/** @type {Map<Document, () => void>} */
const VISIBILITY_RESTORE_LISTENERS = new Map();

/**
 * Custom element `<stratomicon-pdf-viewer>` rendering a PDF document with optional WASM metadata.
 */
export class StratomiconPdfViewer extends BASE_HTML_ELEMENT {
    /**
     * Initializes fixed-shape lifecycle state for one PDF viewer element.
     */
    constructor() {
        super();
        /** @type {HTMLIFrameElement | null} */
        this._activeFrame = null;
        /** @type {string | null} */
        this._blobUrl = null;
        /** @type {PdfPluginHostContext | null} */
        this._context = null;
        this._disposed = false;
        /** @type {HTMLElement | null} */
        this._metadataNode = null;
        this._renderGeneration = 0;
        /** @type {(() => void) | null} */
        this._signalCleanup = null;
        /** @type {HTMLElement | null} */
        this._statusNode = null;
        this._trimmed = false;
        /** @type {HTMLElement | null} */
        this._viewerContainer = null;
    }

    /**
     * Lifecycle hook invoked when the component mounts into the DOM.
     */
    connectedCallback() {
        this._ensureState();
        if (this._context?.signal?.aborted) {
            this._disposeInstance();
            return;
        }
        this._disposed = false;
        ACTIVE_PDF_VIEWERS.add(this);
        if (this._context !== null) {
            this._bindAbortSignal(this._context.signal ?? null);
            void this._renderCurrentContext();
        }
    }

    /**
     * Lifecycle hook releasing any allocated iframe and Blob URL resources on teardown.
     */
    disconnectedCallback() {
        this._ensureState();
        this._disposeInstance();
    }

    /**
     * Supplies file context and the transport adapter from the Stratomicon plugin host.
     * @param {PdfPluginHostContext} context Host-provided plugin context.
     */
    setPluginContext(context) {
        this._ensureState();
        this._clearSignalCleanup();
        this._context = context ?? null;
        if (this._context === null || this._context.signal?.aborted) {
            this._disposeInstance();
            return;
        }
        this._disposed = false;
        ACTIVE_PDF_VIEWERS.add(this);
        this._bindAbortSignal(this._context.signal ?? null);
        void this._renderCurrentContext();
    }

    /**
     * Subscribes once to `signal` so host abort immediately blanks the iframe and revokes Blob URLs.
     * @param {AbortSignal | null} signal Optional per-mount abort signal.
     */
    _bindAbortSignal(signal) {
        this._clearSignalCleanup();
        if (!signal || typeof signal.addEventListener !== "function") {
            return;
        }
        if (signal.aborted) {
            this._disposeInstance();
            return;
        }
        const onAbort = () => {
            this._disposeInstance();
        };
        signal.addEventListener("abort", onAbort, { once: true });
        this._signalCleanup = () => {
            if (typeof signal.removeEventListener === "function") {
                signal.removeEventListener("abort", onAbort);
            }
        };
    }

    /**
     * Builds the viewer header strip containing file title, size subtitle, and Open externally action.
     * @param {Document} documentObject Owning document factory.
     * @param {PdfPluginHostContext} context Active plugin context.
     * @param {HTMLElement} statusBanner Inline error banner node.
     * @returns {HTMLElement}
     */
    _buildHeader(documentObject, context, statusBanner) {
        const header = documentObject.createElement("header");
        header.className = "pdf-viewer-header";

        const titleGroup = documentObject.createElement("div");
        titleGroup.className = "pdf-viewer-title-group";

        const heading = documentObject.createElement("h2");
        heading.className = "pdf-viewer-title";
        heading.textContent = context.file.fileName || context.file.relativePath;
        titleGroup.appendChild(heading);

        const subtitle = documentObject.createElement("span");
        subtitle.className = "pdf-viewer-subtitle";
        subtitle.textContent = `${context.file.relativePath} · ${formatFileSize(context.file.sizeBytes)}`;
        titleGroup.appendChild(subtitle);
        header.appendChild(titleGroup);

        const openButton = documentObject.createElement("button");
        openButton.type = "button";
        openButton.className = "btn btn-primary btn-xs pdf-viewer-open-external";
        openButton.textContent = "Open externally";
        openButton.addEventListener("click", () => {
            this._handleOpenExternally(context, statusBanner);
        });
        header.appendChild(openButton);
        return header;
    }

    /**
     * Deterministically navigates any mounted preview `<iframe>` to `about:blank` and detaches it.
     */
    _clearActiveFrame() {
        const frame = this._activeFrame;
        this._activeFrame = null;
        if (frame !== null) {
            try {
                frame.setAttribute("src", "about:blank");
                /** @type {{ src?: string }} */ (/** @type {unknown} */ (frame)).src = "about:blank";
            } catch {
                // Ignore navigation errors on detached mock elements.
            }
        }
        if (this._viewerContainer !== null) {
            this._viewerContainer.replaceChildren();
        }
    }

    /**
     * Removes any active `AbortSignal` listener registered for this viewer instance.
     */
    _clearSignalCleanup() {
        if (typeof this._signalCleanup === "function") {
            this._signalCleanup();
            this._signalCleanup = null;
        }
    }

    /**
     * Clears and hides the inline status error banner.
     * @param {HTMLElement} statusBanner Inline error banner node.
     */
    _clearStatusError(statusBanner) {
        statusBanner.textContent = "";
        statusBanner.hidden = true;
    }

    /**
     * Permanently disposes this viewer instance, detaching listeners, blanking the iframe, and revoking Blob URLs.
     */
    _disposeInstance() {
        this._ensureState();
        this._disposed = true;
        this._trimmed = false;
        this._clearSignalCleanup();
        this._releaseFrameResources();
        ACTIVE_PDF_VIEWERS.delete(this);
        cleanupUnusedVisibilityRestoreListeners();
    }

    /**
     * Ensures instance fields are initialized even when mounted via a test harness that bypasses `constructor()`.
     */
    _ensureState() {
        if (typeof this._renderGeneration !== "number") {
            this._activeFrame = null;
            this._blobUrl = this._blobUrl ?? null;
            this._context = this._context ?? null;
            this._disposed = Boolean(this._disposed);
            this._metadataNode = this._metadataNode ?? null;
            this._renderGeneration = 0;
            this._signalCleanup = null;
            this._statusNode = null;
            this._trimmed = Boolean(this._trimmed);
            this._viewerContainer = this._viewerContainer ?? null;
        }
    }

    /**
     * Triggers `open_file_externally` synchronously and reports any failure inline without unhandled rejections.
     * @param {PdfPluginHostContext} context Active plugin context.
     * @param {HTMLElement} statusBanner Inline error banner node.
     */
    _handleOpenExternally(context, statusBanner) {
        if (this._disposed || this._context !== context || Boolean(context.signal?.aborted)) {
            return;
        }
        this._clearStatusError(statusBanner);
        const onFailure = (error) => {
            if (this._disposed || this._context !== context || Boolean(context.signal?.aborted)) {
                return;
            }
            const detail =
                error instanceof Error && error.message.trim().length > 0
                    ? error.message.trim()
                    : "Could not open file externally.";
            void context.log?.warn?.("pdf.open_externally_failed", { reason: detail });
            this._showStatusError(statusBanner, detail);
        };
        try {
            Promise.resolve(
                context.transport.call("open_file_externally", {
                    relativePath: context.file.relativePath,
                })
            ).catch(onFailure);
        } catch (error) {
            onFailure(error);
        }
    }

    /**
     * Returns true when this async render pass has been disposed, aborted, or superseded.
     * @param {PdfPluginHostContext} context Captured plugin context.
     * @param {number} generation Captured render generation token.
     * @returns {boolean}
     */
    _isRenderStale(context, generation) {
        return (
            this._disposed ||
            this._context !== context ||
            generation !== this._renderGeneration ||
            Boolean(context.signal?.aborted)
        );
    }

    /**
     * Requests optional PDF metadata via the sandboxed WASM command when active.
     * @param {PdfPluginHostContext} context Active plugin context.
     * @param {HTMLElement} targetNode Metadata container node.
     * @param {number} generation Monotonic render generation token.
     */
    async _loadWasmMetadata(context, targetNode, generation) {
        const documentObject = this.ownerDocument ?? globalThis.document;
        if (!context.wasmEnabled) {
            this._renderMetadataNote(
                documentObject,
                targetNode,
                "WASM metadata inspection unavailable (graceful degradation active)."
            );
            return;
        }

        try {
            const metadata = /** @type {{ estimatedPageCount?: number, hasEofMarker?: boolean, isValidPdf?: boolean, pdfVersion?: string } | null} */ (
                await context.transport.call("invoke_plugin_command", {
                    command: "inspect_pdf",
                    payload: { relativePath: context.file.relativePath },
                    pluginId: context.pluginId,
                })
            );
            if (this._isRenderStale(context, generation)) {
                return;
            }
            this._renderMetadataChips(documentObject, targetNode, metadata);
        } catch (error) {
            if (this._isRenderStale(context, generation)) {
                return;
            }
            void context.log?.warn?.("pdf.wasm_metadata_failed", {
                reason: error instanceof Error && error.message ? error.message : "wasm_failed",
            });
            this._renderMetadataNote(
                documentObject,
                targetNode,
                "WASM metadata inspection unavailable."
            );
        }
    }

    /**
     * Loads the PDF binary through `transport` and mounts an embedded preview iframe with fallback.
     * @param {PdfPluginHostContext} context Active plugin context.
     * @param {HTMLElement} viewportNode Viewport container node.
     * @param {number} generation Monotonic render generation token.
     */
    async _mountPdfFrame(context, viewportNode, generation) {
        const documentObject = this.ownerDocument ?? globalThis.document;
        this._clearActiveFrame();
        this._revokeBlobUrl();

        const sourceUrl = await this._resolvePdfSourceUrl(context, generation);
        if (this._isRenderStale(context, generation)) {
            return;
        }

        if (sourceUrl === null) {
            const fallback = documentObject.createElement("div");
            fallback.className = "pdf-viewer-fallback";
            const message = documentObject.createElement("p");
            message.textContent =
                "Embedded PDF preview is unavailable in this environment. Use Open externally to view this file.";
            fallback.appendChild(message);
            viewportNode.replaceChildren(fallback);
            return;
        }

        const frame = documentObject.createElement("iframe");
        frame.className = "pdf-viewer-frame";
        frame.setAttribute("title", context.file.fileName || "PDF preview");
        frame.setAttribute("src", sourceUrl);
        this._activeFrame = frame;
        viewportNode.replaceChildren(frame);
    }

    /**
     * Invalidates in-flight renders, blanks any mounted `<iframe>`, and revokes any active Blob URL.
     */
    _releaseFrameResources() {
        this._ensureState();
        this._renderGeneration += 1;
        this._clearActiveFrame();
        this._revokeBlobUrl();
        if (!this._disposed && this._context !== null && !this._context.signal?.aborted) {
            this._trimmed = true;
            ensureVisibilityRestoreListener(this.ownerDocument ?? globalThis.document);
        } else {
            this._trimmed = false;
        }
    }

    /**
     * Builds the header, metadata strip, inline error banner, and embedded PDF viewport using safe DOM APIs.
     */
    async _renderCurrentContext() {
        const context = this._context;
        if (context === null || this._disposed || context.signal?.aborted) {
            return;
        }
        this._trimmed = false;
        cleanupUnusedVisibilityRestoreListeners();
        this._clearActiveFrame();
        this._revokeBlobUrl();
        this._renderGeneration += 1;
        const generation = this._renderGeneration;

        const documentObject = this.ownerDocument ?? globalThis.document;
        const root = documentObject.createElement("div");
        root.className = "pdf-viewer-shell";

        const statusBanner = documentObject.createElement("div");
        statusBanner.className = "pdf-viewer-status";
        statusBanner.setAttribute("role", "alert");
        statusBanner.hidden = true;

        const header = this._buildHeader(documentObject, context, statusBanner);
        const metadataBar = documentObject.createElement("div");
        metadataBar.className = "pdf-viewer-metadata";
        this._renderMetadataNote(
            documentObject,
            metadataBar,
            context.wasmEnabled
                ? "Inspecting PDF metadata via WASM..."
                : "WASM metadata inspection unavailable (graceful degradation active)."
        );

        const viewport = documentObject.createElement("div");
        viewport.className = "pdf-viewer-viewport";
        root.append(header, statusBanner, metadataBar, viewport);

        this._metadataNode = metadataBar;
        this._statusNode = statusBanner;
        this._viewerContainer = viewport;
        this.replaceChildren(root);

        await Promise.all([
            this._mountPdfFrame(context, viewport, generation),
            this._loadWasmMetadata(context, metadataBar, generation),
        ]);
    }

    /**
     * Renders parsed WASM PDF metadata chips into `targetNode`.
     * @param {Document} documentObject Owning document factory.
     * @param {HTMLElement} targetNode Metadata container node.
     * @param {{ estimatedPageCount?: number, hasEofMarker?: boolean, isValidPdf?: boolean, pdfVersion?: string } | null} metadata Parsed PDF metadata.
     */
    _renderMetadataChips(documentObject, targetNode, metadata) {
        const fragment = documentObject.createDocumentFragment();
        const chips = [
            metadata?.isValidPdf ? "Valid PDF" : "Unverified PDF",
            metadata?.pdfVersion ? `PDF ${metadata.pdfVersion}` : "Version unknown",
            Number.isFinite(metadata?.estimatedPageCount)
                ? `${metadata.estimatedPageCount} ${metadata.estimatedPageCount === 1 ? "page" : "pages"} (est.)`
                : "Pages unknown",
            metadata?.hasEofMarker ? "EOF marker OK" : "No EOF marker",
        ];
        for (const label of chips) {
            const chip = documentObject.createElement("span");
            chip.className = "pdf-viewer-meta-chip";
            chip.textContent = label;
            fragment.appendChild(chip);
        }
        targetNode.replaceChildren(fragment);
    }

    /**
     * Renders a muted status text note inside `targetNode`.
     * @param {Document} documentObject Owning document factory.
     * @param {HTMLElement} targetNode Metadata container node.
     * @param {string} text Status label text.
     */
    _renderMetadataNote(documentObject, targetNode, text) {
        const note = documentObject.createElement("span");
        note.className = "pdf-viewer-meta-muted";
        note.textContent = text;
        targetNode.replaceChildren(note);
    }

    /**
     * Resolves a direct vault file URL or decodes a base64 binary payload into a managed Blob URL.
     * Guards both success and catch paths against stale or disposed generations.
     * @param {PdfPluginHostContext} context Active plugin context.
     * @param {number} generation Monotonic render generation token.
     * @returns {Promise<string | null>}
     */
    async _resolvePdfSourceUrl(context, generation) {
        if (typeof context.transport.resolveVaultFileUrl === "function") {
            const directUrl = context.transport.resolveVaultFileUrl(context.file.relativePath);
            if (directUrl !== null) {
                return directUrl;
            }
        }
        if (
            typeof context.transport.call !== "function" ||
            typeof globalThis.URL?.createObjectURL !== "function" ||
            typeof globalThis.Blob !== "function"
        ) {
            return null;
        }
        try {
            const binary = /** @type {VaultBinaryFile | null} */ (
                await context.transport.call("read_vault_file_base64", {
                    relativePath: context.file.relativePath,
                })
            );
            if (this._isRenderStale(context, generation) || typeof binary?.bytesBase64 !== "string") {
                return null;
            }
            const bytes = decodeBase64ToBytes(binary.bytesBase64);
            const blob = new globalThis.Blob([bytes], { type: PDF_MIME_TYPE });
            const createdUrl = globalThis.URL.createObjectURL(blob);
            if (this._isRenderStale(context, generation)) {
                if (typeof globalThis.URL?.revokeObjectURL === "function") {
                    globalThis.URL.revokeObjectURL(createdUrl);
                }
                return null;
            }
            this._revokeBlobUrl();
            this._blobUrl = createdUrl;
            return createdUrl;
        } catch (error) {
            if (this._isRenderStale(context, generation)) {
                return null;
            }
            void context.log?.warn?.("pdf.source_resolve_failed", {
                reason: error instanceof Error && error.message ? error.message : "source_unavailable",
            });
            return null;
        }
    }

    /**
     * Releases any previously created object URL.
     */
    _revokeBlobUrl() {
        if (this._blobUrl !== null && typeof globalThis.URL?.revokeObjectURL === "function") {
            globalThis.URL.revokeObjectURL(this._blobUrl);
        }
        this._blobUrl = null;
    }

    /**
     * Displays an inline error message in the viewer status banner.
     * @param {HTMLElement} statusBanner Inline error banner node.
     * @param {string} message Human-readable error message.
     */
    _showStatusError(statusBanner, message) {
        statusBanner.textContent = message;
        statusBanner.hidden = false;
    }
}

/**
 * Disposes all tracked `<stratomicon-pdf-viewer>` instances, blanking iframes and revoking Blob URLs
 * when the `pdf` plugin is disabled, reloaded, or unloaded by the App Shell.
 */
export function disposePluginRuntime() {
    for (const viewer of [...ACTIVE_PDF_VIEWERS]) {
        viewer._disposeInstance();
    }
    ACTIVE_PDF_VIEWERS.clear();
    for (const [documentObject, listener] of [...VISIBILITY_RESTORE_LISTENERS.entries()]) {
        if (typeof documentObject.removeEventListener === "function") {
            documentObject.removeEventListener("visibilitychange", listener);
        }
        VISIBILITY_RESTORE_LISTENERS.delete(documentObject);
    }
}

/**
 * Reclaims active PDF preview iframes (`about:blank`) and Blob URLs on background memory trim or vault close.
 */
export function trimPluginMemory() {
    for (const viewer of [...ACTIVE_PDF_VIEWERS]) {
        viewer._releaseFrameResources();
    }
}

/**
 * Removes any registered `visibilitychange` restore listeners for documents that no longer have trimmed viewers.
 */
function cleanupUnusedVisibilityRestoreListeners() {
    if (VISIBILITY_RESTORE_LISTENERS.size === 0) {
        return;
    }
    /** @type {Set<Document>} */
    const activeDocuments = new Set();
    for (const viewer of ACTIVE_PDF_VIEWERS) {
        if (viewer._trimmed && !viewer._disposed && viewer._context !== null) {
            const owner = viewer.ownerDocument ?? globalThis.document;
            if (owner) {
                activeDocuments.add(owner);
            }
        }
    }
    for (const [documentObject, listener] of [...VISIBILITY_RESTORE_LISTENERS.entries()]) {
        if (!activeDocuments.has(documentObject)) {
            if (typeof documentObject.removeEventListener === "function") {
                documentObject.removeEventListener("visibilitychange", listener);
            }
            VISIBILITY_RESTORE_LISTENERS.delete(documentObject);
        }
    }
}

/**
 * Decodes a base64 string into a `Uint8Array` for Blob URL creation.
 * @param {string} base64Content Base64-encoded binary content.
 * @returns {Uint8Array<ArrayBuffer>}
 */
function decodeBase64ToBytes(base64Content) {
    const binaryString = globalThis.atob(base64Content);
    const bytes = new Uint8Array(binaryString.length);
    for (let i = 0; i < binaryString.length; i += 1) {
        bytes[i] = binaryString.charCodeAt(i);
    }
    return bytes;
}

/**
 * Attaches a single shared `visibilitychange` listener per `Document` to restore trimmed PDF viewers.
 * @param {Document | null | undefined} documentObject Owning DOM document.
 */
function ensureVisibilityRestoreListener(documentObject) {
    if (
        !documentObject ||
        typeof documentObject.addEventListener !== "function" ||
        VISIBILITY_RESTORE_LISTENERS.has(documentObject)
    ) {
        return;
    }
    const onVisibilityChange = () => {
        handleVisibilityRestore(documentObject);
    };
    documentObject.addEventListener("visibilitychange", onVisibilityChange);
    VISIBILITY_RESTORE_LISTENERS.set(documentObject, onVisibilityChange);
}

/**
 * Formats a byte count into a concise human-readable label.
 * @param {number} rawBytes File size in bytes.
 * @returns {string}
 */
function formatFileSize(rawBytes) {
    if (!Number.isFinite(rawBytes) || rawBytes < 0) {
        return "0 B";
    }
    if (rawBytes >= 1024 * 1024) {
        return `${(rawBytes / (1024 * 1024)).toFixed(2)} MiB`;
    }
    if (rawBytes >= 1024) {
        return `${(rawBytes / 1024).toFixed(1)} KiB`;
    }
    return `${Math.floor(rawBytes)} B`;
}

/**
 * Re-renders any trimmed PDF viewers belonging to `documentObject` when the document becomes visible again.
 * @param {Document} documentObject Owning DOM document.
 */
function handleVisibilityRestore(documentObject) {
    if (documentObject.visibilityState !== "visible") {
        return;
    }
    for (const viewer of [...ACTIVE_PDF_VIEWERS]) {
        if (
            viewer._trimmed &&
            !viewer._disposed &&
            viewer._context !== null &&
            !viewer._context.signal?.aborted &&
            (viewer.ownerDocument ?? globalThis.document) === documentObject
        ) {
            viewer._trimmed = false;
            void viewer._renderCurrentContext();
        }
    }
    cleanupUnusedVisibilityRestoreListeners();
}

if (
    typeof globalThis.customElements !== "undefined" &&
    !globalThis.customElements.get("stratomicon-pdf-viewer")
) {
    globalThis.customElements.define("stratomicon-pdf-viewer", StratomiconPdfViewer);
}
