// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Static Tile App Shell desktop window chrome bindings, external OS file drop hit-testing,
 * platform capability synchronization, and defensive shell listener/IPC error reporting.
 */

import { logShellDiagnostic } from "./diagnostics.js";
import {
    createDefaultWindowState,
    formatShellError,
    isInteractiveTopBarTarget,
    syncWindowChromeAttributes,
} from "./dom.js";

/**
 * Registers desktop window chrome controls (minimize, maximize/restore, close) and Top Bar
 * frameless OS window dragging with defensive IPC error reporting.
 * @param {{ addListener: (target: any, eventName: string, handler: Function, useCapture?: boolean) => void, elements: Record<string, any>, onRequestCloseWindow?: () => Promise<void>, state: ShellHostState & { disposed?: boolean }, syncWindowChrome: () => void }} context Shell chrome binding context.
 */
export function bindShellChromeListeners(context) {
    const { addListener, elements, onRequestCloseWindow, state, syncWindowChrome } = context;

    const toggleWindowMaximize = () => {
        if (typeof state.transport?.toggleMaximizeWindow !== "function") {
            return;
        }
        void state.transport
            .toggleMaximizeWindow()
            .then((updated) => {
                if (updated && !state.disposed) {
                    state.windowState = updated;
                    syncWindowChrome();
                }
            })
            .catch((error) => {
                logWindowIpcError(state, "toggleMaximizeWindow", error);
            });
    };

    addListener(elements.windowMinimizeButton, "click", () => {
        if (typeof state.transport?.minimizeWindow === "function") {
            void state.transport.minimizeWindow().catch((error) => {
                logWindowIpcError(state, "minimizeWindow", error);
            });
        }
    });
    addListener(elements.windowMaximizeButton, "click", toggleWindowMaximize);
    addListener(elements.windowCloseButton, "click", () => {
        if (typeof onRequestCloseWindow === "function") {
            void onRequestCloseWindow().catch((error) => {
                logWindowIpcError(state, "closeWindow", error);
            });
            return;
        }
        if (typeof state.transport?.closeWindow === "function") {
            void state.transport.closeWindow().catch((error) => {
                logWindowIpcError(state, "closeWindow", error);
            });
        }
    });
    addListener(elements.topBar, "mousedown", (event) => {
        if (
            event.button !== 0 ||
            !state.windowState.available ||
            state.windowState.frameMode !== "custom" ||
            isInteractiveTopBarTarget(event.target)
        ) {
            return;
        }
        const clickCount =
            typeof event.detail === "number" && Number.isFinite(event.detail) ? event.detail : 1;
        if (clickCount === 2) {
            event.preventDefault?.();
            toggleWindowMaximize();
            return;
        }
        if (clickCount === 1 && typeof state.transport?.startWindowDragging === "function") {
            void state.transport.startWindowDragging().catch((error) => {
                logWindowIpcError(state, "startWindowDragging", error);
            });
        }
    });
}

/**
 * Creates the external OS drag-and-drop highlight and per-window delivery controller.
 * Bridges inbound OS drags into `dataTransfer.handleExternalOsDragEvent` when the hovered window
 * registers a `stratomicon/system-fs-entries` drop target, falling back cleanly to
 * `windowShell.deliverExternalFileDrop` and `.is-external-drag-over`.
 * @param {{
 *   emit: (eventName: string, payload?: unknown) => void,
 *   getDataTransfer?: () => { clearExternalOsDrag?: () => void, handleExternalOsDragEvent?: (eventPayload: any, callbacks?: { onFallback?: () => void, onHandled?: () => void }) => { handledByDropTarget: boolean, windowId: string | null } } | null,
 *   getStageClientRect?: () => DOMRect | null,
 *   getWindowShell: (windowId: string) => MountedWindowShell | null,
 *   isModalOpen: () => boolean,
 *   resolveWindowAtPoint: (clientX: number, clientY: number, getCachedStageClientRect?: () => DOMRect | null) => string | null,
 * }} context External drop routing context.
 * @returns {{ clearHighlight: () => void, handleEvent: (eventPayload: any) => void }}
 */
