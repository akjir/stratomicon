// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Capability-scoped transport, configuration, file, and event guards enforced per UI plugin
 * and file-handler Web Component according to manifest permissions and verified origin.
 *
 * Security boundary note:
 * For verified Core plugins, `ScopedPluginTransport` enforces API scoping inside the trusted
 * Shell realm. For all external JavaScript UI plugins, `ScopedPluginTransport` serves as the
 * host-side permission enforcement layer behind the isolated `<iframe sandbox="allow-scripts">`
 * `plugin-bridge/1` RPC boundary (`iframe_host.js` / `iframe_rpc.js`).
 */

import {
    createPluginSettingsWatcher,
    isPluginReadableSettingsScope,
    isPluginWritableSettingsScope,
    normalizePluginSettingsBatchEntries,
    resolvePluginSettingsScope,
} from "../shared/plugin_config_watch.js";
import { createPluginMediaUrlPool } from "../shared/plugin_media_urls.js";
import { TransportError } from "../transport/errors.js";
import { isPluginActive } from "./helpers.js";
import { createScopedPluginCacheApi } from "./sandbox_cache.js";
import { dispatchScopedPluginCall } from "./sandbox_dispatch.js";
import { createScopedPluginSecretsApi } from "./sandbox_secrets.js";
import { createScopedPluginSystemFsApi } from "./sandbox_system_fs.js";

/** @type {Set<Readonly<PluginMediaUrlPool>>} */
const ACTIVE_PLUGIN_MEDIA_URL_POOLS = new Set();

/** @type {ReadonlyArray<readonly [string, (rawTransport: Record<string, any>, ...args: Array<any>) => Promise<any>]>} */
const OPTIONAL_FILE_READ_METHODS = Object.freeze([
    ["getChangeGroup", (rawTransport, changeGroupId) => rawTransport.getChangeGroup(changeGroupId)],
    ["getEntity", (rawTransport, entityId) => rawTransport.getEntity(entityId)],
    [
        "getHistorySnapshot",
        (rawTransport, entryId) => rawTransport.getHistorySnapshot(entryId),
    ],
    ["getLinkGraph", (rawTransport, request = {}) => rawTransport.getLinkGraph(request)],
    ["getVaultSnapshot", (rawTransport) => rawTransport.getVaultSnapshot()],
    [
        "listDocumentHistory",
        (rawTransport, request = {}) => rawTransport.listDocumentHistory(request),
    ],
    ["listEntities", (rawTransport, filter = {}) => rawTransport.listEntities(filter)],
    ["listEntitiesPage", (rawTransport, filter = {}) => rawTransport.listEntitiesPage(filter)],
    ["listFolders", (rawTransport) => rawTransport.listFolders()],
    ["listVaultFiles", (rawTransport) => rawTransport.listVaultFiles()],
    ["listVaultFilesPage", (rawTransport, filter = {}) => rawTransport.listVaultFilesPage(filter)],
    [
        "openVaultFile",
        (rawTransport, relativePath, mimeType = null) =>
            rawTransport.openVaultFile(relativePath, mimeType),
    ],
    ["queryVault", (rawTransport, query = {}) => rawTransport.queryVault(query)],
    [
        "validateRawNom",
        (rawTransport, rawSource, relativePath = null) =>
            rawTransport.validateRawNom(rawSource, relativePath),
    ],
]);

/** @type {ReadonlyArray<readonly [string, (rawTransport: Record<string, any>, ...args: Array<any>) => Promise<any>]>} */
const OPTIONAL_FILE_WRITE_METHODS = Object.freeze([
    ["appendBlock", (rawTransport, request) => rawTransport.appendBlock(request)],
    ["beginChangeGroup", (rawTransport, request) => rawTransport.beginChangeGroup(request)],
    [
        "cancelChangeGroup",
        (rawTransport, changeGroupId, reason = null) =>
            rawTransport.cancelChangeGroup(changeGroupId, reason),
    ],
    ["createEntity", (rawTransport, request) => rawTransport.createEntity(request)],
    ["createFolder", (rawTransport, relativePath) => rawTransport.createFolder(relativePath)],
    ["deleteBlock", (rawTransport, request) => rawTransport.deleteBlock(request)],
    [
        "deleteEntity",
        (rawTransport, entityId, expectedRevision = null, changeGroupId = null) => {
            if (changeGroupId !== null) {
                return rawTransport.deleteEntity(entityId, expectedRevision, changeGroupId);
            }
            return expectedRevision === null
                ? rawTransport.deleteEntity(entityId)
                : rawTransport.deleteEntity(entityId, expectedRevision);
        },
    ],
    [
        "finishChangeGroup",
        (rawTransport, changeGroupId) => rawTransport.finishChangeGroup(changeGroupId),
    ],
    ["insertBlockAfter", (rawTransport, request) => rawTransport.insertBlockAfter(request)],
    ["moveBlock", (rawTransport, request) => rawTransport.moveBlock(request)],
    [
        "moveEntity",
        (
            rawTransport,
            entityId,
            newRelativePath,
            expectedRevision = null,
            changeGroupId = null
        ) => {
            if (changeGroupId !== null) {
                return rawTransport.moveEntity(
                    entityId,
                    newRelativePath,
                    expectedRevision,
                    changeGroupId
                );
            }
            return expectedRevision === null
                ? rawTransport.moveEntity(entityId, newRelativePath)
                : rawTransport.moveEntity(entityId, newRelativePath, expectedRevision);
        },
    ],
    ["removeEntityField", (rawTransport, request) => rawTransport.removeEntityField(request)],
    [
        "restoreDocumentVersion",
        (rawTransport, request) => rawTransport.restoreDocumentVersion(request),
    ],
    [
        "saveEntity",
        (rawTransport, file, expectedRevision, changeGroupId = null) =>
            changeGroupId === null
                ? rawTransport.saveEntity(file, expectedRevision)
                : rawTransport.saveEntity(file, expectedRevision, changeGroupId),
    ],
    [
        "saveRawNom",
        (rawTransport, entityId, rawSource, expectedRevision, changeGroupId = null) =>
            changeGroupId === null
                ? rawTransport.saveRawNom(entityId, rawSource, expectedRevision)
                : rawTransport.saveRawNom(entityId, rawSource, expectedRevision, changeGroupId),
    ],
    [
        "saveRawNomFile",
        (rawTransport, relativePath, rawSource, expectedRevision) =>
            rawTransport.saveRawNomFile(relativePath, rawSource, expectedRevision),
    ],
    ["setEntityField", (rawTransport, request) => rawTransport.setEntityField(request)],
    ["updateBlock", (rawTransport, request) => rawTransport.updateBlock(request)],
]);

/** @type {ReadonlyArray<readonly [string, (rawTransport: Record<string, any>, ...args: Array<any>) => Promise<any>]>} */
const OPTIONAL_CORE_SYNC_MANAGE_METHODS = Object.freeze([
    [
        "configureWebdavSync",
        (rawTransport, request) => rawTransport.configureWebdavSync(request),
    ],
    ["getSyncConflict", (rawTransport, conflictId) => rawTransport.getSyncConflict(conflictId)],
    ["getSyncStatus", (rawTransport) => rawTransport.getSyncStatus()],
    ["getWebdavSyncConfig", (rawTransport) => rawTransport.getWebdavSyncConfig()],
    ["listSyncConflicts", (rawTransport) => rawTransport.listSyncConflicts()],
    [
        "resolveSyncConflict",
        (rawTransport, request) => rawTransport.resolveSyncConflict(request),
    ],
    [
        "testWebdavConnection",
        (rawTransport, request = {}) => rawTransport.testWebdavConnection(request),
    ],
    ["triggerSync", (rawTransport) => rawTransport.triggerSync()],
]);

