// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * `<stratomicon-image-block>` `.nom` `block_handler` Web Component for `app-images`.
 * Renders a Canonical Framed Block Card in Display/Edit resting mode and an inline editor
 * with searchable vault image picker, drag-and-drop/paste binary import, default-omitting
 * canonical AST updates, and lossless `NOM-EXT-001` unknown-field preservation.
 */

import {
    APP_IMAGES_WINDOW_TYPE_ID,
    BLOCK_ALIGN_VALUES,
    BLOCK_BACKDROP_VALUES,
    BLOCK_WIDTH_VALUES,
    DEFAULT_IMAGE_PREFERENCES,
    MAX_VAULT_BINARY_BYTES,
    buildPastedImageFileName,
    buildUniqueImportTargetPath,
    collectVaultImageFiles,
    encodeUint8ArrayToBase64,
    extractClipboardImageFiles,
    extractFileName,
    formatByteSize,
    getImageFormatBadge,
    isEditableEventTarget,
    isSafeVaultImagePath,
    isValidNomStringScalar,
    readPluginPreferences,
    resolveSupportedImageExtension,
} from "./image_model.js";
import { createManagedImageLoader } from "./image_source_loader.js";

export const IMAGE_BLOCK_TAG_NAME = "stratomicon-image-block";

const COPY_FEEDBACK_MS = 1500;
const MAX_FIELD_SCALARS = 512;
const MAX_PICKER_VISIBLE_ITEMS = 60;
const PICKER_FILTER_DEBOUNCE_MS = 100;
const PREVIEW_SYNC_DEBOUNCE_MS = 160;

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
 *   loader: ReturnType<typeof createManagedImageLoader> | null,
 *   pickerDebounceTimerId: ReturnType<typeof setTimeout> | null,
 *   pluginContext: NomPluginContext | null,
 *   previewDebounceTimerId: ReturnType<typeof setTimeout> | null,
 * }} ImageBlockHostState
 */

/**
 * Registers the active Shell API so resting `image` blocks can open images in the Images workspace.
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
            const state = getOrCreateBlockState(this);
            state.disposed = false;
            state.pluginContext = pluginContext;
            bindAbortCleanup(this, state, pluginContext.signal ?? null);
            renderBlockHost(this, state);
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
            if (isSameInlineEditSession(state, previousNom, nextNomContext)) {
                return;
            }
            renderBlockHost(this, state);
        }
    }

    registry.define(IMAGE_BLOCK_TAG_NAME, StratomiconImageBlock);
}

/**
 * Binds `AbortSignal` cleanup for a mounted `<stratomicon-image-block>` host.
 * @param {HTMLElement} host Custom element host.
 * @param {ImageBlockHostState} state Per-host state.
 * @param {AbortSignal | null} signal Per-mount abort signal.
 */
function bindAbortCleanup(host, state, signal) {
    if (typeof state.abortCleanup === "function") {
        state.abortCleanup();
        state.abortCleanup = null;
    }
    if (!signal || typeof signal.addEventListener !== "function") {
        return;
    }
    if (signal.aborted) {
        disposeBlockHost(host);
        return;
    }
    const onAbort = () => disposeBlockHost(host);
    signal.addEventListener("abort", onAbort, { once: true });
    state.abortCleanup = () => signal.removeEventListener("abort", onAbort);
}

