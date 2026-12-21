// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Domain-agnostic dual-pane split and tab workspace state manager compatible with Stratomicon's
 * pane-aware `ShellTabsState`, vertical split lifecycle, per-tab plugin state, and bounded
 * per-tab navigation history.
 */

const DEFAULT_HISTORY_LIMIT = 64;
const DEFAULT_LOCATION_KIND = "default";
const DEFAULT_TAB_ID_PREFIX = "skit-tab";
const DEFAULT_TAB_LIMIT = 32;
const DEFAULT_TAB_TITLE = "Tab";
const MAX_ALLOWED_HISTORY = 256;
const MAX_ALLOWED_TABS_PER_PANE = 64;

/** @type {WeakMap<UiSplitWorkspaceState, WorkspaceRuntimeConfig>} */
const WORKSPACE_CONFIGS = new WeakMap();

/**
 * Activates `tabId` inside `paneId` and sets `focusedPaneId` to `paneId`.
 * @param {UiSplitWorkspaceState} workspace Mutable workspace state.
 * @param {ViewportPaneId} paneId Target pane identifier.
 * @param {string} tabId Target tab identifier.
 * @returns {boolean}
 */
export function activateTab(workspace, paneId, tabId) {
    const pane = getPane(workspace, paneId);
    if (!pane || !pane.tabs.some((tab) => tab.id === tabId)) {
        return false;
    }
    pane.activeTabId = tabId;
    workspace.focusedPaneId = paneId;
    return true;
}

/**
 * Builds the pane-aware `ShellTabsState` object expected by `shell.setTabsState(...)`.
 * @param {UiSplitWorkspaceState} workspace Workspace state.
 * @param {UiSplitWorkspaceTabCallbacks} callbacks Shell tab interaction handlers and optional mapper.
 * @returns {ShellTabsState}
 */
export function buildShellTabsPayload(workspace, callbacks) {
    const config = getWorkspaceConfig(workspace);
    const fallbackTitle =
        typeof callbacks?.defaultTitle === "string" && callbacks.defaultTitle.length > 0
            ? callbacks.defaultTitle
            : config.defaultTitle;
    const mapTab = typeof callbacks?.mapTab === "function" ? callbacks.mapTab : null;

    const mapPane = (paneId, paneState) => ({
        activeTabId: paneState.activeTabId,
        tabs: paneState.tabs.map((tab) => buildSingleShellTabEntry(tab, paneId, fallbackTitle, mapTab)),
    });

    return {
        onActivate: callbacks.onActivate,
        onClose: callbacks.onClose,
        onContextMenu: callbacks.onContextMenu,
        onMoveTab: callbacks.onMoveTab,
        onNewTab: callbacks.onNewTab,
        panes: {
            left: mapPane("left", workspace.panes.left),
            right: workspace.split ? mapPane("right", workspace.panes.right) : null,
        },
    };
}

/**
 * Returns true when `tab` has a previous entry in its navigation history stack.
 * @param {UiWorkspaceTab | null | undefined} tab Tab entry.
 * @returns {boolean}
 */
export function canGoBack(tab) {
    return Boolean(tab && tab.historyIndex > 0);
}

/**
 * Returns true when `tab` has a forward entry in its navigation history stack.
 * @param {UiWorkspaceTab | null | undefined} tab Tab entry.
 * @returns {boolean}
 */
export function canGoForward(tab) {
    return Boolean(tab && tab.historyIndex >= 0 && tab.historyIndex < tab.history.length - 1);
}

/**
 * Closes every tab in `paneId` except `keepTabId` without affecting the sibling split pane.
 * @param {UiSplitWorkspaceState} workspace Mutable workspace state.
 * @param {ViewportPaneId} paneId Owning pane identifier.
 * @param {string} keepTabId Tab identifier to preserve.
 * @returns {boolean}
 */
export function closeOtherTabs(workspace, paneId, keepTabId) {
    const pane = getPane(workspace, paneId);
    if (!pane) {
        return false;
    }
    const target = pane.tabs.find((tab) => tab.id === keepTabId);
    if (!target) {
        return false;
    }
    pane.tabs = [target];
    pane.activeTabId = target.id;
    return true;
}

/**
 * Closes the secondary split pane, optionally promoting the right pane's tabs into left.
 * @param {UiSplitWorkspaceState} workspace Mutable workspace state.
 * @param {ViewportPaneId} [keepPaneId] Pane to preserve as the remaining left pane (`"left"` default).
 * @returns {boolean}
 */
export function closeSplit(workspace, keepPaneId = "left") {
    if (!workspace.split) {
        return false;
    }
    if (keepPaneId === "right" && workspace.panes.right.tabs.length > 0) {
        workspace.panes.left.tabs = [...workspace.panes.right.tabs];
        workspace.panes.left.activeTabId = workspace.panes.right.activeTabId;
    }
    workspace.panes.right.tabs = [];
    workspace.panes.right.activeTabId = null;
    workspace.split = false;
    workspace.focusedPaneId = "left";
    return true;
}

