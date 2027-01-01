// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Entity-blind Shell Media Link coordinator enforcing strict single-active media playback across
 * all workspaces, `WindowShell` tiles, embedded `.nom` blocks, and external plugins.
 *
 * Exposes live active playback state to Region B (Top Bar Media Link pill) and OS media session
 * bridges while routing play/pause/stop/previous/next/seek and jump-to-source commands back to
 * the owning window and playback controller.
 */

const CONTROL_CHARS_PATTERN = /[\u0000-\u001f\u007f]+/g;
const MAX_MEDIA_RATE = 4;
const MAX_MEDIA_SESSIONS_PER_EXTERNAL_PLUGIN = 8;
const MAX_MEDIA_SUBTITLE_CHARS = 160;
const MAX_MEDIA_TIME_SECONDS = 86_400 * 7;
const MAX_MEDIA_TITLE_CHARS = 160;
const MIN_MEDIA_RATE = 0.1;

/**
 * Creates the Shell-owned global Media Link coordinator.
 * @param {{
 *   emit?: ((eventName: string, payload?: unknown) => void) | null,
 *   focusWindowById?: ((windowId: string) => boolean) | null,
 *   getPresentationController?: (() => { exitPresentationMode?: (windowId?: string | null) => Promise<string> | string, getActiveFullscreenSession?: () => { mode: string, windowId: string } | null, setMode?: (windowId: string, mode: string) => Promise<string> | string } | null) | null,
 *   onError?: ((topic: string, error: unknown) => void) | null,
 *   workspaceStore: TileWorkspaceStore,
 * }} options Coordinator dependencies.
 * @returns {ShellMediaLinkController}
 */
