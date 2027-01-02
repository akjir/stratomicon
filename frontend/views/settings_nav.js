// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Settings modal tab navigation, 3-group sidebar reconciliation (`General`, `Core plugins`,
 * `Plugin options`), localized title resolution, and ARIA tablist keyboard navigation helpers.
 */

import { hasHiddenOrInertAncestor, reconcileElementChildren } from "../shared/dom.js";

const BUILT_IN_TAB_ORDER = Object.freeze([
    "appearance",
    "vault_storage",
    "file_handling",
    "context_menu",
    "actions",
    "server",
    "plugins",
]);
const SETTINGS_TAB_ALIASES = new Map([
    ["file-handling", "file_handling"],
    ["files_links", "file_handling"],
]);

export const SETTINGS_TAB_TITLES = new Map([
    ["actions", "Actions"],
    ["appearance", "Appearance"],
    ["context_menu", "Context menu"],
    ["file_handling", "Files & links"],
    ["plugins", "Plugins"],
    ["server", "Local server"],
    ["vault_storage", "Vault & storage"],
]);

/**
 * @typedef {{
 *   cleanup: unknown,
 *   container: HTMLDivElement,
 *   id: string,
 *   isCore: boolean,
 *   navButton: HTMLButtonElement | null,
 *   onActivate: (() => void) | null,
 *   order: number | null,
 *   paneId: string,
 *   pluginId: string,
 *   tabId: string,
 *   title: string,
 * }} PluginSettingsSectionEntry
 */

/**
 * Binds ARIA tablist keyboard navigation (`ArrowUp`, `ArrowDown`, `Home`, `End`) on `.settings-nav`.
 * @param {(target: any, eventName: string, handler: Function, capture?: boolean) => void} bindListener Scoped listener binder.
 * @param {Record<string, any>} elements Queried shell DOM elements.
 * @param {Document} documentObject DOM document root.
 * @param {(tabId: string) => void} setActiveSettingsTab Tab activation callback.
 */
export function bindSettingsNavKeyboard(
    bindListener,
    elements,
    documentObject,
    setActiveSettingsTab
) {
    const settingsNav =
        elements.settingsModal?.querySelector?.(".settings-nav") ??
        elements.settingsCoreNavList?.closest?.(".settings-nav") ??
        elements.settingsCoreNavList ??
        null;
    bindListener(settingsNav, "keydown", (event) => {
        handleSettingsNavKeyDown(event, settingsNav, documentObject, setActiveSettingsTab);
    });
}

/**
 * Maps each plugin ID with registered settings sections to its primary tab ID.
 * @param {Array<{ id: string, order?: number | null, pluginId: string, title: string }>} pluginSections Registered plugin sections.
 * @returns {Map<string, string>}
 */
export function buildPluginSettingsTabMap(pluginSections) {
    const map = new Map();
    for (const section of sortSectionsByOrderThenTitle(pluginSections)) {
        if (!map.has(section.pluginId)) {
            map.set(section.pluginId, section.id);
        }
    }
    return map;
}

/**
 * Validates and mounts a plugin settings section descriptor into its container pane and persistent nav button.
 * @param {Document} documentObject DOM document factory.
 * @param {Record<string, any>} state Settings controller state.
 * @param {string} pluginId Owning plugin identifier.
 * @param {Record<string, any>} spec Plugin section registration spec.
 * @param {{ isCore?: boolean }} sectionOptions Registration flags.
 * @param {(tabId: string) => void} onSelectTab Tab activation handler.
 * @returns {PluginSettingsSectionEntry}
 */
