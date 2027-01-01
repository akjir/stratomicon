// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Shared transport error type, primitive payload guards, URL/path helpers, native picker sanitizers,
 * and plugin-safe command routing used across all Stratomicon transport modules.
 */

const ALLOWED_HTTP_PROTOCOLS = new Set(["http:", "https:"]);
const BIDI_OR_CONTROL_PATTERN =
    /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c]/;
const DEFAULT_TIMEOUT_MS = 10000;
const FORBIDDEN_LOG_FIELD_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const LEADING_DOT_SLASH_PATTERN = /^\.\//;
const MAX_EXTERNAL_URL_BYTES = 2048;
const MAX_LOCAL_PATH_BYTES = 2048;
const MAX_LOG_FIELD_COUNT = 24;
const MAX_LOG_FIELD_KEY_CHARS = 64;
const MAX_LOG_FIELD_VALUE_CHARS = 512;
const MAX_PLUGIN_LOG_BATCH_SIZE = 32;
const PLUGIN_ID_URL_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const TRAILING_SLASH_PATTERN = /\/+$/;
const URL_PORT_PATTERN = /^[1-9]\d{0,4}$/;
const UTF8_DECODER_FATAL = new TextDecoder("utf-8", { fatal: true });
const UTF8_ENCODER = new TextEncoder();
const WINDOWS_DRIVE_COLON_PATTERN = /^[A-Za-z]:/;
const WINDOWS_DRIVE_PREFIX_PATTERN = /^[A-Za-z]:[/\\]/;
const WINDOWS_FILE_URI_BARE_DRIVE_PATTERN = /^\/[A-Za-z]:$/;
const WINDOWS_FILE_URI_DRIVE_PATTERN = /^\/[A-Za-z]:[/\\]/;

