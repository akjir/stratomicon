// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Region C (Tiling Stage) flat DOM projector.
 *
 * Mounts every open window as a direct flat child of `.tile-stage-windows` so BSP splits,
 * moves, swaps, collapses, Maximum Mode toggles, and workspace switches NEVER reparent
 * DOM nodes or reload sandboxed `<iframe>` plugins. Handles iframe focus detection,
 * interactive split gutters, drop-zone previews, window action menus, empty-workspace launchpad,
 * and external OS file drop hit-testing.
 */

import { computeStageLayout } from "./layout_solver.js";
import { createShellIcon } from "./shell_icons.js";
import { createWindowShell } from "./window_shell.js";

/**
 * Creates the Region C Tiling Stage renderer and mounted-window lifecycle registry.
 * @param {{ container: HTMLElement, documentObject: Document, globalObject: StratomiconGlobalObject, onFocusWindow: (windowId: string) => void, onKeyboardResizeSplit: (splitId: string, delta: number) => void, onResetSplitRatio: (splitId: string) => void, onSpawnType: (typeId: string, options?: Record<string, unknown>) => void, onStartDrawerResize: (event: PointerEvent, windowId: string, side: "left" | "right") => void, onStartGutterResize: (event: PointerEvent, gutter: TileGutterDescriptor) => void, onStartWindowDrag: (event: PointerEvent, windowId: string) => void, onWindowAction: (action: string, windowId: string, payload?: unknown) => void, store: TileWorkspaceStore }} options Stage dependencies.
 */
