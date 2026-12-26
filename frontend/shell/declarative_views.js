// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Host-owned lifecycle manager registering multi-window Tile Window types for zero-code
 * declarative `.nom` views exposed by active plugins without importing or running plugin JS,
 * including per-window filter/sort persistence across undo-close and vault reloads.
 */

import { mountDeclarativeView } from "../declarative/controller.js";
import { defaultIconForViewType } from "../declarative/query.js";
import { isPluginActive } from "../plugin-host/helpers.js";
import { formatShellError, runCleanup } from "./dom.js";
import { createWindowTypeRegistrar } from "./plugin_registrars.js";

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_FILTER_QUERY_LENGTH = 256;
const MAX_PERSISTED_VIEW_WINDOWS = 32;

/**
 * Creates the host-managed declarative views registrar integrated with `shell/plugins.js`.
 * @param {ShellPluginManagerContext} context Shell plugin manager context.
 * @returns {{ reconcile: (plugins: Array<PluginDescriptor>) => boolean, unloadAll: () => boolean, unloadExternal: () => boolean, unloadPluginById: (pluginId: string) => boolean }}
 */
export function createShellDeclarativeViewsManager(context) {
    const {
        documentObject,
        globalObject,
        notify,
        on,
        openEntity,
        sessionStateController,
        state,
    } = context;

    /** @type {Map<string, { disposers: Array<() => void>, origin: string, packageSha256: string | null, pluginName: string, signature: string }>} */
    const registeredByPlugin = new Map();

    const unloadPluginById = (pluginId) => {
        const entry = registeredByPlugin.get(pluginId);
        if (!entry) {
            return false;
        }
        registeredByPlugin.delete(pluginId);
        for (const dispose of entry.disposers) {
            try {
                runCleanup(dispose);
            } catch {
                // Isolate individual declarative view disposer failures.
            }
        }
        return true;
    };

    const mountViewsForPlugin = (plugin, views, signature) => {
        const registerWindowType = createWindowTypeRegistrar(context, plugin, {
            allowDeclarativeViewPrefix: true,
        });
        /** @type {Array<() => void>} */
        const disposers = [];
        /** @type {Set<string>} */
        const seenViewIds = new Set();
        /** @type {Map<string, { filterQuery: string, sort: QuerySort | null }>} */
        const persistedByWindowId = new Map();
        let persistedVaultEpoch = -1;
        /** @type {Map<string, { applyRestoredState: (nextState: { filterQuery: string, sort: QuerySort | null } | null) => void, getLiveState: () => { filterQuery: string, sort: QuerySort | null } }>} */
        const mountedWindows = new Map();

        if (typeof on === "function") {
            const unsubscribeVaultClosed = on("core:vault:closed", () => {
                persistedByWindowId.clear();
                persistedVaultEpoch = -1;
            });
            if (typeof unsubscribeVaultClosed === "function") {
                disposers.push(unsubscribeVaultClosed);
            }
        }

        let stateAlive = true;
        /** @type {Readonly<PluginStateApi> | null} */
        let pluginStateApi = null;
        const hasJsEntry = typeof plugin.ui?.entry === "string" && plugin.ui.entry.length > 0;
        if (
            !hasJsEntry &&
            sessionStateController &&
            typeof sessionStateController.createPluginStateApi === "function"
        ) {
            /** @type {Set<(() => void) & { isRevocation?: boolean }>} */
            const stateDisposers = new Set();
            pluginStateApi = sessionStateController.createPluginStateApi(
                plugin,
                stateDisposers,
                () => stateAlive && !state.disposed
            );
            const unregisterProvider = pluginStateApi.registerProvider({
                capture() {
                    /** @type {Record<string, { filterQuery: string, sort: QuerySort | null }>} */
                    const windowsRecord = Object.create(null);
                    let count = 0;
                    for (const [windowId, mounted] of mountedWindows.entries()) {
                        if (count >= MAX_PERSISTED_VIEW_WINDOWS || FORBIDDEN_KEYS.has(windowId)) {
                            continue;
                        }
                        const liveState = mounted.getLiveState();
                        windowsRecord[windowId] = {
                            filterQuery: liveState.filterQuery,
                            sort: liveState.sort ? { ...liveState.sort } : null,
                        };
                        count += 1;
                    }
                    return { windows: windowsRecord };
                },
                resetToDefault() {
                    persistedByWindowId.clear();
                    persistedVaultEpoch = -1;
                    for (const mounted of mountedWindows.values()) {
                        mounted.applyRestoredState(null);
                    }
                },
                restore(saved) {
                    persistedByWindowId.clear();
                    persistedVaultEpoch = Number.isFinite(state.activeVaultEpoch)
                        ? state.activeVaultEpoch
                        : 0;
                    const rawWindows =
                        saved?.data && typeof saved.data === "object"
                            ? /** @type {Record<string, unknown>} */ (saved.data).windows
                            : null;
                    if (!rawWindows || typeof rawWindows !== "object" || Array.isArray(rawWindows)) {
                        for (const mounted of mountedWindows.values()) {
                            mounted.applyRestoredState(null);
                        }
                        return true;
                    }
                    let count = 0;
                    for (const [windowId, rawWindowState] of Object.entries(rawWindows)) {
                        if (count >= MAX_PERSISTED_VIEW_WINDOWS || FORBIDDEN_KEYS.has(windowId)) {
                            continue;
                        }
                        const normalized = normalizeDeclarativeWindowState(rawWindowState);
                        if (normalized === null) {
                            continue;
                        }
                        persistedByWindowId.set(windowId, normalized);
                        count += 1;
                    }
                    for (const [windowId, mounted] of mountedWindows.entries()) {
                        const restored = persistedByWindowId.get(windowId) ?? null;
                        if (restored !== null) {
                            if (!areViewStatesEqual(mounted.getLiveState(), restored)) {
                                mounted.applyRestoredState(restored);
                            }
                        } else {
                            mounted.applyRestoredState(null);
                        }
                    }
                    return true;
                },
                version: 1,
            });
            disposers.push(() => {
                stateAlive = false;
                unregisterProvider();
                for (const disposeState of [...stateDisposers]) {
                    try {
                        disposeState();
                    } catch {
                        // Isolate declarative state provider teardown errors.
                    }
                }
                stateDisposers.clear();
            });
        }

        try {
            for (const viewSpec of views) {
                const viewId = typeof viewSpec?.id === "string" ? viewSpec.id.trim() : "";
                if (viewId.length === 0) {
                    throw new Error(
                        `Declarative view for plugin ${plugin.id} must declare a non-empty view ID.`
                    );
                }
                if (seenViewIds.has(viewId)) {
                    throw new Error(
                        `Duplicate declarative view ID ${viewId} in plugin ${plugin.id}.`
                    );
                }
                seenViewIds.add(viewId);
                const typeId = `declarative-view:${plugin.id}:${viewId}`;
                const disposeType = registerWindowType({
                    default: false,
                    description:
                        viewSpec.description || `${viewSpec.title} (${plugin.name || plugin.id})`,
                    icon: viewSpec.icon ?? defaultIconForViewType(viewSpec.viewType),
                    id: typeId,
                    mount: (windowContext) => {
                        const transport = state.transport;
                        if (!transport || !windowContext?.container) {
                            return () => {};
                        }
                        const windowId =
                            typeof windowContext.windowId === "string" ? windowContext.windowId : "";
                        const currentVaultEpoch = Number.isFinite(state.activeVaultEpoch)
                            ? state.activeVaultEpoch
                            : 0;
                        if (persistedVaultEpoch !== currentVaultEpoch) {
                            persistedByWindowId.clear();
                            persistedVaultEpoch = -1;
                        }
                        const initialFromRestored = normalizeDeclarativeWindowState(
                            windowContext.restoredState
                        );
                        const initialFromPersisted =
                            windowId &&
                            persistedVaultEpoch === currentVaultEpoch &&
                            persistedByWindowId.has(windowId)
                                ? persistedByWindowId.get(windowId)
                                : null;
                        const resolvedInitial = initialFromRestored ?? initialFromPersisted ?? null;
                        /** @type {{ filterQuery: string, sort: QuerySort | null }} */
                        let liveState = resolvedInitial
                            ? cloneViewState(resolvedInitial)
                            : { filterQuery: "", sort: null };
                        let windowDisposed = false;
                        /** @type {ReturnType<typeof mountDeclarativeView> | null} */
                        let activeHandle = null;
                        /** @type {(() => void) | null} */
                        let unregisterCloseCapture = null;

                        const mountCurrentHandle = (initialStateOverride, isInitialMount = false) => {
                            if (unregisterCloseCapture !== null) {
                                unregisterCloseCapture();
                                unregisterCloseCapture = null;
                            }
                            activeHandle?.dispose();
                            activeHandle = mountDeclarativeView(windowContext.container, viewSpec, {
                                documentObject,
                                getVaultEpoch: () => state.activeVaultEpoch ?? 0,
                                globalObject,
                                initialState: initialStateOverride,
                                onEvent: on,
                                onNotify: (message, tone) => notify(message, tone ?? "info"),
                                onOpenEntity: (entityId, blockId, openOptions) => {
                                    openEntity(entityId, blockId ?? null, openOptions);
                                },
                                onStateChange: (nextState) => {
                                    const normalized = normalizeDeclarativeWindowState(nextState);
                                    if (normalized === null) {
                                        return;
                                    }
                                    liveState = normalized;
                                    pluginStateApi?.markDirty();
                                },
                                restoredState: isInitialMount
                                    ? (windowContext.restoredState ?? null)
                                    : null,
                                transport,
                                windowShell: windowContext.windowShell ?? null,
                            });
                            const handleState = activeHandle.getState?.();
                            if (handleState && typeof handleState === "object") {
                                const synced = normalizeDeclarativeWindowState(handleState);
                                if (synced !== null) {
                                    liveState = synced;
                                }
                            }
                            if (typeof windowContext.windowShell?.onCaptureCloseState === "function") {
                                unregisterCloseCapture = windowContext.windowShell.onCaptureCloseState(
                                    () => cloneViewState(liveState)
                                );
                            }
                        };

                        mountCurrentHandle(resolvedInitial, true);
                        if (windowId && !FORBIDDEN_KEYS.has(windowId)) {
                            mountedWindows.set(windowId, {
                                applyRestoredState(nextState) {
                                    if (windowDisposed) {
                                        return;
                                    }
                                    liveState = nextState
                                        ? cloneViewState(nextState)
                                        : { filterQuery: "", sort: null };
                                    mountCurrentHandle(nextState ? liveState : null, false);
                                },
                                getLiveState: () => cloneViewState(liveState),
                            });
                        }
                        return () => {
                            windowDisposed = true;
                            if (windowId) {
                                mountedWindows.delete(windowId);
                                persistedByWindowId.delete(windowId);
                            }
                            if (unregisterCloseCapture !== null) {
                                unregisterCloseCapture();
                                unregisterCloseCapture = null;
                            }
                            activeHandle?.dispose();
                            activeHandle = null;
                        };
                    },
                    order: Number.isFinite(viewSpec.order) ? viewSpec.order : 100,
                    placement: "top",
                    title: viewSpec.title,
                    windowMode: "multi",
                });
                disposers.push(disposeType);
            }
        } catch (error) {
            for (const dispose of disposers.reverse()) {
                try {
                    runCleanup(dispose);
                } catch {
                    // Continue rolling back remaining declarative view registrations.
                }
            }
            throw error;
        }

        const packageSha256 =
            typeof plugin.packageSha256 === "string" && plugin.packageSha256.length > 0
                ? plugin.packageSha256
                : null;
        registeredByPlugin.set(plugin.id, {
            disposers,
            origin: plugin.origin ?? "external",
            packageSha256,
            pluginName: typeof plugin.name === "string" ? plugin.name : "",
            signature,
        });
    };

    const reconcile = (plugins) => {
        const pluginList = Array.isArray(plugins) ? plugins : [];
        /** @type {Map<string, { plugin: PluginDescriptor, signature: string, views: Array<DeclarativeViewSpec> }>} */
        const desired = new Map();

        for (const plugin of pluginList) {
            if (!isPluginActive(plugin)) {
                continue;
            }
            const views = Array.isArray(plugin.declarativeViews) ? plugin.declarativeViews : [];
            if (views.length === 0) {
                continue;
            }
            const existing = registeredByPlugin.get(plugin.id) ?? null;
            const signature = buildViewsSignature(plugin, views, existing);
            desired.set(plugin.id, { plugin, signature, views });
        }

        let changed = false;
        for (const [pluginId, existing] of [...registeredByPlugin.entries()]) {
            const next = desired.get(pluginId) ?? null;
            if (next === null || next.signature !== existing.signature) {
                changed = unloadPluginById(pluginId) || changed;
            }
        }

        for (const [pluginId, target] of desired.entries()) {
            if (registeredByPlugin.has(pluginId)) {
                continue;
            }
            try {
                mountViewsForPlugin(target.plugin, target.views, target.signature);
                changed = true;
            } catch (error) {
                if (!state.disposed) {
                    notify(
                        `Failed to register declarative views for ${pluginId}: ${formatShellError(error)}`,
                        "error"
                    );
                }
            }
        }
        return changed;
    };

    const unloadExternal = () => {
        let removedAny = false;
        for (const [pluginId, existing] of [...registeredByPlugin.entries()]) {
            if (existing.origin !== "core") {
                removedAny = unloadPluginById(pluginId) || removedAny;
            }
        }
        return removedAny;
    };

    const unloadAll = () => {
        let removedAny = false;
        for (const pluginId of [...registeredByPlugin.keys()]) {
            removedAny = unloadPluginById(pluginId) || removedAny;
        }
        return removedAny;
    };

    return {
        reconcile,
        unloadAll,
        unloadExternal,
        unloadPluginById,
    };
}

