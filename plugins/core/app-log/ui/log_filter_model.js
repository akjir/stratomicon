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
const ALLOWED_TIME_WINDOWS = new Set(["15m", "1m", "5m", "all", "since_marker"]);
const ALLOWED_TIMESTAMP_MODES = new Set(["local", "relative", "utc"]);
const CANONICAL_LINE_PATTERN =
    /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\s+\[(TRACE|DEBUG|INFO|WARN|ERROR|CRASH)\s*\]\s+\[([^\]]+)\]\s*(.*)$/;
const DIAGNOSTIC_MARKER_EVENT = "diagnostic.marker";
const DURATION_FIELD_KEYS = Object.freeze([
    "duration_ms",
    "elapsed_ms",
    "total_ms",
    "hold_ms",
    "wait_ms",
    "render_ms",
    "query_ms",
    "load_ms",
]);
export const SLOW_DURATION_THRESHOLD_MS = 50;
const FIELD_KEY_PATTERN = /^[a-zA-Z0-9_.-]+$/;
const FORBIDDEN_FIELD_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const LEVEL_RANK = new Map([
    ["trace", 0],
    ["debug", 1],
    ["info", 2],
    ["warn", 3],
    ["error", 4],
    ["crash", 5],
]);
const LOG_VIEWER_STATE_VERSION = 1;
const MAX_BREAKDOWN_ITEMS = 8;
const MAX_LOG_FILTER_PLUGINS = 128;
const MAX_LOG_FILTER_SEARCH_LENGTH = 512;
const TIME_WINDOW_MS = Object.freeze({
    "15m": 15 * 60 * 1000,
    "1m": 60 * 1000,
    "5m": 5 * 60 * 1000,
});

/**
 * @typedef {"15m" | "1m" | "5m" | "all" | "since_marker"} LogTimeWindow
 */

/**
 * @typedef {{
 *   durationMs: number | null,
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
 *   timestampMs: number | null,
 *   timestampUtc: string | null,
 * }} ParsedLogEntry
 */

/**
 * @typedef {{
 *   fieldKey?: string,
 *   kind: "event" | "field" | "level" | "min_ms" | "source" | "text",
 *   minMs?: number,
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
 *   perfOnly?: boolean,
 *   searchText: string,
 *   selectedPlugins: Set<string>,
 *   selectedSubsystems: Set<string>,
 *   timeWindow: LogTimeWindow,
 * }} LogFilterState

 * @typedef {{
 *   errorIndices: Array<number>,
 *   filteredLines: Array<LogLineEntry>,
 *   maxDurationMs: number | null,
 *   perfCount: number,
 *   slowCount: number,
 * }} FilteredLogPassResult

 * @typedef {{
 *   events: Array<{ count: number, errors: number, event: string, warnings: number }>,
 *   maxDurationMs: number | null,
 *   perfCount: number,
 *   slowCount: number,
 *   sources: Array<{ crashes: number, errors: number, source: string, total: number, warnings: number }>,
 * }} LogBreakdownSummary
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
 * Builds a sanitized structured diagnostic report bundling runtime metadata, logger health,
 * SQLite index health, CoreBridge lock telemetry, active plugin states, error breakdown, and
 * filtered log entries without exposing full local filesystem vault paths or credentials.
 * @param {{
 *   filteredLines?: readonly LogLineEntry[] | null,
 *   indexHealth?: IndexHealthSnapshot | null,
 *   lockTelemetry?: LockTelemetrySnapshot | null,
 *   platformCapabilities?: PlatformCapabilities | null,
 *   plugins?: readonly PluginDescriptor[] | null,
 *   retainedFileCount?: number,
 *   snapshot?: LogSnapshot | null,
 * }} input Diagnostic data sources.
 * @returns {Record<string, unknown>}
 */
