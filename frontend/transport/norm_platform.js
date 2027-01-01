// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Wire DTO normalizers for diagnostic logs, lock telemetry, reactive core events, runtime and
 * server status, desktop window state, memory trim reports, and platform capabilities.
 * Re-exports config, plugin, and workspace-state normalizers from `./norm_config_plugins.js`.
 */

import { TransportError, requireArray, requireRecord } from "./errors.js";
import { normalizeIndexHealthSnapshot } from "./norm_nom.js";

const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const LOCK_STAT_NUMERIC_FIELDS = Object.freeze([
    "avgHoldMs", "avgWaitMs", "count", "maxHoldMs", "maxWaitMs",
    "p50HoldMs", "p50WaitMs", "p95HoldMs", "p95WaitMs", "p99HoldMs", "p99WaitMs",
    "sampleCount", "totalHoldMs", "totalWaitMs",
    "waitOver20msCount", "waitOver20msRatio", "waitOver5msCount", "waitOver5msRatio",
]);

export {
    normalizePluginDescriptor,
    normalizePluginList,
    normalizeSettingsReadResult,
    normalizeSettingsScopeSnapshot,
    normalizeSettingsSnapshot,
    normalizeWorkspaceStateEntry,
    normalizeWorkspaceStateMutation,
    normalizeWorkspaceStateSnapshot,
} from "./norm_config_plugins.js";

/**
 * Validates a metadata-only native OS clipboard freshness fingerprint payload.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {OsClipboardFingerprint}
 */
export function normalizeOsClipboardFingerprint(payload, transportKind) {
    const message = "Backend returned an invalid OS clipboard fingerprint.";
    const record = requireRecord(payload, message, transportKind);
    const kind = record.kind;
    const validKind = kind === "empty" || kind === "files" || kind === "text";
    if (
        !validKind ||
        typeof record.fingerprint !== "string" ||
        record.fingerprint.length === 0 ||
        !Number.isFinite(record.byteLength) ||
        /** @type {number} */ (record.byteLength) < 0 ||
        !Number.isFinite(record.itemCount) ||
        /** @type {number} */ (record.itemCount) < 0
    ) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        byteLength: /** @type {number} */ (record.byteLength),
        fingerprint: /** @type {string} */ (record.fingerprint),
        itemCount: /** @type {number} */ (record.itemCount),
        kind,
    };
}

/**
 * Validates a bounded native OS clipboard snapshot payload.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {OsClipboardSnapshot}
 */
export function normalizeOsClipboardSnapshot(payload, transportKind) {
    const base = normalizeOsClipboardFingerprint(payload, transportKind);
    const record = /** @type {Record<string, unknown>} */ (payload);
    if (base.kind === "text") {
        if (typeof record.text !== "string") {
            throw new TransportError(
                "invalid_response",
                "Backend returned an invalid OS clipboard text snapshot.",
                transportKind
            );
        }
        return { ...base, paths: null, text: record.text };
    }
    if (base.kind === "files") {
        const rawPaths = requireArray(
            record.paths,
            "Backend returned an invalid OS clipboard file-list snapshot.",
            transportKind
        );
        if (!rawPaths.every((entry) => typeof entry === "string" && entry.length > 0)) {
            throw new TransportError(
                "invalid_response",
                "Backend returned an invalid OS clipboard file path.",
                transportKind
            );
        }
        return { ...base, paths: /** @type {Array<string>} */ (rawPaths), text: null };
    }
    return { ...base, paths: null, text: null };
}

/**
 * Validates a reactive core event envelope delivered by Tauri IPC or HTTP SSE.
 * @param {unknown} payload Raw deserialized event envelope.
 * @param {string} transportKind Origin transport identifier.
 * @returns {CoreEventEnvelope}
 */
