// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Audio-specific top utility bar, `More` overflow popover, stage info/artwork surface, and
 * unified floating bottom transport HUD built on `media_viewport_shared.js` and
 * `media_transport_shared.js` to match the Video player layout and controls.
 */

import { createMediaIcon } from "./media_icons.js";
import { formatTimecode } from "./media_model.js";
import {
    buildSharedScrubBar,
    buildSharedTransportControls,
    syncSharedTransportHudDom,
} from "./media_transport_shared.js";
import {
    buildDeleteFileMenuItems,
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
 *   artworkImage: HTMLImageElement,
 *   audio: HTMLAudioElement,
 *   bufferedBar: HTMLDivElement,
 *   emblem: HTMLDivElement,
 *   formatPill: HTMLSpanElement,
 *   fullscreenButton: HTMLButtonElement,
 *   hud: HTMLDivElement,
 *   infoButton: HTMLButtonElement,
 *   infoSurface: HTMLDivElement,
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
 *   stageFrame: HTMLDivElement,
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
 * Builds the safe-DOM structure for the compact audio toolbar, full-bleed stage frame (hosting
 * centered track info or optional embedded artwork plus hidden `<audio>` without native controls),
 * unified floating bottom transport HUD, and collapsible metadata bar.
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
    const infoButton = makeMediaIconButton(documentObject, ui, {
        action: "info",
        ariaLabel: "Toggle metadata bar (I)",
        icon: "info",
        pressed: true,
    });
    rightControls.push(paneFullButton, infoButton);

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

    const stageFrame = documentObject.createElement("div");
    stageFrame.className = "video-viewer-stage-frame audio-viewer-stage-frame";
    stageFrame.setAttribute("data-hud-visible", "true");

    const stage = documentObject.createElement("div");
    stage.className = "media-viewer-stage audio-viewer-stage";
    stage.setAttribute("data-has-artwork", "false");

    const infoSurface = documentObject.createElement("div");
    infoSurface.className = "audio-viewer-info";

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
    infoSurface.append(emblem, trackInfo);

    const artworkImage = documentObject.createElement("img");
    artworkImage.className = "audio-viewer-artwork";
    artworkImage.alt = "";
    artworkImage.draggable = false;
    artworkImage.hidden = true;

    const audio = documentObject.createElement("audio");
    audio.className = "audio-viewer-audio";
    audio.controls = false;
    audio.preload = "metadata";

    stage.append(infoSurface, artworkImage, audio);

    const hudParts = buildAudioTransportHud(documentObject, ui);
    stageFrame.append(stage, hudParts.hud);

    const metaBar = documentObject.createElement("div");
    metaBar.className = "media-viewer-meta-bar media-viewer-meta";

    shell.append(toolbar, statusBanner, stageFrame, metaBar);

    return {
        ...hudParts,
        artworkImage,
        audio,
        emblem,
        formatPill,
        infoButton,
        infoSurface,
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
        stageFrame,
        statusBadge,
        statusBanner,
        subtitleLine,
        titleNode,
        toolbar,
    };
}

/**
 * Mounts the `More` overflow menu content for the audio player inside a popover container.
 * Keeps strictly audio-appropriate controls and omits video-only transforms and HUD duplicates.
 * @param {Document} documentObject DOM factory.
 * @param {HTMLElement} container Popover host container.
 * @param {() => void} closePopover Closes the active popover.
 * @param {{
 *   actions: {
 *     copyTimestamp: () => void,
 *     deleteFile?: () => void,
 *     openExternal: () => void,
 *     resetPlayback: () => void,
 *     revealInExplorer: () => void,
 *     setPresentationMode?: (mode: WindowPresentationMode) => void,
 *   },
 *   canDeleteFile?: boolean,
 *   hasWindowShell?: boolean,
 *   isDeletingFile?: boolean,
 *   isSystemFile: boolean,
 *   presentationMode?: WindowPresentationMode,
 *   ui?: Readonly<StratomiconUiApi> | null,
 * }} config Menu items and handlers.
 */
export function mountAudioMoreMenu(documentObject, container, closePopover, config) {
    const {
        actions,
        canDeleteFile = false,
        hasWindowShell = false,
        isDeletingFile = false,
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
    const deleteItems = buildDeleteFileMenuItems({
        canDelete: !isSystemFile && canDeleteFile,
        disabled: isDeletingFile,
        onDelete: actions.deleteFile ?? null,
    });
    buildOverflowMenu(
        documentObject,
        container,
        closePopover,
        [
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
            ...deleteItems,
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
    const { abActive, abPending } = syncSharedTransportHudDom(dom, documentObject, snapshot, ui);

    /** @type {Array<string>} */
    const badgeParts = [];
    if (abActive) {
        badgeParts.push(`A-B ${formatTimecode(snapshot.loopA)}-${formatTimecode(snapshot.loopB)}`);
    } else if (abPending) {
        badgeParts.push(`A ${formatTimecode(snapshot.loopA)}`);
    }
    dom.statusBadge.textContent = badgeParts.join(" · ");
    dom.statusBadge.hidden = badgeParts.length === 0;
}

/**
 * Builds the unified floating bottom audio HUD matching the Video player layout and controls.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiApi> | null} ui Optional host UI kit.
 */
function buildAudioTransportHud(documentObject, ui) {
    const hud = documentObject.createElement("div");
    hud.className = "video-viewer-hud audio-viewer-hud";
    hud.setAttribute("role", "group");
    hud.setAttribute("aria-label", "Audio playback controls");

    const scrubParts = buildSharedScrubBar(documentObject, {
        ariaLabel: "Seek audio",
        extraClass: "audio-hud-scrub",
    });
    const controls = buildSharedTransportControls(documentObject, ui, {
        buttonClassName: "video-hud-btn audio-hud-btn",
    });

    const row = documentObject.createElement("div");
    row.className = "video-hud-row audio-hud-row";

    const leftGroup = documentObject.createElement("div");
    leftGroup.className = "video-hud-group";
    leftGroup.append(
        controls.skipBackButton,
        controls.playPauseButton,
        controls.skipForwardButton,
        controls.volumeButton,
        controls.volumeSlider,
        controls.timecode
    );

    const rightGroup = documentObject.createElement("div");
    rightGroup.className = "video-hud-group";
    rightGroup.append(
        controls.speedSelect,
        controls.loopButton,
        controls.abLoopButton,
        controls.fullscreenButton
    );

    row.append(leftGroup, rightGroup);
    hud.append(scrubParts.scrubBar, row);

    return {
        ...scrubParts,
        ...controls,
        hud,
    };
}
