// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure DOM-free graph view-model builder computing multi-facet filters, link-type-aware node
 * degree and orphan status, ordered directive/tag/folder/stub/orphan color and filter groups,
 * connected components, and hub rankings for the optional Core `app-graph` plugin.
 */

import {
    MAX_GROUP_PRESETS,
    MAX_PRESET_NAME_LENGTH,
    applyGroupPresetToState,
    createGroupPreset,
    moveColorGroupRule,
    normalizeGraphPresetCatalog,
    serializeGroupPreset,
    updateColorGroupRule,
} from "./graph_presets.js";
import {
    collectRequiredSelectFields,
    extractNodeFieldMap,
    matchesParsedGraphQuery,
    normalizeNomFieldName,
    parseGraphSearchQuery,
} from "./graph_query.js";
import {
    APP_GRAPH_PLUGIN_ID,
    APP_GRAPH_SETTINGS_SECTION_ID,
    APP_GRAPH_WINDOW_TYPE_ID,
    DEFAULT_CENTER_GRAVITY_PCT,
    DEFAULT_EDGE_OPACITY_PCT,
    DEFAULT_GRAPH_PREFERENCES,
    DEFAULT_LABEL_ZOOM_PCT,
    DEFAULT_LINK_DISTANCE,
    DEFAULT_LOCAL_HOPS,
    DEFAULT_MAX_NODES,
    DEFAULT_NODE_SCALE_PCT,
    DEFAULT_REPULSION_PCT,
    GRAPH_COLOR_BY_MODES,
    GRAPH_GROUP_CRITERIA,
    GRAPH_LAYOUT_MODES,
    GRAPH_LOCAL_DIRECTIONS,
    GRAPH_MODES,
    GRAPH_SEARCH_MODES,
    GRAPH_STATE_SCHEMA_VERSION,
    MAX_CENTER_GRAVITY_PCT,
    MAX_COLOR_GROUPS,
    MAX_EDGE_OPACITY_PCT,
    MAX_LABEL_ZOOM_PCT,
    MAX_LINK_DISTANCE,
    MAX_LOCAL_HOPS,
    MAX_MAX_NODES,
    MAX_NODE_SCALE_PCT,
    MAX_PINNED_NODES_PER_WINDOW,
    MAX_REPULSION_PCT,
    MAX_TAG_DEPTH,
    MAX_TAG_LENGTH,
    MIN_CENTER_GRAVITY_PCT,
    MIN_EDGE_OPACITY_PCT,
    MIN_LABEL_ZOOM_PCT,
    MIN_LINK_DISTANCE,
    MIN_LOCAL_HOPS,
    MIN_MAX_NODES,
    MIN_NODE_SCALE_PCT,
    MIN_REPULSION_PCT,
    ROOT_FOLDER_SENTINEL,
    clampGraphInt,
    clampLocalHops,
    clonePinnedPositions,
    createColorGroupRule,
    createDefaultWindowState,
    extractFolderPath,
    extractNodeTags,
    hasActiveGraphFilters,
    matchesFolderPrefix,
    matchesGroupRule,
    matchesTagPrefix,
    normalizeCameraState,
    normalizeFolderFilter,
    normalizeGraphPreferences,
    normalizeLayoutMode,
    normalizeLocalDirection,
    normalizePinnedPositions,
    normalizeSearchMode,
    normalizeTagString,
    normalizeWindowState,
    readGraphPreferences,
    resetGraphFilters,
    sanitizeSingleLineLabel,
    serializeWindowState,
} from "./graph_state.js";
import { GRAPH_COLOR_SLOTS } from "./graph_theme.js";

/** @typedef {import("./graph_presets.js").GraphGroupPreset} GraphGroupPreset */
/** @typedef {import("./graph_state.js").GraphColorByMode} GraphColorByMode */
/** @typedef {import("./graph_state.js").GraphColorGroupRule} GraphColorGroupRule */
/** @typedef {import("./graph_state.js").GraphGroupCriterion} GraphGroupCriterion */
/** @typedef {import("./graph_state.js").GraphLayoutMode} GraphLayoutMode */
/** @typedef {import("./graph_state.js").GraphLocalDirection} GraphLocalDirection */
/** @typedef {import("./graph_state.js").GraphPersistedCamera} GraphPersistedCamera */
/** @typedef {import("./graph_state.js").GraphPinnedCoordinate} GraphPinnedCoordinate */
/** @typedef {import("./graph_state.js").GraphPreferences} GraphPreferences */
/** @typedef {import("./graph_state.js").GraphSearchMode} GraphSearchMode */
/** @typedef {import("./graph_state.js").GraphViewMode} GraphViewMode */
/** @typedef {import("./graph_state.js").GraphWindowState} GraphWindowState */
/** @typedef {import("./graph_theme.js").GraphColorSlot} GraphColorSlot */
/** @typedef {"day" | "month" | "older" | "unknown" | "week"} GraphRecencyBucket */

