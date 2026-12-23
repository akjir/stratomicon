// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Host-side `plugin-bridge/1` RPC validator, rate/size/depth limiter, permission-enforced
 * method dispatcher, and permission-filtered `CoreEvent` forwarder for sandboxed external UI
 * plugin `<iframe>` instances.
 */

import { isReservedShellEventTopic } from "./plugin_sandbox.js";
import { PLUGIN_BRIDGE_PROTOCOL } from "./plugin_sandbox_bootstrap.js";
import { TransportError } from "./transport_errors.js";

const CORE_EVENT_TOPIC_BY_TYPE = new Map([
    ["change_group_updated", "core:change_group:updated"],
    ["config_changed", "core:config:changed"],
    ["entity_created", "core:entity:created"],
    ["entity_deleted", "core:entity:deleted"],
    ["entity_moved", "core:entity:moved"],
    ["entity_updated", "core:entity:updated"],
    ["folder_created", "core:folder:created"],
    ["folder_deleted", "core:folder:deleted"],
    ["folder_renamed", "core:folder:renamed"],
    ["index_health_changed", "core:index:health_changed"],
    ["index_rebuilt", "core:index:rebuilt"],
    ["plugins_changed", "core:plugins:changed"],
    ["resync_required", "core:resync"],
    ["system_fs_changed", "core:fs:changed"],
    ["vault_closed", "core:vault:closed"],
    ["vault_closing", "core:vault:closing"],
    ["vault_file_changed", "core:file:changed"],
    ["vault_file_moved", "core:file:moved"],
    ["vault_opened", "core:vault:opened"],
]);
export const DEFAULT_RPC_TIMEOUT_MS = 15_000;
const FILE_READ_CORE_EVENTS = new Set([
    "change_group_updated",
    "entity_created",
    "entity_deleted",
    "entity_moved",
    "entity_updated",
    "folder_created",
    "folder_deleted",
    "folder_renamed",
    "vault_file_changed",
    "vault_file_moved",
]);
const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const LIFECYCLE_CORE_EVENTS = new Set([
    "index_health_changed",
    "index_rebuilt",
    "plugins_changed",
    "resync_required",
    "vault_closed",
    "vault_closing",
    "vault_opened",
]);
export const MAX_INFLIGHT_RPC_REQUESTS = 32;
export const MAX_RPC_DEPTH = 16;
export const MAX_RPC_METHOD_LENGTH = 96;
export const MAX_RPC_PAYLOAD_BYTES = 1_048_576;
export const MAX_RPC_REQUESTS_PER_SECOND = 120;
const PUBLIC_EXTERNAL_CONFIG_MODULES = new Set(["editor", "global"]);
const RATE_WINDOW_MS = 1_000;
const SYSTEM_FS_RPC_METHODS = new Map([
    ["systemFs.cancelJob", (api, params) => api.cancelJob(params.jobId)],
    ["systemFs.compressEntries", (api, params) => api.compressEntries(params.paths, params.targetArchivePath, params.options ?? null)],
    ["systemFs.copyEntries", (api, params) => api.copyEntries(params.sourcePaths, params.targetDir, params.options ?? null)],
    ["systemFs.createDirectory", (api, params) => api.createDirectory(params.parentPath, params.name)],
    ["systemFs.createFile", (api, params) => api.createFile(params.parentPath, params.name)],
    ["systemFs.deletePermanently", (api, params) => api.deletePermanently(params.paths, params.options ?? null)],
    ["systemFs.emptyTrash", (api) => api.emptyTrash()],
    ["systemFs.getCapabilities", (api) => api.getCapabilities()],
    ["systemFs.listDirectory", (api, params) => api.listDirectory(params.path, params.options ?? null)],
    ["systemFs.listOpenWithApps", (api, params) => api.listOpenWithApps(params.path)],
    ["systemFs.listPlaces", (api) => api.listPlaces()],
    ["systemFs.listRecents", (api, params) => api.listRecents(params.options ?? null)],
    ["systemFs.listTrash", (api) => api.listTrash()],
    ["systemFs.moveEntries", (api, params) => api.moveEntries(params.sourcePaths, params.targetDir, params.options ?? null)],
    ["systemFs.openTerminal", (api, params) => api.openTerminal(params.directoryPath)],
    ["systemFs.openWithApp", (api, params) => api.openWithApp(params.path, params.appId ?? null)],
    ["systemFs.renameEntry", (api, params) => api.renameEntry(params.path, params.newName)],
    ["systemFs.restoreTrashEntries", (api, params) => api.restoreTrashEntries(params.ids)],
    ["systemFs.searchDirectory", (api, params) => api.searchDirectory(params.rootPath, params.options ?? null)],
    ["systemFs.setExecutable", (api, params) => api.setExecutable(params.path, Boolean(params.executable))],
    ["systemFs.statPath", (api, params) => api.statPath(params.path)],
    ["systemFs.trashEntries", (api, params) => api.trashEntries(params.paths)],
    ["systemFs.unwatchDirectory", (api, params) => api.unwatchDirectory(params.watchId)],
    ["systemFs.watchDirectory", (api, params) => api.watchDirectory(params.path)],
]);
const UTF8_ENCODER = new TextEncoder();

