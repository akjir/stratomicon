// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Shared App Shell test harness builders for skeleton transport, leak-safe timers, and empty vault statistics.
 */

/**
 * Creates unref'd `setTimeout`/`setInterval` wrappers tracked for deterministic test teardown.
 * Prevents failed assertions from leaving active Node timers that hang `node --test`.
 * @param {{ after?: (callback: () => void) => void }} [testContext] Optional `node:test` context.
 * @returns {{
 *   clearInterval: (handle: any) => void,
 *   clearTimeout: (handle: any) => void,
 *   dispose: () => void,
 *   setInterval: (...args: any[]) => any,
 *   setTimeout: (...args: any[]) => any,
 * }}
 */
export function createSafeTestTimers(testContext) {
    const activeTimeouts = new Set();
    const activeIntervals = new Set();

    const safeSetTimeout = (callback, delayMs, ...args) => {
        const handle = setTimeout(
            (...innerArgs) => {
                activeTimeouts.delete(handle);
                callback(...innerArgs);
            },
            delayMs,
            ...args
        );
        handle?.unref?.();
        activeTimeouts.add(handle);
        return handle;
    };

    const safeClearTimeout = (handle) => {
        activeTimeouts.delete(handle);
        clearTimeout(handle);
    };

    const safeSetInterval = (callback, delayMs, ...args) => {
        const handle = setInterval(callback, delayMs, ...args);
        handle?.unref?.();
        activeIntervals.add(handle);
        return handle;
    };

    const safeClearInterval = (handle) => {
        activeIntervals.delete(handle);
        clearInterval(handle);
    };

    const dispose = () => {
        for (const handle of activeTimeouts) {
            clearTimeout(handle);
        }
        activeTimeouts.clear();
        for (const handle of activeIntervals) {
            clearInterval(handle);
        }
        activeIntervals.clear();
    };

    if (typeof testContext?.after === "function") {
        testContext.after(dispose);
    }

    return {
        clearInterval: safeClearInterval,
        clearTimeout: safeClearTimeout,
        dispose,
        setInterval: safeSetInterval,
        setTimeout: safeSetTimeout,
    };
}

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
 * Builds a canonical three-tier `SettingsSnapshotDto` fixture for frontend shell tests.
 * @param {{
 *   device?: { global?: Record<string, Record<string, any>>, plugins?: Record<string, Record<string, any>> },
 *   devicePath?: string | null,
 *   effective?: { global?: Record<string, Record<string, any>>, plugins?: Record<string, Record<string, any>> },
 *   vaultLocal?: { global?: Record<string, Record<string, any>>, plugins?: Record<string, Record<string, any>> } | null,
 *   vaultLocalPath?: string | null,
 *   vaultShared?: { global?: Record<string, Record<string, any>>, plugins?: Record<string, Record<string, any>> } | null,
 *   vaultSharedPath?: string | null,
 *   vaultSharedWarning?: string | null,
 * }} [overrides] Optional tier overrides.
 * @returns {object}
 */
export function createFakeSettingsSnapshot(overrides = {}) {
    const device = {
        global: structuredClone(overrides.device?.global ?? {}),
        plugins: structuredClone(overrides.device?.plugins ?? {}),
    };
    const vaultShared =
        overrides.vaultShared === null
            ? null
            : {
                  global: structuredClone(overrides.vaultShared?.global ?? {}),
                  plugins: structuredClone(overrides.vaultShared?.plugins ?? {}),
              };
    const vaultLocal =
        overrides.vaultLocal === null
            ? null
            : {
                  global: structuredClone(overrides.vaultLocal?.global ?? {}),
                  plugins: structuredClone(overrides.vaultLocal?.plugins ?? {}),
              };
    const effective = overrides.effective
        ? {
              global: structuredClone(overrides.effective.global ?? {}),
              plugins: structuredClone(overrides.effective.plugins ?? {}),
          }
        : mergeSettingsLayers(device, vaultShared, vaultLocal);
    return {
        device,
        devicePath: overrides.devicePath !== undefined ? overrides.devicePath : "/tmp/settings.json",
        effective,
        vaultLocal,
        vaultLocalPath:
            overrides.vaultLocalPath !== undefined
                ? overrides.vaultLocalPath
                : vaultLocal !== null
                  ? "/tmp/vault-local/settings.json"
                  : null,
        vaultShared,
        vaultSharedPath:
            overrides.vaultSharedPath !== undefined
                ? overrides.vaultSharedPath
                : vaultShared !== null
                  ? "/tmp/demo-vault/.stratomicon/config.nom"
                  : null,
        vaultSharedWarning: overrides.vaultSharedWarning ?? null,
    };
}

