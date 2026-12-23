// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Per-plugin frozen App Shell capability API builder (`shell`, `shell.fileViews`, `shell.nomViews`).
 */

import {
    extractVaultFolderPath,
    formatVaultFileSize,
    mountPluginHostView,
    renderBinaryUnsupportedView,
    renderRawTextFileView,
} from "./file_views.js";
import {
    mountNomPluginElement,
    resolveBlockHandler,
    resolveEntityHandler,
    resolveInactiveBlockHandler,
    resolveInactiveEntityHandler,
} from "./nom_plugin_views.js";
import { isReservedShellEventTopic } from "./plugin_sandbox.js";
import { isPluginActive, isValidSidePanel } from "./shell_dom.js";
import { createShellIcon } from "./shell_icons.js";
import {
    createPanelFooterRegistrar,
    createPanelViewRegistrar,
    createRibbonActionRegistrar,
    createStatusItemRegistrar,
    createTitlebarItemRegistrar,
    createViewportRegistrar,
} from "./shell_plugin_registrars.js";
import { assertValidShellTabsState } from "./shell_tabs.js";

/**
 * Builds the frozen per-plugin `context.shell` API surface with revocation, Core privilege gates,
 * and automatic host-tracked disposer cleanup.
 * @param {ShellPluginManagerContext} context Shell plugin manager context.
 * @param {PluginDescriptor} plugin Verified plugin descriptor.
 * @param {Set<(() => void) & { isRevocation?: boolean }>} [registrationDisposers] Tracked disposer bucket.
 * @param {AbortSignal | null} [signal] Per-activation abort signal.
 * @returns {Readonly<ShellPluginApi>}
 */
