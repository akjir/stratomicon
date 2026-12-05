// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM Editor settings view builder and mount/sync controller for the core `app-base` plugin.
 */

import {
    MAX_EDITOR_TAB_WIDTH,
    MIN_EDITOR_TAB_WIDTH,
    normalizeTabWidth,
} from "./raw_editor_editing.js";

const EDITOR_SHORTCUT_ROWS = Object.freeze([
    ["Tab / Shift+Tab", "Indent or outdent using configured space width"],
    ["Ctrl+S", "Save raw .nom source (and auto-format when enabled)"],
    ["Shift+Alt+F", "Format and indent raw .nom source in place"],
    ["Enter", "Auto-indent new lines and expand brace blocks"],
]);

/**
 * Builds the safe-DOM Editor settings pane owned by the `app-base` Core plugin.
 * @param {Document} documentObject DOM factory.
 * @returns {{ autoFormatCheckbox: HTMLInputElement, autoIndentCheckbox: HTMLInputElement, fragment: DocumentFragment, tabWidthSelect: HTMLSelectElement }}
 */
export function buildEditorSettingsDom(documentObject) {
    const fragment = documentObject.createDocumentFragment();
    const tabWidthRow = buildTabWidthSettingsRow(documentObject);
    const autoFormatRow = buildCheckboxSettingsRow(documentObject, {
        checkboxId: "settings-editor-auto-format",
        checkboxLabel: "Enabled",
        checked: true,
        description:
            "Automatically format and indent valid .nom source with the configured tab width when saving in Raw Edit mode (saved in config.nom).",
        title: "Auto-format .nom on save",
    });
    const autoIndentRow = buildCheckboxSettingsRow(documentObject, {
        checkboxId: "settings-editor-auto-indent",
        checkboxLabel: "Enabled",
        checked: true,
        description:
            "Match line indentation on Enter, indent after opening braces, and outdent closing braces in Raw Edit mode (saved in config.nom).",
        title: "Smart auto-indent",
    });
    const shortcutsCard = buildShortcutsCard(documentObject);

    fragment.append(tabWidthRow.row, autoFormatRow.row, autoIndentRow.row, shortcutsCard);
    return {
        autoFormatCheckbox: autoFormatRow.checkbox,
        autoIndentCheckbox: autoIndentRow.checkbox,
        fragment,
        tabWidthSelect: tabWidthRow.tabWidthSelect,
    };
}

/**
 * Creates the mount and sync controller for the Editor settings section.
 * @param {{ documentObject: Document, getEditorConfig: () => import("./raw_editor_editing.js").EditorConfig, onUpdateOption: (key: string, value: boolean | number, successMessage: string) => Promise<void> }} options Controller dependencies.
 * @returns {{ mount: (container: HTMLElement) => () => void, sync: () => void }}
 */
export function createEditorSettingsController(options) {
    let settingsElements = null;

    const sync = () => {
        if (!settingsElements) {
            return;
        }
        const editorConfig = options.getEditorConfig();
        settingsElements.tabWidthSelect.value = String(editorConfig.tabWidth);
        settingsElements.autoFormatCheckbox.checked = Boolean(editorConfig.autoFormat);
        settingsElements.autoIndentCheckbox.checked = Boolean(editorConfig.autoIndent);
    };

    const mount = (container) => {
        const disposers = [];
        const elements = buildEditorSettingsDom(options.documentObject);
        container.replaceChildren(elements.fragment);
        settingsElements = elements;

        bindEditorSettingsListeners(disposers, elements, options);
        sync();

        return () => {
            settingsElements = null;
            disposeListenerList(disposers);
        };
    };

    return { mount, sync };
}

/**
 * Registers change listeners on the mounted Editor settings controls.
 * @param {Array<() => void>} disposers Listener disposer bucket.
 * @param {{ autoFormatCheckbox: HTMLInputElement, autoIndentCheckbox: HTMLInputElement, tabWidthSelect: HTMLSelectElement }} elements Mounted control references.
 * @param {{ onUpdateOption: (key: string, value: boolean | number, successMessage: string) => Promise<void> }} callbacks Option persistence callback.
 */
function bindEditorSettingsListeners(disposers, elements, callbacks) {
    registerDomListener(disposers, elements.tabWidthSelect, "change", () => {
        const tabWidth = normalizeTabWidth(elements.tabWidthSelect.value);
        const unitLabel = tabWidth === 1 ? "space" : "spaces";
        void callbacks.onUpdateOption(
            "tab_width",
            tabWidth,
            `Set raw editor tab width to ${tabWidth} ${unitLabel} in config.nom.`
        );
    });
    registerDomListener(disposers, elements.autoFormatCheckbox, "change", () => {
        const autoFormat = Boolean(elements.autoFormatCheckbox.checked);
        void callbacks.onUpdateOption(
            "auto_format",
            autoFormat,
            autoFormat
                ? "Enabled automatic .nom formatting on save in config.nom."
                : "Disabled automatic .nom formatting on save in config.nom."
        );
    });
    registerDomListener(disposers, elements.autoIndentCheckbox, "change", () => {
        const autoIndent = Boolean(elements.autoIndentCheckbox.checked);
        void callbacks.onUpdateOption(
            "auto_indent",
            autoIndent,
            autoIndent
                ? "Enabled smart auto-indent in config.nom."
                : "Disabled smart auto-indent in config.nom."
        );
    });
}

