// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure serialization, hydration, validation, spawn-target selection, and type-registration helpers
 * for `workspace_store.js`: version-2 flat JSON encoding, singleton deduplication, BSP tree
 * deserialization with MRU/focus reconciliation, deterministic window-type precedence sorting, and
 * workspace record factories.
 */

import {
    countLeaves,
    deserializeTreeFlat,
    findLeaf,
    getTreeDepth,
    insertLeaf,
    listLeafWindowIds,
    serializeTreeFlat,
} from "./bsp_tree.js";
import { chooseDwindleAxis, computeStageLayout } from "./layout_solver.js";
import {
    DEFAULT_VISIBLE_WORKSPACES,
    MAX_SPLIT_DEPTH,
    MAX_TITLE_LENGTH,
    MAX_TOTAL_WINDOWS,
    MAX_WINDOWS_PER_WORKSPACE,
    MAX_WORKSPACE_LABEL_LENGTH,
    MAX_WORKSPACES,
    SERIALIZED_STATE_VERSION,
    clampFiniteNumber,
    createDefaultDrawerState,
    createDrawerOpenState,
    isSafeObjectKey,
    sanitizeLabel,
} from "./types.js";

export const MAX_LAYOUT_PRESET_NAME_LENGTH = 32;
export const MAX_LAYOUT_PRESETS = 8;
export const MAX_TRACKED_DRAWER_TYPES = 128;
export const MAX_WINDOW_TYPE_ID_LENGTH = 160;

const MAX_ICON_NAME_LENGTH = 64;
const MAX_PRESET_ID_LENGTH = 64;
const MAX_SAFE_WINDOW_SEQUENCE = Number.MAX_SAFE_INTEGER - 1_000_000;
const MAX_WINDOW_ID_LENGTH = 64;
const WINDOW_SEQUENCE_ID_PATTERN = /^win-(\d+)$/;

/**
 * Returns true when two optional header badge descriptors are equal.
 * @param {{ text: string, tone: string } | null} leftBadge First badge.
 * @param {{ text: string, tone: string } | null} rightBadge Second badge.
 * @returns {boolean}
 */
export function areBadgesEqual(leftBadge, rightBadge) {
    if (leftBadge === rightBadge) {
        return true;
    }
    return Boolean(leftBadge && rightBadge && leftBadge.text === rightBadge.text && leftBadge.tone === rightBadge.tone);
}

/**
 * Builds a flat, JSON-safe layout preset snapshot from a populated workspace.
 * @param {TileWorkspaceRecord | null | undefined} workspace Source workspace record.
 * @param {Map<string, TileWindowRecord>} windows Live window map.
 * @param {unknown} rawName Requested preset name.
 * @param {string} presetId Safe unique preset identifier.
 * @returns {Record<string, any> | null}
 */
export function buildLayoutPresetFromWorkspace(workspace, windows, rawName, presetId) {
    const name = sanitizeLabel(rawName, MAX_LAYOUT_PRESET_NAME_LENGTH, "");
    if (!name || !workspace?.root || !isSafeObjectKey(presetId)) {
        return null;
    }
    const windowRecipes = listLeafWindowIds(workspace.root)
        .map((leafId) => windows.get(leafId))
        .filter(Boolean)
        .slice(0, MAX_WINDOWS_PER_WORKSPACE)
        .map(cloneWindowRecipe);
    if (windowRecipes.length === 0) {
        return null;
    }
    const flatTree = serializeTreeFlat(workspace.root);
    return {
        id: presetId,
        layoutMode: workspace.layoutMode === "maximized" ? "maximized" : "tiled",
        name,
        nodes: cloneFlatNodes(flatTree.nodes),
        rootNodeId: flatTree.rootNodeId,
        windows: windowRecipes,
    };
}

/**
 * Builds the per-window minimum size lookup table used by the layout solver.
 * @param {Map<string, TileWindowRecord>} windows Live window map.
 * @param {Map<string, TileWindowTypeRegistration>} windowTypes Registered window type map.
 * @returns {Map<string, { height: number, width: number }>}
 */
export function buildMinSizeMap(windows, windowTypes) {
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
}

/**
 * Serializes the live multi-workspace tiling state into a flat JSON-safe `version: 2` snapshot.
 * @param {{ activeWorkspaceId: number, headerVisibility: "auto" | "pinned", lastDrawerOpenStateByType?: Map<string, WindowDrawerOpenState>, nextWindowSequence: number, presets?: Array<Record<string, any>>, visibleWorkspaceCount: number, windows: Map<string, TileWindowRecord>, workspaces: Map<number, TileWorkspaceRecord> }} state Live store state.
 * @returns {Record<string, unknown>}
 */
