// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Vanilla HTML Web Component for Stratomicon's core `pdf` plugin.
 * Communicates exclusively through `context.transport` without direct Tauri IPC access.
 */

const PDF_MIME_TYPE = "application/pdf";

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

/** @type {typeof HTMLElement} */
const BaseHtmlElement =
    typeof globalThis.HTMLElement === "function"
        ? globalThis.HTMLElement
        : /** @type {typeof HTMLElement} */ (/** @type {unknown} */ (class {}));

/**
 * Custom element `<stratomicon-pdf-viewer>` rendering a PDF document with optional WASM metadata.
 */
export class StratomiconPdfViewer extends BaseHtmlElement {
    constructor() {
        super();
        /** @type {string | null} */
        this._blobUrl = null;
        /** @type {PluginFileHostContext | null} */
        this._context = null;
        this._disposed = false;
        /** @type {HTMLElement | null} */
        this._metadataNode = null;
        /** @type {HTMLElement | null} */
        this._viewerContainer = null;
    }

    /**
     * Lifecycle hook invoked when the component mounts into the DOM.
     */
    connectedCallback() {
        this._disposed = false;
        if (this._context !== null) {
            void this._renderCurrentContext();
        }
    }

    /**
     * Lifecycle hook releasing any allocated Blob URLs on teardown.
     */
    disconnectedCallback() {
        this._disposed = true;
        this._revokeBlobUrl();
    }

    /**
     * Supplies file context and the transport adapter from the Stratomicon plugin host.
     * @param {PluginFileHostContext} context Host-provided plugin context.
     */
    setPluginContext(context) {
        this._context = context ?? null;
        this._disposed = false;
        if (this._context !== null) {
            void this._renderCurrentContext();
        }
    }

    /**
     * Requests optional PDF metadata via the sandboxed WASM command when active.
     * @param {PluginFileHostContext} context Active plugin context.
     * @param {HTMLElement} targetNode Metadata container node.
     */
    async _loadWasmMetadata(context, targetNode) {
        const documentObject = this.ownerDocument ?? globalThis.document;
        if (!context.wasmEnabled) {
            const note = documentObject.createElement("span");
            note.className = "pdf-viewer-meta-muted";
            note.textContent = "WASM metadata inspection unavailable (graceful degradation active).";
            targetNode.replaceChildren(note);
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
            if (this._disposed || this._context !== context) {
                return;
            }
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
        } catch {
            if (this._disposed || this._context !== context) {
                return;
            }
            const note = documentObject.createElement("span");
            note.className = "pdf-viewer-meta-muted";
            note.textContent = "WASM metadata inspection unavailable.";
            targetNode.replaceChildren(note);
        }
    }

    /**
     * Loads the PDF binary through `transport` and mounts an embedded preview iframe with fallback.
     * @param {PluginFileHostContext} context Active plugin context.
     * @param {HTMLElement} viewportNode Viewport container node.
     */
    async _mountPdfFrame(context, viewportNode) {
        const documentObject = this.ownerDocument ?? globalThis.document;
        this._revokeBlobUrl();

        let sourceUrl = null;
        if (typeof context.transport.resolveVaultFileUrl === "function") {
            sourceUrl = context.transport.resolveVaultFileUrl(context.file.relativePath);
        }

        if (
            sourceUrl === null &&
            typeof context.transport.call === "function" &&
            typeof globalThis.URL?.createObjectURL === "function" &&
            typeof globalThis.Blob === "function"
        ) {
            try {
                const binary = /** @type {VaultBinaryFile | null} */ (
                    await context.transport.call("read_vault_file_base64", {
                        relativePath: context.file.relativePath,
                    })
                );
                if (this._disposed || this._context !== context) {
                    return;
                }
                if (typeof binary?.bytesBase64 === "string") {
                    const bytes = decodeBase64ToBytes(binary.bytesBase64);
                    const blob = new globalThis.Blob([bytes], { type: PDF_MIME_TYPE });
                    this._blobUrl = globalThis.URL.createObjectURL(blob);
                    sourceUrl = this._blobUrl;
                }
            } catch {
                sourceUrl = null;
            }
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
        viewportNode.replaceChildren(frame);
    }

    /**
     * Builds the header, metadata strip, and embedded PDF viewport using safe DOM APIs.
     */
    async _renderCurrentContext() {
        const context = this._context;
        if (context === null) {
            return;
        }
        const documentObject = this.ownerDocument ?? globalThis.document;
        const root = documentObject.createElement("div");
        root.className = "pdf-viewer-shell";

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
            void context.transport.call("open_file_externally", {
                relativePath: context.file.relativePath,
            });
        });
        header.appendChild(openButton);
        root.appendChild(header);

        const metadataBar = documentObject.createElement("div");
        metadataBar.className = "pdf-viewer-metadata";
        const loadingText = documentObject.createElement("span");
        loadingText.className = "pdf-viewer-meta-muted";
        loadingText.textContent = context.wasmEnabled
            ? "Inspecting PDF metadata via WASM..."
            : "WASM metadata inspection unavailable (graceful degradation active).";
        metadataBar.appendChild(loadingText);
        root.appendChild(metadataBar);

        const viewport = documentObject.createElement("div");
        viewport.className = "pdf-viewer-viewport";
        root.appendChild(viewport);

        this._metadataNode = metadataBar;
        this._viewerContainer = viewport;
        this.replaceChildren(root);

        await Promise.all([
            this._mountPdfFrame(context, viewport),
            this._loadWasmMetadata(context, metadataBar),
        ]);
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
}

if (
    typeof globalThis.customElements !== "undefined" &&
    !globalThis.customElements.get("stratomicon-pdf-viewer")
) {
    globalThis.customElements.define("stratomicon-pdf-viewer", StratomiconPdfViewer);
}
