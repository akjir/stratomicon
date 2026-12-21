// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Core `app-log` diagnostic log viewer plugin for Stratomicon.
 *
 * Renders a bottom ribbon button directly above the Vault switcher when `logging.enabled` is true,
 * and opens a diagnostic console inside the central Viewport with metadata,
 * level/subsystem/plugin filters, search, clipboard copy, auto-follow scroll, and log clearing.
 */

import {
    createDiagnosticsSettingsController,
    normalizeLoggingConfig,
} from "./log_settings_view.js";
import {
    createLogViewerController,
    formatLogError,
} from "./log_viewer.js";

const LOG_REFRESH_DEBOUNCE_MS = 80;
const POLL_INTERVAL_MS = 2000;
const VIEWPORT_ID = "app-log:log-viewer";

/**
 * @typedef {{
 *   applyLoggingConfigSection: (loggingSection: Record<string, unknown> | null | undefined) => void,
 *   applyLoggingEnabledState: (nextEnabled: boolean) => void,
 *   clearLogRefreshTimer: () => void,
 *   readLoggingConfigSection: () => Promise<Record<string, unknown> | null>,
 *   refreshSettingsStatus: () => Promise<void>,
 *   refreshSnapshot: (refreshOptions?: { silent?: boolean }) => Promise<LogSnapshot | null>,
 *   scheduleLogRefresh: () => void,
 *   syncKnownPlugins: () => Promise<void>,
 *   viewerController: { isMounted: () => boolean, render: () => void },
 * }} AppLogEventHandlers
 */

/**
 * Activates the core `app-log` plugin inside the Stratomicon App Shell.
 * @param {ShellPluginContext} context Host-supplied plugin context.
 * @returns {Promise<{ dispose: () => void }>}
 */
