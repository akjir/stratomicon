// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Obsidian-aligned Vault Switcher popover and Manage Vaults modal controller.
 *
 * Owns the bottom-ribbon vault hover tooltip, quick vault switcher popover, custom Stratomicon
 * brand logo, two-column Manage vaults modal (closed via backdrop click, Escape, or opening a
 * vault, with no close buttons), Create/Open/Rename/Move sub-views, 3-dot vault options menu,
 * and placeholder language selector.
 */

import { createStratomiconBrandLogo } from "./brand_logo.js";
import { writeClipboardTextWithFallback } from "./shell_clipboard.js";
import { createShellIcon } from "./shell_icons.js";

const DEFAULT_LANGUAGE_CODE = "en";
const TRAILING_SLASH_PATTERN = /\/+$/;

export { createStratomiconBrandLogo };

/**
 * Creates the Vault Switcher and Manage Vaults controller bound to App Shell skeleton elements.
 * @param {{ addListener: (target: any, event: string, handler: Function, capture?: boolean) => void, contextMenu: ContextMenuController, documentObject: Document, elements: Record<string, any>, globalObject: StratomiconGlobalObject, onBeforeVaultChange?: () => Promise<void> | void, onCopyText?: (text: string) => Promise<boolean>, onLanguageChange: (languageCode: string) => void, onNotify: (message: string, tone?: string) => void, onOpenVault: (rawPath: string | null, openOptions?: { mustExist?: boolean, seedIfEmpty?: boolean, throwOnError?: boolean }) => Promise<VaultSnapshot | null>, onVaultActivated: (snapshot: VaultSnapshot, statusMessage?: string) => Promise<VaultSnapshot | void> }} options Controller dependencies.
 * @returns {ShellVaultController}
 */
