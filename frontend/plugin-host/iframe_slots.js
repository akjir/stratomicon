// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * External plugin manifest `uiSlots` registration, sandbox host DOM/observer wiring, focus and
 * shortcut guards, header action synthesis, and drawer persistence mirroring.
 */

import { hasHiddenOrInertAncestor } from "../shared/dom.js";
import { createShellIcon } from "../shared/icons.js";
import { createPluginLogApi, isPluginActive } from "./helpers.js";
import {
    buildThemePayload,
    evictPluginAssetCaches,
    trimPluginAssetCaches,
} from "./iframe_assets.js";
import { filterCoreEventForPlugin } from "./iframe_rpc.js";
import { resolvePluginEventPermissions } from "./iframe_rpc_methods.js";
import {
    createScopedPluginFilesApi,
    createScopedPluginSecretsApi,
    createScopedPluginSettingsApi,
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
 * }) => SandboxedIframeMountHandle & { getCapturedCloseState?: () => unknown, requestCaptureCloseState?: (timeoutMs?: number) => Promise<unknown> }} mountIframe Sandboxed iframe mount function.
 * @param {HostWindowTypeRegistrar | null} [registerWindowType] Optional host-internal window type registrar.
 * @returns {{ dispose: () => void, getSandboxDiagnostics: () => PluginSandboxDiagnostics, handles: Set<SandboxedIframeMountHandle>, trimMemory: () => void }}
 */
