// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Shared timed-playback transport HUD DOM, pointer scrubbing, A-B loop state machine, volume,
 * speed, resume throttling, timestamp copy, `<video>`/`<audio>` media event bindings, and unified
 * playback keyboard shortcuts shared by `app-media`'s video and audio viewers.
 */

import { createMediaIcon } from "./media_icons.js";
import { MEDIA_PLAYBACK_RATES, formatTimecode, stepPlaybackRate } from "./media_model.js";
import {
    createMediaFallbackSelect,
    makeMediaIconButton,
} from "./media_viewport_shared.js";

export const LONG_SEEK_STEP_SECONDS = 10;
export const RESUME_REPORT_INTERVAL_MS = 2_000;
export const SEEK_STEP_SECONDS = 5;
export const VOLUME_STEP = 0.05;

/**
 * Binds pointer-captured dragging onto a shared media scrub bar.
 * @param {HTMLElement} scrubBar Scrub slider element.
 * @param {{
 *   disposers: Array<() => void>,
 *   getDurationSeconds: () => number,
 *   onSeekSeconds: (targetSeconds: number) => void,
 * }} config Scrub bindings.
 * @returns {() => void} Cancel active scrub capture callback.
 */
export function bindScrubBarPointerDrag(scrubBar, config) {
    /** @type {{ pointerId: number | undefined } | null} */
    let scrubDrag = null;

    const on = (type, handler) => {
        scrubBar.addEventListener(type, handler);
        config.disposers.push(() => scrubBar.removeEventListener(type, handler));
    };

    const seekFromPointer = (clientX) => {
        const duration = config.getDurationSeconds();
        if (duration <= 0) {
            return;
        }
        const rect =
            typeof scrubBar.getBoundingClientRect === "function"
                ? scrubBar.getBoundingClientRect()
                : { left: 0, width: 0 };
        if (rect.width <= 0) {
            return;
        }
        const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
        config.onSeekSeconds(ratio * duration);
    };

    const releaseScrub = () => {
        if (scrubDrag === null) {
            return;
        }
        const pid = scrubDrag.pointerId;
        scrubDrag = null;
        if (pid !== undefined && typeof scrubBar.releasePointerCapture === "function") {
            try {
                scrubBar.releasePointerCapture(pid);
            } catch {
                // Ignore already-released pointer capture.
            }
        }
    };

    on("pointerdown", (event) => {
        const pointerEvent = /** @type {PointerEvent} */ (event);
        if (pointerEvent.button !== 0) {
            return;
        }
        scrubDrag = { pointerId: pointerEvent.pointerId };
        if (
            pointerEvent.pointerId !== undefined &&
            typeof scrubBar.setPointerCapture === "function"
        ) {
            try {
                scrubBar.setPointerCapture(pointerEvent.pointerId);
            } catch {
                // Ignore synthetic test PointerEvents.
            }
        }
        seekFromPointer(pointerEvent.clientX ?? 0);
    });
    on("pointermove", (event) => {
        if (scrubDrag === null) {
            return;
        }
        seekFromPointer(/** @type {PointerEvent} */ (event).clientX ?? 0);
    });
    on("pointerup", releaseScrub);
    on("pointercancel", releaseScrub);
    on("lostpointercapture", releaseScrub);

    return releaseScrub;
}

/**
 * Binds standard `<video>` or `<audio>` playback events (`play`, `pause`, `ended`, `timeupdate`
 * with A-B loop wrap, `progress`, `volumechange`, `ratechange`) onto `mediaElement`.
 * @param {HTMLMediaElement} mediaElement Active `<video>` or `<audio>` element.
 * @param {{
 *   disposers: Array<() => void>,
 *   isApplyingProgrammaticVolume: () => boolean,
 *   isSourceLoadPending: () => boolean,
 *   onEnded: () => void,
 *   onPause?: (() => void) | null,
 *   onPlay?: (() => void) | null,
 *   onRateChange?: (() => void) | null,
 *   onSeekToSeconds: (seconds: number) => void,
 *   onSyncHud: () => void,
 *   onTimeUpdate?: (() => void) | null,
 *   onUserMutedOverride: () => void,
 *   reportPlaybackPosition: (force: boolean) => void,
 *   state: {
 *     currentTimeSeconds: number,
 *     loopA: number | null,
 *     loopB: number | null,
 *     muted: boolean,
 *     playbackRate: number,
 *     playing: boolean,
 *     volume: number,
 *   },
 * }} config Media event callbacks and shared playback state.
 */
