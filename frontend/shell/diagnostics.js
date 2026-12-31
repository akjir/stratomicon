// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Secret-free, rate-limited, loop-safe diagnostic logging helpers shared across App Shell
 * controllers without importing from `frontend/transport/`.
 */

const BEARER_TOKEN_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const CONTROL_CHARS_PATTERN = /[\u0000-\u001f\u007f-\u009f]+/g;
const DIAGNOSTIC_BACKOFF_MS = 2_000;
/** @type {WeakMap<object, { backoffUntilMs: number, consecutiveFailures: number, count: number, reentrant: boolean, windowSecond: number }>} */
const DIAGNOSTIC_STATE_BY_HOST = new WeakMap();
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_CONSECUTIVE_LOG_FAILURES = 3;
const MAX_DIAGNOSTIC_EVENT_NAME_CHARS = 96;
const MAX_DIAGNOSTIC_FIELDS = 16;
const MAX_DIAGNOSTIC_FIELD_CHARS = 200;
const MAX_DIAGNOSTIC_MESSAGE_CHARS = 320;
const MAX_EXTENSION_CHARS = 16;
const MAX_SHELL_DIAGNOSTICS_PER_SECOND = 12;
const REDACTED_KEY_PATTERN =
    /(?:pass(?:word|phrase)?|secret|token|auth(?:orization)?|credential|cookie|api[_-]?key|private[_-]?key)/i;
const URL_USERINFO_PATTERN = /\b(https?:\/\/)([^/\s@]+)@/gi;
const VALID_LEVELS = new Set(["debug", "error", "info", "warn"]);
const VALID_SUBSYSTEMS = new Set([
    "core",
    "index",
    "mcp",
    "nom",
    "plugin",
    "sync",
    "transport",
    "ui",
]);

/**
 * Extracts a sanitized lowercase file extension (e.g. `.pdf`) from `rawPath` without exposing
 * parent directories or private filenames in diagnostic logs.
 * @param {unknown} rawPath Candidate file path.
 * @returns {string}
 */
export function extractSafeFileExtension(rawPath) {
    if (typeof rawPath !== "string") {
        return "";
    }
    const trimmed = rawPath.trim();
    if (trimmed.length === 0) {
        return "";
    }
    const lastSegment = trimmed.split(/[/\\]/).pop() ?? "";
    const dotIndex = lastSegment.lastIndexOf(".");
    if (dotIndex <= 0 || dotIndex === lastSegment.length - 1) {
        return "";
    }
    const extension = lastSegment
        .slice(dotIndex)
        .toLowerCase()
        .replace(/[^a-z0-9.+-]/g, "")
        .slice(0, MAX_EXTENSION_CHARS);
    return extension.length > 1 ? extension : "";
}

/**
 * Emits one secret-free, rate-limited, loop-safe diagnostic event via `state.transport.logEvent`.
 * Returns `true` when dispatched and `false` when suppressed by disposal, rate limit, re-entrancy,
 * or consecutive transport failure backoff.
 * @param {ShellHostState | { disposed?: boolean, transport?: StratomiconTransport | null } | null | undefined} state Shared shell host state.
 * @param {string} level Diagnostic severity (`debug`, `info`, `warn`, or `error`).
 * @param {string} tag Diagnostic subsystem tag (`core`, `nom`, `index`, `sync`, `mcp`, `plugin`, `transport`, `ui`).
 * @param {string} eventName Machine-readable dotted event name.
 * @param {Record<string, unknown> | null} [fields] Optional structured primitive fields.
 * @param {string | null} [message] Optional concise human-readable diagnostic message.
 * @returns {boolean}
 */
