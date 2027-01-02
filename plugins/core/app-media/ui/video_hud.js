// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Video-specific top utility bar, `More` overflow popover, subtitle track menu, and upright
 * custom bottom playback HUD built on `media_viewport_shared.js` and `media_transport_shared.js`.
 */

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
    openAnchoredMenuPopover,
} from "./media_viewport_shared.js";

const VIDEO_BACKDROP_LABELS = Object.freeze({
    dark: "Dark",
    light: "Light",
    theme: "Auto",
});

export { openAnchoredMenuPopover };

/**
 * @typedef {{
 *   abLoopButton: HTMLButtonElement,
 *   abMarkerA: HTMLDivElement,
 *   abMarkerB: HTMLDivElement,
 *   abRangeBar: HTMLDivElement,
 *   bufferedBar: HTMLDivElement,
 *   canvas: HTMLDivElement,
 *   captionsButton: HTMLButtonElement,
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
 *   pipButton: HTMLButtonElement,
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
 *   timecode: HTMLSpanElement,
 *   toolbar: HTMLElement,
 *   video: HTMLVideoElement,
 *   volumeButton: HTMLButtonElement,
 *   volumeSlider: HTMLInputElement,
 * }} VideoViewportDom
 */

/**
 * Builds the safe-DOM structure for the compact video toolbar, stage frame, upright bottom HUD,
 * `<video>` element (without native `controls`), and collapsible metadata bar.
 * @param {Document} documentObject DOM factory.
 * @param {{
 *   hasOpenInWindow: boolean,
 *   supportsPip: boolean,
 *   ui?: Readonly<StratomiconUiApi> | null,
 * }} options Builder configuration.
 * @returns {VideoViewportDom}
 */
export function buildVideoViewportDom(documentObject, options) {
    const ui = options.ui ?? null;
    const shell = documentObject.createElement("div");
    shell.className = "media-viewer-shell video-viewer-shell";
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
                  className: "video-viewer-status-badge",
                  label: "",
                  mono: true,
                  tabular: true,
                  tone: "accent",
              })
            : createMediaFallbackBadge(documentObject, "video-viewer-status-badge");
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
        ariaLabel: "More video controls",
        icon: "more",
    });
    moreButton.setAttribute("aria-haspopup", "menu");
    moreButton.setAttribute("aria-expanded", "false");
    rightControls.push(moreButton);

    const toolbar =
        typeof ui?.components?.createToolbar === "function"
            ? ui.components.createToolbar(documentObject, {
                  attrs: { "aria-label": "Video viewer controls" },
                  center: statusBadge,
                  className: "media-viewer-toolbar video-viewer-toolbar",
                  compact: true,
                  left: navGroup,
                  right: rightControls,
              })
            : createMediaFallbackToolbar(documentObject, {
                  ariaLabel: "Video viewer controls",
                  center: statusBadge,
                  className: "media-viewer-toolbar video-viewer-toolbar",
                  left: navGroup,
                  right: rightControls,
              });

    const statusBanner = documentObject.createElement("div");
    statusBanner.className = "media-viewer-status";
    statusBanner.setAttribute("role", "alert");
    statusBanner.hidden = true;

    const stageFrame = documentObject.createElement("div");
    stageFrame.className = "video-viewer-stage-frame";
    stageFrame.setAttribute("data-hud-visible", "true");

    const stage = documentObject.createElement("div");
    stage.className = "media-viewer-stage video-viewer-stage";
    stage.setAttribute("data-backdrop", "theme");
    stage.setAttribute("data-checkerboard", "false");
    stage.setAttribute("data-zoomed", "false");

    const canvas = documentObject.createElement("div");
    canvas.className = "media-viewer-canvas video-viewer-canvas";

    const video = documentObject.createElement("video");
    video.className = "video-viewer-video video-viewer-video-fit";
    video.controls = false;
    video.playsInline = true;
    video.preload = "metadata";
    video.setAttribute("playsinline", "");
    video.setAttribute("data-video-ready", "false");
    canvas.appendChild(video);
    stage.appendChild(canvas);

    const hudParts = buildBottomVideoHud(documentObject, ui, options.supportsPip);
    stageFrame.append(stage, hudParts.hud);

    const metaBar = documentObject.createElement("div");
    metaBar.className = "media-viewer-meta-bar media-viewer-meta";

    shell.append(toolbar, statusBanner, stageFrame, metaBar);

    return {
        ...hudParts,
        canvas,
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
        stageFrame,
        statusBadge,
        statusBanner,
        toolbar,
        video,
    };
}

/**
 * Mounts the WebVTT subtitle track selector menu inside a popover container.
 * @param {Document} documentObject DOM factory.
 * @param {HTMLElement} container Popover host container.
 * @param {() => void} closePopover Closes the active popover.
 * @param {{
 *   activeTrackIndex: number,
 *   captionsEnabled: boolean,
 *   onSelectTrack: (index: number) => void,
 *   tracks: ReadonlyArray<import("./media_model.js").CompanionSubtitleTrack>,
 * }} config Subtitle tracks and selection callback.
 */
