// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure multi-workspace state store for the Stratomicon Tile App Shell:
 * fixed-expandable workspaces 1..9, strict single-window vs multi-window plugin cardinality,
 * MRU focus tracking, Maximum Mode, bounded layout undo, bulk plugin unload, and flat JSON
 * persistence (`version: 2`).
 */

import {
    balanceTree,
    countLeaves,
    findAncestorSplitForAxis,
    findSplitNode,
    getTreeDepth,
    insertLeaf,
    listLeafWindowIds,
    moveLeaf,
    removeLeaf,
    setSplitRatio,
    swapLeaves,
    toggleSplitAxis,
    wrapRootWithLeaf,
} from "./bsp_tree.js";
import { computeStageLayout, findSpatialNeighbor } from "./layout_solver.js";
import {
    DEFAULT_VISIBLE_WORKSPACES,
    DRAWER_OPEN_STATE_KEYS,
    MAX_SPLIT_DEPTH,
    MAX_TITLE_LENGTH,
    MAX_TOTAL_WINDOWS,
    MAX_UNDO_HISTORY,
    MAX_WINDOWS_PER_WORKSPACE,
    MAX_WORKSPACE_LABEL_LENGTH,
    MAX_WORKSPACES,
    areDrawerStatesEqual,
    createDefaultDrawerState,
    createDrawerOpenState,
    isSafeObjectKey,
    sanitizeLabel,
} from "./types.js";
import {
    MAX_LAYOUT_PRESET_NAME_LENGTH,
    MAX_LAYOUT_PRESETS,
    MAX_TRACKED_DRAWER_TYPES,
    MAX_WINDOW_TYPE_ID_LENGTH,
    areBadgesEqual,
    buildLayoutPresetFromWorkspace,
    buildMinSizeMap,
    captureSerializedState,
    compareWindowTypesByOrder,
    compareWindowTypesForPrecedence,
    createEmptyWorkspace,
    findLayoutPresetIndex,
    hydrateWorkspaceStoreState,
    normalizeWorkspaceId,
    prepareLayoutPresetApplication,
    registerTypeInternal,
    resolveRibbonFocusTarget,
    resolveSpawnTarget,
    scrubSnapshotWindows,
    serializeLayoutPresets,
} from "./workspace_store_codec.js";

export { MAX_LAYOUT_PRESETS };

const MAX_ICON_NAME_LENGTH = 64;
const MAX_RETAINED_HISTORY_CAPTURED_STATES = 4;
const WORKSPACE_SWAP_KEYS = Object.freeze(["focusedWindowId", "label", "layoutMode", "mruWindowIds", "root"]);

/**
 * Creates a reactive multi-workspace tiling state store with zero DOM dependencies.
 * @param {{ windowTypes?: Array<Record<string, any>> }} [options] Initial configuration.
 * @returns {TileWorkspaceStore & { applyLayoutPreset: (presetIdOrName: string, workspaceId?: number, applyOptions?: { capturedStates?: Map<string, unknown> | null }) => boolean, canRedo: () => boolean, deleteLayoutPreset: (presetIdOrName: string) => boolean, getLayoutPresetEvictedWindowIds: (presetIdOrName: string, workspaceId?: number) => Array<string> | null, getLayoutPresets: () => Array<Record<string, any>>, getWorkspaceWindowIds: (workspaceId?: number) => Array<string>, redoLastLayoutAction: () => boolean, resizeFocusedWindow: (direction: "down" | "left" | "right" | "up", delta?: number) => boolean, saveLayoutPreset: (name: string, workspaceId?: number) => Record<string, any> | null, shrinkWorkspaces: () => boolean, swapWorkspaces: (workspaceIdA: number, workspaceIdB: number) => boolean, trimMemory: () => number }}
 */
