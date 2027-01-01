// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Shell-wide 4-tier presentation mode coordinator across `WindowShell` tiles and the App Shell:
 * - `normal`: standard tiled or workspace-maximized window with header and drawers
 * - `pane-full`: single tile maximizes its center pane, hiding its WindowShell header and drawers
 * - `app-fullscreen`: single tile covers 100% of the Stratomicon viewport (hiding Top Bar and Ribbon)
 * - `os-fullscreen`: single tile covers the physical display via native Tauri or DOM Fullscreen API
 *
 * Preserves per-window mode history so exiting (`Escape`, Back, or `exitPresentationMode()`)
 * always returns cleanly to the previous mode without reparenting any DOM nodes.
 */

export const WINDOW_PRESENTATION_MODES = Object.freeze(
    /** @type {const} */ (["normal", "pane-full", "app-fullscreen", "os-fullscreen"])
);

import { recordPendingFocusTrace } from "./diagnostics.js";

const FULLSCREEN_MODES = new Set(["app-fullscreen", "os-fullscreen"]);
const MAX_MODE_HISTORY_DEPTH = 4;

/**
 * Creates the Shell-owned 4-tier presentation mode and OS fullscreen synchronization controller.
 * @param {{
 *   addListener: (target: any, eventName: string, handler: Function, useCapture?: boolean) => void,
 *   documentObject: Document,
 *   elements: Record<string, any>,
 *   emit: (eventName: string, payload?: unknown) => void,
 *   getTilingStage: () => any,
 *   onError?: ((topic: string, error: unknown) => void) | null,
 *   reconcileShellView: () => void,
 *   state: ShellHostState,
 *   syncWindowChrome: () => void,
 *   workspaceStore: TileWorkspaceStore,
 * }} deps Controller dependencies.
 */
