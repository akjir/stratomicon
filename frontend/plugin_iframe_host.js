// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Isolated `<iframe>` sandbox host for all external JavaScript UI plugins.
 *
 * Enforces hard browser/WebView realm isolation (`sandbox="allow-scripts"`, strictly without
 * `allow-same-origin`, `allow-top-navigation`, or `allow-popups`), a restrictive per-frame
 * Content-Security-Policy (`default-src 'none'`, `connect-src 'none'`, hash-pinned bootstrap +
 * local `blob:` module imports), authenticated `MessageChannel` handshakes, typed `plugin-bridge/1`
 * RPC routed strictly through `ScopedPluginTransport`, theme/resize/CoreEvent synchronization,
 * crash isolation, and leak-free teardown.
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
    isValidSidePanel,
} from "./shell_dom.js";
import { UI_TOKENS, readThemeSnapshot } from "./stratomicon-ui/theme_helpers.js";
import { fetchPluginAssetText } from "./transport_plugin_assets.js";

export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
export const DEFAULT_UNMOUNT_TIMEOUT_MS = 120;
const MAX_REPORTED_FRAME_HEIGHT_PX = 2_400;
const MIN_REPORTED_FRAME_HEIGHT_PX = 48;
export const SANDBOX_IFRAME_ATTRIBUTE = "allow-scripts";
const SANDBOX_IFRAME_DATA_ATTR = "data-stratomicon-plugin-sandbox";

