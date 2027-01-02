// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Secret-free, rate-limited, loop-safe diagnostic logging helpers shared across App Shell
 * controllers without importing from `frontend/transport/`.
 */

const BEARER_TOKEN_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const CALLER_FRAME_PATTERN = /([A-Za-z0-9._-]+\.(?:m?js|cjs|ts))(?:\?[^:\s)\r\n]*)?:(\d+)/g;
const CONTROL_CHARS_PATTERN = /[\u0000-\u001f\u007f-\u009f]+/g;
const DIAGNOSTIC_BACKOFF_MS = 2_000;
const DIAGNOSTIC_LEVEL_RANK = new Map([
    ["trace", 0],
    ["debug", 1],
    ["info", 2],
    ["warn", 3],
    ["error", 4],
]);
/** @type {WeakMap<object, { backoffUntilMs: number, consecutiveFailures: number, count: number, reentrant: boolean, traceCount: number, traceWarnedInWindow: boolean, traceWindowSecond: number, windowSecond: number }>} */
const DIAGNOSTIC_STATE_BY_HOST = new WeakMap();
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_CALLER_BASENAME_CHARS = 48;
const MAX_CALLER_FRAMES = 8;
const MAX_CONSECUTIVE_LOG_FAILURES = 3;
const MAX_DIAGNOSTIC_CLASS_CHARS = 48;
const MAX_DIAGNOSTIC_EVENT_NAME_CHARS = 96;
const MAX_DIAGNOSTIC_FIELDS = 16;
const MAX_DIAGNOSTIC_FIELD_CHARS = 200;
const MAX_DIAGNOSTIC_MESSAGE_CHARS = 320;
const MAX_DIAGNOSTIC_TAG_CHARS = 24;
const MAX_EXTENSION_CHARS = 16;
const MAX_RAW_CLASS_SCAN_CHARS = 512;
const MAX_RAW_STACK_SCAN_CHARS = 4096;
const MAX_SHELL_DIAGNOSTICS_PER_SECOND = 12;
const MAX_SHELL_TRACE_DIAGNOSTICS_PER_SECOND = 64;
const NOOP_PERF_SPAN = Object.freeze({
    end() {
        return false;
    },
});
const REDACTED_KEY_PATTERN =
    /(?:pass(?:word|phrase)?|secret|token|auth(?:orization)?|credential|cookie|api[_-]?key|private[_-]?key)/i;
const SAFE_CLASS_TOKEN_PATTERN = /^[A-Za-z0-9_-]{1,48}$/;
const SAFE_TAG_PATTERN = /[^a-z0-9-]/g;
const URL_USERINFO_PATTERN = /\b(https?:\/\/)([^/\s@]+)@/gi;
const VALID_LEVELS = new Set(["debug", "error", "info", "trace", "warn"]);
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
 * Captures up to `MAX_CALLER_FRAMES` privacy-safe `basename.js:line` call-stack frames,
 * stripping all OS directories, schemes, hosts, credentials, query strings, and non-JS paths.
 * @param {ReadonlyArray<string> | ReadonlySet<string> | null} [skipBasenames] Optional leading internal script basenames to omit.
 * @param {string | null} [rawStackOverride] Optional stack string override for deterministic testing.
 * @returns {string}
 */
