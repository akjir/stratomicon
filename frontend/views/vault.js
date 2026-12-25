// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Obsidian-aligned Vault Switcher popover and Manage Vaults modal controller.
 *
 * Coordinates the bottom-ribbon vault hover tooltip, quick vault switcher popover, custom
 * Stratomicon brand logo, two-column Manage vaults modal, sub-view lifecycle, and 3-dot options.
 */

import { createStratomiconBrandLogo } from "../shared/brand_logo.js";
import { writeClipboardTextWithFallback } from "../shared/clipboard.js";
import {
    buildVaultContextMenuItems,
    formatVaultShortName,
    isVaultEntryActive,
    renderQuickSwitcherList,
    renderVaultSidebarList,
    resolveMenuCoordinates,
} from "./vault_lists.js";
import {
    extractParentPath,
    formatVaultError,
    mountCreateVaultSubView,
    mountMoveVaultSubView,
    mountOpenFolderVaultSubView,
    mountRenameVaultSubView,
    setInlineError,
} from "./vault_subviews.js";

const DEFAULT_LANGUAGE_CODE = "en";

export { createStratomiconBrandLogo, extractParentPath, formatVaultShortName };

/**
 * Creates the Vault Switcher and Manage Vaults controller bound to App Shell skeleton elements.
 * @param {{ addListener: (target: any, event: string, handler: Function, capture?: boolean) => void, contextMenu: ContextMenuController, documentObject: Document, elements: Record<string, any>, globalObject: StratomiconGlobalObject, onBeforeVaultChange?: () => Promise<void> | void, onCopyText?: (text: string) => Promise<boolean>, onLanguageChange: (languageCode: string) => void, onModalStateChange?: (() => void) | null, onNotify: (message: string, tone?: string) => void, onOpenVault: (rawPath: string | null, openOptions?: { mustExist?: boolean, seedIfEmpty?: boolean, throwOnError?: boolean }) => Promise<VaultSnapshot | null>, onRunVaultTransition?: <T>(pendingTargetPath: string | null, executeMutation: (transition: { isStale: () => boolean, setTargetPath: (nextPath: string | null | undefined) => void }) => Promise<T>, transitionOptions?: { willSwitchVault?: boolean }) => Promise<T | null>, onVaultActivated: (snapshot: VaultSnapshot, statusMessage?: string) => Promise<VaultSnapshot | void>, platformCapabilities?: PlatformCapabilities | null }} options Controller dependencies.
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
        onModalStateChange = null,
        onNotify,
        onOpenVault,
        onRunVaultTransition,
        onVaultActivated,
    } = options;

    const state = {
        activeVaultId: null,
        activeVaultPath: null,
        capabilitiesGeneration: 0,
        coreVersion: "0.1.0",
        disposed: false,
        folderPickerAvailable: false,
        language: DEFAULT_LANGUAGE_CODE,
        modalView: "overview",
        platformCapabilities: options.platformCapabilities ?? null,
        popoverOpen: false,
        selectedVaultForAction: null,
        transport: null,
        vaults: [],
    };

    const findActiveVault = () =>
        state.vaults.find((entry) =>
            isVaultEntryActive(entry, state.activeVaultId, state.activeVaultPath)
        );

    const canBrowseFolders = () =>
        state.folderPickerAvailable &&
        state.transport?.kind === "tauri" &&
        typeof state.transport?.pickFolder === "function";

    const closeQuickSwitcher = () => {
        state.popoverOpen = false;
        if (elements.vaultSwitcherPopover) {
            elements.vaultSwitcherPopover.hidden = true;
            elements.vaultSwitcherPopover.replaceChildren();
        }
        elements.ribbonVaultButton?.setAttribute("aria-expanded", "false");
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

    const closeVaultManager = (closeOptions = {}) => {
        if (!closeOptions.force && state.activeVaultPath === null) {
            return;
        }
        contextMenu.close();
        showOverviewView();
        if (elements.vaultModal) {
            elements.vaultModal.hidden = true;
        }
        onModalStateChange?.();
    };

    const renderSidebar = () =>
        renderVaultSidebarList(documentObject, elements.vaultManagerList, state, {
            onOpenMenu: openVaultContextMenu,
            onSelect: (entry) =>
                void switchToVaultAction({ closeQuickSwitcher, closeVaultManager, onOpenVault, state }, entry),
        });

    const renderSwitcher = () =>
        renderQuickSwitcherList(documentObject, elements.vaultSwitcherPopover, state, {
            onManage: () => {
                closeQuickSwitcher();
                openVaultManager();
            },
            onSelect: (entry) =>
                void switchToVaultAction({ closeQuickSwitcher, closeVaultManager, onOpenVault, state }, entry),
        });

    const syncVaultLists = () => {
        syncRibbonTooltip(elements, state, findActiveVault);
        renderSidebar();
        if (state.popoverOpen) {
            renderSwitcher();
        }
    };

    const applyRegistrySnapshot = (registry) => {
        if (state.disposed || !registry || !Array.isArray(registry.vaults)) {
            return;
        }
        state.activeVaultId = registry.activeVaultId ?? null;
        if (registry.activeVaultPath === null || typeof registry.activeVaultPath === "string") {
            state.activeVaultPath = registry.activeVaultPath;
        }
        state.vaults = registry.vaults;
        syncVaultModalMode(elements, state);
        syncVaultLists();
    };

    const refreshVaults = () =>
        refreshVaultRegistryAction({ applyRegistrySnapshot, elements, findActiveVault, renderSidebar, state });

    const subViewContext = {
        applyRegistrySnapshot,
        browseIntoInput: (pathInput, errorBanner, dialogTitle) =>
            browseVaultFolderIntoInput(state, canBrowseFolders, pathInput, errorBanner, dialogTitle),
        canBrowseFolders,
        closeVaultManager,
        completeVaultMutation: (result, message) =>
            completeVaultMutationAction(
                { applyRegistrySnapshot, onNotify, onVaultActivated, showOverviewView, state },
                result,
                message
            ),
        documentObject,
        elements,
        findActiveVault,
        onBeforeVaultChange,
        onOpenVault,
        onRunVaultTransition,
        onVaultActivated,
        showOverviewView,
        state,
    };

    const openVaultContextMenu = (vaultEntry, triggerElement, event) => {
        const anchor = resolveMenuCoordinates(triggerElement, event);
        contextMenu.open(
            anchor.x,
            anchor.y,
            buildVaultContextMenuItems(
                vaultEntry,
                {
                    onCopyId: (entry) =>
                        void copyVaultIdAction(
                            { documentObject, globalObject, onCopyText, onNotify, state },
                            entry
                        ),
                    onMove: (entry) => mountMoveVaultSubView(subViewContext, entry),
                    onRemove: (entry) =>
                        void removeVaultAction(
                            { applyRegistrySnapshot, onNotify, showOverviewView, state },
                            entry
                        ),
                    onRename: (entry) => mountRenameVaultSubView(subViewContext, entry),
                    onReveal: (entry) => void revealVaultAction({ onNotify, state }, entry),
                },
                { revealInExplorerSupported: isRevealInExplorerSupported(state) }
            )
        );
    };

    const openQuickSwitcher = () => {
        if (state.disposed || !elements.vaultSwitcherPopover) {
            return;
        }
        renderSwitcher();
        elements.vaultSwitcherPopover.hidden = false;
        state.popoverOpen = true;
        elements.ribbonVaultButton?.setAttribute("aria-expanded", "true");
        void refreshVaults();
    };

    const openVaultManager = () => {
        if (state.disposed) {
            return;
        }
        closeQuickSwitcher();
        showOverviewView();
        syncVersionLabel(elements, state);
        syncLanguageControl(elements, state);
        syncVaultModalMode(elements, state);
        renderSidebar();
        if (elements.vaultModal) {
            elements.vaultModal.hidden = false;
        }
        onModalStateChange?.();
        void refreshVaults();
    };

    bindVaultViewListeners({
        addListener,
        closeQuickSwitcher,
        closeVaultManager,
        contextMenu,
        documentObject,
        elements,
        onLanguageChange,
        openCreateVaultView: () => mountCreateVaultSubView(subViewContext),
        openFolderVaultView: () => mountOpenFolderVaultSubView(subViewContext),
        openQuickSwitcher,
        showOverviewView,
        state,
    });

    if (elements.vaultLogoHost) {
        elements.vaultLogoHost.replaceChildren(createStratomiconBrandLogo(documentObject));
    }
    syncVersionLabel(elements, state);
    syncLanguageControl(elements, state);
    syncRibbonTooltip(elements, state, findActiveVault);

    return {
        closeQuickSwitcher,
        closeVaultManager,
        dispose() {
            state.disposed = true;
            state.capabilitiesGeneration += 1;
            state.platformCapabilities = null;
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
                syncVersionLabel(elements, state);
            }
        },
        setFolderPickerAvailable(available) {
            state.folderPickerAvailable = Boolean(available);
        },
        setLanguage(languageCode) {
            if (typeof languageCode === "string" && languageCode.trim().length > 0) {
                state.language = languageCode.trim();
                syncLanguageControl(elements, state);
            }
        },
        setPlatformCapabilities(capabilities) {
            state.capabilitiesGeneration += 1;
            state.platformCapabilities = capabilities ?? null;
        },
        setTransport(transport) {
            state.transport = transport;
            state.capabilitiesGeneration += 1;
            state.platformCapabilities = null;
            refreshVaultPlatformCapabilities(state, transport, state.capabilitiesGeneration);
        },
        setVaultPath(vaultPath) {
            state.activeVaultPath = vaultPath ?? null;
            if (state.activeVaultPath === null) {
                state.activeVaultId = null;
            }
            syncVaultModalMode(elements, state);
            syncVaultLists();
        },
    };
}

/**
 * Registers ribbon button, overview actions, backdrop dismissal, outside-click, and Escape handlers.
 * @param {Record<string, any>} context Bound vault listener dependencies.
 */