export function activateSandboxedExternalPluginWithMount(
    context,
    plugin,
    createShellApiForPlugin,
    registrationDisposers,
    abortController,
    isContextAlive,
    mountIframe,
    registerWindowType = null
) {
    const { documentObject, globalObject, on, state } = context;
    const shellApi = createShellApiForPlugin(plugin, registrationDisposers, abortController.signal);
    const getLivePluginDescriptor = () => state.pluginDescriptors.get(plugin.id) ?? null;
    const scopedTransport = createScopedPluginTransport(
        state.transport,
        plugin,
        getLivePluginDescriptor
    );
    const scopedSettings = createScopedPluginSettingsApi(scopedTransport, plugin, {
        getVaultEpoch: () => state.activeVaultEpoch,
        onShellEvent: typeof on === "function" ? on : null,
        signal: abortController.signal,
    });
    const scopedFiles = createScopedPluginFilesApi(scopedTransport, plugin, {
        globalObject,
        signal: abortController.signal,
    });
    const scopedLog = createPluginLogApi(scopedTransport, plugin.id);
    const scopedState = context.sessionStateController
        ? context.sessionStateController.createPluginStateApi(
              plugin,
              registrationDisposers,
              isContextAlive
          )
        : null;
    const scopedSecrets = createScopedPluginSecretsApi(
        state.transport,
        plugin,
        getLivePluginDescriptor
    );
    const scopedSystemFs = createScopedPluginSystemFsApi(
        state.transport,
        plugin,
        getLivePluginDescriptor
    );

    /** @type {Map<string, { rawRevoke: Function, rawSystemFile: unknown, revoke: () => void }>} */
    const systemFileGrantByWindowId = new Map();
    const invokeSystemFileRevoke = (rawSystemFile) => {
        if (typeof rawSystemFile?.revoke !== "function") {
            return;
        }
        try {
            void Promise.resolve(rawSystemFile.revoke()).catch(() => {});
        } catch {
            // Isolate system file grant revocation errors.
        }
    };
    const revokeSystemFilesForWindow = (windowId) => {
        const grant = systemFileGrantByWindowId.get(windowId);
        if (!grant) {
            return;
        }
        systemFileGrantByWindowId.delete(windowId);
        try {
            grant.revoke();
        } catch {
            // Isolate system file grant revocation errors on window unmount.
        }
    };
    const revokeAllSystemFiles = () => {
        for (const windowId of [...systemFileGrantByWindowId.keys()]) {
            revokeSystemFilesForWindow(windowId);
        }
    };
    const trackSystemFileRevoker = (windowId, rawSystemFile) => {
        if (typeof rawSystemFile?.revoke !== "function") {
            return;
        }
        const existing = systemFileGrantByWindowId.get(windowId);
        if (
            existing !== undefined &&
            (existing.rawSystemFile === rawSystemFile ||
                existing.rawRevoke === rawSystemFile.revoke)
        ) {
            return;
        }
        if (existing !== undefined) {
            revokeSystemFilesForWindow(windowId);
        }
        systemFileGrantByWindowId.set(windowId, {
            rawRevoke: rawSystemFile.revoke,
            rawSystemFile,
            revoke: () => invokeSystemFileRevoke(rawSystemFile),
        });
    };

    /** @type {Set<SandboxedIframeMountHandle>} */
    const activeHandles = new Set();
    /** @type {Set<SandboxedIframeMountHandle>} */
    const unmountingHandles = new Set();
    const uiSlots = Array.isArray(plugin.uiSlots) ? plugin.uiSlots : [];
    const windowSlots = uiSlots.filter((slot) => slot?.region === "window");
    const primaryWindowTypeId = windowSlots[0] ? `${plugin.id}:${windowSlots[0].id}` : null;
    let nextFrameSeq = 0;
    let focusClock = 0;
    const nextFocusTimestamp = () => {
        focusClock = Math.max(Date.now(), focusClock + 1);
        return focusClock;
    };
    /** @type {Map<string, { frameId: string, handle: SandboxedIframeMountHandle, lastFocusedAtMs: number, slotTypeId: string }>} */
    const windowHandlesById = new Map();
    /** @type {Map<string, (eventName: string, payload?: unknown) => boolean>} */
    const frameSendersById = new Map();
    const sharedClipboardActionState = { activeCount: 0, owners: new Map() };
    const dispatchCoordinatedCommand = (entry, actionContext) => {
        const eventPayload =
            actionContext !== null && actionContext !== undefined
                ? { commandId: entry.commandId, context: actionContext }
                : { commandId: entry.commandId };
        const targetTypeId = entry.targetWindowTypeId ?? null;
        const matchesType = (winEntry) =>
            targetTypeId === null || winEntry.slotTypeId === targetTypeId;
        const focusedWindowId =
            context.workspaceStore?.getActiveWorkspace?.()?.focusedWindowId ??
            (typeof shellApi.getFocusedWindowId === "function"
                ? shellApi.getFocusedWindowId()
                : null);

        const pickBestMatchingWindow = () => {
            if (typeof focusedWindowId === "string" && focusedWindowId.length > 0) {
                const focusedEntry = windowHandlesById.get(focusedWindowId);
                if (focusedEntry && matchesType(focusedEntry)) {
                    return { entry: focusedEntry, windowId: focusedWindowId };
                }
            }
            /** @type {{ entry: { frameId: string, handle: SandboxedIframeMountHandle, lastFocusedAtMs: number, slotTypeId: string }, windowId: string } | null} */
            let best = null;
            for (const [winId, winEntry] of windowHandlesById.entries()) {
                if (!matchesType(winEntry)) {
                    continue;
                }
                if (best === null || winEntry.lastFocusedAtMs > best.entry.lastFocusedAtMs) {
                    best = { entry: winEntry, windowId: winId };
                }
            }
            return best;
        };

        if (entry.routing === "spawn_or_focus") {
            const existing = pickBestMatchingWindow();
            if (existing !== null) {
                if (typeof context.focusWindowById === "function") {
                    context.focusWindowById(existing.windowId);
                } else if (typeof shellApi.focusWindow === "function") {
                    shellApi.focusWindow(existing.windowId);
                }
                existing.entry.lastFocusedAtMs = nextFocusTimestamp();
                existing.entry.handle.sendEvent("shell:command-run", eventPayload);
                return;
            }
            const spawnTypeId = targetTypeId ?? primaryWindowTypeId;
            if (spawnTypeId === null) {
                return;
            }
            /** @type {string | null} */
            let spawnedWindowId = null;
            if (typeof context.spawnWindowByType === "function") {
                const record = context.spawnWindowByType(spawnTypeId);
                spawnedWindowId = record?.windowId ?? null;
            } else if (typeof shellApi.spawnWindow === "function") {
                const result = shellApi.spawnWindow(spawnTypeId);
                spawnedWindowId = typeof result === "string" && result.length > 0 ? result : null;
            }
            if (spawnedWindowId !== null) {
                const spawnedEntry = windowHandlesById.get(spawnedWindowId);
                if (spawnedEntry) {
                    spawnedEntry.lastFocusedAtMs = nextFocusTimestamp();
                    spawnedEntry.handle.sendEvent("shell:command-run", eventPayload);
                }
            }
            return;
        }

        const targetWindow = pickBestMatchingWindow();
        if (targetWindow !== null) {
            targetWindow.entry.handle.sendEvent("shell:command-run", eventPayload);
            return;
        }
        if (targetTypeId === null) {
            for (const holderFrameId of entry.holders) {
                const sender = frameSendersById.get(holderFrameId);
                if (typeof sender === "function") {
                    sender("shell:command-run", eventPayload);
                    return;
                }
            }
        }
    };
    const sharedCommandState = {
        activeCount: 0,
        dispatchCommand: dispatchCoordinatedCommand,
        entries: new Map(),
        frameSendersById,
        windowHandlesById,
    };
    const sharedModalState = { activeCount: 0 };
    if (typeof on === "function") {
        const stopFocusWatch = on("window:focused", (payload) => {
            const focusedId = typeof payload?.windowId === "string" ? payload.windowId : "";
            const focusedEntry = focusedId.length > 0 ? windowHandlesById.get(focusedId) : null;
            if (focusedEntry) {
                focusedEntry.lastFocusedAtMs = nextFocusTimestamp();
            }
        });
        registrationDisposers.add(stopFocusWatch);
    }
    const isModalOpen = () =>
        Boolean(
            (typeof context.isModalOpen === "function" && context.isModalOpen()) ||
                (typeof shellApi?.isModalOpen === "function" && shellApi.isModalOpen())
        );

    const mountSlotFrame = (container, surface, slotId, extraOptions = {}) => {
        let capturedVaultEpoch = state.activeVaultEpoch;
        let epochLocked = state.vaultSnapshot !== null && state.vaultSnapshot !== undefined;
        /** @type {(() => void) | null} */
        let stopInitialVaultWatch = null;
        /** @type {SandboxedIframeMountHandle | null} */
        let handle = null;
        const frameId = `${plugin.id}:frame-${++nextFrameSeq}`;
        const boundWindowId =
            surface === "window" &&
            typeof extraOptions.windowId === "string" &&
            extraOptions.windowId.length > 0
                ? extraOptions.windowId
                : null;
        const isAuthorizedInteractiveForFrame = () => {
            if (!isContextAlive() || state.disposed || handle === null) {
                return false;
            }
            if (typeof handle.isDisposed === "function" && handle.isDisposed()) {
                return false;
            }
            const iframeElement = handle.element ?? null;
            if (
                !iframeElement ||
                iframeElement.hidden ||
                !iframeElement.parentNode ||
                hasHiddenOrInertAncestor(iframeElement)
            ) {
                return false;
            }
            if (surface === "settings") {
                const overlayModalOpen =
                    typeof context.overlayController?.isModalOpen === "function" &&
                    Boolean(context.overlayController.isModalOpen());
                if (overlayModalOpen) {
                    return false;
                }
                return (
                    typeof context.isPluginSettingsTabActive === "function" &&
                    Boolean(context.isPluginSettingsTabActive(plugin.id))
                );
            }
            if (isModalOpen()) {
                return false;
            }
            if (surface === "window") {
                if (boundWindowId === null) {
                    return false;
                }
                const winEntry = windowHandlesById.get(boundWindowId) ?? null;
                if (winEntry === null || winEntry.frameId !== frameId) {
                    return false;
                }
                const hostWindow =
                    typeof iframeElement.closest === "function"
                        ? /** @type {HTMLElement | null} */ (iframeElement.closest(".tile-window"))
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
                const focusedWindowId =
                    context.workspaceStore?.getActiveWorkspace?.()?.focusedWindowId ??
                    (typeof shellApi.getFocusedWindowId === "function"
                        ? shellApi.getFocusedWindowId()
                        : null);
                if (typeof focusedWindowId === "string" && focusedWindowId.length > 0) {
                    return focusedWindowId === boundWindowId;
                }
                if (context.getFocusedPluginId?.() !== plugin.id) {
                    return false;
                }
                if (windowHandlesById.size > 1) {
                    return (documentObject?.activeElement ?? null) === iframeElement;
                }
                return true;
            }
            if (surface === "top_bar") {
                return (documentObject?.activeElement ?? null) === iframeElement;
            }
            return false;
        };
        const sessionStateController = context.sessionStateController ?? null;
        const scopedWindowState =
            boundWindowId !== null && sessionStateController !== null
                ? {
                      /** @param {number | null} [expectedVaultEpoch] */
                      clear: (expectedVaultEpoch = null) =>
                          sessionStateController.clearWindowState(
                              plugin.id,
                              boundWindowId,
                              { expectedVaultEpoch }
                          ),
                      load: () =>
                          sessionStateController.loadWindowState(plugin.id, boundWindowId),
                      /**
                       * @param {unknown} data
                       * @param {{ expectedVaultEpoch?: number | null, immediate?: boolean, version?: number }} [saveOptions]
                       */
                      save: (data, saveOptions = {}) =>
                          sessionStateController.saveWindowState(
                              plugin.id,
                              boundWindowId,
                              { data, version: saveOptions?.version },
                              {
                                  expectedVaultEpoch: saveOptions?.expectedVaultEpoch ?? null,
                                  immediate: true,
                              }
                          ),
                  }
                : null;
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
            entryPath: extraOptions.entryPath ?? plugin.ui?.entry ?? null,
            fetchAssetText: context.fetchPluginAssetText,
            frameId,
            getHoverFocusEnabled: () => Boolean(state.windowHoverFocus),
            getPluginDescriptor: () => state.pluginDescriptors.get(plugin.id) ?? null,
            getVaultEpoch: () => capturedVaultEpoch,
            getWindowFocused: extraOptions.getWindowFocused ?? null,
            globalObject,
            initialDrawerState: extraOptions.initialDrawerState ?? null,
            isAlive: () => isContextAlive() && !state.disposed,
            isAuthorizedInteractive: isAuthorizedInteractiveForFrame,
            isCurrentEpoch,
            isModalOpen,
            isPluginActive: () => isPluginActive(state.pluginDescriptors.get(plugin.id)),
            isTraceEnabled:
                typeof (/** @type {any} */ (context).isTraceEnabled) === "function"
                    ? /** @type {any} */ (context).isTraceEnabled
                    : null,
            launchParams: sanitizeLaunchParamsForSandbox(extraOptions.launchParams ?? null),
            logDiagnostic:
                typeof (/** @type {any} */ (context).logDiagnostic) === "function"
                    ? /** @type {any} */ (context).logDiagnostic
                    : null,
            onBridgeDiagnostic: context.bridgeDiagnostics ?? null,
            onCustomShellEvent: (eventName, payload) => {
                for (const siblingHandle of activeHandles) {
                    siblingHandle.sendEvent("plugin:custom-event", { eventName, payload });
                }
            },
            onFocusFromSandbox: extraOptions.onFocusFromSandbox,
            onHoverFromSandbox: extraOptions.onHoverFromSandbox,
            onHoverLeaveFromSandbox: extraOptions.onHoverLeaveFromSandbox,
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
            scopedFiles,
            scopedLog,
            scopedSecrets,
            scopedSettings,
            scopedState,
            scopedSystemFs,
            scopedTransport,
            scopedWindowState,
            sharedClipboardActionState,
            sharedCommandState,
            sharedModalState,
            shellApi,
            slotId,
            stylesPath:
                extraOptions.stylesPath !== undefined
                    ? extraOptions.stylesPath
                    : (plugin.ui?.styles ?? null),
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
            frameId,
            handle,
        };
    };

    registerManifestSlotsInSandbox({
        activeHandles,
        context,
        documentObject,
        getLivePluginDescriptor,
        invokeSystemFileRevoke,
        mountSlotFrame,
        nextFocusTimestamp,
        plugin,
        primaryWindowTypeId,
        registerWindowType,
        registrationDisposers,
        revokeSystemFilesForWindow,
        shellApi,
        trackSystemFileRevoker,
        uiSlots,
        windowHandlesById,
    });

    const disposeAll = () => {
        revokeAllSystemFiles();
        for (const [registryKey, entry] of [...sharedCommandState.entries.entries()]) {
            sharedCommandState.entries.delete(registryKey);
            if (typeof entry.disposeHost === "function") {
                try {
                    entry.disposeHost();
                } catch {
                    // Isolate host command teardown errors on plugin unload.
                }
            }
        }
        sharedCommandState.activeCount = 0;
        windowHandlesById.clear();
        frameSendersById.clear();
        for (const handle of [...activeHandles]) {
            activeHandles.delete(handle);
            handle.dispose({ immediate: true });
        }
        for (const handle of [...unmountingHandles]) {
            unmountingHandles.delete(handle);
            handle.dispose({ immediate: true });
        }
        evictPluginAssetCaches(plugin.id);
    };
    const trimMemory = () => {
        trimPluginAssetCaches();
        for (const handle of [...activeHandles]) {
            try {
                handle.sendEvent("memory:trim", {});
            } catch {
                // Isolate individual sandbox memory trim dispatch errors.
            }
        }
    };
    const getSandboxDiagnostics = () => {
        const snapshotHandles = [...activeHandles].filter(
            (handle) => typeof handle?.isDisposed !== "function" || !handle.isDisposed()
        );
        const activeFrames = snapshotHandles.map((handle) =>
            typeof handle.getDiagnosticsMeta === "function"
                ? handle.getDiagnosticsMeta()
                : Object.freeze({
                      frameId: null,
                      initialized: Boolean(handle.isInitialized),
                      pluginId: plugin.id,
                      slotId: null,
                      surface: "unknown",
                      windowId: null,
                  })
        );
        const probeBlobCounts = async (timeoutMs) => {
            if (snapshotHandles.length === 0) {
                return {
                    mediaBlobUrls: 0,
                    moduleBlobUrls: 0,
                    thumbnailBlobUrls: 0,
                    thumbnailPoolEntries: 0,
                };
            }
            const results = await Promise.all(
                snapshotHandles.map((handle) =>
                    typeof handle.probeBlobCounts === "function"
                        ? handle.probeBlobCounts(timeoutMs).catch(() => ({
                              mediaBlobUrls: 0,
                              moduleBlobUrls: 0,
                              thumbnailBlobUrls: 0,
                              thumbnailPoolEntries: 0,
                          }))
                        : Promise.resolve({
                              mediaBlobUrls: 0,
                              moduleBlobUrls: 0,
                              thumbnailBlobUrls: 0,
                              thumbnailPoolEntries: 0,
                          })
                )
            );
            let mediaBlobUrls = 0;
            let moduleBlobUrls = 0;
            let thumbnailBlobUrls = 0;
            let thumbnailPoolEntries = 0;
            for (const item of results) {
                mediaBlobUrls += /** @type {any} */ (item).mediaBlobUrls ?? 0;
                moduleBlobUrls += item.moduleBlobUrls;
                thumbnailBlobUrls += item.thumbnailBlobUrls;
                thumbnailPoolEntries += item.thumbnailPoolEntries;
            }
            return { mediaBlobUrls, moduleBlobUrls, thumbnailBlobUrls, thumbnailPoolEntries };
        };
        return {
            activeFrames: Object.freeze(activeFrames),
            probeBlobCounts,
        };
    };
    registrationDisposers.add(disposeAll);
    return { dispose: disposeAll, getSandboxDiagnostics, handles: activeHandles, trimMemory };
}

