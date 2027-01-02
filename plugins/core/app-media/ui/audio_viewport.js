// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Reusable interactive audio player viewport shared by the multi-window `app-media:viewer`
 * Tile Window and the embedded `<stratomicon-media-viewer>` `file_handler` fallback element.
 *
 * Built on `media_viewport_shared.js` and `media_transport_shared.js`: provides a centered
 * theme-aware track card, persistent custom transport HUD, `WindowShell` 4-tier presentation
 * modes with hover-reveal overlay toolbar, seek/A-B loop/speed/volume, timestamp copy, playback
 * position resume, optional auto-advance, and unified keyboard shortcuts matching video.
 */

import { extractAudioArtworkForFile } from "./audio_artwork.js";
import { buildAudioViewportDom, mountAudioMoreMenu, syncAudioHudDom } from "./audio_hud.js";
import { createManagedAudioLoader } from "./audio_source_loader.js";
import {
    formatProbeContextClause,
    selectPrimaryProbeWarningMessage,
} from "./media_error_messages.js";
import { createMediaMetaBarController } from "./media_meta_bar.js";
import {
    MEDIA_PLAYBACK_RATES,
    extractFileName,
    extractLowercaseExtension,
    formatBitrate,
    formatByteSize,
    formatDuration,
    getMediaFormatBadge,
    normalizeMediaPreferences,
    splitStemExtension,
} from "./media_model.js";
import { logMediaPlayRejection } from "./media_playback_diagnostics.js";
import { isSafeRasterArtworkMime } from "./media_security.js";
import { createMediaStatusBannerController } from "./media_status_banner.js";
import {
    LONG_SEEK_STEP_SECONDS,
    RESUME_REPORT_INTERVAL_MS,
    bindScrubBarPointerDrag,
    bindSharedMediaElementEvents,
    copyMediaPlaybackTimestamp,
    handleSharedPlaybackKeyDown,
    isTextInputEventTarget,
    readMediaBufferedEndSeconds,
    updateAbLoopPoints,
} from "./media_transport_shared.js";
import {
    createPresentationOverlayController,
    createSiblingNavigationHelper,
    createVaultMediaDeleter,
    getMediaSourceKey,
    normalizeMediaFileDescriptor,
    openAnchoredMenuPopover,
    openVaultMediaExternally,
    revealVaultMediaInExplorer,
} from "./media_viewport_shared.js";

/**
 * @typedef {{
 *   currentTimeSeconds: number,
 *   durationSeconds: number,
 *   isFullscreen: boolean,
 *   loop: boolean,
 *   loopA: number | null,
 *   loopB: number | null,
 *   muted: boolean,
 *   playbackRate: number,
 *   playing: boolean,
 *   presentationMode: WindowPresentationMode,
 *   showMeta: boolean,
 *   volume: number,
 * }} AudioViewportState
 */

/**
 * Mounts an interactive audio player viewport inside `container` and returns a live controller.
 * @param {{
 *   canRestore?: (() => boolean) | null,
 *   container: HTMLElement,
 *   documentObject?: Document,
 *   file: Record<string, any>,
 *   files?: Readonly<PluginFilesApi> | null,
 *   globalObject?: StratomiconGlobalObject,
 *   initialResumeTimeSeconds?: number,
 *   initialShowMeta?: boolean,
 *   isInteractionBlocked?: (() => boolean) | null,
 *   loaderScope?: "lazy" | "workspace",
 *   log?: Readonly<PluginLogApi> | null,
 *   onDimensionsLoaded?: ((metrics: { durationSeconds: number, naturalHeight: number, naturalWidth: number, relativePath: string }) => void) | null,
 *   onFileDeleted?: ((relativePath: string) => void) | null,
 *   onNavigateSibling?: ((nextRelativePath: string) => void) | null,
 *   onNavigateSystemSibling?: ((offset: -1 | 1) => Promise<void> | void) | null,
 *   onOpenInWindow?: ((relativePath: string) => void) | null,
 *   onPlaybackPositionUpdate?: ((relativePath: string, currentTimeSeconds: number, durationSeconds: number) => void) | null,
 *   onPlaybackStateChange?: ((snapshot: { canNext: boolean, canPrevious: boolean, currentTimeSeconds: number, durationSeconds: number, playbackRate: number, playing: boolean, subtitle: string, title: string }) => void) | null,
 *   onProbeReport?: ((payload: { relativePath: string, sourceKey: string, state: import("./media_playback_diagnostics.js").MediaProbeDiagnosticState }) => void) | null,
 *   onShowMetaChange?: ((showMeta: boolean) => void) | null,
 *   preferences?: Partial<import("./media_model.js").MediaPreferences> | null,
 *   shell?: Partial<ShellPluginApi> | null,
 *   siblings?: Array<VaultFileEntry>,
 *   signal?: AbortSignal | null,
 *   transport?: Readonly<ScopedPluginTransport> | StratomiconTransport | null,
 *   ui?: Readonly<StratomiconUiApi> | null,
 *   windowShell?: Readonly<WindowShellApi> | null,
 * }} options Viewport configuration.
 */
