// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Compact top utility bar, `More` overflow popover, track presentation card, and persistent
 * custom bottom transport HUD DOM builder for `app-media`'s interactive audio player viewport.
 */

import { createMediaIcon } from "./media_icons.js";
import { MEDIA_PLAYBACK_RATES, formatTimecode } from "./media_model.js";

/**
 * @typedef {{
 *   abLoopButton: HTMLButtonElement,
 *   abMarkerA: HTMLDivElement,
 *   abMarkerB: HTMLDivElement,
 *   abRangeBar: HTMLDivElement,
 *   audio: HTMLAudioElement,
 *   bufferedBar: HTMLDivElement,
 *   emblem: HTMLDivElement,
 *   formatPill: HTMLSpanElement,
 *   hud: HTMLDivElement,
 *   infoButton: HTMLButtonElement,
 *   loopButton: HTMLButtonElement,
 *   metaBar: HTMLDivElement,
 *   moreButton: HTMLButtonElement,
 *   navGroup: HTMLDivElement,
 *   nextButton: HTMLButtonElement,
 *   openInWindowButton: HTMLButtonElement | null,
 *   playPauseButton: HTMLButtonElement,
 *   playedBar: HTMLDivElement,
 *   prevButton: HTMLButtonElement,
 *   scrubBar: HTMLDivElement,
 *   scrubThumb: HTMLDivElement,
 *   shell: HTMLDivElement,
 *   siblingReadout: HTMLSpanElement,
 *   skipBackButton: HTMLButtonElement,
 *   skipForwardButton: HTMLButtonElement,
 *   speedSelect: HTMLSelectElement,
 *   stage: HTMLDivElement,
 *   statusBadge: HTMLElement,
 *   statusBanner: HTMLDivElement,
 *   subtitleLine: HTMLDivElement,
 *   timecode: HTMLSpanElement,
 *   titleNode: HTMLDivElement,
 *   toolbar: HTMLElement,
 *   volumeButton: HTMLButtonElement,
 *   volumeSlider: HTMLInputElement,
 * }} AudioViewportDom
 */

/**
 * Builds the safe-DOM structure for the compact audio toolbar, centered track card, hidden
 * `<audio>` element (without native `controls`), persistent custom transport HUD, and metadata bar.
 * @param {Document} documentObject DOM factory.
 * @param {{
 *   hasOpenInWindow: boolean,
 *   ui?: Readonly<StratomiconUiApi> | null,
 * }} options Builder configuration.
 * @returns {AudioViewportDom}
 */