export function createVaultViewController(options) {
    const {
        addListener,
        contextMenu,
        documentObject,
        elements,
        globalObject,
        onBeforeVaultChange,
        onCopyText,
        onLanguageChange,
        onNotify,
        onOpenVault,
        onVaultActivated,
    } = options;

    const state = {
        activeVaultId: null,
        activeVaultPath: null,
        coreVersion: "0.1.0",
        disposed: false,
        folderPickerAvailable: false,
        language: DEFAULT_LANGUAGE_CODE,
        modalView: "overview",
        popoverOpen: false,
        selectedVaultForAction: null,
        transport: null,
        vaults: [],
    };

    const findActiveVault = () =>
        state.vaults.find((entry) =>
            isVaultEntryActive(entry, state.activeVaultId, state.activeVaultPath)
        );

    const syncRibbonTooltip = () => {
        if (!elements.ribbonVaultButton) {
            return;
        }
        const currentName = findActiveVault()?.name ?? formatVaultShortName(state.activeVaultPath);
        const label =
            currentName.length > 0 ? `Switch vault (Current: ${currentName})` : "Switch vault";
        elements.ribbonVaultButton.title = label;
        elements.ribbonVaultButton.setAttribute("aria-label", label);
    };

    const syncVersionLabel = () => {
        if (elements.vaultManagerVersion) {
            elements.vaultManagerVersion.textContent = `Version ${state.coreVersion}`;
        }
    };

    const syncLanguageControl = () => {
        if (elements.vaultLanguageSelect) {
            elements.vaultLanguageSelect.value = state.language;
        }
    };

    const closeQuickSwitcher = () => {
        state.popoverOpen = false;
        if (elements.vaultSwitcherPopover) {
            elements.vaultSwitcherPopover.hidden = true;
            elements.vaultSwitcherPopover.replaceChildren();
        }
        if (elements.ribbonVaultButton) {
            elements.ribbonVaultButton.setAttribute("aria-expanded", "false");
        }
    };

    const showOverviewView = () => {
        state.modalView = "overview";
        state.selectedVaultForAction = null;
        if (elements.vaultManagerOverview) {
            elements.vaultManagerOverview.hidden = false;
        }
        if (elements.vaultManagerSubview) {
            elements.vaultManagerSubview.hidden = true;
            elements.vaultManagerSubview.replaceChildren();
        }
    };

    const isVaultRequired = () => state.activeVaultPath === null;

    const syncVaultModalMode = () => {
        if (!elements.vaultModal) {
            return;
        }
        const required = isVaultRequired();
        elements.vaultModal.classList.toggle("vault-modal-required", required);
        if (required) {
            elements.vaultModal.setAttribute("data-vault-required", "true");
        } else {
            elements.vaultModal.removeAttribute("data-vault-required");
        }
    };

    const closeVaultManager = (closeOptions = {}) => {
        if (!closeOptions.force && isVaultRequired()) {
            return;
        }
        contextMenu.close();
        showOverviewView();
        if (elements.vaultModal) {
            elements.vaultModal.hidden = true;
        }
    };

    const renderSidebar = () =>
        renderVaultSidebarList(documentObject, elements.vaultManagerList, state, {
            onOpenMenu: openVaultContextMenu,
            onSelect: (entry) => void handleSwitchToVault(entry),
        });

    const renderSwitcher = () =>
        renderQuickSwitcherList(documentObject, elements.vaultSwitcherPopover, state, {
            onManage: () => {
                closeQuickSwitcher();
                openVaultManager();
            },
            onSelect: (entry) => void handleSwitchToVault(entry),
        });

    const syncVaultLists = () => {
        syncRibbonTooltip();
        renderSidebar();
        if (state.popoverOpen) {
            renderSwitcher();
        }
    };

    const applyRegistrySnapshot = (registry) => {
        if (!registry || !Array.isArray(registry.vaults)) {
            return;
        }
        state.activeVaultId = registry.activeVaultId ?? null;
        if (registry.activeVaultPath === null || typeof registry.activeVaultPath === "string") {
            state.activeVaultPath = registry.activeVaultPath;
        }
        state.vaults = registry.vaults;
        syncVaultModalMode();
        syncVaultLists();
    };

    const refreshVaults = async () => {
        if (state.disposed) {
            return null;
        }
        if (!state.transport || typeof state.transport.listVaults !== "function") {
            syncRibbonTooltip();
            renderSidebar();
            return null;
        }
        try {
            const registry = await state.transport.listVaults();
            if (state.disposed) {
                return null;
            }
            applyRegistrySnapshot(registry);
            return registry;
        } catch {
            if (state.disposed) {
                return null;
            }
            syncRibbonTooltip();
            renderSidebar();
            return null;
        }
    };

    const handleSwitchToVault = async (vaultEntry) => {
        closeQuickSwitcher();
        if (!vaultEntry) {
            return;
        }
        if (isVaultEntryActive(vaultEntry, state.activeVaultId, state.activeVaultPath)) {
            closeVaultManager();
            return;
        }
        const opened = await onOpenVault(vaultEntry.path, { mustExist: true, seedIfEmpty: false });
        if (opened !== null) {
            closeVaultManager();
        }
    };

    const handleCopyVaultId = async (vaultEntry) => {
        if (state.disposed || typeof vaultEntry?.id !== "string" || vaultEntry.id.length === 0) {
            return;
        }
        let copied = false;
        try {
            copied = Boolean(
                typeof onCopyText === "function"
                    ? await onCopyText(vaultEntry.id)
                    : await writeClipboardTextWithFallback(vaultEntry.id, {
                          documentObject,
                          globalObject,
                          isDisposed: () => state.disposed,
                          transport: state.transport,
                      })
            );
        } catch {
            copied = false;
        }
        if (state.disposed) {
            return;
        }
        if (copied) {
            onNotify(`Copied vault ID: ${vaultEntry.id}`, "success");
            return;
        }
        onNotify(`Vault ID: ${vaultEntry.id}`, "info");
    };

    const handleRevealVault = async (vaultEntry) => {
        if (state.disposed) {
            return;
        }
        if (!state.transport || typeof state.transport.revealVaultInExplorer !== "function") {
            onNotify("Opening vaults in system explorer is unavailable.", "error");
            return;
        }
        try {
            await state.transport.revealVaultInExplorer(vaultEntry.id);
        } catch (error) {
            if (!state.disposed) {
                onNotify(formatVaultError(error), "error");
            }
        }
    };

    const handleRemoveVault = async (vaultEntry) => {
        if (
            state.disposed ||
            !state.transport ||
            typeof state.transport.removeVaultFromList !== "function"
        ) {
            return;
        }
        try {
            const updatedRegistry = await state.transport.removeVaultFromList(vaultEntry.id);
            if (state.disposed) {
                return;
            }
            applyRegistrySnapshot(updatedRegistry);
            onNotify(`Removed ${vaultEntry.name} from vault list.`, "info");
            if (state.selectedVaultForAction?.id === vaultEntry.id) {
                showOverviewView();
            }
        } catch (error) {
            if (!state.disposed) {
                onNotify(formatVaultError(error), "error");
            }
        }
    };

    const openVaultContextMenu = (vaultEntry, triggerElement, event) => {
        const anchor = resolveMenuCoordinates(triggerElement, event);
        contextMenu.open(
            anchor.x,
            anchor.y,
            buildVaultContextMenuItems(vaultEntry, {
                onCopyId: (entry) => void handleCopyVaultId(entry),
                onMove: openMoveVaultView,
                onRemove: (entry) => void handleRemoveVault(entry),
                onRename: openRenameVaultView,
                onReveal: (entry) => void handleRevealVault(entry),
            })
        );
    };

    const openQuickSwitcher = () => {
        if (!elements.vaultSwitcherPopover) {
            return;
        }
        renderSwitcher();
        elements.vaultSwitcherPopover.hidden = false;
        state.popoverOpen = true;
        if (elements.ribbonVaultButton) {
            elements.ribbonVaultButton.setAttribute("aria-expanded", "true");
        }
        void refreshVaults();
    };

    const openVaultManager = () => {
        closeQuickSwitcher();
        showOverviewView();
        syncVersionLabel();
        syncLanguageControl();
        syncVaultModalMode();
        renderSidebar();
        if (elements.vaultModal) {
            elements.vaultModal.hidden = false;
        }
        void refreshVaults();
    };

    const canBrowseFolders = () =>
        state.folderPickerAvailable &&
        state.transport?.kind === "tauri" &&
        typeof state.transport?.pickFolder === "function";

    const browseIntoInput = async (pathInput, errorBanner, dialogTitle = null) => {
        if (state.disposed || !canBrowseFolders()) {
            return;
        }
        try {
            const picked = await state.transport.pickFolder(
                pathInput.value.trim() || null,
                dialogTitle
            );
            if (state.disposed) {
                return;
            }
            if (typeof picked === "string" && picked.length > 0) {
                pathInput.value = picked;
                pathInput.dispatchEvent(
                    typeof Event === "function"
                        ? new Event("input", { bubbles: true })
                        : { type: "input" }
                );
            }
        } catch (error) {
            if (!state.disposed) {
                setInlineError(errorBanner, formatVaultError(error));
            }
        }
    };

    const completeVaultMutation = async (result, message) => {
        applyRegistrySnapshot(result.registry);
        if (result.activeVaultChanged && result.snapshot) {
            await onVaultActivated(result.snapshot, message);
        } else {
            onNotify(message, "success");
        }
        showOverviewView();
    };

    const openCreateVaultView = () => {
        state.modalView = "create";
        const shell = mountSubViewShell(
            documentObject,
            elements,
            "Create new vault",
            "Pick a name and location for your new Stratomicon vault.",
            showOverviewView
        );
        if (!shell) {
            return;
        }
        const { errorBanner, form } = shell;
        const nameField = buildLabeledField(
            documentObject,
            "vault-create-name-input",
            "Vault name",
            "My vault",
            ""
        );
        const defaultParent =
            findActiveVault()?.parentPath || extractParentPath(state.activeVaultPath);
        const locationField = buildPathField(
            documentObject,
            "vault-create-location-input",
            "Location",
            "Parent folder path",
            defaultParent,
            canBrowseFolders(),
            () => void browseIntoInput(locationField.input, errorBanner, "Select vault parent folder")
        );
        form.appendChild(nameField.wrapper);
        form.appendChild(locationField.wrapper);

        appendPathPreview(documentObject, form, [nameField.input, locationField.input], () => {
            const parent = locationField.input.value.trim().replace(TRAILING_SLASH_PATTERN, "");
            const name = nameField.input.value.trim();
            return parent.length > 0 && name.length > 0
                ? `Target folder: ${parent}/${name}`
                : "Enter a vault name and parent folder.";
        });

        const seedToggle = buildCheckboxToggle(
            documentObject,
            "vault-create-seed-checkbox",
            "Include starter notes"
        );
        form.appendChild(seedToggle.wrapper);
        form.appendChild(
            buildSubViewSubmitActions(documentObject, "vault-create-submit-button", "Create")
        );

        bindSubViewSubmit(form, errorBanner, async () => {
            const vaultName = nameField.input.value.trim();
            const parentPath = locationField.input.value.trim();
            if (vaultName.length === 0 || parentPath.length === 0) {
                setInlineError(errorBanner, "Vault name and location are required.");
                return;
            }
            if (!state.transport || typeof state.transport.createVault !== "function") {
                setInlineError(errorBanner, "Creating vaults is unavailable on this transport.");
                return;
            }
            if (typeof onBeforeVaultChange === "function") {
                await onBeforeVaultChange();
            }
            const result = await state.transport.createVault(
                parentPath,
                vaultName,
                Boolean(seedToggle.checkbox.checked)
            );
            applyRegistrySnapshot(result.registry);
            if (result.snapshot) {
                await onVaultActivated(result.snapshot, `Created vault ${result.vault.name}.`);
            }
            closeVaultManager();
        });
        focusInputIfAvailable(nameField.input);
    };

    const openFolderVaultView = () => {
        state.modalView = "open";
        const shell = mountSubViewShell(
            documentObject,
            elements,
            "Open folder as vault",
            "Choose an existing folder of .nom files.",
            showOverviewView
        );
        if (!shell) {
            return;
        }
        const { errorBanner, form } = shell;
        const pathField = buildPathField(
            documentObject,
            "vault-open-folder-input",
            "Folder path",
            "Existing local folder path",
            "",
            canBrowseFolders(),
            () => void browseIntoInput(pathField.input, errorBanner, "Select vault folder")
        );
        form.appendChild(pathField.wrapper);
        form.appendChild(
            buildSubViewSubmitActions(documentObject, "vault-open-folder-submit-button", "Open")
        );

        bindSubViewSubmit(form, errorBanner, async () => {
            const candidate = pathField.input.value.trim();
            if (candidate.length === 0) {
                setInlineError(errorBanner, "Folder path must not be empty.");
                return;
            }
            const opened = await onOpenVault(candidate, {
                mustExist: true,
                seedIfEmpty: false,
                throwOnError: true,
            });
            if (opened !== null) {
                closeVaultManager();
            }
        });
        focusInputIfAvailable(pathField.input);
    };

    const openRenameVaultView = (vaultEntry) => {
        state.modalView = "rename";
        state.selectedVaultForAction = vaultEntry;
        const shell = mountSubViewShell(
            documentObject,
            elements,
            "Rename vault",
            `Current path: ${vaultEntry.path}`,
            showOverviewView
        );
        if (!shell) {
            return;
        }
        const { errorBanner, form } = shell;
        const nameField = buildLabeledField(
            documentObject,
            "vault-rename-input",
            "New vault name",
            "Vault name",
            vaultEntry.name
        );
        form.appendChild(nameField.wrapper);
        form.appendChild(
            buildSubViewSubmitActions(documentObject, "vault-rename-submit-button", "Rename")
        );

        bindSubViewSubmit(form, errorBanner, async () => {
            const nextName = nameField.input.value.trim();
            if (nextName.length === 0) {
                setInlineError(errorBanner, "Vault name must not be empty.");
                return;
            }
            if (!state.transport || typeof state.transport.renameVault !== "function") {
                setInlineError(errorBanner, "Renaming vaults is unavailable on this transport.");
                return;
            }
            if (typeof onBeforeVaultChange === "function") {
                await onBeforeVaultChange();
            }
            const result = await state.transport.renameVault(vaultEntry.id, nextName);
            await completeVaultMutation(result, `Renamed vault to ${result.vault.name}.`);
        });
        focusInputIfAvailable(nameField.input);
    };

    const openMoveVaultView = (vaultEntry) => {
        state.modalView = "move";
        state.selectedVaultForAction = vaultEntry;
        const shell = mountSubViewShell(
            documentObject,
            elements,
            "Move vault",
            `Current path: ${vaultEntry.path}`,
            showOverviewView
        );
        if (!shell) {
            return;
        }
        const { errorBanner, form } = shell;
        const destinationField = buildPathField(
            documentObject,
            "vault-move-location-input",
            "Destination parent folder",
            "Destination directory path",
            vaultEntry.parentPath,
            canBrowseFolders(),
            () => void browseIntoInput(destinationField.input, errorBanner, "Select destination folder")
        );
        form.appendChild(destinationField.wrapper);

        appendPathPreview(documentObject, form, [destinationField.input], () => {
            const parent = destinationField.input.value.trim().replace(TRAILING_SLASH_PATTERN, "");
            return parent.length > 0
                ? `New location: ${parent}/${vaultEntry.name}`
                : "Enter a destination folder path.";
        });
        form.appendChild(
            buildSubViewSubmitActions(documentObject, "vault-move-submit-button", "Move")
        );

        bindSubViewSubmit(form, errorBanner, async () => {
            const destination = destinationField.input.value.trim();
            if (destination.length === 0) {
                setInlineError(errorBanner, "Destination folder must not be empty.");
                return;
            }
            if (!state.transport || typeof state.transport.moveVault !== "function") {
                setInlineError(errorBanner, "Moving vaults is unavailable on this transport.");
                return;
            }
            if (typeof onBeforeVaultChange === "function") {
                await onBeforeVaultChange();
            }
            const result = await state.transport.moveVault(vaultEntry.id, destination);
            await completeVaultMutation(result, `Moved vault to ${result.vault.path}.`);
        });
        focusInputIfAvailable(destinationField.input);
    };

    addListener(elements.ribbonVaultButton, "click", (event) => {
        event.stopPropagation();
        if (state.popoverOpen) {
            closeQuickSwitcher();
        } else {
            openQuickSwitcher();
        }
    });
    addListener(elements.vaultCreateOpenButton, "click", openCreateVaultView);
    addListener(elements.vaultOpenFolderButton, "click", openFolderVaultView);
    addListener(elements.vaultLanguageSelect, "change", () => {
        const selected = elements.vaultLanguageSelect?.value || DEFAULT_LANGUAGE_CODE;
        state.language = selected;
        onLanguageChange(selected);
    });
    addListener(elements.vaultModal, "click", (event) => {
        if (event.target === elements.vaultModal) {
            closeVaultManager();
        }
    });
    addListener(documentObject, "mousedown", (event) => {
        if (!state.popoverOpen) {
            return;
        }
        const insidePopover = elements.vaultSwitcherPopover?.contains?.(event.target);
        const onTrigger = elements.ribbonVaultButton?.contains?.(event.target);
        if (!insidePopover && !onTrigger) {
            closeQuickSwitcher();
        }
    });
    addListener(documentObject, "keydown", (event) => {
        if (event.key !== "Escape" || contextMenu.isOpen()) {
            return;
        }
        if (state.popoverOpen) {
            event.preventDefault();
            closeQuickSwitcher();
            return;
        }
        if (elements.vaultModal && !elements.vaultModal.hidden) {
            event.preventDefault();
            if (state.modalView !== "overview") {
                showOverviewView();
            } else {
                closeVaultManager();
            }
        }
    });

    if (elements.vaultLogoHost) {
        elements.vaultLogoHost.replaceChildren(createStratomiconBrandLogo(documentObject));
    }
    syncVersionLabel();
    syncLanguageControl();
    syncRibbonTooltip();

    return {
        closeQuickSwitcher,
        closeVaultManager,
        dispose() {
            state.disposed = true;
            state.transport = null;
            closeQuickSwitcher();
            closeVaultManager({ force: true });
        },
        openQuickSwitcher,
        openVaultManager,
        refreshVaults,
        setCoreVersion(version) {
            if (typeof version === "string" && version.trim().length > 0) {
                state.coreVersion = version.trim();
                syncVersionLabel();
            }
        },
        setFolderPickerAvailable(available) {
            state.folderPickerAvailable = Boolean(available);
        },
        setLanguage(languageCode) {
            if (typeof languageCode === "string" && languageCode.trim().length > 0) {
                state.language = languageCode.trim();
                syncLanguageControl();
            }
        },
        setTransport(transport) {
            state.transport = transport;
        },
        setVaultPath(vaultPath) {
            state.activeVaultPath = vaultPath ?? null;
            if (state.activeVaultPath === null) {
                state.activeVaultId = null;
            }
            syncVaultModalMode();
            syncVaultLists();
        },
    };
}

