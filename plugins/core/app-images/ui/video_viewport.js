// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Reusable interactive video player viewport shared by the multi-window `app-images:viewer`
 * Tile Window and the embedded `<stratomicon-image-viewer>` `file_handler` fallback element.
 *
 * Provides native HTML5 `<video controls playsinline preload="metadata">` streaming playback,
 * toolbar Play/Pause, Mute, Loop, playback speed (`0.5×` to `2×`), 90-degree rotation with
 * fitted axis layout, three contrast backdrops, metadata readout (resolution, aspect ratio,
 * duration, format, byte size, path), sibling navigation, keyboard shortcuts, and leak-safe
 * `pause()` / `trimMemory()` / `dispose()` lifecycle management.
 */

import {
    VIDEO_PLAYBACK_RATES,
    extractFileName,
    formatByteSize,
    formatVideoDimensionsSummary,
    getImageFormatBadge,
    isEditableEventTarget,
    nextVideoBackdropMode,
    normalizeImagePreferences,
    normalizeRotationDegrees,
    normalizeVideoBackdrop,
    resolveSiblingNavigation,
} from "./image_model.js";
import { createManagedVideoLoader } from "./video_source_loader.js";

const VIDEO_BACKDROP_LABELS = Object.freeze({
    dark: "Dark",
    light: "Light",
    theme: "Theme",
});

const SEEK_STEP_SECONDS = 5;

/**
 * @typedef {{
 *   backdrop: "theme" | "dark" | "light",
 *   durationSeconds: number,
 *   loop: boolean,
 *   muted: boolean,
 *   naturalHeight: number,
 *   naturalWidth: number,
 *   playbackRate: number,
 *   playing: boolean,
 *   rotationDegrees: 0 | 90 | 180 | 270,
 *   showMeta: boolean,
 * }} VideoViewportState
 */

/**
 * Mounts an interactive video viewport inside `container` and returns a live controller matching
 * `createImageViewportController`'s contract plus `pause()` for hidden-tile audio safety.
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
 *     siblingCount?: number,
 *     siblingIndex?: number,
 *     sizeBytes?: number,
 *     sourceKind?: "vault" | "system",
 *   },
 *   files?: Readonly<PluginFilesApi> | null,
 *   globalObject?: StratomiconGlobalObject,
 *   isInteractionBlocked?: (() => boolean) | null,
 *   loaderScope?: "lazy" | "workspace",
 *   onDimensionsLoaded?: ((metrics: { durationSeconds: number, naturalHeight: number, naturalWidth: number, relativePath: string }) => void) | null,
 *   onNavigateSibling?: ((nextRelativePath: string) => void) | null,
 *   onNavigateSystemSibling?: ((offset: -1 | 1) => Promise<void> | void) | null,
 *   onOpenInWindow?: ((relativePath: string) => void) | null,
 *   preferences?: Partial<import("./image_model.js").ImagePreferences> | null,
 *   siblings?: Array<VaultFileEntry>,
 *   signal?: AbortSignal | null,
 *   transport?: Readonly<ScopedPluginTransport> | StratomiconTransport | null,
 * }} options Viewport configuration.
 */
