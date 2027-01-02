// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Shell-owned Settings modal controller (always available in bare skeleton mode).
 *
 * General shell tabs (`Appearance`, `Vault & storage`, `Files & links`, `Context menu`,
 * `Actions`, `Local server`, `Plugins`) stay built into the skeleton while Core and External
 * plugins contribute option pages dynamically through `registerPluginSection`.
 */

import { attachModalFocusTrap } from "../shared/dom.js";
import { createActionsOverviewController } from "./actions_overview.js";
import { createSettingsFileHandlingController } from "./file_handling.js";
import { normalizeExternalPluginErrors, normalizeRuntimeErrorsMap } from "./plugins.js";
import { createRadialMenuEditorController } from "./radial_menu_editor.js";
import {
    applyPluginPolicyUpdate,
    applyWindowStateControls,
    areExternalPluginErrorsEqual,
    bindSettingsModalListeners,
    formatSettingsError,
    normalizeReducedMotionOption,
    normalizeThemeOption,
    resolveSettingsElements,
    syncRestoreWorkspaceStateControls,
} from "./settings_bindings.js";
import {
    SETTINGS_TAB_TITLES,
    buildPluginSettingsTabMap,
    createPluginSettingsSectionEntry,
    normalizeSettingsTabId,
    renderPluginSettingsSections,
    resolveActiveSettingsTabButton,
    resolveSettingsTabTitle,
    runSectionCleanup,
    scrollActiveSettingsTabIntoView,
    syncBuiltInSettingsPanes,
} from "./settings_nav.js";
import { createSettingsPluginsActionsController } from "./settings_plugins_actions.js";
import { createSettingsServerPaneController } from "./settings_server_pane.js";
import { enhanceSwitchElement } from "./switch_helpers.js";
import { createSettingsVaultStorageController } from "./vault_storage_settings.js";

/**
 * Creates the Shell Settings controller bound to skeleton DOM elements.
 * @param {{ addListener: (target: any, event: string, handler: Function, capture?: boolean) => void, documentObject: Document, elements: Record<string, any>, getActionsCatalog?: (() => ReadonlyArray<Record<string, any>>) | null, getAvailableActions?: () => ReadonlyArray<Readonly<ShellActionSnapshot>>, getCustomContextMenus?: () => ContextMenusConfig | null, getVaultEpoch?: (() => number | null) | null, isOverlayModalOpen?: (() => boolean) | null, onConfirmAction?: ((spec: ShellDialogSpec) => Promise<boolean>) | null, onContextMenuModeChange?: (mode: "classic" | "radial_default" | "radial_trigger") => Promise<void> | void, onCopyText?: ((text: string) => Promise<boolean> | boolean) | null, onExecuteAction?: ((actionId: string) => Promise<boolean> | boolean) | null, onFileHandlersChanged?: (handlers: Array<FileHandlerPreference>) => void, onLinkHandlersChanged?: (handlers: Array<LinkHandlerPreference>) => void, onLinkHandlersSync?: (handlers: Array<LinkHandlerPreference>) => void, onModalStateChange?: (() => void) | null, onNotify: (message: string, tone?: string) => void, onPluginsChanged: (plugins?: Array<PluginDescriptor>) => Promise<void>, onPreviewRadialMenu?: ((items: Array<ContextMenuItem>) => void) | null, onRadialMarkingModeChange?: (enabled: boolean) => Promise<void> | void, onRadialMenuTriggerChange?: (trigger: string) => Promise<void> | void, onRebuildIndex?: (() => Promise<unknown> | void) | null, onReducedMotionChange?: (mode: "no-preference" | "reduce" | "system") => Promise<void> | void, onReloadPlugins?: (() => Promise<Array<PluginDescriptor> | void> | Array<PluginDescriptor> | void) | null, onResetContextMenus?: (() => Promise<ContextMenusSnapshot | null>) | null, onResetWorkspaceState?: () => Promise<void> | void, onRestoreWorkspaceStateChange?: (enabled: boolean) => Promise<void> | void, onSaveContextMenus?: ((config: ContextMenusConfig) => Promise<ContextMenusSnapshot | null>) | null, onThemeChange: (theme: string) => void, onWindowFrameChange: (frameMode: string) => Promise<void>, onWindowHeaderModeChange?: (mode: "auto" | "pinned") => Promise<void> | void, onWindowHoverFocusChange?: (enabled: boolean) => Promise<void> | void, subscribeActionsCatalog?: ((listener: () => void) => (() => void)) | null }} options Controller dependencies.
 * @returns {ShellSettingsController & { refreshVaultStorage: () => Promise<void>, setPluginRuntimeErrors: (errorMap: Map<string, string> | Record<string, string> | null | undefined) => void, setReducedMotion: (mode: string) => void }}
 */
