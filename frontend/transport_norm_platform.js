// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Wire DTO normalizers for plugins, `config.nom`, diagnostic logs, reactive core events,
 * runtime and server status, desktop window state, platform capabilities, and workspace state.
 */

import {
    TransportError,
    requireArray,
    requirePlainObject,
    requireRecord,
} from "./transport_errors.js";
import { normalizeIndexHealthSnapshot } from "./transport_norm_nom.js";

const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const HOST_PRIVILEGED_PERMISSIONS = new Set([
    "os:launch",
    "system_fs:read",
    "system_fs:trash",
    "system_fs:write",
]);
const VALID_CODE_AUDITABILITIES = new Set([
    "declarative_data",
    "inspectable_script",
    "mixed_script_and_opaque_wasm",
    "opaque_binary",
]);
const VALID_EXECUTION_MODELS = new Set([
    "core_integrated",
    "declarative_only",
    "isolated_iframe_context",
    "wasm_sandbox",
]);
const VALID_ISOLATION_LEVELS = new Set([
    "data_model_only",
    "iframe_sandbox",
    "none",
    "wasm_sandbox",
]);
const VALID_TRUST_REQUIREMENTS = new Set([
    "built_in_trusted",
    "explicit_user_trust",
    "explicit_wasm_opt_in",
    "minimal_data_only",
]);

/**
 * Validates a `config.nom` snapshot payload returned by any backend transport.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {ConfigSnapshot}
 */
export function normalizeConfigSnapshot(payload, transportKind) {
    const message = "Backend returned an invalid configuration payload.";
    const record = requireRecord(payload, message, transportKind);
    const hasValidObjects =
        typeof record.modules === "object" &&
        record.modules !== null &&
        !Array.isArray(record.modules) &&
        typeof record.plugins === "object" &&
        record.plugins !== null &&
        !Array.isArray(record.plugins) &&
        typeof record.rawNom === "string";
    const hasValidPath =
        record.configPath === null ||
        record.configPath === undefined ||
        typeof record.configPath === "string";
    if (!hasValidObjects || !hasValidPath) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        configPath: /** @type {string | null} */ (record.configPath ?? null),
        modules: /** @type {Record<string, Record<string, ConfigValue>>} */ (record.modules),
        plugins: /** @type {Record<string, Record<string, ConfigValue>>} */ (record.plugins),
        rawNom: /** @type {string} */ (record.rawNom),
    };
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
        const opRecord = requireRecord(entry, message, transportKind);
        if (typeof opRecord.operation !== "string" || typeof opRecord.accessKind !== "string") {
            throw new TransportError("invalid_response", message, transportKind);
        }
        return {
            ...normalizeLockStats(opRecord, message, transportKind),
            accessKind: opRecord.accessKind,
            operation: opRecord.operation,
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

    return {
        activeFileName: /** @type {string} */ (record.activeFileName),
        activeFilePath: /** @type {string | null} */ (record.activeFilePath ?? null),
        bufferBytes: Number.isFinite(record.bufferBytes)
            ? /** @type {number} */ (record.bufferBytes)
            : 0,
        crashCount: Number.isFinite(record.crashCount)
            ? /** @type {number} */ (record.crashCount)
            : 0,
        droppedRateLimitedCount: Number.isFinite(record.droppedRateLimitedCount)
            ? /** @type {number} */ (record.droppedRateLimitedCount)
            : 0,
        enabled: /** @type {boolean} */ (record.enabled),
        errorCount: /** @type {number} */ (record.errorCount),
        headerSummary: /** @type {string} */ (record.headerSummary),
        includePlugins: /** @type {boolean} */ (record.includePlugins),
        latestSeq: Number.isFinite(record.latestSeq) ? /** @type {number} */ (record.latestSeq) : 0,
        lines,
        maxFileBytes: Number.isFinite(record.maxFileBytes)
            ? /** @type {number} */ (record.maxFileBytes)
            : 2 * 1024 * 1024,
        maxLines: Number.isFinite(record.maxLines) ? /** @type {number} */ (record.maxLines) : 5000,
        metadata: /** @type {LogMetadata} */ (record.metadata),
        minimumLevel: /** @type {string} */ (record.minimumLevel),
        pluginSources: /** @type {Array<string>} */ (
            rawPluginSources.filter((entry) => typeof entry === "string")
        ),
        prunedCount: Number.isFinite(record.prunedCount)
            ? /** @type {number} */ (record.prunedCount)
            : 0,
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
        typeof record.revealInExplorerSupported === "boolean";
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
    };
}

/**
 * Validates one plugin descriptor returned by `listPlugins` or `setPluginWasmApproval`.
 * @param {unknown} payload Raw deserialized descriptor.
 * @param {string} transportKind Origin transport identifier.
 * @returns {PluginDescriptor}
 */