function areViewStatesEqual(left, right) {
    if (left.filterQuery !== right.filterQuery) {
        return false;
    }
    if (left.sort === null && right.sort === null) {
        return true;
    }
    if (left.sort === null || right.sort === null) {
        return false;
    }
    return (
        left.sort.by === right.sort.by &&
        left.sort.direction === right.sort.direction &&
        (left.sort.field ?? null) === (right.sort.field ?? null) &&
        (left.sort.blockDirective ?? null) === (right.sort.blockDirective ?? null)
    );
}

/**
 * Computes a deterministic registration signature for a plugin's declarative views.
 * @param {PluginDescriptor} plugin Active plugin descriptor.
 * @param {Array<DeclarativeViewSpec>} views Validated declarative view definitions.
 * @param {{ packageSha256: string | null, pluginName: string, signature: string } | null} [existing] Prior registration record.
 * @returns {string}
 */
function buildViewsSignature(plugin, views, existing = null) {
    const packageSha256 =
        typeof plugin.packageSha256 === "string" && plugin.packageSha256.length > 0
            ? plugin.packageSha256
            : null;
    const pluginName = typeof plugin.name === "string" ? plugin.name : "";
    if (
        packageSha256 !== null &&
        existing !== null &&
        existing.packageSha256 === packageSha256 &&
        existing.pluginName === pluginName
    ) {
        return existing.signature;
    }
    return `${packageSha256 ?? ""}::${pluginName}::${JSON.stringify(views)}`;
}