/**
 * Closes a single tab in `paneId`, collapsing split panes cleanly or reopening a default tab when empty.
 * @param {UiSplitWorkspaceState} workspace Mutable workspace state.
 * @param {ViewportPaneId} paneId Owning pane identifier.
 * @param {string} tabId Tab identifier to close.
 * @param {UiWorkspaceLocationInput} [fallbackLocation] Replacement location if the final unsplit tab closes.
 * @returns {{ closed: boolean, splitChanged: boolean }}
 */
export function closeTab(workspace, paneId, tabId, fallbackLocation) {
    const pane = getPane(workspace, paneId);
    if (!pane) {
        return { closed: false, splitChanged: false };
    }
    const tabIndex = pane.tabs.findIndex((tab) => tab.id === tabId);
    if (tabIndex < 0) {
        return { closed: false, splitChanged: false };
    }
    pane.tabs.splice(tabIndex, 1);

    if (pane.tabs.length > 0) {
        if (pane.activeTabId === tabId) {
            const nextIndex = Math.min(tabIndex, pane.tabs.length - 1);
            pane.activeTabId = pane.tabs[nextIndex].id;
        }
        return { closed: true, splitChanged: false };
    }

    if (workspace.split) {
        const keepPane = paneId === "left" ? "right" : "left";
        closeSplit(workspace, keepPane);
        return { closed: true, splitChanged: true };
    }

    const config = getWorkspaceConfig(workspace);
    const replacement = cloneLocation(fallbackLocation ?? workspace.defaultLocation, config);
    const freshTab = createTabRecord(workspace, replacement, config);
    pane.tabs.push(freshTab);
    pane.activeTabId = freshTab.id;
    return { closed: true, splitChanged: false };
}

/**
 * Creates a monomorphic, domain-agnostic dual-pane workspace state seeded with one initial left tab.
 * @param {UiWorkspaceLocationInput} initialLocation Default location opened in the first tab.
 * @param {UiSplitWorkspaceOptions | null} [options] Optional workspace limits and plugin state hooks.
 * @returns {UiSplitWorkspaceState}
 */
export function createSplitWorkspace(initialLocation, options = {}) {
    const config = normalizeWorkspaceConfig(options);
    const normalizedDefault = cloneLocation(initialLocation, config);
    /** @type {UiSplitWorkspaceState} */
    const workspace = {
        defaultLocation: normalizedDefault,
        focusedPaneId: "left",
        nextTabNumber: 1,
        panes: {
            left: { activeTabId: null, tabs: [] },
            right: { activeTabId: null, tabs: [] },
        },
        split: false,
        tabIdPrefix: config.tabIdPrefix,
    };
    WORKSPACE_CONFIGS.set(workspace, config);
    const firstTab = createTabRecord(workspace, normalizedDefault, config);
    workspace.panes.left.tabs.push(firstTab);
    workspace.panes.left.activeTabId = firstTab.id;
    return workspace;
}

/**
 * Returns the active tab inside `paneId`, or `null` if none exists.
 * @param {UiSplitWorkspaceState} workspace Workspace state.
 * @param {ViewportPaneId} paneId Target pane identifier.
 * @returns {UiWorkspaceTab | null}
 */
export function getActiveTab(workspace, paneId) {
    const pane = getPane(workspace, paneId);
    if (!pane || pane.tabs.length === 0) {
        return null;
    }
    return pane.tabs.find((tab) => tab.id === pane.activeTabId) ?? pane.tabs[0] ?? null;
}

/**
 * Returns the plugin-defined per-history-entry state for the active entry of `paneId`, or `null`.
 * @param {UiSplitWorkspaceState} workspace Workspace state.
 * @param {ViewportPaneId} paneId Target pane identifier.
 * @returns {unknown}
 */
export function getHistoryState(workspace, paneId) {
    const tab = getActiveTab(workspace, paneId);
    if (!tab || tab.historyIndex < 0 || tab.historyIndex >= tab.historyStates.length) {
        return null;
    }
    return tab.historyStates[tab.historyIndex] ?? null;
}

/**
 * Returns the opposite split pane identifier (`"right"` for `"left"`, `"left"` for `"right"`).
 * @param {ViewportPaneId} paneId Current pane identifier.
 * @returns {ViewportPaneId}
 */
export function getOppositePaneId(paneId) {
    return paneId === "left" ? "right" : "left";
}

/**
 * Returns the tab list state for `paneId`.
 * @param {UiSplitWorkspaceState} workspace Workspace state.
 * @param {ViewportPaneId} paneId Target pane identifier.
 * @returns {UiWorkspacePaneTabState | null}
 */
export function getPane(workspace, paneId) {
    if (paneId === "left") {
        return workspace.panes.left;
    }
    if (paneId === "right") {
        return workspace.panes.right;
    }
    return null;
}

/**
 * Navigates the active tab of `paneId` one step backward in its history stack.
 * @param {UiSplitWorkspaceState} workspace Mutable workspace state.
 * @param {ViewportPaneId} paneId Target pane identifier.
 * @returns {boolean}
 */
export function goBack(workspace, paneId) {
    const tab = getActiveTab(workspace, paneId);
    if (!canGoBack(tab)) {
        return false;
    }
    const config = getWorkspaceConfig(workspace);
    tab.historyIndex -= 1;
    tab.location = cloneLocation(tab.history[tab.historyIndex], config);
    config.onNavigateTab?.(tab, tab.location, "back");
    return true;
}

