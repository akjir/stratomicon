// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * UI plugin lifecycle manager and per-plugin App Shell capability surface builder.
 */

import {
    extractVaultFolderPath,
    formatVaultFileSize,
    mountPluginHostView,
    renderBinaryUnsupportedView,
    renderRawTextFileView,
} from "./file_views.js";
import {
    canUseCoreBottomRibbon,
    createPluginLogApi,
    formatShellError,
    isPluginActive,
    removeOrphanPluginStylesheets,
    runCleanup,
    runMount,
    shouldActivateUiPlugin,
    sortPluginsForLoad,
} from "./shell_dom.js";
import { createShellIcon } from "./shell_icons.js";

/**
 * Creates the UI plugin loader, reconciler, unloader, and per-plugin shell API factory.
 * @param {ShellPluginManagerContext} context Shell host state, controllers, and surface callbacks.
 * @returns {ShellPluginManager}
 */
export function createShellPluginManager(context) {
    const {
        contextMenu,
        documentObject,
        elements,
        emit,
        ensureActiveViewport,
        getActivePluginId,
        isPanelAvailable,
        on,
        openVaultPath,
        renderRibbonActions,
        renderStatusItems,
        renderTabsBar,
        setPanelOpen,
        setStatus,
        setTheme,
        settingsController,
        state,
        syncActivePluginSurfaces,
        toggleTheme,
        triggerRebuildIndex,
        vaultController,
    } = context;

    const createShellApiForPlugin = (plugin) => {
        const pluginId = plugin.id;
        return {
            activateDefaultViewport: context.activateDefaultViewport,
            activatePanelView: context.activatePanelView,
            activateViewport: context.activateViewport,
            closeSettings: () => settingsController.closeSettings(),
            createIcon: (iconName, extraClass = "") =>
                createShellIcon(documentObject, iconName, extraClass),
            emit,
            fileViews: buildFileViewsApi(plugin, state, settingsController, emit),
            getActivePanelViewId(side) {
                const activePluginId = getActivePluginId();
                if (activePluginId === null) {
                    return null;
                }
                const activeMap =
                    side === "left" ? state.activeLeftViewsByPlugin : state.activeRightViewsByPlugin;
                return activeMap.get(activePluginId) ?? null;
            },
            getActiveViewportId: () => state.activeViewportId,
            getPlatformCapabilities: () =>
                state.platformCapabilities ? { ...state.platformCapabilities } : null,
            getTheme: () => state.theme,
            getVaultSnapshot: () => state.vaultSnapshot,
            isContextMenuOpen: () => contextMenu.isOpen(),
            isNodeInContextMenu: (node) => contextMenu.containsNode(node),
            isPanelAvailable: (side) => isPanelAvailable(side),
            isPanelOpen: (side) => (side === "left" ? state.leftPanelOpen : state.rightPanelOpen),
            on,
            openSettings: (tabId) => settingsController.openSettings(tabId),
            openVault: openVaultPath,
            openVaultSwitcher: () => vaultController.openQuickSwitcher(),
            rebuildIndex: triggerRebuildIndex,
            registerPanelFooter: createPanelFooterRegistrar(context, pluginId),
            registerPanelView: createPanelViewRegistrar(context, pluginId),
            registerRibbonAction: createRibbonActionRegistrar(context, plugin),
            registerSettingsSection: (spec) =>
                settingsController.registerPluginSection(pluginId, spec, {
                    isCore: plugin.origin === "core",
                }),
            registerStatusItem: createStatusItemRegistrar(context, pluginId),
            registerTitlebarItem: createTitlebarItemRegistrar(context, pluginId),
            registerViewport: createViewportRegistrar(context, pluginId),
            setPanelOpen: (side, isOpen) => setPanelOpen(side, isOpen),
            setStatus,
            setTabsState(nextTabsState) {
                if (getActivePluginId() !== pluginId) {
                    return;
                }
                state.tabsState = nextTabsState;
                renderTabsBar();
            },
            setTheme,
            setTitlebarTitle(title) {
                if (getActivePluginId() !== pluginId) {
                    return;
                }
                if (elements.titlebarSurfaceTitle) {
                    elements.titlebarSurfaceTitle.textContent = String(title ?? "Stratomicon");
                }
            },
            showContextMenu(clientX, clientY, items) {
                contextMenu.open(clientX, clientY, items);
            },
            toggleTheme,
        };
    };

    const refreshSurfacesAfterUnload = () => {
        ensureActiveViewport();
        syncActivePluginSurfaces();
        renderRibbonActions();
        renderStatusItems();
    };

    const unloadPluginById = (pluginId) => {
        const handle = state.loadedPlugins.get(pluginId);
        if (!handle) {
            return false;
        }
        state.loadedPlugins.delete(pluginId);
        state.activeLeftViewsByPlugin.delete(pluginId);
        state.activeRightViewsByPlugin.delete(pluginId);
        runCleanup(handle.dispose);
        removeStylesheetLink(handle.styleLink);
        return true;
    };

    const unloadExternalUiPlugins = () => {
        let removedAny = false;
        for (const [pluginId, handle] of [...state.loadedPlugins.entries()]) {
            if (handle.origin !== "core") {
                removedAny = unloadPluginById(pluginId) || removedAny;
            }
        }
        if (removedAny) {
            refreshSurfacesAfterUnload();
        }
    };

    const unloadAllPlugins = () => {
        for (const pluginId of [...state.loadedPlugins.keys()]) {
            unloadPluginById(pluginId);
        }
        state.loadedPlugins.clear();
        state.activeLeftViewsByPlugin.clear();
        state.activeRightViewsByPlugin.clear();
        refreshSurfacesAfterUnload();
    };

    const loadUiPlugins = async (plugins) => {
        const candidates = sortPluginsForLoad(plugins);
        for (const plugin of candidates) {
            await loadSingleUiPlugin(context, plugin, createShellApiForPlugin);
        }
        ensureActiveViewport();
    };

    const reconcileUiPlugins = async (plugins) => {
        const pluginList = Array.isArray(plugins) ? plugins : [];
        const activeUiIds = new Set();
        const activeAnyIds = new Set();
        for (const plugin of pluginList) {
            if (shouldActivateUiPlugin(plugin)) {
                activeUiIds.add(plugin.id);
            }
            if (isPluginActive(plugin)) {
                activeAnyIds.add(plugin.id);
            }
        }

        let removedAny = false;
        for (const pluginId of [...state.loadedPlugins.keys()]) {
            if (!activeUiIds.has(pluginId)) {
                removedAny = unloadPluginById(pluginId) || removedAny;
            }
        }
        removeOrphanPluginStylesheets(documentObject, activeAnyIds);
        await loadUiPlugins(pluginList);
        if (removedAny) {
            refreshSurfacesAfterUnload();
        }
    };

    return {
        createShellApiForPlugin,
        loadUiPlugins,
        reconcileUiPlugins,
        unloadAllPlugins,
        unloadExternalUiPlugins,
        unloadPluginById,
    };
}