export function logShellDiagnostic(
    state,
    level,
    tag,
    eventName,
    fields = null,
    message = null
) {
    if (
        !state ||
        typeof state !== "object" ||
        state.disposed ||
        typeof state.transport?.logEvent !== "function"
    ) {
        return false;
    }
    const safeEventName = sanitizeDiagnosticText(eventName, MAX_DIAGNOSTIC_EVENT_NAME_CHARS);
    if (safeEventName.length === 0) {
        return false;
    }

    const bucket = getOrCreateDiagnosticBucket(state);
    if (bucket.reentrant) {
        return false;
    }
    const nowMs = Date.now();
    if (bucket.backoffUntilMs > nowMs) {
        return false;
    }
    const nowSecond = Math.floor(nowMs / 1000);
    if (nowSecond !== bucket.windowSecond) {
        bucket.windowSecond = nowSecond;
        bucket.count = 0;
    }
    if (bucket.count >= MAX_SHELL_DIAGNOSTICS_PER_SECOND) {
        return false;
    }

    const normalizedLevel = VALID_LEVELS.has(level) ? level : "warn";
    const normalizedTag = VALID_SUBSYSTEMS.has(tag) ? tag : "ui";
    const safeFields = sanitizeDiagnosticFields(fields);
    const safeMessage =
        typeof message === "string"
            ? sanitizeDiagnosticText(message, MAX_DIAGNOSTIC_MESSAGE_CHARS) || null
            : null;

    bucket.count += 1;
    bucket.reentrant = true;
    try {
        const result = state.transport.logEvent(
            normalizedLevel,
            normalizedTag,
            safeEventName,
            safeFields,
            safeMessage
        );
        void Promise.resolve(result).then(
            () => {
                bucket.consecutiveFailures = 0;
                bucket.backoffUntilMs = 0;
            },
            () => {
                recordLogFailure(bucket);
            }
        );
        return true;
    } catch {
        recordLogFailure(bucket);
        return false;
    } finally {
        bucket.reentrant = false;
    }
}

/**
 * Projects structured diagnostic fields into a bounded, prototype-safe, secret-free plain object
 * containing only sanitized primitives (`string`, finite `number`, `boolean`).
 * @param {unknown} rawFields Candidate structured fields record.
 * @returns {Record<string, boolean | number | string>}
 */
export function sanitizeDiagnosticFields(rawFields) {
    /** @type {Record<string, boolean | number | string>} */
    const sanitized = {};
    if (!rawFields || typeof rawFields !== "object" || Array.isArray(rawFields)) {
        return sanitized;
    }
    let count = 0;
    for (const [key, value] of Object.entries(rawFields)) {
        if (count >= MAX_DIAGNOSTIC_FIELDS) {
            break;
        }
        if (key.length === 0 || key.length > 64 || FORBIDDEN_KEYS.has(key)) {
            continue;
        }
        if (REDACTED_KEY_PATTERN.test(key)) {
            sanitized[key] = "[redacted]";
            count += 1;
            continue;
        }
        if (typeof value === "boolean") {
            sanitized[key] = value;
            count += 1;
            continue;
        }
        if (typeof value === "number" && Number.isFinite(value)) {
            sanitized[key] = value;
            count += 1;
            continue;
        }
        if (typeof value === "string") {
            sanitized[key] = sanitizeDiagnosticText(value, MAX_DIAGNOSTIC_FIELD_CHARS);
            count += 1;
        }
    }
    return sanitized;
}

/**
 * Strips control characters, URL userinfo credentials, and Bearer tokens from diagnostic text,
 * truncating deterministically to `maxChars`.
 * @param {unknown} rawText Candidate diagnostic string.
 * @param {number} [maxChars] Maximum output character length.
 * @returns {string}
 */
export function sanitizeDiagnosticText(rawText, maxChars = MAX_DIAGNOSTIC_FIELD_CHARS) {
    if (typeof rawText !== "string" || rawText.length === 0) {
        return "";
    }
    const scrubbed = rawText
        .replace(URL_USERINFO_PATTERN, "$1[redacted]@")
        .replace(BEARER_TOKEN_PATTERN, "Bearer [redacted]")
        .replace(CONTROL_CHARS_PATTERN, " ")
        .trim();
    return scrubbed.slice(0, maxChars);
}

/**
 * Returns or initializes the per-host rate-limit and backoff tracking bucket.
 * @param {object} hostState Shell host state object.
 * @returns {{ backoffUntilMs: number, consecutiveFailures: number, count: number, reentrant: boolean, windowSecond: number }}
 */
function getOrCreateDiagnosticBucket(hostState) {
    let bucket = DIAGNOSTIC_STATE_BY_HOST.get(hostState);
    if (!bucket) {
        bucket = {
            backoffUntilMs: 0,
            consecutiveFailures: 0,
            count: 0,
            reentrant: false,
            windowSecond: 0,
        };
        DIAGNOSTIC_STATE_BY_HOST.set(hostState, bucket);
    }
    return bucket;
}

/**
 * Advances failure backoff when `transport.logEvent` throws or rejects so broken logging never
 * causes unbounded error loops.
 * @param {{ backoffUntilMs: number, consecutiveFailures: number }} bucket Host diagnostic bucket.
 */
function recordLogFailure(bucket) {
    bucket.consecutiveFailures += 1;
    if (bucket.consecutiveFailures >= MAX_CONSECUTIVE_LOG_FAILURES) {
        bucket.backoffUntilMs = Date.now() + DIAGNOSTIC_BACKOFF_MS;
    }
}