/**
 * Navigates the active tab of `paneId` one step forward in its history stack.
 * @param {UiSplitWorkspaceState} workspace Mutable workspace state.
 * @param {ViewportPaneId} paneId Target pane identifier.
 * @returns {boolean}
 */
export function goForward(workspace, paneId) {
    const tab = getActiveTab(workspace, paneId);
    if (!canGoForward(tab)) {
        return false;
    }
    const config = getWorkspaceConfig(workspace);
    tab.historyIndex += 1;
    tab.location = cloneLocation(tab.history[tab.historyIndex], config);
    config.onNavigateTab?.(tab, tab.location, "forward");
    return true;
}

/**
 * Reorders a tab within a pane, moves it across panes, or opens a split when dropped on `"right"`.
 * @param {UiSplitWorkspaceState} workspace Mutable workspace state.
 * @param {ShellTabMoveRequest} moveRequest Shell drag-and-drop move descriptor.
 * @returns {{ moved: boolean, splitChanged: boolean }}
 */
export function moveTab(workspace, moveRequest) {
    if (!moveRequest || typeof moveRequest !== "object") {
        return { moved: false, splitChanged: false };
    }
    const { sourcePaneId, tabId, targetIndex, targetPaneId } = moveRequest;
    const sourcePane = getPane(workspace, sourcePaneId);
    const targetPane = getPane(workspace, targetPaneId);
    if (!sourcePane || !targetPane) {
        return { moved: false, splitChanged: false };
    }

    const sourceIndex = sourcePane.tabs.findIndex((tab) => tab.id === tabId);
    if (sourceIndex < 0) {
        return { moved: false, splitChanged: false };
    }

    if (sourcePaneId === targetPaneId) {
        return reorderTabInPane(sourcePane, sourceIndex, targetIndex);
    }

    const config = getWorkspaceConfig(workspace);
    if (targetPane.tabs.length >= config.maxTabsPerPane) {
        return { moved: false, splitChanged: false };
    }

    // Prevent emptying the sole unsplit left pane by dragging its only tab into right.
    if (!workspace.split && sourcePaneId === "left" && sourcePane.tabs.length <= 1) {
        const cloned = cloneTabRecord(workspace, sourcePane.tabs[0], config);
        workspace.split = true;
        workspace.panes.right.tabs = [cloned];
        workspace.panes.right.activeTabId = cloned.id;
        workspace.focusedPaneId = "right";
        return { moved: true, splitChanged: true };
    }

    const [movingTab] = sourcePane.tabs.splice(sourceIndex, 1);
    let splitChanged = false;
    if (targetPaneId === "right" && !workspace.split) {
        workspace.split = true;
        splitChanged = true;
    }

    const normalizedIndex = Number.isFinite(targetIndex)
        ? Math.trunc(targetIndex)
        : targetPane.tabs.length;
    const clampedIndex = Math.max(0, Math.min(normalizedIndex, targetPane.tabs.length));
    targetPane.tabs.splice(clampedIndex, 0, movingTab);
    targetPane.activeTabId = movingTab.id;
    workspace.focusedPaneId = targetPaneId;

    if (sourcePane.tabs.length === 0) {
        splitChanged = closeSplit(workspace, targetPaneId) || splitChanged;
    } else if (sourcePane.activeTabId === tabId) {
        sourcePane.activeTabId =
            sourcePane.tabs[Math.min(sourceIndex, sourcePane.tabs.length - 1)].id;
    }

    return { moved: true, splitChanged };
}

/**
 * Navigates the active tab in `paneId` to `nextLocation`, pushing a bounded history entry.
 * @param {UiSplitWorkspaceState} workspace Mutable workspace state.
 * @param {ViewportPaneId} paneId Target pane identifier.
 * @param {UiWorkspaceLocationInput} nextLocation Target location descriptor.
 * @param {{ replaceHistory?: boolean }} [options] Optional navigation behavior.
 * @returns {UiWorkspaceTab | null}
 */
export function navigateTab(workspace, paneId, nextLocation, options = {}) {
    const resolvedPaneId = paneId === "right" && workspace.split ? "right" : "left";
    const safeOptions = options ?? {};
    const tab = getActiveTab(workspace, resolvedPaneId);
    if (!tab) {
        return openTab(workspace, resolvedPaneId, nextLocation);
    }
    const config = getWorkspaceConfig(workspace);
    const normalized = cloneLocation(nextLocation, config);
    const sameLocation = config.isSameLocation(tab.location, normalized);
    tab.location = normalized;

    if (sameLocation && !safeOptions.replaceHistory) {
        tab.history[tab.historyIndex] = normalized;
        return tab;
    }

    if (safeOptions.replaceHistory) {
        tab.history[tab.historyIndex] = normalized;
        if (!sameLocation) {
            tab.historyStates[tab.historyIndex] = null;
        }
    } else {
        tab.history.splice(tab.historyIndex + 1);
        tab.historyStates.splice(tab.historyIndex + 1);
        tab.history.push(normalized);
        tab.historyStates.push(null);
        if (tab.history.length > config.maxHistoryEntries) {
            tab.history.shift();
            tab.historyStates.shift();
        }
        tab.historyIndex = tab.history.length - 1;
    }

    if (!sameLocation) {
        config.onNavigateTab?.(tab, normalized, "navigate");
    }
    return tab;
}

