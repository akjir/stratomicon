// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Typed transport error and pure payload, picker, and path normalizers shared by transport adapters.
 */

const ALLOWED_HTTP_PROTOCOLS = new Set(["http:", "https:"]);
const BACKSLASH_PATTERN = /\\/g;
const DEFAULT_TIMEOUT_MS = 10000;
const LEADING_DOT_SLASH_PATTERN = /^\.\//;
const TRAILING_SLASH_PATTERN = /\/+$/;

/**
 * Typed error raised across transport boundaries with sanitized metadata.
 */
export class TransportError extends Error {
    /**
     * Creates a typed transport error.
     * @param {string} code Stable machine-readable error code.
     * @param {string} message Sanitized Sentence-case message.
     * @param {string} transportKind Origin transport identifier.
     */
    constructor(code, message, transportKind) {
        super(message);
        this.name = "TransportError";
        this.code = code;
        this.transportKind = transportKind;
    }
}

/**
 * Builds the platform-appropriate custom protocol origin for Tauri v2 (`stratomicon-plugin`).
 *
 * Matches Tauri v2's `convertFileSrc` contract: Windows and Android WebViews serve custom
 * protocols over `http(s)://<scheme>.localhost`, while Linux and other desktop WebViews use
 * `<scheme>://localhost`.
 * @param {StratomiconGlobalObject} globalObject Window or global scope.
 * @returns {string}
 */
export function buildPluginProtocolOrigin(globalObject) {
    const userAgent = String(globalObject?.navigator?.userAgent ?? "");
    const locationObject = globalObject?.location;
    const isLocalhostTauriOrigin =
        typeof locationObject?.hostname === "string" &&
        locationObject.hostname === "tauri.localhost";
    const usesHttpLocalhostScheme =
        isLocalhostTauriOrigin || userAgent.includes("Windows") || userAgent.includes("Android");
    if (!usesHttpLocalhostScheme) {
        return "stratomicon-plugin://localhost";
    }
    const protocol =
        isLocalhostTauriOrigin && locationObject?.protocol === "https:" ? "https" : "http";
    return `${protocol}://stratomicon-plugin.localhost`;
}

/**
 * Routes generic `transport.call(command, args)` invocations used by UI plugins onto typed methods.
 * @param {StratomiconTransport} adapter Transport adapter instance.
 * @param {string} command Canonical command name.
 * @param {Record<string, any>} argumentsObject Command arguments object.
 * @param {string} transportKind Origin transport identifier.
 * @returns {Promise<unknown>}
 */
export function dispatchTransportCall(adapter, command, argumentsObject, transportKind) {
    const parameters =
        typeof argumentsObject === "object" && argumentsObject !== null ? argumentsObject : {};
    switch (command) {
        case "get_sync_rules_for":
            return adapter.getSyncRulesFor(parameters.relativePath);
        case "invoke_plugin_command":
            return adapter.invokePluginCommand(
                parameters.pluginId,
                parameters.command,
                parameters.payload
            );
        case "list_plugins":
            return adapter.listPlugins();
        case "list_vault_files":
            return adapter.listVaultFiles();
        case "open_file_externally":
            return adapter.openFileExternally(parameters.relativePath);
        case "open_vault_file":
            return adapter.openVaultFile(parameters.relativePath, parameters.mimeType ?? null);
        case "plugin_clear_logs":
            return adapter.pluginClearLogs(parameters.pluginId);
        case "plugin_get_config":
            return adapter.pluginGetConfig(
                parameters.pluginId,
                parameters.scope,
                parameters.key ?? null
            );
        case "plugin_get_logs":
            return adapter.pluginGetLogs(parameters.pluginId);
        case "plugin_get_sync_rules_for":
            return adapter.pluginGetSyncRulesFor(parameters.pluginId, parameters.relativePath);
        case "plugin_log_event":
            return adapter.pluginLogEvent(
                parameters.pluginId,
                parameters.level,
                parameters.event,
                parameters.fields ?? {},
                parameters.message ?? null
            );
        case "plugin_move_vault_file":
            return adapter.pluginMoveVaultFile(
                parameters.pluginId,
                parameters.oldRelativePath,
                parameters.newRelativePath
            );
        case "plugin_read_vault_file_base64":
            return adapter.pluginReadVaultFileBase64(parameters.pluginId, parameters.relativePath);
        case "plugin_remove_config_option":
            return adapter.pluginRemoveConfigOption(
                parameters.pluginId,
                parameters.key,
                parameters.scope ?? null
            );
        case "plugin_rename_folder":
            return adapter.pluginRenameFolder(
                parameters.pluginId,
                parameters.oldRelativePath,
                parameters.newName
            );
        case "plugin_save_raw_text_file":
            return adapter.pluginSaveRawTextFile(
                parameters.pluginId,
                parameters.relativePath,
                parameters.content
            );
        case "plugin_set_config_option":
            return adapter.pluginSetConfigOption(
                parameters.pluginId,
                parameters.key,
                parameters.value,
                parameters.scope ?? null
            );
        case "read_vault_file_base64":
            return adapter.readVaultFileBase64(parameters.relativePath);
        case "save_raw_text_file":
            return adapter.saveRawTextFile(parameters.relativePath, parameters.content);
        default:
            return Promise.reject(
                new TransportError(
                    "unknown_command",
                    "Unsupported transport command requested by plugin.",
                    transportKind
                )
            );
    }
}

