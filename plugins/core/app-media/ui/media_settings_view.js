// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM `Settings -> Media` view controller built on `context.ui.components` (`createSection`,
 * `createSelect`, `createToggle`, `createField`, `createBadge`), persisting device-local image,
 * video, and audio viewer preferences in `settings.json` alongside vault-synced metadata bar
 * visibility defaults in `vault_shared`.
 */

import { normalizeMediaPreferences } from "./media_model.js";

/** @type {ReadonlyArray<{ label: string, value: string }>} */
const BACKDROP_OPTIONS = Object.freeze([
    { label: "Theme surface", value: "theme" },
    { label: "Checkerboard", value: "checkerboard" },
    { label: "Dark", value: "dark" },
    { label: "Light", value: "light" },
]);

/** @type {ReadonlyArray<{ label: string, value: string }>} */
const FIT_MODE_OPTIONS = Object.freeze([
    { label: "Fit to window", value: "fit" },
    { label: "Fit width", value: "width" },
    { label: "Actual size (100%)", value: "actual" },
]);

/** @type {Readonly<Record<"device" | "vault_shared", string>>} */
const SCOPE_BADGE_LABELS = Object.freeze({
    device: "This device",
    vault_shared: "Synced with vault",
});

/**
 * Creates the mount and sync controller for the viewer-only `Settings -> Media` section.
 * @param {{
 *   documentObject: Document,
 *   getPreferences: () => import("./media_model.js").MediaPreferences,
 *   onUpdatePreference: (key: string, value: string | boolean, message: string) => Promise<void>,
 *   ui?: Readonly<StratomiconUiApi> | null,
 * }} options Controller dependencies.
 * @returns {{ mount: (container: HTMLElement) => () => void, sync: () => void }}
 */