/**
 * Opens the right split pane with `rightLocation` (or a clone of the left active location).
 * @param {UiSplitWorkspaceState} workspace Mutable workspace state.
 * @param {UiWorkspaceLocationInput | null} [rightLocation] Optional starting location for right pane.
 * @returns {boolean}
 */
export function openSplit(workspace, rightLocation = null) {
    if (workspace.split) {
        workspace.focusedPaneId = "right";
        return false;
    }
    const config = getWorkspaceConfig(workspace);
    const baseLocation =
        rightLocation ?? getActiveTab(workspace, "left")?.location ?? workspace.defaultLocation;
    const tab = createTabRecord(workspace, cloneLocation(baseLocation, config), config);
    workspace.panes.right.tabs = [tab];
    workspace.panes.right.activeTabId = tab.id;
    workspace.split = true;
    workspace.focusedPaneId = "right";
    return true;
}

/**
 * Opens and activates a new tab in `paneId` up to the workspace's `maxTabsPerPane`.
 * @param {UiSplitWorkspaceState} workspace Mutable workspace state.
 * @param {ViewportPaneId} paneId Target pane identifier.
 * @param {UiWorkspaceLocationInput | null} [location] Optional location (defaults to active or default location).
 * @returns {UiWorkspaceTab}
 */
export function openTab(workspace, paneId, location = null) {
    const resolvedPaneId = paneId === "right" && workspace.split ? "right" : "left";
    const pane = workspace.panes[resolvedPaneId];
    const config = getWorkspaceConfig(workspace);
    const resolvedLocation = cloneLocation(
        location ?? getActiveTab(workspace, resolvedPaneId)?.location ?? workspace.defaultLocation,
        config
    );
    if (pane.tabs.length >= config.maxTabsPerPane) {
        const reused = pane.tabs[pane.tabs.length - 1];
        reused.location = resolvedLocation;
        reused.history = [resolvedLocation];
        reused.historyStates = [null];
        reused.historyIndex = 0;
        reused.state = createInitialTabState(resolvedLocation, config);
        config.onNavigateTab?.(reused, resolvedLocation, "reuse");
        pane.activeTabId = reused.id;
        workspace.focusedPaneId = resolvedPaneId;
        return reused;
    }
    const tab = createTabRecord(workspace, resolvedLocation, config);
    pane.tabs.push(tab);
    pane.activeTabId = tab.id;
    workspace.focusedPaneId = resolvedPaneId;
    return tab;
}

/**
 * Serializes `workspace` into a JSON-compatible snapshot suitable for `context.state`.
 * @param {UiSplitWorkspaceState} workspace Workspace state to serialize.
 * @param {{ serializeLocationData?: (data: Record<string, unknown>, location: UiWorkspaceLocation) => Record<string, unknown>, serializeTabState?: (state: Record<string, unknown>, location: UiWorkspaceLocation) => Record<string, unknown> } | null} [serializeOptions] Optional custom serialization hooks.
 * @returns {UiSerializedSplitWorkspace}
 */
export function serializeSplitWorkspace(workspace, serializeOptions = null) {
    const config = getWorkspaceConfig(workspace);
    const leftSerialized = serializeWorkspacePane(workspace.panes.left, config, serializeOptions);
    const rightSerialized = workspace.split
        ? serializeWorkspacePane(workspace.panes.right, config, serializeOptions)
        : { activeTabIndex: 0, tabs: [] };
    return {
        focusedPaneId: workspace.split && workspace.focusedPaneId === "right" ? "right" : "left",
        panes: {
            left: leftSerialized,
            right: rightSerialized,
        },
        split: Boolean(workspace.split),
        version: 1,
    };
}

/**
 * Reconstructs a `UiSplitWorkspaceState` from a serialized snapshot, pruning invalid tabs via
 * optional `options.reconcileLocation` and collapsing empty split panes cleanly.
 * Returns `null` when the snapshot is structurally invalid or zero tabs survive reconciliation.
 * @param {unknown} rawSnapshot Candidate serialized workspace snapshot.
 * @param {UiWorkspaceLocationInput} defaultLocation Default location metadata for the workspace.
 * @param {(UiSplitWorkspaceOptions & { hydrateTabState?: (rawState: Record<string, unknown>, location: UiWorkspaceLocation) => Record<string, unknown>, reconcileLocation?: (location: UiWorkspaceLocation) => UiWorkspaceLocation | null }) | null} [options] Optional workspace config, tab-state hydrator, and location validator.
 * @returns {UiSplitWorkspaceState | null}
 */