export function createAudioViewportController(options) {
    const documentObject = options.documentObject ?? options.container.ownerDocument;
    const globalObject = options.globalObject ?? globalThis;
    const ui = options.ui ?? null;
    const log = options.log ?? null;
    const shell = options.shell ?? null;
    const windowShell = options.windowShell ?? null;
    const prefs = normalizeMediaPreferences(options.preferences);

    /** @type {Array<() => void>} */
    const disposers = [];
    let currentFile = normalizeMediaFileDescriptor(options.file);
    let siblings = Array.isArray(options.siblings) ? options.siblings : [];
    let autoplayPendingOnLoad = false;
    let artworkGeneration = 0;
    /** @type {AbortController | null} */
    let artworkAbortController = null;
    /** @type {string | null} */
    let artworkBlobUrl = null;
    let disposed = false;
    let endedNaturally = false;
    let isApplyingProgrammaticVolume = false;
    let isSourceLoadPending = false;
    let isTrimmed = false;
    let lastReportedPositionMs = 0;
    /** @type {string | null} */
    let suppressedResumePath = null;
    /** @type {{ close: () => void } | null} */
    let activePopover = null;

    const overlayService =
        typeof ui?.overlays?.createOverlayService === "function"
            ? ui.overlays.createOverlayService({
                  documentObject,
                  globalObject,
                  shell: shell ?? null,
              })
            : null;
    if (overlayService !== null) {
        disposers.push(() => overlayService.dispose());
    }

    const userOverrides = {
        loop: false,
        muted: false,
    };

    /** @type {AudioViewportState} */
    const state = {
        currentTimeSeconds: 0,
        durationSeconds: 0,
        isFullscreen: false,
        loop: prefs.audioLoop,
        loopA: null,
        loopB: null,
        muted: prefs.audioMuted,
        playbackRate: 1,
        playing: false,
        presentationMode: "normal",
        showMeta: typeof options.initialShowMeta === "boolean" ? options.initialShowMeta : true,
        volume: 1,
    };

    const dom = buildAudioViewportDom(documentObject, {
        hasOpenInWindow: typeof options.onOpenInWindow === "function",
        ui,
    });
    options.container.replaceChildren(dom.shell);

    const closeActivePopover = () => {
        if (activePopover !== null) {
            const handle = activePopover;
            activePopover = null;
            handle.close();
        }
    };

    const statusBannerController = createMediaStatusBannerController({
        banner: dom.statusBanner,
        documentObject,
        globalObject,
        log,
        shell,
        ui,
    });
    disposers.push(() => statusBannerController.dispose());

    let fatalStatusMessage = "";
    let probeWarningMessage = "";

    const syncStatusBanner = () => {
        if (fatalStatusMessage.length > 0) {
            statusBannerController.update({ message: fatalStatusMessage, tone: "error" });
        } else if (probeWarningMessage.length > 0) {
            statusBannerController.update({ message: probeWarningMessage, tone: "warn" });
        } else {
            statusBannerController.update({ message: "", tone: "error" });
        }
    };

    const setStatusError = (message) => {
        fatalStatusMessage = typeof message === "string" ? message : "";
        syncStatusBanner();
    };

    let notifyPlaybackState = () => {};

    const syncHud = () => {
        if (disposed) {
            return;
        }
        syncAudioHudDom(
            dom,
            documentObject,
            {
                bufferedEndSeconds: readMediaBufferedEndSeconds(dom.audio),
                currentTimeSeconds: state.currentTimeSeconds,
                durationSeconds: state.durationSeconds,
                loop: state.loop,
                loopA: state.loopA,
                loopB: state.loopB,
                muted: state.muted,
                playbackRate: state.playbackRate,
                playing: state.playing,
                showMeta: state.showMeta,
                volume: state.volume,
            },
            ui
        );
    };

    /** @type {ReturnType<typeof createMediaMetaBarController> | null} */
    let metaBarController = null;

    const presentationOverlay = createPresentationOverlayController({
        chromeElements: [dom.toolbar, dom.statusBanner, dom.hud, dom.metaBar],
        documentObject,
        fullscreenButton: dom.fullscreenButton,
        isKeepVisible: () =>
            !state.playing ||
            activePopover !== null ||
            overlayService?.isModalOpen?.() === true ||
            metaBarController?.isOverlayOpen() === true,
        onModeChange: (nextMode) => {
            state.presentationMode = nextMode;
            state.isFullscreen = nextMode === "app-fullscreen" || nextMode === "os-fullscreen";
            syncHud();
        },
        paneFullButton: dom.paneFullButton,
        shellElement: dom.shell,
        stageTarget: dom.stage,
        ui,
        windowShell,
    });
    state.presentationMode = presentationOverlay.getMode();
    state.isFullscreen = presentationOverlay.isFullscreen();
    disposers.push(() => presentationOverlay.dispose());

    metaBarController = createMediaMetaBarController({
        documentObject,
        globalObject,
        log,
        metaBar: dom.metaBar,
        onOverlayOpenChange: (open) => {
            if (open) {
                presentationOverlay.revealOverlay();
            } else {
                presentationOverlay.scheduleAutoHide();
            }
        },
        shell,
        ui,
    });
    disposers.push(() => metaBarController?.dispose());

    const reportPlaybackPosition = (force = false) => {
        if (
            disposed ||
            endedNaturally ||
            isSourceLoadPending ||
            state.durationSeconds <= 0 ||
            currentFile.sourceKind !== "vault" ||
            currentFile.relativePath.length === 0 ||
            suppressedResumePath === currentFile.relativePath ||
            typeof options.onPlaybackPositionUpdate !== "function"
        ) {
            return;
        }
        const now = Date.now();
        if (!force && now - lastReportedPositionMs < RESUME_REPORT_INTERVAL_MS) {
            return;
        }
        lastReportedPositionMs = now;
        const currentTime = Number(dom.audio.currentTime ?? state.currentTimeSeconds);
        const duration =
            state.durationSeconds > 0 ? state.durationSeconds : Number(dom.audio.duration ?? 0);
        if (Number.isFinite(currentTime) && Number.isFinite(duration)) {
            options.onPlaybackPositionUpdate(currentFile.relativePath, currentTime, duration);
        }
    };

    const siblingNav = createSiblingNavigationHelper({
        getCurrentFile: () => currentFile,
        getSiblings: () => siblings,
        isDisposed: () => disposed,
        navGroup: dom.navGroup,
        nextButton: dom.nextButton,
        onBeforeVaultNavigate: (navOptions) => {
            if (!navOptions.skipReportPosition) {
                reportPlaybackPosition(true);
            }
        },
        onNavigateSibling: options.onNavigateSibling ?? null,
        onNavigateSystemSibling: options.onNavigateSystemSibling ?? null,
        onUpdateCurrentFile: (patch) => {
            currentFile = { ...currentFile, ...patch };
        },
        prevButton: dom.prevButton,
        siblingReadout: dom.siblingReadout,
    });

    notifyPlaybackState = () => {
        const fileName = currentFile.fileName || "Audio";
        const { stem } = splitStemExtension(fileName);
        options.onPlaybackStateChange?.({
            canNext: siblingNav.canNavigateOffset(1),
            canPrevious: siblingNav.canNavigateOffset(-1),
            currentTimeSeconds: state.currentTimeSeconds,
            durationSeconds: state.durationSeconds,
            playbackRate: state.playbackRate,
            playing: state.playing,
            subtitle: currentFile.displayPath,
            title: stem || fileName,
        });
    };

    const pausePlayback = () => {
        autoplayPendingOnLoad = false;
        if (typeof dom.audio.pause === "function") {
            try {
                dom.audio.pause();
            } catch {
                // Ignore pause errors in synthetic DOM environments.
            }
        }
        state.playing = false;
        reportPlaybackPosition(true);
        presentationOverlay.revealOverlay();
        syncHud();
        notifyPlaybackState();
    };

    const startPlayback = () => {
        if (disposed || dom.audio.paused === false) {
            return;
        }
        endedNaturally = false;
        if (typeof dom.audio.play === "function") {
            const playbackSource = currentFile;
            try {
                const playResult = dom.audio.play();
                if (playResult && typeof playResult.catch === "function") {
                    void playResult.catch((error) => {
                        if (!disposed) {
                            const currentProbeState = loader.getProbeState();
                            logMediaPlayRejection({
                                error,
                                log,
                                mediaKind: "audio",
                                probeCapabilities: currentProbeState.capabilities,
                                probeReport: currentProbeState.report,
                                source: playbackSource,
                            });
                            if (error?.name === "NotSupportedError" && fatalStatusMessage.length === 0) {
                                const probeContext = formatProbeContextClause(
                                    currentProbeState.report,
                                    currentProbeState.capabilities
                                );
                                setStatusError(
                                    probeContext.length > 0
                                        ? `Could not start audio playback (NotSupportedError): ${probeContext}.`
                                        : "Could not start audio playback: this audio format or codec is not supported by the built-in viewer."
                                );
                            }
                            state.playing = false;
                            presentationOverlay.revealOverlay();
                            syncHud();
                            notifyPlaybackState();
                        }
                    });
                }
                state.playing = true;
            } catch (error) {
                const currentProbeState = loader.getProbeState();
                logMediaPlayRejection({
                    error,
                    log,
                    mediaKind: "audio",
                    probeCapabilities: currentProbeState.capabilities,
                    probeReport: currentProbeState.report,
                    source: playbackSource,
                });
                state.playing = false;
            }
        }
        syncHud();
        presentationOverlay.scheduleAutoHide();
        notifyPlaybackState();
    };

    const togglePlayback = () => {
        if (dom.audio.paused !== false) {
            startPlayback();
        } else {
            pausePlayback();
        }
    };

    const applyProgrammaticAudioState = () => {
        isApplyingProgrammaticVolume = true;
        try {
            dom.audio.muted = state.muted;
            dom.audio.volume = state.volume;
        } catch {
            // Ignore audio property errors in minimal mocks.
        } finally {
            isApplyingProgrammaticVolume = false;
        }
    };

    const applyPlaybackRateState = () => {
        try {
            dom.audio.defaultPlaybackRate = state.playbackRate;
            dom.audio.playbackRate = state.playbackRate;
        } catch {
            // Ignore playback rate errors in minimal mocks.
        }
    };

    const applyAudioPresentation = () => {
        dom.audio.loop = state.loop;
        applyProgrammaticAudioState();
        applyPlaybackRateState();
        syncHud();
    };

    const updateTrackHeader = () => {
        const displayName = currentFile.fileName || extractFileName(currentFile.displayPath);
        const { stem } = splitStemExtension(displayName);
        dom.titleNode.textContent = stem || displayName || "Audio";
        dom.formatPill.textContent = getMediaFormatBadge(displayName || currentFile.displayPath);
        /** @type {Array<string>} */
        const subtitleParts = [];
        const formattedDuration = formatDuration(state.durationSeconds);
        if (formattedDuration.length > 0) {
            subtitleParts.push(formattedDuration);
        }
        const bitrate = formatBitrate(currentFile.sizeBytes, state.durationSeconds);
        if (bitrate.length > 0) {
            subtitleParts.push(bitrate);
        }
        if (typeof currentFile.sizeBytes === "number" && currentFile.sizeBytes > 0) {
            subtitleParts.push(formatByteSize(currentFile.sizeBytes));
        }
        dom.subtitleLine.textContent = subtitleParts.join(" · ");
    };

    const updateMetadataBar = () => {
        /** @type {Array<string>} */
        const prefixParts = [];
        const formattedDuration = formatDuration(state.durationSeconds);
        if (formattedDuration.length > 0) {
            prefixParts.push(formattedDuration);
        }
        const bitrate = formatBitrate(currentFile.sizeBytes, state.durationSeconds);
        if (bitrate.length > 0) {
            prefixParts.push(bitrate);
        }
        prefixParts.push(getMediaFormatBadge(currentFile.fileName || currentFile.displayPath));
        if (typeof currentFile.sizeBytes === "number" && currentFile.sizeBytes >= 0) {
            prefixParts.push(formatByteSize(currentFile.sizeBytes));
        }
        metaBarController.update({
            displayPath: currentFile.displayPath,
            prefixParts,
            sourceKey: getMediaSourceKey(currentFile),
            sourceKind: currentFile.sourceKind,
            visible: state.showMeta,
        });
    };

    const urlBridge = /** @type {{ createObjectURL?: (blob: Blob) => string, revokeObjectURL?: (url: string) => void } | null | undefined} */ (
        globalObject?.URL ?? globalThis.URL
    );

    const clearEmbeddedArtwork = () => {
        if (artworkAbortController !== null) {
            artworkAbortController.abort();
            artworkAbortController = null;
        }
        if (artworkBlobUrl !== null) {
            const urlToRevoke = artworkBlobUrl;
            artworkBlobUrl = null;
            if (typeof urlBridge?.revokeObjectURL === "function") {
                try {
                    urlBridge.revokeObjectURL(urlToRevoke);
                } catch {
                    // Ignore already-revoked artwork Blob URLs during teardown.
                }
            }
        }
        dom.artworkImage.removeAttribute("src");
        dom.artworkImage.alt = "";
        dom.artworkImage.hidden = true;
        dom.infoSurface.hidden = false;
        dom.stage.setAttribute("data-has-artwork", "false");
    };

    const refreshEmbeddedArtwork = () => {
        artworkGeneration += 1;
        clearEmbeddedArtwork();
        if (disposed || isTrimmed || !prefs.audioShowEmbeddedArtwork) {
            return;
        }
        const requestGeneration = artworkGeneration;
        const capturedSourceKey = getMediaSourceKey(currentFile);
        const capturedEpoch = shell?.getVaultEpoch?.() ?? null;
        const capturedFile = currentFile;
        const abortController = new AbortController();
        artworkAbortController = abortController;

        void extractAudioArtworkForFile({
            file: capturedFile,
            globalObject,
            log,
            signal: abortController.signal,
            transport: options.transport,
        })
            .then((artwork) => {
                if (artworkAbortController === abortController) {
                    artworkAbortController = null;
                }
                if (
                    disposed ||
                    isTrimmed ||
                    abortController.signal.aborted ||
                    artworkGeneration !== requestGeneration ||
                    !prefs.audioShowEmbeddedArtwork ||
                    getMediaSourceKey(currentFile) !== capturedSourceKey ||
                    (shell?.getVaultEpoch?.() ?? null) !== capturedEpoch ||
                    artwork === null ||
                    !isSafeRasterArtworkMime(artwork.mimeType)
                ) {
                    return;
                }
                const BlobCtor = /** @type {typeof Blob | undefined} */ (
                    globalObject?.Blob ?? globalThis.Blob
                );
                const createObjectURL = urlBridge?.createObjectURL;
                if (typeof BlobCtor !== "function" || typeof createObjectURL !== "function") {
                    return;
                }
                const blob = new BlobCtor([/** @type {BlobPart} */ (artwork.bytes)], {
                    type: artwork.mimeType,
                });
                const nextUrl = createObjectURL.call(urlBridge, blob);
                if (
                    disposed ||
                    isTrimmed ||
                    artworkGeneration !== requestGeneration ||
                    !prefs.audioShowEmbeddedArtwork
                ) {
                    if (typeof urlBridge?.revokeObjectURL === "function") {
                        try {
                            urlBridge.revokeObjectURL(nextUrl);
                        } catch {
                            // Ignore teardown revocation errors.
                        }
                    }
                    return;
                }
                artworkBlobUrl = nextUrl;
                const displayName =
                    capturedFile.fileName || extractFileName(capturedFile.displayPath) || "Audio";
                dom.artworkImage.alt = `Cover artwork for ${displayName}`;
                dom.artworkImage.src = nextUrl;
                dom.artworkImage.hidden = false;
                dom.infoSurface.hidden = true;
                dom.stage.setAttribute("data-has-artwork", "true");
            })
            .catch(() => {
                if (artworkAbortController === abortController) {
                    artworkAbortController = null;
                }
            });
    };

    const loader = createManagedAudioLoader({
        audioElement: dom.audio,
        canRestore: options.canRestore ?? null,
        files: options.files ?? null,
        globalObject,
        log,
        onError: (message) => {
            isSourceLoadPending = false;
            state.playing = false;
            setStatusError(message);
            syncHud();
            notifyPlaybackState();
        },
        onLoaded: ({ durationSeconds }) => {
            isSourceLoadPending = false;
            state.durationSeconds = durationSeconds;
            state.currentTimeSeconds = Number(dom.audio.currentTime ?? 0) || 0;
            setStatusError("");
            applyAudioPresentation();
            updateTrackHeader();
            updateMetadataBar();
            options.onDimensionsLoaded?.({
                durationSeconds,
                naturalHeight: 0,
                naturalWidth: 0,
                relativePath: currentFile.relativePath,
            });
            notifyPlaybackState();
            const shouldAutoplay = autoplayPendingOnLoad;
            autoplayPendingOnLoad = false;
            if (
                shouldAutoplay &&
                !disposed &&
                (typeof options.canRestore !== "function" || options.canRestore()) &&
                options.isInteractionBlocked?.() !== true
            ) {
                startPlayback();
            }
        },
        onProbeReport: (probeState) => {
            if (!disposed) {
                probeWarningMessage = selectPrimaryProbeWarningMessage(probeState);
                syncStatusBanner();
                options.onProbeReport?.({
                    relativePath: currentFile.relativePath,
                    sourceKey: getMediaSourceKey(currentFile),
                    state: probeState,
                });
            }
        },
        scope: options.loaderScope ?? "lazy",
        signal: options.signal ?? null,
        transport: options.transport,
    });

    const seekToSeconds = (targetSeconds) => {
        if (!Number.isFinite(targetSeconds)) {
            return;
        }
        endedNaturally = false;
        const upper =
            state.durationSeconds > 0 ? state.durationSeconds : Number.MAX_SAFE_INTEGER;
        const clamped = Math.min(upper, Math.max(0, targetSeconds));
        try {
            dom.audio.currentTime = clamped;
        } catch {
            // Ignore seek errors on synthetic test audio elements.
        }
        state.currentTimeSeconds = clamped;
        syncHud();
        notifyPlaybackState();
    };

    const seekBySeconds = (deltaSeconds) => {
        const current = Number(dom.audio.currentTime ?? state.currentTimeSeconds);
        seekToSeconds((Number.isFinite(current) ? current : 0) + deltaSeconds);
    };

    const setVolumeLevel = (nextVolume) => {
        const clamped = Math.min(1, Math.max(0, Math.round(nextVolume * 100) / 100));
        userOverrides.muted = true;
        state.volume = clamped;
        state.muted = clamped <= 0;
        applyProgrammaticAudioState();
        syncHud();
    };

    const setAbLoopPoint = (point) => {
        const current = Number(dom.audio.currentTime ?? state.currentTimeSeconds) || 0;
        updateAbLoopPoints(state, current, point);
        syncHud();
    };

    const cycleAbLoopButton = () => {
        if (state.loopA === null) {
            setAbLoopPoint("a");
        } else if (state.loopB === null) {
            setAbLoopPoint("b");
        } else {
            setAbLoopPoint("clear");
        }
    };

    const copyCurrentTimestamp = () =>
        copyMediaPlaybackTimestamp({
            currentTimeSeconds: Number(dom.audio.currentTime ?? state.currentTimeSeconds),
            getSourceKey: () => getMediaSourceKey(currentFile),
            globalObject,
            isDisposed: () => disposed,
            shell,
        });

    const resetPlayback = () => {
        userOverrides.loop = false;
        userOverrides.muted = false;
        state.loop = prefs.audioLoop;
        state.loopA = null;
        state.loopB = null;
        state.muted = prefs.audioMuted;
        state.playbackRate = 1;
        state.volume = 1;
        applyAudioPresentation();
    };

    const fileDeleter = createVaultMediaDeleter({
        fallbackErrorMessage: "Could not delete this audio file.",
        files: options.files ?? null,
        getCurrentFile: () => currentFile,
        isDisposed: () => disposed,
        log,
        mediaKind: "audio",
        onAfterDelete: (deletedPath) => {
            suppressedResumePath = deletedPath;
            pausePlayback();
        },
        onBeforeDelete: (targetPath) => {
            suppressedResumePath = targetPath;
            pausePlayback();
        },
        onDeleteFailed: (targetPath) => {
            if (suppressedResumePath === targetPath) {
                suppressedResumePath = null;
            }
        },
        onFileDeleted: options.onFileDeleted ?? null,
        overlayService,
        setStatusError,
        shell,
        signal: options.signal ?? null,
    });

    const openMoreMenu = () => {
        metaBarController.closeOverlay();
        if (activePopover !== null) {
            closeActivePopover();
            return;
        }
        dom.moreButton.setAttribute("aria-expanded", "true");
        presentationOverlay.revealOverlay();
        activePopover = openAnchoredMenuPopover({
            anchor: dom.moreButton,
            ariaLabel: "More audio controls",
            documentObject,
            mount: (popoverContainer, close) => {
                mountAudioMoreMenu(documentObject, popoverContainer, close, {
                    actions: {
                        copyTimestamp: () => {
                            void copyCurrentTimestamp();
                        },
                        deleteFile: () => {
                            void fileDeleter.deleteCurrentFile();
                        },
                        openExternal: () => {
                            void openVaultMediaExternally({
                                fallbackErrorMessage: "Could not open this audio file externally.",
                                getCurrentFile: () => currentFile,
                                isDisposed: () => disposed,
                                log,
                                logEventName: "media.audio_open_external_failed",
                                setStatusError,
                                shell,
                                transport: options.transport,
                            });
                        },
                        resetPlayback,
                        revealInExplorer: () => {
                            void revealVaultMediaInExplorer({
                                fallbackErrorMessage:
                                    "Could not reveal this audio file in explorer.",
                                getCurrentFile: () => currentFile,
                                isDisposed: () => disposed,
                                log,
                                logEventName: "media.audio_reveal_failed",
                                shell,
                                transport: options.transport,
                            });
                        },
                        setPresentationMode: (mode) => {
                            void presentationOverlay.setMode(mode);
                        },
                    },
                    canDeleteFile: fileDeleter.canDelete(),
                    hasWindowShell: presentationOverlay.hasWindowShell(),
                    isDeletingFile: fileDeleter.isDeleting(),
                    isSystemFile: currentFile.sourceKind === "system",
                    presentationMode: presentationOverlay.getMode(),
                    ui,
                });
            },
            onClose: () => {
                activePopover = null;
                dom.moreButton.setAttribute("aria-expanded", "false");
                presentationOverlay.scheduleAutoHide();
            },
            overlayService,
            placement: "bottom",
        });
    };

    const cancelActiveInteractions = bindAudioInteractions({
        copyCurrentTimestamp,
        cycleAbLoopButton,
        disposers,
        dom,
        isApplyingProgrammaticVolume: () => isApplyingProgrammaticVolume,
        isInteractionBlocked: options.isInteractionBlocked ?? null,
        isSourceLoadPending: () => isSourceLoadPending,
        navigateSiblingByOffset: (offset, navOptions) => siblingNav.navigate(offset, navOptions),
        onArtworkError: () => {
            if (disposed || artworkBlobUrl === null) {
                return;
            }
            const extension =
                extractLowercaseExtension(currentFile.fileName || currentFile.displayPath) ||
                ".audio";
            void log?.warn?.(
                "media.audio_artwork_decode_failed",
                {
                    extension,
                    reason: "artwork_decode_failed",
                    sourceKind: currentFile.sourceKind,
                },
                `Embedded cover artwork failed to decode (${extension}); falling back to audio info.`
            );
            clearEmbeddedArtwork();
        },
        onAudioEnded: () => {
            endedNaturally = true;
            state.playing = false;
            presentationOverlay.revealOverlay();
            if (
                currentFile.sourceKind === "vault" &&
                typeof options.onPlaybackPositionUpdate === "function"
            ) {
                options.onPlaybackPositionUpdate(currentFile.relativePath, 0, state.durationSeconds);
            }
            syncHud();
            notifyPlaybackState();
            if (!state.loop && prefs.audioAutoAdvance) {
                siblingNav.navigate(1, { skipReportPosition: true });
            }
        },
        onAudioPause: () => {
            presentationOverlay.revealOverlay();
            notifyPlaybackState();
        },
        onAudioPlay: () => {
            endedNaturally = false;
            presentationOverlay.scheduleAutoHide();
            notifyPlaybackState();
        },
        onAudioRateChange: () => {
            notifyPlaybackState();
        },
        onAudioTimeUpdate: () => {
            notifyPlaybackState();
        },
        onOpenInWindow: options.onOpenInWindow
            ? () => options.onOpenInWindow?.(currentFile.relativePath)
            : null,
        openMoreMenu,
        reportPlaybackPosition,
        seekBySeconds,
        seekToSeconds,
        setAbLoopPoint,
        setPlaybackRate: (nextRate) => {
            if (MEDIA_PLAYBACK_RATES.includes(nextRate)) {
                state.playbackRate = nextRate;
                applyPlaybackRateState();
                syncHud();
                notifyPlaybackState();
            }
        },
        setUserMutedOverride: () => {
            userOverrides.muted = true;
        },
        setVolumeLevel,
        state,
        syncHud,
        toggleFullscreen: () => presentationOverlay.toggleFullscreen(),
        toggleInfo: () => {
            state.showMeta = !state.showMeta;
            updateMetadataBar();
            syncHud();
            options.onShowMetaChange?.(state.showMeta);
        },
        toggleLoop: () => {
            userOverrides.loop = true;
            state.loop = !state.loop;
            applyAudioPresentation();
        },
        toggleMute: () => {
            userOverrides.muted = true;
            state.muted = !state.muted;
            applyProgrammaticAudioState();
            syncHud();
        },
        togglePlayback,
    });

    const loadFile = (nextFile, loadOptions = {}) => {
        if (disposed) {
            return;
        }
        closeActivePopover();
        cancelActiveInteractions();
        pausePlayback();
        endedNaturally = false;
        isTrimmed = false;
        siblingNav.resetPending();
        suppressedResumePath = null;
        currentFile = normalizeMediaFileDescriptor(nextFile);
        state.currentTimeSeconds = 0;
        state.durationSeconds = 0;
        state.loopA = null;
        state.loopB = null;
        state.playing = false;
        autoplayPendingOnLoad = prefs.audioAutoplay;
        isSourceLoadPending = true;
        dom.audio.setAttribute("aria-label", currentFile.fileName || "Audio player");
        statusBannerController.reset();
        probeWarningMessage = "";
        setStatusError("");
        siblingNav.updateControls();
        updateTrackHeader();
        updateMetadataBar();
        applyAudioPresentation();
        notifyPlaybackState();
        refreshEmbeddedArtwork();

        const initialSeekSeconds =
            typeof loadOptions?.initialSeekSeconds === "number" &&
            Number.isFinite(loadOptions.initialSeekSeconds) &&
            loadOptions.initialSeekSeconds > 0
                ? loadOptions.initialSeekSeconds
                : 0;
        const loaderOpts = {
            cacheBustToken: loadOptions?.cacheBustToken,
            initialSeekSeconds,
        };
        if (currentFile.sourceKind === "system") {
            loader.load(
                {
                    displayPath: currentFile.displayPath,
                    fileName: currentFile.fileName,
                    fileUrl: currentFile.fileUrl,
                    kind: "system",
                    mimeType: currentFile.mimeType,
                    probeMedia: currentFile.probeMedia,
                    readBase64: currentFile.readBase64,
                    resolveMediaUrl: currentFile.resolveMediaUrl,
                    sizeBytes: currentFile.sizeBytes,
                },
                loaderOpts
            );
        } else {
            loader.load(
                {
                    kind: "vault",
                    relativePath: currentFile.relativePath,
                    sizeBytes: currentFile.sizeBytes,
                },
                loaderOpts
            );
        }
    };

    loadFile(currentFile, {
        initialSeekSeconds:
            prefs.audioResumePosition &&
            typeof options.initialResumeTimeSeconds === "number" &&
            Number.isFinite(options.initialResumeTimeSeconds) &&
            options.initialResumeTimeSeconds > 0
                ? options.initialResumeTimeSeconds
                : 0,
    });

    return {
        applyPreferences(nextPreferences) {
            const normalized = normalizeMediaPreferences(nextPreferences);
            const previousShowArtwork = prefs.audioShowEmbeddedArtwork;
            prefs.audioAutoAdvance = normalized.audioAutoAdvance;
            prefs.audioAutoplay = normalized.audioAutoplay;
            prefs.audioLoop = normalized.audioLoop;
            prefs.audioMuted = normalized.audioMuted;
            prefs.audioResumePosition = normalized.audioResumePosition;
            prefs.audioShowEmbeddedArtwork = normalized.audioShowEmbeddedArtwork;
            prefs.audioShowMetadata = normalized.audioShowMetadata;
            if (!userOverrides.loop) {
                state.loop = prefs.audioLoop;
            }
            if (!userOverrides.muted) {
                state.muted = prefs.audioMuted;
            }
            if (!disposed) {
                applyAudioPresentation();
                if (prefs.audioShowEmbeddedArtwork !== previousShowArtwork) {
                    if (prefs.audioShowEmbeddedArtwork) {
                        refreshEmbeddedArtwork();
                    } else {
                        artworkGeneration += 1;
                        clearEmbeddedArtwork();
                    }
                }
            }
        },
        canNavigateOffset: (offset) => siblingNav.canNavigateOffset(offset),
        dispose() {
            if (disposed) {
                return;
            }
            reportPlaybackPosition(true);
            disposed = true;
            artworkGeneration += 1;
            clearEmbeddedArtwork();
            closeActivePopover();
            cancelActiveInteractions();
            pausePlayback();
            for (const dispose of disposers) {
                dispose();
            }
            disposers.length = 0;
            loader.dispose();
        },
        elements: dom,
        getCurrentRelativePath: () => currentFile.relativePath,
        getCurrentSourceKey: () => getMediaSourceKey(currentFile),
        getPresentationMode: () => presentationOverlay.getMode(),
        getState: () => ({ ...state }),
        handleSystemSiblingBoundary: (offset) => siblingNav.handleSystemBoundary(offset),
        loadFile,
        navigateSiblingByOffset: (offset) => siblingNav.navigate(offset),
        openMoreMenu,
        pause: pausePlayback,
        play: startPlayback,
        reload(cacheBustToken = Date.now()) {
            loadFile(currentFile, { cacheBustToken });
        },
        restoreIfTrimmed() {
            if (!disposed) {
                const wasTrimmed = isTrimmed;
                isTrimmed = false;
                loader.restoreIfTrimmed();
                if (wasTrimmed && prefs.audioShowEmbeddedArtwork && artworkBlobUrl === null) {
                    refreshEmbeddedArtwork();
                }
            }
        },
        seekBySeconds,
        seekToSeconds,
        setPresentationMode: (mode) => presentationOverlay.setMode(mode),
        setShowMeta(visible) {
            const nextShowMeta = Boolean(visible);
            if (state.showMeta === nextShowMeta) {
                return;
            }
            state.showMeta = nextShowMeta;
            if (!disposed) {
                updateMetadataBar();
                syncHud();
            }
        },
        setSiblings(nextSiblings) {
            siblings = Array.isArray(nextSiblings) ? nextSiblings : [];
            siblingNav.updateControls();
            notifyPlaybackState();
        },
        togglePlayback,
        trimMemory() {
            isTrimmed = true;
            artworkGeneration += 1;
            clearEmbeddedArtwork();
            pausePlayback();
            loader.trimMemory();
        },
    };
}