export { PLUGIN_BRIDGE_PROTOCOL };

/**
 * Creates a host-side `plugin-bridge/1` RPC dispatcher bound to one verified external plugin's
 * scoped capabilities (`ScopedPluginTransport`, config, files, log, state, systemFs, shell, and
 * optional `.nom` or file-handler callbacks).
 * @param {{
 *   fileCallbacks?: { onOpenExternally?: () => void } | null,
 *   isAlive: () => boolean,
 *   isCurrentEpoch?: () => boolean,
 *   isPluginActive?: () => boolean,
 *   maxInflight?: number,
 *   maxPayloadBytes?: number,
 *   maxRequestsPerSecond?: number,
 *   nomCallbacks?: Record<string, any> | null,
 *   now?: () => number,
 *   plugin: PluginDescriptor | { approvedHostPermissions?: Array<string>, id: string, origin?: string, permissions?: Array<string> },
 *   rpcTimeoutMs?: number,
 *   scopedConfig: Readonly<PluginConfigApi>,
 *   scopedFiles?: Readonly<PluginFilesApi> | null,
 *   scopedLog: Readonly<PluginLogApi>,
 *   scopedSystemFs?: Readonly<SystemFsHostApi> | null,
 *   scopedTransport: Readonly<ScopedPluginTransport>,
 *   shellApi?: Readonly<ShellPluginApi> | null,
 * }} options Bound host capabilities and limits.
 * @returns {{ dispose: () => void, handleRequest: (rawMessage: unknown) => Promise<PluginBridgeResponse> }}
 */
export function createPluginBridgeRpcDispatcher(options) {
    const maxPayloadBytes =
        Number.isSafeInteger(options.maxPayloadBytes) && options.maxPayloadBytes > 0
            ? options.maxPayloadBytes
            : MAX_RPC_PAYLOAD_BYTES;
    const maxRequestsPerSecond =
        Number.isSafeInteger(options.maxRequestsPerSecond) && options.maxRequestsPerSecond > 0
            ? options.maxRequestsPerSecond
            : MAX_RPC_REQUESTS_PER_SECOND;
    const maxInflight =
        Number.isSafeInteger(options.maxInflight) && options.maxInflight > 0
            ? options.maxInflight
            : MAX_INFLIGHT_RPC_REQUESTS;
    const rpcTimeoutMs =
        typeof options.rpcTimeoutMs === "number" &&
        Number.isFinite(options.rpcTimeoutMs) &&
        options.rpcTimeoutMs > 0
            ? options.rpcTimeoutMs
            : DEFAULT_RPC_TIMEOUT_MS;
    const nowFunction = typeof options.now === "function" ? options.now : () => Date.now();
    const methodTable = buildRpcMethodTable(options);

    let disposed = false;
    let inflightCount = 0;
    /** @type {Array<number>} */
    const requestTimestamps = [];

    const checkRateLimit = () => {
        const nowMs = nowFunction();
        while (requestTimestamps.length > 0 && nowMs - requestTimestamps[0] >= RATE_WINDOW_MS) {
            requestTimestamps.shift();
        }
        if (requestTimestamps.length >= maxRequestsPerSecond) {
            return false;
        }
        requestTimestamps.push(nowMs);
        return true;
    };

    const handleRequest = async (rawMessage) => {
        const validated = validatePluginBridgeRequest(rawMessage, maxPayloadBytes);
        if (!validated.ok) {
            return buildErrorResponse(
                validated.id,
                validated.code ?? "invalid_request",
                validated.message ?? "Invalid plugin RPC request."
            );
        }
        const id = validated.id;
        const method = validated.method ?? "";
        const params = validated.params ?? {};

        if (disposed || !options.isAlive()) {
            return buildErrorResponse(id, "plugin_unloaded", "Plugin sandbox is no longer active.");
        }
        if (typeof options.isCurrentEpoch === "function" && !options.isCurrentEpoch()) {
            return buildErrorResponse(
                id,
                "stale_vault_epoch",
                "Active vault changed before plugin request could execute."
            );
        }
        if (typeof options.isPluginActive === "function" && !options.isPluginActive()) {
            return buildErrorResponse(id, "plugin_disabled", "Plugin is currently disabled.");
        }
        if (!checkRateLimit()) {
            return buildErrorResponse(
                id,
                "rate_limit_exceeded",
                "Plugin exceeded the RPC request rate limit."
            );
        }
        if (inflightCount >= maxInflight) {
            return buildErrorResponse(
                id,
                "too_many_requests",
                "Plugin exceeded the maximum concurrent RPC request limit."
            );
        }

        const handler = methodTable.get(method);
        if (handler === undefined) {
            return buildErrorResponse(
                id,
                "unknown_method",
                `Unsupported plugin-bridge/1 RPC method: ${method}.`
            );
        }

        inflightCount += 1;
        try {
            const result = await awaitWithTimeout(
                Promise.resolve().then(() => handler(params)),
                rpcTimeoutMs
            );
            if (disposed || !options.isAlive()) {
                return buildErrorResponse(id, "plugin_unloaded", "Plugin sandbox is no longer active.");
            }
            /** @type {PluginBridgeResponse} */
            const response = {
                id,
                ok: true,
                protocol: PLUGIN_BRIDGE_PROTOCOL,
                result: result === undefined ? null : result,
                type: "rpc:response",
            };
            return response;
        } catch (error) {
            return buildErrorResponseFromException(id, error);
        } finally {
            inflightCount = Math.max(0, inflightCount - 1);
        }
    };

    return {
        dispose() {
            disposed = true;
            requestTimestamps.length = 0;
        },
        handleRequest,
    };
}