/**
 * Encodes a safe relative path segment-by-segment for URL construction, rejecting traversal.
 * @param {unknown} rawPath Candidate relative path.
 * @returns {string | null}
 */
export function encodeRelativePathSegments(rawPath) {
    if (typeof rawPath !== "string") {
        return null;
    }
    const cleaned = rawPath.trim().replace(LEADING_DOT_SLASH_PATTERN, "");
    if (cleaned.length === 0 || cleaned.includes("\\") || cleaned.includes("\0")) {
        return null;
    }
    const encoded = [];
    for (const segment of cleaned.split("/")) {
        if (segment.length === 0 || segment === "." || segment === ".." || segment.startsWith(".")) {
            return null;
        }
        encoded.push(encodeURIComponent(segment));
    }
    return encoded.length > 0 ? encoded.join("/") : null;
}

/**
 * Validates and normalizes an HTTP(S) base URL without embedded credentials.
 * @param {unknown} rawUrl Candidate base URL string.
 * @returns {string}
 */
export function normalizeBaseUrl(rawUrl) {
    if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
        throw new TransportError(
            "invalid_base_url",
            "Backend URL must be a valid HTTP or HTTPS address.",
            "http"
        );
    }

    let parsedUrl = null;
    try {
        parsedUrl = new URL(rawUrl.trim());
    } catch {
        throw new TransportError(
            "invalid_base_url",
            "Backend URL must be a valid HTTP or HTTPS address.",
            "http"
        );
    }

    if (!ALLOWED_HTTP_PROTOCOLS.has(parsedUrl.protocol)) {
        throw new TransportError(
            "invalid_base_url",
            "Backend URL must use the HTTP or HTTPS scheme.",
            "http"
        );
    }

    if (parsedUrl.username.length > 0 || parsedUrl.password.length > 0) {
        throw new TransportError(
            "invalid_base_url",
            "Backend URL must not include embedded credentials.",
            "http"
        );
    }

    const strippedPath = parsedUrl.pathname.replace(TRAILING_SLASH_PATTERN, "");
    return `${parsedUrl.origin}${strippedPath}`;
}

/**
 * Validates a `config.nom` snapshot payload returned by any backend transport.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {ConfigSnapshot}
 */
export function normalizeConfigSnapshot(payload, transportKind) {
    if (typeof payload !== "object" || payload === null) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid configuration payload.",
            transportKind
        );
    }
    const record = /** @type {Record<string, unknown>} */ (payload);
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
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid configuration payload.",
            transportKind
        );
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
    if (typeof payload !== "object" || payload === null) {
        throw new TransportError(
            "invalid_response",
            "Backend delivered an invalid core event envelope.",
            transportKind
        );
    }
    const record = /** @type {Record<string, unknown>} */ (payload);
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
        throw new TransportError(
            "invalid_response",
            "Backend delivered an invalid core event envelope.",
            transportKind
        );
    }
    return {
        event: /** @type {CoreEvent} */ (event),
        seq: /** @type {number} */ (record.seq),
        source: /** @type {string} */ (record.source),
        vaultEpoch: /** @type {number} */ (record.vaultEpoch),
    };
}

/**
 * Validates a document detail payload returned by any backend transport.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {DocumentDetail}
 */
export function normalizeDocumentDetail(payload, transportKind) {
    if (typeof payload !== "object" || payload === null) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid document payload.",
            transportKind
        );
    }

    const record = /** @type {Record<string, unknown>} */ (payload);
    const hasDocument =
        typeof record.document === "object" &&
        record.document !== null &&
        typeof /** @type {Record<string, unknown>} */ (record.document).id === "string";
    const hasValidFields =
        hasDocument &&
        typeof record.rawNom === "string" &&
        typeof record.relativePath === "string" &&
        Array.isArray(record.backlinks) &&
        Array.isArray(record.outgoingLinks) &&
        Array.isArray(record.queryResults);

    if (!hasValidFields) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid document payload.",
            transportKind
        );
    }

    const title =
        typeof record.title === "string" && record.title.length > 0
            ? record.title
            : extractTitleFromRelativePath(/** @type {string} */ (record.relativePath));

    return /** @type {DocumentDetail} */ ({
        ...record,
        stats: normalizeIndexStats(record.stats, transportKind),
        title,
    });
}

/**
 * Validates an array of indexed document summary rows.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {Array<DocumentSummary>}
 */
export function normalizeDocumentList(payload, transportKind) {
    if (!Array.isArray(payload)) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid document list.",
            transportKind
        );
    }
    return /** @type {Array<DocumentSummary>} */ (payload);
}

/**
 * Validates an array of local file handling preferences.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {Array<FileHandlerPreference>}
 */
export function normalizeFileHandlerList(payload, transportKind) {
    if (!Array.isArray(payload)) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid file handler list.",
            transportKind
        );
    }
    const entries = [];
    for (const entry of payload) {
        entries.push(normalizeFileHandlerEntry(entry, transportKind));
    }
    return entries;
}

/**
 * Validates an array of normalized relative vault folder paths.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {Array<string>}
 */
export function normalizeFolderList(payload, transportKind) {
    if (!Array.isArray(payload) || !payload.every((entry) => typeof entry === "string")) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid folder list.",
            transportKind
        );
    }
    return payload;
}

/**
 * Validates an aggregate SQLite index statistics payload.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {IndexStats}
 */
