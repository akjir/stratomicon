// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Self-contained in-iframe Tile Window drawer layout, resize handle, tab switcher, overlay scrim,
 * and `windowShell` API controller factory. Captures zero module-level bindings so
 * `createSandboxWindowController.toString()` executes directly inside isolated
 * `<iframe sandbox="allow-scripts">` documents.
 */

/**
 * Builds the in-iframe window body layout (left, right, and bottom drawers plus main surface)
 * and frozen `windowShell` API bound to host RPC and resize synchronization.
 * @param {{
 *   createWindowTransferController?: (deps: Record<string, any>) => any,
 *   documentObject: any,
 *   getDimensions: () => { height: number, width: number },
 *   getRestoreWorkspaceState?: () => boolean,
 *   getVaultEpoch?: () => number,
 *   initialDrawerState?: Record<string, any> | null,
 *   lifecycleSignal: AbortSignal,
 *   mountedCleanups: Array<() => void>,
 *   postBridgeMessage?: (payload: Record<string, any>) => void,
 *   reportPluginError: (rawError: unknown, fatal: boolean) => void,
 *   rootElement: any,
 *   sendRpcRequest: (method: string, params?: Record<string, any>) => Promise<any>,
 *   stateSaveDebounceMs?: number,
 *   windowObject?: any,
 * }} runtimeDeps Bound sandbox DOM, dimension reader, RPC sender, and cleanup bucket.
 */
