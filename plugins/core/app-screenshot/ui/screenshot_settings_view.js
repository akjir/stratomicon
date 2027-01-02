// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM `Settings -> Screenshot` view controller built on `context.ui.components`,
 * persisting vault-synced `save_folder` and `filename_pattern` alongside device-local
 * `preview_duration_seconds` and `auto_copy` preferences via `context.settings`.
 */

import {
    DEFAULT_SCREENSHOT_PREFERENCES,
    expandFilenamePattern,
    normalizeFilenamePattern,
    normalizePreviewDurationSeconds,
    normalizeSaveFolder,
    normalizeScreenshotPreferences,
} from "./screenshot_model.js";

/** @type {ReadonlyArray<{ label: string, value: string }>} */
const DURATION_OPTIONS = Object.freeze([
    { label: "3 seconds", value: "3" },
    { label: "5 seconds", value: "5" },
    { label: "7 seconds", value: "7" },
    { label: "10 seconds", value: "10" },
    { label: "15 seconds", value: "15" },
    { label: "30 seconds", value: "30" },
]);

/** @type {Readonly<Record<"device" | "vault_shared", string>>} */
const SCOPE_BADGE_LABELS = Object.freeze({
    device: "This device",
    vault_shared: "Synced with vault",
});

/**
 * Creates the mount and sync controller for the `Settings -> Screenshot` section.
 * @param {{
 *   documentObject: Document,
 *   getPreferences: () => import("./screenshot_model.js").ScreenshotPreferences,
 *   onCaptureNow: () => void,
 *   onInvalidInput?: (message: string) => void,
 *   onUpdatePreference: (
 *     key: string,
 *     value: boolean | number | string,
 *     bucket: SettingsBucket,
 *     message: string
 *   ) => Promise<void>,
 *   ui?: Readonly<StratomiconUiApi> | null,
 * }} options Controller dependencies.
 * @returns {{ mount: (container: HTMLElement) => () => void, sync: () => void }}
 */