export function normalizePluginDescriptor(payload, transportKind) {
    const message = "Backend returned an invalid plugin descriptor.";
    const record = requireRecord(payload, message, transportKind);
    const valid =
        typeof record.id === "string" &&
        typeof record.name === "string" &&
        typeof record.origin === "string" &&
        typeof record.riskLevel === "string" &&
        typeof record.status === "string";
    if (!valid) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    const wasmMode = resolveNormalizedWasmMode(record);
    const enabled =
        typeof record.enabled === "boolean" ? record.enabled : record.status !== "disabled";
    const active = resolveNormalizedPluginActive(record, enabled, wasmMode);
    const wasmApproved =
        typeof record.wasmApproved === "boolean"
            ? record.wasmApproved
            : Boolean(record.wasmDeclared) &&
              (record.origin === "core" || Boolean(record.wasmEnabled));
    const trustProfile = resolveNormalizedPluginTrustProfile(record, wasmMode);
    return /** @type {PluginDescriptor} */ ({
        ...record,
        active,
        approvedHostPermissions: Array.isArray(record.approvedHostPermissions)
            ? record.approvedHostPermissions.filter((entry) => typeof entry === "string")
            : [],
        blockHandlers: Array.isArray(record.blockHandlers) ? record.blockHandlers : [],
        codeAuditability: trustProfile.codeAuditability,
        configModules: Array.isArray(record.configModules)
            ? record.configModules.filter((entry) => typeof entry === "string")
            : [],
        declarativeViewDiagnostics: Array.isArray(record.declarativeViewDiagnostics)
            ? record.declarativeViewDiagnostics
            : [],
        declarativeViews: Array.isArray(record.declarativeViews) ? record.declarativeViews : [],
        enabled,
        entityHandlers: Array.isArray(record.entityHandlers) ? record.entityHandlers : [],
        executionModel: trustProfile.executionModel,
        hostPermissionsDeclared: Array.isArray(record.hostPermissionsDeclared)
            ? record.hostPermissionsDeclared.filter((entry) => typeof entry === "string")
            : [],
        id: String(record.id),
        isolationLevel: trustProfile.isolationLevel,
        name: String(record.name),
        origin: String(record.origin),
        required: Boolean(record.required),
        riskLevel: String(record.riskLevel),
        status: String(record.status),
        trustRequirement: trustProfile.trustRequirement,
        uiSlots: Array.isArray(record.uiSlots)
            ? record.uiSlots.map((slot) => normalizeUiSlotSpec(slot)).filter(Boolean)
            : [],
        vaultSeeds: Array.isArray(record.vaultSeeds) ? record.vaultSeeds : [],
        views: Array.isArray(record.views) ? record.views : [],
        wasmApproved,
        wasmMode,
    });
}

/**
 * Validates an array of plugin descriptors.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {Array<PluginDescriptor>}
 */
export function normalizePluginList(payload, transportKind) {
    const entries = requireArray(payload, "Backend returned an invalid plugin list.", transportKind);
    return entries.map((entry) => normalizePluginDescriptor(entry, transportKind));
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

    return {
        applicationName: /** @type {string} */ (record.applicationName),
        coreVersion: /** @type {string} */ (record.coreVersion),
        eventSeq: Number.isFinite(record.eventSeq) ? /** @type {number} */ (record.eventSeq) : 0,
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
 * Validates desktop/mobile window frame state returned by `window_get_state` or `window_toggle_maximize`.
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
        typeof record.maximized === "boolean" &&
        typeof record.platform === "string";
    if (!valid) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        available: /** @type {boolean} */ (record.available),
        decorated: /** @type {boolean} */ (record.decorated),
        frameMode: /** @type {string} */ (record.frameMode),
        maximized: /** @type {boolean} */ (record.maximized),
        platform: /** @type {string} */ (record.platform),
    };
}

/**
 * Validates one optional versioned Shell or plugin workspace state entry returned by backend transports.
 * @param {unknown} payload Raw deserialized entry or `null`/`undefined`.
 * @param {string} transportKind Origin transport identifier.
 * @returns {WorkspaceStateEntry | null}
 */
export function normalizeWorkspaceStateEntry(payload, transportKind) {
    if (payload === null || payload === undefined) {
        return null;
    }
    const message = "Backend returned an invalid workspace state entry.";
    const record = requirePlainObject(payload, message, transportKind);
    if (
        !Number.isInteger(record.version) ||
        /** @type {number} */ (record.version) < 1 ||
        !Object.hasOwn(record, "data") ||
        (record.updatedUtc !== undefined &&
            record.updatedUtc !== null &&
            typeof record.updatedUtc !== "string")
    ) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        data: record.data,
        updatedUtc: /** @type {string | null} */ (record.updatedUtc ?? null),
        version: /** @type {number} */ (record.version),
    };
}

