// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * `<stratomicon-video-block>` `.nom` `block_handler` Web Component for optional Core `app-images`
 * (`app-images::video`).
 * Renders a Canonical Framed Block Card with `<video controls playsinline preload="metadata">` in
 * resting Display/Edit mode and an inline editor with searchable existing-vault video picker,
 * default-omitting canonical AST updates, and lossless `NOM-EXT-001` unknown-field preservation.
 */

import {
    BLOCK_ALIGN_VALUES,
    BLOCK_WIDTH_VALUES,
    VIDEO_BLOCK_BACKDROP_VALUES,
    collectVaultVideoFiles,
    extractFileName,
    formatByteSize,
    getImageFormatBadge,
    isSafeVaultVideoPath,
    isValidNomStringScalar,
} from "./image_model.js";
import { createManagedVideoLoader } from "./video_source_loader.js";

export const VIDEO_BLOCK_TAG_NAME = "stratomicon-video-block";

const COPY_FEEDBACK_MS = 1500;
const MAX_FIELD_SCALARS = 512;
const MAX_PICKER_VISIBLE_ITEMS = 60;
const PICKER_FILTER_DEBOUNCE_MS = 100;
const PREVIEW_SYNC_DEBOUNCE_MS = 160;

/** @type {WeakMap<HTMLElement, VideoBlockHostState>} */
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
 *   loader: { dispose: () => void, load?: (source: string) => void } | null,
 *   pickerDebounceTimerId: ReturnType<typeof setTimeout> | null,
 *   pluginContext: NomPluginContext | null,
 *   previewDebounceTimerId: ReturnType<typeof setTimeout> | null,
 * }} VideoBlockHostState
 */

/**
 * Registers the active Shell API so resting `app-images::video` blocks route `Open` via Shell file handling.
 * @param {Readonly<ShellPluginApi> | null} shellApi Active Shell API or `null` on teardown.
 */
export function setVideoBlockActiveShellHandle(shellApi) {
    activeShellHandle = shellApi ?? null;
}

/**
 * Registers `<stratomicon-video-block>` idempotently in `globalObject.customElements`.
 * @param {StratomiconGlobalObject} [globalObject] Target window or test global scope.
 */
export function registerVideoBlockElement(globalObject = globalThis) {
    const registry = globalObject?.customElements;
    const rawBaseElement = globalObject?.HTMLElement ?? globalThis?.HTMLElement;
    if (!registry || typeof registry.define !== "function" || typeof rawBaseElement !== "function") {
        return;
    }
    if (typeof registry.get === "function" && registry.get(VIDEO_BLOCK_TAG_NAME)) {
        return;
    }
    const BaseElement = /** @type {typeof HTMLElement} */ (/** @type {unknown} */ (rawBaseElement));

    class StratomiconVideoBlock extends BaseElement {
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
            if (
                isSameInlineEditSession(state, previousNom, nextNomContext) ||
                isSameRestingVideoSession(previousNom, nextNomContext)
            ) {
                return;
            }
            renderBlockHost(this, state);
        }
    }

    registry.define(VIDEO_BLOCK_TAG_NAME, StratomiconVideoBlock);
}

/**
 * Binds `AbortSignal` cleanup for a mounted `<stratomicon-video-block>` host.
 * @param {HTMLElement} host Custom element host.
 * @param {VideoBlockHostState} state Per-host state.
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
 * Builds the inline Edit view with searchable existing-vault video picker, field controls,
 * and live `<video>` preview while omitting ruleset defaults and preserving `NOM-EXT-001` fields.
 * @param {Document} documentObject DOM factory.
 * @param {NomBlock} block Mutable block AST node.
 * @param {VideoBlockHostState} state Per-host state.
 * @param {number} renderGeneration Monotonic render token.
 * @returns {HTMLDivElement}
 */
