// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure serialization, schema validation, and disk-catalog reconciliation for `app-base`
 * multi-window workspace session state (`version: 2`).
 */

import { collectAncestorFolders, normalizeVaultRelativePath } from "./workspace_helpers.js";
import { MAX_OPEN_TABS } from "./workspace_model.js";

export const APP_BASE_STATE_VERSION = 2;

const MAX_COLLAPSED_FOLDERS = 512;
const MAX_FILTER_LENGTH = 512;
const MAX_TAB_HISTORY = 32;
const MAX_WINDOWS = 32;

/**
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 * @typedef {import("./workspace_types.js").WorkspaceTab} WorkspaceTab
 */

/**
 * @typedef {{
 *   activeTabId: string,
 *   rightPanelFilters: { backlinks: string, outgoing: string, outline: string },
 *   tabs: Array<WorkspaceTab>,
 * }} ReconciledWindowTabs
 */

/**
 * @typedef {{
 *   collapsedFolders: Array<string>,
 *   explorer: { filterDirective: string, searchQuery: string },
 *   nextTabNumber: number,
 *   windows: Record<string, ReconciledWindowTabs>,
 * }} ReconciledAppBaseState
 */

/**
 * Captures the live multi-window `app-base` workspace state into a JSON-serializable `version: 2` snapshot.
 * Unsaved raw buffers and inline edit drafts are never captured.
 * @param {AppBaseRuntime} runtime Shared `app-base` runtime.
 * @returns {Record<string, unknown>}
 */
export function captureAppBaseWorkspaceState(runtime) {
    const { state } = runtime;
    syncLivePaneScrollTop(runtime);

    /** @type {Record<string, unknown>} */
    const windowsPayload = Object.create(null);
    let capturedCount = 0;
    for (const pane of runtime.getVisiblePanes()) {
        if (capturedCount >= MAX_WINDOWS) {
            break;
        }
        const paneModel = state.workspace.panes[pane.paneId];
        if (!paneModel) {
            continue;
        }
        const serializedTabs = serializePaneState(paneModel, state.entityLookup);
        windowsPayload[pane.paneId] = {
            activeTabIndex: serializedTabs.activeTabIndex,
            rightPanelFilters: {
                backlinks: truncateString(pane.backlinksFilter ?? "", MAX_FILTER_LENGTH),
                outgoing: truncateString(pane.outgoingFilter ?? "", MAX_FILTER_LENGTH),
                outline: truncateString(pane.outlineFilter ?? "", MAX_FILTER_LENGTH),
            },
            tabs: serializedTabs.tabs,
        };
        capturedCount += 1;
    }

    return {
        collapsedFolders: [...state.collapsedFolders]
            .filter((folderPath) => typeof folderPath === "string" && folderPath.length > 0)
            .sort()
            .slice(0, MAX_COLLAPSED_FOLDERS),
        explorer: {
            filterDirective:
                typeof state.filterDirective === "string" && state.filterDirective.length > 0
                    ? state.filterDirective
                    : "all",
            searchQuery: truncateString(state.searchQuery ?? "", MAX_FILTER_LENGTH),
        },
        windows: windowsPayload,
    };
}

/**
 * Validates and reconciles persisted `app-base` `version: 2` state against the current vault disk catalog.
 * Returns `null` when the payload is structurally invalid or zero open tabs survive reconciliation.
 * @param {unknown} rawData Persisted `app-base` state data object.
 * @param {{
 *   entityLookup: Map<string, EntitySummary>,
 *   validDirectives?: Set<string>,
 *   vaultFiles: Array<VaultFileEntry>,
 *   vaultFolders: Array<string>,
 * }} catalog Current vault disk catalog.
 * @returns {ReconciledAppBaseState | null}
 */
