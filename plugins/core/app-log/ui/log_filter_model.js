// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure diagnostic log filter model, structured line parser, search query tokenizer,
 * timestamp/export formatters, viewer preference normalizer, and persisted state validation
 * for the core `app-log` plugin (`0.10.0`).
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
const ALLOWED_TIMESTAMP_MODES = new Set(["local", "relative", "utc"]);
const CANONICAL_LINE_PATTERN =
    /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\s+\[(DEBUG|INFO|WARN|ERROR|CRASH)\]\s+\[([^\]]+)\]\s*(.*)$/;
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
 *   event: string | null,
 *   fields: Record<string, string>,
 *   hasCanonicalPrefix: boolean,
 *   isHeader: boolean,
 *   level: string | null,
 *   lowerEvent: string,
 *   lowerSource: string,
 *   lowerText: string,
 *   message: string | null,
 *   rawBody: string | null,
 *   seq: number,
 *   sourceLabel: string | null,
 *   text: string,
 *   timestampUtc: string | null,
 * }} ParsedLogEntry
 */

/**
 * @typedef {{
 *   kind: "event" | "level" | "source" | "text",
 *   negated: boolean,
 *   value: string,
 * }} SearchQueryToken
 */

/**
 * @typedef {{
 *   caseSensitive: boolean,
 *   tokens: Array<SearchQueryToken>,
 * }} ParsedSearchQuery
 */

/**
 * @typedef {{
 *   confirmClear: boolean,
 *   timestampMode: "local" | "relative" | "utc",
 *   wrapLines: boolean,
 * }} LogViewerPreferences
 */

/**
 * @typedef {{
 *   autoFollow: boolean,
 *   caseSensitive: boolean,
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

/** @type {WeakMap<object, ParsedLogEntry>} */
const PARSED_ENTRY_CACHE = new WeakMap();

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
 * @param {Pick<LogFilterState, "autoFollow" | "caseSensitive" | "hasCustomPluginSelection" | "minimumLevel" | "searchText" | "selectedPlugins" | "selectedSubsystems">} filterState Active viewer filter state.
 * @returns {{ autoFollow: boolean, caseSensitive: boolean, minimumLevel: string, searchText: string, selectedPlugins: Array<string> | null, selectedSubsystems: Array<string> }}
 */
export function captureLogFilterState(filterState) {
    return {
        autoFollow: Boolean(filterState.autoFollow),
        caseSensitive: Boolean(filterState.caseSensitive),
        minimumLevel: filterState.minimumLevel,
        searchText: filterState.searchText.slice(0, MAX_LOG_FILTER_SEARCH_LENGTH),
        selectedPlugins: filterState.hasCustomPluginSelection
            ? [...filterState.selectedPlugins].sort().slice(0, MAX_LOG_FILTER_PLUGINS)
            : null,
        selectedSubsystems: [...filterState.selectedSubsystems].sort(),
    };
}

/**
 * Filters snapshot log lines against the active viewer severity, source, and structured search criteria.
 * @param {Pick<LogFilterState, "caseSensitive" | "hasCustomPluginSelection" | "knownPluginIds" | "minimumLevel" | "searchText" | "selectedPlugins" | "selectedSubsystems">} filterState Active viewer filter state.
 * @param {{ lines?: Array<LogLineEntry> } | null | undefined} snapshot Latest diagnostic log snapshot.
 * @returns {Array<LogLineEntry>}
 */