export function normalizeIndexStats(payload, transportKind) {
    if (typeof payload !== "object" || payload === null) {
        throw new TransportError(
            "invalid_response",
            "Backend returned invalid index statistics.",
            transportKind
        );
    }

    const record = /** @type {Record<string, unknown>} */ (payload);
    const validNumbers =
        Number.isFinite(record.blockCount) &&
        Number.isFinite(record.brokenLinkCount) &&
        Number.isFinite(record.documentCount) &&
        Number.isFinite(record.linkCount) &&
        Number.isFinite(record.templateCount);

    if (!validNumbers) {
        throw new TransportError(
            "invalid_response",
            "Backend returned invalid index statistics.",
            transportKind
        );
    }

    return {
        blockCount: /** @type {number} */ (record.blockCount),
        brokenLinkCount: /** @type {number} */ (record.brokenLinkCount),
        documentCount: /** @type {number} */ (record.documentCount),
        linkCount: /** @type {number} */ (record.linkCount),
        templateCount: /** @type {number} */ (record.templateCount),
    };
}

/**
 * Validates a diagnostic log emission outcome payload.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {LogRecordResponse}
 */
export function normalizeLogRecordResponse(payload, transportKind) {
    if (typeof payload !== "object" || payload === null) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid log record response.",
            transportKind
        );
    }
    const record = /** @type {Record<string, unknown>} */ (payload);
    if (typeof record.recorded !== "boolean") {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid log record response.",
            transportKind
        );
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
    if (typeof payload !== "object" || payload === null) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid log snapshot payload.",
            transportKind
        );
    }
    const record = /** @type {Record<string, unknown>} */ (payload);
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
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid log snapshot payload.",
            transportKind
        );
    }

    const lines = /** @type {Array<Record<string, unknown>>} */ (record.lines).map((entry) => ({
        isHeader: Boolean(entry?.isHeader),
        level: typeof entry?.level === "string" ? entry.level : null,
        sourceLabel: typeof entry?.sourceLabel === "string" ? entry.sourceLabel : null,
        text: typeof entry?.text === "string" ? entry.text : "",
    }));
    const rawPluginSources = /** @type {Array<unknown>} */ (record.pluginSources);

    return {
        activeFileName: /** @type {string} */ (record.activeFileName),
        activeFilePath: /** @type {string | null} */ (record.activeFilePath ?? null),
        enabled: /** @type {boolean} */ (record.enabled),
        errorCount: /** @type {number} */ (record.errorCount),
        headerSummary: /** @type {string} */ (record.headerSummary),
        includePlugins: /** @type {boolean} */ (record.includePlugins),
        lines,
        metadata: /** @type {LogMetadata} */ (record.metadata),
        minimumLevel: /** @type {string} */ (record.minimumLevel),
        pluginSources: /** @type {Array<string>} */ (
            rawPluginSources.filter((entry) => typeof entry === "string")
        ),
        revision: /** @type {number} */ (record.revision),
        totalEntries: /** @type {number} */ (record.totalEntries),
        warningCount: /** @type {number} */ (record.warningCount),
    };
}

/**
 * Validates a moved or renamed vault file payload returned by `moveVaultFile` or `pluginMoveVaultFile`.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {MovedVaultFile}
 */
export function normalizeMovedVaultFile(payload, transportKind) {
    if (typeof payload !== "object" || payload === null) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid moved vault file payload.",
            transportKind
        );
    }
    const record = /** @type {Record<string, unknown>} */ (payload);
    const hasValidCoreFields =
        typeof record.fileName === "string" &&
        typeof record.isNom === "boolean" &&
        typeof record.newRelativePath === "string" &&
        typeof record.oldRelativePath === "string" &&
        Number.isFinite(record.sizeBytes);
    const hasValidDocumentId =
        record.documentId === null ||
        record.documentId === undefined ||
        typeof record.documentId === "string";
    if (!hasValidCoreFields || !hasValidDocumentId) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid moved vault file payload.",
            transportKind
        );
    }
    const documentDetail =
        record.document !== null && record.document !== undefined
            ? normalizeDocumentDetail(record.document, transportKind)
            : null;
    return {
        document: documentDetail,
        documentId: /** @type {string | null} */ (record.documentId ?? null),
        fileName: /** @type {string} */ (record.fileName),
        isNom: /** @type {boolean} */ (record.isNom),
        newRelativePath: /** @type {string} */ (record.newRelativePath),
        oldRelativePath: /** @type {string} */ (record.oldRelativePath),
        sizeBytes: /** @type {number} */ (record.sizeBytes),
    };
}

/**
 * Validates a structured `.nom` syntax or validation diagnostic payload.
 * @param {unknown} payload Raw deserialized diagnostic.
 * @param {string} transportKind Origin transport identifier.
 * @returns {NomDiagnostic}
 */