/**
 * Builds the inline Edit view with vault image picker, paste/drop binary import, field controls,
 * and live safe `<img>` preview while omitting ruleset defaults and preserving `NOM-EXT-001` fields.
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
    initialNom?.onRegisterCardChrome?.("default");
    initialNom?.onRegisterCommitMode?.("ctrl-enter");

    const fields = readImageBlockFields(block);

    const wrapper = documentObject.createElement("div");
    wrapper.className = "image-block-editor field-stack";

    const errorBanner = documentObject.createElement("div");
    errorBanner.className = "image-block-error-inline";
    errorBanner.setAttribute("role", "alert");
    errorBanner.hidden = true;

    const showInlineError = (message) => {
        errorBanner.textContent = message;
        errorBanner.hidden = message.length === 0;
    };

    const previewBox = documentObject.createElement("div");
    previewBox.className = "image-block-live-preview";
    const previewStage = documentObject.createElement("div");
    previewStage.className = "image-block-stage";
    previewStage.setAttribute("data-align", fields.align);
    previewStage.setAttribute("data-width", fields.width);
    previewStage.setAttribute("data-backdrop", fields.backdrop);
    const previewImg = documentObject.createElement("img");
    previewImg.className = "image-block-img";
    previewImg.alt = fields.alt || extractFileName(fields.src);
    previewImg.hidden = fields.src.trim().length === 0;
    const previewPlaceholder = documentObject.createElement("span");
    previewPlaceholder.className = "inline-placeholder";
    previewPlaceholder.textContent = "Select, drop, or paste an image to preview it here.";
    previewPlaceholder.hidden = fields.src.trim().length > 0;
    previewStage.append(previewImg, previewPlaceholder);
    previewBox.appendChild(previewStage);

    const previewLoader = createManagedImageLoader({
        globalObject: initialNom?.globalObject ?? globalThis,
        imageElement: previewImg,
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
        transport: getContext()?.transport,
    });
    state.loader = previewLoader;

    const syncPreviewPathNow = (nextSourcePath) => {
        const trimmed = nextSourcePath.trim();
        if (trimmed.length === 0) {
            previewImg.hidden = true;
            previewPlaceholder.textContent = "Select, drop, or paste an image to preview it here.";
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

    const sourceRow = buildTextFieldControl(documentObject, {
        label: "Vault image path",
        placeholder: "assets/images/diagram.png",
        value: fields.src,
    });
    const altRow = buildTextFieldControl(documentObject, {
        label: "Alt text",
        placeholder: "Concise image description",
        value: fields.alt,
    });
    const captionRow = buildTextFieldControl(documentObject, {
        label: "Caption",
        placeholder: "Optional caption shown below the image",
        value: fields.caption,
    });

    const layoutRow = documentObject.createElement("div");
    layoutRow.className = "image-block-controls-grid";
    const alignSelect = buildEnumSelect(documentObject, "Alignment", BLOCK_ALIGN_VALUES, fields.align);
    const widthSelect = buildEnumSelect(documentObject, "Width", BLOCK_WIDTH_VALUES, fields.width);
    const backdropSelect = buildEnumSelect(
        documentObject,
        "Backdrop",
        BLOCK_BACKDROP_VALUES,
        fields.backdrop
    );
    layoutRow.append(alignSelect.group, widthSelect.group, backdropSelect.group);

    // Inline edits mark the draft dirty without triggering immediate exit-and-save (`onMutateBlock`).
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
        const value = normalizeEnum(alignSelect.select.value, BLOCK_ALIGN_VALUES, "center");
        setBlockFieldValue(block, "align", value, "bare", { defaultValue: "center" });
        previewStage.setAttribute("data-align", value);
        notifyDraftChanged();
    });
    widthSelect.select.addEventListener("change", () => {
        const value = normalizeEnum(widthSelect.select.value, BLOCK_WIDTH_VALUES, "auto");
        setBlockFieldValue(block, "width", value, "bare", { defaultValue: "auto" });
        previewStage.setAttribute("data-width", value);
        notifyDraftChanged();
    });
    backdropSelect.select.addEventListener("change", () => {
        const value = normalizeEnum(backdropSelect.select.value, BLOCK_BACKDROP_VALUES, "auto");
        setBlockFieldValue(block, "backdrop", value, "bare", { defaultValue: "auto" });
        previewStage.setAttribute("data-backdrop", value);
        notifyDraftChanged();
    });

    const picker = buildVaultImagePickerSection({
        documentObject,
        getPluginContext: getContext,
        onError: showInlineError,
        onSelectPath: (relativePath) => applySourceChange(relativePath, true),
        renderGeneration,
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

    wrapper.addEventListener("paste", (event) => {
        const clipboardEvent = /** @type {ClipboardEvent} */ (event);
        if (
            isEditableEventTarget(clipboardEvent.target) &&
            clipboardEvent.target !== sourceRow.input
        ) {
            const plainText = clipboardEvent.clipboardData?.getData?.("text/plain") ?? "";
            if (plainText.length > 0) {
                return;
            }
        }
        const imageFile = extractClipboardImageFiles(clipboardEvent)[0] ?? null;
        if (imageFile === null) {
            return;
        }
        clipboardEvent.preventDefault();
        void importBrowserImageFileForBlock({
            file: imageFile,
            getPluginContext: getContext,
            onError: showInlineError,
            onImported: (relativePath) => {
                applySourceChange(relativePath, true);
                void picker.refreshList();
            },
            renderGeneration,
            state,
        });
    });

    wrapper.addEventListener("dragover", (event) => {
        const dragEvent = /** @type {DragEvent} */ (event);
        const types = Array.from(dragEvent.dataTransfer?.types ?? []);
        const hasFiles =
            types.length === 0
                ? (dragEvent.dataTransfer?.files?.length ?? 0) > 0
                : types.includes("Files");
        if (!hasFiles) {
            return;
        }
        dragEvent.preventDefault();
        wrapper.classList?.add("app-images-drop-active");
    });
    wrapper.addEventListener("dragleave", (event) => {
        const dragEvent = /** @type {DragEvent} */ (event);
        const related = /** @type {Node | null} */ (dragEvent.relatedTarget ?? null);
        if (related && typeof wrapper.contains === "function" && wrapper.contains(related)) {
            return;
        }
        wrapper.classList?.remove("app-images-drop-active");
    });
    wrapper.addEventListener("drop", (event) => {
        const dragEvent = /** @type {DragEvent} */ (event);
        const droppedFiles = Array.from(dragEvent.dataTransfer?.files ?? []);
        wrapper.classList?.remove("app-images-drop-active");
        if (droppedFiles.length === 0) {
            return;
        }
        dragEvent.preventDefault();
        const imageFile =
            droppedFiles.find((entry) => resolveSupportedImageExtension(entry) !== null) ?? null;
        if (imageFile === null) {
            showInlineError("Drop a supported image file to embed it in this block.");
            return;
        }
        void importBrowserImageFileForBlock({
            file: imageFile,
            getPluginContext: getContext,
            onError: showInlineError,
            onImported: (relativePath) => {
                applySourceChange(relativePath, true);
                void picker.refreshList();
            },
            renderGeneration,
            state,
        });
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
    nom.onRegisterCardChrome?.("framed");

    const fields = readImageBlockFields(block);
    const sourcePath = fields.src.trim();
    const altText = fields.alt.trim();
    const captionText = fields.caption.trim();

    const wrapper = documentObject.createElement("div");
    wrapper.className = "image-block-resting";

    const header = buildRestingHeader(documentObject, sourcePath, nom, state, renderGeneration);
    wrapper.appendChild(header);

    const stage = documentObject.createElement("div");
    stage.className = "image-block-stage";
    stage.setAttribute("data-align", fields.align);
    stage.setAttribute("data-width", fields.width);
    stage.setAttribute("data-backdrop", fields.backdrop);
    wrapper.appendChild(stage);

    if (sourcePath.length === 0) {
        const placeholder = documentObject.createElement("span");
        placeholder.className = "inline-placeholder";
        placeholder.textContent = nom.readOnly
            ? "No image selected"
            : "Click to select, drop, or paste an image...";
        stage.appendChild(placeholder);
    } else if (!isSafeVaultImagePath(sourcePath)) {
        const notice = documentObject.createElement("div");
        notice.className = "image-block-missing";
        notice.setAttribute("role", "alert");
        notice.textContent = `Invalid vault image path: ${sourcePath}`;
        stage.appendChild(notice);
    } else {
        const image = documentObject.createElement("img");
        image.className = "image-block-img";
        image.alt = altText || extractFileName(sourcePath);
        image.loading = "lazy";
        image.decoding = "async";
        image.draggable = false;
        stage.appendChild(image);

        const loader = createManagedImageLoader({
            globalObject: nom.globalObject ?? globalThis,
            imageElement: image,
            onError: () => {
                const notice = documentObject.createElement("div");
                notice.className = "image-block-missing";
                notice.setAttribute("role", "alert");
                notice.textContent = `Image not found: ${sourcePath}`;
                stage.replaceChildren(notice);
            },
            scope: "lazy",
            transport: pluginContext.transport,
        });
        state.loader = loader;
        loader.load(sourcePath);
    }

    if (captionText.length > 0) {
        const caption = documentObject.createElement("div");
        caption.className = "image-block-caption";
        caption.textContent = captionText;
        wrapper.appendChild(caption);
    }
    return wrapper;
}

/**
 * Builds one select dropdown group for an enum field (`align`, `width`, `backdrop`).
 * @param {Document} documentObject DOM factory.
 * @param {string} label Field label.
 * @param {ReadonlyArray<string>} values Allowed enum values.
 * @param {string} currentValue Initial value.
 * @returns {{ group: HTMLDivElement, select: HTMLSelectElement }}
 */
function buildEnumSelect(documentObject, label, values, currentValue) {
    const group = documentObject.createElement("div");
    group.className = "image-block-field-group";
    const labelElement = documentObject.createElement("label");
    labelElement.className = "image-block-field-label";
    labelElement.textContent = label;
    const select = documentObject.createElement("select");
    select.className = "select-input";
    select.setAttribute("aria-label", label);
    for (const value of values) {
        const optionElement = documentObject.createElement("option");
        optionElement.value = value;
        optionElement.textContent = value.charAt(0).toUpperCase() + value.slice(1);
        select.appendChild(optionElement);
    }
    select.value = currentValue;
    group.append(labelElement, select);
    return { group, select };
}

/**
 * Builds the framed header bar with format label, `Open` button, and optional `Copy path` button.
 * @param {Document} documentObject DOM factory.
 * @param {string} sourcePath Vault-relative image path.
 * @param {NomHandlerViewContext} nom Block view context.
 * @param {ImageBlockHostState} state Per-host state.
 * @param {number} renderGeneration Monotonic render token.
 * @returns {HTMLDivElement}
 */
function buildRestingHeader(documentObject, sourcePath, nom, state, renderGeneration) {
    const header = documentObject.createElement("div");
    header.className = "image-block-header";

    const badge = documentObject.createElement("span");
    badge.className = "image-block-label";
    badge.textContent =
        sourcePath.length > 0
            ? `${getImageFormatBadge(sourcePath)} · ${extractFileName(sourcePath)}`
            : "Image";
    header.appendChild(badge);

    const actions = documentObject.createElement("div");
    actions.className = "image-block-header-actions";

    if (sourcePath.length > 0 && activeShellHandle !== null && isSafeVaultImagePath(sourcePath)) {
        const openButton = documentObject.createElement("button");
        openButton.type = "button";
        openButton.className = "btn btn-xs btn-ghost image-block-action-btn";
        openButton.textContent = "Open";
        openButton.title = "Open image in Images workspace";
        openButton.addEventListener("mousedown", (event) => {
            event.preventDefault();
            event.stopPropagation();
        });
        openButton.addEventListener("click", (event) => {
            event.stopPropagation();
            if (typeof activeShellHandle?.spawnWindow === "function") {
                activeShellHandle.spawnWindow(APP_IMAGES_WINDOW_TYPE_ID, {
                    launchParams: { mode: "lightbox", relativePath: sourcePath },
                });
            } else {
                activeShellHandle?.openVaultFile?.(sourcePath);
            }
        });
        actions.appendChild(openButton);
    }

    if (typeof nom.onCopyText === "function" && sourcePath.length > 0) {
        const copyButton = documentObject.createElement("button");
        copyButton.type = "button";
        copyButton.className = "btn btn-xs btn-ghost image-block-action-btn";
        copyButton.textContent = "Copy path";
        copyButton.addEventListener("mousedown", (event) => {
            event.preventDefault();
            event.stopPropagation();
        });
        copyButton.addEventListener("click", (event) => {
            event.stopPropagation();
            void Promise.resolve(nom.onCopyText?.(sourcePath, "image path")).then((copied) => {
                if (!copied || state.disposed || state.generation !== renderGeneration) {
                    return;
                }
                copyButton.textContent = "Copied";
                clearCopyTimer(state);
                state.copyFeedbackTimerId = setTimeout(() => {
                    state.copyFeedbackTimerId = null;
                    if (!state.disposed && state.generation === renderGeneration) {
                        copyButton.textContent = "Copy path";
                    }
                }, COPY_FEEDBACK_MS);
            });
        });
        actions.appendChild(copyButton);
    }

    header.appendChild(actions);
    return header;
}

/**
 * Builds one labeled text input field group.
 * @param {Document} documentObject DOM factory.
 * @param {{ label: string, placeholder: string, value: string }} descriptor Field metadata.
 * @returns {{ group: HTMLDivElement, input: HTMLInputElement }}
 */
function buildTextFieldControl(documentObject, descriptor) {
    const group = documentObject.createElement("div");
    group.className = "image-block-field-group";
    const labelElement = documentObject.createElement("label");
    labelElement.className = "image-block-field-label";
    labelElement.textContent = descriptor.label;
    const input = documentObject.createElement("input");
    input.type = "text";
    input.className = "text-input";
    input.value = descriptor.value;
    input.placeholder = descriptor.placeholder;
    input.setAttribute("aria-label", descriptor.label);
    group.append(labelElement, input);
    return { group, input };
}

/**
 * Builds the searchable vault image picker with delegated clicks and file import button.
 * @param {{
 *   documentObject: Document,
 *   getPluginContext: () => NomPluginContext | null,
 *   onError: (message: string) => void,
 *   onSelectPath: (relativePath: string) => void,
 *   renderGeneration: number,
 *   state: ImageBlockHostState,
 * }} options Picker configuration.
 * @returns {{ container: HTMLDivElement, refreshList: () => Promise<void> }}
 */
function buildVaultImagePickerSection(options) {
    const { documentObject, getPluginContext, onError, onSelectPath, renderGeneration, state } =
        options;
    const container = documentObject.createElement("div");
    container.className = "image-block-picker";

    const controls = documentObject.createElement("div");
    controls.className = "image-block-picker-bar";

    const filterInput = documentObject.createElement("input");
    filterInput.type = "search";
    filterInput.className = "text-input image-block-picker-search";
    filterInput.placeholder = "Filter vault images...";
    filterInput.setAttribute("aria-label", "Filter vault images");

    const fileInput = documentObject.createElement("input");
    fileInput.type = "file";
    fileInput.accept = "image/*";
    fileInput.hidden = true;

    const importButton = documentObject.createElement("button");
    importButton.type = "button";
    importButton.className = "btn btn-xs";
    importButton.textContent = "Import image";
    importButton.addEventListener("click", () => {
        fileInput.value = "";
        fileInput.click();
    });

    fileInput.addEventListener("change", () => {
        const pickedFile = Array.from(fileInput.files ?? [])[0] ?? null;
        fileInput.value = "";
        if (pickedFile === null) {
            return;
        }
        void importBrowserImageFileForBlock({
            file: pickedFile,
            getPluginContext,
            onError,
            onImported: (relativePath) => {
                onSelectPath(relativePath);
                void refreshList();
            },
            renderGeneration,
            state,
        });
    });

    controls.append(filterInput, importButton, fileInput);

    const list = documentObject.createElement("div");
    list.className = "image-block-picker-list";
    list.setAttribute("role", "listbox");
    list.setAttribute("aria-label", "Vault images");

    /** @type {Array<VaultFileEntry>} */
    let vaultImages = [];

    const renderList = () => {
        const query = filterInput.value.trim().toLowerCase();
        const matches = vaultImages.filter((entry) =>
            query.length === 0
                ? true
                : `${entry.fileName} ${entry.relativePath}`.toLowerCase().includes(query)
        );
        if (matches.length === 0) {
            const empty = documentObject.createElement("div");
            empty.className = "image-block-picker-empty";
            empty.textContent =
                vaultImages.length === 0
                    ? "No images in this vault yet. Drop, paste, or import an image."
                    : "No vault images match this filter.";
            list.replaceChildren(empty);
            return;
        }
        const fragment = documentObject.createDocumentFragment();
        const visibleMatches = matches.slice(0, MAX_PICKER_VISIBLE_ITEMS);
        for (const entry of visibleMatches) {
            const item = documentObject.createElement("button");
            item.type = "button";
            item.className = "image-block-picker-item";
            item.setAttribute("data-relative-path", entry.relativePath);
            const pathSpan = documentObject.createElement("span");
            pathSpan.className = "image-block-picker-path";
            pathSpan.textContent = entry.relativePath;
            const metaSpan = documentObject.createElement("span");
            metaSpan.className = "image-block-picker-meta";
            metaSpan.textContent = `${getImageFormatBadge(entry.relativePath)} · ${formatByteSize(entry.sizeBytes)}`;
            item.append(pathSpan, metaSpan);
            fragment.appendChild(item);
        }
        if (matches.length > MAX_PICKER_VISIBLE_ITEMS) {
            const overflow = documentObject.createElement("div");
            overflow.className = "image-block-picker-empty";
            overflow.textContent = `Showing ${MAX_PICKER_VISIBLE_ITEMS} of ${matches.length} images. Narrow the filter to see more.`;
            fragment.appendChild(overflow);
        }
        list.replaceChildren(fragment);
    };

    list.addEventListener("click", (event) => {
        let current = /** @type {HTMLElement | null} */ (event.target);
        while (current && current !== list) {
            const relativePath = current.getAttribute?.("data-relative-path");
            if (relativePath) {
                onSelectPath(relativePath);
                return;
            }
            current = /** @type {HTMLElement | null} */ (current.parentNode ?? null);
        }
    });

    const refreshList = async () => {
        const transport = getPluginContext()?.transport;
        if (typeof transport?.listVaultFiles !== "function") {
            return;
        }
        try {
            const files = await transport.listVaultFiles();
            if (state.disposed || state.generation !== renderGeneration) {
                return;
            }
            vaultImages = collectVaultImageFiles(files);
            renderList();
        } catch {
            // Keep picker gracefully empty if listing fails.
        }
    };

    filterInput.addEventListener("input", () => {
        clearPickerTimer(state);
        state.pickerDebounceTimerId = setTimeout(() => {
            state.pickerDebounceTimerId = null;
            if (!state.disposed && state.generation === renderGeneration) {
                renderList();
            }
        }, PICKER_FILTER_DEBOUNCE_MS);
    });

    container.append(controls, list);
    void refreshList();
    return { container, refreshList };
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
 * Reads the first argument string of direct field `fieldName` on `block`.
 * @param {NomBlock} block Block AST node.
 * @param {string} fieldName Direct field name.
 * @param {string} fallback Default value when absent.
 * @returns {string}
 */
function getBlockFieldValue(block, fieldName, fallback) {
    for (const member of block?.children ?? []) {
        if (member.kind === "field" && member.name === fieldName) {
            return String(member.arguments?.[0]?.value ?? fallback);
        }
    }
    return fallback;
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
 * Imports a validated browser `File` or clipboard image into the vault via `createBinaryVaultFile`.
 * Enforces `MAX_VAULT_BINARY_BYTES`, supported MIME allowlist, and post-`arrayBuffer()` disposal guards.
 * @param {{
 *   file: File,
 *   getPluginContext: () => NomPluginContext | null,
 *   onError: (message: string) => void,
 *   onImported: (relativePath: string) => void,
 *   renderGeneration: number,
 *   state: ImageBlockHostState,
 * }} options Import request options.
 */
async function importBrowserImageFileForBlock(options) {
    const { file, getPluginContext, onError, onImported, renderGeneration, state } = options;
    const pluginContext = getPluginContext();
    const transport = pluginContext?.transport;
    if (typeof transport?.createBinaryVaultFile !== "function") {
        onError("Binary file import is unavailable in this environment.");
        return;
    }
    const supportedExtension = resolveSupportedImageExtension(file);
    if (supportedExtension === null) {
        onError("Unsupported image format. Drop or paste PNG, JPG, WebP, GIF, BMP, AVIF, ICO, or SVG.");
        return;
    }
    if (typeof file.size === "number" && file.size > MAX_VAULT_BINARY_BYTES) {
        onError(`Image exceeds the ${formatByteSize(MAX_VAULT_BINARY_BYTES)} binary limit.`);
        return;
    }
    try {
        const loadedPreferences = await readPluginPreferences(pluginContext?.config);
        const importFolder = loadedPreferences?.importFolder ?? DEFAULT_IMAGE_PREFERENCES.importFolder;
        const existingFiles =
            typeof transport.listVaultFiles === "function" ? await transport.listVaultFiles() : [];
        if (state.disposed || state.generation !== renderGeneration) {
            return;
        }
        const existingPaths = existingFiles.map((entry) => entry.relativePath);
        const candidateName =
            typeof file.name === "string" && file.name.trim().length > 0
                ? file.name
                : buildPastedImageFileName(file.type);
        const targetPath = buildUniqueImportTargetPath(
            existingPaths,
            importFolder,
            candidateName,
            supportedExtension
        );
        const arrayBuffer = await file.arrayBuffer();
        if (state.disposed || state.generation !== renderGeneration) {
            return;
        }
        if (arrayBuffer.byteLength > MAX_VAULT_BINARY_BYTES) {
            onError(`Image exceeds the ${formatByteSize(MAX_VAULT_BINARY_BYTES)} binary limit.`);
            return;
        }
        const bytesBase64 = encodeUint8ArrayToBase64(new Uint8Array(arrayBuffer));
        const created = await transport.createBinaryVaultFile(targetPath, bytesBase64);
        if (state.disposed || state.generation !== renderGeneration) {
            return;
        }
        onError("");
        onImported(created.relativePath);
    } catch (error) {
        if (!state.disposed && state.generation === renderGeneration) {
            onError(
                typeof error?.message === "string" && error.message.length > 0
                    ? error.message
                    : "Could not import image into the vault."
            );
        }
    }
}

/**
 * Returns true when an incoming `.nom` context update remains in inline Edit mode on the same block.
 * @param {ImageBlockHostState} state Per-host state.
 * @param {Readonly<NomHandlerViewContext>} previousNom Previous context.
 * @param {Readonly<NomHandlerViewContext>} nextNom Incoming context.
 * @returns {boolean}
 */
function isSameInlineEditSession(state, previousNom, nextNom) {
    return Boolean(
        state.editorBlock !== null &&
            previousNom?.isEditing &&
            !previousNom?.readOnly &&
            nextNom?.isEditing &&
            !nextNom?.readOnly &&
            state.editorBlock === nextNom.block
    );
}

/**
 * Normalizes a candidate enum value against an allowlist.
 * @param {string} rawValue Candidate enum string.
 * @param {ReadonlyArray<string>} allowedValues Allowed values.
 * @param {string} fallback Default value.
 * @returns {string}
 */
function normalizeEnum(rawValue, allowedValues, fallback) {
    return allowedValues.includes(rawValue) ? rawValue : fallback;
}

/**
 * Extracts and normalizes all six typed `image` block fields once for editor or resting views.
 * @param {NomBlock} block Block AST node.
 */
function readImageBlockFields(block) {
    return {
        align: normalizeEnum(getBlockFieldValue(block, "align", "center"), BLOCK_ALIGN_VALUES, "center"),
        alt: getBlockFieldValue(block, "alt", ""),
        backdrop: normalizeEnum(
            getBlockFieldValue(block, "backdrop", "auto"),
            BLOCK_BACKDROP_VALUES,
            "auto"
        ),
        caption: getBlockFieldValue(block, "caption", ""),
        src: getBlockFieldValue(block, "src", ""),
        width: normalizeEnum(getBlockFieldValue(block, "width", "auto"), BLOCK_WIDTH_VALUES, "auto"),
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

/**
 * Updates or removes a direct field on `block.children`, omitting optional empty or default values
 * for minimal canonical `.nom` files while preserving all unrecognized `NOM-EXT-001` fields.
 * @param {NomBlock} block Target block AST node.
 * @param {string} fieldName Direct field identifier.
 * @param {string} value Next field value.
 * @param {"bare" | "quoted"} tokenKind Canonical `NOM Base 1.0.0` argument token kind.
 * @param {{ defaultValue?: string, keepWhenEmpty?: boolean }} [options] Serialization options.
 */
function setBlockFieldValue(block, fieldName, value, tokenKind, options = {}) {
    if (!Array.isArray(block.children)) {
        block.children = [];
    }
    const existingIndex = block.children.findIndex(
        (member) => member.kind === "field" && member.name === fieldName
    );
    const shouldOmit =
        (!options.keepWhenEmpty && value.length === 0) ||
        (typeof options.defaultValue === "string" && value === options.defaultValue);
    if (shouldOmit) {
        if (existingIndex >= 0) {
            block.children.splice(existingIndex, 1);
        }
        return;
    }
    /** @type {NomBlockMember} */
    const nextField = {
        arguments: [{ kind: tokenKind, value }],
        kind: "field",
        name: fieldName,
    };
    if (existingIndex >= 0) {
        block.children[existingIndex] = nextField;
    } else {
        block.children.push(nextField);
    }
}
