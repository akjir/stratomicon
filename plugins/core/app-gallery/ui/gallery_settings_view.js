// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM `Settings -> Gallery` view controller built on `context.ui.components` (`createSection`,
 * `createSelect`, `createToggle`, `createInput`, `createField`, `createButton`, `createBadge`),
 * persisting device-local `gallery_grid_size`, `show_card_info`, and `show_toolbar`, and
 * vault-synced `import_folder` preferences via `context.settings`.
 */

import {
    DEFAULT_GALLERY_PREFERENCES,
    normalizeGalleryPreferences,
    normalizeImportFolder,
} from "./gallery_model.js";

/** @type {ReadonlyArray<{ label: string, value: string }>} */
const GRID_SIZE_OPTIONS = Object.freeze([
    { label: "Small", value: "small" },
    { label: "Medium", value: "medium" },
    { label: "Large", value: "large" },
]);

/** @type {Readonly<Record<"device" | "vault_shared", string>>} */
const SCOPE_BADGE_LABELS = Object.freeze({
    device: "This device",
    vault_shared: "Synced with vault",
});

/**
 * Creates the mount and sync controller for the `Settings -> Gallery` section.
 * @param {{
 *   documentObject: Document,
 *   getPreferences: () => import("./gallery_model.js").GalleryPreferences,
 *   onInvalidInput?: (message: string) => void,
 *   onOpenFileHandlingSettings?: () => void,
 *   onOpenGallery: () => void,
 *   onUpdatePreference: (key: string, value: boolean | string, message: string) => Promise<void>,
 *   ui?: Readonly<StratomiconUiApi> | null,
 * }} options Controller dependencies.
 * @returns {{ mount: (container: HTMLElement) => () => void, sync: () => void }}
 */
