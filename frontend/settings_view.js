// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Shell-owned Settings modal controller (always available in bare skeleton mode).
 *
 * Core shell tabs (`Appearance`, `File handling`, `Local server`, `Plugins`) stay built into the
 * skeleton while plugins contribute their own option pages dynamically through `registerPluginSection`.
 */

import { renderFileHandlingOverview } from "./file_handling_view.js";
import { renderPluginsOverview } from "./plugins_view.js";

const SETTINGS_TAB_TITLES = new Map([
    ["appearance", "Appearance"],
    ["file_handling", "File handling"],
    ["plugins", "Plugins"],
    ["server", "Local server"],
]);

/**
 * Creates the Shell Settings controller bound to skeleton DOM elements.
 * @param {{ addListener: (target: any, event: string, handler: Function, capture?: boolean) => void, documentObject: Document, elements: Record<string, any>, onFileHandlersChanged?: (handlers: Array<FileHandlerPreference>) => void, onNotify: (message: string, tone?: string) => void, onPluginsChanged: (plugins?: Array<PluginDescriptor>) => Promise<void>, onResetWorkspaceState?: () => Promise<void> | void, onRestoreWorkspaceStateChange?: (enabled: boolean) => Promise<void> | void, onThemeChange: (theme: string) => void, onWindowFrameChange: (frameMode: string) => Promise<void> }} options Controller dependencies.
 * @returns {ShellSettingsController}
 */
