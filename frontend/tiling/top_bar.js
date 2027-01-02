// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Region B (Top Bar) controller: fixed-expandable Hyprland workspace strip (1..5 -> 9) with
 * drag-drop targets and inline rename, passive active-window icon/title display, frameless OS
 * drag zone, plugin `top_bar` status pills, icon-only workspace layout controls (tiled/maximum
 * toggle, balance split ratios, window header visibility toggle), keyboard shortcuts trigger,
 * theme toggle, and pinned desktop OS window controls.
 */

import { reconcileElementChildren, sortByOrderThenId } from "../shared/dom.js";
import { createShellIcon } from "../shared/icons.js";
import { MAX_WORKSPACES } from "./types.js";

export const RAPID_TITLE_CHANGE_WINDOW_MS = 100;

/**
 * Creates the Region B Top Bar controller bound to static skeleton containers in `index.html`.
 * @param {{ container: HTMLElement, documentObject: Document, nowMs?: (() => number) | null, onBalanceSplits?: () => void, onCycleWindow?: (delta: -1 | 1) => void, onExpandWorkspaces: () => void, onMediaLinkJump?: () => void, onMediaLinkNext?: () => void, onMediaLinkPrevious?: () => void, onMediaLinkStop?: () => void, onMediaLinkToggle?: () => void, onOpenShortcuts: () => void, onRapidTitleChange?: ((detail: { changeKind: "empty_workspace" | "same_window_title_update" | "window_bounceback" | "window_switch" | "workspace_switch", deltaMs: number, isTitleBounceback: boolean, isWindowBounceback: boolean, nextPluginId: string | null, nextTypeId: string | null, nextWindowId: string | null, nextWorkspaceId: number | null, previousPluginId: string | null, previousTrigger: string, previousTypeId: string | null, previousWindowId: string | null, previousWorkspaceId: number | null, priorWindowId: string | null, rapidStreak: number, renderPath: string, sameWindow: boolean, thresholdMs: number, trigger: string }) => void) | null, onRenameWorkspace: (workspaceId: number, currentLabel: string | null) => void, onSwitchWorkspace: (workspaceId: number) => void, onToggleHeaderVisibility: () => void, onToggleMaximizeMode: () => void, onToggleTheme: () => void, onWorkspaceContextMenu?: (workspaceId: number, event: MouseEvent) => void, rapidTitleChangeWindowMs?: number, resolveTitleChangeTrigger?: (() => string) | null, store: TileWorkspaceStore }} options Controller dependencies.
 */
