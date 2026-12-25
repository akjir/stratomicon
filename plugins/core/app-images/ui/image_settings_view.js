// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM `Settings -> Images` view controller persisting `app-images` viewer, gallery,
 * and import preferences in `config.nom`.
 */

import {
    DEFAULT_IMAGE_PREFERENCES,
    normalizeImagePreferences,
    normalizeImportFolder,
} from "./image_model.js";

/** @type {ReadonlyArray<readonly [string, string]>} */
const BACKDROP_OPTIONS = Object.freeze([
    ["theme", "Theme surface"],
    ["checkerboard", "Checkerboard"],
    ["dark", "Dark"],
    ["light", "Light"],
]);

/** @type {ReadonlyArray<readonly [string, string]>} */
const DENSITY_OPTIONS = Object.freeze([
    ["compact", "Compact"],
    ["medium", "Medium"],
    ["large", "Large"],
]);

/** @type {ReadonlyArray<readonly [string, string]>} */
const FIT_MODE_OPTIONS = Object.freeze([
    ["fit", "Fit to window"],
    ["width", "Fit width"],
    ["actual", "Actual size (100%)"],
]);

/**
 * Creates the mount and sync controller for the `Settings -> Images` section.
 * @param {{
 *   documentObject: Document,
 *   getPreferences: () => import("./image_model.js").ImagePreferences,
 *   onInvalidInput?: (message: string) => void,
 *   onOpenImages: () => void,
 *   onUpdatePreference: (key: string, value: string | boolean, message: string) => Promise<void>,
 * }} options Controller dependencies.
 * @returns {{ mount: (container: HTMLElement) => () => void, sync: () => void }}
 */
