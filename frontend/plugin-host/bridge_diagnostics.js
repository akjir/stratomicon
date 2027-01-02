// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Bounded metadata-only `plugin-bridge/1` diagnostics collector tracking per-plugin RPC rates,
 * inflight counts, latency, payload sizes, silent/explicit capability denials, and sandbox
 * lifecycle transitions without ever retaining RPC parameters, results, clipboard payloads,
 * configuration values, or file contents.
 */

const CONTROL_CHARS_PATTERN = /[\u0000-\u001f\u007f]+/g;
const DEFAULT_MAX_ENTRIES = 256;
const DEFAULT_MAX_INFLIGHT = 32;
const DEFAULT_RATE_LIMIT = 120;
const MAX_DETAIL_CHARS = 160;
const MAX_ENTRIES_LIMIT = 1024;
const MAX_LABEL_CHARS = 96;
const MAX_TRACKED_PLUGINS = 256;
const MAX_WINDOW_TIMESTAMPS = 512;
const MIN_ENTRIES_LIMIT = 16;
const RATE_WINDOW_MS = 1_000;
export const SLOW_RPC_THRESHOLD_MS = 50;
const VALID_RPC_STATUSES = new Set(["denied", "error", "ok", "rate_limited", "timeout"]);

/**
 * Creates a bounded circular-buffer diagnostics collector for `plugin-bridge/1` RPC traffic,
 * capability denials, and sandbox frame lifecycle events.
 * @param {{ maxEntries?: number, now?: () => number }} [options] Optional ring-buffer capacity and clock source.
 * @returns {PluginBridgeDiagnosticsCollector}
 */