export function normalizeCoreEventEnvelope(payload, transportKind) {
    const message = "Backend delivered an invalid core event envelope.";
    const record = requireRecord(payload, message, transportKind);
    const event =
        typeof record.event === "object" && record.event !== null
            ? /** @type {Record<string, unknown>} */ (record.event)
            : null;
    const valid =
        Number.isFinite(record.seq) &&
        /** @type {number} */ (record.seq) >= 0 &&
        Number.isFinite(record.vaultEpoch) &&
        /** @type {number} */ (record.vaultEpoch) >= 0 &&
        typeof record.source === "string" &&
        event !== null &&
        typeof event.type === "string" &&
        event.type.length > 0;
    if (!valid) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        event: /** @type {CoreEvent} */ (event),
        seq: /** @type {number} */ (record.seq),
        source: /** @type {string} */ (record.source),
        vaultEpoch: /** @type {number} */ (record.vaultEpoch),
    };
}

/**
 * Validates a `CoreBridge` lock telemetry snapshot returned by diagnostic endpoints.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {LockTelemetrySnapshot}
 */
export function normalizeLockTelemetrySnapshot(payload, transportKind) {
    const message = "Backend returned an invalid lock telemetry snapshot.";
    const record = requireRecord(payload, message, transportKind);
    if (
        !Number.isFinite(record.windowCapacity) ||
        !Number.isFinite(record.operationWindowCapacity) ||
        !Array.isArray(record.operations)
    ) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    const operations = record.operations.map((entry) => {
        const operationRecord = requireRecord(entry, message, transportKind);
        if (
            typeof operationRecord.operation !== "string" ||
            typeof operationRecord.accessKind !== "string"
        ) {
            throw new TransportError("invalid_response", message, transportKind);
        }
        return {
            ...normalizeLockStats(operationRecord, message, transportKind),
            accessKind: operationRecord.accessKind,
            operation: operationRecord.operation,
        };
    });
    return {
        operationWindowCapacity: /** @type {number} */ (record.operationWindowCapacity),
        operations,
        overall: normalizeLockStats(record.overall, message, transportKind),
        parallelReads:
            record.parallelReads !== undefined && record.parallelReads !== null
                ? normalizeLockStats(record.parallelReads, message, transportKind)
                : createEmptyLockStats(),
        reads: normalizeLockStats(record.reads, message, transportKind),
        windowCapacity: /** @type {number} */ (record.windowCapacity),
        writerLockedReads:
            record.writerLockedReads !== undefined && record.writerLockedReads !== null
                ? normalizeLockStats(record.writerLockedReads, message, transportKind)
                : createEmptyLockStats(),
        writes: normalizeLockStats(record.writes, message, transportKind),
    };
}

/**
 * Validates a diagnostic plugin batch emission outcome payload.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {LogBatchRecordResponse}
 */
export function normalizeLogBatchRecordResponse(payload, transportKind) {
    const message = "Backend returned an invalid log batch response.";
    const record = requireRecord(payload, message, transportKind);
    if (!Number.isFinite(record.recordedCount) || !Number.isFinite(record.droppedCount)) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        droppedCount: /** @type {number} */ (record.droppedCount),
        recordedCount: /** @type {number} */ (record.recordedCount),
    };
}

/**
 * Validates an incremental diagnostic log delta payload returned by `pluginGetLogsSince`.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {LogDeltaSnapshot}
 */
export function normalizeLogDeltaSnapshot(payload, transportKind) {
    const message = "Backend returned an invalid log delta payload.";
    const record = requireRecord(payload, message, transportKind);
    const snapshot = normalizeLogSnapshot(record, transportKind);
    if (typeof record.reset !== "boolean" || !Number.isFinite(record.fromSeq)) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        ...snapshot,
        fromSeq: /** @type {number} */ (record.fromSeq),
        reset: record.reset,
    };
}

/**
 * Validates parsed content for one retained local diagnostic log file.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {LogFileContent}
 */
export function normalizeLogFileContent(payload, transportKind) {
    const message = "Backend returned an invalid log file content payload.";
    const record = requireRecord(payload, message, transportKind);
    const valid =
        typeof record.fileName === "string" &&
        Array.isArray(record.lines) &&
        Array.isArray(record.pluginSources) &&
        Number.isFinite(record.sizeBytes) &&
        Number.isFinite(record.totalEntries) &&
        Number.isFinite(record.warningCount) &&
        Number.isFinite(record.errorCount) &&
        typeof record.truncated === "boolean";
    if (!valid) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    const rawPluginSources = /** @type {Array<unknown>} */ (record.pluginSources);
    return {
        crashCount: Number.isFinite(record.crashCount) ? /** @type {number} */ (record.crashCount) : 0,
        errorCount: /** @type {number} */ (record.errorCount),
        fileName: /** @type {string} */ (record.fileName),
        lines: /** @type {Array<Record<string, unknown>>} */ (record.lines).map(normalizeLogLineEntry),
        pluginSources: /** @type {Array<string>} */ (
            rawPluginSources.filter((entry) => typeof entry === "string")
        ),
        sizeBytes: /** @type {number} */ (record.sizeBytes),
        totalEntries: /** @type {number} */ (record.totalEntries),
        truncated: /** @type {boolean} */ (record.truncated),
        warningCount: /** @type {number} */ (record.warningCount),
    };
}

