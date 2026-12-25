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
    deserializeTreeFlat,
    findLeaf,
    getTreeDepth,
    insertLeaf,
    listLeafWindowIds,
    moveLeaf,
    removeLeaf,
    serializeTreeFlat,
    setSplitRatio,
    swapLeaves,
    toggleSplitAxis,
    wrapRootWithLeaf,
} from "./bsp_tree.js";
import { chooseDwindleAxis, computeStageLayout, findSpatialNeighbor } from "./layout_solver.js";
import {
    DEFAULT_VISIBLE_WORKSPACES,
    MAX_SPLIT_DEPTH,
    MAX_TITLE_LENGTH,
    MAX_TOTAL_WINDOWS,
    MAX_UNDO_HISTORY,
    MAX_WINDOWS_PER_WORKSPACE,
    MAX_WORKSPACE_LABEL_LENGTH,
    MAX_WORKSPACES,
    SERIALIZED_STATE_VERSION,
    clampFiniteNumber,
    createDefaultDrawerState,
    isSafeObjectKey,
    sanitizeLabel,
} from "./tile_types.js";

const MAX_SAFE_WINDOW_SEQUENCE = Number.MAX_SAFE_INTEGER - 1_000_000;
const MAX_WINDOW_ID_LENGTH = 64;
const WINDOW_SEQUENCE_ID_PATTERN = /^win-(\d+)$/;

