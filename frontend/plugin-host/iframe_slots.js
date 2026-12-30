// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * External plugin manifest `uiSlots` registration, sandbox host DOM/observer wiring, focus and
 * shortcut guards, header action synthesis, and drawer persistence mirroring.
 */

import { hasHiddenOrInertAncestor } from "../shared/dom.js";
import { createShellIcon } from "../shared/icons.js";
import { createPluginLogApi, isPluginActive } from "./helpers.js";
import { buildThemePayload } from "./iframe_assets.js";
import { filterCoreEventForPlugin } from "./iframe_rpc.js";
import { resolvePluginEventPermissions } from "./iframe_rpc_methods.js";
import {
    createScopedPluginConfigApi,
    createScopedPluginFilesApi,
    createScopedPluginSystemFsApi,
    createScopedPluginTransport,
} from "./sandbox.js";
import { projectSystemFsJobProgressForPlugin } from "./sandbox_system_fs.js";

const DRAWER_MAX_HEIGHT_PX = 340;
const DRAWER_MAX_WIDTH_PX = 360;
const DRAWER_MIN_HEIGHT_PX = 100;
const DRAWER_MIN_WIDTH_PX = 160;
/** @type {ReadonlyArray<readonly ["left" | "right" | "bottom", "leftOpen" | "rightOpen" | "bottomOpen"]>} */
const DRAWER_PERSISTED_OPEN_KEYS = Object.freeze([
    ["left", "leftOpen"],
    ["right", "rightOpen"],
    ["bottom", "bottomOpen"],
]);
/** @type {ReadonlyArray<readonly ["leftWidthPx" | "rightWidthPx" | "bottomHeightPx", number, number]>} */
const DRAWER_PERSISTED_SIZE_BOUNDS = Object.freeze([
    ["leftWidthPx", DRAWER_MIN_WIDTH_PX, DRAWER_MAX_WIDTH_PX],
    ["rightWidthPx", DRAWER_MIN_WIDTH_PX, DRAWER_MAX_WIDTH_PX],
    ["bottomHeightPx", DRAWER_MIN_HEIGHT_PX, DRAWER_MAX_HEIGHT_PX],
]);
const DRAWER_VIEW_ID_CONTROL_CHARS_PATTERN = /[\u0000-\u001f\u007f]+/g;
const MAX_DRAWER_VIEW_ID_CHARS = 80;
const MAX_PLUGIN_ERROR_CHARS = 512;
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
 * @param {(container: HTMLElement, options: MountSandboxedPluginIframeOptions & {
 *   sharedClipboardActionState?: { activeCount: number, owners: Map<string, () => void> } | null,
 *   sharedCommandState?: { activeCount: number } | null,
 *   windowShellCallbacks?: (NonNullable<MountSandboxedPluginIframeOptions["windowShellCallbacks"]> & {
 *     setCaptureCloseStateActive?: (active: boolean) => void,
 *     setCapturedCloseState?: (state: unknown) => void,
 *   }) | null,
 * }) => SandboxedIframeMountHandle & { getCapturedCloseState?: () => unknown, requestCaptureCloseState?: (timeoutMs?: number) => Promise<unknown> }} mountIframe Sandboxed iframe mount function.
 * @returns {{ dispose: () => void, handles: Set<SandboxedIframeMountHandle> }}
 */
