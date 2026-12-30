// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM Editor and Version History settings view builder and mount/sync controller
 * for the core `app-docs` plugin.
 */

import {
    MAX_EDITOR_TAB_WIDTH,
    MIN_EDITOR_TAB_WIDTH,
    normalizeTabWidth,
} from "./raw_editor_editing.js";

const BYTES_PER_MIB = 1024 * 1024;
const MAX_HISTORY_AGE_DAYS = 3650;
const MAX_HISTORY_ENTRIES = 1000;
const MAX_HISTORY_TOTAL_MIB = 2048;
const SETTINGS_SCOPE_BADGE_LABELS = Object.freeze({
    vault_local: "This vault (local)",
    vault_shared: "Synced with vault",
});
const WORKSPACE_SHORTCUT_ROWS = Object.freeze([
    ["Ctrl+O", "Open quick file switcher across all vault files"],
    ["Ctrl+N", "Create a new entity or instantiate a template"],
    ["Ctrl+Shift+N", "Open searchable New from template picker"],
    ["Ctrl+Z / Ctrl+Shift+Z", "Undo or redo structured document edits"],
    ["Ctrl+B / I / E / L", "Format bold, italic, inline code, or insert interlink"],
    ["Ctrl+Shift+X / H", "Format strikethrough or highlight"],
    ["Ctrl+Enter", "Commit active inline block edit"],
    ["F2", "Rename selected file or folder in the file tree"],
    ["Tab / Shift+Tab", "Indent or outdent in Raw edit mode"],
    ["Ctrl+S", "Save Raw .nom or plain text buffer"],
    ["Shift+Alt+F", "Format and indent Raw .nom source in place"],
    ["Alt+Z", "Toggle word wrap while focused in the Raw .nom editor"],
    ["Enter", "Auto-indent new lines and expand brace blocks in Raw mode"],
]);

/**
 * Builds the safe-DOM Editor and Version History settings pane owned by the `app-docs` Core plugin.
 * @param {Document} documentObject DOM factory.
 * @returns {{
 *   autoFormatCheckbox: HTMLInputElement,
 *   autoIndentCheckbox: HTMLInputElement,
 *   fragment: DocumentFragment,
 *   historyAgeDaysInput: HTMLInputElement,
 *   historyEnabledCheckbox: HTMLInputElement,
 *   historyMaxEntriesInput: HTMLInputElement,
 *   historyMaxTotalMbInput: HTMLInputElement,
 *   tabWidthSelect: HTMLSelectElement,
 *   wordWrapCheckbox: HTMLInputElement,
 * }}
 */
