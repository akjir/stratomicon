// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure DOM-free state codecs, hierarchical tag/folder helpers, multi-facet filtering,
 * ordered directive/tag/folder/stub/orphan color and filter groups, and summary metrics
 * for the optional Core `app-graph` plugin.
 */

import { GRAPH_COLOR_SLOTS, normalizeGraphColorSlot } from "./graph_theme.js";

/** @typedef {import("./graph_theme.js").GraphColorSlot} GraphColorSlot */
/** @typedef {"global" | "local"} GraphViewMode */
/** @typedef {"custom" | "directive" | "folder" | "tag"} GraphColorByMode */
/** @typedef {"directive" | "folder" | "orphan" | "stub" | "tag"} GraphGroupCriterion */

/**
 * @typedef {{
 *   colorToken: GraphColorSlot,
 *   id: string,
 *   kind: GraphGroupCriterion,
 *   label: string,
 *   value: string,
 *   visible: boolean,
 * }} GraphColorGroupRule
 */

/**
 * @typedef {{
 *   colorBy: GraphColorByMode,
 *   defaultLocalHops: number,
 *   defaultMode: GraphViewMode,
 *   showArrows: boolean,
 *   showLabels: boolean,
 *   showOrphans: boolean,
 *   showStubs: boolean,
 * }} GraphPreferences
 */

/**
 * @typedef {{
 *   colorBy: GraphColorByMode,
 *   colorGroups: Array<GraphColorGroupRule>,
 *   directiveFilter: string | null,
 *   folderFilter: string | null,
 *   followFocused: boolean,
 *   localHops: number,
 *   mode: GraphViewMode,
 *   pinnedCenterEntityId: string | null,
 *   searchQuery: string,
 *   selectedNodeId: string | null,
 *   showArrows: boolean,
 *   showFieldRefLinks: boolean,
 *   showInlineLinks: boolean,
 *   showLabels: boolean,
 *   showOrphans: boolean,
 *   showStubs: boolean,
 *   soloGroupId: string | null,
 *   tagFilter: string | null,
 * }} GraphWindowState
 */

/**
 * @typedef {{
 *   blockCount: number,
 *   colorSlot: GraphColorSlot,
 *   degree: number,
 *   directive: string,
 *   displayLabel: string,
 *   folderDisplay: string,
 *   folderPath: string,
 *   groupId: string | null,
 *   groupLabel: string,
 *   hopDistance: number | null,
 *   id: string,
 *   incomingLinkCount: number,
 *   isCenter: boolean,
 *   isOrphan: boolean,
 *   isStub: boolean,
 *   outgoingLinkCount: number,
 *   relativePath: string,
 *   tags: Array<string>,
 *   tagsLower: Array<string>,
 *   titlePlain: string,
 * }} GraphViewNode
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
 *     orphanCount: number,
 *     orphanStubCount: number,
 *     stubCount: number,
 *     tags: Array<GraphFacetItem>,
 *     totalEdgeCount: number,
 *     totalNodeCount: number,
 *     truncated: boolean,
 *     unresolvedLinkCount: number,
 *   },
 *   groupMatchCounts: Map<string, number>,
 *   incomingById: Map<string, Array<{ edge: LinkGraphEdge, neighbor: GraphViewNode }>>,
 *   legend: Array<GraphLegendItem>,
 *   neighborsById: Map<string, Set<string>>,
 *   nodeById: Map<string, GraphViewNode>,
 *   nodes: Array<GraphViewNode>,
 *   outgoingById: Map<string, Array<{ edge: LinkGraphEdge, neighbor: GraphViewNode }>>,
 *   snapshotNodeById: Map<string, GraphViewNode>,
 *   topHubs: Array<GraphViewNode>,
 *   visibleOrphanCount: number,
 *   visibleStubCount: number,
 * }} GraphViewModel
 */

export const APP_GRAPH_PLUGIN_ID = "app-graph";
export const APP_GRAPH_SETTINGS_SECTION_ID = "graph-settings";
export const APP_GRAPH_WINDOW_TYPE_ID = "app-graph:graph";
export const DEFAULT_LOCAL_HOPS = 1;
export const MAX_COLOR_GROUPS = 24;
export const MAX_LOCAL_HOPS = 5;
export const MAX_TAG_DEPTH = 8;
export const MAX_TAG_LENGTH = 64;
export const MIN_LOCAL_HOPS = 1;
export const ROOT_FOLDER_SENTINEL = "/";

