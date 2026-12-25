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

import {
    createPluginBridgeRpcDispatcher,
    filterCoreEventForPlugin,
} from "./plugin_iframe_rpc.js";
import {
    createScopedPluginConfigApi,
    createScopedPluginFilesApi,
    createScopedPluginSystemFsApi,
    createScopedPluginTransport,
} from "./plugin_sandbox.js";
import {
    PLUGIN_BRIDGE_PROTOCOL,
    buildSandboxFrameDocument,
} from "./plugin_sandbox_bootstrap.js";
import {
    appendPackageVersionQuery,
    createPluginLogApi,
    isPluginActive,
} from "./shell_dom.js";
import { UI_TOKENS, readThemeSnapshot } from "./stratomicon-ui/theme_helpers.js";
import { fetchPluginAssetText, fetchUiKitStylesText } from "./transport_plugin_assets.js";

export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
export const DEFAULT_UNMOUNT_TIMEOUT_MS = 120;
const EXTRA_SANDBOX_THEME_VARS = Object.freeze([
    "--on-accent",
    "--on-danger",
    "--select-chevron",
]);
const MAX_CACHED_PLUGIN_ASSETS = 64;
const MAX_PLUGIN_ERROR_CHARS = 512;
const MAX_PLUGIN_ERRORS_PER_SECOND = 20;
const MAX_QUEUED_PRE_MOUNT_EVENTS = 16;
const MAX_REPORTED_FRAME_HEIGHT_PX = 2_400;
const MIN_REPORTED_FRAME_HEIGHT_PX = 48;
const PLUGIN_ASSET_TEXT_CACHE = new WeakMap();
const PLUGIN_ERROR_RATE_WINDOW_MS = 1_000;
const QUEUEABLE_PRE_MOUNT_EVENTS = new Set(["slot:action", "slot:activate"]);
export const SANDBOX_IFRAME_ATTRIBUTE = "allow-scripts";
const SANDBOX_IFRAME_DATA_ATTR = "data-stratomicon-plugin-sandbox";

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
 * @returns {{ dispose: () => void, handles: Set<SandboxedIframeMountHandle> }}
 */
export function activateSandboxedExternalPlugin(
    context,
    plugin,
    createShellApiForPlugin,
    registrationDisposers,
    abortController,
    isContextAlive
) {
    const { documentObject, globalObject, on, state } = context;
    const shellApi = createShellApiForPlugin(plugin, registrationDisposers, abortController.signal);
    const scopedTransport = createScopedPluginTransport(state.transport, plugin);
    const scopedConfig = createScopedPluginConfigApi(scopedTransport, plugin);
    const scopedFiles = createScopedPluginFilesApi(scopedTransport, plugin);
    const scopedLog = createPluginLogApi(scopedTransport, plugin.id);
    const scopedSystemFs = createScopedPluginSystemFsApi(state.transport, plugin);

    /** @type {Set<SandboxedIframeMountHandle>} */
    const activeHandles = new Set();
    const uiSlots = Array.isArray(plugin.uiSlots) ? plugin.uiSlots : [];

    const mountSlotFrame = (container, surface, slotId, extraOptions = {}) => {
        const handle = mountSandboxedPluginIframe(container, {
            documentObject,
            fetchAssetText: context.fetchPluginAssetText,
            globalObject,
            isAlive: () => isContextAlive() && !state.disposed,
            isPluginActive: () => isPluginActive(state.pluginDescriptors.get(plugin.id)),
            onFocusFromSandbox: extraOptions.onFocusFromSandbox,
            onIframeMounted: context.onSandboxIframeMounted,
            onShellEvent: on,
            plugin,
            scopedConfig,
            scopedFiles,
            scopedLog,
            scopedSystemFs,
            scopedTransport,
            shellApi,
            slotId,
            surface,
            title: extraOptions.title ?? plugin.name ?? plugin.id,
            transport: state.transport,
            vaultEpoch: state.activeVaultEpoch,
            windowId: extraOptions.windowId ?? null,
            windowShellCallbacks: extraOptions.windowShellCallbacks ?? null,
            workspaceId: extraOptions.workspaceId ?? 1,
        });
        activeHandles.add(handle);
        return {
            dispose() {
                activeHandles.delete(handle);
                handle.dispose();
            },
            disposeAsync(disposeOptions) {
                activeHandles.delete(handle);
                return handle.disposeAsync(disposeOptions);
            },
            handle,
        };
    };

    registerManifestSlotsInSandbox({
        activeHandles,
        context,
        documentObject,
        mountSlotFrame,
        plugin,
        registrationDisposers,
        shellApi,
        uiSlots,
    });

    const disposeAll = () => {
        for (const handle of [...activeHandles]) {
            activeHandles.delete(handle);
            handle.dispose({ immediate: true });
        }
    };
    registrationDisposers.add(disposeAll);
    return { dispose: disposeAll, handles: activeHandles };
}

