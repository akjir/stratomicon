// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM Diagnostics settings view builder and mount/sync controller for the core `app-log` plugin.
 */

const ALLOWED_LOG_LEVELS = new Set(["debug", "info", "warn", "error"]);

const SETTINGS_LEVEL_OPTIONS = Object.freeze([
    ["debug", "Debug"],
    ["info", "Info"],
    ["warn", "Warn"],
    ["error", "Error"],
]);

/**
 * Builds the safe-DOM Diagnostics settings pane owned by the `app-log` Core plugin.
 * @param {Document} documentObject DOM factory.
 * @returns {{ enabledCheckbox: HTMLInputElement, fileLabel: HTMLSpanElement, fragment: DocumentFragment, includePluginsCheckbox: HTMLInputElement, levelSelect: HTMLSelectElement, openLogsButton: HTMLButtonElement }}
 */
export function buildDiagnosticsSettingsDom(documentObject) {
    const fragment = documentObject.createDocumentFragment();
    const enabledRow = buildCheckboxSettingsRow(documentObject, {
        checkboxId: "settings-logging-enabled",
        checkboxLabel: "Enabled",
        checked: false,
        description:
            "Record structured core and plugin events to local daily log files and show the log viewer icon above the vault switcher.",
        title: "Diagnostic logging",
    });
    const levelRow = buildLevelSettingsRow(documentObject);
    const pluginsRow = buildCheckboxSettingsRow(documentObject, {
        checkboxId: "settings-logging-include-plugins",
        checkboxLabel: "Include",
        checked: true,
        description:
            "Record sanitized diagnostic events emitted by core and external plugins.",
        title: "Include plugin logs",
    });
    const footerRow = buildFooterSettingsRow(documentObject);

    fragment.append(enabledRow.row, levelRow.row, pluginsRow.row, footerRow.row);
    return {
        enabledCheckbox: enabledRow.checkbox,
        fileLabel: footerRow.fileLabel,
        fragment,
        includePluginsCheckbox: pluginsRow.checkbox,
        levelSelect: levelRow.levelSelect,
        openLogsButton: footerRow.openLogsButton,
    };
}

/**
 * Creates the mount and sync controller for the Diagnostics settings section.
 * @param {{ documentObject: Document, getLoggingConfiguration: () => { enabled: boolean, includePlugins: boolean, level: string }, getSnapshot: () => LogSnapshot | null, onOpenLogs: () => void, onUpdateOption: (key: string, value: boolean | string, successMessage: string) => Promise<void> }} options Controller dependencies.
 * @returns {{ mount: (container: HTMLElement) => () => void, sync: () => void }}
 */
export function createDiagnosticsSettingsController(options) {
    let settingsElements = null;

    const sync = () => {
        if (!settingsElements) {
            return;
        }
        const loggingConfiguration = options.getLoggingConfiguration();
        const snapshot = options.getSnapshot();
        settingsElements.enabledCheckbox.checked = loggingConfiguration.enabled;
        settingsElements.levelSelect.value = loggingConfiguration.level;
        settingsElements.includePluginsCheckbox.checked = loggingConfiguration.includePlugins;
        settingsElements.openLogsButton.hidden = !loggingConfiguration.enabled;
        settingsElements.fileLabel.textContent = resolveActiveLogFileLabel(
            loggingConfiguration.enabled,
            snapshot
        );
    };

    const mount = (container) => {
        const disposers = [];
        const elements = buildDiagnosticsSettingsDom(options.documentObject);
        container.replaceChildren(elements.fragment);
        settingsElements = elements;

        bindDiagnosticsSettingsListeners(disposers, elements, options);
        sync();

        return () => {
            settingsElements = null;
            disposeListenerList(disposers);
        };
    };

    return { mount, sync };
}

/**
 * Normalizes a raw `logging` configuration section into strict UI state fields.
 * @param {Record<string, unknown> | null | undefined} loggingSection Raw `logging` module section from `config.nom`.
 * @returns {{ enabled: boolean, includePlugins: boolean, level: string }}
 */
export function normalizeLoggingConfig(loggingSection) {
    return {
        enabled: Boolean(loggingSection?.enabled),
        includePlugins:
            typeof loggingSection?.include_plugins === "boolean"
                ? loggingSection.include_plugins
                : true,
        level: normalizeLoggingLevel(loggingSection?.level),
    };
}

/**
 * Registers change and click listeners for the mounted Diagnostics settings controls.
 * @param {Array<() => void>} disposers Listener disposer collection.
 * @param {{ enabledCheckbox: HTMLInputElement, includePluginsCheckbox: HTMLInputElement, levelSelect: HTMLSelectElement, openLogsButton: HTMLButtonElement }} elements Mounted settings elements.
 * @param {{ onOpenLogs: () => void, onUpdateOption: (key: string, value: boolean | string, successMessage: string) => Promise<void> }} callbacks Interaction callbacks.
 */
