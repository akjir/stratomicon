// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Synchronous OS media session bridge connecting Stratomicon's Shell Media Link controller to:
 * 1. Standard `navigator.mediaSession` (Windows WebView2 SMTC, HTTP browser media controls,
 *    and Android WebView MediaSession).
 * 2. Native desktop IPC (`updateOsMediaSession` / `clearOsMediaSession` +
 *    `stratomicon://media-session-command`, backing Linux native MPRIS2 D-Bus controls).
 */

const DEFAULT_SEEK_OFFSET_SECONDS = 10;
const NATIVE_POSITION_SYNC_INTERVAL_MS = 2_000;
const NATIVE_POSITION_JUMP_THRESHOLD_SECONDS = 1.5;

/**
 * Creates the synchronous OS media session bridge bound to `mediaLinkController`.
 * @param {{
 *   getTransport: () => StratomiconTransport | null,
 *   globalObject?: StratomiconGlobalObject | null,
 *   isDisposed: () => boolean,
 *   mediaLinkController: ShellMediaLinkController,
 *   onError?: ((topic: string, error: unknown) => void) | null,
 * }} options Bridge dependencies.
 * @returns {{ clear: () => void, dispose: () => void, handleNativeCommand: (command: OsMediaSessionCommandEvent | null | undefined) => void, syncSnapshot: (snapshot: Readonly<MediaLinkSnapshot> | null) => void }}
 */