export function createPluginBridgeDiagnosticsCollector(options = {}) {
    const capacity = clampInteger(
        options?.maxEntries,
        MIN_ENTRIES_LIMIT,
        MAX_ENTRIES_LIMIT,
        DEFAULT_MAX_ENTRIES
    );
    const nowFunction = typeof options?.now === "function" ? options.now : () => Date.now();

    /** @type {Array<Readonly<BridgeDiagnosticsEntry> | undefined>} */
    const entriesRing = new Array(capacity);
    let ringHead = 0;
    let ringSize = 0;
    let nextSeq = 1;
    let totalCalls = 0;
    let totalErrors = 0;
    let totalDenials = 0;
    let totalMaxMountMs = 0;
    let totalMaxRpcDurationMs = 0;
    let totalRateLimitHits = 0;
    let totalSlowRpcCount = 0;

    /** @type {Map<string, { denialCount: number, errorCount: number, inflightCount: number, lastActivityMs: number, lastMountMs: number | null, maxInflight: number, maxMountMs: number, maxRpcDurationMs: number, mountCount: number, peakReqPerSec: number, pluginId: string, rateLimit: number, rateLimitHits: number, rateWindow: { count: number, head: number, timestamps: Float64Array }, slowRpcCount: number, totalCalls: number }>} */
    const pluginsById = new Map();

    const getOrCreatePluginMetrics = (pluginId, timestampMs) => {
        let metrics = pluginsById.get(pluginId);
        if (metrics !== undefined) {
            return metrics;
        }
        if (pluginsById.size >= MAX_TRACKED_PLUGINS) {
            /** @type {string | null} */
            let oldestId = null;
            let oldestMs = Infinity;
            for (const [candidateId, candidate] of pluginsById.entries()) {
                if (candidate.lastActivityMs < oldestMs) {
                    oldestMs = candidate.lastActivityMs;
                    oldestId = candidateId;
                }
            }
            if (oldestId !== null) {
                pluginsById.delete(oldestId);
            }
        }
        metrics = {
            denialCount: 0,
            errorCount: 0,
            inflightCount: 0,
            lastActivityMs: timestampMs,
            lastMountMs: null,
            maxInflight: DEFAULT_MAX_INFLIGHT,
            maxMountMs: 0,
            maxRpcDurationMs: 0,
            mountCount: 0,
            peakReqPerSec: 0,
            pluginId,
            rateLimit: DEFAULT_RATE_LIMIT,
            rateLimitHits: 0,
            rateWindow: {
                count: 0,
                head: 0,
                timestamps: new Float64Array(MAX_WINDOW_TIMESTAMPS),
            },
            slowRpcCount: 0,
            totalCalls: 0,
        };
        pluginsById.set(pluginId, metrics);
        return metrics;
    };

    const pushEntry = (entry) => {
        if (ringSize < capacity) {
            const insertIndex = (ringHead + ringSize) % capacity;
            entriesRing[insertIndex] = entry;
            ringSize += 1;
            return;
        }
        entriesRing[ringHead] = entry;
        ringHead = (ringHead + 1) % capacity;
    };

    const clear = () => {
        entriesRing.fill(undefined);
        ringHead = 0;
        ringSize = 0;
        totalCalls = 0;
        totalErrors = 0;
        totalDenials = 0;
        totalMaxMountMs = 0;
        totalMaxRpcDurationMs = 0;
        totalRateLimitHits = 0;
        totalSlowRpcCount = 0;
        pluginsById.clear();
    };

    const recordRpc = (event) => {
        if (!event || typeof event !== "object") {
            return;
        }
        const pluginId = sanitizeLabel(event.pluginId, MAX_LABEL_CHARS) || "unknown";
        const timestampMs = normalizeTimestamp(event.timestampMs, nowFunction);
        const method = sanitizeLabel(event.method, MAX_LABEL_CHARS) || "unknown";
        const surface = sanitizeLabel(event.surface, MAX_LABEL_CHARS) || "unknown";
        const slotId = sanitizeNullableLabel(event.slotId, MAX_LABEL_CHARS);
        const windowId = sanitizeNullableLabel(event.windowId, MAX_LABEL_CHARS);
        const errorCode = sanitizeNullableLabel(event.errorCode, MAX_LABEL_CHARS);
        const reason = sanitizeNullableLabel(event.reason, MAX_DETAIL_CHARS);
        const status = normalizeRpcStatus(event.status, errorCode, reason);
        const durationMs = normalizeNonNegativeNumber(event.durationMs);
        const payloadBytes = normalizeNonNegativeInteger(event.payloadBytes);
        const inflightCount = normalizeNonNegativeInteger(event.inflightCount);
        const rateLimit =
            typeof event.rateLimit === "number" &&
            Number.isSafeInteger(event.rateLimit) &&
            event.rateLimit > 0
                ? event.rateLimit
                : DEFAULT_RATE_LIMIT;
        const maxInflight =
            typeof event.maxInflight === "number" &&
            Number.isSafeInteger(event.maxInflight) &&
            event.maxInflight > 0
                ? event.maxInflight
                : DEFAULT_MAX_INFLIGHT;

        const metrics = getOrCreatePluginMetrics(pluginId, timestampMs);
        metrics.lastActivityMs = Math.max(metrics.lastActivityMs, timestampMs);
        metrics.rateLimit = rateLimit;
        metrics.maxInflight = maxInflight;
        metrics.inflightCount = inflightCount;
        metrics.totalCalls += 1;
        totalCalls += 1;
        if (durationMs > metrics.maxRpcDurationMs) {
            metrics.maxRpcDurationMs = durationMs;
        }
        if (durationMs > totalMaxRpcDurationMs) {
            totalMaxRpcDurationMs = durationMs;
        }
        if (durationMs >= SLOW_RPC_THRESHOLD_MS) {
            metrics.slowRpcCount += 1;
            totalSlowRpcCount += 1;
        }

        recordRateTimestamp(metrics.rateWindow, timestampMs);
        const liveRate =
            typeof event.rateCount === "number" &&
            Number.isSafeInteger(event.rateCount) &&
            event.rateCount >= 0
                ? Math.max(event.rateCount, metrics.rateWindow.count)
                : metrics.rateWindow.count;
        if (liveRate > metrics.peakReqPerSec) {
            metrics.peakReqPerSec = liveRate;
        }

        const isRateLimited =
            status === "rate_limited" ||
            errorCode === "rate_limit_exceeded" ||
            errorCode === "too_many_requests";
        const isDenied =
            status === "denied" ||
            errorCode === "permission_denied" ||
            reason === "permission_denied" ||
            reason === "not_interactive" ||
            reason === "missing_user_activation";

        if (status !== "ok") {
            metrics.errorCount += 1;
            totalErrors += 1;
        }
        if (isDenied) {
            metrics.denialCount += 1;
            totalDenials += 1;
        }
        if (isRateLimited) {
            metrics.rateLimitHits += 1;
            totalRateLimitHits += 1;
        }

        const seq = nextSeq;
        nextSeq += 1;
        pushEntry(
            Object.freeze({
                durationMs,
                errorCode,
                inflightCount,
                kind: /** @type {"rpc"} */ ("rpc"),
                method,
                payloadBytes,
                pluginId,
                rateCount: liveRate,
                rateLimit,
                reason,
                seq,
                slotId,
                status,
                surface,
                timestampMs,
                windowId,
            })
        );
    };

    const recordDenial = (event) => {
        if (!event || typeof event !== "object") {
            return;
        }
        const pluginId = sanitizeLabel(event.pluginId, MAX_LABEL_CHARS) || "unknown";
        const timestampMs = normalizeTimestamp(event.timestampMs, nowFunction);
        const method = sanitizeLabel(event.method, MAX_LABEL_CHARS) || "unknown";
        const reason = sanitizeLabel(event.reason, MAX_DETAIL_CHARS) || "permission_denied";
        const surface = sanitizeLabel(event.surface, MAX_LABEL_CHARS) || "unknown";
        const slotId = sanitizeNullableLabel(event.slotId, MAX_LABEL_CHARS);
        const windowId = sanitizeNullableLabel(event.windowId, MAX_LABEL_CHARS);

        const metrics = getOrCreatePluginMetrics(pluginId, timestampMs);
        metrics.lastActivityMs = Math.max(metrics.lastActivityMs, timestampMs);
        metrics.denialCount += 1;
        metrics.errorCount += 1;
        totalDenials += 1;
        totalErrors += 1;

        const seq = nextSeq;
        nextSeq += 1;
        pushEntry(
            Object.freeze({
                durationMs: 0,
                errorCode: "permission_denied",
                inflightCount: metrics.inflightCount,
                kind: /** @type {"denial"} */ ("denial"),
                method,
                payloadBytes: 0,
                pluginId,
                rateCount: countRecentRateTimestamps(metrics.rateWindow, timestampMs),
                rateLimit: metrics.rateLimit,
                reason,
                seq,
                slotId,
                status: /** @type {"denied"} */ ("denied"),
                surface,
                timestampMs,
                windowId,
            })
        );
    };

    const recordLifecycle = (event) => {
        if (!event || typeof event !== "object") {
            return;
        }
        const rawEvent = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (event));
        const pluginId = sanitizeLabel(event.pluginId, MAX_LABEL_CHARS) || "unknown";
        const timestampMs = normalizeTimestamp(event.timestampMs, nowFunction);
        const lifecycleEvent = sanitizeLabel(event.event, MAX_LABEL_CHARS) || "lifecycle";
        const detail = sanitizeNullableLabel(event.detail, MAX_DETAIL_CHARS);
        const surface = sanitizeLabel(event.surface, MAX_LABEL_CHARS) || "unknown";
        const slotId = sanitizeNullableLabel(event.slotId, MAX_LABEL_CHARS);
        const windowId = sanitizeNullableLabel(event.windowId, MAX_LABEL_CHARS);
        const rawDuration = rawEvent.durationMs ?? rawEvent.mountMs;
        const durationMs = normalizeNonNegativeNumber(rawDuration);

        const metrics = getOrCreatePluginMetrics(pluginId, timestampMs);
        metrics.lastActivityMs = Math.max(metrics.lastActivityMs, timestampMs);
        if (lifecycleEvent === "frame_mounted") {
            metrics.mountCount += 1;
            if (typeof rawDuration === "number" && Number.isFinite(rawDuration) && rawDuration >= 0) {
                metrics.lastMountMs = durationMs;
                if (durationMs > metrics.maxMountMs) {
                    metrics.maxMountMs = durationMs;
                }
                if (durationMs > totalMaxMountMs) {
                    totalMaxMountMs = durationMs;
                }
            }
        }

        const seq = nextSeq;
        nextSeq += 1;
        pushEntry(
            Object.freeze({
                durationMs,
                errorCode: null,
                inflightCount: metrics.inflightCount,
                kind: /** @type {"lifecycle"} */ ("lifecycle"),
                method: lifecycleEvent,
                payloadBytes: 0,
                pluginId,
                rateCount: countRecentRateTimestamps(metrics.rateWindow, timestampMs),
                rateLimit: metrics.rateLimit,
                reason: detail,
                seq,
                slotId,
                status: /** @type {"lifecycle"} */ ("lifecycle"),
                surface,
                timestampMs,
                windowId,
            })
        );
    };

    const getSnapshot = () => {
        const generatedAtMs = normalizeTimestamp(undefined, nowFunction);
        /** @type {Array<Readonly<BridgeDiagnosticsEntry>>} */
        const entries = new Array(ringSize);
        for (let index = 0; index < ringSize; index += 1) {
            entries[index] = /** @type {Readonly<BridgeDiagnosticsEntry>} */ (
                entriesRing[(ringHead + index) % capacity]
            );
        }

        const sortedIds = [...pluginsById.keys()].sort((left, right) => left.localeCompare(right));
        let aggregateReqPerSec = 0;
        let aggregateInflight = 0;
        /** @type {Array<Readonly<BridgeDiagnosticsPluginSummary>>} */
        const plugins = sortedIds.map((pluginId) => {
            const metrics = /** @type {NonNullable<ReturnType<typeof pluginsById.get>>} */ (
                pluginsById.get(pluginId)
            );
            const reqPerSec = countRecentRateTimestamps(metrics.rateWindow, generatedAtMs);
            if (reqPerSec > metrics.peakReqPerSec) {
                metrics.peakReqPerSec = reqPerSec;
            }
            aggregateReqPerSec += reqPerSec;
            aggregateInflight += metrics.inflightCount;
            return Object.freeze({
                activeFrames: 0,
                clipboardActions: 0,
                clipboardTargets: 0,
                commands: 0,
                denialCount: metrics.denialCount,
                devMode: false,
                devTrustActive: false,
                dropTargets: 0,
                errorCount: metrics.errorCount,
                inflightCount: metrics.inflightCount,
                lastActivityMs: metrics.lastActivityMs,
                lastMountMs: metrics.lastMountMs,
                maxInflight: metrics.maxInflight,
                maxMountMs: metrics.maxMountMs,
                maxRpcDurationMs: metrics.maxRpcDurationMs,
                moduleBlobUrls: 0,
                mountCount: metrics.mountCount,
                origin: "external",
                peakReqPerSec: metrics.peakReqPerSec,
                pluginId: metrics.pluginId,
                rateLimit: metrics.rateLimit,
                rateLimitHits: metrics.rateLimitHits,
                reqPerSec,
                slowRpcCount: metrics.slowRpcCount,
                stateBytes: 0,
                stateQuotaBytes: 65_536,
                thumbnailBlobUrls: 0,
                thumbnailPoolEntries: 0,
                totalCalls: metrics.totalCalls,
            });
        });

        return Object.freeze({
            entries: Object.freeze(entries),
            generatedAtMs,
            plugins: Object.freeze(plugins),
            totals: Object.freeze({
                activeFrames: 0,
                denialCount: totalDenials,
                entryCount: ringSize,
                errorCount: totalErrors,
                inflightCount: aggregateInflight,
                maxEntries: capacity,
                maxMountMs: totalMaxMountMs,
                maxRpcDurationMs: totalMaxRpcDurationMs,
                moduleBlobUrls: 0,
                pluginCount: plugins.length,
                rateLimitHits: totalRateLimitHits,
                reqPerSec: aggregateReqPerSec,
                slowRpcCount: totalSlowRpcCount,
                stateBytes: 0,
                stateQuotaBytes: 262_144,
                thumbnailBlobUrls: 0,
                thumbnailPoolEntries: 0,
                totalCalls,
            }),
        });
    };

    return Object.freeze({
        clear,
        getSnapshot,
        recordDenial,
        recordLifecycle,
        recordRpc,
    });
}