/**
 * Validates nesting depth, forbids prototype-pollution keys, and checks bounded UTF-8 size in a
 * single traversal before dispatching untrusted RPC payloads.
 * @param {unknown} value Candidate JSON-compatible payload.
 * @param {number} maxBytes Maximum permitted UTF-8 byte budget.
 * @returns {{ bytes: number, code: string | null, ok: boolean }}
 */
export function inspectUntrustedPayloadBounds(value, maxBytes) {
    const budget = { bytes: 0, code: null, ok: true };
    walkPayloadNode(value, 0, maxBytes, budget);
    return budget;
}

/**
 * Filters and sanitizes a `CoreEventEnvelope` for forwarding to an external plugin sandbox
 * according strictly to the plugin's verified permissions and approved host permissions.
 * Returns `null` when the event is not authorized for the plugin.
 * @param {CoreEventEnvelope | null | undefined} envelope Committed core event envelope.
 * @param {{ approvedHostPermissions?: Array<string>, id?: string, permissions?: Array<string> } | null | undefined} plugin Verified plugin descriptor.
 * @returns {{ envelope: CoreEventEnvelope, topic: string, vaultEpoch: number } | null}
 */
export function filterCoreEventForPlugin(envelope, plugin) {
    if (!envelope || typeof envelope !== "object" || typeof envelope.event?.type !== "string") {
        return null;
    }
    const eventType = envelope.event.type;
    const topic = CORE_EVENT_TOPIC_BY_TYPE.get(eventType) ?? null;
    if (topic === null) {
        return null;
    }
    const permissions = new Set(Array.isArray(plugin?.permissions) ? plugin.permissions : []);
    const approvedHost = new Set(
        Array.isArray(plugin?.approvedHostPermissions) ? plugin.approvedHostPermissions : []
    );
    const pluginId = String(plugin?.id ?? "");

    if (LIFECYCLE_CORE_EVENTS.has(eventType)) {
        const sanitizedEvent = {
            reason: typeof envelope.event.reason === "string" ? envelope.event.reason : undefined,
            type: eventType,
        };
        return {
            envelope: {
                event: sanitizedEvent,
                seq: envelope.seq,
                source: envelope.source,
                vaultEpoch: envelope.vaultEpoch,
            },
            topic,
            vaultEpoch: envelope.vaultEpoch,
        };
    }

    if (FILE_READ_CORE_EVENTS.has(eventType)) {
        if (!permissions.has("file:read")) {
            return null;
        }
        return { envelope, topic, vaultEpoch: envelope.vaultEpoch };
    }

    if (eventType === "config_changed") {
        if (!permissions.has("config:read") || !isReadableExternalConfigScope(envelope.event.scope, pluginId)) {
            return null;
        }
        return { envelope, topic, vaultEpoch: envelope.vaultEpoch };
    }

    if (eventType === "system_fs_changed") {
        if (!permissions.has("system_fs:read") || !approvedHost.has("system_fs:read")) {
            return null;
        }
        return { envelope, topic, vaultEpoch: envelope.vaultEpoch };
    }

    return null;
}

/**
 * Validates the outer structure, protocol version, request ID, method syntax, and payload bounds
 * of one incoming `plugin-bridge/1` `rpc:request` message.
 * @param {unknown} rawMessage Raw message payload received on the host `MessagePort`.
 * @param {number} [maxPayloadBytes] Maximum permitted payload size in UTF-8 bytes.
 * @returns {{ code?: string, id: number | string | null, message?: string, method?: string, ok: boolean, params?: Record<string, any> }}
 */