const CORE_ONLY_LOGGING_EVENT_TOPIC = "logging:changed";
const RESERVED_SHELL_EVENT_PREFIXES = Object.freeze([
    "clipboard:",
    "core:",
    "logging:",
    "memory:",
    "nom:",
    "session-state:",
    "shell:",
    "slot:",
    "system-fs:",
    "vault:",
    "window:",
]);

export const RESERVED_SHELL_EVENT_TOPICS = new Set([
    "clipboard:changed",
    "clipboard:consumed",
    "clipboard:cut-changed",
    "file-handlers:changed",
    "index:rebuilt",
    "link-handlers:changed",
    "plugins:changed",
    "session-state:changed",
    "session-state:flush",
    "session-state:reset",
    "settings:changed",
    "shell:active-entity-changed",
    "shell:external-file-drop",
    "shell:open-entity",
    "shell:open-link",
    "shell:open-vault-file",
    "shell:overlay-state",
    "system-fs:job-progress",
    "theme:changed",
    "vault:opened",
    "window:closed",
    "window:drawer-command",
    "window:focused",
    "window:opened",
    "window:tile-visibility",
    "workspace:changed",
]);

const VALID_SETTINGS_BUCKETS = new Set(["device", "vault_local", "vault_shared"]);
const VALID_SETTINGS_READ_VIEWS = new Set(["device", "effective", "vault_local", "vault_shared"]);

/**
 * Builds the frozen plugin-scoped unified settings API backed by a permission-enforced transport.
 * @param {ScopedPluginTransport} scopedTransport Plugin-scoped transport proxy.
 * @param {PluginDescriptor | { configSections?: Array<ConfigSectionSpec>, globalReadDomains?: Array<string>, globalWriteDomains?: Array<string>, id: string, origin?: string, permissions?: Array<string> }} plugin Plugin descriptor.
 * @param {{
 *   getVaultEpoch?: (() => number) | null,
 *   isCurrentEpoch?: (() => boolean) | null,
 *   onShellEvent?: ((eventName: string, handler: (payload?: any) => void) => () => void) | null,
 *   signal?: AbortSignal | null,
 * }} [options] Optional reactive Shell event bus, vault epoch reader, and lifecycle abort signal.
 * @returns {Readonly<PluginSettingsApi>}
 */
export function createScopedPluginSettingsApi(scopedTransport, plugin, options = {}) {
    const pluginId = String(plugin?.id ?? "");
    const transportKind = scopedTransport?.kind ?? "plugin";
    const getVaultEpoch = typeof options?.getVaultEpoch === "function" ? options.getVaultEpoch : null;
    const isCurrentEpoch =
        typeof options?.isCurrentEpoch === "function" ? options.isCurrentEpoch : null;
    const onShellEvent = typeof options?.onShellEvent === "function" ? options.onShellEvent : null;
    const lifecycleSignal = options?.signal ?? null;
    const makeError = (code, message) => new TransportError(code, message, transportKind);

    const resolveWriteExpectedEpoch = (bucket, writeOptions) => {
        if (
            writeOptions &&
            typeof writeOptions === "object" &&
            Object.hasOwn(writeOptions, "expectedVaultEpoch") &&
            writeOptions.expectedVaultEpoch !== undefined
        ) {
            return writeOptions.expectedVaultEpoch;
        }
        if (bucket !== "device" && getVaultEpoch !== null) {
            const currentEpoch = getVaultEpoch();
            return Number.isFinite(currentEpoch) ? currentEpoch : null;
        }
        return null;
    };

    /**
     * @param {string | null} [key]
     * @param {PluginSettingsReadOptions | null} [readOptions]
     */
    const get = async (key = null, readOptions = null) => {
        const scope = resolvePluginSettingsScope(pluginId, readOptions, makeError);
        const view = /** @type {SettingsReadView} */ (
            readOptions?.view ?? readOptions?.bucket ?? "effective"
        );
        const normalizedKey =
            typeof key === "string" && key.trim().length > 0 ? key.trim() : null;
        const result = await scopedTransport.pluginSettingsGet({
            key: normalizedKey,
            pluginId,
            scope,
            view,
        });
        if (normalizedKey !== null) {
            return result?.value === null || result?.value === undefined
                ? undefined
                : result.value;
        }
        return result?.entries && typeof result.entries === "object" ? result.entries : {};
    };

    /**
     * @param {string} key
     * @param {SettingsValue} value
     * @param {PluginSettingsWriteOptions | null} [writeOptions]
     */
    const set = (key, value, writeOptions = null) => {
        const scope = resolvePluginSettingsScope(pluginId, writeOptions, makeError);
        const bucket = /** @type {SettingsBucket} */ (writeOptions?.bucket ?? "device");
        const expectedVaultEpoch = resolveWriteExpectedEpoch(bucket, writeOptions);
        return scopedTransport.pluginSettingsSet({
            bucket,
            expectedVaultEpoch,
            key,
            pluginId,
            scope,
            value,
        });
    };

    /**
     * @param {SettingsBatchEntry[] | Record<string, SettingsValue | null>} entries
     * @param {PluginSettingsWriteOptions | null} [writeOptions]
     */
    const setBatch = (entries, writeOptions = null) => {
        const scope = resolvePluginSettingsScope(pluginId, writeOptions, makeError);
        const bucket = /** @type {SettingsBucket} */ (writeOptions?.bucket ?? "device");
        const normalizedEntries = normalizePluginSettingsBatchEntries(entries, makeError);
        const expectedVaultEpoch = resolveWriteExpectedEpoch(bucket, writeOptions);
        return scopedTransport.pluginSettingsSetBatch({
            bucket,
            entries: normalizedEntries,
            expectedVaultEpoch,
            pluginId,
            scope,
        });
    };

    /**
     * @param {string} key
     * @param {PluginSettingsWriteOptions | null} [writeOptions]
     */
    const remove = (key, writeOptions = null) => {
        const scope = resolvePluginSettingsScope(pluginId, writeOptions, makeError);
        const bucket = /** @type {SettingsBucket} */ (writeOptions?.bucket ?? "device");
        const expectedVaultEpoch = resolveWriteExpectedEpoch(bucket, writeOptions);
        return scopedTransport.pluginSettingsRemove({
            bucket,
            expectedVaultEpoch,
            key,
            pluginId,
            scope,
        });
    };

    /**
     * Watches a readable plugin or global settings scope for `core:settings:changed` and
     * `core:resync` updates, coalescing bursts via microtask and discarding stale generation,
     * vault-epoch, or post-teardown async responses.
     * @param {PluginSettingsWatchCallback} callback Listener invoked with frozen settings entries and metadata.
     * @param {PluginSettingsWatchOptions} [watchOptions] Optional scope, bucket, key, immediate, and abort filters.
     * @returns {() => void}
     */
    const watch = (callback, watchOptions = undefined) =>
        createPluginSettingsWatcher({
            callback,
            getEntries: async (scope, view) => {
                const result = await scopedTransport.pluginSettingsGet({
                    key: null,
                    pluginId,
                    scope,
                    view,
                });
                return result?.entries && typeof result.entries === "object" ? result.entries : {};
            },
            getVaultEpoch,
            isDisposed: isCurrentEpoch !== null ? () => !isCurrentEpoch() : null,
            lifecycleSignal,
            makeError,
            onShellEvent,
            options: watchOptions,
            plugin,
        });

    /**
     * @param {PluginSettingsReadOptions | null} [readOptions]
     */
    const getAll = (readOptions = null) =>
        /** @type {Promise<Record<string, SettingsValue>>} */ (get(null, readOptions));

    /** @type {PluginSettingsApi} */
    const settingsApi = {
        get: /** @type {PluginSettingsApi["get"]} */ (get),
        getAll,
        remove,
        set,
        setBatch,
        watch,
    };
    return Object.freeze(settingsApi);
}

