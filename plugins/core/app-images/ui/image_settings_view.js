// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM `Settings -> Images` view controller persisting device-local `app-images` viewer
 * preferences in `config.nom`.
 */

import { normalizeImagePreferences } from "./image_model.js";

/** @type {ReadonlyArray<readonly [string, string]>} */
const BACKDROP_OPTIONS = Object.freeze([
    ["theme", "Theme surface"],
    ["checkerboard", "Checkerboard"],
    ["dark", "Dark"],
    ["light", "Light"],
]);

/** @type {ReadonlyArray<readonly [string, string]>} */
const FIT_MODE_OPTIONS = Object.freeze([
    ["fit", "Fit to window"],
    ["width", "Fit width"],
    ["actual", "Actual size (100%)"],
]);

/**
 * Creates the mount and sync controller for the viewer-only `Settings -> Images` section.
 * @param {{
 *   documentObject: Document,
 *   getPreferences: () => import("./image_model.js").ImagePreferences,
 *   onUpdatePreference: (key: string, value: string | boolean, message: string) => Promise<void>,
 *   ui?: Readonly<StratomiconUiApi> | null,
 * }} options Controller dependencies.
 * @returns {{ mount: (container: HTMLElement) => () => void, sync: () => void }}
 */
export function createImagesSettingsController(options) {
    /** @type {{ backdropSelect: HTMLSelectElement, fitSelect: HTMLSelectElement, pixelatedCheckbox: HTMLInputElement, videoAutoplayCheckbox: HTMLInputElement, videoLoopCheckbox: HTMLInputElement, videoMutedCheckbox: HTMLInputElement } | null} */
    let activeElements = null;

    const syncTarget = (targetElements) => {
        if (!targetElements) {
            return;
        }
        const preferences = normalizeImagePreferences(options.getPreferences());
        targetElements.fitSelect.value = preferences.defaultFitMode;
        targetElements.backdropSelect.value = preferences.defaultBackdrop;
        targetElements.pixelatedCheckbox.checked = preferences.pixelatedRendering;
        targetElements.videoAutoplayCheckbox.checked = preferences.videoAutoplay;
        targetElements.videoLoopCheckbox.checked = preferences.videoLoop;
        targetElements.videoMutedCheckbox.checked = preferences.videoMuted;
    };

    const sync = () => {
        syncTarget(activeElements);
    };

    const mount = (container) => {
        const scope = createSettingsScope(options.ui);
        const documentObject = options.documentObject;
        const root = documentObject.createElement("div");
        root.className = "app-images-settings-root";

        const fitRow = buildSelectRow(documentObject, {
            description: "Initial zoom preset used when opening images in the Image viewer.",
            id: "settings-images-default-fit",
            options: FIT_MODE_OPTIONS,
            title: "Default zoom mode",
        });
        const backdropRow = buildSelectRow(documentObject, {
            description: "Default background behind transparent images.",
            id: "settings-images-default-backdrop",
            options: BACKDROP_OPTIONS,
            title: "Default backdrop",
        });
        const pixelatedRow = buildCheckboxRow(documentObject, {
            checkboxId: "settings-images-pixelated",
            checkboxLabel: "Use crisp nearest-neighbor scaling above 100%",
            description: "Preserves sharp pixel edges when inspecting sprites or UI screenshots.",
            title: "Pixelated zoom rendering",
        });
        const videoAutoplayRow = buildCheckboxRow(documentObject, {
            checkboxId: "settings-images-video-autoplay",
            checkboxLabel: "Start video playback automatically when opening a video",
            description: "Applies to the dedicated viewer window when opening supported videos.",
            title: "Autoplay videos",
        });
        const videoLoopRow = buildCheckboxRow(documentObject, {
            checkboxId: "settings-images-video-loop",
            checkboxLabel: "Loop video playback continuously",
            description: "Automatically restarts videos when playback reaches the end.",
            title: "Loop videos",
        });
        const videoMutedRow = buildCheckboxRow(documentObject, {
            checkboxId: "settings-images-video-muted",
            checkboxLabel: "Start videos muted by default",
            description: "Opens videos with audio muted until unmuted in the viewer controls.",
            title: "Mute videos by default",
        });

        root.append(
            fitRow.row,
            backdropRow.row,
            pixelatedRow.row,
            videoAutoplayRow.row,
            videoLoopRow.row,
            videoMutedRow.row
        );
        container.replaceChildren(root);

        const mountedElements = {
            backdropSelect: backdropRow.select,
            fitSelect: fitRow.select,
            pixelatedCheckbox: pixelatedRow.checkbox,
            videoAutoplayCheckbox: videoAutoplayRow.checkbox,
            videoLoopCheckbox: videoLoopRow.checkbox,
            videoMutedCheckbox: videoMutedRow.checkbox,
        };
        activeElements = mountedElements;
        scope.add(() => {
            if (activeElements === mountedElements) {
                activeElements = null;
            }
        });

        scope.on(mountedElements.fitSelect, "change", () => {
            void options.onUpdatePreference(
                "default_fit_mode",
                mountedElements.fitSelect.value,
                "Updated default image zoom mode."
            );
        });
        scope.on(mountedElements.backdropSelect, "change", () => {
            void options.onUpdatePreference(
                "default_backdrop",
                mountedElements.backdropSelect.value,
                "Updated default image backdrop."
            );
        });
        scope.on(mountedElements.pixelatedCheckbox, "change", () => {
            void options.onUpdatePreference(
                "pixelated_rendering",
                Boolean(mountedElements.pixelatedCheckbox.checked),
                "Updated pixelated zoom preference."
            );
        });
        scope.on(mountedElements.videoAutoplayCheckbox, "change", () => {
            void options.onUpdatePreference(
                "video_autoplay",
                Boolean(mountedElements.videoAutoplayCheckbox.checked),
                "Updated video autoplay preference."
            );
        });
        scope.on(mountedElements.videoLoopCheckbox, "change", () => {
            void options.onUpdatePreference(
                "video_loop",
                Boolean(mountedElements.videoLoopCheckbox.checked),
                "Updated video loop preference."
            );
        });
        scope.on(mountedElements.videoMutedCheckbox, "change", () => {
            void options.onUpdatePreference(
                "video_muted",
                Boolean(mountedElements.videoMutedCheckbox.checked),
                "Updated default video mute preference."
            );
        });

        syncTarget(mountedElements);
        return scope.dispose;
    };

    return { mount, sync };
}