export function validatePluginBridgeRequest(rawMessage, maxPayloadBytes = MAX_RPC_PAYLOAD_BYTES) {
    if (!isPlainObject(rawMessage)) {
        return {
            code: "invalid_request",
            id: null,
            message: "RPC message must be a plain object.",
            ok: false,
        };
    }
    const candidateId = extractValidRequestId(rawMessage.id);
    if (rawMessage.protocol !== PLUGIN_BRIDGE_PROTOCOL) {
        return {
            code: "invalid_protocol",
            id: candidateId,
            message: `Unsupported plugin bridge protocol (expected ${PLUGIN_BRIDGE_PROTOCOL}).`,
            ok: false,
        };
    }
    if (rawMessage.type !== "rpc:request") {
        return {
            code: "invalid_request",
            id: candidateId,
            message: "Expected plugin-bridge/1 rpc:request message type.",
            ok: false,
        };
    }
    if (candidateId === null) {
        return {
            code: "invalid_request",
            id: null,
            message: "RPC request ID must be a non-empty string or safe positive integer.",
            ok: false,
        };
    }
    if (
        typeof rawMessage.method !== "string" ||
        rawMessage.method.trim().length === 0 ||
        rawMessage.method.length > MAX_RPC_METHOD_LENGTH
    ) {
        return {
            code: "unknown_method",
            id: candidateId,
            message: "RPC method name is missing or invalid.",
            ok: false,
        };
    }
    const rawParams = rawMessage.params === undefined ? {} : rawMessage.params;
    if (!isPlainObject(rawParams)) {
        return {
            code: "invalid_params",
            id: candidateId,
            message: "RPC params must be a plain object.",
            ok: false,
        };
    }
    const inspection = inspectUntrustedPayloadBounds(rawParams, maxPayloadBytes);
    if (!inspection.ok) {
        return {
            code: inspection.code ?? "invalid_params",
            id: candidateId,
            message:
                inspection.code === "payload_too_large"
                    ? "RPC payload exceeds maximum permitted byte size."
                    : "RPC payload failed structural security validation.",
            ok: false,
        };
    }
    return {
        id: candidateId,
        method: rawMessage.method,
        ok: true,
        params: /** @type {Record<string, any>} */ (rawParams),
    };
}

/**
 * Races an RPC handler promise against a bounded host timeout without leaking timers.
 * @template T
 * @param {Promise<T>} promise Target handler promise.
 * @param {number} timeoutMs Timeout duration in milliseconds.
 * @returns {Promise<T>}
 */
function awaitWithTimeout(promise, timeoutMs) {
    return new Promise((resolve, reject) => {
        let settled = false;
        const timerId = setTimeout(() => {
            if (settled) {
                return;
            }
            settled = true;
            reject(
                new TransportError(
                    "rpc_timeout",
                    "Plugin RPC call timed out on the host.",
                    "plugin-bridge/1"
                )
            );
        }, timeoutMs);
        const timerHandle = /** @type {{ unref?: () => void }} */ (/** @type {unknown} */ (timerId));
        if (typeof timerHandle?.unref === "function") {
            timerHandle.unref();
        }
        promise.then(
            (value) => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timerId);
                resolve(value);
            },
            (error) => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timerId);
                reject(error);
            }
        );
    });
}

/**
 * Builds a structured `plugin-bridge/1` error response envelope.
 * @param {number | string | null} id Correlated request ID.
 * @param {string} code Machine-readable error code.
 * @param {string} message Sanitized Sentence-case error message.
 * @param {{ currentRevision?: string | null, expectedRevision?: string | null } | null} [details] Optional OCC conflict metadata.
 * @returns {PluginBridgeResponse}
 */
function buildErrorResponse(id, code, message, details = null) {
    /** @type {PluginBridgeErrorPayload} */
    const errorPayload = { code, message };
    if (details !== null && typeof details.expectedRevision === "string") {
        errorPayload.expectedRevision = details.expectedRevision;
    }
    if (details !== null && Object.hasOwn(details, "currentRevision")) {
        errorPayload.currentRevision = details.currentRevision;
    }
    return {
        error: errorPayload,
        id,
        ok: false,
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:response",
    };
}

/**
 * Converts a caught host exception into a sanitized `plugin-bridge/1` error response.
 * @param {number | string | null} id Correlated request ID.
 * @param {unknown} error Caught exception.
 * @returns {PluginBridgeResponse}
 */
