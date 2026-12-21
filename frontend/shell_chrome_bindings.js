// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Static App Shell window chrome bindings, compact viewport detection, external OS file drop
 * routing, and defensive shell listener/IPC error reporting.
 */

import {
    createDefaultWindowState,
    formatShellError,
    isInteractiveTitlebarTarget,
    isTabCloseTarget,
    syncWindowChromeElements,
} from "./shell_dom.js";

export const COMPACT_MOBILE_BREAKPOINT_PX = 900;

/**
 * Registers static App Shell panel toggle, viewport pane focus, undo notice, and desktop window
 * chrome listeners with defensive error handling on desktop window IPC calls.
 * @param {{ addListener: (target: any, eventName: string, handler: Function, useCapture?: boolean) => void, elements: Record<string, any>, globalObject: StratomiconGlobalObject, isPanelAvailable: (side: "left" | "right") => boolean, onRequestCloseWindow?: () => Promise<void>, setFocusedViewportPane: (paneId: ViewportPaneId) => boolean, setPanelOpen: (side: "left" | "right", isOpen: boolean, panelOptions?: { persist?: boolean }) => void, state: ShellHostState & { disposed?: boolean }, syncWindowChrome: () => void }} context Shell chrome binding context.
 */
export function bindShellChromeListeners(context) {
    const {
        addListener,
        elements,
        globalObject,
        isPanelAvailable,
        onRequestCloseWindow,
        setFocusedViewportPane,
        setPanelOpen,
        state,
        syncWindowChrome,
    } = context;

    const bindPaneFocusListeners = (targetElement, paneId) => {
        addListener(
            targetElement,
            "mousedown",
            (event) => {
                if (!state.viewportSplit || isTabCloseTarget(event.target)) {
                    return;
                }
                setFocusedViewportPane(paneId);
            },
            true
        );
        addListener(
            targetElement,
            "focusin",
            () => {
                if (state.viewportSplit) {
                    setFocusedViewportPane(paneId);
                }
            },
            false
        );
    };

    bindPaneFocusListeners(elements.viewportPaneLeft, "left");
    bindPaneFocusListeners(elements.viewportPaneRight, "right");
    bindPaneFocusListeners(elements.titlebarPaneLeft, "left");
    bindPaneFocusListeners(elements.titlebarPaneRight, "right");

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

    addListener(elements.leftPanelToggleButton, "click", () => {
        if (isPanelAvailable("left")) {
            setPanelOpen("left", !state.leftPanelOpen);
        }
    });
    addListener(elements.rightPanelToggleButton, "click", () => {
        if (isPanelAvailable("right")) {
            setPanelOpen("right", !state.rightPanelOpen);
        }
    });
    addListener(elements.viewport, "mousedown", () => {
        if (!isCompactMobileViewport(globalObject, state.windowState)) {
            return;
        }
        if (state.leftPanelOpen) {
            setPanelOpen("left", false, { persist: false });
        }
        if (state.rightPanelOpen) {
            setPanelOpen("right", false, { persist: false });
        }
    });
    addListener(elements.undoActionButton, "click", () => {
        if (typeof state.undoHandler !== "function") {
            return;
        }
        const handler = state.undoHandler;
        state.undoHandler = null;
        if (elements.undoActionButton) {
            elements.undoActionButton.hidden = true;
        }
        handler();
    });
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
    addListener(elements.titlebar, "mousedown", (event) => {
        if (
            event.button !== 0 ||
            !state.windowState.available ||
            state.windowState.frameMode !== "custom" ||
            isInteractiveTitlebarTarget(event.target)
        ) {
            return;
        }
        if (typeof state.transport?.startWindowDragging === "function") {
            void state.transport.startWindowDragging().catch((error) => {
                logWindowIpcError(state, "startWindowDragging", error);
            });
        }
    });
    addListener(elements.titlebar, "dblclick", (event) => {
        if (
            !state.windowState.available ||
            state.windowState.frameMode !== "custom" ||
            isInteractiveTitlebarTarget(event.target)
        ) {
            return;
        }
        toggleWindowMaximize();
    });
}