/**
 * @typedef {{
 *   blockCount: number,
 *   colorSlot: GraphColorSlot,
 *   degree: number,
 *   directive: string,
 *   displayLabel: string,
 *   fieldValuesByName: Map<string, Array<string>>,
 *   folderDisplay: string,
 *   folderPath: string,
 *   groupId: string | null,
 *   groupLabel: string,
 *   hopDistance: number | null,
 *   id: string,
 *   incomingLinkCount: number,
 *   isCenter: boolean,
 *   isOrphan: boolean,
 *   isSearchMatch: boolean,
 *   isStub: boolean,
 *   modified: string,
 *   outgoingLinkCount: number,
 *   recencyBucket: GraphRecencyBucket,
 *   relativePath: string,
 *   tags: Array<string>,
 *   tagsLower: Array<string>,
 *   titlePlain: string,
 *   validationErrorCount: number,
 *   validationWarningCount: number,
 * }} GraphViewNode
 */

/**
 * @typedef {{
 *   count: number,
 *   hasFieldRef: boolean,
 *   hasInline: boolean,
 *   sourceId: string,
 *   sourceLabel: string,
 *   sourceRelativePath: string | null,
 *   targetEntityId: string,
 * }} GraphUnresolvedLinkView
 */

/**
 * @typedef {{
 *   count: number,
 *   key: string,
 *   label: string,
 * }} GraphFacetItem
 */

/**
 * @typedef {{
 *   colorSlot: GraphColorSlot,
 *   count: number,
 *   filterKind: GraphGroupCriterion | null,
 *   filterValue: string | null,
 *   groupId: string | null,
 *   key: string,
 *   label: string,
 *   visible: boolean,
 * }} GraphLegendItem
 */

/**
 * @typedef {{
 *   connectedComponentCount: number,
 *   edges: Array<LinkGraphEdge>,
 *   facets: {
 *     connectedCount: number,
 *     directives: Array<GraphFacetItem>,
 *     folders: Array<GraphFacetItem>,
 *     invalidCount: number,
 *     orphanCount: number,
 *     orphanStubCount: number,
 *     stubCount: number,
 *     tags: Array<GraphFacetItem>,
 *     totalEdgeCount: number,
 *     totalNodeCount: number,
 *     truncated: boolean,
 *     unresolvedLinkCount: number,
 *     warningCount: number,
 *   },
 *   groupMatchCounts: Map<string, number>,
 *   incomingById: Map<string, Array<{ edge: LinkGraphEdge, neighbor: GraphViewNode }>>,
 *   legend: Array<GraphLegendItem>,
 *   neighborsById: Map<string, Set<string>>,
 *   nodeById: Map<string, GraphViewNode>,
 *   nodes: Array<GraphViewNode>,
 *   outgoingById: Map<string, Array<{ edge: LinkGraphEdge, neighbor: GraphViewNode }>>,
 *   searchActive: boolean,
 *   searchMatchSet: Set<string>,
 *   searchMatchedIds: Array<string>,
 *   snapshotNodeById: Map<string, GraphViewNode>,
 *   topHubs: Array<GraphViewNode>,
 *   unresolvedLinks: Array<GraphUnresolvedLinkView>,
 *   visibleOrphanCount: number,
 *   visibleStubCount: number,
 * }} GraphViewModel
 */

export {
    APP_GRAPH_PLUGIN_ID,
    APP_GRAPH_SETTINGS_SECTION_ID,
    APP_GRAPH_WINDOW_TYPE_ID,
    DEFAULT_CENTER_GRAVITY_PCT,
    DEFAULT_EDGE_OPACITY_PCT,
    DEFAULT_GRAPH_PREFERENCES,
    DEFAULT_LABEL_ZOOM_PCT,
    DEFAULT_LINK_DISTANCE,
    DEFAULT_LOCAL_HOPS,
    DEFAULT_MAX_NODES,
    DEFAULT_NODE_SCALE_PCT,
    DEFAULT_REPULSION_PCT,
    GRAPH_COLOR_BY_MODES,
    GRAPH_GROUP_CRITERIA,
    GRAPH_LAYOUT_MODES,
    GRAPH_LOCAL_DIRECTIONS,
    GRAPH_MODES,
    GRAPH_SEARCH_MODES,
    GRAPH_STATE_SCHEMA_VERSION,
    MAX_CENTER_GRAVITY_PCT,
    MAX_COLOR_GROUPS,
    MAX_EDGE_OPACITY_PCT,
    MAX_GROUP_PRESETS,
    MAX_LABEL_ZOOM_PCT,
    MAX_LINK_DISTANCE,
    MAX_LOCAL_HOPS,
    MAX_MAX_NODES,
    MAX_NODE_SCALE_PCT,
    MAX_PINNED_NODES_PER_WINDOW,
    MAX_PRESET_NAME_LENGTH,
    MAX_REPULSION_PCT,
    MAX_TAG_DEPTH,
    MAX_TAG_LENGTH,
    MIN_CENTER_GRAVITY_PCT,
    MIN_EDGE_OPACITY_PCT,
    MIN_LABEL_ZOOM_PCT,
    MIN_LINK_DISTANCE,
    MIN_LOCAL_HOPS,
    MIN_MAX_NODES,
    MIN_NODE_SCALE_PCT,
    MIN_REPULSION_PCT,
    ROOT_FOLDER_SENTINEL,
    applyGroupPresetToState,
    clampGraphInt,
    clampLocalHops,
    clonePinnedPositions,
    collectRequiredSelectFields,
    createColorGroupRule,
    createDefaultWindowState,
    createGroupPreset,
    extractFolderPath,
    extractNodeTags,
    hasActiveGraphFilters,
    matchesFolderPrefix,
    matchesGroupRule,
    matchesTagPrefix,
    moveColorGroupRule,
    normalizeCameraState,
    normalizeGraphPreferences,
    normalizeGraphPresetCatalog,
    normalizeLayoutMode,
    normalizeLocalDirection,
    normalizePinnedPositions,
    normalizeSearchMode,
    normalizeTagString,
    normalizeWindowState,
    readGraphPreferences,
    resetGraphFilters,
    sanitizeSingleLineLabel,
    serializeGroupPreset,
    serializeWindowState,
    updateColorGroupRule,
};

const COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const DAY_MS = 86_400_000;
const MONTH_MS = 30 * DAY_MS;
const WEEK_MS = 7 * DAY_MS;

const RECENCY_META = Object.freeze({
    day: Object.freeze({ colorSlot: /** @type {GraphColorSlot} */ ("success"), label: "Updated <= 1d" }),
    month: Object.freeze({ colorSlot: /** @type {GraphColorSlot} */ ("accent"), label: "Updated <= 30d" }),
    older: Object.freeze({ colorSlot: /** @type {GraphColorSlot} */ ("neutral"), label: "Older (> 30d)" }),
    unknown: Object.freeze({ colorSlot: /** @type {GraphColorSlot} */ ("neutral"), label: "Unknown date" }),
    week: Object.freeze({ colorSlot: /** @type {GraphColorSlot} */ ("teal"), label: "Updated <= 7d" }),
});

/**
 * Builds the filtered, colored, and summarized view model from a raw backend `LinkGraph` snapshot
 * and a window's filter/group state.
 *
 * When `showInlineLinks` or `showFieldRefLinks` is disabled, effective node link counts, degree,
 * orphan classification, and hub rankings are recomputed from edges matching the active link-type
 * toggles so node sizing, shape encoding, and `showOrphans` filtering stay consistent with visible
 * edges. When both link types are enabled, full-vault link counts are preserved.
 *
 * @param {LinkGraph | null | undefined} rawGraph Raw link graph returned by `transport.getLinkGraph`.
 * @param {GraphWindowState} windowState Active per-window filter and color state.
 * @param {{ nowMs?: number }} [options] Optional evaluation overrides.
 * @returns {GraphViewModel}
 */