export function createImagesSettingsController(options) {
    /** @type {{ backdropSelect: HTMLSelectElement, densitySelect: HTMLSelectElement, fitSelect: HTMLSelectElement, importFolderInput: HTMLInputElement, openButton: HTMLButtonElement, pixelatedCheckbox: HTMLInputElement } | null} */
    let activeElements = null;

    const syncTarget = (targetElements) => {
        if (!targetElements) {
            return;
        }
        const preferences = normalizeImagePreferences(options.getPreferences());
        targetElements.fitSelect.value = preferences.defaultFitMode;
        targetElements.backdropSelect.value = preferences.defaultBackdrop;
        targetElements.densitySelect.value = preferences.galleryDensity;
        targetElements.pixelatedCheckbox.checked = preferences.pixelatedRendering;
        if (targetElements.importFolderInput.value !== preferences.importFolder) {
            targetElements.importFolderInput.value = preferences.importFolder;
        }
    };

    const sync = () => {
        syncTarget(activeElements);
    };

    const mount = (container) => {
        /** @type {Array<() => void>} */
        const disposers = [];
        const documentObject = options.documentObject;
        const root = documentObject.createElement("div");
        root.className = "app-images-settings-root";

        const fitRow = buildSelectRow(documentObject, {
            description: "Initial zoom preset used when opening images in the viewer or lightbox.",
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
        const densityRow = buildSelectRow(documentObject, {
            description: "Thumbnail card size used in the Images gallery grid.",
            id: "settings-images-gallery-density",
            options: DENSITY_OPTIONS,
            title: "Gallery grid density",
        });
        const pixelatedRow = buildCheckboxRow(documentObject, {
            checkboxId: "settings-images-pixelated",
            checkboxLabel: "Use crisp nearest-neighbor scaling above 100%",
            description: "Preserves sharp pixel edges when inspecting sprites or UI screenshots.",
            title: "Pixelated zoom rendering",
        });
        const importRow = buildTextRow(documentObject, {
            description:
                "Default vault folder for pasted or imported images when no folder is selected. Leave empty for vault root.",
            id: "settings-images-import-folder",
            placeholder: DEFAULT_IMAGE_PREFERENCES.importFolder,
            title: "Default import folder",
        });
        const actionRow = buildFooterRow(documentObject);

        root.append(
            fitRow.row,
            backdropRow.row,
            densityRow.row,
            pixelatedRow.row,
            importRow.row,
            actionRow.row
        );
        container.replaceChildren(root);

        const mountedElements = {
            backdropSelect: backdropRow.select,
            densitySelect: densityRow.select,
            fitSelect: fitRow.select,
            importFolderInput: importRow.input,
            openButton: actionRow.openButton,
            pixelatedCheckbox: pixelatedRow.checkbox,
        };
        activeElements = mountedElements;

        registerListener(disposers, mountedElements.fitSelect, "change", () => {
            void options.onUpdatePreference(
                "default_fit_mode",
                mountedElements.fitSelect.value,
                "Updated default image zoom mode."
            );
        });
        registerListener(disposers, mountedElements.backdropSelect, "change", () => {
            void options.onUpdatePreference(
                "default_backdrop",
                mountedElements.backdropSelect.value,
                "Updated default image backdrop."
            );
        });
        registerListener(disposers, mountedElements.densitySelect, "change", () => {
            void options.onUpdatePreference(
                "gallery_density",
                mountedElements.densitySelect.value,
                "Updated gallery grid density."
            );
        });
        registerListener(disposers, mountedElements.pixelatedCheckbox, "change", () => {
            void options.onUpdatePreference(
                "pixelated_rendering",
                Boolean(mountedElements.pixelatedCheckbox.checked),
                "Updated pixelated zoom preference."
            );
        });
        registerListener(disposers, mountedElements.importFolderInput, "change", () => {
            const normalized = normalizeImportFolder(mountedElements.importFolderInput.value, null);
            if (normalized === null) {
                const current = normalizeImagePreferences(options.getPreferences()).importFolder;
                mountedElements.importFolderInput.value = current;
                options.onInvalidInput?.("Enter a valid vault-relative folder path without '..' or invalid characters.");
                return;
            }
            mountedElements.importFolderInput.value = normalized;
            void options.onUpdatePreference(
                "import_folder",
                normalized,
                "Updated default image import folder."
            );
        });
        registerListener(disposers, mountedElements.openButton, "click", () => {
            options.onOpenImages();
        });

        syncTarget(mountedElements);
        return () => {
            if (activeElements === mountedElements) {
                activeElements = null;
            }
            for (const dispose of disposers) {
                dispose();
            }
            disposers.length = 0;
        };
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
    control.className = "settings-checkbox-label";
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
 * Builds the action footer row with an `Open Images` launcher button.
 * @param {Document} documentObject DOM factory.
 * @returns {{ openButton: HTMLButtonElement, row: HTMLDivElement }}
 */
function buildFooterRow(documentObject) {
    const row = buildSettingsRowShell(
        documentObject,
        "Images workspace",
        "Open a gallery window to browse, filter, import, and inspect vault images."
    );
    const openButton = documentObject.createElement("button");
    openButton.type = "button";
    openButton.className = "btn btn-sm";
    openButton.textContent = "Open Images";
    row.appendChild(openButton);
    return { openButton, row };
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
 * Builds the shared two-column settings row wrapper with title and description.
 * @param {Document} documentObject DOM factory.
 * @param {string} title Row heading.
 * @param {string} description Concise explanation text.
 * @returns {HTMLDivElement}
 */
function buildSettingsRowShell(documentObject, title, description) {
    const row = documentObject.createElement("div");
    row.className = "settings-row";

    const copy = documentObject.createElement("div");
    copy.className = "settings-row-copy";

    const heading = documentObject.createElement("div");
    heading.className = "settings-row-title";
    heading.textContent = title;

    const note = documentObject.createElement("p");
    note.className = "settings-row-desc";
    note.textContent = description;

    copy.append(heading, note);
    row.appendChild(copy);
    return row;
}

/**
 * Builds one text input preference row inside `Settings -> Images`.
 * @param {Document} documentObject DOM factory.
 * @param {{ description: string, id: string, placeholder: string, title: string }} descriptor Row metadata.
 * @returns {{ input: HTMLInputElement, row: HTMLDivElement }}
 */
function buildTextRow(documentObject, descriptor) {
    const row = buildSettingsRowShell(documentObject, descriptor.title, descriptor.description);
    const input = documentObject.createElement("input");
    input.type = "text";
    input.id = descriptor.id;
    input.className = "text-input app-images-settings-input";
    input.placeholder = descriptor.placeholder;
    input.setAttribute("aria-label", descriptor.title);
    row.appendChild(input);
    return { input, row };
}

/**
 * Attaches a DOM event listener and records its disposer.
 * @param {Array<() => void>} disposers Disposer list.
 * @param {EventTarget} target Event target.
 * @param {string} eventType Event name.
 * @param {(event: Event) => void} listener Event callback.
 */
function registerListener(disposers, target, eventType, listener) {
    target.addEventListener(eventType, listener);
    disposers.push(() => target.removeEventListener(eventType, listener));
}
