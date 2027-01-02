// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Isolated `<iframe>` sandbox host for all external JavaScript UI plugins.
 *
 * Enforces hard browser/WebView realm isolation (`sandbox="allow-scripts"`, strictly without
 * `allow-same-origin`, `allow-top-navigation`, or `allow-popups`), a restrictive per-frame
 * Content-Security-Policy (`default-src 'none'`, `connect-src 'none'`, hash-pinned bootstrap +
 * local `blob:` module imports), authenticated `MessageChannel` handshakes, typed `plugin-bridge/1`
 * RPC routed strictly through `ScopedPluginTransport`, Tile Window drawer coordination, focus
 * propagation (`sandbox:focus`), `stratomicon-ui.css` injection, crash isolation, and clean teardown.
 */

import { sanitizeExternalSurfaceContext } from "../shared/data_transfer.js";
import { fetchPluginAssetText } from "../transport/plugin_assets.js";
import { createPluginLogApi } from "./helpers.js";
import {
    buildThemePayload,
    createPluginModuleFetcher,
    getPluginModuleRewriteCache,
    initializeSandboxSession,
    serializeNomContextSnapshot,
} from "./iframe_assets.js";
import {
    MAX_RPC_PAYLOAD_BYTES,
    createPluginBridgeRpcDispatcher,
    createSlidingWindowRateLimiter,
    extractValidRequestId,
    inspectUntrustedPayloadBounds,
} from "./iframe_rpc.js";
import {
    SANDBOX_IFRAME_ATTRIBUTE,
    activateSandboxedExternalPluginWithMount,
    attachSandboxHostObservers,
    buildSandboxErrorCard,
    buildSandboxHostElements,
    canAcceptSandboxFocus,
    canAcceptSandboxHover,
    normalizeSandboxShortcutPayload,
    resolvePositiveMs,
    sanitizeHostPluginErrorMessage,
} from "./iframe_slots.js";
import {
    createScopedPluginCacheApi,
    createScopedPluginFilesApi,
    createScopedPluginSecretsApi,
    createScopedPluginSettingsApi,
    createScopedPluginSystemFsApi,
    createScopedPluginTransport,
} from "./sandbox.js";
import { PLUGIN_BRIDGE_PROTOCOL, buildSandboxFrameDocument } from "./sandbox_bootstrap.js";
import {
    loadPluginModuleGraph,
    resolveContainedPluginModulePath,
} from "./sandbox_modules.js";
import {
    createSandboxThumbnailRpcHandler,
    createScopedPluginPreviewsApi,
} from "./thumbnails.js";

const DEFAULT_BEFORE_CLOSE_TIMEOUT_MS = 2_000;
const DEFAULT_CAPTURE_CLOSE_STATE_TIMEOUT_MS = 500;
const DEFAULT_CLIPBOARD_ACTION_TIMEOUT_MS = 15_000;
const DEFAULT_CLIPBOARD_PROBE_TIMEOUT_MS = 250;
const DEFAULT_DIAGNOSTICS_PROBE_TIMEOUT_MS = 150;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const DEFAULT_TRANSFER_DROP_TIMEOUT_MS = 15_000;
const DEFAULT_TRANSFER_OVER_TIMEOUT_MS = 250;
export const DEFAULT_UNMOUNT_TIMEOUT_MS = 120;
const MAX_CAPTURED_CLOSE_STATE_BYTES = 65_536;
const MAX_PLUGIN_ERRORS_PER_SECOND = 20;
const MAX_QUEUED_PRE_MOUNT_EVENTS = 16;
const MAX_REPORTED_FRAME_HEIGHT_PX = 2_400;
const MAX_REPORTED_SETTINGS_FRAME_HEIGHT_PX = 4_800;
const DEFAULT_STATE_FLUSH_TIMEOUT_MS = 250;
const MAX_SANDBOX_FOCUS_PER_SECOND = 20;
const MAX_SANDBOX_HOVER_PER_SECOND = 30;
const MAX_SECURITY_WARN_LOGS_PER_SECOND = 10;
const MAX_TRANSFER_CONTROL_EVENTS_PER_SECOND = 30;
const MAX_TRANSFER_MOVE_EVENTS_PER_SECOND = 120;
const MIN_REPORTED_FRAME_HEIGHT_PX = 48;
const MIN_REPORTED_SETTINGS_FRAME_HEIGHT_PX = 120;
const PLUGIN_ERROR_RATE_WINDOW_MS = 1_000;
const QUEUEABLE_PRE_MOUNT_EVENTS = new Set([
    "plugin:custom-event",
    "shell:command-run",
    "shell:open-entity",
    "shell:open-link",
    "shell:open-system-file",
    "shell:open-vault-file",
    "slot:action",
    "slot:activate",
]);
const SANDBOX_FOCUS_RATE_WINDOW_MS = 1_000;
const SANDBOX_HOVER_RATE_WINDOW_MS = 1_000;
const TRANSFER_EVENT_RATE_WINDOW_MS = 1_000;

export { SANDBOX_IFRAME_ATTRIBUTE, serializeNomContextSnapshot };

/**
 * Activates an external UI plugin strictly inside sandboxed `<iframe>` instances mapped from its
 * manifest `uiSlots` (`window`, `top_bar`, `ribbon_action`, `settings`) or a hidden background
 * sandbox frame when declaring zero `uiSlots`.
 * @param {ShellPluginManagerContext} context Shell plugin manager context.
 * @param {PluginDescriptor} plugin Verified external plugin descriptor.
 * @param {(pluginDescriptor: PluginDescriptor, disposers: Set<(() => void) & { isRevocation?: boolean }>, signal?: AbortSignal | null) => Readonly<ShellPluginApi>} createShellApiForPlugin Guarded shell API factory.
 * @param {Set<(() => void) & { isRevocation?: boolean }>} registrationDisposers Host-tracked disposer bucket.
 * @param {AbortController} abortController Per-activation abort controller.
 * @param {() => boolean} isContextAlive Live revocation predicate.
 * @param {HostWindowTypeRegistrar | null} [registerWindowType] Optional host-internal window type registrar.
 * @returns {{ dispose: () => void, getSandboxDiagnostics: () => PluginSandboxDiagnostics, handles: Set<SandboxedIframeMountHandle>, trimMemory: () => void }}
 */
export function activateSandboxedExternalPlugin(
    context,
    plugin,
    createShellApiForPlugin,
    registrationDisposers,
    abortController,
    isContextAlive,
    registerWindowType = null
) {
    return activateSandboxedExternalPluginWithMount(
        context,
        plugin,
        createShellApiForPlugin,
        registrationDisposers,
        abortController,
        isContextAlive,
        mountSandboxedPluginIframe,
        registerWindowType
    );
}

/**
 * Creates, mounts, and wires one isolated `<iframe sandbox="allow-scripts">` hosting an external
 * plugin UI surface.
 * @param {HTMLElement} container Host DOM mount container.
 * @param {MountSandboxedPluginIframeOptions & {
 *   frameId?: string | null,
 *   isTraceEnabled?: (() => boolean) | null,
 *   logDiagnostic?: ((level: string, tag: string, eventName: string, fields?: Record<string, unknown> | null, message?: string | null) => void) | null,
 *   scopedWindowState?: { clear: (expectedVaultEpoch?: number | null) => Promise<boolean>, load: () => Promise<WorkspaceStateEntry | null>, save: (data: unknown, options?: { expectedVaultEpoch?: number | null, immediate?: boolean, version?: number }) => Promise<boolean> } | null,
 *   sharedClipboardActionState?: { activeCount: number, owners: Map<string, () => void> } | null,
 *   sharedCommandState?: Record<string, any> | null,
 *   traceEnabled?: boolean,
 *   windowShellCallbacks?: (NonNullable<MountSandboxedPluginIframeOptions["windowShellCallbacks"]> & {
 *     setCaptureCloseStateActive?: (active: boolean) => void,
 *     setCapturedCloseState?: (state: unknown) => void,
 *   }) | null,
 * }} options Mount configuration and host capabilities.
 * @returns {SandboxedIframeMountHandle & { getCapturedCloseState: () => unknown, requestCaptureCloseState: (timeoutMs?: number) => Promise<unknown> }}
 */