export function createPluginSettingsSectionEntry(
    documentObject,
    state,
    pluginId,
    spec,
    sectionOptions,
    onSelectTab
) {
    const isCore = Boolean(sectionOptions?.isCore);
    const rawId = typeof spec?.id === "string" ? spec.id.trim() : "";
    const sectionId = rawId.length > 0 ? rawId : String(pluginId ?? "");
    const normalizedBuiltIn = normalizeSettingsTabId(sectionId);
    if (sectionId.length === 0 || SETTINGS_TAB_TITLES.has(normalizedBuiltIn)) {
        throw new Error(
            "Plugin settings section ID must be non-empty and not reserve a shell tab ID."
        );
    }
    if (state.pluginSections.some((existing) => existing.id === sectionId)) {
        throw new Error(`Plugin settings section ID ${sectionId} is already registered.`);
    }
    let paneId;
    let tabId;
    if (isCore) {
        paneId = `settings-pane-${sectionId}`;
        tabId = `settings-tab-${sectionId}`;
    } else {
        const nextSequence =
            (typeof state.externalSectionDomSeq === "number" ? state.externalSectionDomSeq : 0) + 1;
        state.externalSectionDomSeq = nextSequence;
        paneId = `settings-ext-pane-${nextSequence}`;
        tabId = `settings-ext-tab-${nextSequence}`;
    }
    const container = documentObject.createElement("div");
    container.id = paneId;
    container.className = "settings-pane";
    container.hidden = true;
    container.setAttribute("role", "tabpanel");
    container.setAttribute("aria-labelledby", tabId);
    container.setAttribute("data-plugin-id", pluginId);
    container.setAttribute("data-settings-tab", sectionId);
    const cleanup = typeof spec?.mount === "function" ? spec.mount(container) : null;
    const title =
        typeof spec?.title === "string" && spec.title.trim().length > 0
            ? spec.title.trim()
            : sectionId;
    const order =
        typeof spec?.order === "number" && Number.isFinite(spec.order) ? spec.order : null;
    const section = {
        cleanup,
        container,
        id: sectionId,
        isCore,
        navButton: /** @type {HTMLButtonElement | null} */ (null),
        onActivate: typeof spec?.onActivate === "function" ? spec.onActivate : null,
        order,
        paneId,
        pluginId,
        tabId,
        title,
    };
    section.navButton = buildPluginNavButton(documentObject, section, state.activeTab, onSelectTab);
    return section;
}

/**
 * Resolves built-in Settings tab aliases (`"files_links"`, `"file-handling"` -> `"file_handling"`).
 * @param {unknown} rawTabId Candidate tab identifier.
 * @returns {string}
 */
export function normalizeSettingsTabId(rawTabId) {
    if (typeof rawTabId !== "string") {
        return "";
    }
    const trimmed = rawTabId.trim();
    return SETTINGS_TAB_ALIASES.get(trimmed) ?? trimmed;
}

/**
 * Reconciles General (deliberate logical order), Core plugin (`order` asc then title), and
 * External plugin (alphabetical) sidebar navigation items in place without detaching mounted
 * section containers (preserving sandboxed iframes).
 * @param {Record<string, any>} elements Queried shell DOM elements.
 * @param {Record<string, any>} state Settings controller state.
 */
export function renderPluginSettingsSections(elements, state) {
    const coreSections = sortSectionsByOrderThenTitle(
        state.pluginSections.filter((entry) => entry.isCore)
    );
    const externalSections = sortSectionsAlphabetically(
        state.pluginSections.filter((entry) => !entry.isCore)
    );
    const hasDedicatedCorePluginsList = Boolean(elements.settingsCorePluginsNavList);

    if (elements.settingsCoreNavList) {
        const builtInButtonById = buildBuiltInTabButtonMap(elements);
        /** @type {Array<HTMLElement>} */
        const desiredGeneralButtons = [];
        for (const tabId of BUILT_IN_TAB_ORDER) {
            const button = builtInButtonById.get(tabId) ?? null;
            if (button) {
                syncTabSelectionState(button, tabId === state.activeTab);
                desiredGeneralButtons.push(button);
            }
        }
        if (!hasDedicatedCorePluginsList) {
            for (const section of coreSections) {
                if (section.navButton) {
                    syncTabSelectionState(section.navButton, section.id === state.activeTab);
                    desiredGeneralButtons.push(section.navButton);
                }
            }
        }
        reconcileElementChildren(elements.settingsCoreNavList, desiredGeneralButtons);
    }

    if (elements.settingsCorePluginsNavSection) {
        elements.settingsCorePluginsNavSection.hidden = coreSections.length === 0;
    }
    if (elements.settingsCorePluginsNavList) {
        /** @type {Array<HTMLElement>} */
        const desiredCorePluginButtons = [];
        for (const section of coreSections) {
            if (section.navButton) {
                syncTabSelectionState(section.navButton, section.id === state.activeTab);
                desiredCorePluginButtons.push(section.navButton);
            }
        }
        reconcileElementChildren(elements.settingsCorePluginsNavList, desiredCorePluginButtons);
    }

    if (elements.settingsPluginNavSection) {
        elements.settingsPluginNavSection.hidden = externalSections.length === 0;
    }
    if (elements.settingsPluginNavList) {
        /** @type {Array<HTMLElement>} */
        const desiredExternalButtons = [];
        for (const section of externalSections) {
            if (section.navButton) {
                syncTabSelectionState(section.navButton, section.id === state.activeTab);
                desiredExternalButtons.push(section.navButton);
            }
        }
        reconcileElementChildren(elements.settingsPluginNavList, desiredExternalButtons);
    }
    for (const section of state.pluginSections) {
        section.container.hidden = section.id !== state.activeTab;
    }
}