export function reconcileAppBaseWorkspaceState(rawData, catalog) {
    if (!isPlainRecord(rawData) || !isPlainRecord(rawData.windows)) {
        return null;
    }

    const rawWindows = /** @type {Record<string, unknown>} */ (rawData.windows);
    const vaultFileMap = buildVaultFileLookup(catalog.vaultFiles);
    const existingFolders = buildExistingFolderSet(catalog);
    const tabAllocator = { nextTabNumber: 1 };

    /** @type {Record<string, ReconciledWindowTabs>} */
    const reconciledWindows = Object.create(null);
    let remainingTabBudget = MAX_OPEN_TABS;
    let totalSurvivingTabs = 0;
    let processedWindows = 0;

    for (const [windowId, rawWindow] of Object.entries(rawWindows)) {
        if (processedWindows >= MAX_WINDOWS || remainingTabBudget <= 0) {
            break;
        }
        if (
            typeof windowId !== "string" ||
            windowId.trim().length === 0 ||
            !isPlainRecord(rawWindow) ||
            !Array.isArray(rawWindow.tabs)
        ) {
            continue;
        }
        processedWindows += 1;
        const paneResult = reconcilePaneTabs(
            rawWindow,
            tabAllocator,
            catalog.entityLookup,
            vaultFileMap,
            remainingTabBudget
        );
        if (paneResult.tabs.length === 0) {
            continue;
        }
        remainingTabBudget -= paneResult.tabs.length;
        totalSurvivingTabs += paneResult.tabs.length;
        reconciledWindows[windowId] = {
            activeTabId: paneResult.activeTabId,
            rightPanelFilters: reconcileRightPanelFilters(rawWindow.rightPanelFilters),
            tabs: paneResult.tabs,
        };
    }

    if (totalSurvivingTabs === 0) {
        return null;
    }

    return {
        collapsedFolders: reconcileCollapsedFolders(rawData.collapsedFolders, existingFolders),
        explorer: reconcileExplorerState(rawData.explorer, catalog.validDirectives ?? null),
        nextTabNumber: tabAllocator.nextTabNumber,
        windows: reconciledWindows,
    };
}

/**
 * Builds the set of normalized folder paths existing in the current vault catalog.
 * @param {{ entityLookup: Map<string, EntitySummary>, vaultFiles: Array<VaultFileEntry>, vaultFolders: Array<string> }} catalog Vault catalog.
 * @returns {Set<string>}
 */
function buildExistingFolderSet(catalog) {
    /** @type {Set<string>} */
    const folders = new Set();
    for (const rawFolder of catalog.vaultFolders ?? []) {
        const normalized = normalizeVaultRelativePath(rawFolder);
        if (normalized.length > 0) {
            folders.add(normalized);
            addAncestorFolderPaths(folders, `${normalized}/file.nom`);
        }
    }
    for (const entity of catalog.entityLookup.values()) {
        addAncestorFolderPaths(folders, entity.relativePath);
    }
    for (const fileEntry of catalog.vaultFiles ?? []) {
        addAncestorFolderPaths(folders, fileEntry?.relativePath);
    }
    return folders;
}

/**
 * Adds all ancestor folder paths of `relativePath` to `targetSet`.
 * @param {Set<string>} targetSet Destination folder path set.
 * @param {string | null | undefined} relativePath Relative file path.
 */
function addAncestorFolderPaths(targetSet, relativePath) {
    if (typeof relativePath !== "string" || relativePath.length === 0) {
        return;
    }
    for (const ancestor of collectAncestorFolders(relativePath)) {
        targetSet.add(ancestor);
    }
}

/**
 * Indexes vault file entries by normalized relative path for O(1) reconciliation lookups.
 * @param {Array<VaultFileEntry>} vaultFiles Current vault file listing.
 * @returns {Map<string, VaultFileEntry>}
 */
function buildVaultFileLookup(vaultFiles) {
    /** @type {Map<string, VaultFileEntry>} */
    const lookup = new Map();
    for (const entry of vaultFiles ?? []) {
        const normalized = normalizeVaultRelativePath(entry?.relativePath);
        if (normalized.length > 0) {
            lookup.set(normalized, entry);
        }
    }
    return lookup;
}

/**
 * Returns true when `value` is a non-null plain object record.
 * @param {unknown} value Candidate value.
 * @returns {value is Record<string, unknown>}
 */
function isPlainRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Normalizes a non-negative integer scroll offset.
 * @param {unknown} rawScrollTop Candidate scrollTop pixel offset.
 * @returns {number}
 */