export function createTilingStage(options) {
    const {
        container,
        documentObject,
        globalObject,
        onFocusWindow,
        onKeyboardResizeSplit,
        onResetSplitRatio,
        onSpawnType,
        onStartDrawerResize,
        onStartGutterResize,
        onStartWindowDrag,
        onWindowAction,
        store,
    } = options;

    /** @type {Map<string, MountedWindowShell>} */
    const mountedShells = new Map();
    /** @type {Map<string, { element: HTMLElement, gutter: TileGutterDescriptor }>} */
    const mountedGutters = new Map();
    /** @type {WeakMap<HTMLIFrameElement, string>} */
    const iframeToWindowId = new WeakMap();
    /** @type {TileStageLayout} */
    let latestLayout = {
        exceedsStageBounds: false,
        gutters: [],
        leafRects: new Map(),
        requiredSize: { height: 0, width: 0 },
        splitRects: new Map(),
    };
    let latestEffectiveMode = "tiled";
    /** @type {HTMLElement | null} */
    let activeActionMenu = null;
    /** @type {HTMLElement | null} */
    let activeActionMenuAnchor = null;
    /** @type {string | null} */
    let activeActionMenuWindowId = null;
    let lastEmptyLaunchpadSignature = "";

    const windowsLayer = documentObject.createElement("div");
    windowsLayer.className = "tile-stage-windows";

    const guttersLayer = documentObject.createElement("div");
    guttersLayer.className = "tile-stage-gutters";

    const dropPreview = documentObject.createElement("div");
    dropPreview.className = "tile-drop-preview";
    dropPreview.hidden = true;
    const dropPreviewLabel = documentObject.createElement("span");
    dropPreviewLabel.className = "tile-drop-preview-label";
    dropPreview.appendChild(dropPreviewLabel);

    const emptyLaunchpad = documentObject.createElement("div");
    emptyLaunchpad.className = "tile-empty-launchpad";
    emptyLaunchpad.hidden = true;

    container.replaceChildren(windowsLayer, guttersLayer, dropPreview, emptyLaunchpad);

    const closeActionMenu = (restoreFocus = false) => {
        if (activeActionMenu) {
            activeActionMenu.remove();
            activeActionMenu = null;
        }
        const anchorToRestore = restoreFocus ? activeActionMenuAnchor : null;
        activeActionMenuAnchor = null;
        activeActionMenuWindowId = null;
        if (anchorToRestore && typeof anchorToRestore.focus === "function") {
            anchorToRestore.focus();
        }
    };

    const handleGlobalDismissMenu = (event) => {
        if (activeActionMenu && !activeActionMenu.contains(event.target)) {
            closeActionMenu(false);
        }
    };

    const handleActionMenuKeyDown = (event) => {
        if (activeActionMenu && event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            closeActionMenu(true);
        }
    };

    const handleWindowBlur = () => {
        const activeEl = /** @type {HTMLElement | null} */ (documentObject.activeElement);
        if (activeEl && activeEl.tagName === "IFRAME") {
            const ownerWindowId =
                iframeToWindowId.get(/** @type {HTMLIFrameElement} */ (activeEl)) ??
                /** @type {HTMLElement | null} */ (activeEl.closest?.(".tile-window"))?.dataset
                    ?.windowId ??
                null;
            if (ownerWindowId && mountedShells.has(ownerWindowId)) {
                closeActionMenu(false);
                onFocusWindow(ownerWindowId);
            }
        }
    };

    documentObject.addEventListener("pointerdown", handleGlobalDismissMenu, true);
    documentObject.addEventListener("keydown", handleActionMenuKeyDown, true);
    globalObject.addEventListener?.("blur", handleWindowBlur);

    const openActionMenuForWindow = (windowId, anchorElement) => {
        closeActionMenu();
        const record = store.getWindow(windowId);
        const shell = mountedShells.get(windowId);
        if (!record || !shell) {
            return;
        }
        const typeSpec = store.getWindowType(record.typeId);

        const menu = documentObject.createElement("div");
        menu.className = "tile-action-menu";
        menu.setAttribute("role", "menu");

        const availability = shell.getDrawerAvailability();
        const drawerState = shell.getDrawerState();
        const activeWorkspace = store.getActiveWorkspace();
        const isMaximized = activeWorkspace?.layoutMode === "maximized";

        const addItem = (label, iconName, onClick, danger = false) => {
            const btn = documentObject.createElement("button");
            btn.type = "button";
            btn.className = danger ? "tile-action-item tile-action-danger" : "tile-action-item";
            btn.setAttribute("role", "menuitem");
            btn.append(
                createShellIcon(documentObject, iconName, "ui-icon-xs"),
                documentObject.createTextNode(label)
            );
            btn.addEventListener("click", () => {
                closeActionMenu();
                onClick();
            });
            menu.appendChild(btn);
        };

        const addSeparator = () => {
            const sep = documentObject.createElement("div");
            sep.className = "tile-action-sep";
            menu.appendChild(sep);
        };

        if (availability.left) {
            addItem(
                drawerState.leftOpen ? "Hide left drawer" : "Show left drawer",
                "panel-left",
                () => shell.toggleDrawer("left")
            );
        }
        if (availability.right) {
            addItem(
                drawerState.rightOpen ? "Hide right drawer" : "Show right drawer",
                "panel-right",
                () => shell.toggleDrawer("right")
            );
        }
        if (availability.bottom) {
            addItem(
                drawerState.bottomOpen ? "Hide bottom drawer" : "Show bottom drawer",
                "panel-bottom",
                () => shell.toggleDrawer("bottom")
            );
        }
        if (availability.left || availability.right || availability.bottom) {
            addSeparator();
        }

        if (!typeSpec?.singleton) {
            addItem("Split right (new)", "split-row", () =>
                onWindowAction("split-right", windowId)
            );
            addItem("Split below (new)", "split-column", () =>
                onWindowAction("split-bottom", windowId)
            );
        }
        addItem("Flip split direction", "swap", () => onWindowAction("toggle-axis", windowId));
        addItem(
            isMaximized ? "Restore tiled mode" : "Maximize workspace",
            isMaximized ? "restore" : "maximize",
            () => onWindowAction("toggle-maximize", windowId)
        );
        addSeparator();

        const wsRow = documentObject.createElement("div");
        wsRow.className = "tile-action-ws-row";
        const wsLabel = documentObject.createElement("span");
        wsLabel.className = "tile-action-ws-label";
        wsLabel.textContent = "Move to WS";
        wsRow.appendChild(wsLabel);

        const visibleWorkspaces = store.getVisibleWorkspaceCount();
        for (let wsId = 1; wsId <= visibleWorkspaces; wsId += 1) {
            const wsBtn = documentObject.createElement("button");
            wsBtn.type = "button";
            wsBtn.className = "tile-action-ws-btn";
            wsBtn.textContent = String(wsId);
            wsBtn.disabled = wsId === record.workspaceId;
            wsBtn.addEventListener("click", () => {
                closeActionMenu();
                onWindowAction("move-workspace", windowId, wsId);
            });
            wsRow.appendChild(wsBtn);
        }
        menu.appendChild(wsRow);
        addSeparator();

        addItem("Close window", "close", () => onWindowAction("close", windowId), true);

        documentObject.body?.appendChild(menu);
        const anchorRect = anchorElement.getBoundingClientRect();
        const menuRect = menu.getBoundingClientRect();
        const viewportW = Number.isFinite(globalObject.innerWidth) ? globalObject.innerWidth : 1280;
        const viewportH = Number.isFinite(globalObject.innerHeight) ? globalObject.innerHeight : 800;
        const left = Math.max(
            8,
            Math.min(anchorRect.right - menuRect.width, viewportW - menuRect.width - 8)
        );
        const top = Math.max(
            8,
            Math.min(anchorRect.bottom + 4, viewportH - menuRect.height - 8)
        );
        menu.style.left = `${Math.round(left)}px`;
        menu.style.top = `${Math.round(top)}px`;
        activeActionMenu = menu;
        activeActionMenuAnchor = anchorElement;
        activeActionMenuWindowId = windowId;
    };

    const ensureShellMounted = (record) => {
        const existing = mountedShells.get(record.windowId);
        if (existing) {
            existing.syncRecord(record);
            return existing;
        }
        const typeSpec = store.getWindowType(record.typeId);
        const shell = createWindowShell({
            callbacks: {
                onClose: (id) => onWindowAction("close", id),
                onDrawerStateChange: (id, patch) => store.updateWindowDrawerState(id, patch),
                onFocus: (id) => onFocusWindow(id),
                onOpenActionMenu: openActionMenuForWindow,
                onStartDrawerResize,
                onStartWindowDrag,
                onToggleMaximize: (id) => onWindowAction("toggle-maximize", id),
                onUpdateMeta: (id, patch) => store.updateWindowMeta(id, patch),
            },
            documentObject,
            record,
        });
        mountedShells.set(record.windowId, shell);
        windowsLayer.appendChild(shell.root);
        shell.mountPlugin(typeSpec, record.workspaceId);

        const iframes = shell.root.querySelectorAll?.("iframe") ?? [];
        for (const iframe of iframes) {
            iframeToWindowId.set(iframe, record.windowId);
        }
        return shell;
    };

    const renderEmptyLaunchpad = (workspaceId) => {
        const workspace = store.getWorkspace(workspaceId);
        const label = workspace?.label ?? "";
        const launchableTypes = store.getWindowTypes().filter(isTypeLaunchable);
        const launchableTypesSignature = launchableTypes
            .map(
                (typeSpec) =>
                    `${typeSpec.typeId}:${typeSpec.icon}:${typeSpec.title}:${typeSpec.description || typeSpec.pluginId}`
            )
            .join("\u001f");
        const signature = `${workspaceId}|${label}|${launchableTypesSignature}`;
        if (signature === lastEmptyLaunchpadSignature) {
            return;
        }
        lastEmptyLaunchpadSignature = signature;

        const heading = documentObject.createElement("h2");
        heading.className = "tile-empty-title";
        heading.textContent = label
            ? `Workspace ${workspaceId}: ${label}`
            : `Workspace ${workspaceId}`;

        const subtitle = documentObject.createElement("p");
        subtitle.className = "tile-empty-subtitle";
        subtitle.textContent =
            "Open a plugin window below or from the Ribbon. Additional windows auto-tile fractally.";

        const grid = documentObject.createElement("div");
        grid.className = "tile-empty-grid";
        for (const typeSpec of launchableTypes) {
            const card = documentObject.createElement("button");
            card.type = "button";
            card.className = "tile-empty-card";
            card.dataset.typeId = typeSpec.typeId;
            card.append(
                createShellIcon(documentObject, typeSpec.icon),
                createSpan(documentObject, "tile-empty-card-title", typeSpec.title),
                createSpan(
                    documentObject,
                    "tile-empty-card-desc",
                    typeSpec.description || typeSpec.pluginId
                )
            );
            card.addEventListener("click", () => onSpawnType(typeSpec.typeId));
            grid.appendChild(card);
        }
        emptyLaunchpad.replaceChildren(heading, subtitle, grid);
    };

    const clearGutters = () => {
        if (mountedGutters.size === 0) {
            return;
        }
        for (const entry of mountedGutters.values()) {
            entry.element.remove();
        }
        mountedGutters.clear();
    };

    const renderGutters = (gutters, hitPx) => {
        const activeSplitIds = new Set();
        for (const gutter of gutters) {
            activeSplitIds.add(gutter.splitId);
            let entry = mountedGutters.get(gutter.splitId);
            if (!entry) {
                const handle = documentObject.createElement("div");
                handle.setAttribute("role", "separator");
                handle.setAttribute("aria-label", "Resize split panes");
                handle.tabIndex = 0;
                entry = { element: handle, gutter };
                mountedGutters.set(gutter.splitId, entry);

                const currentEntry = entry;
                handle.addEventListener("pointerdown", (event) => {
                    if (event.button === 0) {
                        event.preventDefault();
                        onStartGutterResize(event, currentEntry.gutter);
                    }
                });
                handle.addEventListener("dblclick", () => {
                    onResetSplitRatio(currentEntry.gutter.splitId);
                });
                handle.addEventListener("keydown", (event) => {
                    const liveGutter = currentEntry.gutter;
                    const step = event.shiftKey ? 0.1 : 0.04;
                    if (liveGutter.axis === "row" && event.key === "ArrowLeft") {
                        event.preventDefault();
                        onKeyboardResizeSplit(liveGutter.splitId, -step);
                    } else if (liveGutter.axis === "row" && event.key === "ArrowRight") {
                        event.preventDefault();
                        onKeyboardResizeSplit(liveGutter.splitId, step);
                    } else if (liveGutter.axis === "column" && event.key === "ArrowUp") {
                        event.preventDefault();
                        onKeyboardResizeSplit(liveGutter.splitId, -step);
                    } else if (liveGutter.axis === "column" && event.key === "ArrowDown") {
                        event.preventDefault();
                        onKeyboardResizeSplit(liveGutter.splitId, step);
                    } else if (event.key === "Enter" || event.key === "0") {
                        event.preventDefault();
                        onResetSplitRatio(liveGutter.splitId);
                    }
                });
                guttersLayer.appendChild(handle);
            } else {
                entry.gutter = gutter;
            }

            const handle = entry.element;
            const nextClass =
                gutter.axis === "row"
                    ? "tile-split-gutter tile-split-gutter-row"
                    : "tile-split-gutter tile-split-gutter-column";
            if (handle.className !== nextClass) {
                handle.className = nextClass;
            }
            const nextOrientation = gutter.axis === "row" ? "vertical" : "horizontal";
            if (handle.getAttribute("aria-orientation") !== nextOrientation) {
                handle.setAttribute("aria-orientation", nextOrientation);
            }
            const nextValueNow = String(Math.round(gutter.ratio * 100));
            if (handle.getAttribute("aria-valuenow") !== nextValueNow) {
                handle.setAttribute("aria-valuenow", nextValueNow);
            }

            if (gutter.axis === "row") {
                const offset = Math.round((hitPx - gutter.width) / 2);
                const leftStyle = `${gutter.x - offset}px`;
                const topStyle = `${gutter.y}px`;
                const widthStyle = `${hitPx}px`;
                const heightStyle = `${gutter.height}px`;
                if (handle.style.left !== leftStyle) handle.style.left = leftStyle;
                if (handle.style.top !== topStyle) handle.style.top = topStyle;
                if (handle.style.width !== widthStyle) handle.style.width = widthStyle;
                if (handle.style.height !== heightStyle) handle.style.height = heightStyle;
            } else {
                const offset = Math.round((hitPx - gutter.height) / 2);
                const leftStyle = `${gutter.x}px`;
                const topStyle = `${gutter.y - offset}px`;
                const widthStyle = `${gutter.width}px`;
                const heightStyle = `${hitPx}px`;
                if (handle.style.left !== leftStyle) handle.style.left = leftStyle;
                if (handle.style.top !== topStyle) handle.style.top = topStyle;
                if (handle.style.width !== widthStyle) handle.style.width = widthStyle;
                if (handle.style.height !== heightStyle) handle.style.height = heightStyle;
            }
        }
        for (const [splitId, entry] of [...mountedGutters.entries()]) {
            if (!activeSplitIds.has(splitId)) {
                entry.element.remove();
                mountedGutters.delete(splitId);
            }
        }
    };

    const reconcile = (stageRect, policy, liveSplitOverride = null) => {
        latestEffectiveMode = policy.effectiveMode;
        const allWindows = store.getAllWindows();
        const aliveById = new Map(allWindows.map((record) => [record.windowId, record]));

        for (const [windowId, shell] of [...mountedShells.entries()]) {
            const nextRecord = aliveById.get(windowId) ?? null;
            if (nextRecord === null || shell.typeId !== nextRecord.typeId) {
                shell.dispose();
                mountedShells.delete(windowId);
            }
        }
        for (const record of allWindows) {
            ensureShellMounted(record);
        }

        const activeWorkspace = store.getActiveWorkspace();
        const activeWorkspaceId = store.getActiveWorkspaceId();
        const activeTree = liveSplitOverride ?? activeWorkspace?.root ?? null;

        if (!activeTree) {
            latestLayout = {
                exceedsStageBounds: false,
                gutters: [],
                leafRects: new Map(),
                requiredSize: { height: 0, width: 0 },
                splitRects: new Map(),
            };
            clearGutters();
            if (activeActionMenu !== null) {
                closeActionMenu(false);
            }
            for (const shell of mountedShells.values()) {
                shell.setHidden(true);
                shell.setFocused(false);
            }
            renderEmptyLaunchpad(activeWorkspaceId);
            emptyLaunchpad.hidden = false;
            return latestLayout;
        }

        emptyLaunchpad.hidden = true;
        const tiledLayout = computeStageLayout(activeTree, stageRect, {
            gapPx: policy.effectiveMode === "tiled" ? policy.gapPx : 6,
            minSizeByWindowId: store.getMinSizeMap(),
            outerGapPx: policy.effectiveMode === "tiled" ? policy.outerGapPx : 6,
        });
        latestLayout = tiledLayout;

        const isMaximized = policy.effectiveMode !== "tiled";
        const focusedWindowId = activeWorkspace?.focusedWindowId ?? null;

        for (const [windowId, shell] of mountedShells.entries()) {
            const record = store.getWindow(windowId);
            if (!record || record.workspaceId !== activeWorkspaceId) {
                shell.setHidden(true);
                shell.setFocused(false);
                continue;
            }
            if (isMaximized) {
                const isTarget = windowId === focusedWindowId;
                shell.setHidden(!isTarget);
                shell.setFocused(isTarget);
                if (isTarget) {
                    shell.applyGeometry(
                        {
                            height: Math.round(stageRect.height),
                            width: Math.round(stageRect.width),
                            x: 0,
                            y: 0,
                        },
                        { headerMode: policy.headerMode, isMaximized: true }
                    );
                }
                continue;
            }

            const rect = tiledLayout.leafRects.get(windowId);
            if (!rect) {
                shell.setHidden(true);
                shell.setFocused(false);
                continue;
            }
            shell.setHidden(false);
            shell.setFocused(windowId === focusedWindowId);
            shell.applyGeometry(rect, {
                headerMode: policy.headerMode,
                isMaximized: false,
            });
        }

        if (activeActionMenuWindowId !== null) {
            const menuRecord = store.getWindow(activeActionMenuWindowId);
            const menuWindowVisible =
                menuRecord !== null &&
                mountedShells.has(activeActionMenuWindowId) &&
                menuRecord.workspaceId === activeWorkspaceId &&
                (isMaximized
                    ? activeActionMenuWindowId === focusedWindowId
                    : tiledLayout.leafRects.has(activeActionMenuWindowId));
            if (!menuWindowVisible) {
                closeActionMenu(false);
            }
        }

        if (isMaximized) {
            clearGutters();
        } else {
            renderGutters(tiledLayout.gutters, policy.gutterHitPx);
        }

        return tiledLayout;
    };

    const setDropPreview = (dropTarget) => {
        if (!dropTarget || !dropTarget.previewRect) {
            dropPreview.hidden = true;
            return;
        }
        const { previewRect } = dropTarget;
        dropPreview.style.left = `${Math.round(previewRect.x)}px`;
        dropPreview.style.top = `${Math.round(previewRect.y)}px`;
        dropPreview.style.width = `${Math.round(previewRect.width)}px`;
        dropPreview.style.height = `${Math.round(previewRect.height)}px`;
        dropPreview.dataset.dropKind = dropTarget.placement === "center" ? "swap" : "split";
        dropPreviewLabel.textContent = formatPreviewLabel(dropTarget);
        dropPreview.hidden = false;
    };

    const resolveWindowAtPoint = (clientX, clientY) => {
        const activeWorkspace = store.getActiveWorkspace();
        if (!activeWorkspace || !activeWorkspace.root) {
            return null;
        }
        const stageClientRect =
            typeof container.getBoundingClientRect === "function"
                ? container.getBoundingClientRect()
                : null;
        if (latestEffectiveMode !== "tiled") {
            return activeWorkspace.focusedWindowId ?? null;
        }
        if (stageClientRect && stageClientRect.width > 0 && stageClientRect.height > 0) {
            const localX = clientX - stageClientRect.left;
            const localY = clientY - stageClientRect.top;
            for (const [windowId, rect] of latestLayout.leafRects.entries()) {
                if (
                    localX >= rect.x &&
                    localX <= rect.x + rect.width &&
                    localY >= rect.y &&
                    localY <= rect.y + rect.height
                ) {
                    return windowId;
                }
            }
        }
        return activeWorkspace.focusedWindowId ?? null;
    };

    return {
        closeActionMenu: () => closeActionMenu(false),
        dispose() {
            closeActionMenu(false);
            clearGutters();
            documentObject.removeEventListener("pointerdown", handleGlobalDismissMenu, true);
            documentObject.removeEventListener("keydown", handleActionMenuKeyDown, true);
            globalObject.removeEventListener?.("blur", handleWindowBlur);
            for (const shell of mountedShells.values()) {
                shell.dispose();
            }
            mountedShells.clear();
        },
        focusFromSandbox(windowId) {
            if (mountedShells.has(windowId)) {
                closeActionMenu(false);
                onFocusWindow(windowId);
            }
        },
        getLatestLayout: () => latestLayout,
        getWindowShell: (windowId) => mountedShells.get(windowId) ?? null,
        isActionMenuOpen: () => activeActionMenu !== null,
        reconcile,
        registerWindowIframe(windowId, iframeElement) {
            if (iframeElement && mountedShells.has(windowId)) {
                iframeToWindowId.set(iframeElement, windowId);
            }
        },
        resolveWindowAtPoint,
        setDropPreview,
    };
}

function createSpan(documentObject, className, text) {
    const span = documentObject.createElement("span");
    span.className = className;
    span.textContent = text;
    return span;
}

function formatPreviewLabel(target) {
    const labels = {
        bottom: "Split bottom",
        center: "Swap windows",
        left: "Split left",
        right: "Split right",
        "root-bottom": "Dock across bottom",
        "root-left": "Dock full left",
        "root-right": "Dock full right",
        "root-top": "Dock across top",
        top: "Split top",
    };
    return labels[target.placement] ?? "Move";
}

function isTypeLaunchable(typeSpec) {
    if (typeof typeSpec.ribbonVisible === "function") {
        try {
            return Boolean(typeSpec.ribbonVisible());
        } catch {
            return false;
        }
    }
    return typeSpec.ribbonVisible !== false;
}