/**
 * Appends a live-updating path preview note bound to one or more form inputs.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLFormElement} form Target form element.
 * @param {Array<HTMLInputElement>} inputs Inputs that update the preview on input events.
 * @param {() => string} formatText Preview formatter callback.
 */
function appendPathPreview(documentObject, form, inputs, formatText) {
    const preview = documentObject.createElement("p");
    preview.className = "muted-note vault-path-preview";
    const updatePreview = () => {
        preview.textContent = formatText();
    };
    updatePreview();
    for (const input of inputs) {
        input.addEventListener("input", updatePreview);
    }
    form.appendChild(preview);
}

/**
 * Binds an async sub-view form submit handler with unified error banner clearing and formatting.
 * @param {HTMLFormElement} form Target form element.
 * @param {HTMLElement} errorBanner Inline error banner element.
 * @param {() => Promise<void>} onSubmit Async submission body.
 */
function bindSubViewSubmit(form, errorBanner, onSubmit) {
    form.addEventListener("submit", async (event) => {
        event.preventDefault();
        setInlineError(errorBanner, "");
        try {
            await onSubmit();
        } catch (error) {
            setInlineError(errorBanner, formatVaultError(error));
        }
    });
}

/**
 * Builds a labeled checkbox toggle control for vault sub-view forms.
 * @param {Document} documentObject DOM document factory.
 * @param {string} id Checkbox element ID.
 * @param {string} labelText Checkbox label text.
 * @returns {{ checkbox: HTMLInputElement, wrapper: HTMLLabelElement }}
 */