export function normalizeNomDiagnostic(payload, transportKind) {
    if (typeof payload !== "object" || payload === null) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid .nom diagnostic payload.",
            transportKind
        );
    }
    const record = /** @type {Record<string, unknown>} */ (payload);
    const valid =
        typeof record.code === "string" &&
        record.code.length > 0 &&
        typeof record.message === "string" &&
        record.message.length > 0 &&
        Number.isFinite(record.startLine) &&
        /** @type {number} */ (record.startLine) >= 1 &&
        Number.isFinite(record.startColumn) &&
        /** @type {number} */ (record.startColumn) >= 1 &&
        Number.isFinite(record.endLine) &&
        /** @type {number} */ (record.endLine) >= 1 &&
        Number.isFinite(record.endColumn) &&
        /** @type {number} */ (record.endColumn) >= 1 &&
        Number.isFinite(record.startOffset) &&
        /** @type {number} */ (record.startOffset) >= 0 &&
        Number.isFinite(record.endOffset) &&
        /** @type {number} */ (record.endOffset) >= 0;
    if (!valid) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid .nom diagnostic payload.",
            transportKind
        );
    }
    return {
        code: /** @type {string} */ (record.code),
        endColumn: /** @type {number} */ (record.endColumn),
        endLine: /** @type {number} */ (record.endLine),
        endOffset: /** @type {number} */ (record.endOffset),
        message: /** @type {string} */ (record.message),
        startColumn: /** @type {number} */ (record.startColumn),
        startLine: /** @type {number} */ (record.startLine),
        startOffset: /** @type {number} */ (record.startOffset),
    };
}

/**
 * Validates the four-way classified vault file payload returned by `openVaultFile`.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {OpenedVaultFile}
 */
export function normalizeOpenedVaultFile(payload, transportKind) {
    if (typeof payload !== "object" || payload === null) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid vault file payload.",
            transportKind
        );
    }

    const record = /** @type {Record<string, unknown>} */ (payload);
    if (typeof record.kind !== "string" || typeof record.relativePath !== "string") {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid vault file payload.",
            transportKind
        );
    }

    if (record.kind === "invalid_nom") {
        if (typeof record.rawNom !== "string" || !Number.isFinite(record.sizeBytes)) {
            throw new TransportError(
                "invalid_response",
                "Backend returned an invalid malformed .nom payload.",
                transportKind
            );
        }
        const title =
            typeof record.title === "string" && record.title.length > 0
                ? record.title
                : extractTitleFromRelativePath(record.relativePath);
        const fileName =
            typeof record.fileName === "string" && record.fileName.length > 0
                ? record.fileName
                : record.relativePath.split("/").pop() ?? record.relativePath;
        return {
            diagnostic: normalizeNomDiagnostic(record.diagnostic, transportKind),
            fileName,
            kind: "invalid_nom",
            rawNom: record.rawNom,
            relativePath: record.relativePath,
            sizeBytes: /** @type {number} */ (record.sizeBytes),
            title,
        };
    }

    if (record.kind === "native_nom") {
        return {
            detail: normalizeDocumentDetail(record.detail, transportKind),
            kind: "native_nom",
            relativePath: record.relativePath,
        };
    }

    if (record.kind === "plugin_handled") {
        if (typeof record.pluginId !== "string" || !Number.isFinite(record.sizeBytes)) {
            throw new TransportError(
                "invalid_response",
                "Backend returned an invalid plugin file payload.",
                transportKind
            );
        }
        return /** @type {OpenedPluginHandledFile} */ (/** @type {unknown} */ (record));
    }

    if (record.kind === "raw_text") {
        if (typeof record.content !== "string" || !Number.isFinite(record.sizeBytes)) {
            throw new TransportError(
                "invalid_response",
                "Backend returned an invalid raw text payload.",
                transportKind
            );
        }
        return /** @type {OpenedRawTextFile} */ (/** @type {unknown} */ (record));
    }

    if (record.kind === "binary_unsupported") {
        if (typeof record.detectedType !== "string" || !Number.isFinite(record.sizeBytes)) {
            throw new TransportError(
                "invalid_response",
                "Backend returned an invalid binary fallback payload.",
                transportKind
            );
        }
        return /** @type {OpenedBinaryUnsupportedFile} */ (/** @type {unknown} */ ({
            ...record,
            extension: typeof record.extension === "string" ? record.extension : null,
            folderPath: typeof record.folderPath === "string" ? record.folderPath : "",
            isKnownExtension: Boolean(record.isKnownExtension),
        }));
    }

    if (record.kind === "external_open") {
        if (typeof record.detectedType !== "string" || !Number.isFinite(record.sizeBytes)) {
            throw new TransportError(
                "invalid_response",
                "Backend returned an invalid external open payload.",
                transportKind
            );
        }
        return {
            detectedType: record.detectedType,
            extension: typeof record.extension === "string" ? record.extension : null,
            fileName: typeof record.fileName === "string" ? record.fileName : "",
            folderPath: typeof record.folderPath === "string" ? record.folderPath : "",
            kind: "external_open",
            relativePath: record.relativePath,
            sizeBytes: /** @type {number} */ (record.sizeBytes),
            syncRules: /** @type {ResolvedSyncRules | null} */ (record.syncRules ?? null),
        };
    }

    throw new TransportError(
        "invalid_response",
        "Backend returned an unrecognized vault file classification.",
        transportKind
    );
}

/**
 * Normalizes an optional string argument by trimming whitespace and collapsing empty strings to null.
 * @param {unknown} rawValue Candidate string value.
 * @returns {string | null}
 */
export function normalizeOptionalTrimmedString(rawValue) {
    if (typeof rawValue !== "string") {
        return null;
    }
    const trimmed = rawValue.trim();
    return trimmed.length > 0 ? trimmed : null;
}

/**
 * Normalizes a single picked filesystem path or content URI returned by a native file or folder dialog.
 * @param {unknown} payload Raw deserialized dialog return value.
 * @returns {string | null}
 */