function bindVaultViewListeners(context) {
    const {
        addListener,
        closeQuickSwitcher,
        closeVaultManager,
        contextMenu,
        documentObject,
        elements,
        onLanguageChange,
        openCreateVaultView,
        openFolderVaultView,
        openQuickSwitcher,
        showOverviewView,
        state,
    } = context;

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
        if (event.defaultPrevented || event.key !== "Escape" || contextMenu.isOpen()) {
            return;
        }
        if (state.popoverOpen) {
            event.preventDefault();
            event.stopImmediatePropagation?.();
            closeQuickSwitcher();
            return;
        }
        if (elements.vaultModal && !elements.vaultModal.hidden) {
            event.preventDefault();
            event.stopImmediatePropagation?.();
            if (state.modalView !== "overview") {
                showOverviewView();
            } else {
                closeVaultManager();
            }
        }
    });
}

/**
 * Opens the native folder picker when available and writes the chosen path into `pathInput`.
 * @param {Record<string, any>} state Vault controller state.
 * @param {() => boolean} canBrowseFolders Capability predicate.
 * @param {HTMLInputElement} pathInput Destination text input.
 * @param {HTMLElement} errorBanner Inline error banner element.
 * @param {string | null} [dialogTitle] Native dialog title.
 */
async function browseVaultFolderIntoInput(
    state,
    canBrowseFolders,
    pathInput,
    errorBanner,
    dialogTitle = null
) {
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
                    : /** @type {Event} */ ({ type: "input" })
            );
        }
    } catch (error) {
        if (!state.disposed) {
            setInlineError(errorBanner, formatVaultError(error));
        }
    }
}

