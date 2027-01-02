// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Shell Host viewport observers, responsive presentation-policy reconciliation, lifecycle/unload
 * hooks, rate-limited global UI error handlers, workspace store subscriber, and transport streams.
 */

import { isEditableTarget } from "../shared/dom.js";
import { computeSubtreeMinSize } from "../tiling/layout_solver.js";
import { resolvePresentationPolicy } from "../tiling/responsive_policy.js";
import { ULTRAWIDE_BREAKPOINT_PX } from "../tiling/types.js";
import {
    describeDiagnosticElement,
    formatHoverPointerInfo,
    logShellDiagnostic,
    logShellDiagnosticLazy,
    shouldEmitShellDiagnostic,
    startShellPerfSpan,
} from "./diagnostics.js";
import { formatShellError } from "./dom.js";

const CLOSING_PRUNE_REASONS = new Set(["hydrate", "plugin-unloaded", "reset", "window-closed"]);
const DEFAULT_IDLE_MEMORY_TRIM_DELAY_MS = 30_000;
const DEFAULT_UNFOCUSED_BACKEND_TRIM_DELAY_MS = 60_000;
const DIRTY_SESSION_REASONS = new Set([
    "layout",
    "mode",
    "redo",
    "undo",
    "window-closed",
    "window-meta",
    "window-opened",
    "workspace",
]);
const FALLBACK_STAGE_HEIGHT_PX = 800;
const FALLBACK_STAGE_WIDTH_PX = 1280;
const FOCUS_OSCILLATION_DAMP_MS = 150;
const FOCUS_OSCILLATION_STREAK_THRESHOLD = 2;
const FOCUS_OSCILLATION_WINDOW_MS = 250;
const FOCUS_SWITCH_MIN_INTERVAL_MS = 100;
const KNOWN_WINDOWS_SKIP_REASONS = new Set(["chrome", "focus", "window-meta"]);
const MAX_DEFERRED_TRANSPORT_DIAGNOSTICS = 8;
const MAX_UI_ERRORS_PER_SECOND = 10;
const NON_EXPLICIT_FOCUS_TRIGGERS = new Set([
    "focusin",
    "hover-pointermove",
    "hover-pointerover",
    "window-blur-iframe",
]);
const POPOVER_CLOSE_REASONS = new Set(["hydrate", "reset", "workspace"]);
const PRESET_SYNC_REASONS = new Set(["hydrate", "layout", "redo", "reset", "undo", "workspace"]);
const RECONCILE_PERF_THRESHOLD_MS = 2;
const RIBBON_DESKTOP_WIDTH_PX = 44;
const STRUCTURAL_CANCEL_REASONS = new Set([
    "hydrate",
    "layout",
    "mode",
    "plugin-unloaded",
    "redo",
    "reset",
    "undo",
    "window-closed",
    "window-opened",
    "workspace",
]);
const TOPBAR_HEIGHT_PX = 36;

/**
 * Binds `visibilitychange`, `blur`/`focus`, `pagehide`, `beforeunload`, idle memory trimming,
 * and global UI error listeners.
 * @param {{ addListener: (target: any, eventName: string, handler: Function, useCapture?: boolean) => void, disposers: Array<() => void>, documentObject: Document, globalObject: StratomiconGlobalObject, idleMemoryTrimDelayMs?: number, pluginManager: ShellPluginManager, sessionStateController: any, state: ShellHostState, unfocusedMemoryTrimDelayMs?: number, workspaceStore?: TileWorkspaceStore | null }} context Lifecycle observer context.
 */
export function bindLifecycleUnloadListeners(context) {
    const {
        addListener,
        disposers,
        documentObject,
        globalObject,
        idleMemoryTrimDelayMs,
        pluginManager,
        sessionStateController,
        state,
        unfocusedMemoryTrimDelayMs,
        workspaceStore = null,
    } = context;
    const delayMs =
        typeof idleMemoryTrimDelayMs === "number" &&
        Number.isFinite(idleMemoryTrimDelayMs) &&
        idleMemoryTrimDelayMs >= 0
            ? idleMemoryTrimDelayMs
            : DEFAULT_IDLE_MEMORY_TRIM_DELAY_MS;
    const unfocusedDelayMs =
        typeof unfocusedMemoryTrimDelayMs === "number" &&
        Number.isFinite(unfocusedMemoryTrimDelayMs) &&
        unfocusedMemoryTrimDelayMs >= 0
            ? unfocusedMemoryTrimDelayMs
            : DEFAULT_UNFOCUSED_BACKEND_TRIM_DELAY_MS;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let idleMemoryTrimTimer = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let unfocusedBackendTrimTimer = null;
    let isWindowFocused = true;

    const clearIdleMemoryTrimTimer = () => {
        if (idleMemoryTrimTimer !== null) {
            clearTimeout(idleMemoryTrimTimer);
            idleMemoryTrimTimer = null;
        }
    };

    const clearUnfocusedBackendTrimTimer = () => {
        if (unfocusedBackendTrimTimer !== null) {
            clearTimeout(unfocusedBackendTrimTimer);
            unfocusedBackendTrimTimer = null;
        }
    };

    const scheduleIdleMemoryTrim = () => {
        clearIdleMemoryTrimTimer();
        clearUnfocusedBackendTrimTimer();
        if (documentObject.visibilityState !== "hidden") {
            return;
        }
        idleMemoryTrimTimer = setTimeout(() => {
            idleMemoryTrimTimer = null;
            if (!state.disposed && documentObject.visibilityState === "hidden") {
                pluginManager.trimLazyPluginRuntimes();
                workspaceStore?.trimMemory?.();
                if (typeof state.transport?.trimMemory === "function") {
                    void state.transport.trimMemory().catch(() => {});
                }
            }
        }, delayMs);
    };

    const scheduleUnfocusedBackendTrim = () => {
        clearUnfocusedBackendTrimTimer();
        if (isWindowFocused || documentObject.visibilityState === "hidden") {
            return;
        }
        unfocusedBackendTrimTimer = setTimeout(() => {
            unfocusedBackendTrimTimer = null;
            if (!state.disposed && !isWindowFocused && documentObject.visibilityState !== "hidden") {
                if (typeof state.transport?.trimMemory === "function") {
                    void state.transport.trimMemory().catch(() => {});
                }
            }
        }, unfocusedDelayMs);
    };

    const markWindowActive = () => {
        isWindowFocused = true;
        clearUnfocusedBackendTrimTimer();
    };

    addListener(documentObject, "visibilitychange", () => {
        if (documentObject.visibilityState === "hidden") {
            void sessionStateController.flush({ immediate: true });
            scheduleIdleMemoryTrim();
        } else {
            clearIdleMemoryTrimTimer();
            if (!isWindowFocused) {
                scheduleUnfocusedBackendTrim();
            }
        }
    });
    addListener(globalObject, "blur", () => {
        if (documentObject.activeElement?.tagName?.toUpperCase() === "IFRAME") {
            return;
        }
        isWindowFocused = false;
        scheduleUnfocusedBackendTrim();
    });
    addListener(globalObject, "focus", markWindowActive);
    addListener(documentObject, "pointerdown", markWindowActive, true);
    addListener(documentObject, "keydown", markWindowActive, true);
    addListener(globalObject, "pagehide", () => {
        void sessionStateController.flush({ immediate: true, keepalive: true });
    });
    addListener(globalObject, "beforeunload", () => {
        void sessionStateController.flush({ immediate: true, keepalive: true });
    });

    bindGlobalUiErrorHandlers(addListener, globalObject, state);
    disposers.push(clearIdleMemoryTrimTimer, clearUnfocusedBackendTrimTimer);
}