/** @type {Map<string, (adapter: StratomiconTransport, parameters: Record<string, any>) => Promise<unknown>>} */
const TRANSPORT_CALL_HANDLERS = new Map([
    [
        "create_binary_vault_file",
        (adapter, parameters) =>
            resolveOptionalTransportCall(
                adapter.createBinaryVaultFile?.(parameters.relativePath, parameters.bytesBase64 ?? ""),
                adapter.kind
            ),
    ],
    [
        "create_raw_text_file",
        (adapter, parameters) =>
            resolveOptionalTransportCall(
                adapter.createRawTextFile?.(parameters.relativePath, parameters.content ?? ""),
                adapter.kind
            ),
    ],
    ["get_active_schema", (adapter) => adapter.getActiveSchema()],
    [
        "get_link_graph",
        (adapter, parameters) =>
            resolveOptionalTransportCall(
                adapter.getLinkGraph?.(parameters.request ?? {}),
                adapter.kind
            ),
    ],
    ["get_sync_rules_for", (adapter, parameters) => adapter.getSyncRulesFor(parameters.relativePath)],
    [
        "get_vault_snapshot",
        (adapter) => resolveOptionalTransportCall(adapter.getVaultSnapshot?.(), adapter.kind),
    ],
    [
        "invoke_plugin_command",
        (adapter, parameters) =>
            adapter.invokePluginCommand(parameters.pluginId, parameters.command, parameters.payload),
    ],
    [
        "list_entities_page",
        (adapter, parameters) =>
            resolveOptionalTransportCall(
                adapter.listEntitiesPage?.(parameters.filter ?? {}),
                adapter.kind
            ),
    ],
    ["list_plugins", (adapter) => adapter.listPlugins()],
    ["list_vault_files", (adapter) => adapter.listVaultFiles()],
    [
        "list_vault_files_page",
        (adapter, parameters) =>
            resolveOptionalTransportCall(
                adapter.listVaultFilesPage?.(parameters.filter ?? {}),
                adapter.kind
            ),
    ],
    [
        "open_file_externally",
        (adapter, parameters) => adapter.openFileExternally(parameters.relativePath),
    ],
    [
        "open_vault_file",
        (adapter, parameters) =>
            adapter.openVaultFile(parameters.relativePath, parameters.mimeType ?? null),
    ],
    [
        "plugin_batch_update_vault_file_tags",
        (adapter, parameters) =>
            resolveOptionalTransportCall(
                adapter.pluginBatchUpdateVaultFileTags?.(
                    parameters.pluginId,
                    Array.isArray(parameters.relativePaths) ? parameters.relativePaths : [],
                    Array.isArray(parameters.addTags) ? parameters.addTags : [],
                    Array.isArray(parameters.removeTags) ? parameters.removeTags : []
                ),
                adapter.kind
            ),
    ],
    ["plugin_clear_logs", (adapter, parameters) => adapter.pluginClearLogs(parameters.pluginId)],
    [
        "plugin_clear_workspace_state",
        (adapter, parameters) =>
            resolveOptionalTransportCall(
                adapter.pluginClearWorkspaceState?.(
                    parameters.pluginId,
                    parameters.expectedVaultEpoch ?? null
                ),
                adapter.kind
            ),
    ],
    [
        "plugin_copy_folder",
        (adapter, parameters) =>
            resolveOptionalTransportCall(
                adapter.pluginCopyFolder?.(
                    parameters.pluginId,
                    parameters.sourceRelativePath,
                    parameters.targetRelativePath
                ),
                adapter.kind
            ),
    ],
    [
        "plugin_copy_vault_file",
        (adapter, parameters) =>
            resolveOptionalTransportCall(
                adapter.pluginCopyVaultFile?.(
                    parameters.pluginId,
                    parameters.sourceRelativePath,
                    parameters.targetRelativePath
                ),
                adapter.kind
            ),
    ],
    [
        "plugin_create_binary_vault_file",
        (adapter, parameters) =>
            resolveOptionalTransportCall(
                adapter.pluginCreateBinaryVaultFile?.(
                    parameters.pluginId,
                    parameters.relativePath,
                    parameters.bytesBase64 ?? ""
                ),
                adapter.kind
            ),
    ],
    [
        "plugin_create_raw_text_file",
        (adapter, parameters) =>
            resolveOptionalTransportCall(
                adapter.pluginCreateRawTextFile?.(
                    parameters.pluginId,
                    parameters.relativePath,
                    parameters.content ?? ""
                ),
                adapter.kind
            ),
    ],
    [
        "plugin_delete_folder",
        (adapter, parameters) =>
            resolveOptionalTransportCall(
                adapter.pluginDeleteFolder?.(
                    parameters.pluginId,
                    parameters.relativePath,
                    Boolean(parameters.recursive)
                ),
                adapter.kind
            ),
    ],
    [
        "plugin_delete_vault_file",
        (adapter, parameters) =>
            resolveOptionalTransportCall(
                adapter.pluginDeleteVaultFile?.(
                    parameters.pluginId,
                    parameters.relativePath,
                    parameters.expectedRevision ?? null
                ),
                adapter.kind
            ),
    ],
    [
        "plugin_get_lock_telemetry",
        (adapter, parameters) =>
            resolveOptionalTransportCall(
                adapter.pluginGetLockTelemetry?.(parameters.pluginId),
                adapter.kind
            ),
    ],
    ["plugin_get_logs", (adapter, parameters) => adapter.pluginGetLogs(parameters.pluginId)],
    [
        "plugin_get_logs_since",
        (adapter, parameters) =>
            resolveOptionalTransportCall(
                adapter.pluginGetLogsSince?.(parameters.pluginId, Number(parameters.afterSeq ?? 0)),
                adapter.kind
            ),
    ],
    [
        "plugin_get_sync_rules_for",
        (adapter, parameters) =>
            adapter.pluginGetSyncRulesFor(parameters.pluginId, parameters.relativePath),
    ],
    [
        "plugin_get_vault_file_tags",
        (adapter, parameters) =>
            resolveOptionalTransportCall(
                adapter.pluginGetVaultFileTags?.(parameters.pluginId, parameters.relativePath),
                adapter.kind
            ),
    ],
    [
        "plugin_get_workspace_state",
        (adapter, parameters) =>
            resolveOptionalTransportCall(
                adapter.pluginGetWorkspaceState?.(parameters.pluginId),
                adapter.kind
            ),
    ],
    [
        "plugin_list_log_files",
        (adapter, parameters) =>
            resolveOptionalTransportCall(
                adapter.pluginListLogFiles?.(parameters.pluginId),
                adapter.kind
            ),
    ],
    [
        "plugin_list_vault_file_tags",
        (adapter, parameters) =>
            resolveOptionalTransportCall(
                adapter.pluginListVaultFileTags?.(parameters.pluginId, parameters.filter ?? {}),
                adapter.kind
            ),
    ],
    [
        "plugin_log_batch",
        (adapter, parameters) =>
            resolveOptionalTransportCall(
                adapter.pluginLogBatch?.(
                    parameters.pluginId,
                    Array.isArray(parameters.entries) ? parameters.entries : []
                ),
                adapter.kind
            ),
    ],
    [
        "plugin_log_event",
        (adapter, parameters) =>
            adapter.pluginLogEvent(
                parameters.pluginId,
                parameters.level,
                parameters.event,
                parameters.fields ?? {},
                parameters.message ?? null
            ),
    ],
    [
        "plugin_move_folder",
        (adapter, parameters) =>
            resolveOptionalTransportCall(
                adapter.pluginMoveFolder?.(
                    parameters.pluginId,
                    parameters.oldRelativePath,
                    parameters.newRelativePath
                ),
                adapter.kind
            ),
    ],
    [
        "plugin_move_vault_file",
        (adapter, parameters) =>
            adapter.pluginMoveVaultFile(
                parameters.pluginId,
                parameters.oldRelativePath,
                parameters.newRelativePath,
                parameters.expectedRevision ?? null
            ),
    ],
    [
        "plugin_probe_vault_media",
        (adapter, parameters) =>
            resolveOptionalTransportCall(
                adapter.pluginProbeVaultMedia?.(parameters.pluginId, parameters.relativePath),
                adapter.kind
            ),
    ],
    [
        "plugin_read_log_file",
        (adapter, parameters) =>
            resolveOptionalTransportCall(
                adapter.pluginReadLogFile?.(parameters.pluginId, String(parameters.fileName ?? "")),
                adapter.kind
            ),
    ],
    [
        "plugin_read_vault_file_base64",
        (adapter, parameters) =>
            adapter.pluginReadVaultFileBase64(parameters.pluginId, parameters.relativePath),
    ],
    [
        "plugin_rename_folder",
        (adapter, parameters) =>
            adapter.pluginRenameFolder(
                parameters.pluginId,
                parameters.oldRelativePath,
                parameters.newName
            ),
    ],
    [
        "plugin_reset_lock_telemetry",
        (adapter, parameters) =>
            resolveOptionalTransportCall(
                adapter.pluginResetLockTelemetry?.(parameters.pluginId),
                adapter.kind
            ),
    ],
    [
        "plugin_reveal_logs_directory",
        (adapter, parameters) =>
            resolveOptionalTransportCall(
                adapter.pluginRevealLogsDirectory?.(parameters.pluginId),
                adapter.kind
            ),
    ],
    [
        "plugin_save_raw_text_file",
        (adapter, parameters) =>
            adapter.pluginSaveRawTextFile(
                parameters.pluginId,
                parameters.relativePath,
                parameters.content,
                parameters.expectedRevision
            ),
    ],
    [
        "plugin_save_workspace_state",
        (adapter, parameters) =>
            resolveOptionalTransportCall(
                adapter.pluginSaveWorkspaceState?.(
                    parameters.pluginId,
                    parameters.version,
                    parameters.data,
                    parameters.expectedVaultEpoch ?? null
                ),
                adapter.kind
            ),
    ],
    [
        "plugin_set_vault_file_tags",
        (adapter, parameters) =>
            resolveOptionalTransportCall(
                adapter.pluginSetVaultFileTags?.(
                    parameters.pluginId,
                    parameters.relativePath,
                    Array.isArray(parameters.tags) ? parameters.tags : []
                ),
                adapter.kind
            ),
    ],
    [
        "plugin_settings_get",
        (adapter, parameters) =>
            adapter.pluginSettingsGet(
                /** @type {PluginSettingsGetRequest} */ (
                    isPlainFieldBag(parameters.request) ? parameters.request : parameters
                )
            ),
    ],
    [
        "plugin_settings_remove",
        (adapter, parameters) =>
            adapter.pluginSettingsRemove(
                /** @type {PluginSettingsRemoveRequest} */ (
                    isPlainFieldBag(parameters.request) ? parameters.request : parameters
                )
            ),
    ],
    [
        "plugin_settings_set",
        (adapter, parameters) =>
            adapter.pluginSettingsSet(
                /** @type {PluginSettingsSetRequest} */ (
                    isPlainFieldBag(parameters.request) ? parameters.request : parameters
                )
            ),
    ],
    [
        "plugin_settings_set_batch",
        (adapter, parameters) =>
            adapter.pluginSettingsSetBatch(
                /** @type {PluginSettingsSetBatchRequest} */ (
                    isPlainFieldBag(parameters.request) ? parameters.request : parameters
                )
            ),
    ],
    [
        "probe_vault_media",
        (adapter, parameters) =>
            resolveOptionalTransportCall(
                adapter.probeVaultMedia?.(parameters.relativePath),
                adapter.kind
            ),
    ],
    [
        "query_vault",
        (adapter, parameters) => adapter.queryVault(parameters.query ?? {}),
    ],
    [
        "read_vault_file_base64",
        (adapter, parameters) => adapter.readVaultFileBase64(parameters.relativePath),
    ],
    [
        "save_raw_text_file",
        (adapter, parameters) =>
            adapter.saveRawTextFile(
                parameters.relativePath,
                parameters.content,
                parameters.expectedRevision
            ),
    ],
]);

