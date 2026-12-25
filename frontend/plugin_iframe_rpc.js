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
const EMPTY_PLUGIN_EVENT_PERMISSIONS = Object.freeze({
    approvedHost: new Set(),
    permissions: new Set(),
    rawApprovedHost: null,
    rawPermissions: null,
});
const EXTERNAL_FORBIDDEN_SHELL_EVENT_TOPICS = new Set(["logging:changed"]);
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
const INTERACTIVE_MODAL_RPC_METHODS = new Set(["shell.showConfirm", "shell.showPrompt"]);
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
export const MAX_RPC_PAYLOAD_NODES = 16_384;
export const MAX_RPC_REQUESTS_PER_SECOND = 120;
const PLUGIN_EVENT_PERMISSION_CACHE = new WeakMap();
const PUBLIC_EXTERNAL_CONFIG_MODULES = new Set(["editor", "global"]);
const RATE_WINDOW_MS = 1_000;
const SYSTEM_FS_RPC_METHODS = new Map([
    ["systemFs.cancelJob", (api, params) => api.cancelJob(params.jobId)],
    [
        "systemFs.compressEntries",
        (api, params) =>
            api.compressEntries(params.paths, params.targetArchivePath, params.options ?? null),
    ],
    [
        "systemFs.copyEntries",
        (api, params) => api.copyEntries(params.sourcePaths, params.targetDir, params.options ?? null),
    ],
    [
        "systemFs.createDirectory",
        (api, params) => api.createDirectory(params.parentPath, params.name),
    ],
    ["systemFs.createFile", (api, params) => api.createFile(params.parentPath, params.name)],
    [
        "systemFs.deletePermanently",
        (api, params) => api.deletePermanently(params.paths, params.options ?? null),
    ],
    ["systemFs.emptyTrash", (api) => api.emptyTrash()],
    ["systemFs.getCapabilities", (api) => api.getCapabilities()],
    [
        "systemFs.listDirectory",
        (api, params) => api.listDirectory(params.path, params.options ?? null),
    ],
    ["systemFs.listOpenWithApps", (api, params) => api.listOpenWithApps(params.path)],
    ["systemFs.listPlaces", (api) => api.listPlaces()],
    ["systemFs.listRecents", (api, params) => api.listRecents(params.options ?? null)],
    ["systemFs.listTrash", (api) => api.listTrash()],
    [
        "systemFs.moveEntries",
        (api, params) => api.moveEntries(params.sourcePaths, params.targetDir, params.options ?? null),
    ],
    ["systemFs.openTerminal", (api, params) => api.openTerminal(params.directoryPath)],
    ["systemFs.openWithApp", (api, params) => api.openWithApp(params.path, params.appId ?? null)],
    ["systemFs.renameEntry", (api, params) => api.renameEntry(params.path, params.newName)],
    ["systemFs.restoreTrashEntries", (api, params) => api.restoreTrashEntries(params.ids)],
    [
        "systemFs.searchDirectory",
        (api, params) => api.searchDirectory(params.rootPath, params.options ?? null),
    ],
    [
        "systemFs.setExecutable",
        (api, params) => api.setExecutable(params.path, Boolean(params.executable)),
    ],
    ["systemFs.statPath", (api, params) => api.statPath(params.path)],
    ["systemFs.trashEntries", (api, params) => api.trashEntries(params.paths)],
    ["systemFs.unwatchDirectory", (api, params) => api.unwatchDirectory(params.watchId)],
    ["systemFs.watchDirectory", (api, params) => api.watchDirectory(params.path)],
]);

export { PLUGIN_BRIDGE_PROTOCOL };

