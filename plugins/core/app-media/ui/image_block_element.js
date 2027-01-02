// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * `<stratomicon-image-block>` `.nom` `block_handler` Web Component for optional Core `app-media`
 * (`app-media::image`).
 * Renders a Canonical Framed Block Card in Display/Edit resting mode (with double-click to open in
 * Display mode, `Ctrl/Meta+Click` new-window `Open`, and public `trimMemory()`) and an inline editor
 * with searchable existing-vault image picker, default-omitting canonical AST updates, and
 * lossless `NOM-EXT-001` unknown-field preservation.
 */

import { createManagedImageLoader } from "./image_source_loader.js";
import {
    MAX_FIELD_SCALARS,
    PREVIEW_SYNC_DEBOUNCE_MS,
    bindBlockAbortCleanup,
    buildBlockEnumSelect,
    buildBlockRestingHeader,
    buildBlockTextFieldControl,
    buildEmbeddedOpenButton,
    buildVaultMediaPickerSection,
    getBlockFieldValue,
    isSameInlineEditSession,
    normalizeBlockEnum,
    setBlockFieldValue,
} from "./media_block_shared.js";
import {
    BLOCK_ALIGN_VALUES,
    BLOCK_BACKDROP_VALUES,
    BLOCK_WIDTH_VALUES,
    collectVaultImageFiles,
    extractFileName,
    extractLowercaseExtension,
    isSafeVaultImagePath,
    isValidNomStringScalar,
} from "./media_model.js";

export const IMAGE_BLOCK_TAG_NAME = "stratomicon-image-block";

const MAX_SVG_PREVIEW_BYTES = 4 * 1024 * 1024;

/** @type {WeakMap<HTMLElement, ImageBlockHostState>} */
const BLOCK_STATES = new WeakMap();

/** @type {Readonly<ShellPluginApi> | null} */
let activeShellHandle = null;

/**
 * @typedef {{
 *   abortCleanup: (() => void) | null,
 *   copyFeedbackTimerId: ReturnType<typeof setTimeout> | null,
 *   disposed: boolean,
 *   editorBlock: NomBlock | null,
 *   generation: number,
 *   loader: { dispose: () => void, load?: (source: string) => void, trimMemory?: () => void } | null,
 *   pickerDebounceTimerId: ReturnType<typeof setTimeout> | null,
 *   pluginContext: NomPluginContext | null,
 *   previewDebounceTimerId: ReturnType<typeof setTimeout> | null,
 * }} ImageBlockHostState
 */

/**
 * Registers the active Shell API so resting `app-media::image` blocks route `Open` via Shell file handling.
 * @param {Readonly<ShellPluginApi> | null} shellApi Active Shell API or `null` on teardown.
 */
export function setBlockActiveShellHandle(shellApi) {
    activeShellHandle = shellApi ?? null;
}

/**
 * Registers `<stratomicon-image-block>` idempotently in `globalObject.customElements`.
 * @param {StratomiconGlobalObject} [globalObject] Target window or test global scope.
 */