/**
 * Builds the frozen plugin-scoped vault file mutation API backed by a permission-enforced transport.
 * @param {ScopedPluginTransport} scopedTransport Plugin-scoped transport proxy.
 * @param {PluginDescriptor | { id: string, origin?: string, permissions?: Array<string> }} plugin Plugin descriptor.
 * @param {{ globalObject?: StratomiconGlobalObject, signal?: AbortSignal | null }} [options] Optional runtime globals and abort signal.
 * @returns {Readonly<PluginFilesApi>}
 */
export function createScopedPluginFilesApi(scopedTransport, plugin, options = {}) {
    const pluginId = String(plugin?.id ?? "");
    const globalObject = options?.globalObject ?? globalThis;
    const lifecycleSignal = options?.signal ?? null;
    const missingMethodError = (methodName) =>
        Promise.reject(
            new TransportError(
                "transport_unavailable",
                `Operation ${methodName} is unavailable in this environment.`,
                scopedTransport?.kind ?? "plugin"
            )
        );
    /** @type {PluginFilesApi} */
    const filesApi = {
        batchUpdateVaultFileTags: (relativePaths, addTags = [], removeTags = []) =>
            scopedTransport.pluginBatchUpdateVaultFileTags(
                pluginId,
                relativePaths,
                addTags,
                removeTags
            ),
        copyFolder: (sourceRelativePath, targetRelativePath) =>
            scopedTransport.pluginCopyFolder(pluginId, sourceRelativePath, targetRelativePath),
        copyVaultFile: (sourceRelativePath, targetRelativePath) =>
            scopedTransport.pluginCopyVaultFile(pluginId, sourceRelativePath, targetRelativePath),
        createBinaryVaultFile: (relativePath, bytesBase64) =>
            typeof scopedTransport.pluginCreateBinaryVaultFile === "function"
                ? scopedTransport.pluginCreateBinaryVaultFile(pluginId, relativePath, bytesBase64)
                : missingMethodError("pluginCreateBinaryVaultFile"),
        createMediaUrlPool: (poolOptions = {}) => {
            /** @type {Readonly<PluginMediaUrlPool> | null} */
            let trackedPool = null;
            const pool = createPluginMediaUrlPool({
                globalObject,
                lifecycleSignal,
                poolOptions,
                readVaultFileBase64: (relativePath) =>
                    typeof scopedTransport.readVaultFileBase64 === "function"
                        ? scopedTransport.readVaultFileBase64(relativePath)
                        : typeof scopedTransport.pluginReadVaultFileBase64 === "function"
                          ? scopedTransport.pluginReadVaultFileBase64(pluginId, relativePath)
                          : Promise.resolve(null),
                resolveVaultFileUrl:
                    typeof scopedTransport.resolveVaultFileUrl === "function"
                        ? (relativePath) =>
                              scopedTransport.resolveVaultFileUrl?.(relativePath) ?? null
                        : null,
                unregisterCleanup: () => {
                    if (trackedPool !== null) {
                        ACTIVE_PLUGIN_MEDIA_URL_POOLS.delete(trackedPool);
                    }
                },
            });
            trackedPool = pool;
            if (!lifecycleSignal?.aborted && !poolOptions?.signal?.aborted) {
                ACTIVE_PLUGIN_MEDIA_URL_POOLS.add(pool);
            }
            return pool;
        },
        createRawTextFile: (relativePath, content = "") =>
            scopedTransport.pluginCreateRawTextFile(pluginId, relativePath, content),
        deleteFolder: (relativePath, deleteOptions = {}) =>
            scopedTransport.pluginDeleteFolder(
                pluginId,
                relativePath,
                typeof deleteOptions === "boolean"
                    ? deleteOptions
                    : Boolean(deleteOptions?.recursive)
            ),
        deleteVaultFile: (relativePath, expectedRevision = null) =>
            scopedTransport.pluginDeleteVaultFile(pluginId, relativePath, expectedRevision),
        getVaultFileTags: (relativePath) =>
            scopedTransport.pluginGetVaultFileTags(pluginId, relativePath),
        importVaultFile: (sourcePath, targetRelativePath) =>
            typeof scopedTransport.pluginImportVaultFile === "function"
                ? scopedTransport.pluginImportVaultFile(pluginId, sourcePath, targetRelativePath)
                : missingMethodError("pluginImportVaultFile"),
        listVaultFileTags: (filter = {}) =>
            scopedTransport.pluginListVaultFileTags(pluginId, filter),
        moveFolder: (oldRelativePath, newRelativePath) =>
            scopedTransport.pluginMoveFolder(pluginId, oldRelativePath, newRelativePath),
        moveVaultFile: (oldRelativePath, newRelativePath, expectedRevision = null) =>
            scopedTransport.pluginMoveVaultFile(
                pluginId,
                oldRelativePath,
                newRelativePath,
                expectedRevision
            ),
        probeVaultMedia: (relativePath) =>
            scopedTransport.pluginProbeVaultMedia(pluginId, relativePath),
        renameFolder: (oldRelativePath, newName) =>
            scopedTransport.pluginRenameFolder(pluginId, oldRelativePath, newName),
        setVaultFileTags: (relativePath, tags = []) =>
            scopedTransport.pluginSetVaultFileTags(pluginId, relativePath, tags),
    };
    return Object.freeze(filesApi);
}

/**
 * Wraps the raw Shell transport in a frozen, per-plugin capability proxy that:
 * - Pins `pluginId` on every plugin-scoped request (preventing identity spoofing).
 * - Enforces manifest permissions (`settings:read`, `settings:write`, `file:read`, `file:write`,
 *   `log:read`, `log:manage`, `sync:rules`, `wasm:execute`) and verified `core` origin checks.
 * - Excludes all Shell-admin operations (trust policy, plugin enablement, vault lifecycle,
 *   server lifecycle, unscoped config/log mutations, folder pickers, and window controls);
 *   `pickFiles` is forwarded strictly for active Core plugins with `file:write` on non-HTTP transports.
 *
 * Note: For verified Core plugins this proxy scopes direct Shell API access; for external JS
 * UI plugins it enforces manifest permissions on the host side of the isolated `<iframe>`
 * `plugin-bridge/1` `MessageChannel` boundary.
 * @param {StratomiconTransport | Readonly<ScopedPluginTransport> | null | undefined} rawTransport Underlying Shell transport adapter.
 * @param {PluginDescriptor | { approvedHostPermissions?: Array<string>, id: string, origin?: string, permissions?: Array<string> }} plugin Verified plugin descriptor.
 * @param {(() => PluginDescriptor | { active?: boolean, approvedHostPermissions?: Array<string>, enabled?: boolean, id?: string, origin?: string, permissions?: Array<string>, status?: string } | null | undefined) | null} [getLivePluginDescriptor] Optional live descriptor resolver reflecting host permission revocations.
 * @returns {Readonly<ScopedPluginTransport>}
 */