/**
 * Creates a host-side `plugin-bridge/1` RPC dispatcher bound to one verified external plugin's
 * scoped capabilities (`ScopedPluginTransport`, config, files, log, state, systemFs, shell,
 * windowShell, and optional `.nom` or file-handler callbacks).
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
 *   windowShellCallbacks?: { close?: () => void, focus?: () => void, getMetrics?: () => WindowMetrics, setDirty?: (dirty: boolean) => void, setHeaderBadge?: (text: string | null, tone?: string) => void, setTitle?: (title: string) => void, syncDrawers?: (payload: Record<string, any>) => void } | null,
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
    /** @type {Set<() => void>} */
    const activeInflightAborters = new Set();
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
        const topLevelId = isPlainObject(rawMessage)
            ? extractValidRequestId(/** @type {Record<string, any>} */ (rawMessage).id)
            : null;

        if (disposed || !options.isAlive()) {
            return buildErrorResponse(
                topLevelId,
                "plugin_unloaded",
                "Plugin sandbox is no longer active."
            );
        }
        if (typeof options.isCurrentEpoch === "function" && !options.isCurrentEpoch()) {
            return buildErrorResponse(
                topLevelId,
                "stale_vault_epoch",
                "Active vault changed before plugin request could execute."
            );
        }
        if (typeof options.isPluginActive === "function" && !options.isPluginActive()) {
            return buildErrorResponse(
                topLevelId,
                "plugin_disabled",
                "Plugin is currently disabled."
            );
        }
        if (!checkRateLimit()) {
            return buildErrorResponse(
                topLevelId,
                "rate_limit_exceeded",
                "Plugin exceeded the RPC request rate limit."
            );
        }
        if (inflightCount >= maxInflight) {
            return buildErrorResponse(
                topLevelId,
                "too_many_requests",
                "Plugin exceeded the maximum concurrent RPC request limit."
            );
        }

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
            const effectiveTimeoutMs = INTERACTIVE_MODAL_RPC_METHODS.has(method)
                ? null
                : rpcTimeoutMs;
            const result = await awaitWithTimeout(
                Promise.resolve().then(() => handler(params)),
                effectiveTimeoutMs,
                activeInflightAborters
            );
            if (disposed || !options.isAlive()) {
                return buildErrorResponse(
                    id,
                    "plugin_unloaded",
                    "Plugin sandbox is no longer active."
                );
            }
            if (typeof options.isCurrentEpoch === "function" && !options.isCurrentEpoch()) {
                return buildErrorResponse(
                    id,
                    "stale_vault_epoch",
                    "Active vault changed before plugin request completed."
                );
            }
            if (typeof options.isPluginActive === "function" && !options.isPluginActive()) {
                return buildErrorResponse(id, "plugin_disabled", "Plugin is currently disabled.");
            }
            return /** @type {PluginBridgeResponse} */ ({
                id,
                ok: true,
                protocol: PLUGIN_BRIDGE_PROTOCOL,
                result: result === undefined ? null : result,
                type: "rpc:response",
            });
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
            for (const abortInflight of [...activeInflightAborters]) {
                abortInflight();
            }
            activeInflightAborters.clear();
        },
        handleRequest,
    };
}

/**
 * Validates nesting depth, node count, prototype-pollution keys, and bounded UTF-8 size in a
 * single zero-allocation traversal before dispatching untrusted RPC payloads.
 * @param {unknown} value Candidate JSON-compatible payload.
 * @param {number} maxBytes Maximum permitted UTF-8 byte budget.
 * @returns {{ bytes: number, code: string | null, ok: boolean }}
 */
export function inspectUntrustedPayloadBounds(value, maxBytes) {
    const budget = { bytes: 0, code: null, nodes: 0, ok: true };
    walkPayloadNode(value, 0, maxBytes, budget);
    return { bytes: budget.bytes, code: budget.code, ok: budget.ok };
}

/**
 * Filters and sanitizes a `CoreEventEnvelope` for forwarding to an external plugin sandbox
 * according strictly to the plugin's verified permissions and approved host permissions.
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
    const { approvedHost, permissions } = resolvePluginEventPermissions(plugin);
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
        if (
            !permissions.has("config:read") ||
            !isReadableExternalConfigScope(envelope.event.scope, pluginId)
        ) {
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
    const messageRecord = /** @type {Record<string, any>} */ (rawMessage);
    const candidateId = extractValidRequestId(messageRecord.id);
    if (messageRecord.protocol !== PLUGIN_BRIDGE_PROTOCOL) {
        return {
            code: "invalid_protocol",
            id: candidateId,
            message: `Unsupported plugin bridge protocol (expected ${PLUGIN_BRIDGE_PROTOCOL}).`,
            ok: false,
        };
    }
    if (messageRecord.type !== "rpc:request") {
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
        typeof messageRecord.method !== "string" ||
        messageRecord.method.trim().length === 0 ||
        messageRecord.method.length > MAX_RPC_METHOD_LENGTH
    ) {
        return {
            code: "unknown_method",
            id: candidateId,
            message: "RPC method name is missing or invalid.",
            ok: false,
        };
    }
    const rawParams = messageRecord.params === undefined ? {} : messageRecord.params;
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
        method: messageRecord.method,
        ok: true,
        params: /** @type {Record<string, any>} */ (rawParams),
    };
}