function bindDiagnosticsSettingsListeners(disposers, elements, callbacks) {
    registerDomListener(disposers, elements.enabledCheckbox, "change", () => {
        const enabled = Boolean(elements.enabledCheckbox.checked);
        void callbacks.onUpdateOption(
            "enabled",
            enabled,
            enabled
                ? "Enabled diagnostic logging in config.nom."
                : "Disabled diagnostic logging and cleared stored log files."
        );
    });
    registerDomListener(disposers, elements.levelSelect, "change", () => {
        const level = normalizeLoggingLevel(elements.levelSelect.value);
        void callbacks.onUpdateOption(
            "level",
            level,
            "Updated diagnostic log level in config.nom."
        );
    });
    registerDomListener(disposers, elements.includePluginsCheckbox, "change", () => {
        const includePlugins = Boolean(elements.includePluginsCheckbox.checked);
        void callbacks.onUpdateOption(
            "include_plugins",
            includePlugins,
            includePlugins
                ? "Enabled plugin diagnostic log capture in config.nom."
                : "Disabled plugin diagnostic log capture in config.nom."
        );
    });
    registerDomListener(disposers, elements.openLogsButton, "click", () => {
        callbacks.onOpenLogs();
    });
}

/**
 * Builds one checkbox toggle row inside the Diagnostics settings pane.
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
 * Builds the active log file summary and open-viewer footer row.
 * @param {Document} documentObject DOM factory.
 * @returns {{ fileLabel: HTMLSpanElement, openLogsButton: HTMLButtonElement, row: HTMLDivElement }}
 */
function buildFooterSettingsRow(documentObject) {
    const row = documentObject.createElement("div");
    row.className = "settings-row settings-diagnostics-footer";

    const info = documentObject.createElement("div");
    info.className = "settings-row-info";

    const label = documentObject.createElement("span");
    label.className = "settings-label";
    label.textContent = "Active log file";

    const fileLabel = documentObject.createElement("span");
    fileLabel.className = "muted-note log-settings-file-path";
    fileLabel.id = "settings-logging-file-label";
    fileLabel.textContent = "Logging is disabled.";
    info.append(label, fileLabel);

    const openLogsButton = documentObject.createElement("button");
    openLogsButton.className = "btn btn-subtle btn-xs";
    openLogsButton.id = "settings-open-logs-button";
    openLogsButton.type = "button";
    openLogsButton.hidden = true;
    openLogsButton.textContent = "Open log viewer";
    row.append(info, openLogsButton);

    return { fileLabel, openLogsButton, row };
}

/**
 * Builds the minimum log severity selector row inside the Diagnostics settings pane.
 * @param {Document} documentObject DOM factory.
 * @returns {{ levelSelect: HTMLSelectElement, row: HTMLDivElement }}
 */
function buildLevelSettingsRow(documentObject) {
    const row = documentObject.createElement("div");
    row.className = "settings-row";

    const info = buildSettingsRowInfo(
        documentObject,
        "settings-logging-level",
        "Minimum log level",
        "Choose the lowest severity written to memory and local log files (saved in config.nom)."
    );

    const levelSelect = documentObject.createElement("select");
    levelSelect.id = "settings-logging-level";
    levelSelect.className = "select-input settings-select";
    levelSelect.setAttribute("aria-label", "Minimum log level");
    for (const [value, text] of SETTINGS_LEVEL_OPTIONS) {
        const option = documentObject.createElement("option");
        option.value = value;
        option.textContent = text;
        levelSelect.appendChild(option);
    }
    row.append(info, levelSelect);

    return { levelSelect, row };
}

/**
 * Builds the label and description block for a labeled Diagnostics settings row.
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
 * Normalizes a candidate logging level to an allowed configured severity.
 * @param {unknown} rawLevel Candidate level value.
 * @returns {string}
 */
function normalizeLoggingLevel(rawLevel) {
    if (typeof rawLevel !== "string") {
        return "info";
    }
    const normalized = rawLevel.trim().toLowerCase();
    return ALLOWED_LOG_LEVELS.has(normalized) ? normalized : "info";
}

/**
 * Registers a DOM event listener and records its removal callback in `disposers`.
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

/**
 * Resolves the status text describing the active diagnostic log file.
 * @param {boolean} enabled Whether diagnostic logging is enabled.
 * @param {{ activeFileName?: string | null, activeFilePath?: string | null } | null | undefined} snapshot Latest log snapshot.
 * @returns {string}
 */
function resolveActiveLogFileLabel(enabled, snapshot) {
    if (!enabled) {
        return "Logging is disabled.";
    }
    if (snapshot?.activeFilePath) {
        return snapshot.activeFilePath;
    }
    if (snapshot?.activeFileName) {
        return snapshot.activeFileName;
    }
    return "Diagnostic logging is active.";
}