/**
 * Applies a rename/move mutation result, activates the updated vault if needed, and returns to overview.
 * @param {Record<string, any>} deps Mutation completion dependencies.
 * @param {VaultMutationResult} result Vault mutation DTO.
 * @param {string} message Concise Sentence-case status notification.
 */
async function completeVaultMutationAction(deps, result, message) {
    const { applyRegistrySnapshot, onNotify, onVaultActivated, showOverviewView, state } = deps;
    if (state.disposed) {
        return;
    }
    applyRegistrySnapshot(result.registry);
    if (result.activeVaultChanged && result.snapshot) {
        await onVaultActivated(result.snapshot, message);
    } else {
        onNotify(message, "success");
    }
    if (!state.disposed) {
        showOverviewView();
    }
}

/**
 * Copies a vault entry's ID to the clipboard with shell fallback and status notification.
 * @param {Record<string, any>} deps Copy action dependencies.
 * @param {VaultEntry} vaultEntry Target vault descriptor.
 */
async function copyVaultIdAction(deps, vaultEntry) {
    const { documentObject, globalObject, onCopyText, onNotify, state } = deps;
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
    onNotify(
        copied ? `Copied vault ID: ${vaultEntry.id}` : `Vault ID: ${vaultEntry.id}`,
        copied ? "success" : "info"
    );
}

/**
 * Returns true when the current platform supports revealing a vault folder in the system explorer.
 * @param {Record<string, any>} state Vault controller state.
 * @returns {boolean}
 */
function isRevealInExplorerSupported(state) {
    if (state.platformCapabilities !== null) {
        return state.platformCapabilities.revealInExplorerSupported !== false;
    }
    return state.transport?.kind !== "http";
}

/**
 * Fetches platform capabilities from `transport` guarded by disposal and generation counters.
 * @param {Record<string, any>} state Vault controller state.
 * @param {StratomiconTransport | null} transport Active transport adapter.
 * @param {number} generation Capabilities request generation token.
 */