export function createTopBar(options) {
    const {
        container,
        documentObject,
        nowMs = null,
        onBalanceSplits = null,
        onCycleWindow = null,
        onExpandWorkspaces,
        onMediaLinkJump = null,
        onMediaLinkNext = null,
        onMediaLinkPrevious = null,
        onMediaLinkStop = null,
        onMediaLinkToggle = null,
        onOpenShortcuts,
        onRapidTitleChange = null,
        onRenameWorkspace,
        onSwitchWorkspace,
        onToggleHeaderVisibility,
        onToggleMaximizeMode,
        onToggleTheme,
        onWorkspaceContextMenu = null,
        rapidTitleChangeWindowMs = RAPID_TITLE_CHANGE_WINDOW_MS,
        resolveTitleChangeTrigger = null,
        store,
    } = options;

    const rapidThresholdMs =
        typeof rapidTitleChangeWindowMs === "number" &&
        Number.isFinite(rapidTitleChangeWindowMs) &&
        rapidTitleChangeWindowMs > 0
            ? rapidTitleChangeWindowMs
            : RAPID_TITLE_CHANGE_WINDOW_MS;
    const readNowMs = () => {
        if (typeof nowMs === "function") {
            const sample = nowMs();
            if (typeof sample === "number" && Number.isFinite(sample)) {
                return sample;
            }
        }
        return readMonotonicNowMs();
    };

    const workspaceStrip =
        container.querySelector("#tile-workspace-strip") ??
        createChild(documentObject, "div", "tile-workspace-strip");
    const addWorkspaceBtn =
        container.querySelector("#tile-ws-add-btn") ??
        createChild(documentObject, "button", "tile-ws-add-btn");
    const activeWindowIndicator =
        container.querySelector("#tile-active-window-pill") ??
        createChild(documentObject, "div", "tile-active-window-pill");
    const modeToggleBtn =
        container.querySelector("#tile-mode-toggle-btn") ??
        createChild(documentObject, "button", "tile-topbar-icon-btn");
    const balanceBtn =
        container.querySelector("#tile-balance-btn") ??
        createChild(documentObject, "button", "tile-topbar-icon-btn tile-topbar-desktop-only");
    const headerModeBtn =
        container.querySelector("#tile-header-mode-btn") ??
        createChild(documentObject, "button", "tile-topbar-icon-btn tile-topbar-desktop-only");
    const pluginStatusSlot =
        container.querySelector("#topbar-status-slot") ??
        createChild(documentObject, "div", "tile-topbar-status-slot");
    const mediaLinkPill =
        container.querySelector("#tile-media-link-pill") ??
        createChild(documentObject, "div", "tile-media-link-pill");
    const shortcutsBtn =
        container.querySelector("#tile-shortcuts-btn") ??
        createChild(documentObject, "button", "tile-topbar-icon-btn");
    const themeBtn =
        container.querySelector("#tile-theme-btn") ??
        createChild(documentObject, "button", "tile-topbar-icon-btn");
    const windowControls = /** @type {HTMLElement | null} */ (
        container.querySelector("#window-controls")
    );
    const windowMaximizeButton = /** @type {HTMLButtonElement | null} */ (
        container.querySelector("#window-maximize-button")
    );

    const abortController = new AbortController();
    const disposers = [];
    /** @type {Map<number, { countSpan: HTMLSpanElement, element: HTMLButtonElement, isActive: boolean | null, label: string | null, nameSpan: HTMLSpanElement, numSpan: HTMLSpanElement, occupied: boolean | null, title: string, windowCount: number }>} */
    const workspacePills = new Map();

    let activeConnectionRetry = /** @type {(() => void) | null} */ (null);
    let lastAddWorkspaceHidden = /** @type {boolean | null} */ (null);
    let lastConnectionKey = "connected\0";
    let lastHeaderAuto = /** @type {boolean | null} */ (null);
    let lastMediaLinkKey = "hidden";
    let lastModeKey = "";
    let lastShowCustomControls = /** @type {boolean | null} */ (null);
    let lastShowMobileCycle = /** @type {boolean | null} */ (null);
    let lastActiveTitleIcon = "";
    let lastActiveTitleText = "";
    let activeTitleMounted = false;
    let hasCommittedTitle = false;
    let lastTitleChangeAtMs = /** @type {number | null} */ (null);
    let lastTitleChangeTrigger = "";
    let lastTitlePluginId = /** @type {string | null} */ (null);
    let lastTitleTypeId = /** @type {string | null} */ (null);
    let lastTitleWindowId = /** @type {string | null} */ (null);
    let lastTitleWorkspaceId = /** @type {number | null} */ (null);
    let priorTitleText = "";
    let priorTitleWindowId = /** @type {string | null} */ (null);
    let rapidTitleStreak = 0;
    let lastThemeIcon = "";
    let lastWindowMaximized = /** @type {boolean | null} */ (null);

    const activeWindowIconHost = createSpan(documentObject, "tile-active-window-icon", "");
    activeWindowIconHost.style.display = "inline-flex";
    activeWindowIconHost.style.alignItems = "center";
    activeWindowIconHost.setAttribute("aria-hidden", "true");
    const activeWindowTitleSpan = createSpan(documentObject, "tile-active-window-title", "");

    const prevWindowBtn = createCycleButton(documentObject, -1, "Previous window", "arrow-left");
    const nextWindowBtn = createCycleButton(documentObject, 1, "Next window", "arrow-right");
    const centerCluster =
        container.querySelector(".tile-topbar-center") ??
        activeWindowIndicator.parentNode ??
        container;
    if (activeWindowIndicator.parentNode === centerCluster) {
        insertChildBefore(centerCluster, prevWindowBtn, activeWindowIndicator);
        const centerChildren = Array.from(centerCluster.childNodes ?? []);
        const indicatorIndex = centerChildren.indexOf(activeWindowIndicator);
        const afterIndicator =
            indicatorIndex >= 0 ? (centerChildren[indicatorIndex + 1] ?? null) : null;
        insertChildBefore(centerCluster, nextWindowBtn, afterIndicator);
    } else {
        centerCluster.append(prevWindowBtn, nextWindowBtn);
    }

    const connectionPill = documentObject.createElement("button");
    connectionPill.type = "button";
    connectionPill.className = "tile-connection-pill";
    connectionPill.dataset.state = "connected";
    connectionPill.hidden = true;
    connectionPill.setAttribute("role", "status");
    connectionPill.setAttribute("aria-live", "polite");
    const rightCluster =
        container.querySelector(".tile-topbar-right") ??
        modeToggleBtn.parentNode ??
        shortcutsBtn.parentNode ??
        themeBtn.parentNode ??
        container;
    const firstIconGroup = rightCluster.querySelector?.(".tile-topbar-icon-group") ?? null;
    const rightAnchor =
        firstIconGroup?.parentNode === rightCluster
            ? firstIconGroup
            : modeToggleBtn.parentNode === rightCluster
              ? modeToggleBtn
              : balanceBtn.parentNode === rightCluster
                ? balanceBtn
                : headerModeBtn.parentNode === rightCluster
                  ? headerModeBtn
                  : shortcutsBtn.parentNode === rightCluster
                    ? shortcutsBtn
                    : themeBtn.parentNode === rightCluster
                      ? themeBtn
                      : null;
    insertChildBefore(rightCluster, connectionPill, rightAnchor);

    mediaLinkPill.hidden = true;
    mediaLinkPill.setAttribute("role", "region");
    mediaLinkPill.setAttribute("aria-label", "Active media playback");
    if (!mediaLinkPill.parentNode) {
        const mediaAnchor =
            pluginStatusSlot.parentNode === rightCluster ? pluginStatusSlot : rightAnchor;
        insertChildBefore(rightCluster, mediaLinkPill, mediaAnchor);
    }

    const mediaJumpBtn = documentObject.createElement("button");
    mediaJumpBtn.type = "button";
    mediaJumpBtn.className = "tile-media-link-jump";
    mediaJumpBtn.setAttribute("data-media-action", "jump");
    const mediaKindIconHost = documentObject.createElement("span");
    mediaKindIconHost.className = "tile-media-link-icon";
    const mediaTitleSpan = createSpan(documentObject, "tile-media-link-title", "");
    mediaJumpBtn.append(mediaKindIconHost, mediaTitleSpan);

    const mediaControlsGroup = documentObject.createElement("div");
    mediaControlsGroup.className = "tile-media-link-controls";
    const mediaPrevBtn = createMediaLinkButton(
        documentObject,
        "previous",
        "Previous media",
        "skip-back"
    );
    const mediaToggleBtn = createMediaLinkButton(
        documentObject,
        "toggle",
        "Play or pause media",
        "pause"
    );
    mediaToggleBtn.classList.add("tile-media-link-play-btn");
    const mediaNextBtn = createMediaLinkButton(
        documentObject,
        "next",
        "Next media",
        "skip-forward"
    );
    const mediaStopBtn = createMediaLinkButton(
        documentObject,
        "stop",
        "Stop and dismiss media",
        "stop"
    );
    mediaControlsGroup.append(mediaPrevBtn, mediaToggleBtn, mediaNextBtn, mediaStopBtn);
    mediaLinkPill.replaceChildren(mediaJumpBtn, mediaControlsGroup);

    const bind = (target, eventName, handler) => {
        if (!target || typeof target.addEventListener !== "function") {
            return;
        }
        target.addEventListener(eventName, handler);
        disposers.push(() => target.removeEventListener(eventName, handler));
    };

    if (addWorkspaceBtn.childNodes.length === 0) {
        addWorkspaceBtn.appendChild(createShellIcon(documentObject, "plus", "ui-icon-xs"));
    }
    if (balanceBtn.childNodes.length === 0) {
        balanceBtn.appendChild(createShellIcon(documentObject, "balance", "ui-icon-xs"));
    }
    if (shortcutsBtn.childNodes.length === 0) {
        shortcutsBtn.appendChild(createShellIcon(documentObject, "keyboard", "ui-icon-xs"));
    }

    bind(addWorkspaceBtn, "click", onExpandWorkspaces);
    bind(prevWindowBtn, "click", () => onCycleWindow?.(-1));
    bind(nextWindowBtn, "click", () => onCycleWindow?.(1));
    bind(connectionPill, "click", () => activeConnectionRetry?.());
    bind(mediaJumpBtn, "click", () => onMediaLinkJump?.());
    bind(mediaPrevBtn, "click", () => onMediaLinkPrevious?.());
    bind(mediaToggleBtn, "click", () => onMediaLinkToggle?.());
    bind(mediaNextBtn, "click", () => onMediaLinkNext?.());
    bind(mediaStopBtn, "click", () => onMediaLinkStop?.());
    bind(modeToggleBtn, "click", onToggleMaximizeMode);
    bind(balanceBtn, "click", () => onBalanceSplits?.());
    bind(headerModeBtn, "click", onToggleHeaderVisibility);
    bind(shortcutsBtn, "click", onOpenShortcuts);
    bind(themeBtn, "click", onToggleTheme);

    const getOrCreateWorkspacePill = (workspaceId) => {
        let entry = workspacePills.get(workspaceId);
        if (entry) {
            return entry;
        }
        const pill = documentObject.createElement("button");
        pill.type = "button";
        pill.className = "tile-ws-pill";
        pill.dataset.workspaceId = String(workspaceId);
        pill.dataset.workspaceDropTarget = String(workspaceId);
        pill.setAttribute("role", "tab");

        const numSpan = createSpan(documentObject, "tile-ws-num", String(workspaceId));
        const nameSpan = createSpan(documentObject, "tile-ws-name", "");
        const countSpan = createSpan(documentObject, "tile-ws-count", "");
        pill.appendChild(numSpan);

        pill.addEventListener("click", () => onSwitchWorkspace(workspaceId), {
            signal: abortController.signal,
        });
        pill.addEventListener(
            "dblclick",
            () => onRenameWorkspace(workspaceId, store.getWorkspace(workspaceId)?.label ?? null),
            { signal: abortController.signal }
        );
        pill.addEventListener(
            "contextmenu",
            (event) => {
                if (typeof onWorkspaceContextMenu === "function") {
                    event.preventDefault();
                    onWorkspaceContextMenu(workspaceId, event);
                }
            },
            { signal: abortController.signal }
        );

        entry = {
            countSpan,
            element: pill,
            isActive: null,
            label: null,
            nameSpan,
            numSpan,
            occupied: null,
            title: "",
            windowCount: 0,
        };
        workspacePills.set(workspaceId, entry);
        return entry;
    };

    const renderStatusItems = (topBarItems) => {
        const sorted = sortByOrderThenId(Array.isArray(topBarItems) ? topBarItems : []);
        /** @type {Array<HTMLElement>} */
        const desiredContainers = [];
        for (const item of sorted) {
            if (item?.container) {
                desiredContainers.push(item.container);
            }
        }
        reconcileElementChildren(pluginStatusSlot, desiredContainers);
        const shouldHide = desiredContainers.length === 0;
        if (pluginStatusSlot.hidden !== shouldHide) {
            pluginStatusSlot.hidden = shouldHide;
        }
    };

    const syncWindowControls = (windowState) => {
        const showCustomControls = Boolean(
            windowState?.available && windowState?.frameMode === "custom"
        );
        if (windowControls && lastShowCustomControls !== showCustomControls) {
            windowControls.hidden = !showCustomControls;
            lastShowCustomControls = showCustomControls;
        }
        if (windowMaximizeButton) {
            const maximized = Boolean(windowState?.maximized);
            if (lastWindowMaximized !== maximized) {
                windowMaximizeButton.setAttribute(
                    "aria-label",
                    maximized ? "Restore window" : "Maximize window"
                );
                windowMaximizeButton.setAttribute("title", maximized ? "Restore" : "Maximize");
                windowMaximizeButton.replaceChildren(
                    createShellIcon(
                        documentObject,
                        maximized ? "window-restore" : "window-maximize",
                        "ui-icon-xs"
                    )
                );
                lastWindowMaximized = maximized;
            }
        }
    };

    /**
     * Synchronizes the Top Bar active-window icon and title, notifying `onRapidTitleChange` when
     * the committed title text changes again within `rapidThresholdMs`.
     * @param {TileWindowRecord | null | undefined} focusedRecord Currently focused window record.
     * @param {{ renderPath?: string } | null} [syncMeta] Optional render path metadata.
     */
    const syncActiveWindowFocus = (focusedRecord, syncMeta = null) => {
        const activeTitleIcon = focusedRecord ? focusedRecord.icon : "grid";
        const activeTitleText = focusedRecord ? focusedRecord.title : "Empty workspace";
        const nextWindowId = typeof focusedRecord?.windowId === "string" ? focusedRecord.windowId : null;
        const nextPluginId = typeof focusedRecord?.pluginId === "string" ? focusedRecord.pluginId : null;
        const nextTypeId = typeof focusedRecord?.typeId === "string" ? focusedRecord.typeId : null;
        const recordWorkspaceId = focusedRecord?.workspaceId;
        const nextWorkspaceId =
            typeof recordWorkspaceId === "number" && Number.isSafeInteger(recordWorkspaceId)
                ? recordWorkspaceId
                : store.getActiveWorkspaceId();

        if (!activeTitleMounted) {
            activeTitleMounted = true;
            activeWindowIndicator.replaceChildren(activeWindowIconHost, activeWindowTitleSpan);
        }
        if (activeTitleIcon !== lastActiveTitleIcon) {
            lastActiveTitleIcon = activeTitleIcon;
            activeWindowIconHost.replaceChildren(
                createShellIcon(documentObject, activeTitleIcon, "ui-icon-xs")
            );
        }
        if (!hasCommittedTitle) {
            hasCommittedTitle = true;
            lastActiveTitleText = activeTitleText;
            lastTitleWindowId = nextWindowId;
            lastTitlePluginId = nextPluginId;
            lastTitleTypeId = nextTypeId;
            lastTitleWorkspaceId = nextWorkspaceId;
            activeWindowTitleSpan.textContent = activeTitleText;
            return;
        }
        if (activeTitleText === lastActiveTitleText) {
            lastTitleWindowId = nextWindowId;
            lastTitlePluginId = nextPluginId;
            lastTitleTypeId = nextTypeId;
            lastTitleWorkspaceId = nextWorkspaceId;
            return;
        }

        const now = readNowMs();
        const deltaMs =
            lastTitleChangeAtMs === null
                ? -1
                : Math.max(0, Math.round((now - lastTitleChangeAtMs) * 100) / 100);
        const currentTrigger =
            typeof resolveTitleChangeTrigger === "function"
                ? resolveTitleChangeTrigger()
                : "direct";
        const previousTitleText = lastActiveTitleText;
        const previousTrigger = lastTitleChangeTrigger;
        const previousWindowId = lastTitleWindowId;
        const previousPluginId = lastTitlePluginId;
        const previousTypeId = lastTitleTypeId;
        const previousWorkspaceId = lastTitleWorkspaceId;
        const priorWindowId = priorTitleWindowId;
        const isTitleBounceback = priorTitleText.length > 0 && activeTitleText === priorTitleText;
        const isWindowBounceback = nextWindowId !== null && nextWindowId === priorWindowId;
        const sameWindow = nextWindowId !== null && nextWindowId === previousWindowId;

        activeWindowTitleSpan.textContent = activeTitleText;
        priorTitleText = previousTitleText;
        priorTitleWindowId = previousWindowId;
        lastActiveTitleText = activeTitleText;
        lastTitleChangeAtMs = now;
        lastTitleChangeTrigger = currentTrigger;
        lastTitleWindowId = nextWindowId;
        lastTitlePluginId = nextPluginId;
        lastTitleTypeId = nextTypeId;
        lastTitleWorkspaceId = nextWorkspaceId;

        if (deltaMs >= 0 && deltaMs <= rapidThresholdMs) {
            rapidTitleStreak += 1;
            const changeKind = classifyRapidTitleChangeKind(
                previousWindowId,
                nextWindowId,
                sameWindow,
                isWindowBounceback,
                previousWorkspaceId,
                nextWorkspaceId
            );
            if (typeof onRapidTitleChange === "function") {
                try {
                    onRapidTitleChange({
                        changeKind,
                        deltaMs,
                        isTitleBounceback,
                        isWindowBounceback,
                        nextPluginId,
                        nextTypeId,
                        nextWindowId,
                        nextWorkspaceId,
                        previousPluginId,
                        previousTrigger,
                        previousTypeId,
                        previousWindowId,
                        previousWorkspaceId,
                        priorWindowId,
                        rapidStreak: rapidTitleStreak,
                        renderPath:
                            typeof syncMeta?.renderPath === "string" ? syncMeta.renderPath : "direct",
                        sameWindow,
                        thresholdMs: rapidThresholdMs,
                        trigger: currentTrigger,
                    });
                } catch {
                    // Isolate rapid title change diagnostics from Top Bar rendering.
                }
            }
            return;
        }
        rapidTitleStreak = 0;
    };

    const render = (renderContext) => {
        const { policy, renderPath, theme, topBarItems, windowState } = renderContext;
        const activeWorkspaceId = store.getActiveWorkspaceId();
        const visibleCount = store.getVisibleWorkspaceCount();

        /** @type {Map<number, number>} */
        const windowCountsByWorkspace = new Map();
        for (const record of store.getAllWindows()) {
            windowCountsByWorkspace.set(
                record.workspaceId,
                (windowCountsByWorkspace.get(record.workspaceId) ?? 0) + 1
            );
        }

        /** @type {Array<HTMLButtonElement>} */
        const visiblePillElements = [];
        for (let id = 1; id <= visibleCount; id += 1) {
            const workspace = store.getWorkspace(id);
            const windowCount = windowCountsByWorkspace.get(id) ?? 0;
            const isActive = id === activeWorkspaceId;
            const occupied = windowCount > 0;
            const label = workspace?.label ?? null;
            const title = label
                ? `Workspace ${id}: ${label} (Alt+${id}; double-click to rename)`
                : `Workspace ${id} (Alt+${id}; double-click to rename)`;

            const entry = getOrCreateWorkspacePill(id);
            if (entry.occupied !== occupied) {
                entry.element.dataset.occupied = occupied ? "true" : "false";
                entry.occupied = occupied;
            }
            if (entry.isActive !== isActive) {
                entry.element.setAttribute("aria-selected", String(isActive));
                entry.isActive = isActive;
            }
            if (entry.title !== title) {
                entry.element.title = title;
                entry.title = title;
            }

            const hadLabel = Boolean(entry.label);
            const hasLabel = Boolean(label);
            const hadCount = entry.windowCount > 0;
            const hasCount = windowCount > 0;
            if (entry.label !== label) {
                entry.nameSpan.textContent = label ?? "";
                entry.label = label;
            }
            if (entry.windowCount !== windowCount) {
                entry.countSpan.textContent = hasCount ? String(windowCount) : "";
                entry.windowCount = windowCount;
            }
            if (hadLabel !== hasLabel || hadCount !== hasCount) {
                /** @type {Array<HTMLElement>} */
                const desiredChildren = [entry.numSpan];
                if (hasLabel) {
                    desiredChildren.push(entry.nameSpan);
                }
                if (hasCount) {
                    desiredChildren.push(entry.countSpan);
                }
                reconcileElementChildren(entry.element, desiredChildren);
            }
            visiblePillElements.push(entry.element);
        }
        reconcileElementChildren(workspaceStrip, visiblePillElements);

        const nextAddWorkspaceHidden = visibleCount >= MAX_WORKSPACES;
        if (lastAddWorkspaceHidden !== nextAddWorkspaceHidden) {
            addWorkspaceBtn.hidden = nextAddWorkspaceHidden;
            lastAddWorkspaceHidden = nextAddWorkspaceHidden;
        }

        const activeWorkspace = store.getActiveWorkspace();
        const openWindows = store.getWorkspaceWindows(activeWorkspaceId);
        const focusedRecord = activeWorkspace?.focusedWindowId
            ? store.getWindow(activeWorkspace.focusedWindowId)
            : null;
        syncActiveWindowFocus(focusedRecord, {
            renderPath: typeof renderPath === "string" ? renderPath : "render",
        });

        const isMaximized = policy.effectiveMode !== "tiled";
        const showMobileCycle = openWindows.length > 1 && isMaximized;
        if (lastShowMobileCycle !== showMobileCycle) {
            prevWindowBtn.hidden = !showMobileCycle;
            nextWindowBtn.hidden = !showMobileCycle;
            lastShowMobileCycle = showMobileCycle;
        }
        const isAutoMax = policy.effectiveMode === "maximized-auto";
        const modeKey = `${isMaximized ? "1" : "0"}\0${isAutoMax ? "1" : "0"}`;
        if (modeKey !== lastModeKey) {
            modeToggleBtn.setAttribute("aria-pressed", String(isMaximized));
            modeToggleBtn.dataset.autoMax = isAutoMax ? "true" : "false";
            modeToggleBtn.replaceChildren(
                createShellIcon(documentObject, isMaximized ? "maximize" : "grid", "ui-icon-xs")
            );
            lastModeKey = modeKey;
        }

        const headerAuto = store.getHeaderVisibility() === "auto";
        if (headerAuto !== lastHeaderAuto) {
            headerModeBtn.setAttribute("aria-pressed", String(headerAuto));
            headerModeBtn.dataset.headerMode = headerAuto ? "auto" : "pinned";
            headerModeBtn.replaceChildren(
                createShellIcon(documentObject, headerAuto ? "eye-off" : "eye", "ui-icon-xs")
            );
            lastHeaderAuto = headerAuto;
        }

        const themeIcon = theme === "light" ? "moon" : "sun";
        if (themeIcon !== lastThemeIcon) {
            themeBtn.replaceChildren(createShellIcon(documentObject, themeIcon, "ui-icon-xs"));
            lastThemeIcon = themeIcon;
        }

        if (topBarItems !== undefined) {
            renderStatusItems(topBarItems);
        }
        if (windowState !== undefined) {
            syncWindowControls(windowState);
        }
    };

    const setConnectionState = (state, onRetry = null) => {
        const normalized =
            state === "reconnecting" || state === "disconnected" ? state : "connected";
        activeConnectionRetry = typeof onRetry === "function" ? onRetry : null;
        if (normalized === "connected") {
            if (lastConnectionKey !== "connected\0") {
                connectionPill.hidden = true;
                connectionPill.dataset.state = "connected";
                connectionPill.title = "";
                connectionPill.setAttribute("aria-label", "");
                lastConnectionKey = "connected\0";
            }
            return;
        }
        const label = normalized === "reconnecting" ? "Reconnecting..." : "Disconnected";
        const titleText = activeConnectionRetry ? `${label} Click to retry` : label;
        const nextKey = `${normalized}\0${titleText}`;
        if (nextKey !== lastConnectionKey) {
            connectionPill.dataset.state = normalized;
            connectionPill.hidden = false;
            connectionPill.title = titleText;
            connectionPill.setAttribute("aria-label", titleText);
            connectionPill.replaceChildren(
                createShellIcon(documentObject, "refresh", "ui-icon-xs"),
                createSpan(documentObject, "tile-connection-pill-label", label)
            );
            lastConnectionKey = nextKey;
        }
    };

    const setMediaLinkState = (snapshot) => {
        if (!snapshot || typeof snapshot !== "object") {
            if (lastMediaLinkKey !== "hidden") {
                mediaLinkPill.hidden = true;
                mediaLinkPill.dataset.playing = "false";
                mediaLinkPill.dataset.kind = "";
                lastMediaLinkKey = "hidden";
            }
            return;
        }
        const kind = snapshot.kind === "video" ? "video" : "audio";
        const playing = Boolean(snapshot.playing);
        const title =
            typeof snapshot.title === "string" && snapshot.title.length > 0
                ? snapshot.title
                : "Untitled media";
        const subtitle = typeof snapshot.subtitle === "string" ? snapshot.subtitle : "";
        const canPrevious = Boolean(snapshot.canPrevious);
        const canNext = Boolean(snapshot.canNext);
        const workspaceId = Number.isSafeInteger(snapshot.workspaceId) ? snapshot.workspaceId : null;
        const nextKey = `${kind}\0${playing ? "1" : "0"}\0${title}\0${subtitle}\0${canPrevious ? "1" : "0"}\0${canNext ? "1" : "0"}\0${workspaceId ?? ""}`;
        if (nextKey === lastMediaLinkKey) {
            return;
        }
        lastMediaLinkKey = nextKey;

        mediaLinkPill.hidden = false;
        mediaLinkPill.dataset.playing = playing ? "true" : "false";
        mediaLinkPill.dataset.kind = kind;
        mediaKindIconHost.replaceChildren(
            createShellIcon(documentObject, kind === "video" ? "video" : "music", "ui-icon-xs")
        );
        mediaTitleSpan.textContent = title;
        const jumpTooltip =
            workspaceId !== null
                ? `Jump to ${title} (Workspace ${workspaceId})`
                : `Jump to ${title}`;
        mediaJumpBtn.title = jumpTooltip;
        mediaJumpBtn.setAttribute("aria-label", jumpTooltip);

        mediaPrevBtn.hidden = !canPrevious;
        mediaPrevBtn.disabled = !canPrevious;
        mediaNextBtn.hidden = !canNext;
        mediaNextBtn.disabled = !canNext;

        const toggleLabel = playing ? "Pause media" : "Play media";
        mediaToggleBtn.title = toggleLabel;
        mediaToggleBtn.setAttribute("aria-label", toggleLabel);
        mediaToggleBtn.setAttribute("aria-pressed", String(playing));
        mediaToggleBtn.replaceChildren(
            createShellIcon(documentObject, playing ? "pause" : "play", "ui-icon-xs")
        );
    };

    return {
        dispose() {
            abortController.abort();
            activeConnectionRetry = null;
            hasCommittedTitle = false;
            lastActiveTitleIcon = "";
            lastActiveTitleText = "";
            lastTitleChangeAtMs = null;
            lastTitleChangeTrigger = "";
            lastTitlePluginId = null;
            lastTitleTypeId = null;
            lastTitleWindowId = null;
            lastTitleWorkspaceId = null;
            priorTitleText = "";
            priorTitleWindowId = null;
            rapidTitleStreak = 0;
            workspacePills.clear();
            for (const dispose of disposers) {
                dispose();
            }
            disposers.length = 0;
            prevWindowBtn.remove();
            nextWindowBtn.remove();
            connectionPill.remove();
            mediaLinkPill.hidden = true;
            mediaLinkPill.replaceChildren();
        },
        render,
        renderStatusItems,
        setConnectionState,
        setMediaLinkState,
        syncActiveWindowFocus,
        syncWindowControls,
    };
}