/**
 * Validates an array of retained local diagnostic log file summaries.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {Array<LogFileSummary>}
 */
export function normalizeLogFileList(payload, transportKind) {
    const message = "Backend returned an invalid log file list.";
    const entries = requireArray(payload, message, transportKind);
    return entries.map((entry) => {
        const record = requireRecord(entry, message, transportKind);
        if (
            typeof record.dateUtc !== "string" ||
            typeof record.fileName !== "string" ||
            typeof record.isActive !== "boolean" ||
            typeof record.platform !== "string" ||
            !Number.isFinite(record.sizeBytes) ||
            typeof record.vaultSlug !== "string"
        ) {
            throw new TransportError("invalid_response", message, transportKind);
        }
        return {
            dateUtc: record.dateUtc,
            fileName: record.fileName,
            isActive: record.isActive,
            platform: record.platform,
            sizeBytes: /** @type {number} */ (record.sizeBytes),
            vaultSlug: record.vaultSlug,
        };
    });
}

/**
 * Validates a diagnostic log emission outcome payload.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {LogRecordResponse}
 */
export function normalizeLogRecordResponse(payload, transportKind) {
    const message = "Backend returned an invalid log record response.";
    const record = requireRecord(payload, message, transportKind);
    if (typeof record.recorded !== "boolean") {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return { recorded: record.recorded };
}

/**
 * Validates a diagnostic log snapshot payload returned by any backend transport.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {LogSnapshot}
 */
export function normalizeLogSnapshot(payload, transportKind) {
    const message = "Backend returned an invalid log snapshot payload.";
    const record = requireRecord(payload, message, transportKind);
    const hasValidHeader =
        typeof record.activeFileName === "string" &&
        (record.activeFilePath === null ||
            record.activeFilePath === undefined ||
            typeof record.activeFilePath === "string") &&
        typeof record.enabled === "boolean" &&
        typeof record.headerSummary === "string" &&
        typeof record.includePlugins === "boolean" &&
        typeof record.minimumLevel === "string";
    const hasValidCounters =
        Number.isFinite(record.errorCount) &&
        Number.isFinite(record.revision) &&
        Number.isFinite(record.totalEntries) &&
        Number.isFinite(record.warningCount);
    const hasValidCollections =
        Array.isArray(record.lines) &&
        Array.isArray(record.pluginSources) &&
        typeof record.metadata === "object" &&
        record.metadata !== null;

    if (!hasValidHeader || !hasValidCounters || !hasValidCollections) {
        throw new TransportError("invalid_response", message, transportKind);
    }

    const lines = /** @type {Array<Record<string, unknown>>} */ (record.lines).map(
        normalizeLogLineEntry
    );
    const rawPluginSources = /** @type {Array<unknown>} */ (record.pluginSources);
    const rateLimitedPlugins = normalizeRateLimitedPluginsMap(record.rateLimitedPlugins);
    const rawMetadata = /** @type {Record<string, unknown>} */ (record.metadata);
    /** @type {LogMetadata} */
    const metadata = {
        appVersion: typeof rawMetadata.appVersion === "string" ? rawMetadata.appVersion : "",
        includePlugins: Boolean(rawMetadata.includePlugins),
        minimumLevel: typeof rawMetadata.minimumLevel === "string" ? rawMetadata.minimumLevel : "info",
        platform: typeof rawMetadata.platform === "string" ? rawMetadata.platform : "",
        runtimeMode: typeof rawMetadata.runtimeMode === "string" ? rawMetadata.runtimeMode : "local_vault",
        sessionId: typeof rawMetadata.sessionId === "string" ? rawMetadata.sessionId : "",
        sessionStartUtc:
            typeof rawMetadata.sessionStartUtc === "string" ? rawMetadata.sessionStartUtc : "",
        vaultId: typeof rawMetadata.vaultId === "string" ? rawMetadata.vaultId : "",
    };

    return {
        activeFileName: /** @type {string} */ (record.activeFileName),
        activeFilePath: /** @type {string | null} */ (record.activeFilePath ?? null),
        bufferBytes: Number.isFinite(record.bufferBytes) ? /** @type {number} */ (record.bufferBytes) : 0,
        crashCount: Number.isFinite(record.crashCount) ? /** @type {number} */ (record.crashCount) : 0,
        diskWriteErrors: Number.isFinite(record.diskWriteErrors)
            ? /** @type {number} */ (record.diskWriteErrors)
            : 0,
        droppedRateLimitedCount: Number.isFinite(record.droppedRateLimitedCount)
            ? /** @type {number} */ (record.droppedRateLimitedCount)
            : 0,
        enabled: /** @type {boolean} */ (record.enabled),
        errorCount: /** @type {number} */ (record.errorCount),
        headerSummary: /** @type {string} */ (record.headerSummary),
        includePlugins: /** @type {boolean} */ (record.includePlugins),
        lastWriteError: typeof record.lastWriteError === "string" ? record.lastWriteError : null,
        latestSeq: Number.isFinite(record.latestSeq) ? /** @type {number} */ (record.latestSeq) : 0,
        lines,
        maxFileBytes: Number.isFinite(record.maxFileBytes)
            ? /** @type {number} */ (record.maxFileBytes)
            : 2 * 1024 * 1024,
        maxLines: Number.isFinite(record.maxLines) ? /** @type {number} */ (record.maxLines) : 5000,
        metadata,
        minimumLevel: /** @type {string} */ (record.minimumLevel),
        pluginSources: /** @type {Array<string>} */ (
            rawPluginSources.filter((entry) => typeof entry === "string")
        ),
        prunedCount: Number.isFinite(record.prunedCount) ? /** @type {number} */ (record.prunedCount) : 0,
        rateLimitedPlugins,
        revision: /** @type {number} */ (record.revision),
        totalEntries: /** @type {number} */ (record.totalEntries),
        warningCount: /** @type {number} */ (record.warningCount),
    };
}

/**
 * Validates a memory trim report payload returned by `trimMemory`.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {MemoryTrimReport}
 */
export function normalizeMemoryTrimReport(payload, transportKind) {
    const message = "Backend returned an invalid memory trim report payload.";
    const record = requireRecord(payload, message, transportKind);
    if (
        typeof record.clearedWasmModules !== "number" ||
        !Number.isInteger(record.clearedWasmModules) ||
        record.clearedWasmModules < 0 ||
        typeof record.trimmedIndex !== "boolean"
    ) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        clearedWasmModules: record.clearedWasmModules,
        trimmedIndex: record.trimmedIndex,
    };
}