export function registerImageBlockElement(globalObject = globalThis) {
    const registry = globalObject?.customElements;
    const rawBaseElement = globalObject?.HTMLElement ?? globalThis?.HTMLElement;
    if (!registry || typeof registry.define !== "function" || typeof rawBaseElement !== "function") {
        return;
    }
    if (typeof registry.get === "function" && registry.get(IMAGE_BLOCK_TAG_NAME)) {
        return;
    }
    const BaseElement = /** @type {typeof HTMLElement} */ (/** @type {unknown} */ (rawBaseElement));

    class StratomiconImageBlock extends BaseElement {
        disconnectedCallback() {
            disposeBlockHost(this);
        }

        /**
         * Receives initial frozen plugin + `.nom` context from `mountNomPluginElement`.
         * @param {NomPluginContext} pluginContext Scoped `.nom` block context.
         */
        setPluginContext(pluginContext) {
            if (!pluginContext || pluginContext.signal?.aborted) {
                disposeBlockHost(this);
                return;
            }
            const state = getOrCreateBlockState(this);
            state.disposed = false;
            state.pluginContext = pluginContext;
            bindBlockAbortCleanup(this, state, pluginContext.signal ?? null, disposeBlockHost);
            renderBlockHost(this, state);
        }

        /**
         * Reclaims active image/thumbnail buffers while preserving block markup.
         */
        trimMemory() {
            BLOCK_STATES.get(this)?.loader?.trimMemory?.();
        }

        /**
         * Handles incremental `.nom` context updates without losing active inline editor focus.
         * @param {Readonly<NomHandlerViewContext>} nextNomContext Updated `.nom` context.
         */
        updateNomContext(nextNomContext) {
            const state = getOrCreateBlockState(this);
            if (!state.pluginContext) {
                return;
            }
            const previousNom = state.pluginContext.nom;
            state.disposed = false;
            state.pluginContext = Object.freeze({
                ...state.pluginContext,
                nom: nextNomContext,
            });
            if (
                isSameInlineEditSession(state, previousNom, nextNomContext) ||
                isSameRestingImageSession(previousNom, nextNomContext)
            ) {
                return;
            }
            renderBlockHost(this, state);
        }
    }

    registry.define(IMAGE_BLOCK_TAG_NAME, StratomiconImageBlock);
}

/**
 * Builds the inline Edit view with existing vault image picker, field controls, and live safe
 * `<img>` preview while omitting ruleset defaults and preserving `NOM-EXT-001` unknown fields.
 * @param {Document} documentObject DOM factory.
 * @param {NomBlock} block Mutable block AST node.
 * @param {ImageBlockHostState} state Per-host state.
 * @param {number} renderGeneration Monotonic render token.
 * @returns {HTMLDivElement}
 */