export function hydrateSplitWorkspace(rawSnapshot, defaultLocation, options = {}) {
    if (
        !rawSnapshot ||
        typeof rawSnapshot !== "object" ||
        Array.isArray(rawSnapshot) ||
        /** @type {any} */ (rawSnapshot).version !== 1
    ) {
        return null;
    }
    const rawRecord = /** @type {Record<string, any>} */ (rawSnapshot);
    if (
        !rawRecord.panes ||
        typeof rawRecord.panes !== "object" ||
        !rawRecord.panes.left ||
        !Array.isArray(rawRecord.panes.left.tabs)
    ) {
        return null;
    }
    const config = normalizeWorkspaceConfig(options);
    const reconcileLocation =
        typeof options?.reconcileLocation === "function" ? options.reconcileLocation : null;
    const hydrateTabState =
        typeof options?.hydrateTabState === "function" ? options.hydrateTabState : null;
    const workspace = createSplitWorkspace(defaultLocation, options);
    workspace.panes.left.tabs = [];
    workspace.panes.left.activeTabId = null;
    workspace.nextTabNumber = 1;

    const leftPane = hydrateWorkspacePane(
        rawRecord.panes.left,
        workspace,
        config,
        reconcileLocation,
        hydrateTabState
    );
    const rightPane =
        rawRecord.split && rawRecord.panes.right && Array.isArray(rawRecord.panes.right.tabs)
            ? hydrateWorkspacePane(
                  rawRecord.panes.right,
                  workspace,
                  config,
                  reconcileLocation,
                  hydrateTabState
              )
            : { activeTabId: null, tabs: [] };

    if (leftPane.tabs.length === 0 && rightPane.tabs.length === 0) {
        return null;
    }
    if (leftPane.tabs.length === 0) {
        workspace.panes.left.tabs = rightPane.tabs;
        workspace.panes.left.activeTabId = rightPane.activeTabId;
        workspace.split = false;
        workspace.focusedPaneId = "left";
    } else if (rightPane.tabs.length === 0) {
        workspace.panes.left.tabs = leftPane.tabs;
        workspace.panes.left.activeTabId = leftPane.activeTabId;
        workspace.split = false;
        workspace.focusedPaneId = "left";
    } else {
        workspace.panes.left.tabs = leftPane.tabs;
        workspace.panes.left.activeTabId = leftPane.activeTabId;
        workspace.panes.right.tabs = rightPane.tabs;
        workspace.panes.right.activeTabId = rightPane.activeTabId;
        workspace.split = true;
        workspace.focusedPaneId = rawRecord.focusedPaneId === "right" ? "right" : "left";
    }
    return workspace;
}

/**
 * Stores an opaque per-history-entry state value on the active history slot of `paneId`.
 * @param {UiSplitWorkspaceState} workspace Mutable workspace state.
 * @param {ViewportPaneId} paneId Target pane identifier.
 * @param {unknown} nextState Arbitrary state snapshot, or `null` to clear.
 */
export function setHistoryState(workspace, paneId, nextState) {
    const tab = getActiveTab(workspace, paneId);
    if (!tab || tab.historyIndex < 0 || tab.historyIndex >= tab.historyStates.length) {
        return;
    }
    tab.historyStates[tab.historyIndex] = nextState === undefined ? null : nextState;
}

/**
 * Builds one `ShellTabEntry` for `buildShellTabsPayload`, applying an optional custom mapper.
 * @param {UiWorkspaceTab} tab Workspace tab record.
 * @param {ViewportPaneId} paneId Owning pane identifier.
 * @param {string} fallbackTitle Fallback title when `tab.location.title` is empty.
 * @param {((tab: UiWorkspaceTab, paneId: ViewportPaneId) => Partial<ShellTabEntry>) | null} mapTab Optional mapper.
 * @returns {ShellTabEntry}
 */
function buildSingleShellTabEntry(tab, paneId, fallbackTitle, mapTab) {
    /** @type {ShellTabEntry} */
    const baseEntry = {
        closable: true,
        id: tab.id,
        title: tab.location.title || fallbackTitle,
        tooltip: tab.location.tooltip || tab.location.key || tab.location.title || fallbackTitle,
    };
    if (tab.location.icon) {
        baseEntry.icon = tab.location.icon;
    }
    if (tab.location.kind && tab.location.kind !== DEFAULT_LOCATION_KIND) {
        baseEntry.kind = tab.location.kind;
    }
    if (mapTab === null) {
        return baseEntry;
    }
    const custom = mapTab(tab, paneId);
    if (!custom || typeof custom !== "object") {
        return baseEntry;
    }
    return {
        ...baseEntry,
        ...custom,
        id: tab.id,
    };
}

/**
 * Returns a clean defensive copy of a workspace location object while preserving optional `data`.
 * @param {UiWorkspaceLocationInput | null | undefined} rawLocation Source location descriptor.
 * @param {WorkspaceRuntimeConfig} config Workspace configuration.
 * @returns {UiWorkspaceLocation}
 */
function cloneLocation(rawLocation, config) {
    const rawKind = typeof rawLocation?.kind === "string" ? rawLocation.kind.trim() : "";
    const kind = rawKind.length > 0 ? rawKind : DEFAULT_LOCATION_KIND;
    const key = typeof rawLocation?.key === "string" ? rawLocation.key : "";
    const title =
        typeof rawLocation?.title === "string" && rawLocation.title.length > 0
            ? rawLocation.title
            : key || config.defaultTitle;
    const tooltip =
        typeof rawLocation?.tooltip === "string" && rawLocation.tooltip.length > 0
            ? rawLocation.tooltip
            : key || title;
    const icon =
        typeof rawLocation?.icon === "string" && rawLocation.icon.length > 0
            ? rawLocation.icon
            : null;
    let data = null;
    if (rawLocation?.data !== null && rawLocation?.data !== undefined && typeof rawLocation.data === "object") {
        data = config.cloneLocationData
            ? config.cloneLocationData(rawLocation.data)
            : { ...rawLocation.data };
    }
    return { data, icon, key, kind, title, tooltip };
}