function buildCheckboxToggle(documentObject, id, labelText) {
    const wrapper = documentObject.createElement("label");
    wrapper.className = "settings-checkbox-toggle";
    const checkbox = documentObject.createElement("input");
    checkbox.type = "checkbox";
    checkbox.id = id;
    checkbox.checked = false;
    const textSpan = documentObject.createElement("span");
    textSpan.textContent = labelText;
    wrapper.appendChild(checkbox);
    wrapper.appendChild(textSpan);
    return { checkbox, wrapper };
}

/**
 * Creates a single labeled text input block using safe DOM APIs.
 * @param {Document} documentObject DOM document factory.
 * @param {string} id Input element ID.
 * @param {string} labelText Field label text.
 * @param {string} placeholder Placeholder text.
 * @param {string} initialValue Initial value.
 * @returns {{ input: HTMLInputElement, wrapper: HTMLElement }}
 */
function buildLabeledField(documentObject, id, labelText, placeholder, initialValue) {
    const wrapper = documentObject.createElement("div");
    wrapper.className = "field-stack-compact";
    const label = documentObject.createElement("label");
    label.className = "settings-label";
    label.setAttribute("for", id);
    label.textContent = labelText;

    const input = documentObject.createElement("input");
    input.id = id;
    input.type = "text";
    input.className = "text-input";
    input.placeholder = placeholder;
    input.value = initialValue;
    wrapper.appendChild(label);
    wrapper.appendChild(input);
    return { input, wrapper };
}

