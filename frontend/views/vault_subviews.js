// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM Create, Open, Rename, and Move sub-view form builders for Manage Vaults with
 * POSIX/Windows path normalization, in-flight submission guards, and disposal checks.
 */

import { createShellIcon } from "../shared/icons.js";
import {
    createBanner,
    createButton,
    createCard,
    createField,
    createInput,
    createToggle,
} from "../stratomicon-ui/components.js";
import { enhanceSwitchElement } from "./switch_helpers.js";

const TRAILING_SEPARATOR_PATTERN = /[\\/]+$/;
const WINDOWS_DRIVE_PREFIX_PATTERN = /^[A-Za-z]:$/;

/**
 * Extracts the parent directory portion from a POSIX or Windows vault path string.
 * @param {string | null | undefined} vaultPath Full vault directory path.
 * @returns {string}
 */
export function extractParentPath(vaultPath) {
    const cleaned = String(vaultPath ?? "").replace(TRAILING_SEPARATOR_PATTERN, "");
    const separatorIndex = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\"));
    if (separatorIndex <= 0) {
        return "";
    }
    const parentPrefix = cleaned.slice(0, separatorIndex);
    if (WINDOWS_DRIVE_PREFIX_PATTERN.test(parentPrefix)) {
        return `${parentPrefix}${cleaned[separatorIndex]}`;
    }
    return parentPrefix;
}

/**
 * Formats an unknown error into a concise Sentence-case message.
 * @param {unknown} error Caught error value.
 * @returns {string}
 */
export function formatVaultError(error) {
    return error instanceof Error && error.message.length > 0
        ? error.message
        : "Vault operation failed.";
}

/**
 * Mounts the Create new vault sub-view form with live target-path preview and submit guards.
 * @param {Record<string, any>} context Bound vault sub-view controller context.
 */
export function mountCreateVaultSubView(context) {
    const {
        applyRegistrySnapshot,
        browseIntoInput,
        canBrowseFolders,
        closeVaultManager,
        documentObject,
        elements,
        findActiveVault,
        onBeforeVaultChange,
        onRunVaultTransition,
        onVaultActivated,
        showOverviewView,
        state,
    } = context;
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
    const defaultParent = findActiveVault()?.parentPath || extractParentPath(state.activeVaultPath);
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
        const targetPath = joinVaultPreviewPath(locationField.input.value, nameField.input.value);
        return targetPath.length > 0
            ? `Target folder: ${targetPath}`
            : "Enter a vault name and parent folder.";
    });

    const seedToggle = buildCheckboxToggle(
        documentObject,
        "vault-create-seed-checkbox",
        "Include starter notes"
    );
    form.appendChild(seedToggle.wrapper);
    const submitActions = buildSubViewSubmitActions(
        documentObject,
        "vault-create-submit-button",
        "Create"
    );
    form.appendChild(submitActions.wrapper);

    bindSubViewSubmit(
        form,
        errorBanner,
        async () => {
            if (state.disposed) {
                return;
            }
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
            const targetPreviewPath = joinVaultPreviewPath(parentPath, vaultName);
            await runWithVaultTransitionGuard(
                { onBeforeVaultChange, onRunVaultTransition, state },
                targetPreviewPath,
                true,
                async (transition) => {
                    if (state.disposed || !state.transport || transition.isStale()) {
                        return;
                    }
                    const result = await state.transport.createVault(
                        parentPath,
                        vaultName,
                        Boolean(seedToggle.checkbox.checked)
                    );
                    if (state.disposed || transition.isStale()) {
                        return;
                    }
                    transition.setTargetPath(result.snapshot?.vaultPath ?? result.vault?.path ?? null);
                    applyRegistrySnapshot(result.registry);
                    if (result.snapshot) {
                        await onVaultActivated(
                            result.snapshot,
                            `Created vault ${result.vault.name}.`
                        );
                    }
                    if (state.disposed) {
                        return;
                    }
                    closeVaultManager();
                }
            );
        },
        { isDisposed: () => state.disposed, submitButton: submitActions.submitButton }
    );
    focusInputIfAvailable(nameField.input);
}

/**
 * Mounts the Move vault sub-view form with live destination preview and submit guards.
 * @param {Record<string, any>} context Bound vault sub-view controller context.
 * @param {VaultEntry} vaultEntry Target vault registry entry.
 */