/**
 * Duplicates a tab with a fresh ID, cloned location, and independent plugin state.
 * @param {UiSplitWorkspaceState} workspace Mutable workspace state.
 * @param {UiWorkspaceTab} sourceTab Tab to clone.
 * @param {WorkspaceRuntimeConfig} config Workspace configuration.
 * @returns {UiWorkspaceTab}
 */
function cloneTabRecord(workspace, sourceTab, config) {
    const nextLocation = cloneLocation(sourceTab.location, config);
    const nextTab = createTabRecord(workspace, nextLocation, config);
    nextTab.historyStates = [sourceTab.historyStates[sourceTab.historyIndex] ?? null];
    nextTab.state = config.cloneTabState
        ? config.cloneTabState(sourceTab.state, nextLocation)
        : { ...sourceTab.state };
    return nextTab;
}

/**
 * Creates initial plugin-owned tab state for a newly created or reused tab.
 * @param {UiWorkspaceLocation} location Initial location.
 * @param {WorkspaceRuntimeConfig} config Workspace configuration.
 * @returns {Record<string, unknown>}
 */
function createInitialTabState(location, config) {
    if (typeof config.createTabState === "function") {
        const created = config.createTabState(location);
        if (created && typeof created === "object") {
            return created;
        }
    }
    return {};
}

/**
 * Creates a monomorphic tab record with initialized history and plugin state.
 * @param {UiSplitWorkspaceState} workspace Mutable workspace state.
 * @param {UiWorkspaceLocation} location Initial normalized location.
 * @param {WorkspaceRuntimeConfig} config Workspace configuration.
 * @returns {UiWorkspaceTab}
 */
function createTabRecord(workspace, location, config) {
    const prefix = workspace.tabIdPrefix || DEFAULT_TAB_ID_PREFIX;
    const id = `${prefix}-${workspace.nextTabNumber}`;
    workspace.nextTabNumber += 1;
    return {
        history: [location],
        historyIndex: 0,
        historyStates: [null],
        id,
        location,
        state: createInitialTabState(location, config),
    };
}

/**
 * Default location equality comparing normalized `kind` and `key`.
 * @param {UiWorkspaceLocation} first First location.
 * @param {UiWorkspaceLocation} second Second location.
 * @returns {boolean}
 */
function defaultIsSameLocation(first, second) {
    return first.kind === second.kind && first.key === second.key;
}

/**
 * Retrieves the runtime configuration associated with `workspace`, falling back to defaults.
 * @param {UiSplitWorkspaceState} workspace Workspace state.
 * @returns {WorkspaceRuntimeConfig}
 */
function getWorkspaceConfig(workspace) {
    return WORKSPACE_CONFIGS.get(workspace) ?? normalizeWorkspaceConfig({});
}

/**
 * Normalizes `createSplitWorkspace` options into bounded, monomorphic runtime config.
 * @param {UiSplitWorkspaceOptions | null | undefined} rawOptions Caller options.
 * @returns {WorkspaceRuntimeConfig}
 */
function normalizeWorkspaceConfig(rawOptions) {
    const safeOptions = rawOptions ?? {};
    const rawPrefix = typeof safeOptions.tabIdPrefix === "string" ? safeOptions.tabIdPrefix.trim() : "";
    const rawTitle = typeof safeOptions.defaultTitle === "string" ? safeOptions.defaultTitle.trim() : "";
    const rawMaxTabs = Number.isFinite(safeOptions.maxTabsPerPane)
        ? Math.trunc(safeOptions.maxTabsPerPane)
        : DEFAULT_TAB_LIMIT;
    const rawMaxHistory = Number.isFinite(safeOptions.maxHistoryEntries)
        ? Math.trunc(safeOptions.maxHistoryEntries)
        : DEFAULT_HISTORY_LIMIT;

    return {
        cloneLocationData:
            typeof safeOptions.cloneLocationData === "function" ? safeOptions.cloneLocationData : null,
        cloneTabState:
            typeof safeOptions.cloneTabState === "function" ? safeOptions.cloneTabState : null,
        createTabState:
            typeof safeOptions.createTabState === "function" ? safeOptions.createTabState : null,
        defaultTitle: rawTitle.length > 0 ? rawTitle : DEFAULT_TAB_TITLE,
        isSameLocation:
            typeof safeOptions.isSameLocation === "function"
                ? safeOptions.isSameLocation
                : defaultIsSameLocation,
        maxHistoryEntries: Math.max(1, Math.min(MAX_ALLOWED_HISTORY, rawMaxHistory)),
        maxTabsPerPane: Math.max(1, Math.min(MAX_ALLOWED_TABS_PER_PANE, rawMaxTabs)),
        onNavigateTab:
            typeof safeOptions.onNavigateTab === "function" ? safeOptions.onNavigateTab : null,
        tabIdPrefix: rawPrefix.length > 0 ? rawPrefix : DEFAULT_TAB_ID_PREFIX,
    };
}