/**
 * Classifies a rapid Top Bar title transition into a privacy-safe category.
 * @param {string | null} previousWindowId Window ID before the transition.
 * @param {string | null} nextWindowId Window ID after the transition.
 * @param {boolean} sameWindow True when the title changed within the same window.
 * @param {boolean} isWindowBounceback True when focus returned to the prior window ID.
 * @param {number | null} previousWorkspaceId Workspace ID before the transition.
 * @param {number | null} nextWorkspaceId Workspace ID after the transition.
 * @returns {"empty_workspace" | "same_window_title_update" | "window_bounceback" | "window_switch" | "workspace_switch"}
 */
function classifyRapidTitleChangeKind(
    previousWindowId,
    nextWindowId,
    sameWindow,
    isWindowBounceback,
    previousWorkspaceId,
    nextWorkspaceId
) {
    if (nextWindowId === null || previousWindowId === null) {
        return "empty_workspace";
    }
    if (sameWindow) {
        return "same_window_title_update";
    }
    if (isWindowBounceback) {
        return "window_bounceback";
    }
    if (previousWorkspaceId !== nextWorkspaceId) {
        return "workspace_switch";
    }
    return "window_switch";
}

function createChild(documentObject, tagName, className) {
    const node = documentObject.createElement(tagName);
    node.className = className;
    return node;
}