/**
 * Attaches rAF-coalesced `resize`, `ResizeObserver`, `(pointer: coarse)`, and lazy
 * `(prefers-color-scheme: light)` media-query observers.
 * @param {{ addListener: (target: any, eventName: string, handler: Function, useCapture?: boolean) => void, disposers: Array<() => void>, globalObject: StratomiconGlobalObject, isDisposed: () => boolean, onCoarsePointerChange: (isCoarse: boolean) => void, onColorSchemeChange?: (isLight: boolean) => void, onReconcile: () => void, onStageRectChange: (nextRect: TileRect | null) => void, stageElement: HTMLElement | null }} context Viewport observer context.
 * @returns {{ ensureColorSchemeObserver: () => MediaQueryList | null }}
 */
export function bindViewportObservers(context) {
    const {
        addListener,
        disposers,
        globalObject,
        isDisposed,
        onCoarsePointerChange,
        onColorSchemeChange,
        onReconcile,
        onStageRectChange,
        stageElement,
    } = context;
    /** @type {number | null} */
    let pendingFrameId = null;
    let observerDisposed = false;

    const cancelScheduledReconcile = () => {
        observerDisposed = true;
        if (pendingFrameId !== null) {
            if (typeof globalObject?.cancelAnimationFrame === "function") {
                globalObject.cancelAnimationFrame(pendingFrameId);
            }
            pendingFrameId = null;
        }
    };
    disposers.push(cancelScheduledReconcile);

    const scheduleReconcile = () => {
        if (observerDisposed || isDisposed?.()) {
            return;
        }
        if (typeof globalObject?.requestAnimationFrame !== "function") {
            onReconcile();
            return;
        }
        if (pendingFrameId !== null) {
            return;
        }
        pendingFrameId = globalObject.requestAnimationFrame(() => {
            pendingFrameId = null;
            if (!observerDisposed && !isDisposed?.()) {
                onReconcile();
            }
        });
    };

    addListener(globalObject, "resize", () => {
        onStageRectChange?.(null);
        scheduleReconcile();
    });

    const ResizeObserverCtor = globalObject?.ResizeObserver;
    if (typeof ResizeObserverCtor === "function" && stageElement) {
        try {
            const observer = new ResizeObserverCtor((entries) => {
                const lastEntry =
                    Array.isArray(entries) && entries.length > 0
                        ? entries[entries.length - 1]
                        : null;
                const contentRect = lastEntry?.contentRect ?? null;
                if (
                    contentRect &&
                    Number.isFinite(contentRect.width) &&
                    Number.isFinite(contentRect.height) &&
                    contentRect.width > 0 &&
                    contentRect.height > 0
                ) {
                    onStageRectChange?.({
                        height: contentRect.height,
                        width: contentRect.width,
                        x: 0,
                        y: 0,
                    });
                } else {
                    onStageRectChange?.(null);
                }
                scheduleReconcile();
            });
            observer.observe(stageElement);
            disposers.push(() => observer.disconnect());
        } catch {
            // Ignore ResizeObserver restrictions in minimal environments.
        }
    }

    if (typeof globalObject?.matchMedia === "function") {
        const mediaQuery = globalObject.matchMedia("(pointer: coarse)");
        onCoarsePointerChange?.(mediaQuery?.matches === true);
        if (mediaQuery && typeof mediaQuery.addEventListener === "function") {
            const handleMediaChange = (event) => {
                onCoarsePointerChange?.(
                    typeof event?.matches === "boolean"
                        ? event.matches
                        : mediaQuery.matches === true
                );
                scheduleReconcile();
            };
            mediaQuery.addEventListener("change", handleMediaChange);
            disposers.push(() => mediaQuery.removeEventListener("change", handleMediaChange));
        }
    }

    /** @type {MediaQueryList | null} */
    let colorSchemeQuery = null;
    /** @type {unknown} */
    let colorSchemeMatchMediaRef = null;
    /** @type {(() => void) | null} */
    let detachColorSchemeListener = null;

    const clearColorSchemeListener = () => {
        if (detachColorSchemeListener !== null) {
            detachColorSchemeListener();
            detachColorSchemeListener = null;
        }
        colorSchemeQuery = null;
        colorSchemeMatchMediaRef = null;
    };
    disposers.push(clearColorSchemeListener);

    const ensureColorSchemeObserver = () => {
        if (observerDisposed || isDisposed?.() || typeof globalObject?.matchMedia !== "function") {
            return null;
        }
        if (colorSchemeQuery !== null && colorSchemeMatchMediaRef === globalObject.matchMedia) {
            return colorSchemeQuery;
        }
        clearColorSchemeListener();
        const nextQuery = globalObject.matchMedia("(prefers-color-scheme: light)");
        colorSchemeQuery = nextQuery ?? null;
        colorSchemeMatchMediaRef = globalObject.matchMedia;
        if (nextQuery && typeof nextQuery.addEventListener === "function") {
            const handleColorSchemeChange = (event) => {
                if (observerDisposed || isDisposed?.()) {
                    return;
                }
                const isLight =
                    typeof event?.matches === "boolean"
                        ? event.matches
                        : nextQuery.matches === true;
                onColorSchemeChange?.(isLight);
            };
            nextQuery.addEventListener("change", handleColorSchemeChange);
            detachColorSchemeListener = () =>
                nextQuery.removeEventListener("change", handleColorSchemeChange);
        }
        return colorSchemeQuery;
    };

    return { ensureColorSchemeObserver };
}