/**
 * Attaches host shell event forwarders and a `ResizeObserver` to push theme, core event,
 * session state, and geometry updates to a mounted sandbox iframe.
 * @param {{
 *   container: HTMLElement,
 *   documentObject: Document,
 *   getPluginDescriptor?: (() => Record<string, any> | null | undefined) | null,
 *   getWindowFocused?: (() => boolean) | null,
 *   globalObject: Record<string, any>,
 *   hostCleanups: Array<() => void>,
 *   initialWindowFocused?: boolean,
 *   onShellEvent?: (eventName: string, handler: (payload?: any) => void) => () => void,
 *   plugin: Record<string, any>,
 *   requestStateFlush?: ((captureAll?: boolean) => Promise<void>) | null,
 *   sendEvent: (eventName: string, payload?: unknown) => boolean,
 *   setLastSentTheme: (theme: string) => void,
 *   surface?: string,
 *   windowId?: string | null,
 *   wrapper: HTMLElement,
 * }} args Bound host listeners and frame elements.
 */
export function attachSandboxHostObservers(args) {
    const {
        container,
        documentObject,
        getPluginDescriptor = null,
        getWindowFocused = null,
        globalObject,
        hostCleanups,
        initialWindowFocused = false,
        onShellEvent,
        plugin,
        requestStateFlush = null,
        sendEvent,
        setLastSentTheme,
        surface = "window",
        windowId = null,
        wrapper,
    } = args;
    const allowsSessionStateLifecycle = surface === "window" || surface === "background";
    let lastFocusedState =
        typeof getWindowFocused === "function"
            ? Boolean(getWindowFocused())
            : Boolean(initialWindowFocused);
    const resolveLivePlugin = () =>
        typeof getPluginDescriptor === "function" ? (getPluginDescriptor() ?? null) : plugin;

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
            ...(allowsSessionStateLifecycle
                ? [
                      onShellEvent("session-state:flush", (payload) => {
                          if (
                              typeof requestStateFlush === "function" &&
                              typeof payload?.registerBarrier === "function"
                          ) {
                              payload.registerBarrier(
                                  requestStateFlush(Boolean(payload?.captureAll))
                              );
                              return;
                          }
                          sendEvent("session-state:flush", {
                              captureAll: Boolean(payload?.captureAll),
                          });
                      }),
                      onShellEvent("session-state:reset", (payload) => {
                          sendEvent("session-state:reset", {
                              vaultEpoch: Number.isFinite(payload?.vaultEpoch)
                                  ? payload.vaultEpoch
                                  : null,
                          });
                      }),
                  ]
                : []),
            onShellEvent("clipboard:changed", (payload) => {
                const livePlugin = resolveLivePlugin();
                if (!livePlugin || !isPluginActive(/** @type {PluginDescriptor} */ (livePlugin))) {
                    return;
                }
                const perms = resolvePluginEventPermissions(livePlugin);
                const isCore = livePlugin.origin === "core";
                if (
                    perms.permissions.has("clipboard:read") &&
                    (isCore || perms.approvedHost.has("clipboard:read"))
                ) {
                    sendEvent("clipboard:changed", payload);
                }
            }),
            onShellEvent("clipboard:consumed", (payload) => {
                const livePlugin = resolveLivePlugin();
                if (
                    !livePlugin ||
                    !isPluginActive(/** @type {PluginDescriptor} */ (livePlugin)) ||
                    typeof livePlugin.id !== "string" ||
                    payload?.sourcePluginId !== livePlugin.id
                ) {
                    return;
                }
                const perms = resolvePluginEventPermissions(livePlugin);
                const isCore = livePlugin.origin === "core";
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
                if (
                    !livePlugin ||
                    !isPluginActive(/** @type {PluginDescriptor} */ (livePlugin)) ||
                    typeof livePlugin.id !== "string" ||
                    payload?.sourcePluginId !== livePlugin.id
                ) {
                    return;
                }
                const perms = resolvePluginEventPermissions(livePlugin);
                const isCore = livePlugin.origin === "core";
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
            }),
            ...(surface === "window" && typeof windowId === "string" && windowId.length > 0
                ? [
                      onShellEvent("window:focused", (payload) => {
                          const nextFocused =
                              typeof payload?.windowId === "string" && payload.windowId === windowId;
                          if (nextFocused !== lastFocusedState) {
                              lastFocusedState = nextFocused;
                              sendEvent("window:focus-state", { focused: nextFocused });
                          }
                      }),
                      onShellEvent("shell:hover-focus-changed", (payload) => {
                          sendEvent("window:hover-focus", { enabled: Boolean(payload?.enabled) });
                      }),
                  ]
                : [])
        );
    }

    if (surface === "window" && typeof container?.addEventListener === "function") {
        const handleTileVisibility = (event) => {
            const detail = /** @type {{ hidden?: unknown, visible?: unknown } | null} */ (
                /** @type {CustomEvent} */ (event)?.detail ?? null
            );
            const hidden =
                detail !== null && typeof detail.hidden === "boolean"
                    ? detail.hidden
                    : detail !== null && typeof detail.visible === "boolean"
                      ? !detail.visible
                      : false;
            sendEvent("window:tile-visibility", { hidden, visible: !hidden });
        };
        container.addEventListener("stratomicon:tile-visibility", handleTileVisibility);
        hostCleanups.push(() => {
            container.removeEventListener?.("stratomicon:tile-visibility", handleTileVisibility);
        });
    }

    const ResizeObserverCtor = globalObject?.ResizeObserver;
    if (typeof ResizeObserverCtor === "function") {
        try {
            let lastReportedWidth = -1;
            let lastReportedHeight = -1;
            let pendingWidth = -1;
            let pendingHeight = -1;
            /** @type {number | null} */
            let resizeRafId = null;
            let observerDisposed = false;
            const requestAnimationFrameFn =
                typeof globalObject?.requestAnimationFrame === "function"
                    ? globalObject.requestAnimationFrame.bind(globalObject)
                    : null;
            const cancelAnimationFrameFn =
                typeof globalObject?.cancelAnimationFrame === "function"
                    ? globalObject.cancelAnimationFrame.bind(globalObject)
                    : null;
            const flushResize = () => {
                resizeRafId = null;
                if (observerDisposed) {
                    return;
                }
                const width = pendingWidth;
                const height = pendingHeight;
                if (
                    (width <= 0 && height <= 0) ||
                    (width === lastReportedWidth && height === lastReportedHeight)
                ) {
                    return;
                }
                lastReportedWidth = width;
                lastReportedHeight = height;
                sendEvent("resize", { height, width });
            };
            const observer = new ResizeObserverCtor((entries) => {
                if (observerDisposed) {
                    return;
                }
                const first = entries?.[0];
                const width = Math.round(first?.contentRect?.width ?? container.clientWidth ?? 0);
                const height = Math.round(first?.contentRect?.height ?? container.clientHeight ?? 0);
                if (
                    (width <= 0 && height <= 0) ||
                    (resizeRafId === null &&
                        width === lastReportedWidth &&
                        height === lastReportedHeight)
                ) {
                    return;
                }
                pendingWidth = width;
                pendingHeight = height;
                if (requestAnimationFrameFn === null) {
                    flushResize();
                    return;
                }
                if (resizeRafId !== null) {
                    return;
                }
                let ranSynchronously = false;
                const frameId = requestAnimationFrameFn(() => {
                    ranSynchronously = true;
                    flushResize();
                });
                if (!ranSynchronously && !observerDisposed) {
                    resizeRafId = typeof frameId === "number" ? frameId : 0;
                }
            });
            observer.observe(wrapper);
            hostCleanups.push(() => {
                observerDisposed = true;
                if (resizeRafId !== null) {
                    const frameId = resizeRafId;
                    resizeRafId = null;
                    cancelAnimationFrameFn?.(frameId);
                }
                observer.disconnect();
            });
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
 * Verifies whether a mounted sandbox window iframe is visible, non-inert, and eligible to request
 * hover-to-focus without requiring the iframe to already own `document.activeElement`.
 * @param {Document | null | undefined} documentObject Host document.
 * @param {HTMLIFrameElement | null | undefined} iframe Target sandbox iframe.
 * @param {(() => boolean) | null} [isModalOpen] Optional host modal check.
 * @returns {boolean}
 */
export function canAcceptSandboxHover(documentObject, iframe, isModalOpen = null) {
    if (!iframe || iframe.hidden || !iframe.parentNode) {
        return false;
    }
    if (typeof isModalOpen === "function" && isModalOpen()) {
        return false;
    }
    if (typeof documentObject?.hasFocus === "function" && !documentObject.hasFocus()) {
        return false;
    }
    if (hasHiddenOrInertAncestor(iframe)) {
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
        getLivePluginDescriptor,
        invokeSystemFileRevoke,
        mountSlotFrame,
        nextFocusTimestamp,
        plugin,
        primaryWindowTypeId,
        registerWindowType,
        registrationDisposers,
        revokeSystemFilesForWindow,
        shellApi,
        trackSystemFileRevoker,
        uiSlots,
        windowHandlesById,
    } = args;
    const hasLiveClipboardPermission = (permission) => {
        const livePlugin = getLivePluginDescriptor();
        if (!livePlugin || !isPluginActive(livePlugin)) {
            return false;
        }
        const perms = resolvePluginEventPermissions(livePlugin);
        const isCorePlugin = livePlugin.origin === "core";
        return (
            perms.permissions.has(permission) &&
            (isCorePlugin || perms.approvedHost.has(permission))
        );
    };
    let hasMountableUiSlot = false;

    for (const slot of uiSlots) {
        if (!slot || typeof slot.region !== "string" || typeof slot.id !== "string") {
            continue;
        }
        const slotEntryPath =
            typeof slot.entry === "string" && slot.entry.trim().length > 0
                ? slot.entry.trim()
                : (plugin.ui?.entry ?? null);
        const slotStylesPath =
            typeof slot.styles === "string" && slot.styles.trim().length > 0
                ? slot.styles.trim()
                : (plugin.ui?.styles ?? null);

        if (slot.region === "window") {
            hasMountableUiSlot = true;
            const fullTypeId = `${plugin.id}:${slot.id}`;
            const placement = slot.placement === "none" ? "none" : "top";
            const windowCallbacks = {
                mount(windowContext) {
                    const {
                        container,
                        launchParams = null,
                        restoredState = null,
                        windowId,
                        windowShell,
                        workspaceId,
                    } = windowContext;
                    if (launchParams && typeof launchParams === "object" && "systemFile" in launchParams) {
                        trackSystemFileRevoker(windowId, launchParams.systemFile);
                    }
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
                        entryPath: slotEntryPath,
                        getWindowFocused: () =>
                            context.workspaceStore?.getActiveWorkspace?.()?.focusedWindowId ===
                            windowId,
                        initialDrawerState,
                        launchParams,
                        onFocusFromSandbox: () => {
                            const winEntry = windowHandlesById.get(windowId);
                            if (winEntry) {
                                winEntry.lastFocusedAtMs = nextFocusTimestamp();
                            }
                            context.focusWindowFromSandbox?.(windowId);
                        },
                        onHoverFromSandbox: (pointerDetail) =>
                            context.hoverWindowFromSandbox?.(windowId, pointerDetail),
                        onHoverLeaveFromSandbox: () => context.cancelHoverFromSandbox?.(windowId),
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
                        stylesPath: slotStylesPath,
                        title: slot.title || plugin.name || plugin.id,
                        windowId,
                        windowShellCallbacks: {
                            close: () => windowShell.close(),
                            exitPresentationMode: () => windowShell.exitPresentationMode?.(),
                            focus: () => windowShell.focus(),
                            getMetrics: () => windowShell.getMetrics(),
                            getPresentationMode: () =>
                                windowShell.getPresentationMode?.() ?? "normal",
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
                                const canRead = hasLiveClipboardPermission("clipboard:read");
                                const canWrite = hasLiveClipboardPermission("clipboard:write");
                                disposeClipboardTarget = windowShell.registerClipboardTarget({
                                    accepts: Array.isArray(config.accepts) ? config.accepts : [],
                                    onCopy:
                                        config.hasCopy && canWrite
                                            ? () => {
                                                  if (!hasLiveClipboardPermission("clipboard:write")) {
                                                      return Promise.resolve(null);
                                                  }
                                                  return mounted.handle.requestClipboardTarget(
                                                      "copy",
                                                      {}
                                                  );
                                              }
                                            : undefined,
                                    onCut:
                                        config.hasCut && canWrite
                                            ? () => {
                                                  if (!hasLiveClipboardPermission("clipboard:write")) {
                                                      return Promise.resolve(null);
                                                  }
                                                  return mounted.handle.requestClipboardTarget(
                                                      "cut",
                                                      {}
                                                  );
                                              }
                                            : undefined,
                                    onPaste:
                                        config.hasPaste && canRead
                                            ? (payload, surfaceContext) => {
                                                  if (!hasLiveClipboardPermission("clipboard:read")) {
                                                      return Promise.resolve({
                                                          accepted: false,
                                                          consumeCut: false,
                                                          effect: "none",
                                                          message: null,
                                                      });
                                                  }
                                                  return mounted.handle.requestClipboardTarget(
                                                      "paste",
                                                      {
                                                          payload,
                                                          surfaceContext,
                                                      }
                                                  );
                                              }
                                            : undefined,
                                    onProbe:
                                        config.hasProbe && canRead
                                            ? (info, surfaceContext) => {
                                                  if (!hasLiveClipboardPermission("clipboard:read")) {
                                                      return Promise.resolve(false);
                                                  }
                                                  return mounted.handle.requestClipboardTarget(
                                                      "probe",
                                                      {
                                                          info,
                                                          surfaceContext,
                                                      }
                                                  );
                                              }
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
                            setPresentationMode: (mode) =>
                                windowShell.setPresentationMode?.(mode) ??
                                Promise.resolve("normal"),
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
                    windowHandlesById.set(windowId, {
                        frameId: mounted.frameId,
                        handle: mounted.handle,
                        lastFocusedAtMs: nextFocusTimestamp(),
                        slotTypeId: fullTypeId,
                    });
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
                            ? windowShell.onExternalFileDrop((dropEvent) => {
                                  let deliveredEvent = dropEvent;
                                  if (
                                      dropEvent !== null &&
                                      typeof dropEvent === "object" &&
                                      Number.isFinite(dropEvent.clientX) &&
                                      Number.isFinite(dropEvent.clientY)
                                  ) {
                                      const iframeRect =
                                          mounted.handle.element?.getBoundingClientRect?.() ?? null;
                                      if (
                                          iframeRect !== null &&
                                          Number.isFinite(iframeRect.left) &&
                                          Number.isFinite(iframeRect.top)
                                      ) {
                                          deliveredEvent = Object.freeze({
                                              ...dropEvent,
                                              localX: dropEvent.clientX - iframeRect.left,
                                              localY: dropEvent.clientY - iframeRect.top,
                                          });
                                      }
                                  }
                                  mounted.handle.sendEvent(
                                      "window:external-file-drop",
                                      deliveredEvent
                                  );
                              })
                            : () => {};
                    const unsubscribePresentationMode =
                        typeof windowShell?.onPresentationModeChange === "function"
                            ? windowShell.onPresentationModeChange(
                                  (detail) =>
                                      mounted.handle.sendEvent("window:presentation-mode", detail),
                                  { suppressShellExitControl: false }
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
                        revokeSystemFilesForWindow(windowId);
                        clearClipboardTarget();
                        unregisterExternalTransferBridge();
                        unsubscribeBeforeClose();
                        unsubscribeCaptureCloseState();
                        unsubscribeExternalDrop();
                        unsubscribePresentationMode();
                        windowShell?.setHeaderActions?.([]);
                        return mounted.disposeAsync();
                    };
                },
                onOpenEntity(payload) {
                    if (typeof payload?.windowId === "string") {
                        revokeSystemFilesForWindow(payload.windowId);
                    }
                    windowHandlesById
                        .get(payload.windowId)
                        ?.handle.sendEvent("shell:open-entity", payload);
                },
                onOpenLink(payload) {
                    if (typeof payload?.windowId === "string") {
                        revokeSystemFilesForWindow(payload.windowId);
                    }
                    windowHandlesById
                        .get(payload.windowId)
                        ?.handle.sendEvent("shell:open-link", payload);
                },
                onOpenSystemFile(payload) {
                    const targetWindowId =
                        typeof payload?.windowId === "string" ? payload.windowId : "";
                    const targetEntry =
                        targetWindowId.length > 0
                            ? (windowHandlesById.get(targetWindowId) ?? null)
                            : null;
                    if (targetEntry === null) {
                        invokeSystemFileRevoke(payload?.systemFile);
                        return;
                    }
                    trackSystemFileRevoker(targetWindowId, payload.systemFile);
                    const delivered = targetEntry.handle.sendEvent(
                        "shell:open-system-file",
                        sanitizeOpenSystemFilePayload(payload)
                    );
                    if (!delivered) {
                        revokeSystemFilesForWindow(targetWindowId);
                    }
                },
                onOpenVaultFile(payload) {
                    if (typeof payload?.windowId === "string") {
                        revokeSystemFilesForWindow(payload.windowId);
                    }
                    windowHandlesById
                        .get(payload.windowId)
                        ?.handle.sendEvent("shell:open-vault-file", payload);
                },
            };

            if (typeof registerWindowType === "function") {
                const disposeType = registerWindowType({
                    capabilities: Array.isArray(slot.capabilities) ? slot.capabilities : [],
                    default: Boolean(slot.default),
                    description: plugin.description || plugin.name || plugin.id,
                    icon: slot.icon ?? "plug",
                    id: fullTypeId,
                    minHeight: slot.minHeight ?? undefined,
                    minWidth: slot.minWidth ?? undefined,
                    ...windowCallbacks,
                    order: slot.order,
                    placement,
                    ribbonVisible: placement !== "none",
                    title: slot.title || plugin.name || plugin.id,
                    windowMode: slot.windowMode === "single" ? "single" : "multi",
                });
                if (typeof disposeType === "function") {
                    registrationDisposers.add(disposeType);
                }
            } else if (typeof shellApi.mountWindowSlot === "function") {
                shellApi.mountWindowSlot(slot.id, windowCallbacks);
            }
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
                    mountedSlot = mountSlotFrame(container, "settings", slot.id, {
                        entryPath: slotEntryPath,
                        stylesPath: slotStylesPath,
                        title: slot.title || plugin.name || plugin.id,
                    });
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
                    const mounted = mountSlotFrame(container, "top_bar", slot.id, {
                        entryPath: slotEntryPath,
                        stylesPath: slotStylesPath,
                        title: slot.title || plugin.name || plugin.id,
                    });
                    return () => mounted.dispose();
                },
                order: slot.order,
            });
        } else if (slot.region === "ribbon_action") {
            const hasDedicatedSlotEntry =
                typeof slot.entry === "string" && slot.entry.trim().length > 0;
            /** @type {ReturnType<typeof mountSlotFrame> | null} */
            let dedicatedActionFrame = null;
            /** @type {HTMLElement | null} */
            let dedicatedActionHost = null;
            if (hasDedicatedSlotEntry) {
                hasMountableUiSlot = true;
                registrationDisposers.add(() => {
                    dedicatedActionFrame?.dispose();
                    dedicatedActionFrame = null;
                    if (dedicatedActionHost?.parentNode) {
                        dedicatedActionHost.parentNode.removeChild(dedicatedActionHost);
                    }
                    dedicatedActionHost = null;
                });
            }
            shellApi.registerRibbonAction({
                icon: slot.icon ?? "plug",
                id: slot.id,
                onClick() {
                    if (hasDedicatedSlotEntry) {
                        if (dedicatedActionFrame === null) {
                            const actionHost = documentObject.createElement("div");
                            actionHost.hidden = true;
                            actionHost.setAttribute("aria-hidden", "true");
                            actionHost.setAttribute(
                                "data-plugin-sandbox-ribbon-action",
                                `${plugin.id}:${slot.id}`
                            );
                            documentObject.body?.appendChild(actionHost);
                            dedicatedActionHost = actionHost;
                            dedicatedActionFrame = mountSlotFrame(
                                actionHost,
                                "ribbon_action",
                                slot.id,
                                {
                                    entryPath: slotEntryPath,
                                    stylesPath: slotStylesPath,
                                    title: slot.title || plugin.name || plugin.id,
                                }
                            );
                        }
                        dedicatedActionFrame.handle.sendEvent("slot:action", { slotId: slot.id });
                        return;
                    }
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
        const mounted = mountSlotFrame(backgroundHost, "background", null, {
            entryPath: plugin.ui?.entry ?? null,
            stylesPath: plugin.ui?.styles ?? null,
        });
        registrationDisposers.add(() => {
            mounted.dispose();
            if (backgroundHost.parentNode) {
                backgroundHost.parentNode.removeChild(backgroundHost);
            }
        });
    }
}

function sanitizeCloneableSystemFile(rawSystemFile) {
    if (!rawSystemFile || typeof rawSystemFile !== "object" || Array.isArray(rawSystemFile)) {
        return null;
    }
    /** @type {Record<string, unknown>} */
    const clean = {};
    for (const [key, value] of Object.entries(rawSystemFile)) {
        if (
            key === "__proto__" ||
            key === "constructor" ||
            key === "prototype" ||
            typeof value === "function" ||
            typeof value === "symbol" ||
            value === undefined
        ) {
            continue;
        }
        if (
            value === null ||
            typeof value === "boolean" ||
            typeof value === "number" ||
            typeof value === "string"
        ) {
            clean[key] = value;
        }
    }
    return clean;
}

function sanitizeLaunchParamsForSandbox(rawLaunchParams) {
    if (!rawLaunchParams || typeof rawLaunchParams !== "object" || Array.isArray(rawLaunchParams)) {
        return rawLaunchParams;
    }
    if (!Object.hasOwn(rawLaunchParams, "systemFile")) {
        return rawLaunchParams;
    }
    return {
        ...rawLaunchParams,
        systemFile: sanitizeCloneableSystemFile(rawLaunchParams.systemFile),
    };
}

function sanitizeOpenSystemFilePayload(payload) {
    if (!payload || typeof payload !== "object") {
        return { newWindow: false, systemFile: null, windowId: null };
    }
    return {
        newWindow: Boolean(payload.newWindow),
        systemFile: sanitizeCloneableSystemFile(payload.systemFile),
        windowId: typeof payload.windowId === "string" ? payload.windowId : null,
    };
}

function sanitizeClassSuffix(surface) {
    return String(surface ?? "window")
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, "-");
}
