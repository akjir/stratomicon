// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Self-contained bootstrap runtime and strict-CSP HTML document generator for isolated external
 * JavaScript UI plugin `<iframe>` instances (`sandbox="allow-scripts"`, opaque origin `"null"`,
 * communicating exclusively over `MessageChannel` using `plugin-bridge/1`).
 */

import { createSandboxPluginContext } from "./sandbox_context.js";
import {
    PLUGIN_BRIDGE_PROTOCOL,
    SANDBOX_BASE_STYLES,
    buildSandboxFrameCsp,
    computeSha256Base64,
} from "./sandbox_crypto.js";
import { createSandboxComponents } from "./sandbox_ui_components.js";
import { createSandboxDomAndTheme } from "./sandbox_ui_dom.js";
import { createSandboxInteractions } from "./sandbox_ui_interactions.js";
import { createSandboxOverlayService } from "./sandbox_ui_overlays.js";
import { createSandboxWindowController } from "./sandbox_window_shell.js";

/** @type {Readonly<{ csp: string, html: string, scriptSha256Base64: string, scriptSource: string }> | null} */
let cachedSandboxFrameDocument = null;

export { PLUGIN_BRIDGE_PROTOCOL, computeSha256Base64 };

/**
 * Returns the static, host-owned inline bootstrap script executed inside every external plugin
 * sandbox `<iframe>`. Concatenates each self-contained factory function inside one IIFE without
 * interpolating untrusted or plugin-controlled content.
 * @returns {string}
 */
export function buildSandboxBootstrapScriptSource() {
    return [
        "(() => {",
        '"use strict";',
        createSandboxDomAndTheme.toString(),
        createSandboxComponents.toString(),
        createSandboxOverlayService.toString(),
        createSandboxInteractions.toString(),
        createSandboxWindowController.toString(),
        createSandboxPluginContext.toString(),
        `(${runSandboxBootstrap.toString()})(window, document, undefined, {`,
        "    createSandboxComponents,",
        "    createSandboxDomAndTheme,",
        "    createSandboxInteractions,",
        "    createSandboxOverlayService,",
        "    createSandboxPluginContext,",
        "    createSandboxWindowController,",
        "});",
        "})();",
    ].join("\n");
}

/**
 * Returns the cached immutable sandbox `<iframe>` HTML document paired with its exact CSP and
 * bootstrap script SHA-256 digest.
 * @returns {Readonly<{ csp: string, html: string, scriptSha256Base64: string, scriptSource: string }>}
 */
export function buildSandboxFrameDocument() {
    if (cachedSandboxFrameDocument !== null) {
        return cachedSandboxFrameDocument;
    }
    const scriptSource = buildSandboxBootstrapScriptSource();
    const scriptSha256Base64 = computeSha256Base64(scriptSource);
    const csp = buildSandboxFrameCsp(scriptSha256Base64);
    const html = [
        "<!doctype html>",
        '<html lang="en" data-theme="dark">',
        "<head>",
        '<meta charset="utf-8">',
        `<meta http-equiv="Content-Security-Policy" content="${csp}">`,
        "<title>Stratomicon Plugin Sandbox</title>",
        `<style>${SANDBOX_BASE_STYLES}</style>`,
        "</head>",
        `<body><div id="plugin-root"></div><script>${scriptSource}</script></body>`,
        "</html>",
    ].join("\n");
    cachedSandboxFrameDocument = Object.freeze({ csp, html, scriptSha256Base64, scriptSource });
    return cachedSandboxFrameDocument;
}

/**
 * Self-contained sandbox bootstrap executed inside an external plugin's `<iframe sandbox="allow-scripts">`.
 * Accepts modular factory bindings via `runtimeModules` (populated by `buildSandboxBootstrapScriptSource`
 * in iframes and defaulted to the imported modules in Node tests).
 * @param {any} windowObject Sandbox iframe window object.
 * @param {any} documentObject Sandbox iframe document object.
 * @param {{ loadModule?: (entrySource: string, initPayload: Record<string, any>) => Promise<any> }} [testOptions] Optional test module loader hook.
 * @param {Record<string, any>} [runtimeModules] Optional injected factory modules for standalone iframe execution.
 */
