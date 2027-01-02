// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * HTTP and SSE frontend-to-core transport adapter for embedded or standalone `stratomicon-server`.
 */

import {
    TransportError,
    assertValidExternalHttpUrl,
    assertValidLocalPathInput,
    dispatchTransportCall,
    normalizeBaseUrl,
    normalizeTimeoutMs,
    normalizeTransportError,
} from "./errors.js";
import { subscribeHttpCoreEvents } from "./http_sse.js";
import {
    assertValidClipboardFilePaths,
    assertValidClipboardText,
    bindSharedRpcMethods,
    fetchBoundedByteRange,
    resolvePluginAssetUrl,
    resolveVaultFileUrl,
    resolveVaultThumbnailUrl,
} from "./shared.js";

const BINARY_UPLOAD_DEFAULT_TIMEOUT_MS = 30_000;
const BROWSER_PLATFORM_CAPABILITIES = Object.freeze({
    externalOpenSupported: false,
    fileChooserSupported: false,
    folderPickerSupported: false,
    iosArchitectedUntested: true,
    platform: "browser",
    revealInExplorerSupported: false,
    vaultWatcherSupported: false,
});
const BROWSER_SYSTEM_FS_CAPABILITIES = Object.freeze({
    canChmod: false,
    canCompress: false,
    canCreateSymlink: false,
    canDiskSpace: false,
    canEject: false,
    canExtract: false,
    canMountDevice: false,
    canOpenTerminal: false,
    canOpenWith: false,
    canRead: false,
    canReadDevices: false,
    canRecents: false,
    canSetDefaultApp: false,
    canTrash: false,
    canUnmount: false,
    canWatch: false,
    canWatchDevices: false,
    canWrite: false,
    pathSeparator: "/",
    platform: "browser",
});
const BROWSER_WINDOW_STATE = Object.freeze({
    available: false,
    decorated: true,
    frameMode: "native",
    fullscreen: false,
    maximized: false,
    platform: "browser",
});
const MAX_HTTP_KEEPALIVE_BODY_BYTES = 60_000;
const SLOW_HTTP_REQUEST_THRESHOLD_MS = 50;
const STATIC_ENTITY_ROUTE_SEGMENTS = new Set([
    "blocks",
    "create",
    "delete",
    "fields",
    "graph",
    "list",
    "move",
    "page",
    "save",
    "save-raw",
    "save-raw-file",
    "validate-raw",
]);
const UTF8_ENCODER = new TextEncoder();

/**
 * Creates an HTTP transport adapter compatible with the core runtime, vault, and plugin contract.
 * @param {{ baseUrl: string, fetchImpl?: typeof fetch, globalObject?: StratomiconGlobalObject, timeoutMs?: number }} configuration Adapter configuration.
 * @returns {StratomiconTransport}
 */
