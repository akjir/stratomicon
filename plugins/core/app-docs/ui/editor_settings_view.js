// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM Editor and Version History settings view builder and mount/sync controller
 * for the core `app-docs` plugin, built on `context.ui.components` (`createSection`,
 * `createToggle`, `createField`, `createInput`, `createSelect`, `createBadge`) with
 * graceful standalone fallback.
 */

import { DEFAULT_HISTORY_CONFIG } from "./app_docs_runtime.js";
import {
    MAX_EDITOR_TAB_WIDTH,
    MIN_EDITOR_TAB_WIDTH,
    normalizeTabWidth,
} from "./raw_editor_editing.js";

const BYTES_PER_MIB = 1024 * 1024;
const DEFAULT_HISTORY_TOTAL_MIB = Math.max(
    1,
    Math.round(DEFAULT_HISTORY_CONFIG.maxTotalBytes / BYTES_PER_MIB)
);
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
 * @typedef {HTMLButtonElement & { checked: boolean }} SettingsToggleControl
 * @typedef {{
 *   autoFormatCheckbox: SettingsToggleControl | HTMLInputElement,
 *   autoIndentCheckbox: SettingsToggleControl | HTMLInputElement,
 *   fragment: DocumentFragment,
 *   historyAgeDaysInput: HTMLInputElement,
 *   historyEnabledCheckbox: SettingsToggleControl | HTMLInputElement,
 *   historyMaxEntriesInput: HTMLInputElement,
 *   historyMaxTotalMbInput: HTMLInputElement,
 *   tabWidthSelect: HTMLSelectElement,
 *   wordWrapCheckbox: SettingsToggleControl | HTMLInputElement,
 * }} EditorSettingsDom
 */

/**
 * Builds the safe-DOM Editor and Version History settings pane owned by the `app-docs` Core plugin.
 * Uses `ui.components` (`createSection`, `createToggle`, `createField`, `createInput`,
 * `createSelect`, `createBadge`) when provided, preserving all control IDs, scope badges, and test hooks.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiApi> | null} [ui] Optional host `STRAT-UI` kit.
 * @returns {EditorSettingsDom}
 */