export function createScopedPluginTransport(rawTransport, plugin, getLivePluginDescriptor = null) {
    const guards = createPluginPermissionGuards(rawTransport, plugin, getLivePluginDescriptor);
    const scoped = buildCoreScopedMethods(rawTransport, guards, plugin, getLivePluginDescriptor);
    attachOptionalScopedMethods(scoped, rawTransport, guards);
    return Object.freeze(/** @type {ScopedPluginTransport} */ (scoped));
}

/**
 * Returns aggregate active media URL pool count and tracked Blob URL count for host diagnostics.
 * @returns {Readonly<{ activeBlobUrls: number, poolCount: number }>}
 */
export function getActivePluginMediaUrlPoolStats() {
    let activeBlobUrls = 0;
    for (const pool of ACTIVE_PLUGIN_MEDIA_URL_POOLS) {
        try {
            activeBlobUrls += pool.getStats().activeBlobUrls;
        } catch {
            // Isolate stats errors on individual pools.
        }
    }
    return Object.freeze({
        activeBlobUrls,
        poolCount: ACTIVE_PLUGIN_MEDIA_URL_POOLS.size,
    });
}

/**
 * Returns true when `eventName` is a Shell-owned or Core-mirror event topic that plugins must not forge.
 * Pass `{ external: true }` at external-plugin RPC boundaries to block all `logging:*` topics
 * including the Core-only `logging:changed` broadcast.
 * @param {unknown} eventName Candidate event topic string.
 * @param {{ external?: boolean }} [options] Optional provenance flags.
 * @returns {boolean}
 */
export function isReservedShellEventTopic(eventName, options = {}) {
    if (typeof eventName !== "string") {
        return true;
    }
    const trimmed = eventName.trim();
    if (trimmed.length === 0 || RESERVED_SHELL_EVENT_TOPICS.has(trimmed)) {
        return true;
    }
    const isExternal = Boolean(options?.external);
    if (!isExternal && trimmed === CORE_ONLY_LOGGING_EVENT_TOPIC) {
        return false;
    }
    for (const prefix of RESERVED_SHELL_EVENT_PREFIXES) {
        if (trimmed.startsWith(prefix)) {
            return true;
        }
    }
    return false;
}

/**
 * Invokes `trimMemory()` across every live host-realm `context.files.createMediaUrlPool()` instance
 * to revoke cached full-resolution media Blob URLs during host memory trimming.
 */
export function trimAllPluginMediaUrlPools() {
    for (const pool of [...ACTIVE_PLUGIN_MEDIA_URL_POOLS]) {
        try {
            pool.trimMemory();
        } catch {
            // Isolate individual media URL pool trim failures.
        }
    }
}

/**
 * Attaches optional capability-checked vault, document, and sync methods supported by `rawTransport`.
 * @param {Record<string, any>} scoped Target scoped transport map.
 * @param {StratomiconTransport | Readonly<ScopedPluginTransport> | null | undefined} rawTransport Underlying Shell transport adapter.
 * @param {ReturnType<typeof createPluginPermissionGuards>} guards Permission guard closures.
 */
function attachOptionalScopedMethods(scoped, rawTransport, guards) {
    const {
        hasLivePermission,
        isCore,
        permissions,
        pluginId,
        requireCorePermission,
        requireHostPermission,
        requireOrigin,
        requirePermission,
    } = guards;
    const rawRecord = /** @type {Record<string, any>} */ (rawTransport);
    const hasCall = typeof rawTransport?.call === "function";

    const getActiveSchema = rawTransport?.getActiveSchema;
    if (typeof getActiveSchema === "function") {
        scoped.getActiveSchema = async () => getActiveSchema.call(rawTransport);
    }
    const getIndexHealth = rawTransport?.getIndexHealth;
    if (typeof getIndexHealth === "function") {
        scoped.getIndexHealth = async () => {
            requireOrigin();
            if (!permissions.has("log:read")) {
                requirePermission("file:read");
            }
            return getIndexHealth.call(rawTransport);
        };
    }
    const listPlugins = rawTransport?.listPlugins;
    if (typeof listPlugins === "function") {
        scoped.listPlugins = async () => {
            requireOrigin();
            return listPlugins.call(rawTransport);
        };
    }

    attachGuardedMethodTable(
        scoped,
        rawRecord,
        OPTIONAL_FILE_READ_METHODS,
        () => requirePermission("file:read")
    );

    if (typeof rawTransport?.openFileExternally === "function" || hasCall) {
        scoped.openFileExternally = async (relativePath) => {
            requirePermission("file:read");
            if (!isCore) {
                requireHostPermission("os:launch");
            } else {
                guards.requireLiveActive();
            }
            if (typeof rawTransport?.openFileExternally === "function") {
                return rawTransport.openFileExternally(relativePath);
            }
            return rawTransport.call("open_file_externally", { relativePath });
        };
    }

    const revealFileInExplorer = rawTransport?.revealFileInExplorer;
    if (typeof revealFileInExplorer === "function") {
        scoped.revealFileInExplorer = async (relativePath) => {
            requirePermission("file:read");
            if (!isCore) {
                requireHostPermission("os:launch");
            } else {
                guards.requireLiveActive();
            }
            return revealFileInExplorer.call(rawTransport, relativePath);
        };
    }

    if (
        typeof rawTransport?.pluginProbeVaultMedia === "function" ||
        typeof rawTransport?.probeVaultMedia === "function" ||
        hasCall
    ) {
        scoped.probeVaultMedia = async (relativePath) =>
            scoped.pluginProbeVaultMedia(pluginId, relativePath);
    }

    if (
        typeof rawTransport?.pluginReadVaultFileBase64 === "function" ||
        typeof rawTransport?.readVaultFileBase64 === "function" ||
        hasCall
    ) {
        scoped.readVaultFileBase64 = async (relativePath) =>
            scoped.pluginReadVaultFileBase64(pluginId, relativePath);
    }

    const readVaultFileRange = rawTransport?.readVaultFileRange;
    if (typeof readVaultFileRange === "function") {
        scoped.readVaultFileRange = async (relativePath, start, end, rangeOptions = null) => {
            requirePermission("file:read");
            guards.requireLiveActive();
            return readVaultFileRange.call(rawTransport, relativePath, start, end, rangeOptions);
        };
    }

    const resolveVaultFileUrl = rawTransport?.resolveVaultFileUrl;
    if (typeof resolveVaultFileUrl === "function") {
        scoped.resolveVaultFileUrl = (relativePath) =>
            hasLivePermission("file:read")
                ? resolveVaultFileUrl.call(rawTransport, relativePath)
                : null;
    }

    const resolveVaultMediaUrl = rawTransport?.resolveVaultMediaUrl;
    if (typeof resolveVaultMediaUrl === "function") {
        scoped.resolveVaultMediaUrl = (relativePath) =>
            hasLivePermission("file:read")
                ? resolveVaultMediaUrl.call(rawTransport, relativePath)
                : null;
    }

    const resolveVaultThumbnailUrl = rawTransport?.resolveVaultThumbnailUrl;
    if (typeof resolveVaultThumbnailUrl === "function") {
        scoped.resolveVaultThumbnailUrl = (bucket, relativePath) =>
            hasLivePermission("file:read")
                ? resolveVaultThumbnailUrl.call(rawTransport, bucket, relativePath)
                : null;
    }

    attachGuardedMethodTable(
        scoped,
        rawRecord,
        OPTIONAL_FILE_WRITE_METHODS,
        () => requirePermission("file:write")
    );

    const captureWindowScreenshot = rawTransport?.captureWindowScreenshot;
    if (typeof captureWindowScreenshot === "function") {
        scoped.captureWindowScreenshot = async () => {
            requireOrigin();
            guards.requireLiveActive();
            return captureWindowScreenshot.call(rawTransport);
        };
    }

    const pickFiles = rawTransport?.pickFiles;
    if (rawTransport?.kind !== "http" && typeof pickFiles === "function") {
        scoped.pickFiles = async (options = {}) => {
            requireOrigin();
            requirePermission("file:write");
            guards.requireLiveActive();
            return pickFiles.call(rawTransport, options);
        };
    }

    if (typeof rawTransport?.pluginCreateBinaryVaultFile === "function" || hasCall) {
        scoped.createBinaryVaultFile = async (relativePath, bytesBase64) =>
            scoped.pluginCreateBinaryVaultFile(pluginId, relativePath, bytesBase64);
    }

    if (
        typeof rawTransport?.pluginCreateRawTextFile === "function" ||
        typeof rawTransport?.createRawTextFile === "function" ||
        hasCall
    ) {
        scoped.createRawTextFile = async (relativePath, content = "") =>
            scoped.pluginCreateRawTextFile(pluginId, relativePath, content);
    }

    if (
        typeof rawTransport?.pluginSaveRawTextFile === "function" ||
        typeof rawTransport?.saveRawTextFile === "function" ||
        hasCall
    ) {
        scoped.saveRawTextFile = async (relativePath, content, expectedRevision) =>
            scoped.pluginSaveRawTextFile(pluginId, relativePath, content, expectedRevision);
    }

    if (
        typeof rawTransport?.pluginGetSyncRulesFor === "function" ||
        typeof rawTransport?.getSyncRulesFor === "function" ||
        hasCall
    ) {
        scoped.getSyncRulesFor = async (relativePath) =>
            scoped.pluginGetSyncRulesFor(pluginId, relativePath);
    }

    attachGuardedMethodTable(
        scoped,
        rawRecord,
        OPTIONAL_CORE_SYNC_MANAGE_METHODS,
        () => requireCorePermission("sync:manage")
    );
}