/**
 * Validates a boolean mutation acknowledgment returned by workspace state save/clear endpoints.
 * @param {unknown} payload Raw deserialized mutation payload.
 * @param {string} transportKind Origin transport identifier.
 * @returns {WorkspaceStateMutation}
 */
export function normalizeWorkspaceStateMutation(payload, transportKind) {
    const message = "Backend returned an invalid workspace state mutation response.";
    const record = requirePlainObject(payload, message, transportKind);
    if (typeof record.saved !== "boolean") {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return { saved: record.saved };
}

/**
 * Validates the active vault's complete workspace state snapshot returned by `getWorkspaceState`.
 * @param {unknown} payload Raw deserialized snapshot payload.
 * @param {string} transportKind Origin transport identifier.
 * @returns {WorkspaceStateSnapshot}
 */
export function normalizeWorkspaceStateSnapshot(payload, transportKind) {
    const message = "Backend returned an invalid workspace state snapshot.";
    const record = requirePlainObject(payload, message, transportKind);
    const hasValidMeta =
        typeof record.enabled === "boolean" &&
        Number.isFinite(record.vaultEpoch) &&
        (record.vaultId === null ||
            record.vaultId === undefined ||
            typeof record.vaultId === "string") &&
        typeof record.plugins === "object" &&
        record.plugins !== null &&
        !Array.isArray(record.plugins);
    if (!hasValidMeta) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    /** @type {Record<string, WorkspaceStateEntry>} */
    const plugins = Object.create(null);
    for (const [pluginId, rawEntry] of Object.entries(
        /** @type {Record<string, unknown>} */ (record.plugins)
    )) {
        if (FORBIDDEN_OBJECT_KEYS.has(pluginId)) {
            continue;
        }
        const normalizedEntry = normalizeWorkspaceStateEntry(rawEntry, transportKind);
        if (normalizedEntry !== null) {
            plugins[pluginId] = normalizedEntry;
        }
    }
    return {
        enabled: /** @type {boolean} */ (record.enabled),
        plugins,
        shell: normalizeWorkspaceStateEntry(record.shell, transportKind),
        vaultEpoch: /** @type {number} */ (record.vaultEpoch),
        vaultId: /** @type {string | null} */ (record.vaultId ?? null),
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
    return {
        event: typeof entry?.event === "string" ? entry.event : null,
        fields,
        isHeader: Boolean(entry?.isHeader),
        level: typeof entry?.level === "string" ? entry.level : null,
        message: typeof entry?.message === "string" ? entry.message : null,
        seq: Number.isFinite(entry?.seq) ? /** @type {number} */ (entry.seq) : 0,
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

/**
 * Validates one lock latency aggregate stats record inside a telemetry snapshot.
 * @param {unknown} payload Raw stats object.
 * @param {string} message Failure message.
 * @param {string} transportKind Origin transport identifier.
 * @returns {LockStats}
 */
function normalizeLockStats(payload, message, transportKind) {
    const record = requireRecord(payload, message, transportKind);
    const numericFields = [
        "avgHoldMs",
        "avgWaitMs",
        "count",
        "maxHoldMs",
        "maxWaitMs",
        "p50HoldMs",
        "p50WaitMs",
        "p95HoldMs",
        "p95WaitMs",
        "p99HoldMs",
        "p99WaitMs",
        "sampleCount",
        "totalHoldMs",
        "totalWaitMs",
        "waitOver20msCount",
        "waitOver20msRatio",
        "waitOver5msCount",
        "waitOver5msRatio",
    ];
    for (const fieldName of numericFields) {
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
 * Computes the normalized `active` boolean for a plugin descriptor.
 * @param {Record<string, unknown>} record Raw descriptor record.
 * @param {boolean} enabled Effective plugin enablement state.
 * @param {string} wasmMode Normalized WASM execution mode.
 * @returns {boolean}
 */
function resolveNormalizedPluginActive(record, enabled, wasmMode) {
    if (typeof record.active === "boolean") {
        return record.active;
    }
    return (
        enabled &&
        record.status !== "disabled" &&
        record.status !== "disabled_by_external_policy" &&
        record.status !== "disabled_by_wasm" &&
        !(record.status === "pending_wasm_approval" && wasmMode === "required")
    );
}

/**
 * Resolves normalized execution model, technical isolation, code auditability, and trust
 * requirement fields for a plugin descriptor with deterministic fallbacks for partial fixtures.
 * @param {Record<string, unknown>} record Raw descriptor record.
 * @param {string} wasmMode Normalized WASM execution mode.
 * @returns {{ codeAuditability: string, executionModel: string, isolationLevel: string, trustRequirement: string }}
 */
function resolveNormalizedPluginTrustProfile(record, wasmMode) {
    const hasUiScript = Boolean(
        record.ui ||
            (Array.isArray(record.uiSlots) && record.uiSlots.length > 0) ||
            (Array.isArray(record.entityHandlers) && record.entityHandlers.length > 0) ||
            (Array.isArray(record.blockHandlers) && record.blockHandlers.length > 0)
    );
    const hasWasm = Boolean(record.wasmDeclared) || wasmMode !== "none";
    const hasHostAccess =
        Array.isArray(record.permissions) &&
        record.permissions.some(
            (permission) =>
                typeof permission === "string" && HOST_PRIVILEGED_PERMISSIONS.has(permission)
        );
    const isCore = record.origin === "core";

    const executionModel =
        typeof record.executionModel === "string" &&
        VALID_EXECUTION_MODELS.has(record.executionModel)
            ? record.executionModel
            : isCore
              ? "core_integrated"
              : hasUiScript
                ? "isolated_iframe_context"
                : hasWasm
                  ? "wasm_sandbox"
                  : "declarative_only";

    const isolationLevel =
        typeof record.isolationLevel === "string" &&
        VALID_ISOLATION_LEVELS.has(record.isolationLevel)
            ? record.isolationLevel
            : executionModel === "core_integrated"
              ? "none"
              : executionModel === "declarative_only"
                ? "data_model_only"
                : executionModel === "wasm_sandbox"
                  ? "wasm_sandbox"
                  : "iframe_sandbox";

    const codeAuditability =
        typeof record.codeAuditability === "string" &&
        VALID_CODE_AUDITABILITIES.has(record.codeAuditability)
            ? record.codeAuditability
            : hasUiScript && hasWasm
              ? "mixed_script_and_opaque_wasm"
              : hasWasm
                ? "opaque_binary"
                : hasUiScript
                  ? "inspectable_script"
                  : "declarative_data";

    const trustRequirement =
        typeof record.trustRequirement === "string" &&
        VALID_TRUST_REQUIREMENTS.has(record.trustRequirement)
            ? record.trustRequirement
            : isCore
              ? "built_in_trusted"
              : hasUiScript || hasHostAccess
                ? "explicit_user_trust"
                : hasWasm
                  ? "explicit_wasm_opt_in"
                  : "minimal_data_only";

    return { codeAuditability, executionModel, isolationLevel, trustRequirement };
}

/**
 * Resolves the normalized `wasmMode` token for a plugin descriptor.
 * @param {Record<string, unknown>} record Raw descriptor record.
 * @returns {string}
 */
function resolveNormalizedWasmMode(record) {
    if (
        record.wasmMode === "optional" ||
        record.wasmMode === "required" ||
        record.wasmMode === "none"
    ) {
        return record.wasmMode;
    }
    return record.wasmDeclared ? "optional" : "none";
}

/**
 * Normalizes one `STRAT-PLUGIN 0.4.0` declarative `ui_slot` descriptor.
 * @param {unknown} rawSlot Raw slot payload.
 * @returns {UiSlotSpec | null}
 */
function normalizeUiSlotSpec(rawSlot) {
    if (!rawSlot || typeof rawSlot !== "object" || Array.isArray(rawSlot)) {
        return null;
    }
    const slot = /** @type {Record<string, unknown>} */ (rawSlot);
    if (typeof slot.id !== "string" || typeof slot.region !== "string") {
        return null;
    }
    const placement =
        slot.placement === "bottom" || slot.placement === "none" || slot.placement === "top"
            ? slot.placement
            : slot.region === "window" || slot.region === "ribbon_action"
              ? "top"
              : null;
    const windowMode =
        slot.windowMode === "single" || slot.windowMode === "multi"
            ? slot.windowMode
            : slot.region === "window"
              ? "multi"
              : null;
    return {
        capabilities: Array.isArray(slot.capabilities)
            ? slot.capabilities.filter((entry) => typeof entry === "string")
            : [],
        default: Boolean(slot.default),
        icon: typeof slot.icon === "string" && slot.icon.length > 0 ? slot.icon : null,
        id: slot.id,
        minHeight:
            typeof slot.minHeight === "number" && Number.isFinite(slot.minHeight)
                ? slot.minHeight
                : null,
        minWidth:
            typeof slot.minWidth === "number" && Number.isFinite(slot.minWidth)
                ? slot.minWidth
                : null,
        order: typeof slot.order === "number" && Number.isFinite(slot.order) ? slot.order : 100,
        placement,
        region: slot.region,
        tagName: typeof slot.tagName === "string" && slot.tagName.length > 0 ? slot.tagName : null,
        title: typeof slot.title === "string" && slot.title.length > 0 ? slot.title : slot.id,
        windowMode,
    };
}