export function createShellApiForPlugin(
    context,
    plugin,
    registrationDisposers = new Set(),
    signal = null
) {
    const {
        contextMenu,
        copyText,
        documentObject,
        elements,
        emit,
        getActivePluginId,
        getViewportSplitRatio,
        globalObject,
        isModalOpen,
        isPanelAvailable,
        on,
        openVaultPath,
        overlayController,
        renderTabsBar,
        setFocusedViewportPane,
        setPanelOpen,
        setStatus,
        setTheme,
        setViewportSplit,
        settingsController,
        state,
        toggleTheme,
        triggerRebuildIndex,
        vaultController,
    } = context;

    const pluginId = plugin.id;
    const isCore = plugin.origin === "core";
    const ownedSettingsSectionIds = new Set();
    const { isAlive, isOwnerOrCore, requireCoreShellAction, trackDisposer } =
        createCapabilityGuards(plugin, registrationDisposers, signal, getActivePluginId);

    const registerPanelFooter = createPanelFooterRegistrar(context, pluginId);
    const registerPanelView = createPanelViewRegistrar(context, plugin);
    const registerRibbonAction = createRibbonActionRegistrar(context, plugin);
    const registerStatusItem = createStatusItemRegistrar(context, pluginId);
    const registerTitlebarItem = createTitlebarItemRegistrar(context, pluginId);
    const registerViewport = createViewportRegistrar(context, plugin);

    return Object.freeze({
        activateDefaultViewport(excludedViewportId = null) {
            return isOwnerOrCore() ? context.activateDefaultViewport(excludedViewportId) : false;
        },
        activatePanelView(side, viewId) {
            if (!isOwnerOrCore() || !isValidSidePanel(side)) {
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
            if (isOwnerOrCore()) {
                settingsController.closeSettings();
            }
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
                throw new Error(
                    `Plugins may not emit reserved shell event topic ${String(eventName)}.`
                );
            }
            emit(eventName, payload);
        },
        fileViews: buildFileViewsApi(plugin, context, isOwnerOrCore),
        getActivePanelViewId(side) {
            if (!isValidSidePanel(side)) {
                return null;
            }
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
            splitRatio: typeof getViewportSplitRatio === "function" ? getViewportSplitRatio() : 0.5,
            viewportId: state.activeViewportId,
        }),
        isContextMenuOpen: () => contextMenu.isOpen(),
        isModalOpen: () => (typeof isModalOpen === "function" ? Boolean(isModalOpen()) : false),
        isNodeInContextMenu: (node) => contextMenu.containsNode(node),
        isPanelAvailable: (side) => (isValidSidePanel(side) ? isPanelAvailable(side) : false),
        isPanelOpen: (side) =>
            side === "left"
                ? state.leftPanelOpen
                : side === "right"
                  ? state.rightPanelOpen
                  : false,
        isViewportSplit: () => state.viewportSplit,
        nomViews: buildNomViewsApi(context, plugin, isOwnerOrCore),
        on(eventName, handler) {
            return isAlive() ? trackDisposer(on(eventName, handler)) : () => {};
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
            return isAlive() ? trackDisposer(registerPanelFooter(side, spec)) : () => {};
        },
        registerPanelView(side, spec) {
            return isAlive() ? trackDisposer(registerPanelView(side, spec)) : () => {};
        },
        registerRibbonAction(spec) {
            return isAlive() ? trackDisposer(registerRibbonAction(spec)) : () => {};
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
            return isAlive() ? trackDisposer(registerStatusItem(spec)) : () => {};
        },
        registerTitlebarItem(spec) {
            return isAlive() ? trackDisposer(registerTitlebarItem(spec)) : () => {};
        },
        registerViewport(spec) {
            return isAlive() ? trackDisposer(registerViewport(spec)) : () => {};
        },
        setFocusedViewportPane(paneId) {
            return isOwnerOrCore() ? setFocusedViewportPane(paneId) : false;
        },
        setPanelOpen(side, isOpen) {
            if (isOwnerOrCore() && isValidSidePanel(side)) {
                setPanelOpen(side, isOpen);
            }
        },
        setStatus(message, tone = "info", undoHandler = null) {
            if (isOwnerOrCore()) {
                setStatus(message, tone, undoHandler);
            }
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
            return isOwnerOrCore() ? setViewportSplit(split, splitOptions) : false;
        },
        showConfirm(spec) {
            if (!isOwnerOrCore() || !overlayController) {
                return Promise.resolve(false);
            }
            return overlayController.showConfirm(spec, pluginId);
        },
        showContextMenu(clientX, clientY, items) {
            if (isOwnerOrCore()) {
                contextMenu.open(clientX, clientY, items);
            }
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
                fetchAssetText: context.fetchPluginAssetText,
                globalObject: context.globalObject,
                importModule: isCore
                    ? (mountOptions?.importModule ?? importPluginModule)
                    : importPluginModule,
                isCurrentEpoch: () => isOwnerOrCore() && state.activeVaultEpoch === capturedEpoch,
                isPluginActive: (id) => isPluginActive(state.pluginDescriptors.get(id)),
                onIframeMounted: context.onSandboxIframeMounted,
                onOpenExternally: mountOptions?.onOpenExternally,
                onShellEvent: context.on,
                plugin: targetDescriptor,
                transport: state.transport ?? (isCore ? mountOptions?.transport : null),
                vaultEpoch: capturedEpoch,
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
            fetchAssetText: mountOptions?.fetchAssetText ?? context.fetchPluginAssetText,
            globalObject: callerIsCore ? (mountOptions?.globalObject ?? globalObject) : globalObject,
            importModule: callerIsCore
                ? (mountOptions?.importModule ?? importPluginModule)
                : importPluginModule,
            isCurrentEpoch: () =>
                isOwnerOrCore() &&
                state.activeVaultEpoch === capturedEpoch &&
                (callerIsCurrent === null || Boolean(callerIsCurrent())),
            isPluginActive: isPluginActiveNow,
            onIframeMounted: mountOptions?.onIframeMounted ?? context.onSandboxIframeMounted,
            onShellEvent: mountOptions?.onShellEvent ?? context.on,
            sanitizeNomContext,
            transport: state.transport ?? (callerIsCore ? mountOptions?.transport : null),
            vaultEpoch: capturedEpoch,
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
 * Builds revocation and Core-privilege guards plus tracked disposer registration for a plugin activation.
 * @param {PluginDescriptor} plugin Verified plugin descriptor.
 * @param {Set<(() => void) & { isRevocation?: boolean }>} registrationDisposers Tracked disposer bucket.
 * @param {AbortSignal | null} signal Per-activation abort signal.
 * @param {() => string | null} getActivePluginId Active viewport plugin ID reader.
 * @returns {{ isAlive: () => boolean, isOwnerOrCore: () => boolean, requireCoreShellAction: (actionName: string) => void, trackDisposer: (disposer: unknown) => () => void }}
 */
function createCapabilityGuards(plugin, registrationDisposers, signal, getActivePluginId) {
    const pluginId = plugin.id;
    const isCore = plugin.origin === "core";
    let revoked = false;
    const revokeCapability = () => {
        revoked = true;
    };
    /** @type {(() => void) & { isRevocation?: boolean }} */ (revokeCapability).isRevocation = true;
    registrationDisposers.add(revokeCapability);

    const isAlive = () => !revoked && !signal?.aborted;
    const isOwnerOrCore = () => isAlive() && (isCore || getActivePluginId() === pluginId);
    const requireCoreShellAction = (actionName) => {
        if (!isAlive() || !isCore) {
            throw new Error(
                `Only verified Core plugins may invoke host shell action ${actionName}.`
            );
        }
    };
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
    return { isAlive, isOwnerOrCore, requireCoreShellAction, trackDisposer };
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