export function collectFilteredLines(filterState, snapshot) {
    const allLines = snapshot?.lines ?? [];
    const minimumRank = LEVEL_RANK.get(filterState.minimumLevel) ?? 0;
    const parsedQuery = parseSearchQuery(filterState.searchText, Boolean(filterState.caseSensitive));
    const allSubsystemsSelected = filterState.selectedSubsystems.size === CORE_SUBSYSTEMS.length;
    const allPluginsSelected = areAllKnownPluginsSelected(filterState);
    const results = [];

    for (const entry of allLines) {
        if (
            matchesLogLine(entry, {
                allPluginsSelected,
                allSubsystemsSelected,
                minRank: minimumRank,
                normalizedQuery: filterState.searchText.trim().toLowerCase(),
                parsedQuery,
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
        caseSensitive: false,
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
 * Returns the indices of `error` and `crash` entries within a filtered log line array.
 * @param {readonly LogLineEntry[]} filteredLines Active filtered log lines.
 * @returns {Array<number>}
 */
export function findErrorIndices(filteredLines) {
    /** @type {Array<number>} */
    const indices = [];
    for (let index = 0; index < filteredLines.length; index += 1) {
        const entry = filteredLines[index];
        if (!entry?.isHeader && (entry?.level === "error" || entry?.level === "crash")) {
            indices.push(index);
        }
    }
    return indices;
}

/**
 * Formats a byte count into a concise human-readable unit string (`B`, `KB`, `MB`).
 * @param {number | null | undefined} bytes Non-negative byte count.
 * @returns {string}
 */
export function formatByteSize(bytes) {
    const value = Number(bytes);
    if (!Number.isFinite(value) || value < 0) {
        return "0 B";
    }
    if (value < 1024) {
        return `${Math.round(value)} B`;
    }
    if (value < 1024 * 1024) {
        return `${(value / 1024).toFixed(1)} KB`;
    }
    return `${(value / (1024 * 1024)).toFixed(2)} MB`;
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
 * Formats a sequence of log line entries as a structured JSON export string.
 * @param {readonly LogLineEntry[] | null | undefined} lines Log line entries to export.
 * @param {{ activeFileName?: string | null, headerSummary?: string | null } | null | undefined} [snapshot] Optional snapshot context.
 * @returns {string}
 */
export function formatLogLinesAsJson(lines, snapshot = null) {
    const entries = [];
    for (const entry of Array.isArray(lines) ? lines : []) {
        const parsed = parseLogEntry(entry);
        entries.push({
            event: parsed.event,
            fields: parsed.fields,
            isHeader: parsed.isHeader,
            level: parsed.level,
            message: parsed.message,
            raw: parsed.text,
            seq: parsed.seq,
            source: parsed.sourceLabel,
            timestampUtc: parsed.timestampUtc,
        });
    }
    return JSON.stringify(
        {
            exportedAtUtc: new Date().toISOString(),
            fileName: snapshot?.activeFileName ?? null,
            headerSummary: snapshot?.headerSummary ?? null,
            totalEntries: entries.length,
            entries,
        },
        null,
        2
    );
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
 * Formats the metadata entry, warning, error, crash, and filtered counter string from a log snapshot.
 * @param {{ crashCount?: number, errorCount?: number, totalEntries?: number, warningCount?: number } | null | undefined} snapshot Latest diagnostic log snapshot.
 * @param {number} [filteredCount] Optional filtered row count when active filters narrow results.
 * @returns {string}
 */
export function formatLogStatsCounter(snapshot, filteredCount) {
    const totalEntries = snapshot?.totalEntries ?? 0;
    const warningCount = snapshot?.warningCount ?? 0;
    const errorCount = snapshot?.errorCount ?? 0;
    const crashCount = snapshot?.crashCount ?? 0;
    let summary = `Entries: ${totalEntries} · Warnings: ${warningCount} · Errors: ${errorCount}`;
    if (crashCount > 0) {
        summary += ` · Crashes: ${crashCount}`;
    }
    if (
        typeof filteredCount === "number" &&
        Number.isFinite(filteredCount) &&
        totalEntries > 0 &&
        filteredCount !== totalEntries
    ) {
        summary += ` · Showing: ${filteredCount}/${totalEntries}`;
    }
    return summary;
}

/**
 * Formats a UTC ISO timestamp string according to the active viewer display mode.
 * @param {string | null | undefined} timestampUtc Canonical UTC ISO-8601 timestamp.
 * @param {"local" | "relative" | "utc"} mode Active viewer timestamp display mode.
 * @param {number} [nowMs] Optional reference epoch milliseconds for deterministic relative formatting.
 * @returns {string}
 */
export function formatLogTimestamp(timestampUtc, mode = "utc", nowMs = Date.now()) {
    if (typeof timestampUtc !== "string" || timestampUtc.length === 0) {
        return "";
    }
    if (mode === "utc") {
        return timestampUtc;
    }
    const parsedMs = Date.parse(timestampUtc);
    if (!Number.isFinite(parsedMs)) {
        return timestampUtc;
    }
    if (mode === "local") {
        const date = new Date(parsedMs);
        const hours = String(date.getHours()).padStart(2, "0");
        const minutes = String(date.getMinutes()).padStart(2, "0");
        const seconds = String(date.getSeconds()).padStart(2, "0");
        const millis = String(date.getMilliseconds()).padStart(3, "0");
        return `${hours}:${minutes}:${seconds}.${millis}`;
    }
    const deltaSeconds = Math.max(0, Math.floor((nowMs - parsedMs) / 1000));
    if (deltaSeconds < 2) {
        return "just now";
    }
    if (deltaSeconds < 60) {
        return `${deltaSeconds}s ago`;
    }
    const deltaMinutes = Math.floor(deltaSeconds / 60);
    if (deltaMinutes < 60) {
        return `${deltaMinutes}m ago`;
    }
    const deltaHours = Math.floor(deltaMinutes / 60);
    if (deltaHours < 24) {
        return `${deltaHours}h ago`;
    }
    return `${Math.floor(deltaHours / 24)}d ago`;
}

/**
 * Evaluates whether a single log line matches active severity, source, and text/structured filters.
 * @param {{ event?: string | null, fields?: Record<string, string>, isHeader?: boolean, level?: string | null, message?: string | null, seq?: number, sourceLabel?: string | null, text: string, timestampUtc?: string | null }} entry Log line.
 * @param {{ allPluginsSelected: boolean, allSubsystemsSelected: boolean, minRank: number, normalizedQuery?: string, parsedQuery?: ParsedSearchQuery, selectedPlugins: Set<string>, selectedSubsystems: Set<string> }} criteria Filter state.
 * @returns {boolean}
 */
export function matchesLogLine(entry, criteria) {
    const parsed = parseLogEntry(entry);
    const parsedQuery =
        criteria.parsedQuery ?? parseSearchQuery(criteria.normalizedQuery ?? "", false);
    const hasQuery = parsedQuery.tokens.length > 0;
    const minimumRank = criteria.minRank ?? 0;

    if (parsed.isHeader) {
        if (hasQuery) {
            return matchesParsedQuery(parsed, parsedQuery);
        }
        return minimumRank === 0 && criteria.allSubsystemsSelected && criteria.allPluginsSelected;
    }

    const lineRank = LEVEL_RANK.get(parsed.level ?? "info") ?? 1;
    if (parsed.level !== "crash" && lineRank < minimumRank) {
        return false;
    }

    const sourceLabel = parsed.sourceLabel ?? "";
    if (sourceLabel.startsWith("PLUGIN:")) {
        const pluginId = sourceLabel.slice(7);
        if (!criteria.selectedPlugins.has(pluginId)) {
            return false;
        }
    } else if (sourceLabel.length > 0 && !criteria.selectedSubsystems.has(sourceLabel)) {
        return false;
    }

    if (hasQuery && !matchesParsedQuery(parsed, parsedQuery)) {
        return false;
    }
    return true;
}

/**
 * Normalizes a raw `app-log` plugin config section into strict device-local viewer preferences.
 * @param {Record<string, unknown> | null | undefined} section Raw `app-log` plugin config section.
 * @returns {LogViewerPreferences}
 */
export function normalizeViewerPreferences(section) {
    const rawMode =
        typeof section?.timestamp_mode === "string"
            ? section.timestamp_mode.trim().toLowerCase()
            : "utc";
    const timestampMode = /** @type {"local" | "relative" | "utc"} */ (
        ALLOWED_TIMESTAMP_MODES.has(rawMode) ? rawMode : "utc"
    );
    return {
        confirmClear: section?.confirm_clear === true,
        timestampMode,
        wrapLines: section?.wrap_lines === true,
    };
}

/**
 * Returns a cached structured representation of a log line entry, parsing canonical lines on demand
 * when legacy or mock callers omit structured fields.
 * @param {Partial<LogLineEntry> & { text: string }} entry Raw log line entry.
 * @returns {ParsedLogEntry}
 */
export function parseLogEntry(entry) {
    if (entry && typeof entry === "object") {
        const cached = PARSED_ENTRY_CACHE.get(entry);
        if (cached && cached.text === entry.text) {
            return cached;
        }
    }
    const parsed = buildParsedLogEntry(entry);
    if (entry && typeof entry === "object") {
        PARSED_ENTRY_CACHE.set(entry, parsed);
    }
    return parsed;
}

/**
 * Tokenizes a search string into structured `event:`, `source:`, `level:`, negated `-...`,
 * quoted phrase, and free-text filter clauses.
 * @param {string | null | undefined} rawSearchText Raw search input text.
 * @param {boolean} [caseSensitive] Whether matching should preserve letter case.
 * @returns {ParsedSearchQuery}
 */
export function parseSearchQuery(rawSearchText, caseSensitive = false) {
    const source = typeof rawSearchText === "string" ? rawSearchText.trim() : "";
    if (source.length === 0) {
        return { caseSensitive: Boolean(caseSensitive), tokens: [] };
    }
    /** @type {Array<SearchQueryToken>} */
    const tokens = [];
    let index = 0;
    while (index < source.length) {
        while (index < source.length && /\s/.test(source[index])) {
            index += 1;
        }
        if (index >= source.length) {
            break;
        }
        let negated = false;
        if (source[index] === "-" && index + 1 < source.length && !/\s/.test(source[index + 1])) {
            negated = true;
            index += 1;
        }
        let rawToken = "";
        if (source[index] === '"') {
            index += 1;
            const start = index;
            while (index < source.length && source[index] !== '"') {
                index += 1;
            }
            rawToken = source.slice(start, index);
            if (index < source.length && source[index] === '"') {
                index += 1;
            }
            if (rawToken.length > 0) {
                tokens.push({
                    kind: "text",
                    negated,
                    value: caseSensitive ? rawToken : rawToken.toLowerCase(),
                });
            }
            continue;
        }

        const start = index;
        while (index < source.length && !/\s/.test(source[index])) {
            if (source[index] === '"') {
                index += 1;
                while (index < source.length && source[index] !== '"') {
                    index += 1;
                }
                if (index < source.length) {
                    index += 1;
                }
                continue;
            }
            index += 1;
        }
        rawToken = source.slice(start, index);
        const parsedToken = classifySearchToken(rawToken, negated, caseSensitive);
        if (parsedToken !== null) {
            tokens.push(parsedToken);
        }
    }
    return { caseSensitive: Boolean(caseSensitive), tokens };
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
 * @returns {{ autoFollow: boolean, caseSensitive: boolean, minimumLevel: string, searchText: string, selectedPlugins: Array<string> | null, selectedSubsystems: Array<string> } | null}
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
    if (raw.caseSensitive !== undefined && typeof raw.caseSensitive !== "boolean") {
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
        caseSensitive: raw.caseSensitive === true,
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
 * Parses a single `LogLineEntry` into normalized structured attributes with precomputed lowercase search fields.
 * @param {Partial<LogLineEntry> & { text: string }} entry Raw entry.
 * @returns {ParsedLogEntry}
 */
function buildParsedLogEntry(entry) {
    const rawText = typeof entry?.text === "string" ? entry.text : "";
    const isHeader = Boolean(entry?.isHeader) || rawText.startsWith("# ");
    const seq = typeof entry?.seq === "number" && Number.isFinite(entry.seq) ? entry.seq : 0;
    const canonicalMatch = isHeader ? null : CANONICAL_LINE_PATTERN.exec(rawText);
    const hasCanonicalPrefix = canonicalMatch !== null;

    let timestampUtc =
        typeof entry?.timestampUtc === "string" && entry.timestampUtc.length > 0
            ? entry.timestampUtc
            : (canonicalMatch?.[1] ?? null);
    let level =
        typeof entry?.level === "string" && entry.level.length > 0
            ? entry.level.toLowerCase()
            : canonicalMatch
              ? canonicalMatch[2].toLowerCase()
              : null;
    let sourceLabel =
        typeof entry?.sourceLabel === "string" && entry.sourceLabel.length > 0
            ? entry.sourceLabel
            : (canonicalMatch?.[3] ?? null);

    let event = typeof entry?.event === "string" && entry.event.length > 0 ? entry.event : null;
    let message =
        typeof entry?.message === "string" && entry.message.length > 0 ? entry.message : null;
    /** @type {Record<string, string>} */
    let fields =
        entry?.fields && typeof entry.fields === "object" && !Array.isArray(entry.fields)
            ? { ...entry.fields }
            : {};

    if (!isHeader && canonicalMatch && event === null) {
        const parsedBody = parseCanonicalBody(canonicalMatch[4]);
        event = parsedBody.event;
        if (message === null) {
            message = parsedBody.message;
        }
        if (Object.keys(fields).length === 0) {
            fields = parsedBody.fields;
        }
    }

    return {
        event,
        fields,
        hasCanonicalPrefix,
        isHeader,
        level,
        lowerEvent: (event ?? "").toLowerCase(),
        lowerSource: (sourceLabel ?? "").toLowerCase(),
        lowerText: rawText.toLowerCase(),
        message,
        rawBody: canonicalMatch ? canonicalMatch[4].trimStart() : null,
        seq,
        sourceLabel,
        text: rawText,
        timestampUtc,
    };
}

/**
 * Classifies one whitespace-delimited search token into a structured or free-text clause.
 * @param {string} rawToken Token without leading `-`.
 * @param {boolean} negated True when prefixed with `-`.
 * @param {boolean} caseSensitive True when matching preserves case.
 * @returns {SearchQueryToken | null}
 */
function classifySearchToken(rawToken, negated, caseSensitive) {
    const colonIndex = rawToken.indexOf(":");
    if (colonIndex > 0) {
        const prefix = rawToken.slice(0, colonIndex).toLowerCase();
        const rawValue = stripWrappingQuotes(rawToken.slice(colonIndex + 1));
        if (rawValue.length > 0) {
            if (prefix === "event" || prefix === "ev") {
                return {
                    kind: "event",
                    negated,
                    value: caseSensitive ? rawValue : rawValue.toLowerCase(),
                };
            }
            if (prefix === "source" || prefix === "src" || prefix === "plugin") {
                return {
                    kind: "source",
                    negated,
                    value: caseSensitive ? rawValue : rawValue.toLowerCase(),
                };
            }
            if (prefix === "level" || prefix === "lvl") {
                return {
                    kind: "level",
                    negated,
                    value: rawValue.toLowerCase(),
                };
            }
        }
    }
    const value = stripWrappingQuotes(rawToken);
    if (value.length === 0) {
        return null;
    }
    return {
        kind: "text",
        negated,
        value: caseSensitive ? value : value.toLowerCase(),
    };
}

/**
 * Evaluates a tokenized search query against one parsed log line entry.
 * @param {ParsedLogEntry} parsed Normalized parsed entry.
 * @param {ParsedSearchQuery} query Tokenized query.
 * @returns {boolean}
 */
function matchesParsedQuery(parsed, query) {
    for (const token of query.tokens) {
        let matched = false;
        switch (token.kind) {
            case "event": {
                const haystack = query.caseSensitive ? (parsed.event ?? "") : parsed.lowerEvent;
                matched = haystack.includes(token.value);
                break;
            }
            case "level": {
                matched = (parsed.level ?? "") === token.value;
                break;
            }
            case "source": {
                const haystack = query.caseSensitive
                    ? (parsed.sourceLabel ?? "")
                    : parsed.lowerSource;
                matched = haystack.includes(token.value);
                break;
            }
            default: {
                const haystack = query.caseSensitive ? parsed.text : parsed.lowerText;
                matched = haystack.includes(token.value);
                break;
            }
        }
        if (token.negated ? matched : !matched) {
            return false;
        }
    }
    return true;
}

/**
 * Parses `<event> [message] [key=value ...]` from the body portion of a canonical log line.
 * @param {string} rawBody Trailing portion after `[SOURCE] `.
 * @returns {{ event: string | null, fields: Record<string, string>, message: string | null }}
 */
function parseCanonicalBody(rawBody) {
    const trimmed = rawBody.trim();
    if (trimmed.length === 0) {
        return { event: null, fields: {}, message: null };
    }
    const tokens = tokenizeBodyPreservingQuotes(trimmed);
    if (tokens.length === 0) {
        return { event: null, fields: {}, message: null };
    }
    const event = tokens[0];
    /** @type {Record<string, string>} */
    const fields = {};
    /** @type {Array<string>} */
    const messageTokens = [];
    for (let index = 1; index < tokens.length; index += 1) {
        const token = tokens[index];
        const eqIndex = token.indexOf("=");
        if (eqIndex > 0) {
            const key = token.slice(0, eqIndex);
            if (/^[a-zA-Z0-9_.-]+$/.test(key) && key !== "__proto__" && key !== "constructor") {
                fields[key] = stripWrappingQuotes(token.slice(eqIndex + 1));
                continue;
            }
        }
        messageTokens.push(stripWrappingQuotes(token));
    }
    return {
        event,
        fields,
        message: messageTokens.length > 0 ? messageTokens.join(" ") : null,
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

/**
 * Strips matching surrounding double quotes and unescapes `\"` and `\\` pairs.
 * @param {string} value Raw token value.
 * @returns {string}
 */
function stripWrappingQuotes(value) {
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
        return value.slice(1, -1).replace(/\\(["\\])/g, "$1");
    }
    return value;
}

/**
 * Splits a canonical log body into whitespace tokens while keeping quoted values intact.
 * @param {string} body Trimmed log line body.
 * @returns {Array<string>}
 */
function tokenizeBodyPreservingQuotes(body) {
    /** @type {Array<string>} */
    const tokens = [];
    let current = "";
    let inQuotes = false;
    let escaped = false;
    for (let index = 0; index < body.length; index += 1) {
        const ch = body[index];
        if (escaped) {
            current += ch;
            escaped = false;
            continue;
        }
        if (ch === "\\" && inQuotes) {
            current += ch;
            escaped = true;
            continue;
        }
        if (ch === '"') {
            inQuotes = !inQuotes;
            current += ch;
            continue;
        }
        if (!inQuotes && /\s/.test(ch)) {
            if (current.length > 0) {
                tokens.push(current);
                current = "";
            }
            continue;
        }
        current += ch;
    }
    if (current.length > 0) {
        tokens.push(current);
    }
    return tokens;
}
