// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM Diagnostics settings view builder and mount/sync controller for `app-log` (`0.10.0`),
 * covering core `logging` module options and device-local `app-log` viewer preferences.
 */

const ALLOWED_LOG_LEVELS = new Set(["debug", "info", "warn", "error"]);

const SETTINGS_LEVEL_OPTIONS = Object.freeze([
    ["debug", "Debug"],
    ["info", "Info"],
    ["warn", "Warn"],
    ["error", "Error"],
]);

const TIMESTAMP_MODE_OPTIONS = Object.freeze([
    ["utc", "UTC (ISO-8601)"],
    ["local", "Local time"],
    ["relative", "Relative (ago)"],
]);

/**
 * Builds the safe-DOM Diagnostics settings pane owned by the `app-log` Core plugin.
 * @param {Document} documentObject DOM factory.
 * @returns {{
 *   confirmClearCheckbox: HTMLInputElement,
 *   enabledCheckbox: HTMLInputElement,
 *   fileLabel: HTMLSpanElement,
 *   fragment: DocumentFragment,
 *   includePluginsCheckbox: HTMLInputElement,
 *   levelSelect: HTMLSelectElement,
 *   openLogsButton: HTMLButtonElement,
 *   revealLogsButton: HTMLButtonElement,
 *   timestampModeSelect: HTMLSelectElement,
 *   wrapLinesCheckbox: HTMLInputElement,
 * }}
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
    const levelRow = buildSelectSettingsRow(documentObject, {
        ariaLabel: "Minimum log level",
        description:
            "Choose the lowest severity written to memory and local log files (device-local).",
        options: SETTINGS_LEVEL_OPTIONS,
        selectId: "settings-logging-level",
        title: "Minimum log level",
    });
    const pluginsRow = buildCheckboxSettingsRow(documentObject, {
        checkboxId: "settings-logging-include-plugins",
        checkboxLabel: "Include",
        checked: true,
        description:
            "Record sanitized diagnostic events emitted by core and external plugins.",
        title: "Include plugin logs",
    });
    const timestampRow = buildSelectSettingsRow(documentObject, {
        ariaLabel: "Timestamp display format",
        description:
            "Choose how timestamps render inside the Diagnostic logs console (device-local).",
        options: TIMESTAMP_MODE_OPTIONS,
        selectId: "settings-logging-timestamp-mode",
        title: "Timestamp display",
    });
    const wrapLinesRow = buildCheckboxSettingsRow(documentObject, {
        checkboxId: "settings-logging-wrap-lines",
        checkboxLabel: "Wrap",
        checked: false,
        description:
            "Wrap long log entries across multiple lines instead of horizontal scrolling (device-local).",
        title: "Wrap long lines",
    });
    const confirmClearRow = buildCheckboxSettingsRow(documentObject, {
        checkboxId: "settings-logging-confirm-clear",
        checkboxLabel: "Confirm",
        checked: false,
        description:
            "Ask for confirmation before deleting buffered and local daily log files (device-local).",
        title: "Confirm before clearing logs",
    });
    const footerRow = buildFooterSettingsRow(documentObject);

    fragment.append(
        enabledRow.row,
        levelRow.row,
        pluginsRow.row,
        timestampRow.row,
        wrapLinesRow.row,
        confirmClearRow.row,
        footerRow.row
    );
    return {
        confirmClearCheckbox: confirmClearRow.checkbox,
        enabledCheckbox: enabledRow.checkbox,
        fileLabel: footerRow.fileLabel,
        fragment,
        includePluginsCheckbox: pluginsRow.checkbox,
        levelSelect: levelRow.select,
        openLogsButton: footerRow.openLogsButton,
        revealLogsButton: footerRow.revealLogsButton,
        timestampModeSelect: timestampRow.select,
        wrapLinesCheckbox: wrapLinesRow.checkbox,
    };
}

/**
 * Creates the mount and sync controller for the Diagnostics settings section.
 * @param {{
 *   documentObject: Document,
 *   getLoggingConfiguration: () => { enabled: boolean, includePlugins: boolean, level: string },
 *   getRetainedFileCount?: () => number,
 *   getSnapshot: () => LogSnapshot | null,
 *   getViewerPreferences?: () => { confirmClear: boolean, timestampMode: "local" | "relative" | "utc", wrapLines: boolean },
 *   isRevealSupported?: () => boolean,
 *   onOpenLogs: () => void,
 *   onRevealLogsDirectory?: () => Promise<void> | void,
 *   onUpdateOption: (key: string, value: boolean | string, successMessage: string) => Promise<void>,
 *   onUpdatePreference?: (key: string, value: boolean | string, successMessage: string) => Promise<void>,
 * }} options Controller dependencies.
 * @returns {{ mount: (container: HTMLElement) => () => void, sync: () => void }}
 */