/**
 * Validates native platform OS dialog and opener capabilities returned by `get_platform_capabilities`.
 * @param {unknown} payload Raw deserialized capabilities payload.
 * @param {string} transportKind Origin transport identifier.
 * @returns {PlatformCapabilities}
 */
export function normalizePlatformCapabilities(payload, transportKind) {
    const message = "Backend returned an invalid platform capabilities payload.";
    const record = requireRecord(payload, message, transportKind);
    const valid =
        typeof record.externalOpenSupported === "boolean" &&
        typeof record.fileChooserSupported === "boolean" &&
        typeof record.folderPickerSupported === "boolean" &&
        typeof record.iosArchitectedUntested === "boolean" &&
        typeof record.platform === "string" &&
        record.platform.length > 0 &&
        typeof record.revealInExplorerSupported === "boolean" &&
        (record.vaultWatcherSupported === undefined ||
            typeof record.vaultWatcherSupported === "boolean");
    if (!valid) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        externalOpenSupported: /** @type {boolean} */ (record.externalOpenSupported),
        fileChooserSupported: /** @type {boolean} */ (record.fileChooserSupported),
        folderPickerSupported: /** @type {boolean} */ (record.folderPickerSupported),
        iosArchitectedUntested: /** @type {boolean} */ (record.iosArchitectedUntested),
        platform: /** @type {string} */ (record.platform),
        revealInExplorerSupported: /** @type {boolean} */ (record.revealInExplorerSupported),
        vaultWatcherSupported: Boolean(record.vaultWatcherSupported),
    };
}