export function buildGraphViewModel(rawGraph, windowState, options = {}) {
    const rawNodes = Array.isArray(rawGraph?.nodes) ? rawGraph.nodes : [];
    const rawEdges = Array.isArray(rawGraph?.edges) ? rawGraph.edges : [];
    const rawUnresolved = Array.isArray(rawGraph?.unresolvedLinks) ? rawGraph.unresolvedLinks : [];
    const nowMs = Number.isFinite(options.nowMs) ? /** @type {number} */ (options.nowMs) : Date.now();
    const centerEntityId =
        typeof rawGraph?.centerEntityId === "string" && rawGraph.centerEntityId.length > 0
            ? rawGraph.centerEntityId
            : null;
    const linkTypeFiltered = !windowState.showInlineLinks || !windowState.showFieldRefLinks;

    /** @type {Array<LinkGraphEdge>} */
    const typeAllowedEdges = [];
    /** @type {Map<string, number> | null} */
    const filteredIncomingCounts = linkTypeFiltered ? new Map() : null;
    /** @type {Map<string, number> | null} */
    const filteredOutgoingCounts = linkTypeFiltered ? new Map() : null;

    if (linkTypeFiltered) {
        /** @type {Set<string>} */
        const snapshotIds = new Set();
        for (const rawNode of rawNodes) {
            snapshotIds.add(rawNode.id);
        }
        for (const edge of rawEdges) {
            if (!isEdgeAllowedByType(edge, windowState)) {
                continue;
            }
            typeAllowedEdges.push(edge);
            if (snapshotIds.has(edge.sourceId) && snapshotIds.has(edge.targetId)) {
                const weight = Math.max(1, edge.weight || 1);
                filteredOutgoingCounts.set(
                    edge.sourceId,
                    (filteredOutgoingCounts.get(edge.sourceId) ?? 0) + weight
                );
                filteredIncomingCounts.set(
                    edge.targetId,
                    (filteredIncomingCounts.get(edge.targetId) ?? 0) + weight
                );
            }
        }
    } else {
        for (const edge of rawEdges) {
            typeAllowedEdges.push(edge);
        }
    }

    /** @type {Array<GraphViewNode>} */
    const snapshotNodes = [];
    /** @type {Map<string, GraphViewNode>} */
    const snapshotNodeById = new Map();
    /** @type {Map<string, number>} */
    const directiveCounts = new Map();
    /** @type {Map<string, { count: number, label: string }>} */
    const tagCounts = new Map();
    /** @type {Map<string, { count: number, label: string }>} */
    const folderCounts = new Map();

    let stubCount = 0;
    let orphanCount = 0;
    let orphanStubCount = 0;
    let connectedCount = 0;
    let invalidCount = 0;
    let warningCount = 0;
    const colorByFieldName =
        windowState.colorBy === "field" ? normalizeNomFieldName(windowState.colorByField) : null;
    /** @type {Set<string>} */
    const distinctFieldValues = new Set();

    for (const rawNode of rawNodes) {
        const incomingLinkCount = linkTypeFiltered
            ? filteredIncomingCounts.get(rawNode.id) ?? 0
            : rawNode.incomingLinkCount;
        const outgoingLinkCount = linkTypeFiltered
            ? filteredOutgoingCounts.get(rawNode.id) ?? 0
            : rawNode.outgoingLinkCount;
        const degree = incomingLinkCount + outgoingLinkCount;
        const isStub = rawNode.blockCount === 0;
        const isOrphan = degree === 0;
        const folderPath = extractFolderPath(rawNode.relativePath);
        const folderDisplay = folderPath.length > 0 ? folderPath : "(Root)";
        const tags = extractNodeTags(rawNode.fields);
        const tagsLower = tags.map((tag) => tag.toLowerCase());
        const fieldValuesByName = extractNodeFieldMap(rawNode.fields);
        const displayLabel = deriveNodeDisplayLabel(rawNode);
        const modified = typeof rawNode.modified === "string" ? rawNode.modified : "";
        const recencyBucket = classifyRecencyBucket(modified, nowMs);
        const validationErrorCount = Number.isFinite(rawNode.validationErrorCount)
            ? Math.max(0, Math.trunc(rawNode.validationErrorCount))
            : 0;
        const validationWarningCount = Number.isFinite(rawNode.validationWarningCount)
            ? Math.max(0, Math.trunc(rawNode.validationWarningCount))
            : 0;

        if (isStub) {
            stubCount += 1;
        }
        if (isOrphan) {
            orphanCount += 1;
        } else {
            connectedCount += 1;
        }
        if (isStub && isOrphan) {
            orphanStubCount += 1;
        }
        if (validationErrorCount > 0) {
            invalidCount += 1;
        }
        if (validationWarningCount > 0) {
            warningCount += 1;
        }

        if (colorByFieldName !== null) {
            const fieldVals = fieldValuesByName.get(colorByFieldName);
            if (fieldVals && fieldVals.length > 0) {
                distinctFieldValues.add(fieldVals[0].toLowerCase());
            }
        }

        const directiveKey = rawNode.directive.toLowerCase();
        directiveCounts.set(directiveKey, (directiveCounts.get(directiveKey) ?? 0) + 1);

        const folderKey = folderPath.length > 0 ? folderPath.toLowerCase() : ROOT_FOLDER_SENTINEL;
        const existingFolder = folderCounts.get(folderKey);
        if (existingFolder) {
            existingFolder.count += 1;
        } else {
            folderCounts.set(folderKey, { count: 1, label: folderDisplay });
        }

        for (let tagIndex = 0; tagIndex < tags.length; tagIndex += 1) {
            const tagKey = tagsLower[tagIndex];
            const existingTag = tagCounts.get(tagKey);
            if (existingTag) {
                existingTag.count += 1;
            } else {
                tagCounts.set(tagKey, { count: 1, label: tags[tagIndex] });
            }
        }

        /** @type {GraphViewNode} */
        const viewNode = {
            blockCount: rawNode.blockCount,
            colorSlot: "neutral",
            degree,
            directive: rawNode.directive,
            displayLabel,
            fieldValuesByName,
            folderDisplay,
            folderPath,
            groupId: null,
            groupLabel: "Ungrouped",
            hopDistance: rawNode.hopDistance ?? null,
            id: rawNode.id,
            incomingLinkCount,
            isCenter: centerEntityId !== null && rawNode.id === centerEntityId,
            isOrphan,
            isSearchMatch: false,
            isStub,
            modified,
            outgoingLinkCount,
            recencyBucket,
            relativePath: rawNode.relativePath,
            tags,
            tagsLower,
            titlePlain: rawNode.titlePlain,
            validationErrorCount,
            validationWarningCount,
        };
        snapshotNodes.push(viewNode);
        snapshotNodeById.set(viewNode.id, viewNode);
    }

    const directiveFacets = buildSortedFacetsFromCountMap(directiveCounts);
    const tagFacets = buildSortedFacetsFromLabelMap(tagCounts);
    const folderFacets = buildSortedFacetsFromLabelMap(folderCounts);

    const autoDirectiveSlots = assignDeterministicColorSlots(directiveFacets.map((item) => item.key));
    const autoTagSlots = assignDeterministicColorSlots(tagFacets.map((item) => item.key));
    const autoFolderSlots = assignDeterministicColorSlots(folderFacets.map((item) => item.key));
    const autoFieldSlots = assignDeterministicColorSlots([...distinctFieldValues].sort());

    const customGroups = windowState.colorGroups;
    const activeSoloGroupId =
        windowState.soloGroupId !== null &&
        customGroups.some((rule) => rule.id === windowState.soloGroupId)
            ? windowState.soloGroupId
            : null;
    /** @type {Map<string, number>} */
    const groupMatchCounts = new Map();
    for (const rule of customGroups) {
        groupMatchCounts.set(rule.id, 0);
    }

    const parsedSearch = parseGraphSearchQuery(windowState.searchQuery);
    const searchActive = !parsedSearch.isEmpty;
    const searchMode = windowState.searchMode === "highlight" ? "highlight" : "filter";
    const pinnedIds = new Set(Object.keys(windowState.pinnedPositions ?? {}));
    const directiveFilterLower =
        windowState.directiveFilter !== null && windowState.directiveFilter.trim().length > 0
            ? windowState.directiveFilter.trim().toLowerCase()
            : null;
    const tagFilterLower =
        windowState.tagFilter !== null && windowState.tagFilter.trim().length > 0
            ? normalizeTagString(windowState.tagFilter).toLowerCase()
            : null;
    const folderFilterNormalized = normalizeFolderFilter(windowState.folderFilter);

    /** @type {Array<GraphViewNode>} */
    const visibleNodes = [];
    /** @type {Map<string, GraphViewNode>} */
    const visibleNodeById = new Map();
    /** @type {Map<string, GraphLegendItem>} */
    const autoLegendCounts = new Map();
    /** @type {Array<string>} */
    const searchMatchedIds = [];
    /** @type {Set<string>} */
    const searchMatchSet = new Set();
    let visibleStubCount = 0;
    let visibleOrphanCount = 0;

    for (const node of snapshotNodes) {
        const matchedRule = findFirstMatchingGroupRule(node, customGroups);
        if (matchedRule !== null) {
            groupMatchCounts.set(matchedRule.id, (groupMatchCounts.get(matchedRule.id) ?? 0) + 1);
        }

        assignNodeColorAndGroup(
            node,
            windowState.colorBy,
            colorByFieldName,
            matchedRule,
            autoDirectiveSlots,
            autoTagSlots,
            autoFolderSlots,
            autoFieldSlots
        );

        const matchesSearch = searchActive
            ? matchesParsedGraphQuery(node, parsedSearch, { pinnedIds })
            : false;
        node.isSearchMatch = matchesSearch;

        if (
            !passesNodeVisibilityFilters(node, {
                activeSoloGroupId,
                directiveFilterLower,
                folderFilterNormalized,
                matchedRule,
                matchesSearch,
                searchActive,
                searchMode,
                showOrphans: windowState.showOrphans,
                showStubs: windowState.showStubs,
                tagFilterLower,
            })
        ) {
            continue;
        }

        visibleNodes.push(node);
        visibleNodeById.set(node.id, node);
        if (searchActive && matchesSearch) {
            searchMatchedIds.push(node.id);
            searchMatchSet.add(node.id);
        }
        if (node.isStub) {
            visibleStubCount += 1;
        }
        if (node.isOrphan) {
            visibleOrphanCount += 1;
        }
        recordAutoLegendEntry(autoLegendCounts, node, windowState.colorBy, colorByFieldName);
    }

    /** @type {Array<LinkGraphEdge>} */
    const visibleEdges = [];
    /** @type {Map<string, Array<{ edge: LinkGraphEdge, neighbor: GraphViewNode }>>} */
    const incomingById = new Map();
    /** @type {Map<string, Array<{ edge: LinkGraphEdge, neighbor: GraphViewNode }>>} */
    const outgoingById = new Map();
    /** @type {Map<string, Set<string>>} */
    const neighborsById = new Map();

    for (const node of visibleNodes) {
        neighborsById.set(node.id, new Set());
    }

    for (const edge of typeAllowedEdges) {
        const sourceSnapshot = snapshotNodeById.get(edge.sourceId);
        const targetSnapshot = snapshotNodeById.get(edge.targetId);
        if (sourceSnapshot && targetSnapshot) {
            pushAdjacencyEntry(outgoingById, edge.sourceId, { edge, neighbor: targetSnapshot });
            pushAdjacencyEntry(incomingById, edge.targetId, { edge, neighbor: sourceSnapshot });
        }

        if (!visibleNodeById.has(edge.sourceId) || !visibleNodeById.has(edge.targetId)) {
            continue;
        }
        visibleEdges.push(edge);
        neighborsById.get(edge.sourceId)?.add(edge.targetId);
        neighborsById.get(edge.targetId)?.add(edge.sourceId);
    }

    sortAdjacencyLists(incomingById);
    sortAdjacencyLists(outgoingById);

    const legend = buildLegendItems(
        windowState.colorBy,
        customGroups,
        groupMatchCounts,
        activeSoloGroupId,
        autoLegendCounts
    );
    const connectedComponentCount = countConnectedComponents(visibleNodes, neighborsById);
    const topHubs = [...visibleNodes]
        .filter((node) => node.degree > 0)
        .sort((left, right) => {
            if (right.degree !== left.degree) {
                return right.degree - left.degree;
            }
            return COLLATOR.compare(left.displayLabel, right.displayLabel);
        })
        .slice(0, 5);

    /** @type {Array<GraphUnresolvedLinkView>} */
    const unresolvedLinks = rawUnresolved.map((entry) => {
        const sourceNode = snapshotNodeById.get(entry.sourceId) ?? null;
        return {
            count: entry.count,
            hasFieldRef: Boolean(entry.hasFieldRef),
            hasInline: Boolean(entry.hasInline),
            sourceId: entry.sourceId,
            sourceLabel: sourceNode ? sourceNode.displayLabel : entry.sourceId,
            sourceRelativePath: sourceNode ? sourceNode.relativePath : null,
            targetEntityId: entry.targetEntityId,
        };
    });

    return {
        connectedComponentCount,
        edges: visibleEdges,
        facets: {
            connectedCount,
            directives: directiveFacets,
            folders: folderFacets,
            invalidCount,
            orphanCount,
            orphanStubCount,
            stubCount,
            tags: tagFacets,
            totalEdgeCount: rawGraph?.totalEdgeCount ?? rawEdges.length,
            totalNodeCount: rawGraph?.totalEntityCount ?? rawNodes.length,
            truncated: Boolean(rawGraph?.truncated),
            unresolvedLinkCount: rawGraph?.unresolvedLinkCount ?? unresolvedLinks.length,
            warningCount,
        },
        groupMatchCounts,
        incomingById,
        legend,
        neighborsById,
        nodeById: visibleNodeById,
        nodes: visibleNodes,
        outgoingById,
        searchActive,
        searchMatchSet,
        searchMatchedIds,
        snapshotNodeById,
        topHubs,
        unresolvedLinks,
        visibleOrphanCount,
        visibleStubCount,
    };
}

