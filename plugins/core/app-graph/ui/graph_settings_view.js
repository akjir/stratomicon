// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM `Settings -> Link graph` view controller persisting device-local `app-graph`
 * default mode, local hop depth, color grouping, and display preferences in `config.nom`.
 */

import {
    MAX_LOCAL_HOPS,
    MIN_LOCAL_HOPS,
    normalizeGraphPreferences,
} from "./graph_model.js";

/** @type {ReadonlyArray<readonly [string, string]>} */
const MODE_OPTIONS = Object.freeze([
    ["global", "Global vault graph"],
    ["local", "Local neighborhood"],
]);

/** @type {ReadonlyArray<readonly [string, string]>} */
const COLOR_BY_OPTIONS = Object.freeze([
    ["directive", "Directive"],
    ["tag", "Tag"],
    ["folder", "Folder"],
    ["custom", "Custom groups"],
]);

/** @type {ReadonlyArray<readonly [string, string]>} */
const HOP_OPTIONS = Object.freeze(
    Array.from({ length: MAX_LOCAL_HOPS - MIN_LOCAL_HOPS + 1 }, (_, index) => {
        const hops = MIN_LOCAL_HOPS + index;
        return /** @type {const} */ ([String(hops), hops === 1 ? "1 hop" : `${hops} hops`]);
    })
);

/**
 * Creates the mount and sync controller for the `Settings -> Link graph` section.
 * @param {{
 *   documentObject: Document,
 *   getPreferences: () => import("./graph_model.js").GraphPreferences,
 *   onOpenGraph: () => void,
 *   onUpdatePreference: (key: string, value: boolean | number | string, message: string) => Promise<void>,
 * }} options Controller dependencies.
 * @returns {{ mount: (container: HTMLElement) => () => void, sync: () => void }}
 */
export function createGraphSettingsController(options) {
    /**
     * @type {{
     *   colorBySelect: HTMLSelectElement,
     *   hopsSelect: HTMLSelectElement,
     *   modeSelect: HTMLSelectElement,
     *   openButton: HTMLButtonElement,
     *   showArrowsCheckbox: HTMLInputElement,
     *   showLabelsCheckbox: HTMLInputElement,
     *   showOrphansCheckbox: HTMLInputElement,
     *   showStubsCheckbox: HTMLInputElement,
     * } | null}
     */
    let activeElements = null;

    const syncTarget = (elements) => {
        if (!elements) {
            return;
        }
        const preferences = normalizeGraphPreferences(options.getPreferences());
        elements.modeSelect.value = preferences.defaultMode;
        elements.hopsSelect.value = String(preferences.defaultLocalHops);
        elements.colorBySelect.value = preferences.colorBy;
        elements.showOrphansCheckbox.checked = preferences.showOrphans;
        elements.showStubsCheckbox.checked = preferences.showStubs;
        elements.showArrowsCheckbox.checked = preferences.showArrows;
        elements.showLabelsCheckbox.checked = preferences.showLabels;
    };

    const sync = () => {
        syncTarget(activeElements);
    };

    const mount = (container) => {
        /** @type {Array<() => void>} */
        const disposers = [];
        const documentObject = options.documentObject;
        const root = documentObject.createElement("div");
        root.className = "app-graph-settings-root";

        const modeRow = buildSelectRow(documentObject, {
            description: "Initial graph mode when opening a new Link graph window.",
            id: "settings-graph-default-mode",
            options: MODE_OPTIONS,
            title: "Default graph mode",
        });
        const hopsRow = buildSelectRow(documentObject, {
            description: "Default undirected hop distance used in Local neighborhood mode.",
            id: "settings-graph-default-hops",
            options: HOP_OPTIONS,
            title: "Default local hop depth",
        });
        const colorByRow = buildSelectRow(documentObject, {
            description: "Default node color grouping strategy for new Link graph windows.",
            id: "settings-graph-color-by",
            options: COLOR_BY_OPTIONS,
            title: "Default color grouping",
        });
        const orphansRow = buildCheckboxRow(documentObject, {
            description: "Include documents with zero resolved inter-document links by default.",
            id: "settings-graph-show-orphans",
            title: "Show orphans by default",
        });
        const stubsRow = buildCheckboxRow(documentObject, {
            description: "Include canonical stub documents (block count is 0) by default.",
            id: "settings-graph-show-stubs",
            title: "Show stubs by default",
        });
        const arrowsRow = buildCheckboxRow(documentObject, {
            description: "Draw directional arrowheads on link edges by default.",
            id: "settings-graph-show-arrows",
            title: "Show directional arrows by default",
        });
        const labelsRow = buildCheckboxRow(documentObject, {
            description: "Display decluttered node title labels on the graph canvas by default.",
            id: "settings-graph-show-labels",
            title: "Show node labels by default",
        });
        const footerRow = buildFooterRow(documentObject);

        root.append(
            modeRow.row,
            hopsRow.row,
            colorByRow.row,
            orphansRow.row,
            stubsRow.row,
            arrowsRow.row,
            labelsRow.row,
            footerRow.row
        );
        container.replaceChildren(root);

        const mountedElements = {
            colorBySelect: colorByRow.select,
            hopsSelect: hopsRow.select,
            modeSelect: modeRow.select,
            openButton: footerRow.openButton,
            showArrowsCheckbox: arrowsRow.checkbox,
            showLabelsCheckbox: labelsRow.checkbox,
            showOrphansCheckbox: orphansRow.checkbox,
            showStubsCheckbox: stubsRow.checkbox,
        };
        activeElements = mountedElements;

        registerListener(disposers, mountedElements.modeSelect, "change", () => {
            void options.onUpdatePreference(
                "default_mode",
                mountedElements.modeSelect.value,
                "Updated default link graph mode."
            );
        });
        registerListener(disposers, mountedElements.hopsSelect, "change", () => {
            void options.onUpdatePreference(
                "default_local_hops",
                Number(mountedElements.hopsSelect.value),
                "Updated default local hop depth."
            );
        });
        registerListener(disposers, mountedElements.colorBySelect, "change", () => {
            void options.onUpdatePreference(
                "color_by",
                mountedElements.colorBySelect.value,
                "Updated default graph color grouping."
            );
        });
        registerListener(disposers, mountedElements.showOrphansCheckbox, "change", () => {
            void options.onUpdatePreference(
                "show_orphans",
                mountedElements.showOrphansCheckbox.checked,
                "Updated default orphan visibility."
            );
        });
        registerListener(disposers, mountedElements.showStubsCheckbox, "change", () => {
            void options.onUpdatePreference(
                "show_stubs",
                mountedElements.showStubsCheckbox.checked,
                "Updated default stub visibility."
            );
        });
        registerListener(disposers, mountedElements.showArrowsCheckbox, "change", () => {
            void options.onUpdatePreference(
                "show_arrows",
                mountedElements.showArrowsCheckbox.checked,
                "Updated default directional arrows setting."
            );
        });
        registerListener(disposers, mountedElements.showLabelsCheckbox, "change", () => {
            void options.onUpdatePreference(
                "show_labels",
                mountedElements.showLabelsCheckbox.checked,
                "Updated default node labels setting."
            );
        });
        registerListener(disposers, mountedElements.openButton, "click", () => {
            options.onOpenGraph();
        });

        syncTarget(mountedElements);
        return () => {
            if (activeElements === mountedElements) {
                activeElements = null;
            }
            for (const runDisposer of disposers) {
                runDisposer();
            }
            disposers.length = 0;
        };
    };

    return { mount, sync };
}

