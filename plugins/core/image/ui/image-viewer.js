// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Vanilla HTML Web Component `<stratomicon-image-viewer>` for Stratomicon's optional Core
 * `image` plugin (`0.1.0`). Renders vault image assets strictly through `<img>` (never
 * injecting raw SVG markup into the DOM), with zoom, fit-to-view, 100% scale, checkerboard
 * transparency backdrop toggle, natural dimension metadata, and external launch support.
 */

/**
 * @typedef {PluginFileHostContext & { signal?: AbortSignal | null }} ImagePluginHostContext
 */

/** @type {Set<StratomiconImageViewer>} */
const ACTIVE_IMAGE_VIEWERS = new Set();
/** @type {typeof HTMLElement} */
const BASE_HTML_ELEMENT =
    typeof globalThis.HTMLElement === "function"
        ? globalThis.HTMLElement
        : /** @type {typeof HTMLElement} */ (/** @type {unknown} */ (class {}));
const MAX_ZOOM_PERCENT = 800;
const MIN_ZOOM_PERCENT = 10;
const ZOOM_STEP_PERCENT = 25;

const MIME_TYPE_BY_EXTENSION = Object.freeze({
    avif: "image/avif",
    bmp: "image/bmp",
    gif: "image/gif",
    jpeg: "image/jpeg",
    jpg: "image/jpeg",
    png: "image/png",
    svg: "image/svg+xml",
    webp: "image/webp",
});

/**
 * Custom element `<stratomicon-image-viewer>` displaying a vault image file with safe zoom
 * and metadata controls.
 */
export class StratomiconImageViewer extends BASE_HTML_ELEMENT {
    /**
     * Initializes fixed-shape instance state for one image viewer element.
     */
    constructor() {
        super();
        /** @type {string | null} */
        this._blobUrl = null;
        this._checkerboard = false;
        /** @type {ImagePluginHostContext | null} */
        this._context = null;
        this._disposed = false;
        /** @type {HTMLElement | null} */
        this._dimensionsNode = null;
        this._fitMode = true;
        /** @type {HTMLImageElement | null} */
        this._imageElement = null;
        this._naturalHeight = 0;
        this._naturalWidth = 0;
        this._renderGeneration = 0;
        /** @type {(() => void) | null} */
        this._signalCleanup = null;
        /** @type {HTMLElement | null} */
        this._stageElement = null;
        /** @type {HTMLElement | null} */
        this._statusNode = null;
        /** @type {AbortController | null} */
        this._uiAbort = null;
        /** @type {HTMLElement | null} */
        this._zoomReadoutNode = null;
        this._zoomPercent = 100;
    }

    /**
     * Lifecycle hook invoked when mounted into the DOM.
     */
    connectedCallback() {
        this._ensureState();
        if (this._context?.signal?.aborted) {
            this._disposeInstance();
            return;
        }
        this._disposed = false;
        ACTIVE_IMAGE_VIEWERS.add(this);
        if (this._context !== null) {
            this._bindAbortSignal(this._context.signal ?? null);
            void this._renderCurrentContext();
        }
    }

    /**
     * Lifecycle hook releasing image resources, listeners, and Blob URLs on teardown.
     */
    disconnectedCallback() {
        this._ensureState();
        this._disposeInstance();
    }