function buildErrorResponseFromException(id, error) {
    if (error instanceof TransportError) {
        const details =
            error.expectedRevision !== null || error.currentRevision !== undefined
                ? {
                      currentRevision: error.currentRevision,
                      expectedRevision: error.expectedRevision,
                  }
                : null;
        return buildErrorResponse(id, error.code, error.message, details);
    }
    if (error instanceof Error && typeof error.message === "string" && error.message.length > 0) {
        const errorRecord = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (error));
        const code =
            typeof errorRecord.code === "string" && errorRecord.code.length > 0
                ? errorRecord.code
                : "rpc_error";
        return buildErrorResponse(id, code, error.message);
    }
    return buildErrorResponse(id, "rpc_error", "Plugin RPC operation failed.");
}

/**
 * Builds the declarative allowlisted RPC dispatch table bound strictly to one plugin's host
 * capability proxies (`ScopedPluginTransport`, config, files, log, systemFs, shell, and surface
 * callbacks). Shell-admin and Core-only methods are intentionally omitted.
 * @param {Parameters<typeof createPluginBridgeRpcDispatcher>[0]} options Bound host capabilities.
 * @returns {Map<string, (params: Record<string, any>) => unknown>}
 */
function buildRpcMethodTable(options) {
    const {
        fileCallbacks = null,
        nomCallbacks = null,
        plugin,
        scopedConfig,
        scopedFiles = null,
        scopedLog,
        scopedSystemFs = null,
        scopedTransport,
        shellApi = null,
    } = options;
    const pluginId = String(plugin?.id ?? "");
    const invokeOptionalTransport = (methodName, args) => {
        const candidate = /** @type {Record<string, any>} */ (scopedTransport)?.[methodName];
        if (typeof candidate !== "function") {
            throw new TransportError(
                "transport_unavailable",
                `Operation ${methodName} is unavailable in this environment.`,
                "plugin-bridge/1"
            );
        }
        return candidate(...args);
    };

    /** @type {Map<string, (params: Record<string, any>) => unknown>} */
    const table = new Map([
        // Scoped configuration (`config:read` / `config:write` + own scope)
        ["config.get", (params) => scopedConfig.get(params.scope, params.key ?? null)],
        [
            "config.removeOption",
            (params) => scopedConfig.removeOption(params.key, params.scope ?? null),
        ],
        [
            "config.setOption",
            (params) => scopedConfig.setOption(params.key, params.value, params.scope ?? null),
        ],

        // Plugin-attributed diagnostic logging (`PLUGIN:<pluginId>`)
        [
            "log.event",
            (params) =>
                scopedLog.event(
                    String(params.level ?? "info"),
                    String(params.event ?? "plugin.event"),
                    isPlainObject(params.fields) ? params.fields : {},
                    typeof params.message === "string" ? params.message : null
                ),
        ],

        // Per-vault disposable workspace state (own `<pluginId>` slice only)
        [
            "state.clear",
            (params) =>
                scopedTransport.pluginClearWorkspaceState(
                    pluginId,
                    params.expectedVaultEpoch ?? null
                ),
        ],
        ["state.load", () => scopedTransport.pluginGetWorkspaceState(pluginId)],
        [
            "state.save",
            (params) =>
                scopedTransport.pluginSaveWorkspaceState(
                    pluginId,
                    Number.isInteger(params.version) ? params.version : 1,
                    params.data,
                    params.expectedVaultEpoch ?? null
                ),
        ],

        // Scoped transport methods (all gated by `ScopedPluginTransport`)
        [
            "transport.call",
            (params) =>
                scopedTransport.call(
                    String(params.command ?? ""),
                    isPlainObject(params.args) ? params.args : {}
                ),
        ],
        [
            "transport.createEntity",
            (params) => invokeOptionalTransport("createEntity", [params.request]),
        ],
        [
            "transport.createFolder",
            (params) => invokeOptionalTransport("createFolder", [params.relativePath]),
        ],
        [
            "transport.deleteEntity",
            (params) =>
                invokeOptionalTransport("deleteEntity", [
                    params.entityId,
                    params.expectedRevision ?? null,
                ]),
        ],
        ["transport.getActiveSchema", () => invokeOptionalTransport("getActiveSchema", [])],
        [
            "transport.getEntity",
            (params) => invokeOptionalTransport("getEntity", [params.entityId]),
        ],
        [
            "transport.getSyncRulesFor",
            (params) => scopedTransport.pluginGetSyncRulesFor(pluginId, params.relativePath),
        ],
        [
            "transport.invokePluginCommand",
            (params) =>
                scopedTransport.invokePluginCommand(
                    pluginId,
                    String(params.command ?? ""),
                    params.payload ?? {}
                ),
        ],
        [
            "transport.listEntities",
            (params) => invokeOptionalTransport("listEntities", [params.filter ?? {}]),
        ],
        [
            "transport.listEntitiesPage",
            (params) => invokeOptionalTransport("listEntitiesPage", [params.filter ?? {}]),
        ],
        ["transport.listFolders", () => invokeOptionalTransport("listFolders", [])],
        ["transport.listVaultFiles", () => invokeOptionalTransport("listVaultFiles", [])],
        [
            "transport.listVaultFilesPage",
            (params) => invokeOptionalTransport("listVaultFilesPage", [params.filter ?? {}]),
        ],
        [
            "transport.moveEntity",
            (params) =>
                invokeOptionalTransport("moveEntity", [
                    params.entityId,
                    params.newRelativePath,
                    params.expectedRevision ?? null,
                ]),
        ],
        [
            "transport.openFileExternally",
            (params) => invokeOptionalTransport("openFileExternally", [params.relativePath]),
        ],
        [
            "transport.openVaultFile",
            (params) =>
                invokeOptionalTransport("openVaultFile", [
                    params.relativePath,
                    params.mimeType ?? null,
                ]),
        ],
        [
            "transport.queryVault",
            (params) => invokeOptionalTransport("queryVault", [params.query ?? {}]),
        ],
        [
            "transport.readVaultFileBase64",
            (params) => scopedTransport.pluginReadVaultFileBase64(pluginId, params.relativePath),
        ],
        [
            "transport.saveEntity",
            (params) =>
                invokeOptionalTransport("saveEntity", [params.file, params.expectedRevision]),
        ],
        [
            "transport.saveRawNom",
            (params) =>
                invokeOptionalTransport("saveRawNom", [
                    params.entityId,
                    params.rawSource,
                    params.expectedRevision,
                ]),
        ],
        [
            "transport.saveRawNomFile",
            (params) =>
                invokeOptionalTransport("saveRawNomFile", [
                    params.relativePath,
                    params.rawSource,
                    params.expectedRevision,
                ]),
        ],
        [
            "transport.saveRawTextFile",
            (params) =>
                scopedTransport.pluginSaveRawTextFile(
                    pluginId,
                    params.relativePath,
                    params.content,
                    params.expectedRevision
                ),
        ],
        [
            "transport.validateRawNom",
            (params) =>
                invokeOptionalTransport("validateRawNom", [
                    params.rawSource,
                    params.relativePath ?? null,
                ]),
        ],
    ]);

    if (scopedFiles !== null) {
        table.set("files.copyVaultFile", (params) =>
            scopedFiles.copyVaultFile(params.sourceRelativePath, params.targetRelativePath)
        );
        table.set("files.deleteFolder", (params) =>
            scopedFiles.deleteFolder(params.relativePath, { recursive: Boolean(params.recursive) })
        );
        table.set("files.deleteVaultFile", (params) =>
            scopedFiles.deleteVaultFile(params.relativePath, params.expectedRevision ?? null)
        );
        table.set("files.moveFolder", (params) =>
            scopedFiles.moveFolder(params.oldRelativePath, params.newRelativePath)
        );
        table.set("files.moveVaultFile", (params) =>
            scopedFiles.moveVaultFile(
                params.oldRelativePath,
                params.newRelativePath,
                params.expectedRevision ?? null
            )
        );
        table.set("files.renameFolder", (params) =>
            scopedFiles.renameFolder(params.oldRelativePath, params.newName)
        );
    }

    attachSystemFsRpcMethods(table, scopedSystemFs, pluginId);
    attachShellRpcMethods(table, shellApi);
    attachSurfaceRpcMethods(table, nomCallbacks, fileCallbacks, scopedTransport, plugin);
    return table;
}