export function createSandboxWindowController(runtimeDeps) {
    const {
        createWindowTransferController = null,
        documentObject,
        getDimensions,
        getRestoreWorkspaceState = () => true,
        getVaultEpoch = () => 0,
        initialDrawerState = null,
        lifecycleSignal,
        mountedCleanups,
        postBridgeMessage = () => {},
        reportPluginError,
        rootElement,
        sendRpcRequest,
        stateSaveDebounceMs = 150,
        windowObject = null,
    } = runtimeDeps;

    const DRAWER_MIN_WIDTH = 160;
    const DRAWER_MAX_WIDTH = 360;
    const DRAWER_MIN_HEIGHT = 100;
    const DRAWER_MAX_HEIGHT = 340;
    const clampRange = (value, min, max, fallback) => {
        if (typeof value !== "number" || !Number.isFinite(value)) {
            return fallback;
        }
        return Math.min(max, Math.max(min, Math.round(value)));
    };

    const body = documentObject.createElement("div");
    body.className = "tile-sandbox-window-body";
    body.dataset.drawerMode = getDimensions().width < 520 ? "overlay" : "docked";

    const makeDrawer = (side) => {
        const root = documentObject.createElement("aside");
        root.className = `tile-sandbox-drawer tile-sandbox-drawer-${side}`;
        root.hidden = true;
        const tabs = documentObject.createElement("div");
        tabs.className = "tile-sandbox-drawer-tabs";
        tabs.setAttribute("role", "tablist");
        const content = documentObject.createElement("div");
        content.className = "tile-sandbox-drawer-body";
        root.append(tabs, content);
        return { body: content, root, tabs };
    };

    const makeResizeHandle = (side) => {
        const handle = documentObject.createElement("div");
        handle.className = `tile-sandbox-drawer-resize tile-sandbox-drawer-resize-${side}`;
        handle.dataset.drawerResizeSide = side;
        handle.hidden = true;
        return handle;
    };

    const leftDrawer = makeDrawer("left");
    const leftResize = makeResizeHandle("left");
    const center = documentObject.createElement("div");
    center.className = "tile-sandbox-center";
    const surface = documentObject.createElement("div");
    surface.className = "tile-sandbox-surface";
    const bottomResize = makeResizeHandle("bottom");
    const bottomDrawer = makeDrawer("bottom");
    center.append(surface, bottomResize, bottomDrawer.root);
    const rightResize = makeResizeHandle("right");
    const rightDrawer = makeDrawer("right");
    const scrim = documentObject.createElement("div");
    scrim.className = "tile-sandbox-scrim";
    scrim.hidden = true;

    body.append(leftDrawer.root, leftResize, center, rightResize, rightDrawer.root, scrim);
    rootElement.replaceChildren(body);

    const drawerViews = { bottom: [], left: [], right: [] };
    const mountedPanesBySide = { bottom: new Map(), left: new Map(), right: new Map() };
    const beforeCloseGuards = new Set();
    const clipboardTargets = [];
    const externalFileDropHandlers = new Set();
    const captureCloseStateHandlers = new Set();
    const presentationModeListeners = new Set();
    const headerActionHandlers = new Map();
    const windowStateProviders = [];
    let presentationMode = "normal";
    let windowStateDirty = false;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let windowStateSaveTimerId = null;
    const initial =
        initialDrawerState && typeof initialDrawerState === "object" ? initialDrawerState : {};
    const drawerState = {
        activeBottomViewId:
            typeof initial.activeBottomViewId === "string" ? initial.activeBottomViewId : null,
        activeLeftViewId:
            typeof initial.activeLeftViewId === "string" ? initial.activeLeftViewId : null,
        activeRightViewId:
            typeof initial.activeRightViewId === "string" ? initial.activeRightViewId : null,
        bottomHeightPx: clampRange(
            initial.bottomHeightPx,
            DRAWER_MIN_HEIGHT,
            DRAWER_MAX_HEIGHT,
            156
        ),
        bottomOpen: Boolean(initial.bottomOpen),
        leftOpen: Boolean(initial.leftOpen),
        leftWidthPx: clampRange(initial.leftWidthPx, DRAWER_MIN_WIDTH, DRAWER_MAX_WIDTH, 224),
        rightOpen: Boolean(initial.rightOpen),
        rightWidthPx: clampRange(initial.rightWidthPx, DRAWER_MIN_WIDTH, DRAWER_MAX_WIDTH, 232),
    };
    const drawersBySide = { bottom: bottomDrawer, left: leftDrawer, right: rightDrawer };
    const explicitActiveSide = {
        bottom: drawerState.activeBottomViewId !== null,
        left: drawerState.activeLeftViewId !== null,
        right: drawerState.activeRightViewId !== null,
    };
    const lastTabSignatures = { bottom: "", left: "", right: "" };
    const lastTabStructureSignatures = { bottom: "", left: "", right: "" };
    const activeRenderedViewIds = { bottom: null, left: null, right: null };
    const drawerSides = /** @type {const} */ (["left", "right", "bottom"]);
    const lastSentHeaderSignatures = new Map();
    const headerSendSeqByKey = new Map();
    const pendingHeaderCoalesce = new Map();
    let headerFlushScheduled = false;
    let disposed = false;

    const flushPendingHeaderRpcs = () => {
        headerFlushScheduled = false;
        if (disposed || pendingHeaderCoalesce.size === 0) {
            for (const entry of pendingHeaderCoalesce.values()) {
                for (const waiter of entry.waiters) {
                    waiter.resolve(false);
                }
            }
            pendingHeaderCoalesce.clear();
            return;
        }
        const batch = Array.from(pendingHeaderCoalesce.entries());
        pendingHeaderCoalesce.clear();
        for (const [key, entry] of batch) {
            if (lastSentHeaderSignatures.get(key) === entry.signature) {
                for (const waiter of entry.waiters) {
                    waiter.resolve(true);
                }
                continue;
            }
            const sendingSignature = entry.signature;
            const sendSeq = (headerSendSeqByKey.get(key) ?? 0) + 1;
            headerSendSeqByKey.set(key, sendSeq);
            Promise.resolve()
                .then(() => sendRpcRequest(entry.method, entry.params))
                .then(
                    (result) => {
                        if (!disposed && headerSendSeqByKey.get(key) === sendSeq) {
                            lastSentHeaderSignatures.set(key, sendingSignature);
                        }
                        for (const waiter of entry.waiters) {
                            waiter.resolve(result);
                        }
                    },
                    (error) => {
                        for (const waiter of entry.waiters) {
                            waiter.reject(error);
                        }
                    }
                );
        }
    };

    const enqueueDedupedHeaderRpc = (key, method, params, signature) => {
        if (disposed) {
            return Promise.resolve(false);
        }
        const existingPending = pendingHeaderCoalesce.get(key);
        if (existingPending === undefined && lastSentHeaderSignatures.get(key) === signature) {
            return Promise.resolve(true);
        }
        return new Promise((resolve, reject) => {
            if (existingPending !== undefined) {
                existingPending.params = params;
                existingPending.signature = signature;
                existingPending.waiters.push({ reject, resolve });
            } else {
                pendingHeaderCoalesce.set(key, {
                    method,
                    params,
                    signature,
                    waiters: [{ reject, resolve }],
                });
            }
            if (!headerFlushScheduled) {
                headerFlushScheduled = true;
                Promise.resolve().then(flushPendingHeaderRpcs);
            }
        });
    };
    const isDisposed = () => disposed || Boolean(lifecycleSignal?.aborted);
    let lastSyncedSignature = "";
    /** @type {((shouldSync: boolean) => void) | null} */
    let activeDragCleanup = null;
    /** @type {Array<() => void>} */
    const handlePointerDownCleanups = [];
    /** @type {Array<() => void>} */
    const tabClickCleanups = [];
    const isValidSide = (side) => typeof side === "string" && Object.hasOwn(drawersBySide, side);

    const applyDrawerDimensionVars = () => {
        body.style?.setProperty?.("--tile-sandbox-left-width", `${drawerState.leftWidthPx}px`);
        body.style?.setProperty?.("--tile-sandbox-right-width", `${drawerState.rightWidthPx}px`);
        body.style?.setProperty?.("--tile-sandbox-bottom-height", `${drawerState.bottomHeightPx}px`);
    };
    applyDrawerDimensionVars();

    const computeOverlayMode = (leftOpen, rightOpen) => {
        const { width } = getDimensions();
        return width < 520 || (leftOpen && rightOpen && width < 760);
    };

    /** @param {{ shellToggle?: boolean } | null} [syncOptions] */
    const syncToHost = (syncOptions = null) => {
        if (isDisposed()) {
            return;
        }
        const shellToggle = Boolean(syncOptions?.shellToggle);
        const availability = {
            bottom: drawerViews.bottom.length > 0,
            left: drawerViews.left.length > 0,
            right: drawerViews.right.length > 0,
        };
        const stateSnapshot = {
            activeBottomViewId: drawerState.activeBottomViewId,
            activeLeftViewId: drawerState.activeLeftViewId,
            activeRightViewId: drawerState.activeRightViewId,
            bottomHeightPx: drawerState.bottomHeightPx,
            bottomOpen: availability.bottom && drawerState.bottomOpen,
            leftOpen: availability.left && drawerState.leftOpen,
            leftWidthPx: drawerState.leftWidthPx,
            rightOpen: availability.right && drawerState.rightOpen,
            rightWidthPx: drawerState.rightWidthPx,
        };
        const drawerMode = body.dataset.drawerMode === "overlay" ? "overlay" : "docked";
        const signature = JSON.stringify({ availability, drawerMode, stateSnapshot });
        if (signature === lastSyncedSignature && !shellToggle) {
            return;
        }
        lastSyncedSignature = signature;
        void sendRpcRequest("windowShell.syncDrawers", {
            availability,
            drawerMode,
            shellToggle,
            state: stateSnapshot,
        }).catch(() => {});
    };

    const syncClipboardTargetConfig = () => {
        if (isDisposed()) {
            return;
        }
        if (clipboardTargets.length === 0) {
            void sendRpcRequest("windowShell.setClipboardTargetConfig", {
                accepts: [],
                active: false,
                hasCopy: false,
                hasCut: false,
                hasPaste: false,
                hasProbe: false,
                priority: 100,
            }).catch(() => {});
            return;
        }
        const acceptsSet = new Set();
        let hasCopy = false;
        let hasCut = false;
        let hasPaste = false;
        let hasProbe = false;
        let maxPriority = -Infinity;
        let acceptsAll = false;
        for (const target of clipboardTargets) {
            if (target.accepts.length === 0 && target.onPaste !== null) {
                acceptsAll = true;
            } else {
                for (const mimeType of target.accepts) {
                    acceptsSet.add(mimeType);
                }
            }
            if (target.onCopy !== null) {
                hasCopy = true;
            }
            if (target.onCut !== null) {
                hasCut = true;
            }
            if (target.onPaste !== null) {
                hasPaste = true;
            }
            if (target.onProbe !== null) {
                hasProbe = true;
            }
            if (target.priority > maxPriority) {
                maxPriority = target.priority;
            }
        }
        void sendRpcRequest("windowShell.setClipboardTargetConfig", {
            accepts: acceptsAll ? [] : [...acceptsSet],
            active: true,
            hasCopy,
            hasCut,
            hasPaste,
            hasProbe,
            priority: Number.isFinite(maxPriority) ? maxPriority : 100,
        }).catch(() => {});
    };

    const disposeDrawerView = (side, viewId) => {
        const paneMap = mountedPanesBySide[side];
        const entry = paneMap?.get(viewId);
        if (!entry) {
            return;
        }
        paneMap.delete(viewId);
        if (typeof entry.cleanup === "function") {
            try {
                const result = entry.cleanup();
                if (
                    result !== null &&
                    result !== undefined &&
                    typeof result.then === "function"
                ) {
                    void Promise.resolve(result).catch(() => {});
                }
            } catch {
                // Isolate drawer cleanup errors.
            }
        }
        entry.container?.remove?.();
        if (activeRenderedViewIds[side] === viewId) {
            activeRenderedViewIds[side] = null;
        }
    };

    const disposeAllDrawersForSide = (side) => {
        if (!isValidSide(side)) {
            return;
        }
        const paneMap = mountedPanesBySide[side];
        for (const viewId of [...paneMap.keys()]) {
            disposeDrawerView(side, viewId);
        }
        drawersBySide[side].body.replaceChildren();
    };

    const renderSide = (side, isOpen) => {
        if (!isValidSide(side)) {
            return;
        }
        const list = drawerViews[side];
        const dom = drawersBySide[side];
        const paneMap = mountedPanesBySide[side];
        const activeKey =
            side === "left"
                ? "activeLeftViewId"
                : side === "right"
                  ? "activeRightViewId"
                  : "activeBottomViewId";
        let activeId = drawerState[activeKey];
        const hasActiveMatch = list.some((view) => view.id === activeId);
        if (!hasActiveMatch || !explicitActiveSide[side]) {
            const defaultView = list.find((view) => view.default) ?? list[0] ?? null;
            activeId = defaultView?.id ?? null;
            drawerState[activeKey] = activeId;
        }
        const structureSignature =
            list.length <= 1
                ? "single"
                : list.map((view) => `${view.id}:${view.icon}:${view.title}`).join("\u001f");
        const tabSignature = list.length <= 1 ? "single" : `${activeId ?? ""}|${structureSignature}`;
        if (lastTabSignatures[side] !== tabSignature) {
            lastTabSignatures[side] = tabSignature;
            dom.tabs.hidden = list.length <= 1;
            if (list.length <= 1) {
                lastTabStructureSignatures[side] = "single";
                dom.tabs.replaceChildren();
            } else if (lastTabStructureSignatures[side] === structureSignature) {
                for (const button of dom.tabs.querySelectorAll(".tile-sandbox-drawer-tab")) {
                    const viewId = button.getAttribute("data-drawer-view-id");
                    const isSelected = viewId === activeId;
                    button.setAttribute("aria-selected", String(isSelected));
                    button.setAttribute("tabindex", isSelected ? "0" : "-1");
                }
            } else {
                lastTabStructureSignatures[side] = structureSignature;
                const frag = documentObject.createDocumentFragment();
                for (const view of list) {
                    const isSelected = view.id === activeId;
                    const btn = documentObject.createElement("button");
                    btn.type = "button";
                    btn.className = "tile-sandbox-drawer-tab";
                    btn.setAttribute("role", "tab");
                    btn.setAttribute("aria-selected", String(isSelected));
                    btn.setAttribute("aria-label", view.title);
                    btn.setAttribute("data-drawer-view-id", view.id);
                    btn.setAttribute("tabindex", isSelected ? "0" : "-1");
                    btn.title = view.title;
                    if (typeof view.icon === "string" && view.icon.length > 0) {
                        const iconDot = documentObject.createElement("span");
                        iconDot.className = "tile-sandbox-drawer-tab-icon";
                        iconDot.setAttribute("data-icon", view.icon);
                        iconDot.setAttribute("aria-hidden", "true");
                        btn.appendChild(iconDot);
                    }
                    const labelEl = documentObject.createElement("span");
                    labelEl.textContent = view.title;
                    btn.appendChild(labelEl);
                    frag.appendChild(btn);
                }
                dom.tabs.replaceChildren(frag);
            }
        }
        if (!isOpen || activeId === null) {
            activeRenderedViewIds[side] = null;
            for (const entry of paneMap.values()) {
                entry.container.hidden = true;
            }
            return;
        }
        const spec = list.find((view) => view.id === activeId);
        if (!spec) {
            return;
        }
        const alreadyActive = activeRenderedViewIds[side] === activeId;
        activeRenderedViewIds[side] = activeId;
        for (const [entryId, entry] of paneMap.entries()) {
            entry.container.hidden = entryId !== activeId;
        }
        if (!paneMap.has(activeId)) {
            const pane = documentObject.createElement("div");
            pane.className = "tile-sandbox-drawer-pane";
            pane.setAttribute("data-drawer-view-id", activeId);
            dom.body.appendChild(pane);
            try {
                const cleanup = spec.mount(pane, { signal: lifecycleSignal });
                paneMap.set(activeId, {
                    cleanup:
                        typeof cleanup === "function"
                            ? cleanup
                            : cleanup && typeof cleanup.dispose === "function"
                              ? () => cleanup.dispose()
                              : null,
                    container: pane,
                });
            } catch (error) {
                if (typeof pane.remove === "function") {
                    pane.remove();
                } else if (pane.parentNode === dom.body) {
                    dom.body.removeChild(pane);
                }
                if (activeRenderedViewIds[side] === activeId) {
                    activeRenderedViewIds[side] = null;
                }
                reportPluginError(error, false);
                return;
            }
        }
        if (!alreadyActive && typeof spec.onActivate === "function") {
            try {
                spec.onActivate();
            } catch (error) {
                reportPluginError(error, false);
            }
        }
    };

    /** @param {{ shellToggle?: boolean } | null} [syncOptions] */
    const syncDrawersLayout = (syncOptions = null) => {
        if (isDisposed()) {
            return;
        }
        const suppressed = presentationMode !== "normal";
        const leftOpen = !suppressed && drawerViews.left.length > 0 && drawerState.leftOpen;
        const rightOpen = !suppressed && drawerViews.right.length > 0 && drawerState.rightOpen;
        const bottomOpen = !suppressed && drawerViews.bottom.length > 0 && drawerState.bottomOpen;
        const overlay = computeOverlayMode(leftOpen, rightOpen);
        body.dataset.drawerMode = overlay ? "overlay" : "docked";
        body.dataset.presentationMode = presentationMode;
        applyDrawerDimensionVars();
        leftDrawer.root.hidden = !leftOpen;
        rightDrawer.root.hidden = !rightOpen;
        bottomDrawer.root.hidden = !bottomOpen;
        leftResize.hidden = !leftOpen || overlay;
        rightResize.hidden = !rightOpen || overlay;
        bottomResize.hidden = !bottomOpen;
        scrim.hidden = !(overlay && (leftOpen || rightOpen));
        renderSide("left", leftOpen);
        renderSide("right", rightOpen);
        renderSide("bottom", bottomOpen);
        syncToHost(syncOptions);
    };

    for (const side of drawerSides) {
        const activeKey =
            side === "left"
                ? "activeLeftViewId"
                : side === "right"
                  ? "activeRightViewId"
                  : "activeBottomViewId";
        const tabsElement = drawersBySide[side].tabs;
        const onTabClick = (event) => {
            if (isDisposed()) {
                return;
            }
            const target = event?.target ?? null;
            const tabButton =
                target?.closest?.(".tile-sandbox-drawer-tab[data-drawer-view-id]") ?? null;
            const nextViewId =
                tabButton?.dataset?.drawerViewId ??
                tabButton?.getAttribute?.("data-drawer-view-id") ??
                "";
            if (!tabButton || nextViewId.length === 0) {
                return;
            }
            explicitActiveSide[side] = true;
            drawerState[activeKey] = nextViewId;
            syncDrawersLayout();
        };
        tabsElement.addEventListener("click", onTabClick);
        tabClickCleanups.push(() => tabsElement.removeEventListener("click", onTabClick));
    }

    const onBodyKeyDown = (event) => {
        if (isDisposed() || event?.defaultPrevented || event?.altKey || event?.ctrlKey || event?.metaKey) {
            return;
        }
        const keyName = String(event?.key ?? "");
        if (
            keyName !== "ArrowLeft" &&
            keyName !== "ArrowRight" &&
            keyName !== "Home" &&
            keyName !== "End"
        ) {
            return;
        }
        const focusedTab =
            event?.target?.closest?.(".tile-sandbox-drawer-tab[data-drawer-view-id]") ?? null;
        if (!focusedTab) {
            return;
        }
        const owningSide = drawerSides.find((side) => drawersBySide[side].tabs.contains(focusedTab));
        if (!owningSide) {
            return;
        }
        const buttons = [
            ...drawersBySide[owningSide].tabs.querySelectorAll(
                ".tile-sandbox-drawer-tab[data-drawer-view-id]"
            ),
        ];
        if (buttons.length <= 1) {
            return;
        }
        const currentIndex = buttons.indexOf(focusedTab);
        const nextIndex =
            keyName === "Home"
                ? 0
                : keyName === "End"
                  ? buttons.length - 1
                  : ((currentIndex >= 0 ? currentIndex : 0) +
                        (keyName === "ArrowRight" ? 1 : -1) +
                        buttons.length) %
                    buttons.length;
        const nextTab = buttons[nextIndex];
        const nextViewId =
            nextTab?.dataset?.drawerViewId ?? nextTab?.getAttribute?.("data-drawer-view-id") ?? "";
        if (!nextTab || nextViewId.length === 0) {
            return;
        }
        event.preventDefault?.();
        const activeKey =
            owningSide === "left"
                ? "activeLeftViewId"
                : owningSide === "right"
                  ? "activeRightViewId"
                  : "activeBottomViewId";
        explicitActiveSide[owningSide] = true;
        drawerState[activeKey] = nextViewId;
        syncDrawersLayout();
        nextTab.focus?.();
    };
    body.addEventListener("keydown", onBodyKeyDown);
    tabClickCleanups.push(() => body.removeEventListener("keydown", onBodyKeyDown));

    const bindDrawerResize = (handleElement, side) => {
        const onPointerDown = (startEvent) => {
            if (isDisposed() || startEvent?.button !== 0) {
                return;
            }
            startEvent.preventDefault?.();
            if (activeDragCleanup !== null) {
                activeDragCleanup(false);
            }
            const activePointerId = Number.isFinite(startEvent.pointerId)
                ? startEvent.pointerId
                : null;
            const startX = Number(startEvent.clientX) || 0;
            const startY = Number(startEvent.clientY) || 0;
            const sizeKey =
                side === "left"
                    ? "leftWidthPx"
                    : side === "right"
                      ? "rightWidthPx"
                      : "bottomHeightPx";
            const cssVarName =
                side === "left"
                    ? "--tile-sandbox-left-width"
                    : side === "right"
                      ? "--tile-sandbox-right-width"
                      : "--tile-sandbox-bottom-height";
            const minimumSize = side === "bottom" ? DRAWER_MIN_HEIGHT : DRAWER_MIN_WIDTH;
            const maximumSize = side === "bottom" ? DRAWER_MAX_HEIGHT : DRAWER_MAX_WIDTH;
            const fallbackSize = side === "left" ? 224 : side === "right" ? 232 : 156;
            const startSize = drawerState[sizeKey];
            const hostView =
                windowObject ??
                documentObject?.defaultView ??
                (typeof globalThis !== "undefined" ? globalThis : null);
            const hasRequestAnimationFrame = typeof hostView?.requestAnimationFrame === "function";
            let animationFrameScheduled = false;
            /** @type {number | null} */
            let pendingAnimationFrameId = null;
            /** @type {number | null} */
            let pendingCssSize = null;
            let lastAppliedCssSize = startSize;
            let finished = false;

            const flushPendingCssSize = () => {
                if (pendingCssSize === null) {
                    return;
                }
                const sizeToApply = pendingCssSize;
                pendingCssSize = null;
                if (sizeToApply !== lastAppliedCssSize) {
                    lastAppliedCssSize = sizeToApply;
                    body.style?.setProperty?.(cssVarName, `${sizeToApply}px`);
                }
            };

            const matchesActivePointer = (pointerEvent) =>
                activePointerId === null ||
                !Number.isFinite(pointerEvent?.pointerId) ||
                pointerEvent.pointerId === activePointerId;
            const onMove = (moveEvent) => {
                if (isDisposed()) {
                    finishDrag(false);
                    return;
                }
                if (!matchesActivePointer(moveEvent)) {
                    return;
                }
                const deltaX = (Number(moveEvent.clientX) || 0) - startX;
                const deltaY = (Number(moveEvent.clientY) || 0) - startY;
                const rawNextSize =
                    side === "left"
                        ? startSize + deltaX
                        : side === "right"
                          ? startSize - deltaX
                          : startSize - deltaY;
                const nextSize = clampRange(rawNextSize, minimumSize, maximumSize, fallbackSize);
                if (nextSize === drawerState[sizeKey]) {
                    return;
                }
                drawerState[sizeKey] = nextSize;
                pendingCssSize = nextSize;
                if (!hasRequestAnimationFrame) {
                    flushPendingCssSize();
                    return;
                }
                if (!animationFrameScheduled) {
                    animationFrameScheduled = true;
                    let ranSynchronously = false;
                    const frameId = hostView.requestAnimationFrame(() => {
                        ranSynchronously = true;
                        animationFrameScheduled = false;
                        pendingAnimationFrameId = null;
                        if (finished) {
                            return;
                        }
                        flushPendingCssSize();
                    });
                    if (!ranSynchronously && animationFrameScheduled) {
                        pendingAnimationFrameId = frameId ?? null;
                    }
                }
            };
            const finishDrag = (shouldSync) => {
                if (finished) {
                    return;
                }
                finished = true;
                if (animationFrameScheduled) {
                    animationFrameScheduled = false;
                    const frameId = pendingAnimationFrameId;
                    pendingAnimationFrameId = null;
                    if (frameId !== null && typeof hostView?.cancelAnimationFrame === "function") {
                        hostView.cancelAnimationFrame(frameId);
                    }
                }
                if (shouldSync) {
                    flushPendingCssSize();
                } else {
                    pendingCssSize = null;
                }
                if (activeDragCleanup === finishDrag) {
                    activeDragCleanup = null;
                }
                documentObject?.removeEventListener?.("pointermove", onMove);
                documentObject?.removeEventListener?.("pointerup", onEnd);
                documentObject?.removeEventListener?.("pointercancel", onEnd);
                if (shouldSync) {
                    syncToHost();
                }
            };
            const onEnd = (endEvent) => {
                if (!matchesActivePointer(endEvent)) {
                    return;
                }
                finishDrag(!isDisposed());
            };
            activeDragCleanup = finishDrag;
            documentObject?.addEventListener?.("pointermove", onMove, { passive: true });
            documentObject?.addEventListener?.("pointerup", onEnd);
            documentObject?.addEventListener?.("pointercancel", onEnd);
        };
        handleElement.addEventListener("pointerdown", onPointerDown);
        handlePointerDownCleanups.push(() =>
            handleElement.removeEventListener("pointerdown", onPointerDown)
        );
    };
    bindDrawerResize(leftResize, "left");
    bindDrawerResize(rightResize, "right");
    bindDrawerResize(bottomResize, "bottom");

    /**
     * @param {string} side
     * @param {boolean | null} [explicitOpen]
     * @param {{ shellToggle?: boolean } | null} [toggleOptions]
     */
    const toggleSide = (side, explicitOpen = null, toggleOptions = null) => {
        if (isDisposed() || !isValidSide(side) || drawerViews[side].length === 0) {
            return;
        }
        const openKey =
            side === "left" ? "leftOpen" : side === "right" ? "rightOpen" : "bottomOpen";
        const nextOpen = explicitOpen === null ? !drawerState[openKey] : Boolean(explicitOpen);
        const nextLeft =
            side === "left" ? nextOpen : drawerViews.left.length > 0 && drawerState.leftOpen;
        const nextRight =
            side === "right" ? nextOpen : drawerViews.right.length > 0 && drawerState.rightOpen;
        const postToggleOverlay = computeOverlayMode(nextLeft, nextRight);
        drawerState[openKey] = nextOpen;
        if (nextOpen && postToggleOverlay) {
            if (side === "left" && drawerViews.right.length > 0) {
                drawerState.rightOpen = false;
            } else if (side === "right" && drawerViews.left.length > 0) {
                drawerState.leftOpen = false;
            }
        }
        syncDrawersLayout({ shellToggle: Boolean(toggleOptions?.shellToggle) });
    };

    const onScrimClick = () => {
        if (isDisposed()) {
            return;
        }
        if (drawerViews.left.length > 0) {
            drawerState.leftOpen = false;
        }
        if (drawerViews.right.length > 0) {
            drawerState.rightOpen = false;
        }
        syncDrawersLayout({ shellToggle: true });
    };
    scrim.addEventListener("click", onScrimClick);

    const notifyBeforeCloseGuardState = () => {
        void sendRpcRequest("windowShell.setBeforeCloseGuardActive", {
            active: beforeCloseGuards.size > 0,
        }).catch(() => {});
    };
    const notifyCaptureCloseStateGuardState = () => {
        void sendRpcRequest("windowShell.setCaptureCloseStateActive", {
            active: captureCloseStateHandlers.size > 0,
        }).catch(() => {});
    };

    const transferController =
        typeof createWindowTransferController === "function"
            ? createWindowTransferController({
                  documentObject,
                  isDisposed,
                  postBridgeMessage,
                  reportPluginError,
                  sendRpcRequest,
                  windowObject,
              })
            : null;

    const clearWindowStateSaveTimer = () => {
        if (windowStateSaveTimerId !== null) {
            clearTimeout(windowStateSaveTimerId);
            windowStateSaveTimerId = null;
        }
    };

    const flushWindowStateProviders = (flushOptions = {}) => {
        const shouldCapture = Boolean(flushOptions?.captureAll) || windowStateDirty || windowStateSaveTimerId !== null;
        clearWindowStateSaveTimer();
        windowStateDirty = false;
        if (
            isDisposed() ||
            !getRestoreWorkspaceState() ||
            !shouldCapture ||
            windowStateProviders.length === 0
        ) {
            return Promise.resolve();
        }
        const epochAtCapture = getVaultEpoch();
        /** @type {Array<Promise<unknown>>} */
        const pendingSaves = [];
        for (const provider of [...windowStateProviders]) {
            try {
                const data = provider.capture();
                if (data !== undefined) {
                    const version =
                        Number.isSafeInteger(provider.version) && provider.version >= 1
                            ? provider.version
                            : 1;
                    pendingSaves.push(
                        sendRpcRequest("windowShell.state.save", {
                            data,
                            expectedVaultEpoch: epochAtCapture,
                            version,
                        }).catch(() => {})
                    );
                }
            } catch (error) {
                reportPluginError(error, false);
            }
        }
        return pendingSaves.length > 0
            ? Promise.allSettled(pendingSaves).then(() => undefined)
            : Promise.resolve();
    };

    const scheduleWindowStateSave = () => {
        if (isDisposed() || !getRestoreWorkspaceState() || windowStateProviders.length === 0) {
            return;
        }
        windowStateDirty = true;
        clearWindowStateSaveTimer();
        const delayMs =
            typeof stateSaveDebounceMs === "number" &&
            Number.isFinite(stateSaveDebounceMs) &&
            stateSaveDebounceMs >= 0
                ? stateSaveDebounceMs
                : 150;
        const timerId = setTimeout(() => {
            windowStateSaveTimerId = null;
            flushWindowStateProviders({ captureAll: true });
        }, delayMs);
        /** @type {any} */ (timerId)?.unref?.();
        windowStateSaveTimerId = timerId;
    };

    const resetWindowStateProviders = () => {
        clearWindowStateSaveTimer();
        windowStateDirty = false;
        for (const provider of [...windowStateProviders]) {
            if (typeof provider.resetToDefault === "function") {
                try {
                    provider.resetToDefault();
                } catch (error) {
                    reportPluginError(error, false);
                }
            }
        }
    };

    const restoreSingleWindowStateProvider = async (provider) => {
        if (isDisposed() || !getRestoreWorkspaceState() || !windowStateProviders.includes(provider)) {
            return false;
        }
        const entry = await sendRpcRequest("windowShell.state.load", {});
        if (
            isDisposed() ||
            !getRestoreWorkspaceState() ||
            !windowStateProviders.includes(provider) ||
            !entry ||
            typeof entry !== "object" ||
            !("data" in entry)
        ) {
            return false;
        }
        try {
            const outcome = await provider.restore({
                data: entry.data,
                version: entry.version ?? 1,
            });
            if (outcome === false && !isDisposed() && windowStateProviders.includes(provider)) {
                if (typeof provider.resetToDefault === "function") {
                    try {
                        await provider.resetToDefault();
                    } catch (resetError) {
                        reportPluginError(resetError, false);
                    }
                }
                void sendRpcRequest("windowShell.state.clear", {
                    expectedVaultEpoch: getVaultEpoch(),
                }).catch(() => {});
                return false;
            }
            return true;
        } catch (error) {
            reportPluginError(error, false);
            if (!isDisposed() && windowStateProviders.includes(provider)) {
                if (typeof provider.resetToDefault === "function") {
                    try {
                        await provider.resetToDefault();
                    } catch (resetError) {
                        reportPluginError(resetError, false);
                    }
                }
                void sendRpcRequest("windowShell.state.clear", {
                    expectedVaultEpoch: getVaultEpoch(),
                }).catch(() => {});
            }
            return false;
        }
    };

    const windowShellApi = Object.freeze({
        activateDrawerView(side, viewId) {
            if (isDisposed() || !isValidSide(side)) {
                return;
            }
            const activeKey =
                side === "left"
                    ? "activeLeftViewId"
                    : side === "right"
                      ? "activeRightViewId"
                      : "activeBottomViewId";
            explicitActiveSide[side] = true;
            drawerState[activeKey] = viewId;
            syncDrawersLayout();
        },
        close: () => sendRpcRequest("windowShell.close", {}),
        exitPresentationMode: () => sendRpcRequest("windowShell.exitPresentationMode", {}),
        focus: () => sendRpcRequest("windowShell.focus", {}),
        getMetrics: () => {
            const { height, width } = getDimensions();
            return {
                drawerMode: body.dataset.drawerMode === "overlay" ? "overlay" : "docked",
                height,
                presentationMode,
                sizeClass: width >= 760 ? "wide" : width >= 520 ? "medium" : "compact",
                width,
            };
        },
        getPresentationMode: () => presentationMode,
        onBeforeClose(guard) {
            if (typeof guard !== "function") {
                return () => {};
            }
            const wasEmpty = beforeCloseGuards.size === 0;
            beforeCloseGuards.add(guard);
            if (wasEmpty) {
                notifyBeforeCloseGuardState();
            }
            return () => {
                const removed = beforeCloseGuards.delete(guard);
                if (removed && beforeCloseGuards.size === 0) {
                    notifyBeforeCloseGuardState();
                }
            };
        },
        onCaptureCloseState(handler) {
            if (typeof handler !== "function") {
                return () => {};
            }
            const wasEmpty = captureCloseStateHandlers.size === 0;
            captureCloseStateHandlers.add(handler);
            if (wasEmpty) {
                notifyCaptureCloseStateGuardState();
            }
            return () => {
                const removed = captureCloseStateHandlers.delete(handler);
                if (removed && captureCloseStateHandlers.size === 0) {
                    notifyCaptureCloseStateGuardState();
                }
            };
        },
        onExternalFileDrop(handler) {
            if (typeof handler !== "function") {
                return () => {};
            }
            externalFileDropHandlers.add(handler);
            return () => {
                externalFileDropHandlers.delete(handler);
            };
        },
        onPresentationModeChange(listener) {
            if (typeof listener !== "function") {
                return () => {};
            }
            presentationModeListeners.add(listener);
            return () => {
                presentationModeListeners.delete(listener);
            };
        },
        registerClipboardTarget(spec) {
            if (isDisposed() || !spec || typeof spec !== "object" || clipboardTargets.length >= 8) {
                return () => {};
            }
            const hasHandler =
                typeof spec.onCopy === "function" ||
                typeof spec.onCut === "function" ||
                typeof spec.onPaste === "function";
            if (!hasHandler) {
                return () => {};
            }
            const entry = {
                accepts: Array.isArray(spec.accepts)
                    ? spec.accepts.filter((type) => typeof type === "string" && type.trim().length > 0)
                    : [],
                onCopy: typeof spec.onCopy === "function" ? spec.onCopy : null,
                onCut: typeof spec.onCut === "function" ? spec.onCut : null,
                onPaste: typeof spec.onPaste === "function" ? spec.onPaste : null,
                onProbe: typeof spec.onProbe === "function" ? spec.onProbe : null,
                priority:
                    typeof spec.priority === "number" && Number.isFinite(spec.priority)
                        ? Math.round(spec.priority)
                        : 100,
            };
            clipboardTargets.push(entry);
            syncClipboardTargetConfig();
            let removed = false;
            return () => {
                if (removed) {
                    return;
                }
                removed = true;
                const index = clipboardTargets.indexOf(entry);
                if (index >= 0) {
                    clipboardTargets.splice(index, 1);
                    if (!isDisposed()) {
                        syncClipboardTargetConfig();
                    }
                }
            };
        },
        registerDrawerView(side, spec) {
            if (
                isDisposed() ||
                !isValidSide(side) ||
                !spec ||
                typeof spec.id !== "string" ||
                typeof spec.mount !== "function"
            ) {
                return () => {};
            }
            const list = drawerViews[side];
            if (list.length >= 12 || list.some((entry) => entry.id === spec.id)) {
                return () => {};
            }
            const entry = {
                default: Boolean(spec.default),
                icon: spec.icon ?? "folder",
                id: spec.id,
                mount: spec.mount,
                onActivate: typeof spec.onActivate === "function" ? spec.onActivate : null,
                order: Number.isFinite(spec.order) ? spec.order : 100,
                title: spec.title ?? spec.id,
            };
            list.push(entry);
            list.sort(
                (leftView, rightView) =>
                    leftView.order - rightView.order || leftView.id.localeCompare(rightView.id)
            );
            syncDrawersLayout();
            let removed = false;
            return () => {
                if (removed) {
                    return;
                }
                removed = true;
                const index = list.indexOf(entry);
                if (index >= 0) {
                    list.splice(index, 1);
                    disposeDrawerView(side, entry.id);
                    if (!isDisposed()) {
                        syncDrawersLayout();
                    }
                }
            };
        },
        registerDropTarget(spec) {
            return transferController ? transferController.registerDropTarget(spec) : () => {};
        },
        registerStateProvider(provider) {
            const makeNoopHandle = () => {
                const noop = () => {};
                /** @type {any} */ (noop).dispose = noop;
                /** @type {any} */ (noop).markDirty = () => {};
                return noop;
            };
            if (isDisposed()) {
                return makeNoopHandle();
            }
            if (
                !provider ||
                typeof provider.capture !== "function" ||
                typeof provider.restore !== "function"
            ) {
                throw new Error(
                    "windowShell.registerStateProvider requires capture() and restore() functions."
                );
            }
            windowStateProviders.push(provider);
            if (provider.autoRestore !== false && getRestoreWorkspaceState()) {
                void restoreSingleWindowStateProvider(provider).catch(() => {});
            }
            let removed = false;
            const dispose = () => {
                if (removed) {
                    return;
                }
                removed = true;
                const index = windowStateProviders.indexOf(provider);
                if (index >= 0) {
                    windowStateProviders.splice(index, 1);
                }
                if (windowStateProviders.length === 0) {
                    clearWindowStateSaveTimer();
                    windowStateDirty = false;
                }
            };
            /** @type {any} */ (dispose).dispose = dispose;
            /** @type {any} */ (dispose).markDirty = () => {
                if (!removed && !isDisposed()) {
                    scheduleWindowStateSave();
                }
            };
            return dispose;
        },
        setDirty: (dirty) => {
            const normalized = Boolean(dirty);
            return enqueueDedupedHeaderRpc(
                "dirty",
                "windowShell.setDirty",
                { dirty: normalized },
                normalized ? "1" : "0"
            );
        },
        setDrawerOpen: (side, open) => toggleSide(side, Boolean(open), { shellToggle: false }),
        setHeaderActions(actions) {
            headerActionHandlers.clear();
            const descriptors = [];
            if (Array.isArray(actions)) {
                for (const item of actions) {
                    if (!item || typeof item !== "object" || typeof item.id !== "string") {
                        continue;
                    }
                    const id = item.id.trim();
                    if (id.length === 0) {
                        continue;
                    }
                    if (typeof item.onClick === "function") {
                        headerActionHandlers.set(id, item.onClick);
                    }
                    const descriptor = { id };
                    if (typeof item.icon === "string" && item.icon.length > 0) {
                        descriptor.icon = item.icon;
                    }
                    if (typeof item.label === "string" && item.label.length > 0) {
                        descriptor.label = item.label;
                    }
                    if (typeof item.title === "string" && item.title.length > 0) {
                        descriptor.title = item.title;
                    }
                    if (typeof item.pressed === "boolean") {
                        descriptor.pressed = item.pressed;
                    }
                    descriptors.push(descriptor);
                }
            }
            return enqueueDedupedHeaderRpc(
                "headerActions",
                "windowShell.setHeaderActions",
                { actions: descriptors },
                JSON.stringify(descriptors)
            );
        },
        setHeaderBadge: (text, tone = "info") => {
            const normalizedText = text === null || text === undefined ? null : String(text);
            const normalizedTone = typeof tone === "string" ? tone : "info";
            return enqueueDedupedHeaderRpc(
                "headerBadge",
                "windowShell.setHeaderBadge",
                { text, tone },
                JSON.stringify([normalizedText, normalizedTone])
            );
        },
        setIcon: (icon) => {
            const normalized = String(icon ?? "");
            return enqueueDedupedHeaderRpc("icon", "windowShell.setIcon", { icon: normalized }, normalized);
        },
        setPresentationMode: (mode) =>
            sendRpcRequest("windowShell.setPresentationMode", { mode: String(mode ?? "normal") }),
        setSubtitle: (subtitle) => {
            const normalized = typeof subtitle === "string" ? subtitle : null;
            return enqueueDedupedHeaderRpc(
                "subtitle",
                "windowShell.setSubtitle",
                { subtitle: normalized },
                normalized === null ? "\0null" : normalized
            );
        },
        setTitle: (title) => {
            const normalized = String(title ?? "");
            return enqueueDedupedHeaderRpc("title", "windowShell.setTitle", { title: normalized }, normalized);
        },
        startDrag(pointerEvent, spec) {
            return transferController
                ? transferController.startDrag(pointerEvent, spec)
                : Promise.resolve(
                      Object.freeze({
                          accepted: false,
                          cancelled: true,
                          effect: "none",
                          targetWindowId: null,
                      })
                  );
        },
    });

    mountedCleanups.push(() => {
        disposed = true;
        clearWindowStateSaveTimer();
        windowStateDirty = false;
        windowStateProviders.length = 0;
        for (const entry of pendingHeaderCoalesce.values()) {
            for (const waiter of entry.waiters) {
                waiter.resolve(false);
            }
        }
        pendingHeaderCoalesce.clear();
        lastSentHeaderSignatures.clear();
        if (activeDragCleanup !== null) {
            const cancelDrag = activeDragCleanup;
            activeDragCleanup = null;
            try {
                cancelDrag(false);
            } catch {
                // Ignore active drag teardown errors.
            }
        }
        for (const cleanupHandle of [...handlePointerDownCleanups, ...tabClickCleanups]) {
            try {
                cleanupHandle();
            } catch {
                // Ignore resize handle and tab click teardown errors.
            }
        }
        handlePointerDownCleanups.length = 0;
        tabClickCleanups.length = 0;
        try {
            scrim.removeEventListener("click", onScrimClick);
        } catch {
            // Ignore scrim click teardown errors.
        }
        beforeCloseGuards.clear();
        clipboardTargets.length = 0;
        externalFileDropHandlers.clear();
        captureCloseStateHandlers.clear();
        presentationModeListeners.clear();
        headerActionHandlers.clear();
        transferController?.dispose();
        for (const side of drawerSides) {
            drawerViews[side].length = 0;
            disposeAllDrawersForSide(side);
            drawersBySide[side].tabs.replaceChildren();
            lastTabSignatures[side] = "";
            lastTabStructureSignatures[side] = "";
        }
    });

    return {
        captureCloseState() {
            let captured = null;
            for (const handler of [...captureCloseStateHandlers]) {
                try {
                    const nextState = handler();
                    if (nextState !== undefined) {
                        captured = nextState;
                    }
                } catch (error) {
                    reportPluginError(error, false);
                }
            }
            return captured;
        },
        async checkBeforeClose() {
            for (const guard of [...beforeCloseGuards]) {
                try {
                    const allowed = await guard();
                    if (allowed === false) {
                        return false;
                    }
                } catch (error) {
                    reportPluginError(error, false);
                    return false;
                }
            }
            return true;
        },
        clearStateSaveTimer: clearWindowStateSaveTimer,
        deliverExternalFileDrop(payload) {
            for (const handler of [...externalFileDropHandlers]) {
                try {
                    handler(payload);
                } catch (error) {
                    reportPluginError(error, false);
                }
            }
        },
        flushStateProviders: flushWindowStateProviders,
        hasDirtyState: () => windowStateDirty || windowStateSaveTimerId !== null,
        markStateDirty: scheduleWindowStateSave,
        resetStateProviders: resetWindowStateProviders,
        async handleClipboardTargetInvoke(message) {
            const operation = String(message?.operation ?? "");
            const args = message?.args && typeof message.args === "object" ? message.args : {};
            const ordered = [...clipboardTargets].sort((left, right) => right.priority - left.priority);
            const reply = (result) =>
                postBridgeMessage({
                    requestId: message?.requestId,
                    result,
                    type: "sandbox:clipboard-target-result",
                });
            if (operation === "copy" || operation === "cut") {
                for (const target of ordered) {
                    const handler = operation === "cut" ? target.onCut : target.onCopy;
                    if (typeof handler !== "function") {
                        continue;
                    }
                    try {
                        const result = await handler();
                        if (result !== null && result !== undefined && result !== false) {
                            reply(result);
                            return;
                        }
                    } catch (error) {
                        reportPluginError(error, false);
                    }
                }
                reply(null);
                return;
            }
            if (operation === "probe") {
                const info = args.info ?? null;
                const surfaceContext = args.surfaceContext ?? {};
                const infoTypes = Array.isArray(info?.types) ? info.types : [];
                for (const target of ordered) {
                    if (typeof target.onPaste !== "function") {
                        continue;
                    }
                    if (
                        target.accepts.length > 0 &&
                        !target.accepts.some((type) => infoTypes.includes(type))
                    ) {
                        continue;
                    }
                    if (typeof target.onProbe !== "function") {
                        reply(true);
                        return;
                    }
                    try {
                        const accepted = await target.onProbe(info, surfaceContext);
                        if (accepted) {
                            reply(true);
                            return;
                        }
                    } catch (error) {
                        reportPluginError(error, false);
                    }
                }
                reply(false);
                return;
            }
            if (operation === "paste") {
                const payload = args.payload ?? null;
                const surfaceContext = args.surfaceContext ?? {};
                const payloadTypes = Array.isArray(payload?.types) ? payload.types : [];
                for (const target of ordered) {
                    if (typeof target.onPaste !== "function") {
                        continue;
                    }
                    if (
                        target.accepts.length > 0 &&
                        !target.accepts.some((type) => payloadTypes.includes(type))
                    ) {
                        continue;
                    }
                    try {
                        const result = await target.onPaste(payload, surfaceContext);
                        if (
                            result === true ||
                            (result && typeof result === "object" && result.accepted === true)
                        ) {
                            reply(result);
                            return;
                        }
                    } catch (error) {
                        reportPluginError(error, false);
                    }
                }
                reply({ accepted: false, consumeCut: false, effect: "none", message: null });
                return;
            }
            reply(null);
        },
        handleDrawerCommand(command) {
            if (isDisposed() || !command || typeof command !== "object") {
                return;
            }
            if (command.type === "toggle") {
                toggleSide(command.side, null, { shellToggle: command.shellToggle !== false });
            } else if (command.type === "set-open") {
                toggleSide(command.side, Boolean(command.open), {
                    shellToggle: command.shellToggle !== false,
                });
            } else if (command.type === "activate-view" && typeof command.viewId === "string") {
                windowShellApi.activateDrawerView(command.side, command.viewId);
            }
        },
        handlePresentationModeChange(payload) {
            if (isDisposed()) {
                return;
            }
            const rawMode = payload?.mode;
            const nextMode =
                rawMode === "pane-full" ||
                rawMode === "app-fullscreen" ||
                rawMode === "os-fullscreen"
                    ? rawMode
                    : "normal";
            const rawPrev = payload?.previousMode;
            const previousMode =
                rawPrev === "pane-full" ||
                rawPrev === "app-fullscreen" ||
                rawPrev === "os-fullscreen"
                    ? rawPrev
                    : presentationMode;
            if (nextMode === presentationMode && body.dataset.presentationMode === nextMode) {
                return;
            }
            presentationMode = nextMode;
            syncDrawersLayout();
            const detail = Object.freeze({ mode: nextMode, previousMode });
            for (const listener of [...presentationModeListeners]) {
                try {
                    listener(detail);
                } catch (error) {
                    reportPluginError(error, false);
                }
            }
        },
        handleTransferComplete(payload) {
            transferController?.handleTransferComplete(payload);
        },
        handleTransferDrop(message) {
            if (transferController) {
                void transferController.handleTransferDrop(message);
                return;
            }
            postBridgeMessage({
                requestId: message?.requestId,
                result: { accepted: false, effect: "none" },
                sessionId: message?.sessionId,
                type: "sandbox:transfer-drop-result",
            });
        },
        handleTransferLeave() {
            transferController?.handleTransferLeave();
        },
        handleTransferOver(message) {
            if (transferController) {
                void transferController.handleTransferOver(message);
                return;
            }
            postBridgeMessage({
                requestId: message?.requestId,
                result: { accepted: false, effect: "none", label: null },
                sessionId: message?.sessionId,
                type: "sandbox:transfer-over-result",
            });
        },
        onResize() {
            if (isDisposed()) {
                return;
            }
            syncDrawersLayout();
        },
        surface,
        triggerHeaderAction(actionId) {
            const handler = headerActionHandlers.get(actionId);
            if (typeof handler === "function") {
                try {
                    handler();
                } catch (error) {
                    reportPluginError(error, false);
                }
            }
        },
        windowShellApi,
    };
}
