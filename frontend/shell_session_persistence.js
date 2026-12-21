// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure JSON validation, null-prototype snapshot map helpers, and fault-isolated transport
 * persistence utilities for the App Shell workspace session state coordinator.
 */

import { isPluginActive } from "./shell_dom.js";

export const DEFAULT_SESSION_STATE_DEBOUNCE_MS = 450;
export const SHELL_WORKSPACE_STATE_VERSION = 1;

const MAX_PLUGIN_STATE_VERSION = 1_000_000;

/**
 * Collects per-plugin active left and right panel view selections for serialization.
 * @param {ShellHostState} state Shared shell host state.
 * @returns {Record<string, { left: string | null, right: string | null }>}
 */
export function buildActiveSideViewsSnapshot(state) {
    /** @type {Record<string, { left: string | null, right: string | null }>} */
    const snapshot = {};
    const pluginIds = new Set([
        ...state.activeLeftViewsByPlugin.keys(),
        ...state.activeRightViewsByPlugin.keys(),
    ]);
    for (const pluginId of pluginIds) {
        if (!isPluginLoadedAndActive(state, pluginId)) {
            continue;
        }
        snapshot[pluginId] = {
            left: state.activeLeftViewsByPlugin.get(pluginId) ?? null,
            right: state.activeRightViewsByPlugin.get(pluginId) ?? null,
        };
    }
    return snapshot;
}

/**
 * Captures and JSON-validates one dirty plugin's state payload without propagating plugin errors.
 * @param {string} pluginId Target plugin identifier.
 * @param {Map<string, any>} providers Registered provider map.
 * @param {Map<string, WorkspaceStatePayload>} pendingManualPayloads Deferred manual save map.
 * @param {(pluginId: string, eventName: string, fields: Record<string, unknown>) => void} logPluginWarning Logger callback.
 * @returns {WorkspaceStatePayload | null}
 */
export function captureSinglePluginPayload(
    pluginId,
    providers,
    pendingManualPayloads,
    logPluginWarning
) {
    if (pendingManualPayloads.has(pluginId)) {
        const manual = pendingManualPayloads.get(pluginId);
        pendingManualPayloads.delete(pluginId);
        return manual ?? null;
    }
    const provider = providers.get(pluginId);
    if (!provider || !provider.isAlive()) {
        return null;
    }
    try {
        const captured = provider.capture();
        if (captured === undefined) {
            return null;
        }
        const cloned = cloneJsonValue(captured);
        if (!cloned.ok) {
            logPluginWarning(pluginId, "plugin.session_state.capture_failed", {
                reason: "non_serializable_data",
            });
            return null;
        }
        return { data: cloned.value, version: provider.version };
    } catch (error) {
        logPluginWarning(pluginId, "plugin.session_state.capture_failed", {
            error: formatSessionStateError(error),
            reason: "capture_threw",
        });
        return null;
    }
}

/**
 * Validates JSON serializability and deep-clones `value` into pure JSON data.
 * @param {unknown} value Candidate JSON value.
 * @returns {{ ok: boolean, value: unknown }}
 */
export function cloneJsonValue(value) {
    if (value === undefined) {
        return { ok: false, value: null };
    }
    try {
        const encoded = JSON.stringify(value);
        if (typeof encoded !== "string") {
            return { ok: false, value: null };
        }
        return { ok: true, value: JSON.parse(encoded) };
    } catch {
        return { ok: false, value: null };
    }
}

/**
 * Clones a plugin workspace state entry map into a null-prototype dictionary, filtering unsafe keys.
 * @param {unknown} source Candidate plugin entry map.
 * @returns {Record<string, WorkspaceStateEntry>}
 */
export function cloneNullPrototypePluginMap(source) {
    const map = createNullPrototypePluginMap();
    if (!isPlainRecord(source)) {
        return map;
    }
    for (const [key, value] of Object.entries(source)) {
        if (!isUnsafeObjectKey(key)) {
            map[key] = /** @type {WorkspaceStateEntry} */ (value);
        }
    }
    return map;
}

/**
 * Creates an empty null-prototype workspace state snapshot for `targetEpoch`.
 * @param {boolean} isEnabled Effective `restore_workspace_state` flag.
 * @param {number} targetEpoch Active vault epoch.
 * @returns {WorkspaceStateSnapshot}
 */