export function createHttpTransport(configuration) {
    const normalizedBaseUrl = normalizeBaseUrl(configuration?.baseUrl);
    const timeoutMs = normalizeTimeoutMs(configuration?.timeoutMs);
    const globalObject = configuration?.globalObject ?? globalThis;
    const rawFetchFunction = configuration?.fetchImpl ?? globalThis.fetch;
    if (typeof rawFetchFunction !== "function") {
        throw new TransportError(
            "fetch_unavailable",
            "HTTP fetch implementation is unavailable.",
            "http"
        );
    }
    const fetchFunction =
        configuration?.fetchImpl === undefined
            ? rawFetchFunction.bind(globalThis)
            : rawFetchFunction;

    const hasExplicitTimeout = configuration?.timeoutMs !== undefined;
    /** @type {TransportPerfTraceObserver | null} */
    let perfTraceObserver = null;
    /**
     * @param {string} method
     * @param {string} routePath
     * @param {object} [body]
     * @param {{ keepalive?: boolean, minTimeoutMs?: number } | null} [requestOptions]
     * @returns {Promise<unknown>}
     */
    const sendJson = (method, routePath, body, requestOptions = null) => {
        const shouldTrace =
            perfTraceObserver !== null &&
            !routePath.startsWith("/api/logs/") &&
            perfTraceObserver.isEnabled();
        const startMs = shouldTrace ? readTransportNowMs() : 0;
        const promise = requestHttpJson({
            body,
            fetchFunction,
            keepalive: Boolean(requestOptions?.keepalive),
            method,
            timeoutMs:
                !hasExplicitTimeout && typeof requestOptions?.minTimeoutMs === "number"
                    ? Math.max(timeoutMs, requestOptions.minTimeoutMs)
                    : timeoutMs,
            url: `${normalizedBaseUrl}${routePath}`,
        });
        if (!shouldTrace) {
            return promise;
        }
        const observer = perfTraceObserver;
        const reportDuration = (ok) => {
            if (!observer || !observer.isEnabled()) {
                return;
            }
            const durationMs =
                Math.max(0, Math.round((readTransportNowMs() - startMs) * 100) / 100);
            if (durationMs < SLOW_HTTP_REQUEST_THRESHOLD_MS) {
                return;
            }
            try {
                observer.onSlowRequest({
                    durationMs,
                    method,
                    ok,
                    target: sanitizeHttpPerfRoute(routePath),
                    transport: "http",
                });
            } catch {
                // Isolate perf observer errors from transport calls.
            }
        };
        return promise.then(
            (value) => {
                reportDuration(true);
                return value;
            },
            (error) => {
                reportDuration(false);
                throw error;
            }
        );
    };

    const sharedMethods = bindSharedRpcMethods("http", createHttpCoreExecutors(sendJson));

    /** @type {StratomiconTransport} */
    const adapter = /** @type {StratomiconTransport} */ ({
        ...sharedMethods,
        call(command, argumentsObject = {}) {
            return dispatchTransportCall(adapter, command, argumentsObject, "http");
        },
        async closeWindow() {
            return null;
        },
        async getPlatformCapabilities() {
            return { ...BROWSER_PLATFORM_CAPABILITIES };
        },
        async getWindowState() {
            return { ...BROWSER_WINDOW_STATE };
        },
        kind: "http",
        async minimizeWindow() {
            return null;
        },
        async openExternalUrl(url) {
            const safeUrl = assertValidExternalHttpUrl(url, "http");
            const openWindow = globalObject?.open;
            if (typeof openWindow !== "function") {
                throw new TransportError(
                    "external_open_unsupported",
                    "Opening web URLs externally is unavailable in this environment.",
                    "http"
                );
            }
            openWindow.call(globalObject, safeUrl, "_blank", "noopener,noreferrer");
            return null;
        },
        async openLocalPathInFileManager(path) {
            assertValidLocalPathInput(path, "http");
            throw new TransportError(
                "external_open_unsupported",
                "Revealing local paths in the OS file manager is not supported in browser mode.",
                "http"
            );
        },
        async pickFile() {
            return null;
        },
        async pickFiles() {
            return [];
        },
        async pickFolder() {
            return null;
        },
        async pluginImportVaultFile() {
            throw new TransportError(
                "external_open_unsupported",
                "Importing host filesystem paths is not supported in browser mode.",
                "http"
            );
        },
        async pluginSystemFsGetCapabilities() {
            return { ...BROWSER_SYSTEM_FS_CAPABILITIES };
        },
        async readClipboardFingerprint() {
            return null;
        },
        async readClipboardSnapshot() {
            return null;
        },
        readVaultFileRange(relativePath, start, end, rangeOptions = null) {
            const url = resolveVaultFileUrl(`${normalizedBaseUrl}/api/files/raw`, relativePath);
            return fetchBoundedByteRange({
                end,
                fetchFunction,
                signal: rangeOptions?.signal ?? null,
                start,
                timeoutMs,
                url,
            });
        },
        resolvePluginAssetUrl(pluginId, assetPath) {
            return resolvePluginAssetUrl(
                `${normalizedBaseUrl}/api/plugins`,
                "/assets",
                pluginId,
                assetPath,
                "http"
            );
        },
        resolveVaultFileUrl(relativePath) {
            return resolveVaultFileUrl(`${normalizedBaseUrl}/api/files/raw`, relativePath);
        },
        resolveVaultMediaUrl(relativePath) {
            return resolveVaultFileUrl(`${normalizedBaseUrl}/api/files/raw`, relativePath);
        },
        resolveVaultThumbnailUrl(bucket, relativePath) {
            return resolveVaultThumbnailUrl(
                `${normalizedBaseUrl}/api/thumbnails/vault`,
                bucket,
                relativePath
            );
        },
        async clearOsMediaSession() {
            return null;
        },
        async saveFile() {
            return null;
        },
        setPerfTraceObserver(observer) {
            perfTraceObserver =
                observer &&
                typeof observer.isEnabled === "function" &&
                typeof observer.onSlowRequest === "function"
                    ? observer
                    : null;
        },
        async setWindowFullscreen() {
            return { ...BROWSER_WINDOW_STATE };
        },
        async startWindowDragging() {
            return null;
        },
        subscribeEvents(handler, subscribeOptions = {}) {
            const extendedOptions =
                /** @type {SubscribeCoreEventsOptions & { initialVaultEpoch?: number, onDiagnostic?: (diagnostic: { eventName: string, fields: Record<string, boolean | number | string>, level: "debug" | "error" | "info" | "warn", message: string | null }) => void }} */ (
                    subscribeOptions ?? {}
                );
            return subscribeHttpCoreEvents({
                baseUrl: normalizedBaseUrl,
                fetchFunction,
                handler,
                options: {
                    initialVaultEpoch: extendedOptions.initialVaultEpoch,
                    onConnectionStateChange: extendedOptions.onConnectionStateChange,
                    onDiagnostic: extendedOptions.onDiagnostic,
                    retryDelayMs: extendedOptions.retryDelayMs,
                    since: extendedOptions.since,
                },
            });
        },
        subscribeExternalFileDrop() {
            return () => {};
        },
        subscribeOsMediaSessionCommand() {
            return () => {};
        },
        subscribeSystemFsJobProgress() {
            return () => {};
        },
        subscribeWindowCloseRequested() {
            return () => {};
        },
        subscribeWindowStateChanged() {
            return () => {};
        },
        async toggleMaximizeWindow() {
            return { ...BROWSER_WINDOW_STATE };
        },
        async updateOsMediaSession() {
            return null;
        },
        async writeClipboardFiles(paths) {
            assertValidClipboardFilePaths(paths, "http");
            return false;
        },
        async writeClipboardText(text) {
            assertValidClipboardText(text, "http");
            return false;
        },
    });

    return Object.freeze(adapter);
}