export function createGallerySettingsController(options) {
    /**
     * @type {{
     *   gridSizeSelect: HTMLSelectElement,
     *   importFolderInput: HTMLInputElement,
     *   openButton: HTMLButtonElement,
     *   showCardInfoToggle: UiToggleHandle,
     *   showToolbarToggle: UiToggleHandle,
     * } | null}
     */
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
        targetElements.showCardInfoToggle.setChecked(preferences.showCardInfo);
        targetElements.showToolbarToggle.setChecked(preferences.showToolbar);
    };

    const sync = () => {
        syncTarget(activeElements);
    };

    const mount = (container) => {
        const ui = options.ui ?? null;
        const scope = createSettingsScope(ui);
        const documentObject = options.documentObject;
        const root = documentObject.createElement("div");
        root.className = "app-gallery-settings-root";

        const gridSizeSelect = buildSelectControl(documentObject, ui, {
            id: "settings-gallery-grid-size",
            onChange: (value) => {
                void options.onUpdatePreference(
                    "gallery_grid_size",
                    value,
                    "Updated gallery grid size."
                );
            },
            options: GRID_SIZE_OPTIONS,
            signal: scope.signal,
            title: "Gallery grid size",
        });
        const gridSizeRow = buildPreferenceRow(documentObject, ui, {
            control: gridSizeSelect,
            description: "Thumbnail card size used in the Gallery media grid.",
            id: "settings-gallery-grid-size",
            scopeBucket: "device",
            title: "Gallery grid size",
        });

        const showCardInfoToggle = buildToggleControl(documentObject, ui, {
            description:
                "Turn off for a compact media-only grid while keeping full metadata in the Details drawer.",
            id: "settings-gallery-show-card-info",
            label: "Show media info on cards",
            onChange: (checked) => {
                void options.onUpdatePreference(
                    "show_card_info",
                    checked,
                    "Updated gallery card info display."
                );
            },
            scopeBucket: "device",
            signal: scope.signal,
        });

        const showToolbarToggle = buildToggleControl(documentObject, ui, {
            description:
                "Display the top bar with media type tabs, import, thumbnail size, sort, refresh, and item count.",
            id: "settings-gallery-show-toolbar",
            label: "Show gallery toolbar",
            onChange: (checked) => {
                void options.onUpdatePreference(
                    "show_toolbar",
                    checked,
                    "Updated gallery toolbar display."
                );
            },
            scopeBucket: "device",
            signal: scope.signal,
        });

        const importFolderInput = buildInputControl(documentObject, ui, {
            id: "settings-gallery-import-folder",
            onChange: (rawValue) => {
                const normalized = normalizeImportFolder(rawValue, null);
                if (normalized === null) {
                    const current = normalizeGalleryPreferences(options.getPreferences()).importFolder;
                    importFolderInput.value = current;
                    options.onInvalidInput?.(
                        "Enter a valid vault-relative folder path without '..' or invalid characters."
                    );
                    return;
                }
                importFolderInput.value = normalized;
                void options.onUpdatePreference(
                    "import_folder",
                    normalized,
                    "Updated default media import folder."
                );
            },
            placeholder: DEFAULT_GALLERY_PREFERENCES.importFolder,
            signal: scope.signal,
            title: "Default import folder",
        });
        const importRow = buildPreferenceRow(documentObject, ui, {
            control: importFolderInput,
            description:
                "Default vault folder for pasted or imported images and videos when no folder is selected. Leave empty for vault root.",
            id: "settings-gallery-import-folder",
            scopeBucket: "vault_shared",
            title: "Default import folder",
        });

        const openFileHandlingButton = buildActionButton(documentObject, ui, {
            action: "open-file-handling-settings",
            label: "Open Vault & storage",
            onClick: () => options.onOpenFileHandlingSettings?.(),
            signal: scope.signal,
        });
        const tagStorageLinkRow = buildPreferenceRow(documentObject, ui, {
            control: openFileHandlingButton,
            description:
                "Configure whether edited media tags write .xmp sidecars (recommended) or embedded XMP in Vault & storage.",
            scopeBucket: "vault_shared",
            title: "Media tag storage",
        });

        const openGalleryButton = buildActionButton(documentObject, ui, {
            action: "open-gallery-workspace",
            label: "Open Gallery",
            onClick: () => options.onOpenGallery(),
            signal: scope.signal,
        });
        const actionRow = buildPreferenceRow(documentObject, ui, {
            control: openGalleryButton,
            description:
                "Open the vault media gallery to browse, filter, organize, and import images and videos.",
            scopeBucket: null,
            title: "Gallery workspace",
        });

        const displaySection = buildSettingsSection(documentObject, ui, {
            children: [gridSizeRow, showCardInfoToggle.root, showToolbarToggle.root],
            description: "Device-local grid density and display preferences.",
            title: "Display",
        });
        const storageSection = buildSettingsSection(documentObject, ui, {
            children: [importRow, tagStorageLinkRow, actionRow],
            description: "Vault-synced import folder and workspace shortcuts.",
            title: "Import & storage",
        });

        root.append(displaySection, storageSection);
        container.replaceChildren(root);

        const mountedElements = {
            gridSizeSelect,
            importFolderInput,
            openButton: openGalleryButton,
            showCardInfoToggle,
            showToolbarToggle,
        };
        activeElements = mountedElements;
        scope.add(() => {
            if (activeElements === mountedElements) {
                activeElements = null;
            }
        });

        syncTarget(mountedElements);
        return scope.dispose;
    };

    return { mount, sync };
}

/**
 * Builds a compact action button via `createButton` or safe fallback.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiApi> | null} ui Optional host UI kit.
 * @param {{ action: string, label: string, onClick: () => void, signal?: AbortSignal | null }} config Button options.
 * @returns {HTMLButtonElement}
 */
function buildActionButton(documentObject, ui, config) {
    if (typeof ui?.components?.createButton === "function") {
        return ui.components.createButton(documentObject, {
            attrs: { "data-action": config.action },
            label: config.label,
            onClick: config.onClick,
            signal: config.signal ?? undefined,
            size: "xs",
            variant: "default",
        });
    }
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = "btn btn-xs";
    button.setAttribute("data-action", config.action);
    button.textContent = config.label;
    button.addEventListener("click", config.onClick, { signal: config.signal ?? undefined });
    return button;
}

/**
 * Builds a single-line text input via `createInput` or safe fallback.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiApi> | null} ui Optional host UI kit.
 * @param {{ id: string, onChange: (value: string) => void, placeholder: string, signal?: AbortSignal | null, title: string }} config Input options.
 * @returns {HTMLInputElement}
 */