/**
 * Activates an external UI plugin strictly inside sandboxed `<iframe>` instances mapped from its
 * manifest `uiSlots` (or a hidden background sandbox frame when declaring zero `uiSlots`), never
 * executing external plugin JS via main-realm `import()`.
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
    const viewportSlots = uiSlots.filter((slot) => slot?.region === "viewport");

    /**
     * @param {HTMLElement} container
     * @param {string} surface
     * @param {string | null} slotId
     * @param {ViewportPaneId} [paneId]
     */
    const mountSlotFrame = (container, surface, slotId, paneId = "left") => {
        const runtimeState = /** @type {ShellHostState & { disposed?: boolean }} */ (state);
        const handle = mountSandboxedPluginIframe(container, {
            documentObject,
            fetchAssetText: context.fetchPluginAssetText,
            globalObject,
            isAlive: () => isContextAlive() && !runtimeState.disposed,
            isPluginActive: () => isPluginActive(state.pluginDescriptors.get(plugin.id)),
            onIframeMounted: context.onSandboxIframeMounted,
            onShellEvent: on,
            paneId,
            plugin,
            scopedConfig,
            scopedFiles,
            scopedLog,
            scopedSystemFs,
            scopedTransport,
            shellApi,
            slotId,
            surface,
            title: plugin.name || plugin.id,
            transport: state.transport,
            vaultEpoch: state.activeVaultEpoch,
        });
        activeHandles.add(handle);
        return {
            dispose() {
                activeHandles.delete(handle);
                handle.dispose();
            },
            handle,
        };
    };

    registerManifestSlotsInSandbox({
        activeHandles,
        documentObject,
        mountSlotFrame,
        plugin,
        registrationDisposers,
        shellApi,
        uiSlots,
        viewportSlots,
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
 * plugin UI surface, enforcing strict CSP, authenticated `MessageChannel` handshake, typed
 * `plugin-bridge/1` RPC dispatch, theme/resize/CoreEvent syncing, error cards, and clean teardown.
 * @param {HTMLElement} container Host DOM mount container.
 * @param {MountSandboxedPluginIframeOptions} options Mount configuration and host capabilities.
 * @returns {SandboxedIframeMountHandle}
 */
export function mountSandboxedPluginIframe(container, options) {
    const documentObject = options.documentObject ?? container.ownerDocument;
    const globalObject = options.globalObject ?? globalThis;
    const plugin = options.plugin;
    const pluginId = String(plugin?.id ?? "");
    const surface = options.surface ?? "viewport";
    const slotId = options.slotId ?? null;
    const paneId = options.paneId === "right" ? "right" : "left";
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
    let pendingNomSync = false;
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
        if (handshakeTimerId !== null) {
            clearTimeout(handshakeTimerId);
            handshakeTimerId = null;
        }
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
        stopActiveChannel();
        void scopedLog
            .warn("plugin_sandbox.error", { surface }, String(reasonMessage ?? "Plugin error."))
            .catch(() => {});
        const card = buildSandboxErrorCard(documentObject, plugin?.name || pluginId, reasonMessage);
        wrapper.replaceChildren(card);
        if (typeof options.onPluginError === "function") {
            options.onPluginError(reasonMessage);
        }
    };

    const sendEvent = (eventName, payload = {}) => {
        if (disposed || unmounting || activePort === null) {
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
                    sendEvent(
                        "theme:changed",
                        buildThemePayload(documentObject, globalObject, explicitTheme)
                    );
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
                const observer = new ResizeObserverCtor((entries) => {
                    const first = entries?.[0];
                    const width = first?.contentRect?.width ?? container.clientWidth ?? 0;
                    const height = first?.contentRect?.height ?? container.clientHeight ?? 0;
                    sendEvent("resize", { height: Math.round(height), width: Math.round(width) });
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
            if (payload.protocol === PLUGIN_BRIDGE_PROTOCOL && payload.type === "plugin:error") {
                const message =
                    typeof payload.message === "string" && payload.message.length > 0
                        ? payload.message
                        : "External plugin encountered an unhandled error.";
                if (payload.fatal) {
                    renderLocalPluginError(message);
                } else {
                    void scopedLog.warn("plugin_sandbox.runtime_error", { surface }, message).catch(() => {});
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
                    if (latestNomTheme !== null) {
                        sendEvent(
                            "theme:changed",
                            buildThemePayload(documentObject, globalObject, latestNomTheme)
                        );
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
        paneId,
        plugin,
        renderLocalPluginError,
        revokeFrameBlob,
        setFrameBlobUrl: (url) => {
            frameBlobUrl = url;
        },
        setHandshakeTimer: (timerId) => {
            handshakeTimerId = timerId;
        },
        slotId,
        surface,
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
            if (latestNomTheme !== null) {
                sendEvent("theme:changed", buildThemePayload(documentObject, globalObject, latestNomTheme));
            }
        },
    };
}

/**
 * Serializes the safe data-only subset of a `.nom` entity/block view context for cross-realm
 * delivery over `MessageChannel` (stripping functions, DOM elements, and Core callbacks).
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

/**
 * Renders a safe-DOM error notice inside a plugin's own container when the sandbox fails or crashes.
 * @param {Document} documentObject Host DOM document.
 * @param {string} pluginLabel Plugin display name or ID.
 * @param {string} reasonMessage Sanitized error message.
 * @returns {HTMLElement}
 */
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

/**
 * Captures the host document's current theme polarity and Tier 2 CSS custom-property map.
 * @param {Document} documentObject Host DOM document.
 * @param {Record<string, any>} globalObject Host window/global object.
 * @param {string | null} [explicitTheme] Optional explicit theme polarity override.
 * @returns {{ theme: "dark" | "light", tokens: Record<string, string> }}
 */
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
    return { theme, tokens: cssVarMap };
}

/**
 * Generates a 128-bit lowercase hexadecimal nonce for authenticating the iframe `MessageChannel` handshake.
 * @param {Record<string, any>} globalObject Host window or test global scope.
 * @returns {string}
 */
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

/**
 * Fetches verified entry JS and optional stylesheet CSS on the host and completes the authenticated
 * `MessageChannel` handshake with the newly mounted sandbox `<iframe>`.
 * @param {Record<string, any>} context Internal initialization context.
 * @returns {Promise<boolean>}
 */
async function initializeSandboxSession(context) {
    const {
        attachHostObservers,
        bindPortHandlers,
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
        paneId,
        plugin,
        renderLocalPluginError,
        revokeFrameBlob,
        setFrameBlobUrl,
        setHandshakeTimer,
        slotId,
        surface,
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
    const stylesPath = options.stylesPath !== undefined ? options.stylesPath : (plugin?.ui?.styles ?? null);

    let entrySource = typeof options.entrySource === "string" ? options.entrySource : null;
    let stylesSource = typeof options.stylesSource === "string" ? options.stylesSource : null;

    if (entrySource === null) {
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
        try {
            entrySource = await fetchAsset(entryUrl, {
                baseHref,
                signal: fetchAbortController.signal,
            });
        } catch (error) {
            if (!isDisposedOrUnmounting()) {
                renderLocalPluginError(
                    error instanceof Error ? error.message : "Could not load external plugin script."
                );
            }
            return false;
        }
    }

    if (
        stylesSource === null &&
        typeof stylesPath === "string" &&
        stylesPath.length > 0 &&
        typeof options.transport?.resolvePluginAssetUrl === "function"
    ) {
        const rawStylesUrl = options.transport.resolvePluginAssetUrl(plugin.id, stylesPath);
        const stylesUrl = appendPackageVersionQuery(rawStylesUrl, plugin?.packageSha256);
        if (stylesUrl !== null) {
            try {
                stylesSource = await fetchAsset(stylesUrl, {
                    baseHref,
                    signal: fetchAbortController.signal,
                });
            } catch {
                stylesSource = null;
            }
        }
    }

    if (isDisposedOrUnmounting()) {
        return false;
    }

    const nonce = createHandshakeNonce(globalObject);
    const buildInitPayload = () => ({
        entrySource,
        fileContext: options.fileContext ?? null,
        handler: options.handler ?? null,
        nomContext: getLatestNomContext(),
        nonce,
        paneId,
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
        themeSnapshot: buildThemePayload(documentObject, globalObject),
        type: "host:init",
        vaultEpoch: Number.isFinite(options.vaultEpoch) ? options.vaultEpoch : 0,
    });
    const initPayload = buildInitPayload();

    const handshakePromise = new Promise((resolve) => {
        let completed = false;
        const finish = (ok) => {
            if (completed) {
                return;
            }
            completed = true;
            globalObject.removeEventListener?.("message", handleReadyMessage);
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
                iframe.contentWindow.postMessage(buildInitPayload(), "*", [channel.port2]);
                finish(true);
            } catch {
                renderLocalPluginError("Failed to initialize external plugin sandbox channel.");
                finish(false);
            }
        };

        globalObject.addEventListener?.("message", handleReadyMessage);
        hostCleanups.push(() => {
            globalObject.removeEventListener?.("message", handleReadyMessage);
            finish(false);
        });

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
            initPayload,
            nonce,
        });
    }

    const ok = await handshakePromise;
    if (!ok && isDisposedOrUnmounting()) {
        finalizeTeardown();
    }
    return ok;
}

/**
 * Registers manifest-declared external plugin UI slots onto the App Shell, mounting an isolated
 * sandboxed `<iframe>` inside every slot container.
 * @param {{ activeHandles: Set<SandboxedIframeMountHandle>, documentObject: Document, mountSlotFrame: (container: HTMLElement, surface: string, slotId: string | null, paneId?: ViewportPaneId) => { dispose: () => void, handle: SandboxedIframeMountHandle }, plugin: PluginDescriptor, registrationDisposers: Set<(() => void) & { isRevocation?: boolean }>, shellApi: Readonly<ShellPluginApi>, uiSlots: Array<UiSlotSpec>, viewportSlots: Array<UiSlotSpec> }} args Slot registration dependencies.
 */
function registerManifestSlotsInSandbox(args) {
    const {
        activeHandles,
        documentObject,
        mountSlotFrame,
        plugin,
        registrationDisposers,
        shellApi,
        uiSlots,
        viewportSlots,
    } = args;
    const primaryViewportId = viewportSlots[0]?.id ?? null;
    let registeredAnySlot = false;

    for (const slot of uiSlots) {
        if (!slot || typeof slot.region !== "string" || typeof slot.id !== "string") {
            continue;
        }
        if (slot.region === "settings") {
            registeredAnySlot = true;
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
        } else if (slot.region === "viewport") {
            registeredAnySlot = true;
            shellApi.registerViewport({
                default: Boolean(slot.default),
                id: slot.id,
                mount({ container, paneId }) {
                    const mounted = mountSlotFrame(container, "viewport", slot.id, paneId);
                    return () => mounted.dispose();
                },
                order: slot.order,
                splittable: false,
                tabs: Boolean(slot.tabs),
                title: slot.title || plugin.name || plugin.id,
            });
        } else if (slot.region === "ribbon") {
            registeredAnySlot = true;
            shellApi.registerRibbonAction({
                icon: slot.icon ?? "plug",
                id: slot.id,
                isActive: () =>
                    primaryViewportId !== null && shellApi.getActiveViewportId() === primaryViewportId,
                onClick() {
                    if (primaryViewportId !== null) {
                        shellApi.activateViewport(primaryViewportId);
                    }
                    for (const handle of activeHandles) {
                        handle.sendEvent("slot:action", { slotId: slot.id });
                    }
                },
                order: slot.order,
                title: slot.title || plugin.name || plugin.id,
                tooltip: slot.title || plugin.name || plugin.id,
            });
        } else if (slot.region === "left_panel" || slot.region === "right_panel") {
            const side = slot.region === "right_panel" ? "right" : "left";
            if (!isValidSidePanel(side)) {
                continue;
            }
            registeredAnySlot = true;
            let mountedSlot = null;
            shellApi.registerPanelView(side, {
                default: Boolean(slot.default),
                icon: slot.icon ?? "plug",
                id: slot.id,
                mount(container) {
                    mountedSlot = mountSlotFrame(container, slot.region, slot.id);
                    return () => {
                        mountedSlot?.dispose();
                        mountedSlot = null;
                    };
                },
                onActivate() {
                    mountedSlot?.handle.sendEvent("slot:activate", { slotId: slot.id });
                },
                order: slot.order,
                title: slot.title || slot.id,
            });
        } else if (slot.region === "left_panel_footer" || slot.region === "right_panel_footer") {
            const side = slot.region === "right_panel_footer" ? "right" : "left";
            registeredAnySlot = true;
            shellApi.registerPanelFooter(side, {
                id: slot.id,
                mount(container) {
                    const mounted = mountSlotFrame(container, slot.region, slot.id);
                    return () => mounted.dispose();
                },
                order: slot.order,
            });
        } else if (slot.region === "status_bar") {
            registeredAnySlot = true;
            shellApi.registerStatusItem({
                align: slot.align === "left" ? "left" : "right",
                id: slot.id,
                mount(container) {
                    const mounted = mountSlotFrame(container, "status_bar", slot.id);
                    return () => mounted.dispose();
                },
                order: slot.order,
            });
        } else if (slot.region === "titlebar") {
            registeredAnySlot = true;
            shellApi.registerTitlebarItem({
                id: slot.id,
                mount(container) {
                    const mounted = mountSlotFrame(container, "titlebar", slot.id);
                    return () => mounted.dispose();
                },
                order: slot.order,
            });
        }
    }

    if (!registeredAnySlot) {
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

/**
 * Resolves a positive finite millisecond value with a deterministic fallback.
 * @param {unknown} rawMs Candidate timeout duration.
 * @param {number} fallbackMs Default duration.
 * @returns {number}
 */
function resolvePositiveMs(rawMs, fallbackMs) {
    return typeof rawMs === "number" && Number.isFinite(rawMs) && rawMs > 0 ? rawMs : fallbackMs;
}

/**
 * Normalizes a surface identifier into a safe CSS class suffix.
 * @param {string} surface Surface identifier.
 * @returns {string}
 */
function sanitizeClassSuffix(surface) {
    return String(surface ?? "panel")
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, "-");
}

/**
 * Extracts a minimal, plain-JSON snapshot of a plugin descriptor for delivery into the sandbox.
 * @param {PluginDescriptor | { approvedHostPermissions?: Array<string>, id: string, name?: string, origin?: string, permissions?: Array<string>, uiSlots?: Array<UiSlotSpec>, version?: string } | null | undefined} plugin Verified plugin descriptor.
 * @returns {Record<string, unknown>}
 */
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
