// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * HTTP and SSE frontend-to-core transport adapter for embedded or standalone `stratomicon-server`.
 */

import { validateClipboardText } from "./shell_clipboard.js";
import {
    TransportError,
    dispatchTransportCall,
    encodeRelativePathSegments,
    normalizeActiveSchema,
    normalizeBaseUrl,
    normalizeConfigSnapshot,
    normalizeCoreEventEnvelope,
    normalizeDeletedFolder,
    normalizeEntityDetail,
    normalizeEntityList,
    normalizeFileHandlerList,
    normalizeFolderList,
    normalizeIndexStats,
    normalizeLogRecordResponse,
    normalizeLogSnapshot,
    normalizeMemoryTrimReport,
    normalizeMovedVaultFile,
    normalizeOpenedVaultFile,
    normalizePluginDescriptor,
    normalizePluginList,
    normalizeRawNomSaveResult,
    normalizeRawNomValidation,
    normalizeRawTextFileDetail,
    normalizeRenamedFolder,
    normalizeRuntimeStatus,
    normalizeServerStatus,
    normalizeSyncRules,
    normalizeTimeoutMs,
    normalizeTransportError,
    normalizeVaultBinaryFile,
    normalizeVaultFileEntry,
    normalizeVaultFileList,
    normalizeVaultMutationResult,
    normalizeVaultRegistrySnapshot,
    normalizeVaultSnapshot,
    normalizeWorkspaceStateEntry,
    normalizeWorkspaceStateMutation,
    normalizeWorkspaceStateSnapshot,
} from "./transport_normalizers.js";

const BROWSER_PLATFORM_CAPABILITIES = Object.freeze({
    externalOpenSupported: false,
    fileChooserSupported: false,
    folderPickerSupported: false,
    iosArchitectedUntested: true,
    platform: "browser",
    revealInExplorerSupported: false,
});
const BROWSER_WINDOW_STATE = Object.freeze({
    available: false,
    decorated: true,
    frameMode: "native",
    maximized: false,
    platform: "browser",
});
const CRLF_PATTERN = /\r\n/g;
const DEFAULT_SSE_MAX_RETRY_DELAY_MS = 10000;
const DEFAULT_SSE_RETRY_DELAY_MS = 500;
const MAX_HTTP_KEEPALIVE_BODY_BYTES = 60_000;
const UTF8_ENCODER = new TextEncoder();

/**
 * Creates an HTTP transport adapter compatible with the core runtime, vault, and plugin contract.
 * @param {{ baseUrl: string, fetchImpl?: typeof fetch, timeoutMs?: number }} configuration Adapter configuration.
 * @returns {StratomiconTransport}
 */