function createCycleButton(documentObject, direction, label, iconName) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = "tile-mobile-cycle-btn";
    button.dataset.cycleDirection = String(direction);
    button.title = label;
    button.setAttribute("aria-label", label);
    button.hidden = true;
    button.appendChild(createShellIcon(documentObject, iconName, "ui-icon-xs"));
    return button;
}

function createMediaLinkButton(documentObject, action, label, iconName) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = "tile-media-link-btn";
    button.setAttribute("data-media-action", action);
    button.title = label;
    button.setAttribute("aria-label", label);
    button.appendChild(createShellIcon(documentObject, iconName, "ui-icon-xs"));
    return button;
}

function createSpan(documentObject, className, text) {
    const span = documentObject.createElement("span");
    span.className = className;
    span.textContent = text;
    return span;
}

function insertChildBefore(parent, node, referenceNode) {
    if (!parent) {
        return;
    }
    if (referenceNode && referenceNode.parentNode === parent) {
        if (typeof parent.insertBefore === "function") {
            parent.insertBefore(node, referenceNode);
            return;
        }
        const siblings = [...(parent.childNodes ?? [])];
        const refIndex = siblings.indexOf(referenceNode);
        if (refIndex >= 0) {
            siblings.splice(refIndex, 0, node);
            parent.replaceChildren(...siblings);
            return;
        }
    }
    parent.appendChild(node);
}

function readMonotonicNowMs() {
    if (typeof globalThis.performance?.now === "function") {
        return globalThis.performance.now();
    }
    return Date.now();
}