function refreshVaultPlatformCapabilities(state, transport, generation) {
    if (!transport || typeof transport.getPlatformCapabilities !== "function") {
        return;
    }
    void transport
        .getPlatformCapabilities()
        .then((capabilities) => {
            if (!state.disposed && state.capabilitiesGeneration === generation) {
                state.platformCapabilities = capabilities ?? null;
            }
        })
        .catch(() => {});
}

/**
 * Fetches the known-vault registry snapshot and refreshes sidebar/tooltip views if not disposed.
 * @param {Record<string, any>} deps Refresh dependencies.
 * @returns {Promise<VaultRegistrySnapshot | null>}
 */
async function refreshVaultRegistryAction(deps) {
    const { applyRegistrySnapshot, elements, findActiveVault, renderSidebar, state } = deps;
    if (state.disposed) {
        return null;
    }
    if (!state.transport || typeof state.transport.listVaults !== "function") {
        syncRibbonTooltip(elements, state, findActiveVault);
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
        if (!state.disposed) {
            syncRibbonTooltip(elements, state, findActiveVault);
            renderSidebar();
        }
        return null;
    }
}

/**
 * Removes a vault entry from the known-vault registry and updates Manage vaults state.
 * @param {Record<string, any>} deps Remove action dependencies.
 * @param {VaultEntry} vaultEntry Target vault descriptor.
 */
async function removeVaultAction(deps, vaultEntry) {
    const { applyRegistrySnapshot, onNotify, showOverviewView, state } = deps;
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
}

/**
 * Opens a vault folder in the host OS file explorer when supported by the active transport.
 * @param {Record<string, any>} deps Reveal action dependencies.
 * @param {VaultEntry} vaultEntry Target vault descriptor.
 */
async function revealVaultAction(deps, vaultEntry) {
    const { onNotify, state } = deps;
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
}

/**
 * Switches to a selected vault from the quick switcher or sidebar and closes Manage vaults on success.
 * @param {Record<string, any>} deps Switch action dependencies.
 * @param {VaultEntry | null | undefined} vaultEntry Selected vault descriptor.
 */
async function switchToVaultAction(deps, vaultEntry) {
    const { closeQuickSwitcher, closeVaultManager, onOpenVault, state } = deps;
    closeQuickSwitcher();
    if (state.disposed || !vaultEntry) {
        return;
    }
    if (isVaultEntryActive(vaultEntry, state.activeVaultId, state.activeVaultPath)) {
        closeVaultManager();
        return;
    }
    const opened = await onOpenVault(vaultEntry.path, { mustExist: true, seedIfEmpty: false });
    if (!state.disposed && opened !== null) {
        closeVaultManager();
    }
}

/**
 * Synchronizes the placeholder language selector value with controller state.
 * @param {Record<string, any>} elements Queried shell DOM elements.
 * @param {Record<string, any>} state Vault controller state.
 */
function syncLanguageControl(elements, state) {
    if (elements.vaultLanguageSelect) {
        elements.vaultLanguageSelect.value = state.language;
    }
}

/**
 * Updates the bottom-ribbon vault button tooltip and accessible label from active vault state.
 * @param {Record<string, any>} elements Queried shell DOM elements.
 * @param {Record<string, any>} state Vault controller state.
 * @param {() => VaultEntry | undefined} findActiveVault Active vault lookup helper.
 */
function syncRibbonTooltip(elements, state, findActiveVault) {
    if (!elements.ribbonVaultButton) {
        return;
    }
    const currentName = findActiveVault()?.name ?? formatVaultShortName(state.activeVaultPath);
    const label =
        currentName.length > 0 ? `Switch vault (Current: ${currentName})` : "Switch vault";
    elements.ribbonVaultButton.title = label;
    elements.ribbonVaultButton.setAttribute("aria-label", label);
}

/**
 * Toggles required-selection styling and data attribute on the Manage vaults modal overlay.
 * @param {Record<string, any>} elements Queried shell DOM elements.
 * @param {Record<string, any>} state Vault controller state.
 */
function syncVaultModalMode(elements, state) {
    if (!elements.vaultModal) {
        return;
    }
    const required = state.activeVaultPath === null;
    elements.vaultModal.classList.toggle("vault-modal-required", required);
    if (required) {
        elements.vaultModal.setAttribute("data-vault-required", "true");
    } else {
        elements.vaultModal.removeAttribute("data-vault-required");
    }
}

/**
 * Updates the Manage vaults hero version caption.
 * @param {Record<string, any>} elements Queried shell DOM elements.
 * @param {Record<string, any>} state Vault controller state.
 */
function syncVersionLabel(elements, state) {
    if (elements.vaultManagerVersion) {
        elements.vaultManagerVersion.textContent = `Version ${state.coreVersion}`;
    }
}
