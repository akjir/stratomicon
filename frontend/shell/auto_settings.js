// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Host-owned lifecycle manager registering zero-code schema-driven Settings sections for active
 * plugins declaring `config_section` blocks with `auto_form true` (when not overridden by a
 * custom `region settings` `ui_slot`). Renders natively via `STRATOMICON_UI.components.createConfigForm`
 * directly inside the Host Settings view without loading plugin JS or spawning an external iframe.
 */

import { isPluginActive } from "../plugin-host/helpers.js";
import { createScopedPluginConfigApi, createScopedPluginTransport } from "../plugin-host/sandbox.js";
import { STRATOMICON_UI } from "../stratomicon-ui/index.js";
import { runCleanup } from "./dom.js";

const DEFAULT_AUTO_SETTINGS_ORDER = 50;

/**
 * Creates the host-managed zero-code `auto_form` settings registrar integrated with `shell/plugins.js`.
 * @param {ShellPluginManagerContext} context Shell plugin manager context.
 * @returns {{ reconcile: (plugins: Array<PluginDescriptor>) => boolean, unloadAll: () => boolean, unloadExternal: () => boolean, unloadPluginById: (pluginId: string) => boolean }}
 */
export function createShellAutoSettingsManager(context) {
    const { documentObject, on, settingsController, state } = context;
    /** @type {Map<string, { disposers: Array<() => void>, origin: string, signature: string }>} */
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
                // Isolate auto-settings section disposer failures.
            }
        }
        return true;
    };

    const registerPluginAutoSections = (plugin, sections, signature) => {
        if (!settingsController || typeof settingsController.registerPluginSection !== "function") {
            return;
        }
        const rawTransport = state.transport;
        if (!rawTransport) {
            return;
        }
        const isCore = plugin.origin === "core";
        const scopedTransport = createScopedPluginTransport(rawTransport, plugin);
        const pluginController = new AbortController();
        const scopedConfig = createScopedPluginConfigApi(scopedTransport, plugin, {
            getVaultEpoch: () => (Number.isFinite(state.activeVaultEpoch) ? state.activeVaultEpoch : 0),
            isCurrentEpoch: () => !pluginController.signal.aborted && !state.disposed,
            onShellEvent: typeof on === "function" ? on : null,
            signal: pluginController.signal,
        });
        /** @type {Array<() => void>} */
        const disposers = [() => pluginController.abort()];

        for (let index = 0; index < sections.length; index += 1) {
            const sectionSpec = sections[index];
            const sectionName = String(sectionSpec.section ?? "").trim();
            if (sectionName.length === 0) {
                continue;
            }
            const directive = `${plugin.id}::${sectionName}`;
            const scopeName = sectionName === "config" ? plugin.id : directive;
            const sectionId =
                sections.length === 1 && sectionName === "config"
                    ? `${plugin.id}-settings`
                    : `${plugin.id}-${sectionName}-settings`;
            const title =
                typeof sectionSpec.settingsTitle === "string" &&
                sectionSpec.settingsTitle.trim().length > 0
                    ? sectionSpec.settingsTitle.trim()
                    : sections.length === 1
                      ? String(plugin.name || plugin.id)
                      : `${String(plugin.name || plugin.id)} (${sectionName})`;
            const order =
                typeof sectionSpec.settingsOrder === "number" &&
                Number.isFinite(sectionSpec.settingsOrder)
                    ? sectionSpec.settingsOrder
                    : DEFAULT_AUTO_SETTINGS_ORDER + index;

            const disposeSection = settingsController.registerPluginSection(
                plugin.id,
                {
                    id: sectionId,
                    mount(container) {
                        const mountController = new AbortController();
                        const onParentAbort = () => mountController.abort();
                        pluginController.signal.addEventListener("abort", onParentAbort, {
                            once: true,
                        });
                        /** @type {UiConfigFormHandle | null} */
                        let activeForm = null;
                        let renderGeneration = 0;
                        let unmounted = false;

                        const currentVaultEpoch = () =>
                            Number.isFinite(state.activeVaultEpoch) ? state.activeVaultEpoch : 0;

                        const renderLoadingNote = (message) => {
                            const note = documentObject.createElement("p");
                            note.className = "muted-note";
                            note.textContent = message;
                            container.replaceChildren(note);
                        };

                        const mountFormForCurrentVault = () => {
                            const generation = ++renderGeneration;
                            const epochAtStart = currentVaultEpoch();
                            if (activeForm !== null) {
                                activeForm.dispose();
                                activeForm = null;
                            }
                            renderLoadingNote("Loading settings schema...");

                            void (async () => {
                                try {
                                    const schema =
                                        typeof rawTransport.getActiveSchema === "function"
                                            ? await rawTransport.getActiveSchema()
                                            : null;
                                    if (
                                        unmounted ||
                                        mountController.signal.aborted ||
                                        generation !== renderGeneration ||
                                        currentVaultEpoch() !== epochAtStart
                                    ) {
                                        return;
                                    }
                                    const form = STRATOMICON_UI.components.createConfigForm(
                                        documentObject,
                                        {
                                            activeSchema: schema ?? undefined,
                                            bindConfig: {
                                                config: {
                                                    get: (scope, key) =>
                                                        scopedConfig.get(
                                                            scope ?? {
                                                                kind: "plugin",
                                                                name: scopeName,
                                                            },
                                                            key ?? null
                                                        ),
                                                    setOption: (key, value, scope) =>
                                                        scopedConfig.setOption(
                                                            key,
                                                            value,
                                                            scope ?? {
                                                                kind: "plugin",
                                                                name: scopeName,
                                                            }
                                                        ),
                                                    watch: (scope, cb, opts = undefined) =>
                                                        scopedConfig.watch(
                                                            scope ?? {
                                                                kind: "plugin",
                                                                name: scopeName,
                                                            },
                                                            cb,
                                                            opts
                                                        ),
                                                },
                                                scope: { kind: "plugin", name: scopeName },
                                            },
                                            directive,
                                            emptyState:
                                                sectionSpec.description ||
                                                `No configurable options found for ${directive}.`,
                                            showResetButton: true,
                                            signal: mountController.signal,
                                        }
                                    );
                                    if (
                                        unmounted ||
                                        mountController.signal.aborted ||
                                        generation !== renderGeneration ||
                                        currentVaultEpoch() !== epochAtStart
                                    ) {
                                        form.dispose();
                                        return;
                                    }
                                    activeForm = form;
                                    container.replaceChildren(form.root);
                                } catch {
                                    if (
                                        !unmounted &&
                                        !mountController.signal.aborted &&
                                        generation === renderGeneration
                                    ) {
                                        renderLoadingNote("Could not load settings schema.");
                                    }
                                }
                            })();
                        };

                        const unsubVaultOpened =
                            typeof on === "function"
                                ? on("core:vault:opened", () => {
                                      if (!unmounted && !mountController.signal.aborted) {
                                          mountFormForCurrentVault();
                                      }
                                  })
                                : null;
                        mountFormForCurrentVault();

                        return () => {
                            unmounted = true;
                            renderGeneration += 1;
                            if (typeof unsubVaultOpened === "function") {
                                unsubVaultOpened();
                            }
                            pluginController.signal.removeEventListener("abort", onParentAbort);
                            mountController.abort();
                            if (activeForm !== null) {
                                activeForm.dispose();
                                activeForm = null;
                            }
                            container.replaceChildren();
                        };
                    },
                    order,
                    title,
                },
                { isCore }
            );
            disposers.push(disposeSection);
        }

        registeredByPlugin.set(plugin.id, {
            disposers,
            origin: String(plugin.origin ?? "external"),
            signature,
        });
    };

    const reconcile = (plugins) => {
        let changed = false;
        /** @type {Set<string>} */
        const activeIds = new Set();
        for (const plugin of Array.isArray(plugins) ? plugins : []) {
            if (!plugin || typeof plugin.id !== "string" || !isPluginActive(plugin)) {
                continue;
            }
            const autoSections = collectEligibleAutoSections(plugin);
            if (autoSections.length === 0) {
                continue;
            }
            activeIds.add(plugin.id);
            const signature = buildAutoSettingsSignature(plugin, autoSections);
            const existing = registeredByPlugin.get(plugin.id);
            if (existing && existing.signature === signature) {
                continue;
            }
            if (existing) {
                unloadPluginById(plugin.id);
            }
            registerPluginAutoSections(plugin, autoSections, signature);
            changed = true;
        }
        for (const pluginId of [...registeredByPlugin.keys()]) {
            if (!activeIds.has(pluginId)) {
                unloadPluginById(pluginId);
                changed = true;
            }
        }
        return changed;
    };

    const unloadExternal = () => {
        let removedAny = false;
        for (const [pluginId, entry] of [...registeredByPlugin.entries()]) {
            if (entry.origin !== "core") {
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

/**
 * Builds a deterministic fingerprint for active `auto_form` sections on `plugin`.
 * @param {PluginDescriptor} plugin Verified plugin descriptor.
 * @param {ReadonlyArray<ConfigSectionSpec>} sections Eligible auto-form config sections.
 * @returns {string}
 */
function buildAutoSettingsSignature(plugin, sections) {
    return JSON.stringify({
        name: plugin.name,
        packageSha256: plugin.packageSha256 ?? null,
        sections: sections.map((entry) => ({
            description: entry.description ?? null,
            section: entry.section,
            settingsOrder: entry.settingsOrder ?? null,
            settingsTitle: entry.settingsTitle ?? null,
            tierPolicy: entry.tierPolicy ?? "portable",
        })),
        version: plugin.version ?? "",
    });
}

/**
 * Returns `configSections` requesting `autoForm: true` when no manual `settings` `ui_slot`
 * overrides the plugin's settings surface.
 * @param {PluginDescriptor} plugin Verified plugin descriptor.
 * @returns {Array<ConfigSectionSpec>}
 */
function collectEligibleAutoSections(plugin) {
    const sections = Array.isArray(plugin.configSections) ? plugin.configSections : [];
    if (sections.length === 0) {
        return [];
    }
    const permissions = new Set(Array.isArray(plugin.permissions) ? plugin.permissions : []);
    if (!permissions.has("config:read") || !permissions.has("config:write")) {
        return [];
    }
    const manualSettingsSlots = new Set(
        (Array.isArray(plugin.uiSlots) ? plugin.uiSlots : [])
            .filter((slot) => slot?.region === "settings")
            .map((slot) => String(slot.id ?? "").trim())
    );
    return sections.filter((entry) => {
        if (!entry || entry.autoForm !== true || typeof entry.section !== "string") {
            return false;
        }
        const sectionName = entry.section.trim();
        if (sectionName.length === 0) {
            return false;
        }
        if (
            manualSettingsSlots.has("settings") ||
            manualSettingsSlots.has(`${plugin.id}-settings`) ||
            manualSettingsSlots.has(`${plugin.id}-${sectionName}-settings`) ||
            manualSettingsSlots.has(sectionName)
        ) {
            return false;
        }
        return true;
    });
}