export function createShellMediaLinkController(options) {
    const {
        emit = null,
        focusWindowById = null,
        getPresentationController = null,
        onError = null,
        workspaceStore,
    } = options;

    /** @type {Map<string, InternalMediaSessionRecord>} */
    const sessions = new Map();
    /** @type {Set<(snapshot: Readonly<MediaLinkSnapshot> | null) => void>} */
    const listeners = new Set();
    let activeSessionId = /** @type {string | null} */ (null);
    let disposed = false;
    let nextSessionSeq = 1;

    const invokeCallback = (topic, callback, arg) => {
        if (typeof callback !== "function") {
            return;
        }
        try {
            const result = arg === undefined ? callback() : callback(arg);
            if (result && typeof result.catch === "function") {
                void result.catch((error) => {
                    onError?.(topic, error);
                });
            }
        } catch (error) {
            onError?.(topic, error);
        }
    };

    const resolveSessionWorkspaceId = (record) => {
        if (typeof record.windowId === "string" && record.windowId.length > 0) {
            const liveWindow = workspaceStore?.getWindow?.(record.windowId) ?? null;
            if (liveWindow && Number.isSafeInteger(liveWindow.workspaceId)) {
                return liveWindow.workspaceId;
            }
        }
        return Number.isSafeInteger(record.workspaceId) ? record.workspaceId : null;
    };

    const buildSnapshot = (record) => {
        if (!record) {
            return null;
        }
        return Object.freeze({
            canNext: Boolean(record.canNext),
            canPrevious: Boolean(record.canPrevious),
            canSeek: Boolean(record.canSeek),
            currentTimeSeconds: record.currentTimeSeconds,
            durationSeconds: record.durationSeconds,
            kind: record.kind,
            playbackRate: record.playbackRate,
            playing: Boolean(record.playing),
            pluginId: record.pluginId,
            sessionId: record.sessionId,
            subtitle: record.subtitle,
            title: record.title,
            windowId: record.windowId,
            workspaceId: resolveSessionWorkspaceId(record),
        });
    };

    const getActiveSnapshot = () => {
        if (disposed || activeSessionId === null) {
            return null;
        }
        return buildSnapshot(sessions.get(activeSessionId) ?? null);
    };

    const notifyChange = () => {
        if (disposed) {
            return;
        }
        const snapshot = getActiveSnapshot();
        for (const listener of [...listeners]) {
            invokeCallback("media-link:subscriber", listener, snapshot);
        }
        emit?.("shell:media-link-changed", snapshot);
    };

    const pauseCompetingSessions = (winnerSessionId) => {
        for (const [candidateId, candidate] of [...sessions.entries()]) {
            if (candidateId === winnerSessionId) {
                continue;
            }
            if (candidate.playing) {
                candidate.playing = false;
                invokeCallback("media-link:pause-competing", candidate.onPause, undefined);
            }
        }
    };

    const countPluginSessions = (pluginId) => {
        let count = 0;
        for (const record of sessions.values()) {
            if (record.pluginId === pluginId) {
                count += 1;
            }
        }
        return count;
    };

    const unregisterSessionById = (sessionId) => {
        if (typeof sessionId !== "string" || !sessions.has(sessionId)) {
            return false;
        }
        sessions.delete(sessionId);
        if (activeSessionId === sessionId) {
            activeSessionId = null;
            notifyChange();
        }
        return true;
    };

    /**
     * Registers a playback session owned by `owner.pluginId`.
     * @param {{ isCore: boolean, pluginId: string }} owner Caller provenance.
     * @param {MediaLinkSessionSpec} spec Initial session metadata and command callbacks.
     * @returns {MediaLinkSessionHandle | null}
     */
    const registerSession = (owner, spec) => {
        if (disposed || !spec || typeof spec !== "object") {
            return null;
        }
        const pluginId = typeof owner?.pluginId === "string" ? owner.pluginId.trim() : "";
        if (pluginId.length === 0) {
            return null;
        }
        const isCore = Boolean(owner?.isCore);
        if (!isCore && countPluginSessions(pluginId) >= MAX_MEDIA_SESSIONS_PER_EXTERNAL_PLUGIN) {
            return null;
        }

        const rawWindowId =
            typeof spec.windowId === "string" && spec.windowId.trim().length > 0
                ? spec.windowId.trim()
                : null;
        let boundWindowId = rawWindowId;
        if (!isCore && boundWindowId !== null) {
            const winRecord = workspaceStore?.getWindow?.(boundWindowId) ?? null;
            if (!winRecord || winRecord.pluginId !== pluginId) {
                return null;
            }
        }

        const sessionId = `media-${nextSessionSeq++}`;
        const liveWindow =
            boundWindowId !== null ? (workspaceStore?.getWindow?.(boundWindowId) ?? null) : null;
        const resolvedWorkspaceId =
            liveWindow && Number.isSafeInteger(liveWindow.workspaceId)
                ? liveWindow.workspaceId
                : Number.isSafeInteger(spec.workspaceId)
                  ? /** @type {number} */ (spec.workspaceId)
                  : (workspaceStore?.getActiveWorkspaceId?.() ?? 1);

        /** @type {InternalMediaSessionRecord} */
        const record = {
            canNext: Boolean(spec.canNext),
            canPrevious: Boolean(spec.canPrevious),
            canSeek: spec.canSeek !== false,
            currentTimeSeconds: sanitizeMediaTime(spec.currentTimeSeconds, 0),
            durationSeconds: sanitizeMediaTime(spec.durationSeconds, 0),
            kind: spec.kind === "video" ? "video" : "audio",
            onFocusSource: typeof spec.onFocusSource === "function" ? spec.onFocusSource : null,
            onNext: typeof spec.onNext === "function" ? spec.onNext : null,
            onPause: typeof spec.onPause === "function" ? spec.onPause : null,
            onPlay: typeof spec.onPlay === "function" ? spec.onPlay : null,
            onPrevious: typeof spec.onPrevious === "function" ? spec.onPrevious : null,
            onSeekTo: typeof spec.onSeekTo === "function" ? spec.onSeekTo : null,
            onStop: typeof spec.onStop === "function" ? spec.onStop : null,
            playbackRate: sanitizeMediaRate(spec.playbackRate),
            playing: Boolean(spec.playing),
            pluginId,
            sessionId,
            subtitle: sanitizeMediaText(spec.subtitle, MAX_MEDIA_SUBTITLE_CHARS),
            title: sanitizeMediaText(spec.title, MAX_MEDIA_TITLE_CHARS) || "Untitled media",
            windowId: boundWindowId,
            workspaceId: resolvedWorkspaceId,
        };
        sessions.set(sessionId, record);

        if (record.playing) {
            pauseCompetingSessions(sessionId);
            activeSessionId = sessionId;
            notifyChange();
        }

        let unregistered = false;
        return Object.freeze({
            isActive: () => !unregistered && activeSessionId === sessionId,
            sessionId,
            unregister: () => {
                if (unregistered) {
                    return;
                }
                unregistered = true;
                unregisterSessionById(sessionId);
            },
            update: (patch) => {
                if (unregistered || disposed || !patch || typeof patch !== "object") {
                    return;
                }
                const live = sessions.get(sessionId);
                if (!live) {
                    return;
                }
                let changed = false;
                let becamePlaying = false;
                if (typeof patch.title === "string") {
                    const nextTitle =
                        sanitizeMediaText(patch.title, MAX_MEDIA_TITLE_CHARS) || "Untitled media";
                    if (nextTitle !== live.title) {
                        live.title = nextTitle;
                        changed = true;
                    }
                }
                if (typeof patch.subtitle === "string") {
                    const nextSubtitle = sanitizeMediaText(
                        patch.subtitle,
                        MAX_MEDIA_SUBTITLE_CHARS
                    );
                    if (nextSubtitle !== live.subtitle) {
                        live.subtitle = nextSubtitle;
                        changed = true;
                    }
                }
                if (patch.kind === "audio" || patch.kind === "video") {
                    if (patch.kind !== live.kind) {
                        live.kind = patch.kind;
                        changed = true;
                    }
                }
                if (typeof patch.canNext === "boolean" && patch.canNext !== live.canNext) {
                    live.canNext = patch.canNext;
                    changed = true;
                }
                if (
                    typeof patch.canPrevious === "boolean" &&
                    patch.canPrevious !== live.canPrevious
                ) {
                    live.canPrevious = patch.canPrevious;
                    changed = true;
                }
                if (typeof patch.canSeek === "boolean" && patch.canSeek !== live.canSeek) {
                    live.canSeek = patch.canSeek;
                    changed = true;
                }
                if (typeof patch.currentTimeSeconds === "number") {
                    const nextTime = sanitizeMediaTime(
                        patch.currentTimeSeconds,
                        live.currentTimeSeconds
                    );
                    if (Math.abs(nextTime - live.currentTimeSeconds) >= 0.25 || nextTime === 0) {
                        live.currentTimeSeconds = nextTime;
                        changed = true;
                    }
                }
                if (typeof patch.durationSeconds === "number") {
                    const nextDuration = sanitizeMediaTime(
                        patch.durationSeconds,
                        live.durationSeconds
                    );
                    if (nextDuration !== live.durationSeconds) {
                        live.durationSeconds = nextDuration;
                        changed = true;
                    }
                }
                if (typeof patch.playbackRate === "number") {
                    const nextRate = sanitizeMediaRate(patch.playbackRate);
                    if (nextRate !== live.playbackRate) {
                        live.playbackRate = nextRate;
                        changed = true;
                    }
                }
                if (typeof patch.playing === "boolean") {
                    if (patch.playing !== live.playing) {
                        live.playing = patch.playing;
                        changed = true;
                    }
                    if (patch.playing) {
                        becamePlaying = true;
                    }
                }
                if (becamePlaying) {
                    const wasActive = activeSessionId === sessionId;
                    pauseCompetingSessions(sessionId);
                    activeSessionId = sessionId;
                    if (!wasActive || changed) {
                        notifyChange();
                    }
                    return;
                }
                if (changed && activeSessionId === sessionId) {
                    notifyChange();
                }
            },
        });
    };

    const play = () => {
        if (disposed || activeSessionId === null) {
            return false;
        }
        const record = sessions.get(activeSessionId);
        if (!record) {
            return false;
        }
        pauseCompetingSessions(activeSessionId);
        invokeCallback("media-link:play", record.onPlay, undefined);
        return true;
    };

    const pause = () => {
        if (disposed || activeSessionId === null) {
            return false;
        }
        const record = sessions.get(activeSessionId);
        if (!record) {
            return false;
        }
        invokeCallback("media-link:pause", record.onPause, undefined);
        return true;
    };

    const togglePlayback = () => {
        if (disposed || activeSessionId === null) {
            return false;
        }
        const record = sessions.get(activeSessionId);
        if (!record) {
            return false;
        }
        return record.playing ? pause() : play();
    };

    const stop = () => {
        if (disposed || activeSessionId === null) {
            return false;
        }
        const record = sessions.get(activeSessionId);
        activeSessionId = null;
        if (record) {
            record.playing = false;
            invokeCallback("media-link:stop", record.onStop ?? record.onPause, undefined);
        }
        notifyChange();
        return true;
    };

    const next = () => {
        if (disposed || activeSessionId === null) {
            return false;
        }
        const record = sessions.get(activeSessionId);
        if (!record || !record.canNext) {
            return false;
        }
        invokeCallback("media-link:next", record.onNext, undefined);
        return true;
    };

    const previous = () => {
        if (disposed || activeSessionId === null) {
            return false;
        }
        const record = sessions.get(activeSessionId);
        if (!record || !record.canPrevious) {
            return false;
        }
        invokeCallback("media-link:previous", record.onPrevious, undefined);
        return true;
    };

    const seekTo = (targetSeconds) => {
        if (
            disposed ||
            activeSessionId === null ||
            typeof targetSeconds !== "number" ||
            !Number.isFinite(targetSeconds)
        ) {
            return false;
        }
        const record = sessions.get(activeSessionId);
        if (!record || !record.canSeek) {
            return false;
        }
        const upper = record.durationSeconds > 0 ? record.durationSeconds : MAX_MEDIA_TIME_SECONDS;
        const clamped = Math.min(upper, Math.max(0, targetSeconds));
        invokeCallback("media-link:seek-to", record.onSeekTo, clamped);
        return true;
    };

    const seekBy = (deltaSeconds) => {
        if (
            disposed ||
            activeSessionId === null ||
            typeof deltaSeconds !== "number" ||
            !Number.isFinite(deltaSeconds)
        ) {
            return false;
        }
        const record = sessions.get(activeSessionId);
        if (!record) {
            return false;
        }
        return seekTo(record.currentTimeSeconds + deltaSeconds);
    };

    const jumpToActiveSource = () => {
        if (disposed || activeSessionId === null) {
            return false;
        }
        const record = sessions.get(activeSessionId);
        if (!record) {
            return false;
        }
        const presentationController = getPresentationController?.() ?? null;
        const activeFullscreen = presentationController?.getActiveFullscreenSession?.() ?? null;
        if (
            activeFullscreen !== null &&
            activeFullscreen.windowId !== record.windowId &&
            typeof presentationController?.setMode === "function"
        ) {
            void Promise.resolve(
                presentationController.setMode(activeFullscreen.windowId, "normal")
            ).catch((error) => {
                onError?.("media-link:exit-competing-fullscreen", error);
            });
        }

        const liveWindow =
            typeof record.windowId === "string" && record.windowId.length > 0
                ? (workspaceStore?.getWindow?.(record.windowId) ?? null)
                : null;
        if (liveWindow !== null) {
            if (typeof focusWindowById === "function") {
                focusWindowById(liveWindow.windowId);
            } else {
                workspaceStore?.focusWindow?.(liveWindow.windowId, { switchWorkspace: true });
            }
        } else {
            const targetWorkspaceId = resolveSessionWorkspaceId(record);
            if (Number.isSafeInteger(targetWorkspaceId)) {
                workspaceStore?.switchWorkspace?.(/** @type {number} */ (targetWorkspaceId));
            }
        }
        invokeCallback("media-link:focus-source", record.onFocusSource, undefined);
        return true;
    };

    const unregisterWindow = (windowId) => {
        if (typeof windowId !== "string" || windowId.length === 0) {
            return;
        }
        let activeCleared = false;
        for (const [sessionId, record] of [...sessions.entries()]) {
            if (record.windowId === windowId) {
                sessions.delete(sessionId);
                if (activeSessionId === sessionId) {
                    activeSessionId = null;
                    activeCleared = true;
                }
            }
        }
        if (activeCleared) {
            notifyChange();
        }
    };

    const unregisterPlugin = (pluginId) => {
        if (typeof pluginId !== "string" || pluginId.length === 0) {
            return;
        }
        let activeCleared = false;
        for (const [sessionId, record] of [...sessions.entries()]) {
            if (record.pluginId === pluginId) {
                sessions.delete(sessionId);
                if (activeSessionId === sessionId) {
                    activeSessionId = null;
                    activeCleared = true;
                }
            }
        }
        if (activeCleared) {
            notifyChange();
        }
    };

    const syncWithWorkspaceStore = () => {
        if (disposed || sessions.size === 0 || typeof workspaceStore?.getWindow !== "function") {
            return;
        }
        let shouldNotify = false;
        for (const [sessionId, record] of [...sessions.entries()]) {
            if (typeof record.windowId !== "string" || record.windowId.length === 0) {
                continue;
            }
            const liveWindow = workspaceStore.getWindow(record.windowId);
            if (!liveWindow) {
                sessions.delete(sessionId);
                if (activeSessionId === sessionId) {
                    activeSessionId = null;
                    shouldNotify = true;
                }
                continue;
            }
            if (
                Number.isSafeInteger(liveWindow.workspaceId) &&
                record.workspaceId !== liveWindow.workspaceId
            ) {
                record.workspaceId = liveWindow.workspaceId;
                if (activeSessionId === sessionId) {
                    shouldNotify = true;
                }
            }
        }
        if (shouldNotify) {
            notifyChange();
        }
    };

    const clearAll = () => {
        const hadActive = activeSessionId !== null;
        for (const record of [...sessions.values()]) {
            if (record.playing) {
                record.playing = false;
                invokeCallback("media-link:clear-pause", record.onPause, undefined);
            }
        }
        sessions.clear();
        activeSessionId = null;
        if (hadActive && !disposed) {
            notifyChange();
        }
    };

    const getPublicActiveSessionForPlugin = (pluginId) => {
        const snapshot = getActiveSnapshot();
        if (snapshot === null) {
            return null;
        }
        const isOwn = snapshot.pluginId === pluginId;
        return Object.freeze({
            canNext: snapshot.canNext,
            canPrevious: snapshot.canPrevious,
            isOwn,
            kind: snapshot.kind,
            playing: snapshot.playing,
            sessionId: isOwn ? snapshot.sessionId : null,
            title: snapshot.title,
        });
    };

    return {
        clearAll,
        dispose() {
            if (disposed) {
                return;
            }
            clearAll();
            disposed = true;
            listeners.clear();
        },
        getActiveSnapshot,
        getPublicActiveSessionForPlugin,
        jumpToActiveSource,
        next,
        pause,
        play,
        previous,
        registerSession,
        seekBy,
        seekTo,
        stop,
        subscribe(listener) {
            if (typeof listener !== "function") {
                return () => {};
            }
            listeners.add(listener);
            return () => {
                listeners.delete(listener);
            };
        },
        syncWithWorkspaceStore,
        togglePlayback,
        unregisterPlugin,
        unregisterWindow,
    };
}

/**
 * @param {unknown} rawRate
 * @returns {number}
 */
function sanitizeMediaRate(rawRate) {
    if (typeof rawRate !== "number" || !Number.isFinite(rawRate) || rawRate <= 0) {
        return 1;
    }
    return Math.min(MAX_MEDIA_RATE, Math.max(MIN_MEDIA_RATE, rawRate));
}

/**
 * @param {unknown} rawValue
 * @param {number} maxLength
 * @returns {string}
 */
function sanitizeMediaText(rawValue, maxLength) {
    if (typeof rawValue !== "string") {
        return "";
    }
    const cleaned = rawValue.replace(CONTROL_CHARS_PATTERN, " ").replace(/\s+/g, " ").trim();
    return cleaned.length > maxLength ? cleaned.slice(0, maxLength) : cleaned;
}

/**
 * @param {unknown} rawSeconds
 * @param {number} fallback
 * @returns {number}
 */
function sanitizeMediaTime(rawSeconds, fallback) {
    if (typeof rawSeconds !== "number" || !Number.isFinite(rawSeconds) || rawSeconds < 0) {
        return fallback;
    }
    return Math.min(MAX_MEDIA_TIME_SECONDS, rawSeconds);
}