/**
 * Appends a plugin stylesheet `<link>` to `document.head` when declared and resolvable.
 * @param {Document} documentObject DOM document root.
 * @param {StratomiconTransport | null} transport Active backend transport adapter.
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @returns {HTMLLinkElement | null}
 */
function attachPluginStylesheet(documentObject, transport, plugin) {
    if (typeof plugin.ui?.styles !== "string" || !documentObject.head) {
        return null;
    }
    const styleUrl = transport?.resolvePluginAssetUrl?.(plugin.id, plugin.ui.styles) ?? null;
    if (!styleUrl) {
        return null;
    }
    const link = documentObject.createElement("link");
    link.setAttribute("rel", "stylesheet");
    link.setAttribute("href", styleUrl);
    link.setAttribute("data-plugin-style", plugin.id);
    documentObject.head.appendChild(link);
    return link;
}

/**
 * Builds the frozen `shell.fileViews` helper object, granting external-handler mutation only to Core plugins.
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @param {ShellHostState} state Shared shell host state.
 * @param {ShellSettingsController} settingsController Shell settings controller.
 * @param {(eventName: string, payload?: unknown) => void} emit Shell event emitter.
 * @returns {Readonly<ShellFileViewsApi>}
 */
function buildFileViewsApi(plugin, state, settingsController, emit) {
    /** @type {ShellFileViewsApi} */
    const fileViewsApi = {
        extractVaultFolderPath,
        formatVaultFileSize,
        mountPluginHostView,
        renderBinaryUnsupportedView,
        renderRawTextFileView,
    };
    if (plugin.origin === "core") {
        fileViewsApi.setAlwaysOpenExternally = async (extension, enabled) => {
            if (!state.transport || typeof state.transport.setFileHandler !== "function") {
                throw new Error("File handling preferences are unavailable.");
            }
            const nextHandler = enabled ? "external" : "auto";
            const updatedHandlers = await state.transport.setFileHandler(extension, nextHandler);
            settingsController.setFileHandlers(updatedHandlers);
            emit("file-handlers:changed", { handlers: updatedHandlers });
            return updatedHandlers;
        };
    }
    return Object.freeze(fileViewsApi);
}