function normalizeScrollTop(rawScrollTop) {
    if (typeof rawScrollTop !== "number" || !Number.isFinite(rawScrollTop) || rawScrollTop <= 0) {
        return 0;
    }
    return Math.min(1_000_000, Math.round(rawScrollTop));
}

/**
 * Reconciles collapsed folder paths against existing folders in the active vault.
 * @param {unknown} rawCollapsed Candidate collapsed folders list.
 * @param {Set<string>} existingFolders Valid folder paths on disk.
 * @returns {Array<string>}
 */
function reconcileCollapsedFolders(rawCollapsed, existingFolders) {
    if (!Array.isArray(rawCollapsed)) {
        return [];
    }
    /** @type {Array<string>} */
    const surviving = [];
    for (const entry of rawCollapsed) {
        if (surviving.length >= MAX_COLLAPSED_FOLDERS) {
            break;
        }
        const normalized = normalizeVaultRelativePath(entry);
        if (normalized.length > 0 && existingFolders.has(normalized)) {
            surviving.push(normalized);
        }
    }
    return surviving;
}

/**
 * Reconciles an entity tab's navigation history against currently indexed entities.
 * @param {unknown} rawHistory Persisted entity ID history array.
 * @param {unknown} rawHistoryIndex Persisted history cursor.
 * @param {string} currentEntityId Surviving active entity ID.
 * @param {Map<string, EntitySummary>} entityLookup Current indexed entities.
 * @returns {{ history: Array<string>, historyIndex: number }}
 */
function reconcileEntityHistory(rawHistory, rawHistoryIndex, currentEntityId, entityLookup) {
    if (!Array.isArray(rawHistory) || rawHistory.length === 0) {
        return { history: [currentEntityId], historyIndex: 0 };
    }
    const sourceIndex = Number.isInteger(rawHistoryIndex)
        ? Math.max(0, Math.min(rawHistory.length - 1, Number(rawHistoryIndex)))
        : rawHistory.length - 1;
    /** @type {Array<string>} */
    const filtered = [];
    let resolvedIndex = -1;

    for (let index = 0; index < rawHistory.length && filtered.length < MAX_TAB_HISTORY; index += 1) {
        const candidateId = rawHistory[index];
        if (typeof candidateId !== "string" || !entityLookup.has(candidateId)) {
            continue;
        }
        if (filtered.length > 0 && filtered[filtered.length - 1] === candidateId) {
            if (index <= sourceIndex) {
                resolvedIndex = filtered.length - 1;
            }
            continue;
        }
        filtered.push(candidateId);
        if (index <= sourceIndex) {
            resolvedIndex = filtered.length - 1;
        }
    }

    if (filtered.length === 0) {
        return { history: [currentEntityId], historyIndex: 0 };
    }
    if (resolvedIndex < 0) {
        resolvedIndex = 0;
    }
    if (filtered[resolvedIndex] !== currentEntityId) {
        filtered.push(currentEntityId);
        resolvedIndex = filtered.length - 1;
    }
    return { history: filtered, historyIndex: resolvedIndex };
}

/**
 * Reconciles one persisted entity tab against `entityLookup` and fallback `vaultFileMap`.
 * @param {Record<string, any>} rawTab Persisted tab descriptor.
 * @param {string} tabId Fresh allocated tab ID.
 * @param {Map<string, EntitySummary>} entityLookup Current indexed entities.
 * @param {Map<string, VaultFileEntry>} vaultFileMap Current vault file lookup.
 * @returns {WorkspaceTab | null}
 */