/**
 * Maps every shared RPC method name onto its HTTP JSON endpoint invocation.
 * @param {(method: string, routePath: string, body?: object, requestOptions?: { keepalive?: boolean, minTimeoutMs?: number } | null) => Promise<unknown>} sendJson Bound JSON request helper.
 * @returns {Record<string, (args: any, requestOptions: { keepalive?: boolean } | null) => Promise<unknown>>}
 */
function createHttpCoreExecutors(sendJson) {
    return {
        appendBlock: (args) => sendJson("POST", "/api/entities/blocks/append", args),
        batchUpdateVaultFileTags: (args) => sendJson("POST", "/api/files/tags/batch-update", args),
        beginChangeGroup: (args) => sendJson("POST", "/api/change-groups/begin", args),
        cancelChangeGroup: (args) => sendJson("POST", "/api/change-groups/cancel", args),
        clearCache: (args) => sendJson("POST", "/api/cache/clear", args),
        clearLogs: () => sendJson("POST", "/api/logs/clear", {}),
        clearThumbnailCache: () => sendJson("POST", "/api/thumbnails/clear", {}),
        clearWorkspaceState: () => sendJson("POST", "/api/workspace-state/clear", {}),
        closeVault: () => sendJson("POST", "/api/vault/close", {}),
        configureWebdavSync: (args) => sendJson("POST", "/api/sync/webdav/config/set", args),
        copyFolder: (args) => sendJson("POST", "/api/folders/copy", args),
        copyVaultFile: (args) => sendJson("POST", "/api/files/copy", args),
        createBinaryVaultFile: (args) =>
            sendJson("POST", "/api/files/create-binary", args, {
                minTimeoutMs: BINARY_UPLOAD_DEFAULT_TIMEOUT_MS,
            }),
        createEntity: (args) => sendJson("POST", "/api/entities/create", args),
        createFolder: (args) => sendJson("POST", "/api/folders/create", args),
        createRawTextFile: (args) => sendJson("POST", "/api/files/create-raw-text", args),
        createVault: (args) => sendJson("POST", "/api/vaults/create", args),
        deleteBlock: (args) => sendJson("POST", "/api/entities/blocks/delete", args),
        deleteEntity: (args) => sendJson("POST", "/api/entities/delete", args),
        deleteFolder: (args) => sendJson("POST", "/api/folders/delete", args),
        deleteVaultFile: (args) => sendJson("POST", "/api/files/delete", args),
        finishChangeGroup: (args) => sendJson("POST", "/api/change-groups/finish", args),
        getActiveSchema: () => sendJson("GET", "/api/schema"),
        getCacheStats: () => sendJson("GET", "/api/cache/stats"),
        getChangeGroup: (args) => sendJson("POST", "/api/change-groups/get", args),
        getEntity: (args) =>
            sendJson("GET", `/api/entities/${encodeURIComponent(String(args.entityId ?? ""))}`),
        getHistorySnapshot: (args) => sendJson("POST", "/api/history/snapshot", args),
        getIndexHealth: () => sendJson("GET", "/api/index/health"),
        getLinkGraph: (args) => sendJson("POST", "/api/entities/graph", args),
        getLockTelemetry: () => sendJson("GET", "/api/diagnostics/lock-telemetry"),
        getLogs: () => sendJson("GET", "/api/logs"),
        getRuntimeStatus: () => sendJson("GET", "/api/runtime/status"),
        getServerStatus: () => sendJson("GET", "/api/server/status"),
        getSettings: () => sendJson("GET", "/api/settings"),
        getSyncConflict: (args) => sendJson("POST", "/api/sync/conflicts/get", args),
        getSyncRulesFor: (args) => sendJson("POST", "/api/plugins/sync-rules", args),
        getSyncStatus: () => sendJson("GET", "/api/sync/status"),
        getThumbnailCacheStats: () => sendJson("GET", "/api/thumbnails/stats"),
        getVaultFileTags: (args) => sendJson("POST", "/api/files/tags/get", args),
        getVaultSnapshot: () => sendJson("GET", "/api/vault/snapshot"),
        getVaultThumbnail: (args) => sendJson("POST", "/api/thumbnails/vault", args),
        getWebdavSyncConfig: () => sendJson("GET", "/api/sync/webdav/config"),
        getWorkspaceState: () => sendJson("GET", "/api/workspace-state"),
        insertBlockAfter: (args) => sendJson("POST", "/api/entities/blocks/insert-after", args),
        inspectVaultFilePreview: (args) => sendJson("POST", "/api/previews/vault", args),
        invokePluginCommand: (args) => sendJson("POST", "/api/plugins/invoke", args),
        listDocumentHistory: (args) => sendJson("POST", "/api/history/list", args),
        listEntities: (args) => sendJson("POST", "/api/entities/list", args),
        listEntitiesPage: (args) => sendJson("POST", "/api/entities/page", args),
        listFileHandlers: () => sendJson("GET", "/api/file-handlers"),
        listFolders: () => sendJson("GET", "/api/folders"),
        listLinkHandlers: () => sendJson("GET", "/api/link-handlers"),
        listPlugins: () => sendJson("GET", "/api/plugins"),
        listSyncConflicts: () => sendJson("GET", "/api/sync/conflicts"),
        listVaultFileTags: (args) => sendJson("POST", "/api/files/tags/list", args),
        listVaultFiles: () => sendJson("GET", "/api/files"),
        listVaultFilesPage: (args) => sendJson("POST", "/api/files/page", args),
        listVaults: () => sendJson("GET", "/api/vaults"),
        logEvent: (args) => sendJson("POST", "/api/logs/event", args),
        moveBlock: (args) => sendJson("POST", "/api/entities/blocks/move", args),
        moveEntity: (args) => sendJson("POST", "/api/entities/move", args),
        moveFolder: (args) => sendJson("POST", "/api/folders/move", args),
        moveVault: (args) => sendJson("POST", "/api/vaults/move", args),
        moveVaultFile: (args) => sendJson("POST", "/api/files/move", args),
        openFileExternally: (args) => sendJson("POST", "/api/files/open-externally", args),
        openVault: (args) => sendJson("POST", "/api/vault/open", args),
        openVaultFile: (args) => sendJson("POST", "/api/files/open", args),
        pluginBatchUpdateVaultFileTags: (args) =>
            sendJson("POST", "/api/plugins/files/tags/batch-update", args),
        pluginCacheClear: (args) => sendJson("POST", "/api/plugins/cache/clear", args),
        pluginCacheDelete: (args) => sendJson("POST", "/api/plugins/cache/delete", args),
        pluginCacheGet: (args) => sendJson("POST", "/api/plugins/cache/get", args),
        pluginCacheList: (args) => sendJson("POST", "/api/plugins/cache/list", args),
        pluginCachePut: (args) =>
            sendJson("POST", "/api/plugins/cache/put", args, {
                minTimeoutMs: BINARY_UPLOAD_DEFAULT_TIMEOUT_MS,
            }),
        pluginCacheStats: (args) => sendJson("POST", "/api/plugins/cache/stats", args),
        pluginClearLogs: (args) => sendJson("POST", "/api/plugins/logs/clear", args),
        pluginClearWorkspaceState: (args) =>
            sendJson("POST", "/api/plugins/workspace-state/clear", args),
        pluginCopyFolder: (args) => sendJson("POST", "/api/plugins/folders/copy", args),
        pluginCopyVaultFile: (args) => sendJson("POST", "/api/plugins/files/copy", args),
        pluginCreateBinaryVaultFile: (args) =>
            sendJson("POST", "/api/plugins/files/create-binary", args, {
                minTimeoutMs: BINARY_UPLOAD_DEFAULT_TIMEOUT_MS,
            }),
        pluginCreateRawTextFile: (args) =>
            sendJson("POST", "/api/plugins/files/create-raw-text", args),
        pluginDeleteFolder: (args) => sendJson("POST", "/api/plugins/folders/delete", args),
        pluginDeleteVaultFile: (args) => sendJson("POST", "/api/plugins/files/delete", args),
        pluginGetLockTelemetry: (args) =>
            sendJson("POST", "/api/plugins/diagnostics/lock-telemetry", args),
        pluginGetLogs: (args) => sendJson("POST", "/api/plugins/logs/get", args),
        pluginGetLogsSince: (args) => sendJson("POST", "/api/plugins/logs/since", args),
        pluginGetSyncRulesFor: (args) => sendJson("POST", "/api/plugins/sync-rules", args),
        pluginGetVaultFileTags: (args) => sendJson("POST", "/api/plugins/files/tags/get", args),
        pluginGetVaultThumbnail: (args) => sendJson("POST", "/api/plugins/thumbnails/vault", args),
        pluginGetWorkspaceState: (args) =>
            sendJson("POST", "/api/plugins/workspace-state/get", args),
        pluginInspectVaultFilePreview: (args) =>
            sendJson("POST", "/api/plugins/previews/vault", args),
        pluginListLogFiles: (args) => sendJson("POST", "/api/plugins/logs/files", args),
        pluginListVaultFileTags: (args) => sendJson("POST", "/api/plugins/files/tags/list", args),
        pluginLogBatch: (args) => sendJson("POST", "/api/plugins/logs/batch", args),
        pluginLogEvent: (args) => sendJson("POST", "/api/plugins/logs/emit", args),
        pluginMoveFolder: (args) => sendJson("POST", "/api/plugins/folders/move", args),
        pluginMoveVaultFile: (args) => sendJson("POST", "/api/plugins/files/move", args),
        pluginProbeVaultMedia: (args) => sendJson("POST", "/api/plugins/files/probe-media", args),
        pluginReadLogFile: (args) => sendJson("POST", "/api/plugins/logs/read-file", args),
        pluginReadVaultFileBase64: (args) =>
            sendJson("POST", "/api/plugins/files/read-base64", args),
        pluginRenameFolder: (args) => sendJson("POST", "/api/plugins/folders/rename", args),
        pluginResetLockTelemetry: (args) =>
            sendJson("POST", "/api/plugins/diagnostics/lock-telemetry/reset", args),
        pluginRevealLogsDirectory: (args) => sendJson("POST", "/api/plugins/logs/reveal-dir", args),
        pluginSaveRawTextFile: (args) =>
            sendJson("POST", "/api/plugins/files/save-raw-text", args),
        pluginSaveWorkspaceState: (args, requestOptions) =>
            sendJson("POST", "/api/plugins/workspace-state/save", args, requestOptions),
        pluginSetVaultFileTags: (args) => sendJson("POST", "/api/plugins/files/tags/set", args),
        pluginSettingsGet: (args) => sendJson("POST", "/api/plugins/settings/get", args),
        pluginSettingsRemove: (args) => sendJson("POST", "/api/plugins/settings/remove", args),
        pluginSettingsSet: (args) => sendJson("POST", "/api/plugins/settings/set", args),
        pluginSettingsSetBatch: (args) => sendJson("POST", "/api/plugins/settings/set-batch", args),
        probeVaultMedia: (args) => sendJson("POST", "/api/files/probe-media", args),
        purgeDocumentHistory: (args) => sendJson("POST", "/api/history/purge-document", args),
        purgeVaultHistory: () => sendJson("POST", "/api/history/purge-vault", {}),
        queryVault: (args) => sendJson("POST", "/api/query", args),
        readVaultFileBase64: (args) => sendJson("POST", "/api/files/read-base64", args),
        rebuildIndex: () => sendJson("POST", "/api/index/rebuild", {}),
        reloadExternalPlugins: () => sendJson("POST", "/api/plugins/reload", {}),
        removeEntityField: (args) => sendJson("POST", "/api/entities/fields/remove", args),
        removeVaultFromList: (args) => sendJson("POST", "/api/vaults/remove", args),
        renameFolder: (args) => sendJson("POST", "/api/folders/rename", args),
        renameVault: (args) => sendJson("POST", "/api/vaults/rename", args),
        repairIndex: (args) => sendJson("POST", "/api/index/repair", args),
        resetLockTelemetry: () => sendJson("POST", "/api/diagnostics/lock-telemetry/reset", {}),
        resolveSyncConflict: (args) => sendJson("POST", "/api/sync/conflicts/resolve", args),
        restoreDocumentVersion: (args) => sendJson("POST", "/api/history/restore", args),
        revealFileInExplorer: (args) => sendJson("POST", "/api/files/reveal", args),
        revealVaultInExplorer: (args) => sendJson("POST", "/api/vaults/reveal", args),
        saveEntity: (args) => sendJson("POST", "/api/entities/save", args),
        saveRawNom: (args) => sendJson("POST", "/api/entities/save-raw", args),
        saveRawNomFile: (args) => sendJson("POST", "/api/entities/save-raw-file", args),
        saveRawTextFile: (args) => sendJson("POST", "/api/files/save-raw-text", args),
        saveShellWorkspaceState: (args, requestOptions) =>
            sendJson("POST", "/api/workspace-state/shell", args, requestOptions),
        saveWorkspaceStateBatch: (args, requestOptions) =>
            sendJson("POST", "/api/workspace-state/batch", args, requestOptions),
        setAllowExternalPlugins: (args) => sendJson("POST", "/api/plugins/external-allowed", args),
        setEntityField: (args) => sendJson("POST", "/api/entities/fields/set", args),
        setFileHandler: (args) => sendJson("POST", "/api/file-handlers/set", args),
        setGlobalWasmEnabled: (args) => sendJson("POST", "/api/plugins/wasm-enabled", args),
        setLinkHandler: (args) => sendJson("POST", "/api/link-handlers/set", args),
        setPluginEnabled: (args) => sendJson("POST", "/api/plugins/enabled", args),
        setPluginHostPermissions: (args) => sendJson("POST", "/api/plugins/host-permissions", args),
        setPluginWasmApproval: (args) => sendJson("POST", "/api/plugins/wasm-approval", args),
        setVaultFileTags: (args) => sendJson("POST", "/api/files/tags/set", args),
        setVaultPath: (args) => sendJson("POST", "/api/runtime/vault-path", args),
        settingsGet: (args) => sendJson("POST", "/api/settings/get", args),
        settingsRemove: (args) => sendJson("POST", "/api/settings/remove", args),
        settingsResetScope: (args) => sendJson("POST", "/api/settings/reset-scope", args),
        settingsSet: (args) => sendJson("POST", "/api/settings/set", args),
        settingsSetBatch: (args) => sendJson("POST", "/api/settings/set-batch", args),
        startServer: () => sendJson("POST", "/api/server/start", {}),
        stopServer: () => sendJson("POST", "/api/server/stop", {}),
        testWebdavConnection: (args) => sendJson("POST", "/api/sync/webdav/test", args),
        triggerSync: () => sendJson("POST", "/api/sync/trigger", {}),
        trimMemory: () => sendJson("POST", "/api/runtime/trim-memory", {}),
        updateBlock: (args) => sendJson("POST", "/api/entities/blocks/update", args),
        validateRawNom: (args) => sendJson("POST", "/api/entities/validate-raw", args),
    };
}

