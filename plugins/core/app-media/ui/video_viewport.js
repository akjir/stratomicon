// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Reusable interactive video player viewport shared by the multi-window `app-media:viewer`
 * Tile Window and the embedded `<stratomicon-media-viewer>` `file_handler` fallback element.
 *
 * Provides a minimal auto-hiding upright custom HUD outside the transformed `<video>` wrapper,
 * seekable progress/buffered/A-B scrub bar, volume slider, speed (`0.25×`..`3×`), loop & A-B loop,
 * companion WebVTT subtitles, PiP, fullscreen, frame stepping, timestamp copy, canvas PNG frame
 * snapshot, fit/cover/zoom/pan, 90-degree rotation without clipping, flip H/V, playback resume,
 * optional auto-advance, and unified keyboard shortcuts with zero focus dead zones.
 */

import {
    DEFAULT_ZOOM_PERCENT,
    VIDEO_FRAME_STEP_SECONDS,
    VIDEO_PLAYBACK_RATES,
    buildSnapshotTargetPath,
    buildTransformCss,
    encodeUint8ArrayToBase64,
    extractFileName,
    extractLowercaseExtension,
    formatByteSize,
    formatTimecode,
    formatVideoDimensionsSummary,
    getMediaFormatBadge,
    nextVideoBackdropMode,
    normalizeMediaPreferences,
    normalizeRotationDegrees,
    normalizeVideoBackdrop,
    normalizeZoomPercent,
    resolveSiblingNavigation,
    stepPlaybackRate,
    stepZoomPercent,
} from "./media_model.js";
import {
    buildVideoViewportDom,
    mountSubtitleTrackMenu,
    mountVideoMoreMenu,
    openAnchoredMenuPopover,
    syncVideoHudDom,
} from "./video_hud.js";
import { createManagedVideoLoader } from "./video_source_loader.js";

const DEFAULT_HUD_AUTOHIDE_MS = 2_600;
const LONG_SEEK_STEP_SECONDS = 10;
const RESUME_REPORT_INTERVAL_MS = 2_000;
const SEEK_STEP_SECONDS = 5;
const VOLUME_STEP = 0.05;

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
 *   file: {
 *     canNavigateSiblings?: boolean,
 *     displayPath?: string,
 *     fileName?: string,
 *     fileUrl?: string | null,
 *     grantToken?: string | null,
 *     mimeType?: string,
 *     readBase64?: (() => Promise<{ bytesBase64?: string, mimeType?: string } | null>) | null,
 *     relativePath: string,
 *     resolveMediaUrl?: (() => string | null | Promise<string | null>) | null,
 *     siblingCount?: number,
 *     siblingIndex?: number,
 *     sizeBytes?: number,
 *     sourceKind?: "vault" | "system",
 *   },
 *   files?: Readonly<PluginFilesApi> | null,
 *   getExistingVaultPaths?: (() => Iterable<string>) | null,
 *   globalObject?: StratomiconGlobalObject,
 *   hudAutoHideMs?: number,
 *   initialResumeTimeSeconds?: number,
 *   isInteractionBlocked?: (() => boolean) | null,
 *   loaderScope?: "lazy" | "workspace",
 *   log?: Readonly<PluginLogApi> | null,
 *   onDimensionsLoaded?: ((metrics: { durationSeconds: number, naturalHeight: number, naturalWidth: number, relativePath: string }) => void) | null,
 *   onNavigateSibling?: ((nextRelativePath: string) => void) | null,
 *   onNavigateSystemSibling?: ((offset: -1 | 1) => Promise<void> | void) | null,
 *   onOpenInWindow?: ((relativePath: string) => void) | null,
 *   onPlaybackPositionUpdate?: ((relativePath: string, currentTimeSeconds: number, durationSeconds: number) => void) | null,
 *   onSnapshotSaved?: ((createdRelativePath: string) => void) | null,
 *   preferences?: Partial<import("./media_model.js").MediaPreferences> | null,
 *   shell?: Partial<ShellPluginApi> | null,
 *   siblings?: Array<VaultFileEntry>,
 *   signal?: AbortSignal | null,
 *   subtitleTracks?: ReadonlyArray<import("./media_model.js").CompanionSubtitleTrack>,
 *   transport?: Readonly<ScopedPluginTransport> | StratomiconTransport | null,
 *   ui?: Readonly<StratomiconUiApi> | null,
 * }} options Viewport configuration.
 */
