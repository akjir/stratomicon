// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Shell-owned Settings modal controller (always available in bare skeleton mode).
 *
 * Core shell tabs (`Appearance`, `File handling`, `Local server`, `Plugins`) stay built into the
 * skeleton while plugins contribute their own option pages dynamically through `registerPluginSection`.
 */

import { createSettingsFileHandlingController } from "./file_handling_view.js";
import { createSettingsPluginsActionsController } from "./settings_plugins_actions.js";
import { createSettingsServerPaneController } from "./settings_server_pane.js";
import { reconcileElementChildren } from "./shell_dom.js";

const SETTINGS_TAB_TITLES = new Map([
    ["appearance", "Appearance"],
    ["file_handling", "File handling"],
    ["plugins", "Plugins"],
    ["server", "Local server"],
]);

/**
 * Creates the Shell Settings controller bound to skeleton DOM elements.
 * @param {{ addListener: (target: any, event: string, handler: Function, capture?: boolean) => void, documentObject: Document, elements: Record<string, any>, isOverlayModalOpen?: (() => boolean) | null, onConfirmAction?: ((spec: ShellDialogSpec) => Promise<boolean>) | null, onFileHandlersChanged?: (handlers: Array<FileHandlerPreference>) => void, onModalStateChange?: (() => void) | null, onNotify: (message: string, tone?: string) => void, onPluginsChanged: (plugins?: Array<PluginDescriptor>) => Promise<void>, onResetWorkspaceState?: () => Promise<void> | void, onRestoreWorkspaceStateChange?: (enabled: boolean) => Promise<void> | void, onThemeChange: (theme: string) => void, onWindowFrameChange: (frameMode: string) => Promise<void>, onWindowHeaderModeChange?: (mode: "auto" | "pinned") => Promise<void> | void }} options Controller dependencies.
 * @returns {ShellSettingsController}
 */