export function createMediaSettingsController(options) {
    /**
     * @type {{
     *   audioArtworkToggle: UiToggleHandle,
     *   audioAutoAdvanceToggle: UiToggleHandle,
     *   audioAutoplayToggle: UiToggleHandle,
     *   audioLoopToggle: UiToggleHandle,
     *   audioMutedToggle: UiToggleHandle,
     *   audioResumeToggle: UiToggleHandle,
     *   audioShowMetadataToggle: UiToggleHandle,
     *   backdropSelect: HTMLSelectElement,
     *   fitSelect: HTMLSelectElement,
     *   imageShowMetadataToggle: UiToggleHandle,
     *   pixelatedToggle: UiToggleHandle,
     *   videoAutoAdvanceToggle: UiToggleHandle,
     *   videoAutoplayToggle: UiToggleHandle,
     *   videoExitFullscreenOnEndToggle: UiToggleHandle,
     *   videoLoopToggle: UiToggleHandle,
     *   videoMutedToggle: UiToggleHandle,
     *   videoPauseOnBackgroundToggle: UiToggleHandle,
     *   videoResumeToggle: UiToggleHandle,
     *   videoShowMetadataToggle: UiToggleHandle,
     * } | null}
     */
    let activeElements = null;

    const syncTarget = (targetElements) => {
        if (!targetElements) {
            return;
        }
        const preferences = normalizeMediaPreferences(options.getPreferences());
        targetElements.fitSelect.value = preferences.defaultFitMode;
        targetElements.backdropSelect.value = preferences.defaultBackdrop;
        targetElements.pixelatedToggle.setChecked(preferences.pixelatedRendering);
        targetElements.imageShowMetadataToggle.setChecked(preferences.imageShowMetadata);
        targetElements.videoAutoplayToggle.setChecked(preferences.videoAutoplay);
        targetElements.videoLoopToggle.setChecked(preferences.videoLoop);
        targetElements.videoMutedToggle.setChecked(preferences.videoMuted);
        targetElements.videoPauseOnBackgroundToggle.setChecked(
            preferences.videoPauseOnBackground
        );
        targetElements.videoResumeToggle.setChecked(preferences.videoResumePosition);
        targetElements.videoAutoAdvanceToggle.setChecked(preferences.videoAutoAdvance);
        targetElements.videoExitFullscreenOnEndToggle.setChecked(
            preferences.videoExitFullscreenOnEnd
        );
        targetElements.videoShowMetadataToggle.setChecked(preferences.videoShowMetadata);
        targetElements.audioAutoplayToggle.setChecked(preferences.audioAutoplay);
        targetElements.audioLoopToggle.setChecked(preferences.audioLoop);
        targetElements.audioMutedToggle.setChecked(preferences.audioMuted);
        targetElements.audioResumeToggle.setChecked(preferences.audioResumePosition);
        targetElements.audioAutoAdvanceToggle.setChecked(preferences.audioAutoAdvance);
        targetElements.audioArtworkToggle.setChecked(preferences.audioShowEmbeddedArtwork);
        targetElements.audioShowMetadataToggle.setChecked(preferences.audioShowMetadata);
    };

    const sync = () => {
        syncTarget(activeElements);
    };

    const mount = (container) => {
        const ui = options.ui ?? null;
        const scope = createSettingsScope(ui);
        const documentObject = options.documentObject;
        const root = documentObject.createElement("div");
        root.className = "app-media-settings-root";

        const fitSelect = buildSelectControl(documentObject, ui, {
            id: "settings-media-default-fit",
            onChange: (value) => {
                void options.onUpdatePreference(
                    "default_fit_mode",
                    value,
                    "Updated default image zoom mode."
                );
            },
            options: FIT_MODE_OPTIONS,
            signal: scope.signal,
            title: "Default zoom mode",
        });
        const fitRow = buildPreferenceRow(documentObject, ui, {
            control: fitSelect,
            description: "Initial zoom preset used when opening images in the Media viewer.",
            id: "settings-media-default-fit",
            title: "Default zoom mode",
        });

        const backdropSelect = buildSelectControl(documentObject, ui, {
            id: "settings-media-default-backdrop",
            onChange: (value) => {
                void options.onUpdatePreference(
                    "default_backdrop",
                    value,
                    "Updated default image backdrop."
                );
            },
            options: BACKDROP_OPTIONS,
            signal: scope.signal,
            title: "Default backdrop",
        });
        const backdropRow = buildPreferenceRow(documentObject, ui, {
            control: backdropSelect,
            description: "Default background behind transparent images.",
            id: "settings-media-default-backdrop",
            title: "Default backdrop",
        });

        const pixelatedToggle = buildToggleControl(documentObject, ui, {
            description: "Preserves sharp pixel edges when inspecting sprites or UI screenshots.",
            id: "settings-media-pixelated",
            label: "Pixelated zoom rendering",
            onChange: (checked) => {
                void options.onUpdatePreference(
                    "pixelated_rendering",
                    checked,
                    "Updated pixelated zoom preference."
                );
            },
            signal: scope.signal,
        });
        const imageShowMetadataToggle = buildToggleControl(documentObject, ui, {
            description:
                "Show the bottom metadata bar by default when opening images in Media viewer.",
            id: "settings-media-image-show-metadata",
            label: "Show metadata bar",
            onChange: (checked) => {
                void options.onUpdatePreference(
                    "image_show_metadata",
                    checked,
                    "Updated image metadata bar preference."
                );
            },
            signal: scope.signal,
        });

        const videoAutoplayToggle = buildToggleControl(documentObject, ui, {
            description: "Start video playback automatically when opening a video in Media viewer.",
            id: "settings-media-video-autoplay",
            label: "Autoplay videos",
            onChange: (checked) => {
                void options.onUpdatePreference(
                    "video_autoplay",
                    checked,
                    "Updated video autoplay preference."
                );
            },
            signal: scope.signal,
        });
        const videoLoopToggle = buildToggleControl(documentObject, ui, {
            description: "Automatically restart videos when playback reaches the end.",
            id: "settings-media-video-loop",
            label: "Loop videos",
            onChange: (checked) => {
                void options.onUpdatePreference(
                    "video_loop",
                    checked,
                    "Updated video loop preference."
                );
            },
            signal: scope.signal,
        });
        const videoMutedToggle = buildToggleControl(documentObject, ui, {
            description: "Open videos muted until unmuted in the player HUD.",
            id: "settings-media-video-muted",
            label: "Mute videos by default",
            onChange: (checked) => {
                void options.onUpdatePreference(
                    "video_muted",
                    checked,
                    "Updated default video mute preference."
                );
            },
            signal: scope.signal,
        });
        const videoResumeToggle = buildToggleControl(documentObject, ui, {
            description:
                "Remember and resume playback positions across sessions for vault videos.",
            id: "settings-media-video-resume",
            label: "Resume playback position",
            onChange: (checked) => {
                void options.onUpdatePreference(
                    "video_resume_position",
                    checked,
                    "Updated video resume preference."
                );
            },
            signal: scope.signal,
        });
        const videoAutoAdvanceToggle = buildToggleControl(documentObject, ui, {
            description:
                "Advance automatically to the next sibling file when a non-looping video finishes.",
            id: "settings-media-video-auto-advance",
            label: "Auto-advance to next sibling",
            onChange: (checked) => {
                void options.onUpdatePreference(
                    "video_auto_advance",
                    checked,
                    "Updated video auto-advance preference."
                );
            },
            signal: scope.signal,
        });
        const videoExitFullscreenOnEndToggle = buildToggleControl(documentObject, ui, {
            description:
                "Automatically exit fullscreen when a non-looping video finishes playing.",
            id: "settings-media-video-exit-fullscreen",
            label: "Exit fullscreen when video ends",
            onChange: (checked) => {
                void options.onUpdatePreference(
                    "video_exit_fullscreen_on_end",
                    checked,
                    "Updated video fullscreen exit preference."
                );
            },
            signal: scope.signal,
        });
        const videoPauseOnBackgroundToggle = buildToggleControl(documentObject, ui, {
            description:
                "Pause video playback when switching to another workspace. Leave off to keep playing in the background via Media Link.",
            id: "settings-media-video-pause-background",
            label: "Pause video when switching workspaces",
            onChange: (checked) => {
                void options.onUpdatePreference(
                    "video_pause_on_background",
                    checked,
                    "Updated background video playback preference."
                );
            },
            signal: scope.signal,
        });
        const videoShowMetadataToggle = buildToggleControl(documentObject, ui, {
            description:
                "Show the bottom metadata bar by default when opening videos in Media viewer.",
            id: "settings-media-video-show-metadata",
            label: "Show metadata bar",
            onChange: (checked) => {
                void options.onUpdatePreference(
                    "video_show_metadata",
                    checked,
                    "Updated video metadata bar preference."
                );
            },
            signal: scope.signal,
        });

        const audioAutoplayToggle = buildToggleControl(documentObject, ui, {
            description:
                "Start audio playback automatically when opening an audio file in Media viewer.",
            id: "settings-media-audio-autoplay",
            label: "Autoplay audio",
            onChange: (checked) => {
                void options.onUpdatePreference(
                    "audio_autoplay",
                    checked,
                    "Updated audio autoplay preference."
                );
            },
            signal: scope.signal,
        });
        const audioLoopToggle = buildToggleControl(documentObject, ui, {
            description: "Automatically restart audio files when playback reaches the end.",
            id: "settings-media-audio-loop",
            label: "Loop audio",
            onChange: (checked) => {
                void options.onUpdatePreference(
                    "audio_loop",
                    checked,
                    "Updated audio loop preference."
                );
            },
            signal: scope.signal,
        });
        const audioMutedToggle = buildToggleControl(documentObject, ui, {
            description: "Open audio files muted until unmuted in the player HUD.",
            id: "settings-media-audio-muted",
            label: "Mute audio by default",
            onChange: (checked) => {
                void options.onUpdatePreference(
                    "audio_muted",
                    checked,
                    "Updated default audio mute preference."
                );
            },
            signal: scope.signal,
        });
        const audioResumeToggle = buildToggleControl(documentObject, ui, {
            description:
                "Remember and resume playback positions across sessions for vault audio files.",
            id: "settings-media-audio-resume",
            label: "Resume playback position",
            onChange: (checked) => {
                void options.onUpdatePreference(
                    "audio_resume_position",
                    checked,
                    "Updated audio resume preference."
                );
            },
            signal: scope.signal,
        });
        const audioAutoAdvanceToggle = buildToggleControl(documentObject, ui, {
            description:
                "Advance automatically to the next sibling file when a non-looping audio track finishes.",
            id: "settings-media-audio-auto-advance",
            label: "Auto-advance to next sibling",
            onChange: (checked) => {
                void options.onUpdatePreference(
                    "audio_auto_advance",
                    checked,
                    "Updated audio auto-advance preference."
                );
            },
            signal: scope.signal,
        });
        const audioArtworkToggle = buildToggleControl(documentObject, ui, {
            description:
                "Display embedded cover images from MP3, FLAC, M4A, or Ogg audio files in the player stage when available.",
            id: "settings-media-audio-artwork",
            label: "Show embedded cover artwork",
            onChange: (checked) => {
                void options.onUpdatePreference(
                    "audio_show_embedded_artwork",
                    checked,
                    "Updated embedded audio artwork preference."
                );
            },
            signal: scope.signal,
        });
        const audioShowMetadataToggle = buildToggleControl(documentObject, ui, {
            description:
                "Show the bottom metadata bar by default when opening audio files in Media viewer.",
            id: "settings-media-audio-show-metadata",
            label: "Show metadata bar",
            onChange: (checked) => {
                void options.onUpdatePreference(
                    "audio_show_metadata",
                    checked,
                    "Updated audio metadata bar preference."
                );
            },
            signal: scope.signal,
        });

        const imageSection = buildSettingsSection(documentObject, ui, {
            children: [
                fitRow,
                backdropRow,
                wrapToggleWithScopeBadge(documentObject, ui, pixelatedToggle, "device"),
                wrapToggleWithScopeBadge(documentObject, ui, imageShowMetadataToggle, "vault_shared"),
            ],
            description: "Zoom, backdrop, and metadata bar defaults for images in Media viewer.",
            title: "Image viewer",
        });
        const videoSection = buildSettingsSection(documentObject, ui, {
            children: [
                wrapToggleWithScopeBadge(documentObject, ui, videoAutoplayToggle, "device"),
                wrapToggleWithScopeBadge(documentObject, ui, videoLoopToggle, "device"),
                wrapToggleWithScopeBadge(documentObject, ui, videoMutedToggle, "device"),
                wrapToggleWithScopeBadge(documentObject, ui, videoResumeToggle, "device"),
                wrapToggleWithScopeBadge(documentObject, ui, videoAutoAdvanceToggle, "device"),
                wrapToggleWithScopeBadge(
                    documentObject,
                    ui,
                    videoExitFullscreenOnEndToggle,
                    "device"
                ),
                wrapToggleWithScopeBadge(documentObject, ui, videoPauseOnBackgroundToggle, "device"),
                wrapToggleWithScopeBadge(documentObject, ui, videoShowMetadataToggle, "vault_shared"),
            ],
            description: "Playback, resume, navigation, and metadata bar defaults for videos.",
            title: "Video player",
        });
        const audioSection = buildSettingsSection(documentObject, ui, {
            children: [
                wrapToggleWithScopeBadge(documentObject, ui, audioAutoplayToggle, "device"),
                wrapToggleWithScopeBadge(documentObject, ui, audioLoopToggle, "device"),
                wrapToggleWithScopeBadge(documentObject, ui, audioMutedToggle, "device"),
                wrapToggleWithScopeBadge(documentObject, ui, audioResumeToggle, "device"),
                wrapToggleWithScopeBadge(documentObject, ui, audioAutoAdvanceToggle, "device"),
                wrapToggleWithScopeBadge(documentObject, ui, audioArtworkToggle, "device"),
                wrapToggleWithScopeBadge(documentObject, ui, audioShowMetadataToggle, "vault_shared"),
            ],
            description: "Playback, resume, navigation, and metadata bar defaults for audio files.",
            title: "Audio player",
        });

        root.append(imageSection, videoSection, audioSection);
        container.replaceChildren(root);

        const mountedElements = {
            audioArtworkToggle,
            audioAutoAdvanceToggle,
            audioAutoplayToggle,
            audioLoopToggle,
            audioMutedToggle,
            audioResumeToggle,
            audioShowMetadataToggle,
            backdropSelect,
            fitSelect,
            imageShowMetadataToggle,
            pixelatedToggle,
            videoAutoAdvanceToggle,
            videoAutoplayToggle,
            videoExitFullscreenOnEndToggle,
            videoLoopToggle,
            videoMutedToggle,
            videoPauseOnBackgroundToggle,
            videoResumeToggle,
            videoShowMetadataToggle,
        };
        activeElements = mountedElements;
        scope.add(() => {
            if (activeElements === mountedElements) {
                activeElements = null;
            }
        });

        syncTarget(mountedElements);
        return scope.dispose;
    };

    return { mount, sync };
}