/**
 * Creates the external OS drag-and-drop highlight and viewport routing controller.
 * @param {{ elements: Record<string, any>, emit: (eventName: string, payload?: unknown) => void, findViewport: (viewportId: string | null) => ShellViewportEntry | null, isModalOpen: () => boolean, state: ShellHostState }} context External drop routing context.
 * @returns {{ clearHighlight: () => void, handleEvent: (eventPayload: any) => void }}
 */
export function createExternalFileDropHandler(context) {
    const { elements, emit, findViewport, isModalOpen, state } = context;

    const clearHighlight = () => {
        elements.viewportPaneLeft?.classList?.remove("is-external-drag-over");
        elements.viewportPaneRight?.classList?.remove("is-external-drag-over");
    };

    const handleEvent = (eventPayload) => {
        if (!eventPayload || isModalOpen()) {
            clearHighlight();
            return;
        }
        const clientX = Number.isFinite(eventPayload.clientX) ? eventPayload.clientX : 0;
        const clientY = Number.isFinite(eventPayload.clientY) ? eventPayload.clientY : 0;
        const paneId = resolveDropPaneId(elements, state, clientX, clientY);
        if (eventPayload.type === "enter" || eventPayload.type === "over") {
            clearHighlight();
            const targetPane =
                paneId === "right" ? elements.viewportPaneRight : elements.viewportPaneLeft;
            targetPane?.classList?.add("is-external-drag-over");
            return;
        }
        clearHighlight();
        if (eventPayload.type !== "drop") {
            return;
        }
        const paths = Array.isArray(eventPayload.paths)
            ? eventPayload.paths.filter((entry) => typeof entry === "string" && entry.length > 0)
            : [];
        if (paths.length === 0) {
            return;
        }
        const payload = { clientX, clientY, paneId, paths };
        const activeViewport = findViewport(state.activeViewportId);
        if (activeViewport && typeof activeViewport.onExternalFileDrop === "function") {
            activeViewport.onExternalFileDrop(payload);
        }
        emit("shell:external-file-drop", payload);
    };

    return { clearHighlight, handleEvent };
}

/**
 * Creates desktop window chrome and platform capability synchronization helpers.
 * @param {{ documentObject: Document, elements: Record<string, any>, getSettingsController: () => ShellSettingsController, getVaultController: () => ShellVaultController, setStatus: (message: string, tone?: string) => void, state: ShellHostState & { disposed?: boolean } }} context Window chrome context.
 * @returns {{ handleWindowFrameChange: (frameMode: string) => Promise<void>, refreshPlatformCapabilities: () => Promise<PlatformCapabilities | null>, refreshWindowState: () => Promise<WindowState>, syncWindowChrome: () => void }}
 */