/**
 * Validates the runtime status payload shape returned by any backend transport.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {RuntimeStatus}
 */
export function normalizeRuntimeStatus(payload, transportKind) {
    const message = "Backend returned an invalid runtime status payload.";
    const record = requireRecord(payload, message, transportKind);
    const hasValidStrings =
        typeof record.applicationName === "string" &&
        typeof record.coreVersion === "string" &&
        typeof record.health === "string" &&
        typeof record.mode === "string";
    const hasValidVaultPath =
        record.vaultPath === null ||
        record.vaultPath === undefined ||
        typeof record.vaultPath === "string";
    const hasValidExternalPluginsPath =
        record.externalPluginsPath === null ||
        record.externalPluginsPath === undefined ||
        typeof record.externalPluginsPath === "string";

    if (!hasValidStrings || !hasValidVaultPath || !hasValidExternalPluginsPath) {
        throw new TransportError("invalid_response", message, transportKind);
    }

    const resolvedVaultPath = /** @type {string | null} */ (record.vaultPath ?? null);
    const resolvedExternalPluginsPath = /** @type {string | null} */ (
        record.externalPluginsPath ?? null
    );
    const resolvedVaultState =
        typeof record.vaultState === "string" && record.vaultState.length > 0
            ? record.vaultState
            : resolvedVaultPath !== null
              ? "open"
              : "closed";

    const resolvedIndexHealth =
        record.indexHealth === undefined || record.indexHealth === null
            ? null
            : normalizeIndexHealthSnapshot(record.indexHealth, transportKind);
    const resolvedExternalPluginErrors = normalizeExternalPluginLoadErrors(
        record.externalPluginErrors,
        transportKind
    );

    return {
        applicationName: /** @type {string} */ (record.applicationName),
        coreVersion: /** @type {string} */ (record.coreVersion),
        eventSeq: Number.isFinite(record.eventSeq) ? /** @type {number} */ (record.eventSeq) : 0,
        externalPluginErrors: resolvedExternalPluginErrors,
        externalPluginsPath: resolvedExternalPluginsPath,
        health: /** @type {string} */ (record.health),
        indexHealth: resolvedIndexHealth,
        mode: /** @type {string} */ (record.mode),
        vaultEpoch: Number.isFinite(record.vaultEpoch)
            ? /** @type {number} */ (record.vaultEpoch)
            : 0,
        vaultPath: resolvedVaultPath,
        vaultState: resolvedVaultState,
    };
}

/**
 * Validates optional external plugin package load failures attached to a runtime status payload.
 * @param {unknown} rawErrors Optional raw error list.
 * @param {string} transportKind Origin transport identifier.
 * @returns {Array<ExternalPluginLoadError>}
 */
function normalizeExternalPluginLoadErrors(rawErrors, transportKind) {
    if (rawErrors === undefined || rawErrors === null) {
        return [];
    }
    const message = "Backend returned an invalid external plugin error payload.";
    if (!Array.isArray(rawErrors)) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    /** @type {Array<ExternalPluginLoadError>} */
    const normalized = [];
    for (const item of rawErrors) {
        const entry = requireRecord(item, message, transportKind);
        const validPluginId =
            entry.pluginId === undefined ||
            entry.pluginId === null ||
            typeof entry.pluginId === "string";
        const validVersion =
            entry.version === undefined ||
            entry.version === null ||
            typeof entry.version === "string";
        if (
            typeof entry.candidateName !== "string" ||
            typeof entry.errorCode !== "string" ||
            typeof entry.reason !== "string" ||
            !validPluginId ||
            !validVersion
        ) {
            throw new TransportError("invalid_response", message, transportKind);
        }
        normalized.push({
            candidateName: entry.candidateName,
            errorCode: entry.errorCode,
            pluginId: /** @type {string | null} */ (entry.pluginId ?? null),
            reason: entry.reason,
            version: /** @type {string | null} */ (entry.version ?? null),
        });
    }
    return normalized;
}