/** @type {ReadonlyArray<GraphColorByMode>} */
export const GRAPH_COLOR_BY_MODES = Object.freeze(["directive", "tag", "folder", "custom"]);

/** @type {ReadonlyArray<GraphGroupCriterion>} */
export const GRAPH_GROUP_CRITERIA = Object.freeze([
    "directive",
    "tag",
    "folder",
    "stub",
    "orphan",
]);

/** @type {ReadonlyArray<GraphViewMode>} */
export const GRAPH_MODES = Object.freeze(["global", "local"]);

/** @type {Readonly<GraphPreferences>} */
export const DEFAULT_GRAPH_PREFERENCES = Object.freeze({
    colorBy: "custom",
    defaultLocalHops: DEFAULT_LOCAL_HOPS,
    defaultMode: "global",
    showArrows: false,
    showLabels: true,
    showOrphans: true,
    showStubs: true,
});

const COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const CONTROL_CHARS_PATTERN = /[\u0000-\u001F\u007F-\u009F]/;
const LEADING_HASH_PATTERN = /^#+/;
const TRAILING_SLASHES_PATTERN = /\/+$/;

/**
 * Builds the filtered, colored, and summarized view model from a raw backend `LinkGraph` snapshot
 * and a window's filter/group state.
 * @param {LinkGraph | null | undefined} rawGraph Raw link graph returned by `transport.getLinkGraph`.
 * @param {GraphWindowState} windowState Active per-window filter and color state.
 * @returns {GraphViewModel}
 */