/**
 * Creates the always-on Shell focus-switch rate limiter and oscillation circuit breaker shared
 * across `stage` focus inputs, keyboard/API focus actions, and `subscribeWorkspaceStore`.
 * Enforces a universal `100 ms` minimum interval between any two window focus switches across all
 * triggers, and damps repeated non-explicit (`hover`/`focusin`/`window-blur-iframe`) 2-window
 * bouncebacks and 3-window revisit cycles within `250 ms` for `150 ms` after `oscillationStreak >= 2`.
 * @param {ShellHostState | null | undefined} state Shared shell host state.
 * @param {{ minSwitchIntervalMs?: number, now?: () => number } | null} [breakerOptions] Optional timing overrides.
 * @returns {{ observeCommittedFocusChange: (detail: { getPointerInfo?: (() => string) | null, nextWindowId: string | null, nowMs?: number, previousWindowId: string | null, trigger: string }) => { deltaMs: number, oscillationStreak: number }, reset: () => void, shouldAllowFocusSwitch: (detail: { currentWindowId: string | null, getPointerInfo?: (() => string) | null, nowMs?: number, targetWindowId: string | null, trigger: string }) => boolean }}
 */
export function createFocusOscillationBreaker(state, breakerOptions = null) {
    const minSwitchIntervalMs =
        typeof breakerOptions?.minSwitchIntervalMs === "number" &&
        Number.isFinite(breakerOptions.minSwitchIntervalMs) &&
        breakerOptions.minSwitchIntervalMs >= 0
            ? breakerOptions.minSwitchIntervalMs
            : FOCUS_SWITCH_MIN_INTERVAL_MS;
    const readNowMs =
        typeof breakerOptions?.now === "function" ? breakerOptions.now : () => Date.now();
    /** @type {string | null} */
    let priorFocusedWindowId = null;
    /** @type {string | null} */
    let priorPriorFocusedWindowId = null;
    let lastFocusChangeAtMs = Number.NEGATIVE_INFINITY;
    let nonExplicitOscillationStreak = 0;
    let traceOscillationStreak = 0;
    let dampUntilMs = 0;

    const resetNonExplicitBreaker = () => {
        nonExplicitOscillationStreak = 0;
        dampUntilMs = 0;
        priorPriorFocusedWindowId = null;
    };

    const reset = () => {
        resetNonExplicitBreaker();
        priorFocusedWindowId = null;
        lastFocusChangeAtMs = Number.NEGATIVE_INFINITY;
        traceOscillationStreak = 0;
    };

    /**
     * @param {Record<string, boolean | number | string>} fields
     * @param {(() => string) | null} [getPointerInfo]
     */
    const emitDampedWarning = (fields, getPointerInfo = null) => {
        if (!state) {
            return;
        }
        const pointerInfo = typeof getPointerInfo === "function" ? getPointerInfo() : "";
        const payload =
            typeof pointerInfo === "string" && pointerInfo.length > 0
                ? { ...fields, pointer_info: pointerInfo }
                : fields;
        logShellDiagnostic(
            state,
            "warn",
            "ui",
            "shell.window.focus_oscillation_damped",
            payload,
            "Damped rapid non-explicit window focus oscillation."
        );
    };

    const isRapidRevisit = (candidateWindowId, deltaMs) =>
        candidateWindowId !== null &&
        deltaMs >= 0 &&
        deltaMs < FOCUS_OSCILLATION_WINDOW_MS &&
        (candidateWindowId === priorFocusedWindowId ||
            candidateWindowId === priorPriorFocusedWindowId);

    const shouldAllowFocusSwitch = (detail) => {
        const currentWindowId = detail?.currentWindowId ?? null;
        const targetWindowId = detail?.targetWindowId ?? null;
        const trigger =
            typeof detail?.trigger === "string" && detail.trigger.length > 0
                ? detail.trigger
                : "store";
        if (targetWindowId === null || targetWindowId === currentWindowId) {
            return true;
        }
        const nowMs =
            typeof detail?.nowMs === "number" && Number.isFinite(detail.nowMs)
                ? detail.nowMs
                : readNowMs();
        const deltaMs = Number.isFinite(lastFocusChangeAtMs)
            ? Math.max(0, nowMs - lastFocusChangeAtMs)
            : -1;
        if (minSwitchIntervalMs > 0 && deltaMs >= 0 && deltaMs < minSwitchIntervalMs) {
            if (state) {
                logShellDiagnosticLazy(state, "trace", "ui", "shell.window.focus_rate_limited", () => ({
                    delta_ms: deltaMs,
                    min_interval_ms: minSwitchIntervalMs,
                    previous_window_id: currentWindowId ?? "none",
                    target_window_id: targetWindowId,
                    trigger,
                }));
            }
            return false;
        }
        if (!NON_EXPLICIT_FOCUS_TRIGGERS.has(trigger)) {
            resetNonExplicitBreaker();
            return true;
        }
        if (dampUntilMs > 0) {
            if (nowMs < dampUntilMs) {
                return false;
            }
            dampUntilMs = 0;
            nonExplicitOscillationStreak = 0;
        }
        if (currentWindowId !== null && isRapidRevisit(targetWindowId, deltaMs)) {
            const candidateStreak = nonExplicitOscillationStreak + 1;
            if (candidateStreak >= FOCUS_OSCILLATION_STREAK_THRESHOLD) {
                nonExplicitOscillationStreak = candidateStreak;
                dampUntilMs = nowMs + FOCUS_OSCILLATION_DAMP_MS;
                emitDampedWarning(
                    {
                        damp_ms: FOCUS_OSCILLATION_DAMP_MS,
                        delta_ms: deltaMs,
                        oscillation_streak: nonExplicitOscillationStreak,
                        previous_window_id: currentWindowId,
                        target_window_id: targetWindowId,
                        trigger,
                    },
                    detail?.getPointerInfo ?? null
                );
                return false;
            }
        }
        return true;
    };

    const observeCommittedFocusChange = (detail) => {
        const previousWindowId = detail?.previousWindowId ?? null;
        const nextWindowId = detail?.nextWindowId ?? null;
        const trigger =
            typeof detail?.trigger === "string" && detail.trigger.length > 0
                ? detail.trigger
                : "store";
        const nowMs =
            typeof detail?.nowMs === "number" && Number.isFinite(detail.nowMs)
                ? detail.nowMs
                : readNowMs();
        const deltaMs = Number.isFinite(lastFocusChangeAtMs)
            ? Math.max(0, nowMs - lastFocusChangeAtMs)
            : -1;
        const isRevisit = previousWindowId !== null && isRapidRevisit(nextWindowId, deltaMs);
        traceOscillationStreak = isRevisit ? traceOscillationStreak + 1 : 0;
        if (!NON_EXPLICIT_FOCUS_TRIGGERS.has(trigger)) {
            resetNonExplicitBreaker();
        } else if (isRevisit) {
            nonExplicitOscillationStreak += 1;
            if (
                nonExplicitOscillationStreak >= FOCUS_OSCILLATION_STREAK_THRESHOLD &&
                nowMs >= dampUntilMs
            ) {
                dampUntilMs = nowMs + FOCUS_OSCILLATION_DAMP_MS;
                emitDampedWarning(
                    {
                        damp_ms: FOCUS_OSCILLATION_DAMP_MS,
                        delta_ms: deltaMs,
                        oscillation_streak: nonExplicitOscillationStreak,
                        previous_window_id: previousWindowId,
                        target_window_id: nextWindowId,
                        trigger,
                    },
                    detail?.getPointerInfo ?? null
                );
            }
        } else if (deltaMs < 0 || deltaMs >= FOCUS_OSCILLATION_WINDOW_MS) {
            nonExplicitOscillationStreak = 0;
        }
        if (NON_EXPLICIT_FOCUS_TRIGGERS.has(trigger)) {
            priorPriorFocusedWindowId =
                previousWindowId !== null && previousWindowId !== priorFocusedWindowId
                    ? priorFocusedWindowId
                    : priorPriorFocusedWindowId;
        } else {
            priorPriorFocusedWindowId = null;
        }
        priorFocusedWindowId = previousWindowId;
        if (previousWindowId !== null && nextWindowId !== null && previousWindowId !== nextWindowId) {
            lastFocusChangeAtMs = nowMs;
        }
        return { deltaMs, oscillationStreak: traceOscillationStreak };
    };

    return {
        observeCommittedFocusChange,
        reset,
        shouldAllowFocusSwitch,
    };
}

