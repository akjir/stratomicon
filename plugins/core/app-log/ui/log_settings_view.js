// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM Diagnostics settings view builder and mount/sync controller for `app-log` (`0.10.0`),
 * covering core `logging` module options and device-local `app-log` viewer preferences.
 */

const ALLOWED_LOG_LEVELS = new Set(["trace", "debug", "info"]);

/** @type {ReadonlyArray<UiSelectOption>} */
const SETTINGS_LEVEL_OPTIONS = Object.freeze([
    Object.freeze({ label: "Trace", value: "trace" }),
    Object.freeze({ label: "Debug", value: "debug" }),
    Object.freeze({ label: "Info", value: "info" }),
]);

/** @type {ReadonlyArray<UiSelectOption>} */
const TIMESTAMP_MODE_OPTIONS = Object.freeze([
    Object.freeze({ label: "UTC (ISO-8601)", value: "utc" }),
    Object.freeze({ label: "Local time", value: "local" }),
    Object.freeze({ label: "Relative (ago)", value: "relative" }),
]);

/**
 * @typedef {{
 *   button: HTMLElement,
 *   isChecked: () => boolean,
 *   root: HTMLElement,
 *   setChecked: (checked: boolean) => void,
 * }} SettingsToggleAdapter
 */

/**
 * Builds the safe-DOM Diagnostics settings pane owned by the `app-log` Core plugin using
 * `context.ui.components` (`createSection`, `createToggle`, `createField`, `createSelect`, `createBadge`).
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiApi> | null} [ui] Optional UI kit namespace.
 * @param {{
 *   onOpenLogs?: () => void,
 *   onRevealLogsDirectory?: () => void,
 *   onUpdateConfirmClear?: (checked: boolean) => void,
 *   onUpdateEnabled?: (checked: boolean) => void,
 *   onUpdateIncludePlugins?: (checked: boolean) => void,
 *   onUpdateLevel?: (level: string) => void,
 *   onUpdateTimestampMode?: (mode: string) => void,
 *   onUpdateWrapLines?: (checked: boolean) => void,
 *   signal?: AbortSignal,
 * }} [callbacks] Optional control event callbacks.
 * @returns {{
 *   confirmClearToggle: SettingsToggleAdapter,
 *   enabledToggle: SettingsToggleAdapter,
 *   fileLabel: HTMLSpanElement,
 *   fragment: DocumentFragment,
 *   includePluginsToggle: SettingsToggleAdapter,
 *   levelSelect: HTMLSelectElement,
 *   openLogsButton: HTMLButtonElement,
 *   revealLogsButton: HTMLButtonElement,
 *   timestampModeSelect: HTMLSelectElement,
 *   wrapLinesToggle: SettingsToggleAdapter,
 * }}
 */