export function createOsMediaSessionBridge(options) {
    const {
        getTransport,
        globalObject = /** @type {StratomiconGlobalObject} */ (globalThis),
        isDisposed,
        mediaLinkController,
        onError = null,
    } = options;

    let disposed = false;
    let lastActionHandlerStateKey = "";
    /** @type {any} */
    let lastMediaSessionRef = null;
    let lastBrowserMetaKey = "";
    let lastNativeStructuralKey = "";
    let lastNativeSentTimeSeconds = -1;
    let lastNativeSentAtMs = 0;
    let hasSentNativeActive = false;

    const handlePlayAction = () => {
        if (!disposed && !isDisposed()) {
            mediaLinkController.play();
        }
    };
    const handlePauseAction = () => {
        if (!disposed && !isDisposed()) {
            mediaLinkController.pause();
        }
    };
    const handleStopAction = () => {
        if (!disposed && !isDisposed()) {
            mediaLinkController.stop();
        }
    };
    const handlePreviousTrackAction = () => {
        if (!disposed && !isDisposed()) {
            mediaLinkController.previous();
        }
    };
    const handleNextTrackAction = () => {
        if (!disposed && !isDisposed()) {
            mediaLinkController.next();
        }
    };
    const handleSeekBackwardAction = (details) => {
        if (!disposed && !isDisposed()) {
            const offset =
                typeof details?.seekOffset === "number" &&
                Number.isFinite(details.seekOffset) &&
                details.seekOffset > 0
                    ? details.seekOffset
                    : DEFAULT_SEEK_OFFSET_SECONDS;
            mediaLinkController.seekBy(-offset);
        }
    };
    const handleSeekForwardAction = (details) => {
        if (!disposed && !isDisposed()) {
            const offset =
                typeof details?.seekOffset === "number" &&
                Number.isFinite(details.seekOffset) &&
                details.seekOffset > 0
                    ? details.seekOffset
                    : DEFAULT_SEEK_OFFSET_SECONDS;
            mediaLinkController.seekBy(offset);
        }
    };
    const handleSeekToAction = (details) => {
        if (
            !disposed &&
            !isDisposed() &&
            typeof details?.seekTime === "number" &&
            Number.isFinite(details.seekTime)
        ) {
            mediaLinkController.seekTo(details.seekTime);
        }
    };

    const readNavigatorMediaSession = () => {
        const nav = /** @type {Record<string, any> | null | undefined} */ (globalObject?.navigator);
        const session = nav?.mediaSession;
        return session && typeof session === "object" ? session : null;
    };

    const setMediaSessionActionHandler = (mediaSession, action, handler) => {
        if (typeof mediaSession?.setActionHandler !== "function") {
            return;
        }
        try {
            mediaSession.setActionHandler(action, handler);
        } catch {
            // Some WebViews reject unsupported action names; ignore individually.
        }
    };

    const syncNavigatorMediaSession = (snapshot) => {
        const mediaSession = readNavigatorMediaSession();
        if (!mediaSession) {
            return;
        }
        if (!snapshot) {
            try {
                mediaSession.playbackState = "none";
                mediaSession.metadata = null;
            } catch {
                // Ignore synthetic or restricted MediaSession setter errors.
            }
            if (typeof mediaSession.setPositionState === "function") {
                try {
                    mediaSession.setPositionState(null);
                } catch {
                    // Older implementations throw on null; ignore cleanly.
                }
            }
            if (lastActionHandlerStateKey !== "none" || lastMediaSessionRef !== mediaSession) {
                lastActionHandlerStateKey = "none";
                lastMediaSessionRef = mediaSession;
                for (const action of [
                    "play",
                    "pause",
                    "stop",
                    "previoustrack",
                    "nexttrack",
                    "seekbackward",
                    "seekforward",
                    "seekto",
                ]) {
                    setMediaSessionActionHandler(mediaSession, action, null);
                }
            }
            lastBrowserMetaKey = "";
            return;
        }

        try {
            mediaSession.playbackState = snapshot.playing ? "playing" : "paused";
        } catch {
            // Ignore read-only playbackState mocks.
        }

        const metaKey = `${snapshot.sessionId}\0${snapshot.title}\0${snapshot.subtitle}`;
        const metaChanged = metaKey !== lastBrowserMetaKey;
        if (metaChanged) {
            lastBrowserMetaKey = metaKey;
            const MediaMetadataCtor = /** @type {any} */ (
                globalObject?.MediaMetadata ?? globalThis.MediaMetadata
            );
            const artist = snapshot.subtitle || "Stratomicon";
            try {
                mediaSession.metadata =
                    typeof MediaMetadataCtor === "function"
                        ? new MediaMetadataCtor({
                              album: "Stratomicon",
                              artist,
                              title: snapshot.title,
                          })
                        : {
                              album: "Stratomicon",
                              artist,
                              title: snapshot.title,
                          };
            } catch {
                // Ignore restricted MediaMetadata constructors.
            }
        }

        if (typeof mediaSession.setPositionState === "function") {
            if (Number.isFinite(snapshot.durationSeconds) && snapshot.durationSeconds > 0) {
                const position = Math.min(
                    snapshot.durationSeconds,
                    Math.max(
                        0,
                        Number.isFinite(snapshot.currentTimeSeconds)
                            ? snapshot.currentTimeSeconds
                            : 0
                    )
                );
                const playbackRate =
                    Number.isFinite(snapshot.playbackRate) && snapshot.playbackRate > 0
                        ? snapshot.playbackRate
                        : 1;
                try {
                    mediaSession.setPositionState({
                        duration: snapshot.durationSeconds,
                        playbackRate,
                        position,
                    });
                } catch {
                    // Ignore browser MediaSession position range errors.
                }
            } else if (metaChanged) {
                try {
                    mediaSession.setPositionState(null);
                } catch {
                    // Older implementations throw on null; ignore cleanly.
                }
            }
        }

        const nextActionHandlerKey = `active:${snapshot.canPrevious ? 1 : 0}:${snapshot.canNext ? 1 : 0}:${snapshot.canSeek ? 1 : 0}`;
        if (
            nextActionHandlerKey !== lastActionHandlerStateKey ||
            mediaSession !== lastMediaSessionRef
        ) {
            lastActionHandlerStateKey = nextActionHandlerKey;
            lastMediaSessionRef = mediaSession;
            setMediaSessionActionHandler(mediaSession, "play", handlePlayAction);
            setMediaSessionActionHandler(mediaSession, "pause", handlePauseAction);
            setMediaSessionActionHandler(mediaSession, "stop", handleStopAction);
            setMediaSessionActionHandler(
                mediaSession,
                "previoustrack",
                snapshot.canPrevious ? handlePreviousTrackAction : null
            );
            setMediaSessionActionHandler(
                mediaSession,
                "nexttrack",
                snapshot.canNext ? handleNextTrackAction : null
            );
            setMediaSessionActionHandler(
                mediaSession,
                "seekbackward",
                snapshot.canSeek ? handleSeekBackwardAction : null
            );
            setMediaSessionActionHandler(
                mediaSession,
                "seekforward",
                snapshot.canSeek ? handleSeekForwardAction : null
            );
            setMediaSessionActionHandler(
                mediaSession,
                "seekto",
                snapshot.canSeek ? handleSeekToAction : null
            );
        }
    };

    const syncNativeMediaSession = (snapshot) => {
        const transport = getTransport();
        if (!snapshot) {
            if (hasSentNativeActive) {
                hasSentNativeActive = false;
                lastNativeStructuralKey = "";
                lastNativeSentTimeSeconds = -1;
                lastNativeSentAtMs = 0;
                if (typeof transport?.clearOsMediaSession === "function") {
                    void Promise.resolve(transport.clearOsMediaSession()).catch((error) => {
                        onError?.("os-media-session:clear", error);
                    });
                }
            }
            return;
        }
        if (typeof transport?.updateOsMediaSession !== "function") {
            return;
        }

        const structuralKey = `${snapshot.sessionId}\0${snapshot.title}\0${snapshot.subtitle}\0${snapshot.kind}\0${snapshot.playing ? "1" : "0"}\0${snapshot.canNext ? "1" : "0"}\0${snapshot.canPrevious ? "1" : "0"}\0${snapshot.canSeek ? "1" : "0"}\0${snapshot.durationSeconds}\0${snapshot.playbackRate}`;
        const nowMs = Date.now();
        const elapsedMs = nowMs - lastNativeSentAtMs;
        const expectedTime =
            lastNativeSentTimeSeconds >= 0 && snapshot.playing
                ? lastNativeSentTimeSeconds + (elapsedMs / 1_000) * snapshot.playbackRate
                : lastNativeSentTimeSeconds;
        const jumpedPosition =
            lastNativeSentTimeSeconds < 0 ||
            Math.abs(snapshot.currentTimeSeconds - expectedTime) >=
                NATIVE_POSITION_JUMP_THRESHOLD_SECONDS;

        if (
            hasSentNativeActive &&
            structuralKey === lastNativeStructuralKey &&
            !jumpedPosition &&
            elapsedMs < NATIVE_POSITION_SYNC_INTERVAL_MS
        ) {
            return;
        }

        hasSentNativeActive = true;
        lastNativeStructuralKey = structuralKey;
        lastNativeSentTimeSeconds = snapshot.currentTimeSeconds;
        lastNativeSentAtMs = nowMs;

        void Promise.resolve(
            transport.updateOsMediaSession({
                canNext: snapshot.canNext,
                canPrevious: snapshot.canPrevious,
                canSeek: snapshot.canSeek,
                currentTimeSeconds: snapshot.currentTimeSeconds,
                durationSeconds: snapshot.durationSeconds,
                kind: snapshot.kind,
                playbackRate: snapshot.playbackRate,
                playing: snapshot.playing,
                subtitle: snapshot.subtitle,
                title: snapshot.title,
            })
        ).catch((error) => {
            onError?.("os-media-session:update", error);
        });
    };

    const syncSnapshot = (snapshot) => {
        if (disposed || isDisposed()) {
            return;
        }
        syncNavigatorMediaSession(snapshot);
        syncNativeMediaSession(snapshot);
    };

    const clear = () => {
        syncNavigatorMediaSession(null);
        syncNativeMediaSession(null);
    };

    const handleNativeCommand = (command) => {
        if (disposed || isDisposed() || !command || typeof command.action !== "string") {
            return;
        }
        switch (command.action) {
            case "play":
                mediaLinkController.play();
                break;
            case "pause":
                mediaLinkController.pause();
                break;
            case "play_pause":
                mediaLinkController.togglePlayback();
                break;
            case "stop":
                mediaLinkController.stop();
                break;
            case "next":
                mediaLinkController.next();
                break;
            case "previous":
                mediaLinkController.previous();
                break;
            case "seek_by":
                if (typeof command.seconds === "number" && Number.isFinite(command.seconds)) {
                    mediaLinkController.seekBy(command.seconds);
                }
                break;
            case "seek_to":
                if (typeof command.seconds === "number" && Number.isFinite(command.seconds)) {
                    mediaLinkController.seekTo(command.seconds);
                }
                break;
            case "raise":
                mediaLinkController.jumpToActiveSource();
                break;
            default:
                break;
        }
    };

    const unsubscribe = mediaLinkController.subscribe(syncSnapshot);

    return {
        clear,
        dispose() {
            if (disposed) {
                return;
            }
            unsubscribe();
            clear();
            disposed = true;
        },
        handleNativeCommand,
        syncSnapshot,
    };
}