/**
 * Resolves the active Settings tab button element to receive initial dialog focus or scroll into view.
 * @param {Record<string, any>} elements Queried shell DOM elements.
 * @param {Record<string, any>} state Settings controller state.
 * @returns {HTMLElement | null}
 */
export function resolveActiveSettingsTabButton(elements, state) {
    const builtInButton = buildBuiltInTabButtonMap(elements).get(state.activeTab) ?? null;
    if (builtInButton !== null) {
        return builtInButton;
    }
    const pluginSection = state.pluginSections.find((entry) => entry.id === state.activeTab);
    return pluginSection?.navButton ?? elements.settingsTabAppearance ?? null;
}

/**
 * Resolves the live localized heading text for the active Settings tab from its rendered tab button,
 * falling back to `SETTINGS_TAB_TITLES` or plugin section metadata when no button is mounted.
 * @param {Record<string, any>} elements Queried shell DOM elements.
 * @param {string} activeTab Normalized active tab ID.
 * @param {{ navButton?: HTMLElement | null, title?: string } | null} pluginSection Active plugin section if any.
 * @returns {string}
 */
export function resolveSettingsTabTitle(elements, activeTab, pluginSection = null) {
    const tabButton =
        buildBuiltInTabButtonMap(elements).get(activeTab) ?? pluginSection?.navButton ?? null;
    const liveLabel =
        typeof tabButton?.textContent === "string" ? tabButton.textContent.trim() : "";
    if (liveLabel.length > 0) {
        return liveLabel;
    }
    return SETTINGS_TAB_TITLES.get(activeTab) ?? pluginSection?.title ?? "Settings";
}

/**
 * Invokes a plugin settings section teardown callback or disposable handle cleanly.
 * @param {unknown} handle Cleanup callback or `{ dispose }` object.
 */
export function runSectionCleanup(handle) {
    try {
        if (typeof handle === "function") {
            handle();
        } else if (
            typeof handle === "object" &&
            handle !== null &&
            typeof (/** @type {{ dispose?: unknown }} */ (handle).dispose) === "function"
        ) {
            /** @type {{ dispose: () => void }} */ (handle).dispose();
        }
    } catch {
        // Isolate plugin settings section cleanup failures.
    }
}

/**
 * Scrolls the currently active Settings sidebar tab into view cleanly when scrollable.
 * @param {Record<string, any>} elements Queried shell DOM elements.
 * @param {Record<string, any>} state Settings controller state.
 */
export function scrollActiveSettingsTabIntoView(elements, state) {
    const activeTabButton = resolveActiveSettingsTabButton(elements, state);
    activeTabButton?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
}

/**
 * Updates `aria-selected` and `hidden` state on built-in Settings tabs and panes.
 * @param {Record<string, any>} elements Queried shell DOM elements.
 * @param {string} activeTab Normalized active tab ID.
 */