export function runSandboxBootstrap(windowObject, documentObject, testOptions, runtimeModules) {
    const resolvedModules = runtimeModules ?? {
        createSandboxComponents,
        createSandboxDomAndTheme,
        createSandboxInteractions,
        createSandboxOverlayService,
        createSandboxPluginContext,
        createSandboxWindowController,
    };

    const PROTOCOL = "plugin-bridge/1";
    const NONCE_PREFIX = "#nonce=";
    const NONCE_REGEX = /^[0-9a-f]{32,64}$/;
    const RPC_CLIENT_TIMEOUT_MS = 16_000;
    const STATE_SAVE_DEBOUNCE_MS = 150;
    const FOCUS_DEDUP_WINDOW_MS = 50;
    const MAX_ERROR_CHARS = 512;
    const MAX_PENDING_RPC_REQUESTS = 128;
    const INTERACTIVE_MODAL_RPC_METHODS = new Set(["shell.showConfirm", "shell.showPrompt"]);
    const FORWARDABLE_ALT_KEYS = new Set([
        "/", "[", "\\", "]", "arrowdown", "arrowleft", "arrowright", "arrowup",
        "b", "h", "m", "p", "q", "r", "z",
    ]);

    const runIsolated = (callback) => {
        try {
            callback();
        } catch {
            // Isolate teardown or non-critical side-effect failures.
        }
    };
    /**
     * @param {string} message
     * @param {string} code
     * @param {Record<string, unknown> | null} [extraFields]
     */
    const makeBridgeError = (message, code, extraFields = null) =>
        Object.assign(new Error(message), { code, ...(extraFields ?? {}) });

    const extractNonce = () => {
        const rawHash = String(windowObject?.location?.hash ?? "");
        if (!rawHash.startsWith(NONCE_PREFIX)) {
            return null;
        }
        const candidate = rawHash.slice(NONCE_PREFIX.length);
        if (!NONCE_REGEX.test(candidate)) {
            return null;
        }
        runIsolated(() =>
            windowObject.history?.replaceState?.(
                null,
                "",
                `${windowObject.location.pathname ?? ""}${windowObject.location.search ?? ""}`
            )
        );
        return candidate;
    };

    const sanitizeErrorMessage = (rawError) => {
        const rawText =
            rawError instanceof Error && typeof rawError.message === "string"
                ? rawError.message
                : typeof rawError === "string"
                  ? rawError
                  : "External plugin encountered an error.";
        const trimmed = rawText.replace(/[\r\n\t]+/g, " ").trim();
        if (trimmed.length > MAX_ERROR_CHARS) {
            return trimmed.slice(0, MAX_ERROR_CHARS);
        }
        return trimmed.length > 0 ? trimmed : "External plugin encountered an error.";
    };

    const expectedNonce = extractNonce();
    if (expectedNonce === null || !windowObject?.parent || windowObject.parent === windowObject) {
        return;
    }

    const runtime = {
        activeCssVars: Object.freeze({}),
        /** @type {"comfortable" | "compact"} */
        activeDensity: "comfortable",
        activeHeightPx: 480,
        /** @type {"no-preference" | "reduce" | "system"} */
        activeMotion: "system",
        /** @type {Record<string, any> | null} */
        activeNomBaseContext: null,
        /** @type {((snapshot: unknown) => Record<string, any>) | null} */
        activeNomContextBuilder: null,
        /** @type {MessagePort | null} */
        activePort: null,
        activeRestoreWorkspaceState: true,
        /** @type {string | null} */
        activeSlotId: null,
        activeSurface: "background",
        /** @type {"dark" | "light"} */
        activeTheme: "dark",
        activeTokens: Object.freeze({}),
        activeVaultEpoch: 0,
        activeWidthPx: 640,
        /** @type {{ captureCloseState: () => unknown, checkBeforeClose: () => Promise<boolean>, deliverExternalFileDrop: (payload: unknown) => void, handleDrawerCommand: (command: unknown) => void, onResize: () => void, surface: any, triggerHeaderAction: (actionId: string) => void, windowShellApi: any } | null} */
        activeWindowController: null,
        /** @type {string | null} */
        activeWindowId: null,
        activeWorkspaceId: 1,
        disposed: false,
        lastFocusNotifyMs: -Infinity,
        lastFocusNotifyType: "",
        /** @type {{ disconnectedCallback?: () => void, isConnected?: boolean, pluginContext?: unknown, setPluginContext?: (context: unknown) => void, tagName?: string, updateNomContext?: (nom: unknown) => void } | null} */
        mountedElement: null,
        mountedTagName: "",
        nextRequestId: 1,
        stateDirty: false,
        /** @type {ReturnType<typeof setTimeout> | null} */
        stateSaveTimerId: null,
    };
    const lifecycleController = new AbortController();
    const pendingRequests = new Map();
    const commandHandlers = new Map();
    const eventListeners = new Map();
    const slotActivateHandlers = [];
    const slotActionHandlers = [];
    const windowOpenEntityHandlers = [];
    const windowOpenVaultFileHandlers = [];
    const mountedCleanups = [];
    const stateProviders = [];
    const activeLocalOverlayServices = new Set();

    const domAndTheme = resolvedModules.createSandboxDomAndTheme({
        documentObject,
        getThemeState: () => ({
            cssVars: runtime.activeCssVars,
            theme: runtime.activeTheme,
            tokens: runtime.activeTokens,
        }),
    });

    const postBridgeMessage = (payload) => {
        const activePort = runtime.activePort;
        if (!runtime.disposed && activePort !== null) {
            runIsolated(() => activePort.postMessage({ ...payload, protocol: PROTOCOL }));
        }
    };
    const clearStateSaveTimer = () => {
        if (runtime.stateSaveTimerId !== null) {
            clearTimeout(runtime.stateSaveTimerId);
            runtime.stateSaveTimerId = null;
        }
    };
    const syncVaultEpoch = (payload) => {
        if (Number.isFinite(payload?.vaultEpoch)) {
            runtime.activeVaultEpoch = payload.vaultEpoch;
        }
    };
    const applyRootDataset = (rootElement, key, attrName, value) => {
        if (rootElement.dataset) {
            rootElement.dataset[key] = value;
        }
        rootElement.setAttribute?.(attrName, value);
    };
    const applyThemeSnapshot = (snapshot) => {
        const applied = domAndTheme.applyThemeSnapshot(snapshot);
        if (applied !== null) {
            runtime.activeTheme = applied.theme;
            runtime.activeCssVars = applied.cssVars;
            runtime.activeTokens = applied.tokens;
        }
        const rootElement = documentObject?.documentElement;
        if (!snapshot || typeof snapshot !== "object" || !rootElement) {
            return;
        }
        if (typeof snapshot.density === "string" && snapshot.density.length > 0) {
            runtime.activeDensity = snapshot.density === "compact" ? "compact" : "comfortable";
            applyRootDataset(rootElement, "density", "data-density", runtime.activeDensity);
        }
        if (typeof snapshot.motion === "string" && snapshot.motion.length > 0) {
            runtime.activeMotion =
                snapshot.motion === "reduce" || snapshot.motion === "no-preference"
                    ? snapshot.motion
                    : "system";
            applyRootDataset(rootElement, "motion", "data-motion", runtime.activeMotion);
        }
    };
    const invokeCommandHandler = (commandId) => {
        const handler = typeof commandId === "string" ? commandHandlers.get(commandId) : null;
        if (typeof handler !== "function") {
            return;
        }
        try {
            const result = handler();
            result?.catch?.((error) => reportPluginError(error, false));
        } catch (error) {
            reportPluginError(error, false);
        }
    };
    const invokeHandlerList = (handlers, payload) => {
        for (const handler of [...handlers]) {
            try {
                handler(payload);
            } catch (error) {
                reportPluginError(error, false);
            }
        }
    };
    const emitLocalEvent = (topic, payload) => {
        const listeners = eventListeners.get(topic);
        if (listeners && listeners.size > 0) {
            invokeHandlerList(listeners, payload);
        }
    };

    const reportPluginError = (rawError, fatal) => {
        if (runtime.disposed || runtime.activePort === null) {
            return;
        }
        postBridgeMessage({
            fatal: Boolean(fatal),
            message: sanitizeErrorMessage(rawError),
            type: "plugin:error",
        });
        if (Boolean(fatal)) {
            performUnmount({ flushState: false, sendUnmounted: false });
        }
    };

    const sendRpcRequest = (method, params) => {
        const activePort = runtime.activePort;
        if (runtime.disposed || activePort === null) {
            return Promise.reject(makeBridgeError("Plugin sandbox is disposed.", "plugin_unloaded"));
        }
        if (pendingRequests.size >= MAX_PENDING_RPC_REQUESTS) {
            return Promise.reject(
                makeBridgeError("Plugin exceeded maximum pending RPC requests.", "too_many_requests")
            );
        }
        const requestId = runtime.nextRequestId;
        runtime.nextRequestId += 1;
        return new Promise((resolve, reject) => {
            /** @type {ReturnType<typeof setTimeout> | null} */
            let timerId = null;
            if (!INTERACTIVE_MODAL_RPC_METHODS.has(method)) {
                timerId = setTimeout(() => {
                    pendingRequests.delete(requestId);
                    reject(makeBridgeError(`RPC request ${method} timed out.`, "rpc_timeout"));
                }, RPC_CLIENT_TIMEOUT_MS);
                /** @type {any} */ (timerId)?.unref?.();
            }
            pendingRequests.set(requestId, { reject, resolve, timerId });
            try {
                activePort.postMessage({
                    id: requestId,
                    method,
                    params: params ?? {},
                    protocol: PROTOCOL,
                    type: "rpc:request",
                });
            } catch (error) {
                if (timerId !== null) {
                    clearTimeout(timerId);
                }
                pendingRequests.delete(requestId);
                const isDataCloneError =
                    error !== null &&
                    typeof error === "object" &&
                    /** @type {{ name?: unknown }} */ (error).name === "DataCloneError";
                reject(
                    isDataCloneError
                        ? makeBridgeError(
                              "RPC parameters could not be structured-cloned.",
                              "invalid_params"
                          )
                        : makeBridgeError("Plugin bridge channel is closed.", "plugin_unloaded")
                );
            }
        });
    };

    const flushDirtyStateProviders = () => {
        clearStateSaveTimer();
        runtime.stateDirty = false;
        if (
            runtime.disposed ||
            !runtime.activeRestoreWorkspaceState ||
            runtime.activePort === null ||
            stateProviders.length === 0
        ) {
            return;
        }
        const epochAtCapture = runtime.activeVaultEpoch;
        for (const provider of [...stateProviders]) {
            runIsolated(() => {
                const data = provider.capture();
                if (data !== undefined) {
                    const version =
                        Number.isSafeInteger(provider.version) && provider.version >= 1
                            ? provider.version
                            : 1;
                    void sendRpcRequest("state.save", {
                        data,
                        expectedVaultEpoch: epochAtCapture,
                        version,
                    }).catch(() => {});
                }
            });
        }
    };

    const buildWindowController = (rootElement, initialDrawerState) =>
        resolvedModules.createSandboxWindowController({
            documentObject,
            getDimensions: () => ({ height: runtime.activeHeightPx, width: runtime.activeWidthPx }),
            initialDrawerState,
            lifecycleSignal: lifecycleController.signal,
            mountedCleanups,
            reportPluginError,
            rootElement,
            sendRpcRequest,
            windowObject,
        });

    const onWindowError = (errorEvent) =>
        reportPluginError(errorEvent?.error ?? errorEvent?.message, false);
    const onUnhandledRejection = (rejectionEvent) =>
        reportPluginError(rejectionEvent?.reason, false);
    const onInteractionFocus = (event) => {
        if (event?.isTrusted !== true) {
            return;
        }
        const nowMs = Date.now();
        if (
            event.type === "focusin" &&
            runtime.lastFocusNotifyType === "pointerdown" &&
            nowMs - runtime.lastFocusNotifyMs < FOCUS_DEDUP_WINDOW_MS
        ) {
            return;
        }
        runtime.lastFocusNotifyMs = nowMs;
        runtime.lastFocusNotifyType = String(event.type ?? "");
        postBridgeMessage({ type: "sandbox:focus", windowId: runtime.activeWindowId });
    };
    const postShortcut = (key, code, altKey, shiftKey) =>
        postBridgeMessage({
            altKey,
            code,
            ctrlKey: false,
            key,
            metaKey: false,
            shiftKey,
            type: "sandbox:shortcut",
        });

    const onSandboxKeyDown = (event) => {
        if (
            runtime.disposed ||
            runtime.activePort === null ||
            !event ||
            event.defaultPrevented ||
            event.isComposing ||
            event.key === "Process" ||
            event.ctrlKey ||
            event.metaKey
        ) {
            return;
        }
        if (event.key === "Escape") {
            for (const service of activeLocalOverlayServices) {
                if (service.isModalOpen() || service.isPopoverOpen()) {
                    return;
                }
            }
            postShortcut("Escape", "Escape", false, false);
            return;
        }
        if (!event.altKey) {
            return;
        }
        const key = String(event.key ?? "");
        const code = String(event.code ?? "");
        if (
            /^[1-9]$/.test(key) ||
            /^Digit[1-9]$/.test(code) ||
            code === "Backslash" ||
            FORWARDABLE_ALT_KEYS.has(key.toLowerCase())
        ) {
            event.preventDefault?.();
            postShortcut(key, code, true, Boolean(event.shiftKey));
        }
    };

    const performUnmount = (unmountOptions = {}) => {
        if (runtime.disposed) {
            return;
        }
        const shouldSendUnmounted = unmountOptions?.sendUnmounted !== false;
        if (
            unmountOptions?.flushState !== false &&
            (runtime.stateDirty || runtime.stateSaveTimerId !== null)
        ) {
            flushDirtyStateProviders();
        }
        runtime.disposed = true;
        clearStateSaveTimer();
        for (const [eventType, listener] of [
            ["message", handleInitMessage],
            ["error", onWindowError],
            ["unhandledrejection", onUnhandledRejection],
        ]) {
            windowObject.removeEventListener?.(eventType, listener);
        }
        documentObject?.removeEventListener?.("pointerdown", onInteractionFocus, true);
        documentObject?.removeEventListener?.("focusin", onInteractionFocus);
        documentObject?.removeEventListener?.("keydown", onSandboxKeyDown);
        runIsolated(() => lifecycleController.abort());
        for (const pending of [...pendingRequests.values()]) {
            if (pending.timerId !== null) {
                clearTimeout(pending.timerId);
            }
            pending.reject(makeBridgeError("Plugin sandbox unmounted.", "plugin_unloaded"));
        }
        pendingRequests.clear();
        for (const cleanup of [...mountedCleanups].reverse()) {
            runIsolated(cleanup);
        }
        for (const bucket of [
            mountedCleanups,
            slotActionHandlers,
            slotActivateHandlers,
            windowOpenEntityHandlers,
            windowOpenVaultFileHandlers,
            stateProviders,
        ]) {
            bucket.length = 0;
        }
        for (const service of [...activeLocalOverlayServices]) {
            runIsolated(() => service.dispose?.());
        }
        activeLocalOverlayServices.clear();
        commandHandlers.clear();
        runtime.activeWindowController = null;
        const elementToDisconnect = runtime.mountedElement;
        const mountedTagName = runtime.mountedTagName;
        runtime.mountedElement = null;
        runtime.mountedTagName = "";
        runtime.activeNomBaseContext = null;
        runtime.activeNomContextBuilder = null;
        const wasConnected = Boolean(elementToDisconnect?.isConnected);
        const resolvedTagName =
            mountedTagName ||
            (typeof elementToDisconnect?.tagName === "string"
                ? elementToDisconnect.tagName.toLowerCase()
                : "");
        const isNativeConnectedCustomElement =
            elementToDisconnect !== null &&
            wasConnected &&
            typeof windowObject?.HTMLElement === "function" &&
            elementToDisconnect instanceof windowObject.HTMLElement &&
            resolvedTagName.length > 0 &&
            Boolean(windowObject?.customElements?.get?.(resolvedTagName));
        documentObject?.getElementById?.("plugin-root")?.replaceChildren?.();
        if (
            !isNativeConnectedCustomElement &&
            typeof elementToDisconnect?.disconnectedCallback === "function"
        ) {
            const disconnect = elementToDisconnect.disconnectedCallback;
            runIsolated(() => disconnect.call(elementToDisconnect));
        }
        eventListeners.clear();
        if (runtime.activePort !== null) {
            const port = runtime.activePort;
            runtime.activePort = null;
            if (shouldSendUnmounted) {
                runIsolated(() => port.postMessage({ protocol: PROTOCOL, type: "sandbox:unmounted" }));
            }
            runIsolated(() => {
                port.onmessage = null;
                port.close();
            });
        }
    };

    const hostEventHandlers = {
        "core:event": (payload) => {
            syncVaultEpoch(payload);
            emitLocalEvent("core:event", payload);
            if (typeof payload?.topic === "string") {
                emitLocalEvent(payload.topic, payload.envelope ?? payload);
            }
        },
        "core:resync": (payload) => {
            syncVaultEpoch(payload);
            emitLocalEvent("core:resync", payload?.envelope ?? payload);
        },
        "nom:update": (payload) => {
            const element = runtime.mountedElement;
            const baseContext = runtime.activeNomBaseContext;
            const contextBuilder = runtime.activeNomContextBuilder;
            if (element === null || baseContext === null || contextBuilder === null) {
                return;
            }
            const nextNom = contextBuilder(payload);
            if (typeof element.updateNomContext === "function") {
                element.updateNomContext(nextNom);
            } else if (typeof element.setPluginContext === "function") {
                element.setPluginContext(Object.freeze({ ...baseContext, nom: nextNom }));
            } else {
                element.pluginContext = Object.freeze({ ...baseContext, nom: nextNom });
            }
        },
        "plugin:custom-event": (payload) => {
            if (payload?.eventName === "shell:command-run") {
                invokeCommandHandler(payload?.payload?.commandId);
                return;
            }
            if (typeof payload?.eventName === "string") {
                emitLocalEvent(payload.eventName, payload.payload);
            }
        },
        resize: (payload) => {
            const validWidth = Number.isFinite(payload?.width) && payload.width > 0;
            const validHeight = Number.isFinite(payload?.height) && payload.height > 0;
            if (!validWidth && !validHeight) {
                return;
            }
            const changed =
                (validWidth && runtime.activeWidthPx !== payload.width) ||
                (validHeight && runtime.activeHeightPx !== payload.height);
            if (validWidth) {
                runtime.activeWidthPx = payload.width;
            }
            if (validHeight) {
                runtime.activeHeightPx = payload.height;
            }
            if (changed) {
                runtime.activeWindowController?.onResize();
            }
            emitLocalEvent("resize", payload);
        },
        "session-state:changed": (payload) => {
            runtime.activeRestoreWorkspaceState = Boolean(payload?.enabled);
            if (!runtime.activeRestoreWorkspaceState) {
                clearStateSaveTimer();
                runtime.stateDirty = false;
            }
            emitLocalEvent("session-state:changed", { enabled: runtime.activeRestoreWorkspaceState });
        },
        "session-state:flush": (payload) => {
            if (
                runtime.activeRestoreWorkspaceState &&
                (payload?.captureAll === true || runtime.stateDirty || runtime.stateSaveTimerId !== null)
            ) {
                flushDirtyStateProviders();
            }
        },
        "session-state:reset": () => {
            clearStateSaveTimer();
            runtime.stateDirty = false;
            for (const provider of [...stateProviders]) {
                if (typeof provider.resetToDefault === "function") {
                    runIsolated(() => provider.resetToDefault());
                }
            }
        },
        "shell:command-run": (payload) => {
            invokeCommandHandler(payload?.commandId);
        },
        "shell:open-entity": (payload) => {
            invokeHandlerList(windowOpenEntityHandlers, payload);
            emitLocalEvent("shell:open-entity", payload);
        },
        "shell:open-vault-file": (payload) => {
            invokeHandlerList(windowOpenVaultFileHandlers, payload);
            emitLocalEvent("shell:open-vault-file", payload);
        },
        "slot:action": (payload) => {
            for (const entry of [...slotActionHandlers]) {
                if (!payload?.slotId || entry.id === payload.slotId) {
                    try {
                        entry.onClick(payload);
                    } catch (error) {
                        reportPluginError(error, false);
                    }
                }
            }
            emitLocalEvent("slot:action", payload);
        },
        "slot:activate": (payload) => {
            invokeHandlerList(slotActivateHandlers, undefined);
            emitLocalEvent("slot:activate", payload);
        },
        "theme:changed": (payload) => {
            applyThemeSnapshot(payload);
            emitLocalEvent("theme:changed", {
                density: runtime.activeDensity,
                motion: runtime.activeMotion,
                theme: runtime.activeTheme,
                tokens: runtime.activeTokens,
            });
        },
        unmount: () => performUnmount(),
        "vault:epoch": (payload) => syncVaultEpoch(payload),
        "window:captureCloseState": () => runtime.activeWindowController?.captureCloseState(),
        "window:drawer-command": (payload) => runtime.activeWindowController?.handleDrawerCommand(payload),
        "window:external-file-drop": (payload) => {
            runtime.activeWindowController?.deliverExternalFileDrop(payload);
            emitLocalEvent("window:external-file-drop", payload);
        },
        "window:header-action": (payload) => {
            if (typeof payload?.id === "string") {
                runtime.activeWindowController?.triggerHeaderAction(payload.id);
            }
        },
    };

    const handlePortMessage = (message) => {
        if (runtime.disposed || !message || typeof message !== "object" || message.protocol !== PROTOCOL) {
            return;
        }
        if (message.type === "rpc:response") {
            const pending = pendingRequests.get(message.id);
            if (!pending) {
                return;
            }
            pendingRequests.delete(message.id);
            if (pending.timerId !== null) {
                clearTimeout(pending.timerId);
            }
            if (message.ok) {
                pending.resolve(message.result);
                return;
            }
            const errInfo = message.error && typeof message.error === "object" ? message.error : {};
            pending.reject(
                makeBridgeError(
                    typeof errInfo.message === "string" ? errInfo.message : "Plugin RPC failed.",
                    typeof errInfo.code === "string" ? errInfo.code : "rpc_error",
                    { currentRevision: errInfo.currentRevision, expectedRevision: errInfo.expectedRevision ?? null }
                )
            );
            return;
        }
        if (message.type === "host:before-close-check") {
            const reply = (allowed) =>
                postBridgeMessage({ allowed, requestId: message.requestId, type: "sandbox:before-close-result" });
            Promise.resolve()
                .then(() => runtime.activeWindowController?.checkBeforeClose() ?? true)
                .then((allowed) => reply(allowed !== false), () => reply(false));
            return;
        }
        if (
            message.type === "host:event" &&
            typeof message.event === "string" &&
            Object.hasOwn(hostEventHandlers, message.event)
        ) {
            hostEventHandlers[message.event](message.payload);
        }
    };

    const registerLifecycleCleanup = (handle) => {
        const cleanupFn =
            typeof handle === "function"
                ? handle
                : handle && typeof handle.dispose === "function"
                  ? () => handle.dispose()
                  : null;
        if (cleanupFn !== null) {
            if (runtime.disposed) {
                runIsolated(cleanupFn);
            } else {
                mountedCleanups.push(cleanupFn);
            }
        }
    };

    const loadAndMountPlugin = async (initPayload) => {
        runtime.activeSurface = typeof initPayload.surface === "string" ? initPayload.surface : "background";
        runtime.activeSlotId = typeof initPayload.slotId === "string" ? initPayload.slotId : null;
        runtime.activeWindowId = typeof initPayload.windowId === "string" ? initPayload.windowId : null;
        runtime.activeWorkspaceId = Number.isSafeInteger(initPayload.workspaceId) ? initPayload.workspaceId : 1;
        if (Number.isFinite(initPayload.size?.width) && initPayload.size.width > 0) {
            runtime.activeWidthPx = initPayload.size.width;
        }
        if (Number.isFinite(initPayload.size?.height) && initPayload.size.height > 0) {
            runtime.activeHeightPx = initPayload.size.height;
        }
        runtime.activeVaultEpoch = Number.isFinite(initPayload.vaultEpoch) ? initPayload.vaultEpoch : 0;
        runtime.activeRestoreWorkspaceState = initPayload.restoreWorkspaceState !== false;
        applyThemeSnapshot(initPayload.themeSnapshot);
        domAndTheme.appendInlineStyle("data-stratomicon-ui-kit", "true", initPayload.uiKitStylesSource);
        domAndTheme.appendInlineStyle(
            "data-plugin-sandbox-style",
            String(initPayload.plugin?.id ?? ""),
            initPayload.stylesSource
        );

        const entrySource = typeof initPayload.entrySource === "string" ? initPayload.entrySource : "";
        let loadedModule;
        if (typeof testOptions?.loadModule === "function") {
            loadedModule = await testOptions.loadModule(entrySource, initPayload);
        } else {
            const moduleBlobUrl = URL.createObjectURL(new Blob([entrySource], { type: "text/javascript" }));
            try {
                loadedModule = await import(moduleBlobUrl);
            } finally {
                URL.revokeObjectURL(moduleBlobUrl);
            }
        }
        if (runtime.disposed) {
            return;
        }

        const contextBundle = resolvedModules.createSandboxPluginContext({
            activeLocalOverlayServices,
            commandHandlers,
            createWindowController: buildWindowController,
            documentObject,
            domAndTheme,
            eventListeners,
            flushDirtyStateProviders,
            initPayload,
            lifecycleSignal: lifecycleController.signal,
            mountedCleanups,
            protocol: PROTOCOL,
            runtime,
            runtimeModules: resolvedModules,
            sendRpcRequest,
            slotActionHandlers,
            slotActivateHandlers,
            stateProviders,
            stateSaveDebounceMs: STATE_SAVE_DEBOUNCE_MS,
            windowObject,
            windowOpenEntityHandlers,
            windowOpenVaultFileHandlers,
        });
        const rootElement = documentObject?.getElementById?.("plugin-root") ?? documentObject?.body;
        const tagName = String(initPayload.tagName ?? "");

        if (runtime.activeSurface === "nom_entity" || runtime.activeSurface === "nom_block") {
            loadedModule?.registerNomComponents?.(windowObject);
            if (tagName.length > 0 && rootElement) {
                const baseContext = contextBundle.buildNomBaseContext();
                const contextBuilder = contextBundle.buildNomContextProxy;
                runtime.activeNomBaseContext = baseContext;
                runtime.activeNomContextBuilder = contextBuilder;
                runtime.mountedTagName = tagName;
                runtime.mountedElement = domAndTheme.mountCustomElement(
                    rootElement,
                    tagName,
                    "nom-plugin-mounted-element",
                    Object.freeze({
                        ...baseContext,
                        nom: contextBuilder(initPayload.nomContext),
                    })
                );
            }
        } else if (runtime.activeSurface === "file_handler") {
            runtime.mountedTagName = tagName;
            runtime.mountedElement = domAndTheme.mountCustomElement(
                rootElement,
                tagName,
                "plugin-mounted-element",
                contextBundle.buildFileHandlerContext()
            );
        } else {
            const entryResult =
                typeof loadedModule?.activate === "function"
                    ? await loadedModule.activate(contextBundle.sandboxContext)
                    : typeof loadedModule?.mount === "function"
                      ? await loadedModule.mount(rootElement, contextBundle.sandboxContext)
                      : null;
            registerLifecycleCleanup(entryResult);
            if (runtime.disposed) {
                return;
            }
        }

        postBridgeMessage({ type: "sandbox:mounted" });
    };

    const handleInitMessage = (event) => {
        if (
            runtime.disposed ||
            runtime.activePort !== null ||
            event?.source !== windowObject.parent ||
            event?.data?.protocol !== PROTOCOL ||
            event?.data?.type !== "host:init" ||
            event?.data?.nonce !== expectedNonce
        ) {
            return;
        }
        const transferredPort = Array.isArray(event.ports) ? (event.ports[0] ?? null) : null;
        if (transferredPort === null) {
            return;
        }
        windowObject.removeEventListener?.("message", handleInitMessage);
        runtime.activePort = transferredPort;
        transferredPort.onmessage = (portEvent) => handlePortMessage(portEvent?.data);
        transferredPort.start?.();
        windowObject.addEventListener?.("error", onWindowError);
        windowObject.addEventListener?.("unhandledrejection", onUnhandledRejection);
        documentObject?.addEventListener?.("pointerdown", onInteractionFocus, true);
        documentObject?.addEventListener?.("focusin", onInteractionFocus);
        documentObject?.addEventListener?.("keydown", onSandboxKeyDown);
        void loadAndMountPlugin(event.data).catch((error) => reportPluginError(error, true));
    };

    windowObject.addEventListener?.("message", handleInitMessage);
    windowObject.parent.postMessage(
        { nonce: expectedNonce, protocol: PROTOCOL, type: "sandbox:ready" },
        "*"
    );
}