export function buildGraphViewModel(rawGraph, windowState) {
    const rawNodes = Array.isArray(rawGraph?.nodes) ? rawGraph.nodes : [];
    const rawEdges = Array.isArray(rawGraph?.edges) ? rawGraph.edges : [];
    const centerEntityId =
        typeof rawGraph?.centerEntityId === "string" && rawGraph.centerEntityId.length > 0
            ? rawGraph.centerEntityId
            : null;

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

    for (const rawNode of rawNodes) {
        const degree = rawNode.incomingLinkCount + rawNode.outgoingLinkCount;
        const isStub = rawNode.blockCount === 0;
        const isOrphan = degree === 0;
        const folderPath = extractFolderPath(rawNode.relativePath);
        const folderDisplay = folderPath.length > 0 ? folderPath : "(Root)";
        const tags = extractNodeTags(rawNode.fields);
        const tagsLower = tags.map((tag) => tag.toLowerCase());
        const displayLabel = deriveNodeDisplayLabel(rawNode);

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
            folderDisplay,
            folderPath,
            groupId: null,
            groupLabel: "Ungrouped",
            hopDistance: rawNode.hopDistance ?? null,
            id: rawNode.id,
            incomingLinkCount: rawNode.incomingLinkCount,
            isCenter: centerEntityId !== null && rawNode.id === centerEntityId,
            isOrphan,
            isStub,
            outgoingLinkCount: rawNode.outgoingLinkCount,
            relativePath: rawNode.relativePath,
            tags,
            tagsLower,
            titlePlain: rawNode.titlePlain,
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

    const searchNeedle = windowState.searchQuery.trim().toLowerCase();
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
            matchedRule,
            autoDirectiveSlots,
            autoTagSlots,
            autoFolderSlots
        );

        if (!passesNodeVisibilityFilters(node, {
            activeSoloGroupId,
            directiveFilterLower,
            folderFilterNormalized,
            matchedRule,
            searchNeedle,
            showOrphans: windowState.showOrphans,
            showStubs: windowState.showStubs,
            tagFilterLower,
        })) {
            continue;
        }

        visibleNodes.push(node);
        visibleNodeById.set(node.id, node);
        if (node.isStub) {
            visibleStubCount += 1;
        }
        if (node.isOrphan) {
            visibleOrphanCount += 1;
        }
        recordAutoLegendEntry(autoLegendCounts, node, windowState.colorBy);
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

    for (const edge of rawEdges) {
        const sourceSnapshot = snapshotNodeById.get(edge.sourceId);
        const targetSnapshot = snapshotNodeById.get(edge.targetId);
        if (sourceSnapshot && targetSnapshot) {
            pushAdjacencyEntry(outgoingById, edge.sourceId, { edge, neighbor: targetSnapshot });
            pushAdjacencyEntry(incomingById, edge.targetId, { edge, neighbor: sourceSnapshot });
        }

        if (!visibleNodeById.has(edge.sourceId) || !visibleNodeById.has(edge.targetId)) {
            continue;
        }
        const edgeAllowed =
            (edge.hasInline && windowState.showInlineLinks) ||
            (edge.hasFieldRef && windowState.showFieldRefLinks);
        if (!edgeAllowed) {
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

    return {
        connectedComponentCount,
        edges: visibleEdges,
        facets: {
            connectedCount,
            directives: directiveFacets,
            folders: folderFacets,
            orphanCount,
            orphanStubCount,
            stubCount,
            tags: tagFacets,
            totalEdgeCount: rawGraph?.totalEdgeCount ?? rawEdges.length,
            totalNodeCount: rawGraph?.totalEntityCount ?? rawNodes.length,
            truncated: Boolean(rawGraph?.truncated),
            unresolvedLinkCount: rawGraph?.unresolvedLinkCount ?? 0,
        },
        groupMatchCounts,
        incomingById,
        legend,
        neighborsById,
        nodeById: visibleNodeById,
        nodes: visibleNodes,
        outgoingById,
        snapshotNodeById,
        topHubs,
        visibleOrphanCount,
        visibleStubCount,
    };
}

/**
 * Clamps a requested local neighborhood hop depth into `[MIN_LOCAL_HOPS, MAX_LOCAL_HOPS]`.
 * @param {unknown} rawValue Candidate hop count.
 * @param {number} [fallback] Default hop depth when invalid.
 * @returns {number}
 */
export function clampLocalHops(rawValue, fallback = DEFAULT_LOCAL_HOPS) {
    const numeric = typeof rawValue === "number" ? rawValue : Number(rawValue);
    if (!Number.isFinite(numeric)) {
        return fallback;
    }
    return Math.max(MIN_LOCAL_HOPS, Math.min(MAX_LOCAL_HOPS, Math.trunc(numeric)));
}

/**
 * Creates a normalized custom color/filter group rule with a unique identifier and default label.
 * @param {{
 *   colorToken?: unknown,
 *   id?: unknown,
 *   kind: unknown,
 *   label?: unknown,
 *   value?: unknown,
 *   visible?: unknown,
 * }} input Raw group rule fields.
 * @param {number} [sequenceIndex] Fallback index used when generating IDs or default colors.
 * @returns {GraphColorGroupRule | null}
 */
export function createColorGroupRule(input, sequenceIndex = 0) {
    const kind = normalizeGroupCriterion(input?.kind);
    if (kind === null) {
        return null;
    }
    let value = "";
    if (kind === "directive") {
        value = typeof input.value === "string" ? input.value.trim().toLowerCase() : "";
        if (value.length === 0) {
            return null;
        }
    } else if (kind === "tag") {
        value = normalizeTagString(input.value);
        if (value.length === 0) {
            return null;
        }
    } else if (kind === "folder") {
        const normalizedFolder = normalizeFolderFilter(input.value);
        if (normalizedFolder === null) {
            return null;
        }
        value = normalizedFolder;
    }

    const defaultSlot = GRAPH_COLOR_SLOTS[Math.abs(sequenceIndex) % GRAPH_COLOR_SLOTS.length];
    const colorToken = normalizeGraphColorSlot(input.colorToken, defaultSlot);
    const rawId = typeof input.id === "string" ? input.id.trim() : "";
    const id =
        rawId.length > 0 ? rawId.slice(0, 64) : generateUniqueGroupId(kind, sequenceIndex);
    const rawLabel = typeof input.label === "string" ? input.label.trim() : "";
    const label = rawLabel.length > 0 ? rawLabel.slice(0, 64) : formatDefaultGroupLabel(kind, value);

    return {
        colorToken,
        id,
        kind,
        label,
        value,
        visible: input.visible !== false,
    };
}

/**
 * Creates the initial per-window state using device preferences and optional launch parameters.
 * @param {GraphPreferences} preferences Active device-local preferences.
 * @param {Record<string, unknown> | null | undefined} [launchParams] Optional window launch params.
 * @returns {GraphWindowState}
 */
export function createDefaultWindowState(preferences, launchParams = null) {
    const normalizedPreferences = normalizeGraphPreferences(preferences);
    const launchMode =
        launchParams && (launchParams.mode === "global" || launchParams.mode === "local")
            ? launchParams.mode
            : normalizedPreferences.defaultMode;
    const launchCenterId =
        launchParams &&
        typeof launchParams.centerEntityId === "string" &&
        launchParams.centerEntityId.trim().length > 0
            ? launchParams.centerEntityId.trim()
            : null;
    const launchFollow =
        launchParams && typeof launchParams.followFocused === "boolean"
            ? launchParams.followFocused
            : launchCenterId === null;

    return {
        colorBy: normalizedPreferences.colorBy,
        colorGroups: [],
        directiveFilter: null,
        folderFilter: null,
        followFocused: launchFollow,
        localHops:
            launchParams && launchParams.localHops !== undefined
                ? clampLocalHops(launchParams.localHops, normalizedPreferences.defaultLocalHops)
                : normalizedPreferences.defaultLocalHops,
        mode: launchMode,
        pinnedCenterEntityId: launchCenterId,
        searchQuery: "",
        selectedNodeId: launchCenterId,
        showArrows: normalizedPreferences.showArrows,
        showFieldRefLinks: true,
        showInlineLinks: true,
        showLabels: normalizedPreferences.showLabels,
        showOrphans: normalizedPreferences.showOrphans,
        showStubs: normalizedPreferences.showStubs,
        soloGroupId: null,
        tagFilter: null,
    };
}

/**
 * Extracts normalized forward-slash folder path from a vault-relative file path (`""` for root).
 * @param {unknown} relativePath Vault-relative path.
 * @returns {string}
 */
export function extractFolderPath(relativePath) {
    if (typeof relativePath !== "string") {
        return "";
    }
    const normalized = relativePath.trim().replace(/\\/g, "/").replace(/^\/+/, "");
    const slashIndex = normalized.lastIndexOf("/");
    if (slashIndex <= 0) {
        return "";
    }
    return normalized.slice(0, slashIndex);
}

/**
 * Extracts and deduplicates normalized tags from a `LinkGraphNode.fields` projection.
 * @param {Array<NomField> | null | undefined} fields Projected entity fields.
 * @returns {Array<string>}
 */
export function extractNodeTags(fields) {
    if (!Array.isArray(fields) || fields.length === 0) {
        return [];
    }
    /** @type {Array<string>} */
    const tags = [];
    /** @type {Set<string>} */
    const seenLower = new Set();

    for (const field of fields) {
        if (!field || field.name !== "tags" || !Array.isArray(field.arguments)) {
            continue;
        }
        for (const argument of field.arguments) {
            const rawText = extractArgumentText(argument);
            const normalized = normalizeTagString(rawText);
            if (normalized.length === 0) {
                continue;
            }
            const lower = normalized.toLowerCase();
            if (!seenLower.has(lower)) {
                seenLower.add(lower);
                tags.push(normalized);
            }
        }
    }
    return tags;
}

/**
 * Returns true when any filter, facet selection, or group visibility override is active.
 * @param {GraphWindowState} windowState Active window state.
 * @returns {boolean}
 */
export function hasActiveGraphFilters(windowState) {
    return (
        windowState.searchQuery.trim().length > 0 ||
        windowState.directiveFilter !== null ||
        windowState.tagFilter !== null ||
        windowState.folderFilter !== null ||
        !windowState.showOrphans ||
        !windowState.showStubs ||
        !windowState.showInlineLinks ||
        !windowState.showFieldRefLinks ||
        windowState.soloGroupId !== null ||
        windowState.colorGroups.some((rule) => !rule.visible)
    );
}

/**
 * Returns true when a folder path matches a normalized folder prefix (`"/"` matches root only).
 * @param {string} folderPath Normalized folder path (`""` for vault root).
 * @param {string} normalizedFilter Normalized filter (`"/"` or `"dir/sub"`).
 * @returns {boolean}
 */
export function matchesFolderPrefix(folderPath, normalizedFilter) {
    if (normalizedFilter === ROOT_FOLDER_SENTINEL) {
        return folderPath.length === 0;
    }
    const folderLower = folderPath.toLowerCase();
    const filterLower = normalizedFilter.toLowerCase();
    return folderLower === filterLower || folderLower.startsWith(`${filterLower}/`);
}

/**
 * Returns true when a node matches a custom color/filter group rule.
 * @param {Pick<GraphViewNode, "directive" | "folderPath" | "isOrphan" | "isStub" | "tagsLower">} node Node metadata.
 * @param {GraphColorGroupRule} rule Custom group rule.
 * @returns {boolean}
 */
export function matchesGroupRule(node, rule) {
    switch (rule.kind) {
        case "directive":
            return node.directive.toLowerCase() === rule.value.toLowerCase();
        case "tag":
            return matchesTagPrefix(node.tagsLower, rule.value.toLowerCase());
        case "folder":
            return matchesFolderPrefix(node.folderPath, rule.value);
        case "stub":
            return node.isStub;
        case "orphan":
            return node.isOrphan;
        default:
            return false;
    }
}

/**
 * Returns true when any lowercase node tag matches `filterTagLower` exactly or as a parent prefix.
 * @param {ReadonlyArray<string>} nodeTagsLower Normalized lowercase tags on a node.
 * @param {string} filterTagLower Normalized lowercase tag filter.
 * @returns {boolean}
 */
export function matchesTagPrefix(nodeTagsLower, filterTagLower) {
    if (filterTagLower.length === 0) {
        return true;
    }
    const prefixWithSlash = `${filterTagLower}/`;
    for (const tagLower of nodeTagsLower) {
        if (tagLower === filterTagLower || tagLower.startsWith(prefixWithSlash)) {
            return true;
        }
    }
    return false;
}

/**
 * Normalizes a raw `app-graph` config section or partial preference record.
 * Accepts both camelCase JS keys and snake_case `config.nom` keys.
 * @param {unknown} raw Raw config section or partial preference object.
 * @returns {GraphPreferences}
 */
export function normalizeGraphPreferences(raw) {
    const source = raw && typeof raw === "object" ? /** @type {Record<string, unknown>} */ (raw) : {};
    const rawMode = source.defaultMode ?? source.default_mode;
    const rawHops = source.defaultLocalHops ?? source.default_local_hops;
    const rawColorBy = source.colorBy ?? source.color_by;
    const rawShowOrphans = source.showOrphans ?? source.show_orphans;
    const rawShowStubs = source.showStubs ?? source.show_stubs;
    const rawShowArrows = source.showArrows ?? source.show_arrows;
    const rawShowLabels = source.showLabels ?? source.show_labels;

    return {
        colorBy: normalizeColorByMode(rawColorBy, DEFAULT_GRAPH_PREFERENCES.colorBy),
        defaultLocalHops: clampLocalHops(rawHops, DEFAULT_GRAPH_PREFERENCES.defaultLocalHops),
        defaultMode: rawMode === "local" ? "local" : "global",
        showArrows:
            typeof rawShowArrows === "boolean"
                ? rawShowArrows
                : DEFAULT_GRAPH_PREFERENCES.showArrows,
        showLabels:
            typeof rawShowLabels === "boolean"
                ? rawShowLabels
                : DEFAULT_GRAPH_PREFERENCES.showLabels,
        showOrphans:
            typeof rawShowOrphans === "boolean"
                ? rawShowOrphans
                : DEFAULT_GRAPH_PREFERENCES.showOrphans,
        showStubs:
            typeof rawShowStubs === "boolean" ? rawShowStubs : DEFAULT_GRAPH_PREFERENCES.showStubs,
    };
}

/**
 * Normalizes a single flat or hierarchical (`tag1/subtag`) tag string matching `app-docs` rules.
 * @param {unknown} rawTag Candidate tag string.
 * @returns {string}
 */
export function normalizeTagString(rawTag) {
    if (typeof rawTag !== "string") {
        return "";
    }
    const stripped = rawTag.trim().replace(LEADING_HASH_PATTERN, "").trim();
    if (stripped.length === 0 || CONTROL_CHARS_PATTERN.test(stripped)) {
        return "";
    }
    /** @type {Array<string>} */
    const segments = [];
    for (const part of stripped.replace(/\\/g, "/").split("/")) {
        const trimmed = part.trim();
        if (trimmed.length === 0) {
            continue;
        }
        segments.push(trimmed);
    }
    if (segments.length === 0 || segments.length > MAX_TAG_DEPTH) {
        return "";
    }
    const joined = segments.join("/");
    return joined.length <= MAX_TAG_LENGTH ? joined : "";
}

/**
 * Restores a persisted per-window state payload with safe validation against current preferences.
 * @param {unknown} raw Persisted per-window state blob.
 * @param {GraphPreferences} preferences Current device preferences.
 * @returns {GraphWindowState}
 */
export function normalizeWindowState(raw, preferences) {
    const base = createDefaultWindowState(preferences);
    if (!raw || typeof raw !== "object") {
        return base;
    }
    const record = /** @type {Record<string, unknown>} */ (raw);
    /** @type {Array<GraphColorGroupRule>} */
    const colorGroups = [];
    /** @type {Set<string>} */
    const seenGroupIds = new Set();
    if (Array.isArray(record.colorGroups)) {
        for (let index = 0; index < record.colorGroups.length && colorGroups.length < MAX_COLOR_GROUPS; index += 1) {
            const rule = createColorGroupRule(
                /** @type {any} */ (record.colorGroups[index]),
                index
            );
            if (rule !== null) {
                let uniqueId = rule.id;
                let suffix = 2;
                while (seenGroupIds.has(uniqueId)) {
                    uniqueId = `${rule.id.slice(0, 56)}-${suffix}`;
                    suffix += 1;
                }
                seenGroupIds.add(uniqueId);
                colorGroups.push(uniqueId === rule.id ? rule : { ...rule, id: uniqueId });
            }
        }
    }

    const soloGroupId =
        typeof record.soloGroupId === "string" &&
        colorGroups.some((rule) => rule.id === record.soloGroupId)
            ? record.soloGroupId
            : null;

    return {
        colorBy: normalizeColorByMode(record.colorBy, base.colorBy),
        colorGroups,
        directiveFilter:
            typeof record.directiveFilter === "string" && record.directiveFilter.trim().length > 0
                ? record.directiveFilter.trim().toLowerCase()
                : null,
        folderFilter: normalizeFolderFilter(record.folderFilter),
        followFocused: typeof record.followFocused === "boolean" ? record.followFocused : base.followFocused,
        localHops: clampLocalHops(record.localHops, base.localHops),
        mode: record.mode === "local" ? "local" : record.mode === "global" ? "global" : base.mode,
        pinnedCenterEntityId:
            typeof record.pinnedCenterEntityId === "string" &&
            record.pinnedCenterEntityId.trim().length > 0
                ? record.pinnedCenterEntityId.trim()
                : null,
        searchQuery: typeof record.searchQuery === "string" ? record.searchQuery.slice(0, 160) : "",
        selectedNodeId:
            typeof record.selectedNodeId === "string" && record.selectedNodeId.trim().length > 0
                ? record.selectedNodeId.trim()
                : null,
        showArrows: typeof record.showArrows === "boolean" ? record.showArrows : base.showArrows,
        showFieldRefLinks:
            typeof record.showFieldRefLinks === "boolean" ? record.showFieldRefLinks : true,
        showInlineLinks:
            typeof record.showInlineLinks === "boolean" ? record.showInlineLinks : true,
        showLabels: typeof record.showLabels === "boolean" ? record.showLabels : base.showLabels,
        showOrphans: typeof record.showOrphans === "boolean" ? record.showOrphans : base.showOrphans,
        showStubs: typeof record.showStubs === "boolean" ? record.showStubs : base.showStubs,
        soloGroupId,
        tagFilter:
            typeof record.tagFilter === "string" && normalizeTagString(record.tagFilter).length > 0
                ? normalizeTagString(record.tagFilter)
                : null,
    };
}

/**
 * Reads device-local `app-graph` preferences from `config.nom`.
 * @param {Readonly<PluginConfigApi> | null | undefined} configApi Plugin config API.
 * @returns {Promise<GraphPreferences | null>}
 */
export async function readGraphPreferences(configApi) {
    if (!configApi || typeof configApi.get !== "function") {
        return null;
    }
    try {
        const rawSection = await configApi.get({
            kind: "plugin",
            name: APP_GRAPH_PLUGIN_ID,
        });
        return normalizeGraphPreferences(rawSection);
    } catch {
        return null;
    }
}

/**
 * Resets all active filter facets and restores custom group visibility while preserving mode,
 * hop depth, color-by strategy, and defined custom group rules.
 * @param {GraphWindowState} windowState Existing state.
 * @returns {GraphWindowState}
 */
export function resetGraphFilters(windowState) {
    return {
        ...windowState,
        colorGroups: windowState.colorGroups.map((rule) => ({ ...rule, visible: true })),
        directiveFilter: null,
        folderFilter: null,
        searchQuery: "",
        showFieldRefLinks: true,
        showInlineLinks: true,
        showOrphans: true,
        showStubs: true,
        soloGroupId: null,
        tagFilter: null,
    };
}

/**
 * Serializes a `GraphWindowState` into a clean JSON-safe snapshot for workspace session state
 * and Undo Close capture.
 * @param {GraphWindowState} windowState Live per-window state.
 * @returns {Record<string, unknown>}
 */
export function serializeWindowState(windowState) {
    return {
        colorBy: windowState.colorBy,
        colorGroups: windowState.colorGroups.map((rule) => ({
            colorToken: rule.colorToken,
            id: rule.id,
            kind: rule.kind,
            label: rule.label,
            value: rule.value,
            visible: rule.visible,
        })),
        directiveFilter: windowState.directiveFilter,
        folderFilter: windowState.folderFilter,
        followFocused: windowState.followFocused,
        localHops: windowState.localHops,
        mode: windowState.mode,
        pinnedCenterEntityId: windowState.pinnedCenterEntityId,
        searchQuery: windowState.searchQuery,
        selectedNodeId: windowState.selectedNodeId,
        showArrows: windowState.showArrows,
        showFieldRefLinks: windowState.showFieldRefLinks,
        showInlineLinks: windowState.showInlineLinks,
        showLabels: windowState.showLabels,
        showOrphans: windowState.showOrphans,
        showStubs: windowState.showStubs,
        soloGroupId: windowState.soloGroupId,
        tagFilter: windowState.tagFilter,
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
 * @param {GraphColorGroupRule | null} matchedRule First matching custom group rule.
 * @param {Map<string, GraphColorSlot>} directiveSlots Directive color map.
 * @param {Map<string, GraphColorSlot>} tagSlots Tag color map.
 * @param {Map<string, GraphColorSlot>} folderSlots Folder color map.
 */
function assignNodeColorAndGroup(
    node,
    colorBy,
    matchedRule,
    directiveSlots,
    tagSlots,
    folderSlots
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

    const folderKey =
        node.folderPath.length > 0 ? node.folderPath.toLowerCase() : ROOT_FOLDER_SENTINEL;
    node.colorSlot = folderSlots.get(folderKey) ?? "accent";
    node.groupId = matchedRule ? matchedRule.id : null;
    node.groupLabel = node.folderDisplay;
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
 * Extracts raw text from a Layer 1 `NomField` argument token or plain string.
 * @param {unknown} argument Field argument entry.
 * @returns {string}
 */
function extractArgumentText(argument) {
    if (typeof argument === "string") {
        return argument;
    }
    if (argument && typeof argument === "object") {
        const record = /** @type {Record<string, unknown>} */ (argument);
        if (typeof record.value === "string") {
            return record.value;
        }
        if (typeof record.raw === "string") {
            return record.raw;
        }
    }
    return "";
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
 * Formats a concise Sentence-case default label for a newly created custom group rule.
 * @param {GraphGroupCriterion} kind Rule criterion.
 * @param {string} value Normalized value.
 * @returns {string}
 */
function formatDefaultGroupLabel(kind, value) {
    switch (kind) {
        case "directive":
            return `Directive: ${value}`;
        case "tag":
            return `Tag: #${value}`;
        case "folder":
            return value === ROOT_FOLDER_SENTINEL ? "Folder: (Root)" : `Folder: ${value}`;
        case "stub":
            return "Stubs (0 blocks)";
        case "orphan":
            return "Orphans (0 links)";
        default:
            return "Group";
    }
}

/**
 * Generates a collision-resistant custom color group rule ID using Web Crypto when available.
 * @param {GraphGroupCriterion} kind Group criterion.
 * @param {number} sequenceIndex Sequence hint.
 * @returns {string}
 */
function generateUniqueGroupId(kind, sequenceIndex) {
    const cryptoApi = globalThis.crypto;
    if (cryptoApi && typeof cryptoApi.randomUUID === "function") {
        return `group-${kind}-${cryptoApi.randomUUID().slice(0, 12)}`;
    }
    if (cryptoApi && typeof cryptoApi.getRandomValues === "function") {
        const bytes = new Uint32Array(2);
        cryptoApi.getRandomValues(bytes);
        return `group-${kind}-${bytes[0].toString(36)}${bytes[1].toString(36)}`;
    }
    return `group-${kind}-${sequenceIndex + 1}-${Date.now()}`;
}

/**
 * Validates a color-by mode string.
 * @param {unknown} rawValue Candidate color-by mode.
 * @param {GraphColorByMode} fallback Default value.
 * @returns {GraphColorByMode}
 */
function normalizeColorByMode(rawValue, fallback) {
    if (
        rawValue === "directive" ||
        rawValue === "tag" ||
        rawValue === "folder" ||
        rawValue === "custom"
    ) {
        return rawValue;
    }
    return fallback;
}

/**
 * Normalizes a folder filter string (`"/"` for vault root, or trimmed relative path).
 * @param {unknown} rawValue Candidate folder filter.
 * @returns {string | null}
 */
function normalizeFolderFilter(rawValue) {
    if (typeof rawValue !== "string") {
        return null;
    }
    const trimmed = rawValue.trim().replace(/\\/g, "/");
    if (trimmed.length === 0) {
        return null;
    }
    if (trimmed === ROOT_FOLDER_SENTINEL || trimmed.toLowerCase() === "(root)") {
        return ROOT_FOLDER_SENTINEL;
    }
    const cleaned = trimmed.replace(/^\/+/, "").replace(TRAILING_SLASHES_PATTERN, "");
    return cleaned.length > 0 ? cleaned : ROOT_FOLDER_SENTINEL;
}

/**
 * Validates a custom color/filter group criterion string.
 * @param {unknown} rawKind Candidate criterion.
 * @returns {GraphGroupCriterion | null}
 */
function normalizeGroupCriterion(rawKind) {
    if (
        rawKind === "directive" ||
        rawKind === "tag" ||
        rawKind === "folder" ||
        rawKind === "stub" ||
        rawKind === "orphan"
    ) {
        return rawKind;
    }
    return null;
}

/**
 * Evaluates all active visibility predicates for one node.
 * @param {GraphViewNode} node Candidate node.
 * @param {{
 *   activeSoloGroupId: string | null,
 *   directiveFilterLower: string | null,
 *   folderFilterNormalized: string | null,
 *   matchedRule: GraphColorGroupRule | null,
 *   searchNeedle: string,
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
    if (filters.searchNeedle.length > 0) {
        const matchesTitle = node.displayLabel.toLowerCase().includes(filters.searchNeedle);
        const matchesPath = node.relativePath.toLowerCase().includes(filters.searchNeedle);
        const matchesDirective = node.directive.toLowerCase().includes(filters.searchNeedle);
        const matchesTag = node.tagsLower.some((tag) => tag.includes(filters.searchNeedle));
        if (!matchesTitle && !matchesPath && !matchesDirective && !matchesTag) {
            return false;
        }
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
function recordAutoLegendEntry(autoLegendCounts, node, colorBy) {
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