export function mountMoveVaultSubView(context, vaultEntry) {
    const {
        browseIntoInput,
        canBrowseFolders,
        completeVaultMutation,
        documentObject,
        elements,
        findActiveVault,
        onBeforeVaultChange,
        onRunVaultTransition,
        showOverviewView,
        state,
    } = context;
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
        const targetPath = joinVaultPreviewPath(destinationField.input.value, vaultEntry.name);
        return targetPath.length > 0
            ? `New location: ${targetPath}`
            : "Enter a destination folder path.";
    });
    const submitActions = buildSubViewSubmitActions(
        documentObject,
        "vault-move-submit-button",
        "Move"
    );
    form.appendChild(submitActions.wrapper);

    bindSubViewSubmit(
        form,
        errorBanner,
        async () => {
            if (state.disposed) {
                return;
            }
            const destination = destinationField.input.value.trim();
            if (destination.length === 0) {
                setInlineError(errorBanner, "Destination folder must not be empty.");
                return;
            }
            if (!state.transport || typeof state.transport.moveVault !== "function") {
                setInlineError(errorBanner, "Moving vaults is unavailable on this transport.");
                return;
            }
            const willSwitchVault = isTargetVaultActive(vaultEntry, findActiveVault, state);
            const targetPreviewPath = joinVaultPreviewPath(destination, vaultEntry.name);
            await runWithVaultTransitionGuard(
                { onBeforeVaultChange, onRunVaultTransition, state },
                targetPreviewPath,
                willSwitchVault,
                async (transition) => {
                    if (state.disposed || !state.transport || transition.isStale()) {
                        return;
                    }
                    const result = await state.transport.moveVault(vaultEntry.id, destination);
                    if (state.disposed || transition.isStale()) {
                        return;
                    }
                    transition.setTargetPath(result.snapshot?.vaultPath ?? result.vault?.path ?? null);
                    await completeVaultMutation(result, `Moved vault to ${result.vault.path}.`);
                }
            );
        },
        { isDisposed: () => state.disposed, submitButton: submitActions.submitButton }
    );
    focusInputIfAvailable(destinationField.input);
}

/**
 * Mounts the Open folder as vault sub-view form with in-flight submit and disposal guards.
 * @param {Record<string, any>} context Bound vault sub-view controller context.
 */
export function mountOpenFolderVaultSubView(context) {
    const {
        browseIntoInput,
        canBrowseFolders,
        closeVaultManager,
        documentObject,
        elements,
        onOpenVault,
        showOverviewView,
        state,
    } = context;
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
    const submitActions = buildSubViewSubmitActions(
        documentObject,
        "vault-open-folder-submit-button",
        "Open"
    );
    form.appendChild(submitActions.wrapper);

    bindSubViewSubmit(
        form,
        errorBanner,
        async () => {
            if (state.disposed) {
                return;
            }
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
            if (state.disposed) {
                return;
            }
            if (opened !== null) {
                closeVaultManager();
            }
        },
        { isDisposed: () => state.disposed, submitButton: submitActions.submitButton }
    );
    focusInputIfAvailable(pathField.input);
}

/**
 * Mounts the Rename vault sub-view form with in-flight submit and disposal guards.
 * @param {Record<string, any>} context Bound vault sub-view controller context.
 * @param {VaultEntry} vaultEntry Target vault registry entry.
 */
export function mountRenameVaultSubView(context, vaultEntry) {
    const {
        completeVaultMutation,
        documentObject,
        elements,
        findActiveVault,
        onBeforeVaultChange,
        onRunVaultTransition,
        showOverviewView,
        state,
    } = context;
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
    const submitActions = buildSubViewSubmitActions(
        documentObject,
        "vault-rename-submit-button",
        "Rename"
    );
    form.appendChild(submitActions.wrapper);

    bindSubViewSubmit(
        form,
        errorBanner,
        async () => {
            if (state.disposed) {
                return;
            }
            const nextName = nameField.input.value.trim();
            if (nextName.length === 0) {
                setInlineError(errorBanner, "Vault name must not be empty.");
                return;
            }
            if (!state.transport || typeof state.transport.renameVault !== "function") {
                setInlineError(errorBanner, "Renaming vaults is unavailable on this transport.");
                return;
            }
            const willSwitchVault = isTargetVaultActive(vaultEntry, findActiveVault, state);
            const targetPreviewPath = joinVaultPreviewPath(
                vaultEntry.parentPath || extractParentPath(vaultEntry.path),
                nextName
            );
            await runWithVaultTransitionGuard(
                { onBeforeVaultChange, onRunVaultTransition, state },
                targetPreviewPath,
                willSwitchVault,
                async (transition) => {
                    if (state.disposed || !state.transport || transition.isStale()) {
                        return;
                    }
                    const result = await state.transport.renameVault(vaultEntry.id, nextName);
                    if (state.disposed || transition.isStale()) {
                        return;
                    }
                    transition.setTargetPath(result.snapshot?.vaultPath ?? result.vault?.path ?? null);
                    await completeVaultMutation(result, `Renamed vault to ${result.vault.name}.`);
                }
            );
        },
        { isDisposed: () => state.disposed, submitButton: submitActions.submitButton }
    );
    focusInputIfAvailable(nameField.input);
}