export function syncBuiltInSettingsPanes(elements, activeTab) {
    for (const [id, button, pane] of [
        ["appearance", elements.settingsTabAppearance, elements.settingsPaneAppearance],
        ["vault_storage", elements.settingsTabVaultStorage, elements.settingsPaneVaultStorage],
        ["file_handling", elements.settingsTabFileHandling, elements.settingsPaneFileHandling],
        ["context_menu", elements.settingsTabContextMenu, elements.settingsPaneContextMenu],
        ["actions", elements.settingsTabActions, elements.settingsPaneActions],
        ["server", elements.settingsTabServer, elements.settingsPaneServer],
        ["plugins", elements.settingsTabPlugins, elements.settingsPanePlugins],
    ]) {
        const isSelected = id === activeTab;
        if (button) {
            syncTabSelectionState(button, isSelected);
            if (typeof pane?.id === "string" && pane.id.length > 0) {
                button.setAttribute("aria-controls", pane.id);
            }
        }
        if (pane) {
            pane.hidden = !isSelected;
            pane.setAttribute("role", "tabpanel");
            if (typeof button?.id === "string" && button.id.length > 0) {
                pane.setAttribute("aria-labelledby", button.id);
            }
        }
    }
}

/**
 * Maps canonical built-in tab IDs to their corresponding skeleton `<button role="tab">` elements.
 * @param {Record<string, any>} elements Queried shell DOM elements.
 * @returns {Map<string, HTMLElement | null>}
 */
function buildBuiltInTabButtonMap(elements) {
    return new Map([
        ["actions", elements.settingsTabActions ?? null],
        ["appearance", elements.settingsTabAppearance ?? null],
        ["context_menu", elements.settingsTabContextMenu ?? null],
        ["file_handling", elements.settingsTabFileHandling ?? null],
        ["plugins", elements.settingsTabPlugins ?? null],
        ["server", elements.settingsTabServer ?? null],
        ["vault_storage", elements.settingsTabVaultStorage ?? null],
    ]);
}

/**
 * Builds one Settings sidebar navigation tab button for a plugin-contributed section.
 * @param {Document} documentObject DOM document factory.
 * @param {Record<string, any>} section Registered plugin section record.
 * @param {string} activeTab Currently selected tab identifier.
 * @param {(tabId: string) => void} onSelect Tab activation handler.
 * @returns {HTMLButtonElement}
 */
function buildPluginNavButton(documentObject, section, activeTab, onSelect) {
    const button = documentObject.createElement("button");
    button.id = section.tabId;
    button.type = "button";
    button.className = "settings-nav-item";
    button.setAttribute("role", "tab");
    button.setAttribute("aria-controls", section.paneId);
    button.setAttribute("data-settings-tab", section.id);
    button.setAttribute("data-plugin-id", section.pluginId);
    syncTabSelectionState(button, section.id === activeTab);
    button.textContent = section.title;
    button.addEventListener("click", () => onSelect(section.id));
    return button;
}

/**
 * Collects currently visible and enabled `[role="tab"]` buttons inside the Settings navigation bar.
 * @param {HTMLElement | null | undefined} settingsNav Settings tablist navigation container.
 * @returns {Array<HTMLElement>}
 */
function collectVisibleSettingsTabs(settingsNav) {
    if (!settingsNav || typeof settingsNav.querySelectorAll !== "function") {
        return [];
    }
    /** @type {Array<HTMLElement>} */
    const visibleTabs = [];
    for (const candidate of settingsNav.querySelectorAll('[role="tab"]')) {
        const button = /** @type {HTMLElement & { disabled?: boolean }} */ (candidate);
        if (button.disabled || hasHiddenOrInertAncestor(button, settingsNav)) {
            continue;
        }
        visibleTabs.push(button);
    }
    return visibleTabs;
}

/**
 * Handles `ArrowUp`, `ArrowDown`, `Home`, and `End` ARIA tablist navigation inside `.settings-nav`.
 * @param {KeyboardEvent} event Keydown event on `.settings-nav`.
 * @param {HTMLElement | null} settingsNav Settings tablist navigation container.
 * @param {Document} documentObject DOM document root.
 * @param {(tabId: string) => void} setActiveSettingsTab Tab activation callback.
 */