export function createScreenshotSettingsController(options) {
    /**
     * @type {{
     *   autoCopyToggle: UiToggleHandle,
     *   durationSelect: HTMLSelectElement,
     *   filenamePatternInput: HTMLInputElement,
     *   patternPreview: HTMLElement,
     *   saveFolderInput: HTMLInputElement,
     * } | null}
     */
    let activeElements = null;

    const syncTarget = (targetElements) => {
        if (!targetElements) {
            return;
        }
        const preferences = normalizeScreenshotPreferences(options.getPreferences());
        if (targetElements.saveFolderInput.value !== preferences.saveFolder) {
            targetElements.saveFolderInput.value = preferences.saveFolder;
        }
        if (targetElements.filenamePatternInput.value !== preferences.filenamePattern) {
            targetElements.filenamePatternInput.value = preferences.filenamePattern;
        }
        const exampleFileName = `${expandFilenamePattern(preferences.filenamePattern, new Date(2026, 11, 31, 14, 30, 5))}.png`;
        const examplePath =
            preferences.saveFolder.length > 0
                ? `${preferences.saveFolder}/${exampleFileName}`
                : exampleFileName;
        targetElements.patternPreview.textContent = `Example: ${examplePath}`;
        targetElements.durationSelect.value = String(preferences.previewDurationSeconds);
        targetElements.autoCopyToggle.setChecked(preferences.autoCopy);
    };

    const sync = () => {
        syncTarget(activeElements);
    };

    const mount = (container) => {
        const ui = options.ui ?? null;
        const documentObject = options.documentObject;
        const scope = createSettingsScope(ui);
        const root = documentObject.createElement("div");
        root.className = "app-screenshot-settings-root";

        const saveFolderInput = buildInputControl(documentObject, ui, {
            id: "settings-screenshot-save-folder",
            onChange: (rawValue) => {
                const normalized = normalizeSaveFolder(rawValue, null);
                if (normalized === null) {
                    const current = normalizeScreenshotPreferences(options.getPreferences()).saveFolder;
                    saveFolderInput.value = current;
                    options.onInvalidInput?.(
                        "Enter a valid vault-relative folder path without '..' or invalid characters."
                    );
                    return;
                }
                saveFolderInput.value = normalized;
                void options.onUpdatePreference(
                    "save_folder",
                    normalized,
                    "vault_shared",
                    "Updated default screenshot folder."
                );
            },
            placeholder: DEFAULT_SCREENSHOT_PREFERENCES.saveFolder,
            signal: scope.signal,
            title: "Default screenshot folder",
        });
        const saveFolderRow = buildPreferenceRow(documentObject, ui, {
            control: saveFolderInput,
            description:
                "Vault folder where captured screenshots are saved. Leave empty to save at the vault root.",
            id: "settings-screenshot-save-folder",
            scopeBucket: "vault_shared",
            title: "Default screenshot folder",
        });

        const filenamePatternInput = buildInputControl(documentObject, ui, {
            id: "settings-screenshot-filename-pattern",
            onChange: (rawValue) => {
                const normalized = normalizeFilenamePattern(rawValue, null);
                if (normalized === null) {
                    const current = normalizeScreenshotPreferences(
                        options.getPreferences()
                    ).filenamePattern;
                    filenamePatternInput.value = current;
                    options.onInvalidInput?.(
                        "Enter a valid filename pattern without path separators or forbidden characters."
                    );
                    return;
                }
                filenamePatternInput.value = normalized;
                void options.onUpdatePreference(
                    "filename_pattern",
                    normalized,
                    "vault_shared",
                    "Updated screenshot filename pattern."
                );
            },
            placeholder: DEFAULT_SCREENSHOT_PREFERENCES.filenamePattern,
            signal: scope.signal,
            title: "Filename pattern",
        });
        const patternPreview = documentObject.createElement("div");
        patternPreview.className = "app-screenshot-settings-preview";
        const patternControlWrap = documentObject.createElement("div");
        patternControlWrap.className = "app-screenshot-settings-stack";
        patternControlWrap.append(filenamePatternInput, patternPreview);
        const filenameRow = buildPreferenceRow(documentObject, ui, {
            control: patternControlWrap,
            description: "Supports {date} (YYYY-MM-DD) and {time} (HH-MM-SS) placeholders.",
            id: "settings-screenshot-filename-pattern",
            preserveControlId: true,
            scopeBucket: "vault_shared",
            title: "Filename pattern",
        });

        const durationSelect = buildSelectControl(documentObject, ui, {
            id: "settings-screenshot-preview-duration",
            onChange: (rawValue) => {
                const normalized = normalizePreviewDurationSeconds(rawValue);
                void options.onUpdatePreference(
                    "preview_duration_seconds",
                    normalized,
                    "device",
                    "Updated preview overlay duration."
                );
            },
            options: DURATION_OPTIONS,
            signal: scope.signal,
            title: "Preview overlay duration",
        });
        const durationRow = buildPreferenceRow(documentObject, ui, {
            control: durationSelect,
            description:
                "How long the bottom-right preview card stays visible before dismissing automatically. Hovering pauses the timer.",
            id: "settings-screenshot-preview-duration",
            scopeBucket: "device",
            title: "Preview overlay duration",
        });

        const autoCopyToggle = buildToggleControl(documentObject, ui, {
            id: "settings-screenshot-auto-copy",
            label: "Automatically copy screenshots to clipboard",
            onChange: (checked) => {
                void options.onUpdatePreference(
                    "auto_copy",
                    checked,
                    "device",
                    "Updated screenshot auto-copy behavior."
                );
            },
            signal: scope.signal,
        });
        const autoCopyRow = buildPreferenceRow(documentObject, ui, {
            control: autoCopyToggle.root,
            description:
                "Copy captured PNG pixels to the system clipboard immediately without needing to click Copy in the preview card.",
            id: "settings-screenshot-auto-copy",
            preserveControlId: true,
            scopeBucket: "device",
            title: "Automatically copy to clipboard",
        });

        const captureButton = buildActionButton(documentObject, ui, {
            action: "capture-screenshot-now",
            label: "Capture screenshot",
            onClick: () => options.onCaptureNow(),
            signal: scope.signal,
        });
        const actionRow = buildPreferenceRow(documentObject, ui, {
            control: captureButton,
            description: "Launch the screenshot selection overlay (shortcut: Alt+Shift+S).",
            scopeBucket: null,
            title: "Capture now",
        });

        const storageSection = buildSettingsSection(documentObject, ui, {
            children: [saveFolderRow, filenameRow],
            description: "Default destination folder and filename pattern synced with the vault.",
            title: "Save destination",
        });
        const behaviorSection = buildSettingsSection(documentObject, ui, {
            children: [durationRow, autoCopyRow, actionRow],
            description: "Device-local post-capture preview card and clipboard preferences.",
            title: "Preview & clipboard",
        });
        root.append(storageSection, behaviorSection);
        container.replaceChildren(root);

        activeElements = {
            autoCopyToggle,
            durationSelect,
            filenamePatternInput,
            patternPreview,
            saveFolderInput,
        };
        syncTarget(activeElements);

        return () => {
            activeElements = null;
            scope.dispose();
            container.replaceChildren();
        };
    };

    return { mount, sync };
}