/**
 * Assigns deterministic semantic color slots to sorted category keys.
 * @param {ReadonlyArray<string>} sortedKeys Sorted category keys.
 * @returns {Map<string, GraphColorSlot>}
 */
function assignDeterministicColorSlots(sortedKeys) {
    /** @type {Map<string, GraphColorSlot>} */
    const mapping = new Map();
    for (let index = 0; index < sortedKeys.length; index += 1) {
        mapping.set(sortedKeys[index], GRAPH_COLOR_SLOTS[index % GRAPH_COLOR_SLOTS.length]);
    }
    return mapping;
}

/**
 * Resolves a node's active `colorSlot`, `groupId`, and `groupLabel` for the selected color mode.
 * @param {GraphViewNode} node Enriched node to update in place.
 * @param {GraphColorByMode} colorBy Active color grouping mode.
 * @param {string | null} colorByFieldName Normalized `.nom` field name for `colorBy === "field"`.
 * @param {GraphColorGroupRule | null} matchedRule First matching custom group rule.
 * @param {Map<string, GraphColorSlot>} directiveSlots Directive color map.
 * @param {Map<string, GraphColorSlot>} tagSlots Tag color map.
 * @param {Map<string, GraphColorSlot>} folderSlots Folder color map.
 * @param {Map<string, GraphColorSlot>} fieldSlots Field value color map.
 */