function mergeSettingsLayers(...layers) {
    /** @type {{ global: Record<string, Record<string, any>>, plugins: Record<string, Record<string, any>> }} */
    const merged = { global: {}, plugins: {} };
    for (const layer of layers) {
        if (!layer || typeof layer !== "object") {
            continue;
        }
        for (const kindKey of ["global", "plugins"]) {
            const scopes = layer[kindKey];
            if (!scopes || typeof scopes !== "object") {
                continue;
            }
            for (const [scopeName, entries] of Object.entries(scopes)) {
                merged[kindKey][scopeName] = {
                    ...(merged[kindKey][scopeName] ?? {}),
                    ...structuredClone(entries ?? {}),
                };
            }
        }
    }
    return merged;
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
        restore_workspace_state: true,
        window_frame: "custom",
        window_header_mode: "pinned",
        window_hover_focus: false,
    };
    const deviceGlobal = {
        global: { theme: "dark" },
        server: {
            auto_start: false,
            bind_address: "127.0.0.1:3847",
            mcp_enabled: true,
        },
    };
    const devicePlugins = {};
    const vaultLocalByVault = new Map();
    const vaultSharedByVault = new Map();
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

    const ensureVaultBucket = (storeMap, vaultPath) => {
        if (!storeMap.has(vaultPath)) {
            storeMap.set(vaultPath, { global: {}, plugins: {} });
        }
        return storeMap.get(vaultPath);
    };

    const buildDeviceTier = () => ({
        global: {
            ...structuredClone(deviceGlobal),
            app: {
                ...structuredClone(appConfig),
                restore_workspace_state: getVaultRestoreEnabled(activeVaultPath),
                window_frame: windowState.frameMode,
            },
        },
        plugins: structuredClone(devicePlugins),
    });

    const getBucketLayer = (bucket) => {
        if (bucket === "vault_local") {
            return ensureVaultBucket(vaultLocalByVault, activeVaultPath);
        }
        if (bucket === "vault_shared") {
            return ensureVaultBucket(vaultSharedByVault, activeVaultPath);
        }
        return { global: deviceGlobal, plugins: devicePlugins };
    };

    const readEffectiveScopeEntries = (scope) => {
        const snapshot = buildSettingsSnapshot();
        const kindKey = scope?.kind === "plugin" ? "plugins" : "global";
        return structuredClone(snapshot.effective[kindKey]?.[scope?.name] ?? {});
    };

    const readBucketScopeEntries = (scope, bucket) => {
        const snapshot = buildSettingsSnapshot();
        const layer =
            bucket === "vault_local"
                ? snapshot.vaultLocal
                : bucket === "vault_shared"
                  ? snapshot.vaultShared
                  : snapshot.device;
        const kindKey = scope?.kind === "plugin" ? "plugins" : "global";
        return structuredClone(layer?.[kindKey]?.[scope?.name] ?? {});
    };

    const buildSettingsSnapshot = () => {
        const device = buildDeviceTier();
        const vaultLocal = activeVaultPath
            ? structuredClone(ensureVaultBucket(vaultLocalByVault, activeVaultPath))
            : null;
        const vaultShared = activeVaultPath
            ? structuredClone(ensureVaultBucket(vaultSharedByVault, activeVaultPath))
            : null;
        if (vaultLocal !== null && restoreEnabledByVault.has(activeVaultPath)) {
            vaultLocal.global.app = {
                ...(vaultLocal.global.app ?? {}),
                restore_workspace_state: Boolean(restoreEnabledByVault.get(activeVaultPath)),
            };
        }
        return {
            device,
            devicePath: "/tmp/settings.json",
            effective: mergeSettingsLayers(device, vaultShared, vaultLocal),
            vaultLocal,
            vaultLocalPath: activeVaultPath ? "/tmp/vault-local/settings.json" : null,
            vaultShared,
            vaultSharedPath: activeVaultPath ? `${activeVaultPath}/.stratomicon/config.nom` : null,
            vaultSharedWarning: null,
        };
    };

    const applyScopeMutation = (scope, key, value, bucket, remove = false) => {
        const targetBucket = bucket || "device";
        if (scope?.kind === "global" && scope.name === "app") {
            if (remove) {
                delete appConfig[key];
            } else {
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
        }
        const layer = getBucketLayer(targetBucket);
        const kindKey = scope?.kind === "plugin" ? "plugins" : "global";
        const scopeName = String(scope?.name ?? "");
        if (!layer[kindKey][scopeName]) {
            layer[kindKey][scopeName] = {};
        }
        if (remove) {
            delete layer[kindKey][scopeName][key];
        } else {
            layer[kindKey][scopeName][key] = structuredClone(value);
        }
    };

    return {
        appConfig,
        configWrites,
        kind: "tauri",
        settingsWrites: configWrites,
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
        async getSettings() {
            return buildSettingsSnapshot();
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
        async pluginSettingsGet(request) {
            return this.settingsGet({
                key: request?.key ?? null,
                scope: request?.scope ?? { kind: "plugin", name: request?.pluginId ?? "" },
                view: request?.view ?? "effective",
            });
        },
        async pluginSettingsRemove(request) {
            return this.settingsRemove({
                bucket: request?.bucket ?? "device",
                expectedVaultEpoch: request?.expectedVaultEpoch ?? null,
                key: request?.key,
                scope: request?.scope ?? { kind: "plugin", name: request?.pluginId ?? "" },
            });
        },
        async pluginSettingsSet(request) {
            return this.settingsSet({
                bucket: request?.bucket ?? "device",
                expectedVaultEpoch: request?.expectedVaultEpoch ?? null,
                key: request?.key,
                scope: request?.scope ?? { kind: "plugin", name: request?.pluginId ?? "" },
                value: request?.value,
            });
        },
        async pluginSettingsSetBatch(request) {
            return this.settingsSetBatch({
                bucket: request?.bucket ?? "device",
                expectedVaultEpoch: request?.expectedVaultEpoch ?? null,
                entries: request?.entries ?? [],
                scope: request?.scope ?? { kind: "plugin", name: request?.pluginId ?? "" },
            });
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
        async settingsGet(request) {
            const view = request?.view ?? "effective";
            const scope = request?.scope;
            const entries =
                view === "effective"
                    ? readEffectiveScopeEntries(scope)
                    : readBucketScopeEntries(scope, view);
            if (typeof request?.key === "string" && request.key.length > 0) {
                return {
                    entries: {},
                    value: Object.hasOwn(entries, request.key) ? entries[request.key] : null,
                    view,
                };
            }
            return { entries, value: null, view };
        },
        async settingsRemove(request) {
            const bucket = request?.bucket ?? "device";
            const scope = request?.scope;
            configWrites.push({ bucket, key: request?.key, remove: true, scope });
            applyScopeMutation(scope, request?.key, undefined, bucket, true);
            return {
                bucket,
                bucketEntries: readBucketScopeEntries(scope, bucket),
                effectiveEntries: readEffectiveScopeEntries(scope),
                scope: { kind: scope.kind, name: scope.name },
            };
        },
        async settingsResetScope(request) {
            const bucket = request?.bucket ?? "device";
            const scope = request?.scope;
            configWrites.push({ bucket, reset: true, scope });
            const layer = getBucketLayer(bucket);
            const kindKey = scope?.kind === "plugin" ? "plugins" : "global";
            delete layer[kindKey][String(scope?.name ?? "")];
            return {
                bucket,
                bucketEntries: {},
                effectiveEntries: readEffectiveScopeEntries(scope),
                scope: { kind: scope.kind, name: scope.name },
            };
        },
        async settingsSet(request) {
            const bucket = request?.bucket ?? "device";
            const scope = request?.scope;
            const key = request?.key;
            const value = request?.value;
            configWrites.push({ bucket, key, scope, value });
            applyScopeMutation(scope, key, value, bucket, false);
            return {
                bucket,
                bucketEntries: readBucketScopeEntries(scope, bucket),
                effectiveEntries: readEffectiveScopeEntries(scope),
                scope: { kind: scope.kind, name: scope.name },
            };
        },
        async settingsSetBatch(request) {
            const bucket = request?.bucket ?? "device";
            const scope = request?.scope;
            const entries = Array.isArray(request?.entries) ? request.entries : [];
            for (const entry of entries) {
                const isRemove =
                    entry?.remove === true || entry?.value === undefined || entry?.value === null;
                configWrites.push(
                    isRemove
                        ? { bucket, key: entry?.key, remove: true, scope }
                        : { bucket, key: entry?.key, scope, value: entry?.value }
                );
                applyScopeMutation(scope, entry?.key, entry?.value, bucket, isRemove);
            }
            return {
                bucket,
                bucketEntries: readBucketScopeEntries(scope, bucket),
                effectiveEntries: readEffectiveScopeEntries(scope),
                scope: { kind: scope.kind, name: scope.name },
            };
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
