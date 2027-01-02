// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * `<stratomicon-video-block>` `.nom` `block_handler` Web Component for optional Core `app-media`
 * (`app-media::video`).
 *
 * Renders a lightweight click-to-load poster facade in resting Display/Edit mode (using optional
 * `poster` or central `context.thumbnails.bindImage({ lazy: true, size: "xl" })` with zero eager
 * `<video>` loading), mounts `<video>` on user play click with `start`/`end` clamping, coordinates
 * single active playback per document, observes tile visibility with public `trimMemory()`, and
 * provides an inline editor omitting ruleset defaults while preserving `NOM-EXT-001` unknown fields.
 */

import { createManagedImageLoader } from "./image_source_loader.js";
import {
    MAX_FIELD_SCALARS,
    attachBlockTileVisibility,
    bindBlockAbortCleanup,
    buildBlockCheckboxControl,
    buildBlockEnumSelect,
    buildBlockRestingHeader,
    buildBlockTextFieldControl,
    buildEmbeddedOpenButton,
    buildVaultMediaPickerSection,
    getBlockFieldValue,
    isSameInlineEditSession,
    normalizeBlockEnum,
    notifyDocumentVideoPlay,
    setBlockFieldValue,
    subscribeDocumentVideoPlay,
} from "./media_block_shared.js";
import { createMediaIcon } from "./media_icons.js";
import {
    BLOCK_ALIGN_VALUES,
    BLOCK_WIDTH_VALUES,
    DEFAULT_MEDIA_PREFERENCES,
    VIDEO_BLOCK_BACKDROP_VALUES,
    collectVaultVideoFiles,
    extractFileName,
    formatTimecode,
    getMediaFormatBadge,
    isSafeVaultImagePath,
    isSafeVaultVideoPath,
    isValidNomStringScalar,
    normalizeVideoTimestampSeconds,
    splitStemExtension,
} from "./media_model.js";
import { logMediaPlayRejection } from "./media_playback_diagnostics.js";
import { exitVideoElementFullscreen } from "./media_viewport_shared.js";
import { createManagedVideoLoader } from "./video_source_loader.js";

export const VIDEO_BLOCK_TAG_NAME = "stratomicon-video-block";

/** @type {WeakMap<HTMLElement, VideoBlockHostState>} */
const BLOCK_STATES = new WeakMap();

/** @type {Readonly<ShellPluginApi> | null} */
let activeShellHandle = null;

/** @type {(() => import("./media_model.js").MediaPreferences) | null} */
let activePreferencesGetter = null;

/**
 * @typedef {{
 *   abortCleanup: (() => void) | null,
 *   activeVideoElement: HTMLVideoElement | null,
 *   copyFeedbackTimerId: ReturnType<typeof setTimeout> | null,
 *   disposed: boolean,
 *   editorBlock: NomBlock | null,
 *   generation: number,
 *   loader: { dispose: () => void, getProbeState?: () => import("./media_playback_diagnostics.js").MediaProbeDiagnosticState, load?: (source: any, opts?: any) => void, restoreIfTrimmed?: () => void, trimMemory?: () => void } | null,
 *   mediaLinkSession: Readonly<MediaLinkSessionHandle> | null,
 *   pickerDebounceTimerId: ReturnType<typeof setTimeout> | null,
 *   playCoordinationCleanup: (() => void) | null,
 *   pluginContext: NomPluginContext | null,
 *   posterLoader: { dispose: () => void, restoreIfTrimmed?: () => void, trimMemory?: () => void } | null,
 *   revealRafGlobal: StratomiconGlobalObject | null,
 *   revealRafId: number | null,
 *   shouldAutoPlayOnLoad: boolean,
 *   visibilityCleanup: (() => void) | null,
 * }} VideoBlockHostState
 */

/**
 * Registers the active Shell API so resting `app-media::video` blocks route `Open` via Shell file handling.
 * @param {Readonly<ShellPluginApi> | null} shellApi Active Shell API or `null` on teardown.
 */
export function setVideoBlockActiveShellHandle(shellApi) {
    activeShellHandle = shellApi ?? null;
}

/**
 * Registers a live preferences getter so embedded `app-media::video` blocks honor background playback preferences.
 * @param {(() => import("./media_model.js").MediaPreferences) | null} getter Preferences getter or `null` on teardown.
 */