export function normalizePickedPath(payload) {
    if (typeof payload !== "string") {
        return null;
    }
    return payload.trim().length > 0 ? payload : null;
}

/**
 * Validates and filters a list of picked file paths or URIs returned by `pick_files`.
 * @param {unknown} payload Raw deserialized dialog return value.
 * @param {string} transportKind Origin transport identifier.
 * @returns {Array<string>}
 */
export function normalizePickedPathList(payload, transportKind) {
    if (payload === null || payload === undefined) {
        return [];
    }
    if (!Array.isArray(payload)) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid file picker list.",
            transportKind
        );
    }
    const normalized = [];
    for (const entry of payload) {
        if (typeof entry === "string" && entry.trim().length > 0) {
            normalized.push(entry);
        }
    }
    return normalized;
}

/**
 * Validates native platform OS dialog and opener capabilities returned by `get_platform_capabilities`.
 * @param {unknown} payload Raw deserialized capabilities payload.
 * @param {string} transportKind Origin transport identifier.
 * @returns {PlatformCapabilities}
 */
export function normalizePlatformCapabilities(payload, transportKind) {
    if (typeof payload !== "object" || payload === null) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid platform capabilities payload.",
            transportKind
        );
    }
    const record = /** @type {Record<string, unknown>} */ (payload);
    const valid =
        typeof record.externalOpenSupported === "boolean" &&
        typeof record.fileChooserSupported === "boolean" &&
        typeof record.folderPickerSupported === "boolean" &&
        typeof record.iosArchitectedUntested === "boolean" &&
        typeof record.platform === "string" &&
        record.platform.length > 0 &&
        typeof record.revealInExplorerSupported === "boolean";
    if (!valid) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid platform capabilities payload.",
            transportKind
        );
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
    if (typeof payload !== "object" || payload === null) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid plugin descriptor.",
            transportKind
        );
    }
    const record = /** @type {Record<string, unknown>} */ (payload);
    const valid =
        typeof record.id === "string" &&
        typeof record.name === "string" &&
        typeof record.origin === "string" &&
        typeof record.riskLevel === "string" &&
        typeof record.status === "string";
    if (!valid) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid plugin descriptor.",
            transportKind
        );
    }
    const wasmMode =
        record.wasmMode === "optional" ||
        record.wasmMode === "required" ||
        record.wasmMode === "none"
            ? record.wasmMode
            : record.wasmDeclared
              ? "optional"
              : "none";
    const enabled =
        typeof record.enabled === "boolean" ? record.enabled : record.status !== "disabled";
    const active =
        typeof record.active === "boolean"
            ? record.active
            : enabled &&
              record.status !== "disabled" &&
              record.status !== "disabled_by_external_policy" &&
              record.status !== "disabled_by_wasm" &&
              !(record.status === "pending_wasm_approval" && wasmMode === "required");
    const wasmApproved =
        typeof record.wasmApproved === "boolean"
            ? record.wasmApproved
            : Boolean(record.wasmDeclared) &&
              (record.origin === "core" || Boolean(record.wasmEnabled));
    return /** @type {PluginDescriptor} */ ({
        ...record,
        active,
        enabled,
        required: Boolean(record.required),
        uiSlots: Array.isArray(record.uiSlots) ? record.uiSlots : [],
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
    if (!Array.isArray(payload)) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid plugin list.",
            transportKind
        );
    }
    return payload.map((entry) => normalizePluginDescriptor(entry, transportKind));
}

/**
 * Validates a tagged raw `.nom` save result returned by `saveRawNomFile`.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {RawNomSaveResult}
 */
export function normalizeRawNomSaveResult(payload, transportKind) {
    if (typeof payload !== "object" || payload === null) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid raw .nom save payload.",
            transportKind
        );
    }
    const record = /** @type {Record<string, unknown>} */ (payload);
    if (record.status === "valid") {
        return {
            detail: normalizeDocumentDetail(record.detail, transportKind),
            status: "valid",
        };
    }
    if (record.status === "invalid") {
        if (typeof record.rawNom !== "string" || typeof record.relativePath !== "string") {
            throw new TransportError(
                "invalid_response",
                "Backend returned an invalid raw .nom save payload.",
                transportKind
            );
        }
        const title =
            typeof record.title === "string" && record.title.length > 0
                ? record.title
                : extractTitleFromRelativePath(record.relativePath);
        return {
            diagnostic: normalizeNomDiagnostic(record.diagnostic, transportKind),
            rawNom: record.rawNom,
            relativePath: record.relativePath,
            stats: normalizeIndexStats(record.stats, transportKind),
            status: "invalid",
            title,
        };
    }
    throw new TransportError(
        "invalid_response",
        "Backend returned an unrecognized raw .nom save status.",
        transportKind
    );
}

/**
 * Validates a live raw `.nom` validation response returned by `validateRawNom`.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {RawNomValidation}
 */
export function normalizeRawNomValidation(payload, transportKind) {
    if (typeof payload !== "object" || payload === null) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid raw .nom validation payload.",
            transportKind
        );
    }
    const record = /** @type {Record<string, unknown>} */ (payload);
    if (typeof record.valid !== "boolean") {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid raw .nom validation payload.",
            transportKind
        );
    }
    const diagnostic =
        record.diagnostic !== null && record.diagnostic !== undefined
            ? normalizeNomDiagnostic(record.diagnostic, transportKind)
            : null;
    if (!record.valid && diagnostic === null) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid raw .nom validation payload.",
            transportKind
        );
    }
    return {
        diagnostic,
        valid: record.valid,
    };
}

