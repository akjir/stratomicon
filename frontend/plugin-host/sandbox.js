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

import { TransportError } from "../transport/errors.js";
import { dispatchScopedPluginCall } from "./sandbox_dispatch.js";
import { createScopedPluginSystemFsApi } from "./sandbox_system_fs.js";

const BUILTIN_CORE_CONFIG_MODULES = new Set([
    "app",
    "core",
    "editor",
    "file-handling",
    "global",
    "history",
    "link-handling",
    "logging",
    "plugins",
    "server",
    "sync",
    "thumbnails",
]);
const CONFIG_MODULE_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
const CONFIG_SECTION_SUFFIX_PATTERN = /^[a-z][a-z0-9-]{0,29}$/;
const MAX_CONFIG_FREEZE_DEPTH = 8;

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

const PUBLIC_EXTERNAL_CONFIG_MODULES = new Set(["editor", "global"]);

export const RESERVED_SHELL_EVENT_TOPICS = new Set([
    "clipboard:changed",
    "clipboard:consumed",
    "clipboard:cut-changed",
    "config:changed",
    "file-handlers:changed",
    "index:rebuilt",
    "link-handlers:changed",
    "plugins:changed",
    "session-state:changed",
    "session-state:flush",
    "session-state:reset",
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
    "workspace:changed",
]);

/**
 * Builds the frozen plugin-scoped configuration API backed by a permission-enforced transport.
 * @param {ScopedPluginTransport} scopedTransport Plugin-scoped transport proxy.
 * @param {PluginDescriptor | { configModules?: Array<string>, configSections?: Array<ConfigSectionSpec>, id: string, origin?: string, permissions?: Array<string> }} plugin Plugin descriptor.
 * @param {{
 *   getVaultEpoch?: (() => number) | null,
 *   isCurrentEpoch?: (() => boolean) | null,
 *   onShellEvent?: ((eventName: string, handler: (payload?: any) => void) => () => void) | null,
 *   signal?: AbortSignal | null,
 * }} [options] Optional reactive Shell event bus, vault epoch reader, and lifecycle abort signal.
 * @returns {Readonly<PluginConfigApi>}
 */