function awaitWithTimeout(promise, timeoutMs, activeInflightAborters) {
    return new Promise((resolve, reject) => {
        let settled = false;
        /** @type {ReturnType<typeof setTimeout> | null} */
        let timerId = null;

        const cleanupTracking = () => {
            if (timerId !== null) {
                clearTimeout(timerId);
                timerId = null;
            }
            activeInflightAborters.delete(abortOnDispose);
        };

        const abortOnDispose = () => {
            if (settled) {
                return;
            }
            settled = true;
            cleanupTracking();
            reject(
                new TransportError(
                    "plugin_unloaded",
                    "Plugin sandbox is no longer active.",
                    "plugin-bridge/1"
                )
            );
        };

        activeInflightAborters.add(abortOnDispose);

        if (timeoutMs !== null) {
            timerId = setTimeout(() => {
                if (settled) {
                    return;
                }
                settled = true;
                cleanupTracking();
                reject(
                    new TransportError(
                        "rpc_timeout",
                        "Plugin RPC call timed out on the host.",
                        "plugin-bridge/1"
                    )
                );
            }, timeoutMs);
            const timerHandle = /** @type {{ unref?: () => void }} */ (
                /** @type {unknown} */ (timerId)
            );
            if (typeof timerHandle?.unref === "function") {
                timerHandle.unref();
            }
        }

        promise.then(
            (value) => {
                if (settled) {
                    return;
                }
                settled = true;
                cleanupTracking();
                resolve(value);
            },
            (error) => {
                if (settled) {
                    return;
                }
                settled = true;
                cleanupTracking();
                reject(error);
            }
        );
    });
}

function buildErrorResponse(id, code, message, details = null) {
    /** @type {PluginBridgeErrorPayload} */
    const errorPayload = { code, message };
    if (details !== null && typeof details.expectedRevision === "string") {
        errorPayload.expectedRevision = details.expectedRevision;
    }
    if (details !== null && Object.hasOwn(details, "currentRevision")) {
        errorPayload.currentRevision = details.currentRevision;
    }
    return /** @type {PluginBridgeResponse} */ ({
        error: errorPayload,
        id,
        ok: false,
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:response",
    });
}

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
        windowShellCallbacks = null,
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
        ["config.get", (params) => scopedConfig.get(params.scope, params.key ?? null)],
        [
            "config.removeOption",
            (params) => scopedConfig.removeOption(params.key, params.scope ?? null),
        ],
        [
            "config.setOption",
            (params) => scopedConfig.setOption(params.key, params.value, params.scope ?? null),
        ],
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
    attachWindowShellRpcMethods(table, windowShellCallbacks);
    attachSurfaceRpcMethods(table, nomCallbacks, fileCallbacks, scopedTransport, plugin);
    return table;
}

