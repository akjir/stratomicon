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
    disposeAllLazyPluginRuntimes,
    disposeExternalLazyPluginRuntimes,
    disposeLazyPluginRuntime,
    disposeStaleLazyPluginRuntimes,
    trimLazyPluginRuntimes,
} from "./lazy_plugin_runtime.js";
import {
    mountNomPluginElement,
    purgePluginStylesheets,
    resolveBlockHandler,
    resolveEntityHandler,
    resolveInactiveBlockHandler,
    resolveInactiveEntityHandler,
} from "./nom_plugin_views.js";
import {
    createScopedPluginConfigApi,
    createScopedPluginFilesApi,
    createScopedPluginSystemFsApi,
    createScopedPluginTransport,
    isReservedShellEventTopic,
} from "./plugin_sandbox.js";
import {
    appendPackageVersionQuery,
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
import { assertValidShellTabsState } from "./shell_tabs.js";
import { STRATOMICON_UI } from "./stratomicon-ui/index.js";

/**
 * Creates the UI plugin loader, reconciler, unloader, and per-plugin shell API factory.
 * @param {ShellPluginManagerContext} context Shell host state, controllers, and surface callbacks.
 * @returns {ShellPluginManager}
 */
export function createShellPluginManager(context) {
    const {
        contextMenu,
        copyText,
        documentObject,
        elements,
        emit,
        ensureActiveViewport,
        getActivePluginId,
        getViewportSplitRatio,
        globalObject,
        isModalOpen,
        isPanelAvailable,
        on,
        openVaultPath,
        overlayController,
        renderRibbonActions,
        renderStatusItems,
        renderTabsBar,
        setFocusedViewportPane,
        setPanelOpen,
        setStatus,
        setTheme,
        setViewportSplit,
        settingsController,
        state,
        syncActivePluginSurfaces,
        toggleTheme,
        triggerRebuildIndex,
        vaultController,
    } = context;

    const createShellApiForPlugin = (plugin, registrationDisposers = new Set(), signal = null) => {
        const pluginId = plugin.id;
        const isCore = plugin.origin === "core";
        const ownedSettingsSectionIds = new Set();
        let revoked = false;
        const revokeCapability = () => {
            revoked = true;
        };
        /** @type {(() => void) & { isRevocation?: boolean }} */ (
            revokeCapability
        ).isRevocation = true;
        registrationDisposers.add(revokeCapability);
        const isAlive = () => !revoked && !signal?.aborted;
        const trackDisposer = (disposer) => {
            if (typeof disposer !== "function") {
                return () => {};
            }
            let disposed = false;
            const wrapped = () => {
                if (disposed) {
                    return;
                }
                disposed = true;
                registrationDisposers.delete(wrapped);
                disposer();
            };
            registrationDisposers.add(wrapped);
            return wrapped;
        };
        const isOwnerOrCore = () => isAlive() && (isCore || getActivePluginId() === pluginId);
        const requireCoreShellAction = (actionName) => {
            if (!isAlive() || !isCore) {
                throw new Error(
                    `Only verified Core plugins may invoke host shell action ${actionName}.`
                );
            }
        };

        const registerPanelFooter = createPanelFooterRegistrar(context, pluginId);
        const registerPanelView = createPanelViewRegistrar(context, plugin);
        const registerRibbonAction = createRibbonActionRegistrar(context, plugin);
        const registerStatusItem = createStatusItemRegistrar(context, pluginId);
        const registerTitlebarItem = createTitlebarItemRegistrar(context, pluginId);
        const registerViewport = createViewportRegistrar(context, plugin);

        return Object.freeze({
            activateDefaultViewport(excludedViewportId = null) {
                if (!isOwnerOrCore()) {
                    return false;
                }
                return context.activateDefaultViewport(excludedViewportId);
            },
            activatePanelView(side, viewId) {
                if (!isOwnerOrCore()) {
                    return false;
                }
                return context.activatePanelView(side, viewId);
            },
            activateViewport(viewportId) {
                if (!isAlive()) {
                    return false;
                }
                const target = state.viewports.find((entry) => entry.id === viewportId) ?? null;
                if (!target || (!isCore && target.pluginId !== pluginId)) {
                    return false;
                }
                return context.activateViewport(viewportId);
            },
            closeSettings() {
                if (!isOwnerOrCore()) {
                    return;
                }
                settingsController.closeSettings();
            },
            copyText(text) {
                if (!isOwnerOrCore() || typeof copyText !== "function") {
                    return Promise.resolve(false);
                }
                const userActivation = globalObject?.navigator?.userActivation;
                if (!isCore && userActivation && !userActivation.isActive) {
                    return Promise.resolve(false);
                }
                return copyText(text);
            },
            createIcon: (iconName, extraClass = "") =>
                createShellIcon(documentObject, iconName, extraClass),
            emit(eventName, payload) {
                if (!isAlive()) {
                    return;
                }
                if (isReservedShellEventTopic(eventName)) {
                    throw new Error(`Plugins may not emit reserved shell event topic ${String(eventName)}.`);
                }
                emit(eventName, payload);
            },
            fileViews: buildFileViewsApi(plugin, context, isOwnerOrCore),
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
            getFocusedViewportPane: () => state.focusedViewportPane,
            getPlatformCapabilities: () =>
                state.platformCapabilities ? { ...state.platformCapabilities } : null,
            getTheme: () => state.theme,
            getVaultEpoch: () => state.activeVaultEpoch,
            getVaultSnapshot: () => state.vaultSnapshot,
            getViewportLayout: () => ({
                focusedPaneId: state.focusedViewportPane,
                split: state.viewportSplit,
                splitRatio:
                    typeof getViewportSplitRatio === "function" ? getViewportSplitRatio() : 0.5,
                viewportId: state.activeViewportId,
            }),
            isContextMenuOpen: () => contextMenu.isOpen(),
            isModalOpen: () => (typeof isModalOpen === "function" ? Boolean(isModalOpen()) : false),
            isNodeInContextMenu: (node) => contextMenu.containsNode(node),
            isPanelAvailable: (side) => isPanelAvailable(side),
            isPanelOpen: (side) => (side === "left" ? state.leftPanelOpen : state.rightPanelOpen),
            isViewportSplit: () => state.viewportSplit,
            nomViews: buildNomViewsApi(context, plugin, isOwnerOrCore),
            on(eventName, handler) {
                if (!isAlive()) {
                    return () => {};
                }
                return trackDisposer(on(eventName, handler));
            },
            openSettings(tabId) {
                if (!isAlive()) {
                    return;
                }
                if (tabId === undefined) {
                    if (!isOwnerOrCore()) {
                        return;
                    }
                } else if (!isCore && !ownedSettingsSectionIds.has(tabId)) {
                    return;
                }
                settingsController.openSettings(tabId);
            },
            openVault(rawPath, openOptions) {
                requireCoreShellAction("openVault");
                return openVaultPath(rawPath, openOptions);
            },
            openVaultSwitcher() {
                requireCoreShellAction("openVaultSwitcher");
                vaultController.openQuickSwitcher();
            },
            rebuildIndex() {
                requireCoreShellAction("rebuildIndex");
                return triggerRebuildIndex();
            },
            registerPanelFooter(side, spec) {
                if (!isAlive()) {
                    return () => {};
                }
                return trackDisposer(registerPanelFooter(side, spec));
            },
            registerPanelView(side, spec) {
                if (!isAlive()) {
                    return () => {};
                }
                return trackDisposer(registerPanelView(side, spec));
            },
            registerRibbonAction(spec) {
                if (!isAlive()) {
                    return () => {};
                }
                return trackDisposer(registerRibbonAction(spec));
            },
            registerSettingsSection(spec) {
                if (!isAlive()) {
                    return () => {};
                }
                const rawId = typeof spec?.id === "string" ? spec.id.trim() : "";
                const resolvedId = rawId.length > 0 ? rawId : pluginId;
                const disposeSection = settingsController.registerPluginSection(pluginId, spec, {
                    isCore,
                });
                ownedSettingsSectionIds.add(resolvedId);
                return trackDisposer(() => {
                    ownedSettingsSectionIds.delete(resolvedId);
                    disposeSection();
                });
            },
            registerStatusItem(spec) {
                if (!isAlive()) {
                    return () => {};
                }
                return trackDisposer(registerStatusItem(spec));
            },
            registerTitlebarItem(spec) {
                if (!isAlive()) {
                    return () => {};
                }
                return trackDisposer(registerTitlebarItem(spec));
            },
            registerViewport(spec) {
                if (!isAlive()) {
                    return () => {};
                }
                return trackDisposer(registerViewport(spec));
            },
            setFocusedViewportPane(paneId) {
                if (!isOwnerOrCore()) {
                    return false;
                }
                return setFocusedViewportPane(paneId);
            },
            setPanelOpen(side, isOpen) {
                if (!isOwnerOrCore()) {
                    return;
                }
                setPanelOpen(side, isOpen);
            },
            setStatus(message, tone = "info", undoHandler = null) {
                if (!isOwnerOrCore()) {
                    return;
                }
                setStatus(message, tone, undoHandler);
            },
            setTabsState(nextTabsState) {
                if (!isAlive() || getActivePluginId() !== pluginId) {
                    return;
                }
                assertValidShellTabsState(nextTabsState);
                state.tabsState = nextTabsState;
                renderTabsBar();
            },
            setTheme(nextTheme) {
                requireCoreShellAction("setTheme");
                setTheme(nextTheme);
            },
            setTitlebarTitle(title, paneId = null) {
                if (!isAlive() || getActivePluginId() !== pluginId) {
                    return;
                }
                const useRightPane =
                    paneId === "right" ||
                    (paneId === null && state.viewportSplit && state.focusedViewportPane === "right");
                const targetNode = useRightPane
                    ? elements.titlebarSurfaceTitleRight
                    : elements.titlebarSurfaceTitle;
                if (targetNode) {
                    targetNode.textContent = String(title ?? "Stratomicon");
                }
            },
            setViewportSplit(split, splitOptions = {}) {
                if (!isOwnerOrCore()) {
                    return false;
                }
                return setViewportSplit(split, splitOptions);
            },
            showConfirm(spec) {
                if (!isOwnerOrCore() || !overlayController) {
                    return Promise.resolve(false);
                }
                return overlayController.showConfirm(spec, pluginId);
            },
            showContextMenu(clientX, clientY, items) {
                if (!isOwnerOrCore()) {
                    return;
                }
                contextMenu.open(clientX, clientY, items);
            },
            showDialog(spec) {
                if (!isOwnerOrCore() || !overlayController) {
                    return { close() {} };
                }
                return overlayController.showDialog(spec, pluginId);
            },
            showPopover(spec) {
                if (!isOwnerOrCore() || !overlayController) {
                    return { close() {} };
                }
                return overlayController.showPopover(spec, pluginId);
            },
            showPrompt(spec) {
                if (!isOwnerOrCore() || !overlayController) {
                    return Promise.resolve(null);
                }
                return overlayController.showPrompt(spec, pluginId);
            },
            toggleTheme() {
                requireCoreShellAction("toggleTheme");
                toggleTheme();
            },
        });
    };

    const refreshSurfacesAfterUnload = () => {
        ensureActiveViewport();
        syncActivePluginSurfaces();
        renderRibbonActions();
        renderStatusItems();
    };

    const unloadPluginById = (pluginId) => {
        const handle = state.loadedPlugins.get(pluginId);
        const disposedLazy = disposeLazyPluginRuntime(pluginId);
        purgePluginStylesheets(documentObject, pluginId);
        if (!handle) {
            return disposedLazy;
        }
        state.loadedPlugins.delete(pluginId);
        state.activeLeftViewsByPlugin.delete(pluginId);
        state.activeRightViewsByPlugin.delete(pluginId);
        overlayController?.closeForOwner(pluginId);
        try {
            handle.abortController?.abort();
        } catch {
            // Continue plugin disposal even if an abort listener throws.
        }
        try {
            runCleanup(handle.dispose);
        } catch {
            // Always run host-tracked teardown even when plugin dispose() throws.
        } finally {
            runAllTrackedDisposers(handle.registrationDisposers);
            removeStylesheetLink(handle.styleLink);
        }
        return true;
    };

    const unloadExternalUiPlugins = () => {
        let removedAny = false;
        for (const [pluginId, handle] of [...state.loadedPlugins.entries()]) {
            if (handle.origin !== "core") {
                removedAny = unloadPluginById(pluginId) || removedAny;
            }
        }
        const disposedLazyIds = disposeExternalLazyPluginRuntimes();
        for (const pluginId of disposedLazyIds) {
            purgePluginStylesheets(documentObject, pluginId);
        }
        if (removedAny) {
            refreshSurfacesAfterUnload();
        }
    };

    const unloadAllPlugins = () => {
        for (const pluginId of [...state.loadedPlugins.keys()]) {
            unloadPluginById(pluginId);
        }
        for (const pluginId of [...state.pluginDescriptors.keys()]) {
            purgePluginStylesheets(documentObject, pluginId);
        }
        disposeAllLazyPluginRuntimes();
        removeOrphanPluginStylesheets(documentObject, new Set());
        state.loadedPlugins.clear();
        state.loadingPlugins.clear();
        state.activeLeftViewsByPlugin.clear();
        state.activeRightViewsByPlugin.clear();
        refreshSurfacesAfterUnload();
    };

    const loadUiPlugins = async (plugins) => {
        syncPluginDescriptors(state, plugins);
        const candidates = sortPluginsForLoad(plugins);
        for (const plugin of candidates) {
            await loadSingleUiPlugin(context, plugin, createShellApiForPlugin);
        }
        ensureActiveViewport();
    };

    const reconcileUiPlugins = async (plugins) => {
        const pluginList = Array.isArray(plugins) ? plugins : [];
        syncPluginDescriptors(state, pluginList);
        const activeUiIds = new Set();
        const activeAnyIds = new Set();
        const activePackageShaById = new Map();
        const hostPermKeysById = new Map();
        const packageShaById = new Map();
        for (const plugin of pluginList) {
            if (shouldActivateUiPlugin(plugin)) {
                activeUiIds.add(plugin.id);
                hostPermKeysById.set(plugin.id, serializeHostPermissionsKey(plugin));
                packageShaById.set(plugin.id, plugin.packageSha256 ?? null);
            }
            if (isPluginActive(plugin)) {
                activeAnyIds.add(plugin.id);
                activePackageShaById.set(plugin.id, plugin.packageSha256 ?? null);
            } else if (typeof plugin?.id === "string" && plugin.id.length > 0) {
                purgePluginStylesheets(documentObject, plugin.id);
            }
        }

        let removedAny = false;
        for (const [pluginId, handle] of [...state.loadedPlugins.entries()]) {
            const nextPermKey = hostPermKeysById.get(pluginId) ?? null;
            const permissionsChanged =
                nextPermKey !== null &&
                typeof handle.hostPermissionsKey === "string" &&
                handle.hostPermissionsKey !== nextPermKey;
            const nextPackageSha = packageShaById.get(pluginId) ?? null;
            const packageChanged =
                activeUiIds.has(pluginId) && (handle.packageSha256 ?? null) !== nextPackageSha;
            if (!activeUiIds.has(pluginId) || permissionsChanged || packageChanged) {
                removedAny = unloadPluginById(pluginId) || removedAny;
            }
        }
        const disposedLazyIds = disposeStaleLazyPluginRuntimes(activePackageShaById);
        for (const pluginId of disposedLazyIds) {
            purgePluginStylesheets(documentObject, pluginId);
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
        trimLazyPluginRuntimes,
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
    const rawStyleUrl = transport?.resolvePluginAssetUrl?.(plugin.id, plugin.ui.styles) ?? null;
    const styleUrl = appendPackageVersionQuery(rawStyleUrl, plugin.packageSha256);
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
 * Builds the frozen `shell.fileViews` helper object, ensuring mounted file-handler Web Components
 * receive strictly their own verified plugin descriptor and scoped transport, while blocking forged
 * containers or Core handler hijacking by non-Core callers.
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @param {ShellPluginManagerContext} context Shell plugin manager context.
 * @param {() => boolean} isOwnerOrCore Active-owner or Core authorization predicate.
 * @returns {Readonly<ShellFileViewsApi>}
 */
function buildFileViewsApi(plugin, context, isOwnerOrCore) {
    const { documentObject, emit, importPluginModule, settingsController, state } = context;
    const isCore = plugin.origin === "core";
    /** @type {ShellFileViewsApi} */
    const fileViewsApi = {
        extractVaultFolderPath,
        formatVaultFileSize,
        mountPluginHostView(container, openedFile, mountOptions) {
            if (!isOwnerOrCore() || !isGenuineHostContainer(container, documentObject)) {
                return Promise.resolve({ dispose() {} });
            }
            const rawPluginId = openedFile?.pluginId;
            const targetPluginId = typeof rawPluginId === "string" ? rawPluginId : "";
            const targetDescriptor = state.pluginDescriptors.get(targetPluginId) ?? null;
            const hasDeclaredFileHandlers =
                Array.isArray(targetDescriptor?.fileHandlers) &&
                targetDescriptor.fileHandlers.length > 0;
            if (
                !isPluginActive(targetDescriptor) ||
                !hasDeclaredFileHandlers ||
                (!isCore && targetDescriptor.origin === "core")
            ) {
                return Promise.resolve({ dispose() {} });
            }
            const verifiedOpenedFile = buildVerifiedOpenedFileSnapshot(
                openedFile,
                targetDescriptor
            );
            const capturedEpoch = state.activeVaultEpoch;
            return mountPluginHostView(container, verifiedOpenedFile, {
                importModule: isCore
                    ? (mountOptions?.importModule ?? importPluginModule)
                    : importPluginModule,
                isCurrentEpoch: () => isOwnerOrCore() && state.activeVaultEpoch === capturedEpoch,
                isPluginActive: (id) => isPluginActive(state.pluginDescriptors.get(id)),
                onOpenExternally: mountOptions?.onOpenExternally,
                plugin: targetDescriptor,
                transport: state.transport ?? (isCore ? mountOptions?.transport : null),
            });
        },
        renderBinaryUnsupportedView,
        renderRawTextFileView,
    };
    if (isCore) {
        fileViewsApi.setAlwaysOpenExternally = async (extension, enabled) => {
            if (!isOwnerOrCore()) {
                return [];
            }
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
 * Builds the frozen `shell.nomViews` capability helper resolving and mounting `STRAT-PLUGIN 0.3.0`
 * `entity_handler` and `block_handler` Web Components with strict per-plugin scoping, container
 * document verification, and Core privilege isolation.
 * @param {ShellPluginManagerContext} context Shell plugin manager context.
 * @param {PluginDescriptor} callerPlugin Calling plugin descriptor.
 * @param {() => boolean} isOwnerOrCore Active-owner or Core authorization predicate.
 * @returns {Readonly<ShellNomViewsApi>}
 */
function buildNomViewsApi(context, callerPlugin, isOwnerOrCore) {
    const { documentObject, globalObject, importPluginModule, state } = context;
    const callerIsCore = callerPlugin.origin === "core";

    const getActivePlugins = () => state.pluginDescriptors.values();
    const isPluginActiveNow = (targetPluginId) =>
        isPluginActive(state.pluginDescriptors.get(targetPluginId));

    const mountResolvedMatch = (container, match, nomContext, mountOptions) => {
        if (
            match === null ||
            !isOwnerOrCore() ||
            !isGenuineHostContainer(container, documentObject)
        ) {
            return Promise.resolve(null);
        }
        if (!callerIsCore && match.plugin.origin === "core") {
            return Promise.resolve(null);
        }
        const sanitizeNomContext =
            match.plugin.origin === "core" ? null : stripCorePrivilegedNomCallbacks;
        const sanitizedNomContext = sanitizeNomContext
            ? sanitizeNomContext(nomContext)
            : nomContext;
        const capturedEpoch = Number.isFinite(sanitizedNomContext?.vaultEpoch)
            ? sanitizedNomContext.vaultEpoch
            : state.activeVaultEpoch;
        const callerIsCurrent =
            typeof mountOptions?.isCurrentEpoch === "function"
                ? mountOptions.isCurrentEpoch
                : null;
        return mountNomPluginElement(container, match, sanitizedNomContext, {
            globalObject: callerIsCore ? (mountOptions?.globalObject ?? globalObject) : globalObject,
            importModule: callerIsCore
                ? (mountOptions?.importModule ?? importPluginModule)
                : importPluginModule,
            isCurrentEpoch: () =>
                isOwnerOrCore() &&
                state.activeVaultEpoch === capturedEpoch &&
                (callerIsCurrent === null || Boolean(callerIsCurrent())),
            isPluginActive: isPluginActiveNow,
            sanitizeNomContext,
            transport: state.transport ?? (callerIsCore ? mountOptions?.transport : null),
        });
    };

    return Object.freeze({
        mountBlockView(container, entityDirective, blockDirective, nomContext, mountOptions = {}) {
            const match = resolveBlockHandler(getActivePlugins(), entityDirective, blockDirective);
            return mountResolvedMatch(container, match, nomContext, mountOptions);
        },
        mountEntityView(container, entityDirective, nomContext, mountOptions = {}) {
            const match = resolveEntityHandler(getActivePlugins(), entityDirective);
            return mountResolvedMatch(container, match, nomContext, mountOptions);
        },
        resolveBlockHandler(entityDirective, blockDirective) {
            const match = resolveBlockHandler(getActivePlugins(), entityDirective, blockDirective);
            if (match === null) {
                return null;
            }
            return Object.freeze({
                handler: Object.freeze({ ...match.handler }),
                matchedWildcard: match.matchedWildcard,
                origin: match.plugin.origin,
                pluginId: match.plugin.id,
            });
        },
        resolveEntityHandler(entityDirective) {
            const match = resolveEntityHandler(getActivePlugins(), entityDirective);
            if (match === null) {
                return null;
            }
            return Object.freeze({
                handler: Object.freeze({ ...match.handler }),
                origin: match.plugin.origin,
                pluginId: match.plugin.id,
            });
        },
        resolveInactiveBlockHandler(entityDirective, blockDirective) {
            const match = resolveInactiveBlockHandler(
                getActivePlugins(),
                entityDirective,
                blockDirective
            );
            if (match === null) {
                return null;
            }
            return Object.freeze({
                handler: Object.freeze({ ...match.handler }),
                matchedWildcard: match.matchedWildcard,
                origin: match.plugin.origin,
                pluginId: match.plugin.id,
                pluginName: match.plugin.name || match.plugin.id,
                status: match.plugin.status ?? "disabled",
            });
        },
        resolveInactiveEntityHandler(entityDirective) {
            const match = resolveInactiveEntityHandler(getActivePlugins(), entityDirective);
            if (match === null) {
                return null;
            }
            return Object.freeze({
                handler: Object.freeze({ ...match.handler }),
                origin: match.plugin.origin,
                pluginId: match.plugin.id,
                pluginName: match.plugin.name || match.plugin.id,
                status: match.plugin.status ?? "disabled",
            });
        },
    });
}

/**
 * Builds an immutable `OpenedPluginHandledFile` snapshot with identity, UI asset paths, and WASM
 * capability flags pinned strictly from the Shell's verified `targetDescriptor` to prevent TOCTOU
 * getters or cross-plugin descriptor spoofing.
 * @param {OpenedPluginHandledFile} openedFile Caller-supplied file payload.
 * @param {PluginDescriptor} targetDescriptor Verified active plugin descriptor.
 * @returns {Readonly<OpenedPluginHandledFile>}
 */
function buildVerifiedOpenedFileSnapshot(openedFile, targetDescriptor) {
    const rawHandler = openedFile?.handler;
    const isHandlerObject = Boolean(rawHandler && typeof rawHandler === "object");
    const rawExtensions = isHandlerObject ? rawHandler.extensions : null;
    const rawMimeTypes = isHandlerObject ? rawHandler.mimeTypes : null;
    const rawMode = isHandlerObject ? rawHandler.mode : null;
    const rawPriority = isHandlerObject ? rawHandler.priority : null;
    const handler = isHandlerObject
        ? Object.freeze({
              extensions: Array.isArray(rawExtensions) ? [...rawExtensions] : [],
              mimeTypes: Array.isArray(rawMimeTypes) ? [...rawMimeTypes] : [],
              mode: String(rawMode ?? "view"),
              priority: Number.isFinite(rawPriority) ? rawPriority : 100,
          })
        : targetDescriptor.fileHandlers[0];
    const rawFileName = openedFile?.fileName;
    const rawRelativePath = openedFile?.relativePath;
    const rawSizeBytes = openedFile?.sizeBytes;
    const rawSyncRules = openedFile?.syncRules ?? null;
    const hasWasm = Boolean(
        targetDescriptor.wasmDeclared ||
            (typeof targetDescriptor.wasmMode === "string" && targetDescriptor.wasmMode !== "none")
    );
    const wasmEnabled = Boolean(targetDescriptor.wasmEnabled);
    return Object.freeze({
        fileName: typeof rawFileName === "string" ? rawFileName : "",
        handler,
        hasWasm,
        kind: "plugin_handled",
        pluginId: targetDescriptor.id,
        relativePath: typeof rawRelativePath === "string" ? rawRelativePath : "",
        sizeBytes: Number.isFinite(rawSizeBytes) ? rawSizeBytes : 0,
        syncRules: rawSyncRules,
        uiEntry: typeof targetDescriptor.ui?.entry === "string" ? targetDescriptor.ui.entry : null,
        uiStyles:
            typeof targetDescriptor.ui?.styles === "string" ? targetDescriptor.ui.styles : null,
        uiTagName:
            typeof targetDescriptor.ui?.tagName === "string" ? targetDescriptor.ui.tagName : null,
        wasmEnabled,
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
        /** @type {ShellSlotItemEntry} */
        const entry = {
            container,
            id: spec.id,
            order: Number.isFinite(spec.order) ? spec.order : 100,
            pane: spec?.pane === "right" ? "right" : "left",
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
 * Creates the `registerPanelView` handler bound to a single verified plugin descriptor.
 * @param {ShellPluginManagerContext} context Shell plugin manager context.
 * @param {PluginDescriptor} plugin Verified plugin descriptor.
 * @returns {ShellPluginApi["registerPanelView"]}
 */
function createPanelViewRegistrar(context, plugin) {
    const { documentObject, renderSidePanel, state, syncPanelLayout } = context;
    const isCore = plugin.origin === "core";
    const pluginId = plugin.id;
    return (side, spec) => {
        const targetList = side === "left" ? state.leftViews : state.rightViews;
        const container = documentObject.createElement("div");
        container.className = spec.paneClassName
            ? `side-panel-pane ${spec.paneClassName}`
            : "side-panel-pane";
        container.setAttribute("data-plugin-id", pluginId);
        container.setAttribute("data-panel-view-id", spec.id);
        if (isCore && spec.paneElementId) {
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
            tabElementId: isCore ? (spec.tabElementId ?? null) : null,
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
    const isCore = plugin.origin === "core";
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
            elementId: isCore ? (spec.elementId ?? null) : null,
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
        /** @type {ShellSlotItemEntry} */
        const entry = {
            container,
            id: spec.id,
            order: Number.isFinite(spec.order) ? spec.order : 100,
            pane: spec?.pane === "right" ? "right" : "left",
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
 * Creates the `registerViewport` handler enforcing unique viewport IDs and Core default precedence.
 * @param {ShellPluginManagerContext} context Shell plugin manager context.
 * @param {PluginDescriptor} plugin Verified plugin descriptor.
 * @returns {ShellPluginApi["registerViewport"]}
 */
function createViewportRegistrar(context, plugin) {
    const { activateViewport, disposeViewportPanes, ensureActiveViewport, state } = context;
    const isCore = plugin.origin === "core";
    const pluginId = plugin.id;
    return (spec) => {
        const viewportId = typeof spec?.id === "string" ? spec.id.trim() : "";
        if (viewportId.length === 0) {
            throw new Error("Viewport ID must be a non-empty string.");
        }
        if (state.viewports.some((existing) => existing.id === viewportId)) {
            throw new Error(`Viewport ID ${viewportId} is already registered.`);
        }
        const entry = {
            canRestore: typeof spec.canRestore === "function" ? spec.canRestore : null,
            default: Boolean(spec.default),
            id: viewportId,
            mount: spec.mount,
            onExternalFileDrop:
                typeof spec.onExternalFileDrop === "function" ? spec.onExternalFileDrop : null,
            onFocusPane: typeof spec.onFocusPane === "function" ? spec.onFocusPane : null,
            order: Number.isFinite(spec.order) ? spec.order : 100,
            origin: plugin.origin ?? "external",
            pluginId,
            splittable: Boolean(spec.splittable),
            tabs: Boolean(spec.tabs),
            title: spec.title || viewportId,
        };
        state.viewports.push(entry);

        const activeViewport =
            state.viewports.find((existing) => existing.id === state.activeViewportId) ?? null;
        const canClaimDefault =
            entry.default &&
            (activeViewport === null ||
                (!activeViewport.default && isCore) ||
                (isCore && activeViewport.origin !== "core"));
        if (state.activeViewportId === null || canClaimDefault) {
            activateViewport(entry.id);
        }
        return () => {
            removeArrayEntry(state.viewports, entry);
            if (state.activeViewportId === entry.id) {
                disposeViewportPanes();
                state.activeViewportId = null;
                ensureActiveViewport();
            }
        };
    };
}

/**
 * Returns true only when `container` is a genuine Element owned by `documentObject` without
 * forged own-property `replaceChildren` or `removeChild` interception traps.
 * @param {unknown} container Candidate DOM mount container.
 * @param {Document} documentObject Verified host DOM document.
 * @returns {boolean}
 */
function isGenuineHostContainer(container, documentObject) {
    if (!container || typeof container !== "object") {
        return false;
    }
    const candidate = /** @type {HTMLElement} */ (container);
    if (candidate.nodeType !== 1 || candidate.ownerDocument !== documentObject) {
        return false;
    }
    if (Object.hasOwn(candidate, "replaceChildren") || Object.hasOwn(candidate, "removeChild")) {
        return false;
    }
    const elementConstructor = documentObject?.defaultView?.Element;
    if (typeof elementConstructor === "function" && !(candidate instanceof elementConstructor)) {
        return false;
    }
    return true;
}

/**
 * Dynamically imports and activates a single eligible UI plugin module under a scoped capability context.
 * @param {ShellPluginManagerContext} context Shell plugin manager context.
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @param {(pluginDescriptor: PluginDescriptor, disposers: Set<() => void>, signal?: AbortSignal | null) => ShellPluginApi} createShellApiForPlugin Shell API factory.
 * @returns {Promise<void>}
 */
async function loadSingleUiPlugin(context, plugin, createShellApiForPlugin) {
    const {
        autoSaveDebounceMs,
        documentObject,
        globalObject,
        importPluginModule,
        sessionStateController,
        setStatus,
        state,
    } = context;

    if (
        state.loadedPlugins.has(plugin.id) ||
        state.loadingPlugins.has(plugin.id) ||
        !shouldActivateUiPlugin(plugin)
    ) {
        return;
    }
    const rawEntryUrl =
        typeof state.transport?.resolvePluginAssetUrl === "function"
            ? state.transport.resolvePluginAssetUrl(plugin.id, plugin.ui.entry)
            : null;
    const entryUrl = appendPackageVersionQuery(rawEntryUrl, plugin.packageSha256);
    if (!entryUrl) {
        return;
    }

    state.loadingPlugins.add(plugin.id);
    const styleLink = attachPluginStylesheet(documentObject, state.transport, plugin);
    const registrationDisposers = new Set();
    const abortController = new AbortController();
    const isStillEligible = () => {
        const latest = state.pluginDescriptors.get(plugin.id);
        return (
            Boolean(latest) &&
            shouldActivateUiPlugin(latest) &&
            (latest.packageSha256 ?? null) === (plugin.packageSha256 ?? null)
        );
    };
    try {
        const loadedModule = /** @type {{ activate?: (context: ShellPluginContext) => Promise<{ dispose?: (() => void) | { dispose: () => void } } | null | undefined> | { dispose?: (() => void) | { dispose: () => void } } | null | undefined } | null} */ (
            await importPluginModule(entryUrl)
        );
        if (!isStillEligible() || !loadedModule || typeof loadedModule.activate !== "function") {
            abortController.abort();
            removeStylesheetLink(styleLink);
            return;
        }
        const scopedTransport = createScopedPluginTransport(state.transport, plugin);
        let stateRevoked = false;
        const revokeStateCapability = () => {
            stateRevoked = true;
        };
        /** @type {(() => void) & { isRevocation?: boolean }} */ (
            revokeStateCapability
        ).isRevocation = true;
        registrationDisposers.add(revokeStateCapability);
        const isContextAlive = () => !stateRevoked && !abortController.signal.aborted;
        const pluginContext = Object.freeze({
            autoSaveDebounceMs,
            config: createScopedPluginConfigApi(scopedTransport, plugin),
            documentObject,
            files: createScopedPluginFilesApi(scopedTransport, plugin),
            globalObject,
            importPluginModule,
            log: createPluginLogApi(scopedTransport, plugin.id),
            plugin,
            shell: createShellApiForPlugin(plugin, registrationDisposers, abortController.signal),
            signal: abortController.signal,
            state: sessionStateController
                ? sessionStateController.createPluginStateApi(
                      plugin,
                      registrationDisposers,
                      isContextAlive
                  )
                : undefined,
            systemFs: createScopedPluginSystemFsApi(state.transport, plugin),
            transport: scopedTransport,
            ui: STRATOMICON_UI,
        });
        const activated = await loadedModule.activate(pluginContext);
        if (!isStillEligible()) {
            abortController.abort();
            try {
                runCleanup(activated?.dispose ?? null);
            } catch {
                // Ensure host-tracked disposers still run on stale mid-load deactivation.
            }
            runAllTrackedDisposers(registrationDisposers);
            removeStylesheetLink(styleLink);
            return;
        }
        state.loadedPlugins.set(plugin.id, {
            abortController,
            dispose: activated?.dispose ?? null,
            hostPermissionsKey: serializeHostPermissionsKey(plugin),
            origin: plugin.origin ?? "external",
            packageSha256: plugin.packageSha256 ?? null,
            registrationDisposers,
            styleLink,
        });
    } catch (error) {
        abortController.abort();
        runAllTrackedDisposers(registrationDisposers);
        removeStylesheetLink(styleLink);
        setStatus(`Failed to load UI plugin ${plugin.id}: ${formatShellError(error)}`, "error");
    } finally {
        state.loadingPlugins.delete(plugin.id);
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

/**
 * Invokes capability revocations first and then every host-tracked registration disposer in
 * reverse order, isolating individual failures.
 * @param {Set<(() => void) & { isRevocation?: boolean }> | undefined} registrationDisposers Tracked disposer bucket.
 */
function runAllTrackedDisposers(registrationDisposers) {
    if (!registrationDisposers || registrationDisposers.size === 0) {
        return;
    }
    const snapshot = [...registrationDisposers];
    for (const disposer of snapshot) {
        if (disposer.isRevocation) {
            try {
                disposer();
            } catch {
                // Continue detaching remaining host registrations cleanly.
            }
        }
    }
    for (const disposer of snapshot.reverse()) {
        if (disposer.isRevocation) {
            continue;
        }
        try {
            disposer();
        } catch {
            // Continue detaching remaining host registrations cleanly.
        }
    }
    registrationDisposers.clear();
}

/**
 * Computes a deterministic key representing a plugin's currently approved host permissions.
 * @param {PluginDescriptor | null | undefined} plugin Plugin descriptor DTO.
 * @returns {string}
 */
function serializeHostPermissionsKey(plugin) {
    const list = Array.isArray(plugin?.approvedHostPermissions)
        ? [...plugin.approvedHostPermissions].sort()
        : [];
    return list.join(",");
}

/**
 * Strips Core-privileged workspace callbacks (`onCopyText`, `onOpenPluginSettings`) before passing
 * a `.nom` view context into a non-Core handler plugin.
 * @param {NomHandlerViewContext} nomContext Caller-supplied `.nom` view context.
 * @returns {NomHandlerViewContext}
 */
function stripCorePrivilegedNomCallbacks(nomContext) {
    if (
        !nomContext ||
        typeof nomContext !== "object" ||
        (!("onCopyText" in nomContext) && !("onOpenPluginSettings" in nomContext))
    ) {
        return nomContext;
    }
    const {
        onCopyText: _strippedCopyText,
        onOpenPluginSettings: _strippedOpenPluginSettings,
        ...sanitized
    } = nomContext;
    return sanitized;
}

/**
 * Refreshes the verified descriptor map stored on shell host state from the latest plugin list.
 * @param {ShellHostState} state Shared shell host state.
 * @param {Array<PluginDescriptor> | null | undefined} plugins Latest plugin descriptor list.
 */
function syncPluginDescriptors(state, plugins) {
    if (!Array.isArray(plugins)) {
        return;
    }
    state.pluginDescriptors.clear();
    for (const descriptor of plugins) {
        if (descriptor && typeof descriptor.id === "string" && descriptor.id.length > 0) {
            state.pluginDescriptors.set(descriptor.id, descriptor);
        }
    }
}