export function buildEditorSettingsDom(documentObject) {
    const fragment = documentObject.createDocumentFragment();
    const tabWidthRow = buildTabWidthSettingsRow(documentObject);
    const autoFormatRow = buildCheckboxSettingsRow(documentObject, {
        checkboxId: "settings-editor-auto-format",
        checkboxLabel: "Enabled",
        checked: true,
        description:
            "Automatically format and indent valid .nom source with the configured tab width when saving in Raw edit mode.",
        scopeBadge: "vault_shared",
        title: "Auto-format .nom on save",
    });
    const autoIndentRow = buildCheckboxSettingsRow(documentObject, {
        checkboxId: "settings-editor-auto-indent",
        checkboxLabel: "Enabled",
        checked: true,
        description:
            "Match line indentation on Enter, indent after opening braces, and outdent closing braces in Raw edit mode.",
        scopeBadge: "vault_shared",
        title: "Smart auto-indent",
    });
    const wordWrapRow = buildCheckboxSettingsRow(documentObject, {
        checkboxId: "settings-editor-word-wrap",
        checkboxLabel: "Enabled",
        checked: false,
        description:
            "Wrap long lines inside the Raw .nom editor with gutter continuation markers.",
        scopeBadge: "vault_shared",
        title: "Word wrap in Raw editor",
    });

    const historyHeadingRow = documentObject.createElement("div");
    historyHeadingRow.className = "settings-label-row";
    const historyHeading = documentObject.createElement("h3");
    historyHeading.className = "settings-sub-heading";
    historyHeading.textContent = "Version history";
    historyHeadingRow.append(
        historyHeading,
        buildSettingsScopeBadge(documentObject, "vault_local")
    );

    const historyEnabledRow = buildCheckboxSettingsRow(documentObject, {
        checkboxId: "settings-history-enabled",
        checkboxLabel: "Enabled",
        checked: true,
        description:
            "Capture pre-write snapshots in .stratomicon/history/ for restore and diff inspection.",
        title: "Document version history",
    });
    const historyMaxEntriesRow = buildNumberSettingsRow(documentObject, {
        description: "Maximum stored snapshots kept per document (1 to 1000).",
        inputId: "settings-history-max-entries",
        max: MAX_HISTORY_ENTRIES,
        min: 1,
        title: "Snapshots per document",
        value: 50,
    });
    const historyAgeDaysRow = buildNumberSettingsRow(documentObject, {
        description: "Maximum age in days before old snapshots are pruned (1 to 3650).",
        inputId: "settings-history-max-age-days",
        max: MAX_HISTORY_AGE_DAYS,
        min: 1,
        title: "Retention period (days)",
        value: 30,
    });
    const historyMaxTotalMbRow = buildNumberSettingsRow(documentObject, {
        description: "Maximum total vault history budget in MiB (1 to 2048).",
        inputId: "settings-history-max-total-mb",
        max: MAX_HISTORY_TOTAL_MIB,
        min: 1,
        title: "Total storage budget (MiB)",
        value: 100,
    });

    const shortcutsCard = buildShortcutsCard(documentObject);

    fragment.append(
        tabWidthRow.row,
        autoFormatRow.row,
        autoIndentRow.row,
        wordWrapRow.row,
        historyHeadingRow,
        historyEnabledRow.row,
        historyMaxEntriesRow.row,
        historyAgeDaysRow.row,
        historyMaxTotalMbRow.row,
        shortcutsCard
    );
    return {
        autoFormatCheckbox: autoFormatRow.checkbox,
        autoIndentCheckbox: autoIndentRow.checkbox,
        fragment,
        historyAgeDaysInput: historyAgeDaysRow.input,
        historyEnabledCheckbox: historyEnabledRow.checkbox,
        historyMaxEntriesInput: historyMaxEntriesRow.input,
        historyMaxTotalMbInput: historyMaxTotalMbRow.input,
        tabWidthSelect: tabWidthRow.tabWidthSelect,
        wordWrapCheckbox: wordWrapRow.checkbox,
    };
}

/**
 * Creates the mount and sync controller for the Editor and Version History settings section.
 * @param {{
 *   documentObject: Document,
 *   getEditorConfig: () => import("./raw_editor_editing.js").EditorConfig,
 *   getHistoryConfig?: () => { enabled: boolean, maxAgeDays: number, maxEntriesPerDocument: number, maxTotalBytes: number },
 *   onUpdateHistoryOption?: (key: string, value: boolean | number, successMessage: string) => Promise<void>,
 *   onUpdateOption: (key: string, value: boolean | number, successMessage: string) => Promise<void>,
 * }} options Controller dependencies.
 * @returns {{ mount: (container: HTMLElement) => () => void, sync: () => void, syncHistoryConfig: (nextConfig?: { enabled: boolean, maxAgeDays: number, maxEntriesPerDocument: number, maxTotalBytes: number }) => void }}
 */