export async function activate(context) {
    const documentObject = context.documentObject ?? globalThis.document;
    const globalObject = context.globalObject ?? globalThis;
    const shell = context.shell;
    const transport = context.transport;
    const pluginId = context.plugin?.id ?? "app-log";

    const disposers = [];
    const state = {
        loggingConfiguration: {
            enabled: false,
            includePlugins: true,
            level: "info",
        },
        loggingEnabled: false,
        pollTimerId: null,
        refreshTimerId: null,
        ribbonDisposer: null,
        snapshot: null,
    };

    const syncKnownPlugins = async () => {
        if (typeof transport?.listPlugins !== "function") {
            return;
        }
        try {
            const descriptors = await transport.listPlugins();
            const pluginIds = [];
            for (const descriptor of descriptors ?? []) {
                if (typeof descriptor?.id === "string" && descriptor.id.length > 0) {
                    pluginIds.push(descriptor.id);
                }
            }
            viewerController.registerPluginIds(pluginIds);
        } catch {
            // Preserve previously discovered plugin filter list on transient errors.
        }
    };

    const clearLogRefreshTimer = () => {
        if (state.refreshTimerId !== null) {
            clearTimeout(state.refreshTimerId);
            state.refreshTimerId = null;
        }
    };

    const scheduleLogRefresh = () => {
        if (!viewerController.isMounted() || !state.loggingEnabled) {
            return;
        }
        if (state.refreshTimerId !== null) {
            return;
        }
        state.refreshTimerId = setTimeout(() => {
            state.refreshTimerId = null;
            if (viewerController.isMounted() && state.loggingEnabled) {
                void refreshSnapshot({ silent: true });
            }
        }, LOG_REFRESH_DEBOUNCE_MS);
    };

    const stopPolling = () => {
        if (state.pollTimerId !== null) {
            clearInterval(state.pollTimerId);
            state.pollTimerId = null;
        }
    };

    const startPolling = () => {
        stopPolling();
        if (!viewerController.isMounted() || !state.loggingEnabled) {
            return;
        }
        if (transport?.hasEventStream) {
            return;
        }
        if (typeof globalObject.setInterval === "function") {
            state.pollTimerId = globalObject.setInterval(() => {
                void refreshSnapshot({ silent: true });
            }, POLL_INTERVAL_MS);
        }
    };

    const unmountRibbonAction = () => {
        if (typeof state.ribbonDisposer === "function") {
            state.ribbonDisposer();
            state.ribbonDisposer = null;
        }
    };

    const ensureRibbonAction = () => {
        if (!state.loggingEnabled) {
            unmountRibbonAction();
            return;
        }
        if (state.ribbonDisposer !== null) {
            return;
        }
        if (typeof shell.registerRibbonAction === "function") {
            state.ribbonDisposer = shell.registerRibbonAction({
                elementId: "ribbon-log-button",
                icon: "logs",
                id: "app-log:logs",
                isActive: () => shell.getActiveViewportId() === VIEWPORT_ID,
                onClick: () => {
                    shell.activateViewport(VIEWPORT_ID);
                },
                order: 10,
                placement: "bottom",
                title: "Diagnostic logs",
                tooltip: "Diagnostic logs",
            });
        }
    };

    const applyLoggingEnabledState = (nextEnabled) => {
        const normalized = Boolean(nextEnabled);
        state.loggingEnabled = normalized;
        state.loggingConfiguration.enabled = normalized;
        ensureRibbonAction();
        settingsController.sync();
        if (!normalized) {
            stopPolling();
            if (
                shell.getActiveViewportId() === VIEWPORT_ID &&
                typeof shell.activateDefaultViewport === "function"
            ) {
                shell.activateDefaultViewport(VIEWPORT_ID);
            }
        } else if (viewerController.isMounted()) {
            startPolling();
            void refreshSnapshot({ silent: true });
        }
    };

    const applyLoggingConfigSection = (loggingSection) => {
        state.loggingConfiguration = normalizeLoggingConfig(loggingSection);
        applyLoggingEnabledState(state.loggingConfiguration.enabled);
    };

    const readLoggingConfigSection = async () => {
        try {
            const loggingSection = await context.config.get({ kind: "module", name: "logging" });
            return /** @type {Record<string, unknown> | null} */ (loggingSection ?? null);
        } catch {
            return null;
        }
    };

    const refreshSnapshot = async (refreshOptions = {}) => {
        if (typeof transport?.pluginGetLogs !== "function") {
            return null;
        }
        try {
            const snapshot = await transport.pluginGetLogs(pluginId);
            const changed =
                state.snapshot === null ||
                state.snapshot.revision !== snapshot.revision ||
                state.snapshot.lines.length !== snapshot.lines.length;
            state.snapshot = snapshot;
            viewerController.registerPluginIds(snapshot.pluginSources ?? []);
            if (changed || !refreshOptions.silent) {
                viewerController.render();
            }
            settingsController.sync();
            return snapshot;
        } catch (error) {
            if (!refreshOptions.silent) {
                shell.setStatus(formatLogError(error), "error");
            }
            return null;
        }
    };

    const refreshSettingsStatus = async () => {
        const section = await readLoggingConfigSection();
        if (section !== null) {
            applyLoggingConfigSection(section);
        }
        await refreshSnapshot({ silent: true });
        settingsController.sync();
    };

    const handleUpdateLoggingOption = async (key, value, successMessage) => {
        if (typeof context.config?.setOption !== "function") {
            return;
        }
        try {
            const updatedSection = await context.config.setOption(key, value, {
                kind: "module",
                name: "logging",
            });
            applyLoggingConfigSection(updatedSection);
            await refreshSnapshot({ silent: true });
            settingsController.sync();
            if (typeof shell.emit === "function") {
                shell.emit("logging:changed", { ...state.loggingConfiguration });
            }
            shell.setStatus(successMessage, "success");
        } catch (error) {
            shell.setStatus(formatLogError(error), "error");
            await refreshSettingsStatus();
        }
    };

    const handleClearLogs = async () => {
        if (typeof transport?.pluginClearLogs !== "function") {
            return;
        }
        try {
            state.snapshot = await transport.pluginClearLogs(pluginId);
            viewerController.render();
            shell.setStatus("Cleared diagnostic log buffer and local log files.", "success");
        } catch (error) {
            shell.setStatus(formatLogError(error), "error");
        }
    };

    const settingsController = createDiagnosticsSettingsController({
        documentObject,
        getLoggingConfiguration: () => state.loggingConfiguration,
        getSnapshot: () => state.snapshot,
        onOpenLogs: () => {
            if (typeof shell.closeSettings === "function") {
                shell.closeSettings();
            }
            shell.activateViewport(VIEWPORT_ID);
        },
        onUpdateOption: handleUpdateLoggingOption,
    });

    const viewerController = createLogViewerController({
        documentObject,
        getSnapshot: () => state.snapshot,
        globalObject,
        onClearLogs: handleClearLogs,
        onMounted: () => {
            void syncKnownPlugins().then(() => refreshSnapshot({ silent: true }));
            startPolling();
        },
        onRefresh: () => {
            void syncKnownPlugins().then(() => refreshSnapshot({ silent: false }));
        },
        onStateChanged: () => {
            context.state?.markDirty();
        },
        onUnmounted: () => {
            clearLogRefreshTimer();
            stopPolling();
        },
        shell,
    });

    if (typeof shell.registerSettingsSection === "function") {
        disposers.push(
            shell.registerSettingsSection({
                id: "diagnostics",
                mount: settingsController.mount,
                onActivate: () => {
                    void refreshSettingsStatus();
                },
                order: 10,
                paneElementId: "settings-pane-diagnostics",
                tabElementId: "settings-tab-diagnostics",
                title: "Diagnostics",
            })
        );
    }

    disposers.push(
        shell.registerViewport({
            canRestore: () => state.loggingEnabled,
            default: false,
            id: VIEWPORT_ID,
            mount: ({ container }) => viewerController.mount(container),
            order: 90,
            splittable: false,
            tabs: false,
            title: "Diagnostic logs",
        })
    );

    if (typeof context.state?.registerProvider === "function") {
        disposers.push(
            context.state.registerProvider({
                capture: () => viewerController.getFilterState(),
                resetToDefault: () => viewerController.resetFilterState(),
                restore: (saved) => viewerController.applyFilterState(saved),
                version: 1,
            })
        );
    }

    const eventHandlers = {
        applyLoggingConfigSection,
        applyLoggingEnabledState,
        clearLogRefreshTimer,
        readLoggingConfigSection,
        refreshSettingsStatus,
        refreshSnapshot,
        scheduleLogRefresh,
        syncKnownPlugins,
        viewerController,
    };
    registerShellEventListeners(shell, disposers, eventHandlers);
    registerCoreEventListeners(shell, disposers, eventHandlers);

    await syncKnownPlugins();
    const initialLoggingSection = await readLoggingConfigSection();
    applyLoggingConfigSection(initialLoggingSection);

    return {
        dispose() {
            clearLogRefreshTimer();
            stopPolling();
            unmountRibbonAction();
            for (const dispose of disposers) {
                if (typeof dispose === "function") {
                    dispose();
                }
            }
            disposers.length = 0;
        },
    };
}