/**
 * Registers allowlisted non-Core `shell.*` RPC methods backed by the host's guarded `shellApi`.
 * @param {Map<string, (params: Record<string, any>) => unknown>} table Target RPC method map.
 * @param {Readonly<ShellPluginApi> | null} shellApi Host-owned guarded plugin shell API.
 */
function attachShellRpcMethods(table, shellApi) {
    if (shellApi === null) {
        return;
    }
    table.set("shell.activateDefaultViewport", (params) =>
        shellApi.activateDefaultViewport(params.excludedViewportId ?? null)
    );
    table.set("shell.activatePanelView", (params) =>
        shellApi.activatePanelView(params.side, params.viewId)
    );
    table.set("shell.activateViewport", (params) => shellApi.activateViewport(params.viewportId));
    table.set("shell.closeSettings", () => {
        shellApi.closeSettings();
        return true;
    });
    table.set("shell.copyText", (params) => shellApi.copyText(String(params.text ?? "")));
    table.set("shell.emit", (params) => {
        const eventName = params.eventName;
        if (isReservedShellEventTopic(eventName)) {
            throw new TransportError(
                "permission_denied",
                `Plugins may not emit reserved shell event topic ${String(eventName)}.`,
                "plugin-bridge/1"
            );
        }
        shellApi.emit(String(eventName), params.payload);
        return true;
    });
    table.set("shell.getPlatformCapabilities", () => shellApi.getPlatformCapabilities());
    table.set("shell.getTheme", () => shellApi.getTheme());
    table.set("shell.getVaultEpoch", () => shellApi.getVaultEpoch());
    table.set("shell.getViewportLayout", () => shellApi.getViewportLayout());
    table.set("shell.openSettings", (params) => {
        shellApi.openSettings(params.tabId);
        return true;
    });
    table.set("shell.setPanelOpen", (params) => {
        shellApi.setPanelOpen(params.side, Boolean(params.open));
        return true;
    });
    table.set("shell.setStatus", (params) => {
        const tone =
            params.tone === "error" || params.tone === "warn" || params.tone === "success"
                ? params.tone
                : "info";
        shellApi.setStatus(String(params.message ?? ""), tone);
        return true;
    });
    table.set("shell.setTitlebarTitle", (params) => {
        shellApi.setTitlebarTitle(String(params.title ?? ""), params.paneId ?? null);
        return true;
    });
    table.set("shell.showConfirm", (params) =>
        shellApi.showConfirm({
            body: typeof params.body === "string" ? params.body : "",
            cancelLabel: typeof params.cancelLabel === "string" ? params.cancelLabel : undefined,
            confirmDanger: Boolean(params.confirmDanger),
            confirmLabel: typeof params.confirmLabel === "string" ? params.confirmLabel : undefined,
            title: String(params.title ?? "Confirm"),
        })
    );
    table.set("shell.showPrompt", (params) =>
        shellApi.showPrompt({
            confirmLabel: typeof params.confirmLabel === "string" ? params.confirmLabel : undefined,
            defaultValue: typeof params.defaultValue === "string" ? params.defaultValue : undefined,
            label: typeof params.label === "string" ? params.label : undefined,
            placeholder: typeof params.placeholder === "string" ? params.placeholder : undefined,
            title: String(params.title ?? "Input"),
        })
    );
}