function buildActionButton(documentObject, ui, config) {
    if (typeof ui?.components?.createButton === "function") {
        return ui.components.createButton(documentObject, {
            attrs: { "data-action": config.action },
            label: config.label,
            onClick: config.onClick,
            signal: config.signal,
            size: "md",
            variant: "primary",
        });
    }
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = "btn btn-primary";
    button.setAttribute("data-action", config.action);
    button.textContent = config.label;
    button.addEventListener("click", config.onClick, config.signal ? { signal: config.signal } : undefined);
    return button;
}

function buildInputControl(documentObject, ui, config) {
    if (typeof ui?.components?.createInput === "function") {
        const input = ui.components.createInput(documentObject, {
            ariaLabel: config.title,
            attrs: { id: config.id },
            className: "app-screenshot-settings-field-control",
            placeholder: config.placeholder,
            type: "text",
        });
        input.id = config.id;
        input.addEventListener(
            "change",
            () => config.onChange(input.value),
            config.signal ? { signal: config.signal } : undefined
        );
        return input;
    }
    const input = documentObject.createElement("input");
    input.type = "text";
    input.id = config.id;
    input.className = "skit-input app-screenshot-settings-field-control";
    input.placeholder = config.placeholder;
    input.setAttribute("aria-label", config.title);
    input.addEventListener(
        "change",
        () => config.onChange(input.value),
        config.signal ? { signal: config.signal } : undefined
    );
    return input;
}