    /**
     * Supplies file context and scoped transport from the Stratomicon plugin host.
     * @param {ImagePluginHostContext | null} context Host-provided plugin context.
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
        this._fitMode = true;
        this._zoomPercent = 100;
        this._naturalWidth = 0;
        this._naturalHeight = 0;
        ACTIVE_IMAGE_VIEWERS.add(this);
        this._bindAbortSignal(this._context.signal ?? null);
        void this._renderCurrentContext();
    }

    _applyZoomAndMode() {
        if (this._zoomReadoutNode !== null) {
            this._zoomReadoutNode.textContent = this._fitMode ? "Fit" : `${this._zoomPercent}%`;
        }
        if (this._stageElement !== null) {
            this._stageElement.dataset.fitMode = this._fitMode ? "fit" : "scale";
            this._stageElement.dataset.checkerboard = this._checkerboard ? "true" : "false";
        }
        if (this._imageElement === null) {
            return;
        }
        if (this._fitMode) {
            this._imageElement.style.width = "";
            this._imageElement.style.height = "";
            this._imageElement.classList.add("image-viewer-img-fit");
            return;
        }
        this._imageElement.classList.remove("image-viewer-img-fit");
        const scale = this._zoomPercent / 100;
        if (this._naturalWidth > 0 && this._naturalHeight > 0) {
            this._imageElement.style.width = `${Math.max(1, Math.round(this._naturalWidth * scale))}px`;
            this._imageElement.style.height = `${Math.max(1, Math.round(this._naturalHeight * scale))}px`;
        } else {
            this._imageElement.style.width = `${this._zoomPercent}%`;
            this._imageElement.style.height = "auto";
        }
    }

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

    _buildToolbar(documentObject, context, signal) {
        const toolbar = documentObject.createElement("div");
        toolbar.className = "image-viewer-toolbar";
        toolbar.setAttribute("role", "toolbar");
        toolbar.setAttribute("aria-label", "Image viewer controls");

        const zoomControls = documentObject.createElement("div");
        zoomControls.className = "image-viewer-toolbar-group";

        const zoomOutButton = buildToolbarButton(documentObject, "-", "Zoom out", () => {
            this._stepZoom(-ZOOM_STEP_PERCENT);
        });
        zoomOutButton.dataset.imageAction = "zoom-out";

        const zoomReadout = documentObject.createElement("span");
        zoomReadout.className = "image-viewer-zoom-readout skit-tabular";
        zoomReadout.textContent = "Fit";
        this._zoomReadoutNode = zoomReadout;

        const zoomInButton = buildToolbarButton(documentObject, "+", "Zoom in", () => {
            this._stepZoom(ZOOM_STEP_PERCENT);
        });
        zoomInButton.dataset.imageAction = "zoom-in";

        const fitButton = buildToolbarButton(documentObject, "Fit", "Fit image to viewport", () => {
            this._fitMode = true;
            this._applyZoomAndMode();
        });
        fitButton.dataset.imageAction = "fit";

        const actualSizeButton = buildToolbarButton(
            documentObject,
            "100%",
            "Show image at 100% actual size",
            () => {
                this._fitMode = false;
                this._zoomPercent = 100;
                this._applyZoomAndMode();
            }
        );
        actualSizeButton.dataset.imageAction = "actual-size";

        const checkerboardButton = buildToolbarButton(
            documentObject,
            "Background",
            "Toggle checkerboard background",
            () => {
                this._checkerboard = !this._checkerboard;
                checkerboardButton.setAttribute("aria-pressed", String(this._checkerboard));
                checkerboardButton.classList.toggle("is-active", this._checkerboard);
                this._applyZoomAndMode();
            }
        );
        checkerboardButton.dataset.imageAction = "toggle-checkerboard";
        checkerboardButton.setAttribute("aria-pressed", String(this._checkerboard));
        checkerboardButton.classList.toggle("is-active", this._checkerboard);

        zoomControls.append(
            zoomOutButton,
            zoomReadout,
            zoomInButton,
            fitButton,
            actualSizeButton,
            checkerboardButton
        );

        const metaControls = documentObject.createElement("div");
        metaControls.className = "image-viewer-toolbar-group image-viewer-meta-group";

        const dimensions = documentObject.createElement("span");
        dimensions.className = "image-viewer-meta skit-tabular";
        dimensions.textContent = formatFileSize(context.file.sizeBytes);
        this._dimensionsNode = dimensions;
        metaControls.appendChild(dimensions);

        if (typeof context.openExternally === "function") {
            const openExternalButton = buildToolbarButton(
                documentObject,
                "Open externally",
                "Open image in default application",
                () => {
                    void this._handleOpenExternally(context);
                }
            );
            openExternalButton.classList.add("btn-primary");
            openExternalButton.dataset.imageAction = "open-external";
            metaControls.appendChild(openExternalButton);
        }

        if (signal && typeof signal.addEventListener === "function") {
            signal.addEventListener(
                "abort",
                () => {
                    zoomOutButton.disabled = true;
                    zoomInButton.disabled = true;
                },
                { once: true }
            );
        }

        toolbar.append(zoomControls, metaControls);
        return toolbar;
    }

    _clearSignalCleanup() {
        if (typeof this._signalCleanup === "function") {
            this._signalCleanup();
        }
        this._signalCleanup = null;
    }

    _disposeInstance() {
        this._disposed = true;
        this._renderGeneration += 1;
        this._clearSignalCleanup();
        if (this._uiAbort !== null) {
            this._uiAbort.abort();
            this._uiAbort = null;
        }
        if (this._imageElement !== null) {
            try {
                this._imageElement.removeAttribute("src");
            } catch {
                // Ignore attribute cleanup errors on detached nodes.
            }
            this._imageElement = null;
        }
        this._revokeBlobUrl();
        this._stageElement = null;
        this._dimensionsNode = null;
        this._statusNode = null;
        this._zoomReadoutNode = null;
        if (typeof this.replaceChildren === "function") {
            this.replaceChildren();
        }
        ACTIVE_IMAGE_VIEWERS.delete(this);
    }

    _ensureState() {
        if (typeof this._renderGeneration !== "number") {
            this._blobUrl = null;
            this._checkerboard = false;
            this._context = null;
            this._disposed = false;
            this._dimensionsNode = null;
            this._fitMode = true;
            this._imageElement = null;
            this._naturalHeight = 0;
            this._naturalWidth = 0;
            this._renderGeneration = 0;
            this._signalCleanup = null;
            this._stageElement = null;
            this._statusNode = null;
            this._uiAbort = null;
            this._zoomReadoutNode = null;
            this._zoomPercent = 100;
        }
    }

    async _handleOpenExternally(context) {
        if (this._disposed || typeof context.openExternally !== "function") {
            return;
        }
        try {
            await context.openExternally();
        } catch (error) {
            if (!this._disposed) {
                this._showStatus(
                    error instanceof Error ? error.message : "Unable to open image externally."
                );
            }
        }
    }

    async _renderCurrentContext() {
        const context = this._context;
        if (this._disposed || context === null || !context.file) {
            return;
        }
        this._renderGeneration += 1;
        const generation = this._renderGeneration;
        if (this._uiAbort !== null) {
            this._uiAbort.abort();
        }
        this._uiAbort = new AbortController();
        const uiSignal = this._uiAbort.signal;
        this._revokeBlobUrl();

        const documentObject = this.ownerDocument ?? globalThis.document;
        const shell = documentObject.createElement("section");
        shell.className = "image-viewer-shell";
        shell.dataset.relativePath = context.file.relativePath;

        const toolbar = this._buildToolbar(documentObject, context, uiSignal);
        const statusBanner = documentObject.createElement("div");
        statusBanner.className = "image-viewer-status";
        statusBanner.setAttribute("role", "alert");
        statusBanner.hidden = true;
        this._statusNode = statusBanner;

        const stage = documentObject.createElement("div");
        stage.className = "image-viewer-stage";
        stage.dataset.fitMode = "fit";
        stage.dataset.checkerboard = this._checkerboard ? "true" : "false";
        this._stageElement = stage;

        const image = documentObject.createElement("img");
        image.className = "image-viewer-img image-viewer-img-fit";
        image.alt = context.file.fileName || context.file.relativePath;
        image.decoding = "async";
        this._imageElement = image;

        image.addEventListener(
            "load",
            () => {
                if (this._disposed || this._renderGeneration !== generation) {
                    return;
                }
                this._naturalWidth = Number(image.naturalWidth) || 0;
                this._naturalHeight = Number(image.naturalHeight) || 0;
                this._updateDimensionsMetadata(context.file.sizeBytes);
                this._applyZoomAndMode();
            },
            { signal: uiSignal }
        );
        image.addEventListener(
            "error",
            () => {
                if (this._disposed || this._renderGeneration !== generation) {
                    return;
                }
                this._showStatus("Unable to decode or display this image file.");
            },
            { signal: uiSignal }
        );
        stage.addEventListener(
            "dblclick",
            () => {
                this._fitMode = !this._fitMode;
                if (!this._fitMode) {
                    this._zoomPercent = 100;
                }
                this._applyZoomAndMode();
            },
            { signal: uiSignal }
        );
        stage.addEventListener(
            "wheel",
            (event) => {
                if (!event.ctrlKey && !event.metaKey) {
                    return;
                }
                event.preventDefault?.();
                const delta = event.deltaY < 0 ? ZOOM_STEP_PERCENT : -ZOOM_STEP_PERCENT;
                this._stepZoom(delta);
            },
            { passive: false, signal: uiSignal }
        );

        stage.appendChild(image);
        shell.append(toolbar, statusBanner, stage);
        this.replaceChildren(shell);

        const resolvedUrl = await this._resolveImageSourceUrl(context, generation);
        if (this._disposed || this._renderGeneration !== generation) {
            return;
        }
        if (resolvedUrl === null) {
            this._showStatus("Unable to load image file from vault.");
            return;
        }
        image.src = resolvedUrl;
        this._applyZoomAndMode();
    }

    async _resolveImageSourceUrl(context, generation) {
        const relativePath = context.file.relativePath;
        if (typeof context.transport?.resolveVaultFileUrl === "function") {
            const directUrl = context.transport.resolveVaultFileUrl(relativePath);
            if (typeof directUrl === "string" && directUrl.length > 0) {
                return directUrl;
            }
        }
        if (typeof context.transport?.readVaultFileBase64 !== "function") {
            return null;
        }
        try {
            const binaryFile = await context.transport.readVaultFileBase64(relativePath);
            if (this._disposed || this._renderGeneration !== generation) {
                return null;
            }
            const mimeType = resolveImageMimeType(relativePath, binaryFile?.mimeType ?? null);
            const bytes = decodeBase64Bytes(binaryFile?.base64Content ?? "");
            if (typeof Blob === "function" && typeof URL?.createObjectURL === "function") {
                const blobUrl = URL.createObjectURL(new Blob([bytes], { type: mimeType }));
                this._blobUrl = blobUrl;
                return blobUrl;
            }
            return `data:${mimeType};base64,${String(binaryFile?.base64Content ?? "")}`;
        } catch (error) {
            if (!this._disposed && this._renderGeneration === generation) {
                this._showStatus(
                    error instanceof Error ? error.message : "Failed to read image data."
                );
            }
            return null;
        }
    }

    _revokeBlobUrl() {
        if (this._blobUrl !== null) {
            try {
                URL.revokeObjectURL(this._blobUrl);
            } catch {
                // Ignore mock environments without object URL tracking.
            }
            this._blobUrl = null;
        }
    }

    _showStatus(message) {
        if (this._statusNode === null) {
            return;
        }
        if (typeof message === "string" && message.length > 0) {
            this._statusNode.textContent = message;
            this._statusNode.hidden = false;
        } else {
            this._statusNode.textContent = "";
            this._statusNode.hidden = true;
        }
    }

    _stepZoom(deltaPercent) {
        const basePercent = this._fitMode ? 100 : this._zoomPercent;
        this._fitMode = false;
        this._zoomPercent = Math.min(
            MAX_ZOOM_PERCENT,
            Math.max(MIN_ZOOM_PERCENT, basePercent + deltaPercent)
        );
        this._applyZoomAndMode();
    }

    _updateDimensionsMetadata(sizeBytes) {
        if (this._dimensionsNode === null) {
            return;
        }
        const sizeLabel = formatFileSize(sizeBytes);
        if (this._naturalWidth > 0 && this._naturalHeight > 0) {
            this._dimensionsNode.textContent = `${this._naturalWidth} × ${this._naturalHeight} px · ${sizeLabel}`;
        } else {
            this._dimensionsNode.textContent = sizeLabel;
        }
    }
}

/**
 * Releases all active `<stratomicon-image-viewer>` instances on plugin unload.
 */
export function disposePluginRuntime() {
    for (const viewer of [...ACTIVE_IMAGE_VIEWERS]) {
        viewer._disposeInstance();
    }
    ACTIVE_IMAGE_VIEWERS.clear();
}

/**
 * Releases idle image Blob URLs when the host trims memory.
 */
export function trimPluginMemory() {
    for (const viewer of ACTIVE_IMAGE_VIEWERS) {
        viewer._revokeBlobUrl();
    }
}

function buildToolbarButton(documentObject, label, title, onClick) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = "btn btn-xs image-viewer-btn";
    button.textContent = label;
    button.title = title;
    button.setAttribute("aria-label", title);
    button.addEventListener("click", onClick);
    return button;
}