/**
 * Binds HUD controls, pointer-captured scrubbing, `<audio>` events, and unified keyboard shortcuts.
 * @param {Record<string, any>} config Bound callbacks and DOM handles.
 * @returns {() => void}
 */
function bindAudioInteractions(config) {
    const { disposers, dom, state } = config;
    const on = (target, type, handler, listenerOptions = undefined) => {
        target.addEventListener(type, handler, listenerOptions);
        disposers.push(() => target.removeEventListener(type, handler, listenerOptions));
    };

    on(dom.prevButton, "click", () => config.navigateSiblingByOffset(-1));
    on(dom.nextButton, "click", () => config.navigateSiblingByOffset(1));
    on(dom.infoButton, "click", () => config.toggleInfo());
    on(dom.moreButton, "click", () => config.openMoreMenu());
    if (dom.openInWindowButton && typeof config.onOpenInWindow === "function") {
        on(dom.openInWindowButton, "click", () => config.onOpenInWindow());
    }

    on(dom.skipBackButton, "click", () => config.seekBySeconds(-LONG_SEEK_STEP_SECONDS));
    on(dom.playPauseButton, "click", () => config.togglePlayback());
    on(dom.skipForwardButton, "click", () => config.seekBySeconds(LONG_SEEK_STEP_SECONDS));
    on(dom.volumeButton, "click", () => config.toggleMute());
    on(dom.volumeSlider, "input", () => {
        const parsed = Number.parseFloat(dom.volumeSlider.value);
        if (Number.isFinite(parsed)) {
            config.setVolumeLevel(parsed);
        }
    });
    on(dom.loopButton, "click", () => config.toggleLoop());
    on(dom.abLoopButton, "click", () => config.cycleAbLoopButton());
    on(dom.speedSelect, "change", () => {
        const parsed = Number.parseFloat(dom.speedSelect.value);
        if (Number.isFinite(parsed)) {
            config.setPlaybackRate(parsed);
        }
    });
    on(dom.stage, "dblclick", () => {
        void config.toggleFullscreen();
    });
    on(dom.artworkImage, "error", () => config.onArtworkError());

    bindSharedMediaElementEvents(dom.audio, {
        disposers,
        isApplyingProgrammaticVolume: config.isApplyingProgrammaticVolume,
        isSourceLoadPending: config.isSourceLoadPending,
        onEnded: config.onAudioEnded,
        onPause: config.onAudioPause,
        onPlay: config.onAudioPlay,
        onRateChange: config.onAudioRateChange,
        onSeekToSeconds: config.seekToSeconds,
        onSyncHud: config.syncHud,
        onTimeUpdate: config.onAudioTimeUpdate,
        onUserMutedOverride: config.setUserMutedOverride,
        reportPlaybackPosition: config.reportPlaybackPosition,
        state,
    });

    const releaseScrub = bindScrubBarPointerDrag(dom.scrubBar, {
        disposers,
        getDurationSeconds: () => state.durationSeconds,
        onSeekSeconds: config.seekToSeconds,
    });

    on(dom.shell, "keydown", (event) => {
        const keyboardEvent = /** @type {KeyboardEvent} */ (event);
        if (
            keyboardEvent.defaultPrevented ||
            isTextInputEventTarget(keyboardEvent.target) ||
            config.isInteractionBlocked?.() === true
        ) {
            return;
        }
        if (keyboardEvent.ctrlKey || keyboardEvent.metaKey || keyboardEvent.altKey) {
            return;
        }
        handleSharedPlaybackKeyDown(keyboardEvent, {
            copyCurrentTimestamp: config.copyCurrentTimestamp,
            navigateSiblingByOffset: config.navigateSiblingByOffset,
            seekBySeconds: config.seekBySeconds,
            seekToSeconds: config.seekToSeconds,
            setAbLoopPoint: config.setAbLoopPoint,
            setPlaybackRate: config.setPlaybackRate,
            setVolumeLevel: config.setVolumeLevel,
            state,
            toggleFullscreen: config.toggleFullscreen,
            toggleInfo: config.toggleInfo,
            toggleLoop: config.toggleLoop,
            toggleMute: config.toggleMute,
            togglePlayback: config.togglePlayback,
        });
    });

    return releaseScrub;
}