export function bindSharedMediaElementEvents(mediaElement, config) {
    const { disposers, state } = config;
    const on = (type, handler) => {
        mediaElement.addEventListener(type, handler);
        disposers.push(() => mediaElement.removeEventListener(type, handler));
    };

    on("play", () => {
        state.playing = true;
        config.onPlay?.();
        config.onSyncHud();
    });
    on("pause", () => {
        state.playing = false;
        config.reportPlaybackPosition(true);
        config.onPause?.();
        config.onSyncHud();
    });
    on("ended", () => {
        config.onEnded();
    });
    on("timeupdate", () => {
        const current = Number(mediaElement.currentTime ?? 0);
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
            config.onSeekToSeconds(state.loopA);
            return;
        }
        config.reportPlaybackPosition(false);
        config.onSyncHud();
        config.onTimeUpdate?.();
    });
    on("progress", () => config.onSyncHud());
    on("volumechange", () => {
        if (!config.isApplyingProgrammaticVolume()) {
            config.onUserMutedOverride();
        }
        state.muted = Boolean(mediaElement.muted);
        const vol = Number(mediaElement.volume);
        if (Number.isFinite(vol)) {
            state.volume = Math.min(1, Math.max(0, vol));
        }
        config.onSyncHud();
    });
    on("ratechange", () => {
        if (config.isSourceLoadPending()) {
            return;
        }
        const rate = Number(mediaElement.playbackRate);
        if (MEDIA_PLAYBACK_RATES.includes(rate)) {
            state.playbackRate = rate;
            config.onSyncHud();
            config.onRateChange?.();
        }
    });
}

/**
 * Builds the shared scrub bar DOM (track, buffered fill, A-B range highlight, played fill, A/B
 * markers, and thumb) reused identically by Video and Audio HUDs.
 * @param {Document} documentObject DOM factory.
 * @param {{ ariaLabel: string, extraClass?: string }} options Scrub bar labels and styling.
 */
export function buildSharedScrubBar(documentObject, options) {
    const scrubBar = documentObject.createElement("div");
    scrubBar.className = options.extraClass
        ? `video-hud-scrub ${options.extraClass}`
        : "video-hud-scrub";
    scrubBar.tabIndex = 0;
    scrubBar.setAttribute("role", "slider");
    scrubBar.setAttribute("aria-label", options.ariaLabel);
    scrubBar.setAttribute("aria-valuemin", "0");
    scrubBar.setAttribute("aria-valuemax", "0");
    scrubBar.setAttribute("aria-valuenow", "0");
    scrubBar.setAttribute("data-action", "scrub");

    const scrubTrack = documentObject.createElement("div");
    scrubTrack.className = "video-hud-scrub-track";

    const bufferedBar = documentObject.createElement("div");
    bufferedBar.className = "video-hud-scrub-buffered";
    const abRangeBar = documentObject.createElement("div");
    abRangeBar.className = "video-hud-scrub-ab-range";
    abRangeBar.hidden = true;
    const playedBar = documentObject.createElement("div");
    playedBar.className = "video-hud-scrub-played";
    const abMarkerA = documentObject.createElement("div");
    abMarkerA.className = "video-hud-ab-marker";
    abMarkerA.setAttribute("data-marker", "a");
    abMarkerA.hidden = true;
    const abMarkerB = documentObject.createElement("div");
    abMarkerB.className = "video-hud-ab-marker";
    abMarkerB.setAttribute("data-marker", "b");
    abMarkerB.hidden = true;
    const scrubThumb = documentObject.createElement("div");
    scrubThumb.className = "video-hud-scrub-thumb";

    scrubTrack.append(bufferedBar, abRangeBar, playedBar, abMarkerA, abMarkerB, scrubThumb);
    scrubBar.appendChild(scrubTrack);

    return {
        abMarkerA,
        abMarkerB,
        abRangeBar,
        bufferedBar,
        playedBar,
        scrubBar,
        scrubThumb,
    };
}

/**
 * Builds the shared transport control primitives (Skip -10s, Play/Pause, Skip +10s, Mute, Volume
 * slider, Timecode, Speed select, Loop toggle, A-B loop button, Fullscreen) used identically by
 * both Video and Audio HUDs.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiApi> | null} ui Optional host UI kit.
 * @param {{ buttonClassName: string }} options Control styling.
 */
