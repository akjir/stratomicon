// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure JSON validation, null-prototype snapshot map helpers, and fault-isolated transport
 * persistence utilities for the Tile App Shell workspace session state coordinator.
 */

import { isPluginActive } from "../plugin-host/helpers.js";
import { SERIALIZED_STATE_VERSION } from "../tiling/types.js";

export const DEFAULT_SESSION_STATE_DEBOUNCE_MS = 450;
export const PLUGIN_STATE_ENVELOPE_KEY = "__stratomiconPluginState";
export const SHELL_WORKSPACE_STATE_VERSION = SERIALIZED_STATE_VERSION;
export const WINDOW_STATES_ENVELOPE_KEY = "__stratomiconWindowStates";

const MAX_PLUGIN_STATE_VERSION = 1_000_000;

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
 * Returns the set of currently open `windowId` values owned by `pluginId` in `workspaceStore`,
 * or `null` when `workspaceStore` does not expose `getAllWindows()`.
 * @param {TileWorkspaceStore | null | undefined} workspaceStore Active workspace store.
 * @param {string} pluginId Target plugin identifier.
 * @returns {Set<string> | null}
 */
export function collectLiveWindowIdsForPlugin(workspaceStore, pluginId) {
    if (typeof workspaceStore?.getAllWindows !== "function") {
        return null;
    }
    const allWindows = workspaceStore.getAllWindows();
    if (!Array.isArray(allWindows)) {
        return null;
    }
    /** @type {Set<string>} */
    const liveIds = new Set();
    for (const record of allWindows) {
        if (!record || typeof record.windowId !== "string" || record.windowId.length === 0) {
            continue;
        }
        if (record.pluginId === undefined || record.pluginId === pluginId) {
            liveIds.add(record.windowId);
        }
    }
    return liveIds;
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
 * Returns true when `data` is a host per-window state envelope containing `__stratomiconWindowStates`.
 * @param {unknown} data Candidate `WorkspaceStateEntry.data` value.
 * @returns {data is Record<string, unknown>}
 */
export function isWindowStateEnvelopeData(data) {
    return (
        isPlainRecord(data) &&
        Object.hasOwn(data, WINDOW_STATES_ENVELOPE_KEY) &&
        isPlainRecord(data[WINDOW_STATES_ENVELOPE_KEY])
    );
}

/**
 * Packs optional plugin-level state and per-window state map into the canonical persisted payload
 * for `plugins[pluginId]`, compacting away orphaned `windowId` keys not present in `liveWindowIds`.
 * @param {WorkspaceStatePayload | WorkspaceStateEntry | null} pluginState Optional plugin-level state.
 * @param {Record<string, WorkspaceStatePayload | WorkspaceStateEntry> | null | undefined} windowStates Per-window state map.
 * @param {Set<string> | null} [liveWindowIds] Open window IDs for orphan compaction (`null` skips compaction).
 * @param {{ forceEmptyEnvelope?: boolean }} [packOptions] Packing options.
 * @returns {WorkspaceStatePayload | null}
 */
export function packPluginStateEntry(
    pluginState,
    windowStates,
    liveWindowIds = null,
    packOptions = {}
) {
    /** @type {Record<string, WorkspaceStatePayload>} */
    const compactedWindows = Object.create(null);
    let windowCount = 0;
    if (isPlainRecord(windowStates)) {
        for (const [windowId, entry] of Object.entries(windowStates)) {
            if (windowId.length === 0 || isUnsafeObjectKey(windowId)) {
                continue;
            }
            if (liveWindowIds instanceof Set && !liveWindowIds.has(windowId)) {
                continue;
            }
            if (!isValidWorkspaceStateEntry(entry)) {
                continue;
            }
            compactedWindows[windowId] = {
                data: entry.data,
                version: normalizeEntryVersion(entry.version),
            };
            windowCount += 1;
        }
    }

    const validPluginState = isValidWorkspaceStateEntry(pluginState)
        ? {
              data: pluginState.data,
              version: normalizeEntryVersion(pluginState.version),
          }
        : null;

    if (windowCount > 0 || (packOptions?.forceEmptyEnvelope && validPluginState === null)) {
        /** @type {Record<string, unknown>} */
        const envelopeData = {
            [WINDOW_STATES_ENVELOPE_KEY]: compactedWindows,
        };
        if (validPluginState !== null) {
            envelopeData[PLUGIN_STATE_ENVELOPE_KEY] = validPluginState;
        }
        return {
            data: envelopeData,
            version: 1,
        };
    }

    if (validPluginState !== null) {
        return validPluginState;
    }
    return null;
}

/**
 * Unpacks a stored `plugins[pluginId]` workspace state entry into its optional plugin-level state
 * and per-window state map without mutating the input record.
 * @param {unknown} rawEntry Stored `WorkspaceStateEntry` or `null`.
 * @returns {{ isEnvelope: boolean, pluginState: WorkspaceStateEntry | null, windowStates: Record<string, WorkspaceStateEntry> }}
 */
export function unpackPluginStateEntry(rawEntry) {
    /** @type {Record<string, WorkspaceStateEntry>} */
    const windowStates = Object.create(null);
    if (!isValidWorkspaceStateEntry(rawEntry)) {
        return { isEnvelope: false, pluginState: null, windowStates };
    }
    if (!isWindowStateEnvelopeData(rawEntry.data)) {
        return {
            isEnvelope: false,
            pluginState: {
                data: rawEntry.data,
                updatedUtc: rawEntry.updatedUtc ?? null,
                version: normalizeEntryVersion(rawEntry.version),
            },
            windowStates,
        };
    }
    const rawWindows = /** @type {Record<string, unknown>} */ (
        rawEntry.data[WINDOW_STATES_ENVELOPE_KEY]
    );
    for (const [windowId, rawWindowEntry] of Object.entries(rawWindows)) {
        if (
            windowId.length === 0 ||
            isUnsafeObjectKey(windowId) ||
            !isValidWorkspaceStateEntry(rawWindowEntry)
        ) {
            continue;
        }
        windowStates[windowId] = {
            data: rawWindowEntry.data,
            updatedUtc: rawEntry.updatedUtc ?? null,
            version: normalizeEntryVersion(rawWindowEntry.version),
        };
    }
    const rawPluginState = Object.hasOwn(rawEntry.data, PLUGIN_STATE_ENVELOPE_KEY)
        ? rawEntry.data[PLUGIN_STATE_ENVELOPE_KEY]
        : null;
    const pluginState = isValidWorkspaceStateEntry(rawPluginState)
        ? {
              data: rawPluginState.data,
              updatedUtc: rawEntry.updatedUtc ?? null,
              version: normalizeEntryVersion(rawPluginState.version),
          }
        : null;
    return { isEnvelope: true, pluginState, windowStates };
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
                return { savedAny: false, savedPlugins: Object.create(null), savedShell: null };
            }
            const savedPlugins = Object.create(null);
            if (isPlainRecord(batch.plugins)) {
                for (const [pluginId, payload] of Object.entries(batch.plugins)) {
                    if (!isUnsafeObjectKey(pluginId) && payload) {
                        savedPlugins[pluginId] = payload;
                    }
                }
            }
            return {
                savedAny: true,
                savedPlugins,
                savedShell: batch.shell ?? null,
            };
        } catch (error) {
            if (isVaultLifecycleAbortError(error)) {
                return { savedAny: false, savedPlugins: Object.create(null), savedShell: null };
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

async function persistEntriesIndividually(
    transport,
    batch,
    requestOptions,
    logPluginWarning,
    logUiWarning
) {
    /** @type {Record<string, WorkspaceStatePayload>} */
    const savedPlugins = Object.create(null);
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
            if (!payload || isUnsafeObjectKey(pluginId)) {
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

export async function persistSinglePluginSlice(
    transport,
    pluginId,
    payload,
    expectedVaultEpoch,
    requestOptions
) {
    if (isUnsafeObjectKey(pluginId)) {
        return false;
    }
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
        const singlePlugins = Object.create(null);
        singlePlugins[pluginId] = payload;
        const result = await transport.saveWorkspaceStateBatch(
            { expectedVaultEpoch, plugins: singlePlugins },
            requestOptions
        );
        return Boolean(result?.saved);
    }
    return false;
}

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
