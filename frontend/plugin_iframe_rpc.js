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
const MAX_CONCURRENT_PLUGIN_MODALS = 1;
const MAX_ERROR_MESSAGE_CHARS = 512;
const MAX_HEADER_ACTIONS = 6;
const MAX_ICON_NAME_CHARS = 32;
export const MAX_INFLIGHT_RPC_REQUESTS = 32;
const MAX_LABEL_CHARS = 80;
const MAX_MODAL_BODY_CHARS = 2_000;
const MAX_PROMPT_FIELD_CHARS = 512;
export const MAX_RPC_DEPTH = 16;
export const MAX_RPC_METHOD_LENGTH = 96;
export const MAX_RPC_PAYLOAD_BYTES = 1_048_576;
export const MAX_RPC_PAYLOAD_NODES = 16_384;
export const MAX_RPC_REQUESTS_PER_SECOND = 120;
const MAX_STATE_VERSION = 0xffff_ffff;
const MAX_TITLE_CHARS = 160;
const MAX_UNMOUNT_STATE_SAVES = 4;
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
 *   globalObject?: typeof globalThis | Record<string, any> | null,
 *   isAlive: () => boolean,
 *   isAuthorizedInteractive?: () => boolean,
 *   isCurrentEpoch?: () => boolean,
 *   isModalOpen?: () => boolean,
 *   isPluginActive?: () => boolean,
 *   maxInflight?: number,
 *   maxPayloadBytes?: number,
 *   maxRequestsPerSecond?: number,
 *   nomCallbacks?: Record<string, any> | null,
 *   now?: () => number,
 *   onCustomShellEvent?: (eventName: string, payload: unknown) => void,
 *   plugin: PluginDescriptor | { approvedHostPermissions?: Array<string>, id: string, origin?: string, permissions?: Array<string> },
 *   rpcTimeoutMs?: number,
 *   scopedConfig: Readonly<PluginConfigApi>,
 *   scopedFiles?: Readonly<PluginFilesApi> | null,
 *   scopedLog: Readonly<PluginLogApi>,
 *   scopedState?: Readonly<PluginStateApi> | null,
 *   scopedSystemFs?: Readonly<SystemFsHostApi> | null,
 *   scopedTransport: Readonly<ScopedPluginTransport>,
 *   sharedModalState?: { activeCount: number } | null,
 *   shellApi?: Readonly<ShellPluginApi> | null,
 *   windowShellCallbacks?: { close?: () => void, focus?: () => void, getMetrics?: () => WindowMetrics, setBeforeCloseGuardActive?: (active: boolean) => void, setDirty?: (dirty: boolean) => void, setHeaderActions?: (actions: WindowHeaderActionDescriptor[]) => void, setHeaderBadge?: (text: string | null, tone?: string) => void, setIcon?: (iconName: string) => void, setSubtitle?: (subtitle: string | null) => void, setTitle?: (title: string) => void, syncDrawers?: (payload: Record<string, any>) => void } | null,
 * }} options Bound host capabilities and limits.
 * @returns {{ beginUnmount: () => void, dispose: () => void, handleRequest: (rawMessage: unknown) => Promise<PluginBridgeResponse>, handleUnmountStateSave: (rawMessage: unknown) => Promise<PluginBridgeResponse> }}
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
    /** @type {Set<() => void>} */
    const activeModalReleasers = new Set();
    const methodTable = buildRpcMethodTable(options, activeModalReleasers);

    let disposed = false;
    let unmounting = false;
    let unmountStateSaveCount = 0;
    let inflightCount = 0;
    /** @type {Set<() => void>} */
    const activeInflightAborters = new Set();
    const rateLimiter = createSlidingWindowRateLimiter(
        maxRequestsPerSecond,
        RATE_WINDOW_MS,
        nowFunction
    );

    const abortInflightAndModals = () => {
        for (const releaseModal of [...activeModalReleasers]) {
            releaseModal();
        }
        activeModalReleasers.clear();
        for (const abortInflight of [...activeInflightAborters]) {
            abortInflight();
        }
        activeInflightAborters.clear();
    };

    const handleRequest = async (rawMessage) => {
        const topLevelId = isPlainObject(rawMessage)
            ? extractValidRequestId(/** @type {Record<string, any>} */ (rawMessage).id)
            : null;

        if (disposed || unmounting || !options.isAlive()) {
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
        if (!rateLimiter.allow()) {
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
            if (disposed || unmounting || !options.isAlive()) {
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

    const handleUnmountStateSave = async (rawMessage) => {
        const topLevelId = isPlainObject(rawMessage)
            ? extractValidRequestId(/** @type {Record<string, any>} */ (rawMessage).id)
            : null;
        if (disposed || !unmounting) {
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
        if (unmountStateSaveCount >= MAX_UNMOUNT_STATE_SAVES || !rateLimiter.allow()) {
            return buildErrorResponse(
                topLevelId,
                "rate_limit_exceeded",
                "Plugin exceeded unmount state flush limit."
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
        if (validated.method !== "state.save") {
            return buildErrorResponse(
                validated.id,
                "plugin_unloaded",
                "Plugin sandbox is unmounting."
            );
        }
        const saveHandler = methodTable.get("state.save");
        if (typeof saveHandler !== "function") {
            return buildErrorResponse(
                validated.id,
                "plugin_unloaded",
                "Plugin sandbox is unmounting."
            );
        }
        unmountStateSaveCount += 1;
        try {
            // Invoke saveHandler synchronously before awaiting so FIFO unmount teardown never
            // drops a graceful dirty-provider flush.
            const pendingResult = saveHandler(validated.params ?? {});
            const result = await pendingResult;
            return /** @type {PluginBridgeResponse} */ ({
                id: validated.id,
                ok: true,
                protocol: PLUGIN_BRIDGE_PROTOCOL,
                result: result === undefined ? null : result,
                type: "rpc:response",
            });
        } catch (error) {
            return buildErrorResponseFromException(validated.id, error);
        }
    };

    return {
        beginUnmount() {
            unmounting = true;
            abortInflightAndModals();
        },
        dispose() {
            disposed = true;
            unmounting = true;
            rateLimiter.reset();
            abortInflightAndModals();
        },
        handleRequest,
        handleUnmountStateSave,
    };
}

/**
 * Creates an `O(1)` amortized circular-buffer sliding-window rate limiter without `Array.shift()`.
 * @param {number} maxCount Maximum permitted events inside one sliding window.
 * @param {number} [windowMs] Sliding window duration in milliseconds.
 * @param {() => number} [nowFunction] Clock source returning milliseconds.
 * @returns {{ allow: () => boolean, reset: () => void }}
 */
export function createSlidingWindowRateLimiter(
    maxCount,
    windowMs = RATE_WINDOW_MS,
    nowFunction = () => Date.now()
) {
    const capacity = Number.isSafeInteger(maxCount) && maxCount > 0 ? maxCount : 1;
    const effectiveWindowMs =
        typeof windowMs === "number" && Number.isFinite(windowMs) && windowMs > 0
            ? windowMs
            : RATE_WINDOW_MS;
    const timestamps = new Float64Array(capacity);
    let head = 0;
    let count = 0;

    return {
        allow() {
            const nowMs = nowFunction();
            while (count > 0 && nowMs - timestamps[head] >= effectiveWindowMs) {
                head = (head + 1) % capacity;
                count -= 1;
            }
            if (count >= capacity) {
                return false;
            }
            const tail = (head + count) % capacity;
            timestamps[tail] = nowMs;
            count += 1;
            return true;
        },
        reset() {
            head = 0;
            count = 0;
        },
    };
}

/**
 * Validates and extracts a `plugin-bridge/1` RPC request identifier (`1..MAX_SAFE_INTEGER` or
 * non-empty string up to `64` characters), returning `null` for malformed identifiers.
 * @param {unknown} rawId Untrusted candidate request identifier.
 * @returns {number | string | null}
 */
export function extractValidRequestId(rawId) {
    if (typeof rawId === "number" && Number.isSafeInteger(rawId) && rawId > 0) {
        return rawId;
    }
    if (typeof rawId === "string" && rawId.length > 0 && rawId.length <= 64) {
        return rawId;
    }
    return null;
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
        const safeCode =
            typeof error.code === "string" && error.code.trim().length > 0
                ? clampString(error.code.trim(), MAX_LABEL_CHARS)
                : "rpc_error";
        const normalizedMessage =
            typeof error.message === "string"
                ? error.message.replace(/[\r\n\t]+/g, " ").trim()
                : "";
        const safeMessage =
            normalizedMessage.length > 0
                ? clampString(normalizedMessage, MAX_ERROR_MESSAGE_CHARS)
                : "Plugin RPC operation failed.";
        return buildErrorResponse(id, safeCode, safeMessage, details);
    }
    return buildErrorResponse(id, "rpc_error", "Plugin RPC operation failed.");
}

function buildRpcMethodTable(options, activeModalReleasers) {
    const {
        fileCallbacks = null,
        globalObject = globalThis,
        isAuthorizedInteractive: explicitInteractiveCheck = null,
        isModalOpen: explicitModalCheck = null,
        nomCallbacks = null,
        onCustomShellEvent = null,
        plugin,
        scopedConfig,
        scopedFiles = null,
        scopedLog,
        scopedState = null,
        scopedSystemFs = null,
        scopedTransport,
        sharedModalState = null,
        shellApi = null,
        windowShellCallbacks = null,
    } = options;
    const pluginId = String(plugin?.id ?? "");
    const isCore = plugin?.origin === "core";
    const modalState =
        sharedModalState && typeof sharedModalState === "object"
            ? sharedModalState
            : { activeCount: 0 };

    const isInteractiveAuthorized = () => {
        if (typeof explicitInteractiveCheck === "function") {
            return Boolean(explicitInteractiveCheck());
        }
        const shellRecord = /** @type {Record<string, any> | null} */ (shellApi);
        if (typeof shellRecord?.isAuthorizedInteractive === "function") {
            return Boolean(shellRecord.isAuthorizedInteractive());
        }
        if (shellApi !== null && typeof shellApi.getFocusedWindowId === "function") {
            return shellApi.getFocusedWindowId() !== null;
        }
        return true;
    };

    const isModalOpen = () => {
        if (typeof explicitModalCheck === "function" && explicitModalCheck()) {
            return true;
        }
        return typeof shellApi?.isModalOpen === "function" ? Boolean(shellApi.isModalOpen()) : false;
    };

    const requireExternalLaunchActivation = (methodLabel) => {
        if (!isInteractiveAuthorized()) {
            throw new TransportError(
                "permission_denied",
                `Plugin ${pluginId} requires active focus to invoke ${methodLabel}.`,
                "plugin-bridge/1"
            );
        }
        const userActivation = globalObject?.navigator?.userActivation;
        if (userActivation && !userActivation.isActive) {
            throw new TransportError(
                "permission_denied",
                `Plugin ${pluginId} requires active user interaction to invoke ${methodLabel}.`,
                "plugin-bridge/1"
            );
        }
    };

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
            "log.batch",
            (params) => {
                if (!Array.isArray(params.entries)) {
                    throw new TransportError(
                        "invalid_params",
                        "log.batch requires an array of log entries.",
                        "plugin-bridge/1"
                    );
                }
                const sanitizedEntries = [];
                const limit = Math.min(params.entries.length, 32);
                for (let index = 0; index < limit; index += 1) {
                    const entry = params.entries[index];
                    if (!isPlainObject(entry)) {
                        continue;
                    }
                    sanitizedEntries.push({
                        event: String(entry.event ?? "plugin.event"),
                        fields: isPlainObject(entry.fields) ? entry.fields : {},
                        level: String(entry.level ?? "info"),
                        message: typeof entry.message === "string" ? entry.message : null,
                    });
                }
                if (typeof scopedLog.batch === "function") {
                    return scopedLog.batch(sanitizedEntries);
                }
                return Promise.resolve({ droppedCount: sanitizedEntries.length, recordedCount: 0 });
            },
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
            (params) => {
                const expectedVaultEpoch = parseExpectedVaultEpoch(params.expectedVaultEpoch);
                if (scopedState && typeof scopedState.clear === "function") {
                    return Promise.resolve(scopedState.clear(expectedVaultEpoch)).then((saved) => ({
                        saved: Boolean(saved),
                    }));
                }
                return scopedTransport.pluginClearWorkspaceState(pluginId, expectedVaultEpoch);
            },
        ],
        [
            "state.load",
            () =>
                scopedState && typeof scopedState.load === "function"
                    ? scopedState.load()
                    : scopedTransport.pluginGetWorkspaceState(pluginId),
        ],
        [
            "state.save",
            (params) => {
                const version = parseStateVersion(params.version);
                const expectedVaultEpoch = parseExpectedVaultEpoch(params.expectedVaultEpoch);
                if (scopedState && typeof scopedState.save === "function") {
                    return Promise.resolve(
                        scopedState.save(params.data, {
                            expectedVaultEpoch,
                            immediate: true,
                            version,
                        })
                    ).then((saved) => ({ saved: Boolean(saved) }));
                }
                return scopedTransport.pluginSaveWorkspaceState(
                    pluginId,
                    version,
                    params.data,
                    expectedVaultEpoch
                );
            },
        ],
        [
            "transport.appendBlock",
            (params) => invokeOptionalTransport("appendBlock", [params.request ?? params]),
        ],
        [
            "transport.beginChangeGroup",
            (params) => invokeOptionalTransport("beginChangeGroup", [params.request ?? params]),
        ],
        [
            "transport.call",
            (params) => {
                const command = String(params.command ?? "");
                if (command === "open_file_externally" && !isCore) {
                    requireExternalLaunchActivation("open_file_externally");
                }
                return scopedTransport.call(
                    command,
                    isPlainObject(params.args) ? params.args : {}
                );
            },
        ],
        [
            "transport.cancelChangeGroup",
            (params) =>
                invokeOptionalTransport("cancelChangeGroup", [
                    params.changeGroupId ?? params.groupId,
                    params.reason ?? null,
                ]),
        ],
        [
            "transport.createBinaryVaultFile",
            (params) =>
                scopedTransport.pluginCreateBinaryVaultFile(
                    pluginId,
                    params.relativePath,
                    params.bytesBase64 ?? ""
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
            "transport.deleteBlock",
            (params) => invokeOptionalTransport("deleteBlock", [params.request ?? params]),
        ],
        [
            "transport.deleteEntity",
            (params) =>
                invokeOptionalTransport("deleteEntity", [
                    params.entityId,
                    params.expectedRevision ?? null,
                    params.changeGroupId ?? null,
                ]),
        ],
        [
            "transport.finishChangeGroup",
            (params) =>
                invokeOptionalTransport("finishChangeGroup", [
                    params.changeGroupId ?? params.groupId,
                ]),
        ],
        ["transport.getActiveSchema", () => invokeOptionalTransport("getActiveSchema", [])],
        [
            "transport.getChangeGroup",
            (params) =>
                invokeOptionalTransport("getChangeGroup", [params.changeGroupId ?? params.groupId]),
        ],
        [
            "transport.getEntity",
            (params) => invokeOptionalTransport("getEntity", [params.entityId]),
        ],
        [
            "transport.getHistorySnapshot",
            (params) => invokeOptionalTransport("getHistorySnapshot", [params.entryId]),
        ],
        [
            "transport.getSyncRulesFor",
            (params) => scopedTransport.pluginGetSyncRulesFor(pluginId, params.relativePath),
        ],
        [
            "transport.insertBlockAfter",
            (params) => invokeOptionalTransport("insertBlockAfter", [params.request ?? params]),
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
            "transport.listDocumentHistory",
            (params) => invokeOptionalTransport("listDocumentHistory", [params.request ?? params]),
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
            "transport.moveBlock",
            (params) => invokeOptionalTransport("moveBlock", [params.request ?? params]),
        ],
        [
            "transport.moveEntity",
            (params) =>
                invokeOptionalTransport("moveEntity", [
                    params.entityId,
                    params.newRelativePath,
                    params.expectedRevision ?? null,
                    params.changeGroupId ?? null,
                ]),
        ],
        [
            "transport.openFileExternally",
            (params) => {
                if (!isCore) {
                    requireExternalLaunchActivation("transport.openFileExternally");
                }
                return invokeOptionalTransport("openFileExternally", [params.relativePath]);
            },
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
            "transport.removeEntityField",
            (params) => invokeOptionalTransport("removeEntityField", [params.request ?? params]),
        ],
        [
            "transport.restoreDocumentVersion",
            (params) =>
                invokeOptionalTransport("restoreDocumentVersion", [params.request ?? params]),
        ],
        [
            "transport.saveEntity",
            (params) =>
                invokeOptionalTransport("saveEntity", [
                    params.file,
                    params.expectedRevision,
                    params.changeGroupId ?? null,
                ]),
        ],
        [
            "transport.saveRawNom",
            (params) =>
                invokeOptionalTransport("saveRawNom", [
                    params.entityId,
                    params.rawSource,
                    params.expectedRevision,
                    params.changeGroupId ?? null,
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
            "transport.setEntityField",
            (params) => invokeOptionalTransport("setEntityField", [params.request ?? params]),
        ],
        [
            "transport.updateBlock",
            (params) => invokeOptionalTransport("updateBlock", [params.request ?? params]),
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
        table.set("files.createBinaryVaultFile", (params) =>
            scopedFiles.createBinaryVaultFile(params.relativePath, params.bytesBase64 ?? "")
        );
        table.set("files.createRawTextFile", (params) =>
            scopedFiles.createRawTextFile(params.relativePath, params.content ?? "")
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
    attachShellRpcMethods(
        table,
        shellApi,
        plugin,
        pluginId,
        isCore,
        modalState,
        activeModalReleasers,
        onCustomShellEvent
    );
    attachWindowShellRpcMethods(table, windowShellCallbacks, isInteractiveAuthorized, isModalOpen);
    attachSurfaceRpcMethods(
        table,
        nomCallbacks,
        fileCallbacks,
        plugin,
        requireExternalLaunchActivation
    );
    return table;
}

function attachShellRpcMethods(
    table,
    shellApi,
    plugin,
    pluginId,
    isCore,
    modalState,
    activeModalReleasers,
    onCustomShellEvent
) {
    if (shellApi === null) {
        return;
    }
    const pluginPermissions = resolvePluginEventPermissions(plugin);
    const runInteractiveModal = async (invokeModal) => {
        if (modalState.activeCount >= MAX_CONCURRENT_PLUGIN_MODALS) {
            throw new TransportError(
                "too_many_requests",
                "Plugin already has an active interactive modal dialog.",
                "plugin-bridge/1"
            );
        }
        modalState.activeCount += 1;
        let released = false;
        const release = () => {
            if (released) {
                return;
            }
            released = true;
            activeModalReleasers.delete(release);
            modalState.activeCount = Math.max(0, modalState.activeCount - 1);
        };
        activeModalReleasers.add(release);
        try {
            return await invokeModal();
        } finally {
            release();
        }
    };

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
        if (typeof onCustomShellEvent === "function") {
            onCustomShellEvent(String(eventName), params.payload);
        }
        return true;
    });
    table.set("shell.focusWindow", (params) => shellApi.focusWindow(String(params.windowId ?? "")));
    table.set("shell.getFocusedWindowId", () => shellApi.getFocusedWindowId());
    table.set("shell.getOpenWindows", () => shellApi.getOpenWindows());
    table.set("shell.getPlatformCapabilities", () => shellApi.getPlatformCapabilities());
    table.set("shell.getTheme", () => shellApi.getTheme());
    table.set("shell.getVaultEpoch", () => shellApi.getVaultEpoch());
    table.set("shell.getVaultSnapshot", () => {
        if (!isCore && !pluginPermissions.permissions.has("file:read")) {
            throw new TransportError(
                "permission_denied",
                `Plugin ${pluginId} lacks required permission file:read.`,
                "plugin-bridge/1"
            );
        }
        const snapshot =
            typeof shellApi.getVaultSnapshot === "function" ? shellApi.getVaultSnapshot() : null;
        if (!snapshot || typeof snapshot !== "object") {
            return null;
        }
        return {
            fileCount: Number.isFinite(snapshot.fileCount) ? snapshot.fileCount : 0,
            vaultName: typeof snapshot.vaultName === "string" ? snapshot.vaultName : "",
            vaultPath: typeof snapshot.vaultPath === "string" ? snapshot.vaultPath : "",
        };
    });
    table.set("shell.notify", (params) => {
        const tone =
            params.tone === "error" || params.tone === "warn" || params.tone === "success"
                ? params.tone
                : "info";
        shellApi.notify(clampString(String(params.message ?? ""), MAX_MODAL_BODY_CHARS), tone);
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
        const targetTabId = isCore
            ? params.tabId
            : normalizeExternalSettingsTabId(pluginId, params.tabId);
        shellApi.openSettings(targetTabId);
        return true;
    });
    table.set("shell.openVaultFile", (params) =>
        typeof shellApi.openVaultFile === "function"
            ? shellApi.openVaultFile(
                  String(params.relativePath ?? ""),
                  isPlainObject(params.options) ? params.options : {}
              )
            : false
    );
    table.set("shell.showConfirm", (params) =>
        runInteractiveModal(() =>
            shellApi.showConfirm({
                body:
                    typeof params.body === "string"
                        ? clampString(params.body, MAX_MODAL_BODY_CHARS)
                        : "",
                cancelLabel: clampOptionalString(params.cancelLabel, MAX_LABEL_CHARS),
                confirmDanger: Boolean(params.confirmDanger),
                confirmLabel: clampOptionalString(params.confirmLabel, MAX_LABEL_CHARS),
                title: clampString(String(params.title ?? "Confirm"), MAX_TITLE_CHARS),
            })
        )
    );
    table.set("shell.showPrompt", (params) =>
        runInteractiveModal(() =>
            shellApi.showPrompt({
                confirmLabel: clampOptionalString(params.confirmLabel, MAX_LABEL_CHARS),
                defaultValue: clampOptionalString(params.defaultValue, MAX_PROMPT_FIELD_CHARS),
                label: clampOptionalString(params.label, MAX_TITLE_CHARS),
                placeholder: clampOptionalString(params.placeholder, MAX_PROMPT_FIELD_CHARS),
                selectStem: Boolean(params.selectStem),
                title: clampString(String(params.title ?? "Input"), MAX_TITLE_CHARS),
            })
        )
    );
    table.set("shell.spawnWindow", (params) =>
        shellApi.spawnWindow(
            String(params.typeId ?? ""),
            isPlainObject(params.options) ? params.options : {}
        )
    );
}

function attachWindowShellRpcMethods(
    table,
    windowShellCallbacks,
    isInteractiveAuthorized,
    isModalOpen
) {
    if (!windowShellCallbacks) {
        return;
    }
    table.set("windowShell.close", () => {
        windowShellCallbacks.close?.();
        return true;
    });
    table.set("windowShell.focus", () => {
        if (isModalOpen() || !isInteractiveAuthorized()) {
            return false;
        }
        windowShellCallbacks.focus?.();
        return true;
    });
    table.set("windowShell.getMetrics", () => windowShellCallbacks.getMetrics?.() ?? null);
    table.set("windowShell.setBeforeCloseGuardActive", (params) => {
        windowShellCallbacks.setBeforeCloseGuardActive?.(Boolean(params.active));
        return true;
    });
    table.set("windowShell.setDirty", (params) => {
        windowShellCallbacks.setDirty?.(Boolean(params.dirty));
        return true;
    });
    table.set("windowShell.setHeaderActions", (params) => {
        windowShellCallbacks.setHeaderActions?.(sanitizeHeaderActionDescriptors(params.actions));
        return true;
    });
    table.set("windowShell.setHeaderBadge", (params) => {
        windowShellCallbacks.setHeaderBadge?.(
            typeof params.text === "string" ? clampString(params.text, MAX_LABEL_CHARS) : null,
            typeof params.tone === "string" ? params.tone : "info"
        );
        return true;
    });
    table.set("windowShell.setIcon", (params) => {
        const iconName = sanitizeIconName(params.icon);
        if (iconName !== null) {
            windowShellCallbacks.setIcon?.(iconName);
        }
        return true;
    });
    table.set("windowShell.setSubtitle", (params) => {
        windowShellCallbacks.setSubtitle?.(
            typeof params.subtitle === "string"
                ? clampString(params.subtitle, MAX_TITLE_CHARS)
                : null
        );
        return true;
    });
    table.set("windowShell.setTitle", (params) => {
        windowShellCallbacks.setTitle?.(
            clampString(String(params.title ?? ""), MAX_TITLE_CHARS)
        );
        return true;
    });
    table.set("windowShell.syncDrawers", (params) => {
        windowShellCallbacks.syncDrawers?.(params);
        return true;
    });
}

function attachSurfaceRpcMethods(
    table,
    nomCallbacks,
    fileCallbacks,
    plugin,
    requireExternalLaunchActivation
) {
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
            if (!isPlainObject(params.block)) {
                throw new TransportError(
                    "invalid_params",
                    "nom.inputBlock requires a plain object block payload.",
                    "plugin-bridge/1"
                );
            }
            nomCallbacks.onInputBlock?.(params.block);
            return true;
        });
        table.set("nom.inputFile", (params) => {
            if (!isPlainObject(params.file)) {
                throw new TransportError(
                    "invalid_params",
                    "nom.inputFile requires a plain object file payload.",
                    "plugin-bridge/1"
                );
            }
            nomCallbacks.onInputFile?.(params.file);
            return true;
        });
        table.set("nom.mutateBlock", (params) => {
            if (!isPlainObject(params.block)) {
                throw new TransportError(
                    "invalid_params",
                    "nom.mutateBlock requires a plain object block payload.",
                    "plugin-bridge/1"
                );
            }
            nomCallbacks.onMutateBlock?.(params.block);
            return true;
        });
        table.set("nom.mutateFile", (params) => {
            if (!isPlainObject(params.file)) {
                throw new TransportError(
                    "invalid_params",
                    "nom.mutateFile requires a plain object file payload.",
                    "plugin-bridge/1"
                );
            }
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
        const approvedHost = new Set(
            Array.isArray(plugin?.approvedHostPermissions) ? plugin.approvedHostPermissions : []
        );
        const isCore = plugin?.origin === "core";
        table.set("file.openExternally", () => {
            if (!permissions.has("file:read")) {
                throw new TransportError(
                    "permission_denied",
                    `Plugin ${String(plugin?.id ?? "")} lacks required permission file:read.`,
                    "plugin-bridge/1"
                );
            }
            if (!isCore) {
                if (!permissions.has("os:launch") || !approvedHost.has("os:launch")) {
                    throw new TransportError(
                        "permission_denied",
                        `Plugin ${String(plugin?.id ?? "")} lacks declared and approved host permission os:launch.`,
                        "plugin-bridge/1"
                    );
                }
                requireExternalLaunchActivation("file.openExternally");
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

function clampOptionalString(rawValue, maxLength) {
    if (typeof rawValue !== "string") {
        return undefined;
    }
    return clampString(rawValue, maxLength);
}

function clampString(value, maxLength) {
    return value.length > maxLength ? value.slice(0, maxLength) : value;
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
        if (typeof pluginId !== "string" || pluginId.length === 0) {
            return false;
        }
        return scope.name === pluginId || scope.name.startsWith(`${pluginId}_`);
    }
    if (scope.kind === "module" || scope.kind === "section") {
        return PUBLIC_EXTERNAL_CONFIG_MODULES.has(scope.name);
    }
    return false;
}

function normalizeExternalSettingsTabId(pluginId, rawTabId) {
    if (typeof rawTabId !== "string") {
        return rawTabId;
    }
    const trimmed = rawTabId.trim();
    if (trimmed.length === 0 || pluginId.length === 0) {
        return trimmed;
    }
    const prefix = `${pluginId}:`;
    return trimmed.startsWith(prefix) ? trimmed : `${prefix}${trimmed}`;
}

function parseExpectedVaultEpoch(rawEpoch) {
    if (rawEpoch === undefined || rawEpoch === null) {
        return null;
    }
    if (typeof rawEpoch === "number" && Number.isSafeInteger(rawEpoch) && rawEpoch >= 0) {
        return rawEpoch;
    }
    throw new TransportError(
        "invalid_params",
        "expectedVaultEpoch must be null or a non-negative safe integer.",
        "plugin-bridge/1"
    );
}

function parseStateVersion(rawVersion) {
    if (rawVersion === undefined) {
        return 1;
    }
    if (
        typeof rawVersion === "number" &&
        Number.isSafeInteger(rawVersion) &&
        rawVersion >= 1 &&
        rawVersion <= MAX_STATE_VERSION
    ) {
        return rawVersion;
    }
    throw new TransportError(
        "invalid_params",
        "State version must be a safe integer in range [1, 4294967295].",
        "plugin-bridge/1"
    );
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

function sanitizeHeaderActionDescriptors(rawActions) {
    if (!Array.isArray(rawActions)) {
        return [];
    }
    /** @type {WindowHeaderActionDescriptor[]} */
    const sanitized = [];
    const seenIds = new Set();
    for (const item of rawActions) {
        if (sanitized.length >= MAX_HEADER_ACTIONS) {
            break;
        }
        if (!isPlainObject(item) || typeof item.id !== "string") {
            continue;
        }
        const id = clampString(item.id.trim(), MAX_LABEL_CHARS);
        if (id.length === 0 || seenIds.has(id)) {
            continue;
        }
        seenIds.add(id);
        /** @type {WindowHeaderActionDescriptor} */
        const descriptor = { id };
        const iconName = sanitizeIconName(item.icon);
        if (iconName !== null) {
            descriptor.icon = iconName;
        }
        if (typeof item.label === "string" && item.label.trim().length > 0) {
            descriptor.label = clampString(item.label.trim(), MAX_LABEL_CHARS);
        }
        if (typeof item.title === "string" && item.title.trim().length > 0) {
            descriptor.title = clampString(item.title.trim(), MAX_TITLE_CHARS);
        }
        if (typeof item.pressed === "boolean") {
            descriptor.pressed = item.pressed;
        }
        if (descriptor.icon || descriptor.label) {
            sanitized.push(descriptor);
        }
    }
    return sanitized;
}

function sanitizeIconName(rawIcon) {
    if (typeof rawIcon !== "string") {
        return null;
    }
    const trimmed = clampString(rawIcon.trim().toLowerCase(), MAX_ICON_NAME_CHARS);
    return /^[a-z0-9-]+$/.test(trimmed) ? trimmed : null;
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