/**
 * Builds one checkbox preference row inside `Settings -> Images`.
 * @param {Document} documentObject DOM factory.
 * @param {{ checkboxId: string, checkboxLabel: string, description: string, title: string }} descriptor Row metadata.
 * @returns {{ checkbox: HTMLInputElement, row: HTMLDivElement }}
 */
function buildCheckboxRow(documentObject, descriptor) {
    const row = buildSettingsRowShell(documentObject, descriptor.title, descriptor.description);
    const control = documentObject.createElement("label");
    control.className = "settings-checkbox-toggle";
    control.setAttribute("for", descriptor.checkboxId);

    const checkbox = documentObject.createElement("input");
    checkbox.type = "checkbox";
    checkbox.id = descriptor.checkboxId;

    const labelText = documentObject.createElement("span");
    labelText.textContent = descriptor.checkboxLabel;

    control.append(checkbox, labelText);
    row.appendChild(control);
    return { checkbox, row };
}

/**
 * Builds one dropdown preference row inside `Settings -> Images`.
 * @param {Document} documentObject DOM factory.
 * @param {{ description: string, id: string, options: ReadonlyArray<readonly [string, string]>, title: string }} descriptor Row metadata.
 * @returns {{ row: HTMLDivElement, select: HTMLSelectElement }}
 */
function buildSelectRow(documentObject, descriptor) {
    const row = buildSettingsRowShell(documentObject, descriptor.title, descriptor.description);
    const select = documentObject.createElement("select");
    select.id = descriptor.id;
    select.className = "select-input";
    select.setAttribute("aria-label", descriptor.title);
    for (const [value, label] of descriptor.options) {
        const optionElement = documentObject.createElement("option");
        optionElement.value = value;
        optionElement.textContent = label;
        select.appendChild(optionElement);
    }
    row.appendChild(select);
    return { row, select };
}

/**
 * Builds the shared two-column settings row wrapper with title, device scope badge, and description.
 * @param {Document} documentObject DOM factory.
 * @param {string} title Row heading.
 * @param {string} description Concise explanation text.
 * @returns {HTMLDivElement}
 */
function buildSettingsRowShell(documentObject, title, description) {
    const row = documentObject.createElement("div");
    row.className = "settings-row";

    const info = documentObject.createElement("div");
    info.className = "settings-row-info";

    const labelRow = documentObject.createElement("div");
    labelRow.className = "settings-label-row";

    const heading = documentObject.createElement("div");
    heading.className = "settings-label";
    heading.textContent = title;

    const scopeBadge = documentObject.createElement("span");
    scopeBadge.className = "settings-scope-badge";
    scopeBadge.setAttribute("data-settings-scope-badge", "device");
    scopeBadge.textContent = "This device";

    labelRow.append(heading, scopeBadge);

    const note = documentObject.createElement("p");
    note.className = "muted-note";
    note.textContent = description;

    info.append(labelRow, note);
    row.appendChild(info);
    return row;
}

/**
 * Creates a disposable mount scope backed by `ui.dom.createDisposableScope` when provided,
 * falling back to a minimal local scope for standalone unit-test harnesses.
 * @param {Readonly<StratomiconUiApi> | null | undefined} ui Optional host UI kit.
 */
function createSettingsScope(ui) {
    if (typeof ui?.dom?.createDisposableScope === "function") {
        return ui.dom.createDisposableScope();
    }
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
            for (const runDisposer of [...disposers].reverse()) {
                runDisposer();
            }
            disposers.length = 0;
        },
        on(target, eventType, listener) {
            target?.addEventListener?.(eventType, listener);
            return add(() => target?.removeEventListener?.(eventType, listener));
        },
    };
}
