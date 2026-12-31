// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM Vault Switcher popover, Manage Vaults sidebar list, and 3-dot vault context menu builders.
 */

import { createShellIcon } from "../shared/icons.js";
import { preserveScrollPosition } from "../stratomicon-ui/dom_helpers.js";

const TRAILING_SEPARATOR_PATTERN = /[\\/]+$/;

/**
 * Constructs the 3-dot context menu items array for a single vault registry entry.
 * @param {VaultEntry} vaultEntry Target vault descriptor.
 * @param {{ onCopyId: (entry: VaultEntry) => void, onMove: (entry: VaultEntry) => void, onRemove: (entry: VaultEntry) => void, onRename: (entry: VaultEntry) => void, onReveal: (entry: VaultEntry) => void }} handlers Menu action callbacks.
 * @param {{ revealInExplorerSupported?: boolean }} [options] Platform capability gating options.
 * @returns {Array<ContextMenuItem>}
 */
export function buildVaultContextMenuItems(vaultEntry, handlers, options = {}) {
    const showReveal = options.revealInExplorerSupported !== false;
    /** @type {Array<ContextMenuItem>} */
    const items = [
        { icon: "copy", label: "Copy vault ID", onSelect: () => handlers.onCopyId(vaultEntry) },
        { type: "separator" },
        { icon: "edit", label: "Rename vault...", onSelect: () => handlers.onRename(vaultEntry) },
        { icon: "folder-move", label: "Move vault...", onSelect: () => handlers.onMove(vaultEntry) },
        { type: "separator" },
    ];
    if (showReveal) {
        items.push(
            {
                icon: "folder",
                label: "Reveal vault in system explorer",
                onSelect: () => handlers.onReveal(vaultEntry),
            },
            { type: "separator" }
        );
    }
    items.push({
        danger: true,
        icon: "window-close",
        label: "Remove from list",
        onSelect: () => handlers.onRemove(vaultEntry),
    });
    return items;
}

/**
 * Extracts a short folder display name from a POSIX or Windows vault directory path.
 * @param {string | null | undefined} vaultPath Full vault directory path.
 * @returns {string}
 */
export function formatVaultShortName(vaultPath) {
    const cleaned = String(vaultPath ?? "").replace(TRAILING_SEPARATOR_PATTERN, "");
    if (cleaned.length === 0) {
        return "";
    }
    const separatorIndex = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\"));
    return separatorIndex === -1 ? cleaned : cleaned.slice(separatorIndex + 1);
}

/**
 * Returns true when `vaultEntry` matches the currently active vault identifier or path.
 * @param {VaultEntry} vaultEntry Candidate vault descriptor.
 * @param {string | null} activeVaultId Currently active vault identifier.
 * @param {string | null} activeVaultPath Currently active vault path.
 * @returns {boolean}
 */
export function isVaultEntryActive(vaultEntry, activeVaultId, activeVaultPath) {
    if (activeVaultPath === null) {
        return false;
    }
    return (
        (activeVaultId !== null && vaultEntry.id === activeVaultId) ||
        vaultEntry.path === activeVaultPath
    );
}

/**
 * Renders the quick vault switcher popover menu items and trailing Manage vaults action.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement | null | undefined} popoverElement Target popover element.
 * @param {{ activeVaultId: string | null, activeVaultPath: string | null, vaults: Array<VaultEntry> }} state Vault view state.
 * @param {{ onManage: () => void, onSelect: (entry: VaultEntry) => void }} handlers Item click callbacks.
 */
export function renderQuickSwitcherList(documentObject, popoverElement, state, handlers) {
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
    preserveScrollPosition(popoverElement, () => {
        popoverElement.replaceChildren(fragment);
    });
}

/**
 * Renders the Manage vaults modal sidebar list or empty state note.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement | null | undefined} listElement Target sidebar container.
 * @param {{ activeVaultId: string | null, activeVaultPath: string | null, vaults: Array<VaultEntry> }} state Vault view state.
 * @param {{ onOpenMenu: (entry: VaultEntry, trigger: HTMLElement, event: Event) => void, onSelect: (entry: VaultEntry) => void }} handlers Row action callbacks.
 */
export function renderVaultSidebarList(documentObject, listElement, state, handlers) {
    if (!listElement) {
        return;
    }
    if (state.vaults.length === 0) {
        const emptyNote = documentObject.createElement("p");
        emptyNote.className = "muted-note vault-list-empty";
        emptyNote.textContent = "No vaults in list yet.";
        preserveScrollPosition(listElement, () => {
            listElement.replaceChildren(emptyNote);
        });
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
    preserveScrollPosition(listElement, () => {
        listElement.replaceChildren(fragment);
    });
}

/**
 * Resolves viewport anchor coordinates for the 3-dot vault options context menu.
 * @param {HTMLElement | null | undefined} triggerElement Clicked 3-dot button.
 * @param {{ clientX?: number, clientY?: number } | null | undefined} event Click event.
 * @returns {{ x: number, y: number }}
 */
export function resolveMenuCoordinates(triggerElement, event) {
    if (triggerElement && typeof triggerElement.getBoundingClientRect === "function") {
        const bounds = triggerElement.getBoundingClientRect();
        if (Number.isFinite(bounds.right) && Number.isFinite(bounds.bottom)) {
            return { x: bounds.right + 4, y: bounds.top };
        }
    }
    const clientX = event?.clientX;
    const clientY = event?.clientY;
    return {
        x: typeof clientX === "number" && Number.isFinite(clientX) ? clientX : 260,
        y: typeof clientY === "number" && Number.isFinite(clientY) ? clientY : 120,
    };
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