export function buildEditorSettingsDom(documentObject, ui = null) {
    const components = ui?.components ?? null;
    const fragment = documentObject.createDocumentFragment();

    const tabWidthRow = buildTabWidthSettingsRow(documentObject, components);
    const autoFormatRow = buildToggleSettingsRow(documentObject, components, {
        checkboxId: "settings-editor-auto-format",
        checkboxLabel: "Enabled",
        checked: true,
        description:
            "Automatically format and indent valid .nom source with the configured tab width when saving in Raw edit mode.",
        scopeBadge: "vault_shared",
        title: "Auto-format .nom on save",
    });
    const autoIndentRow = buildToggleSettingsRow(documentObject, components, {
        checkboxId: "settings-editor-auto-indent",
        checkboxLabel: "Enabled",
        checked: true,
        description:
            "Match line indentation on Enter, indent after opening braces, and outdent closing braces in Raw edit mode.",
        scopeBadge: "vault_shared",
        title: "Smart auto-indent",
    });
    const wordWrapRow = buildToggleSettingsRow(documentObject, components, {
        checkboxId: "settings-editor-word-wrap",
        checkboxLabel: "Enabled",
        checked: false,
        description:
            "Wrap long lines inside the Raw .nom editor with gutter continuation markers.",
        scopeBadge: "vault_shared",
        title: "Word wrap in Raw editor",
    });

    const editorSection = buildSettingsSection(documentObject, components, {
        children: [tabWidthRow.row, autoFormatRow.row, autoIndentRow.row, wordWrapRow.row],
        className: "settings-section-editor",
    });

    const historyEnabledRow = buildToggleSettingsRow(documentObject, components, {
        checkboxId: "settings-history-enabled",
        checkboxLabel: "Enabled",
        checked: DEFAULT_HISTORY_CONFIG.enabled,
        description:
            "Capture pre-write snapshots in .stratomicon/history/ for restore and diff inspection.",
        title: "Document version history",
    });
    const historyMaxEntriesRow = buildNumberSettingsRow(documentObject, components, {
        description: "Maximum stored snapshots kept per document (1 to 1000).",
        inputId: "settings-history-max-entries",
        max: MAX_HISTORY_ENTRIES,
        min: 1,
        title: "Snapshots per document",
        value: DEFAULT_HISTORY_CONFIG.maxEntriesPerDocument,
    });
    const historyAgeDaysRow = buildNumberSettingsRow(documentObject, components, {
        description: "Maximum age in days before old snapshots are pruned (1 to 3650).",
        inputId: "settings-history-max-age-days",
        max: MAX_HISTORY_AGE_DAYS,
        min: 1,
        title: "Retention period (days)",
        value: DEFAULT_HISTORY_CONFIG.maxAgeDays,
    });
    const historyMaxTotalMbRow = buildNumberSettingsRow(documentObject, components, {
        description: "Maximum total vault history budget in MiB (1 to 2048).",
        inputId: "settings-history-max-total-mb",
        max: MAX_HISTORY_TOTAL_MIB,
        min: 1,
        title: "Total storage budget (MiB)",
        value: DEFAULT_HISTORY_TOTAL_MIB,
    });

    const historySection = buildSettingsSection(documentObject, components, {
        children: [
            historyEnabledRow.row,
            historyMaxEntriesRow.row,
            historyAgeDaysRow.row,
            historyMaxTotalMbRow.row,
        ],
        className: "settings-section-history",
        scopeBadge: "vault_local",
        title: "Version history",
    });

    const shortcutsCard = buildShortcutsCard(documentObject, components);

    fragment.append(editorSection, historySection, shortcutsCard);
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
 *   ui?: Readonly<StratomiconUiApi> | null,
 * }} options Controller dependencies.
 * @returns {{ mount: (container: HTMLElement) => () => void, sync: () => void, syncHistoryConfig: (nextConfig?: { enabled: boolean, maxAgeDays: number, maxEntriesPerDocument: number, maxTotalBytes: number }) => void }}
 */
export function createEditorSettingsController(options) {
    /** @type {EditorSettingsDom | null} */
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
            historyConfig.maxEntriesPerDocument ?? DEFAULT_HISTORY_CONFIG.maxEntriesPerDocument
        );
        settingsElements.historyAgeDaysInput.value = String(
            historyConfig.maxAgeDays ?? DEFAULT_HISTORY_CONFIG.maxAgeDays
        );
        const totalMib = Math.max(
            1,
            Math.round(
                (historyConfig.maxTotalBytes ?? DEFAULT_HISTORY_CONFIG.maxTotalBytes) /
                    BYTES_PER_MIB
            )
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
        /** @type {Array<() => void>} */
        const disposers = [];
        const elements = buildEditorSettingsDom(options.documentObject, options.ui ?? null);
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
 * @param {EditorSettingsDom} elements Mounted control references.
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
            autoIndent ? "Enabled smart auto-indent." : "Disabled smart auto-indent."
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
        const value = clampInteger(
            elements.historyMaxEntriesInput.value,
            1,
            MAX_HISTORY_ENTRIES,
            DEFAULT_HISTORY_CONFIG.maxEntriesPerDocument
        );
        elements.historyMaxEntriesInput.value = String(value);
        void callbacks.onUpdateHistoryOption?.(
            "max_entries_per_document",
            value,
            `Set version history retention to ${value} snapshots per document.`
        );
    });
    registerDomListener(disposers, elements.historyAgeDaysInput, "change", () => {
        const value = clampInteger(
            elements.historyAgeDaysInput.value,
            1,
            MAX_HISTORY_AGE_DAYS,
            DEFAULT_HISTORY_CONFIG.maxAgeDays
        );
        elements.historyAgeDaysInput.value = String(value);
        void callbacks.onUpdateHistoryOption?.(
            "max_age_days",
            value,
            `Set version history retention period to ${value} days.`
        );
    });
    registerDomListener(disposers, elements.historyMaxTotalMbInput, "change", () => {
        const mib = clampInteger(
            elements.historyMaxTotalMbInput.value,
            1,
            MAX_HISTORY_TOTAL_MIB,
            DEFAULT_HISTORY_TOTAL_MIB
        );
        elements.historyMaxTotalMbInput.value = String(mib);
        void callbacks.onUpdateHistoryOption?.(
            "max_total_bytes",
            mib * BYTES_PER_MIB,
            `Set version history storage budget to ${mib} MiB.`
        );
    });
}