/**
 * Builds the frozen plugin-scoped configuration helper attached to `pluginContext.config`.
 * @param {ShellHostState} state Shared shell host state.
 * @param {string} pluginId Verified plugin identifier.
 * @returns {Readonly<PluginConfigApi>}
 */
function buildPluginConfigApi(state, pluginId) {
    return Object.freeze({
        get: (scope, key = null) => state.transport.pluginGetConfig(pluginId, scope, key),
        removeOption: (key) => state.transport.pluginRemoveConfigOption(pluginId, key),
        setOption: (key, value) => state.transport.pluginSetConfigOption(pluginId, key, value),
    });
}

/**
 * Builds the frozen plugin-scoped file mutation helper attached to `pluginContext.files`.
 * @param {ShellHostState} state Shared shell host state.
 * @param {string} pluginId Verified plugin identifier.
 * @returns {Readonly<PluginFilesApi>}
 */
function buildPluginFilesApi(state, pluginId) {
    return Object.freeze({
        moveVaultFile: (oldRelativePath, newRelativePath) =>
            state.transport.pluginMoveVaultFile(pluginId, oldRelativePath, newRelativePath),
        renameFolder: (oldRelativePath, newName) =>
            state.transport.pluginRenameFolder(pluginId, oldRelativePath, newName),
    });
}

/**
 * Creates the `registerPanelFooter` handler bound to a single plugin ID.
 * @param {ShellPluginManagerContext} context Shell plugin manager context.
 * @param {string} pluginId Verified plugin identifier.
 * @returns {ShellPluginApi["registerPanelFooter"]}
 */
function createPanelFooterRegistrar(context, pluginId) {
    const { documentObject, renderSidePanelFooter, state, syncPanelLayout } = context;
    return (side, spec) => {
        const targetList = side === "left" ? state.leftFooterItems : state.rightFooterItems;
        const container = documentObject.createElement("div");
        container.className = "side-panel-footer-item";
        container.setAttribute("data-plugin-id", pluginId);
        container.setAttribute("data-footer-item-id", spec.id);
        const cleanup = runMount(spec.mount, container);
        const entry = {
            container,
            id: spec.id,
            order: Number.isFinite(spec.order) ? spec.order : 100,
            pluginId,
        };
        targetList.push(entry);
        renderSidePanelFooter(side);
        syncPanelLayout();
        return () => {
            runCleanup(cleanup);
            removeArrayEntry(targetList, entry);
            renderSidePanelFooter(side);
            syncPanelLayout();
        };
    };
}

/**
 * Creates the `registerPanelView` handler bound to a single plugin ID.
 * @param {ShellPluginManagerContext} context Shell plugin manager context.
 * @param {string} pluginId Verified plugin identifier.
 * @returns {ShellPluginApi["registerPanelView"]}
 */