/**
 * Attaches each present method from a `[name, invokeRaw]` table wrapped with `guard`.
 * @param {Record<string, any>} scoped Target scoped transport map.
 * @param {Record<string, any> | null | undefined} rawRecord Underlying raw transport record.
 * @param {ReadonlyArray<readonly [string, (rawTransport: Record<string, any>, ...args: Array<any>) => Promise<any>]>} methods Method table.
 * @param {() => void} guard Permission check executed before invoking the raw method.
 */
function attachGuardedMethodTable(scoped, rawRecord, methods, guard) {
    for (const [methodName, invokeRaw] of methods) {
        if (typeof rawRecord?.[methodName] === "function") {
            scoped[methodName] = async (...args) => {
                guard();
                return invokeRaw(rawRecord, ...args);
            };
        }
    }
}

/**
 * Builds the always-present plugin-scoped methods bound to the verified plugin identity and guards.
 * @param {StratomiconTransport | Readonly<ScopedPluginTransport> | null | undefined} rawTransport Underlying Shell transport adapter.
 * @param {ReturnType<typeof createPluginPermissionGuards>} guards Permission guard closures.
 * @param {PluginDescriptor | { approvedHostPermissions?: Array<string>, id: string, origin?: string, permissions?: Array<string> }} plugin Verified plugin descriptor.
 * @param {(() => PluginDescriptor | { active?: boolean, approvedHostPermissions?: Array<string>, enabled?: boolean, id?: string, origin?: string, permissions?: Array<string>, status?: string } | null | undefined) | null} [getLivePluginDescriptor] Optional live descriptor resolver.
 * @returns {Record<string, any>}
 */
