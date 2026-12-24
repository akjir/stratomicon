// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Host-owned lifecycle manager registering multi-window Tile Window types for zero-code
 * declarative `.nom` views exposed by active plugins without importing or running plugin JS.
 */

import { mountDeclarativeView } from "./declarative_view_controller.js";
import { defaultIconForViewType } from "./declarative_view_query.js";
import { isPluginActive, runCleanup } from "./shell_dom.js";
import { createWindowTypeRegistrar } from "./shell_plugin_registrars.js";

/**
 * Creates the host-managed declarative views registrar integrated with `shell_plugins.js`.
 * @param {ShellPluginManagerContext} context Shell plugin manager context.
 * @returns {{ reconcile: (plugins: Array<PluginDescriptor>) => boolean, unloadAll: () => boolean, unloadExternal: () => boolean, unloadPluginById: (pluginId: string) => boolean }}
 */
export function createShellDeclarativeViewsManager(context) {
    const { documentObject, globalObject, notify, on, openEntity, state } = context;

    /** @type {Map<string, { disposers: Array<() => void>, origin: string, signature: string }>} */
    const registeredByPlugin = new Map();

    const unloadPluginById = (pluginId) => {
        const entry = registeredByPlugin.get(pluginId);
        if (!entry) {
            return false;
        }
        registeredByPlugin.delete(pluginId);
        for (const dispose of entry.disposers) {
            runCleanup(dispose);
        }
        return true;
    };

    const mountViewsForPlugin = (plugin, views, signature) => {
        const registerWindowType = createWindowTypeRegistrar(context, plugin);
        /** @type {Array<() => void>} */
        const disposers = [];

        for (const viewSpec of views) {
            const typeId = `declarative-view:${plugin.id}:${viewSpec.id}`;
            const disposeType = registerWindowType({
                default: false,
                description: viewSpec.description || `${viewSpec.title} (${plugin.name || plugin.id})`,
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
                        onOpenEntity: (entityId, blockId) => {
                            openEntity(entityId, blockId ?? null);
                        },
                        transport,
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

        registeredByPlugin.set(plugin.id, {
            disposers,
            origin: plugin.origin ?? "external",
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
            const signature = buildViewsSignature(plugin, views);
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
            mountViewsForPlugin(target.plugin, target.views, target.signature);
            changed = true;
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

function buildViewsSignature(plugin, views) {
    return `${plugin.packageSha256 ?? ""}::${JSON.stringify(views)}`;
}