export function buildAudioViewportDom(documentObject, options) {
    const ui = options.ui ?? null;
    const shell = documentObject.createElement("div");
    shell.className = "media-viewer-shell audio-viewer-shell";
    shell.tabIndex = 0;

    const navGroup = documentObject.createElement("div");
    navGroup.className = "media-viewer-toolbar-group";
    navGroup.hidden = true;
    const prevButton = makeIconButton(documentObject, ui, {
        action: "prev",
        ariaLabel: "Previous media file (Shift+Left arrow)",
        icon: "prev",
    });
    const siblingReadout = documentObject.createElement("span");
    siblingReadout.className = "media-viewer-meta skit-tabular";
    const nextButton = makeIconButton(documentObject, ui, {
        action: "next",
        ariaLabel: "Next media file (Shift+Right arrow)",
        icon: "next",
    });
    navGroup.append(prevButton, siblingReadout, nextButton);

    const statusBadge =
        typeof ui?.components?.createBadge === "function"
            ? ui.components.createBadge(documentObject, {
                  className: "audio-viewer-status-badge",
                  label: "",
                  mono: true,
                  tabular: true,
                  tone: "accent",
              })
            : createFallbackBadge(documentObject, "audio-viewer-status-badge");
    statusBadge.hidden = true;

    const rightControls = [];
    const infoButton = makeIconButton(documentObject, ui, {
        action: "info",
        ariaLabel: "Toggle metadata bar (I)",
        icon: "info",
        pressed: true,
    });
    rightControls.push(infoButton);

    let openInWindowButton = null;
    if (options.hasOpenInWindow) {
        openInWindowButton = makeIconButton(documentObject, ui, {
            action: "open-in-window",
            ariaLabel: "Open in Media viewer window",
            icon: "external",
        });
        rightControls.push(openInWindowButton);
    }

    const moreButton = makeIconButton(documentObject, ui, {
        action: "more",
        ariaLabel: "More audio controls",
        icon: "more",
    });
    moreButton.setAttribute("aria-haspopup", "menu");
    moreButton.setAttribute("aria-expanded", "false");
    rightControls.push(moreButton);

    const toolbar =
        typeof ui?.components?.createToolbar === "function"
            ? ui.components.createToolbar(documentObject, {
                  attrs: { "aria-label": "Audio player controls" },
                  center: statusBadge,
                  className: "media-viewer-toolbar audio-viewer-toolbar",
                  compact: true,
                  left: navGroup,
                  right: rightControls,
              })
            : createFallbackToolbar(documentObject, {
                  ariaLabel: "Audio player controls",
                  center: statusBadge,
                  className: "media-viewer-toolbar audio-viewer-toolbar",
                  left: navGroup,
                  right: rightControls,
              });

    const statusBanner = documentObject.createElement("div");
    statusBanner.className = "media-viewer-status";
    statusBanner.setAttribute("role", "alert");
    statusBanner.hidden = true;

    const stage = documentObject.createElement("div");
    stage.className = "audio-viewer-stage";

    const card = documentObject.createElement("div");
    card.className = "audio-viewer-card";

    const emblem = documentObject.createElement("div");
    emblem.className = "audio-viewer-emblem";
    emblem.setAttribute("data-playing", "false");
    emblem.appendChild(createMediaIcon(documentObject, "audio", { size: "md", ui }));

    const trackInfo = documentObject.createElement("div");
    trackInfo.className = "audio-viewer-track-info";

    const titleNode = documentObject.createElement("div");
    titleNode.className = "audio-viewer-title";

    const subtitleRow = documentObject.createElement("div");
    subtitleRow.className = "audio-viewer-subtitle-row";

    const formatPill = documentObject.createElement("span");
    formatPill.className = "audio-viewer-format-pill skit-tabular";

    const subtitleLine = documentObject.createElement("div");
    subtitleLine.className = "audio-viewer-subtitle skit-tabular";

    subtitleRow.append(formatPill, subtitleLine);
    trackInfo.append(titleNode, subtitleRow);

    const audio = documentObject.createElement("audio");
    audio.className = "audio-viewer-audio";
    audio.controls = false;
    audio.preload = "metadata";

    const hudParts = buildAudioTransportHud(documentObject, ui);
    card.append(emblem, trackInfo, audio, hudParts.hud);
    stage.appendChild(card);

    const metaBar = documentObject.createElement("div");
    metaBar.className = "media-viewer-meta-bar media-viewer-meta";

    shell.append(toolbar, statusBanner, stage, metaBar);

    return {
        ...hudParts,
        audio,
        emblem,
        formatPill,
        infoButton,
        metaBar,
        moreButton,
        navGroup,
        nextButton,
        openInWindowButton,
        prevButton,
        shell,
        siblingReadout,
        stage,
        statusBadge,
        statusBanner,
        subtitleLine,
        titleNode,
        toolbar,
    };
}

/**
 * Mounts the `More` overflow menu content for the audio player inside a popover container.
 * @param {Document} documentObject DOM factory.
 * @param {HTMLElement} container Popover host container.
 * @param {() => void} closePopover Closes the active popover.
 * @param {{
 *   actions: {
 *     copyTimestamp: () => void,
 *     openExternal: () => void,
 *     resetPlayback: () => void,
 *     revealInExplorer: () => void,
 *     seekBackward: () => void,
 *     seekForward: () => void,
 *   },
 *   isSystemFile: boolean,
 *   ui?: Readonly<StratomiconUiApi> | null,
 * }} config Menu items and handlers.
 */