function buildBlockEditorView(documentObject, block, state, renderGeneration) {
    const getNom = () => state.pluginContext?.nom;
    const getContext = () => state.pluginContext;
    const initialNom = getNom();
    const ui = getContext()?.ui ?? null;
    initialNom?.onRegisterCardChrome?.("default");
    initialNom?.onRegisterCommitMode?.("ctrl-enter");

    const fields = readImageBlockFields(block);

    const wrapper = documentObject.createElement("div");
    wrapper.className = "media-block-editor field-stack";

    const errorBanner = documentObject.createElement("div");
    errorBanner.className = "media-block-error-inline";
    errorBanner.setAttribute("role", "alert");
    errorBanner.hidden = true;

    const showInlineError = (message) => {
        errorBanner.textContent = message;
        errorBanner.hidden = message.length === 0;
    };

    const previewBox = documentObject.createElement("div");
    previewBox.className = "media-block-live-preview";
    const previewStage = documentObject.createElement("div");
    previewStage.className = "media-block-stage";
    previewStage.setAttribute("data-align", fields.align);
    previewStage.setAttribute("data-width", fields.width);
    previewStage.setAttribute("data-backdrop", fields.backdrop);
    const previewImg = documentObject.createElement("img");
    previewImg.className = "media-block-img";
    previewImg.alt = fields.alt || extractFileName(fields.src);
    previewImg.hidden = fields.src.trim().length === 0;
    const previewPlaceholder = documentObject.createElement("span");
    previewPlaceholder.className = "inline-placeholder";
    previewPlaceholder.textContent = "Select a vault image or enter its path to preview it here.";
    previewPlaceholder.hidden = fields.src.trim().length > 0;
    previewStage.append(previewImg, previewPlaceholder);
    previewBox.appendChild(previewStage);

    const previewLoader = createManagedImageLoader({
        files:
            /** @type {{ files?: Readonly<PluginFilesApi> | null } | null} */ (getContext())
                ?.files ?? null,
        globalObject: initialNom?.globalObject ?? globalThis,
        imageElement: previewImg,
        log: getContext()?.log ?? null,
        onError: () => {
            previewImg.hidden = true;
            previewPlaceholder.textContent = "Could not load image at this vault path.";
            previewPlaceholder.hidden = false;
        },
        onLoaded: () => {
            previewImg.hidden = false;
            previewPlaceholder.hidden = true;
        },
        scope: "lazy",
        signal: getContext()?.signal ?? null,
        skipProbe: true,
        transport: getContext()?.transport,
    });
    state.loader = previewLoader;

    const syncPreviewPathNow = (nextSourcePath) => {
        const trimmed = nextSourcePath.trim();
        if (trimmed.length === 0) {
            previewImg.hidden = true;
            previewPlaceholder.textContent =
                "Select a vault image or enter its path to preview it here.";
            previewPlaceholder.hidden = false;
            previewLoader.load("");
            return;
        }
        if (!isSafeVaultImagePath(trimmed)) {
            previewImg.hidden = true;
            previewPlaceholder.textContent = "Enter a valid vault-relative image path.";
            previewPlaceholder.hidden = false;
            previewLoader.load("");
            return;
        }
        previewPlaceholder.textContent = "Loading preview...";
        previewPlaceholder.hidden = false;
        previewLoader.load(trimmed);
    };

    const schedulePreviewPath = (nextSourcePath) => {
        clearPreviewTimer(state);
        state.previewDebounceTimerId = setTimeout(() => {
            state.previewDebounceTimerId = null;
            if (!state.disposed && state.generation === renderGeneration) {
                syncPreviewPathNow(nextSourcePath);
            }
        }, PREVIEW_SYNC_DEBOUNCE_MS);
    };

    const sourceRow = buildBlockTextFieldControl(documentObject, {
        label: "Vault image path",
        placeholder: "assets/images/diagram.png",
        ui,
        value: fields.src,
    });
    const altRow = buildBlockTextFieldControl(documentObject, {
        label: "Alt text",
        placeholder: "Concise image description",
        ui,
        value: fields.alt,
    });
    const captionRow = buildBlockTextFieldControl(documentObject, {
        label: "Caption",
        placeholder: "Optional caption shown below the image",
        ui,
        value: fields.caption,
    });

    const layoutRow = documentObject.createElement("div");
    layoutRow.className = "media-block-controls-grid";
    const alignSelect = buildBlockEnumSelect(
        documentObject,
        "Alignment",
        BLOCK_ALIGN_VALUES,
        fields.align,
        ui
    );
    const widthSelect = buildBlockEnumSelect(
        documentObject,
        "Width",
        BLOCK_WIDTH_VALUES,
        fields.width,
        ui
    );
    const backdropSelect = buildBlockEnumSelect(
        documentObject,
        "Backdrop",
        BLOCK_BACKDROP_VALUES,
        fields.backdrop,
        ui
    );
    layoutRow.append(alignSelect.group, widthSelect.group, backdropSelect.group);

    const notifyDraftChanged = () => {
        const nom = getNom();
        if (typeof nom?.onInputBlock === "function") {
            nom.onInputBlock(block);
        } else {
            nom?.onDirtyChange?.();
        }
    };

    const applySourceChange = (nextPath, programmatic = false) => {
        if (!isValidNomStringScalar(nextPath, MAX_FIELD_SCALARS)) {
            showInlineError("Image path must be 512 characters or fewer without control characters.");
            return;
        }
        showInlineError("");
        const normalized = nextPath.trim();
        setBlockFieldValue(block, "src", normalized, "quoted", { keepWhenEmpty: true });
        if (programmatic) {
            sourceRow.input.value = normalized;
            clearPreviewTimer(state);
            syncPreviewPathNow(normalized);
        } else {
            schedulePreviewPath(normalized);
        }
        previewImg.alt = altRow.input.value.trim() || extractFileName(normalized);
        notifyDraftChanged();
    };

    sourceRow.input.addEventListener("input", () => applySourceChange(sourceRow.input.value, false));
    altRow.input.addEventListener("input", () => {
        if (!isValidNomStringScalar(altRow.input.value, MAX_FIELD_SCALARS)) {
            showInlineError("Alt text must be 512 characters or fewer without control characters.");
            return;
        }
        showInlineError("");
        const trimmedAlt = altRow.input.value.trim();
        setBlockFieldValue(block, "alt", trimmedAlt, "quoted", { keepWhenEmpty: false });
        previewImg.alt = trimmedAlt || extractFileName(sourceRow.input.value.trim());
        notifyDraftChanged();
    });
    captionRow.input.addEventListener("input", () => {
        if (!isValidNomStringScalar(captionRow.input.value, MAX_FIELD_SCALARS)) {
            showInlineError("Caption must be 512 characters or fewer without control characters.");
            return;
        }
        showInlineError("");
        setBlockFieldValue(block, "caption", captionRow.input.value.trim(), "quoted", {
            keepWhenEmpty: false,
        });
        notifyDraftChanged();
    });
    alignSelect.select.addEventListener("change", () => {
        const value = normalizeBlockEnum(alignSelect.select.value, BLOCK_ALIGN_VALUES, "center");
        setBlockFieldValue(block, "align", value, "bare", { defaultValue: "center" });
        previewStage.setAttribute("data-align", value);
        notifyDraftChanged();
    });
    widthSelect.select.addEventListener("change", () => {
        const value = normalizeBlockEnum(widthSelect.select.value, BLOCK_WIDTH_VALUES, "auto");
        setBlockFieldValue(block, "width", value, "bare", { defaultValue: "auto" });
        previewStage.setAttribute("data-width", value);
        notifyDraftChanged();
    });
    backdropSelect.select.addEventListener("change", () => {
        const value = normalizeBlockEnum(backdropSelect.select.value, BLOCK_BACKDROP_VALUES, "auto");
        setBlockFieldValue(block, "backdrop", value, "bare", { defaultValue: "auto" });
        previewStage.setAttribute("data-backdrop", value);
        notifyDraftChanged();
    });

    const picker = buildVaultMediaPickerSection({
        clearPickerTimer: () => clearPickerTimer(state),
        collectEntries: collectVaultImageFiles,
        documentObject,
        emptyMatchesText: "No vault images match this filter.",
        emptyVaultText: "No images in this vault yet. Import images in Gallery.",
        filterAriaLabel: "Filter vault images",
        filterPlaceholder: "Filter vault images...",
        getPluginContext: getContext,
        listAriaLabel: "Vault images",
        nounPlural: "images",
        onSelectPath: (relativePath) => applySourceChange(relativePath, true),
        renderGeneration,
        setPickerTimer: (timerId) => {
            state.pickerDebounceTimerId = timerId;
        },
        state,
    });

    wrapper.addEventListener("keydown", (event) => {
        const keyboardEvent = /** @type {KeyboardEvent} */ (event);
        if (keyboardEvent.isComposing || keyboardEvent.keyCode === 229) {
            return;
        }
        if ((keyboardEvent.ctrlKey || keyboardEvent.metaKey) && keyboardEvent.key === "Enter") {
            keyboardEvent.preventDefault();
            getNom()?.onCommitInline?.();
        }
    });

    wrapper.append(
        sourceRow.group,
        picker.container,
        previewBox,
        altRow.group,
        captionRow.group,
        layoutRow,
        errorBanner
    );

    state.editorBlock = block;
    initialNom?.onRegisterFocusTarget?.(sourceRow.input);
    if (fields.src.trim().length > 0) {
        syncPreviewPathNow(fields.src);
    }
    return wrapper;
}