/**
 * Registers `.nom` and file-handler surface callbacks only when the sandbox mounts that surface.
 * @param {Map<string, (params: Record<string, any>) => unknown>} table Target RPC method map.
 * @param {Record<string, any> | null} nomCallbacks Optional `.nom` handler callbacks.
 * @param {{ onOpenExternally?: () => void } | null} fileCallbacks Optional file-handler callbacks.
 * @param {Readonly<ScopedPluginTransport>} _scopedTransport Bound scoped transport.
 * @param {{ id?: string, permissions?: Array<string> } | null | undefined} plugin Plugin descriptor.
 */
function attachSurfaceRpcMethods(table, nomCallbacks, fileCallbacks, _scopedTransport, plugin) {
    if (nomCallbacks !== null) {
        table.set("nom.cancelInline", () => {
            nomCallbacks.onCancelInline?.();
            return true;
        });
        table.set("nom.commitInline", () => {
            nomCallbacks.onCommitInline?.();
            return true;
        });
        table.set("nom.dirtyChange", () => {
            nomCallbacks.onDirtyChange?.();
            return true;
        });
        table.set("nom.inputBlock", (params) => {
            nomCallbacks.onInputBlock?.(params.block);
            return true;
        });
        table.set("nom.inputFile", (params) => {
            nomCallbacks.onInputFile?.(params.file);
            return true;
        });
        table.set("nom.mutateBlock", (params) => {
            nomCallbacks.onMutateBlock?.(params.block);
            return true;
        });
        table.set("nom.mutateFile", (params) => {
            nomCallbacks.onMutateFile?.(params.file);
            return true;
        });
        table.set("nom.navigateEntity", (params) => {
            nomCallbacks.onNavigateEntity?.(String(params.entityId ?? ""), params.blockPath ?? null);
            return true;
        });
        table.set("nom.registerCardChrome", (params) => {
            const chrome = params.chrome === "framed" ? "framed" : "default";
            nomCallbacks.onRegisterCardChrome?.(chrome);
            return true;
        });
        table.set("nom.registerCommitMode", (params) => {
            const mode = params.mode === "enter" ? "enter" : "ctrl-enter";
            nomCallbacks.onRegisterCommitMode?.(mode);
            return true;
        });
        table.set("nom.reportHeight", (params) => {
            const heightPx = Number(params.heightPx);
            if (Number.isFinite(heightPx) && typeof nomCallbacks.onReportHeight === "function") {
                nomCallbacks.onReportHeight(heightPx);
            }
            return true;
        });
        table.set("nom.startEdit", (params) => {
            nomCallbacks.onStartEdit?.(params.focusHint ?? null);
            return true;
        });
    }

    if (fileCallbacks !== null && typeof fileCallbacks.onOpenExternally === "function") {
        const permissions = new Set(Array.isArray(plugin?.permissions) ? plugin.permissions : []);
        table.set("file.openExternally", () => {
            if (!permissions.has("file:read")) {
                throw new TransportError(
                    "permission_denied",
                    `Plugin ${String(plugin?.id ?? "")} lacks required permission file:read.`,
                    "plugin-bridge/1"
                );
            }
            fileCallbacks.onOpenExternally();
            return true;
        });
    }
}