export function createEmptyWorkspaceSnapshot(isEnabled, targetEpoch) {
    return {
        enabled: isEnabled,
        plugins: createNullPrototypePluginMap(),
        shell: null,
        vaultEpoch: targetEpoch,
        vaultId: null,
    };
}

/**
 * Creates an empty null-prototype map for per-plugin workspace state entries.
 * @returns {Record<string, WorkspaceStateEntry>}
 */
export function createNullPrototypePluginMap() {
    return Object.create(null);
}

/**
 * Formats an unknown error cleanly into a short diagnostic string.
 * @param {unknown} error Caught rejection or exception.
 * @returns {string}
 */
export function formatSessionStateError(error) {
    if (error instanceof Error && error.message.length > 0) {
        return error.message;
    }
    return "unknown_error";
}

/**
 * Returns true when `value` is a non-null plain object record.
 * @param {unknown} value Candidate object value.
 * @returns {value is Record<string, unknown>}
 */
export function isPlainRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Returns true when `pluginId` is currently loaded and active according to shell descriptors.
 * @param {ShellHostState} state Shared shell host state.
 * @param {string} pluginId Plugin identifier.
 * @returns {boolean}
 */
export function isPluginLoadedAndActive(state, pluginId) {
    const descriptor = state.pluginDescriptors.get(pluginId);
    if (descriptor) {
        return isPluginActive(descriptor);
    }
    return state.loadedPlugins.has(pluginId);
}

/**
 * Returns true when `key` is a reserved JavaScript prototype property name.
 * @param {string} key Candidate object property name.
 * @returns {boolean}
 */
export function isUnsafeObjectKey(key) {
    return key === "__proto__" || key === "constructor" || key === "prototype";
}

/**
 * Returns true when `entry` is a well-formed workspace state entry with a positive integer version.
 * @param {unknown} entry Candidate entry DTO.
 * @returns {entry is WorkspaceStateEntry}
 */
export function isValidWorkspaceStateEntry(entry) {
    return (
        isPlainRecord(entry) &&
        Number.isInteger(/** @type {any} */ (entry).version) &&
        /** @type {any} */ (entry).version >= 1 &&
        /** @type {any} */ (entry).version <= MAX_PLUGIN_STATE_VERSION &&
        "data" in entry
    );
}

/**
 * Returns true when `error` signals that the active vault closed or changed epoch.
 * @param {unknown} error Caught transport rejection.
 * @returns {boolean}
 */
export function isVaultLifecycleAbortError(error) {
    const code =
        typeof error === "object" && error !== null && "code" in error
            ? /** @type {{ code?: unknown }} */ (error).code
            : null;
    return code === "stale_vault_epoch" || code === "vault_not_open";
}

/**
 * Loads the active vault's workspace state snapshot defensively from the backend transport.
 * @param {StratomiconTransport | null} transport Active backend transport.
 * @param {boolean} fallbackEnabled Fallback enabled flag when backend endpoint is absent.
 * @param {number} targetEpoch Active vault epoch.
 * @param {(eventName: string, fields: Record<string, unknown>) => void} logUiWarning Diagnostic logger.
 * @returns {Promise<WorkspaceStateSnapshot>}
 */
export async function loadWorkspaceSnapshotFromTransport(
    transport,
    fallbackEnabled,
    targetEpoch,
    logUiWarning
) {
    if (typeof transport?.getWorkspaceState !== "function") {
        return createEmptyWorkspaceSnapshot(fallbackEnabled !== false, targetEpoch);
    }
    try {
        const snapshot = await transport.getWorkspaceState();
        if (isPlainRecord(snapshot)) {
            return {
                enabled: snapshot.enabled !== false,
                plugins: cloneNullPrototypePluginMap(snapshot.plugins),
                shell: isValidWorkspaceStateEntry(snapshot.shell) ? snapshot.shell : null,
                vaultEpoch: Number.isFinite(snapshot.vaultEpoch) ? snapshot.vaultEpoch : targetEpoch,
                vaultId: typeof snapshot.vaultId === "string" ? snapshot.vaultId : null,
            };
        }
    } catch (error) {
        logUiWarning("shell.session_state.load_failed", {
            error: formatSessionStateError(error),
        });
    }
    return createEmptyWorkspaceSnapshot(fallbackEnabled !== false, targetEpoch);
}