export function createVideoViewportController(options) {
    const documentObject = options.documentObject ?? options.container.ownerDocument;
    const globalObject = options.globalObject ?? globalThis;
    const ui = options.ui ?? null;
    const log = options.log ?? null;
    const shell = options.shell ?? null;
    const prefs = normalizeMediaPreferences(options.preferences);
    const hudAutoHideMs =
        typeof options.hudAutoHideMs === "number" &&
        Number.isFinite(options.hudAutoHideMs) &&
        options.hudAutoHideMs >= 0
            ? options.hudAutoHideMs
            : DEFAULT_HUD_AUTOHIDE_MS;

    /** @type {Array<() => void>} */
    const disposers = [];
    let currentFile = normalizeFileDescriptor(options.file);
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
    let systemNavigationPending = false;
    let systemNavigationToken = 0;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let hudHideTimerId = null;
    /** @type {{ close: () => void } | null} */
    let activePopover = null;
    /** @type {Array<HTMLTrackElement>} */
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
        rotationDegrees: 0,
        showMeta: true,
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

    const setStatusError = (message) => {
        if (typeof message === "string" && message.length > 0) {
            dom.statusBanner.textContent = message;
            dom.statusBanner.hidden = false;
        } else {
            dom.statusBanner.textContent = "";
            dom.statusBanner.hidden = true;
        }
    };

    const readBufferedEndSeconds = () => {
        const buffered = dom.video.buffered;
        if (!buffered || typeof buffered.length !== "number" || buffered.length === 0) {
            return 0;
        }
        try {
            return Number(buffered.end(buffered.length - 1)) || 0;
        } catch {
            return 0;
        }
    };

    const syncHud = () => {
        if (disposed) {
            return;
        }
        syncVideoHudDom(
            dom,
            documentObject,
            {
                activeSubtitleCount: subtitleTracks.length,
                bufferedEndSeconds: readBufferedEndSeconds(),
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
        const duration = state.durationSeconds > 0 ? state.durationSeconds : Number(dom.video.duration ?? 0);
        if (Number.isFinite(currentTime) && Number.isFinite(duration)) {
            options.onPlaybackPositionUpdate(currentFile.relativePath, currentTime, duration);
        }
    };

    const clearMountedTracks = () => {
        for (const trackEl of mountedTrackElements) {
            trackEl.remove();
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
            const el = mountedTrackElements[index];
            el.setAttribute(
                "data-active",
                state.captionsEnabled && index === activeSubtitleIndex ? "true" : "false"
            );
            if (el.track) {
                el.track.mode =
                    state.captionsEnabled && index === activeSubtitleIndex
                        ? "showing"
                        : "disabled";
            }
        }
        syncHud();
    };

    const mountSubtitleTracks = (tracks) => {
        clearMountedTracks();
        subtitleTracks = Array.isArray(tracks) ? [...tracks] : [];
        if (subtitleTracks.length === 0) {
            activeSubtitleIndex = -1;
            state.captionsEnabled = false;
            syncHud();
            return;
        }
        if (activeSubtitleIndex < 0 || activeSubtitleIndex >= subtitleTracks.length) {
            activeSubtitleIndex = 0;
        }
        for (let index = 0; index < subtitleTracks.length; index += 1) {
            const trackInfo = subtitleTracks[index];
            const url =
                typeof options.transport?.resolveVaultFileUrl === "function"
                    ? options.transport.resolveVaultFileUrl(trackInfo.relativePath)
                    : null;
            if (typeof url !== "string" || url.length === 0) {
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
            dom.video.appendChild(trackEl);
            mountedTrackElements.push(trackEl);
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
        syncHud();
    };

    const startPlayback = () => {
        if (disposed || dom.video.paused === false) {
            return;
        }
        if (typeof dom.video.play === "function") {
            try {
                const playResult = dom.video.play();
                if (playResult && typeof playResult.catch === "function") {
                    void playResult.catch(() => {
                        if (!disposed) {
                            state.playing = false;
                            setHudVisible(true);
                            clearHudHideTimer();
                            syncHud();
                        }
                    });
                }
                state.playing = true;
            } catch {
                state.playing = false;
            }
        }
        syncHud();
        scheduleHudAutoHide();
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
            setStatusError(message);
            setHudVisible(true);
            clearHudHideTimer();
            syncHud();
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
            options.onDimensionsLoaded?.({
                durationSeconds,
                naturalHeight,
                naturalWidth,
                relativePath: currentFile.relativePath,
            });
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
        scope: options.loaderScope ?? "lazy",
        signal: options.signal ?? null,
        transport: options.transport,
        videoElement: dom.video,
    });

    const updateMetadataBar = () => {
        dom.metaBar.hidden = !state.showMeta;
        const parts = [];
        const dims = formatVideoDimensionsSummary(
            state.naturalWidth,
            state.naturalHeight,
            state.durationSeconds
        );
        if (dims.length > 0) {
            parts.push(dims);
        }
        parts.push(getMediaFormatBadge(currentFile.fileName || currentFile.displayPath));
        if (typeof currentFile.sizeBytes === "number" && currentFile.sizeBytes >= 0) {
            parts.push(formatByteSize(currentFile.sizeBytes));
        }
        parts.push(currentFile.displayPath);
        dom.metaBar.textContent = parts.join(" · ");
    };

    const updateSiblingControls = () => {
        if (currentFile.sourceKind === "system") {
            const totalCount = currentFile.siblingCount;
            const currentIndex = currentFile.siblingIndex;
            const showNav =
                typeof options.onNavigateSystemSibling === "function" &&
                currentFile.canNavigateSiblings &&
                totalCount > 1 &&
                currentIndex >= 0 &&
                currentIndex < totalCount;
            dom.navGroup.hidden = !showNav;
            dom.prevButton.disabled = !showNav || systemNavigationPending || currentIndex <= 0;
            dom.nextButton.disabled =
                !showNav || systemNavigationPending || currentIndex + 1 >= totalCount;
            dom.siblingReadout.textContent = showNav ? `${currentIndex + 1} / ${totalCount}` : "";
            return;
        }
        const nav = resolveSiblingNavigation(siblings, currentFile.relativePath);
        const showNav =
            typeof options.onNavigateSibling === "function" &&
            nav.totalCount > 1 &&
            nav.currentIndex >= 0;
        dom.navGroup.hidden = !showNav;
        dom.prevButton.disabled = nav.previousPath === null;
        dom.nextButton.disabled = nav.nextPath === null;
        dom.siblingReadout.textContent =
            nav.currentIndex >= 0 ? `${nav.currentIndex + 1} / ${nav.totalCount}` : "";
    };

    const computeStageAvailableBox = () => {
        const clientWidth = Number(dom.stage.clientWidth ?? 0);
        const clientHeight = Number(dom.stage.clientHeight ?? 0);
        return {
            height: Math.max(0, clientHeight - 32),
            width: Math.max(0, clientWidth - 32),
        };
    };

    const computeEffectiveScalePercent = () => {
        if (state.fitMode === "custom") {
            return state.zoomPercent;
        }
        if (state.naturalWidth <= 0 || state.naturalHeight <= 0) {
            return DEFAULT_ZOOM_PERCENT;
        }
        const swapped = state.rotationDegrees === 90 || state.rotationDegrees === 270;
        const visualW = swapped ? state.naturalHeight : state.naturalWidth;
        const visualH = swapped ? state.naturalWidth : state.naturalHeight;
        const box = computeStageAvailableBox();
        if (box.width <= 0 || box.height <= 0) {
            return DEFAULT_ZOOM_PERCENT;
        }
        const ratio =
            state.fitMode === "cover"
                ? Math.max(box.width / visualW, box.height / visualH)
                : Math.min(box.width / visualW, box.height / visualH);
        return normalizeZoomPercent(ratio * 100);
    };

    const computeTargetDisplayBox = (scalePercent) => {
        if (state.naturalWidth <= 0 || state.naturalHeight <= 0) {
            return null;
        }
        const swapped = state.rotationDegrees === 90 || state.rotationDegrees === 270;
        const videoWidth = Math.max(1, Math.round((state.naturalWidth * scalePercent) / 100));
        const videoHeight = Math.max(1, Math.round((state.naturalHeight * scalePercent) / 100));
        return {
            canvasHeight: swapped ? videoWidth : videoHeight,
            canvasWidth: swapped ? videoHeight : videoWidth,
            videoHeight,
            videoWidth,
        };
    };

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
            const box = computeTargetDisplayBox(state.zoomPercent);
            if (box !== null) {
                dom.canvas.style.width = `${box.canvasWidth}px`;
                dom.canvas.style.height = `${box.canvasHeight}px`;
                dom.video.style.width = `${box.videoWidth}px`;
                dom.video.style.height = `${box.videoHeight}px`;
            } else {
                dom.canvas.style.width = "";
                dom.canvas.style.height = "";
                dom.video.style.width = `${state.zoomPercent}%`;
                dom.video.style.height = "auto";
            }
        } else if (swapped && state.naturalWidth > 0 && state.naturalHeight > 0) {
            const box = computeTargetDisplayBox(computeEffectiveScalePercent());
            if (box !== null) {
                dom.canvas.style.width = `${box.canvasWidth}px`;
                dom.canvas.style.height = `${box.canvasHeight}px`;
                dom.video.style.width = `${box.videoWidth}px`;
                dom.video.style.height = `${box.videoHeight}px`;
            }
        } else {
            dom.canvas.style.width = "";
            dom.canvas.style.height = "";
            dom.video.style.width = "";
            dom.video.style.height = "";
        }

        dom.stage.setAttribute("data-backdrop", state.backdrop);
        dom.stage.setAttribute("data-checkerboard", "false");
        dom.stage.setAttribute("data-zoomed", isManualZoom ? "true" : "false");
        syncHud();
    };

    const setManualZoom = (nextPercent, anchorPoint = null) => {
        const clamped = normalizeZoomPercent(nextPercent);
        const stage = dom.stage;
        const previousBox = computeTargetDisplayBox(computeEffectiveScalePercent());
        const previousW = previousBox ? previousBox.canvasWidth + 32 : stage.scrollWidth || 1;
        const previousH = previousBox ? previousBox.canvasHeight + 32 : stage.scrollHeight || 1;
        const ratioX =
            anchorPoint !== null && previousW > 0
                ? (stage.scrollLeft + anchorPoint.offsetX) / previousW
                : null;
        const ratioY =
            anchorPoint !== null && previousH > 0
                ? (stage.scrollTop + anchorPoint.offsetY) / previousH
                : null;

        state.fitMode = "custom";
        state.zoomPercent = clamped;
        applyVideoPresentation();

        if (ratioX !== null && ratioY !== null && anchorPoint !== null) {
            const nextBox = computeTargetDisplayBox(clamped);
            const nextW = nextBox ? nextBox.canvasWidth + 32 : stage.scrollWidth || 1;
            const nextH = nextBox ? nextBox.canvasHeight + 32 : stage.scrollHeight || 1;
            stage.scrollLeft = Math.max(0, Math.round(ratioX * nextW - anchorPoint.offsetX));
            stage.scrollTop = Math.max(0, Math.round(ratioY * nextH - anchorPoint.offsetY));
        }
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
        if (point === "clear") {
            state.loopA = null;
            state.loopB = null;
            syncHud();
            return;
        }
        if (point === "a") {
            state.loopA = current;
            if (state.loopB !== null && state.loopB <= state.loopA) {
                state.loopB = null;
            }
            syncHud();
            return;
        }
        if (point === "b") {
            if (state.loopA === null) {
                state.loopA = 0;
            }
            if (current > state.loopA) {
                state.loopB = current;
            } else if (current < state.loopA) {
                state.loopB = state.loopA;
                state.loopA = current;
            }
            syncHud();
        }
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

    const toggleFullscreen = async () => {
        const docAny = /** @type {any} */ (documentObject);
        const shellAny = /** @type {any} */ (dom.shell);
        try {
            if (docAny.fullscreenElement === dom.shell) {
                if (typeof docAny.exitFullscreen === "function") {
                    await docAny.exitFullscreen();
                }
                state.isFullscreen = false;
            } else if (typeof shellAny.requestFullscreen === "function") {
                await shellAny.requestFullscreen();
                state.isFullscreen = true;
            }
            syncHud();
        } catch {
            // Fullscreen API unavailable or denied in this environment.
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

    const copyCurrentTimestamp = async () => {
        const formatted = formatTimecode(Number(dom.video.currentTime ?? state.currentTimeSeconds));
        let copied = false;
        if (typeof shell?.copyText === "function") {
            copied = Boolean(await shell.copyText(formatted));
        } else if (typeof globalObject?.navigator?.clipboard?.writeText === "function") {
            try {
                await globalObject.navigator.clipboard.writeText(formatted);
                copied = true;
            } catch {
                copied = false;
            }
        }
        if (copied && !disposed) {
            shell?.notify?.(`Copied timestamp ${formatted}.`, "info");
        }
    };

    const captureFrameSnapshot = async () => {
        const width = Math.round(Number(dom.video.videoWidth ?? state.naturalWidth));
        const height = Math.round(Number(dom.video.videoHeight ?? state.naturalHeight));
        if (width <= 0 || height <= 0) {
            shell?.notify?.("Video frame is not ready for snapshot yet.", "warn");
            return;
        }
        const canvas = documentObject.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = typeof canvas.getContext === "function" ? canvas.getContext("2d") : null;
        if (!ctx || typeof ctx.drawImage !== "function") {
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
            if (disposed) {
                return true;
            }
            if (currentFile.sourceKind !== capturedSourceKind) {
                return true;
            }
            const activePath =
                currentFile.sourceKind === "system"
                    ? (currentFile.grantToken ?? currentFile.displayPath)
                    : currentFile.relativePath;
            if (activePath !== capturedPath) {
                return true;
            }
            return (shell?.getVaultEpoch?.() ?? null) !== capturedEpoch;
        };
        try {
            ctx.drawImage(dom.video, 0, 0, width, height);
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

    const openCurrentExternally = async () => {
        if (currentFile.sourceKind === "system") {
            return;
        }
        const transport = options.transport;
        const relativePath = currentFile.relativePath;
        if (!relativePath) {
            return;
        }
        try {
            if (typeof transport?.openFileExternally === "function") {
                await transport.openFileExternally(relativePath);
            } else if (typeof transport?.call === "function") {
                await transport.call("open_file_externally", { relativePath });
            } else {
                setStatusError("Opening files externally is unavailable in this environment.");
                return;
            }
            if (!disposed && currentFile.relativePath === relativePath) {
                setStatusError("");
            }
        } catch (error) {
            if (disposed || currentFile.relativePath !== relativePath) {
                return;
            }
            setStatusError(
                typeof error?.message === "string" && error.message.length > 0
                    ? error.message
                    : "Could not open this video externally."
            );
        }
    };

    const revealCurrentInExplorer = async () => {
        if (currentFile.sourceKind === "system" || !currentFile.relativePath) {
            return;
        }
        try {
            if (typeof options.transport?.revealFileInExplorer === "function") {
                await options.transport.revealFileInExplorer(currentFile.relativePath);
            }
        } catch (error) {
            if (!disposed) {
                shell?.notify?.(
                    typeof error?.message === "string" && error.message.length > 0
                        ? error.message
                        : "Could not reveal this video in explorer.",
                    "warn"
                );
            }
        }
    };

    const navigateSiblingByOffset = (offset) => {
        if (currentFile.sourceKind === "system") {
            if (
                systemNavigationPending ||
                !currentFile.canNavigateSiblings ||
                typeof options.onNavigateSystemSibling !== "function"
            ) {
                return;
            }
            const normalizedOffset = offset < 0 ? -1 : 1;
            if (
                (normalizedOffset < 0 && currentFile.siblingIndex <= 0) ||
                (normalizedOffset > 0 && currentFile.siblingIndex + 1 >= currentFile.siblingCount)
            ) {
                return;
            }
            systemNavigationToken += 1;
            const activeNavigationToken = systemNavigationToken;
            systemNavigationPending = true;
            updateSiblingControls();
            void Promise.resolve(options.onNavigateSystemSibling(normalizedOffset)).finally(() => {
                if (!disposed && systemNavigationToken === activeNavigationToken) {
                    systemNavigationPending = false;
                    updateSiblingControls();
                }
            });
            return;
        }
        if (typeof options.onNavigateSibling !== "function") {
            return;
        }
        const nav = resolveSiblingNavigation(siblings, currentFile.relativePath);
        const targetPath = offset < 0 ? nav.previousPath : nav.nextPath;
        if (targetPath !== null) {
            reportPlaybackPosition(true);
            options.onNavigateSibling(targetPath);
        }
    };

    const openMoreMenu = () => {
        if (activePopover !== null) {
            closeActivePopover();
            return;
        }
        dom.moreButton.setAttribute("aria-expanded", "true");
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
                            void openCurrentExternally();
                        },
                        resetView,
                        revealInExplorer: () => {
                            void revealCurrentInExplorer();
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
                        snapshot: () => {
                            void captureFrameSnapshot();
                        },
                        stepZoom,
                    },
                    isSystemFile: currentFile.sourceKind === "system",
                    state,
                    ui,
                });
            },
            onClose: () => {
                activePopover = null;
                dom.moreButton.setAttribute("aria-expanded", "false");
                scheduleHudAutoHide();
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
        if (activePopover !== null) {
            closeActivePopover();
            return;
        }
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
        documentObject,
        dom,
        isApplyingProgrammaticVolume: () => isApplyingProgrammaticVolume,
        isInteractionBlocked: options.isInteractionBlocked ?? null,
        isSourceLoadPending: () => isSourceLoadPending,
        navigateSiblingByOffset,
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
            if (
                currentFile.sourceKind === "vault" &&
                typeof options.onPlaybackPositionUpdate === "function"
            ) {
                options.onPlaybackPositionUpdate(currentFile.relativePath, 0, state.durationSeconds);
            }
            syncHud();
            if (!state.loop && prefs.videoAutoAdvance) {
                navigateSiblingByOffset(1);
            }
        },
        openMoreMenu,
        reportPlaybackPosition,
        resetView,
        revealHud,
        rotateBy: (deltaDegrees) => {
            state.rotationDegrees = normalizeRotationDegrees(state.rotationDegrees + deltaDegrees);
            applyVideoPresentation();
        },
        scheduleHudAutoHide,
        seekBySeconds,
        seekToSeconds,
        setAbLoopPoint,
        setPlaybackRate: (nextRate) => {
            if (VIDEO_PLAYBACK_RATES.includes(nextRate)) {
                state.playbackRate = nextRate;
                applyPlaybackRateState();
                syncHud();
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
        toggleFullscreen,
        toggleInfo: () => {
            state.showMeta = !state.showMeta;
            updateMetadataBar();
            syncHud();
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
        systemNavigationToken += 1;
        systemNavigationPending = false;
        currentFile = normalizeFileDescriptor(nextFile);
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
        dom.video.setAttribute("aria-label", currentFile.fileName || "Video player");
        setStatusError("");
        setHudVisible(true);
        updateSiblingControls();
        updateMetadataBar();
        applyVideoPresentation();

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

    const ResizeObserverCtor = /** @type {typeof ResizeObserver | undefined} */ (
        globalObject?.ResizeObserver ?? globalThis.ResizeObserver
    );
    if (typeof ResizeObserverCtor === "function") {
        const stageResizeObserver = new ResizeObserverCtor(() => {
            if (
                !disposed &&
                (state.rotationDegrees === 90 || state.rotationDegrees === 270) &&
                state.naturalWidth > 0 &&
                state.naturalHeight > 0
            ) {
                applyVideoPresentation();
            }
        });
        stageResizeObserver.observe(dom.stage);
        disposers.push(() => stageResizeObserver.disconnect());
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
        dispose() {
            if (disposed) {
                return;
            }
            reportPlaybackPosition(true);
            disposed = true;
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
        getCurrentSourceKey: () =>
            currentFile.sourceKind === "system"
                ? `system:${currentFile.grantToken ?? currentFile.displayPath}`
                : `vault:${currentFile.relativePath}`,
        getState: () => ({ ...state }),
        handleSystemSiblingBoundary(offset) {
            if (disposed || currentFile.sourceKind !== "system") {
                return;
            }
            if (offset > 0) {
                currentFile = {
                    ...currentFile,
                    siblingCount: Math.max(1, currentFile.siblingIndex + 1),
                };
            } else if (offset < 0) {
                currentFile = {
                    ...currentFile,
                    siblingCount: Math.max(1, currentFile.siblingCount - currentFile.siblingIndex),
                    siblingIndex: 0,
                };
            }
            updateSiblingControls();
        },
        loadFile,
        openMoreMenu,
        pause: pausePlayback,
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
        setSiblings(nextSiblings) {
            siblings = Array.isArray(nextSiblings) ? nextSiblings : [];
            updateSiblingControls();
        },
        setSubtitleTracks(nextTracks) {
            if (!disposed && currentFile.sourceKind === "vault") {
                mountSubtitleTracks(nextTracks);
            }
        },
        trimMemory() {
            pausePlayback();
            clearMountedTracks();
            loader.trimMemory();
        },
    };
}

/**
 * Binds HUD controls, scrub bar pointer drag, zoom/pan, `<video>` events, and unified keyboard shortcuts.
 * @param {Record<string, any>} config Bound callbacks and DOM elements.
 * @returns {() => void}
 */
function bindVideoInteractions(config) {
    const { disposers, documentObject, dom, state } = config;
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

    on(dom.playPauseButton, "click", () => config.togglePlayback());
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
    on(dom.fullscreenButton, "click", () => {
        void config.toggleFullscreen();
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

    on(dom.video, "play", () => {
        state.playing = true;
        config.syncHud();
        config.scheduleHudAutoHide();
    });
    on(dom.video, "pause", () => {
        state.playing = false;
        config.reportPlaybackPosition(true);
        config.revealHud();
        config.syncHud();
    });
    on(dom.video, "ended", () => {
        config.onVideoEnded();
    });
    on(dom.video, "timeupdate", () => {
        const current = Number(dom.video.currentTime ?? 0);
        if (!Number.isFinite(current)) {
            return;
        }
        state.currentTimeSeconds = current;
        if (
            state.loopA !== null &&
            state.loopB !== null &&
            state.loopB > state.loopA &&
            (current >= state.loopB || current < state.loopA - 0.15)
        ) {
            config.seekToSeconds(state.loopA);
            return;
        }
        config.reportPlaybackPosition(false);
        config.syncHud();
    });
    on(dom.video, "progress", () => config.syncHud());
    on(dom.video, "volumechange", () => {
        if (!config.isApplyingProgrammaticVolume()) {
            config.setUserMutedOverride();
        }
        state.muted = Boolean(dom.video.muted);
        const vol = Number(dom.video.volume);
        if (Number.isFinite(vol)) {
            state.volume = Math.min(1, Math.max(0, vol));
        }
        config.syncHud();
    });
    on(dom.video, "ratechange", () => {
        if (config.isSourceLoadPending()) {
            return;
        }
        const rate = Number(dom.video.playbackRate);
        if (VIDEO_PLAYBACK_RATES.includes(rate)) {
            state.playbackRate = rate;
            config.syncHud();
        }
    });
    on(documentObject, "fullscreenchange", () => {
        state.isFullscreen = /** @type {any} */ (documentObject).fullscreenElement === dom.shell;
        config.syncHud();
    });

    /** @type {{ pointerId: number | undefined } | null} */
    let scrubDrag = null;
    const seekFromPointer = (clientX) => {
        if (state.durationSeconds <= 0) {
            return;
        }
        const rect =
            typeof dom.scrubBar.getBoundingClientRect === "function"
                ? dom.scrubBar.getBoundingClientRect()
                : { left: 0, width: 0 };
        if (rect.width <= 0) {
            return;
        }
        const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
        config.seekToSeconds(ratio * state.durationSeconds);
    };
    const releaseScrub = () => {
        if (scrubDrag === null) {
            return;
        }
        const pid = scrubDrag.pointerId;
        scrubDrag = null;
        if (pid !== undefined && typeof dom.scrubBar.releasePointerCapture === "function") {
            try {
                dom.scrubBar.releasePointerCapture(pid);
            } catch {
                // Ignore already-released pointer capture.
            }
        }
    };
    on(dom.scrubBar, "pointerdown", (event) => {
        const pointerEvent = /** @type {PointerEvent} */ (event);
        if (pointerEvent.button !== 0) {
            return;
        }
        scrubDrag = { pointerId: pointerEvent.pointerId };
        if (
            pointerEvent.pointerId !== undefined &&
            typeof dom.scrubBar.setPointerCapture === "function"
        ) {
            try {
                dom.scrubBar.setPointerCapture(pointerEvent.pointerId);
            } catch {
                // Ignore synthetic test PointerEvents.
            }
        }
        seekFromPointer(pointerEvent.clientX ?? 0);
    });
    on(dom.scrubBar, "pointermove", (event) => {
        if (scrubDrag === null) {
            return;
        }
        const pointerEvent = /** @type {PointerEvent} */ (event);
        seekFromPointer(pointerEvent.clientX ?? 0);
    });
    on(dom.scrubBar, "pointerup", releaseScrub);
    on(dom.scrubBar, "pointercancel", releaseScrub);
    on(dom.scrubBar, "lostpointercapture", releaseScrub);

    on(
        dom.stage,
        "wheel",
        (event) => {
            const wheelEvent = /** @type {WheelEvent} */ (event);
            if ((!wheelEvent.ctrlKey && !wheelEvent.metaKey) || wheelEvent.deltaY === 0) {
                return;
            }
            wheelEvent.preventDefault();
            const rect =
                typeof dom.stage.getBoundingClientRect === "function"
                    ? dom.stage.getBoundingClientRect()
                    : { left: 0, top: 0 };
            config.stepZoom(wheelEvent.deltaY < 0 ? 1 : -1, {
                offsetX: Math.max(0, (wheelEvent.clientX ?? 0) - rect.left),
                offsetY: Math.max(0, (wheelEvent.clientY ?? 0) - rect.top),
            });
        },
        { passive: false }
    );

    /** @type {{ pointerId: number | undefined, startScrollLeft: number, startScrollTop: number, startX: number, startY: number } | null} */
    let panDrag = null;
    const releasePan = () => {
        if (panDrag === null) {
            return;
        }
        const pid = panDrag.pointerId;
        panDrag = null;
        dom.stage.removeAttribute("data-panning");
        if (pid !== undefined && typeof dom.stage.releasePointerCapture === "function") {
            try {
                dom.stage.releasePointerCapture(pid);
            } catch {
                // Ignore already-released capture.
            }
        }
    };
    on(dom.stage, "pointerdown", (event) => {
        const pointerEvent = /** @type {PointerEvent} */ (event);
        if (panDrag !== null || pointerEvent.button !== 0 || state.fitMode !== "custom") {
            return;
        }
        panDrag = {
            pointerId: pointerEvent.pointerId,
            startScrollLeft: dom.stage.scrollLeft,
            startScrollTop: dom.stage.scrollTop,
            startX: pointerEvent.clientX,
            startY: pointerEvent.clientY,
        };
        dom.stage.setAttribute("data-panning", "true");
        if (
            pointerEvent.pointerId !== undefined &&
            typeof dom.stage.setPointerCapture === "function"
        ) {
            try {
                dom.stage.setPointerCapture(pointerEvent.pointerId);
            } catch {
                // Ignore synthetic test PointerEvents.
            }
        }
    });
    on(dom.stage, "pointermove", (event) => {
        if (panDrag === null) {
            return;
        }
        const pointerEvent = /** @type {PointerEvent} */ (event);
        dom.stage.scrollLeft = panDrag.startScrollLeft - (pointerEvent.clientX - panDrag.startX);
        dom.stage.scrollTop = panDrag.startScrollTop - (pointerEvent.clientY - panDrag.startY);
    });
    on(dom.stage, "pointerup", releasePan);
    on(dom.stage, "pointercancel", releasePan);
    on(dom.stage, "lostpointercapture", releasePan);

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
        const key = keyboardEvent.key;
        const targetTag = String(
            /** @type {HTMLElement | null} */ (keyboardEvent.target)?.tagName ?? ""
        ).toUpperCase();

        if (key === " " && targetTag !== "BUTTON" && targetTag !== "SELECT") {
            keyboardEvent.preventDefault();
            config.togglePlayback();
            return;
        }
        if (key === "k" || key === "K") {
            keyboardEvent.preventDefault();
            config.togglePlayback();
            return;
        }
        if (key === "j" || key === "J") {
            keyboardEvent.preventDefault();
            config.seekBySeconds(-LONG_SEEK_STEP_SECONDS);
            return;
        }
        if (key === "l" || key === "L") {
            keyboardEvent.preventDefault();
            if (keyboardEvent.shiftKey) {
                config.toggleLoop();
            } else {
                config.seekBySeconds(LONG_SEEK_STEP_SECONDS);
            }
            return;
        }
        if (key === "ArrowLeft") {
            keyboardEvent.preventDefault();
            if (keyboardEvent.shiftKey) {
                config.navigateSiblingByOffset(-1);
            } else {
                config.seekBySeconds(-SEEK_STEP_SECONDS);
            }
            return;
        }
        if (key === "ArrowRight") {
            keyboardEvent.preventDefault();
            if (keyboardEvent.shiftKey) {
                config.navigateSiblingByOffset(1);
            } else {
                config.seekBySeconds(SEEK_STEP_SECONDS);
            }
            return;
        }
        if (key === "ArrowUp") {
            keyboardEvent.preventDefault();
            config.setVolumeLevel((state.muted ? 0 : state.volume) + VOLUME_STEP);
            return;
        }
        if (key === "ArrowDown") {
            keyboardEvent.preventDefault();
            config.setVolumeLevel((state.muted ? 0 : state.volume) - VOLUME_STEP);
            return;
        }
        if (key >= "0" && key <= "9" && !keyboardEvent.shiftKey) {
            keyboardEvent.preventDefault();
            if (state.durationSeconds > 0) {
                config.seekToSeconds((Number(key) / 10) * state.durationSeconds);
            }
            return;
        }
        if (key === "Home") {
            keyboardEvent.preventDefault();
            config.seekToSeconds(0);
            return;
        }
        if (key === "End") {
            keyboardEvent.preventDefault();
            if (state.durationSeconds > 0) {
                config.seekToSeconds(state.durationSeconds);
            }
            return;
        }
        if (key === ",") {
            keyboardEvent.preventDefault();
            config.stepFrame(-1);
            return;
        }
        if (key === ".") {
            keyboardEvent.preventDefault();
            config.stepFrame(1);
            return;
        }
        if (key === "[") {
            keyboardEvent.preventDefault();
            config.setPlaybackRate(stepPlaybackRate(state.playbackRate, -1));
            return;
        }
        if (key === "]") {
            keyboardEvent.preventDefault();
            config.setPlaybackRate(stepPlaybackRate(state.playbackRate, 1));
            return;
        }
        if (key === "m" || key === "M") {
            keyboardEvent.preventDefault();
            config.toggleMute();
            return;
        }
        if (key === "a" || key === "A") {
            keyboardEvent.preventDefault();
            config.setAbLoopPoint(keyboardEvent.shiftKey ? "clear" : "a");
            return;
        }
        if (key === "b" || key === "B") {
            keyboardEvent.preventDefault();
            if (keyboardEvent.shiftKey) {
                config.toggleBackdrop();
            } else {
                config.setAbLoopPoint("b");
            }
            return;
        }
        if (key === "f" || key === "F") {
            keyboardEvent.preventDefault();
            void config.toggleFullscreen();
            return;
        }
        if (key === "p" || key === "P") {
            keyboardEvent.preventDefault();
            void config.togglePictureInPicture();
            return;
        }
        if (key === "c" || key === "C") {
            keyboardEvent.preventDefault();
            config.toggleCaptions(true);
            return;
        }
        if (key === "t" || key === "T") {
            keyboardEvent.preventDefault();
            void config.copyCurrentTimestamp();
            return;
        }
        if (key === "s" || key === "S") {
            keyboardEvent.preventDefault();
            void config.captureFrameSnapshot();
            return;
        }
        if (key === "h" || key === "H") {
            keyboardEvent.preventDefault();
            config.toggleFlipHorizontal();
            return;
        }
        if (key === "v" || key === "V") {
            keyboardEvent.preventDefault();
            config.toggleFlipVertical();
            return;
        }
        if (key === "r" || key === "R") {
            keyboardEvent.preventDefault();
            config.rotateBy(keyboardEvent.shiftKey ? -90 : 90);
            return;
        }
        if (key === "i" || key === "I") {
            keyboardEvent.preventDefault();
            config.toggleInfo();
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

/**
 * Returns true strictly for text-entry controls so sliders and video elements do not block shortcuts.
 * @param {EventTarget | null} target Event target node.
 * @returns {boolean}
 */
function isTextInputEventTarget(target) {
    const element = /** @type {HTMLInputElement | null} */ (target);
    if (!element) {
        return false;
    }
    if (element.isContentEditable) {
        return true;
    }
    const tag = String(element.tagName ?? "").toUpperCase();
    if (tag === "TEXTAREA" || tag === "SELECT") {
        return true;
    }
    if (tag === "INPUT") {
        const type = String(element.type ?? "text").toLowerCase();
        return type !== "range" && type !== "button" && type !== "checkbox";
    }
    return false;
}

/**
 * Normalizes a partial vault or host-granted system video descriptor.
 * @param {any} file Candidate file metadata.
 */
function normalizeFileDescriptor(file) {
    const sourceKind = file?.sourceKind === "system" ? "system" : "vault";
    const relativePath = String(file?.relativePath ?? "").trim();
    const displayPath =
        typeof file?.displayPath === "string" && file.displayPath.trim().length > 0
            ? file.displayPath.trim()
            : relativePath;
    const fileName =
        typeof file?.fileName === "string" && file.fileName.length > 0
            ? file.fileName
            : extractFileName(displayPath);
    const sizeBytes =
        typeof file?.sizeBytes === "number" && Number.isFinite(file.sizeBytes)
            ? file.sizeBytes
            : 0;
    const siblingCount =
        Number.isInteger(file?.siblingCount) && file.siblingCount >= 1 ? file.siblingCount : 1;
    const siblingIndex =
        Number.isInteger(file?.siblingIndex) &&
        file.siblingIndex >= 0 &&
        file.siblingIndex < siblingCount
            ? file.siblingIndex
            : 0;
    return {
        canNavigateSiblings: Boolean(file?.canNavigateSiblings),
        displayPath,
        fileName,
        fileUrl: typeof file?.fileUrl === "string" && file.fileUrl.length > 0 ? file.fileUrl : null,
        grantToken:
            typeof file?.grantToken === "string" && file.grantToken.length > 0
                ? file.grantToken
                : null,
        mimeType: typeof file?.mimeType === "string" ? file.mimeType : "",
        readBase64: typeof file?.readBase64 === "function" ? file.readBase64 : null,
        relativePath,
        resolveMediaUrl:
            typeof file?.resolveMediaUrl === "function" ? file.resolveMediaUrl : null,
        siblingCount,
        siblingIndex,
        sizeBytes,
        sourceKind,
    };
}
