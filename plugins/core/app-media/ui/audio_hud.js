// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Audio-specific top utility bar, `More` overflow popover, track presentation card, and persistent
 * custom bottom transport HUD built on `media_viewport_shared.js` and `media_transport_shared.js`.
 */

import { createMediaIcon } from "./media_icons.js";
import { formatTimecode } from "./media_model.js";
import {
    buildSharedScrubBar,
    buildSharedTransportControls,
    syncSharedTransportHudDom,
} from "./media_transport_shared.js";
import {
    buildOverflowMenu,
    buildPresentationMenuItems,
    buildSiblingNavGroup,
    createMediaFallbackBadge,
    createMediaFallbackToolbar,
    makeMediaIconButton,
} from "./media_viewport_shared.js";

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
 *   fullscreenButton: HTMLButtonElement,
 *   hud: HTMLDivElement,
 *   infoButton: HTMLButtonElement,
 *   loopButton: HTMLButtonElement,
 *   metaBar: HTMLDivElement,
 *   moreButton: HTMLButtonElement,
 *   navGroup: HTMLDivElement,
 *   nextButton: HTMLButtonElement,
 *   openInWindowButton: HTMLButtonElement | null,
 *   paneFullButton: HTMLButtonElement,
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

    const { navGroup, nextButton, prevButton, siblingReadout } = buildSiblingNavGroup(
        documentObject,
        ui,
        {
            nextLabel: "Next media file (Shift+Right arrow)",
            prevLabel: "Previous media file (Shift+Left arrow)",
        }
    );

    const statusBadge =
        typeof ui?.components?.createBadge === "function"
            ? ui.components.createBadge(documentObject, {
                  className: "audio-viewer-status-badge",
                  label: "",
                  mono: true,
                  tabular: true,
                  tone: "accent",
              })
            : createMediaFallbackBadge(documentObject, "audio-viewer-status-badge");
    statusBadge.hidden = true;

    const rightControls = [];
    const paneFullButton = makeMediaIconButton(documentObject, ui, {
        action: "pane-full",
        ariaLabel: "Window full overlay (Alt+F)",
        icon: "pane-full",
        pressed: false,
    });
    paneFullButton.hidden = true;
    const fullscreenButton = makeMediaIconButton(documentObject, ui, {
        action: "fullscreen",
        ariaLabel: "Fullscreen (F)",
        icon: "fullscreen",
        pressed: false,
    });
    fullscreenButton.setAttribute("data-icon-name", "fullscreen");
    const infoButton = makeMediaIconButton(documentObject, ui, {
        action: "info",
        ariaLabel: "Toggle metadata bar (I)",
        icon: "info",
        pressed: true,
    });
    rightControls.push(paneFullButton, fullscreenButton, infoButton);

    let openInWindowButton = null;
    if (options.hasOpenInWindow) {
        openInWindowButton = makeMediaIconButton(documentObject, ui, {
            action: "open-in-window",
            ariaLabel: "Open in Media viewer window",
            icon: "external",
        });
        rightControls.push(openInWindowButton);
    }

    const moreButton = makeMediaIconButton(documentObject, ui, {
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
            : createMediaFallbackToolbar(documentObject, {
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
        fullscreenButton,
        infoButton,
        metaBar,
        moreButton,
        navGroup,
        nextButton,
        openInWindowButton,
        paneFullButton,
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
 *     setPresentationMode?: (mode: WindowPresentationMode) => void,
 *   },
 *   hasWindowShell?: boolean,
 *   isSystemFile: boolean,
 *   presentationMode?: WindowPresentationMode,
 *   ui?: Readonly<StratomiconUiApi> | null,
 * }} config Menu items and handlers.
 */
export function mountAudioMoreMenu(documentObject, container, closePopover, config) {
    const {
        actions,
        hasWindowShell = false,
        isSystemFile,
        presentationMode = "normal",
        ui = null,
    } = config;
    const modeItems =
        typeof actions.setPresentationMode === "function"
            ? buildPresentationMenuItems({
                  currentMode: presentationMode,
                  hasWindowShell,
                  onSelectMode: actions.setPresentationMode,
              })
            : [];
    buildOverflowMenu(
        documentObject,
        container,
        closePopover,
        [
            {
                action: "seek-back-10",
                icon: "skip-back",
                label: "Seek backward 10s",
                onSelect: () => actions.seekBackward(),
                shortcut: "J",
            },
            {
                action: "seek-forward-10",
                icon: "skip-forward",
                label: "Seek forward 10s",
                onSelect: () => actions.seekForward(),
                shortcut: "L",
            },
            {
                action: "copy-timestamp",
                icon: "clock",
                label: "Copy timestamp",
                onSelect: () => actions.copyTimestamp(),
                shortcut: "T",
            },
            {
                action: "reset",
                icon: "reset",
                label: "Reset playback",
                onSelect: () => actions.resetPlayback(),
            },
            ...(modeItems.length > 0 ? [{ divider: true }, ...modeItems] : []),
            { divider: true, hidden: isSystemFile },
            {
                action: "open-external",
                disabled: isSystemFile,
                hidden: isSystemFile,
                icon: "external",
                label: "Open externally",
                onSelect: () => actions.openExternal(),
            },
            {
                action: "reveal",
                disabled: isSystemFile,
                hidden: isSystemFile,
                icon: "folder",
                label: "Reveal in explorer",
                onSelect: () => actions.revealInExplorer(),
            },
        ],
        ui
    );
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
    dom.emblem.setAttribute("data-playing", snapshot.playing ? "true" : "false");
    const { abActive, abPending, effectiveMuted } = syncSharedTransportHudDom(
        dom,
        documentObject,
        snapshot,
        ui
    );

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

    const scrubParts = buildSharedScrubBar(documentObject, {
        ariaLabel: "Seek audio",
        extraClass: "audio-hud-scrub",
    });
    const controls = buildSharedTransportControls(documentObject, ui, {
        buttonClassName: "audio-hud-btn",
        playButtonExtraClass: "audio-hud-play-btn",
    });

    const row = documentObject.createElement("div");
    row.className = "video-hud-row audio-hud-row";

    const leftGroup = documentObject.createElement("div");
    leftGroup.className = "video-hud-group";

    const skipBackButton = makeMediaIconButton(documentObject, ui, {
        action: "skip-back",
        ariaLabel: "Seek backward 10 seconds (J)",
        className: "audio-hud-btn",
        icon: "skip-back",
    });
    const skipForwardButton = makeMediaIconButton(documentObject, ui, {
        action: "skip-forward",
        ariaLabel: "Seek forward 10 seconds (L)",
        className: "audio-hud-btn",
        icon: "skip-forward",
    });

    leftGroup.append(
        skipBackButton,
        controls.playPauseButton,
        skipForwardButton,
        controls.volumeButton,
        controls.volumeSlider,
        controls.timecode
    );

    const rightGroup = documentObject.createElement("div");
    rightGroup.className = "video-hud-group";
    rightGroup.append(controls.speedSelect, controls.loopButton, controls.abLoopButton);

    row.append(leftGroup, rightGroup);
    hud.append(scrubParts.scrubBar, row);

    return {
        ...scrubParts,
        ...controls,
        hud,
        skipBackButton,
        skipForwardButton,
    };
}