export function activateSandboxedExternalPluginWithMount(
    context,
    plugin,
    createShellApiForPlugin,
    registrationDisposers,
    abortController,
    isContextAlive,
    mountIframe
) {
    const { documentObject, globalObject, on, state } = context;
    const shellApi = createShellApiForPlugin(plugin, registrationDisposers, abortController.signal);
    const scopedTransport = createScopedPluginTransport(state.transport, plugin);
    const scopedConfig = createScopedPluginConfigApi(scopedTransport, plugin);
    const scopedFiles = createScopedPluginFilesApi(scopedTransport, plugin);
    const scopedLog = createPluginLogApi(scopedTransport, plugin.id);
    const scopedState = context.sessionStateController
        ? context.sessionStateController.createPluginStateApi(
              plugin,
              registrationDisposers,
              isContextAlive
          )
        : null;
    const getLivePluginDescriptor = () => state.pluginDescriptors.get(plugin.id) ?? plugin;
    const scopedSystemFs = createScopedPluginSystemFsApi(
        state.transport,
        plugin,
        getLivePluginDescriptor
    );

    /** @type {Set<SandboxedIframeMountHandle>} */
    const activeHandles = new Set();
    /** @type {Set<SandboxedIframeMountHandle>} */
    const unmountingHandles = new Set();
    const uiSlots = Array.isArray(plugin.uiSlots) ? plugin.uiSlots : [];
    const sharedClipboardActionState = { activeCount: 0, owners: new Map() };
    const sharedCommandState = { activeCount: 0 };
    const sharedModalState = { activeCount: 0 };
    const isModalOpen = () =>
        Boolean(
            (typeof context.isModalOpen === "function" && context.isModalOpen()) ||
                (typeof shellApi?.isModalOpen === "function" && shellApi.isModalOpen())
        );
    const isAuthorizedInteractive = () => {
        if (!isContextAlive() || state.disposed) {
            return false;
        }
        if (
            typeof context.isPluginSettingsTabActive === "function" &&
            context.isPluginSettingsTabActive(plugin.id)
        ) {
            return true;
        }
        if (isModalOpen()) {
            return false;
        }
        return context.getFocusedPluginId?.() === plugin.id;
    };

    const mountSlotFrame = (container, surface, slotId, extraOptions = {}) => {
        let capturedVaultEpoch = state.activeVaultEpoch;
        let epochLocked = state.vaultSnapshot !== null && state.vaultSnapshot !== undefined;
        /** @type {(() => void) | null} */
        let stopInitialVaultWatch = null;
        /** @type {SandboxedIframeMountHandle | null} */
        let handle = null;
        const pushVaultEpoch = (nextEpoch) => {
            if (Number.isFinite(nextEpoch)) {
                handle?.sendEvent("vault:epoch", { vaultEpoch: nextEpoch });
            }
        };
        if (!epochLocked && typeof on === "function") {
            stopInitialVaultWatch = on("vault:opened", () => {
                if (!epochLocked) {
                    capturedVaultEpoch = state.activeVaultEpoch;
                    epochLocked = true;
                    pushVaultEpoch(capturedVaultEpoch);
                }
                if (stopInitialVaultWatch !== null) {
                    registrationDisposers.delete(stopInitialVaultWatch);
                    stopInitialVaultWatch();
                    stopInitialVaultWatch = null;
                }
            });
            registrationDisposers.add(stopInitialVaultWatch);
        }
        const isCurrentEpoch = () => {
            if (!epochLocked && state.vaultSnapshot !== null && state.vaultSnapshot !== undefined) {
                const previousEpoch = capturedVaultEpoch;
                capturedVaultEpoch = state.activeVaultEpoch;
                if (state.openingVaultPath === null || state.openingVaultPath === undefined) {
                    epochLocked = true;
                }
                if (capturedVaultEpoch !== previousEpoch) {
                    pushVaultEpoch(capturedVaultEpoch);
                }
            }
            return state.activeVaultEpoch === capturedVaultEpoch;
        };

        handle = mountIframe(container, {
            documentObject,
            fetchAssetText: context.fetchPluginAssetText,
            getPluginDescriptor: () => state.pluginDescriptors.get(plugin.id) ?? null,
            getVaultEpoch: () => capturedVaultEpoch,
            globalObject,
            initialDrawerState: extraOptions.initialDrawerState ?? null,
            isAlive: () => isContextAlive() && !state.disposed,
            isAuthorizedInteractive,
            isCurrentEpoch,
            isModalOpen,
            isPluginActive: () => isPluginActive(state.pluginDescriptors.get(plugin.id)),
            launchParams: extraOptions.launchParams ?? null,
            onCustomShellEvent: (eventName, payload) => {
                for (const siblingHandle of activeHandles) {
                    siblingHandle.sendEvent("plugin:custom-event", { eventName, payload });
                }
            },
            onFocusFromSandbox: extraOptions.onFocusFromSandbox,
            onIframeMounted: context.onSandboxIframeMounted,
            onIframeReplaced: extraOptions.onIframeReplaced,
            onSandboxShortcut: context.dispatchSandboxShortcut,
            onShellEvent: on,
            onTransferCancel: extraOptions.onTransferCancel,
            onTransferChannelClosed: extraOptions.onTransferChannelClosed,
            onTransferEnd: extraOptions.onTransferEnd,
            onTransferMove: extraOptions.onTransferMove,
            plugin,
            restoredState: extraOptions.restoredState ?? null,
            restoreWorkspaceState: state.restoreWorkspaceState !== false,
            scopedConfig,
            scopedFiles,
            scopedLog,
            scopedState,
            scopedSystemFs,
            scopedTransport,
            sharedClipboardActionState,
            sharedCommandState,
            sharedModalState,
            shellApi,
            slotId,
            surface,
            title: extraOptions.title ?? plugin.name ?? plugin.id,
            transport: state.transport,
            windowId: extraOptions.windowId ?? null,
            windowShellCallbacks: extraOptions.windowShellCallbacks ?? null,
            workspaceId: extraOptions.workspaceId ?? 1,
        });
        activeHandles.add(handle);
        const releaseVaultWatch = () => {
            if (stopInitialVaultWatch !== null) {
                registrationDisposers.delete(stopInitialVaultWatch);
                stopInitialVaultWatch();
                stopInitialVaultWatch = null;
            }
        };
        return {
            dispose() {
                releaseVaultWatch();
                activeHandles.delete(handle);
                unmountingHandles.add(handle);
                void handle.disposeAsync().finally(() => {
                    unmountingHandles.delete(handle);
                });
            },
            disposeAsync(disposeOptions) {
                releaseVaultWatch();
                activeHandles.delete(handle);
                unmountingHandles.add(handle);
                return handle.disposeAsync(disposeOptions).finally(() => {
                    unmountingHandles.delete(handle);
                });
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
        for (const handle of [...unmountingHandles]) {
            unmountingHandles.delete(handle);
            handle.dispose({ immediate: true });
        }
    };
    registrationDisposers.add(disposeAll);
    return { dispose: disposeAll, handles: activeHandles };
}

/**
 * Attaches host shell event forwarders and a `ResizeObserver` to push theme, core event,
 * session state, and geometry updates to a mounted sandbox iframe.
 * @param {{
 *   container: HTMLElement,
 *   documentObject: Document,
 *   getPluginDescriptor?: (() => Record<string, any> | null | undefined) | null,
 *   globalObject: Record<string, any>,
 *   hostCleanups: Array<() => void>,
 *   onShellEvent?: (eventName: string, handler: (payload?: any) => void) => () => void,
 *   plugin: Record<string, any>,
 *   sendEvent: (eventName: string, payload?: unknown) => boolean,
 *   setLastSentTheme: (theme: string) => void,
 *   wrapper: HTMLElement,
 * }} args Bound host listeners and frame elements.
 */
export function attachSandboxHostObservers(args) {
    const {
        container,
        documentObject,
        getPluginDescriptor = null,
        globalObject,
        hostCleanups,
        onShellEvent,
        plugin,
        sendEvent,
        setLastSentTheme,
        wrapper,
    } = args;
    const resolveLivePlugin = () =>
        typeof getPluginDescriptor === "function" ? (getPluginDescriptor() ?? plugin) : plugin;

    if (typeof onShellEvent === "function") {
        hostCleanups.push(
            onShellEvent("theme:changed", (payload) => {
                const explicitTheme = typeof payload?.theme === "string" ? payload.theme : null;
                const themePayload = buildThemePayload(
                    documentObject,
                    globalObject,
                    explicitTheme,
                    payload ?? null
                );
                setLastSentTheme(themePayload.theme);
                sendEvent("theme:changed", themePayload);
            }),
            onShellEvent("core:event", (envelope) => {
                const filtered = filterCoreEventForPlugin(envelope, resolveLivePlugin());
                if (filtered !== null) {
                    sendEvent("core:event", filtered);
                }
            }),
            onShellEvent("core:resync", (envelope) => {
                const filtered = filterCoreEventForPlugin(
                    normalizeResyncEnvelope(envelope),
                    resolveLivePlugin()
                );
                if (filtered !== null) {
                    sendEvent("core:resync", filtered);
                }
            }),
            onShellEvent("session-state:changed", (payload) => {
                sendEvent("session-state:changed", { enabled: Boolean(payload?.enabled) });
            }),
            onShellEvent("session-state:flush", (payload) => {
                sendEvent("session-state:flush", { captureAll: Boolean(payload?.captureAll) });
            }),
            onShellEvent("session-state:reset", (payload) => {
                sendEvent("session-state:reset", {
                    vaultEpoch: Number.isFinite(payload?.vaultEpoch) ? payload.vaultEpoch : null,
                });
            }),
            onShellEvent("clipboard:changed", (payload) => {
                const livePlugin = resolveLivePlugin();
                const perms = resolvePluginEventPermissions(livePlugin);
                const isCore = livePlugin?.origin === "core";
                if (
                    perms.permissions.has("clipboard:read") &&
                    (isCore || perms.approvedHost.has("clipboard:read"))
                ) {
                    sendEvent("clipboard:changed", payload);
                }
            }),
            onShellEvent("clipboard:consumed", (payload) => {
                const livePlugin = resolveLivePlugin();
                if (payload?.sourcePluginId !== livePlugin?.id) {
                    return;
                }
                const perms = resolvePluginEventPermissions(livePlugin);
                const isCore = livePlugin?.origin === "core";
                const canObserve =
                    (perms.permissions.has("clipboard:write") &&
                        (isCore || perms.approvedHost.has("clipboard:write"))) ||
                    (perms.permissions.has("clipboard:read") &&
                        (isCore || perms.approvedHost.has("clipboard:read")));
                if (canObserve) {
                    sendEvent("clipboard:consumed", payload);
                }
            }),
            onShellEvent("clipboard:cut-changed", (payload) => {
                const livePlugin = resolveLivePlugin();
                if (payload?.sourcePluginId !== livePlugin?.id) {
                    return;
                }
                const perms = resolvePluginEventPermissions(livePlugin);
                const isCore = livePlugin?.origin === "core";
                const canObserve =
                    (perms.permissions.has("clipboard:write") &&
                        (isCore || perms.approvedHost.has("clipboard:write"))) ||
                    (perms.permissions.has("clipboard:read") &&
                        (isCore || perms.approvedHost.has("clipboard:read")));
                if (canObserve) {
                    sendEvent("clipboard:cut-changed", {
                        active: Boolean(payload.active),
                        itemId: typeof payload.itemId === "string" ? payload.itemId : null,
                        keys: Array.isArray(payload.keys) ? [...payload.keys] : [],
                        revision: Number.isFinite(payload.revision) ? payload.revision : 0,
                        sourceWindowId:
                            typeof payload.sourceWindowId === "string"
                                ? payload.sourceWindowId
                                : null,
                    });
                }
            }),
            onShellEvent("shell:overlay-state", (payload) => {
                sendEvent("shell:overlay-state", {
                    contextMenuOpen: Boolean(payload?.contextMenuOpen),
                    modalOpen: Boolean(payload?.modalOpen),
                });
            }),
            onShellEvent("system-fs:job-progress", (payload) => {
                const liveDescriptor =
                    typeof getPluginDescriptor === "function" ? getPluginDescriptor() : plugin;
                const projected = projectSystemFsJobProgressForPlugin(payload, liveDescriptor);
                if (projected !== null) {
                    sendEvent("system-fs:job-progress", projected);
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
                const height = Math.round(first?.contentRect?.height ?? container.clientHeight ?? 0);
                if (
                    (width <= 0 && height <= 0) ||
                    (width === lastReportedWidth && height === lastReportedHeight)
                ) {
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
}

/**
 * Builds an isolated safe-DOM alert card displayed in place of a failed sandbox iframe, with an
 * optional `"Retry plugin"` recovery button when `onRetry` is provided.
 * @param {Document} documentObject Host DOM document.
 * @param {string} pluginLabel Plugin display name or ID.
 * @param {string} reasonMessage Sanitized error summary.
 * @param {(() => void) | null} [onRetry] Optional in-place reload callback.
 * @returns {HTMLElement}
 */
export function buildSandboxErrorCard(documentObject, pluginLabel, reasonMessage, onRetry = null) {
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
    if (typeof onRetry === "function") {
        const actions = documentObject.createElement("div");
        actions.className = "plugin-sandbox-error-actions";
        const retryButton = documentObject.createElement("button");
        retryButton.type = "button";
        retryButton.className = "btn btn-primary btn-xs";
        retryButton.setAttribute("data-action", "retry-sandbox-plugin");
        retryButton.textContent = "Retry plugin";
        retryButton.addEventListener("click", (event) => {
            event.stopPropagation?.();
            retryButton.disabled = true;
            onRetry();
        });
        actions.appendChild(retryButton);
        card.appendChild(actions);
    }
    return card;
}

/**
 * Creates the host wrapper `<div>` and strictly sandboxed `<iframe>` element for one surface.
 * @param {Document} documentObject Host document.
 * @param {{
 *   csp: string,
 *   pluginId: string,
 *   slotId: string | null,
 *   surface: string,
 *   title: string,
 *   windowId: string | null,
 * }} spec Element metadata.
 * @returns {{ iframe: HTMLIFrameElement, wrapper: HTMLDivElement }}
 */
export function buildSandboxHostElements(documentObject, spec) {
    const { csp, pluginId, slotId, surface, title, windowId } = spec;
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
    iframe.setAttribute("data-sandbox-csp", csp);
    if (slotId !== null) {
        iframe.setAttribute("data-plugin-slot-id", slotId);
    }
    if (windowId !== null) {
        iframe.setAttribute("data-window-id", windowId);
    }
    iframe.setAttribute("title", title);
    if (surface === "background") {
        iframe.setAttribute("aria-hidden", "true");
        iframe.setAttribute("tabindex", "-1");
        iframe.hidden = true;
    }
    wrapper.appendChild(iframe);
    return { iframe, wrapper };
}

/**
 * Verifies whether a mounted sandbox iframe is currently visible, active, and eligible to focus.
 * @param {Document | null | undefined} documentObject Host document.
 * @param {HTMLIFrameElement | null | undefined} iframe Target sandbox iframe.
 * @param {(() => boolean) | null} [isModalOpen] Optional host modal check.
 * @returns {boolean}
 */
export function canAcceptSandboxFocus(documentObject, iframe, isModalOpen = null) {
    if (!iframe || iframe.hidden || !iframe.parentNode) {
        return false;
    }
    if (typeof isModalOpen === "function" && isModalOpen()) {
        return false;
    }
    if (hasHiddenOrInertAncestor(iframe)) {
        return false;
    }
    const activeElement = documentObject?.activeElement ?? null;
    if (documentObject?.body) {
        if (activeElement !== iframe) {
            return false;
        }
    } else if (activeElement !== null && activeElement !== iframe) {
        return false;
    }
    const hostWindow =
        typeof iframe.closest === "function"
            ? /** @type {HTMLElement | null} */ (iframe.closest(".tile-window"))
            : null;
    if (
        hostWindow !== null &&
        (hostWindow.hidden ||
            hostWindow.classList?.contains?.("is-hidden-tile") ||
            hostWindow.getAttribute?.("aria-hidden") === "true" ||
            Boolean(/** @type {{ inert?: boolean }} */ (hostWindow).inert))
    ) {
        return false;
    }
    return true;
}

/**
 * Validates and normalizes an untrusted keyboard shortcut payload forwarded from a sandbox iframe.
 * @param {any} rawPayload Untrusted `sandbox:shortcut` payload.
 * @returns {SandboxShortcutPayload | null}
 */
export function normalizeSandboxShortcutPayload(rawPayload) {
    if (!rawPayload || typeof rawPayload !== "object" || typeof rawPayload.key !== "string") {
        return null;
    }
    const key = rawPayload.key.slice(0, 24);
    const code = typeof rawPayload.code === "string" ? rawPayload.code.slice(0, 32) : "";
    const altKey = Boolean(rawPayload.altKey);
    const shiftKey = Boolean(rawPayload.shiftKey);
    if (Boolean(rawPayload.ctrlKey) || Boolean(rawPayload.metaKey)) {
        return null;
    }
    if (key === "Escape") {
        return {
            altKey: false,
            code: code || "Escape",
            ctrlKey: false,
            key,
            metaKey: false,
            shiftKey: false,
        };
    }
    return altKey ? { altKey: true, code, ctrlKey: false, key, metaKey: false, shiftKey } : null;
}

/**
 * Returns `rawMs` when it is a finite positive number, otherwise `fallbackMs`.
 * @param {unknown} rawMs Candidate timeout in milliseconds.
 * @param {number} fallbackMs Default timeout in milliseconds.
 * @returns {number}
 */
export function resolvePositiveMs(rawMs, fallbackMs) {
    return typeof rawMs === "number" && Number.isFinite(rawMs) && rawMs > 0 ? rawMs : fallbackMs;
}

/**
 * Clamps and normalizes an untrusted plugin error message for safe host display and logging.
 * @param {unknown} rawMessage Untrusted error text.
 * @param {string} fallbackMessage Default fallback text.
 * @returns {string}
 */
export function sanitizeHostPluginErrorMessage(rawMessage, fallbackMessage) {
    const fallback =
        typeof fallbackMessage === "string" && fallbackMessage.length > 0
            ? fallbackMessage
            : "External plugin encountered an unhandled error.";
    if (typeof rawMessage !== "string") {
        return fallback;
    }
    const normalized = rawMessage.slice(0, MAX_PLUGIN_ERROR_CHARS * 4).replace(/[\r\n\t]+/g, " ").trim();
    if (normalized.length === 0) {
        return fallback;
    }
    return normalized.length > MAX_PLUGIN_ERROR_CHARS
        ? normalized.slice(0, MAX_PLUGIN_ERROR_CHARS)
        : normalized;
}

function buildSandboxHeaderActionButtons(documentObject, actions, onTrigger) {
    if (!Array.isArray(actions) || actions.length === 0) {
        return [];
    }
    /** @type {HTMLElement[]} */
    const elements = [];
    for (const action of actions) {
        if (!action || typeof action !== "object" || typeof action.id !== "string") {
            continue;
        }
        const button = documentObject.createElement("button");
        button.type = "button";
        button.className = "tile-win-btn tile-win-plugin-action";
        button.setAttribute("data-header-action-id", action.id);
        const accessibleLabel = action.title || action.label || action.id;
        button.title = accessibleLabel;
        button.setAttribute("aria-label", accessibleLabel);
        if (typeof action.pressed === "boolean") {
            button.setAttribute("aria-pressed", String(action.pressed));
        }
        if (typeof action.icon === "string" && action.icon.length > 0) {
            button.appendChild(createShellIcon(documentObject, action.icon, "ui-icon-xs"));
        }
        if (typeof action.label === "string" && action.label.length > 0) {
            const labelEl = documentObject.createElement("span");
            labelEl.textContent = action.label;
            button.appendChild(labelEl);
        }
        const actionId = action.id;
        button.addEventListener("click", (event) => {
            event.stopPropagation();
            onTrigger(actionId);
        });
        elements.push(button);
    }
    return elements;
}

function extractPersistedDrawerStatePatch(payload) {
    const rawState = payload?.state;
    if (!rawState || typeof rawState !== "object") {
        return null;
    }
    const availability =
        payload?.availability && typeof payload.availability === "object"
            ? payload.availability
            : null;
    /** @type {Record<string, unknown>} */
    const patch = {};
    for (const [side, boolKey] of DRAWER_PERSISTED_OPEN_KEYS) {
        if (availability && !availability[side]) {
            continue;
        }
        if (typeof rawState[boolKey] === "boolean") {
            patch[boolKey] = rawState[boolKey];
        }
    }
    for (const idKey of ["activeLeftViewId", "activeRightViewId", "activeBottomViewId"]) {
        const rawValue = rawState[idKey];
        if (rawValue === null) {
            patch[idKey] = null;
        } else if (typeof rawValue === "string") {
            const sanitized = rawValue.replace(DRAWER_VIEW_ID_CONTROL_CHARS_PATTERN, "").trim();
            patch[idKey] =
                sanitized.length === 0
                    ? null
                    : sanitized.length > MAX_DRAWER_VIEW_ID_CHARS
                      ? sanitized.slice(0, MAX_DRAWER_VIEW_ID_CHARS)
                      : sanitized;
        }
    }
    for (const [sizeKey, minimumPx, maximumPx] of DRAWER_PERSISTED_SIZE_BOUNDS) {
        if (typeof rawState[sizeKey] === "number" && Number.isFinite(rawState[sizeKey])) {
            patch[sizeKey] = Math.min(maximumPx, Math.max(minimumPx, Math.round(rawState[sizeKey])));
        }
    }
    return Object.keys(patch).length > 0 ? patch : null;
}

function normalizeResyncEnvelope(envelope) {
    if (envelope && typeof envelope === "object" && envelope.event?.type === "resync_required") {
        return envelope;
    }
    const rawRecord = /** @type {Record<string, any>} */ (
        envelope && typeof envelope === "object" ? envelope : {}
    );
    const reason =
        typeof rawRecord.reason === "string"
            ? rawRecord.reason
            : typeof rawRecord.event?.reason === "string"
              ? rawRecord.event.reason
              : "resync_required";
    return {
        event: { reason, type: "resync_required" },
        seq: Number.isFinite(rawRecord.seq) ? rawRecord.seq : 0,
        source: typeof rawRecord.source === "string" ? rawRecord.source : "core",
        vaultEpoch: Number.isFinite(rawRecord.vaultEpoch) ? rawRecord.vaultEpoch : 0,
    };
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
    /** @type {Map<string, SandboxedIframeMountHandle>} */
    const windowHandlesById = new Map();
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
                    const {
                        container,
                        launchParams = null,
                        restoredState = null,
                        windowId,
                        windowShell,
                        workspaceId,
                    } = windowContext;
                    const initialDrawerState =
                        context.workspaceStore?.getWindow?.(windowId)?.drawerState ?? null;
                    /** @type {(() => void) | null} */
                    let disposeClipboardTarget = null;
                    /** @type {unknown} */
                    let latestCapturedCloseState = null;
                    const clearClipboardTarget = () => {
                        if (disposeClipboardTarget !== null) {
                            const release = disposeClipboardTarget;
                            disposeClipboardTarget = null;
                            release();
                        }
                    };
                    const mounted = mountSlotFrame(container, "window", slot.id, {
                        initialDrawerState,
                        launchParams,
                        onFocusFromSandbox: () => context.focusWindowFromSandbox?.(windowId),
                        onIframeReplaced: (nextIframe) =>
                            context.registerWindowIframe?.(windowId, nextIframe),
                        onTransferCancel: (payload) =>
                            context.dataTransferBridge?.cancelExternalDrag(windowId, payload),
                        onTransferChannelClosed: () =>
                            context.dataTransferBridge?.handleExternalWindowDisconnected(windowId),
                        onTransferEnd: (payload) =>
                            context.dataTransferBridge?.finishExternalDrag(windowId, payload),
                        onTransferMove: (payload) =>
                            context.dataTransferBridge?.updateExternalDragMove(windowId, payload),
                        restoredState,
                        title: slot.title || plugin.name || plugin.id,
                        windowId,
                        windowShellCallbacks: {
                            close: () => windowShell.close(),
                            focus: () => windowShell.focus(),
                            getMetrics: () => windowShell.getMetrics(),
                            setCapturedCloseState: (capturedState) => {
                                latestCapturedCloseState = capturedState;
                            },
                            setClipboardTargetConfig: (config) => {
                                clearClipboardTarget();
                                if (
                                    !config?.active ||
                                    typeof windowShell?.registerClipboardTarget !== "function"
                                ) {
                                    return;
                                }
                                const perms = resolvePluginEventPermissions(plugin);
                                const isCorePlugin = plugin?.origin === "core";
                                const canRead =
                                    perms.permissions.has("clipboard:read") &&
                                    (isCorePlugin || perms.approvedHost.has("clipboard:read"));
                                const canWrite =
                                    perms.permissions.has("clipboard:write") &&
                                    (isCorePlugin || perms.approvedHost.has("clipboard:write"));
                                disposeClipboardTarget = windowShell.registerClipboardTarget({
                                    accepts: Array.isArray(config.accepts) ? config.accepts : [],
                                    onCopy:
                                        config.hasCopy && canWrite
                                            ? () => mounted.handle.requestClipboardTarget("copy", {})
                                            : undefined,
                                    onCut:
                                        config.hasCut && canWrite
                                            ? () => mounted.handle.requestClipboardTarget("cut", {})
                                            : undefined,
                                    onPaste:
                                        config.hasPaste && canRead
                                            ? (payload, surfaceContext) =>
                                                  mounted.handle.requestClipboardTarget("paste", {
                                                      payload,
                                                      surfaceContext,
                                                  })
                                            : undefined,
                                    onProbe:
                                        config.hasProbe && canRead
                                            ? (info, surfaceContext) =>
                                                  mounted.handle.requestClipboardTarget("probe", {
                                                      info,
                                                      surfaceContext,
                                                  })
                                            : undefined,
                                    priority: config.priority,
                                });
                            },
                            setDirty: (dirty) => windowShell.setDirty(dirty),
                            setDropTargetConfig: (config) =>
                                context.dataTransferBridge?.setExternalDropTargetConfig(
                                    windowId,
                                    config
                                ),
                            setHeaderActions: (actions) => {
                                const buttons = buildSandboxHeaderActionButtons(
                                    documentObject,
                                    actions,
                                    (actionId) =>
                                        mounted.handle.sendEvent("window:header-action", {
                                            id: actionId,
                                        })
                                );
                                windowShell.setHeaderActions(buttons);
                            },
                            setHeaderBadge: (text, tone) =>
                                windowShell.setHeaderBadge(text, /** @type {any} */ (tone)),
                            setIcon: (iconName) => windowShell.setIcon(iconName),
                            setSubtitle: (subtitle) => windowShell.setSubtitle(subtitle),
                            setTitle: (nextTitle) => windowShell.setTitle(nextTitle),
                            startTransferDrag: (payload) =>
                                context.dataTransferBridge?.beginExternalDrag(windowId, payload) ?? {
                                    reason: "Cross-window transfer drag is unavailable.",
                                    sessionId: null,
                                },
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
                                    onCommand: (command) =>
                                        mounted.handle.sendEvent("window:drawer-command", command),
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
                                const persistedPatch = extractPersistedDrawerStatePatch(payload);
                                if (persistedPatch !== null) {
                                    context.workspaceStore?.updateWindowDrawerState?.(
                                        windowId,
                                        persistedPatch,
                                        payload.shellToggle === true
                                            ? { recordLastDrawerOpenState: true }
                                            : undefined
                                    );
                                }
                            },
                        },
                        workspaceId,
                    });
                    windowHandlesById.set(windowId, mounted.handle);
                    const unsubscribeBeforeClose =
                        typeof windowShell?.onBeforeClose === "function"
                            ? windowShell.onBeforeClose(async () => {
                                  const allowed = await mounted.handle.requestBeforeClose();
                                  if (!allowed) {
                                      return false;
                                  }
                                  if (typeof mounted.handle.requestCaptureCloseState === "function") {
                                      latestCapturedCloseState =
                                          await mounted.handle.requestCaptureCloseState();
                                  }
                                  return true;
                              })
                            : () => {};
                    const unsubscribeCaptureCloseState =
                        typeof windowShell?.onCaptureCloseState === "function"
                            ? windowShell.onCaptureCloseState(() => latestCapturedCloseState)
                            : () => {};
                    const unsubscribeExternalDrop =
                        typeof windowShell?.onExternalFileDrop === "function"
                            ? windowShell.onExternalFileDrop((dropEvent) =>
                                  mounted.handle.sendEvent("window:external-file-drop", dropEvent)
                              )
                            : () => {};
                    const unregisterExternalTransferBridge =
                        typeof context.dataTransferBridge?.registerExternalWindow === "function"
                            ? context.dataTransferBridge.registerExternalWindow(windowId, {
                                  getIframeElement: () => mounted.handle.element,
                                  notifyComplete: (sessionId, result) =>
                                      mounted.handle.sendEvent("window:transfer-complete", {
                                          result,
                                          sessionId,
                                      }),
                                  notifyLeave: (sessionId) =>
                                      mounted.handle.sendEvent("window:transfer-leave", {
                                          sessionId,
                                      }),
                                  requestDrop: (sessionId, transfer, timeoutMs) =>
                                      mounted.handle.requestTransferDrop(
                                          sessionId,
                                          transfer,
                                          timeoutMs
                                      ),
                                  requestOver: (sessionId, offer, timeoutMs) =>
                                      mounted.handle.requestTransferOver(
                                          sessionId,
                                          offer,
                                          timeoutMs
                                      ),
                              })
                            : () => {};
                    context.registerWindowIframe?.(windowId, mounted.handle.element);
                    return () => {
                        windowHandlesById.delete(windowId);
                        clearClipboardTarget();
                        unregisterExternalTransferBridge();
                        unsubscribeBeforeClose();
                        unsubscribeCaptureCloseState();
                        unsubscribeExternalDrop();
                        windowShell?.setHeaderActions?.([]);
                        return mounted.disposeAsync();
                    };
                },
                onOpenEntity(payload) {
                    windowHandlesById.get(payload.windowId)?.sendEvent("shell:open-entity", payload);
                },
                onOpenLink(payload) {
                    windowHandlesById.get(payload.windowId)?.sendEvent("shell:open-link", payload);
                },
                onOpenVaultFile(payload) {
                    windowHandlesById
                        .get(payload.windowId)
                        ?.sendEvent("shell:open-vault-file", payload);
                },
                order: slot.order,
                placement: slot.placement === "none" ? "none" : "top",
                title: slot.title || plugin.name || plugin.id,
                windowMode: slot.windowMode === "single" ? "single" : "multi",
            });
        } else if (slot.region === "settings") {
            hasMountableUiSlot = true;
            /** @type {ReturnType<typeof mountSlotFrame> | null} */
            let mountedSlot = null;
            const scopedSettingsId =
                plugin.origin !== "core" && !slot.id.startsWith(`${plugin.id}:`)
                    ? `${plugin.id}:${slot.id}`
                    : slot.id;
            shellApi.registerSettingsSection({
                id: scopedSettingsId,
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

function sanitizeClassSuffix(surface) {
    return String(surface ?? "window")
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, "-");
}