export function buildSharedTransportControls(documentObject, ui, options) {
    const skipBackButton = makeMediaIconButton(documentObject, ui, {
        action: "skip-back",
        ariaLabel: "Seek backward 10 seconds (J)",
        className: options.buttonClassName,
        icon: "skip-back",
    });

    const playPauseButton = makeMediaIconButton(documentObject, ui, {
        action: "play-pause",
        ariaLabel: "Play (Space / K)",
        className: options.buttonClassName,
        icon: "play",
        pressed: false,
    });
    playPauseButton.setAttribute("data-icon-name", "play");

    const skipForwardButton = makeMediaIconButton(documentObject, ui, {
        action: "skip-forward",
        ariaLabel: "Seek forward 10 seconds (L)",
        className: options.buttonClassName,
        icon: "skip-forward",
    });

    const volumeButton = makeMediaIconButton(documentObject, ui, {
        action: "mute",
        ariaLabel: "Mute (M)",
        className: options.buttonClassName,
        icon: "volume",
        pressed: false,
    });
    volumeButton.setAttribute("data-icon-name", "volume");

    const volumeSlider = documentObject.createElement("input");
    volumeSlider.type = "range";
    volumeSlider.className = "video-hud-volume";
    volumeSlider.min = "0";
    volumeSlider.max = "1";
    volumeSlider.step = "0.05";
    volumeSlider.value = "1";
    volumeSlider.setAttribute("data-action", "volume");
    volumeSlider.setAttribute("aria-label", "Volume");

    const timecode = documentObject.createElement("span");
    timecode.className = "video-hud-time skit-tabular";
    timecode.setAttribute("data-hud-time", "");
    timecode.textContent = "0:00 / 0:00";

    const speedOptions = MEDIA_PLAYBACK_RATES.map((rate) => ({
        label: `${rate}x`,
        value: String(rate),
    }));
    const speedSelect =
        typeof ui?.components?.createSelect === "function"
            ? ui.components.createSelect(documentObject, {
                  ariaLabel: "Playback speed",
                  attrs: { "data-action": "playback-rate" },
                  className: "video-viewer-speed-select",
                  options: speedOptions,
                  size: "sm",
                  value: "1",
              })
            : createMediaFallbackSelect(documentObject, {
                  action: "playback-rate",
                  ariaLabel: "Playback speed",
                  className: "select-input video-viewer-speed-select",
                  options: speedOptions,
                  value: "1",
              });

    const loopButton = makeMediaIconButton(documentObject, ui, {
        action: "loop",
        ariaLabel: "Loop playback (Shift+L)",
        className: options.buttonClassName,
        icon: "loop",
        pressed: false,
    });

    const abLoopButton = documentObject.createElement("button");
    abLoopButton.type = "button";
    abLoopButton.className = "skit-btn skit-btn-xs skit-btn-ghost video-hud-ab-btn skit-tabular";
    abLoopButton.setAttribute("data-action", "ab-loop");
    abLoopButton.setAttribute("aria-pressed", "false");
    abLoopButton.setAttribute("aria-label", "A-B loop (A start, B end, Shift+A clear)");
    abLoopButton.textContent = "A-B";

    const fullscreenButton = makeMediaIconButton(documentObject, ui, {
        action: "fullscreen",
        ariaLabel: "Fullscreen (F)",
        className: options.buttonClassName,
        icon: "fullscreen",
        pressed: false,
    });
    fullscreenButton.setAttribute("data-icon-name", "fullscreen");

    return {
        abLoopButton,
        fullscreenButton,
        loopButton,
        playPauseButton,
        skipBackButton,
        skipForwardButton,
        speedSelect,
        timecode,
        volumeButton,
        volumeSlider,
    };
}

/**
 * Copies the formatted current playback timestamp into the shell or browser clipboard safely.
 * @param {{
 *   currentTimeSeconds: number,
 *   getSourceKey: () => string,
 *   globalObject: StratomiconGlobalObject,
 *   isDisposed: () => boolean,
 *   shell?: Partial<ShellPluginApi> | null,
 * }} config Timestamp copy options.
 */
export async function copyMediaPlaybackTimestamp(config) {
    const formatted = formatTimecode(config.currentTimeSeconds);
    const capturedKey = config.getSourceKey();
    const capturedEpoch = config.shell?.getVaultEpoch?.() ?? null;
    let copied = false;
    if (typeof config.shell?.copyText === "function") {
        copied = Boolean(await config.shell.copyText(formatted));
    } else if (typeof config.globalObject?.navigator?.clipboard?.writeText === "function") {
        try {
            await config.globalObject.navigator.clipboard.writeText(formatted);
            copied = true;
        } catch {
            copied = false;
        }
    }
    if (
        copied &&
        !config.isDisposed() &&
        config.getSourceKey() === capturedKey &&
        (config.shell?.getVaultEpoch?.() ?? null) === capturedEpoch
    ) {
        config.shell?.notify?.(`Copied timestamp ${formatted}.`, "info");
    }
}