function buildCoreScopedMethods(rawTransport, guards, plugin, getLivePluginDescriptor = null) {
    const {
        invokeOptionalRaw,
        makeError,
        pluginId,
        requireCorePermission,
        requirePermission,
        requireReadableSettingsScope,
        requireValidBucket,
        requireValidReadView,
        requireWritableSettingsScope,
        transportKind,
    } = guards;

    /** @type {Record<string, any>} */
    const scoped = {
        call(command, argumentsObject = {}) {
            return dispatchScopedPluginCall(
                scoped,
                command,
                argumentsObject,
                transportKind,
                plugin,
                getLivePluginDescriptor
            );
        },
        hasEventStream: Boolean(
            rawTransport &&
                (("subscribeEvents" in rawTransport &&
                    typeof rawTransport.subscribeEvents === "function") ||
                    ("hasEventStream" in rawTransport && rawTransport.hasEventStream))
        ),
        kind: transportKind,
        async invokePluginCommand(_ignoredPluginId, command, payload = {}) {
            requirePermission("wasm:execute");
            return invokeOptionalRaw(
                "invokePluginCommand",
                [pluginId, command, payload],
                "invoke_plugin_command",
                { command, payload, pluginId }
            );
        },
        async pluginBatchUpdateVaultFileTags(
            _ignoredPluginId,
            relativePaths,
            addTags = [],
            removeTags = []
        ) {
            requirePermission("file:write");
            const safePaths = Array.isArray(relativePaths) ? relativePaths : [];
            const safeAddTags = Array.isArray(addTags) ? addTags : [];
            const safeRemoveTags = Array.isArray(removeTags) ? removeTags : [];
            return invokeOptionalRaw(
                "pluginBatchUpdateVaultFileTags",
                [pluginId, safePaths, safeAddTags, safeRemoveTags],
                "plugin_batch_update_vault_file_tags",
                {
                    addTags: safeAddTags,
                    pluginId,
                    relativePaths: safePaths,
                    removeTags: safeRemoveTags,
                }
            );
        },
        async pluginClearLogs() {
            requireCorePermission("log:manage");
            return invokeOptionalRaw("pluginClearLogs", [pluginId], "plugin_clear_logs", {
                pluginId,
            });
        },
        async pluginClearWorkspaceState(_ignoredPluginId, expectedVaultEpoch = null) {
            return invokeOptionalRaw(
                "pluginClearWorkspaceState",
                [pluginId, expectedVaultEpoch],
                "plugin_clear_workspace_state",
                { expectedVaultEpoch, pluginId }
            );
        },
        async pluginCopyFolder(_ignoredPluginId, sourceRelativePath, targetRelativePath) {
            requirePermission("file:write");
            return invokeOptionalRaw(
                "pluginCopyFolder",
                [pluginId, sourceRelativePath, targetRelativePath],
                "plugin_copy_folder",
                { pluginId, sourceRelativePath, targetRelativePath }
            );
        },
        async pluginCopyVaultFile(_ignoredPluginId, sourceRelativePath, targetRelativePath) {
            requirePermission("file:write");
            return invokeOptionalRaw(
                "pluginCopyVaultFile",
                [pluginId, sourceRelativePath, targetRelativePath],
                "plugin_copy_vault_file",
                { pluginId, sourceRelativePath, targetRelativePath }
            );
        },
        async pluginCreateBinaryVaultFile(_ignoredPluginId, relativePath, bytesBase64 = "") {
            requirePermission("file:write");
            return invokeOptionalRaw(
                "pluginCreateBinaryVaultFile",
                [pluginId, relativePath, bytesBase64],
                "plugin_create_binary_vault_file",
                { bytesBase64, pluginId, relativePath }
            );
        },
        async pluginCreateRawTextFile(_ignoredPluginId, relativePath, content = "") {
            requirePermission("file:write");
            if (typeof rawTransport?.pluginCreateRawTextFile === "function") {
                return rawTransport.pluginCreateRawTextFile(pluginId, relativePath, content);
            }
            return invokeOptionalRaw(
                "createRawTextFile",
                [relativePath, content],
                "create_raw_text_file",
                { content, relativePath }
            );
        },
        async pluginDeleteFolder(_ignoredPluginId, relativePath, recursive = false) {
            requirePermission("file:write");
            return invokeOptionalRaw(
                "pluginDeleteFolder",
                [pluginId, relativePath, Boolean(recursive)],
                "plugin_delete_folder",
                { pluginId, recursive: Boolean(recursive), relativePath }
            );
        },
        async pluginDeleteVaultFile(_ignoredPluginId, relativePath, expectedRevision = null) {
            requirePermission("file:write");
            const fallbackArgs =
                expectedRevision === null
                    ? { pluginId, relativePath }
                    : { expectedRevision, pluginId, relativePath };
            return invokeOptionalRaw(
                "pluginDeleteVaultFile",
                expectedRevision === null
                    ? [pluginId, relativePath]
                    : [pluginId, relativePath, expectedRevision],
                "plugin_delete_vault_file",
                fallbackArgs
            );
        },
        async pluginGetLockTelemetry() {
            requireCorePermission("log:read");
            return invokeOptionalRaw(
                "pluginGetLockTelemetry",
                [pluginId],
                "plugin_get_lock_telemetry",
                { pluginId }
            );
        },
        async pluginGetLogs() {
            requireCorePermission("log:read");
            return invokeOptionalRaw("pluginGetLogs", [pluginId], "plugin_get_logs", { pluginId });
        },
        async pluginGetLogsSince(_ignoredPluginId, afterSeq = 0) {
            requireCorePermission("log:read");
            const safeAfterSeq =
                Number.isSafeInteger(afterSeq) && afterSeq >= 0 ? afterSeq : 0;
            return invokeOptionalRaw(
                "pluginGetLogsSince",
                [pluginId, safeAfterSeq],
                "plugin_get_logs_since",
                { afterSeq: safeAfterSeq, pluginId }
            );
        },
        async pluginGetSyncRulesFor(_ignoredPluginId, relativePath) {
            requirePermission("sync:rules");
            if (typeof rawTransport?.pluginGetSyncRulesFor === "function") {
                return rawTransport.pluginGetSyncRulesFor(pluginId, relativePath);
            }
            return invokeOptionalRaw("getSyncRulesFor", [relativePath], "get_sync_rules_for", {
                relativePath,
            });
        },
        async pluginGetVaultFileTags(_ignoredPluginId, relativePath) {
            requirePermission("file:read");
            return invokeOptionalRaw(
                "pluginGetVaultFileTags",
                [pluginId, relativePath],
                "plugin_get_vault_file_tags",
                { pluginId, relativePath }
            );
        },
        async pluginGetVaultThumbnail(_ignoredPluginId, relativePath, size = "md") {
            requirePermission("file:read");
            const bucket = /** @type {ThumbnailSizeBucket} */ (size);
            if (typeof rawTransport?.pluginGetVaultThumbnail === "function") {
                return rawTransport.pluginGetVaultThumbnail(pluginId, relativePath, bucket);
            }
            return invokeOptionalRaw(
                "getVaultThumbnail",
                [relativePath, bucket],
                "get_vault_thumbnail",
                { relativePath, size: bucket }
            );
        },
        async pluginGetWorkspaceState() {
            return invokeOptionalRaw(
                "pluginGetWorkspaceState",
                [pluginId],
                "plugin_get_workspace_state",
                { pluginId }
            );
        },
        async pluginInspectVaultFilePreview(_ignoredPluginId, relativePath) {
            requirePermission("file:read");
            if (typeof rawTransport?.pluginInspectVaultFilePreview === "function") {
                return rawTransport.pluginInspectVaultFilePreview(pluginId, relativePath);
            }
            return invokeOptionalRaw(
                "inspectVaultFilePreview",
                [relativePath],
                "inspect_vault_file_preview",
                { relativePath }
            );
        },
        async pluginImportVaultFile(_ignoredPluginId, sourcePath, targetRelativePath) {
            requireCorePermission("file:write");
            return invokeOptionalRaw("pluginImportVaultFile", [
                pluginId,
                sourcePath,
                targetRelativePath,
            ]);
        },
        async pluginListLogFiles() {
            requireCorePermission("log:read");
            return invokeOptionalRaw(
                "pluginListLogFiles",
                [pluginId],
                "plugin_list_log_files",
                { pluginId }
            );
        },
        async pluginListVaultFileTags(_ignoredPluginId, filter = {}) {
            requirePermission("file:read");
            return invokeOptionalRaw(
                "pluginListVaultFileTags",
                [pluginId, filter],
                "plugin_list_vault_file_tags",
                { filter, pluginId }
            );
        },
        async pluginLogBatch(_ignoredPluginId, entries = []) {
            const safeEntries = Array.isArray(entries) ? entries.slice(0, 32) : [];
            return invokeOptionalRaw(
                "pluginLogBatch",
                [pluginId, safeEntries],
                "plugin_log_batch",
                { entries: safeEntries, pluginId }
            );
        },
        async pluginLogEvent(_ignoredPluginId, level, event, fields = {}, message = null) {
            return invokeOptionalRaw(
                "pluginLogEvent",
                [pluginId, level, event, fields, message],
                "plugin_log_event",
                { event, fields, level, message, pluginId }
            );
        },
        async pluginMoveFolder(_ignoredPluginId, oldRelativePath, newRelativePath) {
            requirePermission("file:write");
            return invokeOptionalRaw(
                "pluginMoveFolder",
                [pluginId, oldRelativePath, newRelativePath],
                "plugin_move_folder",
                { newRelativePath, oldRelativePath, pluginId }
            );
        },
        async pluginMoveVaultFile(
            _ignoredPluginId,
            oldRelativePath,
            newRelativePath,
            expectedRevision = null
        ) {
            requirePermission("file:write");
            const fallbackArgs =
                expectedRevision === null
                    ? { newRelativePath, oldRelativePath, pluginId }
                    : { expectedRevision, newRelativePath, oldRelativePath, pluginId };
            return invokeOptionalRaw(
                "pluginMoveVaultFile",
                expectedRevision === null
                    ? [pluginId, oldRelativePath, newRelativePath]
                    : [pluginId, oldRelativePath, newRelativePath, expectedRevision],
                "plugin_move_vault_file",
                fallbackArgs
            );
        },
        async pluginProbeVaultMedia(_ignoredPluginId, relativePath) {
            requirePermission("file:read");
            if (typeof rawTransport?.pluginProbeVaultMedia === "function") {
                return rawTransport.pluginProbeVaultMedia(pluginId, relativePath);
            }
            return invokeOptionalRaw(
                "probeVaultMedia",
                [relativePath],
                "probe_vault_media",
                { relativePath }
            );
        },
        async pluginReadLogFile(_ignoredPluginId, fileName) {
            requireCorePermission("log:read");
            return invokeOptionalRaw(
                "pluginReadLogFile",
                [pluginId, String(fileName ?? "")],
                "plugin_read_log_file",
                { fileName: String(fileName ?? ""), pluginId }
            );
        },
        async pluginReadVaultFileBase64(_ignoredPluginId, relativePath) {
            requirePermission("file:read");
            if (typeof rawTransport?.pluginReadVaultFileBase64 === "function") {
                return rawTransport.pluginReadVaultFileBase64(pluginId, relativePath);
            }
            return invokeOptionalRaw(
                "readVaultFileBase64",
                [relativePath],
                "read_vault_file_base64",
                { relativePath }
            );
        },
        async pluginRenameFolder(_ignoredPluginId, oldRelativePath, newName) {
            requirePermission("file:write");
            return invokeOptionalRaw(
                "pluginRenameFolder",
                [pluginId, oldRelativePath, newName],
                "plugin_rename_folder",
                { newName, oldRelativePath, pluginId }
            );
        },
        async pluginResetLockTelemetry() {
            requireCorePermission("log:manage");
            return invokeOptionalRaw(
                "pluginResetLockTelemetry",
                [pluginId],
                "plugin_reset_lock_telemetry",
                { pluginId }
            );
        },
        async pluginRevealLogsDirectory() {
            requireCorePermission("log:read");
            return invokeOptionalRaw(
                "pluginRevealLogsDirectory",
                [pluginId],
                "plugin_reveal_logs_directory",
                { pluginId }
            );
        },
        async pluginSaveRawTextFile(_ignoredPluginId, relativePath, content, expectedRevision) {
            requirePermission("file:write");
            if (typeof rawTransport?.pluginSaveRawTextFile === "function") {
                return rawTransport.pluginSaveRawTextFile(
                    pluginId,
                    relativePath,
                    content,
                    expectedRevision
                );
            }
            return invokeOptionalRaw(
                "saveRawTextFile",
                [relativePath, content, expectedRevision],
                "save_raw_text_file",
                { content, expectedRevision, relativePath }
            );
        },
        async pluginSaveWorkspaceState(_ignoredPluginId, version, data, expectedVaultEpoch = null) {
            return invokeOptionalRaw(
                "pluginSaveWorkspaceState",
                [pluginId, version, data, expectedVaultEpoch],
                "plugin_save_workspace_state",
                { data, expectedVaultEpoch, pluginId, version }
            );
        },
        async pluginSetVaultFileTags(_ignoredPluginId, relativePath, tags = []) {
            requirePermission("file:write");
            const safeTags = Array.isArray(tags) ? tags : [];
            return invokeOptionalRaw(
                "pluginSetVaultFileTags",
                [pluginId, relativePath, safeTags],
                "plugin_set_vault_file_tags",
                { pluginId, relativePath, tags: safeTags }
            );
        },
        async pluginSettingsGet(request = {}) {
            requirePermission("settings:read");
            const rawRequest = /** @type {Record<string, any>} */ (
                request && typeof request === "object" ? request : {}
            );
            const scope = rawRequest.scope ?? { kind: "plugin", name: pluginId };
            requireReadableSettingsScope(scope);
            const view = requireValidReadView(rawRequest.view ?? "effective");
            const pinnedRequest = {
                key: typeof rawRequest.key === "string" ? rawRequest.key : null,
                pluginId,
                scope,
                view,
            };
            return invokeOptionalRaw(
                "pluginSettingsGet",
                [pinnedRequest],
                "plugin_settings_get",
                pinnedRequest
            );
        },
        async pluginSettingsRemove(request = {}) {
            requirePermission("settings:write");
            const rawRequest = /** @type {Record<string, any>} */ (
                request && typeof request === "object" ? request : {}
            );
            const scope = rawRequest.scope ?? { kind: "plugin", name: pluginId };
            requireWritableSettingsScope(scope);
            const bucket = requireValidBucket(rawRequest.bucket ?? "device");
            const pinnedRequest = {
                bucket,
                expectedVaultEpoch: rawRequest.expectedVaultEpoch ?? null,
                key: rawRequest.key,
                pluginId,
                scope,
            };
            return invokeOptionalRaw(
                "pluginSettingsRemove",
                [pinnedRequest],
                "plugin_settings_remove",
                pinnedRequest
            );
        },
        async pluginSettingsSet(request = {}) {
            requirePermission("settings:write");
            const rawRequest = /** @type {Record<string, any>} */ (
                request && typeof request === "object" ? request : {}
            );
            const scope = rawRequest.scope ?? { kind: "plugin", name: pluginId };
            requireWritableSettingsScope(scope);
            const bucket = requireValidBucket(rawRequest.bucket ?? "device");
            const pinnedRequest = {
                bucket,
                expectedVaultEpoch: rawRequest.expectedVaultEpoch ?? null,
                key: rawRequest.key,
                pluginId,
                scope,
                value: rawRequest.value,
            };
            return invokeOptionalRaw(
                "pluginSettingsSet",
                [pinnedRequest],
                "plugin_settings_set",
                pinnedRequest
            );
        },
        async pluginSettingsSetBatch(request = {}) {
            requirePermission("settings:write");
            const rawRequest = /** @type {Record<string, any>} */ (
                request && typeof request === "object" ? request : {}
            );
            const scope = rawRequest.scope ?? { kind: "plugin", name: pluginId };
            requireWritableSettingsScope(scope);
            const bucket = requireValidBucket(rawRequest.bucket ?? "device");
            const entries = normalizePluginSettingsBatchEntries(rawRequest.entries, makeError);
            const pinnedRequest = {
                bucket,
                entries,
                expectedVaultEpoch: rawRequest.expectedVaultEpoch ?? null,
                pluginId,
                scope,
            };
            return invokeOptionalRaw(
                "pluginSettingsSetBatch",
                [pinnedRequest],
                "plugin_settings_set_batch",
                pinnedRequest
            );
        },
        resolvePluginAssetUrl(_ignoredPluginId, assetPath) {
            if (typeof rawTransport?.resolvePluginAssetUrl !== "function") {
                return null;
            }
            return rawTransport.resolvePluginAssetUrl(pluginId, assetPath);
        },
    };
    return scoped;
}