export function createShellSettingsController(options) {
    const {
        addListener,
        documentObject,
        elements,
        isOverlayModalOpen = null,
        onConfirmAction = null,
        onFileHandlersChanged,
        onModalStateChange = null,
        onNotify,
        onPluginsChanged,
        onResetWorkspaceState,
        onRestoreWorkspaceStateChange,
        onThemeChange,
        onWindowFrameChange,
        onWindowHeaderModeChange,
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
        activeTab: "appearance",
        allowExternalPlugins: false,
        disposed: false,
        expandedPluginIds: new Set(),
        externalPluginsPath: null,
        fileHandlers: [],
        fileHandlingSearchQuery: "",
        globalWasmEnabled: true,
        hasActiveVault: false,
        pluginSections: [],
        plugins: [],
        restoreWorkspaceState: true,
        searchQuery: "",
        serverStatus: null,
        transport: null,
        windowAvailable: false,
    };

    const fileHandlingPane = createSettingsFileHandlingController({
        elements,
        formatError: formatSettingsError,
        onFileHandlersChanged,
        onNotify,
        state,
    });
    const serverPane = createSettingsServerPaneController({
        elements,
        formatError: formatSettingsError,
        onNotify,
        state,
    });

    const setActiveSettingsTab = (tabId) => {
        if (state.disposed) {
            return;
        }
        const pluginSection = state.pluginSections.find((entry) => entry.id === tabId) ?? null;
        const isBuiltIn = SETTINGS_TAB_TITLES.has(tabId);
        const normalized = isBuiltIn || pluginSection !== null ? tabId : "appearance";
        const resolvedPluginSection = isBuiltIn
            ? null
            : state.pluginSections.find((entry) => entry.id === normalized) ?? null;
        state.activeTab = normalized;

        if (elements.settingsActiveTitle) {
            elements.settingsActiveTitle.textContent =
                SETTINGS_TAB_TITLES.get(normalized) ?? resolvedPluginSection?.title ?? "Settings";
        }
        syncBuiltInSettingsPanes(elements, normalized);
        renderPluginSettingsSections(elements, state);
        syncRestoreWorkspaceStateControls(elements, state);

        if (normalized === "file_handling") {
            void fileHandlingPane.refreshFileHandlers();
        } else if (normalized === "server") {
            void serverPane.refreshServerStatus();
        } else if (normalized === "plugins") {
            void pluginsActions.refreshPluginsList();
        } else if (typeof resolvedPluginSection?.onActivate === "function") {
            try {
                resolvedPluginSection.onActivate();
            } catch {
                // Isolate plugin settings tab activation failures.
            }
        }
    };

    const pluginsActions = createSettingsPluginsActionsController({
        buildPluginSettingsTabMap: () => buildPluginSettingsTabMap(state.pluginSections),
        elements,
        formatError: formatSettingsError,
        onConfirmAction,
        onNotify,
        onPluginsChanged,
        setActiveSettingsTab,
        state,
    });

    const closeSettings = () => {
        pluginsActions.closeExternalPluginsWarning();
        if (elements.settingsModal) {
            elements.settingsModal.hidden = true;
        }
        onModalStateChange?.();
    };

    const openSettings = (tabId = state.activeTab) => {
        if (state.disposed) {
            return;
        }
        setActiveSettingsTab(tabId);
        if (elements.settingsModal) {
            elements.settingsModal.hidden = false;
        }
        onModalStateChange?.();
    };

    const registerPluginSection = (pluginId, spec, sectionOptions = {}) => {
        if (state.disposed) {
            return () => {};
        }
        const entry = createPluginSettingsSectionEntry(
            documentObject,
            state,
            pluginId,
            spec,
            sectionOptions,
            setActiveSettingsTab
        );
        state.pluginSections.push(entry);
        if (elements.settingsPluginPanes) {
            entry.container.hidden = entry.id !== state.activeTab;
            elements.settingsPluginPanes.appendChild(entry.container);
        }
        renderPluginSettingsSections(elements, state);
        syncRestoreWorkspaceStateControls(elements, state);
        pluginsActions.renderPlugins();

        let sectionDisposed = false;
        return () => {
            if (sectionDisposed) {
                return;
            }
            sectionDisposed = true;
            try {
                runSectionCleanup(entry.cleanup);
            } finally {
                const index = state.pluginSections.indexOf(entry);
                if (index !== -1) {
                    state.pluginSections.splice(index, 1);
                }
                if (entry.container.parentNode) {
                    entry.container.parentNode.removeChild(entry.container);
                }
            }
            if (state.disposed) {
                return;
            }
            const wasActive = state.activeTab === entry.id;
            renderPluginSettingsSections(elements, state);
            syncRestoreWorkspaceStateControls(elements, state);
            pluginsActions.renderPlugins();
            if (wasActive) {
                setActiveSettingsTab("appearance");
            }
        };
    };

    bindSettingsModalListeners({
        bindListener,
        closeSettings,
        documentObject,
        elements,
        isOverlayModalOpen,
        onModalStateChange,
        onResetWorkspaceState,
        onRestoreWorkspaceStateChange,
        onThemeChange,
        onWindowFrameChange,
        onWindowHeaderModeChange,
        openSettings,
        pluginsActions,
        serverPane,
        setActiveSettingsTab,
        state,
    });

    renderPluginSettingsSections(elements, state);
    syncRestoreWorkspaceStateControls(elements, state);

    return {
        closeSettings,
        dispose() {
            if (state.disposed) {
                return;
            }
            state.disposed = true;
            state.transport = null;
            closeSettings();
            for (const disposeListener of localDisposers) {
                disposeListener();
            }
            localDisposers.length = 0;
            for (const section of [...state.pluginSections]) {
                runSectionCleanup(section.cleanup);
                if (section.container.parentNode) {
                    section.container.parentNode.removeChild(section.container);
                }
                if (section.navButton?.parentNode) {
                    section.navButton.parentNode.removeChild(section.navButton);
                }
            }
            state.pluginSections.length = 0;
        },
        getActiveSectionPluginId() {
            if (state.disposed || !elements.settingsModal || elements.settingsModal.hidden) {
                return null;
            }
            const activeSection = state.pluginSections.find((entry) => entry.id === state.activeTab);
            return activeSection?.pluginId ?? null;
        },
        openSettings,
        refreshFileHandlers: fileHandlingPane.refreshFileHandlers,
        refreshPluginsList: pluginsActions.refreshPluginsList,
        refreshServerStatus: serverPane.refreshServerStatus,
        registerPluginSection,
        setExternalPluginsPath(nextPath) {
            if (state.disposed) {
                return;
            }
            const normalized =
                typeof nextPath === "string" && nextPath.trim().length > 0 ? nextPath.trim() : null;
            if (normalized !== state.externalPluginsPath) {
                state.externalPluginsPath = normalized;
                pluginsActions.syncExternalPluginsWarningPath();
                pluginsActions.renderPlugins();
            }
        },
        setFileHandlers(entries) {
            if (!state.disposed) {
                state.fileHandlers = Array.isArray(entries) ? entries : [];
                fileHandlingPane.renderFileHandlers();
            }
        },
        setPluginPolicy(policy) {
            if (!state.disposed && applyPluginPolicyUpdate(state, policy)) {
                pluginsActions.renderPlugins();
            }
        },
        setPlugins(plugins) {
            if (!state.disposed) {
                state.plugins = Array.isArray(plugins) ? plugins : [];
                pluginsActions.renderPlugins();
            }
        },
        setRestoreWorkspaceState(enabled, hasActiveVault) {
            if (state.disposed) {
                return;
            }
            state.restoreWorkspaceState = Boolean(enabled);
            if (typeof hasActiveVault === "boolean") {
                state.hasActiveVault = hasActiveVault;
            }
            syncRestoreWorkspaceStateControls(elements, state);
        },
        setTheme(theme) {
            if (!state.disposed && elements.settingsThemeSelect) {
                elements.settingsThemeSelect.value = theme === "light" ? "light" : "dark";
            }
        },
        setTransport(transport) {
            state.transport = state.disposed ? null : transport;
        },
        setWindowHeaderMode(mode) {
            if (!state.disposed && elements.settingsWindowHeaderModeSelect) {
                elements.settingsWindowHeaderModeSelect.value =
                    mode === "pinned" ? "pinned" : "auto";
            }
        },
        setWindowState(windowState) {
            if (!state.disposed) {
                applyWindowStateControls(elements, state, windowState);
            }
        },
    };
}