function buildBlockEditorView(documentObject, block, state, renderGeneration) {
    const getNom = () => state.pluginContext?.nom;
    const getContext = () => state.pluginContext;
    const initialNom = getNom();
    initialNom?.onRegisterCardChrome?.("default");
    initialNom?.onRegisterCommitMode?.("ctrl-enter");

    const fields = readVideoBlockFields(block);

    const wrapper = documentObject.createElement("div");
    wrapper.className = "image-block-editor video-block-editor field-stack";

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
    previewStage.className = "image-block-stage video-block-stage";
    previewStage.setAttribute("data-align", fields.align);
    previewStage.setAttribute("data-width", fields.width);
    previewStage.setAttribute("data-backdrop", fields.backdrop);

    const previewVideo = documentObject.createElement("video");
    previewVideo.className = "video-block-video";
    previewVideo.controls = true;
    previewVideo.playsInline = true;
    previewVideo.preload = "metadata";
    previewVideo.loop = fields.loop;
    previewVideo.muted = fields.muted;
    previewVideo.setAttribute("controls", "");
    previewVideo.setAttribute("playsinline", "");
    previewVideo.setAttribute("aria-label", extractFileName(fields.src) || "Video preview");
    previewVideo.hidden = fields.src.trim().length === 0;

    const previewPlaceholder = documentObject.createElement("span");
    previewPlaceholder.className = "inline-placeholder";
    previewPlaceholder.textContent = "Select a vault video or enter its path to preview it here.";
    previewPlaceholder.hidden = fields.src.trim().length > 0;
    previewStage.append(previewVideo, previewPlaceholder);
    previewBox.appendChild(previewStage);

    const previewLoader = createManagedVideoLoader({
        globalObject: initialNom?.globalObject ?? globalThis,
        onError: () => {
            previewVideo.hidden = true;
            previewPlaceholder.textContent = "Could not load video at this vault path.";
            previewPlaceholder.hidden = false;
        },
        onLoaded: () => {
            previewVideo.hidden = false;
            previewPlaceholder.hidden = true;
        },
        scope: "lazy",
        signal: getContext()?.signal ?? null,
        transport: getContext()?.transport,
        videoElement: previewVideo,
    });
    state.loader = previewLoader;

    const syncPreviewPathNow = (nextSourcePath) => {
        const trimmed = nextSourcePath.trim();
        if (trimmed.length === 0) {
            previewVideo.hidden = true;
            previewPlaceholder.textContent =
                "Select a vault video or enter its path to preview it here.";
            previewPlaceholder.hidden = false;
            previewLoader.load("");
            return;
        }
        if (!isSafeVaultVideoPath(trimmed)) {
            previewVideo.hidden = true;
            previewPlaceholder.textContent = "Enter a valid vault-relative video path.";
            previewPlaceholder.hidden = false;
            previewLoader.load("");
            return;
        }
        previewVideo.hidden = false;
        previewPlaceholder.hidden = true;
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
        label: "Vault video path",
        placeholder: "assets/videos/demo.mp4",
        value: fields.src,
    });
    const captionRow = buildTextFieldControl(documentObject, {
        label: "Caption",
        placeholder: "Optional caption shown below the video",
        value: fields.caption,
    });

    const layoutRow = documentObject.createElement("div");
    layoutRow.className = "image-block-controls-grid";
    const alignSelect = buildEnumSelect(documentObject, "Alignment", BLOCK_ALIGN_VALUES, fields.align);
    const widthSelect = buildEnumSelect(documentObject, "Width", BLOCK_WIDTH_VALUES, fields.width);
    const backdropSelect = buildEnumSelect(
        documentObject,
        "Backdrop",
        VIDEO_BLOCK_BACKDROP_VALUES,
        fields.backdrop
    );
    layoutRow.append(alignSelect.group, widthSelect.group, backdropSelect.group);

    const playbackRow = documentObject.createElement("div");
    playbackRow.className = "video-block-toggles-row";
    const loopToggle = buildCheckboxControl(documentObject, "Loop playback", fields.loop);
    const mutedToggle = buildCheckboxControl(documentObject, "Start muted", fields.muted);
    playbackRow.append(loopToggle.label, mutedToggle.label);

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
            showInlineError("Video path must be 512 characters or fewer without control characters.");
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
        previewVideo.setAttribute("aria-label", extractFileName(normalized) || "Video preview");
        notifyDraftChanged();
    };

    sourceRow.input.addEventListener("input", () => applySourceChange(sourceRow.input.value, false));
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
        const value = normalizeEnum(
            backdropSelect.select.value,
            VIDEO_BLOCK_BACKDROP_VALUES,
            "auto"
        );
        setBlockFieldValue(block, "backdrop", value, "bare", { defaultValue: "auto" });
        previewStage.setAttribute("data-backdrop", value);
        notifyDraftChanged();
    });
    loopToggle.checkbox.addEventListener("change", () => {
        const enabled = Boolean(loopToggle.checkbox.checked);
        setBlockFieldValue(block, "loop", enabled ? "true" : "false", "bare", {
            defaultValue: "false",
        });
        previewVideo.loop = enabled;
        notifyDraftChanged();
    });
    mutedToggle.checkbox.addEventListener("change", () => {
        const enabled = Boolean(mutedToggle.checkbox.checked);
        setBlockFieldValue(block, "muted", enabled ? "true" : "false", "bare", {
            defaultValue: "false",
        });
        previewVideo.muted = enabled;
        notifyDraftChanged();
    });

    const picker = buildVaultVideoPickerSection({
        documentObject,
        getPluginContext: getContext,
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

    wrapper.append(
        sourceRow.group,
        picker.container,
        previewBox,
        captionRow.group,
        layoutRow,
        playbackRow,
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
 * @param {VideoBlockHostState} state Per-host state.
 * @param {number} renderGeneration Monotonic render token.
 * @returns {HTMLDivElement}
 */
function buildBlockRestingView(documentObject, block, state, renderGeneration) {
    const pluginContext = state.pluginContext;
    const nom = pluginContext.nom;
    nom.onRegisterCardChrome?.("framed");

    const fields = readVideoBlockFields(block);
    const sourcePath = fields.src.trim();
    const captionText = fields.caption.trim();

    const wrapper = documentObject.createElement("div");
    wrapper.className = "image-block-resting video-block-resting";

    const header = buildRestingHeader(documentObject, sourcePath, nom, state, renderGeneration);
    wrapper.appendChild(header);

    const stage = documentObject.createElement("div");
    stage.className = "image-block-stage video-block-stage";
    stage.setAttribute("data-align", fields.align);
    stage.setAttribute("data-width", fields.width);
    stage.setAttribute("data-backdrop", fields.backdrop);
    wrapper.appendChild(stage);

    if (sourcePath.length === 0) {
        const placeholder = documentObject.createElement("span");
        placeholder.className = "inline-placeholder";
        placeholder.textContent = nom.readOnly
            ? "No video selected"
            : "Click to select a video...";
        stage.appendChild(placeholder);
    } else if (!isSafeVaultVideoPath(sourcePath)) {
        const notice = documentObject.createElement("div");
        notice.className = "image-block-missing";
        notice.setAttribute("role", "alert");
        notice.textContent = `Invalid vault video path: ${sourcePath}`;
        stage.appendChild(notice);
    } else {
        const video = documentObject.createElement("video");
        video.className = "video-block-video";
        video.controls = true;
        video.playsInline = true;
        video.preload = "metadata";
        video.loop = fields.loop;
        video.muted = fields.muted;
        video.setAttribute("controls", "");
        video.setAttribute("playsinline", "");
        video.setAttribute("aria-label", extractFileName(sourcePath));
        video.addEventListener("click", (event) => {
            event.stopPropagation();
        });
        stage.appendChild(video);

        const loader = createManagedVideoLoader({
            globalObject: nom.globalObject ?? globalThis,
            onError: (message) => {
                const notice = documentObject.createElement("div");
                notice.className = "image-block-missing";
                notice.setAttribute("role", "alert");
                notice.textContent = message || `Video not found: ${sourcePath}`;
                stage.replaceChildren(notice);
            },
            scope: "lazy",
            signal: pluginContext.signal ?? null,
            transport: pluginContext.transport,
            videoElement: video,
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
 * Builds one checkbox control for boolean video block fields (`loop`, `muted`).
 * @param {Document} documentObject DOM factory.
 * @param {string} labelText Checkbox label.
 * @param {boolean} checked Initial checked state.
 * @returns {{ checkbox: HTMLInputElement, label: HTMLLabelElement }}
 */
function buildCheckboxControl(documentObject, labelText, checked) {
    const label = documentObject.createElement("label");
    label.className = "settings-checkbox-toggle video-block-checkbox";
    const checkbox = documentObject.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = checked;
    const text = documentObject.createElement("span");
    text.textContent = labelText;
    label.append(checkbox, text);
    return { checkbox, label };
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
 * Builds the framed header bar with format badge, `Open` button, and optional `Copy path` button.
 * @param {Document} documentObject DOM factory.
 * @param {string} sourcePath Vault-relative video path.
 * @param {NomHandlerViewContext} nom Block view context.
 * @param {VideoBlockHostState} state Per-host state.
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
            : "Video";
    header.appendChild(badge);

    const actions = documentObject.createElement("div");
    actions.className = "image-block-header-actions";

    if (sourcePath.length > 0 && activeShellHandle !== null && isSafeVaultVideoPath(sourcePath)) {
        const openButton = documentObject.createElement("button");
        openButton.type = "button";
        openButton.className = "btn btn-xs btn-ghost image-block-action-btn";
        openButton.textContent = "Open";
        openButton.title = "Open video";
        openButton.addEventListener("mousedown", (event) => {
            event.preventDefault();
            event.stopPropagation();
        });
        openButton.addEventListener("click", (event) => {
            event.stopPropagation();
            void activeShellHandle?.openVaultFile?.(sourcePath);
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
            void Promise.resolve(nom.onCopyText?.(sourcePath, "video path")).then((copied) => {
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
 * Builds the searchable existing-vault video picker with delegated clicks.
 * @param {{
 *   documentObject: Document,
 *   getPluginContext: () => NomPluginContext | null,
 *   onSelectPath: (relativePath: string) => void,
 *   renderGeneration: number,
 *   state: VideoBlockHostState,
 * }} options Picker configuration.
 * @returns {{ container: HTMLDivElement, refreshList: () => Promise<void> }}
 */
function buildVaultVideoPickerSection(options) {
    const { documentObject, getPluginContext, onSelectPath, renderGeneration, state } = options;
    const container = documentObject.createElement("div");
    container.className = "image-block-picker";

    const controls = documentObject.createElement("div");
    controls.className = "image-block-picker-bar";

    const filterInput = documentObject.createElement("input");
    filterInput.type = "search";
    filterInput.className = "text-input image-block-picker-search";
    filterInput.placeholder = "Filter vault videos...";
    filterInput.setAttribute("aria-label", "Filter vault videos");
    controls.appendChild(filterInput);

    const list = documentObject.createElement("div");
    list.className = "image-block-picker-list";
    list.setAttribute("role", "listbox");
    list.setAttribute("aria-label", "Vault videos");

    /** @type {Array<VaultFileEntry>} */
    let vaultVideos = [];

    const renderList = () => {
        const query = filterInput.value.trim().toLowerCase();
        const matches = vaultVideos.filter((entry) =>
            query.length === 0
                ? true
                : `${entry.fileName} ${entry.relativePath}`.toLowerCase().includes(query)
        );
        if (matches.length === 0) {
            const empty = documentObject.createElement("div");
            empty.className = "image-block-picker-empty";
            empty.textContent =
                vaultVideos.length === 0
                    ? "No supported videos found in this vault yet."
                    : "No vault videos match this filter.";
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
            overflow.textContent = `Showing ${MAX_PICKER_VISIBLE_ITEMS} of ${matches.length} videos. Narrow the filter to see more.`;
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
            vaultVideos = collectVaultVideoFiles(files);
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

function clearCopyTimer(state) {
    if (state.copyFeedbackTimerId !== null) {
        clearTimeout(state.copyFeedbackTimerId);
        state.copyFeedbackTimerId = null;
    }
}

function clearPickerTimer(state) {
    if (state.pickerDebounceTimerId !== null) {
        clearTimeout(state.pickerDebounceTimerId);
        state.pickerDebounceTimerId = null;
    }
}

function clearPreviewTimer(state) {
    if (state.previewDebounceTimerId !== null) {
        clearTimeout(state.previewDebounceTimerId);
        state.previewDebounceTimerId = null;
    }
}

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

function getBlockFieldValue(block, fieldName, fallback) {
    for (const member of block?.children ?? []) {
        if (member.kind === "field" && member.name === fieldName) {
            return String(member.arguments?.[0]?.value ?? fallback);
        }
    }
    return fallback;
}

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

function isSameRestingVideoSession(previousNom, nextNom) {
    if (
        !previousNom ||
        !nextNom ||
        previousNom.isEditing ||
        nextNom.isEditing ||
        !nextNom.block ||
        previousNom.block !== nextNom.block ||
        (previousNom.vaultEpoch ?? null) !== (nextNom.vaultEpoch ?? null)
    ) {
        return false;
    }
    return readVideoBlockFields(nextNom.block).src.trim().length > 0;
}

function normalizeEnum(rawValue, allowedValues, fallback) {
    return allowedValues.includes(rawValue) ? rawValue : fallback;
}

function parseBoolField(rawValue) {
    return String(rawValue ?? "").trim().toLowerCase() === "true";
}

function readVideoBlockFields(block) {
    return {
        align: normalizeEnum(
            getBlockFieldValue(block, "align", "center"),
            BLOCK_ALIGN_VALUES,
            "center"
        ),
        backdrop: normalizeEnum(
            getBlockFieldValue(block, "backdrop", "auto"),
            VIDEO_BLOCK_BACKDROP_VALUES,
            "auto"
        ),
        caption: getBlockFieldValue(block, "caption", ""),
        loop: parseBoolField(getBlockFieldValue(block, "loop", "false")),
        muted: parseBoolField(getBlockFieldValue(block, "muted", "false")),
        src: getBlockFieldValue(block, "src", ""),
        width: normalizeEnum(getBlockFieldValue(block, "width", "auto"), BLOCK_WIDTH_VALUES, "auto"),
    };
}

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
