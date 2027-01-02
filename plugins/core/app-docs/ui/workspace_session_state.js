// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure serialization, schema validation, and disk-catalog reconciliation for `app-base`
 * multi-window workspace session state (`version: 4`, one active view per tiled window).
 */

import {
    collectAncestorFolders,
    normalizeVaultRelativePath,
    parentFolderPath,
} from "./workspace_helpers.js";

export const APP_BASE_STATE_VERSION = 4;

const MAX_EXPANDED_FOLDERS = 512;
const MAX_EXPANDED_FOLDERS_SCAN = MAX_EXPANDED_FOLDERS * 4;
const MAX_EXPANDED_FOLDER_PATH_LENGTH = 2048;
const MAX_FILTER_LENGTH = 512;
const MAX_VIEW_HISTORY = 32;
const MAX_WINDOWS = 32;

/**
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 * @typedef {import("./workspace_types.js").WorkspaceWindowView} WorkspaceWindowView
 */

/**
 * @typedef {{
 *   rightPanelFilters: { backlinks: string, outgoing: string, outline: string, outlineHeadingsOnly: boolean },
 *   view: WorkspaceWindowView,
 * }} ReconciledWindowState
 */

/**
 * @typedef {{
 *   expandedFolders: Array<string>,
 *   explorer: { filterDirective: string, searchQuery: string },
 *   windows: Record<string, ReconciledWindowState>,
 * }} ReconciledAppBaseState
 */

/**
 * Captures the live multi-window `app-base` workspace state into a JSON-serializable `version: 4` snapshot.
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
        const windowView = state.workspace.panes[pane.paneId];
        if (!windowView) {
            continue;
        }
        windowsPayload[pane.paneId] = {
            rightPanelFilters: {
                backlinks: truncateString(pane.backlinksFilter ?? "", MAX_FILTER_LENGTH),
                outgoing: truncateString(pane.outgoingFilter ?? "", MAX_FILTER_LENGTH),
                outline: truncateString(pane.outlineFilter ?? "", MAX_FILTER_LENGTH),
                outlineHeadingsOnly: Boolean(pane.outlineHeadingsOnly),
            },
            view: serializeWindowView(windowView, state.entityLookup),
        };
        capturedCount += 1;
    }

    return {
        expandedFolders: [...(state.expandedFolders ?? [])]
            .filter((folderPath) => typeof folderPath === "string" && folderPath.length > 0)
            .sort(compareFolderPathsShallowFirst)
            .slice(0, MAX_EXPANDED_FOLDERS),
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
 * Validates and reconciles persisted `app-base` `version: 4` state against the current vault disk catalog.
 * Returns `null` when the payload is structurally invalid or zero window views survive reconciliation.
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

    /** @type {Record<string, ReconciledWindowState>} */
    const reconciledWindows = Object.create(null);
    let survivingWindows = 0;
    let processedWindows = 0;

    for (const [windowId, rawWindow] of Object.entries(rawWindows)) {
        if (processedWindows >= MAX_WINDOWS) {
            break;
        }
        if (
            typeof windowId !== "string" ||
            windowId.trim().length === 0 ||
            !isPlainRecord(rawWindow) ||
            !isPlainRecord(rawWindow.view)
        ) {
            continue;
        }
        processedWindows += 1;
        const reconciledView = reconcileWindowView(
            rawWindow.view,
            catalog.entityLookup,
            vaultFileMap
        );
        if (reconciledView === null) {
            continue;
        }
        survivingWindows += 1;
        reconciledWindows[windowId] = {
            rightPanelFilters: reconcileRightPanelFilters(rawWindow.rightPanelFilters),
            view: reconciledView,
        };
    }

    if (survivingWindows === 0) {
        return null;
    }

    return {
        expandedFolders: reconcileExpandedFolders(rawData.expandedFolders, existingFolders),
        explorer: reconcileExplorerState(rawData.explorer, catalog.validDirectives ?? null),
        windows: reconciledWindows,
    };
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
 * Orders folder paths shallowest-first so parent paths always precede nested descendants.
 * @param {string} left First folder path.
 * @param {string} right Second folder path.
 * @returns {number}
 */