/**
 * Builds one bounded numeric input row using `ui.components.createInput` + `createField` when available.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiApi["components"]> | null} components Optional UI kit component builders.
 * @param {{ description: string, inputId: string, max: number, min: number, title: string, value: number }} descriptor Row metadata.
 * @returns {{ input: HTMLInputElement, row: HTMLElement }}
 */
function buildNumberSettingsRow(documentObject, components, descriptor) {
    let input;
    if (typeof components?.createInput === "function") {
        input = components.createInput(documentObject, {
            ariaLabel: descriptor.title,
            attrs: {
                "data-nom-plain-input": "true",
                id: descriptor.inputId,
                max: String(descriptor.max),
                min: String(descriptor.min),
            },
            className: "text-input settings-number-input",
            type: "number",
            value: String(descriptor.value),
        });
    } else {
        input = documentObject.createElement("input");
        input.id = descriptor.inputId;
        input.type = "number";
        input.className = "text-input settings-number-input";
        input.dataset.nomPlainInput = "true";
        input.min = String(descriptor.min);
        input.max = String(descriptor.max);
        input.value = String(descriptor.value);
        input.setAttribute("aria-label", descriptor.title);
    }

    const row = buildSettingsFieldRow(documentObject, components, {
        control: input,
        controlId: descriptor.inputId,
        description: descriptor.description,
        scopeBadge: null,
        title: descriptor.title,
    });
    return { input, row };
}

/**
 * Builds one two-column settings field row backed by `ui.components.createField` when available,
 * preserving `<label for="...">`, `.settings-scope-badge`, and explanatory hint text.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiApi["components"]> | null} components Optional UI kit component builders.
 * @param {{ control: HTMLElement, controlId: string, description: string, preserveControlId?: boolean, scopeBadge: "vault_local" | "vault_shared" | null, title: string }} spec Row specification.
 * @returns {HTMLElement}
 */
function buildSettingsFieldRow(documentObject, components, spec) {
    if (typeof components?.createField === "function") {
        const field = components.createField(documentObject, {
            className: "settings-row settings-ui-field",
            control: spec.control,
            hint: spec.description,
            id: spec.preserveControlId ? undefined : spec.controlId,
            label: spec.title,
        });
        field.labelNode.setAttribute("for", spec.controlId);
        field.labelNode.classList.add("settings-label");
        const info = documentObject.createElement("div");
        info.className = "settings-row-info";
        if (spec.scopeBadge !== null) {
            const labelRow = documentObject.createElement("div");
            labelRow.className = "settings-label-row";
            labelRow.append(
                field.labelNode,
                buildSettingsScopeBadge(documentObject, components, spec.scopeBadge)
            );
            info.appendChild(labelRow);
        } else {
            info.appendChild(field.labelNode);
        }
        const hintNode = field.root.querySelector(".skit-field-hint");
        if (hintNode !== null) {
            hintNode.classList.add("muted-note");
            info.appendChild(hintNode);
        }
        field.root.replaceChildren(info, spec.control, field.errorNode);
        return field.root;
    }

    const row = documentObject.createElement("div");
    row.className = "settings-row";

    const info = documentObject.createElement("div");
    info.className = "settings-row-info";

    const label = documentObject.createElement("label");
    label.className = "settings-label";
    label.setAttribute("for", spec.controlId);
    label.textContent = spec.title;

    const note = documentObject.createElement("p");
    note.className = "muted-note";
    note.textContent = spec.description;

    if (spec.scopeBadge !== null) {
        const labelRow = documentObject.createElement("div");
        labelRow.className = "settings-label-row";
        labelRow.append(
            label,
            buildSettingsScopeBadge(documentObject, components, spec.scopeBadge)
        );
        info.append(labelRow, note);
    } else {
        info.append(label, note);
    }

    row.append(info, spec.control);
    return row;
}