export function captureSerializedState(state) {
    const workspaceList = [];
    for (let id = 1; id <= MAX_WORKSPACES; id += 1) {
        const workspace = state.workspaces.get(id) ?? createEmptyWorkspace(id);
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
    for (const record of state.windows.values()) {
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
        activeWorkspaceId: state.activeWorkspaceId,
        headerVisibility: state.headerVisibility,
        lastDrawerOpenStateByType: serializeLastDrawerOpenStateByType(state.lastDrawerOpenStateByType),
        nextWindowSequence: state.nextWindowSequence,
        presets: serializeLayoutPresets(state.presets),
        version: SERIALIZED_STATE_VERSION,
        visibleWorkspaceCount: state.visibleWorkspaceCount,
        windows: windowList,
        workspaces: workspaceList,
    };
}

/**
 * Sorts registered window types by ascending numeric `order`, then ASCII `typeId`.
 * @param {TileWindowTypeRegistration} left First type registration.
 * @param {TileWindowTypeRegistration} right Second type registration.
 * @returns {number}
 */
export function compareWindowTypesByOrder(left, right) {
    if (left.order !== right.order) {
        return left.order - right.order;
    }
    return String(left.typeId).localeCompare(String(right.typeId));
}

/**
 * Sorts registered window types by precedence: core origin first, then default flag, then order.
 * @param {TileWindowTypeRegistration} left First type registration.
 * @param {TileWindowTypeRegistration} right Second type registration.
 * @returns {number}
 */
export function compareWindowTypesForPrecedence(left, right) {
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
export function createEmptyWorkspace(id) {
    return {
        focusedWindowId: null,
        id,
        label: null,
        layoutMode: "tiled",
        mruWindowIds: [],
        root: null,
    };
}

/**
 * Locates the index of a saved layout preset matching exact `id` or case-insensitive `name`.
 * @param {Array<Record<string, any>>} presets Saved preset list.
 * @param {unknown} presetIdOrName Target preset identifier or display name.
 * @returns {number}
 */
export function findLayoutPresetIndex(presets, presetIdOrName) {
    if (!Array.isArray(presets) || typeof presetIdOrName !== "string") {
        return -1;
    }
    const trimmed = presetIdOrName.trim();
    if (!trimmed) {
        return -1;
    }
    const exactIdIndex = presets.findIndex((entry) => entry.id === trimmed);
    if (exactIdIndex >= 0) {
        return exactIdIndex;
    }
    const lowerName = trimmed.toLowerCase();
    return presets.findIndex((entry) => String(entry.name ?? "").toLowerCase() === lowerName);
}

/**
 * Validates and hydrates a serialized `version: 2` workspace snapshot into fresh `windows` and
 * `workspaces` maps, enforcing singleton deduplication, BSP bounds, and MRU/focus consistency.
 * Returns `null` when the snapshot fails structural or version validation.
 * @param {any} rawSnapshot Candidate serialized snapshot.
 * @param {{ currentHeaderVisibility: "auto" | "pinned", windowTypes: Map<string, TileWindowTypeRegistration>, windows: Map<string, TileWindowRecord> }} context Current store context.
 * @param {{ isWindowEligible?: (item: Record<string, any>, typeSpec: TileWindowTypeRegistration) => boolean, preserveHeaderVisibility?: boolean, preserveLiveWindowMeta?: boolean }} [hydrateOptions] Optional hydration flags.
 * @returns {{ activeWorkspaceId: number, headerVisibility: "auto" | "pinned", lastDrawerOpenStateByType: Map<string, WindowDrawerOpenState>, nextWindowSequence: number, presets: Array<Record<string, any>>, visibleWorkspaceCount: number, windows: Map<string, TileWindowRecord>, workspaces: Map<number, TileWorkspaceRecord> } | null}
 */
export function hydrateWorkspaceStoreState(rawSnapshot, context, hydrateOptions = {}) {
    if (
        !rawSnapshot || typeof rawSnapshot !== "object" ||
        rawSnapshot.version !== SERIALIZED_STATE_VERSION ||
        !Array.isArray(rawSnapshot.workspaces) || !Array.isArray(rawSnapshot.windows)
    ) {
        return null;
    }

    const { currentHeaderVisibility, windowTypes, windows } = context;
    /** @type {Map<string, TileWindowRecord>} */
    const nextWindows = new Map();
    const usedSingletonTypes = new Set();
    let maxParsedSequence = 1;

    for (const item of rawSnapshot.windows) {
        if (!item || typeof item !== "object" || nextWindows.size >= MAX_TOTAL_WINDOWS) {
            continue;
        }
        const typeSpec = windowTypes.get(item.typeId);
        const workspaceId = normalizeWorkspaceId(item.workspaceId);
        if (
            !typeSpec || workspaceId === null || !canRestoreTypeSpec(typeSpec) ||
            !isSafeObjectKey(item.windowId) || item.windowId.length > MAX_WINDOW_ID_LENGTH ||
            nextWindows.has(item.windowId)
        ) {
            continue;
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
        const sequenceMatch = WINDOW_SEQUENCE_ID_PATTERN.exec(item.windowId);
        if (sequenceMatch) {
            const parsed = Number.parseInt(sequenceMatch[1], 10);
            if (Number.isSafeInteger(parsed) && parsed > 0 && parsed < MAX_SAFE_WINDOW_SEQUENCE) {
                maxParsedSequence = Math.max(maxParsedSequence, parsed + 1);
            }
        }
        const liveRecord = hydrateOptions.preserveLiveWindowMeta
            ? (windows.get(item.windowId) ?? null)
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
                : sanitizeLabel(item.icon, MAX_ICON_NAME_LENGTH, typeSpec.icon),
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

    /** @type {Map<number, TileWorkspaceRecord>} */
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
        const tree = reinsertMissingLeaves(
            deserializeTreeFlat({ nodes: rawWorkspace.nodes, rootNodeId: rawWorkspace.rootNodeId }, allowedIds),
            allowedIds
        );
        const leafIds = listLeafWindowIds(tree);
        const leafSet = new Set(leafIds);
        /** @type {Array<string>} */
        const mru = [];
        const seenMruIds = new Set();
        for (const id of [...(Array.isArray(rawWorkspace.mruWindowIds) ? rawWorkspace.mruWindowIds : []), ...leafIds]) {
            if (leafSet.has(id) && !seenMruIds.has(id)) {
                seenMruIds.add(id);
                mru.push(id);
            }
        }
        const targetWorkspace = nextWorkspaces.get(workspaceId);
        if (!targetWorkspace) {
            continue;
        }
        targetWorkspace.label =
            typeof rawWorkspace.label === "string"
                ? sanitizeLabel(rawWorkspace.label, MAX_WORKSPACE_LABEL_LENGTH, "") || null
                : null;
        targetWorkspace.layoutMode = rawWorkspace.layoutMode === "maximized" ? "maximized" : "tiled";
        targetWorkspace.root = tree;
        targetWorkspace.mruWindowIds = mru;
        targetWorkspace.focusedWindowId = leafSet.has(rawWorkspace.focusedWindowId)
            ? rawWorkspace.focusedWindowId
            : (mru[0] ?? null);
    }

    for (const [windowId, record] of [...nextWindows.entries()]) {
        const ownerWorkspace = nextWorkspaces.get(record.workspaceId);
        if (!ownerWorkspace || !findLeaf(ownerWorkspace.root, windowId)) {
            nextWindows.delete(windowId);
        }
    }

    const activeWorkspaceId = normalizeWorkspaceId(rawSnapshot.activeWorkspaceId) ?? 1;
    let maxOccupied = DEFAULT_VISIBLE_WORKSPACES;
    for (const workspace of nextWorkspaces.values()) {
        if (workspace.root !== null || workspace.label !== null) {
            maxOccupied = Math.max(maxOccupied, workspace.id);
        }
    }
    const savedVisible = Math.trunc(
        clampFiniteNumber(
            rawSnapshot.visibleWorkspaceCount,
            DEFAULT_VISIBLE_WORKSPACES,
            MAX_WORKSPACES,
            DEFAULT_VISIBLE_WORKSPACES
        )
    );
    const visibleWorkspaceCount = Math.max(savedVisible, activeWorkspaceId, maxOccupied);
    /** @type {"auto" | "pinned"} */
    const headerVisibility = hydrateOptions.preserveHeaderVisibility
        ? currentHeaderVisibility
        : rawSnapshot.headerVisibility === "auto" ? "auto" : "pinned";
    const restoredSequence =
        Number.isSafeInteger(rawSnapshot.nextWindowSequence) &&
        rawSnapshot.nextWindowSequence > 0 &&
        rawSnapshot.nextWindowSequence <= MAX_SAFE_WINDOW_SEQUENCE
            ? rawSnapshot.nextWindowSequence
            : 1;
    const nextWindowSequence = Math.min(MAX_SAFE_WINDOW_SEQUENCE, Math.max(maxParsedSequence, restoredSequence));

    return {
        activeWorkspaceId,
        headerVisibility,
        lastDrawerOpenStateByType: hydrateLastDrawerOpenStateByType(
            rawSnapshot.lastDrawerOpenStateByType
        ),
        nextWindowSequence,
        presets: hydrateLayoutPresets(rawSnapshot.presets),
        visibleWorkspaceCount,
        windows: nextWindows,
        workspaces: nextWorkspaces,
    };
}

/**
 * Validates and returns a numbered workspace slot in `1..=MAX_WORKSPACES`, or `null`.
 * @param {unknown} rawId Candidate workspace number.
 * @returns {number | null}
 */
export function normalizeWorkspaceId(rawId) {
    return typeof rawId === "number" && Number.isSafeInteger(rawId) && rawId >= 1 && rawId <= MAX_WORKSPACES
        ? rawId
        : null;
}

/**
 * Plans an atomic layout preset application against live registered window types and singletons.
 * @param {{ nextWindowSequence: number, preset: Record<string, any>, targetWorkspaceId: number, windowTypes: Map<string, TileWindowTypeRegistration>, windows: Map<string, TileWindowRecord> }} planInput Preset planning inputs.
 * @returns {{ layoutMode: "maximized" | "tiled", leafIds: Array<string>, newWindowRecords: Array<TileWindowRecord>, nextTree: BspNode, nextWindowSequence: number, reusedSingletonIds: Set<string>, reusedUpdates: Array<{ drawerState: WindowDrawerState, windowId: string }> } | null}
 */
export function prepareLayoutPresetApplication(planInput) {
    const { nextWindowSequence, preset, targetWorkspaceId, windowTypes, windows } = planInput;
    const eligibleEntries = collectEligiblePresetEntries(preset.windows, windowTypes);
    if (eligibleEntries.length === 0) {
        return null;
    }

    const existingByType = new Map();
    const reusedSingletonIds = new Set();
    for (const { typeSpec } of eligibleEntries) {
        if (!typeSpec.singleton) {
            continue;
        }
        const match = findPreferredSingleton(windows, typeSpec.typeId, targetWorkspaceId);
        if (match) {
            existingByType.set(typeSpec.typeId, match);
            reusedSingletonIds.add(match.windowId);
        }
    }

    const reservedIds = new Set();
    let survivingExistingCount = 0;
    for (const record of windows.values()) {
        const isOther = record.workspaceId !== targetWorkspaceId;
        const isReused = reusedSingletonIds.has(record.windowId);
        if (isOther || isReused) {
            reservedIds.add(record.windowId);
            survivingExistingCount += 1;
        }
    }

    let candidateSequence = nextWindowSequence;
    const recipeToLiveId = new Map();
    /** @type {Array<TileWindowRecord>} */
    const newWindowRecords = [];
    /** @type {Array<{ drawerState: WindowDrawerState, windowId: string }>} */
    const reusedUpdates = [];

    for (const { recipe, typeSpec } of eligibleEntries) {
        const plannedCount = reusedUpdates.length + newWindowRecords.length;
        if (plannedCount >= MAX_WINDOWS_PER_WORKSPACE) {
            break;
        }
        const existingSingleton = typeSpec.singleton ? existingByType.get(typeSpec.typeId) : null;
        if (existingSingleton) {
            recipeToLiveId.set(recipe.windowId, existingSingleton.windowId);
            reusedUpdates.push({
                drawerState: createDefaultDrawerState(recipe.drawerState),
                windowId: existingSingleton.windowId,
            });
            continue;
        }
        if (survivingExistingCount + newWindowRecords.length >= MAX_TOTAL_WINDOWS) {
            continue;
        }
        while (reservedIds.has(`win-${candidateSequence}`)) {
            candidateSequence += 1;
        }
        const windowId = `win-${candidateSequence}`;
        candidateSequence += 1;
        reservedIds.add(windowId);
        recipeToLiveId.set(recipe.windowId, windowId);
        newWindowRecords.push({
            badge: null,
            dirty: false,
            drawerState: createDefaultDrawerState(recipe.drawerState),
            icon: recipe.icon || typeSpec.icon,
            launchParams: null,
            pluginId: typeSpec.pluginId,
            restoredState: null,
            subtitle: "",
            title: sanitizeLabel(recipe.title, MAX_TITLE_LENGTH, typeSpec.title),
            typeId: typeSpec.typeId,
            windowId,
            workspaceId: targetWorkspaceId,
        });
    }
    if (recipeToLiveId.size === 0) {
        return null;
    }

    const remappedNodes = (preset.nodes ?? [])
        .map((node) => {
            if (node.type === "split") {
                return { ...node };
            }
            const liveId = node.type === "leaf" ? recipeToLiveId.get(node.windowId) : null;
            return liveId ? { id: node.id, type: "leaf", windowId: liveId } : null;
        })
        .filter(Boolean);
    const allowedIds = new Set(recipeToLiveId.values());
    const nextTree = reinsertMissingLeaves(
        deserializeTreeFlat({ nodes: remappedNodes, rootNodeId: preset.rootNodeId }, allowedIds),
        allowedIds
    );
    if (!nextTree) {
        return null;
    }
    const leafIds = listLeafWindowIds(nextTree);
    const leafSet = new Set(leafIds);
    return {
        layoutMode: preset.layoutMode === "maximized" ? "maximized" : "tiled",
        leafIds,
        newWindowRecords: newWindowRecords.filter((record) => leafSet.has(record.windowId)),
        nextTree,
        nextWindowSequence: candidateSequence,
        reusedSingletonIds: new Set([...reusedSingletonIds].filter((id) => leafSet.has(id))),
        reusedUpdates: reusedUpdates.filter((entry) => leafSet.has(entry.windowId)),
    };
}

/**
 * Normalizes and inserts a plugin window type descriptor into the store's `windowTypes` registry.
 * @param {Map<string, any>} map Target window-type map.
 * @param {Record<string, any>} registration Raw plugin window type registration.
 */
export function registerTypeInternal(map, registration) {
    const typeId =
        typeof registration?.typeId === "string" ? registration.typeId
            : typeof registration?.id === "string" ? registration.id : "";
    if (!typeId) {
        return;
    }
    const windowMode =
        registration.windowMode === "single" || registration.singleton === true ? "single" : "multi";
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
        findWindowForVaultFile:
            typeof registration.findWindowForVaultFile === "function"
                ? registration.findWindowForVaultFile
                : null,
        icon: typeof registration.icon === "string" && registration.icon ? registration.icon : "plug",
        minHeightPx: clampFiniteNumber(registration.minHeightPx ?? registration.minHeight, 140, 1200, 180),
        minWidthPx: clampFiniteNumber(registration.minWidthPx ?? registration.minWidth, 180, 1600, 280),
        mobileLabel:
            typeof registration.mobileLabel === "string" && registration.mobileLabel.trim().length > 0
                ? sanitizeLabel(registration.mobileLabel, 24, "")
                : null,
        mount: typeof registration.mount === "function" ? registration.mount : null,
        onOpenEntity: typeof registration.onOpenEntity === "function" ? registration.onOpenEntity : null,
        onOpenLink: typeof registration.onOpenLink === "function" ? registration.onOpenLink : null,
        onOpenSystemFile:
            typeof registration.onOpenSystemFile === "function"
                ? registration.onOpenSystemFile
                : null,
        onOpenVaultFile:
            typeof registration.onOpenVaultFile === "function" ? registration.onOpenVaultFile : null,
        order: Number.isFinite(registration.order) ? registration.order : 100,
        origin: registration.origin === "core" ? "core" : "external",
        placement,
        pluginId: typeof registration.pluginId === "string" && registration.pluginId ? registration.pluginId : typeId,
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

/**
 * Resolves the target existing window to focus when a multi-window plugin icon is clicked in the
 * Ribbon without `forceNew`:
 * - Returns `null` when zero instances of `typeId` exist (caller spawns a new window).
 * - Returns the sole instance when exactly one window of `typeId` exists across workspaces `1..9`.
 * - When multiple instances exist and the active workspace already focuses one, advances
 *   round-robin in deterministic `(Workspace 1..9, BSP leaf order)` sequence.
 * - Otherwise prefers the active workspace's MRU matching window, or if the active workspace has
 *   none, the globally most recently focused matching window (ties break by Workspace `1..9` BSP
 *   order).
 * @param {{ activeWorkspaceId: number, focusOrderByWindowId: Map<string, number>, typeId: string, windows: Map<string, TileWindowRecord>, workspaces: Map<number, TileWorkspaceRecord> }} params Selection inputs.
 * @returns {TileWindowRecord | null}
 */
export function resolveRibbonFocusTarget(params) {
    const { activeWorkspaceId, focusOrderByWindowId, typeId, windows, workspaces } = params;
    /** @type {Array<TileWindowRecord>} */
    const candidates = [];
    /** @type {Array<TileWindowRecord>} */
    const activeWorkspaceCandidates = [];
    /** @type {Set<string>} */
    const activeWorkspaceCandidateIds = new Set();

    for (let workspaceId = 1; workspaceId <= MAX_WORKSPACES; workspaceId += 1) {
        const workspace = workspaces.get(workspaceId);
        if (!workspace?.root) {
            continue;
        }
        for (const windowId of listLeafWindowIds(workspace.root)) {
            const record = windows.get(windowId);
            if (!record || record.typeId !== typeId) {
                continue;
            }
            candidates.push(record);
            if (workspaceId === activeWorkspaceId) {
                activeWorkspaceCandidates.push(record);
                activeWorkspaceCandidateIds.add(record.windowId);
            }
        }
    }

    if (candidates.length === 0) {
        return null;
    }
    if (candidates.length === 1) {
        return candidates[0];
    }

    const activeWorkspace = workspaces.get(activeWorkspaceId) ?? null;
    const focusedWindowId = activeWorkspace?.focusedWindowId ?? null;
    const focusedIndex =
        focusedWindowId !== null
            ? candidates.findIndex((record) => record.windowId === focusedWindowId)
            : -1;
    if (focusedIndex >= 0) {
        return candidates[(focusedIndex + 1) % candidates.length];
    }

    if (activeWorkspaceCandidates.length > 0) {
        for (const mruWindowId of activeWorkspace?.mruWindowIds ?? []) {
            if (activeWorkspaceCandidateIds.has(mruWindowId)) {
                const matched = windows.get(mruWindowId);
                if (matched) {
                    return matched;
                }
            }
        }
        return activeWorkspaceCandidates[0];
    }

    let bestRecord = candidates[0];
    let bestOrder = focusOrderByWindowId.get(bestRecord.windowId) ?? 0;
    for (let index = 1; index < candidates.length; index += 1) {
        const candidate = candidates[index];
        const candidateOrder = focusOrderByWindowId.get(candidate.windowId) ?? 0;
        if (candidateOrder > bestOrder) {
            bestOrder = candidateOrder;
            bestRecord = candidate;
        }
    }
    return bestRecord;
}

/**
 * Selects the target leaf window and automatic dwindle split axis for spawning or moving a window
 * into `workspace`.
 * @param {TileWorkspaceRecord} workspace Target workspace record.
 * @param {string | null | undefined} requestedTargetId Preferred target leaf identifier.
 * @param {TileRect | null | undefined} stageRect Current stage bounds.
 * @param {number} splitWidthMultiplier Aspect-ratio multiplier for dwindle splitting.
 * @param {Map<string, { height: number, width: number }>} minSizeByWindowId Minimum window sizes.
 * @returns {{ autoAxis: BspAxis, targetWindowId: string | null }}
 */
export function resolveSpawnTarget(workspace, requestedTargetId, stageRect, splitWidthMultiplier, minSizeByWindowId) {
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
    const layout = computeStageLayout(workspace.root, stageRect, { minSizeByWindowId });
    const focusedRect = layout.leafRects.get(defaultTargetId);
    if (focusedRect && canComfortablySplit(focusedRect)) {
        return {
            autoAxis: /** @type {BspAxis} */ (chooseDwindleAxis(focusedRect, splitWidthMultiplier)),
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
}

/**
 * Scrubs windows matching `matchesRemovedWindow` from a serialized history snapshot, compacting
 * workspace BSP trees, MRU lists, focus targets, and companion restored-state maps in place.
 * @param {Record<string, any>} snapshot Serialized history snapshot.
 * @param {(item: Record<string, any>) => boolean} matchesRemovedWindow Predicate identifying windows to strip.
 * @param {Set<string> | null} [extraRemovedIds] Additional removed window IDs to strip from restored-state maps.
 * @returns {boolean} True when the snapshot was modified.
 */
export function scrubSnapshotWindows(snapshot, matchesRemovedWindow, extraRemovedIds = null) {
    if (!snapshot || typeof snapshot !== "object" || !Array.isArray(snapshot.windows)) {
        return false;
    }
    /** @type {Set<string>} */
    const removedIds = new Set(extraRemovedIds ?? []);
    /** @type {Array<Record<string, any>>} */
    const survivingWindows = [];
    let windowsRemoved = false;

    for (const item of snapshot.windows) {
        if (item && typeof item === "object" && matchesRemovedWindow(item)) {
            if (typeof item.windowId === "string" && item.windowId.length > 0) {
                removedIds.add(item.windowId);
            }
            windowsRemoved = true;
        } else {
            survivingWindows.push(item);
        }
    }

    let changed = windowsRemoved;
    if (windowsRemoved) {
        snapshot.windows = survivingWindows;
        /** @type {Map<number, Set<string>>} */
        const allowedByWorkspace = new Map();
        for (const item of survivingWindows) {
            const workspaceId = normalizeWorkspaceId(item?.workspaceId);
            if (workspaceId === null || typeof item?.windowId !== "string" || item.windowId.length === 0) {
                continue;
            }
            let workspaceAllowed = allowedByWorkspace.get(workspaceId);
            if (!workspaceAllowed) {
                workspaceAllowed = new Set();
                allowedByWorkspace.set(workspaceId, workspaceAllowed);
            }
            workspaceAllowed.add(item.windowId);
        }
        if (Array.isArray(snapshot.workspaces)) {
            for (const workspace of snapshot.workspaces) {
                if (!workspace || typeof workspace !== "object") {
                    continue;
                }
                const workspaceId = normalizeWorkspaceId(workspace.id);
                const allowedIds =
                    workspaceId !== null ? (allowedByWorkspace.get(workspaceId) ?? new Set()) : new Set();
                const rebuiltTree = deserializeTreeFlat(
                    { nodes: workspace.nodes, rootNodeId: workspace.rootNodeId },
                    allowedIds
                );
                const flatTree = serializeTreeFlat(rebuiltTree);
                workspace.nodes = flatTree.nodes;
                workspace.rootNodeId = flatTree.rootNodeId;
                const survivingIds = listLeafWindowIds(rebuiltTree);
                const survivingSet = new Set(survivingIds);
                /** @type {Array<string>} */
                const nextMru = [];
                const seenMru = new Set();
                for (const id of [
                    ...(Array.isArray(workspace.mruWindowIds) ? workspace.mruWindowIds : []),
                    ...survivingIds,
                ]) {
                    if (survivingSet.has(id) && !seenMru.has(id)) {
                        seenMru.add(id);
                        nextMru.push(id);
                    }
                }
                workspace.mruWindowIds = nextMru;
                workspace.focusedWindowId = survivingSet.has(workspace.focusedWindowId)
                    ? workspace.focusedWindowId
                    : (nextMru[0] ?? null);
            }
        }
    }

    const survivingWindowIds = new Set(
        survivingWindows
            .map((item) => (typeof item?.windowId === "string" ? item.windowId : ""))
            .filter(Boolean)
    );
    if (snapshot.__restoredStates instanceof Map) {
        for (const windowId of [...snapshot.__restoredStates.keys()]) {
            if (removedIds.has(windowId) || !survivingWindowIds.has(windowId)) {
                snapshot.__restoredStates.delete(windowId);
                changed = true;
            }
        }
        if (snapshot.__restoredStates.size === 0) {
            delete snapshot.__restoredStates;
        }
    }
    if (snapshot.__reverseRestoredStates instanceof Map) {
        for (const windowId of [...snapshot.__reverseRestoredStates.keys()]) {
            if (removedIds.has(windowId)) {
                snapshot.__reverseRestoredStates.delete(windowId);
                changed = true;
            }
        }
        if (snapshot.__reverseRestoredStates.size === 0) {
            delete snapshot.__reverseRestoredStates;
        }
    }
    return changed;
}

/**
 * Returns defensive deep clones of saved layout presets for persistence and external readers.
 * @param {Array<Record<string, any>> | null | undefined} presets Saved layout preset list.
 * @returns {Array<Record<string, any>>}
 */
export function serializeLayoutPresets(presets) {
    if (!Array.isArray(presets)) {
        return [];
    }
    return presets.slice(0, MAX_LAYOUT_PRESETS).map((preset) => ({
        id: preset.id,
        layoutMode: preset.layoutMode === "maximized" ? "maximized" : "tiled",
        name: preset.name,
        nodes: cloneFlatNodes(preset.nodes),
        rootNodeId: preset.rootNodeId ?? null,
        windows: (preset.windows ?? []).map(cloneWindowRecipe),
    }));
}

function canComfortablySplit(rect) {
    return rect.width >= 566 || rect.height >= 366;
}

function canRestoreTypeSpec(typeSpec) {
    if (typeof typeSpec?.canRestore !== "function") {
        return true;
    }
    try {
        return typeSpec.canRestore() !== false;
    } catch {
        return false;
    }
}

function cloneFlatNodes(nodes) {
    return (Array.isArray(nodes) ? nodes : []).map((node) => ({ ...node }));
}

function cloneWindowRecipe(item) {
    return {
        drawerState: { ...item.drawerState },
        icon: item.icon,
        pluginId: item.pluginId,
        title: item.title,
        typeId: item.typeId,
        windowId: item.windowId,
    };
}

function collectEligiblePresetEntries(rawWindows, windowTypes) {
    const eligibleEntries = [];
    const seenSingletonTypes = new Set();
    for (const recipe of rawWindows ?? []) {
        const typeSpec = windowTypes.get(recipe?.typeId);
        if (!typeSpec || !canRestoreTypeSpec(typeSpec)) {
            continue;
        }
        if (typeSpec.singleton && seenSingletonTypes.has(typeSpec.typeId)) {
            continue;
        }
        if (typeSpec.singleton) {
            seenSingletonTypes.add(typeSpec.typeId);
        }
        eligibleEntries.push({ recipe, typeSpec });
    }
    return eligibleEntries;
}

/**
 * @param {Map<string, TileWindowRecord>} windows
 * @param {string} typeId
 * @param {number} targetWorkspaceId
 * @returns {TileWindowRecord | null}
 */
function findPreferredSingleton(windows, typeId, targetWorkspaceId) {
    /** @type {TileWindowRecord | null} */
    let match = null;
    for (const record of windows.values()) {
        if (record.typeId !== typeId) {
            continue;
        }
        match = record;
        if (record.workspaceId === targetWorkspaceId) {
            break;
        }
    }
    return match;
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

function hydrateLastDrawerOpenStateByType(rawMap) {
    /** @type {Map<string, WindowDrawerOpenState>} */
    const restored = new Map();
    if (!rawMap || typeof rawMap !== "object" || Array.isArray(rawMap)) {
        return restored;
    }
    for (const [typeId, rawEntry] of Object.entries(rawMap)) {
        if (restored.size >= MAX_TRACKED_DRAWER_TYPES) {
            break;
        }
        if (
            !isSafeObjectKey(typeId) ||
            typeId.length > MAX_WINDOW_TYPE_ID_LENGTH ||
            !rawEntry ||
            typeof rawEntry !== "object" ||
            Array.isArray(rawEntry)
        ) {
            continue;
        }
        restored.set(typeId, createDrawerOpenState(rawEntry));
    }
    return restored;
}

function hydrateLayoutPresets(rawPresets) {
    if (!Array.isArray(rawPresets)) {
        return [];
    }
    const presets = [];
    const seenIds = new Set();
    const seenNames = new Set();
    for (const entry of rawPresets) {
        if (presets.length >= MAX_LAYOUT_PRESETS || !entry || typeof entry !== "object") {
            continue;
        }
        const name = sanitizeLabel(entry.name, MAX_LAYOUT_PRESET_NAME_LENGTH, "");
        const lowerName = name.toLowerCase();
        if (
            !name || seenNames.has(lowerName) || !isSafeObjectKey(entry.id) ||
            entry.id.length > MAX_PRESET_ID_LENGTH || seenIds.has(entry.id) ||
            !Array.isArray(entry.windows) || !Array.isArray(entry.nodes) ||
            !isSafeObjectKey(entry.rootNodeId)
        ) {
            continue;
        }
        const { allowedWindowIds, validWindows } = sanitizePresetWindows(entry.windows);
        const rebuiltTree = validWindows.length > 0
            ? deserializeTreeFlat({ nodes: entry.nodes, rootNodeId: entry.rootNodeId }, allowedWindowIds)
            : null;
        if (!rebuiltTree) {
            continue;
        }
        const survivingLeafSet = new Set(listLeafWindowIds(rebuiltTree));
        const survivingWindows = validWindows.filter((item) => survivingLeafSet.has(item.windowId));
        if (survivingWindows.length === 0) {
            continue;
        }
        const canonicalFlat = serializeTreeFlat(rebuiltTree);
        seenIds.add(entry.id);
        seenNames.add(lowerName);
        presets.push({
            id: entry.id,
            layoutMode: entry.layoutMode === "maximized" ? "maximized" : "tiled",
            name,
            nodes: cloneFlatNodes(canonicalFlat.nodes),
            rootNodeId: canonicalFlat.rootNodeId,
            windows: survivingWindows,
        });
    }
    return presets;
}

function reinsertMissingLeaves(initialTree, allowedIds) {
    let tree = initialTree;
    const presentIds = new Set(listLeafWindowIds(tree));
    for (const missingId of allowedIds) {
        if (presentIds.has(missingId) || countLeaves(tree) >= MAX_WINDOWS_PER_WORKSPACE) {
            continue;
        }
        const candidateTree = insertLeaf(tree, findShallowestLeafWindowId(tree), missingId, "auto", "row");
        if (getTreeDepth(candidateTree) <= MAX_SPLIT_DEPTH) {
            tree = candidateTree;
            presentIds.add(missingId);
        }
    }
    return tree;
}

function sanitizePresetWindows(rawWindows) {
    const validWindows = [];
    const allowedWindowIds = new Set();
    for (const item of rawWindows) {
        if (
            validWindows.length >= MAX_WINDOWS_PER_WORKSPACE || !item || typeof item !== "object" ||
            !isSafeObjectKey(item.windowId) || item.windowId.length > MAX_WINDOW_ID_LENGTH ||
            allowedWindowIds.has(item.windowId) || !isSafeObjectKey(item.typeId) ||
            !isSafeObjectKey(item.pluginId)
        ) {
            continue;
        }
        allowedWindowIds.add(item.windowId);
        validWindows.push({
            drawerState: createDefaultDrawerState(item.drawerState),
            icon: typeof item.icon === "string" && item.icon.length > 0
                ? sanitizeLabel(item.icon, 48, "plug")
                : "plug",
            pluginId: item.pluginId,
            title: sanitizeLabel(item.title, MAX_TITLE_LENGTH, item.typeId),
            typeId: item.typeId,
            windowId: item.windowId,
        });
    }
    return { allowedWindowIds, validWindows };
}

function serializeLastDrawerOpenStateByType(stateByType) {
    /** @type {Record<string, WindowDrawerOpenState>} */
    const serialized = {};
    if (!(stateByType instanceof Map)) {
        return serialized;
    }
    let count = 0;
    for (const [typeId, drawerOpenState] of stateByType.entries()) {
        if (count >= MAX_TRACKED_DRAWER_TYPES) {
            break;
        }
        if (!isSafeObjectKey(typeId) || typeId.length > MAX_WINDOW_TYPE_ID_LENGTH) {
            continue;
        }
        serialized[typeId] = createDrawerOpenState(drawerOpenState);
        count += 1;
    }
    return serialized;
}
