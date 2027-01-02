// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Per-window mini-shell component ("Window as a Shell").
 *
 * Supplies an isolated stacking context (`isolation: isolate`), coordinates `window_shell_header`
 * and `window_shell_drawers`, projects flat geometry without reparenting, tracks focus, wires
 * `onBeforeClose` / `onCaptureCloseState` / `onExternalFileDrop` hooks, exposes the frozen
 * `WindowShellApi`, and enforces deterministic disposal.
 */

import {
    MAX_DROP_TARGETS_PER_WINDOW,
    createRejectedTransferResult,
    normalizeTransferTypes,
} from "../shared/data_transfer.js";
import { hasHiddenOrInertAncestor } from "../shared/dom.js";
import { createShellIcon } from "../shared/icons.js";
import { WINDOW_COMPACT_THRESHOLD_PX, WINDOW_WIDE_THRESHOLD_PX, sanitizeLabel } from "./types.js";
import { createWindowDrawers } from "./window_shell_drawers.js";
import { createWindowHeader } from "./window_shell_header.js";

const MAX_MOUNT_ERROR_LENGTH = 280;
const PRESENTATION_EXIT_LABELS = Object.freeze({
    "app-fullscreen": "Exit fullscreen (Esc)",
    "os-fullscreen": "Exit fullscreen (Esc)",
    "pane-full": "Exit full mode (Esc)",
});

/**
 * Creates one mounted Window Shell DOM frame and frozen plugin capability handle.
 * @param {{ callbacks: { onBeforeCloseError?: (windowId: string, pluginId: string, error: unknown) => void, onClose: (windowId: string) => void, onDrawerStateChange: (windowId: string, patch: Record<string, unknown>, changeOptions?: WindowDrawerStateUpdateOptions) => void, onDropTargetsChanged?: (windowId: string, acceptedTypes: ReadonlyArray<string>) => void, onError?: ((topic: string, error: unknown) => void) | null, onExitPresentationMode?: ((windowId: string) => Promise<WindowPresentationMode> | WindowPresentationMode) | null, onFocus: (windowId: string, focusMeta?: { target?: EventTarget | null, trigger: string }) => void, onFocusTrace?: ((detail: { action: "blur_active" | "focus_tile", prevActiveElement?: HTMLElement | null, source?: "last-descendant" | "overlay-drawer" | "root", targetElement?: HTMLElement | null, windowId: string }) => void) | null, onOpenActionMenu: (windowId: string, anchorElement: HTMLElement) => void, onProgrammaticFocusChange?: ((active: boolean) => void) | null, onRegisterClipboardTarget?: (windowId: string, pluginId: string, spec: ClipboardTargetSpec) => () => void, onRegisterStateProvider?: (windowId: string, pluginId: string, provider: WindowStateProvider, isAlive: () => boolean) => WindowStateProviderHandle, onSetPresentationMode?: ((windowId: string, mode: WindowPresentationMode) => Promise<WindowPresentationMode> | WindowPresentationMode) | null, onStartDrawerResize: (event: PointerEvent, windowId: string, side: "left" | "right" | "bottom") => void, onStartTransferDrag?: (windowId: string, pointerEvent: PointerEvent, spec: WindowTransferDragSpec) => Promise<Readonly<WindowTransferResult>>, onStartWindowDrag: (event: PointerEvent, windowId: string) => void, onToggleMaximize: (windowId: string) => void, onUnregisterClipboardWindow?: (windowId: string) => void, onUpdateMeta: (windowId: string, patch: Record<string, unknown>) => void }, documentObject: Document, record: TileWindowRecord }} options Shell construction options.
 * @returns {MountedWindowShell & { blurIfFocusedInside: () => void, captureCloseState: () => unknown, focusTile: () => void }}
 */