/**
 * Builds one Sentence-case storage-scope badge via `ui.components.createBadge` when available.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiApi["components"]> | null} components Optional UI kit component builders.
 * @param {"vault_local" | "vault_shared"} scope Storage scope token.
 * @returns {HTMLElement}
 */
function buildSettingsScopeBadge(documentObject, components, scope) {
    const label = SETTINGS_SCOPE_BADGE_LABELS[scope];
    if (typeof components?.createBadge === "function") {
        return components.createBadge(documentObject, {
            attrs: { "data-settings-scope-badge": scope },
            className: "settings-scope-badge",
            label,
            tone: scope === "vault_shared" ? "accent" : "neutral",
        });
    }
    const badge = documentObject.createElement("span");
    badge.className = "settings-scope-badge";
    badge.setAttribute("data-settings-scope-badge", scope);
    badge.textContent = label;
    return badge;
}

/**
 * Wraps a logical settings group using `ui.components.createSection` when available.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiApi["components"]> | null} components Optional UI kit component builders.
 * @param {{ children: Array<HTMLElement>, className: string, scopeBadge?: "vault_local" | "vault_shared" | null, title?: string }} spec Section descriptor.
 * @returns {HTMLElement}
 */
function buildSettingsSection(documentObject, components, spec) {
    const badge =
        spec.scopeBadge != null
            ? buildSettingsScopeBadge(documentObject, components, spec.scopeBadge)
            : null;
    if (typeof components?.createSection === "function") {
        const section = components.createSection(documentObject, {
            actions: badge,
            children: spec.children,
            className: `settings-section ${spec.className}`,
            title: spec.title,
        });
        if (typeof spec.title === "string" && spec.title.length > 0) {
            section.headerNode.classList.add("settings-label-row");
            const heading = section.headerNode.querySelector("h3");
            if (heading !== null) {
                heading.classList.add("settings-sub-heading");
            }
        } else {
            section.headerNode.hidden = true;
        }
        return section.root;
    }

    const wrapper = documentObject.createElement("div");
    wrapper.className = `settings-section ${spec.className}`;
    if (typeof spec.title === "string" && spec.title.length > 0) {
        const headingRow = documentObject.createElement("div");
        headingRow.className = "settings-label-row";
        const heading = documentObject.createElement("h3");
        heading.className = "settings-sub-heading";
        heading.textContent = spec.title;
        headingRow.appendChild(heading);
        if (badge !== null) {
            headingRow.appendChild(badge);
        }
        wrapper.appendChild(headingRow);
    }
    for (const child of spec.children) {
        wrapper.appendChild(child);
    }
    return wrapper;
}

/**
 * Builds a concise read-only keyboard shortcut reference card for Documents and Raw Edit modes.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiApi["components"]> | null} components Optional UI kit component builders.
 * @returns {HTMLElement}
 */
function buildShortcutsCard(documentObject, components) {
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

    if (typeof components?.createSection === "function") {
        const section = components.createSection(documentObject, {
            children: [list],
            className: "editor-shortcuts-card",
            title: "Keyboard shortcuts",
        });
        const heading = section.headerNode.querySelector("h3");
        if (heading !== null) {
            heading.classList.add("settings-label");
        }
        return section.root;
    }

    const card = documentObject.createElement("div");
    card.className = "editor-shortcuts-card";

    const heading = documentObject.createElement("div");
    heading.className = "settings-label";
    heading.textContent = "Keyboard shortcuts";
    card.append(heading, list);
    return card;
}

/**
 * Builds the Tab width selector row (`1` to `8` spaces) via `ui.components.createSelect` when available.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiApi["components"]> | null} components Optional UI kit component builders.
 * @returns {{ row: HTMLElement, tabWidthSelect: HTMLSelectElement }}
 */