/**
 * Creates a directory path input block with an optional native Browse button.
 * @param {Document} documentObject DOM document factory.
 * @param {string} id Input element ID.
 * @param {string} labelText Field label text.
 * @param {string} placeholder Input placeholder text.
 * @param {string} initialValue Initial input value.
 * @param {boolean} showBrowse True when a native folder picker is supported on this platform.
 * @param {() => void} onBrowse Click handler for the Browse button.
 * @returns {{ input: HTMLInputElement, wrapper: HTMLElement }}
 */
function buildPathField(
    documentObject,
    id,
    labelText,
    placeholder,
    initialValue,
    showBrowse,
    onBrowse
) {
    const { input, wrapper } = buildLabeledField(
        documentObject,
        id,
        labelText,
        placeholder,
        initialValue
    );
    input.className = "text-input mono-input";
    const row = documentObject.createElement("div");
    row.className = "vault-path-row";
    row.appendChild(input);
    if (showBrowse) {
        const browseButton = documentObject.createElement("button");
        browseButton.type = "button";
        browseButton.className = "btn";
        browseButton.textContent = "Browse";
        browseButton.addEventListener("click", onBrowse);
        row.appendChild(browseButton);
    }
    wrapper.appendChild(row);
    return { input, wrapper };
}

/**
 * Builds one vault menuitem button for the quick switcher popover.
 * @param {Document} documentObject DOM document factory.
 * @param {VaultEntry} vaultEntry Vault registry descriptor.
 * @param {boolean} isActive True when this vault is currently open.
 * @param {(entry: VaultEntry) => void} onSelect Click handler.
 * @returns {HTMLButtonElement}
 */