export function createWindowShell(options) {
    const { callbacks, documentObject, record } = options;
    const windowId = record.windowId;
    const abortController = new AbortController();

    const reportError = (topic, error) => {
        if (typeof callbacks?.onError !== "function") {
            return;
        }
        try {
            callbacks.onError(topic, error);
        } catch {
            // Isolate diagnostic reporter failures from window shell stability.
        }
    };

    /** @type {Set<() => Promise<boolean> | boolean>} */
    const beforeCloseGuards = new Set();
    /** @type {(() => unknown) | null} */
    let captureCloseStateHandler = null;
    /** @type {Set<() => void>} */
    const clipboardTargetDisposers = new Set();
    /** @type {Set<RegisteredWindowDropTarget>} */
    const dropTargets = new Set();
    /** @type {Set<(event: ExternalFileDropEvent) => void>} */
    const externalFileDropHandlers = new Set();
    /** @type {Set<{ listener: (detail: { mode: WindowPresentationMode, previousMode: WindowPresentationMode }) => void, suppressShellExitControl: boolean }>} */
    const presentationModeListeners = new Set();
    /** @type {Set<() => void>} */
    const stateProviderDisposers = new Set();

    let currentWidthPx = 800;
    let currentHeightPx = 600;
    let dragSourceKeepAlive = false;
    let headerMode = "pinned";
    let isDisposed = false;
    let isMountingPlugin = false;
    let hasAppliedGeometry = false;
    let lastLeftPx = Number.NaN;
    let lastTopPx = Number.NaN;
    let lastWidthPx = -1;
    let lastHeightPx = -1;
    let lastSizeClass = "wide";
    let lastFocused = false;
    let lastHidden = false;
    /** @type {WindowPresentationMode} */
    let presentationMode = "normal";
    /** @type {"valid" | "rejected" | null} */
    let transferDropState = null;
    /** @type {HTMLElement | null} */
    let lastFocusedDescendant = null;
    /** @type {(() => unknown) | null} */
    let pluginCleanup = null;
    let suppressingProgrammaticFocusDepth = 0;

    const root = documentObject.createElement("section");
    root.className = "tile-window";
    root.tabIndex = -1;
    root.dataset.windowId = windowId;
    root.dataset.pluginId = record.pluginId;
    root.dataset.typeId = record.typeId;
    root.dataset.focused = "false";
    root.dataset.headerMode = headerMode;
    root.dataset.presentationMode = presentationMode;
    root.dataset.sizeClass = "wide";
    root.setAttribute("role", "region");
    root.setAttribute("aria-label", record.title);

    const hoverSensor = documentObject.createElement("div");
    hoverSensor.className = "tile-window-hover-sensor";
    hoverSensor.setAttribute("aria-hidden", "true");

    const presentationExitZone = documentObject.createElement("div");
    presentationExitZone.className = "tile-window-presentation-exit-zone";
    presentationExitZone.hidden = true;

    const presentationExitBtn = documentObject.createElement("button");
    presentationExitBtn.type = "button";
    presentationExitBtn.className = "tile-window-presentation-exit-btn";
    presentationExitBtn.title = "Exit full mode (Esc)";
    presentationExitBtn.setAttribute("aria-label", "Exit full mode (Esc)");
    const presentationExitLabel = documentObject.createElement("span");
    presentationExitLabel.className = "tile-window-presentation-exit-label";
    presentationExitLabel.textContent = "Exit full mode";
    presentationExitBtn.append(
        createShellIcon(documentObject, "restore", "ui-icon-xs"),
        presentationExitLabel
    );
    presentationExitBtn.addEventListener(
        "click",
        (event) => {
            event.stopPropagation();
            if (!isDisposed) {
                void callbacks.onExitPresentationMode?.(windowId);
            }
        },
        { signal: abortController.signal }
    );
    presentationExitZone.appendChild(presentationExitBtn);

    const syncPresentationExitControl = () => {
        const isSuppressedByPlugin = [...presentationModeListeners].some(
            (entry) => entry.suppressShellExitControl
        );
        const visible = presentationMode !== "normal" && !isSuppressedByPlugin;
        presentationExitZone.hidden = !visible;
        if (visible) {
            const label = PRESENTATION_EXIT_LABELS[presentationMode] ?? "Exit full mode (Esc)";
            presentationExitBtn.title = label;
            presentationExitBtn.setAttribute("aria-label", label);
            presentationExitLabel.textContent =
                presentationMode === "pane-full" ? "Exit full mode" : "Exit fullscreen";
        }
    };

    const body = documentObject.createElement("div");
    body.className = "tile-window-body";

    const centerColumn = documentObject.createElement("div");
    centerColumn.className = "tile-window-center-column";

    const surface = documentObject.createElement("div");
    surface.className = "tile-window-surface";

    const runWithProgrammaticFocusGuard = (operation) => {
        suppressingProgrammaticFocusDepth += 1;
        if (suppressingProgrammaticFocusDepth === 1) {
            callbacks?.onProgrammaticFocusChange?.(true);
        }
        try {
            operation();
        } finally {
            suppressingProgrammaticFocusDepth -= 1;
            if (suppressingProgrammaticFocusDepth === 0) {
                callbacks?.onProgrammaticFocusChange?.(false);
            }
        }
    };

    const blurActiveElementIfInsideRoot = () => {
        const activeElement = /** @type {HTMLElement | null} */ (
            documentObject.activeElement ?? null
        );
        if (activeElement && root.contains(activeElement)) {
            if (typeof activeElement.blur === "function") {
                callbacks?.onFocusTrace?.({
                    action: "blur_active",
                    targetElement: activeElement,
                    windowId,
                });
                runWithProgrammaticFocusGuard(() => {
                    activeElement.blur();
                });
            }
        }
    };

    const focusTile = () => {
        if (isDisposed || lastHidden) {
            return;
        }
        const activeElement = /** @type {HTMLElement | null} */ (
            documentObject.activeElement ?? null
        );
        if (
            activeElement &&
            root.contains(activeElement) &&
            !hasHiddenOrInertAncestor(activeElement, root) &&
            !isElementCssHidden(activeElement, root, documentObject)
        ) {
            return;
        }
        runWithProgrammaticFocusGuard(() => {
            if (drawersController.focusActiveOverlayDrawer()) {
                callbacks?.onFocusTrace?.({
                    action: "focus_tile",
                    prevActiveElement: activeElement,
                    source: "overlay-drawer",
                    targetElement: /** @type {HTMLElement | null} */ (
                        documentObject.activeElement ?? null
                    ),
                    windowId,
                });
                return;
            }
            const candidate = lastFocusedDescendant;
            if (
                candidate &&
                candidate !== root &&
                !isIframeElement(candidate) &&
                root.contains(candidate) &&
                !/** @type {{ disabled?: boolean }} */ (candidate).disabled &&
                !hasHiddenOrInertAncestor(candidate, root) &&
                !isElementCssHidden(candidate, root, documentObject) &&
                typeof candidate.focus === "function"
            ) {
                callbacks?.onFocusTrace?.({
                    action: "focus_tile",
                    prevActiveElement: activeElement,
                    source: "last-descendant",
                    targetElement: candidate,
                    windowId,
                });
                candidate.focus({ preventScroll: true });
                if (documentObject.activeElement === candidate) {
                    return;
                }
                lastFocusedDescendant = null;
            } else if (candidate !== null) {
                lastFocusedDescendant = null;
            }
            if (typeof root.focus === "function") {
                callbacks?.onFocusTrace?.({
                    action: "focus_tile",
                    prevActiveElement: activeElement,
                    source: "root",
                    targetElement: root,
                    windowId,
                });
                root.focus({ preventScroll: true });
            }
        });
    };

    const headerController = createWindowHeader({
        callbacks: {
            onClose: () => callbacks.onClose(windowId),
            onFocus: () => callbacks.onFocus(windowId, { trigger: "window-header" }),
            onOpenActionMenu: (anchorElement) =>
                callbacks.onOpenActionMenu(windowId, anchorElement),
            onStartWindowDrag: (event) => callbacks.onStartWindowDrag(event, windowId),
            onToggleDrawer: (side) => drawersController.toggleDrawer(side),
            onToggleMaximize: () => callbacks.onToggleMaximize(windowId),
            onUpdateMeta: (patch) => callbacks.onUpdateMeta(windowId, patch),
        },
        documentObject,
        isDisposed: () => isDisposed,
        record,
        root,
        signal: abortController.signal,
        surface,
    });

    const drawersController = createWindowDrawers({
        body,
        callbacks: {
            onDrawerStateChange: (patch, changeOptions) =>
                callbacks.onDrawerStateChange(windowId, patch, changeOptions),
            onError: callbacks?.onError,
            onStartDrawerResize: (event, side) =>
                callbacks.onStartDrawerResize(event, windowId, side),
        },
        centerColumn,
        documentObject,
        getGeometry: () => ({ height: currentHeightPx, width: currentWidthPx }),
        isDisposed: () => isDisposed,
        isHidden: () => lastHidden,
        isMountingPlugin: () => isMountingPlugin,
        isSuppressed: () => presentationMode !== "normal",
        normalizeCleanup,
        onFocusTile: focusTile,
        onSyncDrawerToggles: headerController.syncDrawerToggles,
        record,
        renderMountErrorFallback,
        root,
        signal: abortController.signal,
        surface,
    });

    root.append(hoverSensor, headerController.header, presentationExitZone, body);

    root.addEventListener(
        "pointerdown",
        (event) => {
            callbacks.onFocus(windowId, { target: event?.target ?? null, trigger: "pointerdown" });
            if (event.altKey && event.button === 0) {
                event.preventDefault();
                callbacks.onStartWindowDrag(event, windowId);
            }
        },
        { capture: true, signal: abortController.signal }
    );

    root.addEventListener(
        "focusin",
        (event) => {
            const target = /** @type {HTMLElement | null} */ (
                event?.target ?? documentObject.activeElement ?? null
            );
            if (target && target !== root && root.contains(target) && !isIframeElement(target)) {
                lastFocusedDescendant = target;
            }
            if (suppressingProgrammaticFocusDepth > 0) {
                return;
            }
            callbacks.onFocus(windowId, { target, trigger: "focusin" });
        },
        { signal: abortController.signal }
    );

    const collectAcceptedDropTypes = () => {
        /** @type {Array<string>} */
        const aggregated = [];
        for (const target of dropTargets) {
            for (const transferType of target.accepts) {
                if (!aggregated.includes(transferType)) {
                    aggregated.push(transferType);
                }
            }
        }
        return Object.freeze(aggregated);
    };

    const dispatchTileVisibility = (visible) => {
        if (isDisposed || typeof surface.dispatchEvent !== "function") {
            return;
        }
        const CustomEventCtor =
            /** @type {{ CustomEvent?: typeof CustomEvent } | null | undefined} */ (
                documentObject.defaultView ?? globalThis
            )?.CustomEvent;
        const event =
            typeof CustomEventCtor === "function"
                ? new CustomEventCtor("stratomicon:tile-visibility", {
                      bubbles: false,
                      detail: { visible },
                  })
                : /** @type {Event} */ (
                      /** @type {unknown} */ ({
                          bubbles: false,
                          detail: { visible },
                          type: "stratomicon:tile-visibility",
                      })
                  );
        surface.dispatchEvent(event);
    };

    const syncHiddenPresentation = () => {
        const keepAliveWhileHidden = lastHidden && dragSourceKeepAlive;
        root.classList.toggle("is-hidden-tile", lastHidden && !keepAliveWhileHidden);
        root.classList.toggle("is-transfer-keepalive-hidden", keepAliveWhileHidden);
        root.setAttribute("aria-hidden", lastHidden ? "true" : "false");
        root.inert = lastHidden && !keepAliveWhileHidden;
    };

    /** @type {WindowShellApi} */
    const windowShellApi = Object.freeze({
        activateDrawerView(side, viewId) {
            drawersController.activateDrawerView(side, viewId);
        },
        close() {
            if (!isDisposed) {
                callbacks.onClose(windowId);
            }
        },
        exitPresentationMode() {
            if (isDisposed || typeof callbacks?.onExitPresentationMode !== "function") {
                return Promise.resolve(presentationMode);
            }
            return Promise.resolve(callbacks.onExitPresentationMode(windowId));
        },
        focus() {
            if (!isDisposed) {
                callbacks.onFocus(windowId, { trigger: "window-shell-api" });
            }
        },
        getMetrics: () => ({
            drawerMode:
                /** @type {"docked" | "overlay"} */ (
                    root.dataset.drawerMode === "overlay" ? "overlay" : "docked"
                ),
            height: currentHeightPx,
            presentationMode,
            sizeClass:
                /** @type {"compact" | "medium" | "wide"} */ (
                    root.dataset.sizeClass === "compact" || root.dataset.sizeClass === "medium"
                        ? root.dataset.sizeClass
                        : "wide"
                ),
            width: currentWidthPx,
        }),
        getPresentationMode: () => presentationMode,
        onBeforeClose(guard) {
            if (isDisposed || typeof guard !== "function") {
                return () => {};
            }
            beforeCloseGuards.add(guard);
            return () => beforeCloseGuards.delete(guard);
        },
        onCaptureCloseState(handler) {
            if (isDisposed || typeof handler !== "function") {
                return () => {};
            }
            captureCloseStateHandler = handler;
            return () => {
                if (captureCloseStateHandler === handler) {
                    captureCloseStateHandler = null;
                }
            };
        },
        onExternalFileDrop(handler) {
            if (isDisposed || typeof handler !== "function") {
                return () => {};
            }
            externalFileDropHandlers.add(handler);
            return () => externalFileDropHandlers.delete(handler);
        },
        onPresentationModeChange(listener, listenerOptions = {}) {
            if (isDisposed || typeof listener !== "function") {
                return () => {};
            }
            const entry = {
                listener,
                suppressShellExitControl: Boolean(listenerOptions?.suppressShellExitControl),
            };
            presentationModeListeners.add(entry);
            syncPresentationExitControl();
            return () => {
                if (presentationModeListeners.delete(entry) && !isDisposed) {
                    syncPresentationExitControl();
                }
            };
        },
        registerClipboardTarget(spec) {
            if (isDisposed || typeof callbacks?.onRegisterClipboardTarget !== "function") {
                return () => {};
            }
            const disposeTarget = callbacks.onRegisterClipboardTarget(windowId, record.pluginId, spec);
            if (typeof disposeTarget !== "function") {
                return () => {};
            }
            clipboardTargetDisposers.add(disposeTarget);
            let removed = false;
            return () => {
                if (removed) {
                    return;
                }
                removed = true;
                clipboardTargetDisposers.delete(disposeTarget);
                disposeTarget();
            };
        },
        registerDrawerView(side, spec) {
            return drawersController.registerDrawerView(side, spec);
        },
        registerDropTarget(spec) {
            if (
                isDisposed ||
                spec === null ||
                typeof spec !== "object" ||
                typeof spec.onDragOver !== "function" ||
                typeof spec.onDrop !== "function" ||
                dropTargets.size >= MAX_DROP_TARGETS_PER_WINDOW
            ) {
                return () => {};
            }
            const accepts = normalizeTransferTypes(spec.accepts);
            if (accepts.length === 0) {
                return () => {};
            }
            /** @type {RegisteredWindowDropTarget} */
            const entry = {
                accepts,
                onDragLeave: typeof spec.onDragLeave === "function" ? spec.onDragLeave : null,
                onDragOver: spec.onDragOver,
                onDrop: spec.onDrop,
            };
            dropTargets.add(entry);
            callbacks?.onDropTargetsChanged?.(windowId, collectAcceptedDropTypes());
            let removed = false;
            return () => {
                if (removed) {
                    return;
                }
                removed = true;
                if (dropTargets.delete(entry) && !isDisposed) {
                    callbacks?.onDropTargetsChanged?.(windowId, collectAcceptedDropTypes());
                }
            };
        },
        registerStateProvider(provider) {
            const makeNoopHandle = () => {
                const noop = () => {};
                /** @type {any} */ (noop).dispose = noop;
                /** @type {any} */ (noop).markDirty = () => {};
                return /** @type {WindowStateProviderHandle} */ (noop);
            };
            if (isDisposed || typeof callbacks?.onRegisterStateProvider !== "function") {
                return makeNoopHandle();
            }
            const handle = callbacks.onRegisterStateProvider(
                windowId,
                record.pluginId,
                provider,
                () => !isDisposed
            );
            if (typeof handle !== "function") {
                return makeNoopHandle();
            }
            stateProviderDisposers.add(handle);
            let removed = false;
            const dispose = () => {
                if (removed) {
                    return;
                }
                removed = true;
                stateProviderDisposers.delete(handle);
                handle();
            };
            /** @type {any} */ (dispose).dispose = dispose;
            /** @type {any} */ (dispose).markDirty = () => {
                if (
                    !removed &&
                    !isDisposed &&
                    typeof (/** @type {any} */ (handle).markDirty) === "function"
                ) {
                    /** @type {any} */ (handle).markDirty();
                }
            };
            return /** @type {WindowStateProviderHandle} */ (dispose);
        },
        setDirty(dirty) {
            headerController.setDirty(dirty);
        },
        setDrawerOpen(side, open) {
            drawersController.setDrawerOpen(side, open);
        },
        setHeaderActions(elements) {
            headerController.setHeaderActions(elements);
        },
        setHeaderBadge(text, tone = "info") {
            headerController.setHeaderBadge(text, tone);
        },
        setIcon(iconName) {
            headerController.setIcon(iconName);
        },
        setPresentationMode(mode) {
            if (isDisposed || typeof callbacks?.onSetPresentationMode !== "function") {
                return Promise.resolve(presentationMode);
            }
            return Promise.resolve(callbacks.onSetPresentationMode(windowId, mode));
        },
        setSubtitle(nextSubtitle) {
            headerController.setSubtitle(nextSubtitle);
        },
        setTitle(nextTitle) {
            headerController.setTitle(nextTitle);
        },
        startDrag(pointerEvent, spec) {
            if (isDisposed || typeof callbacks?.onStartTransferDrag !== "function") {
                return Promise.resolve(createRejectedTransferResult({ cancelled: true }));
            }
            return callbacks.onStartTransferDrag(windowId, pointerEvent, spec);
        },
    });

    const mountPluginContent = (typeSpec, workspaceId, mountExtras = {}) => {
        if (typeof typeSpec?.mount !== "function") {
            return;
        }
        isMountingPlugin = true;
        try {
            const cleanup = typeSpec.mount(
                Object.freeze({
                    container: surface,
                    launchParams: mountExtras?.launchParams ?? null,
                    restoredState: mountExtras?.restoredState ?? null,
                    signal: abortController.signal,
                    windowId,
                    windowShell: windowShellApi,
                    workspaceId,
                })
            );
            pluginCleanup = normalizeCleanup(cleanup);
        } catch (error) {
            pluginCleanup = null;
            reportError(`window.mount:${record.pluginId}:${windowId}`, error);
            renderMountErrorFallback(documentObject, surface, "Window failed to load", error);
        } finally {
            isMountingPlugin = false;
            drawersController.syncDrawerLayoutMode();
        }
    };

    return {
        applyGeometry(rect, optionsSnapshot) {
            const nextLeft = Math.round(rect.x);
            const nextTop = Math.round(rect.y);
            const nextWidth = Math.max(0, Math.round(rect.width));
            const nextHeight = Math.max(0, Math.round(rect.height));
            const widthChanged = nextWidth !== lastWidthPx;
            const heightChanged = nextHeight !== lastHeightPx;

            currentWidthPx = nextWidth;
            currentHeightPx = nextHeight;

            if (nextLeft !== lastLeftPx) {
                lastLeftPx = nextLeft;
                root.style.left = `${nextLeft}px`;
            }
            if (nextTop !== lastTopPx) {
                lastTopPx = nextTop;
                root.style.top = `${nextTop}px`;
            }
            if (widthChanged) {
                lastWidthPx = nextWidth;
                root.style.width = `${nextWidth}px`;
            }
            if (heightChanged) {
                lastHeightPx = nextHeight;
                root.style.height = `${nextHeight}px`;
            }

            const sizeClass =
                currentWidthPx >= WINDOW_WIDE_THRESHOLD_PX
                    ? "wide"
                    : currentWidthPx >= WINDOW_COMPACT_THRESHOLD_PX
                      ? "medium"
                      : "compact";
            if (sizeClass !== lastSizeClass) {
                lastSizeClass = sizeClass;
                root.dataset.sizeClass = sizeClass;
            }

            if (optionsSnapshot?.headerMode && optionsSnapshot.headerMode !== headerMode) {
                headerMode = optionsSnapshot.headerMode;
                root.dataset.headerMode = headerMode;
            }
            headerController.syncMaximizeState(optionsSnapshot?.isMaximized);

            if (!hasAppliedGeometry || widthChanged || heightChanged) {
                hasAppliedGeometry = true;
                drawersController.syncDrawerLayoutMode();
            }
        },
        blurIfFocusedInside: blurActiveElementIfInsideRoot,
        async canClose() {
            if (isDisposed || abortController.signal.aborted) {
                return false;
            }
            for (const guard of [...beforeCloseGuards]) {
                if (isDisposed || abortController.signal.aborted) {
                    return false;
                }
                /** @type {(() => void) | null} */
                let onAbort = null;
                try {
                    const guardResult = guard();
                    if (isDisposed || abortController.signal.aborted) {
                        return false;
                    }
                    let allowed = guardResult;
                    if (
                        guardResult !== null &&
                        guardResult !== undefined &&
                        typeof (/** @type {{ then?: unknown }} */ (guardResult)).then === "function"
                    ) {
                        const abortPromise = new Promise((resolve) => {
                            onAbort = () => resolve(false);
                            abortController.signal.addEventListener("abort", onAbort, {
                                once: true,
                            });
                        });
                        allowed = await Promise.race([guardResult, abortPromise]);
                    }
                    if (isDisposed || abortController.signal.aborted || allowed === false) {
                        return false;
                    }
                } catch (error) {
                    try {
                        callbacks?.onBeforeCloseError?.(windowId, record.pluginId, error);
                    } catch {
                        // Isolate diagnostic reporter failures during close guard evaluation.
                    }
                    if (isDisposed || abortController.signal.aborted) {
                        return false;
                    }
                    // Do not trap user from closing a window if a plugin guard throws.
                } finally {
                    if (onAbort !== null) {
                        abortController.signal.removeEventListener("abort", onAbort);
                    }
                }
            }
            return !isDisposed && !abortController.signal.aborted;
        },
        captureCloseState() {
            if (isDisposed || typeof captureCloseStateHandler !== "function") {
                return null;
            }
            try {
                return captureCloseStateHandler() ?? null;
            } catch (error) {
                reportError(`window.capture_close_state:${record.pluginId}:${windowId}`, error);
                return null;
            }
        },
        closeOverlayDrawers: () => drawersController.closeOverlayDrawers(),
        deliverExternalFileDrop(payload) {
            let handled = false;
            for (const handler of [...externalFileDropHandlers]) {
                try {
                    handler(payload);
                    handled = true;
                } catch (error) {
                    reportError(
                        `window.external_file_drop:${record.pluginId}:${windowId}`,
                        error
                    );
                }
            }
            return handled;
        },
        dispose() {
            if (isDisposed) {
                return;
            }
            isDisposed = true;
            lastFocusedDescendant = null;
            blurActiveElementIfInsideRoot();
            beforeCloseGuards.clear();
            captureCloseStateHandler = null;
            for (const disposeTarget of [...clipboardTargetDisposers]) {
                try {
                    disposeTarget();
                } catch (error) {
                    reportError(
                        `window.dispose_clipboard_target:${record.pluginId}:${windowId}`,
                        error
                    );
                }
            }
            clipboardTargetDisposers.clear();
            for (const disposeProvider of [...stateProviderDisposers]) {
                try {
                    disposeProvider();
                } catch (error) {
                    reportError(
                        `window.dispose_state_provider:${record.pluginId}:${windowId}`,
                        error
                    );
                }
            }
            stateProviderDisposers.clear();
            callbacks?.onUnregisterClipboardWindow?.(windowId);
            dropTargets.clear();
            externalFileDropHandlers.clear();
            presentationModeListeners.clear();
            dragSourceKeepAlive = false;
            transferDropState = null;
            root.classList.remove(
                "is-transfer-drop-valid",
                "is-transfer-drop-rejected",
                "is-transfer-keepalive-hidden"
            );
            callbacks?.onDropTargetsChanged?.(windowId, Object.freeze([]));
            abortController.abort();
            drawersController.dispose();
            /** @type {unknown} */
            let cleanupResult = null;
            if (typeof pluginCleanup === "function") {
                const cleanupFunction = pluginCleanup;
                pluginCleanup = null;
                try {
                    cleanupResult = cleanupFunction();
                } catch (error) {
                    reportError(`window.cleanup:${record.pluginId}:${windowId}`, error);
                }
            }
            if (
                cleanupResult !== null &&
                cleanupResult !== undefined &&
                typeof (/** @type {{ then?: unknown }} */ (cleanupResult)).then === "function"
            ) {
                root.hidden = true;
                root.classList.add("is-hidden-tile");
                root.setAttribute("aria-hidden", "true");
                if ("inert" in root) {
                    root.inert = true;
                }
                void Promise.resolve(cleanupResult)
                    .catch((error) => {
                        reportError(`window.cleanup_async:${record.pluginId}:${windowId}`, error);
                    })
                    .finally(() => {
                        root.remove();
                    });
                return;
            }
            root.remove();
        },
        focusTile,
        getAcceptedDropTypes: collectAcceptedDropTypes,
        getBodyClientRect: () =>
            typeof body.getBoundingClientRect === "function"
                ? body.getBoundingClientRect()
                : typeof root.getBoundingClientRect === "function"
                  ? root.getBoundingClientRect()
                  : null,
        getDrawerAvailability: () => drawersController.getDrawerAvailability(),
        getDrawerState: () => drawersController.getDrawerState(),
        getDropTargets: () => [...dropTargets],
        getPresentationMode: () => presentationMode,
        hasExternalFileDropHandlers: () => externalFileDropHandlers.size > 0,
        mountPlugin: mountPluginContent,
        root,
        setDragSourceKeepAlive(active) {
            const nextKeepAlive = Boolean(active);
            if (nextKeepAlive === dragSourceKeepAlive) {
                return;
            }
            dragSourceKeepAlive = nextKeepAlive;
            if (!isDisposed) {
                syncHiddenPresentation();
                if (lastHidden && !dragSourceKeepAlive) {
                    blurActiveElementIfInsideRoot();
                }
            }
        },
        setDrawerHeightLive: (nextHeightPx) => drawersController.setDrawerHeightLive(nextHeightPx),
        setDrawerWidthLive: (side, nextWidthPx) =>
            drawersController.setDrawerWidthLive(side, nextWidthPx),
        setExternalDrawerMirror: (mirrorConfig) =>
            drawersController.setExternalDrawerMirror(mirrorConfig),
        setFocused(focused) {
            const nextFocused = Boolean(focused);
            if (!nextFocused && !dragSourceKeepAlive) {
                blurActiveElementIfInsideRoot();
            }
            if (nextFocused !== lastFocused) {
                lastFocused = nextFocused;
                root.dataset.focused = nextFocused ? "true" : "false";
            }
        },
        setHidden(hidden) {
            const nextHidden = Boolean(hidden);
            if (nextHidden && !dragSourceKeepAlive) {
                blurActiveElementIfInsideRoot();
            }
            if (nextHidden !== lastHidden) {
                lastHidden = nextHidden;
                syncHiddenPresentation();
                dispatchTileVisibility(!nextHidden);
            }
        },
        setPresentationModeState(nextMode, previousMode = presentationMode) {
            if (isDisposed) {
                return;
            }
            const normalized =
                nextMode === "pane-full" ||
                nextMode === "app-fullscreen" ||
                nextMode === "os-fullscreen"
                    ? nextMode
                    : "normal";
            const prev =
                previousMode === "pane-full" ||
                previousMode === "app-fullscreen" ||
                previousMode === "os-fullscreen"
                    ? previousMode
                    : "normal";
            if (normalized === presentationMode && root.dataset.presentationMode === normalized) {
                return;
            }
            presentationMode = normalized;
            root.dataset.presentationMode = normalized;
            syncPresentationExitControl();
            drawersController.syncDrawerLayoutMode();
            const detail = Object.freeze({ mode: normalized, previousMode: prev });
            for (const entry of [...presentationModeListeners]) {
                try {
                    entry.listener(detail);
                } catch (error) {
                    reportError(`window.presentation_mode:${record.pluginId}:${windowId}`, error);
                }
            }
        },
        setTransferDropState(nextState) {
            const normalized =
                nextState === "valid" || nextState === "rejected" ? nextState : null;
            if (normalized === transferDropState) {
                return;
            }
            transferDropState = normalized;
            root.classList.toggle("is-transfer-drop-valid", normalized === "valid");
            root.classList.toggle("is-transfer-drop-rejected", normalized === "rejected");
        },
        syncRecord(nextRecord) {
            headerController.syncRecordMeta(nextRecord);
            drawersController.syncRecordDrawerState(nextRecord.drawerState);
        },
        toggleDrawer: (side, explicitOpen = null) =>
            drawersController.toggleDrawer(side, explicitOpen),
        typeId: record.typeId,
        windowId,
        windowShellApi,
    };
}

