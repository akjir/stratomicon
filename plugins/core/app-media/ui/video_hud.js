// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Minimal compact top utility bar, `More` overflow popover, and upright custom bottom playback
 * HUD DOM builder for `app-media`'s interactive video viewport.
 *
 * The HUD is mounted outside the CSS-transformed `<video>` canvas so controls remain upright
 * under 90/270-degree rotation or horizontal/vertical flips.
 */

import { createMediaIcon } from "./media_icons.js";
import { VIDEO_PLAYBACK_RATES, formatTimecode } from "./media_model.js";

const VIDEO_BACKDROP_LABELS = Object.freeze({
    dark: "Dark",
    light: "Light",
    theme: "Auto",
});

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
 *   pipButton: HTMLButtonElement,
 *   playPauseButton: HTMLButtonElement,
 *   playedBar: HTMLDivElement,
 *   prevButton: HTMLButtonElement,
 *   scrubBar: HTMLDivElement,
 *   scrubThumb: HTMLDivElement,
 *   shell: HTMLDivElement,
 *   siblingReadout: HTMLSpanElement,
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
                  className: "video-viewer-status-badge",
                  label: "",
                  mono: true,
                  tabular: true,
                  tone: "accent",
              })
            : createFallbackBadge(documentObject, "video-viewer-status-badge");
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
            : createFallbackToolbar(documentObject, {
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
 * Mounts the `More` overflow menu content for the video viewer inside a popover container.
 * @param {Document} documentObject DOM factory.
 * @param {HTMLElement} container Popover host container.
 * @param {() => void} closePopover Closes the active popover.
 * @param {{
 *   actions: {
 *     copyTimestamp: () => void,
 *     cycleBackdrop: () => void,
 *     flipHorizontal: () => void,
 *     flipVertical: () => void,
 *     frameStep: (direction: -1 | 1) => void,
 *     openExternal: () => void,
 *     resetView: () => void,
 *     revealInExplorer: () => void,
 *     rotateBy: (degrees: number) => void,
 *     setFitMode: (mode: "contain" | "cover") => void,
 *     snapshot: () => void,
 *     stepZoom: (direction: -1 | 1) => void,
 *   },
 *   isSystemFile: boolean,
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
    const { actions, isSystemFile, state, ui = null } = config;
    const menu = documentObject.createElement("div");
    menu.className = "media-overflow-menu";
    menu.setAttribute("role", "menu");

    const addItem = (item) => {
        const button = documentObject.createElement("button");
        button.type = "button";
        button.className = item.active
            ? "media-overflow-item is-active"
            : "media-overflow-item";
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
            if (item.keepOpen !== true) {
                closePopover();
            }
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
        action: "frame-back",
        icon: "step-back",
        label: "Previous frame",
        onSelect: () => actions.frameStep(-1),
        shortcut: ",",
    });
    addItem({
        action: "frame-forward",
        icon: "step-forward",
        label: "Next frame",
        onSelect: () => actions.frameStep(1),
        shortcut: ".",
    });
    addItem({
        action: "copy-timestamp",
        icon: "clock",
        label: "Copy timestamp",
        onSelect: () => actions.copyTimestamp(),
        shortcut: "T",
    });
    addItem({
        action: "snapshot",
        icon: "camera",
        label: "Save frame snapshot",
        onSelect: () => actions.snapshot(),
        shortcut: "S",
    });

    addDivider();

    addItem({
        action: "fit-contain",
        active: state.fitMode === "contain",
        icon: "fit",
        label: "Fit (contain)",
        onSelect: () => actions.setFitMode("contain"),
    });
    addItem({
        action: "fit-cover",
        active: state.fitMode === "cover",
        icon: "cover",
        label: "Fill (cover)",
        onSelect: () => actions.setFitMode("cover"),
    });
    addItem({
        action: "zoom-in",
        icon: "zoom-in",
        label: `Zoom in (${state.zoomPercent}%)`,
        onSelect: () => actions.stepZoom(1),
    });
    addItem({
        action: "zoom-out",
        icon: "zoom-out",
        label: "Zoom out",
        onSelect: () => actions.stepZoom(-1),
    });

    addDivider();

    addItem({
        action: "rotate-cw",
        icon: "rotate-cw",
        label: "Rotate right 90°",
        onSelect: () => actions.rotateBy(90),
        shortcut: "R",
    });
    addItem({
        action: "rotate-ccw",
        icon: "rotate-ccw",
        label: "Rotate left 90°",
        onSelect: () => actions.rotateBy(-90),
        shortcut: "Shift+R",
    });
    addItem({
        action: "flip-h",
        active: state.flipHorizontal,
        icon: "flip-h",
        label: "Flip horizontal",
        onSelect: () => actions.flipHorizontal(),
        shortcut: "H",
    });
    addItem({
        action: "flip-v",
        active: state.flipVertical,
        icon: "flip-v",
        label: "Flip vertical",
        onSelect: () => actions.flipVertical(),
        shortcut: "V",
    });
    addItem({
        action: "backdrop",
        active: state.backdrop !== "theme",
        icon: "backdrop",
        label: `Backdrop: ${VIDEO_BACKDROP_LABELS[state.backdrop] ?? "Auto"}`,
        onSelect: () => actions.cycleBackdrop(),
        shortcut: "Shift+B",
    });
    addItem({
        action: "reset",
        icon: "reset",
        label: "Reset view",
        onSelect: () => actions.resetView(),
    });

    addDivider();

    addItem({
        action: "open-external",
        disabled: isSystemFile,
        hidden: isSystemFile,
        icon: "external",
        label: "Open externally",
        onSelect: () => actions.openExternal(),
    });
    addItem({
        action: "reveal",
        disabled: isSystemFile,
        hidden: isSystemFile,
        icon: "folder",
        label: "Reveal in explorer",
        onSelect: () => actions.revealInExplorer(),
    });

    container.replaceChildren(menu);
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
 * Opens an anchored popover using `context.ui.overlays` when available, falling back to a clean
 * self-contained document popover in minimal unit-test harnesses.
 * @param {{
 *   anchor: HTMLElement,
 *   ariaLabel: string,
 *   documentObject: Document,
 *   mount: (container: HTMLElement, close: () => void) => void,
 *   onClose?: () => void,
 *   overlayService?: UiOverlayService | null,
 *   placement?: "bottom" | "top",
 * }} options Popover configuration.
 * @returns {{ close: () => void }}
 */
export function openAnchoredMenuPopover(options) {
    const { anchor, ariaLabel, documentObject, mount, onClose, overlayService, placement = "bottom" } =
        options;
    if (overlayService && typeof overlayService.showPopover === "function") {
        let notified = false;
        const notifyClose = () => {
            if (!notified) {
                notified = true;
                onClose?.();
            }
        };
        const handle = overlayService.showPopover({
            align: "end",
            anchor,
            ariaLabel,
            mount: (popoverContainer, close) => {
                mount(popoverContainer, close);
                return notifyClose;
            },
            placement,
        });
        return {
            close() {
                handle.close();
                notifyClose();
            },
        };
    }

    const popover = documentObject.createElement("div");
    popover.className = "skit-popover media-fallback-popover";
    popover.setAttribute("role", "dialog");
    popover.setAttribute("aria-label", ariaLabel);
    let closed = false;
    const close = () => {
        if (closed) {
            return;
        }
        closed = true;
        documentObject.removeEventListener?.("keydown", onKeyDown);
        documentObject.removeEventListener?.("mousedown", onOutsideMouseDown);
        popover.remove();
        onClose?.();
    };
    const onKeyDown = (event) => {
        if (event?.key === "Escape") {
            close();
        }
    };
    const onOutsideMouseDown = (event) => {
        const target = /** @type {Node | null} */ (event?.target ?? null);
        if (target && !popover.contains(target) && !anchor.contains(target)) {
            close();
        }
    };
    mount(popover, close);
    (documentObject.body ?? anchor.parentNode)?.appendChild(popover);
    documentObject.addEventListener?.("keydown", onKeyDown);
    documentObject.addEventListener?.("mousedown", onOutsideMouseDown);
    return { close };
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
    const duration = snapshot.durationSeconds > 0 ? snapshot.durationSeconds : 0;
    const current = Math.max(0, Math.min(duration > 0 ? duration : snapshot.currentTimeSeconds, snapshot.currentTimeSeconds));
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
        const widthPct = Math.min(100 - leftPct, Math.max(0, ((snapshot.loopB - snapshot.loopA) / duration) * 100));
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
    dom.playPauseButton.setAttribute("aria-label", snapshot.playing ? "Pause (Space / K)" : "Play (Space / K)");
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
        ? "A–B"
        : abPending
          ? `A ${formatTimecode(snapshot.loopA)}`
          : "A–B";
    dom.abLoopButton.title = abActive
        ? `A–B loop (${formatTimecode(snapshot.loopA)}–${formatTimecode(snapshot.loopB)}), click or Shift+A to clear`
        : abPending
          ? `Loop start A at ${formatTimecode(snapshot.loopA)}, click or press B to set end`
          : "Set A–B loop (A start, B end, Shift+A clear)";

    dom.speedSelect.value = String(snapshot.playbackRate);

    const hasSubtitles = snapshot.activeSubtitleCount > 0;
    dom.captionsButton.hidden = !hasSubtitles;
    dom.captionsButton.disabled = !hasSubtitles;
    dom.captionsButton.setAttribute("aria-pressed", snapshot.captionsEnabled ? "true" : "false");
    dom.captionsButton.classList?.toggle("is-active", snapshot.captionsEnabled);

    const desiredFsIcon = snapshot.isFullscreen ? "fullscreen-exit" : "fullscreen";
    if (dom.fullscreenButton.getAttribute("data-icon-name") !== desiredFsIcon) {
        dom.fullscreenButton.setAttribute("data-icon-name", desiredFsIcon);
        dom.fullscreenButton.replaceChildren(
            createMediaIcon(documentObject, desiredFsIcon, { size: "sm", ui })
        );
    }
    dom.fullscreenButton.setAttribute(
        "aria-label",
        snapshot.isFullscreen ? "Exit fullscreen (F)" : "Fullscreen (F)"
    );
    dom.fullscreenButton.setAttribute("aria-pressed", snapshot.isFullscreen ? "true" : "false");

    dom.infoButton.setAttribute("aria-pressed", snapshot.showMeta ? "true" : "false");
    dom.infoButton.classList?.toggle("is-active", snapshot.showMeta);

    /** @type {Array<string>} */
    const badgeParts = [];
    if (abActive) {
        badgeParts.push(`A–B ${formatTimecode(snapshot.loopA)}–${formatTimecode(snapshot.loopB)}`);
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

    const scrubBar = documentObject.createElement("div");
    scrubBar.className = "video-hud-scrub";
    scrubBar.tabIndex = 0;
    scrubBar.setAttribute("role", "slider");
    scrubBar.setAttribute("aria-label", "Seek video");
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
    row.className = "video-hud-row";

    const leftGroup = documentObject.createElement("div");
    leftGroup.className = "video-hud-group";

    const playPauseButton = makeIconButton(documentObject, ui, {
        action: "play-pause",
        ariaLabel: "Play (Space / K)",
        className: "video-hud-btn",
        icon: "play",
        pressed: false,
    });
    playPauseButton.setAttribute("data-icon-name", "play");

    const volumeButton = makeIconButton(documentObject, ui, {
        action: "mute",
        ariaLabel: "Mute (M)",
        className: "video-hud-btn",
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

    leftGroup.append(playPauseButton, volumeButton, volumeSlider, timecode);

    const rightGroup = documentObject.createElement("div");
    rightGroup.className = "video-hud-group";

    const speedOptions = VIDEO_PLAYBACK_RATES.map((rate) => ({
        label: `${rate}×`,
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
        className: "video-hud-btn",
        icon: "loop",
        pressed: false,
    });

    const abLoopButton = documentObject.createElement("button");
    abLoopButton.type = "button";
    abLoopButton.className = "skit-btn skit-btn-xs skit-btn-ghost video-hud-ab-btn skit-tabular";
    abLoopButton.setAttribute("data-action", "ab-loop");
    abLoopButton.setAttribute("aria-pressed", "false");
    abLoopButton.setAttribute("aria-label", "A–B loop (A start, B end, Shift+A clear)");
    abLoopButton.textContent = "A–B";

    const captionsButton = makeIconButton(documentObject, ui, {
        action: "captions",
        ariaLabel: "Subtitles (C)",
        className: "video-hud-btn",
        icon: "captions",
        pressed: false,
    });
    captionsButton.hidden = true;
    captionsButton.disabled = true;

    const pipButton = makeIconButton(documentObject, ui, {
        action: "pip",
        ariaLabel: "Picture in Picture (P)",
        className: "video-hud-btn",
        icon: "pip",
    });
    pipButton.hidden = !supportsPip;
    pipButton.disabled = !supportsPip;

    const fullscreenButton = makeIconButton(documentObject, ui, {
        action: "fullscreen",
        ariaLabel: "Fullscreen (F)",
        className: "video-hud-btn",
        icon: "fullscreen",
        pressed: false,
    });
    fullscreenButton.setAttribute("data-icon-name", "fullscreen");

    rightGroup.append(
        speedSelect,
        loopButton,
        abLoopButton,
        captionsButton,
        pipButton,
        fullscreenButton
    );
    row.append(leftGroup, rightGroup);
    hud.append(scrubBar, row);

    return {
        abLoopButton,
        abMarkerA,
        abMarkerB,
        abRangeBar,
        bufferedBar,
        captionsButton,
        fullscreenButton,
        hud,
        loopButton,
        pipButton,
        playPauseButton,
        playedBar,
        scrubBar,
        scrubThumb,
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