export function createScopedPluginConfigApi(scopedTransport, plugin, options = {}) {
    const pluginId = String(plugin?.id ?? "");
    const transportKind = scopedTransport?.kind ?? "plugin";
    const getVaultEpoch = typeof options?.getVaultEpoch === "function" ? options.getVaultEpoch : null;
    const isCurrentEpoch =
        typeof options?.isCurrentEpoch === "function" ? options.isCurrentEpoch : null;
    const onShellEvent = typeof options?.onShellEvent === "function" ? options.onShellEvent : null;
    const lifecycleSignal = options?.signal ?? null;

    /**
     * @param {ConfigScope} scope
     * @param {string | null} [key]
     */
    const get = (scope, key = null) => scopedTransport.pluginGetConfig(pluginId, scope, key);

    /**
     * Watches a readable configuration scope for `core:config:changed` and `core:resync` updates,
     * coalescing bursts via microtask and discarding stale generation, vault-epoch, or post-teardown
     * async responses.
     * @param {ConfigScope | string | PluginConfigWatchCallback} scopeOrCallback Watched scope, section shorthand, or callback for the default plugin scope.
     * @param {PluginConfigWatchCallback | PluginConfigWatchOptions} [callbackOrOptions] Listener callback or options when watching default plugin scope.
     * @param {PluginConfigWatchOptions} [maybeOptions] Optional watch flags (`immediate`, `tier`).
     * @returns {() => void}
     */
    const watch = (scopeOrCallback, callbackOrOptions, maybeOptions) => {
        /** @type {unknown} */
        let rawScope = null;
        /** @type {unknown} */
        let callback = null;
        /** @type {PluginConfigWatchOptions | undefined} */
        let watchOptions = undefined;
        if (typeof scopeOrCallback === "function") {
            callback = scopeOrCallback;
            watchOptions =
                callbackOrOptions && typeof callbackOrOptions === "object"
                    ? /** @type {PluginConfigWatchOptions} */ (callbackOrOptions)
                    : undefined;
        } else {
            rawScope = scopeOrCallback;
            callback = callbackOrOptions;
            watchOptions =
                maybeOptions && typeof maybeOptions === "object" ? maybeOptions : undefined;
        }
        if (typeof callback !== "function") {
            return () => {};
        }

        const watchedScope = normalizeConfigWatchScope(
            rawScope,
            plugin,
            watchOptions?.tier,
            transportKind
        );
        if (lifecycleSignal?.aborted) {
            return () => {};
        }

        let unsubscribed = false;
        let scheduled = false;
        let generation = 0;
        /** @type {{ keys: Set<string>, rawAll: boolean, reason: "config_changed" | "immediate" | "resync" } | null} */
        let pendingTrigger = null;

        const readVaultEpoch = () => {
            if (getVaultEpoch === null) {
                return null;
            }
            const value = getVaultEpoch();
            return Number.isFinite(value) ? value : null;
        };

        const isDisposed = () =>
            unsubscribed ||
            Boolean(lifecycleSignal?.aborted) ||
            (isCurrentEpoch !== null && !isCurrentEpoch());

        /**
         * @param {{ keys: Array<string>, reason: "config_changed" | "immediate" | "resync" }} trigger
         */
        const runFetch = async (trigger) => {
            if (isDisposed()) {
                return;
            }
            const fetchGeneration = ++generation;
            const epochBefore = readVaultEpoch();
            /** @type {unknown} */
            let fetched;
            try {
                fetched = await get(watchedScope, null);
            } catch {
                return;
            }
            if (isDisposed() || fetchGeneration !== generation) {
                return;
            }
            const epochAfter = readVaultEpoch();
            if (epochBefore !== null && epochAfter !== null && epochAfter !== epochBefore) {
                return;
            }
            const frozenSection = /** @type {Readonly<Record<string, ConfigValue>>} */ (
                fetched !== null && typeof fetched === "object" && !Array.isArray(fetched)
                    ? cloneAndFreezeConfigValue(fetched, 0)
                    : Object.freeze({})
            );
            const meta = Object.freeze({
                keys: Object.freeze([...trigger.keys]),
                reason: trigger.reason,
                scope: watchedScope,
                vaultEpoch: epochAfter,
            });
            try {
                /** @type {PluginConfigWatchCallback} */ (callback)(frozenSection, meta);
            } catch {
                // Isolate watcher callback errors from sibling config listeners.
            }
        };

        const scheduleFetch = (match) => {
            if (isDisposed()) {
                return;
            }
            if (pendingTrigger === null) {
                pendingTrigger = {
                    keys: new Set(match.keys),
                    rawAll: match.keys.length === 0,
                    reason: match.reason,
                };
            } else {
                if (match.reason === "resync") {
                    pendingTrigger.reason = "resync";
                }
                if (match.keys.length === 0) {
                    pendingTrigger.rawAll = true;
                    pendingTrigger.keys.clear();
                } else if (!pendingTrigger.rawAll) {
                    for (const key of match.keys) {
                        pendingTrigger.keys.add(key);
                    }
                }
            }
            if (scheduled) {
                return;
            }
            scheduled = true;
            queueMicrotask(() => {
                scheduled = false;
                const trigger = pendingTrigger;
                pendingTrigger = null;
                if (trigger === null || isDisposed()) {
                    return;
                }
                void runFetch({
                    keys: trigger.rawAll ? [] : [...trigger.keys],
                    reason: trigger.reason,
                });
            });
        };

        const handleEvent = (envelope) => {
            if (isDisposed()) {
                return;
            }
            const currentEpoch = readVaultEpoch();
            if (
                currentEpoch !== null &&
                Number.isFinite(envelope?.vaultEpoch) &&
                envelope.vaultEpoch !== currentEpoch
            ) {
                return;
            }
            const match = matchesWatchedConfigEvent(envelope, watchedScope, pluginId);
            if (match !== null) {
                scheduleFetch(match);
            }
        };

        const handleResync = (envelope) => {
            if (isDisposed()) {
                return;
            }
            const currentEpoch = readVaultEpoch();
            if (
                currentEpoch !== null &&
                Number.isFinite(envelope?.vaultEpoch) &&
                envelope.vaultEpoch !== currentEpoch
            ) {
                return;
            }
            scheduleFetch({ keys: [], reason: "resync" });
        };

        /** @type {Array<() => void>} */
        const cleanups = [];
        if (onShellEvent !== null) {
            const stopConfig = onShellEvent("core:config:changed", handleEvent);
            if (typeof stopConfig === "function") {
                cleanups.push(stopConfig);
            }
            const stopResync = onShellEvent("core:resync", handleResync);
            if (typeof stopResync === "function") {
                cleanups.push(stopResync);
            }
        }

        const dispose = () => {
            if (unsubscribed) {
                return;
            }
            unsubscribed = true;
            generation += 1;
            pendingTrigger = null;
            if (lifecycleSignal !== null && typeof lifecycleSignal.removeEventListener === "function") {
                lifecycleSignal.removeEventListener("abort", dispose);
            }
            for (const cleanup of [...cleanups]) {
                try {
                    cleanup();
                } catch {
                    // Isolate unsubscribe errors during config watch cleanup.
                }
            }
            cleanups.length = 0;
        };

        if (lifecycleSignal !== null && typeof lifecycleSignal.addEventListener === "function") {
            lifecycleSignal.addEventListener("abort", dispose, { once: true });
        }

        if (watchOptions?.immediate === true) {
            void runFetch({ keys: [], reason: "immediate" });
        }

        return dispose;
    };

    /** @type {PluginConfigApi} */
    const configApi = {
        get,
        removeOption: (key, scope = null) =>
            scopedTransport.pluginRemoveConfigOption(pluginId, key, scope),
        setOption: (key, value, scope = null) =>
            scopedTransport.pluginSetConfigOption(pluginId, key, value, scope),
        watch,
    };
    return Object.freeze(configApi);
}