/**
 * Creates a reactive multi-workspace tiling state store with zero DOM dependencies.
 * @param {{ windowTypes?: Array<Record<string, any>> }} [options] Initial configuration.
 * @returns {TileWorkspaceStore}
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
    /** @type {Set<(change: { reason: string, workspaceId: number }) => void>} */
    const listeners = new Set();
    /** @type {Array<Record<string, unknown>>} */
    const undoStack = [];

    let activeWorkspaceId = 1;
    let visibleWorkspaceCount = DEFAULT_VISIBLE_WORKSPACES;
    let nextWindowSequence = 1;
    /** @type {"auto" | "pinned"} */
    let headerVisibility = "pinned";

    const emit = (reason, workspaceId = activeWorkspaceId) => {
        for (const listener of [...listeners]) {
            listener({ reason, workspaceId });
        }
    };

    const pushUndoSnapshot = (restoredStatesByWindowId = null) => {
        const snapshot = captureSerializedState();
        if (restoredStatesByWindowId && restoredStatesByWindowId.size > 0) {
            snapshot.__restoredStates = restoredStatesByWindowId;
        }
        undoStack.push(snapshot);
        if (undoStack.length > MAX_UNDO_HISTORY) {
            undoStack.shift();
        }
    };

    const getMinSizeMap = () => {
        const minSizeMap = new Map();
        for (const record of windows.values()) {
            const typeSpec = windowTypes.get(record.typeId);
            if (typeSpec && (typeSpec.minWidthPx || typeSpec.minHeightPx)) {
                minSizeMap.set(record.windowId, {
                    height: typeSpec.minHeightPx ?? 0,
                    width: typeSpec.minWidthPx ?? 0,
                });
            }
        }
        return minSizeMap;
    };

    const captureSerializedState = () => {
        const workspaceList = [];
        for (let id = 1; id <= MAX_WORKSPACES; id += 1) {
            const workspace = workspaces.get(id);
            const flatTree = serializeTreeFlat(workspace.root);
            workspaceList.push({
                focusedWindowId: workspace.focusedWindowId,
                id: workspace.id,
                label: workspace.label,
                layoutMode: workspace.layoutMode,
                mruWindowIds: [...workspace.mruWindowIds],
                nodes: flatTree.nodes,
                rootNodeId: flatTree.rootNodeId,
            });
        }
        const windowList = [];
        for (const record of windows.values()) {
            windowList.push({
                drawerState: { ...record.drawerState },
                icon: record.icon,
                pluginId: record.pluginId,
                subtitle: typeof record.subtitle === "string" ? record.subtitle : "",
                title: record.title,
                typeId: record.typeId,
                windowId: record.windowId,
                workspaceId: record.workspaceId,
            });
        }
        return {
            activeWorkspaceId,
            headerVisibility,
            nextWindowSequence,
            version: SERIALIZED_STATE_VERSION,
            visibleWorkspaceCount,
            windows: windowList,
            workspaces: workspaceList,
        };
    };

    const applySerializedState = (rawSnapshot, recordEmitReason, hydrateOptions = {}) => {
        if (!rawSnapshot || typeof rawSnapshot !== "object") {
            return false;
        }
        if (rawSnapshot.version !== SERIALIZED_STATE_VERSION) {
            return false;
        }
        if (!Array.isArray(rawSnapshot.workspaces) || !Array.isArray(rawSnapshot.windows)) {
            return false;
        }

        const nextWindows = new Map();
        const usedSingletonTypes = new Set();
        let maxParsedSequence = 1;
        for (const item of rawSnapshot.windows) {
            if (!item || typeof item !== "object" || nextWindows.size >= MAX_TOTAL_WINDOWS) {
                continue;
            }
            const typeSpec = windowTypes.get(item.typeId);
            if (
                !typeSpec ||
                !isSafeObjectKey(item.windowId) ||
                item.windowId.length > MAX_WINDOW_ID_LENGTH ||
                nextWindows.has(item.windowId)
            ) {
                continue;
            }
            const workspaceId = normalizeWorkspaceId(item.workspaceId);
            if (workspaceId === null) {
                continue;
            }
            if (typeof typeSpec.canRestore === "function") {
                try {
                    if (typeSpec.canRestore() === false) {
                        continue;
                    }
                } catch {
                    continue;
                }
            }
            if (
                typeof hydrateOptions.isWindowEligible === "function" &&
                !hydrateOptions.isWindowEligible(item, typeSpec)
            ) {
                continue;
            }
            if (typeSpec.singleton) {
                if (usedSingletonTypes.has(typeSpec.typeId)) {
                    continue;
                }
                usedSingletonTypes.add(typeSpec.typeId);
            }
            const seqMatch = WINDOW_SEQUENCE_ID_PATTERN.exec(item.windowId);
            if (seqMatch) {
                const parsed = Number.parseInt(seqMatch[1], 10);
                if (Number.isSafeInteger(parsed) && parsed > 0 && parsed < MAX_SAFE_WINDOW_SEQUENCE) {
                    maxParsedSequence = Math.max(maxParsedSequence, parsed + 1);
                }
            }
            const liveRecord = hydrateOptions.preserveLiveWindowMeta
                ? windows.get(item.windowId) ?? null
                : null;
            const preserveLive = liveRecord !== null && liveRecord.typeId === typeSpec.typeId;
            const restoredStates =
                rawSnapshot.__restoredStates instanceof Map ? rawSnapshot.__restoredStates : null;
            const restoredState =
                !preserveLive && restoredStates?.has(item.windowId)
                    ? restoredStates.get(item.windowId)
                    : null;
            nextWindows.set(item.windowId, {
                badge: preserveLive ? (liveRecord.badge ? { ...liveRecord.badge } : null) : null,
                dirty: preserveLive ? Boolean(liveRecord.dirty) : false,
                drawerState: preserveLive
                    ? { ...liveRecord.drawerState }
                    : createDefaultDrawerState(item.drawerState),
                icon: preserveLive
                    ? liveRecord.icon
                    : typeof item.icon === "string" && item.icon
                      ? item.icon
                      : typeSpec.icon,
                launchParams: null,
                pluginId: typeSpec.pluginId,
                restoredState,
                subtitle: preserveLive
                    ? (liveRecord.subtitle ?? "")
                    : sanitizeLabel(item.subtitle ?? "", MAX_TITLE_LENGTH, ""),
                title: preserveLive
                    ? liveRecord.title
                    : sanitizeLabel(item.title, MAX_TITLE_LENGTH, typeSpec.title),
                typeId: typeSpec.typeId,
                windowId: item.windowId,
                workspaceId,
            });
        }

        const nextWorkspaces = new Map();
        for (let id = 1; id <= MAX_WORKSPACES; id += 1) {
            nextWorkspaces.set(id, createEmptyWorkspace(id));
        }

        for (const rawWorkspace of rawSnapshot.workspaces) {
            const workspaceId = normalizeWorkspaceId(rawWorkspace?.id);
            if (workspaceId === null) {
                continue;
            }
            const allowedIds = new Set();
            for (const record of nextWindows.values()) {
                if (record.workspaceId === workspaceId) {
                    allowedIds.add(record.windowId);
                }
            }
            let tree = deserializeTreeFlat(
                { nodes: rawWorkspace.nodes, rootNodeId: rawWorkspace.rootNodeId },
                allowedIds
            );
            const presentIds = new Set(listLeafWindowIds(tree));
            for (const missingId of allowedIds) {
                if (!presentIds.has(missingId) && countLeaves(tree) < MAX_WINDOWS_PER_WORKSPACE) {
                    const shallowestTargetId = findShallowestLeafWindowId(tree);
                    const candidateTree = insertLeaf(
                        tree,
                        shallowestTargetId,
                        missingId,
                        "auto",
                        "row"
                    );
                    if (getTreeDepth(candidateTree) <= MAX_SPLIT_DEPTH) {
                        tree = candidateTree;
                        presentIds.add(missingId);
                    }
                }
            }
            const leafIds = listLeafWindowIds(tree);
            const leafSet = new Set(leafIds);
            /** @type {Array<string>} */
            const mru = [];
            const seenMruIds = new Set();
            if (Array.isArray(rawWorkspace.mruWindowIds)) {
                for (const id of rawWorkspace.mruWindowIds) {
                    if (leafSet.has(id) && !seenMruIds.has(id)) {
                        seenMruIds.add(id);
                        mru.push(id);
                    }
                }
            }
            for (const leafId of leafIds) {
                if (!seenMruIds.has(leafId)) {
                    seenMruIds.add(leafId);
                    mru.push(leafId);
                }
            }
            const focusedWindowId = leafSet.has(rawWorkspace.focusedWindowId)
                ? rawWorkspace.focusedWindowId
                : (mru[0] ?? null);
            const targetWorkspace = nextWorkspaces.get(workspaceId);
            targetWorkspace.label =
                typeof rawWorkspace.label === "string"
                    ? sanitizeLabel(rawWorkspace.label, MAX_WORKSPACE_LABEL_LENGTH, "") || null
                    : null;
            targetWorkspace.layoutMode =
                rawWorkspace.layoutMode === "maximized" ? "maximized" : "tiled";
            targetWorkspace.root = tree;
            targetWorkspace.mruWindowIds = mru;
            targetWorkspace.focusedWindowId = focusedWindowId;
        }

        for (const [windowId, record] of [...nextWindows.entries()]) {
            const ownerWorkspace = nextWorkspaces.get(record.workspaceId);
            if (!ownerWorkspace || !findLeaf(ownerWorkspace.root, windowId)) {
                nextWindows.delete(windowId);
            }
        }

        windows.clear();
        for (const [id, record] of nextWindows.entries()) {
            windows.set(id, record);
        }
        workspaces.clear();
        for (const [id, workspace] of nextWorkspaces.entries()) {
            workspaces.set(id, workspace);
        }

        activeWorkspaceId = normalizeWorkspaceId(rawSnapshot.activeWorkspaceId) ?? 1;
        let maxOccupied = DEFAULT_VISIBLE_WORKSPACES;
        for (const workspace of workspaces.values()) {
            if (workspace.root !== null || workspace.label !== null) {
                maxOccupied = Math.max(maxOccupied, workspace.id);
            }
        }
        const savedVisible = clampFiniteNumber(
            rawSnapshot.visibleWorkspaceCount,
            DEFAULT_VISIBLE_WORKSPACES,
            MAX_WORKSPACES,
            DEFAULT_VISIBLE_WORKSPACES
        );
        visibleWorkspaceCount = Math.max(savedVisible, activeWorkspaceId, maxOccupied);
        if (!hydrateOptions.preserveHeaderVisibility) {
            headerVisibility = rawSnapshot.headerVisibility === "auto" ? "auto" : "pinned";
        }
        const restoredSequence =
            Number.isSafeInteger(rawSnapshot.nextWindowSequence) &&
            rawSnapshot.nextWindowSequence > 0 &&
            rawSnapshot.nextWindowSequence <= MAX_SAFE_WINDOW_SEQUENCE
                ? rawSnapshot.nextWindowSequence
                : 1;
        nextWindowSequence = Math.min(
            MAX_SAFE_WINDOW_SEQUENCE,
            Math.max(maxParsedSequence, restoredSequence)
        );

        emit(recordEmitReason, activeWorkspaceId);
        return true;
    };

    const touchMru = (workspace, windowId) => {
        workspace.mruWindowIds = [
            windowId,
            ...workspace.mruWindowIds.filter((entryId) => entryId !== windowId),
        ];
        workspace.focusedWindowId = windowId;
    };

    const removeWindowFromWorkspace = (workspace, windowId) => {
        workspace.root = removeLeaf(workspace.root, windowId);
        workspace.mruWindowIds = workspace.mruWindowIds.filter((entryId) => entryId !== windowId);
        if (workspace.focusedWindowId === windowId) {
            const survivingIds = listLeafWindowIds(workspace.root);
            const nextFocused =
                workspace.mruWindowIds.find((entryId) => survivingIds.includes(entryId)) ??
                survivingIds[0] ??
                null;
            workspace.focusedWindowId = nextFocused;
        }
    };

    const resolveSpawnTarget = (workspace, requestedTargetId, stageRect, splitWidthMultiplier) => {
        if (!workspace.root) {
            return { autoAxis: /** @type {BspAxis} */ ("row"), targetWindowId: null };
        }
        const defaultTargetId =
            requestedTargetId && findLeaf(workspace.root, requestedTargetId)
                ? requestedTargetId
                : (workspace.focusedWindowId ?? listLeafWindowIds(workspace.root)[0]);
        if (!stageRect || stageRect.width <= 0 || stageRect.height <= 0) {
            return { autoAxis: /** @type {BspAxis} */ ("row"), targetWindowId: defaultTargetId };
        }
        const layout = computeStageLayout(workspace.root, stageRect, {
            minSizeByWindowId: getMinSizeMap(),
        });
        const focusedRect = layout.leafRects.get(defaultTargetId);
        if (focusedRect && canComfortablySplit(focusedRect)) {
            return {
                autoAxis: /** @type {BspAxis} */ (
                    chooseDwindleAxis(focusedRect, splitWidthMultiplier)
                ),
                targetWindowId: defaultTargetId,
            };
        }
        let largestId = defaultTargetId;
        let largestArea = -1;
        for (const [windowId, rect] of layout.leafRects.entries()) {
            const area = rect.width * rect.height;
            if (canComfortablySplit(rect) && area > largestArea) {
                largestArea = area;
                largestId = windowId;
            }
        }
        const chosenRect = layout.leafRects.get(largestId) ?? focusedRect;
        return {
            autoAxis: /** @type {BspAxis} */ (chooseDwindleAxis(chosenRect, splitWidthMultiplier)),
            targetWindowId: largestId,
        };
    };

    const findExistingSingleton = (typeId) => {
        for (const record of store.getWorkspaceWindows(activeWorkspaceId)) {
            if (record.typeId === typeId) {
                return record;
            }
        }
        for (const record of windows.values()) {
            if (record.typeId === typeId) {
                return record;
            }
        }
        return null;
    };

    const store = {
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
            }
            const workspace = workspaces.get(record.workspaceId);
            windows.delete(windowId);
            if (workspace) {
                removeWindowFromWorkspace(workspace, windowId);
            }
            emit("window-closed", record.workspaceId);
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

        findEntityHostWindowType() {
            const candidates = [...windowTypes.values()].filter(
                (typeSpec) =>
                    Array.isArray(typeSpec.capabilities) &&
                    typeSpec.capabilities.includes("nom_entity_host")
            );
            if (candidates.length === 0) {
                return null;
            }
            candidates.sort(compareWindowTypesForPrecedence);
            return candidates[0];
        },

        findVaultFileHostWindowType() {
            const candidates = [...windowTypes.values()].filter(
                (typeSpec) =>
                    Array.isArray(typeSpec.capabilities) &&
                    typeSpec.capabilities.includes("vault_file_host")
            );
            if (candidates.length === 0) {
                return null;
            }
            candidates.sort(compareWindowTypesForPrecedence);
            return candidates[0];
        },

        focusSpatialNeighbor(direction, stageRect) {
            const workspace = workspaces.get(activeWorkspaceId);
            if (!workspace || !workspace.root || !workspace.focusedWindowId) {
                return null;
            }
            const layout = computeStageLayout(workspace.root, stageRect, {
                minSizeByWindowId: getMinSizeMap(),
            });
            const neighborId = findSpatialNeighbor(
                layout.leafRects,
                workspace.focusedWindowId,
                direction
            );
            if (!neighborId) {
                return null;
            }
            touchMru(workspace, neighborId);
            emit("focus", activeWorkspaceId);
            return neighborId;
        },

        focusWindow(windowId, focusOptions = {}) {
            const record = windows.get(windowId);
            if (!record) {
                return false;
            }
            const workspace = workspaces.get(record.workspaceId);
            if (!workspace) {
                return false;
            }
            let workspaceChanged = false;
            if (focusOptions.switchWorkspace !== false && record.workspaceId !== activeWorkspaceId) {
                activeWorkspaceId = record.workspaceId;
                visibleWorkspaceCount = Math.max(visibleWorkspaceCount, activeWorkspaceId);
                workspaceChanged = true;
            }
            if (
                !workspaceChanged &&
                workspace.focusedWindowId === windowId &&
                workspace.mruWindowIds[0] === windowId
            ) {
                return true;
            }
            touchMru(workspace, windowId);
            emit(workspaceChanged ? "workspace" : "focus", record.workspaceId);
            return true;
        },

        getActiveWorkspace: () => workspaces.get(activeWorkspaceId),
        getActiveWorkspaceId: () => activeWorkspaceId,
        getAllWindows: () => [...windows.values()],
        getDefaultWindowType() {
            const candidates = [...windowTypes.values()].filter((typeSpec) => typeSpec.default);
            if (candidates.length === 0) {
                return null;
            }
            candidates.sort(compareWindowTypesForPrecedence);
            return candidates[0];
        },
        getHeaderVisibility: () => headerVisibility,
        getMinSizeMap,
        getVisibleWorkspaceCount: () => visibleWorkspaceCount,
        getWindow: (windowId) => windows.get(windowId) ?? null,
        getWindowCountByType(typeId, workspaceId = null) {
            let count = 0;
            for (const record of windows.values()) {
                if (
                    record.typeId === typeId &&
                    (workspaceId === null || record.workspaceId === workspaceId)
                ) {
                    count += 1;
                }
            }
            return count;
        },
        getWindowType: (typeId) => windowTypes.get(typeId) ?? null,
        getWindowTypes: () => [...windowTypes.values()].sort(compareWindowTypesByOrder),
        getWorkspace: (workspaceId) => workspaces.get(workspaceId) ?? null,
        getWorkspaceWindows(workspaceId = activeWorkspaceId) {
            const workspace = workspaces.get(workspaceId);
            if (!workspace) {
                return [];
            }
            return listLeafWindowIds(workspace.root)
                .map((id) => windows.get(id))
                .filter(Boolean);
        },

        hydrateState(rawSnapshot, hydrateOptions = {}) {
            undoStack.length = 0;
            return applySerializedState(rawSnapshot, "hydrate", hydrateOptions);
        },

        launchFromRibbon(typeId, launchOptions = {}) {
            const typeSpec = windowTypes.get(typeId);
            if (!typeSpec) {
                return null;
            }
            if (typeSpec.singleton) {
                const existing = findExistingSingleton(typeId);
                if (existing) {
                    this.focusWindow(existing.windowId, { switchWorkspace: true });
                    return existing;
                }
            }
            return this.spawnWindow(typeId, launchOptions);
        },

        moveOrSwapWindow(sourceWindowId, dropTarget, moveOptions = {}) {
            if (!dropTarget || !windows.has(sourceWindowId)) {
                return false;
            }
            if (dropTarget.kind === "workspace") {
                return this.moveWindowToWorkspace(sourceWindowId, dropTarget.workspaceId, {
                    follow: Boolean(moveOptions.follow),
                    stageRect: moveOptions.stageRect,
                });
            }
            const record = windows.get(sourceWindowId);
            const workspace = workspaces.get(record.workspaceId);
            if (!workspace || !workspace.root) {
                return false;
            }
            if (dropTarget.kind === "root") {
                if (countLeaves(workspace.root) <= 1) {
                    return false;
                }
                pushUndoSnapshot();
                const detached = removeLeaf(workspace.root, sourceWindowId);
                const wrapped = wrapRootWithLeaf(detached, sourceWindowId, dropTarget.placement);
                if (getTreeDepth(wrapped) > MAX_SPLIT_DEPTH) {
                    undoStack.pop();
                    return false;
                }
                workspace.root = wrapped;
                touchMru(workspace, sourceWindowId);
                emit("layout", workspace.id);
                return true;
            }
            if (dropTarget.kind === "leaf") {
                if (dropTarget.targetWindowId === sourceWindowId) {
                    return false;
                }
                if (dropTarget.placement === "center") {
                    pushUndoSnapshot();
                    workspace.root = swapLeaves(
                        workspace.root,
                        sourceWindowId,
                        dropTarget.targetWindowId
                    );
                    touchMru(workspace, sourceWindowId);
                    emit("layout", workspace.id);
                    return true;
                }
                pushUndoSnapshot();
                const moved = moveLeaf(
                    workspace.root,
                    sourceWindowId,
                    dropTarget.targetWindowId,
                    dropTarget.placement
                );
                if (!moved.changed || getTreeDepth(moved.tree) > MAX_SPLIT_DEPTH) {
                    undoStack.pop();
                    return false;
                }
                workspace.root = moved.tree;
                touchMru(workspace, sourceWindowId);
                emit("layout", workspace.id);
                return true;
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
            if (countLeaves(targetWorkspace.root) >= MAX_WINDOWS_PER_WORKSPACE) {
                return false;
            }
            const targetChoice = resolveSpawnTarget(
                targetWorkspace,
                targetWorkspace.focusedWindowId,
                moveOptions.stageRect,
                moveOptions.splitWidthMultiplier ?? 1.0
            );
            const candidateTargetTree = insertLeaf(
                targetWorkspace.root,
                targetChoice.targetWindowId,
                windowId,
                "auto",
                targetChoice.autoAxis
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
            }
            emit("workspace", activeWorkspaceId);
            return true;
        },

        registerWindowType(registration) {
            registerTypeInternal(windowTypes, registration);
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
            windows.clear();
            for (let id = 1; id <= MAX_WORKSPACES; id += 1) {
                workspaces.set(id, createEmptyWorkspace(id));
            }
            activeWorkspaceId = 1;
            visibleWorkspaceCount = DEFAULT_VISIBLE_WORKSPACES;
            nextWindowSequence = 1;
            emit("reset", activeWorkspaceId);
        },

        serializeState: captureSerializedState,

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
            workspace.root = nextTree;
            emit("layout", workspaceId);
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
            const targetWorkspaceId =
                normalizeWorkspaceId(spawnOptions.workspaceId) ?? activeWorkspaceId;
            const workspace = workspaces.get(targetWorkspaceId);
            if (
                windows.size >= MAX_TOTAL_WINDOWS ||
                countLeaves(workspace.root) >= MAX_WINDOWS_PER_WORKSPACE
            ) {
                return null;
            }
            let candidateSequence = nextWindowSequence;
            while (windows.has(`win-${candidateSequence}`)) {
                candidateSequence += 1;
            }
            const windowId = `win-${candidateSequence}`;

            const existingSameTypeCount = this.getWindowCountByType(typeId);
            const defaultTitle =
                existingSameTypeCount > 0
                    ? `${typeSpec.title} ${existingSameTypeCount + 1}`
                    : typeSpec.title;
            const record = {
                badge: null,
                dirty: false,
                drawerState: createDefaultDrawerState(spawnOptions.drawerState),
                icon: typeSpec.icon,
                launchParams:
                    spawnOptions.launchParams !== undefined ? spawnOptions.launchParams : null,
                pluginId: typeSpec.pluginId,
                restoredState: null,
                subtitle: sanitizeLabel(spawnOptions.subtitle ?? "", MAX_TITLE_LENGTH, ""),
                title: sanitizeLabel(spawnOptions.title, MAX_TITLE_LENGTH, defaultTitle),
                typeId: typeSpec.typeId,
                windowId,
                workspaceId: targetWorkspaceId,
            };

            const placement = spawnOptions.placement ?? "auto";
            const targetChoice = resolveSpawnTarget(
                workspace,
                spawnOptions.targetWindowId ?? workspace.focusedWindowId,
                spawnOptions.stageRect,
                spawnOptions.splitWidthMultiplier ?? 1.0
            );
            const candidateTree = insertLeaf(
                workspace.root,
                targetChoice.targetWindowId,
                windowId,
                placement,
                spawnOptions.axis ?? targetChoice.autoAxis
            );
            if (getTreeDepth(candidateTree) > MAX_SPLIT_DEPTH) {
                return null;
            }

            nextWindowSequence = candidateSequence + 1;
            windows.set(windowId, record);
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
            const workspace = workspaces.get(activeWorkspaceId);
            if (!workspace || !workspace.root || !workspace.focusedWindowId) {
                return false;
            }
            const layout = computeStageLayout(workspace.root, stageRect, {
                minSizeByWindowId: getMinSizeMap(),
            });
            const neighborId = findSpatialNeighbor(
                layout.leafRects,
                workspace.focusedWindowId,
                direction
            );
            if (!neighborId) {
                return false;
            }
            pushUndoSnapshot();
            workspace.root = swapLeaves(workspace.root, workspace.focusedWindowId, neighborId);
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
            if (!record) {
                return false;
            }
            const workspace = workspaces.get(record.workspaceId);
            if (!workspace || !workspace.root) {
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

        undoLastLayoutAction() {
            const previous = undoStack.pop();
            if (!previous) {
                return false;
            }
            return applySerializedState(previous, "undo", {
                preserveHeaderVisibility: true,
                preserveLiveWindowMeta: true,
            });
        },

        unloadPluginWindows(pluginId) {
            let removedCount = 0;
            for (const record of [...windows.values()]) {
                if (record.pluginId === pluginId) {
                    const workspace = workspaces.get(record.workspaceId);
                    windows.delete(record.windowId);
                    if (workspace) {
                        removeWindowFromWorkspace(workspace, record.windowId);
                    }
                    removedCount += 1;
                }
            }
            if (removedCount > 0) {
                emit("plugin-unloaded", activeWorkspaceId);
            }
            return removedCount;
        },

        unregisterWindowType(typeId) {
            if (!windowTypes.has(typeId)) {
                return false;
            }
            windowTypes.delete(typeId);
            let removedAnyWindow = false;
            for (const record of [...windows.values()]) {
                if (record.typeId === typeId) {
                    const workspace = workspaces.get(record.workspaceId);
                    windows.delete(record.windowId);
                    if (workspace) {
                        removeWindowFromWorkspace(workspace, record.windowId);
                    }
                    removedAnyWindow = true;
                }
            }
            emit(removedAnyWindow ? "plugin-unloaded" : "types", activeWorkspaceId);
            return true;
        },

        updateWindowDrawerState(windowId, patch) {
            const record = windows.get(windowId);
            if (!record || !patch || typeof patch !== "object") {
                return false;
            }
            const nextDrawerState = createDefaultDrawerState({ ...record.drawerState, ...patch });
            if (areDrawerStatesEqual(record.drawerState, nextDrawerState)) {
                return false;
            }
            record.drawerState = nextDrawerState;
            emit("window-meta", record.workspaceId);
            return true;
        },

        updateWindowMeta(windowId, patch) {
            const record = windows.get(windowId);
            if (!record || !patch || typeof patch !== "object") {
                return false;
            }
            const nextTitle =
                typeof patch.title === "string"
                    ? sanitizeLabel(patch.title, MAX_TITLE_LENGTH, record.title)
                    : record.title;
            const nextSubtitle =
                typeof patch.subtitle === "string"
                    ? sanitizeLabel(patch.subtitle, MAX_TITLE_LENGTH, "")
                    : (record.subtitle ?? "");
            const nextDirty = typeof patch.dirty === "boolean" ? patch.dirty : record.dirty;
            const nextIcon =
                typeof patch.icon === "string" && patch.icon.length > 0 ? patch.icon : record.icon;
            const nextBadge = "badge" in patch ? (patch.badge ?? null) : record.badge;
            if (
                nextTitle === record.title &&
                nextSubtitle === (record.subtitle ?? "") &&
                nextDirty === record.dirty &&
                nextIcon === record.icon &&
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

function areBadgesEqual(leftBadge, rightBadge) {
    if (leftBadge === rightBadge) {
        return true;
    }
    if (!leftBadge || !rightBadge) {
        return false;
    }
    return leftBadge.text === rightBadge.text && leftBadge.tone === rightBadge.tone;
}

function areDrawerStatesEqual(leftState, rightState) {
    return (
        leftState.activeBottomViewId === rightState.activeBottomViewId &&
        leftState.activeLeftViewId === rightState.activeLeftViewId &&
        leftState.activeRightViewId === rightState.activeRightViewId &&
        leftState.bottomHeightPx === rightState.bottomHeightPx &&
        leftState.bottomOpen === rightState.bottomOpen &&
        leftState.leftOpen === rightState.leftOpen &&
        leftState.leftWidthPx === rightState.leftWidthPx &&
        leftState.rightOpen === rightState.rightOpen &&
        leftState.rightWidthPx === rightState.rightWidthPx
    );
}

function canComfortablySplit(rect) {
    return rect.width >= 566 || rect.height >= 366;
}

function compareWindowTypesByOrder(left, right) {
    if (left.order !== right.order) {
        return left.order - right.order;
    }
    return String(left.typeId).localeCompare(String(right.typeId));
}

function compareWindowTypesForPrecedence(left, right) {
    const leftCore = left.origin === "core" ? 0 : 1;
    const rightCore = right.origin === "core" ? 0 : 1;
    if (leftCore !== rightCore) {
        return leftCore - rightCore;
    }
    const leftDefault = left.default ? 0 : 1;
    const rightDefault = right.default ? 0 : 1;
    if (leftDefault !== rightDefault) {
        return leftDefault - rightDefault;
    }
    return compareWindowTypesByOrder(left, right);
}

/**
 * Creates an empty numbered workspace record.
 * @param {number} id Workspace slot `1..=9`.
 * @returns {TileWorkspaceRecord}
 */
function createEmptyWorkspace(id) {
    return {
        focusedWindowId: null,
        id,
        label: null,
        layoutMode: "tiled",
        mruWindowIds: [],
        root: null,
    };
}

function findShallowestLeafWindowId(root) {
    if (!root) {
        return null;
    }
    /** @type {string | null} */
    let bestWindowId = null;
    let bestDepth = Number.POSITIVE_INFINITY;
    const visit = (node, depth) => {
        if (!node) {
            return;
        }
        if (node.type === "leaf") {
            if (depth < bestDepth) {
                bestDepth = depth;
                bestWindowId = node.windowId;
            }
            return;
        }
        visit(node.first, depth + 1);
        visit(node.second, depth + 1);
    };
    visit(root, 1);
    return bestWindowId;
}

function normalizeWorkspaceId(rawId) {
    if (!Number.isSafeInteger(rawId) || rawId < 1 || rawId > MAX_WORKSPACES) {
        return null;
    }
    return rawId;
}

function registerTypeInternal(map, registration) {
    const typeId =
        typeof registration?.typeId === "string"
            ? registration.typeId
            : typeof registration?.id === "string"
              ? registration.id
              : "";
    if (!typeId) {
        return;
    }
    const windowMode =
        registration.windowMode === "single" || registration.singleton === true
            ? "single"
            : "multi";
    const placement =
        registration.placement === "bottom" || registration.placement === "none"
            ? registration.placement
            : "top";
    map.set(typeId, {
        canRestore: typeof registration.canRestore === "function" ? registration.canRestore : null,
        capabilities: Array.isArray(registration.capabilities)
            ? registration.capabilities.filter((entry) => typeof entry === "string")
            : [],
        default: Boolean(registration.default),
        description: sanitizeLabel(registration.description, 160, ""),
        icon: typeof registration.icon === "string" && registration.icon ? registration.icon : "plug",
        minHeightPx: clampFiniteNumber(registration.minHeightPx ?? registration.minHeight, 140, 1200, 180),
        minWidthPx: clampFiniteNumber(registration.minWidthPx ?? registration.minWidth, 180, 1600, 280),
        mobileLabel:
            typeof registration.mobileLabel === "string" && registration.mobileLabel.trim().length > 0
                ? sanitizeLabel(registration.mobileLabel, 24, "")
                : null,
        mount: typeof registration.mount === "function" ? registration.mount : null,
        onOpenEntity:
            typeof registration.onOpenEntity === "function" ? registration.onOpenEntity : null,
        order: Number.isFinite(registration.order) ? registration.order : 100,
        origin: registration.origin === "core" ? "core" : "external",
        placement,
        pluginId:
            typeof registration.pluginId === "string" && registration.pluginId
                ? registration.pluginId
                : typeId,
        ribbonVisible:
            typeof registration.ribbonVisible === "function"
                ? registration.ribbonVisible
                : registration.ribbonVisible !== false,
        singleton: windowMode === "single",
        title: sanitizeLabel(registration.title, MAX_TITLE_LENGTH, typeId),
        typeId,
        windowMode,
    });
}