function assignNodeColorAndGroup(
    node,
    colorBy,
    colorByFieldName,
    matchedRule,
    directiveSlots,
    tagSlots,
    folderSlots,
    fieldSlots
) {
    if (colorBy === "custom") {
        if (matchedRule !== null) {
            node.colorSlot = matchedRule.colorToken;
            node.groupId = matchedRule.id;
            node.groupLabel = matchedRule.label;
        } else {
            node.colorSlot = "neutral";
            node.groupId = null;
            node.groupLabel = "Ungrouped";
        }
        return;
    }

    if (colorBy === "directive") {
        const key = node.directive.toLowerCase();
        node.colorSlot = directiveSlots.get(key) ?? "accent";
        node.groupId = matchedRule ? matchedRule.id : null;
        node.groupLabel = node.directive;
        return;
    }

    if (colorBy === "tag") {
        if (node.tags.length > 0) {
            const firstTagLower = node.tagsLower[0];
            node.colorSlot = tagSlots.get(firstTagLower) ?? "accent";
            node.groupId = matchedRule ? matchedRule.id : null;
            node.groupLabel = `#${node.tags[0]}`;
        } else {
            node.colorSlot = "neutral";
            node.groupId = matchedRule ? matchedRule.id : null;
            node.groupLabel = "Untagged";
        }
        return;
    }

    if (colorBy === "field") {
        const values = colorByFieldName ? node.fieldValuesByName.get(colorByFieldName) : null;
        if (colorByFieldName && values && values.length > 0) {
            const valueKey = values[0].toLowerCase();
            node.colorSlot = fieldSlots.get(valueKey) ?? "accent";
            node.groupId = matchedRule ? matchedRule.id : null;
            node.groupLabel = `${colorByFieldName}: ${values[0]}`;
        } else {
            node.colorSlot = "neutral";
            node.groupId = matchedRule ? matchedRule.id : null;
            node.groupLabel = colorByFieldName ? `${colorByFieldName}: (unset)` : "No field set";
        }
        return;
    }

    if (colorBy === "recency") {
        const meta = RECENCY_META[node.recencyBucket] ?? RECENCY_META.unknown;
        node.colorSlot = meta.colorSlot;
        node.groupId = matchedRule ? matchedRule.id : null;
        node.groupLabel = meta.label;
        return;
    }

    if (colorBy === "validation") {
        if (node.validationErrorCount > 0) {
            node.colorSlot = "danger";
            node.groupLabel = "Validation errors";
        } else if (node.validationWarningCount > 0) {
            node.colorSlot = "warn";
            node.groupLabel = "Warnings";
        } else {
            node.colorSlot = "success";
            node.groupLabel = "Valid";
        }
        node.groupId = matchedRule ? matchedRule.id : null;
        return;
    }

    const folderKey =
        node.folderPath.length > 0 ? node.folderPath.toLowerCase() : ROOT_FOLDER_SENTINEL;
    node.colorSlot = folderSlots.get(folderKey) ?? "accent";
    node.groupId = matchedRule ? matchedRule.id : null;
    node.groupLabel = node.folderDisplay;
}

/**
 * Classifies an entity's ISO-8601 `modified` timestamp into a relative recency bucket.
 * @param {string} modified ISO-8601 timestamp string.
 * @param {number} nowMs Current epoch milliseconds.
 * @returns {GraphRecencyBucket}
 */