/**
 * Registers `systemFs.*` RPC methods backed strictly by the plugin's hash-pinned `scopedSystemFs`.
 * @param {Map<string, (params: Record<string, any>) => unknown>} table Target RPC method map.
 * @param {Readonly<SystemFsHostApi> | null} scopedSystemFs Hash-pinned desktop System-FS API proxy.
 * @param {string} pluginId Verified plugin identifier.
 */
function attachSystemFsRpcMethods(table, scopedSystemFs, pluginId) {
    const apiRecord = /** @type {Record<string, any> | null} */ (scopedSystemFs);
    for (const [rpcMethod, invoke] of SYSTEM_FS_RPC_METHODS) {
        const localName = rpcMethod.slice("systemFs.".length);
        table.set(rpcMethod, (params) => {
            if (!apiRecord || typeof apiRecord[localName] !== "function") {
                throw new TransportError(
                    "permission_denied",
                    `Plugin ${pluginId} is not authorized for ${rpcMethod}.`,
                    "plugin-bridge/1"
                );
            }
            return invoke(apiRecord, params);
        });
    }
}

/**
 * Extracts a valid RPC request ID (safe positive integer or bounded non-empty string).
 * @param {unknown} rawId Candidate request ID.
 * @returns {number | string | null}
 */
function extractValidRequestId(rawId) {
    if (typeof rawId === "number" && Number.isSafeInteger(rawId) && rawId > 0) {
        return rawId;
    }
    if (typeof rawId === "string" && rawId.length > 0 && rawId.length <= 64) {
        return rawId;
    }
    return null;
}

/**
 * Returns true when `value` is a non-null, non-array plain JS object.
 * @param {unknown} value Candidate value.
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return false;
    }
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

/**
 * Returns true when an external plugin is allowed to observe `config_changed` events for `scope`.
 * @param {ConfigScope | null | undefined} scope Event configuration scope.
 * @param {string} pluginId Verified external plugin identifier.
 * @returns {boolean}
 */
function isReadableExternalConfigScope(scope, pluginId) {
    if (!scope || typeof scope !== "object" || typeof scope.name !== "string") {
        return false;
    }
    if (scope.kind === "plugin") {
        return scope.name === pluginId || scope.name.startsWith(`${pluginId}_`);
    }
    if (scope.kind === "module" || scope.kind === "section") {
        return PUBLIC_EXTERNAL_CONFIG_MODULES.has(scope.name);
    }
    return false;
}

/**
 * Recursively walks an untrusted RPC parameter tree checking depth, prototype keys, and UTF-8 bytes.
 * @param {unknown} node Current value node.
 * @param {number} depth Current nesting depth.
 * @param {number} maxBytes Maximum cumulative UTF-8 byte budget.
 * @param {{ bytes: number, code: string | null, ok: boolean }} state Mutable inspection accumulator.
 */
function walkPayloadNode(node, depth, maxBytes, state) {
    if (!state.ok) {
        return;
    }
    if (depth > MAX_RPC_DEPTH) {
        state.ok = false;
        state.code = "invalid_params";
        return;
    }
    if (node === null || node === undefined) {
        state.bytes += 4;
    } else if (typeof node === "boolean") {
        state.bytes += 5;
    } else if (typeof node === "number") {
        if (!Number.isFinite(node)) {
            state.ok = false;
            state.code = "invalid_params";
            return;
        }
        state.bytes += 16;
    } else if (typeof node === "string") {
        state.bytes += UTF8_ENCODER.encode(node).byteLength + 2;
    } else if (Array.isArray(node)) {
        state.bytes += 2;
        for (const item of node) {
            walkPayloadNode(item, depth + 1, maxBytes, state);
            if (!state.ok) {
                return;
            }
        }
    } else if (typeof node === "object") {
        if (!isPlainObject(node)) {
            state.ok = false;
            state.code = "invalid_params";
            return;
        }
        state.bytes += 2;
        for (const key of Object.keys(node)) {
            if (FORBIDDEN_OBJECT_KEYS.has(key)) {
                state.ok = false;
                state.code = "invalid_params";
                return;
            }
            state.bytes += UTF8_ENCODER.encode(key).byteLength + 3;
            if (state.bytes > maxBytes) {
                state.ok = false;
                state.code = "payload_too_large";
                return;
            }
            walkPayloadNode(node[key], depth + 1, maxBytes, state);
            if (!state.ok) {
                return;
            }
        }
    } else {
        state.ok = false;
        state.code = "invalid_params";
        return;
    }

    if (state.bytes > maxBytes) {
        state.ok = false;
        state.code = "payload_too_large";
    }
}
