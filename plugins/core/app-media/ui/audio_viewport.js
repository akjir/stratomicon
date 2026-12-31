// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Reusable interactive audio player viewport shared by the multi-window `app-media:viewer`
 * Tile Window and the embedded `<stratomicon-media-viewer>` `file_handler` fallback element.
 *
 * Provides a centered theme-aware track card, persistent custom transport HUD, seekable
 * progress/buffered/A-B scrub bar, volume slider, speed (`0.25x`..`3x`), loop and A-B loop,
 * timestamp copy, playback position resume, optional auto-advance, and unified keyboard
 * shortcuts matching the video player.
 */

import {
    buildAudioViewportDom,
    mountAudioMoreMenu,
    syncAudioHudDom,
} from "./audio_hud.js";
import { createManagedAudioLoader } from "./audio_source_loader.js";
import {
    MEDIA_PLAYBACK_RATES,
    extractFileName,
    extractLowercaseExtension,
    formatBitrate,
    formatByteSize,
    formatDuration,
    formatTimecode,
    getMediaFormatBadge,
    normalizeMediaPreferences,
    resolveSiblingNavigation,
    splitStemExtension,
    stepPlaybackRate,
} from "./media_model.js";
import { openAnchoredMenuPopover } from "./video_hud.js";

const LONG_SEEK_STEP_SECONDS = 10;
const RESUME_REPORT_INTERVAL_MS = 2_000;
const SEEK_STEP_SECONDS = 5;
const VOLUME_STEP = 0.05;

/**
 * @typedef {{
 *   currentTimeSeconds: number,
 *   durationSeconds: number,
 *   loop: boolean,
 *   loopA: number | null,
 *   loopB: number | null,
 *   muted: boolean,
 *   playbackRate: number,
 *   playing: boolean,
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
 *   globalObject?: StratomiconGlobalObject,
 *   initialResumeTimeSeconds?: number,
 *   isInteractionBlocked?: (() => boolean) | null,
 *   loaderScope?: "lazy" | "workspace",
 *   log?: Readonly<PluginLogApi> | null,
 *   onDimensionsLoaded?: ((metrics: { durationSeconds: number, naturalHeight: number, naturalWidth: number, relativePath: string }) => void) | null,
 *   onNavigateSibling?: ((nextRelativePath: string) => void) | null,
 *   onNavigateSystemSibling?: ((offset: -1 | 1) => Promise<void> | void) | null,
 *   onOpenInWindow?: ((relativePath: string) => void) | null,
 *   onPlaybackPositionUpdate?: ((relativePath: string, currentTimeSeconds: number, durationSeconds: number) => void) | null,
 *   preferences?: Partial<import("./media_model.js").MediaPreferences> | null,
 *   shell?: Partial<ShellPluginApi> | null,
 *   siblings?: Array<VaultFileEntry>,
 *   signal?: AbortSignal | null,
 *   transport?: Readonly<ScopedPluginTransport> | StratomiconTransport | null,
 *   ui?: Readonly<StratomiconUiApi> | null,
 * }} options Viewport configuration.
 */