/**
 * Creates the viewport measurement, responsive presentation-policy, and stage/chrome reconciler.
 * @param {{ documentObject: Document, elements: Record<string, any>, getRibbonBar: () => any, getTilingStage: () => any, getTopBar: () => any, globalObject: StratomiconGlobalObject, state: ShellHostState, syncAppShellInert: () => void, workspaceStore: any }} context Viewport controller dependencies.
 */
export function createShellViewportController(context) {
    const {
        documentObject,
        elements,
        getRibbonBar,
        getTilingStage,
        getTopBar,
        globalObject,
        state,
        syncAppShellInert,
        workspaceStore,
    } = context;

    /** @type {TileRect | null} */
    let cachedStageRect = null;
    let cachedIsCoarsePointer = false;
    let previousEffectiveMode = /** @type {string | null} */ (null);
    let baselineStageWidth = FALLBACK_STAGE_WIDTH_PX;
    let baselineStageHeight = FALLBACK_STAGE_HEIGHT_PX;
    let softKeyboardShrinkActive = false;
    /** @type {TilePresentationPolicy | null} */
    let latestPolicy = null;
    let reconciling = false;
    let pendingReconcile = false;

    const getStageRect = () => {
        if (cachedStageRect !== null) {
            return cachedStageRect;
        }
        const measured = measureStageElementRect(elements.stage);
        if (measured !== null) {
            cachedStageRect = measured;
            return measured;
        }
        return fallbackStageRect(globalObject);
    };

    const computeEffectivePolicy = (stageRect, activeTree) => {
        const activeWorkspace = workspaceStore.getActiveWorkspace();
        const rawInnerWidth = globalObject.innerWidth;
        const viewportWidth =
            typeof rawInnerWidth === "number" && Number.isFinite(rawInnerWidth) && rawInnerWidth > 0
                ? rawInnerWidth
                : stageRect.width + RIBBON_DESKTOP_WIDTH_PX;
        const isAndroid = state.windowState?.platform === "android";
        const isEditableFocused = isEditableTarget(documentObject.activeElement);

        let layoutExceedsBounds = false;
        const stageWidthPx = Math.max(
            0,
            Math.round(Number.isFinite(stageRect?.width) ? stageRect.width : 0)
        );
        const stageHeightPx = Math.max(
            0,
            Math.round(Number.isFinite(stageRect?.height) ? stageRect.height : 0)
        );
        if (activeTree && stageWidthPx > 0 && stageHeightPx > 0) {
            const gapPx = viewportWidth >= ULTRAWIDE_BREAKPOINT_PX ? 8 : 6;
            const innerWidth = Math.max(0, stageWidthPx - gapPx * 2);
            const innerHeight = Math.max(0, stageHeightPx - gapPx * 2);
            const requiredSize = computeSubtreeMinSize(activeTree, {
                gapPx,
                minSizeByWindowId: workspaceStore.getMinSizeMap(),
            });
            layoutExceedsBounds =
                requiredSize.width > innerWidth || requiredSize.height > innerHeight;
        }

        const policy = resolvePresentationPolicy(
            /** @type {any} */ ({
                baselineStageHeight,
                baselineStageWidth,
                headerVisibility: workspaceStore.getHeaderVisibility(),
                hoverFocus: Boolean(state.windowHoverFocus),
                isAndroid,
                isCoarsePointer: cachedIsCoarsePointer,
                isEditableFocused,
                layoutExceedsBounds,
                previousEffectiveMode,
                previousSoftKeyboardShrinkActive: softKeyboardShrinkActive,
                previousStageHeight: baselineStageHeight,
                previousStageWidth: baselineStageWidth,
                stageHeight: stageRect.height,
                stageWidth: stageRect.width,
                userLayoutMode: activeWorkspace?.layoutMode ?? "tiled",
                viewportWidth,
            })
        );

        previousEffectiveMode = policy.effectiveMode;
        const nextSoftKeyboardShrinkActive = Boolean(
            /** @type {{ softKeyboardShrinkActive?: boolean }} */ (policy).softKeyboardShrinkActive
        );
        softKeyboardShrinkActive = nextSoftKeyboardShrinkActive;
        if (!nextSoftKeyboardShrinkActive) {
            baselineStageWidth = stageRect.width;
            baselineStageHeight = stageRect.height;
        }
        latestPolicy = policy;
        return policy;
    };

    const runReconcilePass = (liveSplitOverride) => {
        const tilingStage = getTilingStage();
        const topBar = getTopBar();
        const ribbonBar = getRibbonBar();
        if (!tilingStage || !topBar || !ribbonBar) {
            return;
        }
        const perfSpan = startShellPerfSpan(
            state,
            "ui",
            "shell.perf.reconcile",
            RECONCILE_PERF_THRESHOLD_MS
        );
        try {
            const stageRect = getStageRect();
            if (liveSplitOverride !== null && latestPolicy !== null) {
                tilingStage.reconcile(stageRect, latestPolicy, liveSplitOverride);
                return;
            }
            const activeTree = liveSplitOverride ?? workspaceStore.getActiveWorkspace()?.root ?? null;
            const policy = computeEffectivePolicy(stageRect, activeTree);

            if (elements.appShell?.dataset) {
                elements.appShell.dataset.breakpoint = policy.breakpoint;
                elements.appShell.dataset.effectiveMode = policy.effectiveMode;
                elements.appShell.dataset.ribbonPlacement = policy.ribbonPlacement;
            }

            tilingStage.reconcile(stageRect, policy, liveSplitOverride);
            topBar.render({
                policy,
                theme: state.theme,
                windowState: state.windowState,
            });
            ribbonBar.render({
                ribbonActions: state.ribbonActions,
                ribbonBottomActions: state.ribbonBottomActions,
                ribbonOrder: state.ribbonOrder,
            });
            syncAppShellInert();
        } finally {
            perfSpan.end(() => ({
                live_split: liveSplitOverride !== null,
                mode: latestPolicy?.effectiveMode ?? "unknown",
            }));
        }
    };

    const reconcileFocusOnly = (previousWindowId, nextWindowId, focusOptions = {}) => {
        if (state.disposed || reconciling || latestPolicy === null || latestPolicy.effectiveMode !== "tiled") {
            return false;
        }
        const tilingStage = getTilingStage();
        const topBar = getTopBar();
        const ribbonBar = getRibbonBar();
        if (!tilingStage || !topBar || !ribbonBar || typeof tilingStage.applyFocusChange !== "function") {
            return false;
        }
        const perfSpan = startShellPerfSpan(
            state,
            "ui",
            "shell.perf.reconcile",
            RECONCILE_PERF_THRESHOLD_MS
        );
        let applied = false;
        try {
            applied = tilingStage.applyFocusChange(previousWindowId, nextWindowId, focusOptions);
            if (!applied) {
                return false;
            }
            const focusedRecord = nextWindowId ? workspaceStore.getWindow(nextWindowId) : null;
            if (typeof topBar.syncActiveWindowFocus === "function") {
                topBar.syncActiveWindowFocus(focusedRecord);
            } else {
                topBar.render({
                    policy: latestPolicy,
                    theme: state.theme,
                    windowState: state.windowState,
                });
            }
            if (typeof ribbonBar.syncFocusedWindowType === "function") {
                ribbonBar.syncFocusedWindowType(focusedRecord?.typeId ?? null);
            } else {
                ribbonBar.render({
                    ribbonActions: state.ribbonActions,
                    ribbonBottomActions: state.ribbonBottomActions,
                    ribbonOrder: state.ribbonOrder,
                });
            }
            return true;
        } finally {
            if (applied) {
                perfSpan.end(() => ({
                    fast_path: true,
                    mode: "tiled",
                }));
            }
        }
    };

    const reconcileShellView = (liveSplitOverride = null) => {
        if (state.disposed) {
            return;
        }
        if (reconciling) {
            pendingReconcile = true;
            return;
        }
        reconciling = true;
        try {
            runReconcilePass(liveSplitOverride);
            while (pendingReconcile && !state.disposed) {
                pendingReconcile = false;
                runReconcilePass(null);
            }
        } finally {
            reconciling = false;
        }
    };

    const renderTopBar = (renderOptions = {}) => {
        const topBar = getTopBar();
        if (!topBar || state.disposed) {
            return;
        }
        const includeTopBarItems = renderOptions.includeTopBarItems !== false;
        if (latestPolicy === null) {
            reconcileShellView();
            if (includeTopBarItems) {
                topBar.renderStatusItems?.(state.topBarItems);
            }
            return;
        }
        topBar.render(
            includeTopBarItems
                ? {
                      policy: latestPolicy,
                      theme: state.theme,
                      topBarItems: state.topBarItems,
                      windowState: state.windowState,
                  }
                : {
                      policy: latestPolicy,
                      theme: state.theme,
                      windowState: state.windowState,
                  }
        );
    };

    const renderRibbon = () => {
        const ribbonBar = getRibbonBar();
        if (!ribbonBar || state.disposed) {
            return;
        }
        ribbonBar.render({
            ribbonActions: state.ribbonActions,
            ribbonBottomActions: state.ribbonBottomActions,
            ribbonOrder: state.ribbonOrder,
        });
        syncAppShellInert();
    };

    return {
        getLatestPolicy: () => latestPolicy,
        getStageRect,
        invalidateStageRect: () => {
            cachedStageRect = null;
        },
        reconcileFocusOnly,
        reconcileShellView,
        renderRibbon,
        renderTopBar,
        setCoarsePointer: (isCoarse) => {
            cachedIsCoarsePointer = Boolean(isCoarse);
        },
        setStageRect: (nextRect) => {
            cachedStageRect = nextRect;
        },
    };
}