function buildPreferenceRow(documentObject, ui, config) {
    if (config.id && typeof ui?.components?.createField === "function") {
        const field = ui.components.createField(documentObject, {
            className: "settings-row settings-ui-field",
            control: config.control,
            hint: config.description,
            id: config.preserveControlId ? undefined : config.id,
            label: config.title,
        });
        field.labelNode.setAttribute("for", config.id);
        field.labelNode.classList.add("settings-label");

        const info = documentObject.createElement("div");
        info.className = "settings-row-info";
        if (config.scopeBucket !== null) {
            const labelRow = documentObject.createElement("div");
            labelRow.className = "settings-label-row";
            labelRow.append(
                field.labelNode,
                buildScopeBadge(documentObject, ui, config.scopeBucket)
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
        field.root.replaceChildren(info, config.control, field.errorNode);
        return field.root;
    }

    const row = documentObject.createElement("div");
    row.className = "settings-row";

    const info = documentObject.createElement("div");
    info.className = "settings-row-info";

    const heading = documentObject.createElement(config.id ? "label" : "span");
    heading.className = "settings-label";
    if (config.id) {
        heading.setAttribute("for", config.id);
    }
    heading.textContent = config.title;

    if (config.scopeBucket !== null) {
        const labelRow = documentObject.createElement("div");
        labelRow.className = "settings-label-row";
        labelRow.append(heading, buildScopeBadge(documentObject, ui, config.scopeBucket));
        info.appendChild(labelRow);
    } else {
        info.appendChild(heading);
    }

    const note = documentObject.createElement("p");
    note.className = "muted-note";
    note.textContent = config.description;
    info.appendChild(note);

    row.append(info, config.control);
    return row;
}

function buildScopeBadge(documentObject, ui, scopeBucket) {
    if (typeof ui?.components?.createBadge === "function") {
        return ui.components.createBadge(documentObject, {
            attrs: { "data-settings-scope-badge": scopeBucket },
            className: "settings-scope-badge",
            label: SCOPE_BADGE_LABELS[scopeBucket],
            tone: scopeBucket === "vault_shared" ? "accent" : "neutral",
        });
    }
    const badge = documentObject.createElement("span");
    badge.className = "settings-scope-badge";
    badge.setAttribute("data-settings-scope-badge", scopeBucket);
    badge.textContent = SCOPE_BADGE_LABELS[scopeBucket];
    return badge;
}

function buildSelectControl(documentObject, ui, config) {
    if (typeof ui?.components?.createSelect === "function") {
        const select = ui.components.createSelect(documentObject, {
            ariaLabel: config.title,
            attrs: { id: config.id },
            className: "select-input app-screenshot-settings-field-control",
            onChange: config.onChange,
            options: config.options,
            signal: config.signal ?? undefined,
            size: "sm",
        });
        select.id = config.id;
        return select;
    }
    const select = documentObject.createElement("select");
    select.id = config.id;
    select.className = "select-input app-screenshot-settings-field-control";
    select.setAttribute("aria-label", config.title);
    for (const option of config.options) {
        const optionElement = documentObject.createElement("option");
        optionElement.value = option.value;
        optionElement.textContent = option.label;
        select.appendChild(optionElement);
    }
    select.addEventListener(
        "change",
        () => config.onChange(select.value),
        config.signal ? { signal: config.signal } : undefined
    );
    return select;
}

function buildSettingsSection(documentObject, ui, config) {
    if (typeof ui?.components?.createSection === "function") {
        return ui.components.createSection(documentObject, {
            children: config.children,
            className: "app-screenshot-settings-section",
            description: config.description,
            title: config.title,
        }).root;
    }
    const section = documentObject.createElement("section");
    section.className = "skit-section app-screenshot-settings-section";
    const heading = documentObject.createElement("h3");
    heading.className = "skit-section-title";
    heading.textContent = config.title;
    const description = documentObject.createElement("p");
    description.className = "skit-section-description";
    description.textContent = config.description;
    section.append(heading, description, ...config.children);
    return section;
}

function buildToggleControl(documentObject, ui, config) {
    if (typeof ui?.components?.createToggle === "function") {
        const handle = ui.components.createToggle(documentObject, {
            ariaLabel: config.label,
            checked: false,
            onChange: config.onChange,
            signal: config.signal ?? undefined,
        });
        handle.button.id = config.id;
        return handle;
    }
    let checked = false;
    const root = documentObject.createElement("div");
    root.className = "skit-toggle-row";
    const button = documentObject.createElement("button");
    button.type = "button";
    button.id = config.id;
    button.className = "skit-toggle";
    button.setAttribute("role", "switch");
    button.setAttribute("aria-label", config.label);
    button.setAttribute("aria-checked", "false");
    const thumb = documentObject.createElement("span");
    thumb.className = "skit-toggle-thumb";
    button.appendChild(thumb);
    const setChecked = (nextValue) => {
        checked = Boolean(nextValue);
        button.setAttribute("aria-checked", checked ? "true" : "false");
    };
    const setDisabled = (nextDisabled) => {
        button.disabled = Boolean(nextDisabled);
        if (button.disabled) {
            button.setAttribute("aria-disabled", "true");
        } else {
            button.removeAttribute("aria-disabled");
        }
    };
    button.addEventListener(
        "click",
        () => {
            if (button.disabled) {
                return;
            }
            setChecked(!checked);
            config.onChange(checked);
        },
        config.signal ? { signal: config.signal } : undefined
    );
    root.appendChild(button);
    return {
        button,
        isChecked: () => checked,
        root,
        setChecked,
        setDisabled,
    };
}

function createSettingsScope(ui) {
    if (typeof ui?.dom?.createDisposableScope === "function") {
        return ui.dom.createDisposableScope(null);
    }
    const controller = new AbortController();
    return {
        dispose: () => controller.abort(),
        signal: controller.signal,
    };
}