export function createAudioViewportController(options) {
    const documentObject = options.documentObject ?? options.container.ownerDocument;
    const globalObject = options.globalObject ?? globalThis;
    const ui = options.ui ?? null;
    const log = options.log ?? null;
    const shell = options.shell ?? null;
    const prefs = normalizeMediaPreferences(options.preferences);

    /** @type {Array<() => void>} */
    const disposers = [];
    let currentFile = normalizeFileDescriptor(options.file);
    let siblings = Array.isArray(options.siblings) ? options.siblings : [];
    let autoplayPendingOnLoad = false;
    let disposed = false;
    let endedNaturally = false;
    let isApplyingProgrammaticVolume = false;
    let isSourceLoadPending = false;
    let lastReportedPositionMs = 0;
    let systemNavigationPending = false;
    let systemNavigationToken = 0;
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
        loop: prefs.audioLoop,
        loopA: null,
        loopB: null,
        muted: prefs.audioMuted,
        playbackRate: 1,
        playing: false,
        showMeta: true,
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
        const buffered = dom.audio.buffered;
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
        syncAudioHudDom(
            dom,
            documentObject,
            {
                bufferedEndSeconds: readBufferedEndSeconds(),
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

    const reportPlaybackPosition = (force = false) => {
        if (
            disposed ||
            endedNaturally ||
            isSourceLoadPending ||
            state.durationSeconds <= 0 ||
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
        const currentTime = Number(dom.audio.currentTime ?? state.currentTimeSeconds);
        const duration =
            state.durationSeconds > 0 ? state.durationSeconds : Number(dom.audio.duration ?? 0);
        if (Number.isFinite(currentTime) && Number.isFinite(duration)) {
            options.onPlaybackPositionUpdate(currentFile.relativePath, currentTime, duration);
        }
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
        syncHud();
    };

    const startPlayback = () => {
        if (disposed || dom.audio.paused === false) {
            return;
        }
        endedNaturally = false;
        if (typeof dom.audio.play === "function") {
            try {
                const playResult = dom.audio.play();
                if (playResult && typeof playResult.catch === "function") {
                    void playResult.catch(() => {
                        if (!disposed) {
                            state.playing = false;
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
        dom.metaBar.hidden = !state.showMeta;
        /** @type {Array<string>} */
        const parts = [];
        const formattedDuration = formatDuration(state.durationSeconds);
        if (formattedDuration.length > 0) {
            parts.push(formattedDuration);
        }
        const bitrate = formatBitrate(currentFile.sizeBytes, state.durationSeconds);
        if (bitrate.length > 0) {
            parts.push(bitrate);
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

    const copyCurrentTimestamp = async () => {
        const formatted = formatTimecode(Number(dom.audio.currentTime ?? state.currentTimeSeconds));
        const capturedKey =
            currentFile.sourceKind === "system"
                ? (currentFile.grantToken ?? currentFile.displayPath)
                : currentFile.relativePath;
        const capturedEpoch = shell?.getVaultEpoch?.() ?? null;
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
        const activeKey =
            currentFile.sourceKind === "system"
                ? (currentFile.grantToken ?? currentFile.displayPath)
                : currentFile.relativePath;
        if (
            copied &&
            !disposed &&
            activeKey === capturedKey &&
            (shell?.getVaultEpoch?.() ?? null) === capturedEpoch
        ) {
            shell?.notify?.(`Copied timestamp ${formatted}.`, "info");
        }
    };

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

    const openCurrentExternally = async () => {
        if (currentFile.sourceKind === "system") {
            return;
        }
        const transport = options.transport;
        const relativePath = currentFile.relativePath;
        if (!relativePath) {
            return;
        }
        const capturedEpoch = shell?.getVaultEpoch?.() ?? null;
        try {
            if (typeof transport?.openFileExternally === "function") {
                await transport.openFileExternally(relativePath);
            } else if (typeof transport?.call === "function") {
                await transport.call("open_file_externally", { relativePath });
            } else {
                setStatusError("Opening files externally is unavailable in this environment.");
                return;
            }
            if (
                !disposed &&
                currentFile.relativePath === relativePath &&
                (shell?.getVaultEpoch?.() ?? null) === capturedEpoch
            ) {
                setStatusError("");
            }
        } catch (error) {
            if (
                disposed ||
                currentFile.relativePath !== relativePath ||
                (shell?.getVaultEpoch?.() ?? null) !== capturedEpoch
            ) {
                return;
            }
            void log?.warn?.("media.audio_open_external_failed", {
                code: String(error?.code ?? "unknown"),
                extension: extractLowercaseExtension(relativePath) || ".audio",
            });
            setStatusError(
                typeof error?.message === "string" && error.message.length > 0
                    ? error.message
                    : "Could not open this audio file externally."
            );
        }
    };

    const revealCurrentInExplorer = async () => {
        if (currentFile.sourceKind === "system" || !currentFile.relativePath) {
            return;
        }
        const relativePath = currentFile.relativePath;
        const capturedEpoch = shell?.getVaultEpoch?.() ?? null;
        try {
            if (typeof options.transport?.revealFileInExplorer === "function") {
                await options.transport.revealFileInExplorer(relativePath);
            }
        } catch (error) {
            if (
                !disposed &&
                currentFile.relativePath === relativePath &&
                (shell?.getVaultEpoch?.() ?? null) === capturedEpoch
            ) {
                void log?.warn?.("media.audio_reveal_failed", {
                    code: String(error?.code ?? "unknown"),
                    extension: extractLowercaseExtension(relativePath) || ".audio",
                });
                shell?.notify?.(
                    typeof error?.message === "string" && error.message.length > 0
                        ? error.message
                        : "Could not reveal this audio file in explorer.",
                    "warn"
                );
            }
        }
    };

    const navigateSiblingByOffset = (offset, navOptions = {}) => {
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
            if (!navOptions.skipReportPosition) {
                reportPlaybackPosition(true);
            }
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
            ariaLabel: "More audio controls",
            documentObject,
            mount: (popoverContainer, close) => {
                mountAudioMoreMenu(documentObject, popoverContainer, close, {
                    actions: {
                        copyTimestamp: () => {
                            void copyCurrentTimestamp();
                        },
                        openExternal: () => {
                            void openCurrentExternally();
                        },
                        resetPlayback,
                        revealInExplorer: () => {
                            void revealCurrentInExplorer();
                        },
                        seekBackward: () => seekBySeconds(-LONG_SEEK_STEP_SECONDS),
                        seekForward: () => seekBySeconds(LONG_SEEK_STEP_SECONDS),
                    },
                    isSystemFile: currentFile.sourceKind === "system",
                    ui,
                });
            },
            onClose: () => {
                activePopover = null;
                dom.moreButton.setAttribute("aria-expanded", "false");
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
        navigateSiblingByOffset,
        onAudioEnded: () => {
            endedNaturally = true;
            state.playing = false;
            if (
                currentFile.sourceKind === "vault" &&
                typeof options.onPlaybackPositionUpdate === "function"
            ) {
                options.onPlaybackPositionUpdate(currentFile.relativePath, 0, state.durationSeconds);
            }
            syncHud();
            if (!state.loop && prefs.audioAutoAdvance) {
                navigateSiblingByOffset(1, { skipReportPosition: true });
            }
        },
        onAudioPlay: () => {
            endedNaturally = false;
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
            }
        },
        setUserMutedOverride: () => {
            userOverrides.muted = true;
        },
        setVolumeLevel,
        state,
        syncHud,
        toggleInfo: () => {
            state.showMeta = !state.showMeta;
            updateMetadataBar();
            syncHud();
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
        systemNavigationToken += 1;
        systemNavigationPending = false;
        currentFile = normalizeFileDescriptor(nextFile);
        state.currentTimeSeconds = 0;
        state.durationSeconds = 0;
        state.loopA = null;
        state.loopB = null;
        state.playing = false;
        autoplayPendingOnLoad = prefs.audioAutoplay;
        isSourceLoadPending = true;
        dom.audio.setAttribute("aria-label", currentFile.fileName || "Audio player");
        setStatusError("");
        updateSiblingControls();
        updateTrackHeader();
        updateMetadataBar();
        applyAudioPresentation();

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
            prefs.audioAutoAdvance = normalized.audioAutoAdvance;
            prefs.audioAutoplay = normalized.audioAutoplay;
            prefs.audioLoop = normalized.audioLoop;
            prefs.audioMuted = normalized.audioMuted;
            prefs.audioResumePosition = normalized.audioResumePosition;
            if (!userOverrides.loop) {
                state.loop = prefs.audioLoop;
            }
            if (!userOverrides.muted) {
                state.muted = prefs.audioMuted;
            }
            if (!disposed) {
                applyAudioPresentation();
            }
        },
        dispose() {
            if (disposed) {
                return;
            }
            reportPlaybackPosition(true);
            disposed = true;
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
            loadFile(currentFile, { cacheBustToken });
        },
        restoreIfTrimmed() {
            if (!disposed) {
                loader.restoreIfTrimmed();
            }
        },
        setSiblings(nextSiblings) {
            siblings = Array.isArray(nextSiblings) ? nextSiblings : [];
            updateSiblingControls();
        },
        trimMemory() {
            pausePlayback();
            loader.trimMemory();
        },
    };
}

/**
 * Binds HUD controls, pointer-captured scrubbing, `<audio>` events, and unified keyboard shortcuts.
 * @param {Record<string, any>} config Bound callbacks and DOM elements.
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

    on(dom.audio, "play", () => {
        config.onAudioPlay?.();
        state.playing = true;
        config.syncHud();
    });
    on(dom.audio, "pause", () => {
        state.playing = false;
        config.reportPlaybackPosition(true);
        config.syncHud();
    });
    on(dom.audio, "ended", () => {
        config.onAudioEnded();
    });
    on(dom.audio, "timeupdate", () => {
        const current = Number(dom.audio.currentTime ?? 0);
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
    on(dom.audio, "progress", () => config.syncHud());
    on(dom.audio, "volumechange", () => {
        if (!config.isApplyingProgrammaticVolume()) {
            config.setUserMutedOverride();
        }
        state.muted = Boolean(dom.audio.muted);
        const vol = Number(dom.audio.volume);
        if (Number.isFinite(vol)) {
            state.volume = Math.min(1, Math.max(0, vol));
        }
        config.syncHud();
    });
    on(dom.audio, "ratechange", () => {
        if (config.isSourceLoadPending()) {
            return;
        }
        const rate = Number(dom.audio.playbackRate);
        if (MEDIA_PLAYBACK_RATES.includes(rate)) {
            state.playbackRate = rate;
            config.syncHud();
        }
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
            if (!keyboardEvent.shiftKey) {
                config.setAbLoopPoint("b");
            }
            return;
        }
        if (key === "t" || key === "T") {
            keyboardEvent.preventDefault();
            void config.copyCurrentTimestamp();
            return;
        }
        if (key === "i" || key === "I") {
            keyboardEvent.preventDefault();
            config.toggleInfo();
        }
    });

    return () => {
        releaseScrub();
    };
}

/**
 * Returns true strictly for text-entry controls so sliders and buttons do not block shortcuts.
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
 * Normalizes a partial vault or host-granted system audio descriptor.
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