export function mountSubtitleTrackMenu(documentObject, container, closePopover, config) {
    const menu = documentObject.createElement("div");
    menu.className = "media-overflow-menu";
    menu.setAttribute("role", "menu");

    const addOption = (label, active, onClick, actionAttr) => {
        const button = documentObject.createElement("button");
        button.type = "button";
        button.className = active ? "media-overflow-item is-active" : "media-overflow-item";
        button.setAttribute("role", "menuitemradio");
        button.setAttribute("aria-checked", active ? "true" : "false");
        button.setAttribute("data-action", actionAttr);
        button.textContent = label;
        button.addEventListener("click", () => {
            closePopover();
            onClick();
        });
        menu.appendChild(button);
    };

    addOption("Off", !config.captionsEnabled, () => config.onSelectTrack(-1), "subtitle-off");
    for (let index = 0; index < config.tracks.length; index += 1) {
        const track = config.tracks[index];
        addOption(
            track.label,
            config.captionsEnabled && config.activeTrackIndex === index,
            () => config.onSelectTrack(index),
            `subtitle-track-${index}`
        );
    }
    container.replaceChildren(menu);
}

/**
 * Mounts the `More` overflow menu content for the video viewer inside a popover container.
 * @param {Document} documentObject DOM factory.
 * @param {HTMLElement} container Popover host container.
 * @param {() => void} closePopover Closes the active popover.
 * @param {{
 *   actions: {
 *     copyTimestamp: () => void,
 *     cycleBackdrop: () => void,
 *     deleteFile?: () => void,
 *     flipHorizontal: () => void,
 *     flipVertical: () => void,
 *     frameStep: (direction: -1 | 1) => void,
 *     openExternal: () => void,
 *     resetView: () => void,
 *     revealInExplorer: () => void,
 *     rotateBy: (degrees: number) => void,
 *     setFitMode: (mode: "contain" | "cover") => void,
 *     setPresentationMode?: (mode: WindowPresentationMode) => void,
 *     snapshot: () => void,
 *     stepZoom: (direction: -1 | 1) => void,
 *   },
 *   canDeleteFile?: boolean,
 *   hasWindowShell?: boolean,
 *   isDeletingFile?: boolean,
 *   isSystemFile: boolean,
 *   presentationMode?: WindowPresentationMode,
 *   state: {
 *     backdrop: "theme" | "dark" | "light",
 *     fitMode: "contain" | "cover" | "custom",
 *     flipHorizontal: boolean,
 *     flipVertical: boolean,
 *     rotationDegrees: number,
 *     zoomPercent: number,
 *   },
 *   ui?: Readonly<StratomiconUiApi> | null,
 * }} config Menu items and current viewer state.
 */