function reconcileEntityTab(rawTab, tabId, entityLookup, vaultFileMap) {
    const entityId =
        typeof rawTab.entityId === "string" && rawTab.entityId.length > 0 ? rawTab.entityId : null;
    if (entityId !== null && entityLookup.has(entityId)) {
        const historyState = reconcileEntityHistory(
            rawTab.history,
            rawTab.historyIndex,
            entityId,
            entityLookup
        );
        return {
            editMode: Boolean(rawTab.editMode),
            entityId,
            highlightedBlockId:
                typeof rawTab.highlightedBlockId === "string" &&
                rawTab.highlightedBlockId.length > 0
                    ? rawTab.highlightedBlockId
                    : null,
            history: historyState.history,
            historyIndex: historyState.historyIndex,
            id: tabId,
            rawMode: Boolean(rawTab.rawMode),
            scrollTop: normalizeScrollTop(rawTab.scrollTop),
            vaultFilePath: null,
        };
    }

    const fallbackPath = normalizeVaultRelativePath(rawTab.relativePath);
    if (fallbackPath.length === 0 || !vaultFileMap.has(fallbackPath)) {
        return null;
    }
    const fileEntry = vaultFileMap.get(fallbackPath);
    if (fileEntry?.isNom && fileEntry.entityId && entityLookup.has(fileEntry.entityId)) {
        return {
            editMode: Boolean(rawTab.editMode),
            entityId: fileEntry.entityId,
            highlightedBlockId: null,
            history: [fileEntry.entityId],
            historyIndex: 0,
            id: tabId,
            rawMode: Boolean(rawTab.rawMode),
            scrollTop: normalizeScrollTop(rawTab.scrollTop),
            vaultFilePath: null,
        };
    }
    return {
        editMode: Boolean(rawTab.editMode),
        entityId: null,
        highlightedBlockId: null,
        history: [],
        historyIndex: -1,
        id: tabId,
        rawMode: Boolean(fileEntry?.isNom) ? true : Boolean(rawTab.rawMode),
        scrollTop: normalizeScrollTop(rawTab.scrollTop),
        vaultFilePath: fallbackPath,
    };
}

/**
 * Reconciles Explorer directive filter and search query against active schema directives.
 * @param {unknown} rawExplorer Persisted explorer object.
 * @param {Set<string> | null} validDirectives Valid active schema entity directives.
 * @returns {{ filterDirective: string, searchQuery: string }}
 */
function reconcileExplorerState(rawExplorer, validDirectives) {
    if (!isPlainRecord(rawExplorer)) {
        return { filterDirective: "all", searchQuery: "" };
    }
    const rawDirective =
        typeof rawExplorer.filterDirective === "string" ? rawExplorer.filterDirective.trim() : "all";
    const filterDirective =
        rawDirective === "all" ||
        (rawDirective.length > 0 && (validDirectives === null || validDirectives.has(rawDirective)))
            ? rawDirective
            : "all";
    const searchQuery =
        typeof rawExplorer.searchQuery === "string"
            ? truncateString(rawExplorer.searchQuery, MAX_FILTER_LENGTH)
            : "";
    return { filterDirective, searchQuery };
}

/**
 * Reconciles one window's ordered tabs list and active tab index, pruning missing targets.
 * @param {Record<string, any>} rawPane Persisted window descriptor.
 * @param {{ nextTabNumber: number }} allocator Monotonic tab ID allocator.
 * @param {Map<string, EntitySummary>} entityLookup Current indexed entities.
 * @param {Map<string, VaultFileEntry>} vaultFileMap Current vault file lookup.
 * @param {number} maxTabs Remaining tab budget.
 * @returns {{ activeTabId: string, tabs: Array<WorkspaceTab> }}
 */