/**
 * Builds the frozen plugin-scoped vault file mutation API backed by a permission-enforced transport.
 * @param {ScopedPluginTransport} scopedTransport Plugin-scoped transport proxy.
 * @param {PluginDescriptor | { id: string, origin?: string, permissions?: Array<string> }} plugin Plugin descriptor.
 * @returns {Readonly<PluginFilesApi>}
 */
export function createScopedPluginFilesApi(scopedTransport, plugin) {
    const pluginId = String(plugin?.id ?? "");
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
        copyFolder: (sourceRelativePath, targetRelativePath) =>
            scopedTransport.pluginCopyFolder(pluginId, sourceRelativePath, targetRelativePath),
        copyVaultFile: (sourceRelativePath, targetRelativePath) =>
            scopedTransport.pluginCopyVaultFile(pluginId, sourceRelativePath, targetRelativePath),
        createBinaryVaultFile: (relativePath, bytesBase64) =>
            typeof scopedTransport.pluginCreateBinaryVaultFile === "function"
                ? scopedTransport.pluginCreateBinaryVaultFile(pluginId, relativePath, bytesBase64)
                : missingMethodError("pluginCreateBinaryVaultFile"),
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
        importVaultFile: (sourcePath, targetRelativePath) =>
            typeof scopedTransport.pluginImportVaultFile === "function"
                ? scopedTransport.pluginImportVaultFile(pluginId, sourcePath, targetRelativePath)
                : missingMethodError("pluginImportVaultFile"),
        moveFolder: (oldRelativePath, newRelativePath) =>
            scopedTransport.pluginMoveFolder(pluginId, oldRelativePath, newRelativePath),
        moveVaultFile: (oldRelativePath, newRelativePath, expectedRevision = null) =>
            scopedTransport.pluginMoveVaultFile(
                pluginId,
                oldRelativePath,
                newRelativePath,
                expectedRevision
            ),
        renameFolder: (oldRelativePath, newName) =>
            scopedTransport.pluginRenameFolder(pluginId, oldRelativePath, newName),
    };
    return Object.freeze(filesApi);
}