function clampInteger(rawValue, minValue, maxValue, fallback) {
    if (typeof rawValue !== "number" || !Number.isFinite(rawValue)) {
        return fallback;
    }
    const rounded = Math.trunc(rawValue);
    if (rounded < minValue) {
        return minValue;
    }
    if (rounded > maxValue) {
        return maxValue;
    }
    return rounded;
}

function countRecentRateTimestamps(rateWindow, nowMs) {
    const capacity = rateWindow.timestamps.length;
    while (
        rateWindow.count > 0 &&
        nowMs - rateWindow.timestamps[rateWindow.head] >= RATE_WINDOW_MS
    ) {
        rateWindow.head = (rateWindow.head + 1) % capacity;
        rateWindow.count -= 1;
    }
    return rateWindow.count;
}

function normalizeNonNegativeInteger(rawValue) {
    if (typeof rawValue !== "number" || !Number.isFinite(rawValue) || rawValue <= 0) {
        return 0;
    }
    return Math.round(rawValue);
}

function normalizeNonNegativeNumber(rawValue) {
    if (typeof rawValue !== "number" || !Number.isFinite(rawValue) || rawValue <= 0) {
        return 0;
    }
    return Math.round(rawValue * 100) / 100;
}

function normalizeRpcStatus(rawStatus, errorCode, reason) {
    if (typeof rawStatus === "string" && VALID_RPC_STATUSES.has(rawStatus)) {
        return /** @type {"denied" | "error" | "ok" | "rate_limited" | "timeout"} */ (rawStatus);
    }
    if (errorCode === "rate_limit_exceeded" || errorCode === "too_many_requests") {
        return "rate_limited";
    }
    if (errorCode === "rpc_timeout") {
        return "timeout";
    }
    if (
        errorCode === "permission_denied" ||
        reason === "permission_denied" ||
        reason === "not_interactive" ||
        reason === "missing_user_activation"
    ) {
        return "denied";
    }
    return errorCode ? "error" : "ok";
}

