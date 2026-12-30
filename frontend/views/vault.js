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
    attachModalFocusTrap,
    collectFocusableElements,
    restoreFocusSafely,
} from "../shared/dom.js";
import {
    buildVaultContextMenuItems,
    formatVaultShortName,
    isVaultEntryActive,
    renderQuickSwitcherList,
    renderVaultSidebarList,
    resolveMenuCoordinates,
} from "./vault_lists.js";
import {
    formatVaultError,
    mountCreateVaultSubView,
    mountMoveVaultSubView,
    mountOpenFolderVaultSubView,
    mountRenameVaultSubView,
    setInlineError,
} from "./vault_subviews.js";

const DEFAULT_LANGUAGE_CODE = "en";

/**
 * Creates the Vault Switcher and Manage Vaults controller bound to App Shell skeleton elements.
 * @param {{ addListener: (target: any, event: string, handler: Function, capture?: boolean) => void, contextMenu: ContextMenuController, documentObject: Document, elements: Record<string, any>, globalObject: StratomiconGlobalObject, isOverlayModalOpen?: (() => boolean) | null, onBeforeVaultChange?: () => Promise<void> | void, onCopyText?: (text: string) => Promise<boolean>, onLanguageChange: (languageCode: string) => void, onModalStateChange?: (() => void) | null, onNotify: (message: string, tone?: string) => void, onOpenVault: (rawPath: string | null, openOptions?: { mustExist?: boolean, seedIfEmpty?: boolean, throwOnError?: boolean }) => Promise<VaultSnapshot | null>, onRunVaultTransition?: <T>(pendingTargetPath: string | null, executeMutation: (transition: { isStale: () => boolean, setTargetPath: (nextPath: string | null | undefined) => void }) => Promise<T>, transitionOptions?: { willSwitchVault?: boolean }) => Promise<T | null>, onVaultActivated: (snapshot: VaultSnapshot, statusMessage?: string | null) => Promise<VaultSnapshot | null | void>, platformCapabilities?: PlatformCapabilities | null }} options Controller dependencies.
 * @returns {ShellVaultController}
 */
