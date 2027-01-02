// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Self-contained bootstrap runtime and strict-CSP HTML document generator for isolated external
 * JavaScript UI plugin `<iframe>` instances (`sandbox="allow-scripts"`, opaque origin `"null"`,
 * communicating exclusively over `MessageChannel` using `plugin-bridge/1`).
 */

import { ICON_DEFINITIONS } from "../shared/icons.js";
import { createSandboxPluginContext } from "./sandbox_context.js";
import {
    PLUGIN_BRIDGE_PROTOCOL,
    SANDBOX_BASE_STYLES,
    buildSandboxFrameCsp,
    computeSha256Base64,
} from "./sandbox_crypto.js";
import { SANDBOX_KIT } from "./sandbox_kit_entry.js";
import { createSandboxWindowTransferController } from "./sandbox_transfer.js";
import { createSandboxDomBootstrap, createSandboxUiAdapter } from "./sandbox_ui_adapter.js";
import { createSandboxWindowController } from "./sandbox_window_shell.js";

/** @type {Readonly<{ csp: string, html: string, scriptSha256Base64: string, scriptSource: string }> | null} */
let cachedSlimSandboxFrameDocument = null;
/** @type {Readonly<{ csp: string, html: string, scriptSha256Base64: string, scriptSource: string }> | null} */
let cachedWindowSandboxFrameDocument = null;

export { PLUGIN_BRIDGE_PROTOCOL, computeSha256Base64 };

/**
 * Returns the static, host-owned inline bootstrap script executed inside an external plugin
 * sandbox `<iframe>`. Omits Tile Window drawer and transfer controllers for non-`"window"`
 * surfaces (`top_bar`, `settings`, `nom_block`, `nom_entity`, `file_handler`, `background`)
 * to minimize per-iframe parse time and JS heap usage.
 * @param {string | { includeWindowShell?: boolean, surface?: string | null } | null} [options] Optional surface or explicit window-shell inclusion toggle (defaults to `"window"`).
 * @returns {string}
 */
export function buildSandboxBootstrapScriptSource(options = {}) {
    const includeWindowShell = resolveIncludeWindowShell(options);
    const serializedShellIcons = JSON.stringify(Object.fromEntries(ICON_DEFINITIONS));
    const lines = [
        "(() => {",
        '"use strict";',
        createSandboxDomBootstrap.toString(),
        createSandboxUiAdapter.toString(),
    ];
    if (includeWindowShell) {
        lines.push(
            createSandboxWindowTransferController.toString(),
            createSandboxWindowController.toString()
        );
    }
    lines.push(
        createSandboxPluginContext.toString(),
        `(${runSandboxBootstrap.toString()})(window, document, undefined, {`,
        "    createSandboxDomBootstrap,",
        "    createSandboxPluginContext,",
        "    createSandboxUiAdapter,"
    );
    if (includeWindowShell) {
        lines.push(
            "    createSandboxWindowController,",
            "    createSandboxWindowTransferController,"
        );
    }
    lines.push(`    shellIcons: ${serializedShellIcons},`, "});", "})();");
    return lines.join("\n");
}

/**
 * Returns the cached immutable sandbox `<iframe>` HTML document paired with its exact CSP and
 * bootstrap script SHA-256 digest (`window` full variant vs slim non-`window` variant).
 * @param {string | { includeWindowShell?: boolean, surface?: string | null } | null} [options] Optional surface or explicit window-shell inclusion toggle (defaults to `"window"`).
 * @returns {Readonly<{ csp: string, html: string, scriptSha256Base64: string, scriptSource: string }>}
 */
