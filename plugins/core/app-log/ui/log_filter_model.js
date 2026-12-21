// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure diagnostic log filter model, severity/source matching, persisted state validation,
 * and text/error formatting helpers for the core `app-log` plugin.
 */

export const CORE_SUBSYSTEMS = Object.freeze([
    "CORE",
    "NOM",
    "INDEX",
    "SYNC",
    "MCP",
    "PLUGIN",
    "TRANSPORT",
    "UI",
]);

const ALLOWED_SUBSYSTEM_SET = new Set(CORE_SUBSYSTEMS);
const LEVEL_RANK = new Map([
    ["debug", 0],
    ["info", 1],
    ["warn", 2],
    ["error", 3],
    ["crash", 4],
]);
const LOG_VIEWER_STATE_VERSION = 1;
const MAX_LOG_FILTER_PLUGINS = 128;
const MAX_LOG_FILTER_SEARCH_LENGTH = 512;

/**
 * @typedef {{
 *   autoFollow: boolean,
 *   filteredLines: Array<LogLineEntry>,
 *   hasCustomPluginSelection: boolean,
 *   knownPluginIds: Set<string>,
 *   lastPillsSignature: string,
 *   lastVirtualRange: { endIndex: number, startIndex: number, totalCount: number } | null,
 *   minimumLevel: string,
 *   searchText: string,
 *   selectedPlugins: Set<string>,
 *   selectedSubsystems: Set<string>,
 * }} LogFilterState
 */

/**
 * Returns true when every currently known plugin ID is included in the active plugin filter set.
 * @param {Pick<LogFilterState, "hasCustomPluginSelection" | "knownPluginIds" | "selectedPlugins">} filterState Active viewer filter state.
 * @returns {boolean}
 */
export function areAllKnownPluginsSelected(filterState) {
    if (!filterState.hasCustomPluginSelection) {
        return true;
    }
    if (filterState.knownPluginIds.size === 0) {
        return false;
    }
    for (const pluginId of filterState.knownPluginIds) {
        if (!filterState.selectedPlugins.has(pluginId)) {
            return false;
        }
    }
    return true;
}

/**
 * Computes a deterministic signature for filter pill state so redundant DOM rebuilds are skipped.
 * @param {Pick<LogFilterState, "selectedPlugins" | "selectedSubsystems">} filterState Active viewer filter state.
 * @param {readonly string[]} sortedPlugins Sorted known plugin identifiers.
 * @returns {string}
 */
export function buildFilterPillsSignature(filterState, sortedPlugins) {
    const subsystems = [...filterState.selectedSubsystems].sort().join(",");
    const plugins = [...filterState.selectedPlugins].sort().join(",");
    return `${subsystems}|${sortedPlugins.join(",")}|${plugins}`;
}

/**
 * Produces a normalized, bounded plain-object snapshot of the viewer's persisted filter state.
 * @param {Pick<LogFilterState, "autoFollow" | "hasCustomPluginSelection" | "minimumLevel" | "searchText" | "selectedPlugins" | "selectedSubsystems">} filterState Active viewer filter state.
 * @returns {{ autoFollow: boolean, minimumLevel: string, searchText: string, selectedPlugins: Array<string> | null, selectedSubsystems: Array<string> }}
 */
export function captureLogFilterState(filterState) {
    return {
        autoFollow: Boolean(filterState.autoFollow),
        minimumLevel: filterState.minimumLevel,
        searchText: filterState.searchText.slice(0, MAX_LOG_FILTER_SEARCH_LENGTH),
        selectedPlugins: filterState.hasCustomPluginSelection
            ? [...filterState.selectedPlugins].sort().slice(0, MAX_LOG_FILTER_PLUGINS)
            : null,
        selectedSubsystems: [...filterState.selectedSubsystems].sort(),
    };
}

/**
 * Filters snapshot log lines against the active viewer severity, source, and search criteria.
 * @param {Pick<LogFilterState, "hasCustomPluginSelection" | "knownPluginIds" | "minimumLevel" | "searchText" | "selectedPlugins" | "selectedSubsystems">} filterState Active viewer filter state.
 * @param {{ lines?: Array<LogLineEntry> } | null | undefined} snapshot Latest diagnostic log snapshot.
 * @returns {Array<LogLineEntry>}
 */