export function buildDiagnosticReport(input) {
    const snapshot = input.snapshot ?? null;
    const filteredLines = Array.isArray(input.filteredLines)
        ? input.filteredLines
        : (snapshot?.lines ?? []);
    const entries = [];
    for (const entry of filteredLines) {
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
    const plugins = Array.isArray(input.plugins)
        ? input.plugins.map((plugin) => ({
              active: Boolean(plugin.active),
              id: plugin.id,
              origin: plugin.origin,
              required: Boolean(plugin.required),
              status: plugin.status,
              version: plugin.version ?? null,
              wasmMode: plugin.wasmMode ?? "none",
          }))
        : [];
    const breakdown = summarizeLogBreakdown(snapshot);

    return {
        breakdown,
        entries,
        exportedAtUtc: new Date().toISOString(),
        formatVersion: 1,
        indexHealth: input.indexHealth
            ? {
                  dirtyPathCount: Array.isArray(input.indexHealth.dirtyPaths)
                      ? input.indexHealth.dirtyPaths.length
                      : 0,
                  lastError: input.indexHealth.lastError ?? null,
                  recoveryRequired: Boolean(input.indexHealth.recoveryRequired),
                  revision: input.indexHealth.revision ?? 0,
                  status: input.indexHealth.status,
              }
            : null,
        lockTelemetry: input.lockTelemetry
            ? {
                  overall: input.lockTelemetry.overall,
                  parallelReadsCount: input.lockTelemetry.parallelReads?.count ?? 0,
                  slowOperations: Array.isArray(input.lockTelemetry.operations)
                      ? [...input.lockTelemetry.operations]
                            .sort(
                                (left, right) =>
                                    right.p95WaitMs + right.p95HoldMs - (left.p95WaitMs + left.p95HoldMs)
                            )
                            .slice(0, MAX_BREAKDOWN_ITEMS)
                      : [],
                  writesCount: input.lockTelemetry.writes?.count ?? 0,
              }
            : null,
        logger: snapshot
            ? {
                  activeFileName: snapshot.activeFileName,
                  bufferBytes: snapshot.bufferBytes ?? 0,
                  crashCount: snapshot.crashCount ?? 0,
                  diskWriteErrors: snapshot.diskWriteErrors ?? 0,
                  droppedRateLimitedCount: snapshot.droppedRateLimitedCount ?? 0,
                  enabled: Boolean(snapshot.enabled),
                  errorCount: snapshot.errorCount ?? 0,
                  includePlugins: Boolean(snapshot.includePlugins),
                  lastWriteError: snapshot.lastWriteError ?? null,
                  maxFileBytes: snapshot.maxFileBytes ?? 0,
                  maxLines: snapshot.maxLines ?? 0,
                  metadata: {
                      appVersion: snapshot.metadata?.appVersion ?? "",
                      platform: snapshot.metadata?.platform ?? "",
                      runtimeMode: snapshot.metadata?.runtimeMode ?? "local_vault",
                      sessionId: snapshot.metadata?.sessionId ?? "",
                      sessionStartUtc: snapshot.metadata?.sessionStartUtc ?? "",
                      vaultId: snapshot.metadata?.vaultId ?? "",
                  },
                  minimumLevel: snapshot.minimumLevel,
                  prunedCount: snapshot.prunedCount ?? 0,
                  rateLimitedPlugins: snapshot.rateLimitedPlugins ?? {},
                  retainedFileCount: input.retainedFileCount ?? 0,
                  totalEntries: snapshot.totalEntries ?? 0,
                  truncated: Boolean(snapshot.truncated),
                  warningCount: snapshot.warningCount ?? 0,
              }
            : null,
        platform: input.platformCapabilities
            ? {
                  externalOpenSupported: Boolean(input.platformCapabilities.externalOpenSupported),
                  platform: input.platformCapabilities.platform,
                  revealInExplorerSupported: Boolean(
                      input.platformCapabilities.revealInExplorerSupported
                  ),
              }
            : null,
        plugins,
        totalExportedEntries: entries.length,
    };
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
 * @param {Pick<LogFilterState, "autoFollow" | "caseSensitive" | "hasCustomPluginSelection" | "minimumLevel" | "searchText" | "selectedPlugins" | "selectedSubsystems" | "timeWindow">} filterState Active viewer filter state.
 * @returns {{ autoFollow: boolean, caseSensitive: boolean, minimumLevel: string, searchText: string, selectedPlugins: Array<string> | null, selectedSubsystems: Array<string>, timeWindow: LogTimeWindow }}
 */
export function captureLogFilterState(filterState) {
    const timeWindow = ALLOWED_TIME_WINDOWS.has(filterState.timeWindow)
        ? filterState.timeWindow
        : "all";
    return {
        autoFollow: Boolean(filterState.autoFollow),
        caseSensitive: Boolean(filterState.caseSensitive),
        minimumLevel: filterState.minimumLevel,
        searchText: filterState.searchText.slice(0, MAX_LOG_FILTER_SEARCH_LENGTH),
        selectedPlugins: filterState.hasCustomPluginSelection
            ? [...filterState.selectedPlugins].sort().slice(0, MAX_LOG_FILTER_PLUGINS)
            : null,
        selectedSubsystems: [...filterState.selectedSubsystems].sort(),
        timeWindow,
    };
}

/**
 * Filters snapshot log lines against active severity, capture floor, source, time-window, and
 * structured search criteria.
 * @param {Pick<LogFilterState, "caseSensitive" | "hasCustomPluginSelection" | "knownPluginIds" | "minimumLevel" | "perfOnly" | "searchText" | "selectedPlugins" | "selectedSubsystems" | "timeWindow">} filterState Active viewer filter state.
 * @param {{ lines?: Array<LogLineEntry> } | null | undefined} snapshot Latest diagnostic log snapshot.
 * @param {number} [nowMs] Optional reference epoch milliseconds for relative time windows.
 * @param {{ captureFloorLevel?: string | null }} [filterOptions] Optional live/archive capture floor constraint.
 * @returns {Array<LogLineEntry>}
 */
export function collectFilteredLines(filterState, snapshot, nowMs = Date.now(), filterOptions = {}) {
    return collectFilteredLinesWithStats(filterState, snapshot, nowMs, filterOptions).filteredLines;
}

/**
 * Single-pass filter collecting matching log lines, error/crash row indices, and duration summary
 * (`slowCount >= 50ms`, `maxDurationMs`, `perfCount`) in one `O(N)` pass.
 * @param {Pick<LogFilterState, "caseSensitive" | "hasCustomPluginSelection" | "knownPluginIds" | "minimumLevel" | "perfOnly" | "searchText" | "selectedPlugins" | "selectedSubsystems" | "timeWindow">} filterState Active viewer filter state.
 * @param {{ lines?: Array<LogLineEntry> } | null | undefined} snapshot Latest diagnostic log snapshot.
 * @param {number} [nowMs] Optional reference epoch milliseconds for relative time windows.
 * @param {{ captureFloorLevel?: string | null }} [filterOptions] Optional live/archive capture floor constraint.
 * @returns {FilteredLogPassResult}
 */
export function collectFilteredLinesWithStats(
    filterState,
    snapshot,
    nowMs = Date.now(),
    filterOptions = {}
) {
    const allLines = snapshot?.lines ?? [];
    const selectedMinimumRank = LEVEL_RANK.get(filterState.minimumLevel) ?? 2;
    const captureFloorLevel =
        typeof filterOptions?.captureFloorLevel === "string" &&
        LEVEL_RANK.has(filterOptions.captureFloorLevel)
            ? filterOptions.captureFloorLevel
            : null;
    const captureFloorRank =
        captureFloorLevel !== null ? (LEVEL_RANK.get(captureFloorLevel) ?? 2) : null;
    const minimumRank =
        captureFloorRank !== null ? Math.max(selectedMinimumRank, captureFloorRank) : selectedMinimumRank;
    const headerVisibleRank = captureFloorRank !== null ? captureFloorRank : 2;
    const parsedQuery = parseSearchQuery(filterState.searchText, Boolean(filterState.caseSensitive));
    const allSubsystemsSelected = filterState.selectedSubsystems.size === CORE_SUBSYSTEMS.length;
    const allPluginsSelected = areAllKnownPluginsSelected(filterState);
    const timeWindow = ALLOWED_TIME_WINDOWS.has(filterState.timeWindow)
        ? filterState.timeWindow
        : "all";
    const perfOnly = Boolean(filterState.perfOnly);

    let startIndex = 0;
    let minTimestampMs = null;
    if (timeWindow === "since_marker") {
        startIndex = findLastMarkerIndex(allLines);
    } else if (timeWindow === "1m" || timeWindow === "5m" || timeWindow === "15m") {
        const referenceMs = resolveLatestTimestampMs(allLines) ?? nowMs;
        minTimestampMs = referenceMs - TIME_WINDOW_MS[timeWindow];
    }

    const criteria = {
        allPluginsSelected,
        allSubsystemsSelected,
        headerVisibleRank,
        minRank: minimumRank,
        minTimestampMs,
        normalizedQuery: filterState.searchText.trim().toLowerCase(),
        parsedQuery,
        perfOnly,
        selectedPlugins: filterState.selectedPlugins,
        selectedSubsystems: filterState.selectedSubsystems,
    };

    /** @type {Array<LogLineEntry>} */
    const filteredLines = [];
    /** @type {Array<number>} */
    const errorIndices = [];
    let perfCount = 0;
    let slowCount = 0;
    /** @type {number | null} */
    let maxDurationMs = null;

    for (let index = startIndex; index < allLines.length; index += 1) {
        const entry = allLines[index];
        const parsed = parseLogEntry(entry);
        if (!matchesParsedLogEntry(parsed, criteria)) {
            continue;
        }
        const filteredIndex = filteredLines.length;
        filteredLines.push(entry);
        if (!parsed.isHeader && (parsed.level === "error" || parsed.level === "crash")) {
            errorIndices.push(filteredIndex);
        }
        if (!parsed.isHeader && parsed.durationMs !== null) {
            perfCount += 1;
            if (parsed.durationMs >= SLOW_DURATION_THRESHOLD_MS) {
                slowCount += 1;
            }
            if (maxDurationMs === null || parsed.durationMs > maxDurationMs) {
                maxDurationMs = parsed.durationMs;
            }
        }
    }
    return { errorIndices, filteredLines, maxDurationMs, perfCount, slowCount };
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
        minimumLevel: "info",
        perfOnly: false,
        searchText: "",
        selectedPlugins: new Set(),
        selectedSubsystems: new Set(CORE_SUBSYSTEMS),
        timeWindow: "all",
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
 * Formats a sanitized Markdown diagnostic summary suitable for pasting into bug reports.
 * @param {{
 *   filteredLines?: readonly LogLineEntry[] | null,
 *   indexHealth?: IndexHealthSnapshot | null,
 *   lockTelemetry?: LockTelemetrySnapshot | null,
 *   platformCapabilities?: PlatformCapabilities | null,
 *   plugins?: readonly PluginDescriptor[] | null,
 *   retainedFileCount?: number,
 *   snapshot?: LogSnapshot | null,
 * }} input Diagnostic data sources.
 * @returns {string}
 */
export function formatDiagnosticReportMarkdown(input) {
    const snapshot = input.snapshot ?? null;
    const filteredLines = Array.isArray(input.filteredLines)
        ? input.filteredLines
        : (snapshot?.lines ?? []);
    const breakdown = summarizeLogBreakdown(snapshot);
    const meta = snapshot?.metadata;
    const sections = [
        "# Stratomicon Diagnostic Report",
        "",
        `- Exported UTC: ${new Date().toISOString()}`,
        `- App version: ${meta?.appVersion || "unknown"} (${meta?.platform || input.platformCapabilities?.platform || "unknown"})`,
        `- Runtime mode: ${meta?.runtimeMode || "local_vault"} · Session: ${meta?.sessionId || "n/a"}`,
        `- Vault slug: ${meta?.vaultId || "app"} · Active file: ${snapshot?.activeFileName || "none"}`,
        `- Capture level: ${snapshot?.minimumLevel || "unknown"} · Include plugins: ${Boolean(snapshot?.includePlugins)}`,
        `- Counts: ${snapshot?.totalEntries ?? 0} entries, ${snapshot?.warningCount ?? 0} warnings, ${snapshot?.errorCount ?? 0} errors, ${snapshot?.crashCount ?? 0} crashes`,
        `- Buffer: ${formatByteSize(snapshot?.bufferBytes ?? 0)} / ${formatByteSize(snapshot?.maxFileBytes ?? 0)} · Pruned: ${snapshot?.prunedCount ?? 0} · Disk write errors: ${snapshot?.diskWriteErrors ?? 0}`,
    ];
    if (snapshot?.lastWriteError) {
        sections.push(`- Last disk write error: ${snapshot.lastWriteError}`);
    }
    if (input.indexHealth) {
        sections.push(
            `- SQLite index: ${input.indexHealth.status} (rev ${input.indexHealth.revision ?? 0}, dirty ${Array.isArray(input.indexHealth.dirtyPaths) ? input.indexHealth.dirtyPaths.length : 0}, recovery=${Boolean(input.indexHealth.recoveryRequired)})`
        );
    }
    if (input.lockTelemetry?.overall) {
        const overall = input.lockTelemetry.overall;
        sections.push(
            `- CoreBridge locks: ${overall.count} ops (wait p95=${overall.p95WaitMs.toFixed(2)}ms, hold p95=${overall.p95HoldMs.toFixed(2)}ms, waits>20ms=${overall.waitOver20msCount})`
        );
    }
    if (Array.isArray(input.plugins) && input.plugins.length > 0) {
        const pluginTokens = input.plugins.map(
            (plugin) => `${plugin.id}@${plugin.version ?? "?"}[${plugin.status}]`
        );
        sections.push(`- Plugins (${input.plugins.length}): ${pluginTokens.join(", ")}`);
    }
    if (breakdown.events.length > 0) {
        sections.push("", "## Top Warning/Error Events");
        for (const item of breakdown.events) {
            sections.push(`- ${item.event}: ${item.errors} errors, ${item.warnings} warnings`);
        }
    }
    const tail = filteredLines.slice(-100);
    if (tail.length > 0) {
        sections.push("", `## Recent Filtered Logs (${tail.length} of ${filteredLines.length})`, "```text");
        for (const entry of tail) {
            sections.push(entry.text);
        }
        sections.push("```");
    }
    return sections.join("\n");
}

/**
 * Formats a millisecond duration into a compact tabular pill string (e.g. `4.2ms`, `85ms`, `1200ms`).
 * @param {number | null | undefined} durationMs Duration in milliseconds.
 * @returns {string}
 */
export function formatDurationMs(durationMs) {
    const value = Number(durationMs);
    if (!Number.isFinite(value) || value < 0) {
        return "0ms";
    }
    if (value < 10 && !Number.isInteger(value)) {
        return `${value.toFixed(1)}ms`;
    }
    return `${Math.round(value)}ms`;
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
 * Formats a sequence of log line entries as compact newline-delimited JSON (JSONL), one object
 * per line: `{ seq, timestamp, level, subsystem, event, message, fields }`.
 * @param {readonly LogLineEntry[] | null | undefined} lines Log line entries to format.
 * @returns {string}
 */
export function formatLogLinesAsJsonl(lines) {
    if (!Array.isArray(lines) || lines.length === 0) {
        return "";
    }
    const serialized = [];
    for (const entry of lines) {
        const parsed = parseLogEntry(entry);
        serialized.push(
            JSON.stringify({
                seq: parsed.seq,
                timestamp: parsed.timestampUtc,
                level: parsed.level,
                subsystem: parsed.sourceLabel,
                event: parsed.event,
                message: parsed.message,
                fields: parsed.fields,
            })
        );
    }
    return serialized.join("\n");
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
 * Evaluates whether a single log line matches active severity, source, time-window, and text/structured filters.
 * @param {{ event?: string | null, fields?: Record<string, string>, isHeader?: boolean, level?: string | null, message?: string | null, seq?: number, sourceLabel?: string | null, text: string, timestampUtc?: string | null }} entry Log line.
 * @param {{ allPluginsSelected: boolean, allSubsystemsSelected: boolean, headerVisibleRank?: number, minRank: number, minTimestampMs?: number | null, normalizedQuery?: string, parsedQuery?: ParsedSearchQuery, perfOnly?: boolean, selectedPlugins: Set<string>, selectedSubsystems: Set<string> }} criteria Filter state.
 * @returns {boolean}
 */
export function matchesLogLine(entry, criteria) {
    return matchesParsedLogEntry(parseLogEntry(entry), criteria);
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
            const openQuoteIndex = index;
            index += 1;
            while (index < source.length) {
                if (source[index] === "\\" && index + 1 < source.length) {
                    index += 2;
                    continue;
                }
                if (source[index] === '"') {
                    index += 1;
                    break;
                }
                index += 1;
            }
            const quotedSlice = source.slice(openQuoteIndex, index);
            rawToken =
                quotedSlice.length >= 2 && quotedSlice.endsWith('"')
                    ? stripWrappingQuotes(quotedSlice)
                    : quotedSlice.slice(1).replace(/\\(["\\])/g, "$1");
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
                while (index < source.length) {
                    if (source[index] === "\\" && index + 1 < source.length) {
                        index += 2;
                        continue;
                    }
                    if (source[index] === '"') {
                        index += 1;
                        break;
                    }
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
 * Resolves the lowest selectable viewer level (`trace`, `debug`, or `info`) for either the live
 * capture stream or a loaded historical archive file.
 * @param {string | null | undefined} configuredLevel Active `global:logging.level` value.
 * @param {{ lines?: readonly LogLineEntry[], minimumLevel?: string | null } | null | undefined} snapshot Active snapshot.
 * @param {boolean} isHistoricalArchive True when inspecting a retained `.log` archive file.
 * @returns {"debug" | "info" | "trace"}
 */
export function resolveEffectiveCaptureFloorLevel(configuredLevel, snapshot, isHistoricalArchive) {
    if (isHistoricalArchive) {
        let hasDebug = false;
        for (const entry of snapshot?.lines ?? []) {
            if (entry?.isHeader) {
                continue;
            }
            const level = parseLogEntry(entry).level;
            if (level === "trace") {
                return "trace";
            }
            if (level === "debug") {
                hasDebug = true;
            }
        }
        return hasDebug ? "debug" : "info";
    }
    const raw =
        typeof configuredLevel === "string" && configuredLevel.trim().length > 0
            ? configuredLevel.trim().toLowerCase()
            : typeof snapshot?.minimumLevel === "string"
              ? snapshot.minimumLevel.trim().toLowerCase()
              : "info";
    if (raw === "trace" || raw === "debug") {
        return raw;
    }
    return "info";
}

/**
 * Extracts the largest numeric millisecond latency field across known duration keys
 * (`duration_ms`, `elapsed_ms`, `total_ms`, `hold_ms`, `wait_ms`, `render_ms`, `query_ms`, `load_ms`).
 * @param {Record<string, unknown> | null | undefined} fields Entry fields map.
 * @returns {number | null}
 */
export function resolveEntryDurationMs(fields) {
    if (!fields || typeof fields !== "object") {
        return null;
    }
    /** @type {number | null} */
    let best = null;
    for (const key of DURATION_FIELD_KEYS) {
        const raw = fields[key];
        let parsed = Number.NaN;
        if (typeof raw === "number") {
            parsed = raw;
        } else if (typeof raw === "string" && raw.length > 0) {
            parsed = Number(raw);
        } else {
            continue;
        }
        if (Number.isFinite(parsed) && parsed >= 0 && (best === null || parsed > best)) {
            best = parsed;
        }
    }
    return best;
}

/**
 * Returns the ascending severity rank (`0..=5`) for a log level token, defaulting to `info` (`2`).
 * @param {string | null | undefined} level Log level token.
 * @returns {number}
 */
export function resolveLevelRank(level) {
    if (typeof level !== "string") {
        return 2;
    }
    return LEVEL_RANK.get(level.trim().toLowerCase()) ?? 2;
}

/**
 * Summarizes warning, error, and crash counts by source and recurring event name in `O(N)`.
 * @param {{ lines?: readonly LogLineEntry[] } | null | undefined} snapshot Active diagnostic log snapshot.
 * @returns {LogBreakdownSummary}
 */
export function summarizeLogBreakdown(snapshot) {
    const lines = Array.isArray(snapshot?.lines) ? snapshot.lines : [];
    /** @type {Map<string, { crashes: number, errors: number, source: string, total: number, warnings: number }>} */
    const bySource = new Map();
    /** @type {Map<string, { count: number, errors: number, event: string, warnings: number }>} */
    const byEvent = new Map();
    let perfCount = 0;
    let slowCount = 0;
    /** @type {number | null} */
    let maxDurationMs = null;

    for (const entry of lines) {
        const parsed = parseLogEntry(entry);
        if (parsed.isHeader) {
            continue;
        }
        if (parsed.durationMs !== null) {
            perfCount += 1;
            if (parsed.durationMs >= SLOW_DURATION_THRESHOLD_MS) {
                slowCount += 1;
            }
            if (maxDurationMs === null || parsed.durationMs > maxDurationMs) {
                maxDurationMs = parsed.durationMs;
            }
        }
        const level = parsed.level;
        if (level !== "warn" && level !== "error" && level !== "crash") {
            continue;
        }
        const sourceKey = parsed.sourceLabel || "UNKNOWN";
        let sourceBucket = bySource.get(sourceKey);
        if (!sourceBucket) {
            sourceBucket = { crashes: 0, errors: 0, source: sourceKey, total: 0, warnings: 0 };
            bySource.set(sourceKey, sourceBucket);
        }
        sourceBucket.total += 1;
        if (level === "warn") {
            sourceBucket.warnings += 1;
        } else if (level === "crash") {
            sourceBucket.crashes += 1;
            sourceBucket.errors += 1;
        } else {
            sourceBucket.errors += 1;
        }

        if (parsed.event) {
            let eventBucket = byEvent.get(parsed.event);
            if (!eventBucket) {
                eventBucket = { count: 0, errors: 0, event: parsed.event, warnings: 0 };
                byEvent.set(parsed.event, eventBucket);
            }
            eventBucket.count += 1;
            if (level === "warn") {
                eventBucket.warnings += 1;
            } else {
                eventBucket.errors += 1;
            }
        }
    }

    const sources = [...bySource.values()]
        .sort(
            (left, right) =>
                right.crashes - left.crashes ||
                right.errors - left.errors ||
                right.warnings - left.warnings ||
                left.source.localeCompare(right.source)
        )
        .slice(0, MAX_BREAKDOWN_ITEMS);
    const events = [...byEvent.values()]
        .sort(
            (left, right) =>
                right.errors - left.errors ||
                right.count - left.count ||
                left.event.localeCompare(right.event)
        )
        .slice(0, MAX_BREAKDOWN_ITEMS);

    return { events, maxDurationMs, perfCount, slowCount, sources };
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
 * @returns {{ autoFollow: boolean, caseSensitive: boolean, minimumLevel: string, searchText: string, selectedPlugins: Array<string> | null, selectedSubsystems: Array<string>, timeWindow: LogTimeWindow } | null}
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
    const rawTimeWindow = typeof raw.timeWindow === "string" ? raw.timeWindow : "all";
    const timeWindow = /** @type {LogTimeWindow} */ (
        ALLOWED_TIME_WINDOWS.has(rawTimeWindow) ? rawTimeWindow : "all"
    );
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
        timeWindow,
    };
}

/**
 * Parses a single `LogLineEntry` into normalized structured attributes with precomputed lowercase search fields.
 * @param {Partial<LogLineEntry> & { text: string }} entry Raw entry.
 * @returns {ParsedLogEntry}
 */
function buildParsedLogEntry(entry) {
    const rawText = typeof entry?.text === "string" ? entry.text : "";
    const isHeader =
        Boolean(entry?.isHeader) ||
        rawText.startsWith("===") ||
        rawText.startsWith("@meta ");
    const seq = typeof entry?.seq === "number" && Number.isFinite(entry.seq) ? entry.seq : 0;
    const canonicalMatch = isHeader ? null : CANONICAL_LINE_PATTERN.exec(rawText);

    const timestampUtc =
        typeof entry?.timestampUtc === "string" && entry.timestampUtc.length > 0
            ? entry.timestampUtc
            : (canonicalMatch?.[1] ?? null);
    const level =
        typeof entry?.level === "string" && entry.level.length > 0
            ? entry.level.trim().toLowerCase()
            : canonicalMatch
              ? canonicalMatch[2].trim().toLowerCase()
              : null;
    const sourceLabel =
        typeof entry?.sourceLabel === "string" && entry.sourceLabel.trim().length > 0
            ? entry.sourceLabel.trim()
            : canonicalMatch
              ? canonicalMatch[3].trim()
              : null;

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

    const parsedMs = timestampUtc ? Date.parse(timestampUtc) : Number.NaN;
    const hasCanonicalPrefix =
        canonicalMatch !== null ||
        (!isHeader && timestampUtc !== null && level !== null && sourceLabel !== null);

    const durationMs = isHeader ? null : resolveEntryDurationMs(fields);
    return {
        durationMs,
        event,
        fields,
        hasCanonicalPrefix,
        isHeader,
        level,
        lowerEvent: (event ?? "").toLowerCase(),
        lowerSource: (sourceLabel ?? "").toLowerCase(),
        lowerText: rawText.toLowerCase(),
        message,
        rawBody: canonicalMatch ? canonicalMatch[4].trimStart() : formatStructuredBodyFallback(event, message, fields),
        seq,
        sourceLabel,
        text: rawText,
        timestampMs: Number.isFinite(parsedMs) ? parsedMs : null,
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
            if (prefix === "min_ms" || prefix === "slow_ms") {
                const parsedMs = Number(rawValue);
                if (Number.isFinite(parsedMs) && parsedMs >= 0) {
                    return {
                        kind: "min_ms",
                        minMs: parsedMs,
                        negated,
                        value: rawValue,
                    };
                }
            }
            if (prefix === "field" || prefix === "f") {
                const fieldClause = parseFieldEqualsClause(rawValue, negated, caseSensitive);
                if (fieldClause !== null) {
                    return fieldClause;
                }
            }
        }
    }
    const bareFieldClause = parseFieldEqualsClause(rawToken, negated, caseSensitive);
    if (bareFieldClause !== null) {
        return bareFieldClause;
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
 * Returns the index of the latest `diagnostic.marker` entry in `lines`, or `0` when none exists.
 * @param {readonly LogLineEntry[]} lines Ordered log lines.
 * @returns {number}
 */
function findLastMarkerIndex(lines) {
    for (let index = lines.length - 1; index >= 0; index -= 1) {
        const parsed = parseLogEntry(lines[index]);
        if (!parsed.isHeader && parsed.event === DIAGNOSTIC_MARKER_EVENT) {
            return index;
        }
    }
    return 0;
}

/**
 * Synthesizes a concise body display string when structured fields exist without a canonical raw prefix.
 * @param {string | null} event Event token.
 * @param {string | null} message Optional message.
 * @param {Record<string, string>} fields Structured key-value fields.
 * @returns {string | null}
 */
function formatStructuredBodyFallback(event, message, fields) {
    if (!event) {
        return null;
    }
    const parts = [];
    if (message) {
        parts.push(`message="${message}"`);
    }
    for (const [key, value] of Object.entries(fields)) {
        parts.push(`${key}=${value}`);
    }
    return parts.length > 0 ? `${event} | ${parts.join(" ")}` : event;
}

/**
 * Evaluates a pre-parsed log entry against compiled filter criteria.
 * @param {ParsedLogEntry} parsed Normalized parsed log entry.
 * @param {{ allPluginsSelected: boolean, allSubsystemsSelected: boolean, headerVisibleRank?: number, minRank: number, minTimestampMs?: number | null, normalizedQuery?: string, parsedQuery?: ParsedSearchQuery, perfOnly?: boolean, selectedPlugins: Set<string>, selectedSubsystems: Set<string> }} criteria Filter state.
 * @returns {boolean}
 */
function matchesParsedLogEntry(parsed, criteria) {
    const parsedQuery =
        criteria.parsedQuery ?? parseSearchQuery(criteria.normalizedQuery ?? "", false);
    const hasQuery = parsedQuery.tokens.length > 0;
    const minimumRank = criteria.minRank ?? 0;
    const headerVisibleRank = criteria.headerVisibleRank ?? 2;
    const minTimestampMs =
        typeof criteria.minTimestampMs === "number" && Number.isFinite(criteria.minTimestampMs)
            ? criteria.minTimestampMs
            : null;

    if (parsed.isHeader) {
        if (minTimestampMs !== null || criteria.perfOnly) {
            return false;
        }
        if (hasQuery) {
            return matchesParsedQuery(parsed, parsedQuery);
        }
        return minimumRank <= headerVisibleRank && criteria.allSubsystemsSelected && criteria.allPluginsSelected;
    }

    if (minTimestampMs !== null && parsed.timestampMs !== null && parsed.timestampMs < minTimestampMs) {
        return false;
    }

    if (criteria.perfOnly && parsed.durationMs === null) {
        return false;
    }

    const lineRank = LEVEL_RANK.get(parsed.level ?? "info") ?? 2;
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
            case "field": {
                matched = matchesFieldToken(parsed.fields, token.fieldKey ?? "", token.value, query.caseSensitive);
                break;
            }
            case "level": {
                matched = (parsed.level ?? "") === token.value;
                break;
            }
            case "min_ms": {
                const duration = parsed.durationMs;
                matched = duration !== null && duration >= (token.minMs ?? 0);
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
 * Checks whether a parsed entry's `fields` map matches a `key=value` filter token.
 * @param {Record<string, string>} fields Entry field map.
 * @param {string} targetKey Normalized key.
 * @param {string} targetValue Normalized substring value.
 * @param {boolean} caseSensitive True when matching preserves case.
 * @returns {boolean}
 */
function matchesFieldToken(fields, targetKey, targetValue, caseSensitive) {
    if (!fields || targetKey.length === 0) {
        return false;
    }
    for (const [key, value] of Object.entries(fields)) {
        const keyMatches = caseSensitive
            ? key === targetKey
            : key.toLowerCase() === targetKey;
        if (!keyMatches) {
            continue;
        }
        const candidateValue = caseSensitive ? String(value) : String(value).toLowerCase();
        if (candidateValue.includes(targetValue)) {
            return true;
        }
    }
    return false;
}

/**
 * Parses `<event>[ | ][message] [key=value ...]` from the body portion of a canonical log line.
 * @param {string} rawBody Trailing portion after `[SOURCE] `.
 * @returns {{ event: string | null, fields: Record<string, string>, message: string | null }}
 */
function parseCanonicalBody(rawBody) {
    const trimmed = rawBody.trim();
    if (trimmed.length === 0) {
        return { event: null, fields: {}, message: null };
    }
    const pipeIndex = trimmed.indexOf(" | ");
    const eventPart = pipeIndex >= 0 ? trimmed.slice(0, pipeIndex).trim() : null;
    const payloadPart = pipeIndex >= 0 ? trimmed.slice(pipeIndex + 3).trim() : trimmed;
    const tokens = tokenizeBodyPreservingQuotes(payloadPart);
    if (eventPart === null && tokens.length === 0) {
        return { event: null, fields: {}, message: null };
    }
    const event = eventPart !== null ? eventPart : tokens[0];
    const startIndex = eventPart !== null ? 0 : 1;
    /** @type {Record<string, string>} */
    const fields = {};
    /** @type {Array<string>} */
    const messageTokens = [];
    /** @type {string | null} */
    let explicitMessage = null;
    for (let index = startIndex; index < tokens.length; index += 1) {
        const token = tokens[index];
        const eqIndex = token.indexOf("=");
        if (eqIndex > 0) {
            const key = token.slice(0, eqIndex);
            if (FIELD_KEY_PATTERN.test(key) && !FORBIDDEN_FIELD_KEYS.has(key)) {
                const value = stripWrappingQuotes(token.slice(eqIndex + 1));
                if (key === "message" && explicitMessage === null) {
                    explicitMessage = value;
                } else {
                    fields[key] = value;
                }
                continue;
            }
        }
        messageTokens.push(stripWrappingQuotes(token));
    }
    return {
        event: event || null,
        fields,
        message: explicitMessage ?? (messageTokens.length > 0 ? messageTokens.join(" ") : null),
    };
}

/**
 * Parses a `key=value` structured field clause when `key` is a valid non-prototype identifier.
 * @param {string} rawClause Raw `key=value` token.
 * @param {boolean} negated True when prefixed with `-`.
 * @param {boolean} caseSensitive True when matching preserves case.
 * @returns {SearchQueryToken | null}
 */
function parseFieldEqualsClause(rawClause, negated, caseSensitive) {
    const eqIndex = rawClause.indexOf("=");
    if (eqIndex <= 0) {
        return null;
    }
    const rawKey = rawClause.slice(0, eqIndex).trim();
    const rawValue = stripWrappingQuotes(rawClause.slice(eqIndex + 1));
    if (
        rawKey.length === 0 ||
        rawValue.length === 0 ||
        !FIELD_KEY_PATTERN.test(rawKey) ||
        FORBIDDEN_FIELD_KEYS.has(rawKey)
    ) {
        return null;
    }
    return {
        fieldKey: caseSensitive ? rawKey : rawKey.toLowerCase(),
        kind: "field",
        negated,
        value: caseSensitive ? rawValue : rawValue.toLowerCase(),
    };
}

/**
 * Finds the latest valid UTC timestamp millisecond value in `lines`, or `null` when none exist.
 * @param {readonly LogLineEntry[]} lines Ordered log lines.
 * @returns {number | null}
 */
function resolveLatestTimestampMs(lines) {
    for (let index = lines.length - 1; index >= 0; index -= 1) {
        const parsed = parseLogEntry(lines[index]);
        if (!parsed.isHeader && parsed.timestampMs !== null) {
            return parsed.timestampMs;
        }
    }
    return null;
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