/**
 * Applies external-plugin and global-WASM policy changes to state and returns true when mutated.
 * @param {Record<string, any>} state Settings controller state.
 * @param {{ allowExternalPlugins?: boolean, globalWasmEnabled?: boolean } | null | undefined} policy Policy snapshot.
 * @returns {boolean}
 */
function applyPluginPolicyUpdate(state, policy) {
    let changed = false;
    if (
        typeof policy?.allowExternalPlugins === "boolean" &&
        policy.allowExternalPlugins !== state.allowExternalPlugins
    ) {
        state.allowExternalPlugins = policy.allowExternalPlugins;
        changed = true;
    }
    if (
        typeof policy?.globalWasmEnabled === "boolean" &&
        policy.globalWasmEnabled !== state.globalWasmEnabled
    ) {
        state.globalWasmEnabled = policy.globalWasmEnabled;
        changed = true;
    }
    return changed;
}

/**
 * Updates desktop window frame visibility and selector state from the active `WindowState`.
 * @param {Record<string, any>} elements Queried shell DOM elements.
 * @param {Record<string, any>} state Settings controller state.
 * @param {WindowState | null | undefined} windowState Current window chrome state.
 */
function applyWindowStateControls(elements, state, windowState) {
    state.windowAvailable = Boolean(windowState?.available);
    if (elements.settingsWindowFrameRow) {
        elements.settingsWindowFrameRow.hidden = !state.windowAvailable;
    }
    if (elements.settingsWindowFrameSelect && windowState?.frameMode) {
        elements.settingsWindowFrameSelect.value =
            windowState.frameMode === "native" ? "native" : "custom";
    }
}

/**
 * Registers Settings modal navigation, appearance, workspace-state, server, warning modal, and Escape listeners.
 * @param {Record<string, any>} context Bound settings listener dependencies.
 */