export function createExternalFileDropHandler(context) {
    const {
        emit,
        getDataTransfer,
        getStageClientRect,
        getWindowShell,
        isModalOpen,
        resolveWindowAtPoint,
    } = context;
    /** @type {string | null} */
    let highlightedWindowId = null;
    /** @type {DOMRect | null} */
    let cachedStageClientRect = null;
    let hasCachedStageClientRect = false;

    const resetCachedStageClientRect = () => {
        cachedStageClientRect = null;
        hasCachedStageClientRect = false;
    };

    const readCachedStageClientRect = () => {
        if (!hasCachedStageClientRect) {
            cachedStageClientRect =
                typeof getStageClientRect === "function" ? getStageClientRect() : null;
            hasCachedStageClientRect = true;
        }
        return cachedStageClientRect;
    };

    const clearLegacyHighlight = () => {
        resetCachedStageClientRect();
        if (highlightedWindowId !== null) {
            getWindowShell(highlightedWindowId)?.root?.classList?.remove("is-external-drag-over");
            highlightedWindowId = null;
        }
    };

    const clearHighlight = () => {
        clearLegacyHighlight();
        getDataTransfer?.()?.clearExternalOsDrag?.();
    };

    const handleEvent = (eventPayload) => {
        if (!eventPayload || isModalOpen()) {
            clearHighlight();
            return;
        }
        if (eventPayload.type === "enter") {
            resetCachedStageClientRect();
        }
        const clientX = Number.isFinite(eventPayload.clientX) ? eventPayload.clientX : 0;
        const clientY = Number.isFinite(eventPayload.clientY) ? eventPayload.clientY : 0;
        const dataTransfer = getDataTransfer?.() ?? null;

        if (eventPayload.type === "enter" || eventPayload.type === "over") {
            if (typeof dataTransfer?.handleExternalOsDragEvent === "function") {
                const transferMatch = dataTransfer.handleExternalOsDragEvent(eventPayload);
                if (transferMatch?.handledByDropTarget) {
                    if (
                        highlightedWindowId !== null &&
                        highlightedWindowId !== transferMatch.windowId
                    ) {
                        getWindowShell(highlightedWindowId)?.root?.classList?.remove(
                            "is-external-drag-over"
                        );
                        highlightedWindowId = null;
                    }
                    return;
                }
            }
            const windowId = resolveWindowAtPoint(
                clientX,
                clientY,
                typeof getStageClientRect === "function" ? readCachedStageClientRect : undefined
            );
            if (highlightedWindowId !== windowId) {
                if (highlightedWindowId !== null) {
                    getWindowShell(highlightedWindowId)?.root?.classList?.remove(
                        "is-external-drag-over"
                    );
                    highlightedWindowId = null;
                }
                if (windowId !== null) {
                    getWindowShell(windowId)?.root?.classList?.add("is-external-drag-over");
                    highlightedWindowId = windowId;
                }
            }
            return;
        }

        clearLegacyHighlight();
        if (eventPayload.type !== "drop") {
            dataTransfer?.clearExternalOsDrag?.();
            return;
        }
        const paths = Array.isArray(eventPayload.paths)
            ? eventPayload.paths.filter((entry) => typeof entry === "string" && entry.length > 0)
            : [];
        if (paths.length === 0) {
            dataTransfer?.clearExternalOsDrag?.();
            return;
        }
        const windowId = resolveWindowAtPoint(
            clientX,
            clientY,
            typeof getStageClientRect === "function" ? readCachedStageClientRect : undefined
        );
        const frozenPaths = /** @type {string[]} */ (Object.freeze(paths));
        /** @type {ExternalFileDropEvent} */
        const payload = Object.freeze({ clientX, clientY, paths: frozenPaths, windowId });
        const deliverFallback = () => {
            if (windowId !== null) {
                getWindowShell(windowId)?.deliverExternalFileDrop(payload);
            }
            emit("shell:external-file-drop", payload);
        };
        if (typeof dataTransfer?.handleExternalOsDragEvent === "function") {
            const dropMatch = dataTransfer.handleExternalOsDragEvent(eventPayload, {
                onFallback: deliverFallback,
                onHandled: () => {
                    emit("shell:external-file-drop", payload);
                },
            });
            if (dropMatch?.handledByDropTarget) {
                return;
            }
        }
        deliverFallback();
    };

    return { clearHighlight, handleEvent };
}

/**
 * Creates desktop window chrome and platform capability synchronization helpers.
 * @param {{ documentObject: Document, getSettingsController: () => ShellSettingsController | null, getVaultController: () => ShellVaultController | null, notify: (message: string, tone?: string) => void, onWindowStateSynced?: () => void, state: ShellHostState & { disposed?: boolean } }} context Window chrome context.
 * @returns {{ handleWindowFrameChange: (frameMode: string) => Promise<void>, refreshPlatformCapabilities: () => Promise<PlatformCapabilities | null>, refreshWindowState: () => Promise<WindowState>, syncWindowChrome: () => void }}
 */