/**
 * Normalizes a positive integer state schema version, falling back to `1`.
 * @param {unknown} rawVersion Candidate schema version number.
 * @returns {number}
 */
export function normalizeEntryVersion(rawVersion) {
    if (
        typeof rawVersion === "number" &&
        Number.isInteger(rawVersion) &&
        rawVersion >= 1 &&
        rawVersion <= MAX_PLUGIN_STATE_VERSION
    ) {
        return rawVersion;
    }
    return 1;
}

/**
 * Persists a prepared batch update atomically, isolating individual Shell and plugin slices if
 * one invalid, inactive, or oversized plugin causes the combined batch write to fail.
 * @param {StratomiconTransport} transport Active transport adapter.
 * @param {WorkspaceStateBatchUpdate} batch Prepared batch payload.
 * @param {{ keepalive: boolean, logPluginWarning: (pluginId: string, eventName: string, fields: Record<string, unknown>) => void, logUiWarning: (eventName: string, fields: Record<string, unknown>) => void }} options Persistence callbacks and options.
 * @returns {Promise<{ savedAny: boolean, savedPlugins: Record<string, WorkspaceStatePayload>, savedShell: WorkspaceStatePayload | null }>}
 */
export async function persistBatchToTransport(transport, batch, options) {
    const { keepalive, logPluginWarning, logUiWarning } = options;
    const requestOptions = keepalive ? { keepalive: true } : undefined;
    if (typeof transport.saveWorkspaceStateBatch === "function") {
        try {
            const result = await transport.saveWorkspaceStateBatch(batch, requestOptions);
            if (!result?.saved) {
                return { savedAny: false, savedPlugins: {}, savedShell: null };
            }
            return {
                savedAny: true,
                savedPlugins: batch.plugins ?? {},
                savedShell: batch.shell ?? null,
            };
        } catch (error) {
            if (isVaultLifecycleAbortError(error)) {
                return { savedAny: false, savedPlugins: {}, savedShell: null };
            }
            logUiWarning("shell.session_state.batch_fallback", {
                error: formatSessionStateError(error),
            });
            return persistEntriesIndividually(
                transport,
                batch,
                requestOptions,
                logPluginWarning,
                logUiWarning
            );
        }
    }
    return persistEntriesIndividually(
        transport,
        batch,
        requestOptions,
        logPluginWarning,
        logUiWarning
    );
}

/**
 * Merges a persisted batch update into `cachedSnapshot` when `cachedVaultEpoch` matches `targetEpoch`.
 * @param {WorkspaceStateSnapshot | null} cachedSnapshot Current cached snapshot.
 * @param {number} cachedVaultEpoch Cached vault epoch.
 * @param {{ plugins?: Record<string, WorkspaceStatePayload>, shell?: WorkspaceStatePayload | null }} persistedBatch Persisted slices.
 * @param {number} targetEpoch Expected vault epoch.
 * @returns {WorkspaceStateSnapshot | null}
 */
export function mergePersistedBatchIntoSnapshot(
    cachedSnapshot,
    cachedVaultEpoch,
    persistedBatch,
    targetEpoch
) {
    if (cachedSnapshot === null || cachedVaultEpoch !== targetEpoch) {
        return cachedSnapshot;
    }
    let nextSnapshot = cachedSnapshot;
    if (persistedBatch.shell) {
        nextSnapshot = {
            ...nextSnapshot,
            shell: {
                data: persistedBatch.shell.data,
                updatedUtc: null,
                version: persistedBatch.shell.version,
            },
        };
    }
    if (persistedBatch.plugins && Object.keys(persistedBatch.plugins).length > 0) {
        const nextPlugins = cloneNullPrototypePluginMap(nextSnapshot.plugins);
        for (const [pluginId, payload] of Object.entries(persistedBatch.plugins)) {
            if (isUnsafeObjectKey(pluginId)) {
                continue;
            }
            nextPlugins[pluginId] = {
                data: payload.data,
                updatedUtc: null,
                version: payload.version,
            };
        }
        nextSnapshot = { ...nextSnapshot, plugins: nextPlugins };
    }
    return nextSnapshot;
}