export function buildDiagnosticsSettingsDom(documentObject, ui = null, callbacks = {}) {
    const fragment = documentObject.createDocumentFragment();
    const root = documentObject.createElement("div");
    root.className = "log-settings-root";
    const signal = callbacks.signal;

    const deviceScopeBadge = buildScopeBadge(documentObject, ui);

    const enabledToggle = buildSettingsToggle(documentObject, ui, signal, {
        checked: false,
        description:
            "Record structured core and plugin events to local daily log files and show the log viewer icon above the vault switcher.",
        id: "settings-logging-enabled",
        label: "Diagnostic logging",
        onChange: (checked) => callbacks.onUpdateEnabled?.(checked),
    });

    const levelField = buildSettingsSelectField(documentObject, ui, signal, {
        ariaLabel: "Minimum log level",
        description:
            "Info and above are always saved while logging is enabled. Debug and Trace are saved only when selected.",
        id: "settings-logging-level",
        onChange: (value) => callbacks.onUpdateLevel?.(value),
        options: SETTINGS_LEVEL_OPTIONS,
        title: "Minimum log level",
    });

    const includePluginsToggle = buildSettingsToggle(documentObject, ui, signal, {
        checked: true,
        description: "Record sanitized diagnostic events emitted by core and external plugins.",
        id: "settings-logging-include-plugins",
        label: "Include plugin logs",
        onChange: (checked) => callbacks.onUpdateIncludePlugins?.(checked),
    });

    const captureSection = buildSettingsSection(documentObject, ui, {
        actions: deviceScopeBadge,
        children: [enabledToggle.root, levelField.root, includePluginsToggle.root],
        className: "log-settings-section",
        description: "All diagnostic capture settings are stored locally on this device.",
        title: "Diagnostic capture",
    });

    const timestampField = buildSettingsSelectField(documentObject, ui, signal, {
        ariaLabel: "Timestamp display format",
        description: "Choose how timestamps render inside the Diagnostic logs console.",
        id: "settings-logging-timestamp-mode",
        onChange: (value) => callbacks.onUpdateTimestampMode?.(value),
        options: TIMESTAMP_MODE_OPTIONS,
        title: "Timestamp display",
    });

    const wrapLinesToggle = buildSettingsToggle(documentObject, ui, signal, {
        checked: false,
        description: "Wrap long log entries across multiple lines instead of horizontal scrolling.",
        id: "settings-logging-wrap-lines",
        label: "Wrap long lines",
        onChange: (checked) => callbacks.onUpdateWrapLines?.(checked),
    });

    const confirmClearToggle = buildSettingsToggle(documentObject, ui, signal, {
        checked: false,
        description: "Ask for confirmation before deleting buffered and local daily log files.",
        id: "settings-logging-confirm-clear",
        label: "Confirm before clearing logs",
        onChange: (checked) => callbacks.onUpdateConfirmClear?.(checked),
    });

    const footerRow = buildFooterSettingsRow(documentObject, ui, signal, {
        onOpenLogs: () => callbacks.onOpenLogs?.(),
        onRevealLogsDirectory: () => callbacks.onRevealLogsDirectory?.(),
    });

    const viewerSection = buildSettingsSection(documentObject, ui, {
        children: [
            timestampField.root,
            wrapLinesToggle.root,
            confirmClearToggle.root,
            footerRow.row,
        ],
        className: "log-settings-section",
        description: "Viewer formatting preferences and local log file access.",
        title: "Log viewer",
    });

    root.append(captureSection.root, viewerSection.root);
    fragment.appendChild(root);

    return {
        confirmClearToggle,
        enabledToggle,
        fileLabel: footerRow.fileLabel,
        fragment,
        includePluginsToggle,
        levelSelect: levelField.select,
        openLogsButton: footerRow.openLogsButton,
        revealLogsButton: footerRow.revealLogsButton,
        timestampModeSelect: timestampField.select,
        wrapLinesToggle,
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
 *   ui?: Readonly<StratomiconUiApi> | null,
 * }} options Controller dependencies.
 * @returns {{ mount: (container: HTMLElement) => () => void, sync: () => void }}
 */
export function createDiagnosticsSettingsController(options) {
    /** @type {ReturnType<typeof buildDiagnosticsSettingsDom> | null} */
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

        const loggingEnabled = Boolean(loggingConfiguration.enabled);
        settingsElements.enabledToggle.setChecked(loggingEnabled);
        settingsElements.levelSelect.value = loggingEnabled ? loggingConfiguration.level : "info";
        settingsElements.levelSelect.disabled = !loggingEnabled;
        settingsElements.includePluginsToggle.setChecked(loggingConfiguration.includePlugins);
        /** @type {HTMLButtonElement | HTMLInputElement} */ (
            settingsElements.includePluginsToggle.button
        ).disabled = !loggingEnabled;
        settingsElements.timestampModeSelect.value = viewerPreferences.timestampMode;
        settingsElements.wrapLinesToggle.setChecked(viewerPreferences.wrapLines);
        settingsElements.confirmClearToggle.setChecked(viewerPreferences.confirmClear);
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
        const controller = new AbortController();
        const elements = buildDiagnosticsSettingsDom(options.documentObject, options.ui ?? null, {
            onOpenLogs: () => options.onOpenLogs(),
            onRevealLogsDirectory: () => {
                void options.onRevealLogsDirectory?.();
            },
            onUpdateConfirmClear: (confirmClear) => {
                void options.onUpdatePreference?.(
                    "confirm_clear",
                    confirmClear,
                    confirmClear
                        ? "Enabled confirmation prompt before clearing logs."
                        : "Disabled confirmation prompt before clearing logs."
                );
            },
            onUpdateEnabled: (enabled) => {
                void options.onUpdateOption(
                    "enabled",
                    enabled,
                    enabled
                        ? "Enabled diagnostic logging on this device."
                        : "Disabled diagnostic logging and cleared stored log files."
                );
            },
            onUpdateIncludePlugins: (includePlugins) => {
                void options.onUpdateOption(
                    "include_plugins",
                    includePlugins,
                    includePlugins
                        ? "Enabled plugin diagnostic log capture on this device."
                        : "Disabled plugin diagnostic log capture on this device."
                );
            },
            onUpdateLevel: (rawLevel) => {
                const level = normalizeLoggingLevel(rawLevel);
                void options.onUpdateOption(
                    "level",
                    level,
                    "Updated diagnostic log level on this device."
                );
            },
            onUpdateTimestampMode: (mode) => {
                void options.onUpdatePreference?.(
                    "timestamp_mode",
                    mode || "utc",
                    "Updated log timestamp display preference."
                );
            },
            onUpdateWrapLines: (wrapLines) => {
                void options.onUpdatePreference?.(
                    "wrap_lines",
                    wrapLines,
                    wrapLines
                        ? "Enabled line wrapping in log viewer."
                        : "Disabled line wrapping in log viewer."
                );
            },
            signal: controller.signal,
        });
        container.replaceChildren(elements.fragment);
        settingsElements = elements;
        sync();

        return () => {
            if (settingsElements === elements) {
                settingsElements = null;
            }
            controller.abort();
        };
    };

    return { mount, sync };
}