/**
 * Builds one labeled select field row with device scope badge.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiApi> | null} ui Optional host UI kit.
 * @param {{ control: HTMLElement, description: string, id: string, title: string }} descriptor Row metadata.
 * @returns {HTMLElement}
 */
function buildPreferenceRow(documentObject, ui, descriptor) {
    const row = documentObject.createElement("div");
    row.className = "settings-row";

    const info = documentObject.createElement("div");
    info.className = "settings-row-info";
    const labelRow = documentObject.createElement("div");
    labelRow.className = "settings-label-row";
    const heading = documentObject.createElement("label");
    heading.className = "settings-label";
    heading.setAttribute("for", descriptor.id);
    heading.textContent = descriptor.title;
    labelRow.append(heading, buildScopeBadge(documentObject, ui, "device"));

    const note = documentObject.createElement("p");
    note.className = "muted-note";
    note.textContent = descriptor.description;
    info.append(labelRow, note);

    if (typeof ui?.components?.createField === "function") {
        const field = ui.components.createField(documentObject, {
            className: "app-media-settings-field-control",
            control: descriptor.control,
            id: descriptor.id,
            label: descriptor.title,
        });
        field.labelNode.hidden = true;
        row.append(info, field.root);
    } else {
        row.append(info, descriptor.control);
    }
    return row;
}

