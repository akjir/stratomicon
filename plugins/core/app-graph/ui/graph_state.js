// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure DOM-free state constants, preference/window-state codecs, hierarchical tag/folder
 * helpers, and custom color/filter group rule builders for the optional Core `app-graph` plugin.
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
 *   x: number,
 *   y: number,
 *   zoom: number,
 * }} GraphPersistedCamera
 */

/**
 * @typedef {{
 *   x: number,
 *   y: number,
 * }} GraphPinnedCoordinate
 */

/**
 * @typedef {{
 *   camera: GraphPersistedCamera | null,
 *   colorBy: GraphColorByMode,
 *   colorGroups: Array<GraphColorGroupRule>,
 *   directiveFilter: string | null,
 *   folderFilter: string | null,
 *   followFocused: boolean,
 *   localHops: number,
 *   mode: GraphViewMode,
 *   physicsPaused: boolean,
 *   pinnedCenterEntityId: string | null,
 *   pinnedPositions: Record<string, GraphPinnedCoordinate>,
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

export const APP_GRAPH_PLUGIN_ID = "app-graph";
export const APP_GRAPH_SETTINGS_SECTION_ID = "graph-settings";
export const APP_GRAPH_WINDOW_TYPE_ID = "app-graph:graph";
export const DEFAULT_LOCAL_HOPS = 1;
export const GRAPH_STATE_SCHEMA_VERSION = 2;
export const MAX_COLOR_GROUPS = 24;
export const MAX_LOCAL_HOPS = 5;
export const MAX_PINNED_NODES_PER_WINDOW = 256;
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

const CONTROL_CHARS_PATTERN = /[\u0000-\u001F\u007F-\u009F]/;
const CONTROL_CHARS_GLOBAL_PATTERN = /[\u0000-\u001F\u007F-\u009F]+/g;
const LEADING_HASH_PATTERN = /^#+/;
const MAX_PERSISTED_COORD = 1_000_000;
const MAX_PERSISTED_ZOOM = 8.0;
const MIN_PERSISTED_ZOOM = 0.08;
const TRAILING_SLASHES_PATTERN = /\/+$/;
const UNSAFE_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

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
        camera: null,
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
        physicsPaused: false,
        pinnedCenterEntityId: launchCenterId,
        pinnedPositions: createSafePinMap(),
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
 * @param {{ directive: string, folderPath: string, isOrphan: boolean, isStub: boolean, tagsLower: ReadonlyArray<string> }} node Node metadata.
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
 * Clones a prototype-safe pinned-coordinate map.
 * @param {Record<string, GraphPinnedCoordinate> | null | undefined} source Pin map.
 * @returns {Record<string, GraphPinnedCoordinate>}
 */
export function clonePinnedPositions(source) {
    return normalizePinnedPositions(source);
}

/**
 * Validates and clamps a persisted camera payload (`{ x, y, zoom }`), returning `null` when invalid.
 * @param {unknown} raw Candidate camera object.
 * @returns {GraphPersistedCamera | null}
 */
export function normalizeCameraState(raw) {
    if (!raw || typeof raw !== "object") {
        return null;
    }
    const record = /** @type {Record<string, unknown>} */ (raw);
    const x = Number(record.x);
    const y = Number(record.y);
    const zoom = Number(record.zoom);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(zoom)) {
        return null;
    }
    return {
        x: roundCoord(clampCoord(x), 100),
        y: roundCoord(clampCoord(y), 100),
        zoom: roundCoord(Math.max(MIN_PERSISTED_ZOOM, Math.min(MAX_PERSISTED_ZOOM, zoom)), 1000),
    };
}

/**
 * Validates a color-by mode string.
 * @param {unknown} rawValue Candidate color-by mode.
 * @param {GraphColorByMode} fallback Default value.
 * @returns {GraphColorByMode}
 */