/**
 * Normalizes a raw `logging` configuration section into strict UI state fields.
 * @param {Record<string, unknown> | null | undefined} loggingSection Raw `logging` module section from the device-local settings store.
 * @returns {{ enabled: boolean, includePlugins: boolean, level: string }}
 */
export function normalizeLoggingConfig(loggingSection) {
    const enabled = Boolean(loggingSection?.enabled);
    return {
        enabled,
        includePlugins:
            typeof loggingSection?.include_plugins === "boolean"
                ? loggingSection.include_plugins
                : true,
        level: enabled ? normalizeLoggingLevel(loggingSection?.level) : "info",
    };
}

function buildFooterButton(documentObject, ui, signal, spec) {
    if (typeof ui?.components?.createButton === "function") {
        const button = ui.components.createButton(documentObject, {
            attrs: { id: spec.id },
            label: spec.label,
            onClick: spec.onClick,
            signal,
            size: "xs",
        });
        button.hidden = true;
        return button;
    }
    const button = documentObject.createElement("button");
    button.className = "btn btn-xs";
    button.id = spec.id;
    button.type = "button";
    button.hidden = true;
    button.textContent = spec.label;
    button.addEventListener("click", spec.onClick, signal ? { signal } : undefined);
    return button;
}

function buildFooterSettingsRow(documentObject, ui, signal, callbacks) {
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

    const revealLogsButton = buildFooterButton(documentObject, ui, signal, {
        id: "settings-reveal-logs-button",
        label: "Open folder",
        onClick: callbacks.onRevealLogsDirectory,
    });
    const openLogsButton = buildFooterButton(documentObject, ui, signal, {
        id: "settings-open-logs-button",
        label: "Open log viewer",
        onClick: callbacks.onOpenLogs,
    });

    actions.append(revealLogsButton, openLogsButton);
    row.append(info, actions);

    return { fileLabel, openLogsButton, revealLogsButton, row };
}

function buildScopeBadge(documentObject, ui) {
    if (typeof ui?.components?.createBadge === "function") {
        return ui.components.createBadge(documentObject, {
            attrs: { "data-settings-scope-badge": "device" },
            className: "settings-scope-badge",
            label: "This device",
            tone: "neutral",
        });
    }
    const scopeBadge = documentObject.createElement("span");
    scopeBadge.className = "settings-scope-badge";
    scopeBadge.setAttribute("data-settings-scope-badge", "device");
    scopeBadge.textContent = "This device";
    return scopeBadge;
}

function buildSettingsSection(documentObject, ui, options) {
    if (typeof ui?.components?.createSection === "function") {
        return ui.components.createSection(documentObject, options);
    }
    const root = documentObject.createElement("section");
    root.className = String(options.className ?? "log-settings-section");
    if (options.title) {
        const heading = documentObject.createElement("h3");
        heading.textContent = options.title;
        root.appendChild(heading);
    }
    if (options.actions) {
        root.appendChild(options.actions);
    }
    for (const child of Array.isArray(options.children) ? options.children : []) {
        root.appendChild(child);
    }
    return { root };
}