/**
 * Fetches the optional unified settings snapshot during shell bootstrap, returning `null` if unavailable.
 * @param {StratomiconTransport} transport Active transport adapter.
 * @returns {Promise<SettingsSnapshot | null>}
 */
export async function fetchOptionalBootstrapConfig(transport) {
    if (typeof transport?.getSettings !== "function") {
        return null;
    }
    try {
        return await transport.getSettings();
    } catch {
        // Preserve default shell preferences when settings endpoint is unavailable.
        return null;
    }
}

/**
 * Subscribes to reactive backend core events, external file drop events, and desktop window events.
 * @param {Record<string, any>} hostDeps Shell host dependency bag.
 * @param {StratomiconTransport} transport Active transport adapter.
 */
export function subscribeTransportStreams(hostDeps, transport) {
    const { emit, eventController, externalFileDrop, state, topBar, vaultLifecycle, windowChrome } =
        hostDeps;
    /** @type {CoreEventConnectionState | null} */
    let sseConnectionState = null;
    /** @type {Array<{ eventName: string, fields: Record<string, unknown>, level: string, message: string | null }>} */
    const deferredTransportDiagnostics = [];

    const flushDeferredTransportDiagnostics = () => {
        if (state.disposed || deferredTransportDiagnostics.length === 0) {
            deferredTransportDiagnostics.length = 0;
            return;
        }
        const pending = deferredTransportDiagnostics.splice(0, deferredTransportDiagnostics.length);
        for (const entry of pending) {
            logShellDiagnostic(
                state,
                entry.level,
                "transport",
                entry.eventName,
                entry.fields,
                entry.message
            );
        }
    };

    /**
     * Routes transport stream diagnostics through the rate-limited logger while buffering HTTP
     * diagnostics during `reconnecting`/`disconnected` states to avoid HTTP feedback loops.
     * @param {{ eventName?: string, fields?: Record<string, unknown>, level?: string, message?: string | null }} diagnostic Transport diagnostic payload.
     */
    const handleTransportDiagnostic = (diagnostic) => {
        if (state.disposed || !diagnostic || typeof diagnostic.eventName !== "string") {
            return;
        }
        const entry = {
            eventName: diagnostic.eventName,
            fields: diagnostic.fields ?? {},
            level: typeof diagnostic.level === "string" ? diagnostic.level : "warn",
            message: typeof diagnostic.message === "string" ? diagnostic.message : null,
        };
        if (
            transport.kind === "http" &&
            (sseConnectionState === "reconnecting" || sseConnectionState === "disconnected")
        ) {
            if (deferredTransportDiagnostics.length >= MAX_DEFERRED_TRANSPORT_DIAGNOSTICS) {
                deferredTransportDiagnostics.shift();
            }
            deferredTransportDiagnostics.push(entry);
            return;
        }
        logShellDiagnostic(
            state,
            entry.level,
            "transport",
            entry.eventName,
            entry.fields,
            entry.message
        );
    };

    const transportWithOptionalOptions = /** @type {Record<string, any>} */ (transport);
    if (typeof transport.subscribeEvents === "function") {
        if (typeof state.coreEventUnsubscribe === "function") {
            state.coreEventUnsubscribe();
        }
        /** @type {SubscribeCoreEventsOptions & { initialVaultEpoch?: number, onDiagnostic?: typeof handleTransportDiagnostic }} */
        const subscribeEventsOptions = {
            initialVaultEpoch: state.activeVaultEpoch,
            onConnectionStateChange: (connectionState) => {
                sseConnectionState = connectionState;
                if (!state.disposed) {
                    topBar?.setConnectionState?.(connectionState, () => {
                        state.coreEventUnsubscribe?.reconnectNow?.();
                    });
                    if (connectionState === "connected") {
                        flushDeferredTransportDiagnostics();
                    }
                } else {
                    deferredTransportDiagnostics.length = 0;
                }
            },
            onDiagnostic: handleTransportDiagnostic,
            since: state.lastCoreEventSeq,
        };
        state.coreEventUnsubscribe = transport.subscribeEvents(
            (envelope) => eventController.handleCoreEvent(envelope),
            subscribeEventsOptions
        );
    }
    if (typeof transport.subscribeExternalFileDrop === "function") {
        if (typeof state.externalFileDropUnsubscribe === "function") {
            state.externalFileDropUnsubscribe();
        }
        state.externalFileDropUnsubscribe = transportWithOptionalOptions.subscribeExternalFileDrop(
            (dropEvent) => externalFileDrop.handleEvent(dropEvent),
            { onDiagnostic: handleTransportDiagnostic }
        );
    }
    if (typeof transport.subscribeOsMediaSessionCommand === "function") {
        if (typeof state.osMediaSessionCommandUnsubscribe === "function") {
            state.osMediaSessionCommandUnsubscribe();
        }
        state.osMediaSessionCommandUnsubscribe =
            transportWithOptionalOptions.subscribeOsMediaSessionCommand(
                (command) => {
                    if (!state.disposed) {
                        hostDeps.osMediaSessionBridge?.handleNativeCommand?.(command);
                    }
                },
                { onDiagnostic: handleTransportDiagnostic }
            );
    }
    if (typeof transport.subscribeSystemFsJobProgress === "function") {
        if (typeof state.systemFsJobProgressUnsubscribe === "function") {
            state.systemFsJobProgressUnsubscribe();
        }
        state.systemFsJobProgressUnsubscribe =
            transportWithOptionalOptions.subscribeSystemFsJobProgress(
                (progressEvent) => {
                    if (state.disposed || !progressEvent) {
                        return;
                    }
                    emit?.("system-fs:job-progress", progressEvent);
                },
                { onDiagnostic: handleTransportDiagnostic }
            );
    }
    if (typeof transport.subscribeWindowCloseRequested === "function") {
        if (typeof state.windowCloseRequestedUnsubscribe === "function") {
            state.windowCloseRequestedUnsubscribe();
        }
        state.windowCloseRequestedUnsubscribe =
            transportWithOptionalOptions.subscribeWindowCloseRequested(
                () => {
                    void vaultLifecycle.flushAndCloseWindow();
                },
                { onDiagnostic: handleTransportDiagnostic }
            );
    }
    if (typeof transport.subscribeWindowStateChanged === "function") {
        if (typeof state.windowStateChangedUnsubscribe === "function") {
            state.windowStateChangedUnsubscribe();
        }
        state.windowStateChangedUnsubscribe =
            transportWithOptionalOptions.subscribeWindowStateChanged(
                (nextWindowState) => {
                    if (state.disposed || !nextWindowState) {
                        return;
                    }
                    state.windowState = nextWindowState;
                    windowChrome.syncWindowChrome();
                    hostDeps.presentationController?.handleOsWindowStateChanged?.(nextWindowState);
                },
                { onDiagnostic: handleTransportDiagnostic }
            );
    }
    if (shouldEmitShellDiagnostic(state, "info")) {
        logShellDiagnostic(state, "info", "ui", "shell.bootstrap", { transport: transport.kind }, null);
    }
}