function compareFolderPathsShallowFirst(left, right) {
    const depthDelta = countPathSlashes(left) - countPathSlashes(right);
    if (depthDelta !== 0) {
        return depthDelta;
    }
    return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Counts `/` separators in `pathText` without allocating an array.
 * @param {string} pathText Normalized relative folder path.
 * @returns {number}
 */
function countPathSlashes(pathText) {
    let count = 0;
    for (let index = 0; index < pathText.length; index += 1) {
        if (pathText.charCodeAt(index) === 47) {
            count += 1;
        }
    }
    return count;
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
 * Reconciles expanded folder paths against existing disk folders while enforcing ancestor closure.
 * @param {unknown} rawExpanded Candidate expanded folders list.
 * @param {Set<string>} existingFolders Valid folder paths on disk.
 * @returns {Array<string>}
 */
function reconcileExpandedFolders(rawExpanded, existingFolders) {
    if (!Array.isArray(rawExpanded) || rawExpanded.length === 0) {
        return [];
    }
    /** @type {Set<string>} */
    const uniqueCandidates = new Set();
    const scanLimit = Math.min(rawExpanded.length, MAX_EXPANDED_FOLDERS_SCAN);
    for (let index = 0; index < scanLimit; index += 1) {
        const entry = rawExpanded[index];
        if (typeof entry !== "string" || entry.length === 0 || entry.length > MAX_EXPANDED_FOLDER_PATH_LENGTH) {
            continue;
        }
        const normalized = normalizeVaultRelativePath(entry);
        if (normalized.length > 0 && existingFolders.has(normalized)) {
            uniqueCandidates.add(normalized);
        }
    }
    if (uniqueCandidates.size === 0) {
        return [];
    }
    const orderedCandidates = [...uniqueCandidates].sort(compareFolderPathsShallowFirst);
    /** @type {Set<string>} */
    const accepted = new Set();
    /** @type {Array<string>} */
    const surviving = [];
    for (const folderPath of orderedCandidates) {
        if (surviving.length >= MAX_EXPANDED_FOLDERS) {
            break;
        }
        const parent = parentFolderPath(folderPath);
        if (parent.length > 0 && !accepted.has(parent)) {
            continue;
        }
        accepted.add(folderPath);
        surviving.push(folderPath);
    }
    return surviving;
}

/**
 * Reconciles a window view's navigation history against currently indexed entities.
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

    for (let index = 0; index < rawHistory.length && filtered.length < MAX_VIEW_HISTORY; index += 1) {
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
 * Reconciles one persisted entity view against `entityLookup` and fallback `vaultFileMap`.
 * @param {Record<string, any>} rawView Persisted window view descriptor.
 * @param {Map<string, EntitySummary>} entityLookup Current indexed entities.
 * @param {Map<string, VaultFileEntry>} vaultFileMap Current vault file lookup.
 * @returns {WorkspaceWindowView | null}
 */
function reconcileEntityView(rawView, entityLookup, vaultFileMap) {
    const entityId =
        typeof rawView.entityId === "string" && rawView.entityId.length > 0 ? rawView.entityId : null;
    if (entityId !== null && entityLookup.has(entityId)) {
        const historyState = reconcileEntityHistory(
            rawView.history,
            rawView.historyIndex,
            entityId,
            entityLookup
        );
        return {
            editMode: Boolean(rawView.editMode),
            entityId,
            highlightedBlockId:
                typeof rawView.highlightedBlockId === "string" &&
                rawView.highlightedBlockId.length > 0
                    ? rawView.highlightedBlockId
                    : null,
            history: historyState.history,
            historyIndex: historyState.historyIndex,
            rawMode: Boolean(rawView.rawMode),
            scrollTop: normalizeScrollTop(rawView.scrollTop),
            vaultFilePath: null,
        };
    }

    const fallbackPath = normalizeVaultRelativePath(rawView.relativePath);
    if (fallbackPath.length === 0 || !vaultFileMap.has(fallbackPath)) {
        return null;
    }
    const fileEntry = vaultFileMap.get(fallbackPath);
    if (fileEntry?.isNom && fileEntry.entityId && entityLookup.has(fileEntry.entityId)) {
        return {
            editMode: Boolean(rawView.editMode),
            entityId: fileEntry.entityId,
            highlightedBlockId: null,
            history: [fileEntry.entityId],
            historyIndex: 0,
            rawMode: Boolean(rawView.rawMode),
            scrollTop: normalizeScrollTop(rawView.scrollTop),
            vaultFilePath: null,
        };
    }
    return {
        editMode: Boolean(rawView.editMode),
        entityId: null,
        highlightedBlockId: null,
        history: [],
        historyIndex: -1,
        rawMode: Boolean(fileEntry?.isNom) ? true : Boolean(rawView.rawMode),
        scrollTop: normalizeScrollTop(rawView.scrollTop),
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
 * Reconciles per-window right-drawer filter strings and outline TOC toggle state cleanly.
 * @param {unknown} rawFilters Persisted right-drawer filters record.
 * @returns {{ backlinks: string, outgoing: string, outline: string, outlineHeadingsOnly: boolean }}
 */
function reconcileRightPanelFilters(rawFilters) {
    if (!isPlainRecord(rawFilters)) {
        return { backlinks: "", outgoing: "", outline: "", outlineHeadingsOnly: false };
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
        outlineHeadingsOnly: Boolean(rawFilters.outlineHeadingsOnly),
    };
}

/**
 * Reconciles one persisted non-`.nom` or invalid-`.nom` vault file view against disk files.
 * @param {Record<string, any>} rawView Persisted window view descriptor.
 * @param {Map<string, EntitySummary>} entityLookup Current indexed entities.
 * @param {Map<string, VaultFileEntry>} vaultFileMap Current vault file lookup.
 * @returns {WorkspaceWindowView | null}
 */
function reconcileVaultFileView(rawView, entityLookup, vaultFileMap) {
    const filePath = normalizeVaultRelativePath(rawView.vaultFilePath);
    if (filePath.length === 0 || !vaultFileMap.has(filePath)) {
        return null;
    }
    const fileEntry = vaultFileMap.get(filePath);
    if (fileEntry?.isNom && fileEntry.entityId && entityLookup.has(fileEntry.entityId)) {
        return {
            editMode: Boolean(rawView.editMode),
            entityId: fileEntry.entityId,
            highlightedBlockId: null,
            history: [fileEntry.entityId],
            historyIndex: 0,
            rawMode: false,
            scrollTop: normalizeScrollTop(rawView.scrollTop),
            vaultFilePath: null,
        };
    }
    return {
        editMode: Boolean(rawView.editMode),
        entityId: null,
        highlightedBlockId: null,
        history: [],
        historyIndex: -1,
        rawMode: Boolean(fileEntry?.isNom) ? true : Boolean(rawView.rawMode),
        scrollTop: normalizeScrollTop(rawView.scrollTop),
        vaultFilePath: filePath,
    };
}

/**
 * Reconciles one persisted window view record (`entity`, `vault_file`, or `empty`).
 * @param {Record<string, any>} rawView Persisted view descriptor.
 * @param {Map<string, EntitySummary>} entityLookup Current indexed entities.
 * @param {Map<string, VaultFileEntry>} vaultFileMap Current vault file lookup.
 * @returns {WorkspaceWindowView | null}
 */
function reconcileWindowView(rawView, entityLookup, vaultFileMap) {
    if (rawView.kind === "entity") {
        return reconcileEntityView(rawView, entityLookup, vaultFileMap);
    }
    if (rawView.kind === "vault_file") {
        return reconcileVaultFileView(rawView, entityLookup, vaultFileMap);
    }
    if (rawView.kind === "empty") {
        return {
            editMode: false,
            entityId: null,
            highlightedBlockId: null,
            history: [],
            historyIndex: -1,
            rawMode: false,
            scrollTop: 0,
            vaultFilePath: null,
        };
    }
    return null;
}

/**
 * Serializes one window view into a minimal schema-v3 JSON object.
 * @param {WorkspaceWindowView} view Window view record.
 * @param {Map<string, EntitySummary>} entityLookup Current indexed entities.
 * @returns {Record<string, unknown>}
 */
function serializeWindowView(view, entityLookup) {
    if (typeof view.entityId === "string" && view.entityId.length > 0) {
        const sliced = sliceBoundedHistory(view.history, view.historyIndex);
        return {
            editMode: Boolean(view.editMode),
            entityId: view.entityId,
            highlightedBlockId: view.highlightedBlockId ?? null,
            history: sliced.history,
            historyIndex: sliced.historyIndex,
            kind: "entity",
            rawMode: Boolean(view.rawMode),
            relativePath: entityLookup.get(view.entityId)?.relativePath ?? null,
            scrollTop: normalizeScrollTop(view.scrollTop),
        };
    }
    if (typeof view.vaultFilePath === "string" && view.vaultFilePath.length > 0) {
        return {
            editMode: Boolean(view.editMode),
            kind: "vault_file",
            rawMode: Boolean(view.rawMode),
            scrollTop: normalizeScrollTop(view.scrollTop),
            vaultFilePath: view.vaultFilePath,
        };
    }
    return { kind: "empty" };
}

/**
 * Slices a window's entity history to at most `MAX_VIEW_HISTORY` entries keeping the current index valid.
 * @param {Array<string>} rawHistory Full history stack.
 * @param {number} rawIndex Current history cursor.
 * @returns {{ history: Array<string>, historyIndex: number }}
 */
function sliceBoundedHistory(rawHistory, rawIndex) {
    const entries = Array.isArray(rawHistory) ? rawHistory : [];
    if (entries.length <= MAX_VIEW_HISTORY) {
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
    let start = Math.max(0, clampedIndex - Math.floor(MAX_VIEW_HISTORY / 2));
    if (start + MAX_VIEW_HISTORY > entries.length) {
        start = entries.length - MAX_VIEW_HISTORY;
    }
    return {
        history: entries.slice(start, start + MAX_VIEW_HISTORY),
        historyIndex: clampedIndex - start,
    };
}

/**
 * Captures current live scrollTop values from mounted windows onto their window view records.
 * @param {AppBaseRuntime} runtime Shared `app-base` runtime.
 */
function syncLivePaneScrollTop(runtime) {
    for (const pane of runtime.getVisiblePanes()) {
        const scrollElement = pane.viewport?.workspaceScroll;
        if (!scrollElement || !Number.isFinite(scrollElement.scrollTop)) {
            continue;
        }
        const windowView = runtime.state.workspace.panes[pane.paneId];
        if (windowView) {
            windowView.scrollTop = normalizeScrollTop(scrollElement.scrollTop);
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
