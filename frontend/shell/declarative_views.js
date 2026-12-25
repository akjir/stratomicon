// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Host-owned lifecycle manager registering multi-window Tile Window types for zero-code
 * declarative `.nom` views exposed by active plugins without importing or running plugin JS.
 */

import { mountDeclarativeView } from "../declarative/controller.js";
import { defaultIconForViewType } from "../declarative/query.js";
import { isPluginActive } from "../plugin-host/helpers.js";
import { formatShellError, runCleanup } from "./dom.js";
import { createWindowTypeRegistrar } from "./plugin_registrars.js";

/**
 * Creates the host-managed declarative views registrar integrated with `shell/plugins.js`.
 * @param {ShellPluginManagerContext} context Shell plugin manager context.
 * @returns {{ reconcile: (plugins: Array<PluginDescriptor>) => boolean, unloadAll: () => boolean, unloadExternal: () => boolean, unloadPluginById: (pluginId: string) => boolean }}
 */
export function createShellDeclarativeViewsManager(context) {
    const { documentObject, globalObject, notify, on, openEntity, state } = context;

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
                        const handle = mountDeclarativeView(windowContext.container, viewSpec, {
                            documentObject,
                            getVaultEpoch: () => state.activeVaultEpoch ?? 0,
                            globalObject,
                            onEvent: on,
                            onNotify: (message, tone) => notify(message, tone ?? "info"),
                            onOpenEntity: (entityId, blockId, openOptions) => {
                                openEntity(entityId, blockId ?? null, openOptions);
                            },
                            restoredState: windowContext.restoredState ?? null,
                            transport,
                            windowShell: windowContext.windowShell ?? null,
                        });
                        return () => handle.dispose();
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