export function createEditorSettingsController(options) {
    let settingsElements = null;

    const syncHistoryConfig = (explicitConfig) => {
        if (!settingsElements) {
            return;
        }
        const historyConfig = explicitConfig ?? options.getHistoryConfig?.();
        if (!historyConfig) {
            return;
        }
        settingsElements.historyEnabledCheckbox.checked = Boolean(historyConfig.enabled);
        settingsElements.historyMaxEntriesInput.value = String(
            historyConfig.maxEntriesPerDocument ?? 50
        );
        settingsElements.historyAgeDaysInput.value = String(historyConfig.maxAgeDays ?? 30);
        const totalMib = Math.max(
            1,
            Math.round((historyConfig.maxTotalBytes ?? 100 * BYTES_PER_MIB) / BYTES_PER_MIB)
        );
        settingsElements.historyMaxTotalMbInput.value = String(totalMib);
    };

    const sync = () => {
        if (!settingsElements) {
            return;
        }
        const editorConfig = options.getEditorConfig();
        settingsElements.tabWidthSelect.value = String(editorConfig.tabWidth);
        settingsElements.autoFormatCheckbox.checked = Boolean(editorConfig.autoFormat);
        settingsElements.autoIndentCheckbox.checked = Boolean(editorConfig.autoIndent);
        settingsElements.wordWrapCheckbox.checked = Boolean(editorConfig.wordWrap);
        syncHistoryConfig();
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

    return { mount, sync, syncHistoryConfig };
}

/**
 * Registers change listeners on the mounted Editor and Version History settings controls.
 * @param {Array<() => void>} disposers Listener disposer bucket.
 * @param {ReturnType<typeof buildEditorSettingsDom>} elements Mounted control references.
 * @param {{ onUpdateHistoryOption?: (key: string, value: boolean | number, successMessage: string) => Promise<void>, onUpdateOption: (key: string, value: boolean | number, successMessage: string) => Promise<void> }} callbacks Option persistence callbacks.
 */
function bindEditorSettingsListeners(disposers, elements, callbacks) {
    registerDomListener(disposers, elements.tabWidthSelect, "change", () => {
        const tabWidth = normalizeTabWidth(elements.tabWidthSelect.value);
        const unitLabel = tabWidth === 1 ? "space" : "spaces";
        void callbacks.onUpdateOption(
            "tab_width",
            tabWidth,
            `Set raw editor tab width to ${tabWidth} ${unitLabel}.`
        );
    });
    registerDomListener(disposers, elements.autoFormatCheckbox, "change", () => {
        const autoFormat = Boolean(elements.autoFormatCheckbox.checked);
        void callbacks.onUpdateOption(
            "auto_format",
            autoFormat,
            autoFormat
                ? "Enabled automatic .nom formatting on save."
                : "Disabled automatic .nom formatting on save."
        );
    });
    registerDomListener(disposers, elements.autoIndentCheckbox, "change", () => {
        const autoIndent = Boolean(elements.autoIndentCheckbox.checked);
        void callbacks.onUpdateOption(
            "auto_indent",
            autoIndent,
            autoIndent
                ? "Enabled smart auto-indent."
                : "Disabled smart auto-indent."
        );
    });
    registerDomListener(disposers, elements.wordWrapCheckbox, "change", () => {
        const wordWrap = Boolean(elements.wordWrapCheckbox.checked);
        void callbacks.onUpdateOption(
            "word_wrap",
            wordWrap,
            wordWrap
                ? "Enabled word wrap in Raw editor."
                : "Disabled word wrap in Raw editor."
        );
    });
    registerDomListener(disposers, elements.historyEnabledCheckbox, "change", () => {
        const enabled = Boolean(elements.historyEnabledCheckbox.checked);
        void callbacks.onUpdateHistoryOption?.(
            "enabled",
            enabled,
            enabled
                ? "Enabled document version history."
                : "Disabled document version history."
        );
    });
    registerDomListener(disposers, elements.historyMaxEntriesInput, "change", () => {
        const value = clampInteger(elements.historyMaxEntriesInput.value, 1, MAX_HISTORY_ENTRIES, 50);
        elements.historyMaxEntriesInput.value = String(value);
        void callbacks.onUpdateHistoryOption?.(
            "max_entries_per_document",
            value,
            `Set version history retention to ${value} snapshots per document.`
        );
    });
    registerDomListener(disposers, elements.historyAgeDaysInput, "change", () => {
        const value = clampInteger(elements.historyAgeDaysInput.value, 1, MAX_HISTORY_AGE_DAYS, 30);
        elements.historyAgeDaysInput.value = String(value);
        void callbacks.onUpdateHistoryOption?.(
            "max_age_days",
            value,
            `Set version history retention period to ${value} days.`
        );
    });
    registerDomListener(disposers, elements.historyMaxTotalMbInput, "change", () => {
        const mib = clampInteger(elements.historyMaxTotalMbInput.value, 1, MAX_HISTORY_TOTAL_MIB, 100);
        elements.historyMaxTotalMbInput.value = String(mib);
        void callbacks.onUpdateHistoryOption?.(
            "max_total_bytes",
            mib * BYTES_PER_MIB,
            `Set version history storage budget to ${mib} MiB.`
        );
    });
}

/**
 * Builds one checkbox toggle row inside the Editor settings pane.
 * @param {Document} documentObject DOM factory.
 * @param {{ checkboxId: string, checkboxLabel: string, checked: boolean, description: string, scopeBadge?: "vault_local" | "vault_shared" | null, title: string }} descriptor Row metadata.
 * @returns {{ checkbox: HTMLInputElement, row: HTMLDivElement }}
 */
function buildCheckboxSettingsRow(documentObject, descriptor) {
    const row = documentObject.createElement("div");
    row.className = "settings-row";

    const info = buildSettingsRowInfo(
        documentObject,
        descriptor.checkboxId,
        descriptor.title,
        descriptor.description,
        descriptor.scopeBadge ?? null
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
 * Builds one bounded numeric input row inside the Editor settings pane.
 * @param {Document} documentObject DOM factory.
 * @param {{ description: string, inputId: string, max: number, min: number, title: string, value: number }} descriptor Row metadata.
 * @returns {{ input: HTMLInputElement, row: HTMLDivElement }}
 */
function buildNumberSettingsRow(documentObject, descriptor) {
    const row = documentObject.createElement("div");
    row.className = "settings-row";

    const info = buildSettingsRowInfo(
        documentObject,
        descriptor.inputId,
        descriptor.title,
        descriptor.description
    );

    const input = documentObject.createElement("input");
    input.id = descriptor.inputId;
    input.type = "number";
    input.className = "text-input settings-number-input";
    input.dataset.nomPlainInput = "true";
    input.min = String(descriptor.min);
    input.max = String(descriptor.max);
    input.value = String(descriptor.value);
    input.setAttribute("aria-label", descriptor.title);

    row.append(info, input);
    return { input, row };
}

/**
 * Builds the label and explanatory text column for a settings row.
 * @param {Document} documentObject DOM factory.
 * @param {string} controlId Target form control ID.
 * @param {string} labelText Label text.
 * @param {string} noteText Explanatory description text.
 * @param {"vault_local" | "vault_shared" | null} [scopeBadge] Optional storage-scope badge.
 * @returns {HTMLDivElement}
 */
function buildSettingsRowInfo(
    documentObject,
    controlId,
    labelText,
    noteText,
    scopeBadge = null
) {
    const info = documentObject.createElement("div");
    info.className = "settings-row-info";

    const label = documentObject.createElement("label");
    label.className = "settings-label";
    label.setAttribute("for", controlId);
    label.textContent = labelText;

    const note = documentObject.createElement("p");
    note.className = "muted-note";
    note.textContent = noteText;

    if (scopeBadge !== null) {
        const labelRow = documentObject.createElement("div");
        labelRow.className = "settings-label-row";
        labelRow.append(label, buildSettingsScopeBadge(documentObject, scopeBadge));
        info.append(labelRow, note);
    } else {
        info.append(label, note);
    }

    return info;
}

/**
 * Builds one Sentence-case storage-scope badge sibling element for Editor or Version History controls.
 * @param {Document} documentObject DOM factory.
 * @param {"vault_local" | "vault_shared"} scope Storage scope token.
 * @returns {HTMLSpanElement}
 */
function buildSettingsScopeBadge(documentObject, scope) {
    const badge = documentObject.createElement("span");
    badge.className = "settings-scope-badge";
    badge.setAttribute("data-settings-scope-badge", scope);
    badge.textContent = SETTINGS_SCOPE_BADGE_LABELS[scope];
    return badge;
}

/**
 * Builds a concise read-only keyboard shortcut reference card for Documents and Raw Edit modes.
 * @param {Document} documentObject DOM factory.
 * @returns {HTMLDivElement}
 */
function buildShortcutsCard(documentObject) {
    const card = documentObject.createElement("div");
    card.className = "editor-shortcuts-card";

    const heading = documentObject.createElement("div");
    heading.className = "settings-label";
    heading.textContent = "Keyboard shortcuts";
    card.appendChild(heading);

    const list = documentObject.createElement("div");
    list.className = "editor-shortcuts-list";
    for (const [shortcut, description] of WORKSPACE_SHORTCUT_ROWS) {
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
        "Number of spaces inserted by Tab and used when formatting .nom files.",
        "vault_shared"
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
 * Parses and clamps a numeric settings value into `[min, max]`.
 * @param {unknown} rawValue Input string or number.
 * @param {number} min Minimum allowed integer.
 * @param {number} max Maximum allowed integer.
 * @param {number} fallback Fallback default.
 * @returns {number}
 */
function clampInteger(rawValue, min, max, fallback) {
    const parsed = Number.parseInt(String(rawValue ?? ""), 10);
    if (!Number.isFinite(parsed)) {
        return fallback;
    }
    return Math.min(max, Math.max(min, parsed));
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