export function collectFilteredLines(filterState, snapshot) {
    const allLines = snapshot?.lines ?? [];
    const minimumRank = LEVEL_RANK.get(filterState.minimumLevel) ?? 0;
    const normalizedQuery = filterState.searchText.trim().toLowerCase();
    const allSubsystemsSelected = filterState.selectedSubsystems.size === CORE_SUBSYSTEMS.length;
    const allPluginsSelected = areAllKnownPluginsSelected(filterState);
    const results = [];

    for (const entry of allLines) {
        if (
            matchesLogLine(entry, {
                allPluginsSelected,
                allSubsystemsSelected,
                minRank: minimumRank,
                normalizedQuery,
                selectedPlugins: filterState.selectedPlugins,
                selectedSubsystems: filterState.selectedSubsystems,
            })
        ) {
            results.push(entry);
        }
    }
    return results;
}

/**
 * Creates a monomorphic default filter and virtualization state record for a log viewer instance.
 * @returns {LogFilterState}
 */
export function createInitialFilterState() {
    return {
        autoFollow: true,
        filteredLines: [],
        hasCustomPluginSelection: false,
        knownPluginIds: new Set(),
        lastPillsSignature: "",
        lastVirtualRange: null,
        minimumLevel: "debug",
        searchText: "",
        selectedPlugins: new Set(),
        selectedSubsystems: new Set(CORE_SUBSYSTEMS),
    };
}

/**
 * Formats an unknown error into a concise Sentence-case status message.
 * @param {unknown} error Caught error object.
 * @returns {string}
 */
export function formatLogError(error) {
    if (error instanceof Error && error.message.length > 0) {
        return error.message;
    }
    return "Log operation failed.";
}

/**
 * Formats a sequence of log line entries as newline-delimited plain text for clipboard export.
 * @param {readonly { text: string }[] | null | undefined} lines Log line entries to format.
 * @returns {string}
 */
export function formatLogLinesForExport(lines) {
    if (!Array.isArray(lines) || lines.length === 0) {
        return "";
    }
    const textLines = [];
    for (const entry of lines) {
        textLines.push(entry.text);
    }
    return textLines.join("\n");
}

/**
 * Formats the metadata entry, warning, and error counter string from a log snapshot.
 * @param {{ errorCount?: number, totalEntries?: number, warningCount?: number } | null | undefined} snapshot Latest diagnostic log snapshot.
 * @returns {string}
 */
export function formatLogStatsCounter(snapshot) {
    const totalEntries = snapshot?.totalEntries ?? 0;
    const warningCount = snapshot?.warningCount ?? 0;
    const errorCount = snapshot?.errorCount ?? 0;
    return `Entries: ${totalEntries} · Warnings: ${warningCount} · Errors: ${errorCount}`;
}

/**
 * Evaluates whether a single log line matches active severity, source, and text filters.
 * @param {{ isHeader?: boolean, level?: string | null, sourceLabel?: string | null, text: string }} entry Log line.
 * @param {{ allPluginsSelected: boolean, allSubsystemsSelected: boolean, minRank: number, normalizedQuery: string, selectedPlugins: Set<string>, selectedSubsystems: Set<string> }} criteria Filter state.
 * @returns {boolean}
 */
export function matchesLogLine(entry, criteria) {
    const minimumRank = criteria.minRank ?? 0;
    if (entry.isHeader) {
        if (criteria.normalizedQuery.length > 0) {
            return entry.text.toLowerCase().includes(criteria.normalizedQuery);
        }
        return minimumRank === 0 && criteria.allSubsystemsSelected && criteria.allPluginsSelected;
    }

    const lineRank = LEVEL_RANK.get(entry.level ?? "info") ?? 1;
    if (entry.level !== "crash" && lineRank < minimumRank) {
        return false;
    }

    const sourceLabel = entry.sourceLabel ?? "";
    if (sourceLabel.startsWith("PLUGIN:")) {
        const pluginId = sourceLabel.slice(7);
        if (!criteria.selectedPlugins.has(pluginId)) {
            return false;
        }
    } else if (sourceLabel.length > 0 && !criteria.selectedSubsystems.has(sourceLabel)) {
        return false;
    }

    if (
        criteria.normalizedQuery.length > 0 &&
        !entry.text.toLowerCase().includes(criteria.normalizedQuery)
    ) {
        return false;
    }
    return true;
}

/**
 * Registers discovered plugin identifiers into the viewer filter state, auto-selecting new plugins
 * unless the user has configured a custom plugin selection.
 * @param {Pick<LogFilterState, "hasCustomPluginSelection" | "knownPluginIds" | "selectedPlugins">} filterState Mutable viewer filter state.
 * @param {Iterable<string> | null | undefined} pluginIds Discovered plugin IDs.
 */