/**
 * Hydrates one serialized split-workspace pane with bounded tab/history limits and optional location filtering.
 * @param {{ activeTabIndex?: unknown, tabs: Array<unknown> }} rawPane Serialized pane record.
 * @param {UiSplitWorkspaceState} workspace Target workspace ID allocator.
 * @param {WorkspaceRuntimeConfig} config Normalized workspace config.
 * @param {((location: UiWorkspaceLocation) => UiWorkspaceLocation | null) | null} reconcileLocation Optional location filter.
 * @returns {UiWorkspacePaneTabState}
 */
function hydrateWorkspacePane(rawPane, workspace, config, reconcileLocation, hydrateTabState) {
    const requestedActiveIndex = Number.isInteger(rawPane.activeTabIndex)
        ? Number(rawPane.activeTabIndex)
        : 0;
    /** @type {Array<UiWorkspaceTab>} */
    const tabs = [];
    let resolvedActiveIndex = -1;

    for (
        let index = 0;
        index < rawPane.tabs.length && tabs.length < config.maxTabsPerPane;
        index += 1
    ) {
        const rawTab = /** @type {any} */ (rawPane.tabs[index]);
        if (!rawTab || typeof rawTab !== "object" || !rawTab.location) {
            continue;
        }
        const hydratedTab = hydrateSingleWorkspaceTab(
            rawTab,
            workspace,
            config,
            reconcileLocation,
            hydrateTabState
        );
        if (hydratedTab === null) {
            continue;
        }
        if (index === requestedActiveIndex) {
            resolvedActiveIndex = tabs.length;
        } else if (resolvedActiveIndex === -1 && index > requestedActiveIndex) {
            resolvedActiveIndex = tabs.length;
        }
        tabs.push(hydratedTab);
    }

    if (tabs.length === 0) {
        return { activeTabId: null, tabs: [] };
    }
    if (resolvedActiveIndex < 0 || resolvedActiveIndex >= tabs.length) {
        resolvedActiveIndex = tabs.length - 1;
    }
    return {
        activeTabId: tabs[resolvedActiveIndex].id,
        tabs,
    };
}

/**
 * Hydrates one serialized workspace tab and reconciles its location and history entries while
 * guaranteeing `tab.history[tab.historyIndex]` matches `tab.location`.
 * @param {Record<string, any>} rawTab Serialized tab object.
 * @param {UiSplitWorkspaceState} workspace Target workspace allocator.
 * @param {WorkspaceRuntimeConfig} config Normalized workspace config.
 * @param {((location: UiWorkspaceLocation) => UiWorkspaceLocation | null) | null} reconcileLocation Optional validator.
 * @param {((rawState: Record<string, unknown>, location: UiWorkspaceLocation) => Record<string, unknown>) | null} hydrateTabState Optional tab state hydrator.
 * @returns {UiWorkspaceTab | null}
 */
function hydrateSingleWorkspaceTab(
    rawTab,
    workspace,
    config,
    reconcileLocation,
    hydrateTabState
) {
    const normalizedLocation = cloneLocation(rawTab.location, config);
    const verifiedLocation = reconcileLocation
        ? reconcileLocation(normalizedLocation)
        : normalizedLocation;
    if (verifiedLocation === null) {
        return null;
    }
    const finalLocation = cloneLocation(verifiedLocation, config);
    const tab = createTabRecord(workspace, finalLocation, config);

    const rawHistory = Array.isArray(rawTab.history) ? rawTab.history : [];
    const sourceIndex = Number.isInteger(rawTab.historyIndex)
        ? Number(rawTab.historyIndex)
        : rawHistory.length - 1;
    /** @type {Array<UiWorkspaceLocation>} */
    const history = [];
    let historyIndex = -1;
    for (
        let index = 0;
        index < rawHistory.length && history.length < config.maxHistoryEntries;
        index += 1
    ) {
        const entry = rawHistory[index];
        if (!entry || typeof entry !== "object") {
            continue;
        }
        const candidate = cloneLocation(entry, config);
        const checked = reconcileLocation ? reconcileLocation(candidate) : candidate;
        if (checked === null) {
            continue;
        }
        history.push(cloneLocation(checked, config));
        if (index <= sourceIndex) {
            historyIndex = history.length - 1;
        }
    }
    if (history.length > 0) {
        let resolvedIndex = Math.max(0, Math.min(history.length - 1, historyIndex));
        if (config.isSameLocation(history[resolvedIndex], finalLocation)) {
            history[resolvedIndex] = cloneLocation(finalLocation, config);
        } else {
            let insertAt = Math.max(0, Math.min(history.length, historyIndex + 1));
            history.splice(insertAt, 0, cloneLocation(finalLocation, config));
            if (history.length > config.maxHistoryEntries) {
                if (insertAt > 0) {
                    history.shift();
                    insertAt -= 1;
                } else {
                    history.pop();
                }
            }
            resolvedIndex = insertAt;
        }
        tab.history = history;
        tab.historyIndex = resolvedIndex;
        tab.historyStates = history.map(() => null);
    }
    if (rawTab.state && typeof rawTab.state === "object" && !Array.isArray(rawTab.state)) {
        if (hydrateTabState !== null) {
            const hydratedState = hydrateTabState(rawTab.state, finalLocation);
            tab.state =
                hydratedState && typeof hydratedState === "object" && !Array.isArray(hydratedState)
                    ? hydratedState
                    : {};
        } else {
            tab.state = config.cloneTabState
                ? config.cloneTabState(rawTab.state, finalLocation)
                : { ...rawTab.state };
        }
    }
    return tab;
}