function normalizeTimestamp(rawTimestamp, nowFunction) {
    if (typeof rawTimestamp === "number" && Number.isFinite(rawTimestamp) && rawTimestamp >= 0) {
        return Math.round(rawTimestamp);
    }
    const nowValue = nowFunction();
    return typeof nowValue === "number" && Number.isFinite(nowValue) && nowValue >= 0
        ? Math.round(nowValue)
        : 0;
}

function recordRateTimestamp(rateWindow, timestampMs) {
    countRecentRateTimestamps(rateWindow, timestampMs);
    const capacity = rateWindow.timestamps.length;
    if (rateWindow.count >= capacity) {
        rateWindow.timestamps[rateWindow.head] = timestampMs;
        rateWindow.head = (rateWindow.head + 1) % capacity;
        return;
    }
    const tail = (rateWindow.head + rateWindow.count) % capacity;
    rateWindow.timestamps[tail] = timestampMs;
    rateWindow.count += 1;
}

function sanitizeLabel(rawValue, maxLength) {
    if (typeof rawValue !== "string") {
        return "";
    }
    const cleaned = rawValue.replace(CONTROL_CHARS_PATTERN, " ").trim();
    return cleaned.length > maxLength ? cleaned.slice(0, maxLength) : cleaned;
}

function sanitizeNullableLabel(rawValue, maxLength) {
    const cleaned = sanitizeLabel(rawValue, maxLength);
    return cleaned.length > 0 ? cleaned : null;
}