export function normalizeColorByMode(rawValue, fallback) {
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
export function normalizeFolderFilter(rawValue) {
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
 * Validates and bounds a persisted map of pinned node coordinates (`id -> { x, y }`),
 * rejecting unsafe prototype keys, non-finite values, and entries beyond `MAX_PINNED_NODES_PER_WINDOW`.
 * @param {unknown} raw Candidate pinned coordinate map.
 * @returns {Record<string, GraphPinnedCoordinate>}
 */
export function normalizePinnedPositions(raw) {
    const output = createSafePinMap();
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return output;
    }
    let count = 0;
    for (const [key, value] of Object.entries(raw)) {
        if (count >= MAX_PINNED_NODES_PER_WINDOW) {
            break;
        }
        const trimmedKey = key.trim();
        if (
            trimmedKey.length === 0 ||
            trimmedKey.length > 64 ||
            UNSAFE_OBJECT_KEYS.has(trimmedKey) ||
            CONTROL_CHARS_PATTERN.test(trimmedKey) ||
            !value ||
            typeof value !== "object"
        ) {
            continue;
        }
        const coord = /** @type {Record<string, unknown>} */ (value);
        const x = Number(coord.x);
        const y = Number(coord.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) {
            continue;
        }
        output[trimmedKey] = {
            x: roundCoord(clampCoord(x), 10),
            y: roundCoord(clampCoord(y), 10),
        };
        count += 1;
    }
    return output;
}

/**
 * Strips C0/C1 control characters and clamps a single-line UI label string.
 * @param {unknown} rawText Candidate text.
 * @param {number} maxLength Maximum character length.
 * @returns {string}
 */
export function sanitizeSingleLineLabel(rawText, maxLength) {
    if (typeof rawText !== "string") {
        return "";
    }
    return rawText.replace(CONTROL_CHARS_GLOBAL_PATTERN, "").trim().slice(0, maxLength);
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
        for (
            let index = 0;
            index < record.colorGroups.length && colorGroups.length < MAX_COLOR_GROUPS;
            index += 1
        ) {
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
        camera: normalizeCameraState(record.camera),
        colorBy: normalizeColorByMode(record.colorBy, base.colorBy),
        colorGroups,
        directiveFilter:
            typeof record.directiveFilter === "string" && record.directiveFilter.trim().length > 0
                ? record.directiveFilter.trim().toLowerCase()
                : null,
        folderFilter: normalizeFolderFilter(record.folderFilter),
        followFocused:
            typeof record.followFocused === "boolean" ? record.followFocused : base.followFocused,
        localHops: clampLocalHops(record.localHops, base.localHops),
        mode: record.mode === "local" ? "local" : record.mode === "global" ? "global" : base.mode,
        physicsPaused: typeof record.physicsPaused === "boolean" ? record.physicsPaused : false,
        pinnedCenterEntityId:
            typeof record.pinnedCenterEntityId === "string" &&
            record.pinnedCenterEntityId.trim().length > 0
                ? record.pinnedCenterEntityId.trim()
                : null,
        pinnedPositions: normalizePinnedPositions(record.pinnedPositions),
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
        showOrphans:
            typeof record.showOrphans === "boolean" ? record.showOrphans : base.showOrphans,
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
    const normalizedPins = normalizePinnedPositions(windowState.pinnedPositions);
    /** @type {Record<string, GraphPinnedCoordinate>} */
    const serializedPins = {};
    for (const [nodeId, coord] of Object.entries(normalizedPins)) {
        serializedPins[nodeId] = { x: coord.x, y: coord.y };
    }
    return {
        camera: normalizeCameraState(windowState.camera),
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
        physicsPaused: Boolean(windowState.physicsPaused),
        pinnedCenterEntityId: windowState.pinnedCenterEntityId,
        pinnedPositions: serializedPins,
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

function clampCoord(value) {
    return Math.max(-MAX_PERSISTED_COORD, Math.min(MAX_PERSISTED_COORD, value));
}

function createSafePinMap() {
    return Object.create(null);
}

function roundCoord(value, scale) {
    return Math.round(value * scale) / scale;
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