function cloneViewState(viewState) {
    return {
        filterQuery: viewState.filterQuery,
        sort: viewState.sort ? { ...viewState.sort } : null,
    };
}

function normalizeDeclarativeWindowState(rawState) {
    if (!rawState || typeof rawState !== "object" || Array.isArray(rawState)) {
        return null;
    }
    const record = /** @type {Record<string, any>} */ (rawState);
    const hasFilter =
        typeof record.filterQuery === "string" || typeof record.quickFilterText === "string";
    const hasSort = "sort" in record || "activeSort" in record;
    if (!hasFilter && !hasSort) {
        return null;
    }
    const rawFilter =
        typeof record.filterQuery === "string"
            ? record.filterQuery
            : typeof record.quickFilterText === "string"
              ? record.quickFilterText
              : "";
    const rawSort = "sort" in record ? record.sort : record.activeSort;
    return {
        filterQuery: rawFilter.slice(0, MAX_FILTER_QUERY_LENGTH),
        sort: sanitizeSortClause(rawSort),
    };
}

function sanitizeSortClause(rawSort) {
    if (!rawSort || typeof rawSort !== "object" || Array.isArray(rawSort)) {
        return null;
    }
    const by = typeof rawSort.by === "string" ? rawSort.by.trim() : "";
    if (by.length === 0) {
        return null;
    }
    /** @type {QuerySort} */
    const normalized = {
        by,
        direction: rawSort.direction === "desc" ? "desc" : "asc",
    };
    if (typeof rawSort.field === "string" && rawSort.field.trim().length > 0) {
        normalized.field = rawSort.field.trim();
    }
    if (typeof rawSort.blockDirective === "string" && rawSort.blockDirective.trim().length > 0) {
        normalized.blockDirective = rawSort.blockDirective.trim();
    }
    return normalized;
}