function isElementCssHidden(element, stopAt, documentObject) {
    const view = documentObject?.defaultView;
    const getComputedStyleFn = view?.getComputedStyle;
    if (typeof getComputedStyleFn !== "function") {
        return false;
    }
    let current = /** @type {any} */ (element);
    while (current !== null && current !== undefined) {
        try {
            const style = getComputedStyleFn.call(view, current);
            if (
                style &&
                (style.display === "none" ||
                    style.visibility === "hidden" ||
                    style.visibility === "collapse")
            ) {
                return true;
            }
        } catch {
            return false;
        }
        if (current === stopAt) {
            break;
        }
        current = current.parentNode ?? null;
    }
    return false;
}

function isIframeElement(element) {
    return typeof element?.tagName === "string" && element.tagName.toUpperCase() === "IFRAME";
}

function normalizeCleanup(handle) {
    if (typeof handle === "function") {
        return /** @type {() => unknown} */ (handle);
    }
    if (
        typeof handle === "object" &&
        handle !== null &&
        typeof (/** @type {{ dispose?: unknown }} */ (handle).dispose) === "function"
    ) {
        return () => /** @type {{ dispose: () => unknown }} */ (handle).dispose();
    }
    return null;
}

function renderMountErrorFallback(documentObject, container, headingText, error) {
    const card = documentObject.createElement("div");
    card.className = "plugin-sandbox-error-card";
    const heading = documentObject.createElement("div");
    heading.className = "plugin-sandbox-error-title";
    heading.textContent = headingText;
    const message = documentObject.createElement("p");
    message.className = "plugin-sandbox-error-message";
    const detail =
        error instanceof Error && error.message.length > 0
            ? sanitizeLabel(error.message, MAX_MOUNT_ERROR_LENGTH, "Plugin mount failed.")
            : "Plugin mount failed.";
    message.textContent = detail;
    card.append(heading, message);
    container.replaceChildren(card);
}
