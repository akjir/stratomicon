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
        right_panel_open: true,
        window_frame: "custom",
    };
    let windowState = {
        available: true,
        decorated: false,
        frameMode: "custom",
        maximized: false,
        platform: "linux",
    };

    return {
        appConfig,
        configWrites,
        kind: "tauri",
        windowCalls,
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
                    app: { ...appConfig, window_frame: windowState.frameMode },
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
                vaultPath: "/tmp/demo-vault",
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
        async listPlugins() {
            return [];
        },
        async minimizeWindow() {
            windowCalls.push("minimize");
            return null;
        },
        async openVault(rawPath) {
            return {
                entities: [],
                files: [],
                folders: [],
                stats: createEmptyVaultStats(),
                vaultPath: rawPath ?? "/tmp/demo-vault",
            };
        },
        async rebuildIndex() {
            return createEmptyVaultStats();
        },
        resolvePluginAssetUrl(pluginId, assetPath) {
            return `mock-plugin://${pluginId}/${assetPath}`;
        },
        async setConfigOption(scope, key, value) {
            configWrites.push({ key, scope, value });
            if (scope.kind === "module" && scope.name === "app") {
                appConfig[key] = value;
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