export function createShellPresentationController(deps) {
    const {
        addListener,
        documentObject,
        elements,
        emit,
        getTilingStage,
        onError = null,
        reconcileShellView,
        state,
        syncWindowChrome,
        workspaceStore,
    } = deps;

    /** @type {Map<string, WindowPresentationMode>} */
    const windowModes = new Map();
    /** @type {Map<string, Array<WindowPresentationMode>>} */
    const modeHistory = new Map();
    /** @type {string | null} */
    let activeFullscreenWindowId = null;
    /** @type {"app-fullscreen" | "os-fullscreen" | null} */
    let activeFullscreenMode = null;
    let osFullscreenGeneration = 0;
    let osFullscreenExpected = false;
    let isOsFullscreenObserved = false;
    let isReconcilingWorkspaceChange = false;

    const getPresentationMode = (windowId) =>
        typeof windowId === "string" && windowId.length > 0
            ? (windowModes.get(windowId) ?? "normal")
            : "normal";

    const getActiveFullscreenSession = () =>
        activeFullscreenWindowId !== null && activeFullscreenMode !== null
            ? Object.freeze({
                  mode: activeFullscreenMode,
                  windowId: activeFullscreenWindowId,
              })
            : null;

    const syncAppShellPresentationDataset = () => {
        if (elements.appShell?.dataset) {
            elements.appShell.dataset.presentationFullscreen = activeFullscreenMode ?? "none";
        }
    };

    const resolveBrowserFullscreenElement = () => {
        const docAny = /** @type {any} */ (documentObject);
        return docAny?.fullscreenElement ?? docAny?.webkitFullscreenElement ?? null;
    };

    const releaseOsFullscreen = async () => {
        osFullscreenGeneration += 1;
        const releaseGeneration = osFullscreenGeneration;
        const wasExpected = osFullscreenExpected || isOsFullscreenObserved;
        osFullscreenExpected = false;
        isOsFullscreenObserved = false;

        if (state.windowState?.available && typeof state.transport?.setWindowFullscreen === "function") {
            if (!wasExpected && !state.windowState.fullscreen) {
                return;
            }
            try {
                const updated = await state.transport.setWindowFullscreen(false);
                if (updated && !state.disposed && osFullscreenGeneration === releaseGeneration) {
                    state.windowState = updated;
                    syncWindowChrome();
                }
            } catch (error) {
                onError?.("shell.presentation.exit_os_fullscreen", error);
            }
            return;
        }

        const docAny = /** @type {any} */ (documentObject);
        if (resolveBrowserFullscreenElement() !== null) {
            try {
                if (typeof docAny?.exitFullscreen === "function") {
                    await docAny.exitFullscreen();
                } else if (typeof docAny?.webkitExitFullscreen === "function") {
                    await docAny.webkitExitFullscreen();
                }
            } catch (error) {
                onError?.("shell.presentation.exit_dom_fullscreen", error);
            }
        }
    };

    const enterOsFullscreen = async () => {
        osFullscreenGeneration += 1;
        const requestGeneration = osFullscreenGeneration;
        osFullscreenExpected = true;
        isOsFullscreenObserved = false;

        if (state.windowState?.available && typeof state.transport?.setWindowFullscreen === "function") {
            try {
                const updated = await state.transport.setWindowFullscreen(true);
                if (state.disposed || osFullscreenGeneration !== requestGeneration) {
                    return false;
                }
                if (updated) {
                    state.windowState = updated;
                    if (updated.fullscreen) {
                        isOsFullscreenObserved = true;
                    }
                    syncWindowChrome();
                }
                return true;
            } catch (error) {
                if (osFullscreenGeneration === requestGeneration) {
                    osFullscreenExpected = false;
                    isOsFullscreenObserved = false;
                }
                onError?.("shell.presentation.enter_os_fullscreen", error);
                return false;
            }
        }

        const target = /** @type {any} */ (
            elements.appShell ?? documentObject.documentElement ?? null
        );
        const requestMethod =
            typeof target?.requestFullscreen === "function"
                ? target.requestFullscreen
                : typeof target?.webkitRequestFullscreen === "function"
                  ? target.webkitRequestFullscreen
                  : null;
        if (requestMethod === null) {
            osFullscreenExpected = false;
            return false;
        }
        try {
            await requestMethod.call(target);
            if (state.disposed || osFullscreenGeneration !== requestGeneration) {
                return false;
            }
            if (resolveBrowserFullscreenElement() !== null) {
                isOsFullscreenObserved = true;
                return true;
            }
            osFullscreenExpected = false;
            return false;
        } catch (error) {
            if (osFullscreenGeneration === requestGeneration) {
                osFullscreenExpected = false;
                isOsFullscreenObserved = false;
            }
            onError?.("shell.presentation.enter_dom_fullscreen", error);
            return false;
        }
    };

    const updateModeHistory = (windowId, currentMode, nextMode, recordHistory) => {
        if (nextMode === "normal") {
            modeHistory.delete(windowId);
            return;
        }
        if (!recordHistory) {
            return;
        }
        const existing = modeHistory.get(windowId) ?? [];
        const existingIndex = existing.indexOf(nextMode);
        if (existingIndex >= 0) {
            const trimmed = existing.slice(0, existingIndex);
            if (trimmed.length === 0) {
                modeHistory.delete(windowId);
            } else {
                modeHistory.set(windowId, trimmed);
            }
            return;
        }
        const nextHistory = [...existing, currentMode].slice(-MAX_MODE_HISTORY_DEPTH);
        modeHistory.set(windowId, nextHistory);
    };

    const popPreviousMode = (windowId) => {
        const stack = modeHistory.get(windowId);
        if (!stack || stack.length === 0) {
            return "normal";
        }
        const previous = stack.pop() ?? "normal";
        if (stack.length === 0) {
            modeHistory.delete(windowId);
        }
        return previous;
    };

    const resolveUnderlyingNonFullscreenMode = (windowId) => {
        const stack = modeHistory.get(windowId);
        if (!stack) {
            return "normal";
        }
        for (let index = stack.length - 1; index >= 0; index -= 1) {
            if (!isFullscreenPresentationMode(stack[index])) {
                const targetMode = stack[index];
                if (targetMode === "normal") {
                    modeHistory.delete(windowId);
                } else {
                    modeHistory.set(windowId, stack.slice(0, index));
                }
                return targetMode;
            }
        }
        modeHistory.delete(windowId);
        return "normal";
    };

    const commitWindowMode = (windowId, nextMode, options = {}) => {
        const currentMode = getPresentationMode(windowId);
        if (currentMode === nextMode) {
            return currentMode;
        }
        const recordHistory = options.recordHistory !== false;

        if (isFullscreenPresentationMode(nextMode)) {
            if (activeFullscreenWindowId !== null && activeFullscreenWindowId !== windowId) {
                const displacedWindowId = activeFullscreenWindowId;
                const displacedCurrent = getPresentationMode(displacedWindowId);
                const displacedTarget = resolveUnderlyingNonFullscreenMode(displacedWindowId);
                if (displacedTarget === "normal") {
                    windowModes.delete(displacedWindowId);
                } else {
                    windowModes.set(displacedWindowId, displacedTarget);
                }
                getTilingStage()
                    ?.getWindowShell(displacedWindowId)
                    ?.setPresentationModeState?.(displacedTarget, displacedCurrent);
                emit(
                    "window:presentation-mode",
                    Object.freeze({
                        mode: displacedTarget,
                        previousMode: displacedCurrent,
                        windowId: displacedWindowId,
                    })
                );
            }
            activeFullscreenWindowId = windowId;
            activeFullscreenMode = nextMode;
        } else if (activeFullscreenWindowId === windowId) {
            activeFullscreenWindowId = null;
            activeFullscreenMode = null;
        }

        updateModeHistory(windowId, currentMode, nextMode, recordHistory);
        if (nextMode === "normal") {
            windowModes.delete(windowId);
        } else {
            windowModes.set(windowId, nextMode);
        }

        getTilingStage()
            ?.getWindowShell(windowId)
            ?.setPresentationModeState?.(nextMode, currentMode);
        syncAppShellPresentationDataset();
        emit(
            "window:presentation-mode",
            Object.freeze({
                mode: nextMode,
                previousMode: currentMode,
                windowId,
            })
        );

        if (options.reconcile !== false) {
            reconcileShellView();
        }
        return nextMode;
    };

    const setPresentationMode = async (windowId, requestedMode, options = {}) => {
        if (state.disposed) {
            return "normal";
        }
        const normalized = normalizeWindowPresentationMode(requestedMode);
        if (normalized === null || typeof windowId !== "string" || windowId.length === 0) {
            return getPresentationMode(windowId);
        }
        const record = workspaceStore.getWindow(windowId);
        if (!record) {
            return "normal";
        }
        const currentMode = getPresentationMode(windowId);
        if (currentMode === normalized) {
            return currentMode;
        }
        const previousOsFullscreen =
            activeFullscreenMode === "os-fullscreen" && activeFullscreenWindowId !== null;

        if (isFullscreenPresentationMode(normalized)) {
            isReconcilingWorkspaceChange = true;
            try {
                recordPendingFocusTrace(state, "presentation");
                workspaceStore.focusWindow(windowId, { switchWorkspace: true });
            } finally {
                isReconcilingWorkspaceChange = false;
            }
        }

        if (normalized === "os-fullscreen") {
            commitWindowMode(windowId, "os-fullscreen", options);
            const entered = await enterOsFullscreen();
            if (state.disposed) {
                return "normal";
            }
            if (
                !entered &&
                activeFullscreenWindowId === windowId &&
                getPresentationMode(windowId) === "os-fullscreen"
            ) {
                commitWindowMode(windowId, "app-fullscreen", { recordHistory: false });
            }
            return getPresentationMode(windowId);
        }

        commitWindowMode(windowId, normalized, options);
        if (previousOsFullscreen && activeFullscreenMode !== "os-fullscreen") {
            await releaseOsFullscreen();
        }
        return getPresentationMode(windowId);
    };

    /** @param {string | null} [explicitWindowId] */
    const exitPresentationMode = async (explicitWindowId = null) => {
        if (state.disposed) {
            return "normal";
        }
        const targetWindowId =
            typeof explicitWindowId === "string" && explicitWindowId.length > 0
                ? explicitWindowId
                : activeFullscreenWindowId ??
                  workspaceStore.getActiveWorkspace()?.focusedWindowId ??
                  null;
        if (targetWindowId === null) {
            return "normal";
        }
        const currentMode = getPresentationMode(targetWindowId);
        if (currentMode === "normal") {
            return "normal";
        }
        const previousMode = popPreviousMode(targetWindowId);
        return setPresentationMode(targetWindowId, previousMode, { recordHistory: false });
    };

    const togglePresentationMode = (windowId, targetMode) => {
        const normalized = normalizeWindowPresentationMode(targetMode);
        if (normalized === null) {
            return Promise.resolve(getPresentationMode(windowId));
        }
        if (getPresentationMode(windowId) === normalized) {
            return exitPresentationMode(windowId);
        }
        return setPresentationMode(windowId, normalized);
    };

    const handleEscape = () => {
        const targetWindowId =
            activeFullscreenWindowId ??
            workspaceStore.getActiveWorkspace()?.focusedWindowId ??
            null;
        if (targetWindowId === null || getPresentationMode(targetWindowId) === "normal") {
            return false;
        }
        void exitPresentationMode(targetWindowId);
        return true;
    };

    const handleOsWindowStateChanged = (nextWindowState) => {
        if (state.disposed || !nextWindowState) {
            return;
        }
        const isFullscreenNow = Boolean(nextWindowState.fullscreen);
        if (isFullscreenNow) {
            isOsFullscreenObserved = true;
            return;
        }
        if (
            isOsFullscreenObserved &&
            osFullscreenExpected &&
            activeFullscreenWindowId !== null &&
            activeFullscreenMode === "os-fullscreen"
        ) {
            osFullscreenExpected = false;
            isOsFullscreenObserved = false;
            void exitPresentationMode(activeFullscreenWindowId);
        }
    };

    const handleDocumentFullscreenChange = () => {
        if (state.disposed || state.windowState?.available) {
            return;
        }
        const hasFullscreenElement = resolveBrowserFullscreenElement() !== null;
        if (hasFullscreenElement) {
            isOsFullscreenObserved = true;
            return;
        }
        if (
            osFullscreenExpected &&
            activeFullscreenWindowId !== null &&
            activeFullscreenMode === "os-fullscreen"
        ) {
            osFullscreenExpected = false;
            isOsFullscreenObserved = false;
            void exitPresentationMode(activeFullscreenWindowId);
        }
    };

    const syncWithWorkspaceStore = () => {
        if (state.disposed || isReconcilingWorkspaceChange) {
            return;
        }
        let changed = false;
        for (const trackedWindowId of [...windowModes.keys()]) {
            if (workspaceStore.getWindow(trackedWindowId) === null) {
                windowModes.delete(trackedWindowId);
                modeHistory.delete(trackedWindowId);
                if (activeFullscreenWindowId === trackedWindowId) {
                    const wasOs = activeFullscreenMode === "os-fullscreen";
                    activeFullscreenWindowId = null;
                    activeFullscreenMode = null;
                    if (wasOs) {
                        void releaseOsFullscreen();
                    }
                }
                changed = true;
            }
        }

        if (activeFullscreenWindowId !== null) {
            const ownerRecord = workspaceStore.getWindow(activeFullscreenWindowId);
            const activeWorkspace = workspaceStore.getActiveWorkspace();
            const ownerStillActiveFocus =
                ownerRecord !== null &&
                activeWorkspace !== null &&
                ownerRecord.workspaceId === activeWorkspace.id &&
                activeWorkspace.focusedWindowId === activeFullscreenWindowId;
            if (!ownerStillActiveFocus) {
                const ownerId = activeFullscreenWindowId;
                const wasOs = activeFullscreenMode === "os-fullscreen";
                const underlying = resolveUnderlyingNonFullscreenMode(ownerId);
                commitWindowMode(ownerId, underlying, {
                    reconcile: false,
                    recordHistory: false,
                });
                if (wasOs) {
                    void releaseOsFullscreen();
                }
                changed = true;
            }
        }

        if (changed) {
            syncAppShellPresentationDataset();
        }
    };

    const clearAllModes = () => {
        const wasOs = activeFullscreenMode === "os-fullscreen" || osFullscreenExpected;
        const previousIds = [...windowModes.keys()];
        windowModes.clear();
        modeHistory.clear();
        activeFullscreenWindowId = null;
        activeFullscreenMode = null;
        syncAppShellPresentationDataset();
        for (const windowId of previousIds) {
            getTilingStage()
                ?.getWindowShell(windowId)
                ?.setPresentationModeState?.("normal", "normal");
        }
        if (wasOs) {
            void releaseOsFullscreen();
        }
        if (!state.disposed && previousIds.length > 0) {
            reconcileShellView();
        }
    };

    addListener(documentObject, "fullscreenchange", handleDocumentFullscreenChange);
    addListener(documentObject, "webkitfullscreenchange", handleDocumentFullscreenChange);
    syncAppShellPresentationDataset();

    return {
        clearAllModes,
        dispose() {
            if (activeFullscreenMode === "os-fullscreen" || osFullscreenExpected) {
                void releaseOsFullscreen();
            }
            windowModes.clear();
            modeHistory.clear();
            activeFullscreenWindowId = null;
            activeFullscreenMode = null;
            syncAppShellPresentationDataset();
        },
        exitPresentationMode,
        getActiveFullscreenSession,
        getPresentationMode,
        handleEscape,
        handleOsWindowStateChanged,
        setPresentationMode,
        syncWithWorkspaceStore,
        togglePresentationMode,
    };
}

/**
 * Returns `true` when `mode` occupies the full Stratomicon viewport or physical display.
 * @param {unknown} mode Candidate mode string.
 * @returns {mode is "app-fullscreen" | "os-fullscreen"}
 */
export function isFullscreenPresentationMode(mode) {
    return typeof mode === "string" && FULLSCREEN_MODES.has(mode);
}

/**
 * Validates and normalizes a `WindowPresentationMode` string, returning `null` if invalid.
 * @param {unknown} rawMode Candidate presentation mode value.
 * @returns {WindowPresentationMode | null}
 */
export function normalizeWindowPresentationMode(rawMode) {
    if (typeof rawMode !== "string") {
        return null;
    }
    const trimmed = rawMode.trim();
    return WINDOW_PRESENTATION_MODES.includes(/** @type {WindowPresentationMode} */ (trimmed))
        ? /** @type {WindowPresentationMode} */ (trimmed)
        : null;
}