/**
 * Builds the Canonical Framed Block Card resting view for Display and Edit modes.
 * @param {Document} documentObject DOM factory.
 * @param {NomBlock} block Block AST node.
 * @param {ImageBlockHostState} state Per-host state.
 * @param {number} renderGeneration Monotonic render token.
 * @returns {HTMLDivElement}
 */
function buildBlockRestingView(documentObject, block, state, renderGeneration) {
    const pluginContext = state.pluginContext;
    const nom = pluginContext.nom;
    const isEmbedded = Boolean(nom.embedded);
    nom.onRegisterCardChrome?.(isEmbedded ? "default" : "framed");

    const fields = readImageBlockFields(block);
    const sourcePath = fields.src.trim();
    const altText = fields.alt.trim();
    const captionText = fields.caption.trim();

    const wrapper = documentObject.createElement("div");
    wrapper.className = isEmbedded
        ? "media-block-resting media-block-embedded"
        : "media-block-resting";
    if (isEmbedded) {
        wrapper.setAttribute("data-embedded", "true");
    } else {
        const header = buildBlockRestingHeader(documentObject, {
            activeShellHandle,
            clearCopyTimer: () => clearCopyTimer(state),
            copyLabel: "image path",
            emptyBadgeLabel: "Image",
            isSafePath: isSafeVaultImagePath,
            nom,
            openTitle: "Open image",
            renderGeneration,
            setCopyTimer: (timerId) => {
                state.copyFeedbackTimerId = timerId;
            },
            sourcePath,
            state,
        });
        wrapper.appendChild(header);
    }

    const stage = documentObject.createElement("div");
    stage.className = "media-block-stage";
    stage.setAttribute("data-align", fields.align);
    stage.setAttribute("data-width", fields.width);
    stage.setAttribute("data-backdrop", fields.backdrop);
    wrapper.appendChild(stage);

    if (isEmbedded) {
        const embeddedOpenButton = buildEmbeddedOpenButton(documentObject, {
            activeShellHandle,
            isSafePath: isSafeVaultImagePath,
            openTitle: "Open image",
            sourcePath,
        });
        if (embeddedOpenButton !== null) {
            wrapper.appendChild(embeddedOpenButton);
        }
    }

    if (sourcePath.length === 0) {
        const placeholder = documentObject.createElement("span");
        placeholder.className = "inline-placeholder";
        placeholder.textContent = nom.readOnly
            ? "No image selected"
            : "Click to select an image...";
        stage.appendChild(placeholder);
    } else if (!isSafeVaultImagePath(sourcePath)) {
        const notice = documentObject.createElement("div");
        notice.className = "media-block-missing";
        notice.setAttribute("role", "alert");
        notice.textContent = `Invalid vault image path: ${sourcePath}`;
        stage.appendChild(notice);
    } else {
        const image = documentObject.createElement("img");
        image.className = "media-block-img";
        image.alt = altText || extractFileName(sourcePath);
        image.loading = "lazy";
        image.decoding = "async";
        image.draggable = false;
        image.addEventListener("dblclick", (event) => {
            const currentNom = state.pluginContext?.nom;
            if (!currentNom?.readOnly || activeShellHandle === null) {
                return;
            }
            const mouseEvent = /** @type {MouseEvent} */ (event);
            mouseEvent.stopPropagation();
            const openOptions =
                mouseEvent.ctrlKey || mouseEvent.metaKey ? { newWindow: true } : undefined;
            void activeShellHandle.openVaultFile?.(sourcePath, openOptions);
        });
        stage.appendChild(image);

        const renderLoadError = (error) => {
            const notice = documentObject.createElement("div");
            notice.className = "media-block-missing";
            notice.setAttribute("role", "alert");
            const detail =
                typeof (/** @type {{ message?: unknown }} */ (error)?.message) === "string" &&
                /** @type {{ message: string }} */ (error).message.length > 0
                    ? /** @type {{ message: string }} */ (error).message
                    : `Image not found: ${sourcePath}`;
            notice.textContent = detail;
            stage.replaceChildren(notice);
        };

        const renderUnsupportedPreview = (detailText = "") => {
            const notice = documentObject.createElement("div");
            notice.className = "media-block-unsupported";
            notice.textContent =
                detailText.length > 0
                    ? detailText
                    : `Preview unavailable for ${extractFileName(sourcePath)}. Open file to view.`;
            stage.replaceChildren(notice);
        };

        const mountDirectImageLoader = (maxBase64Bytes) => {
            const loader = createManagedImageLoader({
                files:
                    /** @type {{ files?: Readonly<PluginFilesApi> | null }} */ (pluginContext)
                        .files ?? null,
                globalObject: nom.globalObject ?? globalThis,
                imageElement: image,
                log: pluginContext.log ?? null,
                maxBase64Bytes,
                onError: () => renderLoadError(null),
                scope: "lazy",
                signal: pluginContext.signal ?? null,
                skipProbe: true,
                transport: pluginContext.transport,
            });
            state.loader = loader;
            loader.load(sourcePath);
        };

        if (extractLowercaseExtension(sourcePath) === ".svg") {
            const previewsApi =
                /** @type {{ previews?: Readonly<PluginPreviewsApi> | null }} */ (pluginContext)
                    .previews ?? null;
            if (typeof previewsApi?.inspect === "function") {
                void previewsApi
                    .inspect({ target: { kind: "vault", relativePath: sourcePath } })
                    .then((preview) => {
                        if (
                            state.disposed ||
                            state.generation !== renderGeneration ||
                            pluginContext.signal?.aborted
                        ) {
                            return;
                        }
                        if (
                            typeof preview?.sizeBytes === "number" &&
                            Number.isFinite(preview.sizeBytes) &&
                            preview.sizeBytes > MAX_SVG_PREVIEW_BYTES
                        ) {
                            renderUnsupportedPreview(
                                `SVG preview skipped (> 4 MiB) for ${extractFileName(sourcePath)}. Open file to view.`
                            );
                            return;
                        }
                        mountDirectImageLoader(MAX_SVG_PREVIEW_BYTES);
                    })
                    .catch((error) => {
                        if (
                            state.disposed ||
                            state.generation !== renderGeneration ||
                            pluginContext.signal?.aborted
                        ) {
                            return;
                        }
                        renderLoadError(error);
                    });
            } else {
                mountDirectImageLoader(MAX_SVG_PREVIEW_BYTES);
            }
        } else if (typeof pluginContext.thumbnails?.bindImage === "function") {
            state.loader = pluginContext.thumbnails.bindImage(image, {
                lazy: true,
                onError: renderLoadError,
                onUnsupported: () => {
                    renderUnsupportedPreview();
                },
                preserveAnimation: true,
                signal: pluginContext.signal ?? null,
                size: "xl",
                target: { kind: "vault", relativePath: sourcePath },
            });
        } else {
            mountDirectImageLoader(undefined);
        }
    }

    if (captionText.length > 0) {
        const caption = documentObject.createElement("div");
        caption.className = "media-block-caption";
        caption.textContent = captionText;
        wrapper.appendChild(caption);
    }
    return wrapper;
}