/**
 * Creates a settings scope badge (`"This device"` or `"Synced with vault"`) via `createBadge` or
 * safe fallback.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiApi> | null} ui Optional host UI kit.
 * @param {"device" | "vault_shared"} [scopeBucket] Storage scope bucket.
 * @returns {HTMLElement}
 */
function buildScopeBadge(documentObject, ui, scopeBucket = "device") {
    const label = SCOPE_BADGE_LABELS[scopeBucket] ?? SCOPE_BADGE_LABELS.device;
    if (typeof ui?.components?.createBadge === "function") {
        return ui.components.createBadge(documentObject, {
            attrs: { "data-settings-scope-badge": scopeBucket },
            className: "settings-scope-badge",
            label,
            tone: scopeBucket === "vault_shared" ? "accent" : "neutral",
        });
    }
    const badge = documentObject.createElement("span");
    badge.className = "settings-scope-badge";
    badge.setAttribute("data-settings-scope-badge", scopeBucket);
    badge.textContent = label;
    return badge;
}

/**
 * Builds a dropdown select via `createSelect` or safe fallback.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiApi> | null} ui Optional host UI kit.
 * @param {{ id: string, onChange: (value: string) => void, options: ReadonlyArray<{ label: string, value: string }>, signal?: AbortSignal | null, title: string }} config Select options.
 * @returns {HTMLSelectElement}
 */