export function registerKnownPluginIds(filterState, pluginIds) {
    for (const pluginId of pluginIds ?? []) {
        if (typeof pluginId !== "string" || pluginId.length === 0) {
            continue;
        }
        if (!filterState.knownPluginIds.has(pluginId)) {
            filterState.knownPluginIds.add(pluginId);
            if (!filterState.hasCustomPluginSelection) {
                filterState.selectedPlugins.add(pluginId);
            }
        }
    }
}

/**
 * Toggles membership of `value` inside `targetSet`.
 * @param {Set<string>} targetSet Mutable selection set.
 * @param {string} value Token to toggle.
 */
export function toggleSetEntry(targetSet, value) {
    if (targetSet.has(value)) {
        targetSet.delete(value);
    } else {
        targetSet.add(value);
    }
}

/**
 * Validates and normalizes persisted `app-log` filter state, returning `null` on invalid data.
 * @param {{ data: unknown, version: number } | null | undefined} saved Persisted state envelope entry.
 * @returns {{ autoFollow: boolean, minimumLevel: string, searchText: string, selectedPlugins: Array<string> | null, selectedSubsystems: Array<string> } | null}
 */
export function validateLogViewerFilterState(saved) {
    if (
        !saved ||
        saved.version !== LOG_VIEWER_STATE_VERSION ||
        typeof saved.data !== "object" ||
        saved.data === null ||
        Array.isArray(saved.data)
    ) {
        return null;
    }
    const raw = /** @type {Record<string, unknown>} */ (saved.data);
    if (typeof raw.minimumLevel !== "string" || !LEVEL_RANK.has(raw.minimumLevel)) {
        return null;
    }
    if (raw.autoFollow !== undefined && typeof raw.autoFollow !== "boolean") {
        return null;
    }
    if (raw.searchText !== undefined && typeof raw.searchText !== "string") {
        return null;
    }
    const selectedSubsystems = parseSelectedSubsystems(raw.selectedSubsystems);
    if (selectedSubsystems === null) {
        return null;
    }
    const selectedPluginsResult = parseSelectedPlugins(raw.selectedPlugins);
    if (!selectedPluginsResult.valid) {
        return null;
    }
    return {
        autoFollow: raw.autoFollow !== false,
        minimumLevel: raw.minimumLevel,
        searchText:
            typeof raw.searchText === "string"
                ? raw.searchText.slice(0, MAX_LOG_FILTER_SEARCH_LENGTH)
                : "",
        selectedPlugins: selectedPluginsResult.value,
        selectedSubsystems,
    };
}

/**
 * Validates an optional persisted plugin selection array, returning a bounded string list or null.
 * @param {unknown} rawSelectedPlugins Raw persisted `selectedPlugins` field.
 * @returns {{ valid: boolean, value: Array<string> | null }}
 */
function parseSelectedPlugins(rawSelectedPlugins) {
    if (rawSelectedPlugins === null || rawSelectedPlugins === undefined) {
        return { valid: true, value: null };
    }
    if (!Array.isArray(rawSelectedPlugins)) {
        return { valid: false, value: null };
    }
    /** @type {Array<string>} */
    const selectedPlugins = [];
    for (const pluginToken of rawSelectedPlugins) {
        if (typeof pluginToken !== "string" || pluginToken.length === 0) {
            return { valid: false, value: null };
        }
        if (selectedPlugins.length < MAX_LOG_FILTER_PLUGINS) {
            selectedPlugins.push(pluginToken);
        }
    }
    return { valid: true, value: selectedPlugins };
}

/**
 * Validates a persisted core subsystem selection array against the allowed subsystem allowlist.
 * @param {unknown} rawSelectedSubsystems Raw persisted `selectedSubsystems` field.
 * @returns {Array<string> | null}
 */
function parseSelectedSubsystems(rawSelectedSubsystems) {
    if (!Array.isArray(rawSelectedSubsystems)) {
        return null;
    }
    /** @type {Array<string>} */
    const selectedSubsystems = [];
    for (const token of rawSelectedSubsystems) {
        if (typeof token !== "string") {
            return null;
        }
        if (ALLOWED_SUBSYSTEM_SET.has(token)) {
            selectedSubsystems.push(token);
        }
    }
    return selectedSubsystems;
}
