// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * `<stratomicon-audio-block>` `.nom` `block_handler` Web Component for optional Core `app-media`
 * (`app-media::audio`).
 *
 * Renders a lightweight click-to-load audio facade in resting Display/Edit mode (zero eager
 * `<audio>` preload on resting blocks), mounts `<audio controls preload="metadata">` on user play
 * click with `start`/`end` clamping, coordinates single active media playback per document across
 * both audio and video blocks, observes tile visibility with public `trimMemory()`, and provides
 * an inline editor omitting ruleset defaults while preserving `NOM-EXT-001` unknown fields.
 */

import { createManagedAudioLoader } from "./audio_source_loader.js";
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
    formatMediaClipRangeBadge,
    getBlockFieldValue,
    isSameInlineEditSession,
    normalizeBlockEnum,
    notifyDocumentMediaPlay,
    setBlockFieldValue,
    subscribeDocumentMediaPlay,
} from "./media_block_shared.js";
import { createMediaIcon } from "./media_icons.js";
import {
    BLOCK_ALIGN_VALUES,
    BLOCK_WIDTH_VALUES,
    collectVaultAudioFiles,
    extractFileName,
    getMediaFormatBadge,
    isSafeVaultAudioPath,
    isValidNomStringScalar,
    normalizeVideoTimestampSeconds,
    splitStemExtension,
} from "./media_model.js";
import { logMediaPlayRejection } from "./media_playback_diagnostics.js";

export const AUDIO_BLOCK_TAG_NAME = "stratomicon-audio-block";

/** @type {WeakMap<HTMLElement, AudioBlockHostState>} */
const BLOCK_STATES = new WeakMap();

/** @type {Readonly<ShellPluginApi> | null} */
let activeShellHandle = null;

/**
 * @typedef {{
 *   abortCleanup: (() => void) | null,
 *   activeAudioElement: HTMLAudioElement | null,
 *   copyFeedbackTimerId: ReturnType<typeof setTimeout> | null,
 *   disposed: boolean,
 *   editorBlock: NomBlock | null,
 *   generation: number,
 *   loader: { dispose: () => void, getProbeState?: () => import("./media_playback_diagnostics.js").MediaProbeDiagnosticState, load?: (source: any, opts?: any) => void, restoreIfTrimmed?: () => void, trimMemory?: () => void } | null,
 *   mediaLinkSession: Readonly<MediaLinkSessionHandle> | null,
 *   pickerDebounceTimerId: ReturnType<typeof setTimeout> | null,
 *   playCoordinationCleanup: (() => void) | null,
 *   pluginContext: NomPluginContext | null,
 *   shouldAutoPlayOnLoad: boolean,
 *   visibilityCleanup: (() => void) | null,
 * }} AudioBlockHostState
 */

/**
 * Registers `<stratomicon-audio-block>` idempotently in `globalObject.customElements`.
 * @param {StratomiconGlobalObject} [globalObject] Target window or test global scope.
 */
export function registerAudioBlockElement(globalObject = globalThis) {
    const registry = globalObject?.customElements;
    const rawBaseElement = globalObject?.HTMLElement ?? globalThis?.HTMLElement;
    if (!registry || typeof registry.define !== "function" || typeof rawBaseElement !== "function") {
        return;
    }
    if (typeof registry.get === "function" && registry.get(AUDIO_BLOCK_TAG_NAME)) {
        return;
    }
    const BaseElement = /** @type {typeof HTMLElement} */ (/** @type {unknown} */ (rawBaseElement));

    class StratomiconAudioBlock extends BaseElement {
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
         * Pauses active playback and reclaims audio buffers cleanly.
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
                isSameRestingAudioSession(previousNom, nextNomContext)
            ) {
                return;
            }
            renderBlockHost(this, state);
        }
    }

    registry.define(AUDIO_BLOCK_TAG_NAME, StratomiconAudioBlock);
}