export function mountVideoMoreMenu(documentObject, container, closePopover, config) {
    const {
        actions,
        canDeleteFile = false,
        hasWindowShell = false,
        isDeletingFile = false,
        isSystemFile,
        presentationMode = "normal",
        state,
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
                action: "frame-back",
                icon: "step-back",
                label: "Previous frame",
                onSelect: () => actions.frameStep(-1),
                shortcut: ",",
            },
            {
                action: "frame-forward",
                icon: "step-forward",
                label: "Next frame",
                onSelect: () => actions.frameStep(1),
                shortcut: ".",
            },
            {
                action: "copy-timestamp",
                icon: "clock",
                label: "Copy timestamp",
                onSelect: () => actions.copyTimestamp(),
                shortcut: "T",
            },
            {
                action: "snapshot",
                icon: "camera",
                label: "Save frame snapshot",
                onSelect: () => actions.snapshot(),
                shortcut: "S",
            },
            { divider: true },
            {
                action: "fit-contain",
                active: state.fitMode === "contain",
                icon: "fit",
                label: "Fit (contain)",
                onSelect: () => actions.setFitMode("contain"),
            },
            {
                action: "fit-cover",
                active: state.fitMode === "cover",
                icon: "cover",
                label: "Fill (cover)",
                onSelect: () => actions.setFitMode("cover"),
            },
            {
                action: "zoom-in",
                icon: "zoom-in",
                label: `Zoom in (${state.zoomPercent}%)`,
                onSelect: () => actions.stepZoom(1),
            },
            {
                action: "zoom-out",
                icon: "zoom-out",
                label: "Zoom out",
                onSelect: () => actions.stepZoom(-1),
            },
            { divider: true },
            {
                action: "rotate-cw",
                icon: "rotate-cw",
                label: "Rotate right 90°",
                onSelect: () => actions.rotateBy(90),
                shortcut: "R",
            },
            {
                action: "rotate-ccw",
                icon: "rotate-ccw",
                label: "Rotate left 90°",
                onSelect: () => actions.rotateBy(-90),
                shortcut: "Shift+R",
            },
            {
                action: "flip-h",
                active: state.flipHorizontal,
                icon: "flip-h",
                label: "Flip horizontal",
                onSelect: () => actions.flipHorizontal(),
                shortcut: "H",
            },
            {
                action: "flip-v",
                active: state.flipVertical,
                icon: "flip-v",
                label: "Flip vertical",
                onSelect: () => actions.flipVertical(),
                shortcut: "V",
            },
            {
                action: "backdrop",
                active: state.backdrop !== "theme",
                icon: "backdrop",
                label: `Backdrop: ${VIDEO_BACKDROP_LABELS[state.backdrop] ?? "Auto"}`,
                onSelect: () => actions.cycleBackdrop(),
                shortcut: "Shift+B",
            },
            {
                action: "reset",
                icon: "reset",
                label: "Reset view",
                onSelect: () => actions.resetView(),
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
 * Synchronizes HUD scrub bar, timecode, buttons, volume slider, A-B range markers, and top badge.
 * @param {VideoViewportDom} dom Mounted DOM handles.
 * @param {Document} documentObject DOM factory.
 * @param {{
 *   activeSubtitleCount: number,
 *   bufferedEndSeconds: number,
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
 *   playbackRate: number,
 *   playing: boolean,
 *   rotationDegrees: number,
 *   showMeta: boolean,
 *   volume: number,
 *   zoomPercent: number,
 * }} snapshot Current player state snapshot.
 * @param {Readonly<StratomiconUiApi> | null} ui Optional host UI kit.
 */
export function syncVideoHudDom(dom, documentObject, snapshot, ui) {
    const { abActive, abPending } = syncSharedTransportHudDom(dom, documentObject, snapshot, ui);

    const hasSubtitles = snapshot.activeSubtitleCount > 0;
    dom.captionsButton.hidden = !hasSubtitles;
    dom.captionsButton.disabled = !hasSubtitles;
    dom.captionsButton.setAttribute("aria-pressed", snapshot.captionsEnabled ? "true" : "false");
    dom.captionsButton.classList?.toggle("is-active", snapshot.captionsEnabled);

    /** @type {Array<string>} */
    const badgeParts = [];
    if (abActive) {
        badgeParts.push(`A-B ${formatTimecode(snapshot.loopA)}-${formatTimecode(snapshot.loopB)}`);
    } else if (abPending) {
        badgeParts.push(`A ${formatTimecode(snapshot.loopA)}`);
    }
    if (snapshot.fitMode === "custom") {
        badgeParts.push(`${snapshot.zoomPercent}%`);
    } else if (snapshot.fitMode === "cover") {
        badgeParts.push("Cover");
    }
    if (snapshot.rotationDegrees !== 0) {
        badgeParts.push(`${snapshot.rotationDegrees}°`);
    }
    if (snapshot.flipHorizontal || snapshot.flipVertical) {
        badgeParts.push(
            snapshot.flipHorizontal && snapshot.flipVertical
                ? "Flip H/V"
                : snapshot.flipHorizontal
                  ? "Flip H"
                  : "Flip V"
        );
    }
    dom.statusBadge.textContent = badgeParts.join(" · ");
    dom.statusBadge.hidden = badgeParts.length === 0;
}

/**
 * Builds the upright bottom video HUD containing scrub slider and transport/playback controls.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiApi> | null} ui Optional host UI kit.
 * @param {boolean} supportsPip True when Picture-in-Picture is supported.
 */
function buildBottomVideoHud(documentObject, ui, supportsPip) {
    const hud = documentObject.createElement("div");
    hud.className = "video-viewer-hud";
    hud.setAttribute("role", "group");
    hud.setAttribute("aria-label", "Video playback controls");

    const scrubParts = buildSharedScrubBar(documentObject, { ariaLabel: "Seek video" });
    const controls = buildSharedTransportControls(documentObject, ui, {
        buttonClassName: "video-hud-btn",
    });

    const row = documentObject.createElement("div");
    row.className = "video-hud-row";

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

    const captionsButton = makeMediaIconButton(documentObject, ui, {
        action: "captions",
        ariaLabel: "Subtitles (C)",
        className: "video-hud-btn",
        icon: "captions",
        pressed: false,
    });
    captionsButton.hidden = true;
    captionsButton.disabled = true;

    const pipButton = makeMediaIconButton(documentObject, ui, {
        action: "pip",
        ariaLabel: "Picture in Picture (P)",
        className: "video-hud-btn",
        icon: "pip",
    });
    pipButton.hidden = !supportsPip;
    pipButton.disabled = !supportsPip;

    rightGroup.append(
        controls.speedSelect,
        controls.loopButton,
        controls.abLoopButton,
        captionsButton,
        pipButton,
        controls.fullscreenButton
    );
    row.append(leftGroup, rightGroup);
    hud.append(scrubParts.scrubBar, row);

    return {
        ...scrubParts,
        ...controls,
        captionsButton,
        hud,
        pipButton,
    };
}