/**
 * Normalizes a non-2xx HTTP response payload while preserving standard status-code fallbacks
 * when an intermediate response body is non-JSON or lacks a structured `code`.
 * @param {unknown} payload Parsed JSON body or null.
 * @param {number} status HTTP status code.
 * @returns {TransportError}
 */
function normalizeHttpStatusError(payload, status) {
    if (
        typeof payload === "object" &&
        payload !== null &&
        typeof (/** @type {Record<string, unknown>} */ (payload).code) === "string" &&
        /** @type {string} */ (/** @type {Record<string, unknown>} */ (payload).code).length > 0
    ) {
        return normalizeTransportError(payload, "http");
    }
    if (status === 413) {
        return new TransportError("payload_too_large", "HTTP request payload is too large.", "http");
    }
    if (status === 408) {
        return new TransportError("request_timeout", "HTTP request timed out.", "http");
    }
    if (status === 400) {
        return new TransportError("invalid_request", "HTTP request was rejected.", "http");
    }
    return normalizeTransportError(payload, "http");
}

/**
 * Safely parses a JSON response body without throwing on malformed payloads.
 * @param {Response} response Fetch response object.
 * @returns {Promise<unknown>}
 */
async function parseJsonSafely(response) {
    try {
        return await response.json();
    } catch {
        return null;
    }
}