/**
 * Clears any pending copy-feedback timeout on `state`.
 * @param {ImageBlockHostState} state Per-host state.
 */
function clearCopyTimer(state) {
    if (state.copyFeedbackTimerId !== null) {
        clearTimeout(state.copyFeedbackTimerId);
        state.copyFeedbackTimerId = null;
    }
}

/**
 * Clears any pending picker filter debounce timer on `state`.
 * @param {ImageBlockHostState} state Per-host state.
 */
function clearPickerTimer(state) {
    if (state.pickerDebounceTimerId !== null) {
        clearTimeout(state.pickerDebounceTimerId);
        state.pickerDebounceTimerId = null;
    }
}

/**
 * Clears any pending preview sync debounce timer on `state`.
 * @param {ImageBlockHostState} state Per-host state.
 */
function clearPreviewTimer(state) {
    if (state.previewDebounceTimerId !== null) {
        clearTimeout(state.previewDebounceTimerId);
        state.previewDebounceTimerId = null;
    }
}

/**
 * Disposes timers, abort listeners, and active image loaders for one `<stratomicon-image-block>` host.
 * @param {HTMLElement} host Custom element host.
 */
function disposeBlockHost(host) {
    const state = BLOCK_STATES.get(host);
    if (!state) {
        return;
    }
    state.disposed = true;
    state.editorBlock = null;
    state.generation += 1;
    clearCopyTimer(state);
    clearPickerTimer(state);
    clearPreviewTimer(state);
    if (state.loader !== null) {
        state.loader.dispose();
        state.loader = null;
    }
    if (typeof state.abortCleanup === "function") {
        state.abortCleanup();
        state.abortCleanup = null;
    }
}