export function createShellSettingsController(options) {
    const {
        addListener,
        documentObject,
        elements: rawElements,
        getActionsCatalog = null,
        getAvailableActions = () => [],
        getCustomContextMenus = () => null,
        getVaultEpoch = null,
        isOverlayModalOpen = null,
        onConfirmAction = null,
        onContextMenuModeChange,
        onCopyText = null,
        onExecuteAction = null,
        onFileHandlersChanged,
        onLinkHandlersChanged,
        onLinkHandlersSync,
        onModalStateChange = null,
        onNotify,
        onPluginsChanged,
        onPreviewRadialMenu = null,
        onRadialMarkingModeChange,
        onRadialMenuTriggerChange,
        onRebuildIndex = null,
        onReducedMotionChange,
        onReloadPlugins = null,
        onResetContextMenus = null,
        onResetWorkspaceState,
        onRestoreWorkspaceStateChange,
        onSaveContextMenus = null,
        onThemeChange,
        onWindowFrameChange,
        onWindowHeaderModeChange,
        onWindowHoverFocusChange,
        subscribeActionsCatalog = null,
    } = options;

    const elements = resolveSettingsElements(rawElements ?? {}, documentObject);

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
        /** @type {"persistent" | "temp" | null} */
        cacheClearingScope: null,
        /** @type {string | null} */
        cacheError: null,
        /** @type {CacheStats | null} */
        cacheStats: null,
        disposed: false,
        /** @type {Set<string>} */
        expandedPluginIds: new Set(),
        /** @type {Array<ExternalPluginLoadError>} */
        externalPluginErrors: [],
        /** @type {string | null} */
        externalPluginsPath: null,
        /** @type {Array<FileHandlerPreference>} */
        fileHandlers: [],
        fileHandlingSearchQuery: "",
        globalWasmEnabled: true,
        hasActiveVault: false,
        /** @type {string | null} */
        imageTagStorageError: null,
        /** @type {"sidecar" | "embedded"} */
        imageTagStorageMode: "sidecar",
        imageTagStorageSaving: false,
        /** @type {Array<LinkHandlerPreference>} */
        linkHandlers: [],
        /** @type {Map<string, string>} */
        pluginRuntimeErrors: new Map(),
        /** @type {Array<import("./settings_nav.js").PluginSettingsSectionEntry>} */
        pluginSections: [],
        /** @type {Array<PluginDescriptor>} */
        plugins: [],
        restoreWorkspaceState: true,
        searchQuery: "",
        /** @type {ServerStatus | null} */
        serverStatus: null,
        thumbnailCacheClearing: false,
        /** @type {string | null} */
        thumbnailLimitsError: null,
        thumbnailLimitsSaving: false,
        thumbnailMaxCacheMb: 128,
        thumbnailMaxSourceFileMb: 50,
        /** @type {ThumbnailCacheStats | null} */
        thumbnailStats: null,
        /** @type {StratomiconTransport | null} */
        transport: null,
        /** @type {string | null} */
        vaultContextKey: null,
        vaultContextRevision: 0,
        /** @type {Array<string>} */
        vaultExcludedPaths: [],
        /** @type {string | null} */
        vaultExcludedPathsError: null,
        vaultExcludedPathsSaving: false,
        vaultWatchEnabled: true,
        /** @type {string | null} */
        vaultWatchError: null,
        vaultWatchSaving: false,
        vaultWatchSupported: false,
        windowAvailable: false,
    };

    const settingsDialog =
        elements.settingsModal?.querySelector?.(".settings-modal-dialog") ??
        elements.settingsModal ??
        null;
    const externalWarningDialog =
        elements.externalPluginsWarningModal?.querySelector?.(".confirm-modal-dialog") ??
        elements.externalPluginsWarningModal ??
        null;
    const isExternalWarningOpen = () =>
        Boolean(
            elements.externalPluginsWarningModal && !elements.externalPluginsWarningModal.hidden
        );
    const isExternalOverlayOpen = () =>
        typeof isOverlayModalOpen === "function" && isOverlayModalOpen();

    const settingsTrap = attachModalFocusTrap(documentObject, settingsDialog, {
        isActive: () =>
            !state.disposed &&
            Boolean(elements.settingsModal && !elements.settingsModal.hidden) &&
            !isExternalWarningOpen() &&
            !isExternalOverlayOpen(),
    });
    const externalWarningTrap = attachModalFocusTrap(documentObject, externalWarningDialog, {
        isActive: () =>
            !state.disposed && isExternalWarningOpen() && !isExternalOverlayOpen(),
    });

    const closeSettingsInternal = (restoreFocus) => {
        pluginsActions.closeExternalPluginsWarning(false);
        radialMenuEditor.discardChanges();
        if (elements.settingsModal) {
            elements.settingsModal.hidden = true;
        }
        onModalStateChange?.();
        settingsTrap.deactivate(restoreFocus);
    };

    const closeSettings = () => closeSettingsInternal(true);

    const fileHandlingPane = createSettingsFileHandlingController({
        elements,
        formatError: formatSettingsError,
        onFileHandlersChanged,
        onLinkHandlersChanged,
        onLinkHandlersSync,
        onNotify,
        state,
    });
    const vaultStoragePane = createSettingsVaultStorageController({
        elements,
        formatError: formatSettingsError,
        getVaultEpoch,
        onNotify,
        state,
    });
    const serverPane = createSettingsServerPaneController({
        documentObject,
        elements,
        formatError: formatSettingsError,
        onNotify,
        state,
    });
    const radialMenuEditor = createRadialMenuEditorController({
        container: elements.settingsRadialMenuEditorRoot ?? null,
        documentObject,
        getAvailableActions,
        getCustomMenus: getCustomContextMenus,
        onConfirmAction,
        onNotify,
        onPreviewMenu: onPreviewRadialMenu,
        onResetContextMenus,
        onSaveContextMenus,
    });
    const actionsOverview = createActionsOverviewController({
        container: elements.actionsOverviewContainer ?? null,
        documentObject,
        formatError: formatSettingsError,
        getActions: () =>
            typeof getActionsCatalog === "function"
                ? (getActionsCatalog() ?? [])
                : (getAvailableActions?.() ?? []),
        getPlugins: () => state.plugins,
        onCloseSettings: (options) => closeSettingsInternal(options?.restoreFocus !== false),
        onCopyText,
        onExecuteAction,
        onNotify,
    });

    if (typeof subscribeActionsCatalog === "function") {
        const unsubscribeCatalog = subscribeActionsCatalog(() => {
            if (!state.disposed && state.activeTab === "actions") {
                actionsOverview.refresh();
            }
        });
        if (typeof unsubscribeCatalog === "function") {
            localDisposers.push(unsubscribeCatalog);
        }
    }

    const setActiveSettingsTab = (rawTabId) => {
        if (state.disposed) {
            return;
        }
        const canonicalTabId = normalizeSettingsTabId(rawTabId);
        const pluginSection =
            state.pluginSections.find((entry) => entry.id === canonicalTabId) ?? null;
        const isBuiltIn = SETTINGS_TAB_TITLES.has(canonicalTabId);
        const normalized = isBuiltIn || pluginSection !== null ? canonicalTabId : "appearance";
        const resolvedPluginSection = isBuiltIn
            ? null
            : state.pluginSections.find((entry) => entry.id === normalized) ?? null;
        state.activeTab = normalized;

        syncBuiltInSettingsPanes(elements, normalized);
        renderPluginSettingsSections(elements, state);
        if (elements.settingsActiveTitle) {
            elements.settingsActiveTitle.textContent = resolveSettingsTabTitle(
                elements,
                normalized,
                resolvedPluginSection
            );
        }
        scrollActiveSettingsTabIntoView(elements, state);
        syncRestoreWorkspaceStateControls(elements, state);

        if (normalized === "vault_storage") {
            void vaultStoragePane.refreshVaultStorage();
        } else if (normalized === "file_handling") {
            void fileHandlingPane.refreshFileHandlers();
        } else if (normalized === "context_menu") {
            radialMenuEditor.refresh();
        } else if (normalized === "actions") {
            actionsOverview.refresh();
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
        onExternalWarningClosed: (restoreFocus, wasOpen) => {
            if (wasOpen && restoreFocus) {
                onModalStateChange?.();
            }
            externalWarningTrap.deactivate(restoreFocus);
        },
        onExternalWarningOpened: (initialFocusElement) => {
            externalWarningTrap.activate(initialFocusElement);
            onModalStateChange?.();
        },
        onNotify,
        async onPluginsChanged(plugins) {
            await onPluginsChanged(plugins);
            if (!state.disposed && state.activeTab === "actions") {
                actionsOverview.refresh();
            }
        },
        onReloadPlugins,
        setActiveSettingsTab,
        state,
    });

    const applyVaultContextTransition = (hasActiveVault, vaultKey) => {
        const previousHasVault = state.hasActiveVault;
        const previousVaultKey = state.vaultContextKey;
        if (typeof hasActiveVault === "boolean") {
            state.hasActiveVault = hasActiveVault;
        }
        if (!state.hasActiveVault) {
            state.vaultContextKey = null;
        } else if (vaultKey !== undefined) {
            state.vaultContextKey =
                typeof vaultKey === "string" && vaultKey.length > 0 ? vaultKey : null;
        }
        const vaultTransitioned =
            state.hasActiveVault !== previousHasVault ||
            state.vaultContextKey !== previousVaultKey;
        if (vaultTransitioned) {
            state.vaultContextRevision += 1;
            fileHandlingPane.invalidateRefresh();
            vaultStoragePane.invalidateRefresh();
            state.cacheClearingScope = null;
            state.cacheError = null;
            state.cacheStats = null;
            state.imageTagStorageSaving = false;
            state.imageTagStorageError = null;
            state.vaultExcludedPathsSaving = false;
            state.vaultExcludedPathsError = null;
            state.vaultWatchSaving = false;
            state.vaultWatchError = null;
            if (state.activeTab === "file_handling") {
                void fileHandlingPane.refreshFileHandlers();
            } else if (state.activeTab === "vault_storage") {
                void vaultStoragePane.refreshVaultStorage();
            }
        }
        return vaultTransitioned;
    };

    const openSettings = (tabId = state.activeTab) => {
        if (state.disposed) {
            return;
        }
        setActiveSettingsTab(tabId);
        if (elements.settingsModal) {
            elements.settingsModal.hidden = false;
        }
        settingsTrap.activate(resolveActiveSettingsTabButton(elements, state));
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
            const cleanup = entry.cleanup;
            entry.cleanup = null;
            try {
                runSectionCleanup(cleanup);
            } finally {
                const index = state.pluginSections.indexOf(entry);
                if (index !== -1) {
                    state.pluginSections.splice(index, 1);
                }
                if (entry.container.parentNode) {
                    entry.container.parentNode.removeChild(entry.container);
                }
                if (entry.navButton?.parentNode) {
                    entry.navButton.parentNode.removeChild(entry.navButton);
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
        onContextMenuModeChange,
        onRadialMarkingModeChange,
        onRadialMenuTriggerChange,
        onRebuildIndex,
        onReducedMotionChange,
        onResetWorkspaceState,
        onRestoreWorkspaceStateChange,
        onThemeChange,
        onWindowFrameChange,
        onWindowHeaderModeChange,
        onWindowHoverFocusChange,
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
            actionsOverview.dispose();
            radialMenuEditor.dispose();
            closeSettingsInternal(false);
            externalWarningTrap.deactivate(false);
            settingsTrap.deactivate(false);
            for (const disposeListener of localDisposers) {
                disposeListener();
            }
            localDisposers.length = 0;
            for (const section of [...state.pluginSections]) {
                const cleanup = section.cleanup;
                section.cleanup = null;
                runSectionCleanup(cleanup);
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
        refreshLinkHandlers: fileHandlingPane.refreshLinkHandlers,
        refreshPluginsList: pluginsActions.refreshPluginsList,
        refreshServerStatus: serverPane.refreshServerStatus,
        refreshVaultStorage: vaultStoragePane.refreshVaultStorage,
        registerPluginSection,
        setCustomContextMenus(nextConfig) {
            if (!state.disposed) {
                radialMenuEditor.setCustomMenus(nextConfig ?? null);
            }
        },
        setContextMenuMode(mode) {
            if (state.disposed) {
                return;
            }
            const normalized =
                mode === "radial_default" || mode === "radial_trigger" ? mode : "classic";
            if (elements.settingsContextMenuModeSelect) {
                elements.settingsContextMenuModeSelect.value = normalized;
            }
            if (elements.settingsRadialMenuTriggerRow) {
                elements.settingsRadialMenuTriggerRow.hidden = normalized !== "radial_trigger";
            }
            if (elements.settingsRadialMarkingModeRow) {
                elements.settingsRadialMarkingModeRow.hidden = normalized === "classic";
            }
        },
        setExternalPluginErrors(entries) {
            if (state.disposed) {
                return;
            }
            const nextErrors = normalizeExternalPluginErrors(entries);
            if (!areExternalPluginErrorsEqual(state.externalPluginErrors, nextErrors)) {
                state.externalPluginErrors = nextErrors;
                pluginsActions.renderPlugins();
            }
        },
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
        setImageTagStorage(mode, hasActiveVault, vaultKey) {
            if (state.disposed) {
                return;
            }
            applyVaultContextTransition(hasActiveVault, vaultKey);
            state.imageTagStorageMode =
                typeof mode === "string" && mode.trim().toLowerCase() === "embedded"
                    ? "embedded"
                    : "sidecar";
            state.imageTagStorageSaving = false;
            state.imageTagStorageError = null;
            vaultStoragePane.renderVaultStorage();
        },
        setLinkHandlers(entries) {
            if (!state.disposed) {
                state.linkHandlers = Array.isArray(entries) ? entries : [];
                fileHandlingPane.renderFileHandlers();
            }
        },
        setPluginPolicy(policy) {
            if (!state.disposed && applyPluginPolicyUpdate(state, policy)) {
                pluginsActions.renderPlugins();
            }
        },
        setPluginRuntimeErrors(errorMap) {
            if (state.disposed) {
                return;
            }
            state.pluginRuntimeErrors = normalizeRuntimeErrorsMap(errorMap);
            pluginsActions.renderPlugins();
        },
        setPlugins(plugins) {
            if (!state.disposed) {
                state.plugins = Array.isArray(plugins) ? plugins : [];
                pluginsActions.renderPlugins();
                if (state.activeTab === "actions") {
                    actionsOverview.refresh();
                }
            }
        },
        setRadialMarkingMode(enabled) {
            if (!state.disposed && elements.settingsRadialMarkingModeCheckbox) {
                enhanceSwitchElement(elements.settingsRadialMarkingModeCheckbox);
                elements.settingsRadialMarkingModeCheckbox.checked = Boolean(enabled);
            }
        },
        setRadialMenuTrigger(trigger) {
            if (
                !state.disposed &&
                elements.settingsRadialMenuTriggerSelect &&
                typeof trigger === "string" &&
                trigger.length > 0
            ) {
                elements.settingsRadialMenuTriggerSelect.value = trigger;
            }
        },
        setReducedMotion(mode) {
            if (!state.disposed && elements.settingsReducedMotionSelect) {
                elements.settingsReducedMotionSelect.value = normalizeReducedMotionOption(mode);
            }
        },
        setRestoreWorkspaceState(enabled, hasActiveVault, vaultKey) {
            if (state.disposed) {
                return;
            }
            state.restoreWorkspaceState = Boolean(enabled);
            const transitioned = applyVaultContextTransition(hasActiveVault, vaultKey);
            syncRestoreWorkspaceStateControls(elements, state);
            if (transitioned) {
                vaultStoragePane.renderVaultStorage();
            }
        },
        setTheme(theme) {
            if (!state.disposed && elements.settingsThemeSelect) {
                elements.settingsThemeSelect.value = normalizeThemeOption(theme);
            }
        },
        setThumbnailLimits(limits) {
            if (state.disposed || !limits || typeof limits !== "object") {
                return;
            }
            let changed = false;
            if (
                typeof limits.maxCacheMb === "number" &&
                Number.isFinite(limits.maxCacheMb) &&
                limits.maxCacheMb !== state.thumbnailMaxCacheMb
            ) {
                state.thumbnailMaxCacheMb = limits.maxCacheMb;
                changed = true;
            }
            if (
                typeof limits.maxSourceFileMb === "number" &&
                Number.isFinite(limits.maxSourceFileMb) &&
                limits.maxSourceFileMb !== state.thumbnailMaxSourceFileMb
            ) {
                state.thumbnailMaxSourceFileMb = limits.maxSourceFileMb;
                changed = true;
            }
            if (changed) {
                state.thumbnailLimitsError = null;
                vaultStoragePane.renderVaultStorage();
            }
        },
        setTransport(transport) {
            state.transport = state.disposed ? null : transport;
        },
        setVaultExcludedPaths(patterns, hasActiveVault, vaultKey) {
            if (state.disposed) {
                return;
            }
            applyVaultContextTransition(hasActiveVault, vaultKey);
            state.vaultExcludedPaths = Array.isArray(patterns)
                ? patterns.filter((item) => typeof item === "string")
                : [];
            state.vaultExcludedPathsError = null;
            vaultStoragePane.renderVaultStorage();
        },
        setVaultWatchEnabled(enabled, hasActiveVault, vaultKey) {
            if (state.disposed) {
                return;
            }
            applyVaultContextTransition(hasActiveVault, vaultKey);
            state.vaultWatchEnabled = Boolean(enabled);
            state.vaultWatchSaving = false;
            state.vaultWatchError = null;
            vaultStoragePane.renderVaultStorage();
        },
        setVaultWatchSupported(supported) {
            if (state.disposed) {
                return;
            }
            const nextSupported = Boolean(supported);
            if (nextSupported !== state.vaultWatchSupported) {
                state.vaultWatchSupported = nextSupported;
                vaultStoragePane.renderVaultStorage();
            }
        },
        setWindowHeaderMode(mode) {
            if (!state.disposed && elements.settingsWindowHeaderModeSelect) {
                elements.settingsWindowHeaderModeSelect.value =
                    mode === "auto" ? "auto" : "pinned";
            }
        },
        setWindowHoverFocus(enabled) {
            if (!state.disposed && elements.settingsWindowHoverFocusCheckbox) {
                enhanceSwitchElement(elements.settingsWindowHoverFocusCheckbox);
                elements.settingsWindowHoverFocusCheckbox.checked = Boolean(enabled);
            }
        },
        setWindowState(windowState) {
            if (!state.disposed) {
                applyWindowStateControls(elements, state, windowState);
            }
        },
    };
}
