// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Reusable interactive video player viewport shared by the multi-window `app-media:viewer`
 * Tile Window and the embedded `<stratomicon-media-viewer>` `file_handler` fallback element.
 *
 * Built on `media_viewport_shared.js`, `media_transport_shared.js`, and `media_visual_stage.js`:
 * provides an upright auto-hiding HUD, `WindowShell` 4-tier presentation modes with YouTube-style
 * hover-reveal overlay UI, seek/A-B loop/speed/volume, WebVTT subtitles, PiP, frame stepping,
 * canvas PNG snapshot, full-space contain/cover/zoom/pan, 90-degree rotation, flip H/V, and
 * unified keyboard shortcuts.
 */

import {
    formatProbeContextClause,
    selectPrimaryProbeWarningMessage,
} from "./media_error_messages.js";
import { createMediaMetaBarController } from "./media_meta_bar.js";
import {
    DEFAULT_ZOOM_PERCENT,
    VIDEO_FRAME_STEP_SECONDS,
    VIDEO_PLAYBACK_RATES,
    buildSnapshotTargetPath,
    buildTransformCss,
    encodeUint8ArrayToBase64,
    extractLowercaseExtension,
    formatByteSize,
    formatVideoDimensionsSummary,
    getMediaFormatBadge,
    nextVideoBackdropMode,
    normalizeMediaPreferences,
    normalizeRotationDegrees,
    normalizeVideoBackdrop,
    splitStemExtension,
    stepZoomPercent,
} from "./media_model.js";
import {
    emitMediaLog,
    logMediaPlayRejection,
    measureMediaDurationMs,
    readMediaPerfNow,
} from "./media_playback_diagnostics.js";
import {
    MAX_COMPANION_SUBTITLE_TRACKS,
    canUseAnonymousCrossOriginForVideoUrl,
    clampCanvasExportDimensions,
    isSafeLocalMediaUrl,
} from "./media_security.js";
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
    getMediaSourceKey,
    normalizeMediaFileDescriptor,
    openAnchoredMenuPopover,
    openVaultMediaExternally,
    revealVaultMediaInExplorer,
} from "./media_viewport_shared.js";
import {
    applyCursorAnchoredZoom,
    bindStagePanAndPinch,
    bindStageWheelZoom,
    computeVisualDisplayBox,
    computeVisualEffectiveScalePercent,
    computeVisualFitBox,
} from "./media_visual_stage.js";
import {
    buildVideoViewportDom,
    mountSubtitleTrackMenu,
    mountVideoMoreMenu,
    syncVideoHudDom,
} from "./video_hud.js";
import { createManagedVideoLoader } from "./video_source_loader.js";

const DEFAULT_HUD_AUTOHIDE_MS = 2_600;

/**
 * @typedef {{
 *   backdrop: "theme" | "dark" | "light",
 *   captionsEnabled: boolean,
 *   currentTimeSeconds: number,
 *   durationSeconds: number,
 *   fitMode: "contain" | "cover" | "custom",
 *   flipHorizontal: boolean,
 *   flipVertical: boolean,
 *   isFullscreen: boolean,
 *   loop: boolean,
 *   loopA: number | null,
 *   loopB: number | null,
 *   muted: boolean,
 *   naturalHeight: number,
 *   naturalWidth: number,
 *   playbackRate: number,
 *   playing: boolean,
 *   presentationMode: WindowPresentationMode,
 *   rotationDegrees: 0 | 90 | 180 | 270,
 *   showMeta: boolean,
 *   volume: number,
 *   zoomPercent: number,
 * }} VideoViewportState
 */

/**
 * Mounts an interactive video viewport inside `container` and returns a live controller.
 * @param {{
 *   canRestore?: (() => boolean) | null,
 *   container: HTMLElement,
 *   documentObject?: Document,
 *   file: Record<string, any>,
 *   files?: Readonly<PluginFilesApi> | null,
 *   getExistingVaultPaths?: (() => Iterable<string>) | null,
 *   globalObject?: StratomiconGlobalObject,
 *   hudAutoHideMs?: number,
 *   initialResumeTimeSeconds?: number,
 *   initialShowMeta?: boolean,
 *   isInteractionBlocked?: (() => boolean) | null,
 *   loaderScope?: "lazy" | "workspace",
 *   log?: Readonly<PluginLogApi> | null,
 *   onDimensionsLoaded?: ((metrics: { durationSeconds: number, naturalHeight: number, naturalWidth: number, relativePath: string }) => void) | null,
 *   onNavigateSibling?: ((nextRelativePath: string) => void) | null,
 *   onNavigateSystemSibling?: ((offset: -1 | 1) => Promise<void> | void) | null,
 *   onOpenInWindow?: ((relativePath: string) => void) | null,
 *   onPlaybackPositionUpdate?: ((relativePath: string, currentTimeSeconds: number, durationSeconds: number) => void) | null,
 *   onPlaybackStateChange?: ((snapshot: { canNext: boolean, canPrevious: boolean, currentTimeSeconds: number, durationSeconds: number, playbackRate: number, playing: boolean, subtitle: string, title: string }) => void) | null,
 *   onProbeReport?: ((payload: { relativePath: string, sourceKey: string, state: import("./media_playback_diagnostics.js").MediaProbeDiagnosticState }) => void) | null,
 *   onShowMetaChange?: ((showMeta: boolean) => void) | null,
 *   onSnapshotSaved?: ((createdRelativePath: string) => void) | null,
 *   preferences?: Partial<import("./media_model.js").MediaPreferences> | null,
 *   shell?: Partial<ShellPluginApi> | null,
 *   siblings?: Array<VaultFileEntry>,
 *   signal?: AbortSignal | null,
 *   subtitleTracks?: ReadonlyArray<import("./media_model.js").CompanionSubtitleTrack>,
 *   transport?: Readonly<ScopedPluginTransport> | StratomiconTransport | null,
 *   ui?: Readonly<StratomiconUiApi> | null,
 *   windowShell?: Readonly<WindowShellApi> | null,
 * }} options Viewport configuration.
 */