export function setVideoBlockPreferencesGetter(getter) {
    activePreferencesGetter = typeof getter === "function" ? getter : null;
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
            bindBlockAbortCleanup(this, state, pluginContext.signal ?? null, disposeBlockHost);
            renderBlockHost(this, state);
        }

        /**
         * Pauses active playback and reclaims video/poster buffers cleanly.
         */
        trimMemory() {
            trimBlockHostMemory(this);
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
 * Builds the inline Edit view with searchable vault video picker, optional poster, `start`/`end`
 * trim offsets, layout/playback options, default-omitting AST updates, and `NOM-EXT-001` preservation.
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
    const ui = getContext()?.ui ?? null;
    initialNom?.onRegisterCardChrome?.("default");
    initialNom?.onRegisterCommitMode?.("ctrl-enter");

    const fields = readVideoBlockFields(block);

    const wrapper = documentObject.createElement("div");
    wrapper.className = "media-block-editor video-block-editor field-stack";

    const errorBanner = documentObject.createElement("div");
    errorBanner.className = "media-block-error-inline";
    errorBanner.setAttribute("role", "alert");
    errorBanner.hidden = true;

    const showInlineError = (message) => {
        errorBanner.textContent = message;
        errorBanner.hidden = message.length === 0;
    };

    const sourceRow = buildBlockTextFieldControl(documentObject, {
        label: "Vault video path",
        placeholder: "assets/videos/demo.mp4",
        ui,
        value: fields.src,
    });
    const captionRow = buildBlockTextFieldControl(documentObject, {
        label: "Caption",
        placeholder: "Optional caption shown below the video",
        ui,
        value: fields.caption,
    });
    const posterRow = buildBlockTextFieldControl(documentObject, {
        label: "Poster image path (optional)",
        placeholder: "assets/images/poster.jpg",
        ui,
        value: fields.poster,
    });

    const timingRow = documentObject.createElement("div");
    timingRow.className = "media-block-controls-grid video-block-timing-grid";
    const startRow = buildBlockTextFieldControl(documentObject, {
        label: "Start (seconds)",
        placeholder: "0",
        type: "number",
        ui,
        value: fields.start !== null ? String(fields.start) : "",
    });
    const endRow = buildBlockTextFieldControl(documentObject, {
        label: "End (seconds)",
        placeholder: "Optional",
        type: "number",
        ui,
        value: fields.end !== null ? String(fields.end) : "",
    });
    timingRow.append(startRow.group, endRow.group);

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
        VIDEO_BLOCK_BACKDROP_VALUES,
        fields.backdrop,
        ui
    );
    layoutRow.append(alignSelect.group, widthSelect.group, backdropSelect.group);

    const playbackRow = documentObject.createElement("div");
    playbackRow.className = "video-block-toggles-row";
    const loopToggle = buildBlockCheckboxControl(
        documentObject,
        "Loop playback",
        fields.loop,
        ui,
        getContext()?.signal ?? null
    );
    const mutedToggle = buildBlockCheckboxControl(
        documentObject,
        "Start muted",
        fields.muted,
        ui,
        getContext()?.signal ?? null
    );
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
        }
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
    posterRow.input.addEventListener("input", () => {
        const trimmed = posterRow.input.value.trim();
        if (!isValidNomStringScalar(trimmed, MAX_FIELD_SCALARS)) {
            showInlineError("Poster path must be 512 characters or fewer without control characters.");
            return;
        }
        if (trimmed.length > 0 && !isSafeVaultImagePath(trimmed)) {
            showInlineError("Poster path must be a valid vault-relative image path.");
            return;
        }
        showInlineError("");
        setBlockFieldValue(block, "poster", trimmed, "quoted", { keepWhenEmpty: false });
        notifyDraftChanged();
    });
    startRow.input.addEventListener("input", () => {
        const raw = startRow.input.value.trim();
        if (raw.length === 0) {
            showInlineError("");
            setBlockFieldValue(block, "start", "", "bare", { keepWhenEmpty: false });
            notifyDraftChanged();
            return;
        }
        const parsed = normalizeVideoTimestampSeconds(raw);
        if (parsed === null) {
            showInlineError("Start offset must be a number between 0 and 86400 seconds.");
            return;
        }
        showInlineError("");
        setBlockFieldValue(block, "start", parsed === 0 ? "" : String(parsed), "bare", {
            keepWhenEmpty: false,
        });
        notifyDraftChanged();
    });
    endRow.input.addEventListener("input", () => {
        const raw = endRow.input.value.trim();
        if (raw.length === 0) {
            showInlineError("");
            setBlockFieldValue(block, "end", "", "bare", { keepWhenEmpty: false });
            notifyDraftChanged();
            return;
        }
        const parsed = normalizeVideoTimestampSeconds(raw);
        if (parsed === null) {
            showInlineError("End offset must be a number between 0 and 86400 seconds.");
            return;
        }
        showInlineError("");
        setBlockFieldValue(block, "end", parsed === 0 ? "" : String(parsed), "bare", {
            keepWhenEmpty: false,
        });
        notifyDraftChanged();
    });
    alignSelect.select.addEventListener("change", () => {
        const value = normalizeBlockEnum(alignSelect.select.value, BLOCK_ALIGN_VALUES, "center");
        setBlockFieldValue(block, "align", value, "bare", { defaultValue: "center" });
        notifyDraftChanged();
    });
    widthSelect.select.addEventListener("change", () => {
        const value = normalizeBlockEnum(widthSelect.select.value, BLOCK_WIDTH_VALUES, "auto");
        setBlockFieldValue(block, "width", value, "bare", { defaultValue: "auto" });
        notifyDraftChanged();
    });
    backdropSelect.select.addEventListener("change", () => {
        const value = normalizeBlockEnum(
            backdropSelect.select.value,
            VIDEO_BLOCK_BACKDROP_VALUES,
            "auto"
        );
        setBlockFieldValue(block, "backdrop", value, "bare", { defaultValue: "auto" });
        notifyDraftChanged();
    });
    loopToggle.checkbox.addEventListener("change", () => {
        const enabled = Boolean(loopToggle.checkbox.checked);
        setBlockFieldValue(block, "loop", enabled ? "true" : "false", "bare", {
            defaultValue: "false",
        });
        notifyDraftChanged();
    });
    mutedToggle.checkbox.addEventListener("change", () => {
        const enabled = Boolean(mutedToggle.checkbox.checked);
        setBlockFieldValue(block, "muted", enabled ? "true" : "false", "bare", {
            defaultValue: "false",
        });
        notifyDraftChanged();
    });

    const picker = buildVaultMediaPickerSection({
        clearPickerTimer: () => clearPickerTimer(state),
        collectEntries: collectVaultVideoFiles,
        documentObject,
        emptyMatchesText: "No vault videos match this filter.",
        emptyVaultText: "No supported videos found in this vault yet.",
        filterAriaLabel: "Filter vault videos",
        filterPlaceholder: "Filter vault videos...",
        getPluginContext: getContext,
        listAriaLabel: "Vault videos",
        nounPlural: "videos",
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
        captionRow.group,
        posterRow.group,
        timingRow,
        layoutRow,
        playbackRow,
        errorBanner
    );

    state.editorBlock = block;
    initialNom?.onRegisterFocusTarget?.(sourceRow.input);
    return wrapper;
}