/**
 * Validates an embedded or standalone server status payload.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {ServerStatus}
 */
export function normalizeServerStatus(payload, transportKind) {
    const message = "Backend returned an invalid server status payload.";
    const record = requireRecord(payload, message, transportKind);
    const valid =
        typeof record.autoStart === "boolean" &&
        typeof record.bindAddress === "string" &&
        typeof record.mcpEnabled === "boolean" &&
        typeof record.mode === "string" &&
        typeof record.state === "string" &&
        (record.listenAddress === null ||
            record.listenAddress === undefined ||
            typeof record.listenAddress === "string") &&
        (record.mcpUrl === null ||
            record.mcpUrl === undefined ||
            typeof record.mcpUrl === "string");
    if (!valid) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        allowRemoteVaultSwitch: Boolean(record.allowRemoteVaultSwitch),
        autoStart: /** @type {boolean} */ (record.autoStart),
        bindAddress: /** @type {string} */ (record.bindAddress),
        listenAddress: /** @type {string | null} */ (record.listenAddress ?? null),
        mcpEnabled: /** @type {boolean} */ (record.mcpEnabled),
        mcpUrl: /** @type {string | null} */ (record.mcpUrl ?? null),
        mode: /** @type {string} */ (record.mode),
        state: /** @type {string} */ (record.state),
    };
}

/**
 * Validates a captured native Stratomicon main-window screenshot PNG payload returned by
 * `capture_window_screenshot`.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {WindowScreenshotCapture}
 */
export function normalizeWindowScreenshot(payload, transportKind) {
    const message = "Backend returned an invalid window screenshot payload.";
    const record = requireRecord(payload, message, transportKind);
    const valid =
        typeof record.pngBase64 === "string" &&
        record.pngBase64.length > 0 &&
        Number.isInteger(record.width) &&
        /** @type {number} */ (record.width) > 0 &&
        Number.isInteger(record.height) &&
        /** @type {number} */ (record.height) > 0 &&
        typeof record.scaleFactor === "number" &&
        Number.isFinite(record.scaleFactor) &&
        record.scaleFactor > 0;
    if (!valid) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        height: /** @type {number} */ (record.height),
        pngBase64: /** @type {string} */ (record.pngBase64),
        scaleFactor: /** @type {number} */ (record.scaleFactor),
        width: /** @type {number} */ (record.width),
    };
}

/**
 * Validates desktop/mobile window frame state returned by `window_get_state`,
 * `window_set_fullscreen`, or `window_toggle_maximize`.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {WindowState}
 */
export function normalizeWindowState(payload, transportKind) {
    const message = "Backend returned an invalid window state payload.";
    const record = requireRecord(payload, message, transportKind);
    const valid =
        typeof record.available === "boolean" &&
        typeof record.decorated === "boolean" &&
        typeof record.frameMode === "string" &&
        (record.fullscreen === undefined || typeof record.fullscreen === "boolean") &&
        typeof record.maximized === "boolean" &&
        typeof record.platform === "string";
    if (!valid) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        available: /** @type {boolean} */ (record.available),
        decorated: /** @type {boolean} */ (record.decorated),
        frameMode: /** @type {string} */ (record.frameMode),
        fullscreen: record.fullscreen === true,
        maximized: /** @type {boolean} */ (record.maximized),
        platform: /** @type {string} */ (record.platform),
    };
}

/**
 * Builds a zeroed `LockStats` fallback when older mocks omit optional read-split aggregates.
 * @returns {LockStats}
 */
function createEmptyLockStats() {
    return {
        avgHoldMs: 0,
        avgWaitMs: 0,
        count: 0,
        maxHoldMs: 0,
        maxWaitMs: 0,
        p50HoldMs: 0,
        p50WaitMs: 0,
        p95HoldMs: 0,
        p95WaitMs: 0,
        p99HoldMs: 0,
        p99WaitMs: 0,
        sampleCount: 0,
        totalHoldMs: 0,
        totalWaitMs: 0,
        waitOver20msCount: 0,
        waitOver20msRatio: 0,
        waitOver5msCount: 0,
        waitOver5msRatio: 0,
    };
}

