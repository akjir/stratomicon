// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Location normalization, defensive cloning, workspace configuration storage, and JSON snapshot
 * serialization/hydration codec backing `split_workspace.js`.
 */

const DEFAULT_HISTORY_LIMIT = 64;
const DEFAULT_TAB_ID_PREFIX = "skit-tab";
const DEFAULT_TAB_LIMIT = 32;
const DEFAULT_TAB_TITLE = "Tab";
const FORBIDDEN_CLONE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_ALLOWED_HISTORY = 256;
const MAX_ALLOWED_TABS_PER_PANE = 64;
const MAX_CLONE_DEPTH = 16;

/** @type {WeakMap<UiSplitWorkspaceState, WorkspaceRuntimeConfig>} */
const WORKSPACE_CONFIGS = new WeakMap();

export const DEFAULT_LOCATION_KIND = "default";

/**
 * Returns a clean defensive copy of a workspace location object while preserving optional `data`
 * (including arrays without coercing them to indexed objects).
 * @param {UiWorkspaceLocationInput | null | undefined} rawLocation Source location descriptor.
 * @param {WorkspaceRuntimeConfig} config Workspace configuration.
 * @returns {UiWorkspaceLocation}
 */
export function cloneLocation(rawLocation, config) {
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
    if (
        rawLocation?.data !== null &&
        rawLocation?.data !== undefined &&
        typeof rawLocation.data === "object"
    ) {
        const clonedData = config.cloneLocationData
            ? config.cloneLocationData(rawLocation.data)
            : cloneDefaultLocationData(rawLocation.data);
        data = clonedData !== null && typeof clonedData === "object" ? clonedData : null;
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
export function cloneTabRecord(workspace, sourceTab, config) {
    const nextLocation = cloneLocation(sourceTab.location, config);
    const nextTab = createTabRecord(workspace, nextLocation, config);
    nextTab.historyStates = [
        cloneSafeValue(sourceTab.historyStates[sourceTab.historyIndex] ?? null, 0, new Set()),
    ];
    nextTab.state = config.cloneTabState
        ? config.cloneTabState(sourceTab.state, nextLocation)
        : clonePlainRecord(sourceTab.state);
    return nextTab;
}

/**
 * Creates initial plugin-owned tab state for a newly created or reused tab.
 * @param {UiWorkspaceLocation} location Initial location.
 * @param {WorkspaceRuntimeConfig} config Workspace configuration.
 * @returns {Record<string, unknown>}
 */
export function createInitialTabState(location, config) {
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
export function createTabRecord(workspace, location, config) {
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
 * Creates an empty monomorphic workspace state shell and binds its normalized runtime config.
 * @param {UiWorkspaceLocationInput} defaultLocation Default location metadata for the workspace.
 * @param {UiSplitWorkspaceOptions | null} [options] Optional workspace limits and plugin hooks.
 * @returns {{ config: WorkspaceRuntimeConfig, normalizedDefault: UiWorkspaceLocation, workspace: UiSplitWorkspaceState }}
 */
export function createWorkspaceBase(defaultLocation, options = {}) {
    const config = normalizeWorkspaceConfig(options);
    const normalizedDefault = cloneLocation(defaultLocation, config);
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
    return { config, normalizedDefault, workspace };
}

/**
 * Retrieves the runtime configuration associated with `workspace`, falling back to defaults.
 * @param {UiSplitWorkspaceState} workspace Workspace state.
 * @returns {WorkspaceRuntimeConfig}
 */
export function getWorkspaceConfig(workspace) {
    return WORKSPACE_CONFIGS.get(workspace) ?? normalizeWorkspaceConfig({});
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
    const reconcileLocation =
        typeof options?.reconcileLocation === "function" ? options.reconcileLocation : null;
    const hydrateTabState =
        typeof options?.hydrateTabState === "function" ? options.hydrateTabState : null;
    const { config, workspace } = createWorkspaceBase(defaultLocation, options);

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
 * Normalizes `createSplitWorkspace` options into bounded, monomorphic runtime config.
 * @param {UiSplitWorkspaceOptions | null | undefined} rawOptions Caller options.
 * @returns {WorkspaceRuntimeConfig}
 */
export function normalizeWorkspaceConfig(rawOptions) {
    const safeOptions = rawOptions ?? {};
    const rawPrefix =
        typeof safeOptions.tabIdPrefix === "string" ? safeOptions.tabIdPrefix.trim() : "";
    const rawTitle =
        typeof safeOptions.defaultTitle === "string" ? safeOptions.defaultTitle.trim() : "";
    const rawMaxTabs = Number.isFinite(safeOptions.maxTabsPerPane)
        ? Math.trunc(safeOptions.maxTabsPerPane)
        : DEFAULT_TAB_LIMIT;
    const rawMaxHistory = Number.isFinite(safeOptions.maxHistoryEntries)
        ? Math.trunc(safeOptions.maxHistoryEntries)
        : DEFAULT_HISTORY_LIMIT;

    return {
        cloneLocationData:
            typeof safeOptions.cloneLocationData === "function"
                ? safeOptions.cloneLocationData
                : null,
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
 * Serializes `workspace` into a JSON-compatible snapshot suitable for `context.state`.
 * @param {UiSplitWorkspaceState} workspace Workspace state to serialize.
 * @param {{ serializeLocationData?: (data: UiWorkspaceLocationData | null, location: UiWorkspaceLocation) => UiWorkspaceLocationData | null, serializeTabState?: (state: Record<string, unknown>, location: UiWorkspaceLocation) => Record<string, unknown> } | null} [serializeOptions] Optional custom serialization hooks.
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
 * Deeply clones array or plain-object location data without prototype pollution or nested aliasing.
 * @param {unknown} value Candidate location data object or array.
 * @returns {UiWorkspaceLocationData | null}
 */
function cloneDefaultLocationData(value) {
    if (Array.isArray(value) || isPlainDataObject(value)) {
        return /** @type {UiWorkspaceLocationData | null} */ (cloneSafeValue(value, 0, new Set()));
    }
    return clonePlainRecord(value);
}

/**
 * Deeply clones a plain state record while rejecting prototype keys and bounding nesting depth.
 * @param {unknown} rawRecord Candidate state object.
 * @returns {Record<string, unknown>}
 */
function clonePlainRecord(rawRecord) {
    if (!rawRecord || typeof rawRecord !== "object" || Array.isArray(rawRecord)) {
        return {};
    }
    if (isPlainDataObject(rawRecord)) {
        return /** @type {Record<string, unknown>} */ (cloneSafeValue(rawRecord, 0, new Set()));
    }
    const activeAncestors = new Set([rawRecord]);
    /** @type {Record<string, unknown>} */
    const cloned = {};
    const source = /** @type {Record<string, unknown>} */ (rawRecord);
    for (const key of Object.keys(source)) {
        if (!Object.hasOwn(source, key) || FORBIDDEN_CLONE_KEYS.has(key)) {
            continue;
        }
        cloned[key] = cloneSafeValue(source[key], 1, activeAncestors);
    }
    return cloned;
}

/**
 * Recursively clones arrays and plain objects up to `MAX_CLONE_DEPTH` while breaking cycles
 * and skipping `__proto__`, `constructor`, and `prototype` keys.
 * @param {unknown} value Candidate value to clone.
 * @param {number} depth Current container nesting depth.
 * @param {Set<object>} activeAncestors Ancestor containers currently on the recursion stack.
 * @returns {unknown}
 */
function cloneSafeValue(value, depth, activeAncestors) {
    if (value === null || typeof value !== "object") {
        return value;
    }
    if (depth >= MAX_CLONE_DEPTH || activeAncestors.has(value)) {
        return null;
    }
    if (Array.isArray(value)) {
        activeAncestors.add(value);
        try {
            return value.map((entry) => cloneSafeValue(entry, depth + 1, activeAncestors));
        } finally {
            activeAncestors.delete(value);
        }
    }
    if (!isPlainDataObject(value)) {
        return value;
    }
    activeAncestors.add(value);
    try {
        /** @type {Record<string, unknown>} */
        const cloned = {};
        const source = /** @type {Record<string, unknown>} */ (value);
        for (const key of Object.keys(source)) {
            if (!Object.hasOwn(source, key) || FORBIDDEN_CLONE_KEYS.has(key)) {
                continue;
            }
            cloned[key] = cloneSafeValue(source[key], depth + 1, activeAncestors);
        }
        return cloned;
    } finally {
        activeAncestors.delete(value);
    }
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
        const resolvedIndex = insertHydratedCurrentLocation(
            history,
            historyIndex,
            finalLocation,
            config
        );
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
                : clonePlainRecord(rawTab.state);
        }
    }
    return tab;
}

/**
 * Hydrates one serialized split-workspace pane with bounded tab/history limits and optional location filtering.
 * @param {{ activeTabIndex?: unknown, tabs: Array<unknown> }} rawPane Serialized pane record.
 * @param {UiSplitWorkspaceState} workspace Target workspace ID allocator.
 * @param {WorkspaceRuntimeConfig} config Normalized workspace config.
 * @param {((location: UiWorkspaceLocation) => UiWorkspaceLocation | null) | null} reconcileLocation Optional location filter.
 * @param {((rawState: Record<string, unknown>, location: UiWorkspaceLocation) => Record<string, unknown>) | null} hydrateTabState Optional tab state hydrator.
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
 * Ensures `history[resolvedIndex]` matches `finalLocation` within `config.maxHistoryEntries`.
 * @param {Array<UiWorkspaceLocation>} history Mutable reconciled history list.
 * @param {number} historyIndex Candidate active history index.
 * @param {UiWorkspaceLocation} finalLocation Reconciled current tab location.
 * @param {WorkspaceRuntimeConfig} config Normalized workspace config.
 * @returns {number}
 */
function insertHydratedCurrentLocation(history, historyIndex, finalLocation, config) {
    const clampedIndex = Math.max(0, Math.min(history.length - 1, historyIndex));
    if (config.isSameLocation(history[clampedIndex], finalLocation)) {
        history[clampedIndex] = cloneLocation(finalLocation, config);
        return clampedIndex;
    }
    let insertAt = Math.max(0, Math.min(history.length, historyIndex + 1));
    history.splice(insertAt, 0, cloneLocation(finalLocation, config));
    if (history.length <= config.maxHistoryEntries) {
        return insertAt;
    }
    if (insertAt > 0) {
        history.shift();
        return insertAt - 1;
    }
    history.pop();
    return insertAt;
}

/**
 * Returns true when `value` is a non-null, non-array plain object (`Object` or `null` prototype).
 * @param {unknown} value Candidate value.
 * @returns {boolean}
 */
function isPlainDataObject(value) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
        return false;
    }
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

/**
 * Serializes one location, applying an optional `serializeLocationData` hook while preserving
 * `null` and array payloads without coercing `null` into `{}`.
 * @param {UiWorkspaceLocation} location Source location record.
 * @param {WorkspaceRuntimeConfig} config Normalized workspace config.
 * @param {((data: UiWorkspaceLocationData | null, location: UiWorkspaceLocation) => UiWorkspaceLocationData | null) | null} serializeLocationData Optional data serializer.
 * @returns {UiWorkspaceLocation}
 */
function serializeSingleLocation(location, config, serializeLocationData) {
    const cloned = cloneLocation(location, config);
    if (serializeLocationData !== null) {
        const serializedData = serializeLocationData(cloned.data, location);
        cloned.data =
            serializedData !== null && typeof serializedData === "object" ? serializedData : null;
    }
    return cloned;
}

/**
 * Serializes one pane's tab array and active index into a JSON-friendly snapshot object.
 * @param {UiWorkspacePaneTabState} pane Source pane state.
 * @param {WorkspaceRuntimeConfig} config Normalized workspace config.
 * @param {{ serializeLocationData?: (data: UiWorkspaceLocationData | null, location: UiWorkspaceLocation) => UiWorkspaceLocationData | null, serializeTabState?: (state: Record<string, unknown>, location: UiWorkspaceLocation) => Record<string, unknown> } | null} [serializeOptions] Optional serialization hooks.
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
                      : clonePlainRecord(tab.state),
        })),
    };
}

/**
 * @typedef {{
 *   cloneLocationData: ((data: UiWorkspaceLocationData) => UiWorkspaceLocationData | null) | null,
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