function buildTabWidthSettingsRow(documentObject, components) {
    /** @type {Array<{ label: string, value: string }>} */
    const selectOptions = [];
    for (let spaces = MIN_EDITOR_TAB_WIDTH; spaces <= MAX_EDITOR_TAB_WIDTH; spaces += 1) {
        selectOptions.push({
            label: spaces === 1 ? "1 space" : `${spaces} spaces`,
            value: String(spaces),
        });
    }

    let tabWidthSelect;
    if (typeof components?.createSelect === "function") {
        tabWidthSelect = components.createSelect(documentObject, {
            ariaLabel: "Tab width",
            attrs: { id: "settings-editor-tab-width" },
            className: "select-input settings-select",
            options: selectOptions,
            value: "4",
        });
    } else {
        tabWidthSelect = documentObject.createElement("select");
        tabWidthSelect.id = "settings-editor-tab-width";
        tabWidthSelect.className = "select-input settings-select";
        tabWidthSelect.setAttribute("aria-label", "Tab width");
        for (const choice of selectOptions) {
            const option = documentObject.createElement("option");
            option.value = choice.value;
            option.textContent = choice.label;
            tabWidthSelect.appendChild(option);
        }
    }

    const row = buildSettingsFieldRow(documentObject, components, {
        control: tabWidthSelect,
        controlId: "settings-editor-tab-width",
        description: "Number of spaces inserted by Tab and used when formatting .nom files.",
        scopeBadge: "vault_shared",
        title: "Tab width",
    });
    return { row, tabWidthSelect };
}

/**
 * Builds one boolean toggle row backed by `ui.components.createToggle` when available.
 * Exposes a `.checked` property shim and dispatches `"change"` on switch clicks so both
 * interactive clicks and programmatic `.checked` + `"change"` test harnesses work seamlessly.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiApi["components"]> | null} components Optional UI kit component builders.
 * @param {{ checkboxId: string, checkboxLabel: string, checked: boolean, description: string, scopeBadge?: "vault_local" | "vault_shared" | null, title: string }} descriptor Row metadata.
 * @returns {{ checkbox: SettingsToggleControl | HTMLInputElement, row: HTMLElement }}
 */
function buildToggleSettingsRow(documentObject, components, descriptor) {
    if (typeof components?.createToggle === "function") {
        const toggle = components.createToggle(documentObject, {
            ariaLabel: descriptor.title,
            checked: descriptor.checked,
            onChange: () => {
                const EventCtor =
                    documentObject.defaultView?.Event ?? globalThis.Event;
                const changeEvent =
                    typeof EventCtor === "function"
                        ? new EventCtor("change", { bubbles: true })
                        : /** @type {Event} */ (
                              /** @type {unknown} */ ({ bubbles: true, type: "change" })
                          );
                toggle.button.dispatchEvent(changeEvent);
            },
        });
        toggle.button.id = descriptor.checkboxId;
        Object.defineProperty(toggle.button, "checked", {
            configurable: true,
            enumerable: true,
            get() {
                return toggle.isChecked();
            },
            set(nextValue) {
                toggle.setChecked(Boolean(nextValue));
            },
        });
        const row = buildSettingsFieldRow(documentObject, components, {
            control: toggle.root,
            controlId: descriptor.checkboxId,
            description: descriptor.description,
            preserveControlId: true,
            scopeBadge: descriptor.scopeBadge ?? null,
            title: descriptor.title,
        });
        return {
            checkbox: /** @type {SettingsToggleControl} */ (toggle.button),
            row,
        };
    }

    const toggleLabel = documentObject.createElement("label");
    toggleLabel.className = "settings-checkbox-toggle";
    toggleLabel.setAttribute("for", descriptor.checkboxId);

    const checkbox = documentObject.createElement("input");
    checkbox.id = descriptor.checkboxId;
    checkbox.type = "checkbox";
    if (descriptor.checked) {
        checkbox.checked = true;
    }

    const toggleText = documentObject.createElement("span");
    toggleText.textContent = descriptor.checkboxLabel;
    toggleLabel.append(checkbox, toggleText);

    const row = buildSettingsFieldRow(documentObject, components, {
        control: toggleLabel,
        controlId: descriptor.checkboxId,
        description: descriptor.description,
        preserveControlId: true,
        scopeBadge: descriptor.scopeBadge ?? null,
        title: descriptor.title,
    });
    return { checkbox, row };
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