export function buildSandboxFrameDocument(options = {}) {
    const includeWindowShell = resolveIncludeWindowShell(options);
    const existing = includeWindowShell
        ? cachedWindowSandboxFrameDocument
        : cachedSlimSandboxFrameDocument;
    if (existing !== null) {
        return existing;
    }
    const scriptSource = buildSandboxBootstrapScriptSource({ includeWindowShell });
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
    const frozenDocument = Object.freeze({ csp, html, scriptSha256Base64, scriptSource });
    if (includeWindowShell) {
        cachedWindowSandboxFrameDocument = frozenDocument;
    } else {
        cachedSlimSandboxFrameDocument = frozenDocument;
    }
    return frozenDocument;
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
        createSandboxDomBootstrap,
        createSandboxPluginContext,
        createSandboxUiAdapter,
        createSandboxWindowController,
        createSandboxWindowTransferController,
        sandboxKit: SANDBOX_KIT,
        shellIcons: Object.fromEntries(ICON_DEFINITIONS),
    };

    const PROTOCOL = "plugin-bridge/1";
    const NONCE_PREFIX = "#nonce=";
    const NONCE_REGEX = /^[0-9a-f]{32,64}$/;
    const RPC_CLIENT_TIMEOUT_MS = 16_000;
    const STATE_SAVE_DEBOUNCE_MS = 150;
    const FOCUS_DEDUP_WINDOW_MS = 150;
    const HOVER_MOTION_CONFIRM_PX = 4;
    const HOVER_MOTION_CONFIRM_SQ = HOVER_MOTION_CONFIRM_PX * HOVER_MOTION_CONFIRM_PX;
    const HOVER_NOTIFY_THROTTLE_MS = 40;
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
        activeClipboardCutState: /** @type {Readonly<ClipboardCutState>} */ (
            Object.freeze({
                active: false,
                itemId: null,
                keys: Object.freeze([]),
                revision: 0,
                sourceWindowId: null,
            })
        ),
        activeClipboardInfo: Object.freeze({
            createdAtMs: 0,
            effect: "copy",
            hasContent: false,
            hints: Object.freeze({}),
            id: null,
            itemCount: 0,
            preview: Object.freeze({ count: 0, icon: null, label: "" }),
            revision: 0,
            sourceOrigin: "internal",
            sourcePluginId: null,
            sourceWindowId: null,
            types: Object.freeze([]),
        }),
        activeCssVars: Object.freeze({}),
        activeHeightPx: 480,
        activeHostContextMenuOpen: false,
        activeHostModalOpen: false,
        activeHoverFocusEnabled: false,
        /** @type {"no-preference" | "reduce" | "system"} */
        activeMotion: "system",
        /** @type {Record<string, any> | null} */
        activeNomBaseContext: null,
        /** @type {((snapshot: unknown) => Record<string, any>) | null} */
        activeNomContextBuilder: null,
        activePluginId: "plugin",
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
        /** @type {{ captureCloseState: () => unknown, checkBeforeClose: () => Promise<boolean>, clearStateSaveTimer?: () => void, deliverExternalFileDrop: (payload: unknown) => void, flushStateProviders?: (options?: { captureAll?: boolean }) => void, handleClipboardTargetInvoke?: (message: unknown) => void, handleDrawerCommand: (command: unknown) => void, handlePresentationModeChange?: (payload: unknown) => void, handleTransferComplete?: (payload: unknown) => void, handleTransferDrop?: (message: unknown) => void, handleTransferLeave?: () => void, handleTransferOver?: (message: unknown) => void, hasDirtyState?: () => boolean, markStateDirty?: () => void, onResize: () => void, resetStateProviders?: () => void, surface: any, triggerHeaderAction: (actionId: string) => void, windowShellApi: any } | null} */
        activeWindowController: null,
        /** @type {string | null} */
        activeWindowId: null,
        activeWindowFocused: false,
        activeWorkspaceId: 1,
        disposed: false,
        /** @type {(() => { mediaBlobUrls: number, mediaPoolCount: number }) | null} */
        getMediaPoolDiagnostics: null,
        /** @type {(() => { thumbnailBlobUrls: number, thumbnailPoolEntries: number }) | null} */
        getThumbnailDiagnostics: null,
        /** @type {ReturnType<typeof setTimeout> | null} */
        hoverNotifyTimerId: null,
        hoverOriginX: Number.NaN,
        hoverOriginY: Number.NaN,
        hoverSentConfirmed: false,
        iframeReportsPointerMovement: false,
        lastFocusNotifyMs: -Infinity,
        lastFocusNotifyType: "",
        lastHoverNotifyMs: -Infinity,
        lastHoverPointerX: Number.NaN,
        lastHoverPointerY: Number.NaN,
        /** @type {{ disconnectedCallback?: () => void, isConnected?: boolean, pluginContext?: unknown, setPluginContext?: (context: unknown) => void, tagName?: string, trimMemory?: () => void, updateNomContext?: (nom: unknown) => void } | null} */
        mountedElement: null,
        mountedTagName: "",
        nextRequestId: 1,
        /** @type {Record<string, unknown> | null} */
        pendingHoverPayload: null,
        /** @type {(() => void) | null} */
        remeasureAutoHeight: null,
        stateDirty: false,
        stateSaveDebounceMs: STATE_SAVE_DEBOUNCE_MS,
        /** @type {ReturnType<typeof setTimeout> | null} */
        stateSaveTimerId: null,
        /** @type {(() => void) | null} */
        trimMediaPoolsMemory: null,
        /** @type {(() => void) | null} */
        trimThumbnailsMemory: null,
    };
    const lifecycleController = new AbortController();
    const pendingRequests = new Map();
    const clipboardActionHandlers = new Map();
    const commandHandlers = new Map();
    const contextMenuHandlers = new Map();
    const mediaSessionHandlers = new Map();
    const eventListeners = new Map();
    const slotActivateHandlers = [];
    const slotActionHandlers = [];
    const windowOpenEntityHandlers = [];
    const windowOpenLinkHandlers = [];
    const windowOpenSystemFileHandlers = [];
    const windowOpenVaultFileHandlers = [];
    const mountedCleanups = [];
    const stateProviders = [];
    const activeLocalOverlayServices = new Set();
    const moduleBlobUrls = new Map();
    const activeModuleBlobUrls = new Set();
    const inflightDynamicImports = new Map();
    const resolvedDynamicSpecifiers = new Map();

    const domBootstrap = resolvedModules.createSandboxDomBootstrap({
        documentObject,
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
        const applied = domBootstrap.applyThemeSnapshot(snapshot);
        if (applied !== null) {
            runtime.activeTheme = applied.theme;
            runtime.activeCssVars = applied.cssVars;
            runtime.activeTokens = applied.tokens;
        }
        const rootElement = documentObject?.documentElement;
        if (!snapshot || typeof snapshot !== "object" || !rootElement) {
            return;
        }
        if (typeof snapshot.motion === "string" && snapshot.motion.length > 0) {
            runtime.activeMotion =
                snapshot.motion === "reduce" || snapshot.motion === "no-preference"
                    ? snapshot.motion
                    : "system";
            applyRootDataset(rootElement, "motion", "data-motion", runtime.activeMotion);
        }
    };
    const invokeCommandHandler = (commandId, actionContext = null) => {
        /** @type {((actionContext?: unknown) => any) | null} */
        let handler = null;
        if (typeof commandId === "string") {
            handler = commandHandlers.get(commandId) ?? null;
            if (handler === null && runtime.activePluginId.length > 0) {
                const prefix = `${runtime.activePluginId}:`;
                handler = commandId.startsWith(prefix)
                    ? (commandHandlers.get(commandId.slice(prefix.length)) ?? null)
                    : (commandHandlers.get(`${prefix}${commandId}`) ?? null);
            }
        }
        if (typeof handler !== "function") {
            return;
        }
        try {
            const result = actionContext !== null ? handler(actionContext) : handler();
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

    const flushDirtyStateProviders = (captureAll = false) => {
        clearStateSaveTimer();
        runtime.stateDirty = false;
        if (runtime.disposed || !runtime.activeRestoreWorkspaceState || runtime.activePort === null) {
            return Promise.resolve();
        }
        /** @type {Array<Promise<unknown>>} */
        const pendingFlushes = [];
        /** @type {unknown} */
        const windowFlush = runtime.activeWindowController?.flushStateProviders?.({ captureAll });
        if (
            windowFlush !== null &&
            windowFlush !== undefined &&
            typeof (/** @type {{ then?: unknown }} */ (windowFlush).then) === "function"
        ) {
            pendingFlushes.push(Promise.resolve(windowFlush).catch(() => {}));
        }
        if (stateProviders.length > 0) {
            const epochAtCapture = runtime.activeVaultEpoch;
            for (const provider of [...stateProviders]) {
                runIsolated(() => {
                    const data = provider.capture();
                    if (data !== undefined) {
                        const version =
                            Number.isSafeInteger(provider.version) && provider.version >= 1
                                ? provider.version
                                : 1;
                        pendingFlushes.push(
                            sendRpcRequest("state.save", {
                                data,
                                expectedVaultEpoch: epochAtCapture,
                                version,
                            }).catch(() => {})
                        );
                    }
                });
            }
        }
        return pendingFlushes.length > 0
            ? Promise.allSettled(pendingFlushes).then(() => undefined)
            : Promise.resolve();
    };

    const buildWindowController = (rootElement, initialDrawerState) => {
        if (typeof resolvedModules.createSandboxWindowController !== "function") {
            return null;
        }
        return resolvedModules.createSandboxWindowController({
            createWindowTransferController: resolvedModules.createSandboxWindowTransferController,
            documentObject,
            getDimensions: () => ({ height: runtime.activeHeightPx, width: runtime.activeWidthPx }),
            getRestoreWorkspaceState: () => runtime.activeRestoreWorkspaceState,
            getVaultEpoch: () => runtime.activeVaultEpoch,
            initialDrawerState,
            lifecycleSignal: lifecycleController.signal,
            mountedCleanups,
            postBridgeMessage,
            reportPluginError,
            rootElement,
            sendRpcRequest,
            stateSaveDebounceMs: runtime.stateSaveDebounceMs,
            windowObject,
        });
    };

    const onWindowError = (errorEvent) =>
        reportPluginError(errorEvent?.error ?? errorEvent?.message, false);
    const onUnhandledRejection = (rejectionEvent) =>
        reportPluginError(rejectionEvent?.reason, false);
    const onInteractionFocus = (event) => {
        if (event?.isTrusted !== true) {
            return;
        }
        const nowMs = Date.now();
        const eventType = String(event.type ?? "");
        const withinDedupWindow = nowMs - runtime.lastFocusNotifyMs < FOCUS_DEDUP_WINDOW_MS;
        if (withinDedupWindow) {
            if (
                eventType === "focusin" &&
                (runtime.lastFocusNotifyType === "pointerdown" ||
                    runtime.lastFocusNotifyType === "focusin")
            ) {
                return;
            }
            if (eventType === "pointerdown" && runtime.lastFocusNotifyType === "focusin") {
                runtime.lastFocusNotifyMs = nowMs;
                runtime.lastFocusNotifyType = "pointerdown";
                return;
            }
        }
        resetHoverOrigin();
        runtime.activeWindowFocused = true;
        runtime.lastFocusNotifyMs = nowMs;
        runtime.lastFocusNotifyType = eventType;
        postBridgeMessage({ type: "sandbox:focus", windowId: runtime.activeWindowId });
    };
    const clearPendingHoverNotify = () => {
        runtime.pendingHoverPayload = null;
        if (runtime.hoverNotifyTimerId !== null) {
            clearTimeout(runtime.hoverNotifyTimerId);
            runtime.hoverNotifyTimerId = null;
        }
    };
    const resetHoverOrigin = () => {
        clearPendingHoverNotify();
        runtime.hoverOriginX = Number.NaN;
        runtime.hoverOriginY = Number.NaN;
        runtime.hoverSentConfirmed = false;
    };
    const scheduleOrSendHoverPayload = (hoverPayload, immediate = false) => {
        const nowMs = Date.now();
        const elapsedMs = nowMs - runtime.lastHoverNotifyMs;
        if (immediate || elapsedMs >= HOVER_NOTIFY_THROTTLE_MS) {
            clearPendingHoverNotify();
            runtime.lastHoverNotifyMs = nowMs;
            postBridgeMessage(hoverPayload);
            return;
        }
        runtime.pendingHoverPayload = hoverPayload;
        if (runtime.hoverNotifyTimerId === null) {
            const remainingMs = Math.max(1, HOVER_NOTIFY_THROTTLE_MS - elapsedMs);
            runtime.hoverNotifyTimerId = setTimeout(() => {
                runtime.hoverNotifyTimerId = null;
                const trailingPayload = runtime.pendingHoverPayload;
                runtime.pendingHoverPayload = null;
                if (
                    runtime.disposed ||
                    runtime.activePort === null ||
                    runtime.activeSurface !== "window" ||
                    !runtime.activeHoverFocusEnabled ||
                    runtime.activeWindowFocused ||
                    runtime.activeHostModalOpen ||
                    runtime.activeHostContextMenuOpen ||
                    trailingPayload === null
                ) {
                    return;
                }
                runtime.lastHoverNotifyMs = Date.now();
                postBridgeMessage(trailingPayload);
            }, remainingMs);
            /** @type {any} */ (runtime.hoverNotifyTimerId)?.unref?.();
        }
    };
    const onSandboxHoverPointerMove = (event) => {
        if (
            runtime.disposed ||
            runtime.activePort === null ||
            runtime.activeSurface !== "window" ||
            !runtime.activeHoverFocusEnabled ||
            runtime.activeHostModalOpen ||
            runtime.activeHostContextMenuOpen ||
            event?.isTrusted !== true ||
            event.pointerType !== "mouse" ||
            event.isPrimary === false
        ) {
            return;
        }
        if (typeof event.buttons === "number" && event.buttons !== 0) {
            resetHoverOrigin();
            return;
        }
        if (
            typeof event.clientX !== "number" ||
            !Number.isFinite(event.clientX) ||
            typeof event.clientY !== "number" ||
            !Number.isFinite(event.clientY)
        ) {
            return;
        }
        if (
            typeof event.movementX === "number" &&
            Number.isFinite(event.movementX) &&
            typeof event.movementY === "number" &&
            Number.isFinite(event.movementY)
        ) {
            if (event.movementX !== 0 || event.movementY !== 0) {
                runtime.iframeReportsPointerMovement = true;
            } else if (runtime.iframeReportsPointerMovement) {
                return;
            }
        }
        if (
            event.clientX === runtime.lastHoverPointerX &&
            event.clientY === runtime.lastHoverPointerY
        ) {
            return;
        }
        runtime.lastHoverPointerX = event.clientX;
        runtime.lastHoverPointerY = event.clientY;
        if (runtime.activeWindowFocused) {
            resetHoverOrigin();
            return;
        }
        const hoverPayload = {
            clientX: event.clientX,
            clientY: event.clientY,
            movementX:
                typeof event.movementX === "number" && Number.isFinite(event.movementX)
                    ? event.movementX
                    : null,
            movementY:
                typeof event.movementY === "number" && Number.isFinite(event.movementY)
                    ? event.movementY
                    : null,
            pointerId:
                typeof event.pointerId === "number" && Number.isFinite(event.pointerId)
                    ? event.pointerId
                    : null,
            screenX:
                typeof event.screenX === "number" && Number.isFinite(event.screenX)
                    ? event.screenX
                    : null,
            screenY:
                typeof event.screenY === "number" && Number.isFinite(event.screenY)
                    ? event.screenY
                    : null,
            type: "sandbox:hover",
            windowId: runtime.activeWindowId,
        };
        if (!Number.isFinite(runtime.hoverOriginX) || !Number.isFinite(runtime.hoverOriginY)) {
            runtime.hoverOriginX = event.clientX;
            runtime.hoverOriginY = event.clientY;
            runtime.hoverSentConfirmed = false;
            scheduleOrSendHoverPayload(hoverPayload, false);
            return;
        }
        const originDeltaX = event.clientX - runtime.hoverOriginX;
        const originDeltaY = event.clientY - runtime.hoverOriginY;
        if (originDeltaX * originDeltaX + originDeltaY * originDeltaY < HOVER_MOTION_CONFIRM_SQ) {
            return;
        }
        if (!runtime.hoverSentConfirmed) {
            runtime.hoverSentConfirmed = true;
            scheduleOrSendHoverPayload(hoverPayload, true);
            return;
        }
        scheduleOrSendHoverPayload(hoverPayload, false);
    };
    const onSandboxHoverPointerLeave = () => {
        resetHoverOrigin();
        runtime.lastHoverPointerX = Number.NaN;
        runtime.lastHoverPointerY = Number.NaN;
        if (
            !runtime.disposed &&
            runtime.activePort !== null &&
            runtime.activeSurface === "window" &&
            runtime.activeHoverFocusEnabled
        ) {
            postBridgeMessage({ type: "sandbox:hover-leave", windowId: runtime.activeWindowId });
        }
    };
    const onSandboxScroll = () => {
        resetHoverOrigin();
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

    const onSandboxContextMenu = (event) => {
        if (!event || event.defaultPrevented) {
            return;
        }
        event.preventDefault?.();
    };

    const performUnmount = (unmountOptions = {}) => {
        if (runtime.disposed) {
            return;
        }
        const shouldSendUnmounted = unmountOptions?.sendUnmounted !== false;
        if (
            unmountOptions?.flushState !== false &&
            (runtime.stateDirty ||
                runtime.stateSaveTimerId !== null ||
                runtime.activeWindowController?.hasDirtyState?.())
        ) {
            flushDirtyStateProviders(false);
        }
        runtime.disposed = true;
        clearPendingHoverNotify();
        clearStateSaveTimer();
        for (const [eventType, listener] of [
            ["contextmenu", onSandboxContextMenu],
            ["message", handleInitMessage],
            ["error", onWindowError],
            ["unhandledrejection", onUnhandledRejection],
        ]) {
            windowObject.removeEventListener?.(eventType, listener);
        }
        documentObject?.removeEventListener?.("pointerdown", onInteractionFocus, true);
        documentObject?.removeEventListener?.("pointermove", onSandboxHoverPointerMove, true);
        documentObject?.removeEventListener?.("scroll", onSandboxScroll, true);
        documentObject?.documentElement?.removeEventListener?.(
            "pointerleave",
            onSandboxHoverPointerLeave
        );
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
            windowOpenLinkHandlers,
            windowOpenSystemFileHandlers,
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
        contextMenuHandlers.clear();
        mediaSessionHandlers.clear();
        runtime.activeWindowController = null;
        const elementToDisconnect = runtime.mountedElement;
        const mountedTagName = runtime.mountedTagName;
        runtime.mountedElement = null;
        runtime.mountedTagName = "";
        runtime.activeNomBaseContext = null;
        runtime.activeNomContextBuilder = null;
        runtime.remeasureAutoHeight = null;
        runtime.getMediaPoolDiagnostics = null;
        runtime.getThumbnailDiagnostics = null;
        runtime.trimMediaPoolsMemory = null;
        runtime.trimThumbnailsMemory = null;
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
        for (const blobUrl of [...activeModuleBlobUrls]) {
            runIsolated(() => URL.revokeObjectURL(blobUrl));
        }
        activeModuleBlobUrls.clear();
        moduleBlobUrls.clear();
        inflightDynamicImports.clear();
        resolvedDynamicSpecifiers.clear();
        runIsolated(() => {
            delete windowObject.__stratomiconDynamicImport;
        });
        eventListeners.clear();
        clipboardActionHandlers.clear();
        commandHandlers.clear();
        contextMenuHandlers.clear();
        mediaSessionHandlers.clear();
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
        "clipboard:changed": (payload) => {
            if (payload && typeof payload === "object") {
                runtime.activeClipboardInfo = Object.freeze({ ...payload });
            }
            emitLocalEvent("clipboard:changed", runtime.activeClipboardInfo);
        },
        "clipboard:consumed": (payload) => {
            emitLocalEvent("clipboard:consumed", payload);
        },
        "clipboard:cut-changed": (payload) => {
            runtime.activeClipboardCutState = Object.freeze({
                active: Boolean(payload?.active),
                itemId: typeof payload?.itemId === "string" ? payload.itemId : null,
                keys: Array.isArray(payload?.keys)
                    ? Object.freeze([...payload.keys])
                    : Object.freeze([]),
                revision: Number.isFinite(payload?.revision) ? payload.revision : 0,
                sourceWindowId:
                    typeof payload?.sourceWindowId === "string" ? payload.sourceWindowId : null,
            });
            emitLocalEvent("clipboard:cut-changed", runtime.activeClipboardCutState);
        },
        "shell:overlay-state": (payload) => {
            runtime.activeHostModalOpen = Boolean(payload?.modalOpen);
            runtime.activeHostContextMenuOpen = Boolean(payload?.contextMenuOpen);
            if (runtime.activeHostModalOpen || runtime.activeHostContextMenuOpen) {
                clearPendingHoverNotify();
            }
        },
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
        "memory:trim": () => {
            runIsolated(() => runtime.trimThumbnailsMemory?.());
            runIsolated(() => runtime.trimMediaPoolsMemory?.());
            runIsolated(() => runtime.mountedElement?.trimMemory?.());
            emitLocalEvent("memory:trim", {});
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
                invokeCommandHandler(payload?.payload?.commandId, payload?.payload?.context ?? null);
                return;
            }
            if (payload?.eventName === "shell:context-menu-select") {
                const token =
                    typeof payload?.payload?.itemToken === "string"
                        ? payload.payload.itemToken
                        : "";
                const handler = contextMenuHandlers.get(token);
                contextMenuHandlers.clear();
                if (typeof handler === "function") {
                    runIsolated(handler);
                }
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
                resetHoverOrigin();
                runtime.activeWindowController?.onResize();
            }
            emitLocalEvent("resize", payload);
            if (runtime.activeSurface === "settings") {
                runtime.remeasureAutoHeight?.();
            }
        },
        "session-state:changed": (payload) => {
            runtime.activeRestoreWorkspaceState = Boolean(payload?.enabled);
            if (!runtime.activeRestoreWorkspaceState) {
                clearStateSaveTimer();
                runtime.stateDirty = false;
                runtime.activeWindowController?.clearStateSaveTimer?.();
            }
            emitLocalEvent("session-state:changed", { enabled: runtime.activeRestoreWorkspaceState });
        },
        "session-state:flush": (payload) => {
            const flushRequestId =
                typeof payload?.flushRequestId === "number" &&
                Number.isInteger(payload.flushRequestId)
                    ? payload.flushRequestId
                    : null;
            const notifyFlushDone = () => {
                if (flushRequestId !== null) {
                    postBridgeMessage({
                        requestId: flushRequestId,
                        type: "sandbox:state-flush-done",
                    });
                }
            };
            if (!runtime.activeRestoreWorkspaceState) {
                notifyFlushDone();
                return;
            }
            const captureAll = payload?.captureAll === true;
            if (
                captureAll ||
                runtime.stateDirty ||
                runtime.stateSaveTimerId !== null ||
                runtime.activeWindowController?.hasDirtyState?.()
            ) {
                void Promise.resolve(flushDirtyStateProviders(captureAll)).finally(notifyFlushDone);
                return;
            }
            notifyFlushDone();
        },
        "session-state:reset": () => {
            clearStateSaveTimer();
            runtime.stateDirty = false;
            runtime.activeWindowController?.resetStateProviders?.();
            for (const provider of [...stateProviders]) {
                if (typeof provider.resetToDefault === "function") {
                    runIsolated(() => provider.resetToDefault());
                }
            }
        },
        "system-fs:job-progress": (payload) => {
            if (payload && typeof payload === "object") {
                emitLocalEvent("system-fs:job-progress", Object.freeze({ ...payload }));
            }
        },
        "shell:command-run": (payload) => {
            invokeCommandHandler(payload?.commandId, payload?.context ?? null);
        },
        "shell:context-menu-select": (payload) => {
            const token = typeof payload?.itemToken === "string" ? payload.itemToken : "";
            const handler = contextMenuHandlers.get(token);
            contextMenuHandlers.clear();
            if (typeof handler === "function") {
                runIsolated(handler);
            }
        },
        "shell:media-session-command": (payload) => {
            const sessionId = typeof payload?.sessionId === "string" ? payload.sessionId : "";
            const handlers = mediaSessionHandlers.get(sessionId);
            if (!handlers || typeof payload?.action !== "string") {
                return;
            }
            const action = payload.action;
            if (action === "play" && typeof handlers.onPlay === "function") {
                runIsolated(handlers.onPlay);
            } else if (action === "pause" && typeof handlers.onPause === "function") {
                runIsolated(handlers.onPause);
            } else if (action === "stop") {
                if (typeof handlers.onStop === "function") {
                    runIsolated(handlers.onStop);
                } else if (typeof handlers.onPause === "function") {
                    runIsolated(handlers.onPause);
                }
            } else if (action === "next" && typeof handlers.onNext === "function") {
                runIsolated(handlers.onNext);
            } else if (action === "previous" && typeof handlers.onPrevious === "function") {
                runIsolated(handlers.onPrevious);
            } else if (
                action === "seekTo" &&
                typeof handlers.onSeekTo === "function" &&
                typeof payload.seconds === "number"
            ) {
                runIsolated(() => handlers.onSeekTo(payload.seconds));
            } else if (action === "focusSource" && typeof handlers.onFocusSource === "function") {
                runIsolated(handlers.onFocusSource);
            }
        },
        "shell:open-entity": (payload) => {
            invokeHandlerList(windowOpenEntityHandlers, payload);
            emitLocalEvent("shell:open-entity", payload);
        },
        "shell:open-link": (payload) => {
            invokeHandlerList(windowOpenLinkHandlers, payload);
            emitLocalEvent("shell:open-link", payload);
        },
        "shell:open-system-file": (payload) => {
            invokeHandlerList(windowOpenSystemFileHandlers, payload);
            emitLocalEvent("shell:open-system-file", payload);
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
            runtime.remeasureAutoHeight?.();
        },
        "surface:height-clamped": (payload) => {
            const rootElement = documentObject?.documentElement;
            if (!rootElement) {
                return;
            }
            if (payload?.clamped === true) {
                applyRootDataset(rootElement, "heightClamped", "data-height-clamped", "true");
            } else {
                if (rootElement.dataset) {
                    delete rootElement.dataset.heightClamped;
                }
                rootElement.removeAttribute?.("data-height-clamped");
            }
        },
        "theme:changed": (payload) => {
            applyThemeSnapshot(payload);
            emitLocalEvent("theme:changed", {
                motion: runtime.activeMotion,
                theme: runtime.activeTheme,
                tokens: runtime.activeTokens,
            });
        },
        unmount: () => performUnmount(),
        "vault:epoch": (payload) => syncVaultEpoch(payload),
        "window:captureCloseState": () => {
            const captured = runtime.activeWindowController?.captureCloseState();
            if (captured !== undefined) {
                void sendRpcRequest("windowShell.setCapturedCloseState", {
                    state: captured,
                }).catch(() => {});
            }
        },
        "window:drawer-command": (payload) => runtime.activeWindowController?.handleDrawerCommand(payload),
        "window:external-file-drop": (payload) => {
            runtime.activeWindowController?.deliverExternalFileDrop(payload);
            emitLocalEvent("window:external-file-drop", payload);
        },
        "window:focus-state": (payload) => {
            runtime.activeWindowFocused = Boolean(payload?.focused);
            resetHoverOrigin();
        },
        "window:hover-focus": (payload) => {
            runtime.activeHoverFocusEnabled = Boolean(payload?.enabled);
            if (!runtime.activeHoverFocusEnabled) {
                resetHoverOrigin();
                runtime.lastHoverPointerX = Number.NaN;
                runtime.lastHoverPointerY = Number.NaN;
            }
        },
        "window:header-action": (payload) => {
            if (typeof payload?.id === "string") {
                runtime.activeWindowController?.triggerHeaderAction(payload.id);
            }
        },
        "window:presentation-mode": (payload) => {
            runtime.activeWindowController?.handlePresentationModeChange?.(payload);
            emitLocalEvent("window:presentation-mode", payload);
        },
        "window:tile-visibility": (payload) => {
            const hidden = Boolean(payload?.hidden);
            const detail = { hidden, visible: !hidden };
            const target =
                runtime.activeWindowController?.surface ??
                documentObject?.getElementById?.("plugin-root") ??
                documentObject?.body;
            if (target && typeof target.dispatchEvent === "function") {
                const CustomEventCtor =
                    windowObject?.CustomEvent ??
                    (typeof CustomEvent === "function" ? CustomEvent : null);
                const eventObject =
                    typeof CustomEventCtor === "function"
                        ? new CustomEventCtor("stratomicon:tile-visibility", {
                              bubbles: false,
                              detail,
                          })
                        : { detail, type: "stratomicon:tile-visibility" };
                runIsolated(() => target.dispatchEvent(eventObject));
            }
            emitLocalEvent("window:tile-visibility", detail);
        },
        "window:transfer-complete": (payload) => {
            runtime.activeWindowController?.handleTransferComplete?.(payload);
        },
        "window:transfer-leave": () => {
            runtime.activeWindowController?.handleTransferLeave?.();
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
        if (message.type === "host:clipboard-action-run") {
            const actionHandler =
                typeof message.actionId === "string"
                    ? clipboardActionHandlers.get(message.actionId)
                    : null;
            const reply = (result) =>
                postBridgeMessage({
                    requestId: message.requestId,
                    result,
                    type: "sandbox:clipboard-action-result",
                });
            if (typeof actionHandler !== "function") {
                reply({ accepted: false, consumeCut: false, effect: "none", message: null });
                return;
            }
            Promise.resolve()
                .then(() => actionHandler(message.payload, message.surfaceContext ?? {}))
                .then(
                    (result) => reply(result),
                    (error) => {
                        reportPluginError(error, false);
                        reply({ accepted: false, consumeCut: false, effect: "none", message: null });
                    }
                );
            return;
        }
        if (message.type === "host:clipboard-target-invoke") {
            if (typeof runtime.activeWindowController?.handleClipboardTargetInvoke === "function") {
                runtime.activeWindowController.handleClipboardTargetInvoke(message);
            } else {
                const fallback =
                    message.operation === "paste"
                        ? { accepted: false, consumeCut: false, effect: "none", message: null }
                        : message.operation === "probe"
                          ? false
                          : null;
                postBridgeMessage({
                    requestId: message.requestId,
                    result: fallback,
                    type: "sandbox:clipboard-target-result",
                });
            }
            return;
        }
        if (message.type === "host:diagnostics-probe") {
            const thumbDiagnostics =
                typeof runtime.getThumbnailDiagnostics === "function"
                    ? runtime.getThumbnailDiagnostics()
                    : null;
            const mediaDiagnostics =
                typeof runtime.getMediaPoolDiagnostics === "function"
                    ? runtime.getMediaPoolDiagnostics()
                    : null;
            postBridgeMessage({
                mediaBlobUrls:
                    mediaDiagnostics !== null && Number.isSafeInteger(mediaDiagnostics.mediaBlobUrls)
                        ? mediaDiagnostics.mediaBlobUrls
                        : 0,
                mediaPoolCount:
                    mediaDiagnostics !== null && Number.isSafeInteger(mediaDiagnostics.mediaPoolCount)
                        ? mediaDiagnostics.mediaPoolCount
                        : 0,
                moduleBlobUrls: activeModuleBlobUrls.size,
                requestId: message.requestId,
                thumbnailBlobUrls:
                    thumbDiagnostics !== null && Number.isSafeInteger(thumbDiagnostics.thumbnailBlobUrls)
                        ? thumbDiagnostics.thumbnailBlobUrls
                        : 0,
                thumbnailPoolEntries:
                    thumbDiagnostics !== null && Number.isSafeInteger(thumbDiagnostics.thumbnailPoolEntries)
                        ? thumbDiagnostics.thumbnailPoolEntries
                        : 0,
                type: "sandbox:diagnostics-report",
            });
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
        if (message.type === "host:capture-close-state") {
            /** @type {unknown} */
            let captured = null;
            try {
                captured = runtime.activeWindowController?.captureCloseState() ?? null;
            } catch (error) {
                reportPluginError(error, false);
                captured = null;
            }
            const activePort = runtime.activePort;
            if (!runtime.disposed && activePort !== null) {
                try {
                    activePort.postMessage({
                        protocol: PROTOCOL,
                        requestId: message.requestId,
                        state: captured,
                        type: "sandbox:capture-close-state-result",
                    });
                } catch {
                    runIsolated(() =>
                        activePort.postMessage({
                            protocol: PROTOCOL,
                            requestId: message.requestId,
                            state: null,
                            type: "sandbox:capture-close-state-result",
                        })
                    );
                }
            }
            return;
        }
        if (message.type === "host:transfer-over") {
            if (typeof runtime.activeWindowController?.handleTransferOver === "function") {
                runtime.activeWindowController.handleTransferOver(message);
            } else {
                postBridgeMessage({
                    requestId: message.requestId,
                    result: { accepted: false, effect: "none", label: null },
                    sessionId: message.sessionId,
                    type: "sandbox:transfer-over-result",
                });
            }
            return;
        }
        if (message.type === "host:transfer-drop") {
            if (typeof runtime.activeWindowController?.handleTransferDrop === "function") {
                runtime.activeWindowController.handleTransferDrop(message);
            } else {
                postBridgeMessage({
                    requestId: message.requestId,
                    result: { accepted: false, effect: "none" },
                    sessionId: message.sessionId,
                    type: "sandbox:transfer-drop-result",
                });
            }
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

    const sanitizeSourceUrlSegment = (rawValue) =>
        String(rawValue ?? "")
            .replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, "")
            .replace(/^\/+/, "")
            .trim();

    const appendSourceUrlComment = (source, modulePath) => {
        const safePluginId = sanitizeSourceUrlSegment(runtime.activePluginId) || "plugin";
        const safeModulePath = sanitizeSourceUrlSegment(modulePath) || "entry.js";
        return `${source}\n//# sourceURL=plugin://${safePluginId}/${safeModulePath}\n`;
    };

    const materializeModuleGraph = (modules) => {
        if (!Array.isArray(modules)) {
            return;
        }
        for (const mod of modules) {
            if (
                !mod ||
                typeof mod.path !== "string" ||
                typeof mod.source !== "string" ||
                moduleBlobUrls.has(mod.path)
            ) {
                continue;
            }
            let finalSource = mod.source;
            const replacements = Array.isArray(mod.staticReplacements)
                ? mod.staticReplacements
                : [];
            if (replacements.length > 0) {
                const pieces = [];
                let cursor = 0;
                for (const span of replacements) {
                    const depPath = span[2];
                    const depUrl = moduleBlobUrls.get(depPath);
                    if (typeof depUrl !== "string") {
                        throw makeBridgeError(
                            `Missing materialized plugin module dependency: ${String(depPath)}.`,
                            "module_load_error"
                        );
                    }
                    pieces.push(finalSource.slice(cursor, span[0]), JSON.stringify(depUrl));
                    cursor = span[1];
                }
                pieces.push(finalSource.slice(cursor));
                finalSource = pieces.join("");
            }
            const blobUrl = URL.createObjectURL(
                new Blob([appendSourceUrlComment(finalSource, mod.path)], {
                    type: "text/javascript",
                })
            );
            moduleBlobUrls.set(mod.path, blobUrl);
            activeModuleBlobUrls.add(blobUrl);
        }
    };

    const loadDynamicPluginModule = (fromPath, specifier) => {
        if (runtime.disposed) {
            return Promise.reject(
                makeBridgeError("Plugin sandbox is disposed.", "plugin_unloaded")
            );
        }
        if (typeof specifier !== "string" || specifier.length === 0) {
            return Promise.reject(
                makeBridgeError(
                    "Dynamic import specifier must be a non-empty string.",
                    "invalid_module_specifier"
                )
            );
        }
        const cacheKey = `${String(fromPath)}\0${specifier}`;
        const cachedEntryPath = resolvedDynamicSpecifiers.get(cacheKey);
        if (typeof cachedEntryPath === "string") {
            const cachedBlobUrl = moduleBlobUrls.get(cachedEntryPath);
            if (typeof cachedBlobUrl === "string") {
                return import(cachedBlobUrl);
            }
        }
        const inflight = inflightDynamicImports.get(cacheKey);
        if (inflight !== undefined) {
            return inflight;
        }
        const loadPromise = sendRpcRequest("plugin.loadModuleGraph", {
            fromPath: String(fromPath),
            knownPaths: Array.from(moduleBlobUrls.keys()),
            specifier,
        })
            .then((graphResult) => {
                if (runtime.disposed) {
                    throw makeBridgeError("Plugin sandbox is disposed.", "plugin_unloaded");
                }
                materializeModuleGraph(graphResult?.modules);
                const resolvedEntryPath =
                    typeof graphResult?.entryPath === "string" ? graphResult.entryPath : null;
                const resolvedUrl =
                    resolvedEntryPath !== null ? moduleBlobUrls.get(resolvedEntryPath) : null;
                if (typeof resolvedUrl !== "string" || resolvedEntryPath === null) {
                    throw makeBridgeError(
                        `Dynamic module could not be resolved: ${specifier}.`,
                        "module_load_error"
                    );
                }
                resolvedDynamicSpecifiers.set(cacheKey, resolvedEntryPath);
                return import(resolvedUrl);
            })
            .finally(() => {
                if (inflightDynamicImports.get(cacheKey) === loadPromise) {
                    inflightDynamicImports.delete(cacheKey);
                }
            });
        inflightDynamicImports.set(cacheKey, loadPromise);
        return loadPromise;
    };

    const attachAutoHeightReporter = (targetElement, reportMethod = "nom.reportHeight") => {
        if (!targetElement) {
            return;
        }
        let lastReportedHeight = -1;
        /** @type {ReturnType<typeof setTimeout> | null} */
        let timerId = null;
        const measureAndReport = () => {
            if (runtime.disposed) {
                return;
            }
            const rectHeight =
                typeof targetElement.getBoundingClientRect === "function"
                    ? Number(targetElement.getBoundingClientRect()?.height ?? 0)
                    : 0;
            const scrollHeight = Number(targetElement.scrollHeight ?? 0);
            const measured = Math.ceil(Math.max(rectHeight, scrollHeight));
            if (!Number.isFinite(measured) || measured <= 0 || measured === lastReportedHeight) {
                return;
            }
            lastReportedHeight = measured;
            void sendRpcRequest(reportMethod, { heightPx: measured }).catch(() => {});
        };
        const scheduleMeasure = () => {
            if (runtime.disposed || timerId !== null) {
                return;
            }
            // Use a short timer rather than requestAnimationFrame because Chromium throttles
            // rAF inside out-of-viewport opaque-origin sandboxed iframes (OOPIFs).
            timerId = setTimeout(() => {
                timerId = null;
                measureAndReport();
            }, 16);
            /** @type {any} */ (timerId)?.unref?.();
        };
        let hasResizeObserver = false;
        const ResizeObserverCtor = windowObject?.ResizeObserver;
        if (typeof ResizeObserverCtor === "function") {
            runIsolated(() => {
                const resizeObserver = new ResizeObserverCtor(() => scheduleMeasure());
                resizeObserver.observe(targetElement);
                mountedCleanups.push(() => resizeObserver.disconnect());
                hasResizeObserver = true;
            });
        }
        const MutationObserverCtor = windowObject?.MutationObserver;
        if (!hasResizeObserver && typeof MutationObserverCtor === "function") {
            runIsolated(() => {
                const mutationObserver = new MutationObserverCtor(() => scheduleMeasure());
                mutationObserver.observe(targetElement, {
                    attributes: true,
                    characterData: true,
                    childList: true,
                    subtree: true,
                });
                mountedCleanups.push(() => mutationObserver.disconnect());
            });
        }
        runtime.remeasureAutoHeight = () => {
            measureAndReport();
            scheduleMeasure();
        };
        mountedCleanups.push(() => {
            runtime.remeasureAutoHeight = null;
            if (timerId !== null) {
                clearTimeout(timerId);
                timerId = null;
            }
        });
        measureAndReport();
        scheduleMeasure();
    };

    const loadRuntimeSandboxKit = async (initPayload) => {
        if (resolvedModules.sandboxKit) {
            return resolvedModules.sandboxKit;
        }
        const runtimeModulesList = Array.isArray(initPayload?.sandboxRuntimeModules)
            ? initPayload.sandboxRuntimeModules
            : null;
        const runtimeEntryPath =
            typeof initPayload?.sandboxRuntimeEntryPath === "string"
                ? initPayload.sandboxRuntimeEntryPath
                : null;
        if (runtimeModulesList === null || runtimeModulesList.length === 0 || runtimeEntryPath === null) {
            throw makeBridgeError(
                "Sandbox UI runtime modules were not provided by the host.",
                "module_load_error"
            );
        }
        /** @type {Map<string, string>} */
        const runtimeBlobUrls = new Map();
        try {
            for (const mod of runtimeModulesList) {
                if (
                    !mod ||
                    typeof mod.path !== "string" ||
                    typeof mod.source !== "string" ||
                    runtimeBlobUrls.has(mod.path)
                ) {
                    continue;
                }
                let finalSource = mod.source;
                const replacements = Array.isArray(mod.staticReplacements)
                    ? mod.staticReplacements
                    : [];
                if (replacements.length > 0) {
                    const pieces = [];
                    let cursor = 0;
                    for (const span of replacements) {
                        const depPath = span[2];
                        const depUrl = runtimeBlobUrls.get(depPath);
                        if (typeof depUrl !== "string") {
                            throw makeBridgeError(
                                `Missing materialized sandbox runtime dependency: ${String(depPath)}.`,
                                "module_load_error"
                            );
                        }
                        pieces.push(finalSource.slice(cursor, span[0]), JSON.stringify(depUrl));
                        cursor = span[1];
                    }
                    pieces.push(finalSource.slice(cursor));
                    finalSource = pieces.join("");
                }
                const blobUrl = URL.createObjectURL(
                    new Blob([`${finalSource}\n//# sourceURL=stratomicon-runtime://${mod.path}\n`], {
                        type: "text/javascript",
                    })
                );
                runtimeBlobUrls.set(mod.path, blobUrl);
            }
            const entryBlobUrl = runtimeBlobUrls.get(runtimeEntryPath);
            if (typeof entryBlobUrl !== "string") {
                throw makeBridgeError(
                    `Sandbox runtime entry module ${runtimeEntryPath} was not materialized.`,
                    "module_load_error"
                );
            }
            const imported = await import(entryBlobUrl);
            return imported?.SANDBOX_KIT ?? imported;
        } finally {
            for (const blobUrl of runtimeBlobUrls.values()) {
                runIsolated(() => URL.revokeObjectURL(blobUrl));
            }
            runtimeBlobUrls.clear();
        }
    };

    const loadAndMountPlugin = async (initPayload) => {
        runtime.activeSurface = typeof initPayload.surface === "string" ? initPayload.surface : "background";
        runtime.activeSlotId = typeof initPayload.slotId === "string" ? initPayload.slotId : null;
        runtime.activeWindowId = typeof initPayload.windowId === "string" ? initPayload.windowId : null;
        runtime.activeHoverFocusEnabled = initPayload.hoverFocusEnabled === true;
        runtime.activeWindowFocused = initPayload.windowFocused === true;
        runtime.activeWorkspaceId = Number.isSafeInteger(initPayload.workspaceId) ? initPayload.workspaceId : 1;
        if (documentObject?.documentElement) {
            applyRootDataset(
                documentObject.documentElement,
                "surface",
                "data-surface",
                runtime.activeSurface
            );
        }
        if (Number.isFinite(initPayload.size?.width) && initPayload.size.width > 0) {
            runtime.activeWidthPx = initPayload.size.width;
        }
        if (Number.isFinite(initPayload.size?.height) && initPayload.size.height > 0) {
            runtime.activeHeightPx = initPayload.size.height;
        }
        runtime.activePluginId =
            typeof initPayload.plugin?.id === "string" && initPayload.plugin.id.length > 0
                ? initPayload.plugin.id
                : "plugin";
        runtime.activeVaultEpoch = Number.isFinite(initPayload.vaultEpoch) ? initPayload.vaultEpoch : 0;
        if (
            typeof initPayload.stateSaveDebounceMs === "number" &&
            Number.isFinite(initPayload.stateSaveDebounceMs) &&
            initPayload.stateSaveDebounceMs >= 0
        ) {
            runtime.stateSaveDebounceMs = initPayload.stateSaveDebounceMs;
        }
        if (initPayload.initialClipboardInfo && typeof initPayload.initialClipboardInfo === "object") {
            runtime.activeClipboardInfo = Object.freeze({ ...initPayload.initialClipboardInfo });
        }
        if (
            initPayload.initialClipboardCutState &&
            typeof initPayload.initialClipboardCutState === "object"
        ) {
            const cutState = initPayload.initialClipboardCutState;
            runtime.activeClipboardCutState = Object.freeze({
                active: Boolean(cutState.active),
                itemId: typeof cutState.itemId === "string" ? cutState.itemId : null,
                keys: Array.isArray(cutState.keys)
                    ? Object.freeze([...cutState.keys])
                    : Object.freeze([]),
                revision: Number.isFinite(cutState.revision) ? cutState.revision : 0,
                sourceWindowId:
                    typeof cutState.sourceWindowId === "string" ? cutState.sourceWindowId : null,
            });
        }
        if (initPayload.initialOverlayState && typeof initPayload.initialOverlayState === "object") {
            runtime.activeHostModalOpen = Boolean(initPayload.initialOverlayState.modalOpen);
            runtime.activeHostContextMenuOpen = Boolean(
                initPayload.initialOverlayState.contextMenuOpen
            );
        }
        runtime.activeRestoreWorkspaceState = initPayload.restoreWorkspaceState !== false;
        applyThemeSnapshot(initPayload.themeSnapshot);
        if (runtime.activeSurface !== "background") {
            domBootstrap.appendInlineStyle(
                "data-stratomicon-ui-kit",
                "true",
                initPayload.uiKitStylesSource
            );
        }
        domBootstrap.appendInlineStyle(
            "data-plugin-sandbox-style",
            String(initPayload.plugin?.id ?? ""),
            initPayload.stylesSource
        );

        runIsolated(() => {
            Object.defineProperty(windowObject, "__stratomiconDynamicImport", {
                configurable: true,
                value: loadDynamicPluginModule,
                writable: false,
            });
        });
        const entryModules = Array.isArray(initPayload.entryModules) ? initPayload.entryModules : null;
        const entryPath = typeof initPayload.entryPath === "string" ? initPayload.entryPath : null;
        const entrySource =
            typeof initPayload.entrySource === "string"
                ? initPayload.entrySource
                : entryModules !== null && entryModules.length > 0
                  ? String(entryModules[entryModules.length - 1]?.source ?? "")
                  : "";
        /** @type {Promise<any>} */
        let moduleImportPromise;
        const customLoadModule = testOptions?.loadModule;
        if (typeof customLoadModule === "function") {
            moduleImportPromise = Promise.resolve().then(() =>
                customLoadModule(entrySource, initPayload)
            );
        } else if (entryModules !== null && entryModules.length > 0 && entryPath !== null) {
            materializeModuleGraph(entryModules);
            const entryBlobUrl = moduleBlobUrls.get(entryPath);
            if (typeof entryBlobUrl !== "string") {
                throw makeBridgeError(
                    `Plugin entry module ${entryPath} was not materialized.`,
                    "module_load_error"
                );
            }
            moduleImportPromise = import(entryBlobUrl);
        } else {
            const fallbackPath =
                entryPath ??
                (typeof initPayload.plugin?.ui?.entry === "string"
                    ? initPayload.plugin.ui.entry
                    : "entry.js");
            const moduleBlobUrl = URL.createObjectURL(
                new Blob([appendSourceUrlComment(entrySource, fallbackPath)], {
                    type: "text/javascript",
                })
            );
            activeModuleBlobUrls.add(moduleBlobUrl);
            moduleImportPromise = import(moduleBlobUrl);
        }
        const [loadedModule, sandboxKit] = await Promise.all([
            moduleImportPromise,
            loadRuntimeSandboxKit(initPayload),
        ]);
        if (runtime.disposed) {
            return;
        }

        const contextBundle = resolvedModules.createSandboxPluginContext({
            activeLocalOverlayServices,
            clipboardActionHandlers,
            commandHandlers,
            contextMenuHandlers,
            createWindowController: buildWindowController,
            documentObject,
            eventListeners,
            flushDirtyStateProviders,
            getThemeState: () => ({
                cssVars: runtime.activeCssVars,
                theme: runtime.activeTheme,
                tokens: runtime.activeTokens,
            }),
            initPayload,
            lifecycleSignal: lifecycleController.signal,
            mediaSessionHandlers,
            mountedCleanups,
            protocol: PROTOCOL,
            runtime,
            runtimeModules: resolvedModules,
            sandboxKit,
            sendRpcRequest,
            slotActionHandlers,
            slotActivateHandlers,
            stateProviders,
            stateSaveDebounceMs: runtime.stateSaveDebounceMs,
            windowObject,
            windowOpenEntityHandlers,
            windowOpenLinkHandlers,
            windowOpenSystemFileHandlers,
            windowOpenVaultFileHandlers,
        });
        const rootElement = documentObject?.getElementById?.("plugin-root") ?? documentObject?.body;
        const tagName = String(initPayload.tagName ?? "");

        if (runtime.activeSurface === "nom_entity" || runtime.activeSurface === "nom_block") {
            loadedModule?.registerNomComponents?.(windowObject, contextBundle.sandboxContext.ui);
            if (tagName.length > 0 && rootElement) {
                const baseContext = contextBundle.buildNomBaseContext();
                const contextBuilder = contextBundle.buildNomContextProxy;
                runtime.activeNomBaseContext = baseContext;
                runtime.activeNomContextBuilder = contextBuilder;
                runtime.mountedTagName = tagName;
                runtime.mountedElement = domBootstrap.mountCustomElement(
                    rootElement,
                    tagName,
                    "nom-plugin-mounted-element",
                    Object.freeze({
                        ...baseContext,
                        nom: contextBuilder(initPayload.nomContext),
                    })
                );
                attachAutoHeightReporter(rootElement);
            }
        } else if (runtime.activeSurface === "file_handler") {
            if (typeof loadedModule?.registerNomComponents === "function") {
                loadedModule.registerNomComponents(windowObject, contextBundle.sandboxContext.ui);
            }
            runtime.mountedTagName = tagName;
            runtime.mountedElement = domBootstrap.mountCustomElement(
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
            if (runtime.activeSurface === "settings" && rootElement) {
                attachAutoHeightReporter(rootElement, "surface.reportHeight");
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
        documentObject?.addEventListener?.("pointermove", onSandboxHoverPointerMove, {
            capture: true,
            passive: true,
        });
        documentObject?.addEventListener?.("scroll", onSandboxScroll, {
            capture: true,
            passive: true,
        });
        documentObject?.documentElement?.addEventListener?.(
            "pointerleave",
            onSandboxHoverPointerLeave,
            { passive: true }
        );
        documentObject?.addEventListener?.("focusin", onInteractionFocus);
        documentObject?.addEventListener?.("keydown", onSandboxKeyDown);
        void loadAndMountPlugin(event.data).catch((error) => reportPluginError(error, true));
    };

    windowObject.addEventListener?.("contextmenu", onSandboxContextMenu);
    windowObject.addEventListener?.("message", handleInitMessage);
    windowObject.parent.postMessage(
        { nonce: expectedNonce, protocol: PROTOCOL, type: "sandbox:ready" },
        "*"
    );
}

function resolveIncludeWindowShell(options) {
    if (typeof options === "string") {
        return options === "window";
    }
    if (options && typeof options === "object") {
        if (typeof options.includeWindowShell === "boolean") {
            return options.includeWindowShell;
        }
        if (typeof options.surface === "string" && options.surface.length > 0) {
            return options.surface === "window";
        }
    }
    return true;
}