/**
 * Returns or initializes the per-host state record in `BLOCK_STATES`.
 * @param {HTMLElement} host Custom element host.
 * @returns {ImageBlockHostState}
 */
function getOrCreateBlockState(host) {
    let state = BLOCK_STATES.get(host);
    if (!state) {
        state = {
            abortCleanup: null,
            copyFeedbackTimerId: null,
            disposed: false,
            editorBlock: null,
            generation: 0,
            loader: null,
            pickerDebounceTimerId: null,
            pluginContext: null,
            previewDebounceTimerId: null,
        };
        BLOCK_STATES.set(host, state);
    }
    return state;
}

/**
 * Returns true when an incoming `.nom` context update keeps the exact same non-empty resting
 * image block mounted (for example on a Display <-> Edit toggle) so the decoded `<img>` is not
 * detached and re-fetched.
 * @param {Readonly<NomHandlerViewContext>} previousNom Previous context.
 * @param {Readonly<NomHandlerViewContext>} nextNom Incoming context.
 * @returns {boolean}
 */
function isSameRestingImageSession(previousNom, nextNom) {
    if (
        !previousNom ||
        !nextNom ||
        previousNom.isEditing ||
        nextNom.isEditing ||
        Boolean(previousNom.embedded) !== Boolean(nextNom.embedded) ||
        !nextNom.block ||
        previousNom.block !== nextNom.block ||
        (previousNom.vaultEpoch ?? null) !== (nextNom.vaultEpoch ?? null)
    ) {
        return false;
    }
    return readImageBlockFields(nextNom.block).src.trim().length > 0;
}