function classifyRecencyBucket(modified, nowMs) {
    if (typeof modified !== "string" || modified.trim().length === 0) {
        return "unknown";
    }
    const parsedMs = Date.parse(modified);
    if (!Number.isFinite(parsedMs)) {
        return "unknown";
    }
    const ageMs = Math.max(0, nowMs - parsedMs);
    if (ageMs <= DAY_MS) {
        return "day";
    }
    if (ageMs <= WEEK_MS) {
        return "week";
    }
    if (ageMs <= MONTH_MS) {
        return "month";
    }
    return "older";
}

/**
 * Builds the interactive legend rows for the active color strategy.
 * @param {GraphColorByMode} colorBy Active color grouping strategy.
 * @param {ReadonlyArray<GraphColorGroupRule>} customGroups Defined custom group rules.
 * @param {Map<string, number>} groupMatchCounts Match counts per custom rule ID.
 * @param {string | null} activeSoloGroupId Active soloed custom group ID.
 * @param {Map<string, GraphLegendItem>} autoLegendCounts Visible counts for automatic grouping.
 * @returns {Array<GraphLegendItem>}
 */
function buildLegendItems(
    colorBy,
    customGroups,
    groupMatchCounts,
    activeSoloGroupId,
    autoLegendCounts
) {
    if (colorBy === "custom") {
        return customGroups.map((rule) => ({
            colorSlot: rule.colorToken,
            count: groupMatchCounts.get(rule.id) ?? 0,
            filterKind: rule.kind,
            filterValue: rule.value,
            groupId: rule.id,
            key: rule.id,
            label: rule.label,
            visible: activeSoloGroupId !== null ? rule.id === activeSoloGroupId : rule.visible,
        }));
    }
    return [...autoLegendCounts.values()].sort((left, right) => {
        if (right.count !== left.count) {
            return right.count - left.count;
        }
        return COLLATOR.compare(left.label, right.label);
    });
}

/**
 * Converts a plain `key -> count` map into sorted `GraphFacetItem` entries.
 * @param {Map<string, number>} counts Count map.
 * @returns {Array<GraphFacetItem>}
 */
function buildSortedFacetsFromCountMap(counts) {
    return [...counts.entries()]
        .map(([key, count]) => ({ count, key, label: key }))
        .sort((left, right) => {
            if (right.count !== left.count) {
                return right.count - left.count;
            }
            return COLLATOR.compare(left.label, right.label);
        });
}

/**
 * Converts a `key -> { count, label }` map into sorted `GraphFacetItem` entries.
 * @param {Map<string, { count: number, label: string }>} counts Count and label map.
 * @returns {Array<GraphFacetItem>}
 */
function buildSortedFacetsFromLabelMap(counts) {
    return [...counts.entries()]
        .map(([key, entry]) => ({ count: entry.count, key, label: entry.label }))
        .sort((left, right) => {
            if (right.count !== left.count) {
                return right.count - left.count;
            }
            return COLLATOR.compare(left.label, right.label);
        });
}

/**
 * Counts undirected connected components across visible nodes via iterative BFS.
 * @param {ReadonlyArray<GraphViewNode>} nodes Visible nodes.
 * @param {Map<string, Set<string>>} neighborsById Visible undirected adjacency map.
 * @returns {number}
 */
function countConnectedComponents(nodes, neighborsById) {
    /** @type {Set<string>} */
    const visited = new Set();
    let components = 0;

    for (const node of nodes) {
        if (visited.has(node.id)) {
            continue;
        }
        components += 1;
        const queue = [node.id];
        visited.add(node.id);
        let headIndex = 0;
        while (headIndex < queue.length) {
            const currentId = queue[headIndex];
            headIndex += 1;
            const neighbors = neighborsById.get(currentId);
            if (!neighbors) {
                continue;
            }
            for (const neighborId of neighbors) {
                if (!visited.has(neighborId)) {
                    visited.add(neighborId);
                    queue.push(neighborId);
                }
            }
        }
    }
    return components;
}

/**
 * Derives a readable display label for a graph node, falling back to filename stem or ID.
 * @param {LinkGraphNode} rawNode Raw link graph node.
 * @returns {string}
 */
function deriveNodeDisplayLabel(rawNode) {
    const plainTitle = rawNode.titlePlain.trim();
    if (plainTitle.length > 0) {
        return plainTitle;
    }
    const normalizedPath = rawNode.relativePath.replace(/\\/g, "/");
    const lastSegment = normalizedPath.slice(normalizedPath.lastIndexOf("/") + 1);
    const stem = lastSegment.toLowerCase().endsWith(".nom")
        ? lastSegment.slice(0, -4)
        : lastSegment;
    return stem.trim().length > 0 ? stem.trim() : rawNode.id;
}

/**
 * Returns the first custom color/filter group rule matching `node`, or `null`.
 * @param {GraphViewNode} node Candidate node.
 * @param {ReadonlyArray<GraphColorGroupRule>} rules Ordered custom group rules.
 * @returns {GraphColorGroupRule | null}
 */
function findFirstMatchingGroupRule(node, rules) {
    for (const rule of rules) {
        if (matchesGroupRule(node, rule)) {
            return rule;
        }
    }
    return null;
}

