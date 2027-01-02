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
import {
    GRAPH_DEFAULT_PRESET_SETTINGS_KEY,
    GRAPH_PRESETS_SETTINGS_KEY,
} from "./graph_presets.js";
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
    const scope =
        typeof context.ui?.dom?.createDisposableScope === "function"
            ? context.ui.dom.createDisposableScope(context.signal ?? null)
            : createFallbackDisposableScope(context.signal ?? null);
    const track = (...cleanups) => {
        for (const cleanup of cleanups) {
            scope.add(cleanup);
        }
    };

    let preferencesGeneration = 0;
    /** @type {import("./graph_model.js").GraphPreferences} */
    let preferences = { ...DEFAULT_GRAPH_PREFERENCES };

    const workspaceController = createGraphWorkspaceController({
        context,
        documentObject,
        getPreferences: () => preferences,
        globalObject,
        onStateChanged: () => {
            if (scope.isAlive()) {
                context.state?.markDirty();
            }
        },
    });
    activeWorkspaceControllers.add(workspaceController);
    scope.add(() => {
        activeWorkspaceControllers.delete(workspaceController);
        workspaceController.dispose();
    });

    const settingsController = createGraphSettingsController({
        documentObject,
        getPreferences: () => preferences,
        onOpenGraph: () => {
            if (scope.isAlive()) {
                shell.closeSettings();
                shell.spawnWindow(APP_GRAPH_WINDOW_TYPE_ID);
            }
        },
        onUpdatePreference: async (key, value, successMessage) => {
            if (!scope.isAlive() || typeof context.settings?.set !== "function") {
                return;
            }
            preferencesGeneration += 1;
            const requestGeneration = preferencesGeneration;
            try {
                const snapshot = await context.settings.set(key, value, {
                    bucket: "device",
                });
                if (!scope.isAlive() || requestGeneration !== preferencesGeneration) {
                    return;
                }
                const updatedEntries =
                    snapshot && typeof snapshot === "object"
                        ? (snapshot.effectiveEntries ?? snapshot.bucketEntries ?? null)
                        : null;
                if (updatedEntries && typeof updatedEntries === "object") {
                    preferences = normalizeGraphPreferences(updatedEntries);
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
                if (scope.isAlive()) {
                    const notifyMessage =
                        typeof error?.message === "string" && error.message.length > 0
                            ? error.message
                            : "Could not save graph preference.";
                    void Promise.resolve(
                        context.log?.warn?.(
                            "graph.preference_save_failed",
                            { code: extractSafeErrorCode(error), key },
                            "Could not save graph preference."
                        )
                    ).catch(() => {});
                    settingsController.sync();
                    shell.notify(notifyMessage, "error");
                }
            }
        },
        ui: context.ui ?? null,
    });

    const refreshPreferences = async () => {
        if (!scope.isAlive() || typeof context.settings?.get !== "function") {
            return;
        }
        preferencesGeneration += 1;
        const requestGeneration = preferencesGeneration;
        const loaded = await readGraphPreferences(context.settings);
        if (!scope.isAlive() || requestGeneration !== preferencesGeneration || loaded === null) {
            return;
        }
        preferences = loaded;
        workspaceController.applyPreferences(preferences);
        settingsController.sync();
    };

    if (typeof shell.registerSettingsSection === "function") {
        track(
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

    track(
        shell.mountWindowSlot(APP_GRAPH_WINDOW_TYPE_ID, (windowContext) =>
            workspaceController.mount(windowContext)
        )
    );

    if (typeof shell.registerCommand === "function") {
        track(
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
        track(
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
        track(
            context.state.registerProvider({
                capture: () => workspaceController.captureState(),
                resetToDefault: () => workspaceController.resetState(),
                restore: (saved) => workspaceController.applySavedState(saved),
                version: GRAPH_STATE_SCHEMA_VERSION,
            })
        );
    }

    if (typeof context.settings?.watch === "function") {
        track(
            context.settings.watch(() => {
                if (scope.isAlive()) {
                    void refreshPreferences();
                }
            }),
            context.settings.watch(
                () => {
                    if (scope.isAlive()) {
                        void workspaceController.refreshPresets({ ignoreWhileSaving: true });
                    }
                },
                {
                    bucket: "vault_shared",
                    keys: [GRAPH_PRESETS_SETTINGS_KEY, GRAPH_DEFAULT_PRESET_SETTINGS_KEY],
                }
            )
        );
    } else if (typeof shell.on === "function") {
        track(
            shell.on("core:settings:changed", (envelope) => {
                if (isRelevantSettingsChangeEvent(envelope)) {
                    void refreshPreferences();
                    if (isRelevantPresetsChangeEvent(envelope)) {
                        void workspaceController.refreshPresets({ ignoreWhileSaving: true });
                    }
                }
            })
        );
    }

    if (typeof shell.on === "function") {
        track(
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
            shell.on("theme:changed", () => workspaceController.handleThemeChanged())
        );
    }

    await Promise.all([refreshPreferences(), workspaceController.refreshPresets()]);
    return { dispose: () => scope.dispose(), trimMemory: trimPluginMemory };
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
 * Minimal fallback disposable scope when a bare unit test harness omits `context.ui.dom`.
 * @param {AbortSignal | null | undefined} parentSignal Optional parent lifecycle signal.
 */
function createFallbackDisposableScope(parentSignal) {
    /** @type {Set<() => void>} */
    const cleanups = new Set();
    let disposed = Boolean(parentSignal?.aborted);
    const dispose = () => {
        if (disposed) {
            return;
        }
        disposed = true;
        for (const cleanup of [...cleanups].reverse()) {
            cleanup();
        }
        cleanups.clear();
    };
    if (!disposed && typeof parentSignal?.addEventListener === "function") {
        parentSignal.addEventListener("abort", dispose, { once: true });
        cleanups.add(() => parentSignal.removeEventListener("abort", dispose));
    }
    return {
        add(cleanup) {
            if (typeof cleanup !== "function") {
                return () => {};
            }
            if (disposed) {
                cleanup();
                return () => {};
            }
            cleanups.add(cleanup);
            return () => {
                if (cleanups.delete(cleanup)) {
                    cleanup();
                }
            };
        },
        dispose,
        isAlive: () => !disposed,
    };
}

/**
 * Extracts a safe sanitized error code token without exposing raw OS paths or error text.
 * @param {unknown} error Caught error object.
 * @returns {string}
 */
function extractSafeErrorCode(error) {
    if (error && typeof error === "object") {
        const candidate = /** @type {{ code?: unknown, name?: unknown }} */ (error);
        if (typeof candidate.code === "string" && candidate.code.trim().length > 0) {
            return candidate.code.trim().slice(0, 64);
        }
        if (typeof candidate.name === "string" && candidate.name.trim().length > 0) {
            return candidate.name.trim().slice(0, 64);
        }
    }
    return "unknown";
}

/**
 * Returns true when a `core:settings:changed` event may affect `vault_shared` graph presets.
 * @param {any} envelope Raw `CoreEventEnvelope` or unwrapped payload.
 * @returns {boolean}
 */
function isRelevantPresetsChangeEvent(envelope) {
    const payload =
        envelope && typeof envelope === "object" && envelope.event ? envelope.event : envelope;
    if (!payload || typeof payload !== "object") {
        return true;
    }
    if (typeof payload.bucket === "string" && payload.bucket !== "vault_shared") {
        return false;
    }
    if (Array.isArray(payload.keys) && payload.keys.length > 0) {
        return (
            payload.keys.includes(GRAPH_PRESETS_SETTINGS_KEY) ||
            payload.keys.includes(GRAPH_DEFAULT_PRESET_SETTINGS_KEY)
        );
    }
    return true;
}

/**
 * Returns true when a `core:settings:changed` event may affect `app-graph` preferences.
 * @param {any} envelope Raw `CoreEventEnvelope` or unwrapped payload.
 * @returns {boolean}
 */
function isRelevantSettingsChangeEvent(envelope) {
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