function buildSettingsSelectField(documentObject, ui, signal, descriptor) {
    /** @type {HTMLSelectElement} */
    let select;
    if (typeof ui?.components?.createSelect === "function") {
        select = ui.components.createSelect(documentObject, {
            ariaLabel: descriptor.ariaLabel,
            attrs: { id: descriptor.id },
            onChange: descriptor.onChange,
            options: descriptor.options,
            signal,
            size: "sm",
        });
    } else {
        select = documentObject.createElement("select");
        select.id = descriptor.id;
        select.className = "select-input settings-select";
        select.setAttribute("aria-label", descriptor.ariaLabel);
        for (const option of descriptor.options) {
            const optionEl = documentObject.createElement("option");
            optionEl.value = option.value;
            optionEl.textContent = option.label;
            select.appendChild(optionEl);
        }
        select.addEventListener("change", () => descriptor.onChange(select.value), { signal });
    }

    if (typeof ui?.components?.createField === "function") {
        const field = ui.components.createField(documentObject, {
            control: select,
            hint: descriptor.description,
            id: descriptor.id,
            label: descriptor.title,
        });
        return { root: field.root, select };
    }

    const row = documentObject.createElement("div");
    row.className = "settings-row";
    const info = documentObject.createElement("div");
    info.className = "settings-row-info";
    const label = documentObject.createElement("label");
    label.className = "settings-label";
    label.setAttribute("for", descriptor.id);
    label.textContent = descriptor.title;
    const note = documentObject.createElement("p");
    note.className = "muted-note";
    note.textContent = descriptor.description;
    info.append(label, note);
    row.append(info, select);
    return { root: row, select };
}

function buildSettingsToggle(documentObject, ui, signal, descriptor) {
    if (typeof ui?.components?.createToggle === "function") {
        const handle = ui.components.createToggle(documentObject, {
            ariaLabel: descriptor.label,
            checked: descriptor.checked,
            description: descriptor.description,
            label: descriptor.label,
            onChange: (checked) => descriptor.onChange(checked),
            signal,
        });
        handle.button.id = descriptor.id;
        return handle;
    }

    const row = documentObject.createElement("div");
    row.className = "settings-row";
    const info = documentObject.createElement("div");
    info.className = "settings-row-info";
    const label = documentObject.createElement("label");
    label.className = "settings-label";
    label.setAttribute("for", descriptor.id);
    label.textContent = descriptor.label;
    const note = documentObject.createElement("p");
    note.className = "muted-note";
    note.textContent = descriptor.description;
    info.append(label, note);

    let checked = Boolean(descriptor.checked);
    const button = documentObject.createElement("button");
    button.id = descriptor.id;
    button.type = "button";
    button.className = "skit-toggle";
    button.setAttribute("role", "switch");
    button.setAttribute("aria-checked", String(checked));
    button.setAttribute("aria-label", descriptor.label);
    const thumb = documentObject.createElement("span");
    thumb.className = "skit-toggle-thumb";
    button.appendChild(thumb);

    const setChecked = (next) => {
        checked = Boolean(next);
        button.setAttribute("aria-checked", String(checked));
    };
    Object.defineProperty(button, "checked", {
        configurable: true,
        get: () => checked,
        set: (next) => {
            setChecked(next);
        },
    });
    button.addEventListener(
        "click",
        () => {
            if (button.disabled) {
                return;
            }
            setChecked(!checked);
            descriptor.onChange(checked);
        },
        { signal }
    );
    button.addEventListener(
        "change",
        () => {
            if (button.disabled) {
                return;
            }
            descriptor.onChange(checked);
        },
        { signal }
    );
    row.append(info, button);
    return {
        button,
        isChecked: () => checked,
        root: row,
        setChecked,
    };
}

function normalizeLoggingLevel(rawLevel) {
    if (typeof rawLevel !== "string") {
        return "info";
    }
    const normalized = rawLevel.trim().toLowerCase();
    return ALLOWED_LOG_LEVELS.has(normalized) ? normalized : "info";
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