function buildQuickSwitcherItem(documentObject, vaultEntry, isActive, onSelect) {
    const itemButton = documentObject.createElement("button");
    itemButton.type = "button";
    itemButton.className = isActive
        ? "vault-switcher-item vault-switcher-item-active"
        : "vault-switcher-item";
    itemButton.setAttribute("role", "menuitem");
    itemButton.setAttribute("data-vault-id", vaultEntry.id);
    itemButton.title = vaultEntry.path;

    const labelSpan = documentObject.createElement("span");
    labelSpan.className = "vault-switcher-item-label";
    labelSpan.textContent = vaultEntry.name;
    itemButton.appendChild(labelSpan);

    if (isActive) {
        itemButton.appendChild(
            createShellIcon(documentObject, "check", "ui-icon-xs vault-switcher-check")
        );
    }
    itemButton.addEventListener("click", () => onSelect(vaultEntry));
    return itemButton;
}

/**
 * Builds the primary submit button footer row for Manage vaults sub-view forms.
 * @param {Document} documentObject DOM document factory.
 * @param {string} buttonId Submit button DOM ID.
 * @param {string} label Submit button text.
 * @returns {HTMLDivElement}
 */
function buildSubViewSubmitActions(documentObject, buttonId, label) {
    const actions = documentObject.createElement("div");
    actions.className = "vault-subview-actions";
    const submitButton = documentObject.createElement("button");
    submitButton.type = "submit";
    submitButton.id = buttonId;
    submitButton.className = "btn btn-accent-solid";
    submitButton.textContent = label;
    actions.appendChild(submitButton);
    return actions;
}

/**
 * Constructs the 3-dot context menu items array for a single vault registry entry.
 * @param {VaultEntry} vaultEntry Target vault descriptor.
 * @param {{ onCopyId: (entry: VaultEntry) => void, onMove: (entry: VaultEntry) => void, onRemove: (entry: VaultEntry) => void, onRename: (entry: VaultEntry) => void, onReveal: (entry: VaultEntry) => void }} handlers Menu action callbacks.
 * @returns {Array<ContextMenuItem>}
 */
function buildVaultContextMenuItems(vaultEntry, handlers) {
    return [
        { icon: "copy", label: "Copy vault ID", onSelect: () => handlers.onCopyId(vaultEntry) },
        { type: "separator" },
        { icon: "edit", label: "Rename vault...", onSelect: () => handlers.onRename(vaultEntry) },
        { icon: "folder-move", label: "Move vault...", onSelect: () => handlers.onMove(vaultEntry) },
        { type: "separator" },
        {
            icon: "folder",
            label: "Reveal vault in system explorer",
            onSelect: () => handlers.onReveal(vaultEntry),
        },
        { type: "separator" },
        {
            danger: true,
            icon: "window-close",
            label: "Remove from list",
            onSelect: () => handlers.onRemove(vaultEntry),
        },
    ];
}

/**
 * Builds one vault list row with select button and 3-dot options button for the Manage vaults sidebar.
 * @param {Document} documentObject DOM document factory.
 * @param {VaultEntry} vaultEntry Vault registry entry.
 * @param {boolean} isActive True when this vault is currently open.
 * @param {(entry: VaultEntry) => void} onSelect Click handler switching to the vault.
 * @param {(entry: VaultEntry, trigger: HTMLElement, event: Event) => void} onOpenMenu Context menu trigger handler.
 * @returns {HTMLDivElement}
 */