/**
 * Subscribes `app-log` to reactive `core:*` event stream notifications.
 * @param {ShellPluginApi} shell Host shell API.
 * @param {Array<() => void>} disposers Disposer collection.
 * @param {AppLogEventHandlers} handlers Plugin coordination callbacks.
 */
function registerCoreEventListeners(shell, disposers, handlers) {
    const refreshMountedAfterClear = () => {
        handlers.clearLogRefreshTimer();
        if (handlers.viewerController.isMounted()) {
            void handlers.refreshSnapshot({ silent: true });
        }
    };

    disposers.push(
        shell.on("core:logs:updated", () => {
            handlers.scheduleLogRefresh();
        }),
        shell.on("core:logs:cleared", refreshMountedAfterClear),
        shell.on("core:config:changed", (envelope) => {
            const scopeName = envelope?.event?.scope?.name ?? null;
            if (scopeName === null || scopeName === "logging") {
                void handlers.refreshSettingsStatus();
            }
        }),
        shell.on("core:plugins:changed", () => {
            void handlers.syncKnownPlugins().then(() => {
                if (handlers.viewerController.isMounted()) {
                    handlers.viewerController.render();
                }
            });
        }),
        shell.on("core:vault:closed", refreshMountedAfterClear),
        shell.on("core:resync", () => {
            void handlers.syncKnownPlugins().then(() => handlers.refreshSettingsStatus());
        })
    );
}

/**
 * Subscribes `app-log` to local shell UI lifecycle and config notifications.
 * @param {ShellPluginApi} shell Host shell API.
 * @param {Array<() => void>} disposers Disposer collection.
 * @param {AppLogEventHandlers} handlers Plugin coordination callbacks.
 */
function registerShellEventListeners(shell, disposers, handlers) {
    disposers.push(
        shell.on("config:changed", (payload) => {
            const loggingSection = payload?.modules?.logging;
            if (loggingSection && typeof loggingSection === "object") {
                handlers.applyLoggingConfigSection(loggingSection);
            }
            if (handlers.viewerController.isMounted()) {
                void handlers.refreshSnapshot({ silent: true });
            }
        }),
        shell.on("logging:changed", (payload) => {
            if (typeof payload?.enabled === "boolean") {
                handlers.applyLoggingEnabledState(payload.enabled);
            }
            if (handlers.viewerController.isMounted()) {
                void handlers.refreshSnapshot({ silent: true });
            }
        }),
        shell.on("plugins:changed", () => {
            void handlers.syncKnownPlugins().then(() => {
                if (handlers.viewerController.isMounted()) {
                    handlers.viewerController.render();
                }
            });
        }),
        shell.on("vault:opened", () => {
            void Promise.all([
                handlers.syncKnownPlugins(),
                handlers.readLoggingConfigSection(),
            ]).then(([, section]) => {
                if (section !== null) {
                    handlers.applyLoggingConfigSection(section);
                }
                if (handlers.viewerController.isMounted()) {
                    void handlers.refreshSnapshot({ silent: true });
                }
            });
        })
    );
}