function reconcilePaneTabs(rawPane, allocator, entityLookup, vaultFileMap, maxTabs) {
    const rawTabs = Array.isArray(rawPane.tabs) ? rawPane.tabs : [];
    const requestedActiveIndex = Number.isInteger(rawPane.activeTabIndex)
        ? Number(rawPane.activeTabIndex)
        : 0;
    /** @type {Array<WorkspaceTab>} */
    const tabs = [];
    let resolvedActiveIndex = -1;

    for (let index = 0; index < rawTabs.length && tabs.length < maxTabs; index += 1) {
        const rawTab = rawTabs[index];
        if (!isPlainRecord(rawTab)) {
            continue;
        }
        const tabId = `tab-${allocator.nextTabNumber}`;
        const reconciled = reconcileSingleTab(rawTab, tabId, entityLookup, vaultFileMap);
        if (reconciled === null) {
            continue;
        }
        allocator.nextTabNumber += 1;
        if (index === requestedActiveIndex) {
            resolvedActiveIndex = tabs.length;
        } else if (resolvedActiveIndex === -1 && index > requestedActiveIndex) {
            resolvedActiveIndex = tabs.length;
        }
        tabs.push(reconciled);
    }

    if (tabs.length === 0) {
        return { activeTabId: "", tabs: [] };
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
 * Reconciles per-window right-drawer filter strings cleanly.
 * @param {unknown} rawFilters Persisted right-drawer filters record.
 * @returns {{ backlinks: string, outgoing: string, outline: string }}
 */
function reconcileRightPanelFilters(rawFilters) {
    if (!isPlainRecord(rawFilters)) {
        return { backlinks: "", outgoing: "", outline: "" };
    }
    return {
        backlinks:
            typeof rawFilters.backlinks === "string"
                ? truncateString(rawFilters.backlinks, MAX_FILTER_LENGTH)
                : "",
        outgoing:
            typeof rawFilters.outgoing === "string"
                ? truncateString(rawFilters.outgoing, MAX_FILTER_LENGTH)
                : "",
        outline:
            typeof rawFilters.outline === "string"
                ? truncateString(rawFilters.outline, MAX_FILTER_LENGTH)
                : "",
    };
}

/**
 * Reconciles one persisted tab record (`entity`, `vault_file`, or `empty`).
 * @param {Record<string, any>} rawTab Persisted tab descriptor.
 * @param {string} tabId Candidate tab ID.
 * @param {Map<string, EntitySummary>} entityLookup Current indexed entities.
 * @param {Map<string, VaultFileEntry>} vaultFileMap Current vault file lookup.
 * @returns {WorkspaceTab | null}
 */
function reconcileSingleTab(rawTab, tabId, entityLookup, vaultFileMap) {
    if (rawTab.kind === "entity") {
        return reconcileEntityTab(rawTab, tabId, entityLookup, vaultFileMap);
    }
    if (rawTab.kind === "vault_file") {
        return reconcileVaultFileTab(rawTab, tabId, entityLookup, vaultFileMap);
    }
    if (rawTab.kind === "empty") {
        return {
            editMode: false,
            entityId: null,
            highlightedBlockId: null,
            history: [],
            historyIndex: -1,
            id: tabId,
            rawMode: false,
            scrollTop: 0,
            vaultFilePath: null,
        };
    }
    return null;
}

/**
 * Reconciles one persisted non-`.nom` or invalid-`.nom` vault file tab against disk files.
 * @param {Record<string, any>} rawTab Persisted tab descriptor.
 * @param {string} tabId Fresh allocated tab ID.
 * @param {Map<string, EntitySummary>} entityLookup Current indexed entities.
 * @param {Map<string, VaultFileEntry>} vaultFileMap Current vault file lookup.
 * @returns {WorkspaceTab | null}
 */
function reconcileVaultFileTab(rawTab, tabId, entityLookup, vaultFileMap) {
    const filePath = normalizeVaultRelativePath(rawTab.vaultFilePath);
    if (filePath.length === 0 || !vaultFileMap.has(filePath)) {
        return null;
    }
    const fileEntry = vaultFileMap.get(filePath);
    if (fileEntry?.isNom && fileEntry.entityId && entityLookup.has(fileEntry.entityId)) {
        return {
            editMode: Boolean(rawTab.editMode),
            entityId: fileEntry.entityId,
            highlightedBlockId: null,
            history: [fileEntry.entityId],
            historyIndex: 0,
            id: tabId,
            rawMode: false,
            scrollTop: normalizeScrollTop(rawTab.scrollTop),
            vaultFilePath: null,
        };
    }
    return {
        editMode: Boolean(rawTab.editMode),
        entityId: null,
        highlightedBlockId: null,
        history: [],
        historyIndex: -1,
        id: tabId,
        rawMode: Boolean(fileEntry?.isNom) ? true : Boolean(rawTab.rawMode),
        scrollTop: normalizeScrollTop(rawTab.scrollTop),
        vaultFilePath: filePath,
    };
}

/**
 * Serializes one window's tab list and active index into bounded JSON data.
 * @param {{ activeTabId: string, tabs: Array<WorkspaceTab> }} pane Window tab model.
 * @param {Map<string, EntitySummary>} entityLookup Current indexed entities.
 * @returns {{ activeTabIndex: number, tabs: Array<Record<string, unknown>> }}
 */
function serializePaneState(pane, entityLookup) {
    const tabs = pane.tabs.slice(0, MAX_OPEN_TABS);
    const activeIndex = tabs.findIndex((tab) => tab.id === pane.activeTabId);
    return {
        activeTabIndex: activeIndex >= 0 ? activeIndex : 0,
        tabs: tabs.map((tab) => serializeSingleTab(tab, entityLookup)),
    };
}

/**
 * Serializes one workspace tab into a minimal schema-v2 JSON object.
 * @param {WorkspaceTab} tab Workspace tab record.
 * @param {Map<string, EntitySummary>} entityLookup Current indexed entities.
 * @returns {Record<string, unknown>}
 */
function serializeSingleTab(tab, entityLookup) {
    if (typeof tab.entityId === "string" && tab.entityId.length > 0) {
        const sliced = sliceBoundedHistory(tab.history, tab.historyIndex);
        return {
            editMode: Boolean(tab.editMode),
            entityId: tab.entityId,
            highlightedBlockId: tab.highlightedBlockId ?? null,
            history: sliced.history,
            historyIndex: sliced.historyIndex,
            kind: "entity",
            rawMode: Boolean(tab.rawMode),
            relativePath: entityLookup.get(tab.entityId)?.relativePath ?? null,
            scrollTop: normalizeScrollTop(tab.scrollTop),
        };
    }
    if (typeof tab.vaultFilePath === "string" && tab.vaultFilePath.length > 0) {
        return {
            editMode: Boolean(tab.editMode),
            kind: "vault_file",
            rawMode: Boolean(tab.rawMode),
            scrollTop: normalizeScrollTop(tab.scrollTop),
            vaultFilePath: tab.vaultFilePath,
        };
    }
    return { kind: "empty" };
}

/**
 * Slices a tab's entity history to at most `MAX_TAB_HISTORY` entries keeping the current index valid.
 * @param {Array<string>} rawHistory Full history stack.
 * @param {number} rawIndex Current history cursor.
 * @returns {{ history: Array<string>, historyIndex: number }}
 */
function sliceBoundedHistory(rawHistory, rawIndex) {
    const entries = Array.isArray(rawHistory) ? rawHistory : [];
    if (entries.length <= MAX_TAB_HISTORY) {
        const clampedIndex =
            entries.length === 0
                ? -1
                : Math.max(0, Math.min(entries.length - 1, Number.isInteger(rawIndex) ? rawIndex : 0));
        return { history: [...entries], historyIndex: clampedIndex };
    }
    const clampedIndex = Math.max(
        0,
        Math.min(entries.length - 1, Number.isInteger(rawIndex) ? rawIndex : entries.length - 1)
    );
    let start = Math.max(0, clampedIndex - Math.floor(MAX_TAB_HISTORY / 2));
    if (start + MAX_TAB_HISTORY > entries.length) {
        start = entries.length - MAX_TAB_HISTORY;
    }
    return {
        history: entries.slice(start, start + MAX_TAB_HISTORY),
        historyIndex: clampedIndex - start,
    };
}

/**
 * Captures current live scrollTop values from mounted windows onto their active tab records.
 * @param {AppBaseRuntime} runtime Shared `app-base` runtime.
 */
function syncLivePaneScrollTop(runtime) {
    for (const pane of runtime.getVisiblePanes()) {
        const scrollElement = pane.viewport?.workspaceScroll;
        if (!scrollElement || !Number.isFinite(scrollElement.scrollTop)) {
            continue;
        }
        const paneModel = runtime.state.workspace.panes[pane.paneId];
        if (!paneModel) {
            continue;
        }
        const activeTab = paneModel.tabs.find((tab) => tab.id === paneModel.activeTabId) ?? null;
        if (activeTab !== null) {
            activeTab.scrollTop = normalizeScrollTop(scrollElement.scrollTop);
        }
    }
}

/**
 * Bounds a text string to at most `maxLength` code units.
 * @param {string} value Source string.
 * @param {number} maxLength Maximum allowed length.
 * @returns {string}
 */
function truncateString(value, maxLength) {
    return value.length > maxLength ? value.slice(0, maxLength) : value;
}