/**
 * Builds the Canonical Framed Block Card resting view with a lightweight click-to-load poster
 * facade (zero eager `video.load()` on resting blocks) that mounts `<video>` strictly on play click.
 * @param {HTMLElement} host Custom element host.
 * @param {Document} documentObject DOM factory.
 * @param {NomBlock} block Block AST node.
 * @param {VideoBlockHostState} state Per-host state.
 * @param {number} renderGeneration Monotonic render token.
 * @returns {HTMLDivElement}
 */
function buildBlockRestingView(host, documentObject, block, state, renderGeneration) {
    const pluginContext = state.pluginContext;
    const nom = pluginContext.nom;
    const ui = pluginContext.ui ?? null;
    const isEmbedded = Boolean(nom.embedded);
    nom.onRegisterCardChrome?.(isEmbedded ? "default" : "framed");

    const fields = readVideoBlockFields(block);
    const sourcePath = fields.src.trim();
    const captionText = fields.caption.trim();

    const wrapper = documentObject.createElement("div");
    wrapper.className = isEmbedded
        ? "media-block-resting video-block-resting media-block-embedded"
        : "media-block-resting video-block-resting";
    if (isEmbedded) {
        wrapper.setAttribute("data-embedded", "true");
    } else {
        const header = buildBlockRestingHeader(documentObject, {
            activeShellHandle,
            clearCopyTimer: () => clearCopyTimer(state),
            copyLabel: "video path",
            emptyBadgeLabel: "Video",
            isSafePath: isSafeVaultVideoPath,
            nom,
            openTitle: "Open video",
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
    stage.className = "media-block-stage video-block-stage";
    stage.setAttribute("data-align", fields.align);
    stage.setAttribute("data-width", fields.width);
    stage.setAttribute("data-backdrop", fields.backdrop);
    wrapper.appendChild(stage);

    if (isEmbedded) {
        const embeddedOpenButton = buildEmbeddedOpenButton(documentObject, {
            activeShellHandle,
            isSafePath: isSafeVaultVideoPath,
            openTitle: "Open video",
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
            ? "No video selected"
            : "Click to select a video...";
        stage.appendChild(placeholder);
    } else if (!isSafeVaultVideoPath(sourcePath)) {
        const notice = documentObject.createElement("div");
        notice.className = "media-block-missing";
        notice.setAttribute("role", "alert");
        notice.textContent = `Invalid vault video path: ${sourcePath}`;
        stage.appendChild(notice);
    } else {
        const mountFacade = () => {
            disposeActiveVideoPlayer(state);
            const facade = documentObject.createElement("div");
            facade.className = "video-block-facade";
            facade.setAttribute("data-video-facade", "true");

            const posterPath = isSafeVaultImagePath(fields.poster.trim())
                ? fields.poster.trim()
                : "";
            const posterImg = documentObject.createElement("img");
            posterImg.className = "video-block-poster-img";
            posterImg.alt = extractFileName(sourcePath);
            posterImg.loading = "lazy";
            posterImg.decoding = "async";
            posterImg.draggable = false;
            posterImg.hidden = true;

            const fallbackVisual = documentObject.createElement("div");
            fallbackVisual.className = "video-block-poster-fallback";
            fallbackVisual.append(
                createMediaIcon(documentObject, "film", { size: "md", ui }),
                createBadgeElement(documentObject, getMediaFormatBadge(sourcePath))
            );

            const formatPill = documentObject.createElement("span");
            formatPill.className = "video-block-format-pill skit-tabular";
            const rangeSummary = formatClipRangeBadge(fields.start, fields.end);
            formatPill.textContent =
                rangeSummary.length > 0
                    ? `${getMediaFormatBadge(sourcePath)} · ${rangeSummary}`
                    : getMediaFormatBadge(sourcePath);

            const playButton = documentObject.createElement("button");
            playButton.type = "button";
            playButton.className = "video-block-play-btn";
            playButton.setAttribute("data-action", "play-video-block");
            playButton.setAttribute("aria-label", `Play ${extractFileName(sourcePath)}`);
            playButton.appendChild(createMediaIcon(documentObject, "play", { size: "md", ui }));

            playButton.addEventListener("mousedown", (event) => {
                event.preventDefault();
                event.stopPropagation();
            });
            playButton.addEventListener("click", (event) => {
                event.stopPropagation();
                mountActiveVideoPlayer(true);
            });

            facade.addEventListener("dblclick", (event) => {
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

            facade.append(posterImg, fallbackVisual, formatPill, playButton);
            stage.replaceChildren(facade);

            const thumbTargetPath = posterPath.length > 0 ? posterPath : sourcePath;
            if (typeof pluginContext.thumbnails?.bindImage === "function") {
                state.posterLoader = pluginContext.thumbnails.bindImage(posterImg, {
                    lazy: true,
                    onError: () => {
                        posterImg.hidden = true;
                        fallbackVisual.hidden = false;
                    },
                    onLoaded: () => {
                        posterImg.hidden = false;
                        fallbackVisual.hidden = true;
                    },
                    onUnsupported: () => {
                        posterImg.hidden = true;
                        fallbackVisual.hidden = false;
                    },
                    signal: pluginContext.signal ?? null,
                    size: "xl",
                    target: { kind: "vault", relativePath: thumbTargetPath },
                });
            } else if (posterPath.length > 0) {
                const posterImgLoader = createManagedImageLoader({
                    files:
                        /** @type {{ files?: Readonly<PluginFilesApi> | null }} */ (pluginContext)
                            .files ?? null,
                    globalObject: nom.globalObject ?? globalThis,
                    imageElement: posterImg,
                    log: pluginContext.log ?? null,
                    onError: () => {
                        posterImg.hidden = true;
                        fallbackVisual.hidden = false;
                    },
                    onLoaded: () => {
                        posterImg.hidden = false;
                        fallbackVisual.hidden = true;
                    },
                    scope: "lazy",
                    signal: pluginContext.signal ?? null,
                    skipProbe: true,
                    transport: pluginContext.transport,
                });
                state.posterLoader = posterImgLoader;
                posterImgLoader.load(posterPath);
            }
        };

        const mountActiveVideoPlayer = (autoPlayOnLoad = false) => {
            if (state.disposed || state.generation !== renderGeneration) {
                return;
            }
            if (state.posterLoader !== null) {
                state.posterLoader.dispose();
                state.posterLoader = null;
            }
            disposeActiveVideoPlayer(state);
            state.shouldAutoPlayOnLoad = Boolean(autoPlayOnLoad);

            const video = documentObject.createElement("video");
            video.className = "video-block-video";
            video.controls = true;
            video.playsInline = true;
            video.preload = "metadata";
            video.loop = fields.loop;
            video.muted = fields.muted;
            video.setAttribute("controls", "");
            video.setAttribute("playsinline", "");
            video.setAttribute("data-video-ready", "false");
            video.setAttribute("aria-label", extractFileName(sourcePath));
            video.addEventListener("click", (event) => {
                event.stopPropagation();
            });

            const blockGlobal = nom.globalObject ?? globalThis;
            const hideVideoFrame = () => {
                clearRevealRaf(state);
                video.setAttribute("data-video-ready", "false");
            };
            const scheduleVideoFrameReveal = () => {
                if (
                    state.disposed ||
                    state.generation !== renderGeneration ||
                    state.activeVideoElement !== video
                ) {
                    return;
                }
                if (video.getAttribute?.("data-video-ready") === "true") {
                    return;
                }
                clearRevealRaf(state);
                const commitReveal = () => {
                    state.revealRafId = null;
                    state.revealRafGlobal = null;
                    if (
                        state.disposed ||
                        state.generation !== renderGeneration ||
                        state.activeVideoElement !== video
                    ) {
                        return;
                    }
                    video.setAttribute("data-video-ready", "true");
                };
                if (typeof blockGlobal?.requestAnimationFrame === "function") {
                    state.revealRafGlobal = blockGlobal;
                    state.revealRafId = blockGlobal.requestAnimationFrame(commitReveal);
                    return;
                }
                commitReveal();
            };

            const startOffset = fields.start !== null && fields.start > 0 ? fields.start : 0;
            const endOffset =
                fields.end !== null && fields.end > startOffset ? fields.end : null;

            const videoFileName = extractFileName(sourcePath);
            const videoTitle = splitStemExtension(videoFileName).stem || videoFileName || "Video";
            const ownerWindowId =
                typeof host.closest === "function"
                    ? (/** @type {HTMLElement | null} */ (host.closest(".tile-window"))?.dataset
                          ?.windowId ?? null)
                    : null;
            const syncVideoMediaLink = (playingOverride = null) => {
                const current = Number(video.currentTime ?? 0);
                const duration = Number(video.duration ?? 0);
                const rate = Number(video.playbackRate ?? 1);
                const playing =
                    typeof playingOverride === "boolean"
                        ? playingOverride
                        : video.paused === false && !video.ended;
                state.mediaLinkSession?.update({
                    currentTimeSeconds: Number.isFinite(current) ? current : 0,
                    durationSeconds: Number.isFinite(duration) ? duration : 0,
                    kind: "video",
                    playbackRate: Number.isFinite(rate) && rate > 0 ? rate : 1,
                    playing,
                    subtitle: sourcePath,
                    title: videoTitle,
                });
            };
            if (typeof activeShellHandle?.media?.registerSession === "function") {
                state.mediaLinkSession = activeShellHandle.media.registerSession({
                    canNext: false,
                    canPrevious: false,
                    canSeek: true,
                    currentTimeSeconds: startOffset,
                    durationSeconds: 0,
                    kind: "video",
                    onFocusSource: () => {
                        host.scrollIntoView?.({ behavior: "smooth", block: "center" });
                        video.focus?.();
                    },
                    onPause: () => {
                        try {
                            video.pause?.();
                        } catch {
                            // Ignore pause errors.
                        }
                        syncVideoMediaLink(false);
                    },
                    onPlay: () => {
                        try {
                            const playPromise = video.play?.();
                            if (playPromise && typeof playPromise.catch === "function") {
                                void playPromise.catch((error) => {
                                    logMediaPlayRejection({
                                        error,
                                        log: pluginContext.log ?? null,
                                        mediaKind: "video",
                                        probeReport: state.loader?.getProbeState?.().report ?? null,
                                        source: { relativePath: sourcePath, sourceKind: "vault" },
                                    });
                                });
                            }
                        } catch (error) {
                            logMediaPlayRejection({
                                error,
                                log: pluginContext.log ?? null,
                                mediaKind: "video",
                                probeReport: state.loader?.getProbeState?.().report ?? null,
                                source: { relativePath: sourcePath, sourceKind: "vault" },
                            });
                        }
                        syncVideoMediaLink(true);
                    },
                    onSeekTo: (seconds) => {
                        try {
                            video.currentTime = seconds;
                        } catch {
                            // Ignore seek errors.
                        }
                        syncVideoMediaLink();
                    },
                    onStop: () => {
                        try {
                            video.pause?.();
                            video.currentTime = startOffset;
                        } catch {
                            // Ignore stop errors.
                        }
                        syncVideoMediaLink(false);
                    },
                    playbackRate: 1,
                    playing: false,
                    subtitle: sourcePath,
                    title: videoTitle,
                    windowId: ownerWindowId,
                });
            }

            video.addEventListener("play", () => {
                state.shouldAutoPlayOnLoad = false;
                notifyDocumentVideoPlay(documentObject, host);
                syncVideoMediaLink(true);
            });
            const isActiveBlockVideo = () =>
                !state.disposed &&
                state.generation === renderGeneration &&
                state.activeVideoElement === video;

            const shouldExitFullscreenOnEnd = () =>
                isActiveBlockVideo() &&
                (activePreferencesGetter?.().videoExitFullscreenOnEnd ??
                    DEFAULT_MEDIA_PREFERENCES.videoExitFullscreenOnEnd) === true;

            video.addEventListener("pause", () => {
                syncVideoMediaLink(false);
            });
            video.addEventListener("ended", () => {
                syncVideoMediaLink(false);
                if (!fields.loop && !video.loop && shouldExitFullscreenOnEnd()) {
                    exitVideoElementFullscreen(documentObject, video);
                }
            });
            video.addEventListener("emptied", () => {
                if (
                    state.disposed ||
                    state.generation !== renderGeneration ||
                    state.activeVideoElement !== video
                ) {
                    return;
                }
                const readyState = Number(video.readyState ?? 0);
                const currentVideoWidth = Number(video.videoWidth ?? 0);
                if (
                    !Number.isFinite(readyState) ||
                    readyState <= 0 ||
                    !Number.isFinite(currentVideoWidth) ||
                    currentVideoWidth <= 0
                ) {
                    hideVideoFrame();
                }
            });
            video.addEventListener("loadedmetadata", () => {
                syncVideoMediaLink();
            });
            video.addEventListener("ratechange", () => {
                syncVideoMediaLink();
            });
            video.addEventListener("timeupdate", () => {
                const current = Number(video.currentTime ?? 0);
                if (endOffset !== null && Number.isFinite(current) && current >= endOffset) {
                    if (fields.loop) {
                        try {
                            video.currentTime = startOffset;
                        } catch {
                            // Ignore seek errors in synthetic mocks.
                        }
                    } else {
                        const wasPlaying = video.paused === false;
                        try {
                            video.pause?.();
                        } catch {
                            // Ignore pause errors in synthetic mocks.
                        }
                        if (wasPlaying && !video.loop && shouldExitFullscreenOnEnd()) {
                            exitVideoElementFullscreen(documentObject, video);
                        }
                    }
                }
                syncVideoMediaLink();
            });

            stage.replaceChildren(video);
            state.activeVideoElement = video;

            state.playCoordinationCleanup = subscribeDocumentVideoPlay(
                documentObject,
                (activeSource) => {
                    if (activeSource !== host && state.activeVideoElement === video) {
                        try {
                            video.pause?.();
                        } catch {
                            // Ignore pause errors in synthetic mocks.
                        }
                    }
                }
            );

            const loader = createManagedVideoLoader({
                files:
                    /** @type {{ files?: Readonly<PluginFilesApi> | null }} */ (pluginContext)
                        .files ?? null,
                globalObject: nom.globalObject ?? globalThis,
                log: pluginContext.log ?? null,
                onError: (message) => {
                    if (state.disposed || state.generation !== renderGeneration) {
                        return;
                    }
                    disposeActiveVideoPlayer(state);
                    const notice = documentObject.createElement("div");
                    notice.className = "media-block-missing";
                    notice.setAttribute("role", "alert");
                    notice.textContent = message || `Video not found: ${sourcePath}`;
                    stage.replaceChildren(notice);
                },
                onLoaded: () => {
                    if (state.disposed || state.generation !== renderGeneration) {
                        return;
                    }
                    scheduleVideoFrameReveal();
                    if (!state.shouldAutoPlayOnLoad) {
                        return;
                    }
                    state.shouldAutoPlayOnLoad = false;
                    if (typeof video.play === "function") {
                        try {
                            const playPromise = video.play();
                            if (playPromise && typeof playPromise.catch === "function") {
                                void playPromise.catch((error) => {
                                    logMediaPlayRejection({
                                        error,
                                        log: pluginContext.log ?? null,
                                        mediaKind: "video",
                                        probeReport: state.loader?.getProbeState?.().report ?? null,
                                        source: { relativePath: sourcePath, sourceKind: "vault" },
                                    });
                                });
                            }
                        } catch (error) {
                            logMediaPlayRejection({
                                error,
                                log: pluginContext.log ?? null,
                                mediaKind: "video",
                                probeReport: state.loader?.getProbeState?.().report ?? null,
                                source: { relativePath: sourcePath, sourceKind: "vault" },
                            });
                        }
                    }
                },
                scope: "lazy",
                signal: pluginContext.signal ?? null,
                transport: pluginContext.transport,
                videoElement: video,
            });
            state.loader = loader;
            loader.load(
                { kind: "vault", relativePath: sourcePath },
                { initialSeekSeconds: startOffset }
            );
            if (
                state.activeVideoElement !== video ||
                state.disposed ||
                state.generation !== renderGeneration
            ) {
                return;
            }
            notifyDocumentVideoPlay(documentObject, host);
            if (state.shouldAutoPlayOnLoad && typeof video.play === "function") {
                try {
                    const playPromise = video.play();
                    if (playPromise && typeof playPromise.then === "function") {
                        void playPromise.then(
                            () => {
                                if (state.activeVideoElement === video) {
                                    state.shouldAutoPlayOnLoad = false;
                                }
                            },
                            (error) => {
                                logMediaPlayRejection({
                                    error,
                                    log: pluginContext.log ?? null,
                                    mediaKind: "video",
                                    probeReport: state.loader?.getProbeState?.().report ?? null,
                                    source: { relativePath: sourcePath, sourceKind: "vault" },
                                });
                            }
                        );
                    } else {
                        state.shouldAutoPlayOnLoad = false;
                    }
                } catch {
                    // Ignore play rejection before metadata arrives.
                }
            }
        };

        const isVideoActivelyPlaying = () =>
            state.activeVideoElement !== null &&
            state.activeVideoElement.paused === false &&
            !state.activeVideoElement.ended;

        state.visibilityCleanup = attachBlockTileVisibility(host, ui, {
            onHide: () => {
                state.shouldAutoPlayOnLoad = false;
                if (activePreferencesGetter?.().videoPauseOnBackground === true) {
                    try {
                        state.activeVideoElement?.pause?.();
                    } catch {
                        // Ignore pause errors.
                    }
                }
            },
            onRestore: () => {
                if (!state.disposed) {
                    state.loader?.restoreIfTrimmed?.();
                    state.posterLoader?.restoreIfTrimmed?.();
                }
            },
            onTrim: () => {
                if (!isVideoActivelyPlaying()) {
                    trimBlockHostMemory(host);
                }
            },
            signal: pluginContext.signal ?? null,
        });

        mountFacade();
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
 * @param {VideoBlockHostState} state Per-host state.
 */
function clearCopyTimer(state) {
    if (state.copyFeedbackTimerId !== null) {
        clearTimeout(state.copyFeedbackTimerId);
        state.copyFeedbackTimerId = null;
    }
}

/**
 * Clears any pending picker filter debounce timer on `state`.
 * @param {VideoBlockHostState} state Per-host state.
 */
function clearPickerTimer(state) {
    if (state.pickerDebounceTimerId !== null) {
        clearTimeout(state.pickerDebounceTimerId);
        state.pickerDebounceTimerId = null;
    }
}

/**
 * Cancels any pending video ready-state reveal animation frame on `state`.
 * @param {VideoBlockHostState} state Per-host state.
 */
function clearRevealRaf(state) {
    if (state.revealRafId !== null) {
        const pendingId = state.revealRafId;
        const rafGlobal = state.revealRafGlobal;
        state.revealRafId = null;
        state.revealRafGlobal = null;
        if (typeof rafGlobal?.cancelAnimationFrame === "function") {
            rafGlobal.cancelAnimationFrame(pendingId);
        }
    }
}

/**
 * Creates a small monospace format badge for the fallback poster card.
 * @param {Document} documentObject DOM factory.
 * @param {string} label Format badge text.
 * @returns {HTMLSpanElement}
 */
function createBadgeElement(documentObject, label) {
    const span = documentObject.createElement("span");
    span.className = "video-block-poster-label";
    span.textContent = label;
    return span;
}

/**
 * Releases any mounted `<video>` player loader and play-coordination subscription.
 * @param {VideoBlockHostState} state Per-host state.
 */
function disposeActiveVideoPlayer(state) {
    state.shouldAutoPlayOnLoad = false;
    clearRevealRaf(state);
    if (state.mediaLinkSession !== null) {
        state.mediaLinkSession.unregister();
        state.mediaLinkSession = null;
    }
    if (typeof state.playCoordinationCleanup === "function") {
        state.playCoordinationCleanup();
        state.playCoordinationCleanup = null;
    }
    if (state.activeVideoElement !== null) {
        try {
            state.activeVideoElement.pause?.();
        } catch {
            // Ignore pause errors during teardown.
        }
        state.activeVideoElement = null;
    }
    if (state.loader !== null) {
        state.loader.dispose();
        state.loader = null;
    }
}

/**
 * Disposes timers, observers, abort listeners, poster loaders, and video loaders for `host`.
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
    disposeActiveVideoPlayer(state);
    if (state.posterLoader !== null) {
        state.posterLoader.dispose();
        state.posterLoader = null;
    }
    if (typeof state.visibilityCleanup === "function") {
        state.visibilityCleanup();
        state.visibilityCleanup = null;
    }
    if (typeof state.abortCleanup === "function") {
        state.abortCleanup();
        state.abortCleanup = null;
    }
}

/**
 * Formats an optional `[start, end]` clip range label for the resting facade pill.
 * @param {number | null} start Start offset in seconds.
 * @param {number | null} end End offset in seconds.
 * @returns {string}
 */
function formatClipRangeBadge(start, end) {
    const hasStart = typeof start === "number" && Number.isFinite(start) && start > 0;
    const hasEnd = typeof end === "number" && Number.isFinite(end) && end > 0;
    if (hasStart && hasEnd) {
        return `${formatTimecode(start)}–${formatTimecode(end)}`;
    }
    if (hasStart) {
        return `from ${formatTimecode(start)}`;
    }
    if (hasEnd) {
        return `0:00–${formatTimecode(end)}`;
    }
    return "";
}

/**
 * Returns or initializes the per-host state record in `BLOCK_STATES`.
 * @param {HTMLElement} host Custom element host.
 * @returns {VideoBlockHostState}
 */
function getOrCreateBlockState(host) {
    let state = BLOCK_STATES.get(host);
    if (!state) {
        state = {
            abortCleanup: null,
            activeVideoElement: null,
            copyFeedbackTimerId: null,
            disposed: false,
            editorBlock: null,
            generation: 0,
            loader: null,
            mediaLinkSession: null,
            pickerDebounceTimerId: null,
            playCoordinationCleanup: null,
            pluginContext: null,
            posterLoader: null,
            revealRafGlobal: null,
            revealRafId: null,
            shouldAutoPlayOnLoad: false,
            visibilityCleanup: null,
        };
        BLOCK_STATES.set(host, state);
    }
    return state;
}

/**
 * Returns true when an incoming `.nom` context update keeps the exact same non-empty resting
 * video block mounted so playback/poster state is preserved on Display <-> Edit toggles.
 * @param {Readonly<NomHandlerViewContext>} previousNom Previous context.
 * @param {Readonly<NomHandlerViewContext>} nextNom Incoming context.
 * @returns {boolean}
 */
function isSameRestingVideoSession(previousNom, nextNom) {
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
    return readVideoBlockFields(nextNom.block).src.trim().length > 0;
}

/**
 * Parses a boolean `.nom` bare word field.
 * @param {string} rawValue Raw field argument value.
 * @returns {boolean}
 */
function parseBoolField(rawValue) {
    return String(rawValue ?? "").trim().toLowerCase() === "true";
}

/**
 * Extracts and normalizes all typed `app-media::video` block fields once for editor or resting views.
 * @param {NomBlock} block Block AST node.
 */
function readVideoBlockFields(block) {
    return {
        align: normalizeBlockEnum(
            getBlockFieldValue(block, "align", "center"),
            BLOCK_ALIGN_VALUES,
            "center"
        ),
        backdrop: normalizeBlockEnum(
            getBlockFieldValue(block, "backdrop", "auto"),
            VIDEO_BLOCK_BACKDROP_VALUES,
            "auto"
        ),
        caption: getBlockFieldValue(block, "caption", ""),
        end: normalizeVideoTimestampSeconds(getBlockFieldValue(block, "end", "")),
        loop: parseBoolField(getBlockFieldValue(block, "loop", "false")),
        muted: parseBoolField(getBlockFieldValue(block, "muted", "false")),
        poster: getBlockFieldValue(block, "poster", ""),
        src: getBlockFieldValue(block, "src", ""),
        start: normalizeVideoTimestampSeconds(getBlockFieldValue(block, "start", "")),
        width: normalizeBlockEnum(
            getBlockFieldValue(block, "width", "auto"),
            BLOCK_WIDTH_VALUES,
            "auto"
        ),
    };
}

/**
 * Renders either the resting click-to-load Framed Block Card or the inline editor for `host`.
 * @param {HTMLElement} host Custom element host.
 * @param {VideoBlockHostState} state Per-host state.
 */
function renderBlockHost(host, state) {
    clearCopyTimer(state);
    clearPickerTimer(state);
    disposeActiveVideoPlayer(state);
    if (state.posterLoader !== null) {
        state.posterLoader.dispose();
        state.posterLoader = null;
    }
    if (typeof state.visibilityCleanup === "function") {
        state.visibilityCleanup();
        state.visibilityCleanup = null;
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
    host.replaceChildren(buildBlockRestingView(host, documentObject, block, state, renderGeneration));
}

/**
 * Pauses active video playback and trims video/poster loaders on memory pressure or tile hide.
 * @param {HTMLElement} host Custom element host.
 */
function trimBlockHostMemory(host) {
    const state = BLOCK_STATES.get(host);
    if (!state || state.disposed) {
        return;
    }
    state.shouldAutoPlayOnLoad = false;
    clearRevealRaf(state);
    state.activeVideoElement?.setAttribute?.("data-video-ready", "false");
    try {
        state.activeVideoElement?.pause?.();
    } catch {
        // Ignore pause errors.
    }
    state.loader?.trimMemory?.();
    state.posterLoader?.trimMemory?.();
}
