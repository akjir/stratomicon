// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Host-side `plugin-bridge/1` RPC validator, rate/size/depth limiter, dispatcher lifecycle, and
 * permission-filtered `CoreEvent` forwarder for sandboxed external UI plugin `<iframe>` instances.
 */

import { TransportError } from "../transport/errors.js";
import { SLOW_RPC_THRESHOLD_MS } from "./bridge_diagnostics.js";
import { isPluginActive } from "./helpers.js";
import {
    buildRpcMethodTable,
    clampString,
    isPlainObject,
    resolvePluginEventPermissions,
} from "./iframe_rpc_methods.js";
import { PLUGIN_BRIDGE_PROTOCOL } from "./sandbox_crypto.js";

const CORE_EVENT_TOPIC_BY_TYPE = new Map([
    ["change_group_updated", "core:change_group:updated"],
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
    ["settings_changed", "core:settings:changed"],
    ["system_devices_changed", "core:devices:changed"],
    ["system_fs_changed", "core:fs:changed"],
    ["vault_closed", "core:vault:closed"],
    ["vault_closing", "core:vault:closing"],
    ["vault_file_changed", "core:file:changed"],
    ["vault_file_moved", "core:file:moved"],
    ["vault_file_tags_updated", "core:file-tags:updated"],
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
    "vault_file_tags_updated",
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
export const MAX_CACHE_PUT_RPC_PAYLOAD_BYTES = Math.ceil((2 * 1024 * 1024) / 3) * 4 + 4_096;
const MAX_ERROR_MESSAGE_CHARS = 512;
export const MAX_INFLIGHT_RPC_REQUESTS = 32;
const MAX_LABEL_CHARS = 80;
export const MAX_RPC_DEPTH = 16;
const MAX_RPC_METHOD_LENGTH = 96;
export const MAX_RPC_PAYLOAD_BYTES = 1_048_576;
export const MAX_RPC_PAYLOAD_NODES = 16_384;
export const MAX_RPC_REQUESTS_PER_SECOND = 120;
const MAX_SECURITY_WARN_LOGS_PER_SECOND = 10;
const MAX_UNMOUNT_STATE_SAVES = 4;
const PUBLIC_EXTERNAL_GLOBAL_DOMAINS = new Set(["editor", "global"]);
const RATE_WINDOW_MS = 1_000;
const SECURITY_WARN_ERROR_CODES = new Set([
    "invalid_protocol",
    "payload_too_large",
    "permission_denied",
    "rate_limit_exceeded",
    "too_many_requests",
]);

/**
 * Creates a host-side `plugin-bridge/1` RPC dispatcher bound to one verified external plugin's
 * scoped capabilities (`ScopedPluginTransport`, settings, files, log, state, systemFs, shell,
 * windowShell, and optional `.nom` or file-handler callbacks).
 * @param {{
 *   documentObject?: Document | null,
 *   fileCallbacks?: { onOpenExternally?: () => void } | null,
 *   frameId?: string | null,
 *   getFrameClientRect?: (() => { bottom?: number, height: number, left: number, right?: number, top: number, width: number } | null) | null,
 *   getLastTrustedInteractionMs?: (() => number) | null,
 *   getPluginDescriptor?: (() => PluginDescriptor | { approvedHostPermissions?: Array<string>, id: string, origin?: string, permissions?: Array<string> } | null | undefined) | null,
 *   getSessionIframe?: (() => HTMLIFrameElement | null) | null,
 *   globalObject?: typeof globalThis | Record<string, any> | null,
 *   isAlive: () => boolean,
 *   isAuthorizedInteractive?: () => boolean,
 *   isCurrentEpoch?: () => boolean,
 *   isModalOpen?: () => boolean,
 *   isPluginActive?: () => boolean,
 *   isTraceEnabled?: (() => boolean) | null,
 *   loadPluginModule?: ((request: { fromPath: string, knownPaths: Array<string>, specifier: string }) => Promise<{ entryPath: string, modules: Array<any> }>) | null,
 *   logDiagnostic?: ((level: string, tag: string, eventName: string, fields?: Record<string, unknown> | null, message?: string | null) => void) | null,
 *   maxInflight?: number,
 *   maxPayloadBytes?: number,
 *   maxRequestsPerSecond?: number,
 *   nomCallbacks?: Record<string, any> | null,
 *   now?: () => number,
 *   onBridgeDiagnostic?: PluginBridgeDiagnosticsCollector | ((record: Record<string, unknown>) => void) | null,
 *   onCustomShellEvent?: (eventName: string, payload: unknown) => void,
 *   plugin: PluginDescriptor | { approvedHostPermissions?: Array<string>, id: string, origin?: string, permissions?: Array<string> },
 *   requestClipboardAction?: ((actionId: string, payload: unknown, surfaceContext: Record<string, any>) => Promise<unknown>) | null,
 *   rpcTimeoutMs?: number,
 *   scopedCache?: Readonly<PluginCacheApi> | null,
 *   scopedSettings?: Readonly<PluginSettingsApi> | null,
 *   scopedFiles?: Readonly<PluginFilesApi> | null,
 *   scopedLog: Readonly<PluginLogApi>,
 *   scopedPreviews?: Readonly<PluginPreviewsApi> | null,
 *   scopedSecrets?: Readonly<PluginSecretsApi> | null,
 *   scopedState?: Readonly<PluginStateApi> | null,
 *   scopedSystemFs?: Readonly<SystemFsHostApi> | null,
 *   scopedThumbnailRpc?: ((params: Record<string, any>) => Promise<ThumbnailResolution>) | null,
 *   scopedTransport: Readonly<ScopedPluginTransport>,
 *   scopedWindowState?: { clear: (expectedVaultEpoch?: number | null) => Promise<boolean>, load: () => Promise<WorkspaceStateEntry | null>, save: (data: unknown, options?: { expectedVaultEpoch?: number | null, immediate?: boolean, version?: number }) => Promise<boolean> } | null,
 *   sendEvent?: ((eventName: string, payload?: unknown) => boolean) | null,
 *   sharedClipboardActionState?: { activeCount: number, owners: Map<string, () => void> } | null,
 *   sharedCommandState?: Record<string, any> | null,
 *   sharedModalState?: { activeCount: number } | null,
 *   shellApi?: Readonly<ShellPluginApi> | null,
 *   slotId?: string | null,
 *   surface?: string,
 *   surfaceCallbacks?: { onReportHeight?: (heightPx: number) => void } | null,
 *   traceEnabled?: boolean,
 *   windowId?: string | null,
 *   windowShellCallbacks?: { close?: () => void, focus?: () => void, getMetrics?: () => WindowMetrics, setBeforeCloseGuardActive?: (active: boolean) => void, setCaptureCloseStateActive?: (active: boolean) => void, setCapturedCloseState?: (state: unknown) => void, setDirty?: (dirty: boolean) => void, setHeaderActions?: (actions: WindowHeaderActionDescriptor[]) => void, setHeaderBadge?: (text: string | null, tone?: string) => void, setIcon?: (iconName: string) => void, setSubtitle?: (subtitle: string | null) => void, setTitle?: (title: string) => void, syncDrawers?: (payload: Record<string, any>) => void } | null,
 * }} options Bound host capabilities and limits.
 * @returns {{ beginUnmount: () => void, dispose: () => void, handleRequest: (rawMessage: unknown) => Promise<PluginBridgeResponse>, handleUnmountStateSave: (rawMessage: unknown) => Promise<PluginBridgeResponse> }}
 */
export function createPluginBridgeRpcDispatcher(options) {
    const maxPayloadBytes =
        typeof options.maxPayloadBytes === "number" &&
        Number.isSafeInteger(options.maxPayloadBytes) &&
        options.maxPayloadBytes > 0
            ? options.maxPayloadBytes
            : MAX_RPC_PAYLOAD_BYTES;
    const maxRequestsPerSecond =
        typeof options.maxRequestsPerSecond === "number" &&
        Number.isSafeInteger(options.maxRequestsPerSecond) &&
        options.maxRequestsPerSecond > 0
            ? options.maxRequestsPerSecond
            : MAX_RPC_REQUESTS_PER_SECOND;
    const maxInflight =
        typeof options.maxInflight === "number" &&
        Number.isSafeInteger(options.maxInflight) &&
        options.maxInflight > 0
            ? options.maxInflight
            : MAX_INFLIGHT_RPC_REQUESTS;
    const rpcTimeoutMs =
        typeof options.rpcTimeoutMs === "number" &&
        Number.isFinite(options.rpcTimeoutMs) &&
        options.rpcTimeoutMs > 0
            ? options.rpcTimeoutMs
            : DEFAULT_RPC_TIMEOUT_MS;
    const nowFunction = typeof options.now === "function" ? options.now : () => Date.now();
    const diagnosticSink = options.onBridgeDiagnostic ?? null;
    const pluginId = String(options.plugin?.id ?? "unknown");
    const slotId = typeof options.slotId === "string" && options.slotId.length > 0 ? options.slotId : null;
    const surface = typeof options.surface === "string" && options.surface.length > 0 ? options.surface : "background";
    const windowId =
        typeof options.windowId === "string" && options.windowId.length > 0
            ? options.windowId
            : null;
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
    const securityLogRateLimiter = createSlidingWindowRateLimiter(
        MAX_SECURITY_WARN_LOGS_PER_SECOND,
        RATE_WINDOW_MS,
        nowFunction
    );

    const emitSecurityDenialWarning = (errorCode, method, reason) => {
        if (
            typeof errorCode !== "string" ||
            !SECURITY_WARN_ERROR_CODES.has(errorCode) ||
            !securityLogRateLimiter.allow() ||
            typeof options.scopedLog?.warn !== "function"
        ) {
            return;
        }
        const safeMethod = clampString(String(method || "unknown"), MAX_RPC_METHOD_LENGTH);
        const safeReason = clampString(String(reason || errorCode), MAX_LABEL_CHARS);
        try {
            void Promise.resolve(
                options.scopedLog.warn(
                    "plugin_bridge.rpc_denied",
                    {
                        code: errorCode,
                        method: safeMethod,
                        reason: safeReason,
                        surface,
                    },
                    `Rejected plugin bridge RPC ${safeMethod} (${errorCode}).`
                )
            ).catch(() => {});
        } catch {
            // Isolate structured security log failures from RPC responses.
        }
    };

    const emitSlowRpcTrace = (record) => {
        const durationMs =
            typeof record.durationMs === "number" && Number.isFinite(record.durationMs)
                ? Math.max(0, Math.round(record.durationMs * 100) / 100)
                : 0;
        if (durationMs < SLOW_RPC_THRESHOLD_MS) {
            return;
        }
        const hasHostDiagnostic = typeof options.logDiagnostic === "function";
        const isScopedTraceActive =
            (options.traceEnabled === true ||
                (typeof options.isTraceEnabled === "function" &&
                    Boolean(options.isTraceEnabled()))) &&
            typeof options.scopedLog?.trace === "function";
        if (!hasHostDiagnostic && !isScopedTraceActive) {
            return;
        }
        const safeMethod = clampString(String(record.method || "unknown"), MAX_RPC_METHOD_LENGTH);
        const traceFields = {
            durationMs,
            errorCode: record.errorCode ?? null,
            method: safeMethod,
            payloadBytes: record.payloadBytes ?? 0,
            pluginId,
            slotId,
            status: record.status,
            surface,
            windowId,
        };
        try {
            if (hasHostDiagnostic) {
                options.logDiagnostic?.(
                    "trace",
                    "plugin",
                    "plugin_bridge.slow_rpc",
                    traceFields,
                    null
                );
            } else if (isScopedTraceActive) {
                void Promise.resolve(
                    options.scopedLog.trace("plugin_bridge.slow_rpc", traceFields, null)
                ).catch(() => {});
            }
        } catch {
            // Isolate trace diagnostic failures from RPC responses.
        }
    };

    const reportRpcDiagnostic = (record) => {
        emitSecurityDenialWarning(record.errorCode ?? null, record.method, record.reason ?? null);
        emitSlowRpcTrace(record);
        if (diagnosticSink === null) {
            return;
        }
        const payload = {
            durationMs: record.durationMs ?? 0,
            errorCode: record.errorCode ?? null,
            inflightCount,
            maxInflight,
            method: record.method || "unknown",
            payloadBytes: record.payloadBytes ?? 0,
            pluginId,
            rateCount: rateLimiter.getCount(),
            rateLimit: maxRequestsPerSecond,
            reason: record.reason ?? null,
            slotId,
            status: record.status,
            surface,
            timestampMs: nowFunction(),
            windowId,
        };
        try {
            if (typeof diagnosticSink === "function") {
                diagnosticSink({ ...payload, kind: "rpc" });
            } else if (typeof diagnosticSink.recordRpc === "function") {
                diagnosticSink.recordRpc(payload);
            }
        } catch {
            // Isolate diagnostics observer failures from RPC execution.
        }
    };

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

    const checkSessionPolicy = (id, completedPhase) => {
        if (typeof options.isCurrentEpoch === "function" && !options.isCurrentEpoch()) {
            return buildErrorResponse(
                id,
                "stale_vault_epoch",
                completedPhase
                    ? "Active vault changed before plugin request completed."
                    : "Active vault changed before plugin request could execute."
            );
        }
        if (typeof options.isPluginActive === "function" && !options.isPluginActive()) {
            return buildErrorResponse(id, "plugin_disabled", "Plugin is currently disabled.");
        }
        return null;
    };

    const handleRequest = async (rawMessage) => {
        const startMs = nowFunction();
        const topLevelId = isPlainObject(rawMessage)
            ? extractValidRequestId(/** @type {Record<string, any>} */ (rawMessage).id)
            : null;
        const candidateMethod =
            isPlainObject(rawMessage) &&
            typeof (/** @type {Record<string, any>} */ (rawMessage).method) === "string" &&
            /** @type {Record<string, any>} */ (rawMessage).method.trim().length > 0
                ? /** @type {Record<string, any>} */ (rawMessage).method.trim()
                : "unknown";

        if (disposed || unmounting || !options.isAlive()) {
            reportRpcDiagnostic({
                durationMs: 0,
                errorCode: "plugin_unloaded",
                method: candidateMethod,
                payloadBytes: 0,
                reason: "plugin_unloaded",
                status: "error",
            });
            return buildErrorResponse(
                topLevelId,
                "plugin_unloaded",
                "Plugin sandbox is no longer active."
            );
        }
        const prePolicyError = checkSessionPolicy(topLevelId, false);
        if (prePolicyError !== null) {
            reportRpcDiagnostic({
                durationMs: 0,
                errorCode: prePolicyError.error?.code ?? "rpc_error",
                method: candidateMethod,
                payloadBytes: 0,
                reason: prePolicyError.error?.code ?? "rpc_error",
                status: "error",
            });
            return prePolicyError;
        }
        if (!rateLimiter.allow()) {
            reportRpcDiagnostic({
                durationMs: 0,
                errorCode: "rate_limit_exceeded",
                method: candidateMethod,
                payloadBytes: 0,
                reason: "rate_limit_exceeded",
                status: "rate_limited",
            });
            return buildErrorResponse(
                topLevelId,
                "rate_limit_exceeded",
                "Plugin exceeded the RPC request rate limit."
            );
        }
        if (inflightCount >= maxInflight) {
            reportRpcDiagnostic({
                durationMs: 0,
                errorCode: "too_many_requests",
                method: candidateMethod,
                payloadBytes: 0,
                reason: "too_many_requests",
                status: "rate_limited",
            });
            return buildErrorResponse(
                topLevelId,
                "too_many_requests",
                "Plugin exceeded the maximum concurrent RPC request limit."
            );
        }

        const validated = validatePluginBridgeRequest(rawMessage, maxPayloadBytes);
        if (!validated.ok) {
            reportRpcDiagnostic({
                durationMs: 0,
                errorCode: validated.code ?? "invalid_request",
                method: candidateMethod,
                payloadBytes: validated.payloadBytes ?? 0,
                reason: validated.code ?? "invalid_request",
                status: "error",
            });
            return buildErrorResponse(
                validated.id,
                validated.code ?? "invalid_request",
                validated.message ?? "Invalid plugin RPC request."
            );
        }
        const id = validated.id;
        const method = validated.method ?? "";
        const params = validated.params ?? {};
        const payloadBytes = validated.payloadBytes ?? 0;

        const handler = methodTable.get(method);
        if (handler === undefined) {
            reportRpcDiagnostic({
                durationMs: 0,
                errorCode: "unknown_method",
                method,
                payloadBytes,
                reason: "unknown_method",
                status: "error",
            });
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
            const rawResult = handler(params);
            const resultPromise = Promise.resolve(rawResult);
            if (disposed || unmounting || !options.isAlive()) {
                resultPromise.catch(() => {});
                reportRpcDiagnostic({
                    durationMs: Math.max(0, nowFunction() - startMs),
                    errorCode: "plugin_unloaded",
                    method,
                    payloadBytes,
                    reason: "plugin_unloaded",
                    status: "error",
                });
                return buildErrorResponse(
                    id,
                    "plugin_unloaded",
                    "Plugin sandbox is no longer active."
                );
            }
            const result = await awaitWithTimeout(
                resultPromise,
                effectiveTimeoutMs,
                activeInflightAborters
            );
            if (disposed || unmounting || !options.isAlive()) {
                reportRpcDiagnostic({
                    durationMs: Math.max(0, nowFunction() - startMs),
                    errorCode: "plugin_unloaded",
                    method,
                    payloadBytes,
                    reason: "plugin_unloaded",
                    status: "error",
                });
                return buildErrorResponse(
                    id,
                    "plugin_unloaded",
                    "Plugin sandbox is no longer active."
                );
            }
            const postPolicyError = checkSessionPolicy(id, true);
            if (postPolicyError !== null) {
                reportRpcDiagnostic({
                    durationMs: Math.max(0, nowFunction() - startMs),
                    errorCode: postPolicyError.error?.code ?? "rpc_error",
                    method,
                    payloadBytes,
                    reason: postPolicyError.error?.code ?? "rpc_error",
                    status: "error",
                });
                return postPolicyError;
            }
            reportRpcDiagnostic({
                durationMs: Math.max(0, nowFunction() - startMs),
                errorCode: null,
                method,
                payloadBytes,
                reason: null,
                status: "ok",
            });
            return /** @type {PluginBridgeResponse} */ ({
                id,
                ok: true,
                protocol: PLUGIN_BRIDGE_PROTOCOL,
                result: result === undefined ? null : result,
                type: "rpc:response",
            });
        } catch (error) {
            const response = buildErrorResponseFromException(id, error);
            const errorCode = response.error?.code ?? "rpc_error";
            const explicitReason =
                typeof (/** @type {any} */ (error)?.denialReason) === "string" &&
                /** @type {any} */ (error).denialReason.length > 0
                    ? /** @type {any} */ (error).denialReason
                    : null;
            const status =
                errorCode === "rpc_timeout"
                    ? "timeout"
                    : errorCode === "rate_limit_exceeded" || errorCode === "too_many_requests"
                      ? "rate_limited"
                      : errorCode === "permission_denied"
                        ? "denied"
                        : "error";
            reportRpcDiagnostic({
                durationMs: Math.max(0, nowFunction() - startMs),
                errorCode,
                method,
                payloadBytes,
                reason: explicitReason ?? errorCode,
                status,
            });
            return response;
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
        const policyError = checkSessionPolicy(topLevelId, false);
        if (policyError !== null) {
            return policyError;
        }
        if (unmountStateSaveCount >= MAX_UNMOUNT_STATE_SAVES || !rateLimiter.allow()) {
            emitSecurityDenialWarning(
                "rate_limit_exceeded",
                "state.save",
                "unmount_state_flush_limit"
            );
            return buildErrorResponse(
                topLevelId,
                "rate_limit_exceeded",
                "Plugin exceeded unmount state flush limit."
            );
        }
        const validated = validatePluginBridgeRequest(rawMessage, maxPayloadBytes);
        if (!validated.ok) {
            emitSecurityDenialWarning(
                validated.code ?? "invalid_request",
                "state.save",
                validated.code ?? "invalid_request"
            );
            return buildErrorResponse(
                validated.id,
                validated.code ?? "invalid_request",
                validated.message ?? "Invalid plugin RPC request."
            );
        }
        const saveHandler =
            validated.method === "state.save" || validated.method === "windowShell.state.save"
                ? methodTable.get(validated.method)
                : undefined;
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
            securityLogRateLimiter.reset();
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
 * @returns {{ allow: () => boolean, getCount: () => number, reset: () => void }}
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

    const pruneExpired = (nowMs) => {
        while (count > 0 && nowMs - timestamps[head] >= effectiveWindowMs) {
            head = (head + 1) % capacity;
            count -= 1;
        }
    };

    return {
        allow() {
            const nowMs = nowFunction();
            pruneExpired(nowMs);
            if (count >= capacity) {
                return false;
            }
            const tail = (head + count) % capacity;
            timestamps[tail] = nowMs;
            count += 1;
            return true;
        },
        getCount() {
            pruneExpired(nowFunction());
            return count;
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
 * @param {{ approvedHostPermissions?: Array<string>, id?: string, origin?: string, permissions?: Array<string> } | null | undefined} plugin Verified plugin descriptor.
 * @returns {{ envelope: CoreEventEnvelope, topic: string, vaultEpoch: number } | null}
 */
export function filterCoreEventForPlugin(envelope, plugin) {
    if (
        !envelope ||
        typeof envelope !== "object" ||
        typeof envelope.event?.type !== "string" ||
        !plugin ||
        typeof plugin !== "object" ||
        !isPluginActive(/** @type {PluginDescriptor} */ (plugin))
    ) {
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
        return permissions.has("file:read")
            ? { envelope, topic, vaultEpoch: envelope.vaultEpoch }
            : null;
    }

    if (eventType === "settings_changed") {
        if (
            !permissions.has("settings:read") ||
            !isReadableExternalSettingsScope(envelope.event.scope, pluginId)
        ) {
            return null;
        }
        return { envelope, topic, vaultEpoch: envelope.vaultEpoch };
    }

    if (eventType === "system_fs_changed" || eventType === "system_devices_changed") {
        const requiredPermission =
            eventType === "system_devices_changed" ? "system_devices:read" : "system_fs:read";
        if (!permissions.has(requiredPermission) || !approvedHost.has(requiredPermission)) {
            return null;
        }
        const ownerPluginId =
            typeof envelope.event.ownerPluginId === "string" ? envelope.event.ownerPluginId : null;
        if (ownerPluginId !== null && ownerPluginId !== pluginId) {
            return null;
        }
        const { ownerPluginId: _strippedOwner, ...sanitizedEvent } = envelope.event;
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
 * @returns {{ code?: string, id: number | string | null, message?: string, method?: string, ok: boolean, params?: Record<string, any>, payloadBytes?: number }}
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
    const effectiveMaxPayloadBytes =
        messageRecord.method === "cache.put" && maxPayloadBytes >= MAX_RPC_PAYLOAD_BYTES
            ? Math.max(maxPayloadBytes, MAX_CACHE_PUT_RPC_PAYLOAD_BYTES)
            : maxPayloadBytes;
    const inspection = inspectUntrustedPayloadBounds(rawParams, effectiveMaxPayloadBytes);
    if (!inspection.ok) {
        return {
            code: inspection.code ?? "invalid_params",
            id: candidateId,
            message:
                inspection.code === "payload_too_large"
                    ? "RPC payload exceeds maximum permitted byte size."
                    : "RPC payload failed structural security validation.",
            ok: false,
            payloadBytes: inspection.bytes,
        };
    }
    return {
        id: candidateId,
        method: messageRecord.method,
        ok: true,
        params: /** @type {Record<string, any>} */ (rawParams),
        payloadBytes: inspection.bytes,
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
                    PLUGIN_BRIDGE_PROTOCOL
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
                        PLUGIN_BRIDGE_PROTOCOL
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

/**
 * @param {number | string | null} id
 * @param {string} code
 * @param {string} message
 * @param {{ currentRevision?: string | null, expectedRevision?: string | null } | null} [details]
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

function isReadableExternalSettingsScope(scope, pluginId) {
    if (!scope || typeof scope !== "object" || typeof scope.name !== "string") {
        return false;
    }
    if (scope.kind === "plugin") {
        return typeof pluginId === "string" && pluginId.length > 0 && scope.name === pluginId;
    }
    if (scope.kind === "global") {
        return PUBLIC_EXTERNAL_GLOBAL_DOMAINS.has(scope.name);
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
        if (node.length > MAX_RPC_PAYLOAD_NODES - state.nodes) {
            state.ok = false;
            state.code = "payload_too_large";
            return;
        }
        state.bytes += 2;
        let visitedIndices = 0;
        for (const key in node) {
            if (!Object.hasOwn(node, key)) {
                continue;
            }
            const index = Number(key);
            if (
                !Number.isInteger(index) ||
                index < 0 ||
                index >= node.length ||
                String(index) !== key
            ) {
                state.ok = false;
                state.code = "invalid_params";
                return;
            }
            visitedIndices += 1;
            walkPayloadNode(node[index], depth + 1, maxBytes, state);
            if (!state.ok) {
                return;
            }
        }
        const holeCount = node.length - visitedIndices;
        if (holeCount > 0) {
            state.nodes += holeCount;
            state.bytes += holeCount * 4;
            if (state.nodes > MAX_RPC_PAYLOAD_NODES || state.bytes > maxBytes) {
                state.ok = false;
                state.code = "payload_too_large";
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
        for (const key in node) {
            if (!Object.hasOwn(node, key)) {
                continue;
            }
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
