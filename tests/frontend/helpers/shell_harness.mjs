// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Shared App Shell test harness builders for skeleton transport and empty vault statistics.
 */

/**
 * Creates a zeroed IndexStats fixture matching the CoreApi DTO contract.
 * @returns {{ blockCount: number, brokenLinkCount: number, entityCount: number, entityCountsByDirective: Record<string, number>, linkCount: number }}
 */
export function createEmptyVaultStats() {
    return {
        blockCount: 0,
        brokenLinkCount: 0,
        entityCount: 0,
        entityCountsByDirective: {},
        linkCount: 0,
    };
}

/**
 * Creates a mock skeleton transport suitable for App Shell framework, plugin, and vault tests.
 * @param {object} [overrides] Optional method or property overrides merged into the transport.
 * @returns {object}
 */
export function createSkeletonTransport(overrides = {}) {
    const windowCalls = [];
    const configWrites = [];
    const appConfig = {
        left_panel_open: true,
        restore_workspace_state: true,
        right_panel_open: true,
        window_frame: "custom",
    };
    const workspaceStateByVault = new Map();
    const restoreEnabledByVault = new Map();
    let activeVaultPath = "/tmp/demo-vault";
    let vaultEpoch = 1;
    let windowState = {
        available: true,
        decorated: false,
        frameMode: "custom",
        maximized: false,
        platform: "linux",
    };

    const getVaultRestoreEnabled = (vaultPath) => {
        if (restoreEnabledByVault.has(vaultPath)) {
            return Boolean(restoreEnabledByVault.get(vaultPath));
        }
        return appConfig.restore_workspace_state !== false;
    };

    const ensureVaultStateRecord = (vaultPath) => {
        if (!workspaceStateByVault.has(vaultPath)) {
            workspaceStateByVault.set(vaultPath, { plugins: {}, shell: null });
        }
        return workspaceStateByVault.get(vaultPath);
    };

    return {
        appConfig,
        configWrites,
        kind: "tauri",
        windowCalls,
        workspaceStateByVault,
        async clearWorkspaceState() {
            workspaceStateByVault.delete(activeVaultPath);
            return { saved: true };
        },
        async closeWindow() {
            windowCalls.push("close");
            return null;
        },
        async getActiveSchema() {
            return {
                blockRules: [],
                entityRules: [],
                rulesets: [],
                subBlockRules: [],
            };
        },
        async getConfig() {
            return {
                configPath: "/tmp/config.nom",
                modules: {
                    app: {
                        ...appConfig,
                        restore_workspace_state: getVaultRestoreEnabled(activeVaultPath),
                        window_frame: windowState.frameMode,
                    },
                    global: { theme: "dark" },
                    server: {
                        auto_start: false,
                        bind_address: "127.0.0.1:3847",
                        mcp_enabled: true,
                    },
                },
                plugins: {},
                rawNom: "",
            };
        },
        async getRuntimeStatus() {
            return {
                applicationName: "Stratomicon",
                coreVersion: "0.1.0",
                health: "ready",
                mode: "local_vault",
                vaultEpoch,
                vaultPath: activeVaultPath,
            };
        },
        async getServerStatus() {
            return {
                autoStart: false,
                bindAddress: "127.0.0.1:3847",
                listenAddress: null,
                mcpEnabled: true,
                mcpUrl: null,
                mode: "embedded",
                state: "stopped",
            };
        },
        async getWindowState() {
            return { ...windowState };
        },
        async getWorkspaceState() {
            const enabled = getVaultRestoreEnabled(activeVaultPath);
            if (!enabled) {
                return {
                    enabled: false,
                    plugins: {},
                    shell: null,
                    vaultEpoch,
                    vaultId: activeVaultPath,
                };
            }
            const record = workspaceStateByVault.get(activeVaultPath) ?? {
                plugins: {},
                shell: null,
            };
            return {
                enabled: true,
                plugins: JSON.parse(JSON.stringify(record.plugins)),
                shell: record.shell ? JSON.parse(JSON.stringify(record.shell)) : null,
                vaultEpoch,
                vaultId: activeVaultPath,
            };
        },
        async listPlugins() {
            return [];
        },
        async minimizeWindow() {
            windowCalls.push("minimize");
            return null;
        },
        async openVault(rawPath) {
            activeVaultPath = rawPath ?? "/tmp/demo-vault";
            vaultEpoch += 1;
            return {
                entities: [],
                files: [],
                folders: [],
                stats: createEmptyVaultStats(),
                vaultPath: activeVaultPath,
            };
        },
        async pluginClearWorkspaceState(pluginId, expectedVaultEpoch = null) {
            if (expectedVaultEpoch !== null && expectedVaultEpoch !== vaultEpoch) {
                const error = new Error("Active vault changed before workspace state could be saved.");
                error.code = "stale_vault_epoch";
                throw error;
            }
            const record = workspaceStateByVault.get(activeVaultPath);
            if (record && Object.hasOwn(record.plugins, pluginId)) {
                delete record.plugins[pluginId];
            }
            return { saved: true };
        },
        async pluginGetWorkspaceState(pluginId) {
            if (!getVaultRestoreEnabled(activeVaultPath)) {
                return null;
            }
            const record = workspaceStateByVault.get(activeVaultPath);
            const entry = record?.plugins?.[pluginId] ?? null;
            return entry ? JSON.parse(JSON.stringify(entry)) : null;
        },
        async pluginSaveWorkspaceState(pluginId, version, data, expectedVaultEpoch = null) {
            if (expectedVaultEpoch !== null && expectedVaultEpoch !== vaultEpoch) {
                const error = new Error("Active vault changed before workspace state could be saved.");
                error.code = "stale_vault_epoch";
                throw error;
            }
            if (!getVaultRestoreEnabled(activeVaultPath)) {
                return { saved: false };
            }
            const record = ensureVaultStateRecord(activeVaultPath);
            record.plugins[pluginId] = {
                data: JSON.parse(JSON.stringify(data)),
                updatedUtc: "2026-12-21T00:00:00Z",
                version,
            };
            return { saved: true };
        },
        async rebuildIndex() {
            return createEmptyVaultStats();
        },
        resolvePluginAssetUrl(pluginId, assetPath) {
            return `mock-plugin://${pluginId}/${assetPath}`;
        },
        async saveShellWorkspaceState(version, data, expectedVaultEpoch = null) {
            if (expectedVaultEpoch !== null && expectedVaultEpoch !== vaultEpoch) {
                const error = new Error("Active vault changed before workspace state could be saved.");
                error.code = "stale_vault_epoch";
                throw error;
            }
            if (!getVaultRestoreEnabled(activeVaultPath)) {
                return { saved: false };
            }
            const record = ensureVaultStateRecord(activeVaultPath);
            record.shell = {
                data: JSON.parse(JSON.stringify(data)),
                updatedUtc: "2026-12-21T00:00:00Z",
                version,
            };
            return { saved: true };
        },
        async saveWorkspaceStateBatch(update) {
            const expectedEpoch = update?.expectedVaultEpoch ?? null;
            if (expectedEpoch !== null && expectedEpoch !== vaultEpoch) {
                const error = new Error("Active vault changed before workspace state could be saved.");
                error.code = "stale_vault_epoch";
                throw error;
            }
            if (!getVaultRestoreEnabled(activeVaultPath)) {
                return { saved: false };
            }
            const record = ensureVaultStateRecord(activeVaultPath);
            if (update?.shell) {
                record.shell = {
                    data: JSON.parse(JSON.stringify(update.shell.data)),
                    updatedUtc: "2026-12-21T00:00:00Z",
                    version: update.shell.version,
                };
            }
            if (update?.plugins) {
                for (const [pluginId, payload] of Object.entries(update.plugins)) {
                    if (payload === null) {
                        delete record.plugins[pluginId];
                    } else {
                        record.plugins[pluginId] = {
                            data: JSON.parse(JSON.stringify(payload.data)),
                            updatedUtc: "2026-12-21T00:00:00Z",
                            version: payload.version,
                        };
                    }
                }
            }
            return { saved: true };
        },
        async setConfigOption(scope, key, value) {
            configWrites.push({ key, scope, value });
            if (scope.kind === "module" && scope.name === "app") {
                appConfig[key] = value;
                if (key === "restore_workspace_state") {
                    restoreEnabledByVault.set(activeVaultPath, Boolean(value));
                    if (!value) {
                        workspaceStateByVault.delete(activeVaultPath);
                    }
                }
                if (key === "window_frame") {
                    windowState = {
                        ...windowState,
                        decorated: value === "native",
                        frameMode: value === "native" ? "native" : "custom",
                    };
                }
            }
            return this.getConfig();
        },
        async startWindowDragging() {
            windowCalls.push("drag");
            return null;
        },
        async toggleMaximizeWindow() {
            windowCalls.push("toggle_maximize");
            windowState = { ...windowState, maximized: !windowState.maximized };
            return { ...windowState };
        },
        ...overrides,
    };
}