/**
 * Reads a monotonic timestamp in milliseconds for optional slow-request trace spans.
 * @returns {number}
 */
function readTransportNowMs() {
    if (typeof globalThis.performance?.now === "function") {
        return globalThis.performance.now();
    }
    return Date.now();
}

/**
 * Redacts dynamic entity IDs from HTTP route paths before recording slow-request trace events.
 * @param {string} routePath Relative HTTP API route path.
 * @returns {string}
 */
function sanitizeHttpPerfRoute(routePath) {
    if (routePath.startsWith("/api/entities/")) {
        const segment = routePath.slice("/api/entities/".length).split("/")[0] ?? "";
        if (segment.length > 0 && !STATIC_ENTITY_ROUTE_SEGMENTS.has(segment)) {
            return "/api/entities/:id";
        }
    }
    return routePath.split("?")[0];
}

/**
 * Sends a bounded JSON HTTP request with an abort timeout and optional unload `keepalive` flag.
 * @param {{ body?: object, fetchFunction: typeof fetch, keepalive?: boolean, method: string, timeoutMs: number, url: string }} request Request parameters.
 * @returns {Promise<unknown>}
 */
async function requestHttpJson(request) {
    const controller = new AbortController();
    let timedOut = false;
    const timerId = setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, request.timeoutMs);

    try {
        /** @type {Record<string, string>} */
        const headers = {
            accept: "application/json",
        };
        /** @type {RequestInit} */
        const init = {
            headers,
            method: request.method,
            signal: controller.signal,
        };
        if (request.body !== undefined) {
            headers["content-type"] = "application/json";
            init.body = JSON.stringify(request.body);
        }
        if (
            request.keepalive &&
            (typeof init.body !== "string" ||
                UTF8_ENCODER.encode(init.body).byteLength <= MAX_HTTP_KEEPALIVE_BODY_BYTES)
        ) {
            init.keepalive = true;
        }

        const { fetchFunction } = request;
        const response = await fetchFunction(request.url, init);
        const payload = await parseJsonSafely(response);
        if (timedOut || controller.signal.aborted) {
            throw new TransportError("request_timeout", "HTTP request timed out.", "http");
        }
        if (!response.ok) {
            throw normalizeHttpStatusError(payload, response.status);
        }
        return payload;
    } catch (error) {
        if (timedOut || (typeof error === "object" && error !== null && error.name === "AbortError")) {
            throw new TransportError("request_timeout", "HTTP request timed out.", "http");
        }
        throw normalizeTransportError(error, "http");
    } finally {
        clearTimeout(timerId);
    }
}