function buildSelectControl(documentObject, ui, config) {
    if (typeof ui?.components?.createSelect === "function") {
        const select = ui.components.createSelect(documentObject, {
            ariaLabel: config.title,
            attrs: { id: config.id },
            className: "select-input",
            onChange: (value) => config.onChange(value),
            options: config.options,
            signal: config.signal ?? undefined,
            size: "sm",
        });
        select.id = config.id;
        return select;
    }
    const select = documentObject.createElement("select");
    select.id = config.id;
    select.className = "select-input";
    select.setAttribute("aria-label", config.title);
    for (const choice of config.options) {
        const opt = documentObject.createElement("option");
        opt.value = choice.value;
        opt.textContent = choice.label;
        select.appendChild(opt);
    }
    select.addEventListener("change", () => config.onChange(select.value), {
        signal: config.signal ?? undefined,
    });
    return select;
}

/**
 * Builds a titled settings section via `createSection` or safe fallback.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiApi> | null} ui Optional host UI kit.
 * @param {{ children: Array<HTMLElement>, description: string, title: string }} config Section metadata.
 * @returns {HTMLElement}
 */
function buildSettingsSection(documentObject, ui, config) {
    if (typeof ui?.components?.createSection === "function") {
        return ui.components.createSection(documentObject, {
            children: config.children,
            className: "app-media-settings-section",
            description: config.description,
            title: config.title,
        }).root;
    }
    const section = documentObject.createElement("section");
    section.className = "skit-section app-media-settings-section";
    const heading = documentObject.createElement("h3");
    heading.className = "skit-section-title";
    heading.textContent = config.title;
    const desc = documentObject.createElement("p");
    desc.className = "skit-section-description";
    desc.textContent = config.description;
    section.append(heading, desc, ...config.children);
    return section;
}