export function mountAudioMoreMenu(documentObject, container, closePopover, config) {
    const { actions, isSystemFile, ui = null } = config;
    const menu = documentObject.createElement("div");
    menu.className = "media-overflow-menu";
    menu.setAttribute("role", "menu");

    const addItem = (item) => {
        const button = documentObject.createElement("button");
        button.type = "button";
        button.className = "media-overflow-item";
        button.setAttribute("role", "menuitem");
        button.setAttribute("data-action", item.action);
        if (item.disabled) {
            button.disabled = true;
        }
        if (item.hidden) {
            button.hidden = true;
        }
        const leading = documentObject.createElement("span");
        leading.className = "media-overflow-item-leading";
        leading.append(
            createMediaIcon(documentObject, item.icon, { size: "xs", ui }),
            documentObject.createTextNode(item.label)
        );
        button.appendChild(leading);
        if (typeof item.shortcut === "string" && item.shortcut.length > 0) {
            const kbd =
                typeof ui?.dom?.createKbdBadge === "function"
                    ? ui.dom.createKbdBadge(documentObject, item.shortcut)
                    : createFallbackKbd(documentObject, item.shortcut);
            button.appendChild(kbd);
        }
        button.addEventListener("click", () => {
            closePopover();
            item.onSelect();
        });
        menu.appendChild(button);
    };

    const addDivider = () => {
        const divider = documentObject.createElement("div");
        divider.className = "media-overflow-divider";
        divider.setAttribute("role", "separator");
        menu.appendChild(divider);
    };

    addItem({
        action: "seek-back-10",
        icon: "skip-back",
        label: "Seek backward 10s",
        onSelect: () => actions.seekBackward(),
        shortcut: "J",
    });
    addItem({
        action: "seek-forward-10",
        icon: "skip-forward",
        label: "Seek forward 10s",
        onSelect: () => actions.seekForward(),
        shortcut: "L",
    });
    addItem({
        action: "copy-timestamp",
        icon: "clock",
        label: "Copy timestamp",
        onSelect: () => actions.copyTimestamp(),
        shortcut: "T",
    });
    addItem({
        action: "reset",
        icon: "reset",
        label: "Reset playback",
        onSelect: () => actions.resetPlayback(),
    });

    if (!isSystemFile) {
        addDivider();
        addItem({
            action: "open-external",
            icon: "external",
            label: "Open externally",
            onSelect: () => actions.openExternal(),
        });
        addItem({
            action: "reveal",
            icon: "folder",
            label: "Reveal in explorer",
            onSelect: () => actions.revealInExplorer(),
        });
    }

    container.replaceChildren(menu);
}

/**
 * Synchronizes audio HUD scrub bar, timecode, buttons, volume slider, A-B markers, and top badge.
 * @param {AudioViewportDom} dom Mounted DOM handles.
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
 * }} snapshot Current player state snapshot.
 * @param {Readonly<StratomiconUiApi> | null} ui Optional host UI kit.
 */
export function syncAudioHudDom(dom, documentObject, snapshot, ui) {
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

    dom.emblem.setAttribute("data-playing", snapshot.playing ? "true" : "false");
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

    /** @type {Array<string>} */
    const badgeParts = [];
    if (abActive) {
        badgeParts.push(`A-B ${formatTimecode(snapshot.loopA)}-${formatTimecode(snapshot.loopB)}`);
    } else if (abPending) {
        badgeParts.push(`A ${formatTimecode(snapshot.loopA)}`);
    }
    if (snapshot.playbackRate !== 1) {
        badgeParts.push(`${snapshot.playbackRate}x`);
    }
    if (effectiveMuted) {
        badgeParts.push("Muted");
    }
    dom.statusBadge.textContent = badgeParts.join(" · ");
    dom.statusBadge.hidden = badgeParts.length === 0;
}

/**
 * Builds the persistent bottom audio HUD containing scrub slider and transport controls.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiApi> | null} ui Optional host UI kit.
 */