export function createWindowChromeController(context) {
    const {
        documentObject,
        getSettingsController,
        getVaultController,
        notify,
        onWindowStateSynced,
        state,
    } = context;

    const syncPlatformCapabilities = () => {
        const folderPickerSupported =
            state.platformCapabilities !== null
                ? Boolean(state.platformCapabilities.folderPickerSupported)
                : Boolean(state.windowState.available);
        getVaultController()?.setFolderPickerAvailable(folderPickerSupported);
        const vaultWatcherSupported = Boolean(state.platformCapabilities?.vaultWatcherSupported);
        getSettingsController()?.setVaultWatchSupported?.(vaultWatcherSupported);
    };

    const syncWindowChrome = () => {
        syncWindowChromeAttributes(documentObject, state.windowState);
        getSettingsController()?.setWindowState(state.windowState);
        syncPlatformCapabilities();
        onWindowStateSynced?.();
    };

    const refreshPlatformCapabilities = async () => {
        if (state.disposed) {
            return null;
        }
        if (typeof state.transport?.getPlatformCapabilities !== "function") {
            state.platformCapabilities = null;
            syncPlatformCapabilities();
            return null;
        }
        try {
            const capabilities = await state.transport.getPlatformCapabilities();
            if (state.disposed) {
                return null;
            }
            state.platformCapabilities = capabilities;
        } catch (error) {
            if (state.disposed) {
                return null;
            }
            logShellDiagnostic(
                state,
                "warn",
                "ui",
                "shell.platform_capabilities_failed",
                { error: formatShellError(error) },
                "Failed to fetch platform capabilities."
            );
            state.platformCapabilities = null;
        }
        if (!state.disposed) {
            syncPlatformCapabilities();
        }
        return state.platformCapabilities;
    };

    const refreshWindowState = async () => {
        if (state.disposed) {
            return state.windowState;
        }
        if (typeof state.transport?.getWindowState !== "function") {
            state.windowState = createDefaultWindowState();
            syncWindowChrome();
            return state.windowState;
        }
        try {
            const windowState = await state.transport.getWindowState();
            if (state.disposed) {
                return state.windowState;
            }
            state.windowState = windowState;
        } catch (error) {
            if (state.disposed) {
                return state.windowState;
            }
            logShellDiagnostic(
                state,
                "warn",
                "ui",
                "shell.window_state_failed",
                { error: formatShellError(error) },
                "Failed to fetch desktop window state."
            );
            state.windowState = createDefaultWindowState();
        }
        if (!state.disposed) {
            syncWindowChrome();
        }
        return state.windowState;
    };

    const handleWindowFrameChange = async (frameMode) => {
        if (state.disposed) {
            return;
        }
        const normalized = frameMode === "native" ? "native" : "custom";
        if (typeof state.transport?.settingsSet !== "function") {
            return;
        }
        try {
            await state.transport.settingsSet({
                bucket: "device",
                key: "window_frame",
                scope: { kind: "global", name: "app" },
                value: normalized,
            });
            if (state.disposed) {
                return;
            }
            await refreshWindowState();
            if (state.disposed) {
                return;
            }
            notify(
                normalized === "native"
                    ? "Switched to native OS window frame."
                    : "Switched to custom titlebar frame.",
                "success"
            );
        } catch (error) {
            if (!state.disposed) {
                logShellDiagnostic(
                    state,
                    "warn",
                    "ui",
                    "shell.window_frame_change_failed",
                    { error: formatShellError(error), frameMode: normalized },
                    "Failed to persist desktop window frame preference."
                );
                notify(formatShellError(error), "error");
            }
        }
    };

    return {
        handleWindowFrameChange,
        refreshPlatformCapabilities,
        refreshWindowState,
        syncWindowChrome,
    };
}

/**
 * Logs a failing shell event listener error defensively without re-throwing into the event loop.
 * @param {ShellHostState} state Shared shell host state.
 * @param {string} eventName Event topic whose listener threw or rejected.
 * @param {unknown} error Caught listener error.
 */
export function logShellListenerError(state, eventName, error) {
    logShellDiagnostic(
        state,
        "warn",
        "ui",
        "shell.event_listener_failed",
        { error: formatShellError(error), eventName: String(eventName ?? "") },
        null
    );
}

/**
 * Logs a failing desktop window IPC call defensively without leaking unhandled promise rejections.
 * @param {ShellHostState} state Shared shell host state.
 * @param {string} action Desktop window action name.
 * @param {unknown} error Caught IPC rejection.
 */
export function logWindowIpcError(state, action, error) {
    logShellDiagnostic(
        state,
        "warn",
        "ui",
        "shell.window_ipc_failed",
        { action, error: formatShellError(error) },
        null
    );
}