export function createVideoViewportController(options) {
    const documentObject = options.documentObject ?? options.container.ownerDocument;
    const globalObject = options.globalObject ?? globalThis;
    const ui = options.ui ?? null;
    const log = options.log ?? null;
    const shell = options.shell ?? null;
    const windowShell = options.windowShell ?? null;
    const prefs = normalizeMediaPreferences(options.preferences);
    const hudAutoHideMs =
        typeof options.hudAutoHideMs === "number" &&
        Number.isFinite(options.hudAutoHideMs) &&
        options.hudAutoHideMs >= 0
            ? options.hudAutoHideMs
            : DEFAULT_HUD_AUTOHIDE_MS;

    /** @type {Array<() => void>} */
    const disposers = [];
    let currentFile = normalizeMediaFileDescriptor(options.file);
    let siblings = Array.isArray(options.siblings) ? options.siblings : [];
    /** @type {Array<import("./media_model.js").CompanionSubtitleTrack>} */
    let subtitleTracks = Array.isArray(options.subtitleTracks) ? [...options.subtitleTracks] : [];
    let activeSubtitleIndex = subtitleTracks.length > 0 ? 0 : -1;
    let autoplayPendingOnLoad = false;
    let disposed = false;
    let isApplyingProgrammaticVolume = false;
    let isHudPointerHovered = false;
    let isSourceLoadPending = false;
    let lastReportedPositionMs = 0;
    let revealGeneration = 0;
    /** @type {number | null} */
    let revealRafId = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let hudHideTimerId = null;
    /** @type {{ close: () => void } | null} */
    let activePopover = null;
    /** @type {Array<{ element: HTMLTrackElement, onError: () => void }>} */
    let mountedTrackElements = [];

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
        backdrop: false,
        loop: false,
        muted: false,
    };

    /** @type {VideoViewportState} */
    const state = {
        backdrop: normalizeVideoBackdrop(prefs.defaultBackdrop),
        captionsEnabled: false,
        currentTimeSeconds: 0,
        durationSeconds: 0,
        fitMode: "contain",
        flipHorizontal: false,
        flipVertical: false,
        isFullscreen: false,
        loop: prefs.videoLoop,
        loopA: null,
        loopB: null,
        muted: prefs.videoMuted,
        naturalHeight: 0,
        naturalWidth: 0,
        playbackRate: 1,
        playing: false,
        presentationMode: "normal",
        rotationDegrees: 0,
        showMeta: typeof options.initialShowMeta === "boolean" ? options.initialShowMeta : true,
        volume: 1,
        zoomPercent: DEFAULT_ZOOM_PERCENT,
    };

    const supportsPip = Boolean(
        /** @type {any} */ (documentObject)?.pictureInPictureEnabled ||
            typeof /** @type {any} */ (documentObject.createElement("video"))
                ?.requestPictureInPicture === "function"
    );

    const dom = buildVideoViewportDom(documentObject, {
        hasOpenInWindow: typeof options.onOpenInWindow === "function",
        supportsPip,
        ui,
    });
    options.container.replaceChildren(dom.shell);

    const cancelScheduledReveal = () => {
        if (revealRafId !== null) {
            const pendingId = revealRafId;
            revealRafId = null;
            if (typeof globalObject?.cancelAnimationFrame === "function") {
                globalObject.cancelAnimationFrame(pendingId);
            }
        }
    };

    const hideVideoFrame = () => {
        revealGeneration += 1;
        cancelScheduledReveal();
        dom.video.setAttribute("data-video-ready", "false");
    };

    const scheduleVideoFrameReveal = () => {
        if (
            disposed ||
            isSourceLoadPending ||
            fatalStatusMessage.length > 0 ||
            state.naturalWidth <= 0 ||
            state.naturalHeight <= 0
        ) {
            return;
        }
        if (dom.video.getAttribute?.("data-video-ready") === "true") {
            return;
        }
        const targetGeneration = ++revealGeneration;
        cancelScheduledReveal();
        const commitReveal = () => {
            revealRafId = null;
            if (
                disposed ||
                revealGeneration !== targetGeneration ||
                isSourceLoadPending ||
                fatalStatusMessage.length > 0 ||
                state.naturalWidth <= 0 ||
                state.naturalHeight <= 0
            ) {
                return;
            }
            dom.video.setAttribute("data-video-ready", "true");
        };
        if (typeof globalObject?.requestAnimationFrame === "function") {
            revealRafId = globalObject.requestAnimationFrame(commitReveal);
            return;
        }
        commitReveal();
    };

    const closeActivePopover = () => {
        if (activePopover !== null) {
            const handle = activePopover;
            activePopover = null;
            handle.close();
        }
    };

    const clearHudHideTimer = () => {
        if (hudHideTimerId !== null) {
            clearTimeout(hudHideTimerId);
            hudHideTimerId = null;
        }
    };

    const setHudVisible = (visible) => {
        dom.stageFrame.setAttribute("data-hud-visible", visible ? "true" : "false");
    };

    const scheduleHudAutoHide = () => {
        clearHudHideTimer();
        if (disposed || !state.playing || isHudPointerHovered || activePopover !== null) {
            setHudVisible(true);
            return;
        }
        const activeEl = documentObject.activeElement ?? null;
        if (activeEl !== null && dom.hud.contains?.(activeEl)) {
            setHudVisible(true);
            return;
        }
        hudHideTimerId = setTimeout(() => {
            hudHideTimerId = null;
            if (!disposed && state.playing && !isHudPointerHovered && activePopover === null) {
                setHudVisible(false);
            }
        }, hudAutoHideMs);
    };

    const revealHud = () => {
        setHudVisible(true);
        scheduleHudAutoHide();
    };

    let fatalStatusMessage = "";
    let probeWarningMessage = "";

    const syncStatusBanner = () => {
        if (fatalStatusMessage.length > 0) {
            dom.statusBanner.textContent = fatalStatusMessage;
            dom.statusBanner.setAttribute("data-tone", "error");
            dom.statusBanner.setAttribute("role", "alert");
            dom.statusBanner.hidden = false;
        } else if (probeWarningMessage.length > 0) {
            dom.statusBanner.textContent = probeWarningMessage;
            dom.statusBanner.setAttribute("data-tone", "warn");
            dom.statusBanner.setAttribute("role", "status");
            dom.statusBanner.hidden = false;
        } else {
            dom.statusBanner.textContent = "";
            dom.statusBanner.removeAttribute("data-tone");
            dom.statusBanner.hidden = true;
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
        syncVideoHudDom(
            dom,
            documentObject,
            {
                activeSubtitleCount: subtitleTracks.length,
                bufferedEndSeconds: readMediaBufferedEndSeconds(dom.video),
                captionsEnabled: state.captionsEnabled,
                currentTimeSeconds: state.currentTimeSeconds,
                durationSeconds: state.durationSeconds,
                fitMode: state.fitMode,
                flipHorizontal: state.flipHorizontal,
                flipVertical: state.flipVertical,
                isFullscreen: state.isFullscreen,
                loop: state.loop,
                loopA: state.loopA,
                loopB: state.loopB,
                muted: state.muted,
                playbackRate: state.playbackRate,
                playing: state.playing,
                rotationDegrees: state.rotationDegrees,
                showMeta: state.showMeta,
                volume: state.volume,
                zoomPercent: state.zoomPercent,
            },
            ui
        );
    };

    /** @type {ReturnType<typeof createMediaMetaBarController> | null} */
    let metaBarController = null;

    const presentationOverlay = createPresentationOverlayController({
        autoHideMs: hudAutoHideMs,
        chromeElements: [dom.toolbar, dom.hud, dom.metaBar],
        documentObject,
        fullscreenButton: dom.fullscreenButton,
        isKeepVisible: () =>
            !state.playing || activePopover !== null || metaBarController?.isOverlayOpen() === true,
        onModeChange: (nextMode) => {
            state.presentationMode = nextMode;
            state.isFullscreen = nextMode === "app-fullscreen" || nextMode === "os-fullscreen";
            applyVideoPresentation();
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
            currentFile.sourceKind !== "vault" ||
            currentFile.relativePath.length === 0 ||
            typeof options.onPlaybackPositionUpdate !== "function"
        ) {
            return;
        }
        const now = Date.now();
        if (!force && now - lastReportedPositionMs < RESUME_REPORT_INTERVAL_MS) {
            return;
        }
        lastReportedPositionMs = now;
        const currentTime = Number(dom.video.currentTime ?? state.currentTimeSeconds);
        const duration =
            state.durationSeconds > 0 ? state.durationSeconds : Number(dom.video.duration ?? 0);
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
        const fileName = currentFile.fileName || "Video";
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

    const clearMountedTracks = () => {
        for (const mounted of mountedTrackElements) {
            mounted.element.removeEventListener?.("error", mounted.onError);
            mounted.element.remove();
        }
        mountedTrackElements = [];
    };

    const syncSubtitleTrackModes = () => {
        const textTracks = /** @type {any} */ (dom.video).textTracks;
        if (textTracks && typeof textTracks.length === "number") {
            for (let index = 0; index < textTracks.length; index += 1) {
                const track = textTracks[index];
                if (track) {
                    track.mode =
                        state.captionsEnabled && index === activeSubtitleIndex
                            ? "showing"
                            : "disabled";
                }
            }
        }
        for (let index = 0; index < mountedTrackElements.length; index += 1) {
            const element = mountedTrackElements[index].element;
            element.setAttribute(
                "data-active",
                state.captionsEnabled && index === activeSubtitleIndex ? "true" : "false"
            );
            if (element.track) {
                element.track.mode =
                    state.captionsEnabled && index === activeSubtitleIndex
                        ? "showing"
                        : "disabled";
            }
        }
        syncHud();
    };

    const mountSubtitleTracks = (tracks) => {
        clearMountedTracks();
        const rawTracks = Array.isArray(tracks)
            ? tracks.slice(0, MAX_COMPANION_SUBTITLE_TRACKS)
            : [];
        /** @type {Array<import("./media_model.js").CompanionSubtitleTrack>} */
        const validTracks = [];
        for (let index = 0; index < rawTracks.length; index += 1) {
            const trackInfo = rawTracks[index];
            const url =
                typeof options.transport?.resolveVaultFileUrl === "function"
                    ? options.transport.resolveVaultFileUrl(trackInfo.relativePath)
                    : null;
            if (typeof url !== "string" || url.length === 0) {
                continue;
            }
            if (!isSafeLocalMediaUrl(url)) {
                emitMediaLog(
                    log,
                    "warn",
                    "media.video_subtitle_url_blocked",
                    {
                        extension: ".vtt",
                        srclang: trackInfo.srclang || "und",
                        trackIndex: index,
                    },
                    "Blocked unsafe companion WebVTT subtitle track URL."
                );
                continue;
            }
            const trackEl = documentObject.createElement("track");
            trackEl.kind = "subtitles";
            trackEl.setAttribute("kind", "subtitles");
            trackEl.label = trackInfo.label;
            trackEl.setAttribute("label", trackInfo.label);
            if (trackInfo.srclang) {
                trackEl.srclang = trackInfo.srclang;
                trackEl.setAttribute("srclang", trackInfo.srclang);
            }
            trackEl.src = url;
            trackEl.setAttribute("src", url);
            const trackIndex = validTracks.length;
            const srclang = trackInfo.srclang || "und";
            const onError = () => {
                if (disposed) {
                    return;
                }
                emitMediaLog(
                    log,
                    "warn",
                    "media.video_subtitle_load_failed",
                    {
                        extension: ".vtt",
                        srclang,
                        trackIndex,
                    },
                    `Could not load companion WebVTT subtitle track (${srclang}).`
                );
            };
            trackEl.addEventListener?.("error", onError);
            dom.video.appendChild(trackEl);
            mountedTrackElements.push({ element: trackEl, onError });
            validTracks.push(trackInfo);
        }
        subtitleTracks = validTracks;
        if (subtitleTracks.length === 0) {
            activeSubtitleIndex = -1;
            state.captionsEnabled = false;
            syncHud();
            return;
        }
        const activeVideoSrc =
            typeof dom.video.getAttribute === "function"
                ? (dom.video.getAttribute("src") ?? dom.video.src)
                : dom.video.src;
        if (canUseAnonymousCrossOriginForVideoUrl(activeVideoSrc)) {
            dom.video.crossOrigin = "anonymous";
        }
        if (activeSubtitleIndex < 0 || activeSubtitleIndex >= subtitleTracks.length) {
            activeSubtitleIndex = 0;
        }
        syncSubtitleTrackModes();
    };

    const pausePlayback = () => {
        autoplayPendingOnLoad = false;
        if (typeof dom.video.pause === "function") {
            try {
                dom.video.pause();
            } catch {
                // Ignore pause errors in synthetic DOM environments.
            }
        }
        state.playing = false;
        reportPlaybackPosition(true);
        setHudVisible(true);
        clearHudHideTimer();
        presentationOverlay.revealOverlay();
        syncHud();
        notifyPlaybackState();
    };

    const startPlayback = () => {
        if (disposed || dom.video.paused === false) {
            return;
        }
        if (typeof dom.video.play === "function") {
            const playbackSource = currentFile;
            try {
                const playResult = dom.video.play();
                if (playResult && typeof playResult.catch === "function") {
                    void playResult.catch((error) => {
                        if (!disposed) {
                            const currentProbeState = loader.getProbeState();
                            logMediaPlayRejection({
                                error,
                                log,
                                mediaKind: "video",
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
                                        ? `Could not start video playback (NotSupportedError): ${probeContext}.`
                                        : "Could not start video playback: this video format or codec is not supported by the built-in viewer."
                                );
                            }
                            state.playing = false;
                            setHudVisible(true);
                            clearHudHideTimer();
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
                    mediaKind: "video",
                    probeCapabilities: currentProbeState.capabilities,
                    probeReport: currentProbeState.report,
                    source: playbackSource,
                });
                state.playing = false;
            }
        }
        syncHud();
        scheduleHudAutoHide();
        presentationOverlay.scheduleAutoHide();
        notifyPlaybackState();
    };

    const togglePlayback = () => {
        if (dom.video.paused !== false) {
            startPlayback();
        } else {
            pausePlayback();
        }
    };

    const applyProgrammaticAudioState = () => {
        isApplyingProgrammaticVolume = true;
        try {
            dom.video.muted = state.muted;
            dom.video.volume = state.volume;
        } catch {
            // Ignore audio property errors in minimal mocks.
        } finally {
            isApplyingProgrammaticVolume = false;
        }
    };

    const applyPlaybackRateState = () => {
        try {
            dom.video.defaultPlaybackRate = state.playbackRate;
            dom.video.playbackRate = state.playbackRate;
        } catch {
            // Ignore playback rate errors in minimal mocks.
        }
    };

    const loader = createManagedVideoLoader({
        canRestore: options.canRestore ?? null,
        files: options.files ?? null,
        globalObject,
        log,
        onError: (message) => {
            isSourceLoadPending = false;
            state.playing = false;
            hideVideoFrame();
            setStatusError(message);
            setHudVisible(true);
            clearHudHideTimer();
            syncHud();
            notifyPlaybackState();
        },
        onLoaded: ({ durationSeconds, naturalHeight, naturalWidth }) => {
            isSourceLoadPending = false;
            state.durationSeconds = durationSeconds;
            state.naturalWidth = naturalWidth;
            state.naturalHeight = naturalHeight;
            state.currentTimeSeconds = Number(dom.video.currentTime ?? 0) || 0;
            setStatusError("");
            applyPlaybackRateState();
            applyProgrammaticAudioState();
            applyVideoPresentation();
            updateMetadataBar();
            scheduleVideoFrameReveal();
            options.onDimensionsLoaded?.({
                durationSeconds,
                naturalHeight,
                naturalWidth,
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
        videoElement: dom.video,
    });

    const updateMetadataBar = () => {
        const prefixParts = [];
        const dims = formatVideoDimensionsSummary(
            state.naturalWidth,
            state.naturalHeight,
            state.durationSeconds
        );
        if (dims.length > 0) {
            prefixParts.push(dims);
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

    const computeEffectiveScalePercent = () =>
        computeVisualEffectiveScalePercent(state, dom.stage, globalObject);

    const applyVideoPresentation = () => {
        dom.video.loop = state.loop;
        applyProgrammaticAudioState();
        applyPlaybackRateState();

        const rotation = normalizeRotationDegrees(state.rotationDegrees);
        const swapped = rotation === 90 || rotation === 270;
        const isContain = state.fitMode === "contain";
        const isCover = state.fitMode === "cover";
        const isManualZoom = state.fitMode === "custom";

        dom.video.classList?.toggle("video-viewer-video-fit", isContain && !swapped);
        dom.video.classList?.toggle("video-viewer-video-cover", isCover && !swapped);
        dom.video.style.transform = buildTransformCss(state);

        if (isManualZoom) {
            const box = computeVisualDisplayBox(state, state.zoomPercent);
            if (box !== null) {
                dom.canvas.style.width = `${box.canvasWidth}px`;
                dom.canvas.style.height = `${box.canvasHeight}px`;
                dom.video.style.width = `${box.mediaWidth}px`;
                dom.video.style.height = `${box.mediaHeight}px`;
            } else {
                dom.canvas.style.width = "";
                dom.canvas.style.height = "";
                dom.video.style.width = `${state.zoomPercent}%`;
                dom.video.style.height = "auto";
            }
        } else if (swapped && state.naturalWidth > 0 && state.naturalHeight > 0) {
            const box = computeVisualFitBox(state, dom.stage, globalObject);
            if (box !== null) {
                dom.canvas.style.width = `${box.canvasWidth}px`;
                dom.canvas.style.height = `${box.canvasHeight}px`;
                dom.video.style.width = `${box.mediaWidth}px`;
                dom.video.style.height = `${box.mediaHeight}px`;
            }
        } else {
            dom.canvas.style.width = "";
            dom.canvas.style.height = "";
            dom.video.style.width = "";
            dom.video.style.height = "";
        }

        dom.stage.setAttribute("data-backdrop", state.backdrop);
        dom.stage.setAttribute("data-checkerboard", "false");
        dom.stage.setAttribute("data-pannable", isManualZoom ? "true" : "false");
        dom.stage.setAttribute("data-zoomed", isManualZoom ? "true" : "false");
        syncHud();
    };

    const setManualZoom = (nextPercent, anchorPoint = null) => {
        applyCursorAnchoredZoom({
            anchorPoint,
            applyNextZoom: (clamped) => {
                state.fitMode = "custom";
                state.zoomPercent = clamped;
                applyVideoPresentation();
            },
            computeBoxForScale: (scale) => computeVisualDisplayBox(state, scale),
            computeCurrentScale: computeEffectiveScalePercent,
            nextPercent,
            stage: dom.stage,
        });
    };

    const stepZoom = (direction, anchorPoint = null) => {
        setManualZoom(stepZoomPercent(computeEffectiveScalePercent(), direction), anchorPoint);
    };

    const seekToSeconds = (targetSeconds) => {
        if (!Number.isFinite(targetSeconds)) {
            return;
        }
        const upper =
            state.durationSeconds > 0 ? state.durationSeconds : Number.MAX_SAFE_INTEGER;
        const clamped = Math.min(upper, Math.max(0, targetSeconds));
        try {
            dom.video.currentTime = clamped;
        } catch {
            // Ignore seek errors on synthetic test video elements.
        }
        state.currentTimeSeconds = clamped;
        syncHud();
        revealHud();
        notifyPlaybackState();
    };

    const seekBySeconds = (deltaSeconds) => {
        const current = Number(dom.video.currentTime ?? state.currentTimeSeconds);
        seekToSeconds((Number.isFinite(current) ? current : 0) + deltaSeconds);
    };

    const stepFrame = (direction) => {
        if (state.playing) {
            pausePlayback();
        }
        seekBySeconds(direction * VIDEO_FRAME_STEP_SECONDS);
    };

    const setVolumeLevel = (nextVolume) => {
        const clamped = Math.min(1, Math.max(0, Math.round(nextVolume * 100) / 100));
        userOverrides.muted = true;
        state.volume = clamped;
        state.muted = clamped <= 0;
        applyProgrammaticAudioState();
        syncHud();
        revealHud();
    };

    const setAbLoopPoint = (point) => {
        const current = Number(dom.video.currentTime ?? state.currentTimeSeconds) || 0;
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

    const togglePictureInPicture = async () => {
        const docAny = /** @type {any} */ (documentObject);
        const videoAny = /** @type {any} */ (dom.video);
        try {
            if (docAny.pictureInPictureElement === dom.video) {
                if (typeof docAny.exitPictureInPicture === "function") {
                    await docAny.exitPictureInPicture();
                }
            } else if (typeof videoAny.requestPictureInPicture === "function") {
                await videoAny.requestPictureInPicture();
            }
        } catch {
            // Picture-in-Picture unavailable or rejected.
        }
    };

    const copyCurrentTimestamp = () =>
        copyMediaPlaybackTimestamp({
            currentTimeSeconds: Number(dom.video.currentTime ?? state.currentTimeSeconds),
            getSourceKey: () => getMediaSourceKey(currentFile),
            globalObject,
            isDisposed: () => disposed,
            shell,
        });

    const captureFrameSnapshot = async () => {
        const width = Math.round(Number(dom.video.videoWidth ?? state.naturalWidth));
        const height = Math.round(Number(dom.video.videoHeight ?? state.naturalHeight));
        const snapshotBounds = clampCanvasExportDimensions(width, height);
        if (snapshotBounds === null) {
            shell?.notify?.("Video frame is not ready for snapshot yet.", "warn");
            return;
        }
        const startedAtMs = readMediaPerfNow(globalObject);
        const canvas = documentObject.createElement("canvas");
        canvas.width = snapshotBounds.width;
        canvas.height = snapshotBounds.height;
        const ctx = typeof canvas.getContext === "function" ? canvas.getContext("2d") : null;
        if (!ctx || typeof ctx.drawImage !== "function") {
            canvas.width = 0;
            canvas.height = 0;
            shell?.notify?.("Frame snapshot is unavailable in this environment.", "warn");
            return;
        }
        const capturedSourceKind = currentFile.sourceKind;
        const capturedPath =
            capturedSourceKind === "system"
                ? (currentFile.grantToken ?? currentFile.displayPath)
                : currentFile.relativePath;
        const capturedFileName = currentFile.fileName || currentFile.displayPath;
        const capturedTime = Number(dom.video.currentTime ?? state.currentTimeSeconds);
        const capturedEpoch = shell?.getVaultEpoch?.() ?? null;
        const isSnapshotStale = () => {
            if (disposed || currentFile.sourceKind !== capturedSourceKind) {
                return true;
            }
            const activePath =
                currentFile.sourceKind === "system"
                    ? (currentFile.grantToken ?? currentFile.displayPath)
                    : currentFile.relativePath;
            return (
                activePath !== capturedPath ||
                (shell?.getVaultEpoch?.() ?? null) !== capturedEpoch
            );
        };
        try {
            ctx.drawImage(dom.video, 0, 0, snapshotBounds.width, snapshotBounds.height);
            const pngBytes = await extractCanvasPngBytes(canvas);
            if (isSnapshotStale()) {
                return;
            }
            if (pngBytes === null) {
                throw new Error("Could not encode snapshot PNG.");
            }
            if (
                capturedSourceKind === "vault" &&
                typeof options.files?.createBinaryVaultFile === "function"
            ) {
                const existingPaths = options.getExistingVaultPaths?.() ?? [];
                const targetPath = buildSnapshotTargetPath(
                    existingPaths,
                    capturedPath,
                    capturedTime
                );
                const base64 = encodeUint8ArrayToBase64(pngBytes, globalObject);
                const created = await options.files.createBinaryVaultFile(targetPath, base64);
                if (isSnapshotStale()) {
                    return;
                }
                emitMediaLog(log, "trace", "media.video.snapshot", {
                    clamped: snapshotBounds.clamped,
                    duration_ms: measureMediaDurationMs(startedAtMs, globalObject),
                    height: snapshotBounds.height,
                    outputBytes: pngBytes.byteLength,
                    sourceKind: capturedSourceKind,
                    width: snapshotBounds.width,
                });
                options.onSnapshotSaved?.(created?.relativePath ?? targetPath);
                shell?.notify?.(
                    `Saved frame snapshot to ${created?.relativePath ?? targetPath}.`,
                    "success"
                );
                return;
            }
            const BlobCtor = /** @type {typeof Blob | undefined} */ (
                globalObject?.Blob ?? globalThis.Blob
            );
            const ClipboardItemCtor = /** @type {any} */ (
                globalObject?.ClipboardItem ?? globalThis.ClipboardItem
            );
            if (
                typeof BlobCtor === "function" &&
                typeof ClipboardItemCtor === "function" &&
                typeof globalObject?.navigator?.clipboard?.write === "function"
            ) {
                const blob = new BlobCtor([/** @type {BlobPart} */ (pngBytes)], {
                    type: "image/png",
                });
                await globalObject.navigator.clipboard.write([
                    new ClipboardItemCtor({ "image/png": blob }),
                ]);
                if (isSnapshotStale()) {
                    return;
                }
                emitMediaLog(log, "trace", "media.video.snapshot", {
                    clamped: snapshotBounds.clamped,
                    duration_ms: measureMediaDurationMs(startedAtMs, globalObject),
                    height: snapshotBounds.height,
                    outputBytes: pngBytes.byteLength,
                    sourceKind: capturedSourceKind,
                    width: snapshotBounds.width,
                });
                shell?.notify?.("Copied frame snapshot to clipboard.", "success");
                return;
            }
            shell?.notify?.("Snapshot clipboard export is unavailable in this environment.", "warn");
        } catch (error) {
            if (isSnapshotStale()) {
                return;
            }
            const isTainted =
                error?.name === "SecurityError" ||
                String(error?.message ?? "").toLowerCase().includes("tainted");
            void log?.warn?.("media.snapshot_failed", {
                extension: extractLowercaseExtension(capturedFileName),
                reason: isTainted ? "tainted_canvas" : String(error?.name ?? "snapshot_error"),
                sourceKind: capturedSourceKind,
            });
            shell?.notify?.(
                isTainted
                    ? "Could not capture frame snapshot because the video source is cross-origin restricted."
                    : "Could not capture video frame snapshot.",
                "warn"
            );
        } finally {
            canvas.width = 0;
            canvas.height = 0;
        }
    };

    const resetView = () => {
        userOverrides.backdrop = false;
        userOverrides.loop = false;
        userOverrides.muted = false;
        state.backdrop = normalizeVideoBackdrop(prefs.defaultBackdrop);
        state.fitMode = "contain";
        state.flipHorizontal = false;
        state.flipVertical = false;
        state.loop = prefs.videoLoop;
        state.loopA = null;
        state.loopB = null;
        state.muted = prefs.videoMuted;
        state.playbackRate = 1;
        state.rotationDegrees = 0;
        state.zoomPercent = DEFAULT_ZOOM_PERCENT;
        applyVideoPresentation();
    };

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
            ariaLabel: "More video controls",
            documentObject,
            mount: (popoverContainer, close) => {
                mountVideoMoreMenu(documentObject, popoverContainer, close, {
                    actions: {
                        copyTimestamp: () => {
                            void copyCurrentTimestamp();
                        },
                        cycleBackdrop: () => {
                            userOverrides.backdrop = true;
                            state.backdrop = nextVideoBackdropMode(state.backdrop);
                            applyVideoPresentation();
                        },
                        flipHorizontal: () => {
                            state.flipHorizontal = !state.flipHorizontal;
                            applyVideoPresentation();
                        },
                        flipVertical: () => {
                            state.flipVertical = !state.flipVertical;
                            applyVideoPresentation();
                        },
                        frameStep: stepFrame,
                        openExternal: () => {
                            void openVaultMediaExternally({
                                fallbackErrorMessage: "Could not open this video externally.",
                                getCurrentFile: () => currentFile,
                                isDisposed: () => disposed,
                                setStatusError,
                                shell,
                                transport: options.transport,
                            });
                        },
                        resetView,
                        revealInExplorer: () => {
                            void revealVaultMediaInExplorer({
                                fallbackErrorMessage: "Could not reveal this video in explorer.",
                                getCurrentFile: () => currentFile,
                                isDisposed: () => disposed,
                                shell,
                                transport: options.transport,
                            });
                        },
                        rotateBy: (deltaDegrees) => {
                            state.rotationDegrees = normalizeRotationDegrees(
                                state.rotationDegrees + deltaDegrees
                            );
                            applyVideoPresentation();
                        },
                        setFitMode: (mode) => {
                            state.fitMode = mode;
                            state.zoomPercent = DEFAULT_ZOOM_PERCENT;
                            applyVideoPresentation();
                        },
                        setPresentationMode: (mode) => {
                            void presentationOverlay.setMode(mode);
                        },
                        snapshot: () => {
                            void captureFrameSnapshot();
                        },
                        stepZoom,
                    },
                    hasWindowShell: presentationOverlay.hasWindowShell(),
                    isSystemFile: currentFile.sourceKind === "system",
                    presentationMode: presentationOverlay.getMode(),
                    state,
                    ui,
                });
            },
            onClose: () => {
                activePopover = null;
                dom.moreButton.setAttribute("aria-expanded", "false");
                scheduleHudAutoHide();
                presentationOverlay.scheduleAutoHide();
            },
            overlayService,
            placement: "bottom",
        });
    };

    const toggleCaptionsOrOpenMenu = (forceToggleOnly = false) => {
        if (subtitleTracks.length === 0) {
            return;
        }
        if (forceToggleOnly || subtitleTracks.length === 1) {
            state.captionsEnabled = !state.captionsEnabled;
            if (state.captionsEnabled && activeSubtitleIndex < 0) {
                activeSubtitleIndex = 0;
            }
            syncSubtitleTrackModes();
            return;
        }
        metaBarController.closeOverlay();
        if (activePopover !== null) {
            closeActivePopover();
            return;
        }
        presentationOverlay.revealOverlay();
        activePopover = openAnchoredMenuPopover({
            anchor: dom.captionsButton,
            ariaLabel: "Subtitle tracks",
            documentObject,
            mount: (popoverContainer, close) => {
                mountSubtitleTrackMenu(documentObject, popoverContainer, close, {
                    activeTrackIndex: activeSubtitleIndex,
                    captionsEnabled: state.captionsEnabled,
                    onSelectTrack: (index) => {
                        if (index < 0) {
                            state.captionsEnabled = false;
                        } else {
                            activeSubtitleIndex = index;
                            state.captionsEnabled = true;
                        }
                        syncSubtitleTrackModes();
                    },
                    tracks: subtitleTracks,
                });
            },
            onClose: () => {
                activePopover = null;
                scheduleHudAutoHide();
                presentationOverlay.scheduleAutoHide();
            },
            overlayService,
            placement: "top",
        });
    };

    const cancelActiveInteractions = bindVideoInteractions({
        captureFrameSnapshot,
        copyCurrentTimestamp,
        cycleAbLoopButton,
        disposers,
        dom,
        isApplyingProgrammaticVolume: () => isApplyingProgrammaticVolume,
        isInteractionBlocked: options.isInteractionBlocked ?? null,
        isSourceLoadPending: () => isSourceLoadPending,
        navigateSiblingByOffset: (offset) => siblingNav.navigate(offset),
        onHudHoverChange: (hovered) => {
            isHudPointerHovered = hovered;
            if (hovered) {
                setHudVisible(true);
                clearHudHideTimer();
            } else {
                scheduleHudAutoHide();
            }
        },
        onOpenInWindow: options.onOpenInWindow
            ? () => options.onOpenInWindow?.(currentFile.relativePath)
            : null,
        onVideoEnded: () => {
            state.playing = false;
            setHudVisible(true);
            clearHudHideTimer();
            presentationOverlay.revealOverlay();
            if (
                currentFile.sourceKind === "vault" &&
                typeof options.onPlaybackPositionUpdate === "function"
            ) {
                options.onPlaybackPositionUpdate(currentFile.relativePath, 0, state.durationSeconds);
            }
            syncHud();
            notifyPlaybackState();
            if (!state.loop && prefs.videoAutoAdvance) {
                siblingNav.navigate(1, { skipReportPosition: true });
            }
        },
        onVideoPause: () => {
            revealHud();
            presentationOverlay.revealOverlay();
            notifyPlaybackState();
        },
        onVideoEmptied: () => {
            if (disposed) {
                return;
            }
            const readyState = Number(dom.video.readyState ?? 0);
            const currentVideoWidth = Number(dom.video.videoWidth ?? 0);
            if (
                !Number.isFinite(readyState) ||
                readyState <= 0 ||
                !Number.isFinite(currentVideoWidth) ||
                currentVideoWidth <= 0
            ) {
                isSourceLoadPending = true;
                hideVideoFrame();
            }
        },
        onVideoPlay: () => {
            scheduleHudAutoHide();
            presentationOverlay.scheduleAutoHide();
            notifyPlaybackState();
        },
        onVideoRateChange: () => {
            notifyPlaybackState();
        },
        onVideoResize: () => {
            if (disposed || isSourceLoadPending || fatalStatusMessage.length > 0) {
                return;
            }
            const rawWidth = Number(dom.video.videoWidth ?? 0);
            const rawHeight = Number(dom.video.videoHeight ?? 0);
            if (!Number.isFinite(rawWidth) || !Number.isFinite(rawHeight)) {
                return;
            }
            const nextWidth = Math.round(rawWidth);
            const nextHeight = Math.round(rawHeight);
            if (nextWidth <= 0 || nextHeight <= 0) {
                return;
            }
            const dimensionsChanged =
                state.naturalWidth !== nextWidth || state.naturalHeight !== nextHeight;
            state.naturalWidth = nextWidth;
            state.naturalHeight = nextHeight;
            if (dimensionsChanged) {
                applyVideoPresentation();
                updateMetadataBar();
            }
            scheduleVideoFrameReveal();
        },
        onVideoTimeUpdate: () => {
            notifyPlaybackState();
        },
        openMoreMenu,
        reportPlaybackPosition,
        resetView,
        revealHud,
        rotateBy: (deltaDegrees) => {
            state.rotationDegrees = normalizeRotationDegrees(state.rotationDegrees + deltaDegrees);
            applyVideoPresentation();
        },
        seekBySeconds,
        seekToSeconds,
        setAbLoopPoint,
        setPlaybackRate: (nextRate) => {
            if (VIDEO_PLAYBACK_RATES.includes(nextRate)) {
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
        stepFrame,
        stepZoom,
        syncHud,
        toggleBackdrop: () => {
            userOverrides.backdrop = true;
            state.backdrop = nextVideoBackdropMode(state.backdrop);
            applyVideoPresentation();
        },
        toggleCaptions: toggleCaptionsOrOpenMenu,
        toggleFlipHorizontal: () => {
            state.flipHorizontal = !state.flipHorizontal;
            applyVideoPresentation();
        },
        toggleFlipVertical: () => {
            state.flipVertical = !state.flipVertical;
            applyVideoPresentation();
        },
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
            applyVideoPresentation();
        },
        toggleMute: () => {
            userOverrides.muted = true;
            state.muted = !state.muted;
            applyProgrammaticAudioState();
            syncHud();
        },
        togglePictureInPicture,
        togglePlayback,
    });

    const loadFile = (nextFile, loadOptions = {}) => {
        if (disposed) {
            return;
        }
        closeActivePopover();
        cancelActiveInteractions();
        pausePlayback();
        clearMountedTracks();
        subtitleTracks = [];
        activeSubtitleIndex = -1;
        state.captionsEnabled = false;
        siblingNav.resetPending();
        currentFile = normalizeMediaFileDescriptor(nextFile);
        state.currentTimeSeconds = 0;
        state.durationSeconds = 0;
        state.fitMode = "contain";
        state.flipHorizontal = false;
        state.flipVertical = false;
        state.loopA = null;
        state.loopB = null;
        state.naturalWidth = 0;
        state.naturalHeight = 0;
        state.playing = false;
        state.rotationDegrees = 0;
        state.zoomPercent = DEFAULT_ZOOM_PERCENT;
        autoplayPendingOnLoad = prefs.videoAutoplay;
        isSourceLoadPending = true;
        hideVideoFrame();
        dom.video.setAttribute("aria-label", currentFile.fileName || "Video player");
        probeWarningMessage = "";
        setStatusError("");
        setHudVisible(true);
        siblingNav.updateControls();
        updateMetadataBar();
        applyVideoPresentation();
        notifyPlaybackState();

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
            if (Array.isArray(loadOptions?.subtitleTracks)) {
                mountSubtitleTracks(loadOptions.subtitleTracks);
            }
        }
    };

    /** @type {number | null} */
    let resizeRafId = null;
    const cancelScheduledResize = () => {
        if (resizeRafId !== null) {
            const pendingId = resizeRafId;
            resizeRafId = null;
            if (typeof globalObject?.cancelAnimationFrame === "function") {
                globalObject.cancelAnimationFrame(pendingId);
            }
        }
    };
    const ResizeObserverCtor = /** @type {typeof ResizeObserver | undefined} */ (
        globalObject?.ResizeObserver ?? globalThis.ResizeObserver
    );
    if (typeof ResizeObserverCtor === "function") {
        const applyResizedPresentation = () => {
            resizeRafId = null;
            if (
                !disposed &&
                (state.rotationDegrees === 90 || state.rotationDegrees === 270) &&
                state.naturalWidth > 0 &&
                state.naturalHeight > 0
            ) {
                applyVideoPresentation();
            }
        };
        const stageResizeObserver = new ResizeObserverCtor(() => {
            if (disposed) {
                return;
            }
            if (typeof globalObject?.requestAnimationFrame === "function") {
                if (resizeRafId === null) {
                    resizeRafId = globalObject.requestAnimationFrame(applyResizedPresentation);
                }
                return;
            }
            applyResizedPresentation();
        });
        stageResizeObserver.observe(dom.stage);
        disposers.push(() => {
            cancelScheduledResize();
            stageResizeObserver.disconnect();
        });
    }

    loadFile(currentFile, {
        initialSeekSeconds:
            prefs.videoResumePosition &&
            typeof options.initialResumeTimeSeconds === "number" &&
            Number.isFinite(options.initialResumeTimeSeconds) &&
            options.initialResumeTimeSeconds > 0
                ? options.initialResumeTimeSeconds
                : 0,
        subtitleTracks: [...subtitleTracks],
    });

    return {
        applyPreferences(nextPreferences) {
            const normalized = normalizeMediaPreferences(nextPreferences);
            prefs.defaultBackdrop = normalized.defaultBackdrop;
            prefs.defaultFitMode = normalized.defaultFitMode;
            prefs.pixelatedRendering = normalized.pixelatedRendering;
            prefs.videoAutoAdvance = normalized.videoAutoAdvance;
            prefs.videoAutoplay = normalized.videoAutoplay;
            prefs.videoLoop = normalized.videoLoop;
            prefs.videoMuted = normalized.videoMuted;
            prefs.videoResumePosition = normalized.videoResumePosition;
            prefs.videoShowMetadata = normalized.videoShowMetadata;
            if (!userOverrides.backdrop) {
                state.backdrop = normalizeVideoBackdrop(prefs.defaultBackdrop);
            }
            if (!userOverrides.loop) {
                state.loop = prefs.videoLoop;
            }
            if (!userOverrides.muted) {
                state.muted = prefs.videoMuted;
            }
            if (!disposed) {
                applyVideoPresentation();
            }
        },
        canNavigateOffset: (offset) => siblingNav.canNavigateOffset(offset),
        dispose() {
            if (disposed) {
                return;
            }
            reportPlaybackPosition(true);
            disposed = true;
            cancelScheduledReveal();
            cancelScheduledResize();
            clearHudHideTimer();
            closeActivePopover();
            cancelActiveInteractions();
            pausePlayback();
            clearMountedTracks();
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
            const preservedTracks = subtitleTracks.length > 0 ? [...subtitleTracks] : [];
            const preservedIndex = activeSubtitleIndex;
            const preservedCaptionsEnabled = state.captionsEnabled;
            loadFile(currentFile, {
                cacheBustToken,
                subtitleTracks: preservedTracks,
            });
            if (
                preservedTracks.length > 0 &&
                preservedIndex >= 0 &&
                preservedIndex < subtitleTracks.length
            ) {
                activeSubtitleIndex = preservedIndex;
                state.captionsEnabled = preservedCaptionsEnabled;
                syncSubtitleTrackModes();
            }
        },
        restoreIfTrimmed() {
            if (disposed) {
                return;
            }
            loader.restoreIfTrimmed();
            if (
                currentFile?.sourceKind === "vault" &&
                subtitleTracks.length > 0 &&
                mountedTrackElements.length === 0
            ) {
                mountSubtitleTracks(subtitleTracks);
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
        setSubtitleTracks(nextTracks) {
            if (!disposed && currentFile.sourceKind === "vault") {
                mountSubtitleTracks(nextTracks);
            }
        },
        togglePlayback,
        trimMemory() {
            isSourceLoadPending = true;
            hideVideoFrame();
            cancelScheduledResize();
            pausePlayback();
            clearMountedTracks();
            loader.trimMemory();
        },
    };
}

/**
 * Binds HUD controls, scrub bar drag, zoom/pan, `<video>` events, and unified keyboard shortcuts.
 * @param {Record<string, any>} config Bound callbacks and DOM handles.
 * @returns {() => void}
 */
function bindVideoInteractions(config) {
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
    on(dom.captionsButton, "click", () => config.toggleCaptions(false));
    on(dom.pipButton, "click", () => {
        void config.togglePictureInPicture();
    });

    on(dom.hud, "pointerenter", () => config.onHudHoverChange(true));
    on(dom.hud, "pointerleave", () => config.onHudHoverChange(false));
    on(dom.hud, "focusin", () => config.onHudHoverChange(true));
    on(dom.hud, "focusout", () => config.onHudHoverChange(false));
    on(dom.stageFrame, "pointermove", () => config.revealHud());

    on(dom.video, "click", () => {
        if (state.fitMode !== "custom") {
            config.togglePlayback();
        }
    });
    on(dom.video, "dblclick", () => {
        if (state.fitMode === "custom") {
            config.resetView();
        } else {
            void config.toggleFullscreen();
        }
    });

    bindSharedMediaElementEvents(dom.video, {
        disposers,
        isApplyingProgrammaticVolume: config.isApplyingProgrammaticVolume,
        isSourceLoadPending: config.isSourceLoadPending,
        onEnded: config.onVideoEnded,
        onPause: config.onVideoPause,
        onPlay: config.onVideoPlay,
        onRateChange: config.onVideoRateChange,
        onSeekToSeconds: config.seekToSeconds,
        onSyncHud: config.syncHud,
        onTimeUpdate: config.onVideoTimeUpdate,
        onUserMutedOverride: config.setUserMutedOverride,
        reportPlaybackPosition: config.reportPlaybackPosition,
        state,
    });

    on(dom.video, "emptied", () => config.onVideoEmptied?.());
    on(dom.video, "resize", () => config.onVideoResize?.());

    const releaseScrub = bindScrubBarPointerDrag(dom.scrubBar, {
        disposers,
        getDurationSeconds: () => state.durationSeconds,
        onSeekSeconds: config.seekToSeconds,
    });

    bindStageWheelZoom({
        allowPlainWheel: false,
        disposers,
        onStepZoom: (direction, anchorPoint) => config.stepZoom(direction, anchorPoint),
        stage: dom.stage,
    });

    const releasePan = bindStagePanAndPinch({
        canPan: () => state.fitMode === "custom",
        disposers,
        stage: dom.stage,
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
        if (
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
            })
        ) {
            return;
        }
        const key = keyboardEvent.key;
        if (key === ",") {
            keyboardEvent.preventDefault();
            config.stepFrame(-1);
        } else if (key === ".") {
            keyboardEvent.preventDefault();
            config.stepFrame(1);
        } else if ((key === "b" || key === "B") && keyboardEvent.shiftKey) {
            keyboardEvent.preventDefault();
            config.toggleBackdrop();
        } else if (key === "p" || key === "P") {
            keyboardEvent.preventDefault();
            void config.togglePictureInPicture();
        } else if (key === "c" || key === "C") {
            keyboardEvent.preventDefault();
            config.toggleCaptions(true);
        } else if (key === "s" || key === "S") {
            keyboardEvent.preventDefault();
            void config.captureFrameSnapshot();
        } else if (key === "h" || key === "H") {
            keyboardEvent.preventDefault();
            config.toggleFlipHorizontal();
        } else if (key === "v" || key === "V") {
            keyboardEvent.preventDefault();
            config.toggleFlipVertical();
        } else if (key === "r" || key === "R") {
            keyboardEvent.preventDefault();
            config.rotateBy(keyboardEvent.shiftKey ? -90 : 90);
        }
    });

    return () => {
        releaseScrub();
        releasePan();
    };
}

/**
 * Extracts raw PNG bytes from an offscreen `<canvas>` via `toBlob` or `toDataURL` fallback.
 * @param {HTMLCanvasElement} canvas Drawn offscreen canvas.
 * @returns {Promise<Uint8Array | null>}
 */
async function extractCanvasPngBytes(canvas) {
    if (typeof canvas.toBlob === "function") {
        const blob = await new Promise((resolve) => {
            canvas.toBlob((result) => resolve(result), "image/png");
        });
        if (blob && typeof blob.arrayBuffer === "function") {
            return new Uint8Array(await blob.arrayBuffer());
        }
    }
    if (typeof canvas.toDataURL === "function") {
        const dataUrl = canvas.toDataURL("image/png");
        const prefix = "data:image/png;base64,";
        if (typeof dataUrl === "string" && dataUrl.startsWith(prefix)) {
            const binary = globalThis.atob(dataUrl.slice(prefix.length));
            const bytes = new Uint8Array(binary.length);
            for (let index = 0; index < binary.length; index += 1) {
                bytes[index] = binary.charCodeAt(index);
            }
            return bytes;
        }
    }
    return null;
}