/**
 * Shows or hides a sub-view inline error banner based on whether `message` is non-empty.
 * @param {HTMLElement | null | undefined} errorBanner Banner element.
 * @param {string} message Sanitized error message or empty string to clear and hide.
 */
export function setInlineError(errorBanner, message) {
    if (!errorBanner) {
        return;
    }
    const messageNode = errorBanner.querySelector?.(".skit-banner-message") ?? null;
    if (messageNode !== null) {
        messageNode.textContent = message;
    } else {
        errorBanner.textContent = message;
    }
    errorBanner.hidden = message.length === 0;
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
 * Binds an async sub-view form submit handler with per-submit in-flight and disposal guards.
 * @param {HTMLFormElement} form Target form element.
 * @param {HTMLElement} errorBanner Inline error banner element.
 * @param {() => Promise<void>} onSubmit Async submission body.
 * @param {{ isDisposed?: () => boolean, submitButton?: HTMLButtonElement | null }} [submitOptions] Guard and button references.
 */
function bindSubViewSubmit(form, errorBanner, onSubmit, submitOptions = {}) {
    let submitting = false;
    form.addEventListener("submit", async (event) => {
        event.preventDefault();
        if (submitting || submitOptions.isDisposed?.()) {
            return;
        }
        submitting = true;
        if (submitOptions.submitButton) {
            submitOptions.submitButton.disabled = true;
        }
        setInlineError(errorBanner, "");
        try {
            await onSubmit();
        } catch (error) {
            if (!submitOptions.isDisposed?.()) {
                setInlineError(errorBanner, formatVaultError(error));
            }
        } finally {
            submitting = false;
            if (submitOptions.submitButton && !submitOptions.isDisposed?.()) {
                submitOptions.submitButton.disabled = false;
            }
        }
    });
}

/**
 * Builds an accessible pill toggle switch control for vault sub-view forms.
 * @param {Document} documentObject DOM document factory.
 * @param {string} id Switch element ID.
 * @param {string} labelText Switch label text.
 * @returns {{ checkbox: HTMLButtonElement & { checked: boolean }, wrapper: HTMLElement }}
 */
function buildCheckboxToggle(documentObject, id, labelText) {
    const toggle = createToggle(documentObject, {
        ariaLabel: labelText,
        checked: false,
        className: "vault-subview-toggle",
        label: labelText,
    });
    toggle.button.id = id;
    toggle.button.setAttribute("id", id);
    enhanceSwitchElement(toggle.button, {
        onSetChecked(nextChecked) {
            toggle.setChecked(nextChecked);
        },
    });
    return {
        checkbox: /** @type {HTMLButtonElement & { checked: boolean }} */ (toggle.button),
        wrapper: toggle.root,
    };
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
    const input = createInput(documentObject, {
        attrs: { id },
        className: "text-input",
        placeholder,
        value: initialValue,
    });
    input.id = id;
    const field = createField(documentObject, {
        className: "field-stack-sm",
        control: input,
        id,
        label: labelText,
    });
    field.labelNode.className = "skit-field-label settings-label";
    return { input, wrapper: field.root };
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
    const input = createInput(documentObject, {
        attrs: { id },
        className: "text-input mono-input",
        mono: true,
        placeholder,
        value: initialValue,
    });
    input.id = id;
    const field = createField(documentObject, {
        className: "field-stack-sm",
        control: input,
        id,
        label: labelText,
    });
    field.labelNode.className = "skit-field-label settings-label";

    const row = documentObject.createElement("div");
    row.className = "vault-path-row";
    row.appendChild(input);
    if (showBrowse) {
        row.appendChild(
            createButton(documentObject, {
                className: "btn",
                label: "Browse",
                onClick: onBrowse,
            })
        );
    }
    field.root.replaceChildren(field.labelNode, row, field.errorNode);
    return { input, wrapper: field.root };
}

/**
 * Builds the primary submit button footer row for Manage vaults sub-view forms.
 * @param {Document} documentObject DOM document factory.
 * @param {string} buttonId Submit button DOM ID.
 * @param {string} label Submit button text.
 * @returns {{ submitButton: HTMLButtonElement, wrapper: HTMLDivElement }}
 */
function buildSubViewSubmitActions(documentObject, buttonId, label) {
    const wrapper = documentObject.createElement("div");
    wrapper.className = "vault-subview-actions";
    const submitButton = createButton(documentObject, {
        attrs: { id: buttonId },
        className: "btn btn-accent-solid",
        label,
        variant: "solid",
    });
    submitButton.id = buttonId;
    submitButton.type = "submit";
    wrapper.appendChild(submitButton);
    return { submitButton, wrapper };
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
 * Returns true when `vaultEntry` refers to the currently active vault.
 * @param {VaultEntry} vaultEntry Target vault descriptor.
 * @param {(() => VaultEntry | undefined) | undefined} findActiveVault Active vault lookup helper.
 * @param {Record<string, any>} state Vault controller state.
 * @returns {boolean}
 */
function isTargetVaultActive(vaultEntry, findActiveVault, state) {
    const activeEntry = typeof findActiveVault === "function" ? findActiveVault() : undefined;
    if (activeEntry && activeEntry.id === vaultEntry.id) {
        return true;
    }
    return (
        typeof state.activeVaultPath === "string" &&
        state.activeVaultPath.length > 0 &&
        vaultEntry.path === state.activeVaultPath
    );
}

/**
 * Joins a parent directory and child vault folder name preserving Windows or POSIX separators.
 * @param {string} rawParent Raw parent path input string.
 * @param {string} vaultName Child folder name string.
 * @returns {string}
 */
function joinVaultPreviewPath(rawParent, vaultName) {
    const trimmedParent = String(rawParent ?? "").trim();
    const trimmedName = String(vaultName ?? "").trim();
    if (trimmedParent.length === 0 || trimmedName.length === 0) {
        return "";
    }
    const separator = trimmedParent.includes("\\") && !trimmedParent.includes("/") ? "\\" : "/";
    const normalizedParent = trimmedParent.replace(TRAILING_SEPARATOR_PATTERN, "");
    if (normalizedParent.length === 0) {
        return `${separator}${trimmedName}`;
    }
    return `${normalizedParent}${separator}${trimmedName}`;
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
    const header = documentObject.createElement("div");
    header.className = "vault-subview-header";
    const backButton = createButton(documentObject, {
        className: "btn btn-ghost btn-xs vault-subview-back",
        icon: createShellIcon(documentObject, "arrow-left", "ui-icon-xs"),
        label: "Back",
        onClick: onBack,
        size: "xs",
        variant: "ghost",
    });
    header.appendChild(backButton);

    const heading = documentObject.createElement("h3");
    heading.className = "vault-subview-title";
    heading.textContent = title;
    header.appendChild(heading);

    /** @type {Array<HTMLElement>} */
    const children = [header];
    if (description) {
        const note = documentObject.createElement("p");
        note.className = "muted-note";
        note.textContent = description;
        children.push(note);
    }

    const errorMessageNode = documentObject.createElement("div");
    errorMessageNode.className = "skit-banner-message";
    const errorBanner = createBanner(documentObject, {
        children: errorMessageNode,
        className: "error-banner",
        tone: "danger",
    });
    errorBanner.hidden = true;
    children.push(errorBanner);

    const form = documentObject.createElement("form");
    form.className = "vault-subview-form";
    children.push(form);

    const wrapper = createCard(documentObject, {
        children,
        className: "vault-subview",
    });

    elements.vaultManagerSubview.replaceChildren(wrapper);
    elements.vaultManagerSubview.hidden = false;
    return { errorBanner: /** @type {HTMLDivElement} */ (errorBanner), form };
}

/**
 * Runs a vault mutation through the shell transition guard when provided, falling back to
 * `onBeforeVaultChange` in standalone controller tests.
 * @param {{ onBeforeVaultChange?: () => Promise<void> | void, onRunVaultTransition?: Function, state: Record<string, any> }} deps Transition guard dependencies.
 * @param {string} targetPreviewPath Expected destination vault path.
 * @param {boolean} willSwitchVault True when the mutation closes and reopens the active vault.
 * @param {(transition: { isStale: () => boolean, setTargetPath: (nextPath: string | null | undefined) => void }) => Promise<void>} executeMutation Mutation body.
 */
async function runWithVaultTransitionGuard(deps, targetPreviewPath, willSwitchVault, executeMutation) {
    const { onBeforeVaultChange, onRunVaultTransition, state } = deps;
    if (typeof onRunVaultTransition === "function") {
        await onRunVaultTransition(targetPreviewPath, executeMutation, { willSwitchVault });
        return;
    }
    if (typeof onBeforeVaultChange === "function") {
        await onBeforeVaultChange();
    }
    if (state.disposed || !state.transport) {
        return;
    }
    await executeMutation({
        isStale: () => Boolean(state.disposed),
        setTargetPath() {},
    });
}