export function captureDiagnosticCallerFrames(skipBasenames = null, rawStackOverride = null) {
    const rawStack =
        typeof rawStackOverride === "string"
            ? rawStackOverride
            : String(new Error().stack ?? "");
    if (rawStack.length === 0) {
        return "";
    }
    const skipSet =
        skipBasenames instanceof Set
            ? skipBasenames
            : Array.isArray(skipBasenames)
              ? new Set(skipBasenames)
              : null;
    const boundedStack = rawStack.slice(0, MAX_RAW_STACK_SCAN_CHARS);
    const lines = boundedStack.split(/\r?\n/);
    /** @type {Array<string>} */
    const frames = [];
    for (const line of lines) {
        if (frames.length >= MAX_CALLER_FRAMES) {
            break;
        }
        CALLER_FRAME_PATTERN.lastIndex = 0;
        /** @type {RegExpExecArray | null} */
        let matched = null;
        /** @type {RegExpExecArray | null} */
        let nextMatch = CALLER_FRAME_PATTERN.exec(line);
        while (nextMatch !== null) {
            matched = nextMatch;
            nextMatch = CALLER_FRAME_PATTERN.exec(line);
        }
        if (matched === null) {
            continue;
        }
        const rawBasename = matched[1];
        const lineNumber = matched[2];
        if (frames.length === 0 && skipSet !== null && skipSet.has(rawBasename)) {
            continue;
        }
        const basename =
            rawBasename.length > MAX_CALLER_BASENAME_CHARS
                ? rawBasename.slice(-MAX_CALLER_BASENAME_CHARS)
                : rawBasename;
        frames.push(`${basename}:${lineNumber}`);
    }
    return frames.join(" <- ").slice(0, MAX_DIAGNOSTIC_FIELD_CHARS);
}

/**
 * Extracts privacy-safe structural metadata (lowercase HTML tag, first safe CSS class token, and
 * enclosing `.tile-window` ID) from a DOM node for trace diagnostics without reading text or paths.
 * @param {unknown} element Candidate DOM element or event target.
 * @returns {{ className: string, tag: string, windowId: string | null }}
 */
export function describeDiagnosticElement(element) {
    if (!element || typeof element !== "object") {
        return { className: "", tag: "", windowId: null };
    }
    const candidate = /** @type {any} */ (element);
    const rawTag = typeof candidate.tagName === "string" ? candidate.tagName : "";
    const tag = rawTag
        .trim()
        .toLowerCase()
        .replace(SAFE_TAG_PATTERN, "")
        .slice(0, MAX_DIAGNOSTIC_TAG_CHARS);
    const rawClassName =
        typeof candidate.className === "string"
            ? candidate.className
            : typeof candidate.className?.baseVal === "string"
              ? candidate.className.baseVal
              : "";
    let className = "";
    if (rawClassName.length > 0) {
        const boundedClassText = rawClassName.slice(0, MAX_RAW_CLASS_SCAN_CHARS).trim();
        if (boundedClassText.length > 0) {
            for (const token of boundedClassText.split(/\s+/)) {
                if (SAFE_CLASS_TOKEN_PATTERN.test(token)) {
                    className = token.slice(0, MAX_DIAGNOSTIC_CLASS_CHARS);
                    break;
                }
            }
        }
    }
    let windowId = null;
    if (typeof candidate.closest === "function") {
        const ownerTile = candidate.closest(".tile-window");
        if (typeof ownerTile?.dataset?.windowId === "string" && ownerTile.dataset.windowId.length > 0) {
            windowId = ownerTile.dataset.windowId;
        }
    } else {
        let current = candidate;
        let depth = 0;
        while (current && typeof current === "object" && depth < 32) {
            if (
                current.classList?.contains?.("tile-window") &&
                typeof current.dataset?.windowId === "string" &&
                current.dataset.windowId.length > 0
            ) {
                windowId = current.dataset.windowId;
                break;
            }
            current = current.parentNode ?? null;
            depth += 1;
        }
    }
    return { className, tag, windowId };
}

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
 * Formats a privacy-safe compact element descriptor (`tag.class@windowId`) for diagnostic fields.
 * @param {unknown} element Candidate DOM element or event target.
 * @returns {string}
 */
export function formatDiagnosticElement(element) {
    const described = describeDiagnosticElement(element);
    let summary = described.tag;
    if (described.className.length > 0) {
        summary = summary.length > 0 ? `${summary}.${described.className}` : `.${described.className}`;
    }
    if (described.windowId !== null) {
        summary = summary.length > 0 ? `${summary}@${described.windowId}` : `@${described.windowId}`;
    }
    return summary.slice(0, MAX_DIAGNOSTIC_FIELD_CHARS);
}