function buildInputControl(documentObject, ui, config) {
    if (typeof ui?.components?.createInput === "function") {
        const input = ui.components.createInput(documentObject, {
            ariaLabel: config.title,
            attrs: { id: config.id },
            className: "text-input app-gallery-settings-input",
            onChange: (value) => config.onChange(value),
            placeholder: config.placeholder,
            signal: config.signal ?? undefined,
            size: "sm",
            type: "text",
        });
        input.id = config.id;
        return input;
    }
    const input = documentObject.createElement("input");
    input.type = "text";
    input.id = config.id;
    input.className = "text-input app-gallery-settings-input";
    input.placeholder = config.placeholder;
    input.setAttribute("aria-label", config.title);
    input.addEventListener("change", () => config.onChange(input.value), {
        signal: config.signal ?? undefined,
    });
    return input;
}

/**
 * Builds one labeled preference row with optional scope badge.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiApi> | null} ui Optional host UI kit.
 * @param {{ control: HTMLElement, description: string, id?: string, scopeBucket: "device" | "vault_shared" | null, title: string }} descriptor Row metadata.
 * @returns {HTMLElement}
 */
function buildPreferenceRow(documentObject, ui, descriptor) {
    const row = documentObject.createElement("div");
    row.className = "settings-row";

    const info = documentObject.createElement("div");
    info.className = "settings-row-info";

    const heading = documentObject.createElement(descriptor.id ? "label" : "div");
    heading.className = "settings-label";
    if (descriptor.id) {
        heading.setAttribute("for", descriptor.id);
    }
    heading.textContent = descriptor.title;

    if (descriptor.scopeBucket !== null) {
        const labelRow = documentObject.createElement("div");
        labelRow.className = "settings-label-row";
        labelRow.append(heading, buildScopeBadge(documentObject, ui, descriptor.scopeBucket));
        info.appendChild(labelRow);
    } else {
        info.appendChild(heading);
    }

    const note = documentObject.createElement("p");
    note.className = "muted-note";
    note.textContent = descriptor.description;
    info.appendChild(note);

    if (descriptor.id && typeof ui?.components?.createField === "function") {
        const field = ui.components.createField(documentObject, {
            control: descriptor.control,
            id: descriptor.id,
            label: descriptor.title,
        });
        field.labelNode.hidden = true;
        row.append(info, field.root);
    } else {
        row.append(info, descriptor.control);
    }
    return row;
}

/**
 * Creates a settings scope badge (`This device` or `Synced with vault`).
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiApi> | null} ui Optional host UI kit.
 * @param {"device" | "vault_shared"} scopeBucket Storage bucket.
 * @returns {HTMLElement}
 */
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

/**
 * Builds a dropdown select via `createSelect` or safe fallback.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiApi> | null} ui Optional host UI kit.
 * @param {{ id: string, onChange: (value: string) => void, options: ReadonlyArray<{ label: string, value: string }>, signal?: AbortSignal | null, title: string }} config Select options.
 * @returns {HTMLSelectElement}
 */
function buildSelectControl(documentObject, ui, config) {
    if (typeof ui?.components?.createSelect === "function") {
        const select = ui.components.createSelect(documentObject, {
            ariaLabel: config.title,
            attrs: { id: config.id },
            className: "select-input",
            onChange: (value) => config.onChange(value),
            options: config.options,
            signal: config.signal ?? undefined,
            size: "sm",
        });
        select.id = config.id;
        return select;
    }
    const select = documentObject.createElement("select");
    select.id = config.id;
    select.className = "select-input";
    select.setAttribute("aria-label", config.title);
    for (const choice of config.options) {
        const opt = documentObject.createElement("option");
        opt.value = choice.value;
        opt.textContent = choice.label;
        select.appendChild(opt);
    }
    select.addEventListener("change", () => config.onChange(select.value), {
        signal: config.signal ?? undefined,
    });
    return select;
}

/**
 * Builds a titled settings section via `createSection` or safe fallback.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiApi> | null} ui Optional host UI kit.
 * @param {{ children: Array<HTMLElement>, description: string, title: string }} config Section metadata.
 * @returns {HTMLElement}
 */
function buildSettingsSection(documentObject, ui, config) {
    if (typeof ui?.components?.createSection === "function") {
        return ui.components.createSection(documentObject, {
            children: config.children,
            className: "app-gallery-settings-section",
            description: config.description,
            title: config.title,
        }).root;
    }
    const section = documentObject.createElement("section");
    section.className = "skit-section app-gallery-settings-section";
    const heading = documentObject.createElement("h3");
    heading.className = "skit-section-title";
    heading.textContent = config.title;
    const desc = documentObject.createElement("p");
    desc.className = "skit-section-description";
    desc.textContent = config.description;
    section.append(heading, desc, ...config.children);
    return section;
}