export function createVaultViewController(options) {
    const {
        addListener,
        contextMenu,
        documentObject,
        elements,
        globalObject,
        isOverlayModalOpen = null,
        onBeforeVaultChange,
        onCopyText,
        onLanguageChange,
        onModalStateChange = null,
        onNotify,
        onOpenVault,
        onRunVaultTransition,
        onVaultActivated,
    } = options;

    /** @type {Array<() => void>} */
    const localDisposers = [];
    const bindListener = (target, eventName, handler, capture = false) => {
        if (target === null || target === undefined) {
            return;
        }
        addListener(target, eventName, handler, capture);
        if (typeof target.removeEventListener === "function") {
            localDisposers.push(() => target.removeEventListener(eventName, handler, capture));
        }
    };

    const state = {
        /** @type {string | null} */
        activeVaultId: null,
        /** @type {string | null} */
        activeVaultPath: null,
        capabilitiesGeneration: 0,
        coreVersion: "0.11.0",
        disposed: false,
        folderPickerAvailable: false,
        language: DEFAULT_LANGUAGE_CODE,
        modalView: "overview",
        /** @type {PlatformCapabilities | null} */
        platformCapabilities: options.platformCapabilities ?? null,
        popoverOpen: false,
        /** @type {VaultEntry | null} */
        selectedVaultForAction: null,
        /** @type {StratomiconTransport | null} */
        transport: null,
        /** @type {Array<VaultEntry>} */
        vaults: [],
    };

    const vaultDialog =
        elements.vaultModal?.querySelector?.(".vault-modal-dialog") ?? elements.vaultModal ?? null;
    const isExternalOverlayOpen = () =>
        typeof isOverlayModalOpen === "function" && isOverlayModalOpen();
    const vaultTrap = attachModalFocusTrap(documentObject, vaultDialog, {
        isActive: () =>
            !state.disposed &&
            Boolean(elements.vaultModal && !elements.vaultModal.hidden) &&
            !contextMenu.isOpen() &&
            !isExternalOverlayOpen(),
    });

    const findActiveVault = () =>
        state.vaults.find((entry) =>
            isVaultEntryActive(entry, state.activeVaultId, state.activeVaultPath)
        );

    const canBrowseFolders = () =>
        state.folderPickerAvailable &&
        state.transport?.kind === "tauri" &&
        typeof state.transport?.pickFolder === "function";

    const closeQuickSwitcher = (restoreTriggerFocus = false) => {
        const focusWasInPopover = Boolean(
            restoreTriggerFocus &&
                elements.vaultSwitcherPopover &&
                elements.vaultSwitcherPopover.contains?.(documentObject.activeElement)
        );
        state.popoverOpen = false;
        if (elements.vaultSwitcherPopover) {
            elements.vaultSwitcherPopover.hidden = true;
            elements.vaultSwitcherPopover.replaceChildren();
        }
        elements.ribbonVaultButton?.setAttribute("aria-expanded", "false");
        if (focusWasInPopover) {
            restoreFocusSafely(elements.ribbonVaultButton);
        }
    };

    const showOverviewView = (restoreOverviewFocus = true) => {
        state.modalView = "overview";
        state.selectedVaultForAction = null;
        if (elements.vaultManagerOverview) {
            elements.vaultManagerOverview.hidden = false;
        }
        if (elements.vaultManagerSubview) {
            elements.vaultManagerSubview.hidden = true;
            elements.vaultManagerSubview.replaceChildren();
        }
        if (restoreOverviewFocus && elements.vaultModal && !elements.vaultModal.hidden) {
            restoreFocusSafely(resolveVaultOverviewInitialFocus(elements, vaultDialog));
        }
    };

    const closeVaultManager = (closeOptions = {}) => {
        if (!closeOptions.force && state.activeVaultPath === null) {
            return;
        }
        contextMenu.close();
        showOverviewView(false);
        if (elements.vaultModal) {
            elements.vaultModal.hidden = true;
        }
        onModalStateChange?.();
        vaultTrap.deactivate(closeOptions.restoreFocus !== false);
    };

    const renderSidebar = () =>
        renderVaultSidebarList(documentObject, elements.vaultManagerList, state, {
            onOpenMenu: openVaultContextMenu,
            onSelect: (entry) =>
                void switchToVaultAction({ closeQuickSwitcher, closeVaultManager, onOpenVault, state }, entry),
        });

    const renderSwitcher = () => {
        const preservedFocus = state.popoverOpen
            ? captureQuickSwitcherFocus(elements.vaultSwitcherPopover, documentObject)
            : null;
        renderQuickSwitcherList(documentObject, elements.vaultSwitcherPopover, state, {
            onManage: () => {
                closeQuickSwitcher(true);
                openVaultManager();
            },
            onSelect: (entry) =>
                void switchToVaultAction({ closeQuickSwitcher, closeVaultManager, onOpenVault, state }, entry),
        });
        if (preservedFocus !== null) {
            focusQuickSwitcherItem(elements.vaultSwitcherPopover, preservedFocus);
        }
    };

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
                    onMove: (entry) => {
                        mountMoveVaultSubView(subViewContext, entry);
                        ensureVaultSubviewFocus(documentObject, elements);
                    },
                    onRemove: (entry) =>
                        void removeVaultAction(
                            { applyRegistrySnapshot, onNotify, showOverviewView, state },
                            entry
                        ),
                    onRename: (entry) => {
                        mountRenameVaultSubView(subViewContext, entry);
                        ensureVaultSubviewFocus(documentObject, elements);
                    },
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
        focusQuickSwitcherItem(elements.vaultSwitcherPopover);
        void refreshVaults();
    };

    const openVaultManager = () => {
        if (state.disposed) {
            return;
        }
        closeQuickSwitcher(true);
        showOverviewView(false);
        syncVersionLabel(elements, state);
        syncLanguageControl(elements, state);
        syncVaultModalMode(elements, state);
        renderSidebar();
        if (elements.vaultModal) {
            elements.vaultModal.hidden = false;
        }
        vaultTrap.activate(resolveVaultOverviewInitialFocus(elements, vaultDialog));
        onModalStateChange?.();
        void refreshVaults();
    };

    bindVaultViewListeners({
        bindListener,
        closeQuickSwitcher,
        closeVaultManager,
        contextMenu,
        documentObject,
        elements,
        isOverlayModalOpen,
        onLanguageChange,
        openCreateVaultView: () => {
            mountCreateVaultSubView(subViewContext);
            ensureVaultSubviewFocus(documentObject, elements);
        },
        openFolderVaultView: () => {
            mountOpenFolderVaultSubView(subViewContext);
            ensureVaultSubviewFocus(documentObject, elements);
        },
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
            if (state.disposed) {
                return;
            }
            state.disposed = true;
            state.capabilitiesGeneration += 1;
            state.platformCapabilities = null;
            state.transport = null;
            closeQuickSwitcher(false);
            closeVaultManager({ force: true, restoreFocus: false });
            vaultTrap.deactivate(false);
            for (const disposeListener of localDisposers) {
                disposeListener();
            }
            localDisposers.length = 0;
        },
        openQuickSwitcher,
        openVaultManager,
        refreshVaults,
        setCoreVersion(version) {
            if (!state.disposed && typeof version === "string" && version.trim().length > 0) {
                state.coreVersion = version.trim();
                syncVersionLabel(elements, state);
            }
        },
        setFolderPickerAvailable(available) {
            if (!state.disposed) {
                state.folderPickerAvailable = Boolean(available);
            }
        },
        setLanguage(languageCode) {
            if (
                !state.disposed &&
                typeof languageCode === "string" &&
                languageCode.trim().length > 0
            ) {
                state.language = languageCode.trim();
                syncLanguageControl(elements, state);
            }
        },
        setPlatformCapabilities(capabilities) {
            if (state.disposed) {
                return;
            }
            state.capabilitiesGeneration += 1;
            state.platformCapabilities = capabilities ?? null;
        },
        setTransport(transport) {
            if (state.disposed) {
                state.transport = null;
                return;
            }
            state.transport = transport;
            state.capabilitiesGeneration += 1;
            state.platformCapabilities = null;
            refreshVaultPlatformCapabilities(state, transport, state.capabilitiesGeneration);
        },
        setVaultPath(vaultPath) {
            if (state.disposed) {
                return;
            }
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
        bindListener,
        closeQuickSwitcher,
        closeVaultManager,
        contextMenu,
        documentObject,
        elements,
        isOverlayModalOpen,
        onLanguageChange,
        openCreateVaultView,
        openFolderVaultView,
        openQuickSwitcher,
        showOverviewView,
        state,
    } = context;

    bindListener(elements.ribbonVaultButton, "click", (event) => {
        if (state.disposed) {
            return;
        }
        event.stopPropagation();
        if (state.popoverOpen) {
            closeQuickSwitcher();
        } else {
            openQuickSwitcher();
        }
    });
    bindListener(elements.vaultCreateOpenButton, "click", () => {
        if (!state.disposed) {
            openCreateVaultView();
        }
    });
    bindListener(elements.vaultOpenFolderButton, "click", () => {
        if (!state.disposed) {
            openFolderVaultView();
        }
    });
    bindListener(elements.vaultLanguageSelect, "change", () => {
        if (state.disposed) {
            return;
        }
        const selected = elements.vaultLanguageSelect?.value || DEFAULT_LANGUAGE_CODE;
        state.language = selected;
        onLanguageChange(selected);
    });
    bindListener(elements.vaultModal, "click", (event) => {
        if (!state.disposed && event.target === elements.vaultModal) {
            closeVaultManager();
        }
    });
    bindListener(elements.vaultSwitcherPopover, "keydown", (event) => {
        handleQuickSwitcherKeyDown(event, elements.vaultSwitcherPopover, documentObject, state);
    });
    bindListener(documentObject, "mousedown", (event) => {
        if (state.disposed || !state.popoverOpen) {
            return;
        }
        const insidePopover = elements.vaultSwitcherPopover?.contains?.(event.target);
        const onTrigger = elements.ribbonVaultButton?.contains?.(event.target);
        if (!insidePopover && !onTrigger) {
            closeQuickSwitcher();
        }
    });
    bindListener(documentObject, "keydown", (event) => {
        if (
            state.disposed ||
            event.defaultPrevented ||
            event.key !== "Escape" ||
            contextMenu.isOpen() ||
            (typeof isOverlayModalOpen === "function" && isOverlayModalOpen())
        ) {
            return;
        }
        if (state.popoverOpen) {
            event.preventDefault();
            event.stopImmediatePropagation?.();
            closeQuickSwitcher(true);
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
 * Captures the focused quick-switcher menuitem descriptor before re-rendering popover children.
 * @param {HTMLElement | null | undefined} popoverElement Quick vault switcher popover container.
 * @param {Document} documentObject Owning DOM document.
 * @returns {{ manage: boolean, vaultId: string | null } | null}
 */
function captureQuickSwitcherFocus(popoverElement, documentObject) {
    const activeElement = /** @type {HTMLElement | null} */ (
        documentObject?.activeElement ?? null
    );
    if (!popoverElement || popoverElement.hidden || !popoverElement.contains?.(activeElement)) {
        return null;
    }
    return {
        manage: activeElement?.id === "vault-switcher-manage-button",
        vaultId: activeElement?.getAttribute?.("data-vault-id") ?? null,
    };
}

/**
 * Collects visible enabled `[role="menuitem"]` controls inside `#vault-switcher-popover`.
 * @param {HTMLElement | null | undefined} popoverElement Quick vault switcher popover container.
 * @returns {Array<HTMLElement>}
 */
function collectQuickSwitcherMenuItems(popoverElement) {
    if (!popoverElement || typeof popoverElement.querySelectorAll !== "function") {
        return [];
    }
    /** @type {Array<HTMLElement>} */
    const items = [];
    for (const candidate of popoverElement.querySelectorAll('[role="menuitem"]')) {
        const element = /** @type {HTMLElement & { disabled?: boolean }} */ (candidate);
        if (!element.disabled && !element.hidden) {
            items.push(element);
        }
    }
    return items;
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
 * Ensures keyboard focus lands on an interactive control inside the active vault sub-view.
 * @param {Document} documentObject DOM document root.
 * @param {Record<string, any>} elements Queried shell DOM elements.
 */
function ensureVaultSubviewFocus(documentObject, elements) {
    const subview = elements.vaultManagerSubview;
    if (!subview || subview.hidden) {
        return;
    }
    if (subview.contains?.(documentObject.activeElement)) {
        return;
    }
    const focusable = collectFocusableElements(subview);
    if (focusable.length > 0) {
        restoreFocusSafely(focusable[0]);
    }
}

/**
 * Moves focus to the matching, active, or first menuitem inside `#vault-switcher-popover`.
 * @param {HTMLElement | null | undefined} popoverElement Quick vault switcher popover container.
 * @param {{ manage: boolean, vaultId: string | null } | null} [preferredFocus] Previously focused item descriptor.
 */
function focusQuickSwitcherItem(popoverElement, preferredFocus = null) {
    const items = collectQuickSwitcherMenuItems(popoverElement);
    if (items.length === 0) {
        return;
    }
    /** @type {HTMLElement | null} */
    let target = null;
    if (preferredFocus?.manage) {
        target = items.find((item) => item.id === "vault-switcher-manage-button") ?? null;
    } else if (typeof preferredFocus?.vaultId === "string" && preferredFocus.vaultId.length > 0) {
        target =
            items.find((item) => item.getAttribute("data-vault-id") === preferredFocus.vaultId) ??
            null;
    }
    if (target === null) {
        target =
            items.find((item) => item.classList?.contains?.("vault-switcher-item-active")) ??
            items[0];
    }
    restoreFocusSafely(target);
}

/**
 * Handles `ArrowDown`, `ArrowUp`, `Home`, and `End` menu keyboard navigation inside `#vault-switcher-popover`.
 * @param {KeyboardEvent} event Keydown event fired inside the quick switcher popover.
 * @param {HTMLElement | null | undefined} popoverElement Quick vault switcher popover container.
 * @param {Document} documentObject Owning DOM document.
 * @param {Record<string, any>} state Vault controller state.
 */
function handleQuickSwitcherKeyDown(event, popoverElement, documentObject, state) {
    if (state.disposed || !state.popoverOpen || event.defaultPrevented) {
        return;
    }
    const key = event.key;
    if (key !== "ArrowDown" && key !== "ArrowUp" && key !== "Home" && key !== "End") {
        return;
    }
    const items = collectQuickSwitcherMenuItems(popoverElement);
    if (items.length === 0) {
        return;
    }
    const eventTarget = /** @type {HTMLElement | null} */ (event.target ?? null);
    const targetItem =
        typeof eventTarget?.closest === "function"
            ? /** @type {HTMLElement | null} */ (eventTarget.closest('[role="menuitem"]'))
            : eventTarget && items.includes(eventTarget)
              ? eventTarget
              : null;
    const currentIndex = targetItem
        ? items.indexOf(targetItem)
        : items.indexOf(/** @type {HTMLElement} */ (documentObject?.activeElement));
    const nextIndex =
        key === "ArrowDown"
            ? currentIndex === -1
                ? 0
                : (currentIndex + 1) % items.length
            : key === "ArrowUp"
              ? currentIndex === -1
                  ? items.length - 1
                  : (currentIndex - 1 + items.length) % items.length
              : key === "Home"
                ? 0
                : items.length - 1;
    event.preventDefault();
    restoreFocusSafely(items[nextIndex]);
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
 * Resolves the primary focus target inside the Manage vaults overview pane.
 * @param {Record<string, any>} elements Queried shell DOM elements.
 * @param {HTMLElement | null} vaultDialog Vault modal dialog container.
 * @returns {HTMLElement | null}
 */
function resolveVaultOverviewInitialFocus(elements, vaultDialog) {
    if (elements.vaultCreateOpenButton) {
        return elements.vaultCreateOpenButton;
    }
    if (elements.vaultOpenFolderButton) {
        return elements.vaultOpenFolderButton;
    }
    const focusable = collectFocusableElements(vaultDialog);
    return focusable[0] ?? null;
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
        currentName.length > 0 ? `Switch vault (current: ${currentName})` : "Switch vault";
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