export function createDiagnosticsSettingsController(options) {
    let settingsElements = null;

    const sync = () => {
        if (!settingsElements) {
            return;
        }
        const loggingConfiguration = options.getLoggingConfiguration();
        const viewerPreferences = options.getViewerPreferences?.() ?? {
            confirmClear: false,
            timestampMode: "utc",
            wrapLines: false,
        };
        const snapshot = options.getSnapshot();
        const retainedCount = options.getRetainedFileCount?.() ?? 0;

        settingsElements.enabledCheckbox.checked = loggingConfiguration.enabled;
        settingsElements.levelSelect.value = loggingConfiguration.level;
        settingsElements.includePluginsCheckbox.checked = loggingConfiguration.includePlugins;
        settingsElements.timestampModeSelect.value = viewerPreferences.timestampMode;
        settingsElements.wrapLinesCheckbox.checked = viewerPreferences.wrapLines;
        settingsElements.confirmClearCheckbox.checked = viewerPreferences.confirmClear;
        settingsElements.openLogsButton.hidden = !loggingConfiguration.enabled;
        settingsElements.revealLogsButton.hidden =
            !loggingConfiguration.enabled || !options.isRevealSupported?.();
        settingsElements.fileLabel.textContent = resolveActiveLogFileLabel(
            loggingConfiguration.enabled,
            snapshot,
            retainedCount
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
    registerDomListener(disposers, elements.timestampModeSelect, "change", () => {
        const mode = elements.timestampModeSelect.value || "utc";
        void callbacks.onUpdatePreference?.(
            "timestamp_mode",
            mode,
            "Updated log timestamp display preference."
        );
    });
    registerDomListener(disposers, elements.wrapLinesCheckbox, "change", () => {
        const wrapLines = Boolean(elements.wrapLinesCheckbox.checked);
        void callbacks.onUpdatePreference?.(
            "wrap_lines",
            wrapLines,
            wrapLines ? "Enabled line wrapping in log viewer." : "Disabled line wrapping in log viewer."
        );
    });
    registerDomListener(disposers, elements.confirmClearCheckbox, "change", () => {
        const confirmClear = Boolean(elements.confirmClearCheckbox.checked);
        void callbacks.onUpdatePreference?.(
            "confirm_clear",
            confirmClear,
            confirmClear
                ? "Enabled confirmation prompt before clearing logs."
                : "Disabled confirmation prompt before clearing logs."
        );
    });
    registerDomListener(disposers, elements.openLogsButton, "click", () => {
        callbacks.onOpenLogs();
    });
    registerDomListener(disposers, elements.revealLogsButton, "click", () => {
        void callbacks.onRevealLogsDirectory?.();
    });
}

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

    const actions = documentObject.createElement("div");
    actions.className = "log-settings-footer-actions";

    const revealLogsButton = documentObject.createElement("button");
    revealLogsButton.className = "btn btn-xs";
    revealLogsButton.id = "settings-reveal-logs-button";
    revealLogsButton.type = "button";
    revealLogsButton.hidden = true;
    revealLogsButton.textContent = "Open folder";

    const openLogsButton = documentObject.createElement("button");
    openLogsButton.className = "btn btn-xs";
    openLogsButton.id = "settings-open-logs-button";
    openLogsButton.type = "button";
    openLogsButton.hidden = true;
    openLogsButton.textContent = "Open log viewer";

    actions.append(revealLogsButton, openLogsButton);
    row.append(info, actions);

    return { fileLabel, openLogsButton, revealLogsButton, row };
}

function buildSelectSettingsRow(documentObject, descriptor) {
    const row = documentObject.createElement("div");
    row.className = "settings-row";

    const info = buildSettingsRowInfo(
        documentObject,
        descriptor.selectId,
        descriptor.title,
        descriptor.description
    );

    const select = documentObject.createElement("select");
    select.id = descriptor.selectId;
    select.className = "select-input settings-select";
    select.setAttribute("aria-label", descriptor.ariaLabel);
    for (const [value, text] of descriptor.options) {
        const option = documentObject.createElement("option");
        option.value = value;
        option.textContent = text;
        select.appendChild(option);
    }
    row.append(info, select);

    return { row, select };
}

function buildSettingsRowInfo(documentObject, controlId, labelText, noteText) {
    const info = documentObject.createElement("div");
    info.className = "settings-row-info";

    const labelRow = documentObject.createElement("div");
    labelRow.className = "settings-label-row";

    const label = documentObject.createElement("label");
    label.className = "settings-label";
    label.setAttribute("for", controlId);
    label.textContent = labelText;

    const scopeBadge = documentObject.createElement("span");
    scopeBadge.className = "settings-scope-badge";
    scopeBadge.setAttribute("data-settings-scope-badge", "device");
    scopeBadge.textContent = "This device";

    labelRow.append(label, scopeBadge);

    const note = documentObject.createElement("p");
    note.className = "muted-note";
    note.textContent = noteText;
    info.append(labelRow, note);

    return info;
}

function disposeListenerList(disposers) {
    for (const disposeListener of disposers) {
        disposeListener();
    }
    disposers.length = 0;
}

function normalizeLoggingLevel(rawLevel) {
    if (typeof rawLevel !== "string") {
        return "info";
    }
    const normalized = rawLevel.trim().toLowerCase();
    return ALLOWED_LOG_LEVELS.has(normalized) ? normalized : "info";
}

function registerDomListener(disposers, target, eventName, handler) {
    if (target && typeof target.addEventListener === "function") {
        target.addEventListener(eventName, handler);
        disposers.push(() => target.removeEventListener(eventName, handler));
    }
}

function resolveActiveLogFileLabel(enabled, snapshot, retainedCount) {
    if (!enabled) {
        return "Logging is disabled.";
    }
    const baseLabel =
        snapshot?.activeFilePath || snapshot?.activeFileName || "Diagnostic logging is active.";
    if (retainedCount > 1) {
        return `${baseLabel} (${retainedCount} retained files)`;
    }
    return baseLabel;
}