export function createWindowChromeController(context) {
    const {
        documentObject,
        elements,
        getSettingsController,
        getVaultController,
        setStatus,
        state,
    } = context;

    const syncFolderPickerCapability = () => {
        const folderPickerSupported =
            state.platformCapabilities !== null
                ? Boolean(state.platformCapabilities.folderPickerSupported)
                : Boolean(state.windowState.available);
        getVaultController().setFolderPickerAvailable(folderPickerSupported);
    };

    const syncWindowChrome = () => {
        syncWindowChromeElements(documentObject, elements, state.windowState);
        getSettingsController().setWindowState(state.windowState);
        syncFolderPickerCapability();
    };

    const refreshPlatformCapabilities = async () => {
        if (typeof state.transport?.getPlatformCapabilities !== "function") {
            state.platformCapabilities = null;
            syncFolderPickerCapability();
            return null;
        }
        try {
            const capabilities = await state.transport.getPlatformCapabilities();
            if (state.disposed) {
                return null;
            }
            state.platformCapabilities = capabilities;
        } catch {
            state.platformCapabilities = null;
        }
        if (!state.disposed) {
            syncFolderPickerCapability();
        }
        return state.platformCapabilities;
    };

    const refreshWindowState = async () => {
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
        } catch {
            state.windowState = createDefaultWindowState();
        }
        if (!state.disposed) {
            syncWindowChrome();
        }
        return state.windowState;
    };

    const handleWindowFrameChange = async (frameMode) => {
        const normalized = frameMode === "native" ? "native" : "custom";
        if (typeof state.transport?.setConfigOption !== "function") {
            return;
        }
        try {
            await state.transport.setConfigOption(
                { kind: "module", name: "app" },
                "window_frame",
                normalized
            );
            await refreshWindowState();
            setStatus(
                normalized === "native"
                    ? "Switched to native OS window frame in config.nom."
                    : "Switched to custom titlebar frame in config.nom.",
                "success"
            );
        } catch (error) {
            setStatus(formatShellError(error), "error");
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
 * Returns true when running on Android or a compact viewport using slide-over side panel drawers.
 * @param {StratomiconGlobalObject} globalObject Window or global scope.
 * @param {{ platform?: string } | null | undefined} windowState Current window chrome state.
 * @returns {boolean}
 */
export function isCompactMobileViewport(globalObject, windowState) {
    if (windowState?.platform === "android") {
        return true;
    }
    if (
        typeof globalObject?.matchMedia === "function" &&
        globalObject.matchMedia(`(max-width: ${COMPACT_MOBILE_BREAKPOINT_PX}px)`)?.matches === true
    ) {
        return true;
    }
    const innerWidth = globalObject?.innerWidth;
    return (
        typeof innerWidth === "number" &&
        Number.isFinite(innerWidth) &&
        innerWidth > 0 &&
        innerWidth <= COMPACT_MOBILE_BREAKPOINT_PX
    );
}

/**
 * Logs a failing shell event listener error defensively without re-throwing into the event loop.
 * @param {ShellHostState} state Shared shell host state.
 * @param {string} eventName Event topic whose listener threw or rejected.
 * @param {unknown} error Caught listener error.
 */
export function logShellListenerError(state, eventName, error) {
    if (typeof state.transport?.logEvent !== "function") {
        return;
    }
    void state.transport
        .logEvent(
            "warn",
            "ui",
            "shell.event_listener_failed",
            { error: formatShellError(error), eventName: String(eventName ?? "") },
            null
        )
        .catch(() => {});
}

/**
 * Logs a failing desktop window IPC call defensively without leaking unhandled promise rejections.
 * @param {ShellHostState} state Shared shell host state.
 * @param {string} action Desktop window action name.
 * @param {unknown} error Caught IPC rejection.
 */
export function logWindowIpcError(state, action, error) {
    if (typeof state.transport?.logEvent !== "function") {
        return;
    }
    void state.transport
        .logEvent(
            "warn",
            "ui",
            "shell.window_ipc_failed",
            { action, error: formatShellError(error) },
            null
        )
        .catch(() => {});
}

/**
 * Resolves which viewport pane currently contains the external file drop coordinates.
 * @param {Record<string, any>} elements Cached shell DOM references.
 * @param {ShellHostState} state Shared shell host state.
 * @param {number} clientX Pointer X coordinate.
 * @param {number} clientY Pointer Y coordinate.
 * @returns {ViewportPaneId}
 */
function resolveDropPaneId(elements, state, clientX, clientY) {
    if (!state.viewportSplit) {
        return "left";
    }
    const rightPane = elements.viewportPaneRight;
    if (isPointInsideElement(rightPane, clientX, clientY)) {
        return "right";
    }
    const leftPane = elements.viewportPaneLeft;
    if (isPointInsideElement(leftPane, clientX, clientY)) {
        return "left";
    }
    return state.focusedViewportPane;
}

/**
 * Returns true when `(clientX, clientY)` falls within `element`'s bounding client rectangle.
 * @param {HTMLElement | null | undefined} element Candidate viewport pane element.
 * @param {number} clientX Pointer X coordinate.
 * @param {number} clientY Pointer Y coordinate.
 * @returns {boolean}
 */
function isPointInsideElement(element, clientX, clientY) {
    if (!element || typeof element.getBoundingClientRect !== "function") {
        return false;
    }
    const rect = element.getBoundingClientRect();
    return (
        clientX >= rect.left &&
        clientX <= rect.right &&
        clientY >= rect.top &&
        clientY <= rect.bottom
    );
}