function createPanelViewRegistrar(context, pluginId) {
    const { documentObject, renderSidePanel, state, syncPanelLayout } = context;
    return (side, spec) => {
        const targetList = side === "left" ? state.leftViews : state.rightViews;
        const container = documentObject.createElement("div");
        container.className = spec.paneClassName
            ? `side-panel-pane ${spec.paneClassName}`
            : "side-panel-pane";
        container.setAttribute("data-plugin-id", pluginId);
        container.setAttribute("data-panel-view-id", spec.id);
        if (spec.paneElementId) {
            container.id = spec.paneElementId;
        }
        const cleanup = runMount(spec.mount, container);
        const entry = {
            container,
            default: Boolean(spec.default),
            icon: spec.icon ?? "plug",
            id: spec.id,
            onActivate: spec.onActivate ?? null,
            order: Number.isFinite(spec.order) ? spec.order : 100,
            pluginId,
            tabElementId: spec.tabElementId ?? null,
            title: spec.title || spec.id,
        };
        targetList.push(entry);
        renderSidePanel(side);
        syncPanelLayout();
        return () => {
            runCleanup(cleanup);
            removeArrayEntry(targetList, entry);
            renderSidePanel(side);
            syncPanelLayout();
        };
    };
}

/**
 * Creates the `registerRibbonAction` handler enforcing Core-only `ribbon_bottom` slot access.
 * @param {ShellPluginManagerContext} context Shell plugin manager context.
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @returns {ShellPluginApi["registerRibbonAction"]}
 */
function createRibbonActionRegistrar(context, plugin) {
    const { renderRibbonActions, state } = context;
    return (spec) => {
        /** @type {"top" | "bottom"} */
        const placement = spec?.placement === "bottom" ? "bottom" : "top";
        if (placement === "bottom" && !canUseCoreBottomRibbon(plugin)) {
            throw new Error(
                "Only verified Core plugins declaring a ribbon_bottom slot may register bottom ribbon actions."
            );
        }
        const targetList = placement === "bottom" ? state.ribbonBottomActions : state.ribbonActions;
        const entry = {
            elementId: spec.elementId ?? null,
            icon: spec.icon ?? "plug",
            id: spec.id,
            isActive: spec.isActive ?? null,
            onClick: spec.onClick,
            order: Number.isFinite(spec.order) ? spec.order : 100,
            placement,
            pluginId: plugin.id,
            title: spec.title || spec.id,
            tooltip: spec.tooltip ?? spec.title ?? spec.id,
        };
        targetList.push(entry);
        renderRibbonActions();
        return () => {
            removeArrayEntry(targetList, entry);
            renderRibbonActions();
        };
    };
}

/**
 * Creates the `registerStatusItem` handler bound to a single plugin ID.
 * @param {ShellPluginManagerContext} context Shell plugin manager context.
 * @param {string} pluginId Verified plugin identifier.
 * @returns {ShellPluginApi["registerStatusItem"]}
 */
function createStatusItemRegistrar(context, pluginId) {
    const { documentObject, renderStatusItems, state } = context;
    return (spec) => {
        const container = documentObject.createElement("div");
        container.className = "status-bar-plugin-item";
        container.setAttribute("data-plugin-id", pluginId);
        container.setAttribute("data-status-item-id", spec.id);
        const cleanup = runMount(spec.mount, container);
        /** @type {ShellStatusItemEntry} */
        const entry = {
            align: spec.align === "left" ? "left" : "right",
            container,
            id: spec.id,
            order: Number.isFinite(spec.order) ? spec.order : 100,
            pluginId,
        };
        state.statusItems.push(entry);
        renderStatusItems();
        return () => {
            runCleanup(cleanup);
            removeArrayEntry(state.statusItems, entry);
            renderStatusItems();
        };
    };
}

/**
 * Creates the `registerTitlebarItem` handler bound to a single plugin ID.
 * @param {ShellPluginManagerContext} context Shell plugin manager context.
 * @param {string} pluginId Verified plugin identifier.
 * @returns {ShellPluginApi["registerTitlebarItem"]}
 */
function createTitlebarItemRegistrar(context, pluginId) {
    const { documentObject, renderTitlebarSlot, state } = context;
    return (spec) => {
        const container = documentObject.createElement("div");
        container.className = "titlebar-plugin-item";
        container.setAttribute("data-plugin-id", pluginId);
        const cleanup = runMount(spec.mount, container);
        const entry = {
            container,
            id: spec.id,
            order: Number.isFinite(spec.order) ? spec.order : 100,
            pluginId,
        };
        state.titlebarItems.push(entry);
        renderTitlebarSlot();
        return () => {
            runCleanup(cleanup);
            removeArrayEntry(state.titlebarItems, entry);
            renderTitlebarSlot();
        };
    };
}