export function createShellSettingsController(options) {
    const {
        addListener,
        documentObject,
        elements,
        onFileHandlersChanged,
        onNotify,
        onPluginsChanged,
        onResetWorkspaceState,
        onRestoreWorkspaceStateChange,
        onThemeChange,
        onWindowFrameChange,
    } = options;

    const state = {
        activeTab: "appearance",
        allowExternalPlugins: false,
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

    const findPluginSection = (tabId) =>
        state.pluginSections.find((entry) => entry.id === tabId) ?? null;

    const buildPluginSettingsTabMap = () => {
        const map = new Map();
        for (const section of sortSectionsAlphabetically(state.pluginSections)) {
            if (!map.has(section.pluginId)) {
                map.set(section.pluginId, section.id);
            }
        }
        return map;
    };

    const buildPluginNavButton = (section) => {
        const button = documentObject.createElement("button");
        button.type = "button";
        button.className = "settings-nav-item";
        button.setAttribute("role", "tab");
        button.setAttribute("data-settings-tab", section.id);
        button.setAttribute("data-plugin-id", section.pluginId);
        button.setAttribute("aria-selected", String(section.id === state.activeTab));
        if (section.tabElementId) {
            button.id = section.tabElementId;
        }
        button.textContent = section.title;
        button.addEventListener("click", () => {
            setActiveSettingsTab(section.id);
        });
        return button;
    };

    const renderPluginSettingsSections = () => {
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
                    combinedCoreNav.push({
                        button,
                        id,
                        title: SETTINGS_TAB_TITLES.get(id) ?? id,
                    });
                }
            }
            for (const section of coreSections) {
                combinedCoreNav.push({
                    button: buildPluginNavButton(section),
                    id: section.id,
                    title: section.title,
                });
            }
            const coreFragment = documentObject.createDocumentFragment();
            for (const item of sortSectionsAlphabetically(combinedCoreNav)) {
                coreFragment.appendChild(item.button);
            }
            elements.settingsCoreNavList.replaceChildren(coreFragment);
        }

        if (elements.settingsPluginNavSection) {
            elements.settingsPluginNavSection.hidden = externalSections.length === 0;
        }
        if (elements.settingsPluginNavList) {
            const navFragment = documentObject.createDocumentFragment();
            for (const section of externalSections) {
                navFragment.appendChild(buildPluginNavButton(section));
            }
            elements.settingsPluginNavList.replaceChildren(navFragment);
        }
        if (elements.settingsPluginPanes) {
            const allSorted = sortSectionsAlphabetically(state.pluginSections);
            const paneFragment = documentObject.createDocumentFragment();
            for (const section of allSorted) {
                section.container.hidden = section.id !== state.activeTab;
                paneFragment.appendChild(section.container);
            }
            elements.settingsPluginPanes.replaceChildren(paneFragment);
        }
    };

    const setActiveSettingsTab = (tabId) => {
        const pluginSection = findPluginSection(tabId);
        const isBuiltIn = SETTINGS_TAB_TITLES.has(tabId);
        const normalized = isBuiltIn || pluginSection !== null ? tabId : "appearance";
        const resolvedPluginSection = isBuiltIn ? null : findPluginSection(normalized);
        state.activeTab = normalized;

        if (elements.settingsActiveTitle) {
            elements.settingsActiveTitle.textContent =
                SETTINGS_TAB_TITLES.get(normalized) ?? resolvedPluginSection?.title ?? "Settings";
        }
        const builtInPairs = [
            ["appearance", elements.settingsTabAppearance, elements.settingsPaneAppearance],
            [
                "file_handling",
                elements.settingsTabFileHandling,
                elements.settingsPaneFileHandling,
            ],
            ["server", elements.settingsTabServer, elements.settingsPaneServer],
            ["plugins", elements.settingsTabPlugins, elements.settingsPanePlugins],
        ];
        for (const [id, button, pane] of builtInPairs) {
            const isSelected = id === normalized;
            if (button) {
                button.setAttribute("aria-selected", String(isSelected));
            }
            if (pane) {
                pane.hidden = !isSelected;
            }
        }
        renderPluginSettingsSections();
    syncRestoreWorkspaceStateControls();

        if (normalized === "file_handling") {
            void refreshFileHandlers();
        } else if (normalized === "server") {
            void refreshServerStatus();
        } else if (normalized === "plugins") {
            void refreshPluginsList();
        } else if (resolvedPluginSection && typeof resolvedPluginSection.onActivate === "function") {
            resolvedPluginSection.onActivate();
        }
    };

    const closeExternalPluginsWarning = () => {
        if (elements.externalPluginsWarningModal) {
            elements.externalPluginsWarningModal.hidden = true;
        }
    };

    const syncExternalPluginsWarningPath = () => {
        if (!elements.externalPluginsWarningPath) {
            return;
        }
        elements.externalPluginsWarningPath.textContent =
            state.externalPluginsPath ?? "<active vault>/.stratomicon/plugins";
    };

    const openExternalPluginsWarning = () => {
        if (!elements.externalPluginsWarningModal) {
            void handleToggleAllowExternalPlugins(true);
            return;
        }
        syncExternalPluginsWarningPath();
        elements.externalPluginsWarningModal.hidden = false;
        if (typeof elements.externalPluginsWarningCancel?.focus === "function") {
            elements.externalPluginsWarningCancel.focus();
        }
    };

    const closeSettings = () => {
        closeExternalPluginsWarning();
        if (elements.settingsModal) {
            elements.settingsModal.hidden = true;
        }
    };

    const openSettings = (tabId = state.activeTab) => {
        setActiveSettingsTab(tabId);
        if (elements.settingsModal) {
            elements.settingsModal.hidden = false;
        }
    };

    const renderFileHandlers = () => {
        if (!elements.fileHandlingListContainer) {
            return;
        }
        renderFileHandlingOverview(elements.fileHandlingListContainer, state.fileHandlers, {
            onSearchChange: (query) => {
                state.fileHandlingSearchQuery = query;
            },
            onSelectHandler: (extension, nextHandler) => {
                void handleSelectFileHandler(extension, nextHandler);
            },
            searchQuery: state.fileHandlingSearchQuery,
        });
    };

    const refreshFileHandlers = async () => {
        if (!state.transport || typeof state.transport.listFileHandlers !== "function") {
            return state.fileHandlers;
        }
        try {
            state.fileHandlers = await state.transport.listFileHandlers();
            renderFileHandlers();
        } catch (error) {
            onNotify(formatSettingsError(error), "error");
        }
        return state.fileHandlers;
    };

    const handleSelectFileHandler = async (extension, nextHandler) => {
        if (!state.transport || typeof state.transport.setFileHandler !== "function") {
            return;
        }
        try {
            state.fileHandlers = await state.transport.setFileHandler(extension, nextHandler);
            renderFileHandlers();
            if (typeof onFileHandlersChanged === "function") {
                onFileHandlersChanged(state.fileHandlers);
            }
            onNotify(formatFileHandlerSelectionNotice(extension, nextHandler, state.fileHandlers), "info");
        } catch (error) {
            onNotify(formatSettingsError(error), "error");
            await refreshFileHandlers();
        }
    };

    const renderPlugins = () => {
        if (!elements.pluginsListContainer) {
            return;
        }
        renderPluginsOverview(elements.pluginsListContainer, state.plugins, {
            allowExternalPlugins: state.allowExternalPlugins,
            expandedPluginIds: state.expandedPluginIds,
            externalPluginsPath: state.externalPluginsPath,
            globalWasmEnabled: state.globalWasmEnabled,
            onOpenPluginSettings: (tabId) => {
                setActiveSettingsTab(tabId);
            },
            onSearchChange: (query) => {
                state.searchQuery = query;
            },
            onSetHostPermissions: (pluginId, permissions) => {
                void handleSetPluginHostPermissions(pluginId, permissions);
            },
            onToggleAllowExternal: (allowed) => {
                if (allowed) {
                    openExternalPluginsWarning();
                } else {
                    void handleToggleAllowExternalPlugins(false);
                }
            },
            onToggleExpanded: (pluginId, expanded) => {
                if (expanded) {
                    state.expandedPluginIds.add(pluginId);
                } else {
                    state.expandedPluginIds.delete(pluginId);
                }
            },
            onToggleExternalApproval: (pluginId, approved) => {
                void handleToggleExternalWasmApproval(pluginId, approved);
            },
            onToggleGlobalWasm: (enabled) => {
                void handleToggleGlobalWasm(enabled);
            },
            onTogglePluginEnabled: (pluginId, enabled) => {
                void handleTogglePluginEnabled(pluginId, enabled);
            },
            pluginSettingsTabIds: buildPluginSettingsTabMap(),
            searchQuery: state.searchQuery,
        });
    };

    const refreshPluginsList = async () => {
        if (!state.transport || typeof state.transport.listPlugins !== "function") {
            return state.plugins;
        }
        try {
            state.plugins = await state.transport.listPlugins();
            renderPlugins();
        } catch (error) {
            onNotify(formatSettingsError(error), "error");
        }
        return state.plugins;
    };

    const handleToggleAllowExternalPlugins = async (allowed) => {
        if (!state.transport || typeof state.transport.setAllowExternalPlugins !== "function") {
            return;
        }
        const previous = state.allowExternalPlugins;
        try {
            state.allowExternalPlugins = Boolean(allowed);
            state.plugins = await state.transport.setAllowExternalPlugins(
                state.allowExternalPlugins
            );
            renderPlugins();
            onNotify(
                state.allowExternalPlugins
                    ? "Enabled external plugins from the active vault."
                    : "Disabled external plugins.",
                "info"
            );
            await onPluginsChanged(state.plugins);
        } catch (error) {
            state.allowExternalPlugins = previous;
            renderPlugins();
            onNotify(formatSettingsError(error), "error");
        }
    };

    const handleSetPluginHostPermissions = async (pluginId, permissions) => {
        if (!state.transport || typeof state.transport.setPluginHostPermissions !== "function") {
            return;
        }
        try {
            const updated = await state.transport.setPluginHostPermissions(pluginId, permissions);
            await refreshPluginsList();
            const grantedCount = Array.isArray(updated.approvedHostPermissions)
                ? updated.approvedHostPermissions.length
                : 0;
            onNotify(
                grantedCount > 0
                    ? `Updated host permissions for ${updated.name || pluginId}.`
                    : `Revoked host permissions for ${updated.name || pluginId}.`,
                "info"
            );
            await onPluginsChanged(state.plugins);
        } catch (error) {
            await refreshPluginsList();
            onNotify(formatSettingsError(error), "error");
        }
    };

    const handleToggleExternalWasmApproval = async (pluginId, approved) => {
        if (!state.transport || typeof state.transport.setPluginWasmApproval !== "function") {
            return;
        }
        try {
            const updated = await state.transport.setPluginWasmApproval(pluginId, approved);
            await refreshPluginsList();
            onNotify(
                approved
                    ? `Approved WASM execution for ${updated.name}.`
                    : `Revoked WASM execution for ${updated.name}.`,
                "info"
            );
            await onPluginsChanged(state.plugins);
        } catch (error) {
            onNotify(formatSettingsError(error), "error");
        }
    };

    const handleToggleGlobalWasm = async (enabled) => {
        if (!state.transport || typeof state.transport.setGlobalWasmEnabled !== "function") {
            return;
        }
        const previous = state.globalWasmEnabled;
        try {
            state.globalWasmEnabled = Boolean(enabled);
            state.plugins = await state.transport.setGlobalWasmEnabled(state.globalWasmEnabled);
            renderPlugins();
            onNotify(
                state.globalWasmEnabled
                    ? "Enabled WASM execution for trusted plugins."
                    : "Disabled WASM execution globally.",
                "info"
            );
            await onPluginsChanged(state.plugins);
        } catch (error) {
            state.globalWasmEnabled = previous;
            renderPlugins();
            onNotify(formatSettingsError(error), "error");
        }
    };

    const handleTogglePluginEnabled = async (pluginId, enabled) => {
        if (!state.transport || typeof state.transport.setPluginEnabled !== "function") {
            return;
        }
        try {
            const updated = await state.transport.setPluginEnabled(pluginId, Boolean(enabled));
            await refreshPluginsList();
            onNotify(
                enabled
                    ? `Enabled ${updated.name || pluginId}.`
                    : `Disabled ${updated.name || pluginId}.`,
                "info"
            );
            await onPluginsChanged(state.plugins);
        } catch (error) {
            await refreshPluginsList();
            onNotify(formatSettingsError(error), "error");
        }
    };

    const renderServerControls = () => {
        const status = state.serverStatus;
        const available = Boolean(status && status.mode !== "unavailable");
        if (elements.serverUnavailableNote) {
            elements.serverUnavailableNote.hidden = available;
        }
        if (!elements.serverControlsSection) {
            return;
        }
        if (!available) {
            elements.serverControlsSection.hidden = true;
            return;
        }

        elements.serverControlsSection.hidden = false;
        const isRunning = status.state === "running";
        if (elements.serverStatusBadge) {
            if (status.mode === "standalone") {
                elements.serverStatusBadge.textContent = status.listenAddress
                    ? `Standalone · ${status.listenAddress}`
                    : "Standalone";
            } else if (isRunning) {
                elements.serverStatusBadge.textContent = status.listenAddress
                    ? `Running · ${status.listenAddress}`
                    : "Running";
            } else {
                elements.serverStatusBadge.textContent = "Stopped";
            }
        }
        if (elements.serverToggleButton) {
            elements.serverToggleButton.hidden = status.mode !== "embedded";
            elements.serverToggleButton.textContent = isRunning ? "Stop server" : "Start server";
            elements.serverToggleButton.className = isRunning
                ? "btn btn-danger btn-xs"
                : "btn btn-primary btn-xs";
        }
        if (elements.serverAutoStartCheckbox) {
            elements.serverAutoStartCheckbox.checked = Boolean(status.autoStart);
        }
        if (elements.serverRemoteVaultSwitchRow) {
            elements.serverRemoteVaultSwitchRow.hidden = status.mode !== "embedded";
        }
        if (elements.serverRemoteVaultSwitchCheckbox) {
            elements.serverRemoteVaultSwitchCheckbox.checked = Boolean(
                status.allowRemoteVaultSwitch
            );
        }
        if (elements.serverBindInput && elements.serverBindInput.value.trim().length === 0) {
            elements.serverBindInput.value = status.bindAddress || "127.0.0.1:3847";
        }
        if (elements.serverMcpUrlLabel) {
            if (isRunning && status.mcpUrl) {
                elements.serverMcpUrlLabel.textContent = `MCP endpoint: ${status.mcpUrl}`;
                elements.serverMcpUrlLabel.hidden = false;
            } else {
                elements.serverMcpUrlLabel.textContent = "";
                elements.serverMcpUrlLabel.hidden = true;
            }
        }
    };

    const refreshServerStatus = async () => {
        if (typeof state.transport?.getServerStatus !== "function") {
            state.serverStatus = null;
            renderServerControls();
            return;
        }
        try {
            state.serverStatus = await state.transport.getServerStatus();
            if (elements.serverBindInput && state.serverStatus?.bindAddress) {
                elements.serverBindInput.value = state.serverStatus.bindAddress;
            }
        } catch {
            state.serverStatus = null;
        }
        renderServerControls();
    };

    const handleToggleEmbeddedServer = async () => {
        if (!state.serverStatus || state.serverStatus.mode !== "embedded") {
            return;
        }
        try {
            const isRunning = state.serverStatus.state === "running";
            state.serverStatus = isRunning
                ? await state.transport.stopServer()
                : await state.transport.startServer();
            renderServerControls();
            onNotify(
                state.serverStatus.state === "running"
                    ? `Local API and MCP server started on ${state.serverStatus.listenAddress}.`
                    : "Local API and MCP server stopped.",
                "success"
            );
        } catch (error) {
            onNotify(formatSettingsError(error), "error");
        }
    };

    const handleToggleServerAutoStart = async (enabled) => {
        if (typeof state.transport?.setConfigOption !== "function") {
            return;
        }
        try {
            await state.transport.setConfigOption(
                { kind: "module", name: "server" },
                "auto_start",
                Boolean(enabled)
            );
            await refreshServerStatus();
            onNotify(
                enabled
                    ? "Enabled automatic server startup in config.nom."
                    : "Disabled automatic server startup in config.nom.",
                "success"
            );
        } catch (error) {
            onNotify(formatSettingsError(error), "error");
            await refreshServerStatus();
        }
    };

    const handleToggleRemoteVaultSwitch = async (enabled) => {
        if (typeof state.transport?.setConfigOption !== "function") {
            return;
        }
        try {
            await state.transport.setConfigOption(
                { kind: "module", name: "server" },
                "allow_remote_vault_switch",
                Boolean(enabled)
            );
            await refreshServerStatus();
            onNotify(
                enabled
                    ? "Enabled remote vault switching via HTTP and MCP in config.nom."
                    : "Disabled remote vault switching via HTTP and MCP in config.nom.",
                "success"
            );
        } catch (error) {
            onNotify(formatSettingsError(error), "error");
            await refreshServerStatus();
        }
    };

    const handleSaveServerBindAddress = async () => {
        if (!elements.serverBindInput || typeof state.transport?.setConfigOption !== "function") {
            return;
        }
        const candidate = elements.serverBindInput.value.trim();
        if (candidate.length === 0) {
            onNotify("Server bind address must not be empty.", "error");
            return;
        }
        try {
            await state.transport.setConfigOption(
                { kind: "module", name: "server" },
                "bind_address",
                candidate
            );
            await refreshServerStatus();
            onNotify("Saved server bind address to config.nom.", "success");
        } catch (error) {
            onNotify(formatSettingsError(error), "error");
        }
    };

    const registerPluginSection = (pluginId, spec, sectionOptions = {}) => {
        const isCore = Boolean(sectionOptions?.isCore);
        const rawId = typeof spec?.id === "string" ? spec.id.trim() : "";
        const sectionId = rawId.length > 0 ? rawId : String(pluginId ?? "");
        if (sectionId.length === 0 || SETTINGS_TAB_TITLES.has(sectionId)) {
            throw new Error("Plugin settings section ID must be non-empty and not reserve a shell tab ID.");
        }
        if (state.pluginSections.some((existing) => existing.id === sectionId)) {
            throw new Error(`Plugin settings section ID ${sectionId} is already registered.`);
        }
        const container = documentObject.createElement("div");
        container.className = "settings-pane";
        container.hidden = true;
        container.setAttribute("data-plugin-id", pluginId);
        container.setAttribute("data-settings-tab", sectionId);
        if (isCore && typeof spec?.paneElementId === "string" && spec.paneElementId.length > 0) {
            container.id = spec.paneElementId;
        }

        const cleanup = typeof spec?.mount === "function" ? spec.mount(container) : null;
        const entry = {
            container,
            id: sectionId,
            isCore,
            onActivate: typeof spec?.onActivate === "function" ? spec.onActivate : null,
            pluginId,
            tabElementId:
                isCore && typeof spec?.tabElementId === "string" && spec.tabElementId.length > 0
                    ? spec.tabElementId
                    : null,
            title:
                typeof spec?.title === "string" && spec.title.trim().length > 0
                    ? spec.title.trim()
                    : sectionId,
        };
        state.pluginSections.push(entry);
        renderPluginSettingsSections();
    syncRestoreWorkspaceStateControls();
        renderPlugins();

        let disposed = false;
        return () => {
            if (disposed) {
                return;
            }
            disposed = true;
            runSectionCleanup(cleanup);
            const index = state.pluginSections.indexOf(entry);
            if (index !== -1) {
                state.pluginSections.splice(index, 1);
            }
            const wasActive = state.activeTab === entry.id;
            renderPluginSettingsSections();
    syncRestoreWorkspaceStateControls();
            renderPlugins();
            if (wasActive) {
                setActiveSettingsTab("appearance");
            }
        };
    };

    addListener(elements.ribbonSettingsButton, "click", () => {
        openSettings(state.activeTab);
    });

    addListener(elements.settingsCloseButton, "click", () => {
        closeSettings();
    });

    addListener(elements.settingsModal, "click", (event) => {
        if (event.target === elements.settingsModal) {
            closeSettings();
        }
    });

    addListener(elements.settingsTabAppearance, "click", () => setActiveSettingsTab("appearance"));
    addListener(elements.settingsTabFileHandling, "click", () =>
        setActiveSettingsTab("file_handling")
    );
    addListener(elements.settingsTabServer, "click", () => setActiveSettingsTab("server"));
    addListener(elements.settingsTabPlugins, "click", () => setActiveSettingsTab("plugins"));

    addListener(elements.settingsThemeSelect, "change", () => {
        const nextTheme = elements.settingsThemeSelect.value === "light" ? "light" : "dark";
        onThemeChange(nextTheme);
    });

    const syncRestoreWorkspaceStateControls = () => {
        if (elements.settingsRestoreWorkspaceStateCheckbox) {
            elements.settingsRestoreWorkspaceStateCheckbox.checked = Boolean(
                state.restoreWorkspaceState
            );
            elements.settingsRestoreWorkspaceStateCheckbox.disabled = !state.hasActiveVault;
        }
        if (elements.settingsResetWorkspaceStateButton) {
            elements.settingsResetWorkspaceStateButton.disabled = !state.hasActiveVault;
        }
    };

    addListener(elements.settingsWindowFrameSelect, "change", () => {
        const nextFrame =
            elements.settingsWindowFrameSelect.value === "native" ? "native" : "custom";
        void onWindowFrameChange(nextFrame);
    });

    addListener(elements.settingsRestoreWorkspaceStateCheckbox, "change", () => {
        const nextEnabled = Boolean(elements.settingsRestoreWorkspaceStateCheckbox?.checked);
        if (typeof onRestoreWorkspaceStateChange === "function") {
            void onRestoreWorkspaceStateChange(nextEnabled);
        }
    });

    addListener(elements.settingsResetWorkspaceStateButton, "click", () => {
        if (typeof onResetWorkspaceState === "function") {
            void onResetWorkspaceState();
        }
    });

    addListener(elements.serverToggleButton, "click", () => {
        void handleToggleEmbeddedServer();
    });

    addListener(elements.serverAutoStartCheckbox, "change", () => {
        void handleToggleServerAutoStart(Boolean(elements.serverAutoStartCheckbox.checked));
    });

    addListener(elements.serverRemoteVaultSwitchCheckbox, "change", () => {
        void handleToggleRemoteVaultSwitch(
            Boolean(elements.serverRemoteVaultSwitchCheckbox.checked)
        );
    });

    addListener(elements.serverBindForm, "submit", (event) => {
        event.preventDefault();
        void handleSaveServerBindAddress();
    });

    addListener(elements.externalPluginsWarningCancel, "click", () => {
        closeExternalPluginsWarning();
    });

    addListener(elements.externalPluginsWarningConfirm, "click", () => {
        closeExternalPluginsWarning();
        void handleToggleAllowExternalPlugins(true);
    });

    addListener(elements.externalPluginsWarningModal, "click", (event) => {
        if (event.target === elements.externalPluginsWarningModal) {
            closeExternalPluginsWarning();
        }
    });

    addListener(documentObject, "keydown", (event) => {
        if (event.key !== "Escape") {
            return;
        }
        if (elements.externalPluginsWarningModal && !elements.externalPluginsWarningModal.hidden) {
            event.preventDefault();
            closeExternalPluginsWarning();
            return;
        }
        if (elements.settingsModal && !elements.settingsModal.hidden) {
            event.preventDefault();
            closeSettings();
        }
    });

    renderPluginSettingsSections();
    syncRestoreWorkspaceStateControls();

    return {
        closeSettings,
        openSettings,
        refreshFileHandlers,
        refreshPluginsList,
        refreshServerStatus,
        registerPluginSection,
        setExternalPluginsPath(nextPath) {
            const normalized =
                typeof nextPath === "string" && nextPath.trim().length > 0
                    ? nextPath.trim()
                    : null;
            if (normalized === state.externalPluginsPath) {
                return;
            }
            state.externalPluginsPath = normalized;
            syncExternalPluginsWarningPath();
            renderPlugins();
        },
        setFileHandlers(entries) {
            state.fileHandlers = Array.isArray(entries) ? entries : [];
            renderFileHandlers();
        },
        setPluginPolicy(policy) {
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
            if (changed) {
                renderPlugins();
            }
        },
        setPlugins(plugins) {
            state.plugins = Array.isArray(plugins) ? plugins : [];
            renderPlugins();
        },
        setRestoreWorkspaceState(enabled, hasActiveVault) {
            state.restoreWorkspaceState = Boolean(enabled);
            if (typeof hasActiveVault === "boolean") {
                state.hasActiveVault = hasActiveVault;
            }
            syncRestoreWorkspaceStateControls();
        },
        setTheme(theme) {
            if (elements.settingsThemeSelect) {
                elements.settingsThemeSelect.value = theme === "light" ? "light" : "dark";
            }
        },
        setTransport(transport) {
            state.transport = transport;
        },
        setWindowState(windowState) {
            state.windowAvailable = Boolean(windowState?.available);
            if (elements.settingsWindowFrameRow) {
                elements.settingsWindowFrameRow.hidden = !state.windowAvailable;
            }
            if (elements.settingsWindowFrameSelect && windowState?.frameMode) {
                elements.settingsWindowFrameSelect.value =
                    windowState.frameMode === "native" ? "native" : "custom";
            }
        },
    };
}