/**
 * Extracts and normalizes all typed `app-media::image` block fields once for editor or resting views.
 * @param {NomBlock} block Block AST node.
 */
function readImageBlockFields(block) {
    return {
        align: normalizeBlockEnum(
            getBlockFieldValue(block, "align", "center"),
            BLOCK_ALIGN_VALUES,
            "center"
        ),
        alt: getBlockFieldValue(block, "alt", ""),
        backdrop: normalizeBlockEnum(
            getBlockFieldValue(block, "backdrop", "auto"),
            BLOCK_BACKDROP_VALUES,
            "auto"
        ),
        caption: getBlockFieldValue(block, "caption", ""),
        src: getBlockFieldValue(block, "src", ""),
        width: normalizeBlockEnum(
            getBlockFieldValue(block, "width", "auto"),
            BLOCK_WIDTH_VALUES,
            "auto"
        ),
    };
}

/**
 * Renders either the resting Framed Block Card or the inline editor for `host`.
 * @param {HTMLElement} host Custom element host.
 * @param {ImageBlockHostState} state Per-host state.
 */
function renderBlockHost(host, state) {
    clearCopyTimer(state);
    clearPickerTimer(state);
    clearPreviewTimer(state);
    if (state.loader !== null) {
        state.loader.dispose();
        state.loader = null;
    }
    state.editorBlock = null;
    state.generation += 1;
    const renderGeneration = state.generation;
    const block = state.pluginContext?.nom?.block ?? null;
    if (!block) {
        host.replaceChildren();
        return;
    }
    const documentObject = host.ownerDocument;
    if (state.pluginContext.nom.isEditing && !state.pluginContext.nom.readOnly) {
        host.replaceChildren(buildBlockEditorView(documentObject, block, state, renderGeneration));
        return;
    }
    host.replaceChildren(buildBlockRestingView(documentObject, block, state, renderGeneration));
}
