// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM `Settings -> Gallery` view controller persisting device-local `app-gallery`
 * grid density and default import folder preferences in `config.nom`.
 */

import {
    DEFAULT_GALLERY_PREFERENCES,
    normalizeGalleryPreferences,
    normalizeImportFolder,
} from "./gallery_model.js";

/** @type {ReadonlyArray<readonly [string, string]>} */
const DENSITY_OPTIONS = Object.freeze([
    ["compact", "Compact"],
    ["medium", "Medium"],
    ["large", "Large"],
]);

/**
 * Creates the mount and sync controller for the `Settings -> Gallery` section.
 * @param {{
 *   documentObject: Document,
 *   getPreferences: () => import("./gallery_model.js").GalleryPreferences,
 *   onInvalidInput?: (message: string) => void,
 *   onOpenGallery: () => void,
 *   onUpdatePreference: (key: string, value: string, message: string) => Promise<void>,
 * }} options Controller dependencies.
 * @returns {{ mount: (container: HTMLElement) => () => void, sync: () => void }}
 */
export function createGallerySettingsController(options) {
    /** @type {{ densitySelect: HTMLSelectElement, importFolderInput: HTMLInputElement, openButton: HTMLButtonElement } | null} */
    let activeElements = null;

    const syncTarget = (targetElements) => {
        if (!targetElements) {
            return;
        }
        const preferences = normalizeGalleryPreferences(options.getPreferences());
        targetElements.densitySelect.value = preferences.galleryDensity;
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
        root.className = "app-gallery-settings-root";

        const densityRow = buildSelectRow(documentObject, {
            description: "Thumbnail card size used in the Gallery grid.",
            id: "settings-gallery-density",
            options: DENSITY_OPTIONS,
            title: "Gallery grid density",
        });
        const importRow = buildTextRow(documentObject, {
            description:
                "Default vault folder for pasted or imported images when no folder is selected. Leave empty for vault root.",
            id: "settings-gallery-import-folder",
            placeholder: DEFAULT_GALLERY_PREFERENCES.importFolder,
            title: "Default import folder",
        });
        const actionRow = buildFooterRow(documentObject);

        root.append(densityRow.row, importRow.row, actionRow.row);
        container.replaceChildren(root);

        const mountedElements = {
            densitySelect: densityRow.select,
            importFolderInput: importRow.input,
            openButton: actionRow.openButton,
        };
        activeElements = mountedElements;

        registerListener(disposers, mountedElements.densitySelect, "change", () => {
            void options.onUpdatePreference(
                "gallery_density",
                mountedElements.densitySelect.value,
                "Updated gallery grid density."
            );
        });
        registerListener(disposers, mountedElements.importFolderInput, "change", () => {
            const normalized = normalizeImportFolder(mountedElements.importFolderInput.value, null);
            if (normalized === null) {
                const current = normalizeGalleryPreferences(options.getPreferences()).importFolder;
                mountedElements.importFolderInput.value = current;
                options.onInvalidInput?.(
                    "Enter a valid vault-relative folder path without '..' or invalid characters."
                );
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
            options.onOpenGallery();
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
 * Builds the action footer row with an `Open Gallery` launcher button.
 * @param {Document} documentObject DOM factory.
 * @returns {{ openButton: HTMLButtonElement, row: HTMLDivElement }}
 */
function buildFooterRow(documentObject) {
    const row = buildSettingsRowShell(
        documentObject,
        "Gallery workspace",
        "Open the vault image gallery to browse, filter, organize, and import images."
    );
    const openButton = documentObject.createElement("button");
    openButton.type = "button";
    openButton.className = "btn btn-sm";
    openButton.textContent = "Open Gallery";
    row.appendChild(openButton);
    return { openButton, row };
}

/**
 * Builds one dropdown preference row inside `Settings -> Gallery`.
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
 * Builds one text input preference row inside `Settings -> Gallery`.
 * @param {Document} documentObject DOM factory.
 * @param {{ description: string, id: string, placeholder: string, title: string }} descriptor Row metadata.
 * @returns {{ input: HTMLInputElement, row: HTMLDivElement }}
 */
function buildTextRow(documentObject, descriptor) {
    const row = buildSettingsRowShell(documentObject, descriptor.title, descriptor.description);
    const input = documentObject.createElement("input");
    input.type = "text";
    input.id = descriptor.id;
    input.className = "text-input app-gallery-settings-input";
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