function bindSettingsModalListeners(context) {
    const {
        bindListener,
        closeSettings,
        documentObject,
        elements,
        isOverlayModalOpen,
        onModalStateChange,
        onResetWorkspaceState,
        onRestoreWorkspaceStateChange,
        onThemeChange,
        onWindowFrameChange,
        onWindowHeaderModeChange,
        openSettings,
        pluginsActions,
        serverPane,
        setActiveSettingsTab,
        state,
    } = context;

    bindListener(elements.ribbonSettingsButton, "click", () => openSettings(state.activeTab));
    bindListener(elements.settingsCloseButton, "click", closeSettings);
    bindListener(elements.settingsModal, "click", (event) => {
        if (event.target === elements.settingsModal) {
            closeSettings();
        }
    });
    bindListener(elements.settingsTabAppearance, "click", () => setActiveSettingsTab("appearance"));
    bindListener(elements.settingsTabFileHandling, "click", () =>
        setActiveSettingsTab("file_handling")
    );
    bindListener(elements.settingsTabServer, "click", () => setActiveSettingsTab("server"));
    bindListener(elements.settingsTabPlugins, "click", () => setActiveSettingsTab("plugins"));
    bindListener(elements.settingsThemeSelect, "change", () => {
        onThemeChange(elements.settingsThemeSelect.value === "light" ? "light" : "dark");
    });
    bindListener(elements.settingsWindowFrameSelect, "change", () => {
        void onWindowFrameChange(
            elements.settingsWindowFrameSelect.value === "native" ? "native" : "custom"
        );
    });
    bindListener(elements.settingsWindowHeaderModeSelect, "change", () => {
        const nextMode =
            elements.settingsWindowHeaderModeSelect?.value === "pinned" ? "pinned" : "auto";
        void onWindowHeaderModeChange?.(nextMode);
    });
    bindListener(elements.settingsRestoreWorkspaceStateCheckbox, "change", () => {
        const nextEnabled = Boolean(elements.settingsRestoreWorkspaceStateCheckbox?.checked);
        void onRestoreWorkspaceStateChange?.(nextEnabled);
    });
    bindListener(elements.settingsResetWorkspaceStateButton, "click", () => {
        void onResetWorkspaceState?.();
    });
    bindListener(elements.serverToggleButton, "click", () => {
        void serverPane.handleToggleEmbeddedServer();
    });
    bindListener(elements.serverAutoStartCheckbox, "change", () => {
        void serverPane.handleToggleServerAutoStart(
            Boolean(elements.serverAutoStartCheckbox.checked)
        );
    });
    bindListener(elements.serverRemoteVaultSwitchCheckbox, "change", () => {
        void serverPane.handleToggleRemoteVaultSwitch(
            Boolean(elements.serverRemoteVaultSwitchCheckbox.checked)
        );
    });
    bindListener(elements.serverBindForm, "submit", (event) => {
        event.preventDefault();
        void serverPane.handleSaveServerBindAddress();
    });
    bindListener(elements.externalPluginsWarningCancel, "click", () => {
        pluginsActions.closeExternalPluginsWarning();
        onModalStateChange?.();
    });
    bindListener(elements.externalPluginsWarningConfirm, "click", () => {
        pluginsActions.closeExternalPluginsWarning();
        onModalStateChange?.();
        void pluginsActions.handleToggleAllowExternalPlugins(true);
    });
    bindListener(elements.externalPluginsWarningModal, "click", (event) => {
        if (event.target === elements.externalPluginsWarningModal) {
            pluginsActions.closeExternalPluginsWarning();
            onModalStateChange?.();
        }
    });
    bindListener(documentObject, "keydown", (event) => {
        if (event.defaultPrevented || event.key !== "Escape") {
            return;
        }
        if (typeof isOverlayModalOpen === "function" && isOverlayModalOpen()) {
            return;
        }
        if (elements.externalPluginsWarningModal && !elements.externalPluginsWarningModal.hidden) {
            event.preventDefault();
            event.stopImmediatePropagation?.();
            pluginsActions.closeExternalPluginsWarning();
            onModalStateChange?.();
            return;
        }
        if (elements.settingsModal && !elements.settingsModal.hidden) {
            event.preventDefault();
            event.stopImmediatePropagation?.();
            closeSettings();
        }
    });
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
    if (section.isCore) {
        button.id = `settings-tab-${section.id}`;
    }
    button.type = "button";
    button.className = "settings-nav-item";
    button.setAttribute("role", "tab");
    button.setAttribute("data-settings-tab", section.id);
    button.setAttribute("data-plugin-id", section.pluginId);
    button.setAttribute("aria-selected", String(section.id === activeTab));
    button.textContent = section.title;
    button.addEventListener("click", () => onSelect(section.id));
    return button;
}