function attachShellRpcMethods(table, shellApi) {
    if (shellApi === null) {
        return;
    }
    table.set("shell.closeSettings", () => {
        shellApi.closeSettings();
        return true;
    });
    table.set("shell.closeWindow", (params) => shellApi.closeWindow(String(params.windowId ?? "")));
    table.set("shell.copyText", (params) => shellApi.copyText(String(params.text ?? "")));
    table.set("shell.emit", (params) => {
        const eventName = params.eventName;
        if (
            isReservedShellEventTopic(eventName) ||
            EXTERNAL_FORBIDDEN_SHELL_EVENT_TOPICS.has(String(eventName).trim())
        ) {
            throw new TransportError(
                "permission_denied",
                `Plugins may not emit reserved shell event topic ${String(eventName)}.`,
                "plugin-bridge/1"
            );
        }
        shellApi.emit(String(eventName), params.payload);
        return true;
    });
    table.set("shell.focusWindow", (params) => shellApi.focusWindow(String(params.windowId ?? "")));
    table.set("shell.getFocusedWindowId", () => shellApi.getFocusedWindowId());
    table.set("shell.getOpenWindows", () => shellApi.getOpenWindows());
    table.set("shell.getPlatformCapabilities", () => shellApi.getPlatformCapabilities());
    table.set("shell.getTheme", () => shellApi.getTheme());
    table.set("shell.getVaultEpoch", () => shellApi.getVaultEpoch());
    table.set("shell.notify", (params) => {
        const tone =
            params.tone === "error" || params.tone === "warn" || params.tone === "success"
                ? params.tone
                : "info";
        shellApi.notify(String(params.message ?? ""), tone);
        return true;
    });
    table.set("shell.openEntity", (params) =>
        shellApi.openEntity(
            String(params.entityId ?? ""),
            typeof params.blockId === "string" ? params.blockId : null,
            isPlainObject(params.options) ? params.options : {}
        )
    );
    table.set("shell.openSettings", (params) => {
        shellApi.openSettings(params.tabId);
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
    table.set("shell.spawnWindow", (params) =>
        shellApi.spawnWindow(
            String(params.typeId ?? ""),
            isPlainObject(params.options) ? params.options : {}
        )
    );
}

function attachWindowShellRpcMethods(table, windowShellCallbacks) {
    if (!windowShellCallbacks) {
        return;
    }
    table.set("windowShell.close", () => {
        windowShellCallbacks.close?.();
        return true;
    });
    table.set("windowShell.focus", () => {
        windowShellCallbacks.focus?.();
        return true;
    });
    table.set("windowShell.getMetrics", () => windowShellCallbacks.getMetrics?.() ?? null);
    table.set("windowShell.setDirty", (params) => {
        windowShellCallbacks.setDirty?.(Boolean(params.dirty));
        return true;
    });
    table.set("windowShell.setHeaderBadge", (params) => {
        windowShellCallbacks.setHeaderBadge?.(
            typeof params.text === "string" ? params.text : null,
            typeof params.tone === "string" ? params.tone : "info"
        );
        return true;
    });
    table.set("windowShell.setTitle", (params) => {
        windowShellCallbacks.setTitle?.(String(params.title ?? ""));
        return true;
    });
    table.set("windowShell.syncDrawers", (params) => {
        windowShellCallbacks.syncDrawers?.(params);
        return true;
    });
}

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

function extractValidRequestId(rawId) {
    if (typeof rawId === "number" && Number.isSafeInteger(rawId) && rawId > 0) {
        return rawId;
    }
    if (typeof rawId === "string" && rawId.length > 0 && rawId.length <= 64) {
        return rawId;
    }
    return null;
}

function isPlainObject(value) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return false;
    }
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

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

function measureUtf8ByteLength(text, maxAllowedBytes) {
    let bytes = 0;
    for (let index = 0; index < text.length; index += 1) {
        const codeUnit = text.charCodeAt(index);
        if (codeUnit < 0x80) {
            bytes += 1;
        } else if (codeUnit < 0x800) {
            bytes += 2;
        } else if (codeUnit >= 0xd800 && codeUnit <= 0xdbff && index + 1 < text.length) {
            const nextUnit = text.charCodeAt(index + 1);
            if (nextUnit >= 0xdc00 && nextUnit <= 0xdfff) {
                bytes += 4;
                index += 1;
            } else {
                bytes += 3;
            }
        } else {
            bytes += 3;
        }
        if (bytes > maxAllowedBytes) {
            return -1;
        }
    }
    return bytes;
}

function resolvePluginEventPermissions(plugin) {
    if (!plugin || typeof plugin !== "object") {
        return EMPTY_PLUGIN_EVENT_PERMISSIONS;
    }
    const rawPermissions = Array.isArray(plugin.permissions) ? plugin.permissions : null;
    const rawApprovedHost = Array.isArray(plugin.approvedHostPermissions)
        ? plugin.approvedHostPermissions
        : null;
    const cached = PLUGIN_EVENT_PERMISSION_CACHE.get(plugin);
    if (
        cached !== undefined &&
        cached.rawPermissions === rawPermissions &&
        cached.rawApprovedHost === rawApprovedHost
    ) {
        return cached;
    }
    const entry = {
        approvedHost: new Set(rawApprovedHost ?? []),
        permissions: new Set(rawPermissions ?? []),
        rawApprovedHost,
        rawPermissions,
    };
    PLUGIN_EVENT_PERMISSION_CACHE.set(plugin, entry);
    return entry;
}

function walkPayloadNode(node, depth, maxBytes, state) {
    if (!state.ok) {
        return;
    }
    state.nodes += 1;
    if (state.nodes > MAX_RPC_PAYLOAD_NODES) {
        state.ok = false;
        state.code = "payload_too_large";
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
        const remainingBudget = maxBytes - state.bytes;
        if (node.length + 2 > remainingBudget) {
            state.ok = false;
            state.code = "payload_too_large";
            return;
        }
        const byteLength = measureUtf8ByteLength(node, remainingBudget - 2);
        if (byteLength < 0) {
            state.ok = false;
            state.code = "payload_too_large";
            return;
        }
        state.bytes += byteLength + 2;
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
            const remainingBudget = maxBytes - state.bytes;
            if (key.length + 3 > remainingBudget) {
                state.ok = false;
                state.code = "payload_too_large";
                return;
            }
            const keyByteLength = measureUtf8ByteLength(key, remainingBudget - 3);
            if (keyByteLength < 0) {
                state.ok = false;
                state.code = "payload_too_large";
                return;
            }
            state.bytes += keyByteLength + 3;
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