function buildAudioTransportHud(documentObject, ui) {
    const hud = documentObject.createElement("div");
    hud.className = "audio-viewer-hud";
    hud.setAttribute("role", "group");
    hud.setAttribute("aria-label", "Audio playback controls");

    const scrubBar = documentObject.createElement("div");
    scrubBar.className = "video-hud-scrub audio-hud-scrub";
    scrubBar.tabIndex = 0;
    scrubBar.setAttribute("role", "slider");
    scrubBar.setAttribute("aria-label", "Seek audio");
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

    const row = documentObject.createElement("div");
    row.className = "video-hud-row audio-hud-row";

    const leftGroup = documentObject.createElement("div");
    leftGroup.className = "video-hud-group";

    const skipBackButton = makeIconButton(documentObject, ui, {
        action: "skip-back",
        ariaLabel: "Seek backward 10 seconds (J)",
        className: "audio-hud-btn",
        icon: "skip-back",
    });

    const playPauseButton = makeIconButton(documentObject, ui, {
        action: "play-pause",
        ariaLabel: "Play (Space / K)",
        className: "audio-hud-btn audio-hud-play-btn",
        icon: "play",
        pressed: false,
    });
    playPauseButton.setAttribute("data-icon-name", "play");

    const skipForwardButton = makeIconButton(documentObject, ui, {
        action: "skip-forward",
        ariaLabel: "Seek forward 10 seconds (L)",
        className: "audio-hud-btn",
        icon: "skip-forward",
    });

    const volumeButton = makeIconButton(documentObject, ui, {
        action: "mute",
        ariaLabel: "Mute (M)",
        className: "audio-hud-btn",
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

    leftGroup.append(
        skipBackButton,
        playPauseButton,
        skipForwardButton,
        volumeButton,
        volumeSlider,
        timecode
    );

    const rightGroup = documentObject.createElement("div");
    rightGroup.className = "video-hud-group";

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
            : createFallbackSelect(documentObject, {
                  action: "playback-rate",
                  ariaLabel: "Playback speed",
                  className: "select-input video-viewer-speed-select",
                  options: speedOptions,
                  value: "1",
              });

    const loopButton = makeIconButton(documentObject, ui, {
        action: "loop",
        ariaLabel: "Loop playback (Shift+L)",
        className: "audio-hud-btn",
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

    rightGroup.append(speedSelect, loopButton, abLoopButton);
    row.append(leftGroup, rightGroup);
    hud.append(scrubBar, row);

    return {
        abLoopButton,
        abMarkerA,
        abMarkerB,
        abRangeBar,
        bufferedBar,
        hud,
        loopButton,
        playPauseButton,
        playedBar,
        scrubBar,
        scrubThumb,
        skipBackButton,
        skipForwardButton,
        speedSelect,
        timecode,
        volumeButton,
        volumeSlider,
    };
}

/**
 * Creates a fallback badge span when `context.ui.components` is unavailable in minimal mocks.
 * @param {Document} documentObject DOM factory.
 * @param {string} className Extra class name.
 * @returns {HTMLSpanElement}
 */
function createFallbackBadge(documentObject, className) {
    const badge = documentObject.createElement("span");
    badge.className = `skit-chip skit-badge-accent skit-tabular ${className}`;
    return badge;
}

/**
 * Creates a fallback `<kbd>` badge when `context.ui.dom` is unavailable in minimal mocks.
 * @param {Document} documentObject DOM factory.
 * @param {string} label Key label.
 * @returns {HTMLElement}
 */
function createFallbackKbd(documentObject, label) {
    const kbd = documentObject.createElement("kbd");
    kbd.className = "skit-kbd";
    kbd.textContent = label;
    return kbd;
}

/**
 * Creates a fallback `<select>` control when `context.ui.components` is unavailable.
 * @param {Document} documentObject DOM factory.
 * @param {{ action: string, ariaLabel: string, className: string, options: ReadonlyArray<{ label: string, value: string }>, value: string }} config Select config.
 * @returns {HTMLSelectElement}
 */
function createFallbackSelect(documentObject, config) {
    const select = documentObject.createElement("select");
    select.className = config.className;
    select.setAttribute("data-action", config.action);
    select.setAttribute("aria-label", config.ariaLabel);
    for (const choice of config.options) {
        const optionElement = documentObject.createElement("option");
        optionElement.value = choice.value;
        optionElement.textContent = choice.label;
        select.appendChild(optionElement);
    }
    select.value = config.value;
    return select;
}

/**
 * Creates a fallback toolbar element when `context.ui.components.createToolbar` is unavailable.
 * @param {Document} documentObject DOM factory.
 * @param {{ ariaLabel: string, center: HTMLElement, className: string, left: HTMLElement, right: Array<HTMLElement> }} config Toolbar slots.
 * @returns {HTMLDivElement}
 */
function createFallbackToolbar(documentObject, config) {
    const toolbar = documentObject.createElement("div");
    toolbar.className = config.className;
    toolbar.setAttribute("role", "toolbar");
    toolbar.setAttribute("aria-label", config.ariaLabel);
    const rightGroup = documentObject.createElement("div");
    rightGroup.className = "media-viewer-toolbar-group";
    for (const child of config.right) {
        rightGroup.appendChild(child);
    }
    toolbar.append(config.left, config.center, rightGroup);
    return toolbar;
}

/**
 * Creates a compact monochrome icon button via `context.ui.components.createIconButton` or safe fallback.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiApi> | null} ui Optional host UI kit.
 * @param {{ action: string, ariaLabel: string, className?: string, icon: string, pressed?: boolean }} config Button metadata.
 * @returns {HTMLButtonElement}
 */
function makeIconButton(documentObject, ui, config) {
    const iconNode = createMediaIcon(documentObject, config.icon, { size: "sm", ui });
    if (typeof ui?.components?.createIconButton === "function") {
        return ui.components.createIconButton(documentObject, {
            ariaLabel: config.ariaLabel,
            attrs: { "data-action": config.action },
            className: config.className,
            icon: iconNode,
            pressed: config.pressed,
            size: "sm",
            title: config.ariaLabel,
        });
    }
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = config.className
        ? `skit-icon-btn skit-icon-btn-sm ${config.className}`
        : "skit-icon-btn skit-icon-btn-sm";
    button.setAttribute("data-action", config.action);
    button.setAttribute("aria-label", config.ariaLabel);
    button.title = config.ariaLabel;
    if (typeof config.pressed === "boolean") {
        button.setAttribute("aria-pressed", String(config.pressed));
    }
    button.appendChild(iconNode);
    return button;
}
