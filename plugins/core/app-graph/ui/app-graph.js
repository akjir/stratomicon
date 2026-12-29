// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Optional Core `app-graph` plugin entry point for Stratomicon.
 *
 * Provides:
 * - Multi-window `Graph` Tile Window (`app-graph:graph`, `window_mode multi`, `placement top`)
 * - Global vault graph and local N-hop neighborhood graph synced to the focused document
 * - Directive, tag, folder, stub, and orphan color/filter groups with visual distinction for
 *   `block_count == 0` stubs and zero-link orphans
 * - `Settings -> Graph` device-local preferences (`graph-settings`)
 * - Command Palette launchers (`app-graph:open-global`, `app-graph:open-local`)
 */

import {
    APP_GRAPH_PLUGIN_ID,
    APP_GRAPH_SETTINGS_SECTION_ID,
    APP_GRAPH_WINDOW_TYPE_ID,
    DEFAULT_GRAPH_PREFERENCES,
    GRAPH_STATE_SCHEMA_VERSION,
    normalizeGraphPreferences,
    readGraphPreferences,
} from "./graph_model.js";
import { createGraphSettingsController } from "./graph_settings_view.js";
import { createGraphWorkspaceController } from "./graph_view.js";

/** @type {Set<ReturnType<typeof createGraphWorkspaceController>>} */
const activeWorkspaceControllers = new Set();

export {
    APP_GRAPH_PLUGIN_ID,
    APP_GRAPH_SETTINGS_SECTION_ID,
    APP_GRAPH_WINDOW_TYPE_ID,
};

/**
 * Activates the optional Core `app-graph` plugin inside the Stratomicon Tile App Shell.
 * @param {ShellPluginContext} context Host-supplied plugin context.
 * @returns {Promise<{ dispose: () => void, trimMemory: () => void }>}
 */