/**
 * Handles unified playback keyboard shortcuts shared by Video and Audio players.
 * Returns `true` when the shortcut was recognized and handled.
 * @param {KeyboardEvent} keyboardEvent Active keydown event.
 * @param {{
 *   copyCurrentTimestamp: () => Promise<void> | void,
 *   navigateSiblingByOffset: (offset: -1 | 1) => void,
 *   seekBySeconds: (delta: number) => void,
 *   seekToSeconds: (seconds: number) => void,
 *   setAbLoopPoint: (point: "a" | "b" | "clear") => void,
 *   setPlaybackRate: (rate: number) => void,
 *   setVolumeLevel: (volume: number) => void,
 *   state: { durationSeconds: number, muted: boolean, playbackRate: number, volume: number },
 *   toggleFullscreen?: (() => Promise<unknown> | void) | null,
 *   toggleInfo: () => void,
 *   toggleLoop: () => void,
 *   toggleMute: () => void,
 *   togglePlayback: () => void,
 * }} actions Bound player callbacks.
 * @returns {boolean}
 */
export function handleSharedPlaybackKeyDown(keyboardEvent, actions) {
    const key = keyboardEvent.key;
    const targetTag = String(
        /** @type {HTMLElement | null} */ (keyboardEvent.target)?.tagName ?? ""
    ).toUpperCase();

    if (key === " " && targetTag !== "BUTTON" && targetTag !== "SELECT") {
        keyboardEvent.preventDefault();
        actions.togglePlayback();
        return true;
    }
    if (key === "k" || key === "K") {
        keyboardEvent.preventDefault();
        actions.togglePlayback();
        return true;
    }
    if (key === "j" || key === "J") {
        keyboardEvent.preventDefault();
        actions.seekBySeconds(-LONG_SEEK_STEP_SECONDS);
        return true;
    }
    if (key === "l" || key === "L") {
        keyboardEvent.preventDefault();
        if (keyboardEvent.shiftKey) {
            actions.toggleLoop();
        } else {
            actions.seekBySeconds(LONG_SEEK_STEP_SECONDS);
        }
        return true;
    }
    if (key === "ArrowLeft") {
        keyboardEvent.preventDefault();
        if (keyboardEvent.shiftKey) {
            actions.navigateSiblingByOffset(-1);
        } else {
            actions.seekBySeconds(-SEEK_STEP_SECONDS);
        }
        return true;
    }
    if (key === "ArrowRight") {
        keyboardEvent.preventDefault();
        if (keyboardEvent.shiftKey) {
            actions.navigateSiblingByOffset(1);
        } else {
            actions.seekBySeconds(SEEK_STEP_SECONDS);
        }
        return true;
    }
    if (key === "ArrowUp") {
        keyboardEvent.preventDefault();
        actions.setVolumeLevel((actions.state.muted ? 0 : actions.state.volume) + VOLUME_STEP);
        return true;
    }
    if (key === "ArrowDown") {
        keyboardEvent.preventDefault();
        actions.setVolumeLevel((actions.state.muted ? 0 : actions.state.volume) - VOLUME_STEP);
        return true;
    }
    if (key >= "0" && key <= "9" && !keyboardEvent.shiftKey) {
        keyboardEvent.preventDefault();
        if (actions.state.durationSeconds > 0) {
            actions.seekToSeconds((Number(key) / 10) * actions.state.durationSeconds);
        }
        return true;
    }
    if (key === "Home") {
        keyboardEvent.preventDefault();
        actions.seekToSeconds(0);
        return true;
    }
    if (key === "End") {
        keyboardEvent.preventDefault();
        if (actions.state.durationSeconds > 0) {
            actions.seekToSeconds(actions.state.durationSeconds);
        }
        return true;
    }
    if (key === "[") {
        keyboardEvent.preventDefault();
        actions.setPlaybackRate(stepPlaybackRate(actions.state.playbackRate, -1));
        return true;
    }
    if (key === "]") {
        keyboardEvent.preventDefault();
        actions.setPlaybackRate(stepPlaybackRate(actions.state.playbackRate, 1));
        return true;
    }
    if (key === "m" || key === "M") {
        keyboardEvent.preventDefault();
        actions.toggleMute();
        return true;
    }
    if (key === "a" || key === "A") {
        keyboardEvent.preventDefault();
        actions.setAbLoopPoint(keyboardEvent.shiftKey ? "clear" : "a");
        return true;
    }
    if ((key === "b" || key === "B") && !keyboardEvent.shiftKey) {
        keyboardEvent.preventDefault();
        actions.setAbLoopPoint("b");
        return true;
    }
    if (key === "t" || key === "T") {
        keyboardEvent.preventDefault();
        void actions.copyCurrentTimestamp();
        return true;
    }
    if (key === "i" || key === "I") {
        keyboardEvent.preventDefault();
        actions.toggleInfo();
        return true;
    }
    if ((key === "f" || key === "F") && typeof actions.toggleFullscreen === "function") {
        keyboardEvent.preventDefault();
        void actions.toggleFullscreen();
        return true;
    }
    return false;
}