/**
 * Wraps the raw Shell transport in a frozen, per-plugin capability proxy that:
 * - Pins `pluginId` on every plugin-scoped request (preventing identity spoofing).
 * - Enforces manifest permissions (`config:read`, `config:write`, `file:read`, `file:write`,
 *   `log:read`, `log:manage`, `sync:rules`, `wasm:execute`) and verified `core` origin checks.
 * - Excludes all Shell-admin operations (trust policy, plugin enablement, vault lifecycle,
 *   server lifecycle, unscoped config/log mutations, native pickers, and window controls).
 *
 * Note: For verified Core plugins this proxy scopes direct Shell API access; for external JS
 * UI plugins it enforces manifest permissions on the host side of the isolated `<iframe>`
 * `plugin-bridge/1` `MessageChannel` boundary.
 * @param {StratomiconTransport | Readonly<ScopedPluginTransport> | null | undefined} rawTransport Underlying Shell transport adapter.
 * @param {PluginDescriptor | { id: string, origin?: string, permissions?: Array<string> }} plugin Verified plugin descriptor.
 * @returns {Readonly<ScopedPluginTransport>}
 */
export function createScopedPluginTransport(rawTransport, plugin) {
    const guards = createPluginPermissionGuards(rawTransport, plugin);
    const scoped = buildCoreScopedMethods(rawTransport, guards, plugin);
    attachOptionalScopedMethods(scoped, rawTransport, guards);
    return Object.freeze(/** @type {ScopedPluginTransport} */ (scoped));
}

/**
 * Returns true when `eventName` is a Shell-owned or Core-mirror event topic that plugins must not forge.
 * @param {unknown} eventName Candidate event topic string.
 * @returns {boolean}
 */
export function isReservedShellEventTopic(eventName) {
    if (typeof eventName !== "string") {
        return true;
    }
    const trimmed = eventName.trim();
    return (
        trimmed.length === 0 ||
        trimmed.startsWith("core:") ||
        trimmed.startsWith("clipboard:") ||
        trimmed.startsWith("shell:clipboard-") ||
        trimmed.startsWith("system-fs:") ||
        RESERVED_SHELL_EVENT_TOPICS.has(trimmed)
    );
}

/**
 * Attaches optional capability-checked vault, document, and sync methods supported by `rawTransport`.
 * @param {Record<string, any>} scoped Target scoped transport map.
 * @param {StratomiconTransport | Readonly<ScopedPluginTransport> | null | undefined} rawTransport Underlying Shell transport adapter.
 * @param {ReturnType<typeof createPluginPermissionGuards>} guards Permission guard closures.
 */
function attachOptionalScopedMethods(scoped, rawTransport, guards) {
    const {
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
            }
            return revealFileInExplorer.call(rawTransport, relativePath);
        };
    }

    if (
        typeof rawTransport?.pluginReadVaultFileBase64 === "function" ||
        typeof rawTransport?.readVaultFileBase64 === "function" ||
        hasCall
    ) {
        scoped.readVaultFileBase64 = async (relativePath) =>
            scoped.pluginReadVaultFileBase64(pluginId, relativePath);
    }

    const resolveVaultFileUrl = rawTransport?.resolveVaultFileUrl;
    if (typeof resolveVaultFileUrl === "function") {
        scoped.resolveVaultFileUrl = (relativePath) =>
            permissions.has("file:read")
                ? resolveVaultFileUrl.call(rawTransport, relativePath)
                : null;
    }

    const resolveVaultThumbnailUrl = rawTransport?.resolveVaultThumbnailUrl;
    if (typeof resolveVaultThumbnailUrl === "function") {
        scoped.resolveVaultThumbnailUrl = (bucket, relativePath) =>
            permissions.has("file:read")
                ? resolveVaultThumbnailUrl.call(rawTransport, bucket, relativePath)
                : null;
    }

    attachGuardedMethodTable(
        scoped,
        rawRecord,
        OPTIONAL_FILE_WRITE_METHODS,
        () => requirePermission("file:write")
    );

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
 * @returns {Record<string, any>}
 */