/**
 * Builds reusable permission, origin, config-scope, and raw-transport fallback guards for one plugin.
 * @param {StratomiconTransport | Readonly<ScopedPluginTransport> | null | undefined} rawTransport Underlying Shell transport adapter.
 * @param {PluginDescriptor | { approvedHostPermissions?: Array<string>, id: string, origin?: string, permissions?: Array<string> }} plugin Verified plugin descriptor.
 * @param {(() => PluginDescriptor | { active?: boolean, approvedHostPermissions?: Array<string>, enabled?: boolean, id?: string, origin?: string, permissions?: Array<string>, status?: string } | null | undefined) | null} [getLivePluginDescriptor] Optional live descriptor resolver.
 */
function createPluginPermissionGuards(rawTransport, plugin, getLivePluginDescriptor = null) {
    const pluginId = String(plugin?.id ?? "");
    const isCore = plugin?.origin === "core";
    const permissions = new Set(Array.isArray(plugin?.permissions) ? plugin.permissions : []);
    const approvedHostPermissions = new Set(
        Array.isArray(plugin?.approvedHostPermissions) ? plugin.approvedHostPermissions : []
    );
    const transportKind = rawTransport?.kind ?? "plugin";

    const resolveLivePlugin = () =>
        typeof getLivePluginDescriptor === "function" ? (getLivePluginDescriptor() ?? null) : plugin;

    const hasLivePermission = (permission) => {
        const live = resolveLivePlugin();
        if (!live || !isPluginActive(/** @type {PluginDescriptor} */ (live))) {
            return false;
        }
        if (typeof getLivePluginDescriptor === "function") {
            const livePermissions = Array.isArray(live.permissions) ? live.permissions : [];
            return livePermissions.includes(permission);
        }
        return permissions.has(permission);
    };

    const requireLiveActive = () => {
        if (typeof getLivePluginDescriptor !== "function") {
            return plugin;
        }
        const live = resolveLivePlugin();
        if (!live || !isPluginActive(/** @type {PluginDescriptor} */ (live))) {
            throw new TransportError(
                "plugin_disabled",
                `Plugin ${pluginId} is not active.`,
                transportKind
            );
        }
        return live;
    };

    const requireOrigin = () => {
        if (!isCore) {
            throw new TransportError(
                "origin_mismatch",
                `Only verified Core plugins may invoke this operation (${pluginId}).`,
                transportKind
            );
        }
    };

    const requirePermission = (permission) => {
        if (typeof getLivePluginDescriptor === "function") {
            const live = requireLiveActive();
            const livePermissions = Array.isArray(live.permissions) ? live.permissions : [];
            if (!livePermissions.includes(permission)) {
                throw new TransportError(
                    "permission_denied",
                    `Plugin ${pluginId} lacks required permission ${permission}.`,
                    transportKind
                );
            }
            return;
        }
        if (!permissions.has(permission)) {
            throw new TransportError(
                "permission_denied",
                `Plugin ${pluginId} lacks required permission ${permission}.`,
                transportKind
            );
        }
    };

    const requireHostPermission = (permission) => {
        if (typeof getLivePluginDescriptor === "function") {
            const live = requireLiveActive();
            const livePermissions = Array.isArray(live.permissions) ? live.permissions : [];
            const liveApproved = Array.isArray(live.approvedHostPermissions)
                ? live.approvedHostPermissions
                : [];
            if (
                !livePermissions.includes(permission) ||
                (live.origin !== "core" && !liveApproved.includes(permission))
            ) {
                throw new TransportError(
                    "permission_denied",
                    `Plugin ${pluginId} lacks declared and approved host permission ${permission}.`,
                    transportKind
                );
            }
            return;
        }
        if (!permissions.has(permission) || !approvedHostPermissions.has(permission)) {
            throw new TransportError(
                "permission_denied",
                `Plugin ${pluginId} lacks declared and approved host permission ${permission}.`,
                transportKind
            );
        }
    };

    const requireCorePermission = (permission) => {
        requireOrigin();
        requirePermission(permission);
    };

    const makeError = (code, message) => new TransportError(code, message, transportKind);

    const requireReadableSettingsScope = (scope) => {
        const live = resolveLivePlugin();
        if (!live || !isPluginActive(/** @type {PluginDescriptor} */ (live))) {
            throw makeError("plugin_disabled", `Plugin ${pluginId} is not active.`);
        }
        if (!isPluginReadableSettingsScope(live, scope)) {
            throw makeError(
                "config_scope_forbidden",
                "Plugins may read only their own settings scope or permitted global domains."
            );
        }
    };

    const requireWritableSettingsScope = (scope) => {
        const live = resolveLivePlugin();
        if (!live || !isPluginActive(/** @type {PluginDescriptor} */ (live))) {
            throw makeError("plugin_disabled", `Plugin ${pluginId} is not active.`);
        }
        if (!isPluginWritableSettingsScope(live, scope)) {
            throw makeError(
                "config_scope_forbidden",
                "Plugins may modify only their own settings scope or declared Core global write domains."
            );
        }
    };

    const requireValidBucket = (bucket) => {
        if (typeof bucket !== "string" || !VALID_SETTINGS_BUCKETS.has(bucket)) {
            throw makeError(
                "settings_invalid_bucket",
                "Settings bucket must be 'device', 'vault_local', or 'vault_shared'."
            );
        }
        return /** @type {SettingsBucket} */ (bucket);
    };

    const requireValidReadView = (view) => {
        if (typeof view !== "string" || !VALID_SETTINGS_READ_VIEWS.has(view)) {
            throw makeError(
                "settings_invalid_view",
                "Settings read view must be 'effective', 'device', 'vault_local', or 'vault_shared'."
            );
        }
        return /** @type {SettingsReadView} */ (view);
    };

    /**
     * @param {string} methodName
     * @param {Array<unknown>} args
     * @param {string | null} [fallbackCommand]
     * @param {Record<string, unknown> | null} [fallbackArgs]
     * @returns {Promise<any>}
     */
    const invokeOptionalRaw = (methodName, args, fallbackCommand = null, fallbackArgs = null) => {
        if (typeof rawTransport?.[methodName] === "function") {
            return rawTransport[methodName](...args);
        }
        if (fallbackCommand !== null && typeof rawTransport?.call === "function") {
            return rawTransport.call(fallbackCommand, fallbackArgs ?? {});
        }
        return Promise.reject(
            new TransportError(
                "transport_unavailable",
                `Operation ${methodName} is unavailable in this environment.`,
                transportKind
            )
        );
    };

    return {
        hasLivePermission,
        invokeOptionalRaw,
        isCore,
        makeError,
        permissions,
        pluginId,
        requireCorePermission,
        requireHostPermission,
        requireLiveActive,
        requireOrigin,
        requirePermission,
        requireReadableSettingsScope,
        requireValidBucket,
        requireValidReadView,
        requireWritableSettingsScope,
        transportKind,
    };
}

export {
    createScopedPluginCacheApi,
    createScopedPluginSecretsApi,
    createScopedPluginSystemFsApi,
    dispatchScopedPluginCall,
};
