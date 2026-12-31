// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure error classification, privacy redaction, and user/log diagnostic formatting for `app-media`
 * canvas PNG export, OS clipboard image copy, and annotated vault copy saving.
 */

const DOM_SECURITY_ERROR_CODE = 18;
const ERROR_CONTROL_CHAR_PATTERN =
    /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c]+/g;
const ERROR_PATH_PATTERN =
    /(?:[A-Za-z]:[\\/]|\\\\|(?<![A-Za-z0-9_.-])\/[A-Za-z0-9._-]+\/)[^\s"']+/g;
const ERROR_URL_PATTERN = /(?:(?:stratomicon-plugin|https?|file|blob):\/\/|data:)[^\s"']+/gi;
const MAX_RAW_ERROR_MESSAGE_CHARS = 2048;
const MAX_SANITIZED_ERROR_MESSAGE_CHARS = 200;

const KNOWN_CAUSE_SENTENCES = Object.freeze({
    binary_file_too_large: "exported PNG exceeds the maximum vault file size.",
    canvas_tainted_cross_origin: "browser blocked reading image pixels from a cross-origin canvas.",
    clipboard_permission_denied: "clipboard write access was denied.",
    clipboard_unavailable: "image clipboard export is unavailable.",
    empty_png_export: "canvas returned empty PNG data.",
    path_excluded: "target path is excluded by vault settings.",
    payload_too_large: "exported PNG exceeds the maximum vault file size.",
    permission_denied: "vault write permission was denied.",
    read_only: "vault write permission was denied.",
    vault_locked: "vault is locked by another operation.",
    vault_not_open: "no vault is currently open.",
});

const OPERATION_PREFIXES = Object.freeze({
    annotate_copy: "Could not copy annotated image",
    annotate_save: "Could not save annotated image copy",
    image_copy: "Could not copy image",
});

const STAGE_FALLBACK_CAUSES = Object.freeze({
    canvas_export: "PNG canvas export failed.",
    clipboard_write: "clipboard write failed.",
    vault_write: "vault file write failed.",
});

const STAGE_FALLBACK_REASONS = Object.freeze({
    canvas_export: "canvas_export_failed",
    clipboard_write: "clipboard_write_failed",
    vault_write: "vault_write_failed",
});

/**
 * @typedef {"annotate_copy" | "annotate_save" | "image_copy"} ImageExportOperation
 * @typedef {"canvas_export" | "clipboard_write" | "vault_write"} ImageExportStage
 */

/**
 * Builds structured, privacy-redacted diagnostic fields, a factual log message, and a user-facing
 * toast notification for image canvas export, clipboard copy, or vault save failures.
 * @param {{
 *   error?: unknown,
 *   extension?: string,
 *   imageElement?: HTMLImageElement | null,
 *   operation: ImageExportOperation,
 *   reasonOverride?: string | null,
 *   sourceKind?: string,
 *   stage: ImageExportStage,
 * }} params Failure context.
 * @returns {{
 *   fields: Record<string, boolean | number | string>,
 *   logMessage: string,
 *   reason: string,
 *   userMessage: string,
 * }}
 */
export function buildImageExportErrorDiagnostics(params) {
    const errorObject =
        params.error && typeof params.error === "object"
            ? /** @type {{ code?: unknown, message?: unknown, name?: unknown }} */ (params.error)
            : null;
    const rawName = typeof errorObject?.name === "string" ? errorObject.name.trim() : "";
    const rawCode = errorObject?.code;
    const stringCode =
        typeof rawCode === "string" && rawCode.trim().length > 0 ? rawCode.trim() : "";
    const domCode =
        typeof rawCode === "number" && Number.isInteger(rawCode) && rawCode > 0 ? rawCode : null;
    const rawMessage =
        typeof errorObject?.message === "string"
            ? errorObject.message
            : typeof params.error === "string"
              ? params.error
              : "";
    const sanitizedMessage = sanitizeExportErrorMessage(rawMessage);
    const stage = params.stage;
    const reason = resolveExportReason({
        domCode,
        errorName: rawName,
        reasonOverride: params.reasonOverride ?? null,
        sanitizedMessage,
        stage,
        stringCode,
    });

    const extension =
        typeof params.extension === "string" && params.extension.trim().length > 0
            ? params.extension.trim().toLowerCase()
            : ".image";
    const sourceKind =
        params.sourceKind === "vault" || params.sourceKind === "system"
            ? params.sourceKind
            : "unknown";
    const imageElement = params.imageElement ?? null;
    const imageSource =
        (typeof imageElement?.currentSrc === "string" && imageElement.currentSrc.length > 0
            ? imageElement.currentSrc
            : "") ||
        (typeof imageElement?.getAttribute === "function"
            ? imageElement.getAttribute("src") ?? ""
            : "") ||
        (typeof imageElement?.src === "string" ? imageElement.src : "");
    const urlScheme = extractSafeImageUrlScheme(imageSource);
    const crossOrigin =
        typeof imageElement?.crossOrigin === "string" && imageElement.crossOrigin.trim().length > 0
            ? imageElement.crossOrigin.trim().toLowerCase()
            : "unset";

    /** @type {Record<string, boolean | number | string>} */
    const fields = {
        crossOrigin,
        extension,
        reason,
        sourceKind,
        stage,
        urlScheme,
    };
    if (domCode !== null) {
        fields.domCode = domCode;
    }
    if (sanitizedMessage.length > 0) {
        fields.errorMessage = sanitizedMessage;
    }
    if (rawName.length > 0) {
        fields.errorName = rawName;
    }

    const prefix = resolveOperationPrefix(params.operation);
    const causeSentence = resolveCauseSentence(reason, stage, sanitizedMessage);
    const userMessage = `${prefix}: ${causeSentence}`;
    const logMessage = `${prefix} (${extension}, stage=${stage}, reason=${reason}): ${causeSentence}`;

    return {
        fields,
        logMessage,
        reason,
        userMessage,
    };
}

/**
 * Extracts a safe URL scheme token without leaking hosts, tokens, or file paths into logs.
 * @param {string | null | undefined} rawUrl Candidate image URL.
 * @returns {string}
 */
export function extractSafeImageUrlScheme(rawUrl) {
    if (typeof rawUrl !== "string") {
        return "none";
    }
    const trimmed = rawUrl.trim().toLowerCase();
    if (trimmed.length === 0) {
        return "none";
    }
    if (trimmed.startsWith("stratomicon-plugin:")) {
        return "stratomicon-plugin";
    }
    if (trimmed.startsWith("blob:")) {
        return "blob";
    }
    if (trimmed.startsWith("data:")) {
        return "data";
    }
    if (trimmed.startsWith("https:")) {
        return "https";
    }
    if (trimmed.startsWith("http:")) {
        return "http";
    }
    return "other";
}

/**
 * Redacts URLs, OS filesystem paths, and control/BiDi scalars from native error messages.
 * @param {unknown} rawMessage Candidate error text.
 * @returns {string}
 */
export function sanitizeExportErrorMessage(rawMessage) {
    if (typeof rawMessage !== "string" || rawMessage.trim().length === 0) {
        return "";
    }
    const bounded =
        rawMessage.length > MAX_RAW_ERROR_MESSAGE_CHARS
            ? rawMessage.slice(0, MAX_RAW_ERROR_MESSAGE_CHARS)
            : rawMessage;
    const sanitized = bounded
        .replace(ERROR_CONTROL_CHAR_PATTERN, " ")
        .replace(ERROR_URL_PATTERN, "[redacted-url]")
        .replace(ERROR_PATH_PATTERN, "[redacted-path]")
        .replace(/\s+/g, " ")
        .trim();
    return sanitized.length > MAX_SANITIZED_ERROR_MESSAGE_CHARS
        ? sanitized.slice(0, MAX_SANITIZED_ERROR_MESSAGE_CHARS)
        : sanitized;
}

/**
 * Ensures a diagnostic clause terminates with a sentence period.
 * @param {string} clause Normalized clause text.
 * @returns {string}
 */
function ensureSentencePeriod(clause) {
    if (clause.endsWith(".") || clause.endsWith("!") || clause.endsWith("?")) {
        return clause;
    }
    return `${clause}.`;
}

/**
 * Resolves the factual cause sentence for a classified export, clipboard, or vault-write failure.
 * @param {string} reason Classified machine-readable failure reason.
 * @param {ImageExportStage} stage Active operation stage.
 * @param {string} sanitizedMessage Privacy-redacted error message, if any.
 * @returns {string}
 */
function resolveCauseSentence(reason, stage, sanitizedMessage) {
    if (Object.prototype.hasOwnProperty.call(KNOWN_CAUSE_SENTENCES, reason)) {
        return KNOWN_CAUSE_SENTENCES[/** @type {keyof typeof KNOWN_CAUSE_SENTENCES} */ (reason)];
    }
    if (sanitizedMessage.length > 0) {
        return ensureSentencePeriod(sanitizedMessage);
    }
    return STAGE_FALLBACK_CAUSES[stage] ?? "operation failed.";
}

/**
 * Maps an error and operation stage to a stable machine-readable reason, avoiding raw numeric
 * `DOMException.code` values such as `18`.
 * @param {{
 *   domCode: number | null,
 *   errorName: string,
 *   reasonOverride: string | null,
 *   sanitizedMessage: string,
 *   stage: ImageExportStage,
 *   stringCode: string,
 * }} input Classification inputs.
 * @returns {string}
 */
function resolveExportReason(input) {
    const { domCode, errorName, reasonOverride, sanitizedMessage, stage, stringCode } = input;
    if (typeof reasonOverride === "string" && reasonOverride.trim().length > 0) {
        return reasonOverride.trim();
    }
    const lowerMessage = sanitizedMessage.toLowerCase();
    if (
        stage === "canvas_export" &&
        (errorName === "SecurityError" ||
            domCode === DOM_SECURITY_ERROR_CODE ||
            lowerMessage.includes("tainted") ||
            lowerMessage.includes("insecure"))
    ) {
        return "canvas_tainted_cross_origin";
    }
    if (stringCode.length > 0) {
        return stringCode;
    }
    if (
        stage === "clipboard_write" &&
        (errorName === "NotAllowedError" ||
            errorName === "SecurityError" ||
            domCode === DOM_SECURITY_ERROR_CODE)
    ) {
        return "clipboard_permission_denied";
    }
    if (errorName.length > 0 && errorName !== "Error") {
        return errorName;
    }
    return STAGE_FALLBACK_REASONS[stage] ?? "export_failed";
}

/**
 * Maps an image export operation identifier to its Sentence case notification prefix.
 * @param {ImageExportOperation} operation Target operation.
 * @returns {string}
 */
function resolveOperationPrefix(operation) {
    if (Object.prototype.hasOwnProperty.call(OPERATION_PREFIXES, operation)) {
        return OPERATION_PREFIXES[operation];
    }
    return "Could not export image";
}