function handleSettingsNavKeyDown(event, settingsNav, documentObject, setActiveSettingsTab) {
    if (event.defaultPrevented) {
        return;
    }
    const key = event.key;
    if (key !== "ArrowDown" && key !== "ArrowUp" && key !== "Home" && key !== "End") {
        return;
    }
    const visibleTabs = collectVisibleSettingsTabs(settingsNav);
    if (visibleTabs.length === 0) {
        return;
    }
    const eventTarget = /** @type {HTMLElement | null} */ (event.target ?? null);
    const targetTab =
        typeof eventTarget?.closest === "function"
            ? /** @type {HTMLElement | null} */ (eventTarget.closest('[role="tab"]'))
            : eventTarget && visibleTabs.includes(eventTarget)
              ? eventTarget
              : null;
    const currentIndex = targetTab
        ? visibleTabs.indexOf(targetTab)
        : visibleTabs.indexOf(/** @type {HTMLElement} */ (documentObject?.activeElement));
    if (currentIndex === -1) {
        return;
    }
    const nextIndex =
        key === "ArrowDown"
            ? (currentIndex + 1) % visibleTabs.length
            : key === "ArrowUp"
              ? (currentIndex - 1 + visibleTabs.length) % visibleTabs.length
              : key === "Home"
                ? 0
                : visibleTabs.length - 1;
    const nextTab = visibleTabs[nextIndex];
    const nextTabId = nextTab?.getAttribute?.("data-settings-tab") ?? "";
    if (!nextTab || nextTabId.length === 0) {
        return;
    }
    event.preventDefault();
    setActiveSettingsTab(nextTabId);
    nextTab.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    nextTab.focus?.();
}

/**
 * Sorts Settings navigation entries alphabetically by case-insensitive `title`, then `id`.
 * @param {Array<{ id: string, navButton?: HTMLElement | null, title: string }>} entries Settings navigation items.
 * @returns {Array<any>}
 */
function sortSectionsAlphabetically(entries) {
    return [...entries].sort((left, right) => {
        const leftTitle =
            typeof left.navButton?.textContent === "string" && left.navButton.textContent.trim().length > 0
                ? left.navButton.textContent.trim()
                : String(left.title);
        const rightTitle =
            typeof right.navButton?.textContent === "string" &&
            right.navButton.textContent.trim().length > 0
                ? right.navButton.textContent.trim()
                : String(right.title);
        const titleOrder = leftTitle.localeCompare(rightTitle, undefined, {
            sensitivity: "base",
        });
        return titleOrder !== 0 ? titleOrder : String(left.id).localeCompare(String(right.id));
    });
}

/**
 * Sorts Core plugin Settings sections by explicit numeric `order` ascending, then localized title, then `id`.
 * @param {Array<{ id: string, navButton?: HTMLElement | null, order?: number | null, title: string }>} entries Core plugin settings entries.
 * @returns {Array<any>}
 */
function sortSectionsByOrderThenTitle(entries) {
    return [...entries].sort((left, right) => {
        const leftOrder =
            typeof left.order === "number" && Number.isFinite(left.order)
                ? left.order
                : Number.POSITIVE_INFINITY;
        const rightOrder =
            typeof right.order === "number" && Number.isFinite(right.order)
                ? right.order
                : Number.POSITIVE_INFINITY;
        if (leftOrder !== rightOrder) {
            return leftOrder - rightOrder;
        }
        const leftTitle =
            typeof left.navButton?.textContent === "string" && left.navButton.textContent.trim().length > 0
                ? left.navButton.textContent.trim()
                : String(left.title);
        const rightTitle =
            typeof right.navButton?.textContent === "string" &&
            right.navButton.textContent.trim().length > 0
                ? right.navButton.textContent.trim()
                : String(right.title);
        const titleOrder = leftTitle.localeCompare(rightTitle, undefined, {
            sensitivity: "base",
        });
        return titleOrder !== 0 ? titleOrder : String(left.id).localeCompare(String(right.id));
    });
}

/**
 * Synchronizes `aria-selected` and roving `tabindex` (`0` active, `-1` inactive) on one Settings tab.
 * @param {HTMLElement} button Settings `[role="tab"]` button element.
 * @param {boolean} isSelected True when this tab is active.
 */
function syncTabSelectionState(button, isSelected) {
    button.setAttribute("aria-selected", String(isSelected));
    button.tabIndex = isSelected ? 0 : -1;
    button.setAttribute("tabindex", isSelected ? "0" : "-1");
}