export function createVideoViewportController(options) {
    const documentObject = options.documentObject ?? options.container.ownerDocument;
    const globalObject = options.globalObject ?? globalThis;
    const prefs = normalizeImagePreferences(options.preferences);

    /** @type {Array<() => void>} */
    const disposers = [];
    let currentFile = normalizeFileDescriptor(options.file);
    let siblings = Array.isArray(options.siblings) ? options.siblings : [];
    let autoplayPendingOnLoad = false;
    let disposed = false;
    let systemNavigationPending = false;
    let systemNavigationToken = 0;

    const userOverrides = {
        backdrop: false,
        loop: false,
        muted: false,
    };

    /** @type {VideoViewportState} */
    const state = {
        backdrop: normalizeVideoBackdrop(prefs.defaultBackdrop),
        durationSeconds: 0,
        loop: prefs.videoLoop,
        muted: prefs.videoMuted,
        naturalHeight: 0,
        naturalWidth: 0,
        playbackRate: 1,
        playing: false,
        rotationDegrees: 0,
        showMeta: true,
    };

    const dom = buildVideoViewportDom(documentObject, {
        hasOpenInWindow: typeof options.onOpenInWindow === "function",
    });
    options.container.replaceChildren(dom.shell);

    const setStatusError = (message) => {
        if (typeof message === "string" && message.length > 0) {
            dom.statusBanner.textContent = message;
            dom.statusBanner.hidden = false;
        } else {
            dom.statusBanner.textContent = "";
            dom.statusBanner.hidden = true;
        }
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
        syncToolbarState();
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
                            syncToolbarState();
                        }
                    });
                }
                state.playing = true;
            } catch {
                state.playing = false;
            }
        }
        syncToolbarState();
    };

    const togglePlayback = () => {
        if (dom.video.paused !== false) {
            startPlayback();
        } else {
            pausePlayback();
        }
    };

    const loader = createManagedVideoLoader({
        canRestore: options.canRestore ?? null,
        files: options.files ?? null,
        globalObject,
        onError: (message) => {
            state.playing = false;
            setStatusError(message);
            syncToolbarState();
        },
        onLoaded: ({ durationSeconds, naturalHeight, naturalWidth }) => {
            state.durationSeconds = durationSeconds;
            state.naturalWidth = naturalWidth;
            state.naturalHeight = naturalHeight;
            setStatusError("");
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
        parts.push(getImageFormatBadge(currentFile.fileName || currentFile.displayPath));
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

    const syncExternalActionVisibility = () => {
        const isSystemGrant = currentFile.sourceKind === "system";
        dom.openExternalButton.hidden = isSystemGrant;
        dom.openExternalButton.disabled = isSystemGrant;
    };

    const syncToolbarState = () => {
        dom.playPauseButton.textContent = state.playing ? "Pause" : "Play";
        dom.playPauseButton.classList?.toggle("is-active", state.playing);
        dom.playPauseButton.setAttribute("aria-pressed", state.playing ? "true" : "false");

        dom.muteButton.textContent = state.muted ? "Unmute" : "Mute";
        dom.muteButton.classList?.toggle("is-active", state.muted);
        dom.muteButton.setAttribute("aria-pressed", state.muted ? "true" : "false");

        dom.loopButton.classList?.toggle("is-active", state.loop);
        dom.loopButton.setAttribute("aria-pressed", state.loop ? "true" : "false");

        dom.speedSelect.value = String(state.playbackRate);

        dom.backdropButton.textContent = `Backdrop: ${VIDEO_BACKDROP_LABELS[state.backdrop] ?? "Theme"}`;
        dom.backdropButton.classList?.toggle("is-active", state.backdrop !== "theme");
        dom.backdropButton.setAttribute(
            "aria-pressed",
            state.backdrop !== "theme" ? "true" : "false"
        );

        dom.infoButton.classList?.toggle("is-active", state.showMeta);
        dom.infoButton.setAttribute("aria-pressed", state.showMeta ? "true" : "false");
    };

    const applyVideoPresentation = () => {
        dom.video.loop = state.loop;
        dom.video.muted = state.muted;
        dom.video.playbackRate = state.playbackRate;

        const rotation = normalizeRotationDegrees(state.rotationDegrees);
        const swapped = rotation === 90 || rotation === 270;
        dom.video.style.transform = rotation !== 0 ? `rotate(${rotation}deg)` : "";

        if (swapped && state.naturalWidth > 0 && state.naturalHeight > 0) {
            const availW = Math.max(0, Number(dom.stage.clientWidth ?? 0) - 32);
            const availH = Math.max(0, Number(dom.stage.clientHeight ?? 0) - 32);
            if (availW > 0 && availH > 0) {
                const scale = Math.min(
                    1,
                    availW / state.naturalHeight,
                    availH / state.naturalWidth
                );
                const videoW = Math.max(1, Math.round(state.naturalWidth * scale));
                const videoH = Math.max(1, Math.round(state.naturalHeight * scale));
                dom.canvas.style.width = `${videoH}px`;
                dom.canvas.style.height = `${videoW}px`;
                dom.video.style.width = `${videoW}px`;
                dom.video.style.height = `${videoH}px`;
            }
        } else {
            dom.canvas.style.width = "";
            dom.canvas.style.height = "";
            dom.video.style.width = "";
            dom.video.style.height = "";
        }

        dom.stage.setAttribute("data-backdrop", state.backdrop);
        dom.stage.setAttribute("data-checkerboard", "false");
        syncToolbarState();
    };

    const resetView = () => {
        userOverrides.backdrop = false;
        userOverrides.loop = false;
        userOverrides.muted = false;
        state.backdrop = normalizeVideoBackdrop(prefs.defaultBackdrop);
        state.loop = prefs.videoLoop;
        state.muted = prefs.videoMuted;
        state.playbackRate = 1;
        state.rotationDegrees = 0;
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
            const message =
                typeof error?.message === "string" && error.message.length > 0
                    ? error.message
                    : "Could not open this video externally.";
            setStatusError(message);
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
            options.onNavigateSibling(targetPath);
        }
    };

    const seekBySeconds = (deltaSeconds) => {
        const current = Number(dom.video.currentTime ?? 0);
        if (!Number.isFinite(current)) {
            return;
        }
        const upper =
            state.durationSeconds > 0 ? state.durationSeconds : Number.MAX_SAFE_INTEGER;
        const nextTime = Math.min(upper, Math.max(0, current + deltaSeconds));
        try {
            dom.video.currentTime = nextTime;
        } catch {
            // Ignore seek errors on synthetic test video elements.
        }
    };

    bindVideoInteractions({
        disposers,
        dom,
        isInteractionBlocked: options.isInteractionBlocked ?? null,
        navigateSiblingByOffset,
        onOpenExternally: openCurrentExternally,
        onOpenInWindow: options.onOpenInWindow
            ? () => options.onOpenInWindow?.(currentFile.relativePath)
            : null,
        resetView,
        rotateBy: (deltaDegrees) => {
            state.rotationDegrees = normalizeRotationDegrees(state.rotationDegrees + deltaDegrees);
            applyVideoPresentation();
        },
        seekBySeconds,
        setPlaybackRate: (nextRate) => {
            if (VIDEO_PLAYBACK_RATES.includes(nextRate)) {
                state.playbackRate = nextRate;
                applyVideoPresentation();
            }
        },
        state,
        syncToolbarState,
        toggleBackdrop: () => {
            userOverrides.backdrop = true;
            state.backdrop = nextVideoBackdropMode(state.backdrop);
            applyVideoPresentation();
        },
        toggleInfo: () => {
            state.showMeta = !state.showMeta;
            updateMetadataBar();
            syncToolbarState();
        },
        toggleLoop: () => {
            userOverrides.loop = true;
            state.loop = !state.loop;
            applyVideoPresentation();
        },
        toggleMute: () => {
            userOverrides.muted = true;
            state.muted = !state.muted;
            applyVideoPresentation();
        },
        togglePlayback,
    });

    const loadFile = (nextFile, loadOptions = {}) => {
        if (disposed) {
            return;
        }
        pausePlayback();
        systemNavigationToken += 1;
        systemNavigationPending = false;
        currentFile = normalizeFileDescriptor(nextFile);
        state.durationSeconds = 0;
        state.naturalWidth = 0;
        state.naturalHeight = 0;
        state.rotationDegrees = 0;
        state.playing = false;
        autoplayPendingOnLoad = prefs.videoAutoplay;
        dom.video.setAttribute("aria-label", currentFile.fileName || "Video player");
        setStatusError("");
        syncExternalActionVisibility();
        updateSiblingControls();
        updateMetadataBar();
        applyVideoPresentation();
        if (currentFile.sourceKind === "system") {
            loader.load(
                {
                    displayPath: currentFile.displayPath,
                    fileName: currentFile.fileName,
                    fileUrl: currentFile.fileUrl,
                    kind: "system",
                    mimeType: currentFile.mimeType,
                    readBase64: currentFile.readBase64,
                    sizeBytes: currentFile.sizeBytes,
                },
                loadOptions
            );
        } else {
            loader.load(
                {
                    kind: "vault",
                    relativePath: currentFile.relativePath,
                    sizeBytes: currentFile.sizeBytes,
                },
                loadOptions
            );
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

    loadFile(currentFile);

    return {
        applyPreferences(nextPreferences) {
            const normalized = normalizeImagePreferences(nextPreferences);
            prefs.defaultBackdrop = normalized.defaultBackdrop;
            prefs.defaultFitMode = normalized.defaultFitMode;
            prefs.pixelatedRendering = normalized.pixelatedRendering;
            prefs.videoAutoplay = normalized.videoAutoplay;
            prefs.videoLoop = normalized.videoLoop;
            prefs.videoMuted = normalized.videoMuted;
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
            disposed = true;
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
        pause: pausePlayback,
        reload(cacheBustToken = Date.now()) {
            loadFile(currentFile, { cacheBustToken });
        },
        restoreIfTrimmed() {
            loader.restoreIfTrimmed();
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
 * Binds toolbar buttons, native `<video>` state listeners, and keyboard shortcuts.
 * @param {Record<string, any>} config Bound callbacks and DOM elements.
 */
function bindVideoInteractions(config) {
    const { disposers, dom, state } = config;
    const on = (target, type, handler, listenerOptions = undefined) => {
        target.addEventListener(type, handler, listenerOptions);
        disposers.push(() => target.removeEventListener(type, handler, listenerOptions));
    };

    on(dom.prevButton, "click", () => config.navigateSiblingByOffset(-1));
    on(dom.nextButton, "click", () => config.navigateSiblingByOffset(1));
    on(dom.playPauseButton, "click", () => config.togglePlayback());
    on(dom.muteButton, "click", () => config.toggleMute());
    on(dom.loopButton, "click", () => config.toggleLoop());
    on(dom.speedSelect, "change", () => {
        const parsed = Number.parseFloat(dom.speedSelect.value);
        if (Number.isFinite(parsed)) {
            config.setPlaybackRate(parsed);
        }
    });
    on(dom.rotateCcwButton, "click", () => config.rotateBy(-90));
    on(dom.rotateCwButton, "click", () => config.rotateBy(90));
    on(dom.resetButton, "click", () => config.resetView());
    on(dom.backdropButton, "click", () => config.toggleBackdrop());
    on(dom.infoButton, "click", () => config.toggleInfo());
    on(dom.openExternalButton, "click", () => {
        void config.onOpenExternally();
    });
    if (dom.openInWindowButton && typeof config.onOpenInWindow === "function") {
        on(dom.openInWindowButton, "click", () => config.onOpenInWindow());
    }

    on(dom.video, "play", () => {
        state.playing = true;
        config.syncToolbarState();
    });
    on(dom.video, "pause", () => {
        state.playing = false;
        config.syncToolbarState();
    });
    on(dom.video, "ended", () => {
        state.playing = false;
        config.syncToolbarState();
    });
    on(dom.video, "volumechange", () => {
        state.muted = Boolean(dom.video.muted);
        config.syncToolbarState();
    });
    on(dom.video, "ratechange", () => {
        const rate = Number(dom.video.playbackRate);
        if (VIDEO_PLAYBACK_RATES.includes(rate)) {
            state.playbackRate = rate;
            config.syncToolbarState();
        }
    });

    on(dom.shell, "keydown", (event) => {
        const keyboardEvent = /** @type {KeyboardEvent} */ (event);
        if (
            keyboardEvent.defaultPrevented ||
            isEditableEventTarget(keyboardEvent.target) ||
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
        if (key === " " && targetTag !== "BUTTON" && targetTag !== "VIDEO") {
            keyboardEvent.preventDefault();
            config.togglePlayback();
        } else if (key === "k" || key === "K") {
            keyboardEvent.preventDefault();
            config.togglePlayback();
        } else if (key === "m" || key === "M") {
            keyboardEvent.preventDefault();
            config.toggleMute();
        } else if (key === "l" || key === "L") {
            keyboardEvent.preventDefault();
            config.toggleLoop();
        } else if (key === "r" || key === "R") {
            keyboardEvent.preventDefault();
            config.rotateBy(keyboardEvent.shiftKey ? -90 : 90);
        } else if (key === "b" || key === "B") {
            keyboardEvent.preventDefault();
            config.toggleBackdrop();
        } else if (key === "i" || key === "I") {
            keyboardEvent.preventDefault();
            config.toggleInfo();
        } else if (key === "ArrowLeft") {
            if (keyboardEvent.shiftKey) {
                keyboardEvent.preventDefault();
                config.navigateSiblingByOffset(-1);
            } else if (targetTag !== "VIDEO") {
                keyboardEvent.preventDefault();
                config.seekBySeconds(-SEEK_STEP_SECONDS);
            }
        } else if (key === "ArrowRight") {
            if (keyboardEvent.shiftKey) {
                keyboardEvent.preventDefault();
                config.navigateSiblingByOffset(1);
            } else if (targetTag !== "VIDEO") {
                keyboardEvent.preventDefault();
                config.seekBySeconds(SEEK_STEP_SECONDS);
            }
        }
    });
}

/**
 * Builds the safe-DOM structure for the video viewport toolbar, stage, `<video>`, and metadata bar.
 * @param {Document} documentObject DOM factory.
 * @param {{ hasOpenInWindow: boolean }} flags Optional action flags.
 */
function buildVideoViewportDom(documentObject, flags) {
    const shell = documentObject.createElement("div");
    shell.className = "image-viewer-shell video-viewer-shell";
    shell.tabIndex = 0;

    const toolbar = documentObject.createElement("div");
    toolbar.className = "image-viewer-toolbar";
    toolbar.setAttribute("role", "toolbar");
    toolbar.setAttribute("aria-label", "Video viewer controls");

    const navGroup = documentObject.createElement("div");
    navGroup.className = "image-viewer-toolbar-group";
    navGroup.hidden = true;
    const prevButton = makeToolbarButton(
        documentObject,
        "Prev",
        "Previous media file (Shift+Left arrow)"
    );
    prevButton.setAttribute("data-action", "prev");
    const siblingReadout = documentObject.createElement("span");
    siblingReadout.className = "image-viewer-meta";
    const nextButton = makeToolbarButton(
        documentObject,
        "Next",
        "Next media file (Shift+Right arrow)"
    );
    nextButton.setAttribute("data-action", "next");
    navGroup.append(prevButton, siblingReadout, nextButton);

    const playbackGroup = documentObject.createElement("div");
    playbackGroup.className = "image-viewer-toolbar-group";
    const playPauseButton = makeToolbarButton(documentObject, "Play", "Play or pause (K / Space)");
    playPauseButton.setAttribute("data-action", "play-pause");
    const muteButton = makeToolbarButton(documentObject, "Mute", "Mute or unmute (M)");
    muteButton.setAttribute("data-action", "mute");
    const loopButton = makeToolbarButton(documentObject, "Loop", "Toggle loop playback (L)");
    loopButton.setAttribute("data-action", "loop");
    const speedSelect = documentObject.createElement("select");
    speedSelect.className = "select-input video-viewer-speed-select";
    speedSelect.setAttribute("data-action", "playback-rate");
    speedSelect.setAttribute("aria-label", "Playback speed");
    for (const rate of VIDEO_PLAYBACK_RATES) {
        const optionElement = documentObject.createElement("option");
        optionElement.value = String(rate);
        optionElement.textContent = `${rate}×`;
        speedSelect.appendChild(optionElement);
    }
    speedSelect.value = "1";
    const rotateCcwButton = makeToolbarButton(documentObject, "↺", "Rotate left (Shift+R)");
    rotateCcwButton.setAttribute("data-action", "rotate-ccw");
    const rotateCwButton = makeToolbarButton(documentObject, "↻", "Rotate right (R)");
    rotateCwButton.setAttribute("data-action", "rotate-cw");
    const resetButton = makeToolbarButton(documentObject, "Reset", "Reset playback and rotation");
    resetButton.setAttribute("data-action", "reset");
    playbackGroup.append(
        playPauseButton,
        muteButton,
        loopButton,
        speedSelect,
        rotateCcwButton,
        rotateCwButton,
        resetButton
    );

    const viewGroup = documentObject.createElement("div");
    viewGroup.className = "image-viewer-toolbar-group";
    const backdropButton = makeToolbarButton(
        documentObject,
        "Backdrop: Theme",
        "Cycle backdrop (B)"
    );
    backdropButton.setAttribute("data-action", "backdrop");
    const infoButton = makeToolbarButton(documentObject, "Info", "Toggle metadata bar (I)");
    infoButton.setAttribute("data-action", "info");
    let openInWindowButton = null;
    if (flags.hasOpenInWindow) {
        openInWindowButton = makeToolbarButton(
            documentObject,
            "Open in window",
            "Open this video in a dedicated viewer window"
        );
        openInWindowButton.setAttribute("data-action", "open-in-window");
        viewGroup.appendChild(openInWindowButton);
    }
    const openExternalButton = makeToolbarButton(
        documentObject,
        "Open externally",
        "Open video in default system application"
    );
    openExternalButton.setAttribute("data-action", "open-external");
    viewGroup.append(backdropButton, infoButton, openExternalButton);

    toolbar.append(navGroup, playbackGroup, viewGroup);

    const statusBanner = documentObject.createElement("div");
    statusBanner.className = "image-viewer-status";
    statusBanner.setAttribute("role", "alert");
    statusBanner.hidden = true;

    const stage = documentObject.createElement("div");
    stage.className = "image-viewer-stage video-viewer-stage";
    stage.setAttribute("data-backdrop", "theme");
    stage.setAttribute("data-checkerboard", "false");

    const canvas = documentObject.createElement("div");
    canvas.className = "image-viewer-canvas video-viewer-canvas";

    const video = documentObject.createElement("video");
    video.className = "video-viewer-video";
    video.controls = true;
    video.playsInline = true;
    video.preload = "metadata";
    video.setAttribute("controls", "");
    video.setAttribute("playsinline", "");
    canvas.appendChild(video);
    stage.appendChild(canvas);

    const metaBar = documentObject.createElement("div");
    metaBar.className = "image-viewer-meta-bar image-viewer-meta";

    shell.append(toolbar, statusBanner, stage, metaBar);

    return {
        backdropButton,
        canvas,
        infoButton,
        loopButton,
        metaBar,
        muteButton,
        navGroup,
        nextButton,
        openExternalButton,
        openInWindowButton,
        playPauseButton,
        prevButton,
        resetButton,
        rotateCcwButton,
        rotateCwButton,
        shell,
        siblingReadout,
        speedSelect,
        stage,
        statusBanner,
        toolbar,
        video,
    };
}

/**
 * Creates one compact Sentence-case toolbar button.
 * @param {Document} documentObject DOM factory.
 * @param {string} label Visible button label.
 * @param {string} title Accessible title tooltip.
 * @returns {HTMLButtonElement}
 */
function makeToolbarButton(documentObject, label, title) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = "btn btn-xs image-viewer-btn";
    button.textContent = label;
    button.title = title;
    button.setAttribute("aria-label", title);
    return button;
}

/**
 * Normalizes a partial vault or host-granted system media descriptor.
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
        siblingCount,
        siblingIndex,
        sizeBytes,
        sourceKind,
    };
}