/**
 * Persists Shell and each plugin slice independently so one faulty plugin cannot block sibling saves.
 * @param {StratomiconTransport} transport Active transport adapter.
 * @param {WorkspaceStateBatchUpdate} batch Prepared batch payload.
 * @param {{ keepalive?: boolean } | undefined} requestOptions Optional transport request options.
 * @param {(pluginId: string, eventName: string, fields: Record<string, unknown>) => void} logPluginWarning Plugin logger.
 * @param {(eventName: string, fields: Record<string, unknown>) => void} logUiWarning Shell logger.
 * @returns {Promise<{ savedAny: boolean, savedPlugins: Record<string, WorkspaceStatePayload>, savedShell: WorkspaceStatePayload | null }>}
 */
async function persistEntriesIndividually(
    transport,
    batch,
    requestOptions,
    logPluginWarning,
    logUiWarning
) {
    /** @type {Record<string, WorkspaceStatePayload>} */
    const savedPlugins = {};
    /** @type {WorkspaceStatePayload | null} */
    let savedShell = null;
    let savedAny = false;

    if (batch.shell) {
        try {
            const shellResult = await persistSingleShellSlice(transport, batch, requestOptions);
            if (shellResult) {
                savedShell = batch.shell;
                savedAny = true;
            }
        } catch (error) {
            if (isVaultLifecycleAbortError(error)) {
                return { savedAny, savedPlugins, savedShell };
            }
            logUiWarning("shell.session_state.save_failed", {
                error: formatSessionStateError(error),
            });
        }
    }

    if (batch.plugins) {
        for (const [pluginId, payload] of Object.entries(batch.plugins)) {
            if (!payload) {
                continue;
            }
            try {
                const pluginResult = await persistSinglePluginSlice(
                    transport,
                    pluginId,
                    payload,
                    batch.expectedVaultEpoch,
                    requestOptions
                );
                if (pluginResult) {
                    savedPlugins[pluginId] = payload;
                    savedAny = true;
                }
            } catch (error) {
                if (isVaultLifecycleAbortError(error)) {
                    return { savedAny, savedPlugins, savedShell };
                }
                logPluginWarning(pluginId, "plugin.session_state.save_failed", {
                    error: formatSessionStateError(error),
                });
            }
        }
    }
    return { savedAny, savedPlugins, savedShell };
}

/**
 * Saves one plugin workspace state slice via direct endpoint or single-entry batch fallback.
 * @param {StratomiconTransport} transport Active transport adapter.
 * @param {string} pluginId Target plugin ID.
 * @param {WorkspaceStatePayload} payload Serialized plugin state payload.
 * @param {number | null | undefined} expectedVaultEpoch Expected active vault epoch.
 * @param {{ keepalive?: boolean } | undefined} requestOptions Optional request flags.
 * @returns {Promise<boolean>}
 */
async function persistSinglePluginSlice(
    transport,
    pluginId,
    payload,
    expectedVaultEpoch,
    requestOptions
) {
    if (typeof transport.pluginSaveWorkspaceState === "function") {
        const result = await transport.pluginSaveWorkspaceState(
            pluginId,
            payload.version,
            payload.data,
            expectedVaultEpoch,
            requestOptions
        );
        return Boolean(result?.saved);
    }
    if (typeof transport.saveWorkspaceStateBatch === "function") {
        const result = await transport.saveWorkspaceStateBatch(
            { expectedVaultEpoch, plugins: { [pluginId]: payload } },
            requestOptions
        );
        return Boolean(result?.saved);
    }
    return false;
}

/**
 * Saves the Shell workspace state slice via direct endpoint or single-entry batch fallback.
 * @param {StratomiconTransport} transport Active transport adapter.
 * @param {WorkspaceStateBatchUpdate} batch Source batch containing `shell`.
 * @param {{ keepalive?: boolean } | undefined} requestOptions Optional request flags.
 * @returns {Promise<boolean>}
 */
async function persistSingleShellSlice(transport, batch, requestOptions) {
    if (!batch.shell) {
        return false;
    }
    if (typeof transport.saveShellWorkspaceState === "function") {
        const result = await transport.saveShellWorkspaceState(
            batch.shell.version,
            batch.shell.data,
            batch.expectedVaultEpoch,
            requestOptions
        );
        return Boolean(result?.saved);
    }
    if (typeof transport.saveWorkspaceStateBatch === "function") {
        const result = await transport.saveWorkspaceStateBatch(
            { expectedVaultEpoch: batch.expectedVaultEpoch, shell: batch.shell },
            requestOptions
        );
        return Boolean(result?.saved);
    }
    return false;
}