/**
 * Creates the `registerViewport` handler bound to a single plugin ID.
 * @param {ShellPluginManagerContext} context Shell plugin manager context.
 * @param {string} pluginId Verified plugin identifier.
 * @returns {ShellPluginApi["registerViewport"]}
 */
function createViewportRegistrar(context, pluginId) {
    const { activateViewport, ensureActiveViewport, state } = context;
    return (spec) => {
        const entry = {
            default: Boolean(spec.default),
            id: spec.id,
            mount: spec.mount,
            order: Number.isFinite(spec.order) ? spec.order : 100,
            pluginId,
            tabs: Boolean(spec.tabs),
            title: spec.title || spec.id,
        };
        state.viewports.push(entry);
        if (entry.default || state.activeViewportId === null) {
            activateViewport(entry.id);
        }
        return () => {
            removeArrayEntry(state.viewports, entry);
            if (state.activeViewportId === entry.id) {
                if (typeof state.activeViewportCleanup === "function") {
                    state.activeViewportCleanup();
                    state.activeViewportCleanup = null;
                }
                state.activeViewportId = null;
                ensureActiveViewport();
            }
        };
    };
}

/**
 * Dynamically imports and activates a single eligible UI plugin module.
 * @param {ShellPluginManagerContext} context Shell plugin manager context.
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @param {(pluginDescriptor: PluginDescriptor) => ShellPluginApi} createShellApiForPlugin Shell API factory.
 * @returns {Promise<void>}
 */
async function loadSingleUiPlugin(context, plugin, createShellApiForPlugin) {
    const {
        autoSaveDebounceMs,
        documentObject,
        globalObject,
        importPluginModule,
        setStatus,
        state,
    } = context;

    if (state.loadedPlugins.has(plugin.id) || !shouldActivateUiPlugin(plugin)) {
        return;
    }
    const entryUrl =
        typeof state.transport?.resolvePluginAssetUrl === "function"
            ? state.transport.resolvePluginAssetUrl(plugin.id, plugin.ui.entry)
            : null;
    if (!entryUrl) {
        return;
    }

    const styleLink = attachPluginStylesheet(documentObject, state.transport, plugin);
    try {
        const loadedModule = /** @type {{ activate?: (context: ShellPluginContext) => Promise<{ dispose?: (() => void) | { dispose: () => void } } | null | undefined> | { dispose?: (() => void) | { dispose: () => void } } | null | undefined } | null} */ (
            await importPluginModule(entryUrl)
        );
        if (!loadedModule || typeof loadedModule.activate !== "function") {
            return;
        }
        const pluginContext = Object.freeze({
            autoSaveDebounceMs,
            config: buildPluginConfigApi(state, plugin.id),
            documentObject,
            files: buildPluginFilesApi(state, plugin.id),
            globalObject,
            importPluginModule,
            log: createPluginLogApi(state.transport, plugin.id),
            plugin,
            shell: createShellApiForPlugin(plugin),
            transport: state.transport,
        });
        const activated = await loadedModule.activate(pluginContext);
        state.loadedPlugins.set(plugin.id, {
            dispose: activated?.dispose ?? null,
            origin: plugin.origin ?? "external",
            styleLink,
        });
    } catch (error) {
        removeStylesheetLink(styleLink);
        setStatus(`Failed to load UI plugin ${plugin.id}: ${formatShellError(error)}`, "error");
    }
}

/**
 * Removes an exact item reference from an array in place when present.
 * @param {Array<any>} targetList Mutable array of registered entries.
 * @param {any} entry Item reference to remove.
 */
function removeArrayEntry(targetList, entry) {
    const index = targetList.indexOf(entry);
    if (index !== -1) {
        targetList.splice(index, 1);
    }
}

/**
 * Detaches a plugin `<link>` element from its parent node when mounted.
 * @param {HTMLLinkElement | null | undefined} styleLink Plugin stylesheet link element.
 */
function removeStylesheetLink(styleLink) {
    if (styleLink && styleLink.parentNode) {
        styleLink.parentNode.removeChild(styleLink);
    }
}