/**
 * Formats a concise Sentence-case notice after updating a file extension handler.
 * @param {string} extension Normalized lowercase extension.
 * @param {string} nextHandler Selected handler value.
 * @param {Array<FileHandlerPreference>} entries Refreshed preference entries.
 * @returns {string}
 */
function formatFileHandlerSelectionNotice(extension, nextHandler, entries) {
    if (nextHandler === "external") {
        return `Set ${extension} files to open externally.`;
    }
    if (nextHandler === "none") {
        return `Set ${extension} files to use built-in fallback.`;
    }
    const matchingEntry = entries.find((entry) => entry.extension === extension) ?? null;
    const pluginOption =
        matchingEntry?.availablePlugins?.find((option) => option.handlerId === nextHandler) ?? null;
    if (pluginOption) {
        return `Set ${extension} files to open with ${pluginOption.pluginName || pluginOption.pluginId}.`;
    }
    return `Updated file handler for ${extension}.`;
}

/**
 * Formats an unknown error into a concise Sentence-case message.
 * @param {unknown} error Caught error object.
 * @returns {string}
 */
function formatSettingsError(error) {
    if (error instanceof Error && error.message.length > 0) {
        return error.message;
    }
    return "Operation failed.";
}

/**
 * Invokes a plugin settings section teardown callback or disposable handle cleanly.
 * @param {unknown} handle Cleanup callback or `{ dispose }` object.
 */
function runSectionCleanup(handle) {
    if (typeof handle === "function") {
        handle();
    } else if (
        typeof handle === "object" &&
        handle !== null &&
        typeof (/** @type {{ dispose?: unknown }} */ (handle).dispose) === "function"
    ) {
        /** @type {{ dispose: () => void }} */ (handle).dispose();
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
        if (titleOrder !== 0) {
            return titleOrder;
        }
        return String(left.id).localeCompare(String(right.id));
    });
}