/**
 * Formats a compact privacy-safe hover `pointermove` telemetry summary (`x,y`, prior coords,
 * movement delta, screen coords, pointer flags, geometric hit window, and live `elementFromPoint`
 * window ID) strictly inside error/warn diagnostic paths without running on normal hot moves.
 * @param {Document | null | undefined} documentObject Active host document.
 * @param {HoverPointerSnapshot | null | undefined} pointerSnapshot Captured hover pointer snapshot.
 * @returns {string}
 */
export function formatHoverPointerInfo(documentObject, pointerSnapshot) {
    if (!pointerSnapshot || typeof pointerSnapshot !== "object") {
        return "";
    }
    const x = typeof pointerSnapshot.x === "number" && Number.isFinite(pointerSnapshot.x)
        ? Math.round(pointerSnapshot.x)
        : "na";
    const y = typeof pointerSnapshot.y === "number" && Number.isFinite(pointerSnapshot.y)
        ? Math.round(pointerSnapshot.y)
        : "na";
    const prev =
        typeof pointerSnapshot.prevX === "number" && typeof pointerSnapshot.prevY === "number"
            ? `${Math.round(pointerSnapshot.prevX)},${Math.round(pointerSnapshot.prevY)}`
            : "na";
    const mv =
        typeof pointerSnapshot.mvX === "number" && typeof pointerSnapshot.mvY === "number"
            ? `${Math.round(pointerSnapshot.mvX)},${Math.round(pointerSnapshot.mvY)}`
            : "na";
    const scr =
        typeof pointerSnapshot.scrX === "number" && typeof pointerSnapshot.scrY === "number"
            ? `${Math.round(pointerSnapshot.scrX)},${Math.round(pointerSnapshot.scrY)}`
            : "na";
    const pid = typeof pointerSnapshot.pid === "number" ? pointerSnapshot.pid : "na";
    const tr = typeof pointerSnapshot.trusted === "number" ? pointerSnapshot.trusted : -1;
    const pri = typeof pointerSnapshot.primary === "number" ? pointerSnapshot.primary : -1;
    const hit =
        typeof pointerSnapshot.hitWindowId === "string" && pointerSnapshot.hitWindowId.length > 0
            ? pointerSnapshot.hitWindowId
            : "na";
    let efp = "na";
    if (
        typeof documentObject?.elementFromPoint === "function" &&
        typeof x === "number" &&
        typeof y === "number"
    ) {
        try {
            const hitElement = documentObject.elementFromPoint(x, y);
            const described = describeDiagnosticElement(hitElement);
            efp = described.windowId ?? (described.tag || "none");
        } catch {
            efp = "err";
        }
    }
    return `x=${x},${y} prev=${prev} mv=${mv} scr=${scr} pid=${pid} tr=${tr} pri=${pri} hit=${hit} efp=${efp}`.slice(
        0,
        MAX_DIAGNOSTIC_FIELD_CHARS
    );
}