/**
 * Maps each plugin ID with registered settings sections to its primary tab ID.
 * @param {Array<{ id: string, pluginId: string, title: string }>} pluginSections Registered plugin sections.
 * @returns {Map<string, string>}
 */
function buildPluginSettingsTabMap(pluginSections) {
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
 * @returns {Record<string, any>}
 */
function createPluginSettingsSectionEntry(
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
    const container = documentObject.createElement("div");
    if (isCore) {
        container.id = `settings-pane-${sectionId}`;
    }
    container.className = "settings-pane";
    container.hidden = true;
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
        pluginId,
        title,
    };
    section.navButton = buildPluginNavButton(documentObject, section, state.activeTab, onSelectTab);
    return section;
}

/**
 * Formats an unknown error into a concise Sentence-case message.
 * @param {unknown} error Caught error object.
 * @returns {string}
 */
function formatSettingsError(error) {
    return error instanceof Error && error.message.length > 0 ? error.message : "Operation failed.";
}

/**
 * Reconciles Core and External plugin navigation items in place and toggles mounted pane visibility
 * without detaching or reparenting registered section containers (preserving sandboxed iframes).
 * @param {Record<string, any>} elements Queried shell DOM elements.
 * @param {Record<string, any>} state Settings controller state.
 */
function renderPluginSettingsSections(elements, state) {
    const coreSections = state.pluginSections.filter((entry) => entry.isCore);
    const externalSections = sortSectionsAlphabetically(
        state.pluginSections.filter((entry) => !entry.isCore)
    );

    if (elements.settingsCoreNavList) {
        const combinedCoreNav = [];
        for (const [id, button] of [
            ["appearance", elements.settingsTabAppearance],
            ["file_handling", elements.settingsTabFileHandling],
            ["server", elements.settingsTabServer],
            ["plugins", elements.settingsTabPlugins],
        ]) {
            if (button) {
                button.setAttribute("aria-selected", String(id === state.activeTab));
                combinedCoreNav.push({ button, id, title: SETTINGS_TAB_TITLES.get(id) ?? id });
            }
        }
        for (const section of coreSections) {
            if (section.navButton) {
                section.navButton.setAttribute(
                    "aria-selected",
                    String(section.id === state.activeTab)
                );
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
                section.navButton.setAttribute(
                    "aria-selected",
                    String(section.id === state.activeTab)
                );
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
 * Invokes a plugin settings section teardown callback or disposable handle cleanly.
 * @param {unknown} handle Cleanup callback or `{ dispose }` object.
 */
function runSectionCleanup(handle) {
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
 * Updates `aria-selected` and `hidden` state on built-in Settings tabs and panes.
 * @param {Record<string, any>} elements Queried shell DOM elements.
 * @param {string} activeTab Normalized active tab ID.
 */
function syncBuiltInSettingsPanes(elements, activeTab) {
    for (const [id, button, pane] of [
        ["appearance", elements.settingsTabAppearance, elements.settingsPaneAppearance],
        ["file_handling", elements.settingsTabFileHandling, elements.settingsPaneFileHandling],
        ["server", elements.settingsTabServer, elements.settingsPaneServer],
        ["plugins", elements.settingsTabPlugins, elements.settingsPanePlugins],
    ]) {
        const isSelected = id === activeTab;
        if (button) {
            button.setAttribute("aria-selected", String(isSelected));
        }
        if (pane) {
            pane.hidden = !isSelected;
        }
    }
}

/**
 * Synchronizes the Restore/Reset workspace state controls with active-vault availability.
 * @param {Record<string, any>} elements Queried shell DOM elements.
 * @param {Record<string, any>} state Settings controller state.
 */
function syncRestoreWorkspaceStateControls(elements, state) {
    if (elements.settingsRestoreWorkspaceStateCheckbox) {
        elements.settingsRestoreWorkspaceStateCheckbox.checked = Boolean(
            state.restoreWorkspaceState
        );
        elements.settingsRestoreWorkspaceStateCheckbox.disabled = !state.hasActiveVault;
    }
    if (elements.settingsResetWorkspaceStateButton) {
        elements.settingsResetWorkspaceStateButton.disabled = !state.hasActiveVault;
    }
}