/**
 * Registers the active Shell API so resting `app-media::audio` blocks route `Open` via Shell file handling.
 * @param {Readonly<ShellPluginApi> | null} shellApi Active Shell API or `null` on teardown.
 */
export function setAudioBlockActiveShellHandle(shellApi) {
    activeShellHandle = shellApi ?? null;
}

/**
 * Builds the inline Edit view with searchable vault audio picker, `start`/`end` trim offsets,
 * layout/playback options, default-omitting AST updates, and `NOM-EXT-001` preservation.
 * @param {Document} documentObject DOM factory.
 * @param {NomBlock} block Mutable block AST node.
 * @param {AudioBlockHostState} state Per-host state.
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

    const fields = readAudioBlockFields(block);

    const wrapper = documentObject.createElement("div");
    wrapper.className = "media-block-editor audio-block-editor field-stack";

    const errorBanner = documentObject.createElement("div");
    errorBanner.className = "media-block-error-inline";
    errorBanner.setAttribute("role", "alert");
    errorBanner.hidden = true;

    const showInlineError = (message) => {
        errorBanner.textContent = message;
        errorBanner.hidden = message.length === 0;
    };

    const sourceRow = buildBlockTextFieldControl(documentObject, {
        label: "Vault audio path",
        placeholder: "assets/audio/track.mp3",
        ui,
        value: fields.src,
    });
    const captionRow = buildBlockTextFieldControl(documentObject, {
        label: "Caption",
        placeholder: "Optional caption shown below the audio player",
        ui,
        value: fields.caption,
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
    layoutRow.className = "media-block-controls-grid audio-block-layout-grid";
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
    layoutRow.append(alignSelect.group, widthSelect.group);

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
            showInlineError("Audio path must be 512 characters or fewer without control characters.");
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
        collectEntries: collectVaultAudioFiles,
        documentObject,
        emptyMatchesText: "No vault audio files match this filter.",
        emptyVaultText: "No supported audio files found in this vault yet.",
        filterAriaLabel: "Filter vault audio files",
        filterPlaceholder: "Filter vault audio files...",
        getPluginContext: getContext,
        listAriaLabel: "Vault audio files",
        nounPlural: "audio files",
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
 * Builds the Canonical Framed Block Card resting view with a lightweight click-to-load audio
 * facade (zero eager `<audio>` preload on resting blocks) that mounts `<audio>` strictly on play click.
 * @param {HTMLElement} host Custom element host.
 * @param {Document} documentObject DOM factory.
 * @param {NomBlock} block Block AST node.
 * @param {AudioBlockHostState} state Per-host state.
 * @param {number} renderGeneration Monotonic render token.
 * @returns {HTMLDivElement}
 */