/**
 * Subscribes shell drag cleanup, popover dismissal, session persistence, and `window:focused`
 * emissions to `workspaceStore` mutations.
 * @param {{ documentObject?: Document | null, emit: (eventName: string, payload?: unknown) => void, focusBreaker?: ReturnType<typeof createFocusOscillationBreaker> | null, getDataTransfer?: () => any, getDragController: () => any, getExternalFileDrop: () => any, getMediaLinkController?: () => any, getPresentationController?: () => any, getSessionStateController: () => any, getTilingStage: () => any, isModalOpen: () => boolean, overlayController: any, pruneClosedWindowActiveEntities?: () => void, pruneClosingWindowIds: () => void, reconcileFocusOnly?: ((previousWindowId: string | null, nextWindowId: string | null, focusOptions?: { focusNewTile?: boolean }) => boolean) | null, reconcileShellView: () => void, state?: ShellHostState | null, syncActiveEntityForFocusedWindow?: (windowId: string | null) => void, syncPresetCommands?: () => void, workspaceStore: any }} context Workspace store subscription context.
 * @returns {() => void}
 */
export function subscribeWorkspaceStore(context) {
    const {
        documentObject = null,
        emit,
        focusBreaker: externalFocusBreaker = null,
        getDataTransfer,
        getDragController,
        getExternalFileDrop,
        getMediaLinkController,
        getPresentationController,
        getSessionStateController,
        getTilingStage,
        isModalOpen,
        overlayController,
        pruneClosedWindowActiveEntities,
        pruneClosingWindowIds,
        reconcileFocusOnly = null,
        reconcileShellView,
        state = null,
        syncActiveEntityForFocusedWindow,
        syncPresetCommands,
        workspaceStore,
    } = context;

    const focusBreaker = externalFocusBreaker ?? createFocusOscillationBreaker(state);
    let lastEmittedFocusedWorkspaceId = workspaceStore.getActiveWorkspaceId();
    let lastEmittedFocusedWindowId = workspaceStore.getActiveWorkspace()?.focusedWindowId ?? null;
    /** @type {Map<string, { pluginId: string, typeId: string }>} */
    let knownWindowsById = new Map();
    if (typeof workspaceStore.getAllWindows === "function") {
        for (const record of workspaceStore.getAllWindows()) {
            if (record && typeof record.windowId === "string" && typeof record.pluginId === "string") {
                knownWindowsById.set(record.windowId, {
                    pluginId: record.pluginId,
                    typeId: typeof record.typeId === "string" ? record.typeId : "",
                });
            }
        }
    }

    return workspaceStore.subscribe(({ reason }) => {
        const previousWindowsById = knownWindowsById;
        if (!KNOWN_WINDOWS_SKIP_REASONS.has(reason) && typeof workspaceStore.getAllWindows === "function") {
            /** @type {Map<string, { pluginId: string, typeId: string }>} */
            const nextWindowsById = new Map();
            for (const record of workspaceStore.getAllWindows()) {
                if (
                    record &&
                    typeof record.windowId === "string" &&
                    typeof record.pluginId === "string"
                ) {
                    nextWindowsById.set(record.windowId, {
                        pluginId: record.pluginId,
                        typeId: typeof record.typeId === "string" ? record.typeId : "",
                    });
                }
            }
            if (reason === "window-closed") {
                const sessionController = getSessionStateController?.();
                for (const [closedWindowId, closedMeta] of previousWindowsById.entries()) {
                    if (!nextWindowsById.has(closedWindowId)) {
                        sessionController?.pruneWindowState?.(closedMeta.pluginId, closedWindowId);
                    }
                }
            }
            knownWindowsById = nextWindowsById;
        }
        if (STRUCTURAL_CANCEL_REASONS.has(reason)) {
            getDragController()?.cancel();
            getExternalFileDrop()?.clearHighlight();
        }
        getDataTransfer?.()?.handleWorkspaceStoreChange?.(reason);
        if (POPOVER_CLOSE_REASONS.has(reason)) {
            overlayController.closePopover();
        }
        if (CLOSING_PRUNE_REASONS.has(reason)) {
            pruneClosingWindowIds();
            pruneClosedWindowActiveEntities?.();
        }
        if (PRESET_SYNC_REASONS.has(reason)) {
            syncPresetCommands?.();
        }
        getMediaLinkController?.()?.syncWithWorkspaceStore?.();
        getPresentationController?.()?.syncWithWorkspaceStore?.();

        const nextWorkspaceId = workspaceStore.getActiveWorkspaceId();
        const nextFocusedWindowId = workspaceStore.getActiveWorkspace()?.focusedWindowId ?? null;
        const focusChanged =
            nextWorkspaceId !== lastEmittedFocusedWorkspaceId ||
            nextFocusedWindowId !== lastEmittedFocusedWindowId;

        if (!focusChanged) {
            reconcileShellView();
            if (DIRTY_SESSION_REASONS.has(reason)) {
                getSessionStateController()?.markShellDirty();
            }
            if (state) {
                state.pendingFocusTrigger = null;
                state.pendingFocusTraceMeta = null;
                state.pendingHoverPointerSnapshot = null;
            }
            return;
        }

        const previousWorkspaceId = lastEmittedFocusedWorkspaceId;
        const previousFocusedWindowId = lastEmittedFocusedWindowId;
        const pendingTraceMeta = state?.pendingFocusTraceMeta ?? null;
        const focusTrigger =
            state?.pendingFocusTrigger ?? pendingTraceMeta?.trigger ?? "store";
        const hoverPointerSnapshot =
            focusTrigger === "hover-pointermove"
                ? (state?.pendingHoverPointerSnapshot ?? null)
                : null;
        if (state) {
            state.pendingFocusTrigger = null;
            state.pendingFocusTraceMeta = null;
            state.pendingHoverPointerSnapshot = null;
        }
        // Update tracked focus BEFORE reconcile/focusTile so synchronous observers never read stale IDs.
        lastEmittedFocusedWorkspaceId = nextWorkspaceId;
        lastEmittedFocusedWindowId = nextFocusedWindowId;

        const { deltaMs, oscillationStreak } = focusBreaker.observeCommittedFocusChange({
            getPointerInfo:
                hoverPointerSnapshot !== null
                    ? () => formatHoverPointerInfo(documentObject, hoverPointerSnapshot)
                    : null,
            nextWindowId: nextFocusedWindowId,
            previousWindowId: previousFocusedWindowId,
            trigger: focusTrigger,
        });

        const shouldFocusNewTile = nextFocusedWindowId !== null && !isModalOpen();
        const usedFocusFastPath =
            reason === "focus" &&
            nextWorkspaceId === previousWorkspaceId &&
            typeof reconcileFocusOnly === "function" &&
            reconcileFocusOnly(previousFocusedWindowId, nextFocusedWindowId, {
                focusNewTile: shouldFocusNewTile,
            });

        if (!usedFocusFastPath) {
            // Move DOM focus to the NEW window B BEFORE blurring old window A during reconcile when B is already visible.
            if (shouldFocusNewTile) {
                getTilingStage()?.getWindowShell(nextFocusedWindowId)?.focusTile?.();
            }
            reconcileShellView();
            if (shouldFocusNewTile) {
                getTilingStage()?.getWindowShell(nextFocusedWindowId)?.focusTile?.();
            }
            if (
                previousFocusedWindowId !== null &&
                previousFocusedWindowId !== nextFocusedWindowId
            ) {
                getTilingStage()?.getWindowShell(previousFocusedWindowId)?.blurIfFocusedInside?.();
            }
        }

        if (DIRTY_SESSION_REASONS.has(reason)) {
            getSessionStateController()?.markShellDirty();
        }

        if (state && shouldEmitShellDiagnostic(state, "trace")) {
            logShellDiagnosticLazy(state, "trace", "ui", "shell.window.focus_changed", () => {
                const nextRecord = nextFocusedWindowId
                    ? workspaceStore.getWindow(nextFocusedWindowId)
                    : null;
                const previousMeta = previousFocusedWindowId
                    ? (previousWindowsById.get(previousFocusedWindowId) ?? null)
                    : null;
                const nextShell = nextFocusedWindowId
                    ? getTilingStage()?.getWindowShell(nextFocusedWindowId)
                    : null;
                const activeInfo = describeDiagnosticElement(
                    documentObject?.activeElement ?? null
                );
                /** @type {Record<string, boolean | number | string>} */
                const fields = {
                    focused_marked: Boolean(
                        nextFocusedWindowId !== null &&
                            nextShell?.root?.dataset?.focused === "true"
                    ),
                    hover_focus: Boolean(state.windowHoverFocus),
                    plugin_id: nextRecord?.pluginId ?? "none",
                    previous_plugin_id: previousMeta?.pluginId ?? "none",
                    previous_window_id: previousFocusedWindowId ?? "none",
                    reason: typeof reason === "string" && reason.length > 0 ? reason : "unknown",
                    trigger: focusTrigger,
                    type_id: nextRecord?.typeId ?? "none",
                    window_id: nextFocusedWindowId ?? "none",
                    workspace_id: nextWorkspaceId,
                };
                if (nextWorkspaceId !== previousWorkspaceId) {
                    fields.previous_workspace_id = previousWorkspaceId;
                }
                if (pendingTraceMeta?.targetTag) {
                    fields.target_tag = pendingTraceMeta.targetTag;
                }
                if (pendingTraceMeta?.targetClass) {
                    fields.target_class = pendingTraceMeta.targetClass;
                }
                if (activeInfo.tag) {
                    fields.active_tag = activeInfo.tag;
                }
                if (activeInfo.windowId) {
                    fields.active_window_id = activeInfo.windowId;
                }
                if (deltaMs >= 0) {
                    fields.delta_ms = deltaMs;
                }
                if (oscillationStreak > 0) {
                    fields.oscillation_streak = oscillationStreak;
                }
                return fields;
            });
        }

        emit("window:focused", {
            windowId: nextFocusedWindowId,
            workspaceId: nextWorkspaceId,
        });
        syncActiveEntityForFocusedWindow?.(nextFocusedWindowId);
    });
}