export function createHttpTransport(configuration) {
    const normalizedBaseUrl = normalizeBaseUrl(configuration?.baseUrl);
    const timeoutMs = normalizeTimeoutMs(configuration?.timeoutMs);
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

    const sendJson = (method, routePath, body, requestOptions = null) =>
        requestHttpJson({
            body,
            fetchFunction,
            keepalive: Boolean(requestOptions?.keepalive),
            method,
            timeoutMs,
            url: `${normalizedBaseUrl}${routePath}`,
        });

    /** @type {StratomiconTransport} */
    const adapter = {
        call(command, argumentsObject = {}) {
            return dispatchTransportCall(adapter, command, argumentsObject, "http");
        },
        kind: "http",
        async clearLogs() {
            const payload = await sendJson("POST", "/api/logs/clear", {});
            return normalizeLogSnapshot(payload, "http");
        },
        async clearWorkspaceState() {
            const payload = await sendJson("POST", "/api/workspace-state/clear", {});
            return normalizeWorkspaceStateMutation(payload, "http");
        },
        async closeVault() {
            const payload = await sendJson("POST", "/api/vault/close", {});
            return normalizeRuntimeStatus(payload, "http");
        },
        async closeWindow() {
            return null;
        },
        async copyVaultFile(sourceRelativePath, targetRelativePath) {
            const payload = await sendJson("POST", "/api/files/copy", {
                sourceRelativePath,
                targetRelativePath,
            });
            return normalizeVaultFileEntry(payload, "http");
        },
        async createEntity(request) {
            const payload = await sendJson("POST", "/api/entities/create", { request });
            return normalizeEntityDetail(payload, "http");
        },
        async createFolder(relativePath) {
            const payload = await sendJson("POST", "/api/folders/create", { relativePath });
            return normalizeFolderList(payload, "http");
        },
        async createVault(parentPath, vaultName, seedIfEmpty = false) {
            const payload = await sendJson("POST", "/api/vaults/create", {
                parentPath,
                seedIfEmpty: Boolean(seedIfEmpty),
                vaultName,
            });
            return normalizeVaultMutationResult(payload, "http");
        },
        async deleteEntity(entityId) {
            const payload = await sendJson("POST", "/api/entities/delete", { entityId });
            return normalizeIndexStats(payload, "http");
        },
        async deleteFolder(relativePath, recursive = false) {
            const payload = await sendJson("POST", "/api/folders/delete", {
                recursive: Boolean(recursive),
                relativePath,
            });
            return normalizeDeletedFolder(payload, "http");
        },
        async deleteVaultFile(relativePath) {
            const payload = await sendJson("POST", "/api/files/delete", { relativePath });
            return normalizeIndexStats(payload, "http");
        },
        async getActiveSchema() {
            const payload = await sendJson("GET", "/api/schema");
            return normalizeActiveSchema(payload, "http");
        },
        async getConfig() {
            const payload = await sendJson("GET", "/api/config");
            return normalizeConfigSnapshot(payload, "http");
        },
        async getEntity(entityId) {
            const encodedId = encodeURIComponent(String(entityId ?? ""));
            const payload = await sendJson("GET", `/api/entities/${encodedId}`);
            return normalizeEntityDetail(payload, "http");
        },
        async getLogs() {
            const payload = await sendJson("GET", "/api/logs");
            return normalizeLogSnapshot(payload, "http");
        },
        async getPlatformCapabilities() {
            return { ...BROWSER_PLATFORM_CAPABILITIES };
        },
        async getRuntimeStatus() {
            const payload = await sendJson("GET", "/api/runtime/status");
            return normalizeRuntimeStatus(payload, "http");
        },
        async getServerStatus() {
            const payload = await sendJson("GET", "/api/server/status");
            return normalizeServerStatus(payload, "http");
        },
        async getSyncRulesFor(relativePath) {
            const payload = await sendJson("POST", "/api/plugins/sync-rules", { relativePath });
            return normalizeSyncRules(payload, "http");
        },
        async getWindowState() {
            return { ...BROWSER_WINDOW_STATE };
        },
        async getWorkspaceState() {
            const payload = await sendJson("GET", "/api/workspace-state");
            return normalizeWorkspaceStateSnapshot(payload, "http");
        },
        async invokePluginCommand(pluginId, command, payload = {}) {
            return sendJson("POST", "/api/plugins/invoke", {
                command,
                payload,
                pluginId,
            });
        },
        async listEntities(filter = {}) {
            const payload = await sendJson("POST", "/api/entities/list", { filter });
            return normalizeEntityList(payload, "http");
        },
        async listFileHandlers() {
            const payload = await sendJson("GET", "/api/file-handlers");
            return normalizeFileHandlerList(payload, "http");
        },
        async listFolders() {
            const payload = await sendJson("GET", "/api/folders");
            return normalizeFolderList(payload, "http");
        },
        async listPlugins() {
            const payload = await sendJson("GET", "/api/plugins");
            return normalizePluginList(payload, "http");
        },
        async listVaultFiles() {
            const payload = await sendJson("GET", "/api/files");
            return normalizeVaultFileList(payload, "http");
        },
        async listVaults() {
            const payload = await sendJson("GET", "/api/vaults");
            return normalizeVaultRegistrySnapshot(payload, "http");
        },
        async logEvent(level, subsystem, event, fields = {}, message = null) {
            const payload = await sendJson("POST", "/api/logs/event", {
                event,
                fields,
                level,
                message,
                subsystem,
            });
            return normalizeLogRecordResponse(payload, "http");
        },
        async minimizeWindow() {
            return null;
        },
        async moveEntity(entityId, newRelativePath) {
            const payload = await sendJson("POST", "/api/entities/move", {
                entityId,
                newRelativePath,
            });
            return normalizeEntityDetail(payload, "http");
        },
        async moveFolder(oldRelativePath, newRelativePath) {
            const payload = await sendJson("POST", "/api/folders/move", {
                newRelativePath,
                oldRelativePath,
            });
            return normalizeRenamedFolder(payload, "http");
        },
        async moveVault(vaultId, newParentPath) {
            const payload = await sendJson("POST", "/api/vaults/move", {
                newParentPath,
                vaultId,
            });
            return normalizeVaultMutationResult(payload, "http");
        },
        async moveVaultFile(oldRelativePath, newRelativePath) {
            const payload = await sendJson("POST", "/api/files/move", {
                newRelativePath,
                oldRelativePath,
            });
            return normalizeMovedVaultFile(payload, "http");
        },
        async openFileExternally(relativePath) {
            await sendJson("POST", "/api/files/open-externally", { relativePath });
            return null;
        },
        async openVault(rawPath = null, seedIfEmpty = true, mustExist = false) {
            const payload = await sendJson("POST", "/api/vault/open", {
                mustExist: Boolean(mustExist),
                rawPath,
                seedIfEmpty,
            });
            return normalizeVaultSnapshot(payload, "http");
        },
        async openVaultFile(relativePath, mimeType = null) {
            const payload = await sendJson("POST", "/api/files/open", {
                mimeType,
                relativePath,
            });
            return normalizeOpenedVaultFile(payload, "http");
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
        async pluginClearLogs(pluginId) {
            const payload = await sendJson("POST", "/api/plugins/logs/clear", { pluginId });
            return normalizeLogSnapshot(payload, "http");
        },
        async pluginClearWorkspaceState(pluginId, expectedVaultEpoch = null) {
            const payload = await sendJson("POST", "/api/plugins/workspace-state/clear", {
                expectedVaultEpoch,
                pluginId,
            });
            return normalizeWorkspaceStateMutation(payload, "http");
        },
        async pluginCopyVaultFile(pluginId, sourceRelativePath, targetRelativePath) {
            const payload = await sendJson("POST", "/api/plugins/files/copy", {
                pluginId,
                sourceRelativePath,
                targetRelativePath,
            });
            return normalizeVaultFileEntry(payload, "http");
        },
        async pluginDeleteFolder(pluginId, relativePath, recursive = false) {
            const payload = await sendJson("POST", "/api/plugins/folders/delete", {
                pluginId,
                recursive: Boolean(recursive),
                relativePath,
            });
            return normalizeDeletedFolder(payload, "http");
        },
        async pluginDeleteVaultFile(pluginId, relativePath) {
            const payload = await sendJson("POST", "/api/plugins/files/delete", {
                pluginId,
                relativePath,
            });
            return normalizeIndexStats(payload, "http");
        },
        async pluginGetConfig(pluginId, scope, key = null) {
            return sendJson("POST", "/api/plugins/config/get", {
                key,
                pluginId,
                scope,
            });
        },
        async pluginGetLogs(pluginId) {
            const payload = await sendJson("POST", "/api/plugins/logs/get", { pluginId });
            return normalizeLogSnapshot(payload, "http");
        },
        async pluginGetSyncRulesFor(pluginId, relativePath) {
            const payload = await sendJson("POST", "/api/plugins/sync-rules", {
                pluginId,
                relativePath,
            });
            return normalizeSyncRules(payload, "http");
        },
        async pluginGetWorkspaceState(pluginId) {
            const payload = await sendJson("POST", "/api/plugins/workspace-state/get", {
                pluginId,
            });
            return normalizeWorkspaceStateEntry(payload, "http");
        },
        async pluginLogEvent(pluginId, level, event, fields = {}, message = null) {
            const payload = await sendJson("POST", "/api/plugins/logs/emit", {
                event,
                fields,
                level,
                message,
                pluginId,
            });
            return normalizeLogRecordResponse(payload, "http");
        },
        async pluginMoveFolder(pluginId, oldRelativePath, newRelativePath) {
            const payload = await sendJson("POST", "/api/plugins/folders/move", {
                newRelativePath,
                oldRelativePath,
                pluginId,
            });
            return normalizeRenamedFolder(payload, "http");
        },
        async pluginMoveVaultFile(pluginId, oldRelativePath, newRelativePath) {
            const payload = await sendJson("POST", "/api/plugins/files/move", {
                newRelativePath,
                oldRelativePath,
                pluginId,
            });
            return normalizeMovedVaultFile(payload, "http");
        },
        async pluginReadVaultFileBase64(pluginId, relativePath) {
            const payload = await sendJson("POST", "/api/plugins/files/read-base64", {
                pluginId,
                relativePath,
            });
            return normalizeVaultBinaryFile(payload, "http");
        },
        async pluginRemoveConfigOption(pluginId, key, scope = null) {
            return sendJson("POST", "/api/plugins/config/remove", {
                key,
                pluginId,
                scope,
            });
        },
        async pluginRenameFolder(pluginId, oldRelativePath, newName) {
            const payload = await sendJson("POST", "/api/plugins/folders/rename", {
                newName,
                oldRelativePath,
                pluginId,
            });
            return normalizeRenamedFolder(payload, "http");
        },
        async pluginSaveRawTextFile(pluginId, relativePath, content) {
            const payload = await sendJson("POST", "/api/plugins/files/save-raw-text", {
                content,
                pluginId,
                relativePath,
            });
            return normalizeRawTextFileDetail(payload, "http");
        },
        async pluginSaveWorkspaceState(
            pluginId,
            version,
            data,
            expectedVaultEpoch = null,
            requestOptions = null
        ) {
            const payload = await sendJson(
                "POST",
                "/api/plugins/workspace-state/save",
                {
                    data,
                    expectedVaultEpoch,
                    pluginId,
                    version,
                },
                requestOptions
            );
            return normalizeWorkspaceStateMutation(payload, "http");
        },
        async pluginSetConfigOption(pluginId, key, value, scope = null) {
            return sendJson("POST", "/api/plugins/config/set", {
                key,
                pluginId,
                scope,
                value,
            });
        },
        async pluginSystemFsGetCapabilities() {
            return {
                canChmod: false,
                canCompress: false,
                canOpenTerminal: false,
                canOpenWith: false,
                canRead: false,
                canRecents: false,
                canTrash: false,
                canWatch: false,
                canWrite: false,
                pathSeparator: "/",
                platform: "browser",
            };
        },
        async readVaultFileBase64(relativePath) {
            const payload = await sendJson("POST", "/api/files/read-base64", { relativePath });
            return normalizeVaultBinaryFile(payload, "http");
        },
        async rebuildIndex() {
            const payload = await sendJson("POST", "/api/index/rebuild", {});
            return normalizeIndexStats(payload, "http");
        },
        async removeConfigOption(scope, key) {
            const payload = await sendJson("POST", "/api/config/remove", {
                key,
                scope,
            });
            return normalizeConfigSnapshot(payload, "http");
        },
        async removeVaultFromList(vaultId) {
            const payload = await sendJson("POST", "/api/vaults/remove", { vaultId });
            return normalizeVaultRegistrySnapshot(payload, "http");
        },
        async renameFolder(oldRelativePath, newName) {
            const payload = await sendJson("POST", "/api/folders/rename", {
                newName,
                oldRelativePath,
            });
            return normalizeRenamedFolder(payload, "http");
        },
        async renameVault(vaultId, newName) {
            const payload = await sendJson("POST", "/api/vaults/rename", {
                newName,
                vaultId,
            });
            return normalizeVaultMutationResult(payload, "http");
        },
        async revealFileInExplorer(relativePath) {
            await sendJson("POST", "/api/files/reveal", { relativePath });
            return null;
        },
        async revealVaultInExplorer(vaultId) {
            await sendJson("POST", "/api/vaults/reveal", { vaultId });
            return null;
        },
        resolvePluginAssetUrl(pluginId, assetPath) {
            const safePluginId = encodeURIComponent(String(pluginId ?? ""));
            const encodedAsset = encodeRelativePathSegments(assetPath);
            if (!safePluginId || !encodedAsset) {
                return null;
            }
            return `${normalizedBaseUrl}/api/plugins/${safePluginId}/assets/${encodedAsset}`;
        },
        resolveVaultFileUrl(relativePath) {
            const encodedPath = encodeRelativePathSegments(relativePath);
            if (!encodedPath) {
                return null;
            }
            return `${normalizedBaseUrl}/api/files/raw/${encodedPath}`;
        },
        async saveEntity(file) {
            const payload = await sendJson("POST", "/api/entities/save", { file });
            return normalizeEntityDetail(payload, "http");
        },
        async saveFile() {
            return null;
        },
        async saveRawConfigNom(rawSource) {
            const payload = await sendJson("POST", "/api/config/save-raw", { rawSource });
            return normalizeConfigSnapshot(payload, "http");
        },
        async saveRawNom(entityId, rawSource) {
            const payload = await sendJson("POST", "/api/entities/save-raw", {
                entityId,
                rawSource,
            });
            return normalizeEntityDetail(payload, "http");
        },
        async saveRawNomFile(relativePath, rawSource) {
            const payload = await sendJson("POST", "/api/entities/save-raw-file", {
                rawSource,
                relativePath,
            });
            return normalizeRawNomSaveResult(payload, "http");
        },
        async saveRawTextFile(relativePath, content) {
            const payload = await sendJson("POST", "/api/files/save-raw-text", {
                content,
                relativePath,
            });
            return normalizeRawTextFileDetail(payload, "http");
        },
        async saveShellWorkspaceState(
            version,
            data,
            expectedVaultEpoch = null,
            requestOptions = null
        ) {
            const payload = await sendJson(
                "POST",
                "/api/workspace-state/shell",
                {
                    data,
                    expectedVaultEpoch,
                    version,
                },
                requestOptions
            );
            return normalizeWorkspaceStateMutation(payload, "http");
        },
        async saveWorkspaceStateBatch(update, requestOptions = null) {
            const payload = await sendJson(
                "POST",
                "/api/workspace-state/batch",
                update ?? {},
                requestOptions
            );
            return normalizeWorkspaceStateMutation(payload, "http");
        },
        async setAllowExternalPlugins(allowed) {
            const payload = await sendJson("POST", "/api/plugins/external-allowed", {
                allowed: Boolean(allowed),
            });
            return normalizePluginList(payload, "http");
        },
        async setConfigOption(scope, key, value) {
            const payload = await sendJson("POST", "/api/config/set", {
                key,
                scope,
                value,
            });
            return normalizeConfigSnapshot(payload, "http");
        },
        async setFileHandler(extension, handler) {
            const payload = await sendJson("POST", "/api/file-handlers/set", {
                extension,
                handler,
            });
            return normalizeFileHandlerList(payload, "http");
        },
        async setGlobalWasmEnabled(enabled) {
            const payload = await sendJson("POST", "/api/plugins/wasm-enabled", {
                enabled: Boolean(enabled),
            });
            return normalizePluginList(payload, "http");
        },
        async setPluginEnabled(pluginId, enabled) {
            const payload = await sendJson("POST", "/api/plugins/enabled", {
                enabled: Boolean(enabled),
                pluginId,
            });
            return normalizePluginDescriptor(payload, "http");
        },
        async setPluginHostPermissions(pluginId, permissions) {
            const payload = await sendJson("POST", "/api/plugins/host-permissions", {
                permissions: Array.isArray(permissions) ? permissions : [],
                pluginId,
            });
            return normalizePluginDescriptor(payload, "http");
        },
        async setPluginWasmApproval(pluginId, approved) {
            const payload = await sendJson("POST", "/api/plugins/wasm-approval", {
                approved: Boolean(approved),
                pluginId,
            });
            return normalizePluginDescriptor(payload, "http");
        },
        async setVaultPath(rawPath) {
            const payload = await sendJson("POST", "/api/runtime/vault-path", { rawPath });
            return normalizeRuntimeStatus(payload, "http");
        },
        async startServer() {
            const payload = await sendJson("POST", "/api/server/start", {});
            return normalizeServerStatus(payload, "http");
        },
        async startWindowDragging() {
            return null;
        },
        async stopServer() {
            const payload = await sendJson("POST", "/api/server/stop", {});
            return normalizeServerStatus(payload, "http");
        },
        subscribeEvents(handler, subscribeOptions = {}) {
            return subscribeHttpCoreEvents({
                baseUrl: normalizedBaseUrl,
                fetchFunction,
                handler,
                options: subscribeOptions,
            });
        },
        subscribeWindowCloseRequested() {
            return () => {};
        },
        async toggleMaximizeWindow() {
            return { ...BROWSER_WINDOW_STATE };
        },
        async trimMemory() {
            const payload = await sendJson("POST", "/api/runtime/trim-memory", {});
            return normalizeMemoryTrimReport(payload, "http");
        },
        async validateRawNom(rawSource, relativePath = null) {
            const payload = await sendJson("POST", "/api/entities/validate-raw", {
                rawSource,
                relativePath,
            });
            return normalizeRawNomValidation(payload, "http");
        },
        async writeClipboardText(text) {
            const validation = validateClipboardText(text);
            if (!validation.ok) {
                throw new TransportError(validation.code, validation.message, "http");
            }
            return false;
        },
    };

    return Object.freeze(adapter);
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
 * Parses one complete SSE frame into a normalized core event envelope, ignoring comments and invalid payloads.
 * @param {string} rawFrame Single SSE event frame separated by blank lines.
 * @returns {CoreEventEnvelope | null}
 */
function parseSseFrame(rawFrame) {
    const dataLines = [];
    for (const rawLine of rawFrame.split("\n")) {
        if (rawLine.length === 0 || rawLine.startsWith(":")) {
            continue;
        }
        if (rawLine.startsWith("data:")) {
            const value = rawLine.slice(5);
            dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
        }
    }
    if (dataLines.length === 0) {
        return null;
    }
    try {
        const parsed = JSON.parse(dataLines.join("\n"));
        return normalizeCoreEventEnvelope(parsed, "http");
    } catch {
        return null;
    }
}

/**
 * Sends a bounded JSON HTTP request with an abort timeout and optional unload `keepalive` flag.
 * @param {{ body?: object, fetchFunction: typeof fetch, keepalive?: boolean, method: string, timeoutMs: number, url: string }} request Request parameters.
 * @returns {Promise<unknown>}
 */
async function requestHttpJson(request) {
    const controller = new AbortController();
    const timerId = setTimeout(() => controller.abort(), request.timeoutMs);

    try {
        /** @type {RequestInit} */
        const init = {
            headers: {
                accept: "application/json",
            },
            method: request.method,
            signal: controller.signal,
        };
        if (request.body !== undefined) {
            init.headers["content-type"] = "application/json";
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
        if (!response.ok) {
            throw normalizeTransportError(payload, "http");
        }
        return payload;
    } catch (error) {
        throw normalizeTransportError(error, "http");
    } finally {
        clearTimeout(timerId);
    }
}

/**
 * Subscribes to the HTTP SSE `/api/events` stream with sequence resume and bounded exponential backoff.
 * @param {{ baseUrl: string, fetchFunction: typeof fetch, handler: (envelope: CoreEventEnvelope) => void, options?: { retryDelayMs?: number, since?: number } }} parameters Stream configuration.
 * @returns {() => void}
 */
function subscribeHttpCoreEvents(parameters) {
    const { baseUrl, fetchFunction, handler, options } = parameters;
    if (typeof handler !== "function") {
        return () => {};
    }

    let active = true;
    let abortController = null;
    let activeReader = null;
    let retryTimerId = null;
    let retryAttempt = 0;
    let lastSeq =
        Number.isFinite(options?.since) && options.since >= 0 ? Math.floor(options.since) : 0;
    const baseRetryDelayMs =
        Number.isFinite(options?.retryDelayMs) && options.retryDelayMs > 0
            ? Math.floor(options.retryDelayMs)
            : DEFAULT_SSE_RETRY_DELAY_MS;
    const maxRetryDelayMs = Math.max(baseRetryDelayMs, DEFAULT_SSE_MAX_RETRY_DELAY_MS);

    const scheduleReconnect = () => {
        if (!active || retryTimerId !== null) {
            return;
        }
        const delayMs = Math.min(maxRetryDelayMs, baseRetryDelayMs * 2 ** retryAttempt);
        retryAttempt = Math.min(retryAttempt + 1, 10);
        retryTimerId = setTimeout(() => {
            retryTimerId = null;
            if (active) {
                void connect();
            }
        }, delayMs);
    };

    const dispatchBufferedFrames = (buffer) => {
        let remainder = buffer;
        let separatorIndex = remainder.indexOf("\n\n");
        while (separatorIndex !== -1) {
            const frame = remainder.slice(0, separatorIndex);
            remainder = remainder.slice(separatorIndex + 2);
            const envelope = parseSseFrame(frame);
            if (envelope !== null) {
                if (envelope.seq > lastSeq) {
                    lastSeq = envelope.seq;
                }
                try {
                    handler(envelope);
                } catch {
                    // Isolate subscriber failures so the SSE connection remains healthy.
                }
            }
            separatorIndex = remainder.indexOf("\n\n");
        }
        return remainder;
    };

    const connect = async () => {
        if (!active) {
            return;
        }
        abortController = new AbortController();
        const query = lastSeq > 0 ? `?since=${lastSeq}` : "";
        const headers = { accept: "text/event-stream" };
        if (lastSeq > 0) {
            headers["last-event-id"] = String(lastSeq);
        }

        try {
            const response = await fetchFunction(`${baseUrl}/api/events${query}`, {
                headers,
                method: "GET",
                signal: abortController.signal,
            });
            if (!active) {
                return;
            }
            if (!response?.ok || !response.body || typeof response.body.getReader !== "function") {
                scheduleReconnect();
                return;
            }

            retryAttempt = 0;
            activeReader = response.body.getReader();
            const decoder = new TextDecoder();
            let buffer = "";

            while (active) {
                const { done, value } = await activeReader.read();
                if (done || !active) {
                    break;
                }
                const chunkText = decoder
                    .decode(value, { stream: true })
                    .replace(CRLF_PATTERN, "\n");
                buffer = dispatchBufferedFrames(`${buffer}${chunkText}`);
            }
        } catch {
            // Reconnect cleanly after transient stream or abort errors unless disposed.
        } finally {
            activeReader = null;
            abortController = null;
            if (active) {
                scheduleReconnect();
            }
        }
    };

    void connect();

    return () => {
        active = false;
        if (retryTimerId !== null) {
            clearTimeout(retryTimerId);
            retryTimerId = null;
        }
        if (abortController !== null) {
            abortController.abort();
            abortController = null;
        }
        if (activeReader !== null && typeof activeReader.cancel === "function") {
            void activeReader.cancel().catch(() => {});
            activeReader = null;
        }
    };
}