function decodeBase64Bytes(base64Content) {
    const normalized = String(base64Content ?? "").replace(/\s+/g, "");
    if (typeof globalThis.atob === "function") {
        const binary = globalThis.atob(normalized);
        const bytes = new Uint8Array(binary.length);
        for (let index = 0; index < binary.length; index += 1) {
            bytes[index] = binary.charCodeAt(index);
        }
        return bytes;
    }
    if (typeof globalThis.Buffer === "function") {
        return new Uint8Array(globalThis.Buffer.from(normalized, "base64"));
    }
    return new Uint8Array(0);
}

function formatFileSize(rawBytes) {
    const bytes = Number.isFinite(rawBytes) && rawBytes >= 0 ? rawBytes : 0;
    if (bytes < 1024) {
        return `${Math.round(bytes)} B`;
    }
    if (bytes < 1024 * 1024) {
        return `${(bytes / 1024).toFixed(1)} KB`;
    }
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function resolveImageMimeType(relativePath, explicitMimeType) {
    if (typeof explicitMimeType === "string" && explicitMimeType.startsWith("image/")) {
        return explicitMimeType;
    }
    const dotIndex = String(relativePath ?? "").lastIndexOf(".");
    const extension = dotIndex >= 0 ? relativePath.slice(dotIndex + 1).toLowerCase() : "";
    return MIME_TYPE_BY_EXTENSION[extension] ?? "application/octet-stream";
}

if (
    typeof globalThis.customElements?.define === "function" &&
    !globalThis.customElements.get("stratomicon-image-viewer")
) {
    globalThis.customElements.define("stratomicon-image-viewer", StratomiconImageViewer);
}