function buildVaultSidebarRow(documentObject, vaultEntry, isActive, onSelect, onOpenMenu) {
    const row = documentObject.createElement("div");
    row.className = isActive ? "vault-list-row vault-list-row-active" : "vault-list-row";
    row.setAttribute("data-vault-id", vaultEntry.id);

    const selectButton = documentObject.createElement("button");
    selectButton.type = "button";
    selectButton.className = "vault-list-item-btn";
    selectButton.title = vaultEntry.path;

    const nameSpan = documentObject.createElement("span");
    nameSpan.className = "vault-list-item-name";
    nameSpan.textContent = vaultEntry.name;
    selectButton.appendChild(nameSpan);

    const pathSpan = documentObject.createElement("span");
    pathSpan.className = "vault-list-item-path";
    pathSpan.textContent = vaultEntry.parentPath || vaultEntry.path;
    selectButton.appendChild(pathSpan);
    selectButton.addEventListener("click", () => onSelect(vaultEntry));
    row.appendChild(selectButton);

    const menuButton = documentObject.createElement("button");
    menuButton.type = "button";
    menuButton.className = "icon-btn icon-btn-sm vault-list-item-menu-btn";
    menuButton.setAttribute("aria-haspopup", "menu");
    menuButton.setAttribute("aria-label", `Vault options for ${vaultEntry.name}`);
    menuButton.title = "Vault options";
    menuButton.appendChild(createShellIcon(documentObject, "more-vertical", "ui-icon-xs"));
    menuButton.addEventListener("click", (event) => {
        event.stopPropagation();
        onOpenMenu(vaultEntry, menuButton, event);
    });
    row.appendChild(menuButton);
    return row;
}

/**
 * Extracts the parent directory portion from a normalized vault path string.
 * @param {string | null | undefined} vaultPath Full vault directory path.
 * @returns {string}
 */
function extractParentPath(vaultPath) {
    const cleaned = String(vaultPath ?? "").replace(TRAILING_SLASH_PATTERN, "");
    const slashIndex = cleaned.lastIndexOf("/");
    return slashIndex <= 0 ? "" : cleaned.slice(0, slashIndex);
}

/**
 * Focuses an input element when `focus` is supported by the DOM host.
 * @param {HTMLElement | null | undefined} input Target input element.
 */
function focusInputIfAvailable(input) {
    if (typeof input?.focus === "function") {
        input.focus();
    }
}

/**
 * Formats an unknown error into a concise Sentence-case message.
 * @param {unknown} error Caught error value.
 * @returns {string}
 */
function formatVaultError(error) {
    return error instanceof Error && error.message.length > 0
        ? error.message
        : "Vault operation failed.";
}

/**
 * Extracts a short folder display name from a normalized vault directory path.
 * @param {string | null | undefined} vaultPath Full vault directory path.
 * @returns {string}
 */
function formatVaultShortName(vaultPath) {
    const cleaned = String(vaultPath ?? "").replace(TRAILING_SLASH_PATTERN, "");
    if (cleaned.length === 0) {
        return "";
    }
    const slashIndex = cleaned.lastIndexOf("/");
    return slashIndex === -1 ? cleaned : cleaned.slice(slashIndex + 1);
}

/**
 * Returns true when `vaultEntry` matches the currently active vault identifier or path.
 * @param {VaultEntry} vaultEntry Candidate vault descriptor.
 * @param {string | null} activeVaultId Currently active vault identifier.
 * @param {string | null} activeVaultPath Currently active vault path.
 * @returns {boolean}
 */
function isVaultEntryActive(vaultEntry, activeVaultId, activeVaultPath) {
    if (activeVaultPath === null) {
        return false;
    }
    return (
        (activeVaultId !== null && vaultEntry.id === activeVaultId) ||
        vaultEntry.path === activeVaultPath
    );
}

/**
 * Mounts the shared Manage vaults sub-view container with Back header, error banner, and form.
 * @param {Document} documentObject DOM document factory.
 * @param {Record<string, any>} elements Queried shell DOM elements.
 * @param {string} title Sub-view heading text.
 * @param {string | null | undefined} description Optional helper description.
 * @param {() => void} onBack Click handler returning to the overview pane.
 * @returns {{ errorBanner: HTMLDivElement, form: HTMLFormElement } | null}
 */
function mountSubViewShell(documentObject, elements, title, description, onBack) {
    if (!elements.vaultManagerSubview) {
        return null;
    }
    if (elements.vaultManagerOverview) {
        elements.vaultManagerOverview.hidden = true;
    }
    const wrapper = documentObject.createElement("div");
    wrapper.className = "vault-subview";

    const header = documentObject.createElement("div");
    header.className = "vault-subview-header";
    const backButton = documentObject.createElement("button");
    backButton.type = "button";
    backButton.className = "btn btn-ghost btn-xs vault-subview-back";
    backButton.appendChild(createShellIcon(documentObject, "arrow-left", "ui-icon-xs"));
    const backText = documentObject.createElement("span");
    backText.textContent = "Back";
    backButton.appendChild(backText);
    backButton.addEventListener("click", onBack);
    header.appendChild(backButton);

    const heading = documentObject.createElement("h3");
    heading.className = "vault-subview-title";
    heading.textContent = title;
    header.appendChild(heading);
    wrapper.appendChild(header);

    if (description) {
        const note = documentObject.createElement("p");
        note.className = "muted-note";
        note.textContent = description;
        wrapper.appendChild(note);
    }

    const errorBanner = documentObject.createElement("div");
    errorBanner.className = "error-banner";
    errorBanner.hidden = true;
    wrapper.appendChild(errorBanner);

    const form = documentObject.createElement("form");
    form.className = "vault-subview-form";
    wrapper.appendChild(form);

    elements.vaultManagerSubview.replaceChildren(wrapper);
    elements.vaultManagerSubview.hidden = false;
    return { errorBanner, form };
}