/**
 * Emits one secret-free, rate-limited, loop-safe diagnostic event via `state.transport.logEvent`.
 * Returns `true` when dispatched and `false` when suppressed by active capture level, disposal,
 * rate limit, re-entrancy, or consecutive transport failure backoff.
 * @param {ShellHostState | { disposed?: boolean, loggingEnabled?: boolean, loggingLevel?: string, loggingPolicySynced?: boolean, transport?: StratomiconTransport | null } | null | undefined} state Shared shell host state.
 * @param {string} level Diagnostic severity (`trace`, `debug`, `info`, `warn`, or `error`).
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
    const normalizedLevel = VALID_LEVELS.has(level) ? level : "warn";
    if (!shouldEmitShellDiagnostic(state, normalizedLevel)) {
        return false;
    }
    const safeEventName = sanitizeDiagnosticText(eventName, MAX_DIAGNOSTIC_EVENT_NAME_CHARS);
    if (safeEventName.length === 0) {
        return false;
    }

    const hostState = /** @type {object} */ (state);
    const bucket = getOrCreateDiagnosticBucket(hostState);
    if (bucket.reentrant) {
        return false;
    }
    const nowMs = Date.now();
    if (bucket.backoffUntilMs > nowMs) {
        return false;
    }
    const nowSecond = Math.floor(nowMs / 1000);
    if (normalizedLevel === "trace") {
        if (nowSecond !== bucket.traceWindowSecond) {
            bucket.traceWindowSecond = nowSecond;
            bucket.traceCount = 0;
            bucket.traceWarnedInWindow = false;
        }
        if (bucket.traceCount >= MAX_SHELL_TRACE_DIAGNOSTICS_PER_SECOND) {
            if (!bucket.traceWarnedInWindow) {
                bucket.traceWarnedInWindow = true;
                dispatchDiagnosticToTransport(
                    /** @type {{ transport: StratomiconTransport }} */ (state),
                    bucket,
                    "warn",
                    "ui",
                    "shell.trace.rate_limited",
                    { limit_per_second: MAX_SHELL_TRACE_DIAGNOSTICS_PER_SECOND },
                    "Shell trace diagnostics exceeded per-second rate limit."
                );
            }
            return false;
        }
        bucket.traceCount += 1;
    } else {
        if (nowSecond !== bucket.windowSecond) {
            bucket.windowSecond = nowSecond;
            bucket.count = 0;
        }
        if (bucket.count >= MAX_SHELL_DIAGNOSTICS_PER_SECOND) {
            return false;
        }
        bucket.count += 1;
    }

    const normalizedTag = VALID_SUBSYSTEMS.has(tag) ? tag : "ui";
    const safeFields = sanitizeDiagnosticFields(fields);
    const safeMessage =
        typeof message === "string"
            ? sanitizeDiagnosticText(message, MAX_DIAGNOSTIC_MESSAGE_CHARS) || null
            : null;

    return dispatchDiagnosticToTransport(
        /** @type {{ transport: StratomiconTransport }} */ (state),
        bucket,
        normalizedLevel,
        normalizedTag,
        safeEventName,
        safeFields,
        safeMessage
    );
}

/**
 * Emits one structured shell diagnostic lazily with zero field construction and zero IPC/HTTP
 * traffic when active logging settings suppress `level`.
 * @param {ShellHostState | { disposed?: boolean, loggingEnabled?: boolean, loggingLevel?: string, loggingPolicySynced?: boolean, transport?: StratomiconTransport | null } | null | undefined} state Shared shell host state.
 * @param {string} level Diagnostic severity (`trace`, `debug`, `info`, `warn`, or `error`).
 * @param {string} tag Diagnostic subsystem tag (`core`, `nom`, `index`, `sync`, `mcp`, `plugin`, `transport`, `ui`).
 * @param {string} eventName Machine-readable dotted event name.
 * @param {(() => Record<string, unknown> | null) | null} [buildFields] Lazy field builder executed only when `level` passes.
 * @param {string | null} [message] Optional concise human-readable diagnostic message.
 * @returns {boolean}
 */
export function logShellDiagnosticLazy(
    state,
    level,
    tag,
    eventName,
    buildFields = null,
    message = null
) {
    const normalizedLevel = VALID_LEVELS.has(level) ? level : "warn";
    if (!shouldEmitShellDiagnostic(state, normalizedLevel)) {
        return false;
    }
    const fields = typeof buildFields === "function" ? buildFields() : null;
    return logShellDiagnostic(state, normalizedLevel, tag, eventName, fields, message);
}

/**
 * Captures the immediate focus initiator trigger on `state` (always-on, zero-allocation) and
 * records element metadata only when `trace` capture is active, guaranteeing zero heap allocations
 * and zero DOM traversal on normal focus paths.
 * @param {ShellHostState | null | undefined} state Shared shell host state.
 * @param {string} trigger Focus trigger identifier (e.g. `pointerdown`, `hover-pointermove`, `focusin`).
 * @param {unknown} [target] Optional DOM event target or focused element.
 */