/**
 * Returns `true` strictly for text-entry controls so buttons and sliders keep shortcuts responsive.
 * @param {EventTarget | null} target Event target node.
 * @returns {boolean}
 */
export function isTextInputEventTarget(target) {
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
 * Reads the trailing buffered media timestamp in seconds, returning `0` when unavailable.
 * @param {HTMLMediaElement} mediaElement Active `<video>` or `<audio>` element.
 * @returns {number}
 */
export function readMediaBufferedEndSeconds(mediaElement) {
    const buffered = mediaElement?.buffered;
    if (!buffered || typeof buffered.length !== "number" || buffered.length === 0) {
        return 0;
    }
    try {
        return Number(buffered.end(buffered.length - 1)) || 0;
    } catch {
        return 0;
    }
}

/**
 * Updates A-B loop start/end markers in place on `state` and returns whether anything changed.
 * @param {{ currentTimeSeconds: number, loopA: number | null, loopB: number | null }} state Mutable playback state.
 * @param {number} currentSeconds Live playback position in seconds.
 * @param {"a" | "b" | "clear"} point Marker operation.
 */
export function updateAbLoopPoints(state, currentSeconds, point) {
    const current = Number.isFinite(currentSeconds) ? Math.max(0, currentSeconds) : 0;
    if (point === "clear") {
        state.loopA = null;
        state.loopB = null;
        return;
    }
    if (point === "a") {
        state.loopA = current;
        if (state.loopB !== null && state.loopB <= state.loopA) {
            state.loopB = null;
        }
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
    }
}

/**
 * Synchronizes shared scrub bar fills, A-B markers, timecode, Play/Pause, Mute/Volume, Loop,
 * A-B loop label, Speed select, and Info toggle across Video and Audio HUDs.
 * @param {Record<string, any>} dom Mounted HUD DOM handles.
 * @param {Document} documentObject DOM factory.
 * @param {{
 *   bufferedEndSeconds: number,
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
 * }} snapshot Current playback snapshot.
 * @param {Readonly<StratomiconUiApi> | null} ui Optional host UI kit.
 * @returns {{ abActive: boolean, abPending: boolean, effectiveMuted: boolean }}
 */
export function syncSharedTransportHudDom(dom, documentObject, snapshot, ui) {
    const duration = snapshot.durationSeconds > 0 ? snapshot.durationSeconds : 0;
    const current = Math.max(
        0,
        Math.min(duration > 0 ? duration : snapshot.currentTimeSeconds, snapshot.currentTimeSeconds)
    );
    const playedPct = duration > 0 ? Math.min(100, Math.max(0, (current / duration) * 100)) : 0;
    const bufferedPct =
        duration > 0
            ? Math.min(100, Math.max(0, (snapshot.bufferedEndSeconds / duration) * 100))
            : 0;

    dom.playedBar.style.width = `${playedPct.toFixed(2)}%`;
    dom.scrubThumb.style.left = `${playedPct.toFixed(2)}%`;
    dom.bufferedBar.style.width = `${bufferedPct.toFixed(2)}%`;
    dom.scrubBar.setAttribute("aria-valuemin", "0");
    dom.scrubBar.setAttribute("aria-valuemax", String(Math.round(duration)));
    dom.scrubBar.setAttribute("aria-valuenow", String(Math.round(current)));
    dom.scrubBar.setAttribute(
        "aria-valuetext",
        `${formatTimecode(current)} of ${formatTimecode(duration)}`
    );
    dom.timecode.textContent = `${formatTimecode(current)} / ${formatTimecode(duration)}`;

    const hasA = snapshot.loopA !== null && duration > 0;
    const hasB = snapshot.loopB !== null && duration > 0;
    dom.abMarkerA.hidden = !hasA;
    if (hasA) {
        const aPct = Math.min(100, Math.max(0, (snapshot.loopA / duration) * 100));
        dom.abMarkerA.style.left = `${aPct.toFixed(2)}%`;
    }
    dom.abMarkerB.hidden = !hasB;
    if (hasB) {
        const bPct = Math.min(100, Math.max(0, (snapshot.loopB / duration) * 100));
        dom.abMarkerB.style.left = `${bPct.toFixed(2)}%`;
    }
    if (hasA && hasB && snapshot.loopB > snapshot.loopA) {
        const leftPct = Math.min(100, Math.max(0, (snapshot.loopA / duration) * 100));
        const widthPct = Math.min(
            100 - leftPct,
            Math.max(0, ((snapshot.loopB - snapshot.loopA) / duration) * 100)
        );
        dom.abRangeBar.hidden = false;
        dom.abRangeBar.style.left = `${leftPct.toFixed(2)}%`;
        dom.abRangeBar.style.width = `${widthPct.toFixed(2)}%`;
    } else {
        dom.abRangeBar.hidden = true;
    }

    const desiredPlayIcon = snapshot.playing ? "pause" : "play";
    if (dom.playPauseButton.getAttribute("data-icon-name") !== desiredPlayIcon) {
        dom.playPauseButton.setAttribute("data-icon-name", desiredPlayIcon);
        dom.playPauseButton.replaceChildren(
            createMediaIcon(documentObject, desiredPlayIcon, { size: "sm", ui })
        );
    }
    dom.playPauseButton.setAttribute(
        "aria-label",
        snapshot.playing ? "Pause (Space / K)" : "Play (Space / K)"
    );
    dom.playPauseButton.title = snapshot.playing ? "Pause (Space / K)" : "Play (Space / K)";
    dom.playPauseButton.setAttribute("aria-pressed", snapshot.playing ? "true" : "false");

    const effectiveMuted = snapshot.muted || snapshot.volume <= 0;
    const desiredVolIcon = effectiveMuted ? "volume-mute" : "volume";
    if (dom.volumeButton.getAttribute("data-icon-name") !== desiredVolIcon) {
        dom.volumeButton.setAttribute("data-icon-name", desiredVolIcon);
        dom.volumeButton.replaceChildren(
            createMediaIcon(documentObject, desiredVolIcon, { size: "sm", ui })
        );
    }
    dom.volumeButton.setAttribute("aria-label", effectiveMuted ? "Unmute (M)" : "Mute (M)");
    dom.volumeButton.title = effectiveMuted ? "Unmute (M)" : "Mute (M)";
    dom.volumeButton.setAttribute("aria-pressed", effectiveMuted ? "true" : "false");
    dom.volumeSlider.value = String(effectiveMuted ? 0 : Math.round(snapshot.volume * 100) / 100);

    dom.loopButton.setAttribute("aria-pressed", snapshot.loop ? "true" : "false");
    dom.loopButton.classList?.toggle("is-active", snapshot.loop);

    const abActive = snapshot.loopA !== null && snapshot.loopB !== null;
    const abPending = snapshot.loopA !== null && snapshot.loopB === null;
    dom.abLoopButton.setAttribute("aria-pressed", abActive || abPending ? "true" : "false");
    dom.abLoopButton.classList?.toggle("is-active", abActive || abPending);
    dom.abLoopButton.textContent = abActive
        ? "A-B"
        : abPending
          ? `A ${formatTimecode(snapshot.loopA)}`
          : "A-B";
    dom.abLoopButton.title = abActive
        ? `A-B loop (${formatTimecode(snapshot.loopA)}-${formatTimecode(snapshot.loopB)}), click or Shift+A to clear`
        : abPending
          ? `Loop start A at ${formatTimecode(snapshot.loopA)}, click or press B to set end`
          : "Set A-B loop (A start, B end, Shift+A clear)";

    dom.speedSelect.value = String(snapshot.playbackRate);

    dom.infoButton.setAttribute("aria-pressed", snapshot.showMeta ? "true" : "false");
    dom.infoButton.classList?.toggle("is-active", snapshot.showMeta);

    return { abActive, abPending, effectiveMuted };
}