/**
 * Validates a saved raw-text file payload.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {RawTextFileDetail}
 */
export function normalizeRawTextFileDetail(payload, transportKind) {
    if (typeof payload !== "object" || payload === null) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid raw text save payload.",
            transportKind
        );
    }
    const record = /** @type {Record<string, unknown>} */ (payload);
    if (
        typeof record.content !== "string" ||
        typeof record.relativePath !== "string" ||
        !Number.isFinite(record.sizeBytes)
    ) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid raw text save payload.",
            transportKind
        );
    }
    return /** @type {RawTextFileDetail} */ (/** @type {unknown} */ (record));
}

/**
 * Validates a renamed folder payload returned by `renameFolder` or `pluginRenameFolder`.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {RenamedFolder}
 */
export function normalizeRenamedFolder(payload, transportKind) {
    if (typeof payload !== "object" || payload === null) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid renamed folder payload.",
            transportKind
        );
    }
    const record = /** @type {Record<string, unknown>} */ (payload);
    const hasValidCoreFields =
        typeof record.oldRelativePath === "string" &&
        typeof record.newRelativePath === "string" &&
        Number.isFinite(record.movedDocumentCount) &&
        /** @type {number} */ (record.movedDocumentCount) >= 0;
    if (!hasValidCoreFields) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid renamed folder payload.",
            transportKind
        );
    }
    return {
        folders: normalizeFolderList(record.folders, transportKind),
        movedDocumentCount: /** @type {number} */ (record.movedDocumentCount),
        newRelativePath: /** @type {string} */ (record.newRelativePath),
        oldRelativePath: /** @type {string} */ (record.oldRelativePath),
    };
}

/**
 * Validates the runtime status payload shape returned by any backend transport.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {RuntimeStatus}
 */
export function normalizeRuntimeStatus(payload, transportKind) {
    if (typeof payload !== "object" || payload === null) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid runtime status payload.",
            transportKind
        );
    }

    const record = /** @type {Record<string, unknown>} */ (payload);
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
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid runtime status payload.",
            transportKind
        );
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

    return {
        applicationName: /** @type {string} */ (record.applicationName),
        coreVersion: /** @type {string} */ (record.coreVersion),
        eventSeq: Number.isFinite(record.eventSeq) ? /** @type {number} */ (record.eventSeq) : 0,
        externalPluginsPath: resolvedExternalPluginsPath,
        health: /** @type {string} */ (record.health),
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
    if (typeof payload !== "object" || payload === null) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid server status payload.",
            transportKind
        );
    }
    const record = /** @type {Record<string, unknown>} */ (payload);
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
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid server status payload.",
            transportKind
        );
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
 * Validates resolved declarative sync rules returned for a vault path.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {ResolvedSyncRules}
 */
export function normalizeSyncRules(payload, transportKind) {
    if (typeof payload !== "object" || payload === null) {
        throw new TransportError(
            "invalid_response",
            "Backend returned invalid sync rules.",
            transportKind
        );
    }
    const record = /** @type {Record<string, unknown>} */ (payload);
    if (typeof record.rules !== "object" || record.rules === null) {
        throw new TransportError(
            "invalid_response",
            "Backend returned invalid sync rules.",
            transportKind
        );
    }
    return /** @type {ResolvedSyncRules} */ (/** @type {unknown} */ (record));
}

/**
 * Validates and resolves an HTTP request timeout in milliseconds.
 * @param {unknown} rawTimeout Candidate timeout value.
 * @returns {number}
 */
export function normalizeTimeoutMs(rawTimeout) {
    if (rawTimeout === undefined) {
        return DEFAULT_TIMEOUT_MS;
    }
    if (typeof rawTimeout !== "number" || !Number.isFinite(rawTimeout) || rawTimeout <= 0) {
        throw new TransportError(
            "invalid_timeout",
            "Request timeout must be a finite positive number.",
            "http"
        );
    }
    return rawTimeout;
}

/**
 * Normalizes a backend rejection value into a typed `TransportError`.
 * @param {unknown} rawError Caught rejection value.
 * @param {string} transportKind Origin transport identifier.
 * @returns {TransportError}
 */
export function normalizeTransportError(rawError, transportKind) {
    if (rawError instanceof TransportError) {
        return rawError;
    }
    if (typeof rawError === "object" && rawError !== null) {
        const record = /** @type {Record<string, unknown>} */ (rawError);
        const code =
            typeof record.code === "string" && record.code.length > 0
                ? record.code
                : "transport_error";
        const message =
            typeof record.message === "string" && record.message.length > 0
                ? record.message
                : "Backend request failed.";
        return new TransportError(code, message, transportKind);
    }
    return new TransportError("transport_error", "Backend request failed.", transportKind);
}

/**
 * Validates a base64 binary vault file payload.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {VaultBinaryFile}
 */
export function normalizeVaultBinaryFile(payload, transportKind) {
    if (typeof payload !== "object" || payload === null) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid binary file payload.",
            transportKind
        );
    }
    const record = /** @type {Record<string, unknown>} */ (payload);
    if (
        typeof record.bytesBase64 !== "string" ||
        typeof record.relativePath !== "string" ||
        !Number.isFinite(record.sizeBytes)
    ) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid binary file payload.",
            transportKind
        );
    }
    return /** @type {VaultBinaryFile} */ (/** @type {unknown} */ (record));
}

