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
 * }} options Controller dependencies.
 * @returns {{ mount: (container: HTMLElement) => () => void, sync: () => void }}
 */
export function createImagesSettingsController(options) {
    /** @type {{ backdropSelect: HTMLSelectElement, fitSelect: HTMLSelectElement, pixelatedCheckbox: HTMLInputElement } | null} */
    let activeElements = null;

    const syncTarget = (targetElements) => {
        if (!targetElements) {
            return;
        }
        const preferences = normalizeImagePreferences(options.getPreferences());
        targetElements.fitSelect.value = preferences.defaultFitMode;
        targetElements.backdropSelect.value = preferences.defaultBackdrop;
        targetElements.pixelatedCheckbox.checked = preferences.pixelatedRendering;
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

        root.append(fitRow.row, backdropRow.row, pixelatedRow.row);
        container.replaceChildren(root);

        const mountedElements = {
            backdropSelect: backdropRow.select,
            fitSelect: fitRow.select,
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
        registerListener(disposers, mountedElements.pixelatedCheckbox, "change", () => {
            void options.onUpdatePreference(
                "pixelated_rendering",
                Boolean(mountedElements.pixelatedCheckbox.checked),
                "Updated pixelated zoom preference."
            );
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
