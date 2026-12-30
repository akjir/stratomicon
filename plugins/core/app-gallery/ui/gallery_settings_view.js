// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM `Settings -> Gallery` view controller persisting device-local `app-gallery`
 * grid size and default import folder preferences in `config.nom`.
 */

import {
    DEFAULT_GALLERY_PREFERENCES,
    normalizeGalleryPreferences,
    normalizeImportFolder,
} from "./gallery_model.js";

/** @type {ReadonlyArray<readonly [string, string]>} */
const GRID_SIZE_OPTIONS = Object.freeze([
    ["small", "Small"],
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
 *   ui?: Readonly<StratomiconUiApi> | null,
 * }} options Controller dependencies.
 * @returns {{ mount: (container: HTMLElement) => () => void, sync: () => void }}
 */
export function createGallerySettingsController(options) {
    /** @type {{ gridSizeSelect: HTMLSelectElement, importFolderInput: HTMLInputElement, openButton: HTMLButtonElement } | null} */
    let activeElements = null;

    const syncTarget = (targetElements) => {
        if (!targetElements) {
            return;
        }
        const preferences = normalizeGalleryPreferences(options.getPreferences());
        targetElements.gridSizeSelect.value = preferences.galleryGridSize;
        if (targetElements.importFolderInput.value !== preferences.importFolder) {
            targetElements.importFolderInput.value = preferences.importFolder;
        }
    };

    const sync = () => {
        syncTarget(activeElements);
    };

    const mount = (container) => {
        const scope = createSettingsScope(options.ui);
        const documentObject = options.documentObject;
        const root = documentObject.createElement("div");
        root.className = "app-gallery-settings-root";

        const gridSizeRow = buildSelectRow(documentObject, {
            description: "Thumbnail card size used in the Gallery grid.",
            id: "settings-gallery-grid-size",
            options: GRID_SIZE_OPTIONS,
            title: "Gallery grid size",
        });
        const importRow = buildTextRow(documentObject, {
            description:
                "Default vault folder for pasted or imported images when no folder is selected. Leave empty for vault root.",
            id: "settings-gallery-import-folder",
            placeholder: DEFAULT_GALLERY_PREFERENCES.importFolder,
            title: "Default import folder",
        });
        const actionRow = buildFooterRow(documentObject);

        root.append(gridSizeRow.row, importRow.row, actionRow.row);
        container.replaceChildren(root);

        const mountedElements = {
            gridSizeSelect: gridSizeRow.select,
            importFolderInput: importRow.input,
            openButton: actionRow.openButton,
        };
        activeElements = mountedElements;
        scope.add(() => {
            if (activeElements === mountedElements) {
                activeElements = null;
            }
        });

        scope.on(mountedElements.gridSizeSelect, "change", () => {
            void options.onUpdatePreference(
                "gallery_grid_size",
                mountedElements.gridSizeSelect.value,
                "Updated gallery grid size."
            );
        });
        scope.on(mountedElements.importFolderInput, "change", () => {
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
        scope.on(mountedElements.openButton, "click", () => {
            options.onOpenGallery();
        });

        syncTarget(mountedElements);
        return scope.dispose;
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
    openButton.className = "btn btn-xs";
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

    const info = documentObject.createElement("div");
    info.className = "settings-row-info";

    const heading = documentObject.createElement("div");
    heading.className = "settings-label";
    heading.textContent = title;

    const note = documentObject.createElement("p");
    note.className = "muted-note";
    note.textContent = description;

    info.append(heading, note);
    row.appendChild(info);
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