function buildBlockRestingView(host, documentObject, block, state, renderGeneration) {
    const pluginContext = state.pluginContext;
    const nom = pluginContext.nom;
    const ui = pluginContext.ui ?? null;
    const isEmbedded = Boolean(nom.embedded);
    nom.onRegisterCardChrome?.(isEmbedded ? "default" : "framed");

    const fields = readAudioBlockFields(block);
    const sourcePath = fields.src.trim();
    const captionText = fields.caption.trim();

    const wrapper = documentObject.createElement("div");
    wrapper.className = isEmbedded
        ? "media-block-resting audio-block-resting media-block-embedded"
        : "media-block-resting audio-block-resting";
    if (isEmbedded) {
        wrapper.setAttribute("data-embedded", "true");
    } else {
        const header = buildBlockRestingHeader(documentObject, {
            activeShellHandle,
            clearCopyTimer: () => clearCopyTimer(state),
            copyLabel: "audio path",
            emptyBadgeLabel: "Audio",
            isSafePath: isSafeVaultAudioPath,
            nom,
            openTitle: "Open audio",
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
    stage.className = "media-block-stage audio-block-stage";
    stage.setAttribute("data-align", fields.align);
    stage.setAttribute("data-width", fields.width);
    wrapper.appendChild(stage);

    if (isEmbedded) {
        const embeddedOpenButton = buildEmbeddedOpenButton(documentObject, {
            activeShellHandle,
            isSafePath: isSafeVaultAudioPath,
            openTitle: "Open audio",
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
            ? "No audio selected"
            : "Click to select an audio file...";
        stage.appendChild(placeholder);
    } else if (!isSafeVaultAudioPath(sourcePath)) {
        const notice = documentObject.createElement("div");
        notice.className = "media-block-missing";
        notice.setAttribute("role", "alert");
        notice.textContent = `Invalid vault audio path: ${sourcePath}`;
        stage.appendChild(notice);
    } else {
        const mountFacade = () => {
            disposeActiveAudioPlayer(state);
            const facade = documentObject.createElement("div");
            facade.className = "audio-block-facade";
            facade.setAttribute("data-audio-facade", "true");

            const playButton = documentObject.createElement("button");
            playButton.type = "button";
            playButton.className = "audio-block-play-btn";
            playButton.setAttribute("data-action", "play-audio-block");
            playButton.setAttribute("aria-label", `Play ${extractFileName(sourcePath)}`);
            playButton.appendChild(createMediaIcon(documentObject, "play", { size: "sm", ui }));

            playButton.addEventListener("mousedown", (event) => {
                event.preventDefault();
                event.stopPropagation();
            });
            playButton.addEventListener("click", (event) => {
                event.stopPropagation();
                mountActiveAudioPlayer(true);
            });

            const metaWrap = documentObject.createElement("div");
            metaWrap.className = "audio-block-meta";

            const fileName = extractFileName(sourcePath);
            const { stem } = splitStemExtension(fileName);
            const title = documentObject.createElement("div");
            title.className = "audio-block-title";
            title.textContent = stem || fileName;

            const pill = documentObject.createElement("span");
            pill.className = "audio-block-pill skit-tabular";
            const rangeSummary = formatMediaClipRangeBadge(fields.start, fields.end);
            pill.textContent =
                rangeSummary.length > 0
                    ? `${getMediaFormatBadge(sourcePath)} · ${rangeSummary}`
                    : getMediaFormatBadge(sourcePath);

            metaWrap.append(title, pill);

            const emblem = documentObject.createElement("div");
            emblem.className = "audio-block-emblem";
            emblem.appendChild(createMediaIcon(documentObject, "audio", { size: "sm", ui }));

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

            facade.append(playButton, metaWrap, emblem);
            stage.replaceChildren(facade);
        };

        const mountActiveAudioPlayer = (autoPlayOnLoad = false) => {
            if (state.disposed || state.generation !== renderGeneration) {
                return;
            }
            disposeActiveAudioPlayer(state);
            state.shouldAutoPlayOnLoad = Boolean(autoPlayOnLoad);

            const audio = documentObject.createElement("audio");
            audio.className = "audio-block-audio";
            audio.controls = true;
            audio.preload = "metadata";
            audio.loop = fields.loop;
            audio.muted = fields.muted;
            audio.setAttribute("controls", "");
            audio.setAttribute("aria-label", extractFileName(sourcePath));
            audio.addEventListener("click", (event) => {
                event.stopPropagation();
            });

            const startOffset = fields.start !== null && fields.start > 0 ? fields.start : 0;
            const endOffset =
                fields.end !== null && fields.end > startOffset ? fields.end : null;

            const audioFileName = extractFileName(sourcePath);
            const audioTitle = splitStemExtension(audioFileName).stem || audioFileName || "Audio";
            const ownerWindowId =
                typeof host.closest === "function"
                    ? (/** @type {HTMLElement | null} */ (host.closest(".tile-window"))?.dataset
                          ?.windowId ?? null)
                    : null;
            const syncAudioMediaLink = (playingOverride = null) => {
                const current = Number(audio.currentTime ?? 0);
                const duration = Number(audio.duration ?? 0);
                const rate = Number(audio.playbackRate ?? 1);
                const playing =
                    typeof playingOverride === "boolean"
                        ? playingOverride
                        : audio.paused === false && !audio.ended;
                state.mediaLinkSession?.update({
                    currentTimeSeconds: Number.isFinite(current) ? current : 0,
                    durationSeconds: Number.isFinite(duration) ? duration : 0,
                    kind: "audio",
                    playbackRate: Number.isFinite(rate) && rate > 0 ? rate : 1,
                    playing,
                    subtitle: sourcePath,
                    title: audioTitle,
                });
            };
            if (typeof activeShellHandle?.media?.registerSession === "function") {
                state.mediaLinkSession = activeShellHandle.media.registerSession({
                    canNext: false,
                    canPrevious: false,
                    canSeek: true,
                    currentTimeSeconds: startOffset,
                    durationSeconds: 0,
                    kind: "audio",
                    onFocusSource: () => {
                        host.scrollIntoView?.({ behavior: "smooth", block: "center" });
                        audio.focus?.();
                    },
                    onPause: () => {
                        try {
                            audio.pause?.();
                        } catch {
                            // Ignore pause errors.
                        }
                        syncAudioMediaLink(false);
                    },
                    onPlay: () => {
                        try {
                            const playPromise = audio.play?.();
                            if (playPromise && typeof playPromise.catch === "function") {
                                void playPromise.catch((error) => {
                                    logMediaPlayRejection({
                                        error,
                                        log: pluginContext.log ?? null,
                                        mediaKind: "audio",
                                        probeReport: state.loader?.getProbeState?.().report ?? null,
                                        source: { relativePath: sourcePath, sourceKind: "vault" },
                                    });
                                });
                            }
                        } catch (error) {
                            logMediaPlayRejection({
                                error,
                                log: pluginContext.log ?? null,
                                mediaKind: "audio",
                                probeReport: state.loader?.getProbeState?.().report ?? null,
                                source: { relativePath: sourcePath, sourceKind: "vault" },
                            });
                        }
                        syncAudioMediaLink(true);
                    },
                    onSeekTo: (seconds) => {
                        try {
                            audio.currentTime = seconds;
                        } catch {
                            // Ignore seek errors.
                        }
                        syncAudioMediaLink();
                    },
                    onStop: () => {
                        try {
                            audio.pause?.();
                            audio.currentTime = startOffset;
                        } catch {
                            // Ignore stop errors.
                        }
                        syncAudioMediaLink(false);
                    },
                    playbackRate: 1,
                    playing: false,
                    subtitle: sourcePath,
                    title: audioTitle,
                    windowId: ownerWindowId,
                });
            }

            audio.addEventListener("play", () => {
                state.shouldAutoPlayOnLoad = false;
                notifyDocumentMediaPlay(documentObject, host);
                syncAudioMediaLink(true);
            });
            audio.addEventListener("pause", () => {
                syncAudioMediaLink(false);
            });
            audio.addEventListener("ended", () => {
                syncAudioMediaLink(false);
            });
            audio.addEventListener("loadedmetadata", () => {
                syncAudioMediaLink();
            });
            audio.addEventListener("ratechange", () => {
                syncAudioMediaLink();
            });
            audio.addEventListener("timeupdate", () => {
                const current = Number(audio.currentTime ?? 0);
                if (endOffset !== null && Number.isFinite(current) && current >= endOffset) {
                    if (fields.loop) {
                        try {
                            audio.currentTime = startOffset;
                        } catch {
                            // Ignore seek errors in synthetic mocks.
                        }
                    } else {
                        try {
                            audio.pause?.();
                        } catch {
                            // Ignore pause errors in synthetic mocks.
                        }
                    }
                }
                syncAudioMediaLink();
            });

            stage.replaceChildren(audio);
            state.activeAudioElement = audio;

            state.playCoordinationCleanup = subscribeDocumentMediaPlay(
                documentObject,
                (activeSource) => {
                    if (activeSource !== host && state.activeAudioElement === audio) {
                        try {
                            audio.pause?.();
                        } catch {
                            // Ignore pause errors in synthetic mocks.
                        }
                    }
                }
            );

            const loader = createManagedAudioLoader({
                audioElement: audio,
                files:
                    /** @type {{ files?: Readonly<PluginFilesApi> | null }} */ (pluginContext)
                        .files ?? null,
                globalObject: nom.globalObject ?? globalThis,
                log: pluginContext.log ?? null,
                onError: (message) => {
                    if (state.disposed || state.generation !== renderGeneration) {
                        return;
                    }
                    disposeActiveAudioPlayer(state);
                    const notice = documentObject.createElement("div");
                    notice.className = "media-block-missing";
                    notice.setAttribute("role", "alert");
                    notice.textContent = message || `Audio not found: ${sourcePath}`;
                    stage.replaceChildren(notice);
                },
                onLoaded: () => {
                    if (
                        state.disposed ||
                        state.generation !== renderGeneration ||
                        !state.shouldAutoPlayOnLoad
                    ) {
                        return;
                    }
                    state.shouldAutoPlayOnLoad = false;
                    if (typeof audio.play === "function") {
                        try {
                            const playPromise = audio.play();
                            if (playPromise && typeof playPromise.catch === "function") {
                                void playPromise.catch((error) => {
                                    logMediaPlayRejection({
                                        error,
                                        log: pluginContext.log ?? null,
                                        mediaKind: "audio",
                                        probeReport: state.loader?.getProbeState?.().report ?? null,
                                        source: { relativePath: sourcePath, sourceKind: "vault" },
                                    });
                                });
                            }
                        } catch (error) {
                            logMediaPlayRejection({
                                error,
                                log: pluginContext.log ?? null,
                                mediaKind: "audio",
                                probeReport: state.loader?.getProbeState?.().report ?? null,
                                source: { relativePath: sourcePath, sourceKind: "vault" },
                            });
                        }
                    }
                },
                scope: "lazy",
                signal: pluginContext.signal ?? null,
                transport: pluginContext.transport,
            });
            state.loader = loader;
            loader.load(
                { kind: "vault", relativePath: sourcePath },
                { initialSeekSeconds: startOffset }
            );
            if (
                state.activeAudioElement !== audio ||
                state.disposed ||
                state.generation !== renderGeneration
            ) {
                return;
            }
            notifyDocumentMediaPlay(documentObject, host);
            if (state.shouldAutoPlayOnLoad && typeof audio.play === "function") {
                try {
                    const playPromise = audio.play();
                    if (playPromise && typeof playPromise.then === "function") {
                        void playPromise.then(
                            () => {
                                if (state.activeAudioElement === audio) {
                                    state.shouldAutoPlayOnLoad = false;
                                }
                            },
                            (error) => {
                                logMediaPlayRejection({
                                    error,
                                    log: pluginContext.log ?? null,
                                    mediaKind: "audio",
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

        const isAudioActivelyPlaying = () =>
            state.activeAudioElement !== null &&
            state.activeAudioElement.paused === false &&
            !state.activeAudioElement.ended;

        state.visibilityCleanup = attachBlockTileVisibility(host, ui, {
            onHide: () => {
                state.shouldAutoPlayOnLoad = false;
            },
            onRestore: () => {
                if (!state.disposed) {
                    state.loader?.restoreIfTrimmed?.();
                }
            },
            onTrim: () => {
                if (!isAudioActivelyPlaying()) {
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
 * @param {AudioBlockHostState} state Per-host state.
 */
function clearCopyTimer(state) {
    if (state.copyFeedbackTimerId !== null) {
        clearTimeout(state.copyFeedbackTimerId);
        state.copyFeedbackTimerId = null;
    }
}

/**
 * Clears any pending picker filter debounce timer on `state`.
 * @param {AudioBlockHostState} state Per-host state.
 */
function clearPickerTimer(state) {
    if (state.pickerDebounceTimerId !== null) {
        clearTimeout(state.pickerDebounceTimerId);
        state.pickerDebounceTimerId = null;
    }
}

/**
 * Releases any mounted `<audio>` player loader and play-coordination subscription.
 * @param {AudioBlockHostState} state Per-host state.
 */
function disposeActiveAudioPlayer(state) {
    state.shouldAutoPlayOnLoad = false;
    if (state.mediaLinkSession !== null) {
        state.mediaLinkSession.unregister();
        state.mediaLinkSession = null;
    }
    if (typeof state.playCoordinationCleanup === "function") {
        state.playCoordinationCleanup();
        state.playCoordinationCleanup = null;
    }
    if (state.activeAudioElement !== null) {
        try {
            state.activeAudioElement.pause?.();
        } catch {
            // Ignore pause errors during teardown.
        }
        state.activeAudioElement = null;
    }
    if (state.loader !== null) {
        state.loader.dispose();
        state.loader = null;
    }
}

/**
 * Disposes timers, observers, abort listeners, and audio loaders for `host`.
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
    disposeActiveAudioPlayer(state);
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
 * Returns or initializes the per-host state record in `BLOCK_STATES`.
 * @param {HTMLElement} host Custom element host.
 * @returns {AudioBlockHostState}
 */
function getOrCreateBlockState(host) {
    let state = BLOCK_STATES.get(host);
    if (!state) {
        state = {
            abortCleanup: null,
            activeAudioElement: null,
            copyFeedbackTimerId: null,
            disposed: false,
            editorBlock: null,
            generation: 0,
            loader: null,
            mediaLinkSession: null,
            pickerDebounceTimerId: null,
            playCoordinationCleanup: null,
            pluginContext: null,
            shouldAutoPlayOnLoad: false,
            visibilityCleanup: null,
        };
        BLOCK_STATES.set(host, state);
    }
    return state;
}

/**
 * Returns true when an incoming `.nom` context update keeps the exact same non-empty resting
 * audio block mounted so playback state is preserved on Display <-> Edit toggles.
 * @param {Readonly<NomHandlerViewContext>} previousNom Previous context.
 * @param {Readonly<NomHandlerViewContext>} nextNom Incoming context.
 * @returns {boolean}
 */
function isSameRestingAudioSession(previousNom, nextNom) {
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
    return readAudioBlockFields(nextNom.block).src.trim().length > 0;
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
 * Extracts and normalizes all typed `app-media::audio` block fields once for editor or resting views.
 * @param {NomBlock} block Block AST node.
 */
function readAudioBlockFields(block) {
    return {
        align: normalizeBlockEnum(
            getBlockFieldValue(block, "align", "center"),
            BLOCK_ALIGN_VALUES,
            "center"
        ),
        caption: getBlockFieldValue(block, "caption", ""),
        end: normalizeVideoTimestampSeconds(getBlockFieldValue(block, "end", "")),
        loop: parseBoolField(getBlockFieldValue(block, "loop", "false")),
        muted: parseBoolField(getBlockFieldValue(block, "muted", "false")),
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
 * @param {AudioBlockHostState} state Per-host state.
 */
function renderBlockHost(host, state) {
    clearCopyTimer(state);
    clearPickerTimer(state);
    disposeActiveAudioPlayer(state);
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
 * Pauses active audio playback and trims the audio loader on memory pressure or tile hide.
 * @param {HTMLElement} host Custom element host.
 */
function trimBlockHostMemory(host) {
    const state = BLOCK_STATES.get(host);
    if (!state || state.disposed) {
        return;
    }
    state.shouldAutoPlayOnLoad = false;
    try {
        state.activeAudioElement?.pause?.();
    } catch {
        // Ignore pause errors.
    }
    state.loader?.trimMemory?.();
}