/**
 * Validates one lock latency aggregate stats record inside a telemetry snapshot.
 * @param {unknown} payload Raw stats object.
 * @param {string} message Failure message.
 * @param {string} transportKind Origin transport identifier.
 * @returns {LockStats}
 */
function normalizeLockStats(payload, message, transportKind) {
    const record = requireRecord(payload, message, transportKind);
    for (const fieldName of LOCK_STAT_NUMERIC_FIELDS) {
        if (!Number.isFinite(record[fieldName])) {
            throw new TransportError("invalid_response", message, transportKind);
        }
    }
    return {
        avgHoldMs: /** @type {number} */ (record.avgHoldMs),
        avgWaitMs: /** @type {number} */ (record.avgWaitMs),
        count: /** @type {number} */ (record.count),
        maxHoldMs: /** @type {number} */ (record.maxHoldMs),
        maxWaitMs: /** @type {number} */ (record.maxWaitMs),
        p50HoldMs: /** @type {number} */ (record.p50HoldMs),
        p50WaitMs: /** @type {number} */ (record.p50WaitMs),
        p95HoldMs: /** @type {number} */ (record.p95HoldMs),
        p95WaitMs: /** @type {number} */ (record.p95WaitMs),
        p99HoldMs: /** @type {number} */ (record.p99HoldMs),
        p99WaitMs: /** @type {number} */ (record.p99WaitMs),
        sampleCount: /** @type {number} */ (record.sampleCount),
        totalHoldMs: /** @type {number} */ (record.totalHoldMs),
        totalWaitMs: /** @type {number} */ (record.totalWaitMs),
        waitOver20msCount: /** @type {number} */ (record.waitOver20msCount),
        waitOver20msRatio: /** @type {number} */ (record.waitOver20msRatio),
        waitOver5msCount: /** @type {number} */ (record.waitOver5msCount),
        waitOver5msRatio: /** @type {number} */ (record.waitOver5msRatio),
    };
}

/**
 * Normalizes one diagnostic log line entry with safe defaults for optional structured fields.
 * @param {Record<string, unknown> | null | undefined} entry Raw line payload.
 * @returns {LogLineEntry}
 */
function normalizeLogLineEntry(entry) {
    /** @type {Record<string, string>} */
    const fields = {};
    if (entry?.fields && typeof entry.fields === "object" && !Array.isArray(entry.fields)) {
        for (const [key, value] of Object.entries(/** @type {Record<string, unknown>} */ (entry.fields))) {
            if (!FORBIDDEN_OBJECT_KEYS.has(key) && typeof value === "string") {
                fields[key] = value;
            }
        }
    }
    const rawSeq = entry?.seq;
    return {
        event: typeof entry?.event === "string" ? entry.event : null,
        fields,
        isHeader: Boolean(entry?.isHeader),
        level: typeof entry?.level === "string" ? entry.level : null,
        message: typeof entry?.message === "string" ? entry.message : null,
        seq: typeof rawSeq === "number" && Number.isFinite(rawSeq) ? rawSeq : 0,
        sourceLabel: typeof entry?.sourceLabel === "string" ? entry.sourceLabel : null,
        text: typeof entry?.text === "string" ? entry.text : "",
        timestampUtc: typeof entry?.timestampUtc === "string" ? entry.timestampUtc : null,
    };
}

/**
 * Normalizes the per-plugin rate-limited drop map while filtering prototype keys.
 * @param {unknown} rawMap Raw rate-limited plugins object.
 * @returns {Record<string, number>}
 */
function normalizeRateLimitedPluginsMap(rawMap) {
    /** @type {Record<string, number>} */
    const cleaned = {};
    if (typeof rawMap !== "object" || rawMap === null || Array.isArray(rawMap)) {
        return cleaned;
    }
    for (const [pluginId, count] of Object.entries(rawMap)) {
        if (!FORBIDDEN_OBJECT_KEYS.has(pluginId) && Number.isFinite(count) && count >= 0) {
            cleaned[pluginId] = /** @type {number} */ (count);
        }
    }
    return cleaned;
}