/**
 * Builds one checkbox preference row inside `Settings -> Link graph`.
 * @param {Document} documentObject DOM factory.
 * @param {{ description: string, id: string, title: string }} descriptor Row metadata.
 * @returns {{ checkbox: HTMLInputElement, row: HTMLDivElement }}
 */
function buildCheckboxRow(documentObject, descriptor) {
    const row = buildSettingsRowShell(documentObject, descriptor.title, descriptor.description);
    const checkbox = documentObject.createElement("input");
    checkbox.type = "checkbox";
    checkbox.id = descriptor.id;
    checkbox.setAttribute("aria-label", descriptor.title);
    row.appendChild(checkbox);
    return { checkbox, row };
}

/**
 * Builds the launcher footer row inside `Settings -> Link graph`.
 * @param {Document} documentObject DOM factory.
 * @returns {{ openButton: HTMLButtonElement, row: HTMLDivElement }}
 */
function buildFooterRow(documentObject) {
    const row = buildSettingsRowShell(
        documentObject,
        "Link graph workspace",
        "Open a new interactive Link graph window for the active vault."
    );
    const openButton = documentObject.createElement("button");
    openButton.type = "button";
    openButton.className = "btn btn-sm";
    openButton.textContent = "Open Link graph";
    row.appendChild(openButton);
    return { openButton, row };
}

/**
 * Builds one `<select>` preference row inside `Settings -> Link graph`.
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
 * Builds the shared two-column settings row wrapper.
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
 * @param {Array<() => void>} disposers Disposer array.
 * @param {EventTarget} target Event target.
 * @param {string} eventType Event name.
 * @param {(event: Event) => void} listener Event callback.
 */
function registerListener(disposers, target, eventType, listener) {
    target.addEventListener(eventType, listener);
    disposers.push(() => target.removeEventListener(eventType, listener));
}