export function mountSandboxedPluginIframe(container, options) {
    const documentObject = options.documentObject ?? container.ownerDocument;
    const globalObject = options.globalObject ?? globalThis;
    const plugin = options.plugin;
    const pluginId = String(plugin?.id ?? "");
    const surface = options.surface ?? "window";
    const slotId = options.slotId ?? null;
    const windowId = options.windowId ?? null;
    const workspaceId = Number.isSafeInteger(options.workspaceId) ? options.workspaceId : 1;
    const beforeCloseTimeoutMs = resolvePositiveMs(
        options.beforeCloseTimeoutMs,
        DEFAULT_BEFORE_CLOSE_TIMEOUT_MS
    );
    const handshakeTimeoutMs = resolvePositiveMs(
        options.handshakeTimeoutMs,
        DEFAULT_HANDSHAKE_TIMEOUT_MS
    );
    const unmountTimeoutMs =
        typeof options.unmountTimeoutMs === "number" &&
        Number.isFinite(options.unmountTimeoutMs) &&
        options.unmountTimeoutMs >= 0
            ? options.unmountTimeoutMs
            : DEFAULT_UNMOUNT_TIMEOUT_MS;

    const getPluginDescriptor =
        typeof options.getPluginDescriptor === "function" ? options.getPluginDescriptor : null;
    const maxPayloadBytes =
        typeof options.maxPayloadBytes === "number" &&
        Number.isSafeInteger(options.maxPayloadBytes) &&
        options.maxPayloadBytes > 0
            ? options.maxPayloadBytes
            : MAX_RPC_PAYLOAD_BYTES;
    const scopedTransport =
        options.scopedTransport ??
        createScopedPluginTransport(options.transport, plugin, getPluginDescriptor);
    const scopedSettings =
        options.scopedSettings ?? createScopedPluginSettingsApi(scopedTransport, plugin);
    const scopedFiles =
        options.scopedFiles !== undefined
            ? options.scopedFiles
            : createScopedPluginFilesApi(scopedTransport, plugin);
    const scopedLog = options.scopedLog ?? createPluginLogApi(scopedTransport, pluginId);
    const scopedCache =
        options.scopedCache !== undefined
            ? options.scopedCache
            : createScopedPluginCacheApi(options.transport, plugin, {
                  getLiveDescriptor: getPluginDescriptor,
                  getVaultEpoch: () =>
                      typeof options.getVaultEpoch === "function"
                          ? options.getVaultEpoch()
                          : Number.isSafeInteger(options.vaultEpoch)
                            ? /** @type {number} */ (options.vaultEpoch)
                            : typeof options.shellApi?.getVaultEpoch === "function"
                              ? options.shellApi.getVaultEpoch()
                              : null,
              });
    const scopedSecrets =
        options.scopedSecrets !== undefined
            ? options.scopedSecrets
            : createScopedPluginSecretsApi(options.transport, plugin, getPluginDescriptor);
    const scopedSystemFs =
        options.scopedSystemFs !== undefined
            ? options.scopedSystemFs
            : createScopedPluginSystemFsApi(options.transport, plugin, getPluginDescriptor);
    const scopedPreviews =
        options.scopedPreviews ??
        createScopedPluginPreviewsApi(options.transport, plugin, getPluginDescriptor);
    const scopedThumbnailRpc =
        options.scopedThumbnailRpc ??
        createSandboxThumbnailRpcHandler(options.transport, plugin, getPluginDescriptor);

    const frameDocument = buildSandboxFrameDocument({ surface });
    const initialElements = buildSandboxHostElements(documentObject, {
        csp: frameDocument.csp,
        pluginId,
        slotId,
        surface,
        title: options.title ?? plugin?.name ?? pluginId,
        windowId,
    });
    const wrapper = initialElements.wrapper;
    let currentIframe = initialElements.iframe;
    container.replaceChildren(wrapper);

    let disposed = false;
    let hasBeforeCloseGuard = false;
    let hasCaptureCloseStateHandler = false;
    /** @type {unknown} */
    let latestCapturedCloseState = null;
    let unmounting = false;
    let initialized = false;
    let sessionGeneration = 0;
    let sessionStartMs = -Infinity;
    /** @type {Record<string, unknown> | null} */
    let latestNomContext = options.nomContext
        ? serializeNomContextSnapshot(options.nomContext, surface)
        : null;
    /** @type {string | null} */
    let latestNomTheme =
        typeof options.nomContext?.theme === "string" ? options.nomContext.theme : null;
    /** @type {string | null} */
    let lastSentTheme = null;
    let pendingNomSync = false;
    /** @type {Array<{ eventName: string, payload: unknown }>} */
    const pendingPreMountEvents = [];
    const nowFunction = typeof options.now === "function" ? options.now : () => Date.now();
    const errorLogRateLimiter = createSlidingWindowRateLimiter(
        MAX_PLUGIN_ERRORS_PER_SECOND,
        PLUGIN_ERROR_RATE_WINDOW_MS,
        nowFunction
    );
    const focusRateLimiter = createSlidingWindowRateLimiter(
        MAX_SANDBOX_FOCUS_PER_SECOND,
        SANDBOX_FOCUS_RATE_WINDOW_MS,
        nowFunction
    );
    const hoverRateLimiter = createSlidingWindowRateLimiter(
        MAX_SANDBOX_HOVER_PER_SECOND,
        SANDBOX_HOVER_RATE_WINDOW_MS,
        nowFunction
    );
    const securityWarnRateLimiter = createSlidingWindowRateLimiter(
        MAX_SECURITY_WARN_LOGS_PER_SECOND,
        PLUGIN_ERROR_RATE_WINDOW_MS,
        nowFunction
    );
    const transferMoveRateLimiter = createSlidingWindowRateLimiter(
        MAX_TRANSFER_MOVE_EVENTS_PER_SECOND,
        TRANSFER_EVENT_RATE_WINDOW_MS,
        nowFunction
    );
    const transferControlRateLimiter = createSlidingWindowRateLimiter(
        MAX_TRANSFER_CONTROL_EVENTS_PER_SECOND,
        TRANSFER_EVENT_RATE_WINDOW_MS,
        nowFunction
    );
    const isModalOpen = () =>
        Boolean(
            (typeof options.isModalOpen === "function" && options.isModalOpen()) ||
                (typeof options.shellApi?.isModalOpen === "function" &&
                    options.shellApi.isModalOpen())
        );
    const beforeCloseTracker = createPendingBridgeRequestTracker({ isModalOpen });
    const captureCloseStateTracker = createPendingBridgeRequestTracker({ isModalOpen });
    const stateFlushTracker = createPendingBridgeRequestTracker({ isModalOpen });
    const diagnosticsProbeTracker = createPendingBridgeRequestTracker({ isModalOpen });
    const clipboardActionTracker = createPendingBridgeRequestTracker({ isModalOpen });
    const clipboardTargetTracker = createPendingBridgeRequestTracker({ isModalOpen });
    const transferOverTracker = createPendingBridgeRequestTracker({ isModalOpen });
    const transferDropTracker = createPendingBridgeRequestTracker({ isModalOpen });
    /** @type {MessagePort | null} */
    let activePort = null;
    /** @type {string | null} */
    let frameBlobUrl = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let handshakeTimerId = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let unmountTimerId = null;
    /** @type {(() => void) | null} */
    let resolveUnmountWaiter = null;
    let sandboxUnmountedReceived = false;
    /** @type {Set<Promise<unknown>>} */
    const pendingUnmountStateSaves = new Set();
    /** @type {Array<() => void>} */
    const hostCleanups = [];
    /** @type {AbortController | null} */
    let currentFetchAbortController = null;
    /** @type {ReturnType<typeof createPluginBridgeRpcDispatcher> | null} */
    let currentRpcDispatcher = null;
    /** @type {Promise<boolean>} */
    let currentReady = Promise.resolve(false);

    const clearHandshakeTimer = () => {
        if (handshakeTimerId !== null) {
            clearTimeout(handshakeTimerId);
            handshakeTimerId = null;
        }
    };

    const nomCallbacks = options.nomCallbacks
        ? {
              ...options.nomCallbacks,
              onReportHeight(heightPx) {
                  const clamped = Math.min(
                      MAX_REPORTED_FRAME_HEIGHT_PX,
                      Math.max(MIN_REPORTED_FRAME_HEIGHT_PX, Math.round(heightPx))
                  );
                  currentIframe.style.height = `${clamped}px`;
              },
          }
        : null;

    const surfaceCallbacks =
        surface === "settings"
            ? {
                  onReportHeight(heightPx) {
                      const rounded = Math.round(heightPx);
                      const clamped = Math.min(
                          MAX_REPORTED_SETTINGS_FRAME_HEIGHT_PX,
                          Math.max(MIN_REPORTED_SETTINGS_FRAME_HEIGHT_PX, rounded)
                      );
                      const isClamped = rounded > MAX_REPORTED_SETTINGS_FRAME_HEIGHT_PX;
                      currentIframe.style.height = `${clamped}px`;
                      if (isClamped) {
                          currentIframe.setAttribute("data-height-clamped", "true");
                      } else {
                          currentIframe.removeAttribute?.("data-height-clamped");
                      }
                      sendEvent("surface:height-clamped", { clamped: isClamped });
                  },
              }
            : null;

    const sanitizeCapturedCloseState = (rawState) => {
        if (rawState === undefined || rawState === null) {
            return null;
        }
        const inspected = inspectUntrustedPayloadBounds(rawState, MAX_CAPTURED_CLOSE_STATE_BYTES);
        return inspected.ok ? rawState : null;
    };

    const resolvedWindowShellCallbacks = options.windowShellCallbacks
        ? {
              ...options.windowShellCallbacks,
              setBeforeCloseGuardActive(active) {
                  hasBeforeCloseGuard = Boolean(active);
                  options.windowShellCallbacks?.setBeforeCloseGuardActive?.(Boolean(active));
              },
              setCaptureCloseStateActive(active) {
                  hasCaptureCloseStateHandler = Boolean(active);
                  if (!hasCaptureCloseStateHandler) {
                      latestCapturedCloseState = null;
                  }
                  options.windowShellCallbacks?.setCaptureCloseStateActive?.(Boolean(active));
              },
              setCapturedCloseState(nextState) {
                  const sanitized = sanitizeCapturedCloseState(nextState);
                  latestCapturedCloseState = sanitized;
                  options.windowShellCallbacks?.setCapturedCloseState?.(sanitized);
              },
          }
        : {
              setBeforeCloseGuardActive(active) {
                  hasBeforeCloseGuard = Boolean(active);
              },
              setCaptureCloseStateActive(active) {
                  hasCaptureCloseStateHandler = Boolean(active);
                  if (!hasCaptureCloseStateHandler) {
                      latestCapturedCloseState = null;
                  }
              },
              setCapturedCloseState(nextState) {
                  latestCapturedCloseState = sanitizeCapturedCloseState(nextState);
              },
          };

    const defaultIsAuthorizedInteractive =
        typeof options.isAuthorizedInteractive === "function"
            ? options.isAuthorizedInteractive
            : options.shellApi !== null && options.shellApi !== undefined
              ? undefined
              : () => canAcceptSandboxFocus(documentObject, currentIframe, isModalOpen);

    /**
     * @param {string} eventName
     * @param {string | null} [detail]
     * @param {number | null} [durationMs]
     */
    const recordLifecycleDiagnostic = (eventName, detail = null, durationMs = null) => {
        const sink = options.onBridgeDiagnostic ?? null;
        if (!sink) {
            return;
        }
        const lifecyclePayload = {
            detail,
            ...(typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0
                ? { durationMs, mountMs: durationMs }
                : {}),
            event: eventName,
            pluginId,
            slotId,
            surface,
            timestampMs: nowFunction(),
            windowId,
        };
        try {
            if (typeof sink === "function") {
                /** @type {any} */ (sink)({
                    ...lifecyclePayload,
                    kind: "lifecycle",
                });
            } else if (typeof sink.recordLifecycle === "function") {
                sink.recordLifecycle(lifecyclePayload);
            }
        } catch {
            // Isolate diagnostics observer failures from iframe lifecycle.
        }
    };

    const emitHostTraceDiagnostic = (eventName, fields) => {
        const hasHostDiagnostic = typeof options.logDiagnostic === "function";
        const isScopedTraceActive =
            (options.traceEnabled === true ||
                (typeof options.isTraceEnabled === "function" &&
                    Boolean(options.isTraceEnabled()))) &&
            typeof scopedLog?.trace === "function";
        if (!hasHostDiagnostic && !isScopedTraceActive) {
            return;
        }
        try {
            if (hasHostDiagnostic) {
                options.logDiagnostic?.("trace", "plugin", eventName, fields, null);
            } else if (isScopedTraceActive) {
                void Promise.resolve(scopedLog.trace(eventName, fields, null)).catch(() => {});
            }
        } catch {
            // Isolate trace diagnostic failures from iframe lifecycle.
        }
    };

    /**
     * Records a metadata-only security denial on the Bridge Inspector collector and emits a
     * rate-limited structured `scopedLog.warn` without capturing untrusted payload contents.
     * @param {string} method Bridge message or reverse-RPC type.
     * @param {string} reason Concise denial reason code.
     */
    const recordSecurityDenial = (method, reason) => {
        const sink = options.onBridgeDiagnostic ?? null;
        if (sink) {
            const denialEvent = {
                method,
                pluginId,
                reason,
                slotId,
                surface,
                timestampMs: nowFunction(),
                windowId,
            };
            try {
                if (typeof sink === "function") {
                    /** @type {any} */ (sink)({ ...denialEvent, kind: "denial" });
                } else if (typeof sink.recordDenial === "function") {
                    sink.recordDenial(denialEvent);
                }
            } catch {
                // Isolate diagnostics observer failures.
            }
        }
        if (securityWarnRateLimiter.allow() && typeof scopedLog?.warn === "function") {
            try {
                void Promise.resolve(
                    scopedLog.warn(
                        "plugin_sandbox.security_denied",
                        { method, reason, surface },
                        `Rejected sandbox ${method} (${reason}).`
                    )
                ).catch(() => {});
            } catch {
                // Isolate structured security logging failures.
            }
        }
    };

    const sanitizeReverseRpcResult = (messageType, rawResult, fallback) => {
        if (rawResult === undefined) {
            return fallback;
        }
        const inspected = inspectUntrustedPayloadBounds(rawResult, maxPayloadBytes);
        if (!inspected.ok) {
            recordSecurityDenial(messageType, inspected.code ?? "invalid_payload");
            return fallback;
        }
        return rawResult;
    };

    const sanitizeTransferEventPayload = (rawPayload, requireCoordinates) => {
        const sessionId = rawPayload?.sessionId;
        if (
            typeof sessionId !== "number" ||
            !Number.isSafeInteger(sessionId) ||
            sessionId <= 0
        ) {
            return null;
        }
        if (!requireCoordinates) {
            return {
                protocol: PLUGIN_BRIDGE_PROTOCOL,
                sessionId,
                type: rawPayload.type,
            };
        }
        const clientX = rawPayload?.clientX;
        const clientY = rawPayload?.clientY;
        if (
            typeof clientX !== "number" ||
            !Number.isFinite(clientX) ||
            typeof clientY !== "number" ||
            !Number.isFinite(clientY)
        ) {
            return null;
        }
        return {
            altKey: Boolean(rawPayload.altKey),
            clientX,
            clientY,
            ctrlKey: Boolean(rawPayload.ctrlKey),
            protocol: PLUGIN_BRIDGE_PROTOCOL,
            sessionId,
            shiftKey: Boolean(rawPayload.shiftKey),
            type: rawPayload.type,
        };
    };

    const createSessionRpcDispatcher = (sessionId, sessionIframe, loadPluginModule) =>
        createPluginBridgeRpcDispatcher({
            documentObject,
            fileCallbacks: options.fileCallbacks ?? null,
            frameId: options.frameId ?? null,
            getFrameClientRect: () =>
                typeof currentIframe?.getBoundingClientRect === "function"
                    ? currentIframe.getBoundingClientRect()
                    : null,
            getPluginDescriptor,
            getSessionIframe: () =>
                sessionId === sessionGeneration && !disposed && !unmounting
                    ? sessionIframe
                    : null,
            globalObject,
            isAlive: () =>
                sessionId === sessionGeneration &&
                !disposed &&
                !unmounting &&
                (typeof options.isAlive !== "function" || Boolean(options.isAlive())),
            isAuthorizedInteractive: defaultIsAuthorizedInteractive,
            isCurrentEpoch: options.isCurrentEpoch,
            isModalOpen,
            isPluginActive: options.isPluginActive,
            isTraceEnabled: options.isTraceEnabled ?? null,
            loadPluginModule,
            logDiagnostic: options.logDiagnostic ?? null,
            maxInflight: options.maxInflight,
            maxPayloadBytes: options.maxPayloadBytes,
            maxRequestsPerSecond: options.maxRequestsPerSecond,
            nomCallbacks,
            now: options.now,
            onBridgeDiagnostic: options.onBridgeDiagnostic ?? null,
            onCustomShellEvent: options.onCustomShellEvent,
            plugin,
            requestClipboardAction: (actionId, payload, surfaceContext) =>
                sessionId === sessionGeneration
                    ? requestClipboardAction(actionId, payload, surfaceContext)
                    : Promise.resolve({ accepted: false, consumeCut: false, effect: "none", message: null }),
            rpcTimeoutMs: options.rpcTimeoutMs,
            scopedCache,
            scopedFiles,
            scopedLog,
            scopedPreviews,
            scopedSecrets,
            scopedSettings,
            scopedState: options.scopedState ?? null,
            scopedSystemFs,
            scopedThumbnailRpc,
            scopedTransport,
            scopedWindowState: options.scopedWindowState ?? null,
            sendEvent: (eventName, payload) =>
                sessionId === sessionGeneration ? sendEvent(eventName, payload) : false,
            sharedClipboardActionState: options.sharedClipboardActionState ?? null,
            sharedCommandState: options.sharedCommandState ?? null,
            sharedModalState: options.sharedModalState ?? null,
            shellApi: options.shellApi ?? null,
            slotId,
            surface,
            surfaceCallbacks,
            traceEnabled: options.traceEnabled === true,
            windowId,
            windowShellCallbacks: resolvedWindowShellCallbacks,
        });

    const revokeFrameBlob = () => {
        if (frameBlobUrl !== null) {
            try {
                URL.revokeObjectURL(frameBlobUrl);
            } catch {
                // Ignore mock environments without object URL tracking.
            }
            frameBlobUrl = null;
        }
    };

    const runHostCleanups = () => {
        clearHandshakeTimer();
        for (const cleanup of [...hostCleanups]) {
            try {
                cleanup();
            } catch {
                // Isolate individual listener cleanup failures.
            }
        }
        hostCleanups.length = 0;
    };

    const resolvePendingBeforeCloseChecks = (allowed) => {
        beforeCloseTracker.clearAll(() => allowed);
        captureCloseStateTracker.clearAll(() => latestCapturedCloseState);
        stateFlushTracker.clearAll();
        diagnosticsProbeTracker.clearAll();
    };

    const resolvePendingTransferChecks = () => {
        transferOverTracker.clearAll();
        transferDropTracker.clearAll();
        clipboardActionTracker.clearAll();
        clipboardTargetTracker.clearAll();
    };

    const syncDrawersCallback = /** @type {((payload: Record<string, any> | null) => void) | undefined} */ (
        options.windowShellCallbacks?.syncDrawers
    );

    const stopActiveChannel = (notifyUnmount = false) => {
        currentFetchAbortController?.abort();
        currentRpcDispatcher?.dispose();
        runHostCleanups();
        resolvePendingBeforeCloseChecks(true);
        resolvePendingTransferChecks();
        options.windowShellCallbacks?.setClipboardTargetConfig?.({ accepts: [], active: false });
        options.windowShellCallbacks?.setDropTargetConfig?.({ accepts: [], active: false });
        options.onTransferChannelClosed?.();
        hasBeforeCloseGuard = false;
        hasCaptureCloseStateHandler = false;
        latestCapturedCloseState = null;
        initialized = false;
        pendingPreMountEvents.length = 0;
        errorLogRateLimiter.reset();
        focusRateLimiter.reset();
        securityWarnRateLimiter.reset();
        transferMoveRateLimiter.reset();
        transferControlRateLimiter.reset();
        if (activePort !== null) {
            if (notifyUnmount) {
                try {
                    activePort.postMessage({
                        event: "unmount",
                        payload: { reason: "dispose" },
                        protocol: PLUGIN_BRIDGE_PROTOCOL,
                        type: "host:event",
                    });
                } catch {
                    // Ignore closed port errors during immediate teardown.
                }
            }
            try {
                activePort.onmessage = null;
                activePort.close();
            } catch {
                // Ignore already-closed ports.
            }
            activePort = null;
        }
        revokeFrameBlob();
        try {
            currentIframe.src = "about:blank";
        } catch {
            // Ignore navigation errors on mock elements.
        }
        syncDrawersCallback?.(null);
    };

    const finalizeTeardown = () => {
        if (disposed) {
            return;
        }
        const alreadySentUnmount = unmounting;
        disposed = true;
        unmounting = true;
        recordLifecycleDiagnostic("frame_disposed");
        sandboxUnmountedReceived = false;
        pendingUnmountStateSaves.clear();
        stopActiveChannel(!alreadySentUnmount);
        if (unmountTimerId !== null) {
            clearTimeout(unmountTimerId);
            unmountTimerId = null;
        }
        if (typeof currentIframe.remove === "function") {
            currentIframe.remove();
        } else if (currentIframe.parentNode) {
            currentIframe.parentNode.removeChild(currentIframe);
        }
        if (wrapper.parentNode === container) {
            container.removeChild(wrapper);
        }
        if (resolveUnmountWaiter !== null) {
            const resolve = resolveUnmountWaiter;
            resolveUnmountWaiter = null;
            resolve();
        }
    };

    const canRetrySession = () => {
        if (disposed || unmounting) {
            return false;
        }
        if (typeof options.isAlive === "function" && !options.isAlive()) {
            return false;
        }
        if (typeof options.isPluginActive === "function" && !options.isPluginActive()) {
            return false;
        }
        if (typeof options.isCurrentEpoch === "function" && !options.isCurrentEpoch()) {
            return false;
        }
        return true;
    };

    const renderLocalPluginError = (reasonMessage) => {
        if (disposed || unmounting) {
            return;
        }
        const safeMessage = sanitizeHostPluginErrorMessage(reasonMessage, "Plugin error.");
        recordLifecycleDiagnostic("frame_error", safeMessage);
        const shouldLog = errorLogRateLimiter.allow();
        stopActiveChannel();
        if (shouldLog) {
            void scopedLog.error("plugin_sandbox.error", { surface }, safeMessage).catch(() => {});
        }
        const card = buildSandboxErrorCard(
            documentObject,
            plugin?.name || pluginId,
            safeMessage,
            () => {
                void retry();
            }
        );
        wrapper.replaceChildren(card);
        if (typeof options.onPluginError === "function") {
            options.onPluginError(safeMessage);
        }
    };

    const requestBeforeClose = (explicitTimeoutMs = beforeCloseTimeoutMs) => {
        const port = activePort;
        if (disposed || unmounting || !initialized || port === null || !hasBeforeCloseGuard) {
            return Promise.resolve(true);
        }
        return beforeCloseTracker.track({
            defaultTimeoutMs: beforeCloseTimeoutMs,
            dispatch: (requestId) => {
                port.postMessage({
                    protocol: PLUGIN_BRIDGE_PROTOCOL,
                    requestId,
                    type: "host:before-close-check",
                });
            },
            explicitTimeoutMs,
            getFallback: () => true,
            rearmWhileModalOpen: true,
        });
    };

    const requestCaptureCloseState = (explicitTimeoutMs = DEFAULT_CAPTURE_CLOSE_STATE_TIMEOUT_MS) => {
        const port = activePort;
        if (disposed || unmounting || !initialized || port === null || !hasCaptureCloseStateHandler) {
            return Promise.resolve(latestCapturedCloseState);
        }
        return captureCloseStateTracker.track({
            defaultTimeoutMs: DEFAULT_CAPTURE_CLOSE_STATE_TIMEOUT_MS,
            dispatch: (requestId) => {
                port.postMessage({
                    protocol: PLUGIN_BRIDGE_PROTOCOL,
                    requestId,
                    type: "host:capture-close-state",
                });
            },
            explicitTimeoutMs,
            getFallback: () => latestCapturedCloseState,
        });
    };

    const requestStateFlush = (
        captureAll = false,
        explicitTimeoutMs = DEFAULT_STATE_FLUSH_TIMEOUT_MS
    ) => {
        const port = activePort;
        if (disposed || unmounting || !initialized || port === null) {
            return Promise.resolve();
        }
        return stateFlushTracker.track({
            defaultTimeoutMs: DEFAULT_STATE_FLUSH_TIMEOUT_MS,
            dispatch: (requestId) =>
                sendEvent("session-state:flush", {
                    captureAll: Boolean(captureAll),
                    flushRequestId: requestId,
                }),
            explicitTimeoutMs,
            getFallback: () => undefined,
        });
    };

    const requestClipboardAction = (
        actionId,
        payload,
        surfaceContext,
        explicitTimeoutMs = DEFAULT_CLIPBOARD_ACTION_TIMEOUT_MS
    ) => {
        const fallback = () => ({ accepted: false, consumeCut: false, effect: "none", message: null });
        const port = activePort;
        if (disposed || unmounting || !initialized || port === null) {
            return Promise.resolve(fallback());
        }
        return clipboardActionTracker.track({
            defaultTimeoutMs: DEFAULT_CLIPBOARD_ACTION_TIMEOUT_MS,
            dispatch: (requestId) => {
                port.postMessage({
                    actionId,
                    payload,
                    protocol: PLUGIN_BRIDGE_PROTOCOL,
                    requestId,
                    surfaceContext: sanitizeExternalSurfaceContext(surfaceContext),
                    type: "host:clipboard-action-run",
                });
            },
            explicitTimeoutMs,
            getFallback: fallback,
            rearmWhileModalOpen: true,
        });
    };

    const requestClipboardTarget = (operation, args = {}, explicitTimeoutMs) => {
        const isProbe = operation === "probe";
        const fallback =
            operation === "paste"
                ? { accepted: false, consumeCut: false, effect: "none", message: null }
                : isProbe
                  ? false
                  : null;
        const port = activePort;
        if (disposed || unmounting || !initialized || port === null) {
            return Promise.resolve(fallback);
        }
        const defaultTimeout = isProbe
            ? DEFAULT_CLIPBOARD_PROBE_TIMEOUT_MS
            : DEFAULT_CLIPBOARD_ACTION_TIMEOUT_MS;
        const safeArgs =
            args && typeof args === "object" && !Array.isArray(args)
                ? {
                      ...args,
                      ...(Object.hasOwn(args, "surfaceContext")
                          ? {
                                surfaceContext: sanitizeExternalSurfaceContext(
                                    /** @type {{ surfaceContext?: unknown }} */ (args).surfaceContext
                                ),
                            }
                          : {}),
                  }
                : {};
        return clipboardTargetTracker.track({
            defaultTimeoutMs: defaultTimeout,
            dispatch: (requestId) => {
                port.postMessage({
                    args: safeArgs,
                    operation,
                    protocol: PLUGIN_BRIDGE_PROTOCOL,
                    requestId,
                    type: "host:clipboard-target-invoke",
                });
            },
            explicitTimeoutMs,
            getFallback: () => fallback,
            rearmWhileModalOpen: !isProbe,
        });
    };

    const requestTransferOver = (sessionId, offer, explicitTimeoutMs = DEFAULT_TRANSFER_OVER_TIMEOUT_MS) => {
        const fallback = () => ({ accepted: false, effect: "none", label: null });
        const port = activePort;
        if (disposed || unmounting || !initialized || port === null) {
            return Promise.resolve(fallback());
        }
        return transferOverTracker.track({
            defaultTimeoutMs: DEFAULT_TRANSFER_OVER_TIMEOUT_MS,
            dispatch: (requestId) => {
                port.postMessage({
                    offer,
                    protocol: PLUGIN_BRIDGE_PROTOCOL,
                    requestId,
                    sessionId,
                    type: "host:transfer-over",
                });
            },
            explicitTimeoutMs,
            getFallback: fallback,
        });
    };

    const requestTransferDrop = (sessionId, transfer, explicitTimeoutMs = DEFAULT_TRANSFER_DROP_TIMEOUT_MS) => {
        const fallback = () => ({ accepted: false, effect: "none" });
        const port = activePort;
        if (disposed || unmounting || !initialized || port === null) {
            return Promise.resolve(fallback());
        }
        return transferDropTracker.track({
            defaultTimeoutMs: DEFAULT_TRANSFER_DROP_TIMEOUT_MS,
            dispatch: (requestId) => {
                port.postMessage({
                    protocol: PLUGIN_BRIDGE_PROTOCOL,
                    requestId,
                    sessionId,
                    transfer,
                    type: "host:transfer-drop",
                });
            },
            explicitTimeoutMs,
            getFallback: fallback,
            rearmWhileModalOpen: true,
        });
    };

    /** @type {(eventName: string, payload?: unknown) => boolean} */
    const sendEvent = (eventName, payload = {}) => {
        if (disposed || unmounting) {
            return false;
        }
        if (!initialized && QUEUEABLE_PRE_MOUNT_EVENTS.has(eventName)) {
            if (pendingPreMountEvents.length >= MAX_QUEUED_PRE_MOUNT_EVENTS) {
                pendingPreMountEvents.shift();
            }
            pendingPreMountEvents.push({ eventName, payload });
            return true;
        }
        if (activePort === null) {
            return false;
        }
        try {
            activePort.postMessage({
                event: eventName,
                payload,
                protocol: PLUGIN_BRIDGE_PROTOCOL,
                type: "host:event",
            });
            return true;
        } catch {
            return false;
        }
    };

    const disposeAsync = (disposeOptions = {}) => {
        if (disposed) {
            return Promise.resolve();
        }
        const port = activePort;
        const immediate =
            Boolean(disposeOptions?.immediate) ||
            port === null ||
            unmountTimeoutMs === 0 ||
            !currentIframe.parentNode;
        if (immediate || port === null) {
            finalizeTeardown();
            return Promise.resolve();
        }
        if (unmounting) {
            return new Promise((resolve) => {
                const previous = resolveUnmountWaiter;
                resolveUnmountWaiter = () => {
                    previous?.();
                    resolve(undefined);
                };
            });
        }
        unmounting = true;
        currentFetchAbortController?.abort();
        currentRpcDispatcher?.beginUnmount();
        runHostCleanups();
        currentIframe.hidden = true;
        try {
            port.postMessage({
                event: "unmount",
                payload: { reason: disposeOptions?.reason ?? "dispose" },
                protocol: PLUGIN_BRIDGE_PROTOCOL,
                type: "host:event",
            });
        } catch {
            finalizeTeardown();
            return Promise.resolve();
        }
        const portHandle = /** @type {{ unref?: () => void }} */ (/** @type {unknown} */ (port));
        if (typeof portHandle?.unref === "function") {
            portHandle.unref();
        }
        return new Promise((resolve) => {
            resolveUnmountWaiter = () => resolve(undefined);
            unmountTimerId = setTimeout(() => {
                finalizeTeardown();
            }, unmountTimeoutMs);
            const timerHandle = /** @type {{ unref?: () => void }} */ (/** @type {unknown} */ (unmountTimerId));
            if (typeof timerHandle?.unref === "function") {
                timerHandle.unref();
            }
        });
    };

    const dispose = (disposeOptions = {}) => {
        void disposeAsync(disposeOptions);
    };

    const attachHostObservers = () => {
        attachSandboxHostObservers({
            container,
            documentObject,
            getPluginDescriptor,
            getWindowFocused: options.getWindowFocused ?? null,
            globalObject,
            hostCleanups,
            initialWindowFocused: options.initialWindowFocused === true,
            onShellEvent: options.onShellEvent,
            plugin,
            requestStateFlush,
            sendEvent,
            setLastSentTheme: (theme) => {
                lastSentTheme = theme;
            },
            surface,
            windowId,
            wrapper,
        });
    };

    const maybeFinalizeAfterUnmount = () => {
        if (disposed || !unmounting || !sandboxUnmountedReceived) {
            return;
        }
        if (pendingUnmountStateSaves.size === 0) {
            finalizeTeardown();
        }
    };

    const bindPortHandlers = (hostPort, sessionId, sessionIframe, sessionRpcDispatcher) => {
        activePort = hostPort;
        hostPort.onmessage = (portEvent) => {
            if (sessionId !== sessionGeneration) {
                return;
            }
            const payload = portEvent?.data;
            if (!payload || typeof payload !== "object") {
                return;
            }
            if (payload.protocol === PLUGIN_BRIDGE_PROTOCOL && payload.type === "sandbox:unmounted") {
                if (unmounting) {
                    sandboxUnmountedReceived = true;
                    maybeFinalizeAfterUnmount();
                } else if (!disposed) {
                    renderLocalPluginError("External plugin sandbox terminated unexpectedly.");
                }
                return;
            }
            if (disposed || unmounting) {
                if (payload.protocol === PLUGIN_BRIDGE_PROTOCOL && payload.type === "rpc:request") {
                    const requestId = extractValidRequestId(payload.id);
                    if (requestId === null) {
                        return;
                    }
                    if (
                        unmounting &&
                        !disposed &&
                        (payload.method === "state.save" ||
                            payload.method === "windowShell.state.save")
                    ) {
                        const savePromise = sessionRpcDispatcher
                            .handleUnmountStateSave(payload)
                            .then((response) => {
                                if (disposed || activePort !== hostPort) {
                                    return;
                                }
                                try {
                                    hostPort.postMessage(response);
                                } catch {
                                    // Ignore closed port errors.
                                }
                            })
                            .finally(() => {
                                pendingUnmountStateSaves.delete(savePromise);
                                maybeFinalizeAfterUnmount();
                            });
                        pendingUnmountStateSaves.add(savePromise);
                        return;
                    }
                    try {
                        hostPort.postMessage({
                            error: { code: "plugin_unloaded", message: "Plugin sandbox is unmounting." },
                            id: requestId,
                            ok: false,
                            protocol: PLUGIN_BRIDGE_PROTOCOL,
                            type: "rpc:response",
                        });
                    } catch {
                        // Ignore closed port errors.
                    }
                }
                return;
            }
            if (payload.protocol === PLUGIN_BRIDGE_PROTOCOL && payload.type === "sandbox:focus") {
                if (!canAcceptSandboxFocus(documentObject, sessionIframe, isModalOpen)) {
                    recordSecurityDenial("sandbox:focus", "not_interactive");
                    return;
                }
                if (!focusRateLimiter.allow()) {
                    recordSecurityDenial("sandbox:focus", "rate_limit_exceeded");
                    return;
                }
                options.onFocusFromSandbox?.();
                return;
            }
            if (payload.protocol === PLUGIN_BRIDGE_PROTOCOL && payload.type === "sandbox:hover") {
                if (surface !== "window") {
                    recordSecurityDenial("sandbox:hover", "unsupported_surface");
                    return;
                }
                if (
                    isModalOpen() ||
                    (typeof documentObject?.hasFocus === "function" && !documentObject.hasFocus())
                ) {
                    return;
                }
                if (!canAcceptSandboxHover(documentObject, sessionIframe, isModalOpen)) {
                    recordSecurityDenial("sandbox:hover", "not_interactive");
                    return;
                }
                if (!hoverRateLimiter.allow()) {
                    recordSecurityDenial("sandbox:hover", "rate_limit_exceeded");
                    return;
                }
                const rawX = payload.clientX;
                const rawY = payload.clientY;
                if (
                    typeof rawX !== "number" ||
                    !Number.isFinite(rawX) ||
                    typeof rawY !== "number" ||
                    !Number.isFinite(rawY)
                ) {
                    recordSecurityDenial("sandbox:hover", "invalid_coordinates");
                    return;
                }
                const iframeRect =
                    typeof sessionIframe?.getBoundingClientRect === "function"
                        ? sessionIframe.getBoundingClientRect()
                        : null;
                const hasMeasurableRect =
                    iframeRect !== null &&
                    Number.isFinite(iframeRect.left) &&
                    Number.isFinite(iframeRect.top) &&
                    Number.isFinite(iframeRect.width) &&
                    Number.isFinite(iframeRect.height) &&
                    iframeRect.width > 0 &&
                    iframeRect.height > 0;
                if (hasMeasurableRect) {
                    if (
                        rawX < -1 ||
                        rawX > iframeRect.width + 1 ||
                        rawY < -1 ||
                        rawY > iframeRect.height + 1
                    ) {
                        recordSecurityDenial("sandbox:hover", "out_of_bounds");
                        return;
                    }
                } else if (rawX < 0 || rawY < 0) {
                    recordSecurityDenial("sandbox:hover", "out_of_bounds");
                    return;
                }
                const clampedLocalX = hasMeasurableRect
                    ? Math.min(Math.max(0, rawX), iframeRect.width)
                    : rawX;
                const clampedLocalY = hasMeasurableRect
                    ? Math.min(Math.max(0, rawY), iframeRect.height)
                    : rawY;
                options.onHoverFromSandbox?.({
                    clientX: hasMeasurableRect ? iframeRect.left + clampedLocalX : rawX,
                    clientY: hasMeasurableRect ? iframeRect.top + clampedLocalY : rawY,
                    movementX:
                        typeof payload.movementX === "number" && Number.isFinite(payload.movementX)
                            ? payload.movementX
                            : null,
                    movementY:
                        typeof payload.movementY === "number" && Number.isFinite(payload.movementY)
                            ? payload.movementY
                            : null,
                    pointerId:
                        typeof payload.pointerId === "number" && Number.isFinite(payload.pointerId)
                            ? payload.pointerId
                            : null,
                    screenX:
                        typeof payload.screenX === "number" && Number.isFinite(payload.screenX)
                            ? payload.screenX
                            : null,
                    screenY:
                        typeof payload.screenY === "number" && Number.isFinite(payload.screenY)
                            ? payload.screenY
                            : null,
                    translatedToHost: hasMeasurableRect,
                });
                return;
            }
            if (
                payload.protocol === PLUGIN_BRIDGE_PROTOCOL &&
                payload.type === "sandbox:hover-leave"
            ) {
                if (surface !== "window") {
                    return;
                }
                options.onHoverLeaveFromSandbox?.();
                return;
            }
            if (payload.protocol === PLUGIN_BRIDGE_PROTOCOL && payload.type === "sandbox:shortcut") {
                const normalizedShortcut = normalizeSandboxShortcutPayload(payload);
                if (normalizedShortcut === null) {
                    recordSecurityDenial("sandbox:shortcut", "invalid_shortcut");
                    return;
                }
                if (
                    !canAcceptSandboxFocus(
                        documentObject,
                        sessionIframe,
                        normalizedShortcut.key === "Escape" ? null : isModalOpen
                    )
                ) {
                    recordSecurityDenial("sandbox:shortcut", "not_interactive");
                    return;
                }
                if (!focusRateLimiter.allow()) {
                    recordSecurityDenial("sandbox:shortcut", "rate_limit_exceeded");
                    return;
                }
                options.onSandboxShortcut?.(normalizedShortcut);
                return;
            }
            if (
                payload.protocol === PLUGIN_BRIDGE_PROTOCOL &&
                payload.type === "sandbox:before-close-result"
            ) {
                beforeCloseTracker.resolve(payload.requestId, () => payload.allowed !== false);
                return;
            }
            if (
                payload.protocol === PLUGIN_BRIDGE_PROTOCOL &&
                payload.type === "sandbox:capture-close-state-result"
            ) {
                captureCloseStateTracker.resolve(payload.requestId, () => {
                    const sanitized = sanitizeCapturedCloseState(payload.state);
                    latestCapturedCloseState = sanitized;
                    options.windowShellCallbacks?.setCapturedCloseState?.(sanitized);
                    return sanitized;
                });
                return;
            }
            if (
                payload.protocol === PLUGIN_BRIDGE_PROTOCOL &&
                payload.type === "sandbox:diagnostics-report"
            ) {
                diagnosticsProbeTracker.resolve(payload.requestId, () => ({
                    mediaBlobUrls:
                        typeof payload.mediaBlobUrls === "number" &&
                        Number.isSafeInteger(payload.mediaBlobUrls) &&
                        payload.mediaBlobUrls >= 0
                            ? payload.mediaBlobUrls
                            : 0,
                    moduleBlobUrls:
                        typeof payload.moduleBlobUrls === "number" &&
                        Number.isSafeInteger(payload.moduleBlobUrls) &&
                        payload.moduleBlobUrls >= 0
                            ? payload.moduleBlobUrls
                            : 0,
                    thumbnailBlobUrls:
                        typeof payload.thumbnailBlobUrls === "number" &&
                        Number.isSafeInteger(payload.thumbnailBlobUrls) &&
                        payload.thumbnailBlobUrls >= 0
                            ? payload.thumbnailBlobUrls
                            : 0,
                    thumbnailPoolEntries:
                        typeof payload.thumbnailPoolEntries === "number" &&
                        Number.isSafeInteger(payload.thumbnailPoolEntries) &&
                        payload.thumbnailPoolEntries >= 0
                            ? payload.thumbnailPoolEntries
                            : 0,
                }));
                return;
            }
            if (
                payload.protocol === PLUGIN_BRIDGE_PROTOCOL &&
                payload.type === "sandbox:state-flush-done"
            ) {
                stateFlushTracker.resolve(payload.requestId, () => undefined);
                return;
            }
            if (
                payload.protocol === PLUGIN_BRIDGE_PROTOCOL &&
                payload.type === "sandbox:clipboard-action-result"
            ) {
                clipboardActionTracker.resolve(payload.requestId, (fallback) => {
                    const sanitized = sanitizeReverseRpcResult(
                        "sandbox:clipboard-action-result",
                        payload.result,
                        fallback
                    );
                    return sanitized ?? fallback;
                });
                return;
            }
            if (
                payload.protocol === PLUGIN_BRIDGE_PROTOCOL &&
                payload.type === "sandbox:clipboard-target-result"
            ) {
                clipboardTargetTracker.resolve(payload.requestId, (fallback) =>
                    sanitizeReverseRpcResult(
                        "sandbox:clipboard-target-result",
                        payload.result,
                        fallback
                    )
                );
                return;
            }
            if (
                payload.protocol === PLUGIN_BRIDGE_PROTOCOL &&
                payload.type === "sandbox:transfer-over-result"
            ) {
                transferOverTracker.resolve(payload.requestId, (fallback) => {
                    const sanitized = sanitizeReverseRpcResult(
                        "sandbox:transfer-over-result",
                        payload.result,
                        fallback
                    );
                    return sanitized ?? fallback;
                });
                return;
            }
            if (
                payload.protocol === PLUGIN_BRIDGE_PROTOCOL &&
                payload.type === "sandbox:transfer-drop-result"
            ) {
                transferDropTracker.resolve(payload.requestId, (fallback) => {
                    const sanitized = sanitizeReverseRpcResult(
                        "sandbox:transfer-drop-result",
                        payload.result,
                        fallback
                    );
                    return sanitized ?? fallback;
                });
                return;
            }
            if (
                payload.protocol === PLUGIN_BRIDGE_PROTOCOL &&
                payload.type === "sandbox:transfer-move"
            ) {
                if (!transferMoveRateLimiter.allow()) {
                    recordSecurityDenial("sandbox:transfer-move", "rate_limit_exceeded");
                    return;
                }
                const sanitized = sanitizeTransferEventPayload(payload, true);
                if (sanitized === null) {
                    recordSecurityDenial("sandbox:transfer-move", "invalid_params");
                    return;
                }
                options.onTransferMove?.(sanitized);
                return;
            }
            if (
                payload.protocol === PLUGIN_BRIDGE_PROTOCOL &&
                payload.type === "sandbox:transfer-end"
            ) {
                if (!transferControlRateLimiter.allow()) {
                    recordSecurityDenial("sandbox:transfer-end", "rate_limit_exceeded");
                    return;
                }
                const sanitized = sanitizeTransferEventPayload(payload, true);
                if (sanitized === null) {
                    recordSecurityDenial("sandbox:transfer-end", "invalid_params");
                    return;
                }
                options.onTransferEnd?.(sanitized);
                return;
            }
            if (
                payload.protocol === PLUGIN_BRIDGE_PROTOCOL &&
                payload.type === "sandbox:transfer-cancel"
            ) {
                if (!transferControlRateLimiter.allow()) {
                    recordSecurityDenial("sandbox:transfer-cancel", "rate_limit_exceeded");
                    return;
                }
                const sanitized = sanitizeTransferEventPayload(payload, false);
                if (sanitized === null) {
                    recordSecurityDenial("sandbox:transfer-cancel", "invalid_params");
                    return;
                }
                options.onTransferCancel?.(sanitized);
                return;
            }
            if (payload.protocol === PLUGIN_BRIDGE_PROTOCOL && payload.type === "plugin:error") {
                if (payload.fatal) {
                    const message = sanitizeHostPluginErrorMessage(
                        payload.message,
                        "External plugin encountered an unhandled error."
                    );
                    renderLocalPluginError(message);
                } else if (errorLogRateLimiter.allow()) {
                    const message = sanitizeHostPluginErrorMessage(
                        payload.message,
                        "External plugin encountered an unhandled error."
                    );
                    void scopedLog
                        .warn("plugin_sandbox.runtime_error", { surface }, message)
                        .catch(() => {});
                    if (typeof options.onPluginError === "function") {
                        options.onPluginError(message);
                    }
                }
                return;
            }
            if (payload.protocol === PLUGIN_BRIDGE_PROTOCOL && payload.type === "sandbox:mounted") {
                initialized = true;
                const mountMs = Number.isFinite(sessionStartMs)
                    ? Math.max(0, Math.round((nowFunction() - sessionStartMs) * 100) / 100)
                    : 0;
                recordLifecycleDiagnostic("frame_mounted", null, mountMs);
                emitHostTraceDiagnostic("plugin_sandbox.frame_mounted", {
                    mountMs,
                    pluginId,
                    slotId,
                    surface,
                    windowId,
                });
                if (pendingNomSync && latestNomContext !== null) {
                    pendingNomSync = false;
                    sendEvent("nom:update", latestNomContext);
                    if (latestNomTheme !== null && latestNomTheme !== lastSentTheme) {
                        const themePayload = buildThemePayload(
                            documentObject,
                            globalObject,
                            latestNomTheme
                        );
                        lastSentTheme = themePayload.theme;
                        sendEvent("theme:changed", themePayload);
                    }
                }
                if (pendingPreMountEvents.length > 0) {
                    const queued = pendingPreMountEvents.splice(0, pendingPreMountEvents.length);
                    for (const queuedEvent of queued) {
                        sendEvent(queuedEvent.eventName, queuedEvent.payload);
                    }
                }
                return;
            }
            void sessionRpcDispatcher.handleRequest(payload).then((response) => {
                if (disposed || activePort !== hostPort || sessionId !== sessionGeneration) {
                    return;
                }
                try {
                    hostPort.postMessage(response);
                } catch {
                    // Ignore closed port errors.
                }
            });
        };
        if (typeof hostPort.start === "function") {
            hostPort.start();
        }
    };

    const startSession = (isRetry) => {
        if (disposed || unmounting) {
            return Promise.resolve(false);
        }
        sessionGeneration += 1;
        const sessionId = sessionGeneration;
        sessionStartMs = nowFunction();
        initialized = false;
        hasBeforeCloseGuard = false;
        hasCaptureCloseStateHandler = false;
        latestCapturedCloseState = null;
        lastSentTheme = null;
        pendingNomSync = false;
        if (isRetry) {
            const nextElements = buildSandboxHostElements(documentObject, {
                csp: frameDocument.csp,
                pluginId,
                slotId,
                surface,
                title: options.title ?? plugin?.name ?? pluginId,
                windowId,
            });
            currentIframe = nextElements.iframe;
            wrapper.replaceChildren(currentIframe);
            if (wrapper.parentNode !== container) {
                container.replaceChildren(wrapper);
            }
            options.onIframeReplaced?.(currentIframe);
            if (disposed || unmounting || sessionId !== sessionGeneration) {
                return Promise.resolve(false);
            }
        }
        const sessionIframe = currentIframe;
        const sessionFetchController = new AbortController();
        const sessionModuleBudget = { loadedBytes: 0, loadedPaths: new Set() };
        const baseHref =
            typeof globalObject?.location?.href === "string" ? globalObject.location.href : null;
        const sessionFetchAsset = options.fetchAssetText ?? fetchPluginAssetText;
        const sessionRewriteCache = getPluginModuleRewriteCache(plugin, sessionFetchAsset);
        const sessionModuleFetcher = createPluginModuleFetcher({
            baseHref,
            fetchAsset: sessionFetchAsset,
            plugin,
            signal: sessionFetchController.signal,
            transport: options.transport ?? null,
        });
        const loadPluginModule = ({ fromPath, knownPaths, specifier }) => {
            const resolvedPath = resolveContainedPluginModulePath(fromPath, specifier);
            return loadPluginModuleGraph({
                entryPath: resolvedPath,
                fetchModuleText: sessionModuleFetcher,
                graphCache: sessionRewriteCache.graphCache,
                knownPaths,
                rewriteCache: sessionRewriteCache.rewriteCache,
                rewriteCacheKeyPrefix: sessionRewriteCache.rewriteCacheKeyPrefix,
                sessionBudget: sessionModuleBudget,
                signal: sessionFetchController.signal,
            });
        };
        const sessionRpcDispatcher = createSessionRpcDispatcher(
            sessionId,
            sessionIframe,
            loadPluginModule
        );
        currentFetchAbortController = sessionFetchController;
        currentRpcDispatcher = sessionRpcDispatcher;
        currentReady = initializeSandboxSession({
            attachHostObservers: () => {
                if (sessionId === sessionGeneration && !disposed && !unmounting) {
                    attachHostObservers();
                }
            },
            bindPortHandlers: (hostPort) => {
                if (sessionId === sessionGeneration && !disposed && !unmounting) {
                    bindPortHandlers(hostPort, sessionId, sessionIframe, sessionRpcDispatcher);
                } else {
                    try {
                        hostPort.close();
                    } catch {
                        // Ignore already-closed stale ports.
                    }
                }
            },
            clearHandshakeTimer: () => {
                if (sessionId === sessionGeneration) {
                    clearHandshakeTimer();
                }
            },
            container,
            documentObject,
            fetchAbortController: sessionFetchController,
            finalizeTeardown: () => {
                if (sessionId === sessionGeneration) {
                    finalizeTeardown();
                }
            },
            frameDocument,
            getLatestNomContext: () => latestNomContext,
            globalObject,
            handshakeTimeoutMs,
            hostCleanups,
            iframe: sessionIframe,
            isDisposedOrUnmounting: () =>
                disposed || unmounting || sessionId !== sessionGeneration,
            options,
            plugin,
            renderLocalPluginError: (reasonMessage) => {
                if (sessionId === sessionGeneration) {
                    renderLocalPluginError(reasonMessage);
                }
            },
            revokeFrameBlob: () => {
                if (sessionId === sessionGeneration) {
                    revokeFrameBlob();
                }
            },
            scopedSystemFs,
            sessionModuleBudget,
            sessionModuleFetcher,
            setFrameBlobUrl: (url) => {
                if (sessionId === sessionGeneration && !disposed && !unmounting) {
                    frameBlobUrl = url;
                } else if (url !== null) {
                    try {
                        URL.revokeObjectURL(url);
                    } catch {
                        // Ignore mock environments without object URL tracking.
                    }
                }
            },
            setHandshakeTimer: (timerId) => {
                if (sessionId === sessionGeneration && !disposed && !unmounting) {
                    handshakeTimerId = timerId;
                } else if (timerId !== null) {
                    clearTimeout(timerId);
                }
            },
            setLastSentTheme: (theme) => {
                if (sessionId === sessionGeneration) {
                    lastSentTheme = theme;
                }
            },
            slotId,
            surface,
            windowId,
            workspaceId,
        });
        return currentReady;
    };

    const retry = () => {
        if (!canRetrySession()) {
            return Promise.resolve(false);
        }
        stopActiveChannel(false);
        if (!canRetrySession()) {
            return Promise.resolve(false);
        }
        return startSession(true);
    };

    const probeBlobCounts = (explicitTimeoutMs = DEFAULT_DIAGNOSTICS_PROBE_TIMEOUT_MS) => {
        const empty = () => ({
            mediaBlobUrls: 0,
            moduleBlobUrls: 0,
            thumbnailBlobUrls: 0,
            thumbnailPoolEntries: 0,
        });
        const port = activePort;
        if (disposed || unmounting || !initialized || port === null) {
            return Promise.resolve(empty());
        }
        return diagnosticsProbeTracker.track({
            defaultTimeoutMs: DEFAULT_DIAGNOSTICS_PROBE_TIMEOUT_MS,
            dispatch: (requestId) => {
                port.postMessage({
                    protocol: PLUGIN_BRIDGE_PROTOCOL,
                    requestId,
                    type: "host:diagnostics-probe",
                });
            },
            explicitTimeoutMs,
            getFallback: empty,
        });
    };

    const getDiagnosticsMeta = () =>
        Object.freeze({
            frameId: typeof options.frameId === "string" ? options.frameId : null,
            initialized,
            pluginId,
            slotId,
            surface,
            windowId,
        });

    startSession(false);

    return {
        dispose,
        disposeAsync,
        get element() {
            return currentIframe;
        },
        getCapturedCloseState: () => latestCapturedCloseState,
        getDiagnosticsMeta,
        get isInitialized() {
            return initialized;
        },
        isDisposed: () => disposed,
        probeBlobCounts,
        get ready() {
            return currentReady;
        },
        requestBeforeClose,
        requestCaptureCloseState,
        requestClipboardAction,
        requestClipboardTarget,
        requestTransferDrop,
        requestTransferOver,
        retry,
        sendEvent,
        sendNomUpdate(nextNomContext) {
            if (disposed || unmounting) {
                return;
            }
            latestNomContext = serializeNomContextSnapshot(nextNomContext, surface);
            latestNomTheme =
                typeof nextNomContext?.theme === "string" ? nextNomContext.theme : null;
            if (!initialized || activePort === null) {
                pendingNomSync = true;
                return;
            }
            sendEvent("nom:update", latestNomContext);
            if (latestNomTheme !== null && latestNomTheme !== lastSentTheme) {
                const themePayload = buildThemePayload(
                    documentObject,
                    globalObject,
                    latestNomTheme
                );
                lastSentTheme = themePayload.theme;
                sendEvent("theme:changed", themePayload);
            }
        },
    };
}