/**
 * Builds a `role="switch"` toggle via `createToggle` or matching fallback.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiApi> | null} ui Optional host UI kit.
 * @param {{ description: string, id: string, label: string, onChange: (checked: boolean) => void, signal?: AbortSignal | null }} config Toggle metadata.
 * @returns {UiToggleHandle}
 */
function buildToggleControl(documentObject, ui, config) {
    if (typeof ui?.components?.createToggle === "function") {
        const handle = ui.components.createToggle(documentObject, {
            ariaLabel: config.label,
            checked: false,
            description: config.description,
            label: config.label,
            onChange: (checked) => config.onChange(checked),
            signal: config.signal ?? undefined,
        });
        handle.button.id = config.id;
        return handle;
    }
    let checked = false;
    const root = documentObject.createElement("div");
    root.className = "skit-toggle-row";
    const info = documentObject.createElement("div");
    info.className = "skit-toggle-info";
    const label = documentObject.createElement("span");
    label.className = "skit-toggle-label";
    label.textContent = config.label;
    const desc = documentObject.createElement("span");
    desc.className = "skit-toggle-description";
    desc.textContent = config.description;
    info.append(label, desc);

    const button = documentObject.createElement("button");
    button.type = "button";
    button.id = config.id;
    button.className = "skit-toggle";
    button.setAttribute("role", "switch");
    button.setAttribute("aria-label", config.label);
    button.setAttribute("aria-checked", "false");
    const thumb = documentObject.createElement("span");
    thumb.className = "skit-toggle-thumb";
    button.appendChild(thumb);
    button.addEventListener(
        "click",
        () => {
            if (button.disabled) {
                return;
            }
            checked = !checked;
            button.setAttribute("aria-checked", String(checked));
            config.onChange(checked);
        },
        { signal: config.signal ?? undefined }
    );
    root.append(info, button);
    return {
        button,
        isChecked: () => checked,
        root,
        setChecked(next) {
            checked = Boolean(next);
            button.setAttribute("aria-checked", String(checked));
        },
        setDisabled(next) {
            button.disabled = Boolean(next);
        },
    };
}

/**
 * Creates a disposable mount scope backed by `ui.dom.createDisposableScope` when provided.
 * @param {Readonly<StratomiconUiApi> | null | undefined} ui Optional host UI kit.
 */
function createSettingsScope(ui) {
    if (typeof ui?.dom?.createDisposableScope === "function") {
        return ui.dom.createDisposableScope();
    }
    const controller = new AbortController();
    /** @type {Array<() => void>} */
    const disposers = [];
    const add = (disposer) => {
        if (typeof disposer === "function") {
            disposers.push(disposer);
        }
        return () => {};
    };
    return {
        add,
        dispose() {
            controller.abort();
            for (const runDisposer of [...disposers].reverse()) {
                runDisposer();
            }
            disposers.length = 0;
        },
        signal: controller.signal,
    };
}

/**
 * Attaches a settings scope badge beside a `createToggle` row inside `.settings-row`.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiApi> | null} ui Optional host UI kit.
 * @param {UiToggleHandle} toggleHandle Mounted toggle handle.
 * @param {"device" | "vault_shared"} [scopeBucket] Storage scope bucket.
 * @returns {HTMLDivElement}
 */
function wrapToggleWithScopeBadge(documentObject, ui, toggleHandle, scopeBucket = "device") {
    const row = documentObject.createElement("div");
    row.className = "settings-row app-media-settings-toggle-row";
    const infoNode = toggleHandle.root.querySelector?.(".skit-toggle-info");
    const labelNode = infoNode?.querySelector?.(".skit-toggle-label");
    if (infoNode && labelNode) {
        const header = documentObject.createElement("div");
        header.className = "settings-label-row";
        if (typeof infoNode.insertBefore === "function") {
            infoNode.insertBefore(header, labelNode);
            header.append(labelNode, buildScopeBadge(documentObject, ui, scopeBucket));
        } else {
            const descriptionNode = infoNode.querySelector?.(".skit-toggle-description") ?? null;
            header.append(labelNode, buildScopeBadge(documentObject, ui, scopeBucket));
            infoNode.replaceChildren(
                ...(descriptionNode !== null ? [header, descriptionNode] : [header])
            );
        }
    }
    row.appendChild(toggleHandle.root);
    return row;
}
