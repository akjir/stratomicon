// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Settings modal tab navigation, plugin section registration/reconciliation, and ARIA tablist
 * keyboard navigation helpers.
 */

import { hasHiddenOrInertAncestor, reconcileElementChildren } from "../shared/dom.js";

export const SETTINGS_TAB_TITLES = new Map([
    ["appearance", "Appearance"],
    ["context_menu", "Context menu"],
    ["file_handling", "File handling"],
    ["plugins", "Plugins"],
    ["server", "Local server"],
]);

/**
 * @typedef {{
 *   cleanup: unknown,
 *   container: HTMLDivElement,
 *   id: string,
 *   isCore: boolean,
 *   navButton: HTMLButtonElement | null,
 *   onActivate: (() => void) | null,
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
 * @param {Array<{ id: string, pluginId: string, title: string }>} pluginSections Registered plugin sections.
 * @returns {Map<string, string>}
 */
export function buildPluginSettingsTabMap(pluginSections) {
    const map = new Map();
    for (const section of sortSectionsAlphabetically(pluginSections)) {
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
    if (sectionId.length === 0 || SETTINGS_TAB_TITLES.has(sectionId)) {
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
    const section = {
        cleanup,
        container,
        id: sectionId,
        isCore,
        navButton: /** @type {HTMLButtonElement | null} */ (null),
        onActivate: typeof spec?.onActivate === "function" ? spec.onActivate : null,
        paneId,
        pluginId,
        tabId,
        title,
    };
    section.navButton = buildPluginNavButton(documentObject, section, state.activeTab, onSelectTab);
    return section;
}

/**
 * Reconciles Core and External plugin navigation items in place and toggles mounted pane visibility
 * without detaching or reparenting registered section containers (preserving sandboxed iframes).
 * @param {Record<string, any>} elements Queried shell DOM elements.
 * @param {Record<string, any>} state Settings controller state.
 */
export function renderPluginSettingsSections(elements, state) {
    const coreSections = state.pluginSections.filter((entry) => entry.isCore);
    const externalSections = sortSectionsAlphabetically(
        state.pluginSections.filter((entry) => !entry.isCore)
    );

    if (elements.settingsCoreNavList) {
        const combinedCoreNav = [];
        for (const [id, button] of [
            ["appearance", elements.settingsTabAppearance],
            ["context_menu", elements.settingsTabContextMenu],
            ["file_handling", elements.settingsTabFileHandling],
            ["server", elements.settingsTabServer],
            ["plugins", elements.settingsTabPlugins],
        ]) {
            if (button) {
                syncTabSelectionState(button, id === state.activeTab);
                combinedCoreNav.push({ button, id, title: SETTINGS_TAB_TITLES.get(id) ?? id });
            }
        }
        for (const section of coreSections) {
            if (section.navButton) {
                syncTabSelectionState(section.navButton, section.id === state.activeTab);
                combinedCoreNav.push({
                    button: section.navButton,
                    id: section.id,
                    title: section.title,
                });
            }
        }
        const desiredCoreButtons = sortSectionsAlphabetically(combinedCoreNav).map(
            (item) => item.button
        );
        reconcileElementChildren(elements.settingsCoreNavList, desiredCoreButtons);
    }

    if (elements.settingsPluginNavSection) {
        elements.settingsPluginNavSection.hidden = externalSections.length === 0;
    }
    if (elements.settingsPluginNavList) {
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
 * Resolves the active Settings tab button element to receive initial dialog focus.
 * @param {Record<string, any>} elements Queried shell DOM elements.
 * @param {Record<string, any>} state Settings controller state.
 * @returns {HTMLElement | null}
 */
export function resolveActiveSettingsTabButton(elements, state) {
    if (state.activeTab === "appearance") {
        return elements.settingsTabAppearance ?? null;
    }
    if (state.activeTab === "context_menu") {
        return elements.settingsTabContextMenu ?? null;
    }
    if (state.activeTab === "file_handling") {
        return elements.settingsTabFileHandling ?? null;
    }
    if (state.activeTab === "server") {
        return elements.settingsTabServer ?? null;
    }
    if (state.activeTab === "plugins") {
        return elements.settingsTabPlugins ?? null;
    }
    const pluginSection = state.pluginSections.find((entry) => entry.id === state.activeTab);
    return pluginSection?.navButton ?? elements.settingsTabAppearance ?? null;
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
 * Updates `aria-selected` and `hidden` state on built-in Settings tabs and panes.
 * @param {Record<string, any>} elements Queried shell DOM elements.
 * @param {string} activeTab Normalized active tab ID.
 */
export function syncBuiltInSettingsPanes(elements, activeTab) {
    for (const [id, button, pane] of [
        ["appearance", elements.settingsTabAppearance, elements.settingsPaneAppearance],
        ["context_menu", elements.settingsTabContextMenu, elements.settingsPaneContextMenu],
        ["file_handling", elements.settingsTabFileHandling, elements.settingsPaneFileHandling],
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
    nextTab.focus?.();
}

/**
 * Sorts Settings navigation entries alphabetically by case-insensitive `title`, then `id`.
 * @param {Array<{ id: string, title: string }>} entries Settings navigation items.
 * @returns {Array<any>}
 */
function sortSectionsAlphabetically(entries) {
    return [...entries].sort((left, right) => {
        const titleOrder = String(left.title).localeCompare(String(right.title), undefined, {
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