/**
 * Creates a reusable tracker for host-initiated reverse-RPC requests over the sandbox
 * `MessagePort` with bounded timeouts, optional modal-aware timer re-arming, deterministic
 * settlement, and bulk teardown cancellation.
 * @param {{ isModalOpen: () => boolean }} deps Modal-state predicate for interactive timeouts.
 */
function createPendingBridgeRequestTracker(deps) {
    const { isModalOpen } = deps;
    let nextRequestId = 1;
    /** @type {Map<number, { fallback: () => unknown, resolve: (value: unknown) => void, timerId: ReturnType<typeof setTimeout> | null }>} */
    const pending = new Map();

    const clearPendingEntry = (requestId) => {
        const entry = pending.get(requestId);
        if (!entry) {
            return null;
        }
        pending.delete(requestId);
        if (entry.timerId !== null) {
            clearTimeout(entry.timerId);
            entry.timerId = null;
        }
        return entry;
    };

    return {
        /**
         * Resolves all pending requests with their fallback (or mapped) values and clears timers.
         * @param {((fallbackValue: unknown) => unknown) | null} [overrideValue] Optional value mapper.
         */
        clearAll(overrideValue = null) {
            for (const requestId of [...pending.keys()]) {
                const entry = clearPendingEntry(requestId);
                if (entry !== null) {
                    const fallbackValue = entry.fallback();
                    entry.resolve(
                        typeof overrideValue === "function"
                            ? overrideValue(fallbackValue)
                            : fallbackValue
                    );
                }
            }
        },
        /**
         * Settles one pending request by numeric request ID when still registered.
         * @param {unknown} requestId Candidate request ID from the sandbox reply.
         * @param {(fallbackValue: unknown) => unknown} resolveValue Value builder receiving the entry's fallback.
         * @returns {boolean}
         */
        resolve(requestId, resolveValue) {
            if (typeof requestId !== "number") {
                return false;
            }
            const entry = clearPendingEntry(requestId);
            if (entry === null) {
                return false;
            }
            entry.resolve(resolveValue(entry.fallback()));
            return true;
        },
        /**
         * Registers one pending reverse-RPC request with timeout and dispatches it immediately.
         * @template T
         * @param {{
         *   defaultTimeoutMs: number,
         *   dispatch: (requestId: number) => boolean | void,
         *   explicitTimeoutMs?: number,
         *   getFallback: () => T,
         *   rearmWhileModalOpen?: boolean,
         * }} requestOptions Request configuration.
         * @returns {Promise<T>}
         */
        track(requestOptions) {
            const {
                defaultTimeoutMs,
                dispatch,
                explicitTimeoutMs,
                getFallback,
                rearmWhileModalOpen = false,
            } = requestOptions;
            const effectiveTimeoutMs = resolvePositiveMs(explicitTimeoutMs, defaultTimeoutMs);
            const requestId = nextRequestId;
            nextRequestId += 1;
            return new Promise((resolve) => {
                const entry = {
                    fallback: getFallback,
                    resolve: /** @type {(value: unknown) => void} */ (resolve),
                    timerId: /** @type {ReturnType<typeof setTimeout> | null} */ (null),
                };
                const armTimer = () => {
                    entry.timerId = setTimeout(() => {
                        if (!pending.has(requestId)) {
                            return;
                        }
                        if (rearmWhileModalOpen && isModalOpen()) {
                            armTimer();
                            return;
                        }
                        pending.delete(requestId);
                        entry.timerId = null;
                        resolve(getFallback());
                    }, effectiveTimeoutMs);
                    const timerHandle = /** @type {{ unref?: () => void }} */ (
                        /** @type {unknown} */ (entry.timerId)
                    );
                    if (typeof timerHandle?.unref === "function") {
                        timerHandle.unref();
                    }
                };
                pending.set(requestId, entry);
                armTimer();
                let dispatched = true;
                try {
                    const dispatchResult = dispatch(requestId);
                    if (dispatchResult === false) {
                        dispatched = false;
                    }
                } catch {
                    dispatched = false;
                }
                if (!dispatched) {
                    const canceled = clearPendingEntry(requestId);
                    if (canceled !== null) {
                        resolve(getFallback());
                    }
                }
            });
        },
    };
}