export async function activate(context) {
    if (context.signal?.aborted) {
        return { dispose() {}, trimMemory() {} };
    }

    const documentObject = context.documentObject ?? globalThis.document;
    const globalObject = context.globalObject ?? globalThis;
    const shell = context.shell;

    let disposed = false;
    let preferencesGeneration = 0;
    /** @type {import("./graph_model.js").GraphPreferences} */
    let preferences = { ...DEFAULT_GRAPH_PREFERENCES };
    /** @type {Array<() => void>} */
    const disposers = [];

    const workspaceController = createGraphWorkspaceController({
        context,
        documentObject,
        getPreferences: () => preferences,
        globalObject,
        onStateChanged: () => {
            if (!disposed) {
                context.state?.markDirty();
            }
        },
    });
    activeWorkspaceControllers.add(workspaceController);

    const settingsController = createGraphSettingsController({
        documentObject,
        getPreferences: () => preferences,
        onOpenGraph: () => {
            if (!disposed) {
                shell.closeSettings();
                shell.spawnWindow(APP_GRAPH_WINDOW_TYPE_ID);
            }
        },
        onUpdatePreference: async (key, value, successMessage) => {
            if (disposed || typeof context.config?.setOption !== "function") {
                return;
            }
            preferencesGeneration += 1;
            const requestGeneration = preferencesGeneration;
            try {
                const updatedSection = await context.config.setOption(key, value, {
                    kind: "plugin",
                    name: APP_GRAPH_PLUGIN_ID,
                });
                if (disposed || requestGeneration !== preferencesGeneration) {
                    return;
                }
                if (updatedSection && typeof updatedSection === "object") {
                    preferences = normalizeGraphPreferences(updatedSection);
                } else {
                    preferences = normalizeGraphPreferences({
                        ...preferences,
                        [key]: value,
                    });
                }
                workspaceController.applyPreferences(preferences);
                settingsController.sync();
                shell.notify(successMessage, "success");
            } catch (error) {
                if (!disposed) {
                    const reason =
                        typeof error?.message === "string" && error.message.length > 0
                            ? error.message
                            : "Could not save graph preference.";
                    void context.log?.warn?.("graph.preference_save_failed", {
                        key,
                        reason,
                    });
                    settingsController.sync();
                    shell.notify(reason, "error");
                }
            }
        },
    });

    const refreshPreferences = async () => {
        if (disposed || typeof context.config?.get !== "function") {
            return;
        }
        preferencesGeneration += 1;
        const requestGeneration = preferencesGeneration;
        const loaded = await readGraphPreferences(context.config);
        if (disposed || requestGeneration !== preferencesGeneration || loaded === null) {
            return;
        }
        preferences = loaded;
        workspaceController.applyPreferences(preferences);
        settingsController.sync();
    };

    if (typeof shell.registerSettingsSection === "function") {
        disposers.push(
            shell.registerSettingsSection({
                id: APP_GRAPH_SETTINGS_SECTION_ID,
                mount: (container) => settingsController.mount(container),
                onActivate: () => {
                    void refreshPreferences();
                },
                order: 28,
                title: "Graph",
            })
        );
    }

    disposers.push(
        shell.registerWindowType({
            default: false,
            description:
                "Explore global vault links and local N-hop document neighborhoods with color and filter groups.",
            icon: "graph",
            id: APP_GRAPH_WINDOW_TYPE_ID,
            minHeight: 260,
            minWidth: 360,
            mount: (windowContext) => workspaceController.mount(windowContext),
            order: 25,
            placement: "top",
            title: "Graph",
            windowMode: "multi",
        })
    );

    if (typeof shell.registerCommand === "function") {
        disposers.push(
            shell.registerCommand({
                category: "Navigation",
                description: "Open a new Graph window showing the global vault graph.",
                icon: "graph",
                id: "app-graph:open-global",
                keywords: ["graph", "global", "links", "network", "vault"],
                run: () => {
                    shell.spawnWindow(APP_GRAPH_WINDOW_TYPE_ID, {
                        launchParams: { mode: "global" },
                    });
                },
                title: "Open global graph",
            }),
            shell.registerCommand({
                category: "Navigation",
                description:
                    "Open a new Graph window synced to the focused document's local neighborhood.",
                icon: "graph",
                id: "app-graph:open-local",
                keywords: ["graph", "local", "neighborhood", "hops", "links"],
                run: () => {
                    shell.spawnWindow(APP_GRAPH_WINDOW_TYPE_ID, {
                        launchParams: { followFocused: true, mode: "local" },
                    });
                },
                title: "Open local graph",
            })
        );
    }

    if (typeof shell.registerAction === "function") {
        disposers.push(
            shell.registerAction({
                category: "Navigation",
                contexts: ["nom-entity"],
                description: "Open a local Graph window centered on the selected document.",
                icon: "graph",
                id: "app-graph:open-entity-local-graph",
                menuGroup: "navigation",
                menuOrder: 30,
                run: (actionContext) => {
                    const entityId = actionContext?.data?.entityId;
                    if (typeof entityId !== "string" || entityId.length === 0) {
                        return;
                    }
                    shell.spawnWindow(APP_GRAPH_WINDOW_TYPE_ID, {
                        launchParams: {
                            centerEntityId: entityId,
                            followFocused: false,
                            mode: "local",
                        },
                    });
                },
                shortLabel: "Local graph",
                title: "Open local graph",
                when: (actionContext) =>
                    actionContext?.ownerPluginId !== "app-graph" &&
                    typeof actionContext?.data?.entityId === "string" &&
                    actionContext.data.entityId.length > 0,
            }),
            shell.registerAction({
                category: "Graph",
                contexts: ["graph-node"],
                icon: "file-text",
                id: "app-graph:node-open",
                menuGroup: "open",
                menuOrder: 10,
                run: (actionContext) => {
                    const entityId = actionContext?.data?.entityId;
                    if (typeof entityId === "string" && entityId.length > 0) {
                        shell.openEntity(entityId, null, { newWindow: false });
                    }
                },
                shortLabel: "Open",
                title: "Open document",
            }),
            shell.registerAction({
                category: "Graph",
                contexts: ["graph-node"],
                icon: "external-link",
                id: "app-graph:node-open-new-window",
                menuGroup: "open",
                menuOrder: 20,
                run: (actionContext) => {
                    const entityId = actionContext?.data?.entityId;
                    if (typeof entityId === "string" && entityId.length > 0) {
                        shell.openEntity(entityId, null, { newWindow: true });
                    }
                },
                shortLabel: "New window",
                title: "Open in new window",
            }),
            shell.registerAction({
                category: "Graph",
                contexts: ["graph-node"],
                icon: "graph",
                id: "app-graph:node-focus-local",
                menuGroup: "navigation",
                menuOrder: 10,
                run: (actionContext) => {
                    actionContext?.ownerData?.focusLocalOnNode?.();
                },
                shortLabel: "Focus local",
                title: "Focus local graph here",
                when: (actionContext) =>
                    typeof actionContext?.ownerData?.focusLocalOnNode === "function",
            }),
            shell.registerAction({
                category: "Graph",
                contexts: ["graph-node"],
                icon: "graph",
                id: "app-graph:node-open-local-new-window",
                menuGroup: "navigation",
                menuOrder: 20,
                run: (actionContext) => {
                    const entityId = actionContext?.data?.entityId;
                    if (typeof entityId === "string" && entityId.length > 0) {
                        shell.spawnWindow(APP_GRAPH_WINDOW_TYPE_ID, {
                            launchParams: {
                                centerEntityId: entityId,
                                followFocused: false,
                                mode: "local",
                            },
                        });
                    }
                },
                shortLabel: "Local graph",
                title: "Open local graph in new window",
            }),
            shell.registerAction({
                category: "Graph",
                contexts: ["graph-node"],
                icon: "path",
                id: "app-graph:node-path-start",
                menuGroup: "navigation",
                menuOrder: 30,
                run: (actionContext) => {
                    actionContext?.ownerData?.setPathStart?.();
                },
                shortLabel: "Path start",
                title: "Set path start",
                when: (actionContext) =>
                    typeof actionContext?.ownerData?.setPathStart === "function",
            }),
            shell.registerAction({
                category: "Graph",
                contexts: ["graph-node"],
                icon: "path",
                id: "app-graph:node-path-target",
                menuGroup: "navigation",
                menuOrder: 35,
                run: (actionContext) => {
                    actionContext?.ownerData?.setPathTarget?.();
                },
                shortLabel: "Find path",
                title: "Find path to here",
                when: (actionContext) =>
                    Boolean(actionContext?.data?.hasPathStart) &&
                    typeof actionContext?.ownerData?.setPathTarget === "function",
            }),
            shell.registerAction({
                category: "Graph",
                contexts: ["app-graph:canvas"],
                icon: "download",
                id: "app-graph:canvas-export-png",
                menuGroup: "tools",
                menuOrder: 10,
                run: (actionContext) => {
                    actionContext?.ownerData?.exportPng?.();
                },
                shortLabel: "PNG",
                title: "Export as PNG",
                when: (actionContext) =>
                    typeof actionContext?.ownerData?.exportPng === "function",
            }),
            shell.registerAction({
                category: "Graph",
                contexts: ["app-graph:canvas"],
                icon: "download",
                id: "app-graph:canvas-export-svg",
                menuGroup: "tools",
                menuOrder: 20,
                run: (actionContext) => {
                    actionContext?.ownerData?.exportSvg?.();
                },
                shortLabel: "SVG",
                title: "Export as SVG",
                when: (actionContext) =>
                    typeof actionContext?.ownerData?.exportSvg === "function",
            }),
            shell.registerAction({
                category: "Graph",
                contexts: ["graph-node"],
                icon: "bookmark",
                id: "app-graph:node-toggle-pin",
                menuGroup: "edit",
                menuOrder: 10,
                resolveLabel: (actionContext) =>
                    actionContext?.data?.pinned ? "Unpin position" : "Pin position",
                run: (actionContext) => {
                    actionContext?.ownerData?.togglePin?.();
                },
                shortLabel: "Pin",
                title: "Pin position",
                when: (actionContext) =>
                    typeof actionContext?.ownerData?.togglePin === "function",
            }),
            shell.registerAction({
                category: "Graph",
                contexts: ["graph-node"],
                icon: "link",
                id: "app-graph:node-copy-interlink",
                menuGroup: "clipboard",
                menuOrder: 10,
                run: (actionContext) => {
                    const entityId = actionContext?.data?.entityId;
                    if (typeof entityId !== "string" || entityId.length === 0) {
                        return;
                    }
                    void shell.copyText(`[[${entityId}]]`).then((copied) => {
                        if (copied) {
                            shell.notify("Copied document interlink.", "info");
                        }
                    });
                },
                shortLabel: "Copy link",
                title: "Copy interlink",
            })
        );
    }

    if (typeof context.state?.registerProvider === "function") {
        disposers.push(
            context.state.registerProvider({
                capture: () => workspaceController.captureState(),
                resetToDefault: () => workspaceController.resetState(),
                restore: (saved) => workspaceController.applySavedState(saved),
                version: GRAPH_STATE_SCHEMA_VERSION,
            })
        );
    }

    if (typeof shell.on === "function") {
        disposers.push(
            shell.on("core:entity:created", () => workspaceController.scheduleRefreshAll()),
            shell.on("core:entity:updated", () => workspaceController.scheduleRefreshAll()),
            shell.on("core:entity:deleted", () => workspaceController.scheduleRefreshAll()),
            shell.on("core:entity:moved", () => workspaceController.scheduleRefreshAll()),
            shell.on("core:folder:renamed", () => workspaceController.scheduleRefreshAll()),
            shell.on("core:folder:deleted", () => workspaceController.scheduleRefreshAll()),
            shell.on("core:index:rebuilt", () => workspaceController.scheduleRefreshAll()),
            shell.on("core:index:health_changed", () => workspaceController.scheduleRefreshAll()),
            shell.on("core:sync:completed", () => workspaceController.scheduleRefreshAll()),
            shell.on("core:resync", () => workspaceController.scheduleRefreshAll()),
            shell.on("core:vault:opened", () => workspaceController.handleVaultOpened()),
            shell.on("core:vault:closed", () => workspaceController.handleVaultClosed()),
            shell.on("shell:active-entity-changed", (entityInfo) =>
                workspaceController.handleActiveEntityChanged(entityInfo)
            ),
            shell.on("theme:changed", () => workspaceController.handleThemeChanged()),
            shell.on("core:config:changed", (envelope) => {
                if (isRelevantConfigChangeEvent(envelope)) {
                    void refreshPreferences();
                }
            })
        );
    }

    const dispose = () => {
        if (disposed) {
            return;
        }
        disposed = true;
        activeWorkspaceControllers.delete(workspaceController);
        workspaceController.dispose();
        for (const runDisposer of disposers) {
            if (typeof runDisposer === "function") {
                runDisposer();
            }
        }
        disposers.length = 0;
    };

    if (context.signal && typeof context.signal.addEventListener === "function") {
        context.signal.addEventListener("abort", dispose, { once: true });
        disposers.push(() => context.signal.removeEventListener("abort", dispose));
    }

    await refreshPreferences();
    return { dispose, trimMemory: trimPluginMemory };
}

/**
 * Tears down any residual runtime state when no `activate()` session remains active.
 */
export function disposePluginRuntime() {
    if (activeWorkspaceControllers.size > 0) {
        return;
    }
}

/**
 * Trims transient saved window snapshots held by active `app-graph` controllers.
 */
export function trimPluginMemory() {
    for (const controller of activeWorkspaceControllers) {
        controller.trimMemory();
    }
}

/**
 * Returns true when a `core:config:changed` event may affect `app-graph` preferences.
 * @param {any} envelope Raw `CoreEventEnvelope` or unwrapped payload.
 * @returns {boolean}
 */
function isRelevantConfigChangeEvent(envelope) {
    const payload =
        envelope && typeof envelope === "object" && envelope.event ? envelope.event : envelope;
    if (!payload || typeof payload !== "object") {
        return true;
    }
    const scope = payload.scope;
    if (!scope || typeof scope !== "object") {
        return true;
    }
    if (scope.kind === "plugin" && scope.name === APP_GRAPH_PLUGIN_ID) {
        return true;
    }
    return Array.isArray(payload.keys) && payload.keys.length === 0;
}