/**
 * Creates, mounts, and wires one isolated `<iframe sandbox="allow-scripts">` hosting an external
 * plugin UI surface.
 * @param {HTMLElement} container Host DOM mount container.
 * @param {MountSandboxedPluginIframeOptions} options Mount configuration and host capabilities.
 * @returns {SandboxedIframeMountHandle}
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

    const scopedTransport =
        options.scopedTransport ?? createScopedPluginTransport(options.transport, plugin);
    const scopedConfig =
        options.scopedConfig ?? createScopedPluginConfigApi(scopedTransport, plugin);
    const scopedFiles =
        options.scopedFiles !== undefined
            ? options.scopedFiles
            : createScopedPluginFilesApi(scopedTransport, plugin);
    const scopedLog = options.scopedLog ?? createPluginLogApi(scopedTransport, pluginId);
    const scopedSystemFs =
        options.scopedSystemFs !== undefined
            ? options.scopedSystemFs
            : createScopedPluginSystemFsApi(options.transport, plugin);

    const frameDocument = buildSandboxFrameDocument();
    const wrapper = documentObject.createElement("div");
    wrapper.className = "plugin-sandbox-host";
    wrapper.setAttribute("data-plugin-id", pluginId);
    wrapper.setAttribute("data-plugin-surface", surface);

    const iframe = documentObject.createElement("iframe");
    iframe.className = `plugin-sandbox-iframe plugin-sandbox-iframe-${sanitizeClassSuffix(surface)}`;
    iframe.setAttribute("sandbox", SANDBOX_IFRAME_ATTRIBUTE);
    iframe.setAttribute("referrerpolicy", "no-referrer");
    iframe.setAttribute(SANDBOX_IFRAME_DATA_ATTR, "external");
    iframe.setAttribute("data-plugin-id", pluginId);
    iframe.setAttribute("data-plugin-surface", surface);
    iframe.setAttribute("data-sandbox-csp", frameDocument.csp);
    if (slotId !== null) {
        iframe.setAttribute("data-plugin-slot-id", slotId);
    }
    if (windowId !== null) {
        iframe.setAttribute("data-window-id", windowId);
    }
    iframe.setAttribute("title", options.title ?? plugin?.name ?? pluginId);
    if (surface === "background") {
        iframe.setAttribute("aria-hidden", "true");
        iframe.setAttribute("tabindex", "-1");
        iframe.hidden = true;
    }

    wrapper.appendChild(iframe);
    container.replaceChildren(wrapper);

    let disposed = false;
    let unmounting = false;
    let initialized = false;
    /** @type {Record<string, unknown> | null} */
    let latestNomContext = options.nomContext ? serializeNomContextSnapshot(options.nomContext) : null;
    /** @type {string | null} */
    let latestNomTheme =
        typeof options.nomContext?.theme === "string" ? options.nomContext.theme : null;
    /** @type {string | null} */
    let lastSentTheme = null;
    let pendingNomSync = false;
    /** @type {Array<{ eventName: string, payload: unknown }>} */
    const pendingPreMountEvents = [];
    const nowFunction = typeof options.now === "function" ? options.now : () => Date.now();
    /** @type {Array<number>} */
    const errorLogTimestamps = [];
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
    /** @type {Array<() => void>} */
    const hostCleanups = [];
    const fetchAbortController = new AbortController();

    const clearHandshakeTimer = () => {
        if (handshakeTimerId !== null) {
            clearTimeout(handshakeTimerId);
            handshakeTimerId = null;
        }
    };

    const canLogPluginError = () => {
        const nowMs = nowFunction();
        while (
            errorLogTimestamps.length > 0 &&
            nowMs - errorLogTimestamps[0] >= PLUGIN_ERROR_RATE_WINDOW_MS
        ) {
            errorLogTimestamps.shift();
        }
        if (errorLogTimestamps.length >= MAX_PLUGIN_ERRORS_PER_SECOND) {
            return false;
        }
        errorLogTimestamps.push(nowMs);
        return true;
    };

    const nomCallbacks = options.nomCallbacks
        ? {
              ...options.nomCallbacks,
              onReportHeight(heightPx) {
                  const clamped = Math.min(
                      MAX_REPORTED_FRAME_HEIGHT_PX,
                      Math.max(MIN_REPORTED_FRAME_HEIGHT_PX, Math.round(heightPx))
                  );
                  iframe.style.height = `${clamped}px`;
              },
          }
        : null;

    const rpcDispatcher = createPluginBridgeRpcDispatcher({
        fileCallbacks: options.fileCallbacks ?? null,
        isAlive: () =>
            !disposed &&
            !unmounting &&
            (typeof options.isAlive !== "function" || Boolean(options.isAlive())),
        isCurrentEpoch: options.isCurrentEpoch,
        isPluginActive: options.isPluginActive,
        maxInflight: options.maxInflight,
        maxPayloadBytes: options.maxPayloadBytes,
        maxRequestsPerSecond: options.maxRequestsPerSecond,
        nomCallbacks,
        now: options.now,
        plugin,
        rpcTimeoutMs: options.rpcTimeoutMs,
        scopedConfig,
        scopedFiles,
        scopedLog,
        scopedSystemFs,
        scopedTransport,
        shellApi: options.shellApi ?? null,
        windowShellCallbacks: options.windowShellCallbacks ?? null,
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

    const stopActiveChannel = (notifyUnmount = false) => {
        fetchAbortController.abort();
        rpcDispatcher.dispose();
        runHostCleanups();
        pendingPreMountEvents.length = 0;
        errorLogTimestamps.length = 0;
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
            iframe.src = "about:blank";
        } catch {
            // Ignore navigation errors on mock elements.
        }
    };

    const finalizeTeardown = () => {
        if (disposed) {
            return;
        }
        const alreadySentUnmount = unmounting;
        disposed = true;
        unmounting = true;
        stopActiveChannel(!alreadySentUnmount);
        if (unmountTimerId !== null) {
            clearTimeout(unmountTimerId);
            unmountTimerId = null;
        }
        if (typeof iframe.remove === "function") {
            iframe.remove();
        } else if (iframe.parentNode) {
            iframe.parentNode.removeChild(iframe);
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

    const renderLocalPluginError = (reasonMessage) => {
        if (disposed || unmounting) {
            return;
        }
        const safeMessage = sanitizeHostPluginErrorMessage(reasonMessage, "Plugin error.");
        const shouldLog = canLogPluginError();
        stopActiveChannel();
        options.windowShellCallbacks?.syncDrawers?.(null);
        if (shouldLog) {
            void scopedLog.warn("plugin_sandbox.error", { surface }, safeMessage).catch(() => {});
        }
        const card = buildSandboxErrorCard(documentObject, plugin?.name || pluginId, safeMessage);
        wrapper.replaceChildren(card);
        if (typeof options.onPluginError === "function") {
            options.onPluginError(safeMessage);
        }
    };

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
        const immediate =
            Boolean(disposeOptions?.immediate) ||
            activePort === null ||
            unmountTimeoutMs === 0 ||
            !iframe.parentNode;
        if (immediate) {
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
        fetchAbortController.abort();
        rpcDispatcher.dispose();
        runHostCleanups();
        iframe.hidden = true;
        try {
            activePort.postMessage({
                event: "unmount",
                payload: { reason: disposeOptions?.reason ?? "dispose" },
                protocol: PLUGIN_BRIDGE_PROTOCOL,
                type: "host:event",
            });
        } catch {
            finalizeTeardown();
            return Promise.resolve();
        }
        return new Promise((resolve) => {
            resolveUnmountWaiter = () => resolve(undefined);
            unmountTimerId = setTimeout(() => {
                finalizeTeardown();
            }, unmountTimeoutMs);
            const timerHandle = /** @type {{ unref?: () => void }} */ (
                /** @type {unknown} */ (unmountTimerId)
            );
            if (typeof timerHandle?.unref === "function") {
                timerHandle.unref();
            }
        });
    };

    const dispose = (disposeOptions = {}) => {
        void disposeAsync(disposeOptions);
    };

    const attachHostObservers = () => {
        if (typeof options.onShellEvent === "function") {
            hostCleanups.push(
                options.onShellEvent("theme:changed", (payload) => {
                    const explicitTheme = typeof payload?.theme === "string" ? payload.theme : null;
                    const themePayload = buildThemePayload(
                        documentObject,
                        globalObject,
                        explicitTheme
                    );
                    lastSentTheme = themePayload.theme;
                    sendEvent("theme:changed", themePayload);
                })
            );
            hostCleanups.push(
                options.onShellEvent("core:event", (envelope) => {
                    const filtered = filterCoreEventForPlugin(envelope, plugin);
                    if (filtered !== null) {
                        sendEvent("core:event", filtered);
                    }
                })
            );
        }
        const ResizeObserverCtor = globalObject?.ResizeObserver;
        if (typeof ResizeObserverCtor === "function") {
            try {
                let lastReportedWidth = -1;
                let lastReportedHeight = -1;
                const observer = new ResizeObserverCtor((entries) => {
                    const first = entries?.[0];
                    const width = Math.round(first?.contentRect?.width ?? container.clientWidth ?? 0);
                    const height = Math.round(
                        first?.contentRect?.height ?? container.clientHeight ?? 0
                    );
                    if (width <= 0 && height <= 0) {
                        return;
                    }
                    if (width === lastReportedWidth && height === lastReportedHeight) {
                        return;
                    }
                    lastReportedWidth = width;
                    lastReportedHeight = height;
                    sendEvent("resize", { height, width });
                });
                observer.observe(wrapper);
                hostCleanups.push(() => observer.disconnect());
            } catch {
                // Ignore ResizeObserver restrictions in minimal environments.
            }
        }
    };

    const bindPortHandlers = (hostPort) => {
        activePort = hostPort;
        hostPort.onmessage = (portEvent) => {
            const payload = portEvent?.data;
            if (!payload || typeof payload !== "object") {
                return;
            }
            if (payload.protocol === PLUGIN_BRIDGE_PROTOCOL && payload.type === "sandbox:unmounted") {
                finalizeTeardown();
                return;
            }
            if (disposed || unmounting) {
                if (payload.protocol === PLUGIN_BRIDGE_PROTOCOL && payload.type === "rpc:request") {
                    try {
                        hostPort.postMessage({
                            error: { code: "plugin_unloaded", message: "Plugin sandbox is unmounting." },
                            id: payload.id ?? null,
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
                if (canAcceptSandboxFocus(documentObject, iframe)) {
                    options.onFocusFromSandbox?.();
                }
                return;
            }
            if (payload.protocol === PLUGIN_BRIDGE_PROTOCOL && payload.type === "plugin:error") {
                const message = sanitizeHostPluginErrorMessage(
                    payload.message,
                    "External plugin encountered an unhandled error."
                );
                if (payload.fatal) {
                    renderLocalPluginError(message);
                } else if (canLogPluginError()) {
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
            void rpcDispatcher.handleRequest(payload).then((response) => {
                if (disposed || activePort !== hostPort) {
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

    const ready = initializeSandboxSession({
        attachHostObservers,
        bindPortHandlers,
        clearHandshakeTimer,
        container,
        documentObject,
        fetchAbortController,
        finalizeTeardown,
        frameDocument,
        getLatestNomContext: () => latestNomContext,
        globalObject,
        handshakeTimeoutMs,
        hostCleanups,
        iframe,
        isDisposedOrUnmounting: () => disposed || unmounting,
        options,
        plugin,
        renderLocalPluginError,
        revokeFrameBlob,
        setFrameBlobUrl: (url) => {
            frameBlobUrl = url;
        },
        setHandshakeTimer: (timerId) => {
            handshakeTimerId = timerId;
        },
        setLastSentTheme: (theme) => {
            lastSentTheme = theme;
        },
        slotId,
        surface,
        windowId,
        workspaceId,
    });

    return {
        dispose,
        disposeAsync,
        element: iframe,
        get isInitialized() {
            return initialized;
        },
        isDisposed: () => disposed,
        ready,
        sendEvent,
        sendNomUpdate(nextNomContext) {
            if (disposed || unmounting) {
                return;
            }
            latestNomContext = serializeNomContextSnapshot(nextNomContext);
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
 * Serializes the safe data-only subset of a `.nom` entity/block view context for cross-realm
 * delivery over `MessageChannel`.
 * @param {NomHandlerViewContext | null | undefined} nomContext Live `.nom` handler context.
 * @returns {Record<string, unknown>}
 */
export function serializeNomContextSnapshot(nomContext) {
    if (!nomContext || typeof nomContext !== "object") {
        return {};
    }
    return {
        activeSchema: nomContext.activeSchema ?? null,
        block: nomContext.block ?? null,
        blockIndex: Number.isInteger(nomContext.blockIndex) ? nomContext.blockIndex : null,
        blockRule: nomContext.blockRule ?? null,
        detail: nomContext.detail ?? null,
        diagnostics: Array.isArray(nomContext.diagnostics) ? nomContext.diagnostics : [],
        editingTarget: nomContext.editingTarget ?? null,
        entityRule: nomContext.entityRule ?? null,
        file: nomContext.file ?? null,
        focusHint: nomContext.focusHint ?? null,
        headingNumberLabel:
            typeof nomContext.headingNumberLabel === "string" ? nomContext.headingNumberLabel : null,
        isEditing: Boolean(nomContext.isEditing),
        readOnly: Boolean(nomContext.readOnly),
        theme: typeof nomContext.theme === "string" ? nomContext.theme : null,
        vaultEpoch: Number.isFinite(nomContext.vaultEpoch) ? nomContext.vaultEpoch : null,
    };
}

function buildSandboxErrorCard(documentObject, pluginLabel, reasonMessage) {
    const card = documentObject.createElement("section");
    card.className = "plugin-sandbox-error-card";
    card.setAttribute("role", "alert");
    card.setAttribute("data-role", "plugin-sandbox-error");

    const title = documentObject.createElement("div");
    title.className = "plugin-sandbox-error-title";
    title.textContent = `Plugin error (${pluginLabel})`;

    const detail = documentObject.createElement("p");
    detail.className = "plugin-sandbox-error-message";
    detail.textContent = String(reasonMessage || "External plugin failed to render.");

    card.append(title, detail);
    return card;
}

function buildThemePayload(documentObject, globalObject, explicitTheme = null) {
    const snapshot = readThemeSnapshot(documentObject, globalObject);
    const theme =
        explicitTheme === "light" || explicitTheme === "dark" ? explicitTheme : snapshot.theme;
    /** @type {Record<string, string>} */
    const cssVarMap = {};
    for (const [tokenKey, cssVar] of Object.entries(UI_TOKENS)) {
        const value = snapshot.tokens[tokenKey];
        if (typeof value === "string" && value.length > 0) {
            cssVarMap[cssVar] = value;
        }
    }
    const rootElement = documentObject?.documentElement ?? null;
    const computedStyle =
        rootElement && typeof globalObject?.getComputedStyle === "function"
            ? globalObject.getComputedStyle(rootElement)
            : null;
    if (computedStyle && typeof computedStyle.getPropertyValue === "function") {
        for (const cssVar of EXTRA_SANDBOX_THEME_VARS) {
            const value = String(computedStyle.getPropertyValue(cssVar) ?? "").trim();
            if (value.length > 0) {
                cssVarMap[cssVar] = value;
            }
        }
    }
    return { theme, tokens: cssVarMap };
}

function canAcceptSandboxFocus(documentObject, iframe) {
    if (!iframe || iframe.hidden || !iframe.parentNode) {
        return false;
    }
    const activeElement = documentObject?.activeElement ?? null;
    if (activeElement !== null && activeElement !== iframe) {
        return false;
    }
    const hostWindow =
        typeof iframe.closest === "function"
            ? /** @type {HTMLElement | null} */ (iframe.closest(".tile-window"))
            : null;
    if (hostWindow !== null) {
        if (
            hostWindow.hidden ||
            hostWindow.classList?.contains?.("is-hidden-tile") ||
            hostWindow.getAttribute?.("aria-hidden") === "true" ||
            Boolean(/** @type {{ inert?: boolean }} */ (hostWindow).inert)
        ) {
            return false;
        }
    }
    return true;
}

function fetchCachedPluginAssetText(fetchAsset, plugin, assetPath, assetUrl, fetchOptions) {
    const packageSha256 =
        typeof plugin?.packageSha256 === "string" && plugin.packageSha256.length > 0
            ? plugin.packageSha256
            : null;
    if (packageSha256 === null || typeof assetPath !== "string" || assetPath.length === 0) {
        return fetchAsset(assetUrl, fetchOptions);
    }
    let cacheForFetcher = PLUGIN_ASSET_TEXT_CACHE.get(fetchAsset);
    if (!cacheForFetcher) {
        cacheForFetcher = new Map();
        PLUGIN_ASSET_TEXT_CACHE.set(fetchAsset, cacheForFetcher);
    }
    const cacheKey = `${String(plugin?.id ?? "")}\u0000${packageSha256}\u0000${assetPath}`;
    if (cacheForFetcher.has(cacheKey)) {
        const cachedValue = cacheForFetcher.get(cacheKey);
        cacheForFetcher.delete(cacheKey);
        cacheForFetcher.set(cacheKey, cachedValue);
        return Promise.resolve(cachedValue);
    }
    return Promise.resolve(fetchAsset(assetUrl, fetchOptions)).then((assetText) => {
        if (typeof assetText === "string") {
            if (cacheForFetcher.size >= MAX_CACHED_PLUGIN_ASSETS) {
                const oldestKey = cacheForFetcher.keys().next().value;
                if (oldestKey !== undefined) {
                    cacheForFetcher.delete(oldestKey);
                }
            }
            cacheForFetcher.set(cacheKey, assetText);
        }
        return assetText;
    });
}

function createHandshakeNonce(globalObject) {
    const bytes = new Uint8Array(16);
    const cryptoApi = globalObject?.crypto ?? globalThis?.crypto ?? null;
    if (cryptoApi && typeof cryptoApi.getRandomValues === "function") {
        cryptoApi.getRandomValues(bytes);
    } else {
        for (let index = 0; index < bytes.length; index += 1) {
            bytes[index] = (Date.now() + index * 37) & 0xff;
        }
    }
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function initializeSandboxSession(context) {
    const {
        attachHostObservers,
        bindPortHandlers,
        clearHandshakeTimer,
        container,
        documentObject,
        fetchAbortController,
        finalizeTeardown,
        frameDocument,
        getLatestNomContext,
        globalObject,
        handshakeTimeoutMs,
        hostCleanups,
        iframe,
        isDisposedOrUnmounting,
        options,
        plugin,
        renderLocalPluginError,
        revokeFrameBlob,
        setFrameBlobUrl,
        setHandshakeTimer,
        setLastSentTheme,
        slotId,
        surface,
        windowId,
        workspaceId,
    } = context;

    const ChannelCtor = globalObject?.MessageChannel ?? globalThis?.MessageChannel ?? null;
    if (typeof ChannelCtor !== "function") {
        renderLocalPluginError("MessageChannel is unavailable in this environment.");
        return false;
    }

    const baseHref =
        typeof globalObject?.location?.href === "string" ? globalObject.location.href : null;
    const fetchAsset = options.fetchAssetText ?? fetchPluginAssetText;
    const entryPath = options.entryPath ?? plugin?.ui?.entry ?? null;
    const stylesPath =
        options.stylesPath !== undefined ? options.stylesPath : (plugin?.ui?.styles ?? null);

    let entrySource = typeof options.entrySource === "string" ? options.entrySource : null;
    let stylesSource = typeof options.stylesSource === "string" ? options.stylesSource : null;
    let uiKitStylesSource =
        typeof options.uiKitStylesSource === "string" ? options.uiKitStylesSource : null;

    /** @type {Promise<{ error: unknown, text: string | null }>} */
    let entryFetchPromise;
    if (entrySource !== null) {
        entryFetchPromise = Promise.resolve({ error: null, text: entrySource });
    } else {
        const rawEntryUrl =
            typeof entryPath === "string" &&
            typeof options.transport?.resolvePluginAssetUrl === "function"
                ? options.transport.resolvePluginAssetUrl(plugin.id, entryPath)
                : null;
        const entryUrl = appendPackageVersionQuery(rawEntryUrl, plugin?.packageSha256);
        if (entryUrl === null) {
            renderLocalPluginError("Plugin UI entry asset URL could not be resolved.");
            return false;
        }
        entryFetchPromise = fetchCachedPluginAssetText(fetchAsset, plugin, entryPath, entryUrl, {
            baseHref,
            signal: fetchAbortController.signal,
        })
            .then((text) => ({ error: null, text }))
            .catch((error) => ({ error, text: null }));
    }

    /** @type {Promise<string | null>} */
    let stylesFetchPromise = Promise.resolve(stylesSource);
    if (
        stylesSource === null &&
        typeof stylesPath === "string" &&
        stylesPath.length > 0 &&
        typeof options.transport?.resolvePluginAssetUrl === "function"
    ) {
        const rawStylesUrl = options.transport.resolvePluginAssetUrl(plugin.id, stylesPath);
        const stylesUrl = appendPackageVersionQuery(rawStylesUrl, plugin?.packageSha256);
        if (stylesUrl !== null) {
            stylesFetchPromise = fetchCachedPluginAssetText(
                fetchAsset,
                plugin,
                stylesPath,
                stylesUrl,
                {
                    baseHref,
                    signal: fetchAbortController.signal,
                }
            ).catch(() => null);
        }
    }

    /** @type {Promise<string | null>} */
    const uiKitFetchPromise =
        uiKitStylesSource === null && baseHref
            ? fetchUiKitStylesText({
                  baseHref,
                  signal: fetchAbortController.signal,
              }).catch(() => null)
            : Promise.resolve(uiKitStylesSource);

    const [entryResult, resolvedStyles, resolvedUiKitStyles] = await Promise.all([
        entryFetchPromise,
        stylesFetchPromise,
        uiKitFetchPromise,
    ]);

    if (entryResult.error !== null) {
        if (!isDisposedOrUnmounting()) {
            renderLocalPluginError(
                entryResult.error instanceof Error
                    ? entryResult.error.message
                    : "Could not load external plugin script."
            );
        }
        return false;
    }

    entrySource = entryResult.text;
    stylesSource = resolvedStyles;
    uiKitStylesSource = resolvedUiKitStyles;

    if (isDisposedOrUnmounting()) {
        return false;
    }

    const nonce = createHandshakeNonce(globalObject);
    const buildInitPayload = () => {
        const themeSnapshot = buildThemePayload(documentObject, globalObject);
        return {
            entrySource,
            fileContext: options.fileContext ?? null,
            handler: options.handler ?? null,
            nomContext: getLatestNomContext(),
            nonce,
            plugin: serializePluginDescriptorSnapshot(plugin),
            protocol: PLUGIN_BRIDGE_PROTOCOL,
            size: {
                height: Number.isFinite(container.clientHeight) ? container.clientHeight : 0,
                width: Number.isFinite(container.clientWidth) ? container.clientWidth : 0,
            },
            slotId,
            stylesSource,
            surface,
            tagName: options.tagName ?? null,
            themeSnapshot,
            type: "host:init",
            uiKitStylesSource,
            vaultEpoch: Number.isFinite(options.vaultEpoch) ? options.vaultEpoch : 0,
            windowId,
            workspaceId,
        };
    };

    const handshakePromise = new Promise((resolve) => {
        let completed = false;
        let handshakeCleanup = null;
        const finish = (ok) => {
            if (completed) {
                return;
            }
            completed = true;
            clearHandshakeTimer();
            globalObject.removeEventListener?.("message", handleReadyMessage);
            if (handshakeCleanup !== null) {
                const cleanupIndex = hostCleanups.indexOf(handshakeCleanup);
                if (cleanupIndex >= 0) {
                    hostCleanups.splice(cleanupIndex, 1);
                }
                handshakeCleanup = null;
            }
            entrySource = null;
            stylesSource = null;
            uiKitStylesSource = null;
            resolve(ok);
        };

        const handleReadyMessage = (event) => {
            if (
                isDisposedOrUnmounting() ||
                event?.source !== iframe.contentWindow ||
                event?.origin !== "null" ||
                event?.data?.protocol !== PLUGIN_BRIDGE_PROTOCOL ||
                event?.data?.type !== "sandbox:ready" ||
                event?.data?.nonce !== nonce
            ) {
                return;
            }
            const channel = new ChannelCtor();
            bindPortHandlers(channel.port1);
            attachHostObservers();
            revokeFrameBlob();
            try {
                const initMessage = buildInitPayload();
                setLastSentTheme(initMessage.themeSnapshot.theme);
                iframe.contentWindow.postMessage(initMessage, "*", [channel.port2]);
                finish(true);
            } catch {
                renderLocalPluginError("Failed to initialize external plugin sandbox channel.");
                finish(false);
            }
        };

        globalObject.addEventListener?.("message", handleReadyMessage);
        handshakeCleanup = () => {
            globalObject.removeEventListener?.("message", handleReadyMessage);
            finish(false);
        };
        hostCleanups.push(handshakeCleanup);

        const timerId = setTimeout(() => {
            if (completed || isDisposedOrUnmounting()) {
                return;
            }
            renderLocalPluginError(`External plugin ${plugin.id} timed out while initializing.`);
            finish(false);
        }, handshakeTimeoutMs);
        const timerHandle = /** @type {{ unref?: () => void }} */ (
            /** @type {unknown} */ (timerId)
        );
        if (typeof timerHandle?.unref === "function") {
            timerHandle.unref();
        }
        setHandshakeTimer(timerId);
    });

    if (typeof URL?.createObjectURL === "function" && typeof Blob === "function") {
        const blobUrl = URL.createObjectURL(
            new Blob([frameDocument.html], { type: "text/html;charset=utf-8" })
        );
        setFrameBlobUrl(blobUrl);
        iframe.src = `${blobUrl}#nonce=${nonce}`;
    } else {
        iframe.setAttribute("data-sandbox-nonce", nonce);
    }

    if (typeof options.onIframeMounted === "function") {
        options.onIframeMounted({
            frameDocument,
            iframe,
            initPayload: buildInitPayload(),
            nonce,
        });
    }

    const ok = await handshakePromise;
    if (!ok && isDisposedOrUnmounting()) {
        finalizeTeardown();
    }
    return ok;
}

function registerManifestSlotsInSandbox(args) {
    const {
        activeHandles,
        context,
        documentObject,
        mountSlotFrame,
        plugin,
        registrationDisposers,
        shellApi,
        uiSlots,
    } = args;
    const windowSlots = uiSlots.filter((slot) => slot?.region === "window");
    const primaryWindowTypeId = windowSlots[0] ? `${plugin.id}:${windowSlots[0].id}` : null;
    let hasMountableUiSlot = false;

    for (const slot of uiSlots) {
        if (!slot || typeof slot.region !== "string" || typeof slot.id !== "string") {
            continue;
        }
        if (slot.region === "window") {
            hasMountableUiSlot = true;
            const fullTypeId = `${plugin.id}:${slot.id}`;
            shellApi.registerWindowType({
                capabilities: Array.isArray(slot.capabilities) ? slot.capabilities : [],
                default: Boolean(slot.default),
                description: plugin.description || plugin.name || plugin.id,
                icon: slot.icon ?? "plug",
                id: fullTypeId,
                minHeight: slot.minHeight ?? undefined,
                minWidth: slot.minWidth ?? undefined,
                mount(windowContext) {
                    const { container, windowId, windowShell, workspaceId } = windowContext;
                    const mounted = mountSlotFrame(container, "window", slot.id, {
                        onFocusFromSandbox: () => {
                            context.focusWindowFromSandbox?.(windowId);
                        },
                        title: slot.title || plugin.name || plugin.id,
                        windowId,
                        windowShellCallbacks: {
                            close: () => windowShell.close(),
                            focus: () => windowShell.focus(),
                            getMetrics: () => windowShell.getMetrics(),
                            setDirty: (dirty) => windowShell.setDirty(dirty),
                            setHeaderBadge: (text, tone) =>
                                windowShell.setHeaderBadge(text, /** @type {any} */ (tone)),
                            setTitle: (nextTitle) => windowShell.setTitle(nextTitle),
                            syncDrawers: (payload) => {
                                const hostShell = context.getWindowShell?.(windowId);
                                if (!payload) {
                                    hostShell?.setExternalDrawerMirror?.(null);
                                    return;
                                }
                                const mirrorConfig = {
                                    availability: {
                                        bottom: Boolean(payload.availability?.bottom),
                                        left: Boolean(payload.availability?.left),
                                        right: Boolean(payload.availability?.right),
                                    },
                                    onCommand: (command) => {
                                        mounted.handle.sendEvent("window:drawer-command", command);
                                    },
                                    state: {
                                        bottomOpen: Boolean(payload.state?.bottomOpen),
                                        leftOpen: Boolean(payload.state?.leftOpen),
                                        rightOpen: Boolean(payload.state?.rightOpen),
                                    },
                                };
                                if (
                                    payload.drawerMode === "overlay" ||
                                    payload.drawerMode === "docked"
                                ) {
                                    /** @type {Record<string, unknown>} */ (
                                        mirrorConfig
                                    ).drawerMode = payload.drawerMode;
                                }
                                hostShell?.setExternalDrawerMirror(mirrorConfig);
                            },
                        },
                        workspaceId,
                    });
                    context.registerWindowIframe?.(windowId, mounted.handle.element);
                    return () => mounted.disposeAsync();
                },
                order: slot.order,
                placement: slot.placement === "none" ? "none" : "top",
                title: slot.title || plugin.name || plugin.id,
                windowMode: slot.windowMode === "single" ? "single" : "multi",
            });
        } else if (slot.region === "settings") {
            hasMountableUiSlot = true;
            let mountedSlot = null;
            shellApi.registerSettingsSection({
                id: slot.id,
                mount(container) {
                    mountedSlot = mountSlotFrame(container, "settings", slot.id);
                    return () => {
                        mountedSlot?.dispose();
                        mountedSlot = null;
                    };
                },
                onActivate() {
                    mountedSlot?.handle.sendEvent("slot:activate", { slotId: slot.id });
                },
                order: slot.order,
                title: slot.title || plugin.name || plugin.id,
            });
        } else if (slot.region === "top_bar") {
            hasMountableUiSlot = true;
            shellApi.registerTopBarStatusItem({
                id: slot.id,
                mount(container) {
                    const mounted = mountSlotFrame(container, "top_bar", slot.id);
                    return () => mounted.dispose();
                },
                order: slot.order,
            });
        } else if (slot.region === "ribbon_action") {
            shellApi.registerRibbonAction({
                icon: slot.icon ?? "plug",
                id: slot.id,
                onClick() {
                    if (primaryWindowTypeId !== null) {
                        shellApi.spawnWindow(primaryWindowTypeId);
                    }
                    for (const handle of activeHandles) {
                        handle.sendEvent("slot:action", { slotId: slot.id });
                    }
                },
                order: slot.order,
                placement: "top",
                title: slot.title || plugin.name || plugin.id,
                tooltip: slot.title || plugin.name || plugin.id,
            });
        }
    }

    if (!hasMountableUiSlot) {
        const backgroundHost = documentObject.createElement("div");
        backgroundHost.hidden = true;
        backgroundHost.setAttribute("aria-hidden", "true");
        backgroundHost.setAttribute("data-plugin-sandbox-background", plugin.id);
        documentObject.body?.appendChild(backgroundHost);
        const mounted = mountSlotFrame(backgroundHost, "background", null);
        registrationDisposers.add(() => {
            mounted.dispose();
            if (backgroundHost.parentNode) {
                backgroundHost.parentNode.removeChild(backgroundHost);
            }
        });
    }
}

function resolvePositiveMs(rawMs, fallbackMs) {
    return typeof rawMs === "number" && Number.isFinite(rawMs) && rawMs > 0 ? rawMs : fallbackMs;
}

function sanitizeClassSuffix(surface) {
    return String(surface ?? "window")
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, "-");
}

function sanitizeHostPluginErrorMessage(rawMessage, fallbackMessage) {
    const fallback =
        typeof fallbackMessage === "string" && fallbackMessage.length > 0
            ? fallbackMessage
            : "External plugin encountered an unhandled error.";
    if (typeof rawMessage !== "string") {
        return fallback;
    }
    const normalized = rawMessage.replace(/[\r\n\t]+/g, " ").trim();
    if (normalized.length === 0) {
        return fallback;
    }
    return normalized.length > MAX_PLUGIN_ERROR_CHARS
        ? normalized.slice(0, MAX_PLUGIN_ERROR_CHARS)
        : normalized;
}

function serializePluginDescriptorSnapshot(plugin) {
    return {
        approvedHostPermissions: Array.isArray(plugin?.approvedHostPermissions)
            ? [...plugin.approvedHostPermissions]
            : [],
        id: String(plugin?.id ?? ""),
        name: String(plugin?.name ?? plugin?.id ?? ""),
        origin: String(plugin?.origin ?? "external"),
        permissions: Array.isArray(plugin?.permissions) ? [...plugin.permissions] : [],
        uiSlots: Array.isArray(plugin?.uiSlots) ? plugin.uiSlots.map((slot) => ({ ...slot })) : [],
        version: String(plugin?.version ?? "0.0.0"),
    };
}