/**
 * Serializes one location, applying an optional `serializeLocationData` hook on its `data` payload.
 * @param {UiWorkspaceLocation} location Source location record.
 * @param {WorkspaceRuntimeConfig} config Normalized workspace config.
 * @param {((data: Record<string, unknown>, location: UiWorkspaceLocation) => Record<string, unknown>) | null} serializeLocationData Optional data serializer.
 * @returns {UiWorkspaceLocation}
 */
function serializeSingleLocation(location, config, serializeLocationData) {
    const cloned = cloneLocation(location, config);
    if (serializeLocationData !== null) {
        const serializedData = serializeLocationData(cloned.data, location);
        cloned.data =
            serializedData && typeof serializedData === "object" && !Array.isArray(serializedData)
                ? serializedData
                : {};
    }
    return cloned;
}

/**
 * Serializes one pane's tab array and active index into a JSON-friendly snapshot object.
 * @param {UiWorkspacePaneTabState} pane Source pane state.
 * @param {WorkspaceRuntimeConfig} config Normalized workspace config.
 * @param {{ serializeLocationData?: (data: Record<string, unknown>, location: UiWorkspaceLocation) => Record<string, unknown>, serializeTabState?: (state: Record<string, unknown>, location: UiWorkspaceLocation) => Record<string, unknown> } | null} [serializeOptions] Optional serialization hooks.
 * @returns {{ activeTabIndex: number, tabs: Array<UiSerializedWorkspaceTab> }}
 */
function serializeWorkspacePane(pane, config, serializeOptions = null) {
    const serializeLocationData =
        typeof serializeOptions?.serializeLocationData === "function"
            ? serializeOptions.serializeLocationData
            : null;
    const serializeTabState =
        typeof serializeOptions?.serializeTabState === "function"
            ? serializeOptions.serializeTabState
            : null;
    const tabs = pane.tabs.slice(0, config.maxTabsPerPane);
    const activeTabIndex = tabs.findIndex((tab) => tab.id === pane.activeTabId);
    return {
        activeTabIndex: activeTabIndex >= 0 ? activeTabIndex : 0,
        tabs: tabs.map((tab) => ({
            history: tab.history
                .slice(0, config.maxHistoryEntries)
                .map((entry) => serializeSingleLocation(entry, config, serializeLocationData)),
            historyIndex: Math.max(0, Math.min(tab.history.length - 1, tab.historyIndex)),
            location: serializeSingleLocation(tab.location, config, serializeLocationData),
            state:
                serializeTabState !== null
                    ? serializeTabState(tab.state, tab.location)
                    : config.cloneTabState
                      ? config.cloneTabState(tab.state, tab.location)
                      : { ...tab.state },
        })),
    };
}

/**
 * Reorders a tab inside the same pane without changing split state.
 * @param {UiWorkspacePaneTabState} pane Target pane tab state.
 * @param {number} sourceIndex Existing index.
 * @param {number} targetIndex Requested insertion index.
 * @returns {{ moved: boolean, splitChanged: boolean }}
 */
function reorderTabInPane(pane, sourceIndex, targetIndex) {
    const normalizedIndex = Number.isFinite(targetIndex)
        ? Math.trunc(targetIndex)
        : pane.tabs.length;
    const [movingTab] = pane.tabs.splice(sourceIndex, 1);
    const adjustedIndex = sourceIndex < normalizedIndex ? normalizedIndex - 1 : normalizedIndex;
    const clampedIndex = Math.max(0, Math.min(adjustedIndex, pane.tabs.length));
    pane.tabs.splice(clampedIndex, 0, movingTab);
    pane.activeTabId = movingTab.id;
    return { moved: true, splitChanged: false };
}

/**
 * @typedef {{
 *   cloneLocationData: ((data: Record<string, unknown>) => Record<string, unknown>) | null,
 *   cloneTabState: ((state: Record<string, unknown>, location: UiWorkspaceLocation) => Record<string, unknown>) | null,
 *   createTabState: ((location: UiWorkspaceLocation) => Record<string, unknown>) | null,
 *   defaultTitle: string,
 *   isSameLocation: (first: UiWorkspaceLocation, second: UiWorkspaceLocation) => boolean,
 *   maxHistoryEntries: number,
 *   maxTabsPerPane: number,
 *   onNavigateTab: ((tab: UiWorkspaceTab, location: UiWorkspaceLocation, reason: "back" | "forward" | "navigate" | "reuse") => void) | null,
 *   tabIdPrefix: string,
 * }} WorkspaceRuntimeConfig
 */