export function recordPendingFocusTrace(state, trigger, target = null) {
    if (!state) {
        return;
    }
    const normalizedTrigger =
        typeof trigger === "string" && trigger.length > 0 ? trigger : "store";
    state.pendingFocusTrigger = normalizedTrigger;
    if (!shouldEmitShellDiagnostic(state, "trace")) {
        return;
    }
    const described = describeDiagnosticElement(target);
    state.pendingFocusTraceMeta = {
        targetClass: described.className,
        targetTag: described.tag,
        trigger: sanitizeDiagnosticText(normalizedTrigger, 48) || "store",
    };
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
 * Evaluates in `O(1)` without allocations whether `state` should dispatch a shell diagnostic at
 * `level`. `trace` and `debug` require explicit opt-in (`loggingEnabled === true` and matching
 * `loggingLevel`); once logging policy has synced, `info`+ also short-circuits while disabled.
 * @param {ShellHostState | { disposed?: boolean, loggingEnabled?: boolean, loggingLevel?: string, loggingPolicySynced?: boolean, transport?: StratomiconTransport | null } | null | undefined} state Shared shell host state.
 * @param {string} level Diagnostic severity (`trace`, `debug`, `info`, `warn`, or `error`).
 * @returns {boolean}
 */
export function shouldEmitShellDiagnostic(state, level) {
    if (
        !state ||
        typeof state !== "object" ||
        state.disposed ||
        typeof state.transport?.logEvent !== "function"
    ) {
        return false;
    }
    const normalizedLevel = VALID_LEVELS.has(level) ? level : "warn";
    const levelRank = DIAGNOSTIC_LEVEL_RANK.get(normalizedLevel) ?? 3;
    const captureLevel = normalizeShellLoggingLevel(state.loggingLevel);
    const captureRank = DIAGNOSTIC_LEVEL_RANK.get(captureLevel) ?? 2;
    if (levelRank < 2) {
        return state.loggingEnabled === true && captureRank <= levelRank;
    }
    if (state.loggingPolicySynced === true) {
        return state.loggingEnabled === true && captureRank <= levelRank;
    }
    return true;
}

/**
 * Starts a monotonic trace-level performance span that allocates zero objects and records nothing
 * when `trace` capture is inactive on `state`. Calling `end(fields, message)` emits one `trace`
 * diagnostic containing `duration_ms` when elapsed time meets or exceeds `thresholdMs`.
 * @param {ShellHostState | { disposed?: boolean, loggingEnabled?: boolean, loggingLevel?: string, loggingPolicySynced?: boolean, transport?: StratomiconTransport | null } | null | undefined} state Shared shell host state.
 * @param {string} tag Diagnostic subsystem tag (`core`, `index`, `plugin`, `transport`, `ui`, etc.).
 * @param {string} eventName Machine-readable dotted event name.
 * @param {number} [thresholdMs] Optional minimum duration threshold in milliseconds (default `0`).
 * @returns {Readonly<{ end: (fields?: Record<string, unknown> | (() => Record<string, unknown> | null) | null, message?: string | null) => boolean }>}
 */
export function startShellPerfSpan(state, tag, eventName, thresholdMs = 0) {
    if (!shouldEmitShellDiagnostic(state, "trace")) {
        return NOOP_PERF_SPAN;
    }
    const minDurationMs =
        typeof thresholdMs === "number" && Number.isFinite(thresholdMs) && thresholdMs > 0
            ? thresholdMs
            : 0;
    const startMs = readMonotonicNowMs();
    let ended = false;
    return {
        end(fieldsOrBuilder = null, message = null) {
            if (ended) {
                return false;
            }
            ended = true;
            if (!shouldEmitShellDiagnostic(state, "trace")) {
                return false;
            }
            const durationMs =
                Math.max(0, Math.round((readMonotonicNowMs() - startMs) * 100) / 100);
            if (durationMs < minDurationMs) {
                return false;
            }
            const extraFields =
                typeof fieldsOrBuilder === "function" ? fieldsOrBuilder() : fieldsOrBuilder;
            const mergedFields =
                extraFields && typeof extraFields === "object" && !Array.isArray(extraFields)
                    ? { ...extraFields, duration_ms: durationMs }
                    : { duration_ms: durationMs };
            return logShellDiagnostic(state, "trace", tag, eventName, mergedFields, message);
        },
    };
}

/**
 * Synchronizes mirrored `global:logging` capture policy onto `state`, resetting `loggingLevel` to
 * `"info"` and clearing pending trace metadata whenever logging is disabled.
 * @param {ShellHostState | null | undefined} state Shared shell host state.
 * @param {Record<string, unknown> | null | undefined} loggingSection Raw `global:logging` settings map or `logging:changed` payload.
 */
export function syncShellLoggingPolicy(state, loggingSection) {
    if (!state || !loggingSection || typeof loggingSection !== "object") {
        return;
    }
    const nextEnabled =
        typeof loggingSection.enabled === "boolean"
            ? loggingSection.enabled
            : Boolean(state.loggingEnabled);
    const nextLevel = nextEnabled
        ? normalizeShellLoggingLevel(loggingSection.level ?? state.loggingLevel)
        : "info";
    state.loggingEnabled = nextEnabled;
    state.loggingLevel = nextLevel;
    state.loggingPolicySynced = true;
    if (!nextEnabled || nextLevel !== "trace") {
        state.pendingFocusTraceMeta = null;
    }
}

/**
 * Dispatches one sanitized diagnostic payload through `state.transport.logEvent` with re-entrancy
 * protection and failure-backoff tracking.
 * @param {{ transport: StratomiconTransport }} state Host state holding transport.
 * @param {{ backoffUntilMs: number, consecutiveFailures: number, reentrant: boolean }} bucket Host diagnostic bucket.
 * @param {string} level Validated severity level.
 * @param {string} tag Validated subsystem tag.
 * @param {string} eventName Sanitized event token.
 * @param {Record<string, boolean | number | string>} fields Sanitized primitive fields.
 * @param {string | null} message Sanitized message string or null.
 * @returns {boolean}
 */
function dispatchDiagnosticToTransport(state, bucket, level, tag, eventName, fields, message) {
    bucket.reentrant = true;
    try {
        const result = state.transport.logEvent(level, tag, eventName, fields, message);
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
 * Returns or initializes the per-host rate-limit and backoff tracking bucket.
 * @param {object} hostState Shell host state object.
 * @returns {{ backoffUntilMs: number, consecutiveFailures: number, count: number, reentrant: boolean, traceCount: number, traceWarnedInWindow: boolean, traceWindowSecond: number, windowSecond: number }}
 */
function getOrCreateDiagnosticBucket(hostState) {
    let bucket = DIAGNOSTIC_STATE_BY_HOST.get(hostState);
    if (!bucket) {
        bucket = {
            backoffUntilMs: 0,
            consecutiveFailures: 0,
            count: 0,
            reentrant: false,
            traceCount: 0,
            traceWarnedInWindow: false,
            traceWindowSecond: 0,
            windowSecond: 0,
        };
        DIAGNOSTIC_STATE_BY_HOST.set(hostState, bucket);
    }
    return bucket;
}

/**
 * Normalizes a candidate shell logging capture level string, defaulting to `"info"`.
 * @param {unknown} rawLevel Candidate level value.
 * @returns {"debug" | "error" | "info" | "trace" | "warn"}
 */
function normalizeShellLoggingLevel(rawLevel) {
    if (typeof rawLevel !== "string") {
        return "info";
    }
    const normalized = rawLevel.trim().toLowerCase();
    return VALID_LEVELS.has(normalized)
        ? /** @type {"debug" | "error" | "info" | "trace" | "warn"} */ (normalized)
        : "info";
}

/**
 * Reads a monotonic high-resolution timestamp in milliseconds, falling back to `Date.now()`.
 * @returns {number}
 */
function readMonotonicNowMs() {
    if (typeof globalThis.performance?.now === "function") {
        return globalThis.performance.now();
    }
    return Date.now();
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