/**
 * Attaches rate-limited global `error` and `unhandledrejection` listeners on `globalObject` so
 * uncaught UI exceptions reach the diagnostic log stream without causing recursive logging loops.
 * @param {(target: any, eventName: string, handler: Function, useCapture?: boolean) => void} addListener Scoped listener helper.
 * @param {StratomiconGlobalObject} globalObject Host window/global object.
 * @param {ShellHostState} state Shared shell host state.
 */
function bindGlobalUiErrorHandlers(addListener, globalObject, state) {
    let windowSecond = 0;
    let windowCount = 0;

    const recordGlobalError = (eventName, fields, message) => {
        if (state.disposed || !shouldEmitShellDiagnostic(state, "error")) {
            return;
        }
        const nowSecond = Math.floor(Date.now() / 1000);
        if (nowSecond !== windowSecond) {
            windowSecond = nowSecond;
            windowCount = 0;
        }
        if (windowCount >= MAX_UI_ERRORS_PER_SECOND) {
            return;
        }
        windowCount += 1;
        logShellDiagnostic(state, "error", "ui", eventName, fields, message);
    };

    addListener(globalObject, "error", (errorEvent) => {
        const rawFilename = typeof errorEvent?.filename === "string" ? errorEvent.filename : "";
        const basename = rawFilename.split(/[/?#\\]/).filter(Boolean).pop() ?? "";
        /** @type {Record<string, unknown>} */
        const fields = {};
        if (basename.length > 0) {
            fields.source = basename.slice(0, 64);
        }
        if (Number.isFinite(errorEvent?.lineno) && errorEvent.lineno > 0) {
            fields.line = errorEvent.lineno;
        }
        if (Number.isFinite(errorEvent?.colno) && errorEvent.colno > 0) {
            fields.col = errorEvent.colno;
        }
        const message =
            typeof errorEvent?.message === "string" && errorEvent.message.trim().length > 0
                ? errorEvent.message.trim().slice(0, 320)
                : formatShellError(errorEvent?.error);
        recordGlobalError("ui.unhandled_error", fields, message);
    });

    addListener(globalObject, "unhandledrejection", (rejectionEvent) => {
        const reason = rejectionEvent?.reason;
        const message =
            reason instanceof Error && typeof reason.message === "string" && reason.message.length > 0
                ? reason.message.trim().slice(0, 320)
                : typeof reason === "string" && reason.trim().length > 0
                  ? reason.trim().slice(0, 320)
                  : "Unhandled promise rejection.";
        /** @type {Record<string, unknown>} */
        const fields = {};
        if (reason && typeof reason === "object" && typeof reason.code === "string") {
            fields.code = reason.code.slice(0, 64);
        }
        recordGlobalError("ui.unhandled_rejection", fields, message);
    });
}

/**
 * Derives a fallback stage bounding rectangle from `globalObject.innerWidth`/`innerHeight`.
 * @param {StratomiconGlobalObject} globalObject Host window/global object.
 * @returns {TileRect}
 */
function fallbackStageRect(globalObject) {
    const rawInnerWidth = globalObject?.innerWidth;
    const rawInnerHeight = globalObject?.innerHeight;
    const width =
        typeof rawInnerWidth === "number" &&
        Number.isFinite(rawInnerWidth) &&
        rawInnerWidth > RIBBON_DESKTOP_WIDTH_PX
            ? rawInnerWidth - RIBBON_DESKTOP_WIDTH_PX
            : FALLBACK_STAGE_WIDTH_PX;
    const height =
        typeof rawInnerHeight === "number" &&
        Number.isFinite(rawInnerHeight) &&
        rawInnerHeight > TOPBAR_HEIGHT_PX
            ? rawInnerHeight - TOPBAR_HEIGHT_PX
            : FALLBACK_STAGE_HEIGHT_PX;
    return { height, width, x: 0, y: 0 };
}

/**
 * Measures the live client rectangle of `stageElement`, returning `null` when hidden or zero-sized.
 * @param {HTMLElement | null | undefined} stageElement Tiling stage root container.
 * @returns {TileRect | null}
 */
function measureStageElementRect(stageElement) {
    if (stageElement && typeof stageElement.getBoundingClientRect === "function") {
        const rect = stageElement.getBoundingClientRect();
        if (
            Number.isFinite(rect?.width) &&
            Number.isFinite(rect?.height) &&
            rect.width > 0 &&
            rect.height > 0
        ) {
            return { height: rect.height, width: rect.width, x: 0, y: 0 };
        }
    }
    return null;
}