/**
 * Builds a `role="switch"` toggle row via `createToggle` (mounted directly via `.root` without
 * detaching `.button`) with an optional scope badge inside `.skit-toggle-info`.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiApi> | null} ui Optional host UI kit.
 * @param {{ description?: string, id: string, label: string, onChange: (checked: boolean) => void, scopeBucket?: "device" | "vault_shared" | null, signal?: AbortSignal | null }} config Toggle metadata.
 * @returns {UiToggleHandle}
 */
function buildToggleControl(documentObject, ui, config) {
    if (typeof ui?.components?.createToggle === "function") {
        const handle = ui.components.createToggle(documentObject, {
            ariaLabel: config.label,
            checked: false,
            className: "settings-row",
            description: config.description,
            label: config.label,
            onChange: (checked) => config.onChange(checked),
            signal: config.signal ?? undefined,
        });
        handle.button.id = config.id;
        decorateToggleRowWithScopeBadge(documentObject, ui, handle.root, config.scopeBucket ?? null);
        return handle;
    }
    let checked = false;
    const root = documentObject.createElement("div");
    root.className = "skit-toggle-row settings-row";
    const info = documentObject.createElement("div");
    info.className = "skit-toggle-info";
    const labelSpan = documentObject.createElement("span");
    labelSpan.className = "skit-toggle-label settings-label";
    labelSpan.textContent = config.label;
    if (config.scopeBucket) {
        const labelRow = documentObject.createElement("div");
        labelRow.className = "settings-label-row";
        labelRow.append(labelSpan, buildScopeBadge(documentObject, ui, config.scopeBucket));
        info.appendChild(labelRow);
    } else {
        info.appendChild(labelSpan);
    }
    if (typeof config.description === "string" && config.description.length > 0) {
        const desc = documentObject.createElement("span");
        desc.className = "skit-toggle-description";
        desc.textContent = config.description;
        info.appendChild(desc);
    }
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
    button.addEventListener(
        "click",
        () => {
            if (button.disabled) {
                return;
            }
            checked = !checked;
            button.setAttribute("aria-checked", String(checked));
            config.onChange(checked);
        },
        { signal: config.signal ?? undefined }
    );
    root.append(info, button);
    return {
        button,
        isChecked: () => checked,
        root,
        setChecked(next) {
            checked = Boolean(next);
            button.setAttribute("aria-checked", String(checked));
        },
        setDisabled(next) {
            button.disabled = Boolean(next);
        },
    };
}

/**
 * Wraps a `createToggle` label inside `.settings-label-row` with its scope badge when specified.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiApi> | null} ui Optional host UI kit.
 * @param {HTMLElement} toggleRoot Mounted `.skit-toggle-row` container.
 * @param {"device" | "vault_shared" | null} scopeBucket Optional settings storage scope.
 */
function decorateToggleRowWithScopeBadge(documentObject, ui, toggleRoot, scopeBucket) {
    const info = toggleRoot.querySelector?.(".skit-toggle-info");
    const labelNode = info?.querySelector?.(".skit-toggle-label");
    if (!info || !labelNode) {
        return;
    }
    labelNode.classList?.add("settings-label");
    if (scopeBucket === null) {
        return;
    }
    const existingChildren = Array.from(info.childNodes ?? []);
    const labelRow = documentObject.createElement("div");
    labelRow.className = "settings-label-row";
    labelRow.append(labelNode, buildScopeBadge(documentObject, ui, scopeBucket));
    const trailingChildren = existingChildren.filter((child) => child !== labelNode);
    info.replaceChildren(labelRow, ...trailingChildren);
}

/**
 * Creates a disposable mount scope backed by `ui.dom.createDisposableScope` when provided.
 * @param {Readonly<StratomiconUiApi> | null | undefined} ui Optional host UI kit.
 */
function createSettingsScope(ui) {
    if (typeof ui?.dom?.createDisposableScope === "function") {
        return ui.dom.createDisposableScope();
    }
    const controller = new AbortController();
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
            controller.abort();
            for (const runDisposer of [...disposers].reverse()) {
                runDisposer();
            }
            disposers.length = 0;
        },
        signal: controller.signal,
    };
}