/**
 * Builds one checkbox toggle row inside the Editor settings pane.
 * @param {Document} documentObject DOM factory.
 * @param {{ checkboxId: string, checkboxLabel: string, checked: boolean, description: string, title: string }} descriptor Row metadata.
 * @returns {{ checkbox: HTMLInputElement, row: HTMLDivElement }}
 */
function buildCheckboxSettingsRow(documentObject, descriptor) {
    const row = documentObject.createElement("div");
    row.className = "settings-row";

    const info = buildSettingsRowInfo(
        documentObject,
        descriptor.checkboxId,
        descriptor.title,
        descriptor.description
    );
    const toggle = documentObject.createElement("label");
    toggle.className = "settings-checkbox-toggle";
    toggle.setAttribute("for", descriptor.checkboxId);

    const checkbox = documentObject.createElement("input");
    checkbox.id = descriptor.checkboxId;
    checkbox.type = "checkbox";
    if (descriptor.checked) {
        checkbox.checked = true;
    }

    const toggleText = documentObject.createElement("span");
    toggleText.textContent = descriptor.checkboxLabel;
    toggle.append(checkbox, toggleText);
    row.append(info, toggle);

    return { checkbox, row };
}

/**
 * Builds the label and explanatory text column for a settings row.
 * @param {Document} documentObject DOM factory.
 * @param {string} controlId Target form control ID.
 * @param {string} labelText Label text.
 * @param {string} noteText Explanatory description text.
 * @returns {HTMLDivElement}
 */
function buildSettingsRowInfo(documentObject, controlId, labelText, noteText) {
    const info = documentObject.createElement("div");
    info.className = "settings-row-info";

    const label = documentObject.createElement("label");
    label.className = "settings-label";
    label.setAttribute("for", controlId);
    label.textContent = labelText;

    const note = documentObject.createElement("p");
    note.className = "muted-note";
    note.textContent = noteText;
    info.append(label, note);

    return info;
}

/**
 * Builds a concise read-only keyboard shortcut reference card for Raw Edit mode.
 * @param {Document} documentObject DOM factory.
 * @returns {HTMLDivElement}
 */
function buildShortcutsCard(documentObject) {
    const card = documentObject.createElement("div");
    card.className = "editor-shortcuts-card";

    const heading = documentObject.createElement("div");
    heading.className = "settings-label";
    heading.textContent = "Raw edit shortcuts";
    card.appendChild(heading);

    const list = documentObject.createElement("div");
    list.className = "editor-shortcuts-list";
    for (const [shortcut, description] of EDITOR_SHORTCUT_ROWS) {
        const row = documentObject.createElement("div");
        row.className = "editor-shortcut-row";

        const badge = documentObject.createElement("kbd");
        badge.className = "shortcut-badge";
        badge.textContent = shortcut;

        const detail = documentObject.createElement("span");
        detail.className = "muted-note";
        detail.textContent = description;

        row.append(badge, detail);
        list.appendChild(row);
    }
    card.appendChild(list);
    return card;
}

/**
 * Builds the Tab width selector row (`1` to `8` spaces) inside the Editor settings pane.
 * @param {Document} documentObject DOM factory.
 * @returns {{ row: HTMLDivElement, tabWidthSelect: HTMLSelectElement }}
 */
function buildTabWidthSettingsRow(documentObject) {
    const row = documentObject.createElement("div");
    row.className = "settings-row";

    const info = buildSettingsRowInfo(
        documentObject,
        "settings-editor-tab-width",
        "Tab width",
        "Number of spaces inserted by Tab and used when formatting .nom files (saved in config.nom)."
    );

    const tabWidthSelect = documentObject.createElement("select");
    tabWidthSelect.id = "settings-editor-tab-width";
    tabWidthSelect.className = "select-input settings-select";
    tabWidthSelect.setAttribute("aria-label", "Tab width");
    for (let spaces = MIN_EDITOR_TAB_WIDTH; spaces <= MAX_EDITOR_TAB_WIDTH; spaces += 1) {
        const option = documentObject.createElement("option");
        option.value = String(spaces);
        option.textContent = spaces === 1 ? "1 space" : `${spaces} spaces`;
        tabWidthSelect.appendChild(option);
    }
    row.append(info, tabWidthSelect);

    return { row, tabWidthSelect };
}

/**
 * Invokes and clears all listener disposers recorded during mount.
 * @param {Array<() => void>} disposers Recorded disposer callbacks.
 */
function disposeListenerList(disposers) {
    for (const disposeListener of disposers) {
        disposeListener();
    }
    disposers.length = 0;
}

/**
 * Registers a DOM event listener and records its cleanup callback in `disposers`.
 * @param {Array<() => void>} disposers Disposer collection.
 * @param {EventTarget | null | undefined} target Target element.
 * @param {string} eventName DOM event name.
 * @param {(event: Event) => void} handler Event callback.
 */
function registerDomListener(disposers, target, eventName, handler) {
    if (target && typeof target.addEventListener === "function") {
        target.addEventListener(eventName, handler);
        disposers.push(() => target.removeEventListener(eventName, handler));
    }
}