/**
 * Validates an array of vault file entries (`.nom` and non-`.nom`).
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {Array<VaultFileEntry>}
 */
export function normalizeVaultFileList(payload, transportKind) {
    if (!Array.isArray(payload)) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid vault file list.",
            transportKind
        );
    }
    return /** @type {Array<VaultFileEntry>} */ (payload);
}

/**
 * Validates a vault mutation payload returned by `createVault`, `renameVault`, or `moveVault`.
 * @param {unknown} payload Raw deserialized mutation payload.
 * @param {string} transportKind Origin transport identifier.
 * @returns {VaultMutationResult}
 */
export function normalizeVaultMutationResult(payload, transportKind) {
    if (typeof payload !== "object" || payload === null) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid vault mutation payload.",
            transportKind
        );
    }
    const record = /** @type {Record<string, unknown>} */ (payload);
    if (typeof record.activeVaultChanged !== "boolean") {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid vault mutation payload.",
            transportKind
        );
    }
    return {
        activeVaultChanged: record.activeVaultChanged,
        registry: normalizeVaultRegistrySnapshot(record.registry, transportKind),
        snapshot:
            record.snapshot === null || record.snapshot === undefined
                ? null
                : normalizeVaultSnapshot(record.snapshot, transportKind),
        vault: normalizeVaultEntry(record.vault, transportKind),
    };
}

/**
 * Validates a known-vault registry snapshot payload returned by `listVaults` or `removeVaultFromList`.
 * @param {unknown} payload Raw deserialized vault registry snapshot.
 * @param {string} transportKind Origin transport identifier.
 * @returns {VaultRegistrySnapshot}
 */
export function normalizeVaultRegistrySnapshot(payload, transportKind) {
    if (typeof payload !== "object" || payload === null) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid vault registry snapshot.",
            transportKind
        );
    }
    const record = /** @type {Record<string, unknown>} */ (payload);
    const validIds =
        (record.activeVaultId === null ||
            record.activeVaultId === undefined ||
            typeof record.activeVaultId === "string") &&
        (record.activeVaultPath === null ||
            record.activeVaultPath === undefined ||
            typeof record.activeVaultPath === "string") &&
        Array.isArray(record.vaults);
    if (!validIds) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid vault registry snapshot.",
            transportKind
        );
    }
    const rawVaults = /** @type {Array<unknown>} */ (record.vaults);
    return {
        activeVaultId: /** @type {string | null} */ (record.activeVaultId ?? null),
        activeVaultPath: /** @type {string | null} */ (record.activeVaultPath ?? null),
        vaults: rawVaults.map((entry) => normalizeVaultEntry(entry, transportKind)),
    };
}

/**
 * Validates a vault snapshot payload returned by `openVault`.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {VaultSnapshot}
 */
export function normalizeVaultSnapshot(payload, transportKind) {
    if (typeof payload !== "object" || payload === null) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid vault snapshot.",
            transportKind
        );
    }

    const record = /** @type {Record<string, unknown>} */ (payload);
    if (typeof record.vaultPath !== "string") {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid vault snapshot.",
            transportKind
        );
    }

    const files =
        record.files === undefined ? [] : normalizeVaultFileList(record.files, transportKind);
    const folders =
        record.folders === undefined
            ? []
            : normalizeFolderList(record.folders, transportKind);

    return {
        documents: normalizeDocumentList(record.documents, transportKind),
        files,
        folders,
        stats: normalizeIndexStats(record.stats, transportKind),
        vaultPath: record.vaultPath,
    };
}

/**
 * Validates desktop/mobile window frame state returned by `window_get_state` or `window_toggle_maximize`.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {WindowState}
 */
export function normalizeWindowState(payload, transportKind) {
    if (typeof payload !== "object" || payload === null) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid window state payload.",
            transportKind
        );
    }
    const record = /** @type {Record<string, unknown>} */ (payload);
    const valid =
        typeof record.available === "boolean" &&
        typeof record.decorated === "boolean" &&
        typeof record.frameMode === "string" &&
        typeof record.maximized === "boolean" &&
        typeof record.platform === "string";
    if (!valid) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid window state payload.",
            transportKind
        );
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
 * Sanitizes native file open or save dialog options into a deterministic camelCase payload.
 * @param {unknown} rawOptions Candidate picker options object.
 * @returns {{ defaultFileName: string | null, filters: Array<{ extensions: Array<string>, name: string }>, initialPath: string | null, title: string | null }}
 */
export function sanitizeFilePickerOptions(rawOptions) {
    const record =
        typeof rawOptions === "object" && rawOptions !== null
            ? /** @type {Record<string, unknown>} */ (rawOptions)
            : null;
    return {
        defaultFileName: normalizeOptionalTrimmedString(record?.defaultFileName),
        filters: sanitizeFilePickerFilters(record?.filters),
        initialPath: normalizeOptionalTrimmedString(record?.initialPath),
        title: normalizeOptionalTrimmedString(record?.title),
    };
}

/**
 * Derives a document's display title from its relative `.nom` path filename stem.
 * @param {string} relativePath Normalized relative `.nom` path.
 * @returns {string}
 */