/**
 * Typed error raised across transport boundaries with sanitized metadata.
 */
export class TransportError extends Error {
    /**
     * Creates a typed transport error.
     * @param {string} code Stable machine-readable error code.
     * @param {string} message Sanitized Sentence-case message.
     * @param {string} transportKind Origin transport identifier.
     * @param {{ currentRevision?: string | null, expectedRevision?: string } | null} [details] Optional conflict metadata.
     */
    constructor(code, message, transportKind, details = null) {
        super(message);
        this.name = "TransportError";
        this.code = code;
        this.transportKind = transportKind;
        /** @type {string | null} */
        this.expectedRevision =
            typeof details?.expectedRevision === "string" ? details.expectedRevision : null;
        /** @type {string | null | undefined} */
        this.currentRevision =
            details !== null && Object.hasOwn(details, "currentRevision")
                ? typeof details.currentRevision === "string"
                    ? details.currentRevision
                    : null
                : undefined;
    }
}

/**
 * Validates an external `http://` or `https://` URL before OS browser launch, matching Rust
 * `stratomicon_library::uri::is_valid_http_url`.
 * @param {unknown} rawUrl Candidate external URL.
 * @param {string} transportKind Origin transport identifier.
 * @returns {string}
 */
export function assertValidExternalHttpUrl(rawUrl, transportKind) {
    if (typeof rawUrl !== "string") {
        throw new TransportError(
            "external_open_failed",
            "External URL must be a valid HTTP or HTTPS address.",
            transportKind
        );
    }
    const trimmed = rawUrl.trim();
    if (!isValidExternalHttpUrl(trimmed)) {
        const afterScheme = trimmed.startsWith("https://")
            ? trimmed.slice(8)
            : trimmed.startsWith("http://")
              ? trimmed.slice(7)
              : "";
        const authorityEnd = afterScheme.search(/[/?#]/);
        const rawAuthority = authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
        if (rawAuthority.includes("@")) {
            throw new TransportError(
                "external_open_failed",
                "External URL must not include embedded credentials.",
                transportKind
            );
        }
        throw new TransportError(
            "external_open_failed",
            "External URL must be a valid HTTP or HTTPS address without credentials or control characters.",
            transportKind
        );
    }
    return trimmed;
}

/**
 * Validates a local OS path or `file:///` URI string before passing it to the transport layer,
 * matching Rust `stratomicon_library::uri::is_valid_inline_local_path`.
 * @param {unknown} rawPath Candidate local path string.
 * @param {string} transportKind Origin transport identifier.
 * @returns {string}
 */
export function assertValidLocalPathInput(rawPath, transportKind) {
    if (typeof rawPath !== "string") {
        throw new TransportError("invalid_path", "Local path must be a non-empty string.", transportKind);
    }
    const trimmed = rawPath.trim();
    if (!isValidInlineLocalPath(trimmed)) {
        throw new TransportError(
            "invalid_path",
            "Local path must be an absolute, home, or file:/// path without traversal or control characters.",
            transportKind
        );
    }
    return trimmed;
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
    const handler = TRANSPORT_CALL_HANDLERS.get(command);
    if (handler === undefined) {
        return Promise.reject(
            new TransportError(
                "unknown_command",
                "Unsupported transport command requested by plugin.",
                transportKind
            )
        );
    }
    const parameters =
        typeof argumentsObject === "object" && argumentsObject !== null ? argumentsObject : {};
    return handler(adapter, parameters);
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
 * Returns true when `raw` is a safe lowercase `http://` or `https://` URL matching Rust
 * `stratomicon_library::uri::is_valid_http_url`.
 * @param {unknown} raw Candidate URL string.
 * @returns {boolean}
 */
export function isValidExternalHttpUrl(raw) {
    if (typeof raw !== "string" || raw.length === 0) {
        return false;
    }
    const afterScheme = raw.startsWith("http://")
        ? raw.slice(7)
        : raw.startsWith("https://")
          ? raw.slice(8)
          : null;
    if (afterScheme === null || computeUtf8ByteLength(raw) > MAX_EXTERNAL_URL_BYTES) {
        return false;
    }
    if (raw.includes(" ") || raw.includes("\\") || BIDI_OR_CONTROL_PATTERN.test(raw)) {
        return false;
    }
    const authorityEnd = afterScheme.search(/[/?#]/);
    const authority = authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
    return isValidUrlAuthority(authority);
}

/**
 * Returns true when `raw` is a safe inline local path (`file:///...`, Unix `/...`, home `~/...`,
 * or Windows `C:/...` / `C:\...`), matching Rust `stratomicon_library::uri::is_valid_inline_local_path`.
 * @param {unknown} raw Candidate local path string.
 * @returns {boolean}
 */
export function isValidInlineLocalPath(raw) {
    if (typeof raw !== "string" || raw.length === 0 || raw.trim() !== raw) {
        return false;
    }
    if (
        BIDI_OR_CONTROL_PATTERN.test(raw) ||
        computeUtf8ByteLength(raw) > MAX_LOCAL_PATH_BYTES
    ) {
        return false;
    }
    if (raw.startsWith("file:///")) {
        return !raw.includes(" ") && normalizeFileUriToLocalPath(raw) !== null;
    }
    if (raw.startsWith("file://")) {
        return false;
    }
    if (!hasSupportedLocalPathPrefix(raw)) {
        return false;
    }
    return !hasParentTraversalSegment(raw);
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

    const parsedUrl = parseBackendBaseUrl(rawUrl.trim());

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
 * Normalizes a structured diagnostic log field map into bounded string key-value pairs matching
 * Rust `normalize_json_log_fields` and WASM `stringify_json_scalar`, stripping prototype keys.
 * @param {unknown} rawFields Candidate field map.
 * @returns {Record<string, string>}
 */
export function normalizeLogFields(rawFields) {
    /** @type {Record<string, string>} */
    const normalized = {};
    if (typeof rawFields !== "object" || rawFields === null || Array.isArray(rawFields)) {
        return normalized;
    }
    let count = 0;
    for (const [rawKey, value] of Object.entries(rawFields)) {
        if (count >= MAX_LOG_FIELD_COUNT) {
            break;
        }
        const trimmedKey = String(rawKey).trim();
        if (trimmedKey.length === 0 || FORBIDDEN_LOG_FIELD_KEYS.has(trimmedKey)) {
            continue;
        }
        const stringValue = stringifyLogFieldValue(value);
        if (stringValue === null) {
            continue;
        }
        const boundedKey =
            trimmedKey.length > MAX_LOG_FIELD_KEY_CHARS
                ? trimmedKey.slice(0, MAX_LOG_FIELD_KEY_CHARS)
                : trimmedKey;
        normalized[boundedKey] = stringValue;
        count += 1;
    }
    return normalized;
}

/**
 * Normalizes a bounded array of plugin diagnostic log batch items (capped at 32 entries).
 * @param {unknown} rawEntries Candidate batch items.
 * @param {Record<string, string> | null} [baseFields] Optional default fields merged behind entry fields.
 * @returns {Array<{ event: string, fields: Record<string, string>, level: string, message: string | null }>}
 */
export function normalizePluginLogBatchEntries(rawEntries, baseFields = null) {
    if (!Array.isArray(rawEntries) || rawEntries.length === 0) {
        return [];
    }
    const normalized = [];
    const limit = Math.min(rawEntries.length, MAX_PLUGIN_LOG_BATCH_SIZE);
    for (let index = 0; index < limit; index += 1) {
        const entry = rawEntries[index];
        if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
            continue;
        }
        const record = /** @type {Record<string, unknown>} */ (entry);
        const extraFields = isPlainFieldBag(record.fields)
            ? /** @type {Record<string, unknown>} */ (record.fields)
            : {};
        const mergedFields =
            baseFields !== null
                ? normalizeLogFields({ ...baseFields, ...extraFields })
                : normalizeLogFields(record.fields);
        normalized.push({
            event: typeof record.event === "string" ? record.event : "plugin.event",
            fields: mergedFields,
            level: typeof record.level === "string" ? record.level : "info",
            message: typeof record.message === "string" ? record.message : null,
        });
    }
    return normalized;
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
    const entries = requireArray(payload, "Backend returned an invalid file picker list.", transportKind);
    const normalized = [];
    for (const entry of entries) {
        if (typeof entry === "string" && entry.trim().length > 0) {
            normalized.push(entry);
        }
    }
    return normalized;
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
        if (record.name === "AbortError" && typeof record.code !== "string") {
            return new TransportError("request_timeout", "Backend request timed out.", transportKind);
        }
        const code =
            typeof record.code === "string" && record.code.length > 0
                ? record.code
                : "transport_error";
        const message =
            typeof record.message === "string" && record.message.length > 0
                ? record.message
                : "Backend request failed.";
        return new TransportError(
            code,
            message,
            transportKind,
            extractRevisionConflictDetails(record)
        );
    }
    return new TransportError("transport_error", "Backend request failed.", transportKind);
}

/**
 * Validates that `payload` is an array or throws a typed `TransportError`.
 * @param {unknown} payload Candidate response payload.
 * @param {string} message Sanitized Sentence-case failure message.
 * @param {string} transportKind Origin transport identifier.
 * @returns {Array<unknown>}
 */
export function requireArray(payload, message, transportKind) {
    if (!Array.isArray(payload)) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return payload;
}

/**
 * Validates that `payload` is a non-null, non-array object record or throws a typed `TransportError`.
 * @param {unknown} payload Candidate response payload.
 * @param {string} message Sanitized Sentence-case failure message.
 * @param {string} transportKind Origin transport identifier.
 * @returns {Record<string, unknown>}
 */
export function requirePlainObject(payload, message, transportKind) {
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return /** @type {Record<string, unknown>} */ (payload);
}

/**
 * Validates that `payload` is a non-null object record or throws a typed `TransportError`.
 * @param {unknown} payload Candidate response payload.
 * @param {string} message Sanitized Sentence-case failure message.
 * @param {string} transportKind Origin transport identifier.
 * @returns {Record<string, unknown>}
 */
export function requireRecord(payload, message, transportKind) {
    if (typeof payload !== "object" || payload === null) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return /** @type {Record<string, unknown>} */ (payload);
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
 * Validates that `pluginId` matches the canonical lowercase plugin identifier grammar before URL assembly.
 * @param {unknown} pluginId Candidate plugin identifier.
 * @param {string} transportKind Origin transport identifier.
 * @returns {string}
 */
export function validatePluginIdForUrl(pluginId, transportKind) {
    if (typeof pluginId !== "string" || !PLUGIN_ID_URL_PATTERN.test(pluginId)) {
        throw new TransportError(
            "invalid_request",
            "Plugin ID must match lowercase alphanumeric hyphen identifier syntax.",
            transportKind
        );
    }
    return pluginId;
}

/**
 * Extracts optional structured OCC conflict metadata from a backend error record.
 * @param {Record<string, unknown>} record Backend error payload.
 * @returns {{ currentRevision?: string | null, expectedRevision?: string } | null}
 */
function extractRevisionConflictDetails(record) {
    const rawExpected =
        typeof record.expectedRevision === "string"
            ? record.expectedRevision
            : typeof record.expected_revision === "string"
              ? record.expected_revision
              : null;
    const hasCurrentCamel = Object.hasOwn(record, "currentRevision");
    const hasCurrentSnake = Object.hasOwn(record, "current_revision");
    if (rawExpected === null && !hasCurrentCamel && !hasCurrentSnake) {
        return null;
    }
    /** @type {{ currentRevision?: string | null, expectedRevision?: string }} */
    const details = {};
    if (rawExpected !== null) {
        details.expectedRevision = rawExpected;
    }
    if (hasCurrentCamel) {
        details.currentRevision =
            typeof record.currentRevision === "string" ? record.currentRevision : null;
    } else if (hasCurrentSnake) {
        details.currentRevision =
            typeof record.current_revision === "string" ? record.current_revision : null;
    }
    return details;
}

/**
 * Parses a trimmed URL string into a `URL` instance or throws a typed `TransportError`.
 * @param {string} candidateUrl Trimmed candidate backend URL.
 * @returns {URL}
 */
function parseBackendBaseUrl(candidateUrl) {
    try {
        return new URL(candidateUrl);
    } catch {
        throw new TransportError(
            "invalid_base_url",
            "Backend URL must be a valid HTTP or HTTPS address.",
            "http"
        );
    }
}

/**
 * Returns `pendingResult` when an optional adapter method exists, or rejects with `unknown_command`.
 * @param {Promise<unknown> | undefined} pendingResult Optional method call result.
 * @param {string} transportKind Origin transport identifier.
 * @returns {Promise<unknown>}
 */
function resolveOptionalTransportCall(pendingResult, transportKind) {
    return (
        pendingResult ??
        Promise.reject(
            new TransportError(
                "unknown_command",
                "Unsupported transport command requested by plugin.",
                transportKind
            )
        )
    );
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

function computeUtf8ByteLength(text) {
    let bytes = 0;
    for (let index = 0; index < text.length; ) {
        const codePoint = text.codePointAt(index);
        if (codePoint === undefined) {
            break;
        }
        if (codePoint <= 0x7f) {
            bytes += 1;
            index += 1;
        } else if (codePoint <= 0x7ff) {
            bytes += 2;
            index += 1;
        } else if (codePoint <= 0xffff) {
            bytes += 3;
            index += 1;
        } else {
            bytes += 4;
            index += 2;
        }
    }
    return bytes;
}

function decodePercentUtf8Strict(raw) {
    const encoded = UTF8_ENCODER.encode(raw);
    const decodedBytes = [];
    for (let index = 0; index < encoded.length; index += 1) {
        const current = encoded[index];
        if (current === 0) {
            return null;
        }
        if (current === 0x25) {
            if (index + 2 >= encoded.length) {
                return null;
            }
            const high = decodeHexNibble(encoded[index + 1]);
            const low = decodeHexNibble(encoded[index + 2]);
            if (high === null || low === null) {
                return null;
            }
            const byteValue = (high << 4) | low;
            if (byteValue === 0) {
                return null;
            }
            decodedBytes.push(byteValue);
            index += 2;
        } else {
            decodedBytes.push(current);
        }
    }
    try {
        return UTF8_DECODER_FATAL.decode(new Uint8Array(decodedBytes));
    } catch {
        return null;
    }
}

function decodeHexNibble(byteValue) {
    if (byteValue >= 0x30 && byteValue <= 0x39) {
        return byteValue - 0x30;
    }
    if (byteValue >= 0x61 && byteValue <= 0x66) {
        return byteValue - 0x61 + 10;
    }
    if (byteValue >= 0x41 && byteValue <= 0x46) {
        return byteValue - 0x41 + 10;
    }
    return null;
}

function hasLeadingUncOrMixedSlashPrefix(text) {
    return (
        text.length >= 2 &&
        (text[0] === "/" || text[0] === "\\") &&
        (text[1] === "/" || text[1] === "\\")
    );
}

function hasParentTraversalSegment(text) {
    for (const segment of text.split(/[/\\]/)) {
        if (segment === "..") {
            return true;
        }
    }
    return false;
}

function hasSupportedLocalPathPrefix(raw) {
    if (raw.startsWith("/")) {
        return !hasLeadingUncOrMixedSlashPrefix(raw);
    }
    if (raw === "~") {
        return true;
    }
    if (raw.startsWith("~/") || raw.startsWith("~\\")) {
        const rest = raw.slice(2);
        return (
            !rest.startsWith("/") &&
            !rest.startsWith("\\") &&
            !WINDOWS_DRIVE_COLON_PATTERN.test(rest)
        );
    }
    return WINDOWS_DRIVE_PREFIX_PATTERN.test(raw);
}

function isPlainFieldBag(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidUrlAuthority(authority) {
    if (authority.length === 0 || authority.includes("@")) {
        return false;
    }
    if (authority.startsWith("[")) {
        const closeIndex = authority.indexOf("]");
        if (closeIndex <= 1) {
            return false;
        }
        const interior = authority.slice(1, closeIndex);
        if (interior.includes("[") || interior.includes("]")) {
            return false;
        }
        const trailing = authority.slice(closeIndex + 1);
        if (trailing.length === 0) {
            return true;
        }
        return trailing.startsWith(":") && isValidUrlPort(trailing.slice(1));
    }
    if (authority.includes("[") || authority.includes("]")) {
        return false;
    }
    const colonIndex = authority.indexOf(":");
    if (colonIndex === -1) {
        return true;
    }
    return colonIndex > 0 && isValidUrlPort(authority.slice(colonIndex + 1));
}

function isValidUrlPort(port) {
    if (!URL_PORT_PATTERN.test(port)) {
        return false;
    }
    const numeric = Number(port);
    return numeric >= 1 && numeric <= 65535;
}

function normalizeFileUriToLocalPath(raw) {
    if (raw.trim() !== raw || !raw.startsWith("file:///")) {
        return null;
    }
    const encodedPath = raw.slice("file://".length);
    if (
        encodedPath.length === 0 ||
        encodedPath.includes(" ") ||
        BIDI_OR_CONTROL_PATTERN.test(encodedPath) ||
        hasLeadingUncOrMixedSlashPrefix(encodedPath)
    ) {
        return null;
    }
    const decoded = decodePercentUtf8Strict(encodedPath);
    if (
        decoded === null ||
        decoded.length === 0 ||
        computeUtf8ByteLength(decoded) > MAX_LOCAL_PATH_BYTES ||
        BIDI_OR_CONTROL_PATTERN.test(decoded) ||
        WINDOWS_FILE_URI_BARE_DRIVE_PATTERN.test(decoded)
    ) {
        return null;
    }
    const normalized = WINDOWS_FILE_URI_DRIVE_PATTERN.test(decoded) ? decoded.slice(1) : decoded;
    if (hasLeadingUncOrMixedSlashPrefix(normalized)) {
        return null;
    }
    return hasParentTraversalSegment(normalized) ? null : normalized;
}

function stringifyLogFieldValue(value) {
    if (value === undefined || typeof value === "function" || typeof value === "symbol") {
        return null;
    }
    if (value === null) {
        return "null";
    }
    if (typeof value === "boolean") {
        return value ? "true" : "false";
    }
    if (typeof value === "number") {
        return Number.isFinite(value) ? String(value) : "null";
    }
    if (typeof value === "string") {
        return value.length > MAX_LOG_FIELD_VALUE_CHARS
            ? value.slice(0, MAX_LOG_FIELD_VALUE_CHARS)
            : value;
    }
    if (Array.isArray(value)) {
        return `[array len=${value.length}]`;
    }
    if (typeof value === "object") {
        return `{object keys=${Object.keys(value).length}}`;
    }
    return null;
}