function buildCoreScopedMethods(rawTransport, guards, plugin) {
    const {
        invokeOptionalRaw,
        pluginId,
        requireCorePermission,
        requirePermission,
        requireWritableConfigScope,
        transportKind,
    } = guards;

    /** @type {Record<string, any>} */
    const scoped = {
        call(command, argumentsObject = {}) {
            return dispatchScopedPluginCall(scoped, command, argumentsObject, transportKind, plugin);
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
        async pluginGetConfig(_ignoredPluginId, scope, key = null) {
            requirePermission("config:read");
            return invokeOptionalRaw(
                "pluginGetConfig",
                [pluginId, scope, key],
                "plugin_get_config",
                { key, pluginId, scope }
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
        async pluginRemoveConfigOption(_ignoredPluginId, key, scope = null) {
            requirePermission("config:write");
            requireWritableConfigScope(scope);
            const fallbackArgs = scope === null ? { key, pluginId } : { key, pluginId, scope };
            return invokeOptionalRaw(
                "pluginRemoveConfigOption",
                scope === null ? [pluginId, key] : [pluginId, key, scope],
                "plugin_remove_config_option",
                fallbackArgs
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
        async pluginSetConfigOption(_ignoredPluginId, key, value, scope = null) {
            requirePermission("config:write");
            requireWritableConfigScope(scope);
            const fallbackArgs =
                scope === null ? { key, pluginId, value } : { key, pluginId, scope, value };
            return invokeOptionalRaw(
                "pluginSetConfigOption",
                scope === null ? [pluginId, key, value] : [pluginId, key, value, scope],
                "plugin_set_config_option",
                fallbackArgs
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
 * Deeply clones and freezes a plain configuration section value while blocking prototype keys.
 * @param {unknown} value Candidate config value.
 * @param {number} depth Current recursion depth.
 * @returns {unknown}
 */
function cloneAndFreezeConfigValue(value, depth) {
    if (value === null || typeof value !== "object" || depth > MAX_CONFIG_FREEZE_DEPTH) {
        return value;
    }
    if (Array.isArray(value)) {
        return Object.freeze(value.map((entry) => cloneAndFreezeConfigValue(entry, depth + 1)));
    }
    /** @type {Record<string, unknown>} */
    const copy = {};
    for (const [key, entryValue] of Object.entries(value)) {
        if (key === "__proto__" || key === "constructor" || key === "prototype") {
            continue;
        }
        copy[key] = cloneAndFreezeConfigValue(entryValue, depth + 1);
    }
    return Object.freeze(copy);
}

/**
 * Builds reusable permission, origin, config-scope, and raw-transport fallback guards for one plugin.
 * @param {StratomiconTransport | Readonly<ScopedPluginTransport> | null | undefined} rawTransport Underlying Shell transport adapter.
 * @param {PluginDescriptor | { approvedHostPermissions?: Array<string>, id: string, origin?: string, permissions?: Array<string> }} plugin Verified plugin descriptor.
 */
function createPluginPermissionGuards(rawTransport, plugin) {
    const pluginId = String(plugin?.id ?? "");
    const isCore = plugin?.origin === "core";
    const permissions = new Set(Array.isArray(plugin?.permissions) ? plugin.permissions : []);
    const approvedHostPermissions = new Set(
        Array.isArray(plugin?.approvedHostPermissions) ? plugin.approvedHostPermissions : []
    );
    const transportKind = rawTransport?.kind ?? "plugin";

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
        if (!permissions.has(permission)) {
            throw new TransportError(
                "permission_denied",
                `Plugin ${pluginId} lacks required permission ${permission}.`,
                transportKind
            );
        }
    };

    const requireHostPermission = (permission) => {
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

    const requireWritableConfigScope = (scope) => {
        if (!isPluginAuthorizedForConfigScope(plugin, scope)) {
            throw new TransportError(
                "config_scope_forbidden",
                "Plugins may modify only their own configuration scope.",
                transportKind
            );
        }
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
        invokeOptionalRaw,
        isCore,
        permissions,
        pluginId,
        requireCorePermission,
        requireHostPermission,
        requireOrigin,
        requirePermission,
        requireWritableConfigScope,
        transportKind,
    };
}

/**
 * Returns true when `plugin` is authorized to write configuration options inside `scope`.
 * @param {PluginDescriptor | { configModules?: string[], id: string, origin?: string }} plugin Plugin descriptor.
 * @param {ConfigScope | null | undefined} scope Optional explicit target config scope.
 * @returns {boolean}
 */
function isPluginAuthorizedForConfigScope(plugin, scope) {
    if (scope === null || scope === undefined) {
        return true;
    }
    if (typeof scope !== "object") {
        return false;
    }
    if (
        scope.tier !== undefined &&
        scope.tier !== null &&
        scope.tier !== "device" &&
        scope.tier !== "vault_local"
    ) {
        return false;
    }
    const pluginId = String(plugin?.id ?? "");
    if (scope.kind === "plugin" && scope.name === pluginId) {
        return true;
    }
    if (
        plugin?.origin === "core" &&
        (scope.kind === "module" || scope.kind === "section") &&
        Array.isArray(plugin.configModules) &&
        plugin.configModules.includes(scope.name)
    ) {
        return true;
    }
    return false;
}

/**
 * Returns true when `plugin` is permitted to read or watch `scope` under `STRAT-CONFIG-010`.
 * @param {PluginDescriptor | { id: string, origin?: string }} plugin Plugin descriptor.
 * @param {{ kind: "module" | "plugin", name: string }} scope Normalized configuration scope.
 * @returns {boolean}
 */
function isPluginReadableConfigScope(plugin, scope) {
    const pluginId = String(plugin?.id ?? "");
    if (scope.kind === "plugin") {
        if (pluginId.length === 0) {
            return false;
        }
        if (scope.name === pluginId) {
            return true;
        }
        if (scope.name.startsWith(`${pluginId}::`)) {
            return CONFIG_SECTION_SUFFIX_PATTERN.test(scope.name.slice(pluginId.length + 2));
        }
        return false;
    }
    if (scope.kind === "module") {
        if (!CONFIG_MODULE_NAME_PATTERN.test(scope.name)) {
            return false;
        }
        return plugin?.origin === "core" || PUBLIC_EXTERNAL_CONFIG_MODULES.has(scope.name);
    }
    return false;
}

/**
 * Matches an incoming `core:config:changed` or `core:resync` envelope against `watchedScope`.
 * @param {CoreEventEnvelope | null | undefined} envelope Incoming core event envelope.
 * @param {Readonly<ConfigScope>} watchedScope Normalized watched scope.
 * @param {string} pluginId Owning plugin identifier.
 * @returns {{ keys: Array<string>, reason: "config_changed" | "resync" } | null}
 */
function matchesWatchedConfigEvent(envelope, watchedScope, pluginId) {
    const event = envelope?.event;
    if (!event || typeof event !== "object") {
        return null;
    }
    if (event.type === "resync_required") {
        return { keys: [], reason: "resync" };
    }
    if (event.type !== "config_changed") {
        return null;
    }
    if (Array.isArray(event.keys) && event.keys.length === 0) {
        return { keys: [], reason: "config_changed" };
    }
    const eventScope = event.scope;
    if (!eventScope || typeof eventScope !== "object" || typeof eventScope.name !== "string") {
        return null;
    }
    const eventKind = eventScope.kind === "section" ? "module" : eventScope.kind;
    const eventName = eventScope.name.trim();
    const isExactMatch = eventKind === watchedScope.kind && eventName === watchedScope.name;
    const isPrimarySectionAlias =
        pluginId.length > 0 &&
        watchedScope.kind === "plugin" &&
        eventKind === "plugin" &&
        ((watchedScope.name === `${pluginId}::config` && eventName === pluginId) ||
            (watchedScope.name === pluginId && eventName === `${pluginId}::config`));
    if (!isExactMatch && !isPrimarySectionAlias) {
        return null;
    }
    const keys = Array.isArray(event.keys)
        ? event.keys.filter((key) => typeof key === "string")
        : [];
    return { keys, reason: "config_changed" };
}

/**
 * Validates and normalizes `context.config.watch` target scopes while enforcing `config:read`
 * and `STRAT-CONFIG-010` least-privilege scope isolation.
 * @param {unknown} rawScope Candidate scope string, scope object, or null/undefined default.
 * @param {PluginDescriptor | { configModules?: Array<string>, configSections?: Array<ConfigSectionSpec>, id: string, origin?: string, permissions?: Array<string> }} plugin Verified plugin descriptor.
 * @param {unknown} optionTier Optional tier specified on watch options.
 * @param {string} transportKind Transport identifier for typed errors.
 * @returns {Readonly<ConfigScope>}
 */
function normalizeConfigWatchScope(rawScope, plugin, optionTier, transportKind) {
    const pluginId = String(plugin?.id ?? "");
    const permissions = new Set(Array.isArray(plugin?.permissions) ? plugin.permissions : []);
    if (pluginId.length > 0 && !permissions.has("config:read")) {
        throw new TransportError(
            "permission_denied",
            `Plugin ${pluginId} lacks required permission config:read.`,
            transportKind
        );
    }

    const isCore = plugin?.origin === "core";
    const coreConfigModules = new Set(
        isCore && Array.isArray(plugin?.configModules) ? plugin.configModules : []
    );
    const declaredConfigSections = new Set(
        Array.isArray(plugin?.configSections)
            ? plugin.configSections
                  .map((entry) => (typeof entry?.section === "string" ? entry.section.trim() : ""))
                  .filter((name) => name.length > 0)
            : []
    );

    const rawTier =
        rawScope &&
        typeof rawScope === "object" &&
        !Array.isArray(rawScope) &&
        /** @type {Record<string, unknown>} */ (rawScope).tier !== undefined &&
        /** @type {Record<string, unknown>} */ (rawScope).tier !== null
            ? /** @type {Record<string, unknown>} */ (rawScope).tier
            : optionTier;

    /** @type {"device" | "vault_local" | undefined} */
    let normalizedTier = undefined;
    if (rawTier !== undefined && rawTier !== null) {
        if (rawTier !== "device" && rawTier !== "vault_local") {
            throw new TransportError(
                "config_scope_forbidden",
                "Config watch tier must be 'device' or 'vault_local'.",
                transportKind
            );
        }
        normalizedTier = rawTier;
    }

    /** @type {"module" | "plugin"} */
    let kind;
    /** @type {string} */
    let name;
    if (rawScope === null || rawScope === undefined) {
        kind = "plugin";
        name = pluginId;
    } else if (typeof rawScope === "string") {
        const trimmed = rawScope.trim();
        if (trimmed.length === 0) {
            throw new TransportError(
                "config_scope_forbidden",
                "Config watch scope name must be non-empty.",
                transportKind
            );
        }
        if (
            PUBLIC_EXTERNAL_CONFIG_MODULES.has(trimmed) ||
            (isCore &&
                (coreConfigModules.has(trimmed) ||
                    (BUILTIN_CORE_CONFIG_MODULES.has(trimmed) &&
                        !declaredConfigSections.has(trimmed))))
        ) {
            kind = "module";
            name = trimmed;
        } else if (trimmed === pluginId) {
            kind = "plugin";
            name = pluginId;
        } else if (trimmed.includes("::")) {
            kind = "plugin";
            name = trimmed;
        } else if (CONFIG_SECTION_SUFFIX_PATTERN.test(trimmed) && pluginId.length > 0) {
            kind = "plugin";
            name = `${pluginId}::${trimmed}`;
        } else {
            throw new TransportError(
                "config_scope_forbidden",
                "Plugins may watch only readable configuration scopes.",
                transportKind
            );
        }
    } else if (typeof rawScope === "object" && !Array.isArray(rawScope)) {
        const scopeRecord = /** @type {Record<string, unknown>} */ (rawScope);
        const normalizedKind = scopeRecord.kind === "section" ? "module" : scopeRecord.kind;
        const normalizedName =
            typeof scopeRecord.name === "string" ? scopeRecord.name.trim() : "";
        if (
            (normalizedKind !== "plugin" && normalizedKind !== "module") ||
            normalizedName.length === 0
        ) {
            throw new TransportError(
                "config_scope_forbidden",
                "Config watch scope must declare valid kind and non-empty name.",
                transportKind
            );
        }
        kind = normalizedKind;
        name = normalizedName;
    } else {
        throw new TransportError(
            "config_scope_forbidden",
            "Config watch scope must be a string, scope object, or omitted.",
            transportKind
        );
    }

    if (!isPluginReadableConfigScope(plugin, { kind, name })) {
        throw new TransportError(
            "config_scope_forbidden",
            "Plugins may watch only readable configuration scopes.",
            transportKind
        );
    }

    return normalizedTier !== undefined
        ? Object.freeze({ kind, name, tier: normalizedTier })
        : Object.freeze({ kind, name });
}

export { createScopedPluginSystemFsApi, dispatchScopedPluginCall };