/**
 * Returns true when an edge is permitted under the active `showInlineLinks` / `showFieldRefLinks` flags.
 * @param {LinkGraphEdge} edge Candidate directed edge.
 * @param {GraphWindowState} windowState Active window filter state.
 * @returns {boolean}
 */
function isEdgeAllowedByType(edge, windowState) {
    return (
        (edge.hasInline && windowState.showInlineLinks) ||
        (edge.hasFieldRef && windowState.showFieldRefLinks)
    );
}

/**
 * Evaluates all active visibility predicates for one node.
 * @param {GraphViewNode} node Candidate node.
 * @param {{
 *   activeSoloGroupId: string | null,
 *   directiveFilterLower: string | null,
 *   folderFilterNormalized: string | null,
 *   matchedRule: GraphColorGroupRule | null,
 *   matchesSearch: boolean,
 *   searchActive: boolean,
 *   searchMode: GraphSearchMode,
 *   showOrphans: boolean,
 *   showStubs: boolean,
 *   tagFilterLower: string | null,
 * }} filters Active filter parameters.
 * @returns {boolean}
 */
function passesNodeVisibilityFilters(node, filters) {
    if (!filters.showStubs && node.isStub) {
        return false;
    }
    if (!filters.showOrphans && node.isOrphan) {
        return false;
    }
    if (filters.activeSoloGroupId !== null) {
        if (filters.matchedRule === null || filters.matchedRule.id !== filters.activeSoloGroupId) {
            return false;
        }
    } else if (filters.matchedRule !== null && !filters.matchedRule.visible) {
        return false;
    }
    if (
        filters.directiveFilterLower !== null &&
        node.directive.toLowerCase() !== filters.directiveFilterLower
    ) {
        return false;
    }
    if (
        filters.tagFilterLower !== null &&
        !matchesTagPrefix(node.tagsLower, filters.tagFilterLower)
    ) {
        return false;
    }
    if (
        filters.folderFilterNormalized !== null &&
        !matchesFolderPrefix(node.folderPath, filters.folderFilterNormalized)
    ) {
        return false;
    }
    if (filters.searchActive && filters.searchMode === "filter" && !filters.matchesSearch) {
        return false;
    }
    return true;
}

/**
 * Appends a directed neighbor entry to an adjacency map.
 * @param {Map<string, Array<{ edge: LinkGraphEdge, neighbor: GraphViewNode }>>} adjacencyMap Target map.
 * @param {string} nodeId Source map key.
 * @param {{ edge: LinkGraphEdge, neighbor: GraphViewNode }} entry Adjacency item.
 */
function pushAdjacencyEntry(adjacencyMap, nodeId, entry) {
    let list = adjacencyMap.get(nodeId);
    if (!list) {
        list = [];
        adjacencyMap.set(nodeId, list);
    }
    list.push(entry);
}

/**
 * Accumulates automatic legend item counts for a visible node when `colorBy !== "custom"`.
 * @param {Map<string, GraphLegendItem>} autoLegendCounts Accumulator map.
 * @param {GraphViewNode} node Visible node.
 * @param {GraphColorByMode} colorBy Active color mode.
 */
function recordAutoLegendEntry(autoLegendCounts, node, colorBy, colorByFieldName = null) {
    if (colorBy === "custom") {
        return;
    }
    let key = "";
    /** @type {GraphGroupCriterion | null} */
    let filterKind = null;
    /** @type {string | null} */
    let filterValue = null;
    if (colorBy === "directive") {
        key = `directive:${node.directive.toLowerCase()}`;
        filterKind = "directive";
        filterValue = node.directive.toLowerCase();
    } else if (colorBy === "tag") {
        if (node.tags.length > 0) {
            key = `tag:${node.tagsLower[0]}`;
            filterKind = "tag";
            filterValue = node.tags[0];
        } else {
            key = "tag:__untagged__";
        }
    } else if (colorBy === "field") {
        key = `field:${colorByFieldName ?? ""}:${node.groupLabel.toLowerCase()}`;
    } else if (colorBy === "recency") {
        key = `recency:${node.recencyBucket}`;
    } else if (colorBy === "validation") {
        key = `validation:${node.colorSlot}`;
    } else {
        const folderValue = node.folderPath.length > 0 ? node.folderPath : ROOT_FOLDER_SENTINEL;
        key = `folder:${folderValue.toLowerCase()}`;
        filterKind = "folder";
        filterValue = folderValue;
    }

    const existing = autoLegendCounts.get(key);
    if (existing) {
        existing.count += 1;
        return;
    }
    autoLegendCounts.set(key, {
        colorSlot: node.colorSlot,
        count: 1,
        filterKind,
        filterValue,
        groupId: null,
        key,
        label: node.groupLabel,
        visible: true,
    });
}

/**
 * Sorts each adjacency list deterministically by neighbor display label and ID.
 * @param {Map<string, Array<{ edge: LinkGraphEdge, neighbor: GraphViewNode }>>} adjacencyMap Adjacency map.
 */
function sortAdjacencyLists(adjacencyMap) {
    for (const entries of adjacencyMap.values()) {
        entries.sort((left, right) => {
            const labelOrder = COLLATOR.compare(
                left.neighbor.displayLabel,
                right.neighbor.displayLabel
            );
            return labelOrder !== 0 ? labelOrder : left.neighbor.id.localeCompare(right.neighbor.id);
        });
    }
}