function extractTitleFromRelativePath(relativePath) {
    if (typeof relativePath !== "string" || relativePath.length === 0) {
        return "";
    }
    const normalized = relativePath.replace(BACKSLASH_PATTERN, "/");
    const lastSlash = normalized.lastIndexOf("/");
    const fileName = lastSlash === -1 ? normalized : normalized.slice(lastSlash + 1);
    if (fileName.toLowerCase().endsWith(".nom")) {
        return fileName.slice(0, -4);
    }
    return fileName;
}

/**
 * Validates one local file handling preference entry returned by `listFileHandlers` or `setFileHandler`.
 * @param {unknown} payload Raw deserialized preference row.
 * @param {string} transportKind Origin transport identifier.
 * @returns {FileHandlerPreference}
 */
function normalizeFileHandlerEntry(payload, transportKind) {
    if (typeof payload !== "object" || payload === null) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid file handler preference.",
            transportKind
        );
    }
    const record = /** @type {Record<string, unknown>} */ (payload);
    const hasValidStrings =
        typeof record.extension === "string" &&
        typeof record.effectiveHandler === "string" &&
        typeof record.isBinary === "boolean" &&
        Array.isArray(record.availablePlugins);
    const hasValidOptional =
        (record.configuredHandler === null ||
            record.configuredHandler === undefined ||
            typeof record.configuredHandler === "string") &&
        (record.defaultPluginId === null ||
            record.defaultPluginId === undefined ||
            typeof record.defaultPluginId === "string");
    if (!hasValidStrings || !hasValidOptional) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid file handler preference.",
            transportKind
        );
    }
    const rawAvailablePlugins = /** @type {Array<unknown>} */ (record.availablePlugins);
    const availablePlugins = [];
    for (const option of rawAvailablePlugins) {
        availablePlugins.push(normalizeFileHandlerOption(option, transportKind));
    }
    return {
        availablePlugins,
        configuredHandler: /** @type {string | null} */ (record.configuredHandler ?? null),
        defaultPluginId: /** @type {string | null} */ (record.defaultPluginId ?? null),
        effectiveHandler: /** @type {string} */ (record.effectiveHandler),
        extension: /** @type {string} */ (record.extension),
        isBinary: /** @type {boolean} */ (record.isBinary),
    };
}

/**
 * Validates one active plugin handler choice inside a file handler preference entry.
 * @param {unknown} payload Raw deserialized plugin option.
 * @param {string} transportKind Origin transport identifier.
 * @returns {{ handlerId: string, origin: string, pluginId: string, pluginName: string }}
 */
function normalizeFileHandlerOption(payload, transportKind) {
    if (typeof payload !== "object" || payload === null) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid file handler plugin option.",
            transportKind
        );
    }
    const record = /** @type {Record<string, unknown>} */ (payload);
    if (
        typeof record.handlerId !== "string" ||
        typeof record.origin !== "string" ||
        typeof record.pluginId !== "string" ||
        typeof record.pluginName !== "string"
    ) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid file handler plugin option.",
            transportKind
        );
    }
    return {
        handlerId: record.handlerId,
        origin: record.origin,
        pluginId: record.pluginId,
        pluginName: record.pluginName,
    };
}

/**
 * Validates one registered vault entry returned by vault management endpoints.
 * @param {unknown} payload Raw deserialized vault entry.
 * @param {string} transportKind Origin transport identifier.
 * @returns {{ id: string, name: string, parentPath: string, path: string }}
 */
function normalizeVaultEntry(payload, transportKind) {
    if (typeof payload !== "object" || payload === null) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid vault entry.",
            transportKind
        );
    }
    const record = /** @type {Record<string, unknown>} */ (payload);
    if (
        typeof record.id !== "string" ||
        typeof record.name !== "string" ||
        typeof record.parentPath !== "string" ||
        typeof record.path !== "string"
    ) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid vault entry.",
            transportKind
        );
    }
    return {
        id: record.id,
        name: record.name,
        parentPath: record.parentPath,
        path: record.path,
    };
}

/**
 * Sanitizes one candidate file extension filter group for native OS file dialogs.
 * @param {unknown} rawFilter Candidate filter entry.
 * @returns {{ extensions: Array<string>, name: string } | null}
 */
function sanitizeFilePickerFilter(rawFilter) {
    if (typeof rawFilter !== "object" || rawFilter === null) {
        return null;
    }
    const record = /** @type {Record<string, unknown>} */ (rawFilter);
    const name = normalizeOptionalTrimmedString(record.name);
    if (name === null || !Array.isArray(record.extensions)) {
        return null;
    }
    const extensions = [];
    for (const candidate of record.extensions) {
        const cleaned = normalizeOptionalTrimmedString(candidate);
        if (cleaned !== null) {
            extensions.push(cleaned);
        }
    }
    if (extensions.length === 0) {
        return null;
    }
    return { extensions, name };
}

/**
 * Sanitizes an array of candidate file extension filters without mutating caller inputs.
 * @param {unknown} rawFilters Candidate filter list.
 * @returns {Array<{ extensions: Array<string>, name: string }>}
 */
function sanitizeFilePickerFilters(rawFilters) {
    if (!Array.isArray(rawFilters)) {
        return [];
    }
    const filters = [];
    for (const candidate of rawFilters) {
        const cleaned = sanitizeFilePickerFilter(candidate);
        if (cleaned !== null) {
            filters.push(cleaned);
        }
    }
    return filters;
}