export function createWorkspaceStore(options = {}) {
    /** @type {Map<string, TileWindowTypeRegistration>} */
    const windowTypes = new Map();
    for (const registration of options.windowTypes ?? []) {
        registerTypeInternal(windowTypes, registration);
    }

    /** @type {Map<number, TileWorkspaceRecord>} */
    const workspaces = new Map();
    for (let id = 1; id <= MAX_WORKSPACES; id += 1) {
        workspaces.set(id, createEmptyWorkspace(id));
    }

    /** @type {Map<string, TileWindowRecord>} */
    const windows = new Map();
    /** @type {Map<string, number>} */
    const focusOrderByWindowId = new Map();
    /** @type {Map<string, WindowDrawerOpenState>} */
    const lastDrawerOpenStateByType = new Map();
    /** @type {Set<(change: { reason: string, workspaceId: number }) => void>} */
    const listeners = new Set();
    /** @type {Array<Record<string, unknown>>} */
    const redoStack = [];
    /** @type {Array<Record<string, unknown>>} */
    const undoStack = [];

    let activeWorkspaceId = 1;
    let globalFocusSequence = 0;
    /** @type {Array<Record<string, any>>} */
    let layoutPresets = [];
    let nextPresetSequence = 1;
    let visibleWorkspaceCount = DEFAULT_VISIBLE_WORKSPACES;
    let nextWindowSequence = 1;
    /** @type {"auto" | "pinned"} */
    let headerVisibility = "pinned";
    let minSizeTopologyVersion = 0;
    let cachedMinSizeVersion = -1;
    /** @type {Map<string, { height: number, width: number }> | null} */
    let cachedMinSizeMap = null;

    const invalidateMinSizeMap = () => {
        minSizeTopologyVersion += 1;
    };

    const recordGlobalFocus = (windowId) => {
        if (typeof windowId === "string" && windowId.length > 0 && windows.has(windowId)) {
            globalFocusSequence += 1;
            focusOrderByWindowId.set(windowId, globalFocusSequence);
        }
    };

    const pruneFocusOrder = () => {
        for (const windowId of focusOrderByWindowId.keys()) {
            if (!windows.has(windowId)) {
                focusOrderByWindowId.delete(windowId);
            }
        }
    };

    const emit = (reason, workspaceId = activeWorkspaceId) => {
        for (const listener of [...listeners]) {
            listener({ reason, workspaceId });
        }
    };

    const serializeCurrentState = () =>
        captureSerializedState({
            activeWorkspaceId,
            headerVisibility,
            lastDrawerOpenStateByType,
            nextWindowSequence,
            presets: layoutPresets,
            visibleWorkspaceCount,
            windows,
            workspaces,
        });

    /** @param {Map<string, unknown> | null} [restoredStatesByWindowId] */
    const pushUndoSnapshot = (restoredStatesByWindowId = null) => {
        redoStack.length = 0;
        const snapshot = serializeCurrentState();
        if (restoredStatesByWindowId && restoredStatesByWindowId.size > 0) {
            snapshot.__restoredStates = restoredStatesByWindowId;
        }
        undoStack.push(snapshot);
        if (undoStack.length > MAX_UNDO_HISTORY) {
            undoStack.shift();
        }
    };

    const getActiveWorkspaceRecord = () => {
        const workspace = workspaces.get(activeWorkspaceId);
        if (workspace) {
            return workspace;
        }
        const fallback = createEmptyWorkspace(activeWorkspaceId);
        workspaces.set(activeWorkspaceId, fallback);
        return fallback;
    };

    const getMinSizeMap = () => {
        if (cachedMinSizeMap === null || cachedMinSizeVersion !== minSizeTopologyVersion) {
            cachedMinSizeMap = buildMinSizeMap(windows, windowTypes);
            cachedMinSizeVersion = minSizeTopologyVersion;
        }
        return cachedMinSizeMap;
    };

    const applySerializedState = (rawSnapshot, recordEmitReason, hydrateOptions = {}) => {
        const hydrated = hydrateWorkspaceStoreState(
            rawSnapshot,
            { currentHeaderVisibility: headerVisibility, windowTypes, windows },
            hydrateOptions
        );
        if (!hydrated) {
            return false;
        }
        if (hydrateOptions.clearHistory) {
            undoStack.length = 0;
            redoStack.length = 0;
            focusOrderByWindowId.clear();
            globalFocusSequence = 0;
        }
        windows.clear();
        for (const [id, record] of hydrated.windows.entries()) {
            windows.set(id, record);
        }
        pruneFocusOrder();
        invalidateMinSizeMap();
        workspaces.clear();
        for (const [id, workspace] of hydrated.workspaces.entries()) {
            workspaces.set(id, workspace);
        }
        activeWorkspaceId = hydrated.activeWorkspaceId;
        visibleWorkspaceCount = hydrated.visibleWorkspaceCount;
        headerVisibility = hydrated.headerVisibility;
        nextWindowSequence = hydrated.nextWindowSequence;
        if (!hydrateOptions.preservePresets) {
            layoutPresets = hydrated.presets;
        }
        if (!hydrateOptions.preserveLastDrawerOpenState) {
            lastDrawerOpenStateByType.clear();
            for (const [typeId, drawerOpenState] of hydrated.lastDrawerOpenStateByType.entries()) {
                lastDrawerOpenStateByType.set(typeId, drawerOpenState);
            }
        }
        recordGlobalFocus(workspaces.get(activeWorkspaceId)?.focusedWindowId ?? null);
        emit(recordEmitReason, activeWorkspaceId);
        return true;
    };

    const applyHistoryTransition = (sourceStack, targetStack, reason) => {
        const snapshot = sourceStack.pop();
        if (!snapshot) {
            return false;
        }
        const reverseSnapshot = serializeCurrentState();
        if (
            snapshot.__reverseRestoredStates instanceof Map &&
            snapshot.__reverseRestoredStates.size > 0
        ) {
            reverseSnapshot.__restoredStates = new Map(snapshot.__reverseRestoredStates);
        }
        if (snapshot.__restoredStates instanceof Map && snapshot.__restoredStates.size > 0) {
            reverseSnapshot.__reverseRestoredStates = new Map(snapshot.__restoredStates);
        }
        const evicted = targetStack.length >= MAX_UNDO_HISTORY ? targetStack.shift() : null;
        targetStack.push(reverseSnapshot);
        const applied = applySerializedState(snapshot, reason, {
            preserveHeaderVisibility: true,
            preserveLastDrawerOpenState: true,
            preserveLiveWindowMeta: true,
            preservePresets: true,
        });
        if (!applied) {
            targetStack.pop();
            if (evicted !== null && evicted !== undefined) {
                targetStack.unshift(evicted);
            }
            return false;
        }
        return true;
    };

    const touchMru = (workspace, windowId) => {
        workspace.mruWindowIds = [windowId, ...workspace.mruWindowIds.filter((id) => id !== windowId)];
        workspace.focusedWindowId = windowId;
        if (workspace.id === activeWorkspaceId) {
            recordGlobalFocus(windowId);
        }
    };

    const commitTreeLayout = (workspace, nextTree, focusedWindowId) => {
        workspace.root = nextTree;
        touchMru(workspace, focusedWindowId);
        emit("layout", workspace.id);
        return true;
    };

    const removeWindowFromWorkspace = (workspace, windowId) => {
        workspace.root = removeLeaf(workspace.root, windowId);
        workspace.mruWindowIds = workspace.mruWindowIds.filter((id) => id !== windowId);
        if (workspace.focusedWindowId === windowId) {
            const survivingIds = listLeafWindowIds(workspace.root);
            workspace.focusedWindowId =
                workspace.mruWindowIds.find((id) => survivingIds.includes(id)) ?? survivingIds[0] ?? null;
            if (workspace.id === activeWorkspaceId && workspace.focusedWindowId !== null) {
                recordGlobalFocus(workspace.focusedWindowId);
            }
        }
    };

    const removeMatchingWindows = (predicate) => {
        /** @type {Array<string>} */
        const removedWindowIds = [];
        for (const record of [...windows.values()]) {
            if (!predicate(record)) {
                continue;
            }
            const workspace = workspaces.get(record.workspaceId);
            windows.delete(record.windowId);
            focusOrderByWindowId.delete(record.windowId);
            if (workspace) {
                removeWindowFromWorkspace(workspace, record.windowId);
            }
            removedWindowIds.push(record.windowId);
        }
        if (removedWindowIds.length > 0) {
            invalidateMinSizeMap();
        }
        return removedWindowIds;
    };

    const scrubHistoryStacks = (matchesRemovedWindow, removedLiveWindowIds) => {
        /** @type {Set<string>} */
        const allRemovedIds = new Set(removedLiveWindowIds);
        for (const stack of [undoStack, redoStack]) {
            for (const snapshot of stack) {
                if (!Array.isArray(snapshot?.windows)) {
                    continue;
                }
                for (const item of snapshot.windows) {
                    if (
                        item &&
                        typeof item === "object" &&
                        matchesRemovedWindow(item) &&
                        typeof item.windowId === "string" &&
                        item.windowId.length > 0
                    ) {
                        allRemovedIds.add(item.windowId);
                    }
                }
            }
        }
        let scrubbedAny = false;
        for (const stack of [undoStack, redoStack]) {
            for (const snapshot of stack) {
                if (scrubSnapshotWindows(snapshot, matchesRemovedWindow, allRemovedIds)) {
                    scrubbedAny = true;
                }
            }
        }
        return scrubbedAny;
    };

    const findPreferredWindowType = (predicate) => {
        const candidates = [...windowTypes.values()].filter(predicate);
        candidates.sort(compareWindowTypesForPrecedence);
        return candidates[0] ?? null;
    };

    const findHostTypeByCapability = (capability) =>
        findPreferredWindowType(
            (typeSpec) => Array.isArray(typeSpec.capabilities) && typeSpec.capabilities.includes(capability)
        );

    const resolveActiveSpatialNeighbor = (direction, stageRect) => {
        const workspace = workspaces.get(activeWorkspaceId);
        if (!workspace?.root || !workspace.focusedWindowId) {
            return null;
        }
        const layout = computeStageLayout(workspace.root, stageRect, { minSizeByWindowId: getMinSizeMap() });
        const neighborId = findSpatialNeighbor(layout.leafRects, workspace.focusedWindowId, direction);
        return neighborId ? { focusedWindowId: workspace.focusedWindowId, neighborId, workspace } : null;
    };

    const findExistingSingleton = (typeId) =>
        store.getWorkspaceWindows(activeWorkspaceId).find((record) => record.typeId === typeId) ??
        [...windows.values()].find((record) => record.typeId === typeId) ??
        null;

    const recordLastDrawerOpenTransition = (typeId, previousDrawerState, nextDrawerState) => {
        if (!isSafeObjectKey(typeId) || typeId.length > MAX_WINDOW_TYPE_ID_LENGTH) {
            return;
        }
        let changedAnyOpenFlag = false;
        for (const openKey of DRAWER_OPEN_STATE_KEYS) {
            if (nextDrawerState[openKey] !== previousDrawerState[openKey]) {
                changedAnyOpenFlag = true;
                break;
            }
        }
        if (!changedAnyOpenFlag) {
            return;
        }
        const currentEntry = lastDrawerOpenStateByType.get(typeId);
        const nextEntry = createDrawerOpenState(currentEntry ?? null);
        for (const openKey of DRAWER_OPEN_STATE_KEYS) {
            if (nextDrawerState[openKey] !== previousDrawerState[openKey]) {
                nextEntry[openKey] = nextDrawerState[openKey];
            }
        }
        if (currentEntry !== undefined) {
            lastDrawerOpenStateByType.delete(typeId);
        } else if (lastDrawerOpenStateByType.size >= MAX_TRACKED_DRAWER_TYPES) {
            const oldestKey = lastDrawerOpenStateByType.keys().next().value;
            if (typeof oldestKey === "string") {
                lastDrawerOpenStateByType.delete(oldestKey);
            }
        }
        lastDrawerOpenStateByType.set(typeId, nextEntry);
    };

    const store = {
        applyLayoutPreset(presetIdOrName, workspaceId = activeWorkspaceId, applyOptions = {}) {
            const presetIndex = findLayoutPresetIndex(layoutPresets, presetIdOrName);
            const targetWorkspaceId = normalizeWorkspaceId(workspaceId);
            const targetWorkspace = targetWorkspaceId !== null ? workspaces.get(targetWorkspaceId) : null;
            if (presetIndex < 0 || targetWorkspaceId === null || !targetWorkspace) {
                return false;
            }
            const plan = prepareLayoutPresetApplication({
                nextWindowSequence,
                preset: layoutPresets[presetIndex],
                targetWorkspaceId,
                windowTypes,
                windows,
            });
            if (!plan) {
                return false;
            }
            const restoredStates =
                applyOptions?.capturedStates instanceof Map && applyOptions.capturedStates.size > 0
                    ? new Map(applyOptions.capturedStates)
                    : null;
            pushUndoSnapshot(restoredStates);
            for (const record of [...windows.values()]) {
                if (record.workspaceId === targetWorkspaceId && !plan.reusedSingletonIds.has(record.windowId)) {
                    windows.delete(record.windowId);
                }
            }
            for (const update of plan.reusedUpdates) {
                const record = windows.get(update.windowId);
                if (!record) {
                    continue;
                }
                if (record.workspaceId !== targetWorkspaceId) {
                    const sourceWorkspace = workspaces.get(record.workspaceId);
                    if (sourceWorkspace) {
                        removeWindowFromWorkspace(sourceWorkspace, record.windowId);
                    }
                    record.workspaceId = targetWorkspaceId;
                }
                record.drawerState = update.drawerState;
            }
            for (const record of plan.newWindowRecords) {
                windows.set(record.windowId, record);
            }
            pruneFocusOrder();
            invalidateMinSizeMap();
            nextWindowSequence = plan.nextWindowSequence;
            targetWorkspace.root = plan.nextTree;
            targetWorkspace.layoutMode = plan.layoutMode;
            targetWorkspace.mruWindowIds = [...plan.leafIds];
            targetWorkspace.focusedWindowId = plan.leafIds[0] ?? null;
            if (targetWorkspaceId === activeWorkspaceId) {
                recordGlobalFocus(targetWorkspace.focusedWindowId);
            }
            visibleWorkspaceCount = Math.max(visibleWorkspaceCount, targetWorkspaceId);
            emit("layout", targetWorkspaceId);
            return true;
        },
        balanceWorkspace(workspaceId = activeWorkspaceId) {
            const workspace = workspaces.get(workspaceId);
            if (!workspace || !workspace.root) {
                return false;
            }
            pushUndoSnapshot();
            workspace.root = balanceTree(workspace.root);
            emit("layout", workspaceId);
            return true;
        },
        canRedo: () => redoStack.length > 0,
        canUndo: () => undoStack.length > 0,
        closeWindow(windowId, closeOptions = {}) {
            const record = windows.get(windowId);
            if (!record) {
                return false;
            }
            if (closeOptions.recordUndo !== false) {
                const restoredStates =
                    closeOptions.capturedState !== undefined && closeOptions.capturedState !== null
                        ? new Map([[windowId, closeOptions.capturedState]])
                        : null;
                pushUndoSnapshot(restoredStates);
            } else {
                redoStack.length = 0;
            }
            const workspace = workspaces.get(record.workspaceId);
            windows.delete(windowId);
            focusOrderByWindowId.delete(windowId);
            invalidateMinSizeMap();
            if (workspace) {
                removeWindowFromWorkspace(workspace, windowId);
            }
            emit("window-closed", record.workspaceId);
            return true;
        },
        deleteLayoutPreset(presetIdOrName) {
            const index = findLayoutPresetIndex(layoutPresets, presetIdOrName);
            if (index < 0) {
                return false;
            }
            layoutPresets.splice(index, 1);
            emit("workspace", activeWorkspaceId);
            return true;
        },
        expandWorkspaces() {
            if (visibleWorkspaceCount >= MAX_WORKSPACES) {
                return visibleWorkspaceCount;
            }
            visibleWorkspaceCount += 1;
            emit("workspace", activeWorkspaceId);
            return visibleWorkspaceCount;
        },
        findEntityHostWindowType: () => findHostTypeByCapability("nom_entity_host"),
        findVaultFileHostWindowType: () => findHostTypeByCapability("vault_file_host"),
        /**
         * @param {string} direction
         * @param {TileRect} stageRect
         * @param {{ canFocus?: (currentWindowId: string | null, nextWindowId: string) => boolean } | null} [focusOptions]
         */
        focusSpatialNeighbor(direction, stageRect, focusOptions = null) {
            const resolved = resolveActiveSpatialNeighbor(direction, stageRect);
            if (!resolved) {
                return null;
            }
            if (
                typeof focusOptions?.canFocus === "function" &&
                !focusOptions.canFocus(resolved.workspace.focusedWindowId ?? null, resolved.neighborId)
            ) {
                return null;
            }
            touchMru(resolved.workspace, resolved.neighborId);
            emit("focus", activeWorkspaceId);
            return resolved.neighborId;
        },
        focusWindow(windowId, focusOptions = {}) {
            const record = windows.get(windowId);
            const workspace = record ? workspaces.get(record.workspaceId) : null;
            if (!record || !workspace) {
                return false;
            }
            let workspaceChanged = false;
            if (focusOptions.switchWorkspace !== false && record.workspaceId !== activeWorkspaceId) {
                activeWorkspaceId = record.workspaceId;
                visibleWorkspaceCount = Math.max(visibleWorkspaceCount, activeWorkspaceId);
                workspaceChanged = true;
            }
            if (!workspaceChanged && workspace.focusedWindowId === windowId && workspace.mruWindowIds[0] === windowId) {
                return true;
            }
            touchMru(workspace, windowId);
            emit(workspaceChanged ? "workspace" : "focus", record.workspaceId);
            return true;
        },
        getActiveWorkspace: getActiveWorkspaceRecord,
        getActiveWorkspaceId: () => activeWorkspaceId,
        getAllWindows: () => [...windows.values()],
        getDefaultWindowType: () => findPreferredWindowType((typeSpec) => typeSpec.default),
        getHeaderVisibility: () => headerVisibility,
        getLastDrawerOpenState: (typeId) =>
            createDrawerOpenState(
                typeof typeId === "string" ? (lastDrawerOpenStateByType.get(typeId) ?? null) : null
            ),
        getLayoutPresetEvictedWindowIds(presetIdOrName, workspaceId = activeWorkspaceId) {
            const presetIndex = findLayoutPresetIndex(layoutPresets, presetIdOrName);
            const targetWorkspaceId = normalizeWorkspaceId(workspaceId);
            const targetWorkspace = targetWorkspaceId !== null ? workspaces.get(targetWorkspaceId) : null;
            if (presetIndex < 0 || targetWorkspaceId === null || !targetWorkspace) {
                return null;
            }
            const plan = prepareLayoutPresetApplication({
                nextWindowSequence,
                preset: layoutPresets[presetIndex],
                targetWorkspaceId,
                windowTypes,
                windows,
            });
            if (!plan) {
                return null;
            }
            /** @type {Array<string>} */
            const evictedIds = [];
            for (const record of windows.values()) {
                if (
                    record.workspaceId === targetWorkspaceId &&
                    !plan.reusedSingletonIds.has(record.windowId)
                ) {
                    evictedIds.push(record.windowId);
                }
            }
            return evictedIds;
        },
        getLayoutPresets: () => serializeLayoutPresets(layoutPresets),
        getMinSizeMap,
        getVisibleWorkspaceCount: () => visibleWorkspaceCount,
        getWindow: (windowId) => windows.get(windowId) ?? null,
        /**
         * @param {string} typeId
         * @param {number | null} [workspaceId]
         */
        getWindowCountByType(typeId, workspaceId = null) {
            let count = 0;
            for (const record of windows.values()) {
                if (record.typeId === typeId && (workspaceId === null || record.workspaceId === workspaceId)) {
                    count += 1;
                }
            }
            return count;
        },
        getWindowType: (typeId) => windowTypes.get(typeId) ?? null,
        getWindowTypes: () => [...windowTypes.values()].sort(compareWindowTypesByOrder),
        getWorkspace: (workspaceId) => workspaces.get(workspaceId) ?? null,
        getWorkspaceWindowIds(workspaceId = activeWorkspaceId) {
            const workspace = workspaces.get(workspaceId);
            return workspace ? listLeafWindowIds(workspace.root) : [];
        },
        getWorkspaceWindows(workspaceId = activeWorkspaceId) {
            /** @type {Array<TileWindowRecord>} */
            const records = [];
            for (const id of this.getWorkspaceWindowIds(workspaceId)) {
                const record = windows.get(id);
                if (record) {
                    records.push(record);
                }
            }
            return records;
        },
        hydrateState(rawSnapshot, hydrateOptions = {}) {
            return applySerializedState(rawSnapshot, "hydrate", {
                ...hydrateOptions,
                clearHistory: true,
            });
        },
        launchFromRibbon(typeId, launchOptions = {}) {
            const typeSpec = windowTypes.get(typeId);
            if (!typeSpec) {
                return null;
            }
            if (typeSpec.singleton || launchOptions?.forceNew === true) {
                return this.spawnWindow(typeId, launchOptions);
            }
            const targetRecord = resolveRibbonFocusTarget({
                activeWorkspaceId,
                focusOrderByWindowId,
                typeId,
                windows,
                workspaces,
            });
            if (targetRecord) {
                this.focusWindow(targetRecord.windowId, { switchWorkspace: true });
                return targetRecord;
            }
            return this.spawnWindow(typeId, launchOptions);
        },
        moveOrSwapWindow(sourceWindowId, dropTarget, moveOptions = {}) {
            const sourceRecord = windows.get(sourceWindowId);
            if (!dropTarget || !sourceRecord) {
                return false;
            }
            if (dropTarget.kind === "workspace") {
                return this.moveWindowToWorkspace(sourceWindowId, dropTarget.workspaceId, {
                    follow: Boolean(moveOptions.follow),
                    stageRect: moveOptions.stageRect,
                });
            }
            const workspace = workspaces.get(sourceRecord.workspaceId);
            if (!workspace?.root) {
                return false;
            }
            if (dropTarget.kind === "root") {
                if (countLeaves(workspace.root) <= 1) {
                    return false;
                }
                const wrapped = wrapRootWithLeaf(
                    removeLeaf(workspace.root, sourceWindowId),
                    sourceWindowId,
                    dropTarget.placement
                );
                if (getTreeDepth(wrapped) > MAX_SPLIT_DEPTH) {
                    return false;
                }
                pushUndoSnapshot();
                return commitTreeLayout(workspace, wrapped, sourceWindowId);
            }
            if (dropTarget.kind === "leaf" && dropTarget.targetWindowId !== sourceWindowId) {
                if (dropTarget.placement === "center") {
                    const swappedTree = swapLeaves(
                        workspace.root,
                        sourceWindowId,
                        dropTarget.targetWindowId
                    );
                    if (swappedTree === workspace.root) {
                        return false;
                    }
                    pushUndoSnapshot();
                    return commitTreeLayout(workspace, swappedTree, sourceWindowId);
                }
                const moved = moveLeaf(workspace.root, sourceWindowId, dropTarget.targetWindowId, dropTarget.placement);
                if (!moved.changed || getTreeDepth(moved.tree) > MAX_SPLIT_DEPTH) {
                    return false;
                }
                pushUndoSnapshot();
                return commitTreeLayout(workspace, moved.tree, sourceWindowId);
            }
            return false;
        },
        moveWindowToWorkspace(windowId, targetWorkspaceId, moveOptions = {}) {
            const normalizedTarget = normalizeWorkspaceId(targetWorkspaceId);
            const record = windows.get(windowId);
            if (!record || normalizedTarget === null || record.workspaceId === normalizedTarget) {
                return false;
            }
            const sourceWorkspace = workspaces.get(record.workspaceId);
            const targetWorkspace = workspaces.get(normalizedTarget);
            if (!sourceWorkspace || !targetWorkspace || countLeaves(targetWorkspace.root) >= MAX_WINDOWS_PER_WORKSPACE) {
                return false;
            }
            const targetChoice = resolveSpawnTarget(
                targetWorkspace,
                targetWorkspace.focusedWindowId,
                moveOptions.stageRect,
                moveOptions.splitWidthMultiplier ?? 1.0,
                getMinSizeMap()
            );
            const candidateTargetTree = insertLeaf(
                targetWorkspace.root, targetChoice.targetWindowId, windowId, "auto", targetChoice.autoAxis
            );
            if (getTreeDepth(candidateTargetTree) > MAX_SPLIT_DEPTH) {
                return false;
            }
            pushUndoSnapshot();
            removeWindowFromWorkspace(sourceWorkspace, windowId);
            targetWorkspace.root = candidateTargetTree;
            record.workspaceId = normalizedTarget;
            touchMru(targetWorkspace, windowId);
            visibleWorkspaceCount = Math.max(visibleWorkspaceCount, normalizedTarget);
            if (moveOptions.follow) {
                activeWorkspaceId = normalizedTarget;
                recordGlobalFocus(windowId);
            }
            emit("workspace", activeWorkspaceId);
            return true;
        },
        redoLastLayoutAction: () => applyHistoryTransition(redoStack, undoStack, "redo"),
        registerWindowType(registration) {
            registerTypeInternal(windowTypes, registration);
            invalidateMinSizeMap();
            emit("types", activeWorkspaceId);
        },
        renameWorkspace(workspaceId, label) {
            const workspace = workspaces.get(workspaceId);
            if (!workspace) {
                return false;
            }
            workspace.label = sanitizeLabel(label, MAX_WORKSPACE_LABEL_LENGTH, "") || null;
            emit("workspace", workspaceId);
            return true;
        },
        resetToEmpty() {
            undoStack.length = 0;
            redoStack.length = 0;
            layoutPresets = [];
            lastDrawerOpenStateByType.clear();
            windows.clear();
            focusOrderByWindowId.clear();
            globalFocusSequence = 0;
            invalidateMinSizeMap();
            for (let id = 1; id <= MAX_WORKSPACES; id += 1) {
                workspaces.set(id, createEmptyWorkspace(id));
            }
            activeWorkspaceId = 1;
            visibleWorkspaceCount = DEFAULT_VISIBLE_WORKSPACES;
            nextWindowSequence = 1;
            emit("reset", activeWorkspaceId);
        },
        resizeFocusedWindow(direction, delta = 0.06) {
            const axis =
                direction === "left" || direction === "right" ? "row"
                    : direction === "up" || direction === "down" ? "column" : null;
            if (!axis || !Number.isFinite(delta) || delta === 0) {
                return false;
            }
            const workspace = workspaces.get(activeWorkspaceId);
            if (!workspace?.root || !workspace.focusedWindowId) {
                return false;
            }
            const ancestor = findAncestorSplitForAxis(workspace.root, workspace.focusedWindowId, axis);
            const splitNode = ancestor ? findSplitNode(workspace.root, ancestor.splitId) : null;
            if (!ancestor || !splitNode) {
                return false;
            }
            const signedDelta = direction === "left" || direction === "up" ? -Math.abs(delta) : Math.abs(delta);
            const nextRatio = Math.round((splitNode.ratio + signedDelta) * 10_000) / 10_000;
            const nextTree = setSplitRatio(workspace.root, ancestor.splitId, nextRatio);
            if (nextTree === workspace.root) {
                return false;
            }
            pushUndoSnapshot();
            workspace.root = nextTree;
            emit("layout", workspace.id);
            return true;
        },
        saveLayoutPreset(name, workspaceId = activeWorkspaceId) {
            const targetWorkspaceId = normalizeWorkspaceId(workspaceId);
            const cleanName = sanitizeLabel(name, MAX_LAYOUT_PRESET_NAME_LENGTH, "");
            if (targetWorkspaceId === null || !cleanName) {
                return null;
            }
            const lowerName = cleanName.toLowerCase();
            const existingIndex = layoutPresets.findIndex((entry) => entry.name.toLowerCase() === lowerName);
            if (existingIndex < 0 && layoutPresets.length >= MAX_LAYOUT_PRESETS) {
                return null;
            }
            const existingIds = new Set(layoutPresets.map((entry) => entry.id));
            let presetId = existingIndex >= 0 ? layoutPresets[existingIndex].id : `preset-${nextPresetSequence}`;
            while (existingIndex < 0 && existingIds.has(presetId)) {
                nextPresetSequence += 1;
                presetId = `preset-${nextPresetSequence}`;
            }
            const built = buildLayoutPresetFromWorkspace(
                workspaces.get(targetWorkspaceId),
                windows,
                cleanName,
                presetId
            );
            if (!built) {
                return null;
            }
            if (existingIndex >= 0) {
                layoutPresets[existingIndex] = built;
            } else {
                nextPresetSequence += 1;
                layoutPresets.push(built);
            }
            emit("workspace", targetWorkspaceId);
            return serializeLayoutPresets([built])[0];
        },
        serializeState: serializeCurrentState,
        setHeaderVisibility(mode) {
            const normalized = mode === "auto" ? "auto" : "pinned";
            if (headerVisibility === normalized) {
                return;
            }
            headerVisibility = normalized;
            emit("chrome", activeWorkspaceId);
        },
        setLayoutMode(workspaceId, mode) {
            const workspace = workspaces.get(workspaceId);
            if (!workspace) {
                return false;
            }
            const normalized = mode === "maximized" ? "maximized" : "tiled";
            if (workspace.layoutMode === normalized) {
                return false;
            }
            workspace.layoutMode = normalized;
            emit("mode", workspaceId);
            return true;
        },
        setSplitRatio(workspaceId, splitId, nextRatio) {
            const workspace = workspaces.get(workspaceId);
            if (!workspace || !workspace.root) {
                return false;
            }
            const nextTree = setSplitRatio(workspace.root, splitId, nextRatio);
            if (nextTree === workspace.root) {
                return false;
            }
            redoStack.length = 0;
            workspace.root = nextTree;
            emit("layout", workspaceId);
            return true;
        },
        shrinkWorkspaces() {
            let highestRequired = Math.max(DEFAULT_VISIBLE_WORKSPACES, activeWorkspaceId);
            for (const workspace of workspaces.values()) {
                if (workspace.root !== null || workspace.label !== null) {
                    highestRequired = Math.max(highestRequired, workspace.id);
                }
            }
            if (highestRequired >= visibleWorkspaceCount) {
                return false;
            }
            visibleWorkspaceCount = highestRequired;
            emit("workspace", activeWorkspaceId);
            return true;
        },
        spawnWindow(typeId, spawnOptions = {}) {
            const typeSpec = windowTypes.get(typeId);
            if (!typeSpec) {
                return null;
            }
            // Enforce hard single-window cardinality across all workspaces 1..9.
            if (typeSpec.singleton) {
                const existing = findExistingSingleton(typeId);
                if (existing) {
                    this.focusWindow(existing.windowId, { switchWorkspace: true });
                    return existing;
                }
            }
            const targetWorkspaceId = normalizeWorkspaceId(spawnOptions.workspaceId) ?? activeWorkspaceId;
            const workspace = workspaces.get(targetWorkspaceId);
            if (!workspace || windows.size >= MAX_TOTAL_WINDOWS || countLeaves(workspace.root) >= MAX_WINDOWS_PER_WORKSPACE) {
                return null;
            }
            let candidateSequence = nextWindowSequence;
            while (windows.has(`win-${candidateSequence}`)) {
                candidateSequence += 1;
            }
            const windowId = `win-${candidateSequence}`;
            const existingSameTypeCount = this.getWindowCountByType(typeId);
            const defaultTitle =
                existingSameTypeCount > 0 ? `${typeSpec.title} ${existingSameTypeCount + 1}` : typeSpec.title;
            const inheritedDrawerOpenState = lastDrawerOpenStateByType.get(typeSpec.typeId) ?? null;
            const explicitDrawerOverrides =
                spawnOptions.drawerState && typeof spawnOptions.drawerState === "object"
                    ? spawnOptions.drawerState
                    : null;
            const initialDrawerOverrides =
                inheritedDrawerOpenState !== null && explicitDrawerOverrides !== null
                    ? { ...inheritedDrawerOpenState, ...explicitDrawerOverrides }
                    : (explicitDrawerOverrides ?? inheritedDrawerOpenState ?? undefined);
            const record = {
                badge: null,
                dirty: false,
                drawerState: createDefaultDrawerState(initialDrawerOverrides),
                icon: typeSpec.icon,
                launchParams: spawnOptions.launchParams !== undefined ? spawnOptions.launchParams : null,
                pluginId: typeSpec.pluginId,
                restoredState: null,
                subtitle: sanitizeLabel(spawnOptions.subtitle ?? "", MAX_TITLE_LENGTH, ""),
                title: sanitizeLabel(spawnOptions.title, MAX_TITLE_LENGTH, defaultTitle),
                typeId: typeSpec.typeId,
                windowId,
                workspaceId: targetWorkspaceId,
            };

            const targetChoice = resolveSpawnTarget(
                workspace,
                spawnOptions.targetWindowId ?? workspace.focusedWindowId,
                spawnOptions.stageRect,
                spawnOptions.splitWidthMultiplier ?? 1.0,
                getMinSizeMap()
            );
            const candidateTree = insertLeaf(
                workspace.root,
                targetChoice.targetWindowId,
                windowId,
                spawnOptions.placement ?? "auto",
                spawnOptions.axis ?? targetChoice.autoAxis
            );
            if (getTreeDepth(candidateTree) > MAX_SPLIT_DEPTH) {
                return null;
            }

            redoStack.length = 0;
            nextWindowSequence = candidateSequence + 1;
            windows.set(windowId, record);
            invalidateMinSizeMap();
            workspace.root = candidateTree;
            touchMru(workspace, windowId);
            visibleWorkspaceCount = Math.max(visibleWorkspaceCount, targetWorkspaceId);
            emit("window-opened", targetWorkspaceId);
            return record;
        },
        subscribe(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        swapSpatialNeighbor(direction, stageRect) {
            const resolved = resolveActiveSpatialNeighbor(direction, stageRect);
            if (!resolved) {
                return false;
            }
            pushUndoSnapshot();
            resolved.workspace.root = swapLeaves(
                resolved.workspace.root,
                resolved.focusedWindowId,
                resolved.neighborId
            );
            emit("layout", activeWorkspaceId);
            return true;
        },
        swapWorkspaces(workspaceIdA, workspaceIdB) {
            const idA = normalizeWorkspaceId(workspaceIdA);
            const idB = normalizeWorkspaceId(workspaceIdB);
            if (idA === null || idB === null || idA === idB) {
                return false;
            }
            const workspaceA = workspaces.get(idA);
            const workspaceB = workspaces.get(idB);
            if (!workspaceA || !workspaceB) {
                return false;
            }
            pushUndoSnapshot();
            for (const key of WORKSPACE_SWAP_KEYS) {
                const temp = workspaceA[key];
                workspaceA[key] = workspaceB[key];
                workspaceB[key] = temp;
            }
            for (const record of windows.values()) {
                if (record.workspaceId === idA) {
                    record.workspaceId = idB;
                } else if (record.workspaceId === idB) {
                    record.workspaceId = idA;
                }
            }
            if (workspaceA.root !== null || workspaceA.label !== null) {
                visibleWorkspaceCount = Math.max(visibleWorkspaceCount, idA);
            }
            if (workspaceB.root !== null || workspaceB.label !== null) {
                visibleWorkspaceCount = Math.max(visibleWorkspaceCount, idB);
            }
            if (activeWorkspaceId === idA || activeWorkspaceId === idB) {
                recordGlobalFocus(workspaces.get(activeWorkspaceId)?.focusedWindowId ?? null);
            }
            emit("layout", activeWorkspaceId);
            return true;
        },
        switchWorkspace(workspaceId) {
            const normalized = normalizeWorkspaceId(workspaceId);
            if (normalized === null) {
                return false;
            }
            if (normalized === activeWorkspaceId) {
                return true;
            }
            activeWorkspaceId = normalized;
            visibleWorkspaceCount = Math.max(visibleWorkspaceCount, normalized);
            recordGlobalFocus(workspaces.get(normalized)?.focusedWindowId ?? null);
            emit("workspace", normalized);
            return true;
        },
        toggleMaximizeMode(workspaceId = activeWorkspaceId) {
            const workspace = workspaces.get(workspaceId);
            if (!workspace) {
                return false;
            }
            workspace.layoutMode = workspace.layoutMode === "maximized" ? "tiled" : "maximized";
            emit("mode", workspaceId);
            return true;
        },
        toggleSplitAxis(windowId) {
            const record = windows.get(windowId);
            const workspace = record ? workspaces.get(record.workspaceId) : null;
            if (!record || !workspace?.root) {
                return false;
            }
            const nextTree = toggleSplitAxis(workspace.root, windowId);
            if (nextTree === workspace.root) {
                return false;
            }
            pushUndoSnapshot();
            workspace.root = nextTree;
            emit("layout", record.workspaceId);
            return true;
        },
        trimMemory() {
            let trimmedCount = 0;
            for (const stack of [undoStack, redoStack]) {
                const cutoff = Math.max(0, stack.length - MAX_RETAINED_HISTORY_CAPTURED_STATES);
                for (let index = 0; index < cutoff; index += 1) {
                    const snapshot = stack[index];
                    if (snapshot && typeof snapshot === "object") {
                        if ("__restoredStates" in snapshot) {
                            delete snapshot.__restoredStates;
                            trimmedCount += 1;
                        }
                        if ("__reverseRestoredStates" in snapshot) {
                            delete snapshot.__reverseRestoredStates;
                            trimmedCount += 1;
                        }
                    }
                }
            }
            return trimmedCount;
        },
        undoLastLayoutAction: () => applyHistoryTransition(undoStack, redoStack, "undo"),
        unloadPluginWindows(pluginId) {
            const removedWindowIds = removeMatchingWindows((record) => record.pluginId === pluginId);
            const scrubbedHistory = scrubHistoryStacks(
                (item) => item.pluginId === pluginId,
                removedWindowIds
            );
            if (removedWindowIds.length > 0 || scrubbedHistory) {
                redoStack.length = 0;
            }
            if (removedWindowIds.length > 0) {
                emit("plugin-unloaded", activeWorkspaceId);
            }
            return removedWindowIds.length;
        },
        unregisterWindowType(typeId) {
            if (!windowTypes.has(typeId)) {
                return false;
            }
            windowTypes.delete(typeId);
            invalidateMinSizeMap();
            const removedWindowIds = removeMatchingWindows((record) => record.typeId === typeId);
            scrubHistoryStacks((item) => item.typeId === typeId, removedWindowIds);
            redoStack.length = 0;
            emit(removedWindowIds.length > 0 ? "plugin-unloaded" : "types", activeWorkspaceId);
            return true;
        },
        updateWindowDrawerState(windowId, patch, updateOptions = {}) {
            const record = windows.get(windowId);
            if (!record || !patch || typeof patch !== "object") {
                return false;
            }
            const previousDrawerState = record.drawerState;
            const nextDrawerState = createDefaultDrawerState({ ...previousDrawerState, ...patch });
            if (areDrawerStatesEqual(previousDrawerState, nextDrawerState)) {
                return false;
            }
            record.drawerState = nextDrawerState;
            if (updateOptions?.recordLastDrawerOpenState === true) {
                recordLastDrawerOpenTransition(record.typeId, previousDrawerState, nextDrawerState);
            }
            emit("window-meta", record.workspaceId);
            return true;
        },
        updateWindowMeta(windowId, patch) {
            const record = windows.get(windowId);
            if (!record || !patch || typeof patch !== "object") {
                return false;
            }
            const nextTitle = typeof patch.title === "string"
                ? sanitizeLabel(patch.title, MAX_TITLE_LENGTH, record.title)
                : record.title;
            const nextSubtitle = typeof patch.subtitle === "string"
                ? sanitizeLabel(patch.subtitle, MAX_TITLE_LENGTH, "")
                : (record.subtitle ?? "");
            const nextDirty = typeof patch.dirty === "boolean" ? patch.dirty : record.dirty;
            const nextIcon =
                typeof patch.icon === "string"
                    ? sanitizeLabel(patch.icon, MAX_ICON_NAME_LENGTH, record.icon)
                    : record.icon;
            const nextBadge = "badge" in patch ? (patch.badge ?? null) : record.badge;
            if (
                nextTitle === record.title && nextSubtitle === (record.subtitle ?? "") &&
                nextDirty === record.dirty && nextIcon === record.icon &&
                areBadgesEqual(record.badge, nextBadge)
            ) {
                return false;
            }
            record.title = nextTitle;
            record.subtitle = nextSubtitle;
            record.dirty = nextDirty;
            record.icon = nextIcon;
            record.badge = nextBadge;
            emit("window-meta", record.workspaceId);
            return true;
        },
    };

    return store;
}