/**
 * Renders the quick vault switcher popover menu items and trailing Manage vaults action.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement | null | undefined} popoverElement Target popover element.
 * @param {{ activeVaultId: string | null, activeVaultPath: string | null, vaults: Array<VaultEntry> }} state Vault view state.
 * @param {{ onManage: () => void, onSelect: (entry: VaultEntry) => void }} handlers Item click callbacks.
 */
function renderQuickSwitcherList(documentObject, popoverElement, state, handlers) {
    if (!popoverElement) {
        return;
    }
    const fragment = documentObject.createDocumentFragment();
    for (const vaultEntry of state.vaults) {
        const isActive = isVaultEntryActive(vaultEntry, state.activeVaultId, state.activeVaultPath);
        fragment.appendChild(
            buildQuickSwitcherItem(documentObject, vaultEntry, isActive, handlers.onSelect)
        );
    }

    if (state.vaults.length > 0) {
        const separator = documentObject.createElement("div");
        separator.className = "vault-switcher-separator";
        separator.setAttribute("role", "separator");
        fragment.appendChild(separator);
    }

    const manageButton = documentObject.createElement("button");
    manageButton.type = "button";
    manageButton.id = "vault-switcher-manage-button";
    manageButton.className = "vault-switcher-item vault-switcher-manage";
    manageButton.setAttribute("role", "menuitem");
    manageButton.appendChild(createShellIcon(documentObject, "vault-manage", "ui-icon-xs"));
    const manageLabel = documentObject.createElement("span");
    manageLabel.className = "vault-switcher-item-label";
    manageLabel.textContent = "Manage vaults...";
    manageButton.appendChild(manageLabel);
    manageButton.addEventListener("click", handlers.onManage);
    fragment.appendChild(manageButton);
    popoverElement.replaceChildren(fragment);
}

/**
 * Renders the Manage vaults modal sidebar list or empty state note.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement | null | undefined} listElement Target sidebar container.
 * @param {{ activeVaultId: string | null, activeVaultPath: string | null, vaults: Array<VaultEntry> }} state Vault view state.
 * @param {{ onOpenMenu: (entry: VaultEntry, trigger: HTMLElement, event: Event) => void, onSelect: (entry: VaultEntry) => void }} handlers Row action callbacks.
 */
function renderVaultSidebarList(documentObject, listElement, state, handlers) {
    if (!listElement) {
        return;
    }
    if (state.vaults.length === 0) {
        const emptyNote = documentObject.createElement("p");
        emptyNote.className = "muted-note vault-list-empty";
        emptyNote.textContent = "No vaults in list yet.";
        listElement.replaceChildren(emptyNote);
        return;
    }
    const fragment = documentObject.createDocumentFragment();
    for (const vaultEntry of state.vaults) {
        const isActive = isVaultEntryActive(vaultEntry, state.activeVaultId, state.activeVaultPath);
        fragment.appendChild(
            buildVaultSidebarRow(
                documentObject,
                vaultEntry,
                isActive,
                handlers.onSelect,
                handlers.onOpenMenu
            )
        );
    }
    listElement.replaceChildren(fragment);
}

/**
 * Resolves viewport anchor coordinates for the 3-dot vault options context menu.
 * @param {HTMLElement | null | undefined} triggerElement Clicked 3-dot button.
 * @param {{ clientX?: number, clientY?: number } | null | undefined} event Click event.
 * @returns {{ x: number, y: number }}
 */
function resolveMenuCoordinates(triggerElement, event) {
    if (triggerElement && typeof triggerElement.getBoundingClientRect === "function") {
        const bounds = triggerElement.getBoundingClientRect();
        if (Number.isFinite(bounds.right) && Number.isFinite(bounds.bottom)) {
            return { x: bounds.right + 4, y: bounds.top };
        }
    }
    return {
        x: Number.isFinite(event?.clientX) ? event.clientX : 260,
        y: Number.isFinite(event?.clientY) ? event.clientY : 120,
    };
}

/**
 * Shows or hides a sub-view inline error banner based on whether `message` is non-empty.
 * @param {HTMLElement | null | undefined} errorBanner Banner element.
 * @param {string} message Sanitized error message or empty string to clear and hide.
 */
function setInlineError(errorBanner, message) {
    if (!errorBanner) {
        return;
    }
    errorBanner.textContent = message;
    errorBanner.hidden = message.length === 0;
}
