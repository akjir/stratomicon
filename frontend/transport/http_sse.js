// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Bounded HTTP Server-Sent Events (SSE) frame parser and auto-reconnecting stream subscriber
 * for `/api/events` reactive core event delivery.
 */

import { normalizeCoreEventEnvelope } from "./norm_platform.js";

const CARRIAGE_RETURN_PATTERN = /\r/g;
const CRLF_PATTERN = /\r\n/g;
const DEFAULT_SSE_MAX_RETRY_DELAY_MS = 10000;
const DEFAULT_SSE_RETRY_DELAY_MS = 500;
const MAX_SSE_BUFFER_BYTES = 1_048_576;
const SSE_STABLE_CONNECTION_MS = 5_000;

/**
 * @typedef {{
 *   eventName: string,
 *   fields: Record<string, boolean | number | string>,
 *   level: "debug" | "error" | "info" | "warn",
 *   message: string | null,
 * }} HttpSseDiagnosticEvent
 */

/**
 * @typedef {SubscribeCoreEventsOptions & {
 *   initialVaultEpoch?: number,
 *   onDiagnostic?: (diagnostic: HttpSseDiagnosticEvent) => void,
 * }} HttpSseSubscribeOptions
 */

/**
 * Subscribes to the HTTP SSE `/api/events` stream with sequence resume, bounded frame buffering,
 * live connection state transitions, immediate reconnect support, and exponential backoff.
 * @param {{ baseUrl: string, fetchFunction: typeof fetch, handler: (envelope: CoreEventEnvelope) => void, options?: HttpSseSubscribeOptions }} parameters Stream configuration.
 * @returns {CoreEventSubscriptionDispose & { reconnectNow: () => void, resetSequence: (nextSeq: number, nextVaultEpoch?: number) => void }}
 */
export function subscribeHttpCoreEvents(parameters) {
    const { baseUrl, fetchFunction, handler, options } = parameters;
    if (typeof handler !== "function") {
        /** @type {CoreEventSubscriptionDispose & { reconnectNow: () => void, resetSequence: (nextSeq: number, nextVaultEpoch?: number) => void }} */
        const noopDispose = () => {};
        noopDispose.reconnectNow = () => {};
        noopDispose.resetSequence = () => {};
        return noopDispose;
    }

    const onConnectionStateChange =
        typeof options?.onConnectionStateChange === "function"
            ? options.onConnectionStateChange
            : null;
    const onDiagnostic =
        typeof options?.onDiagnostic === "function" ? options.onDiagnostic : null;

    const rawInitialVaultEpoch = options?.initialVaultEpoch;
    const rawRetryDelayMs = options?.retryDelayMs;
    const rawSince = options?.since;
    const state = {
        abortController: /** @type {AbortController | null} */ (null),
        active: true,
        activeReader: /** @type {ReadableStreamDefaultReader<Uint8Array> | null} */ (null),
        baseRetryDelayMs:
            typeof rawRetryDelayMs === "number" &&
            Number.isFinite(rawRetryDelayMs) &&
            rawRetryDelayMs > 0
                ? Math.floor(rawRetryDelayMs)
                : DEFAULT_SSE_RETRY_DELAY_MS,
        connectionState: /** @type {CoreEventConnectionState | null} */ (null),
        hasConnectedOnce: false,
        lastSeq:
            typeof rawSince === "number" && Number.isFinite(rawSince) && rawSince >= 0
                ? Math.floor(rawSince)
                : 0,
        lastVaultEpoch:
            typeof rawInitialVaultEpoch === "number" &&
            Number.isFinite(rawInitialVaultEpoch) &&
            rawInitialVaultEpoch >= 0
                ? Math.floor(rawInitialVaultEpoch)
                : 0,
        maxRetryDelayMs: DEFAULT_SSE_MAX_RETRY_DELAY_MS,
        retryAttempt: 0,
        retryTimerId: /** @type {ReturnType<typeof setTimeout> | null} */ (null),
    };
    state.maxRetryDelayMs = Math.max(state.baseRetryDelayMs, DEFAULT_SSE_MAX_RETRY_DELAY_MS);

    /**
     * Reports bounded transport diagnostics while isolating callback failures.
     * @param {"debug" | "error" | "info" | "warn"} level Diagnostic severity.
     * @param {string} eventName Machine-readable transport event name.
     * @param {Record<string, boolean | number | string>} fields Structured primitive fields.
     * @param {string | null} message Concise human-readable summary.
     */
    const reportDiagnostic = (level, eventName, fields, message) => {
        if (onDiagnostic === null) {
            return;
        }
        try {
            onDiagnostic({ eventName, fields, level, message });
        } catch {
            // Isolate diagnostic listener errors so SSE streaming stays healthy.
        }
    };

    /**
     * Reports connection state changes strictly on transitions while isolating listener errors.
     * @param {CoreEventConnectionState} nextState Next stream connection state.
     */
    const reportConnectionState = (nextState) => {
        if (state.connectionState === nextState) {
            return;
        }
        const previousState = state.connectionState;
        state.connectionState = nextState;
        if (onConnectionStateChange !== null) {
            try {
                onConnectionStateChange(nextState);
            } catch {
                // Isolate connection state listener failures so SSE recovery stays healthy.
            }
        }
        if (nextState === "reconnecting") {
            reportDiagnostic(
                "warn",
                "transport.sse.reconnecting",
                { attempt: state.retryAttempt },
                "SSE event stream reconnecting."
            );
        } else if (nextState === "disconnected") {
            reportDiagnostic(
                "info",
                "transport.sse.disconnected",
                {},
                "SSE event stream disconnected."
            );
        } else if (nextState === "connected" && previousState === "reconnecting") {
            reportDiagnostic(
                "info",
                "transport.sse.recovered",
                { lastSeq: state.lastSeq },
                "SSE event stream recovered."
            );
        }
    };

    const deliverEnvelope = (envelope, fromServer = true) => {
        if (!state.active) {
            return;
        }
        const isServerResync =
            envelope.event?.type === "resync_required" &&
            envelope.event?.reason !== "sse_reconnected";
        if (isServerResync) {
            if (Number.isFinite(envelope.seq) && envelope.seq >= 0) {
                state.lastSeq = Math.floor(envelope.seq);
            }
            if (Number.isFinite(envelope.vaultEpoch) && envelope.vaultEpoch >= 0) {
                state.lastVaultEpoch = Math.floor(envelope.vaultEpoch);
            }
        } else {
            if (envelope.seq > state.lastSeq) {
                state.lastSeq = envelope.seq;
            }
            if (Number.isFinite(envelope.vaultEpoch) && envelope.vaultEpoch > state.lastVaultEpoch) {
                state.lastVaultEpoch = envelope.vaultEpoch;
            }
        }
        if (fromServer) {
            state.retryAttempt = 0;
        }
        try {
            handler(envelope);
        } catch {
            // Isolate subscriber failures so the SSE connection remains healthy.
        }
    };

    const scheduleReconnect = () => {
        if (!state.active || state.retryTimerId !== null) {
            return;
        }
        reportConnectionState("reconnecting");
        if (!state.active || state.retryTimerId !== null || state.abortController !== null) {
            return;
        }
        const delayMs = Math.min(
            state.maxRetryDelayMs,
            state.baseRetryDelayMs * 2 ** state.retryAttempt
        );
        state.retryAttempt = Math.min(state.retryAttempt + 1, 10);
        state.retryTimerId = setTimeout(() => {
            state.retryTimerId = null;
            if (state.active) {
                void connect();
            }
        }, delayMs);
        /** @type {{ unref?: () => void } | null} */ (state.retryTimerId)?.unref?.();
    };

    const connect = async () => {
        if (!state.active) {
            return;
        }
        const controller = new AbortController();
        state.abortController = controller;
        const query = state.lastSeq > 0 ? `?since=${state.lastSeq}` : "";
        /** @type {Record<string, string>} */
        const headers = { accept: "text/event-stream" };
        if (state.lastSeq > 0) {
            headers["last-event-id"] = String(state.lastSeq);
        }

        try {
            const response = await fetchFunction(`${baseUrl}/api/events${query}`, {
                headers,
                method: "GET",
                signal: controller.signal,
            });
            if (!state.active || state.abortController !== controller) {
                cancelReadableBody(response?.body);
                return;
            }
            if (!response?.ok || !response.body || typeof response.body.getReader !== "function") {
                reportDiagnostic(
                    "warn",
                    "transport.sse.connection_failed",
                    {
                        attempt: state.retryAttempt,
                        status: typeof response?.status === "number" ? response.status : 0,
                    },
                    "SSE event stream rejected connection."
                );
                cancelReadableBody(response?.body);
                return;
            }

            const reader = response.body.getReader();
            state.activeReader = reader;
            const connectedAtMs = Date.now();
            reportConnectionState("connected");
            if (!state.active || state.abortController !== controller) {
                return;
            }

            const isReconnect = state.hasConnectedOnce;
            state.hasConnectedOnce = true;
            if (isReconnect) {
                deliverEnvelope(
                    {
                        event: { reason: "sse_reconnected", type: "resync_required" },
                        seq: state.lastSeq,
                        source: "core",
                        vaultEpoch: state.lastVaultEpoch,
                    },
                    false
                );
            }

            const stayedBounded = await readBoundedSseStream(
                reader,
                controller,
                () => state.active && state.abortController === controller,
                (envelope) => deliverEnvelope(envelope, true),
                reportDiagnostic
            );
            if (state.abortController === controller) {
                if (!stayedBounded) {
                    state.retryAttempt = Math.min(state.retryAttempt + 1, 10);
                } else if (Date.now() - connectedAtMs >= SSE_STABLE_CONNECTION_MS) {
                    state.retryAttempt = 0;
                }
            }
        } catch (error) {
            if (state.active && state.abortController === controller) {
                reportDiagnostic(
                    "warn",
                    "transport.sse.connection_failed",
                    {
                        attempt: state.retryAttempt,
                        reason: formatSseErrorReason(error),
                    },
                    formatSseErrorMessage(error, "SSE connection failed.")
                );
            }
            // Reconnect cleanly after transient stream or abort errors unless disposed.
        } finally {
            if (state.abortController === controller) {
                state.activeReader = null;
                state.abortController = null;
                if (state.active) {
                    scheduleReconnect();
                }
            }
        }
    };

    void connect();

    /** @type {CoreEventSubscriptionDispose & { reconnectNow: () => void, resetSequence: (nextSeq: number, nextVaultEpoch?: number) => void }} */
    const dispose = () => {
        if (!state.active) {
            return;
        }
        disposeSseSubscription(state);
        reportConnectionState("disconnected");
    };
    dispose.reconnectNow = () => {
        if (!state.active || state.connectionState === "connected") {
            return;
        }
        if (state.retryTimerId !== null) {
            clearTimeout(state.retryTimerId);
            state.retryTimerId = null;
        }
        if (state.activeReader !== null && typeof state.activeReader.cancel === "function") {
            void state.activeReader.cancel().catch(() => {});
            state.activeReader = null;
        }
        if (state.abortController !== null) {
            const staleController = state.abortController;
            state.abortController = null;
            staleController.abort();
        }
        state.retryAttempt = 0;
        void connect();
    };
    dispose.resetSequence = (nextSeq, nextVaultEpoch) => {
        if (typeof nextSeq === "number" && Number.isFinite(nextSeq) && nextSeq >= 0) {
            state.lastSeq = Math.floor(nextSeq);
        }
        if (
            typeof nextVaultEpoch === "number" &&
            Number.isFinite(nextVaultEpoch) &&
            nextVaultEpoch >= 0
        ) {
            state.lastVaultEpoch = Math.floor(nextVaultEpoch);
        }
    };
    return dispose;
}

/**
 * Cancels an overflowing SSE stream reader and aborts its owning fetch controller.
 * @param {ReadableStreamDefaultReader<Uint8Array>} reader Active stream reader.
 * @param {AbortController} controller Active fetch abort controller.
 */
function abortOverflowingSseStream(reader, controller) {
    if (typeof reader.cancel === "function") {
        void reader.cancel().catch(() => {});
    }
    controller.abort();
}

/**
 * Appends a decoded UTF-8 chunk to the pending SSE buffer while normalizing `\r\n` and bare `\r`
 * across chunk boundaries without splitting trailing `\r` from a subsequent chunk's `\n`,
 * returning both the updated buffer and its exact incremental UTF-8 byte delta.
 * @param {string} pendingBuffer Unconsumed remainder from previous chunks.
 * @param {string} chunkText Newly decoded UTF-8 chunk text.
 * @returns {{ buffer: string, deltaBytes: number }}
 */
function appendNormalizedSseChunk(pendingBuffer, chunkText) {
    if (chunkText.length === 0) {
        return { buffer: pendingBuffer, deltaBytes: 0 };
    }
    let prefix = pendingBuffer;
    let incoming = chunkText;
    let removedPrefixBytes = 0;
    if (prefix.endsWith("\r")) {
        prefix = prefix.slice(0, -1);
        incoming = `\r${incoming}`;
        removedPrefixBytes = 1;
    }
    const crlfNormalized = incoming.replace(CRLF_PATTERN, "\n");
    const hasTrailingCr = crlfNormalized.endsWith("\r");
    const body = hasTrailingCr ? crlfNormalized.slice(0, -1) : crlfNormalized;
    const normalized = body.replace(CARRIAGE_RETURN_PATTERN, "\n");
    const normalizedChunk = hasTrailingCr ? `${normalized}\r` : normalized;
    return {
        buffer: `${prefix}${normalizedChunk}`,
        deltaBytes: measureUtf8ByteLength(normalizedChunk) - removedPrefixBytes,
    };
}

/**
 * Cancels a readable HTTP response body stream defensively when returning before acquiring a reader.
 * @param {ReadableStream<Uint8Array> | null | undefined} body Fetch response body.
 */
function cancelReadableBody(body) {
    if (typeof body?.cancel === "function") {
        void body.cancel().catch(() => {});
    }
}

/**
 * Extracts and delivers all complete `\n\n`-delimited frames from `buffer` while the subscription
 * remains active, returning any trailing remainder and the exact consumed UTF-8 byte count.
 * @param {string} buffer Normalized SSE text buffer.
 * @param {number} searchStartIndex First character index where a newly completed `\n\n` could start.
 * @param {() => boolean} isActive Predicate indicating whether the subscription is still active.
 * @param {(envelope: CoreEventEnvelope) => void} deliverEnvelope Callback for each valid envelope.
 * @param {(level: "debug" | "error" | "info" | "warn", eventName: string, fields: Record<string, boolean | number | string>, message: string | null) => void} reportDiagnostic Diagnostic reporter.
 * @returns {{ consumedBytes: number, remainder: string }}
 */
function dispatchBufferedSseFrames(
    buffer,
    searchStartIndex,
    isActive,
    deliverEnvelope,
    reportDiagnostic
) {
    let cursor = 0;
    let consumedBytes = 0;
    let separatorIndex = buffer.indexOf("\n\n", searchStartIndex);
    while (isActive() && separatorIndex !== -1) {
        const frame = buffer.slice(cursor, separatorIndex);
        cursor = separatorIndex + 2;
        consumedBytes += measureUtf8ByteLength(frame) + 2;
        const envelope = parseSseFrame(frame, reportDiagnostic);
        if (envelope !== null) {
            deliverEnvelope(envelope);
        }
        separatorIndex = buffer.indexOf("\n\n", cursor);
    }
    const remainder = cursor === 0 ? buffer : buffer.slice(cursor);
    return { consumedBytes, remainder };
}

/**
 * Cancels pending reconnect timers, aborts any in-flight SSE request, and releases the active reader.
 * @param {{ abortController: AbortController | null, active: boolean, activeReader: ReadableStreamDefaultReader<Uint8Array> | null, retryTimerId: ReturnType<typeof setTimeout> | null }} state Mutable subscription state.
 */
function disposeSseSubscription(state) {
    state.active = false;
    if (state.retryTimerId !== null) {
        clearTimeout(state.retryTimerId);
        state.retryTimerId = null;
    }
    if (state.abortController !== null) {
        state.abortController.abort();
        state.abortController = null;
    }
    if (state.activeReader !== null && typeof state.activeReader.cancel === "function") {
        void state.activeReader.cancel().catch(() => {});
        state.activeReader = null;
    }
}

/**
 * Extracts a concise secret-free error message for SSE diagnostics.
 * @param {unknown} error Caught stream error.
 * @param {string} fallback Fallback summary.
 * @returns {string}
 */
function formatSseErrorMessage(error, fallback) {
    if (error instanceof Error && error.message.trim().length > 0) {
        return error.message.trim().slice(0, 200);
    }
    return fallback;
}

/**
 * Extracts a short error name token for SSE connection diagnostics.
 * @param {unknown} error Caught stream error.
 * @returns {string}
 */
function formatSseErrorReason(error) {
    if (error instanceof Error && typeof error.name === "string" && error.name.length > 0) {
        return error.name.slice(0, 48);
    }
    return "stream_error";
}

/**
 * Computes the exact UTF-8 byte length of `text` in a single allocation-free pass.
 * @param {string} text Decoded UTF-16 string slice.
 * @returns {number}
 */
function measureUtf8ByteLength(text) {
    let bytes = 0;
    for (let index = 0; index < text.length; index += 1) {
        const code = text.charCodeAt(index);
        if (code < 0x80) {
            bytes += 1;
        } else if (code < 0x800) {
            bytes += 2;
        } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
            const nextCode = text.charCodeAt(index + 1);
            if (nextCode >= 0xdc00 && nextCode <= 0xdfff) {
                bytes += 4;
                index += 1;
            } else {
                bytes += 3;
            }
        } else {
            bytes += 3;
        }
    }
    return bytes;
}

/**
 * Parses one complete SSE frame into a normalized core event envelope, ignoring comments and invalid payloads.
 * @param {string} rawFrame Single SSE event frame separated by blank lines.
 * @param {(level: "debug" | "error" | "info" | "warn", eventName: string, fields: Record<string, boolean | number | string>, message: string | null) => void} reportDiagnostic Diagnostic reporter.
 * @returns {CoreEventEnvelope | null}
 */
function parseSseFrame(rawFrame, reportDiagnostic) {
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
    const joinedData = dataLines.join("\n");
    try {
        const parsed = JSON.parse(joinedData);
        const envelope = normalizeCoreEventEnvelope(parsed, "http");
        if (envelope === null) {
            reportDiagnostic(
                "warn",
                "transport.sse.malformed_frame",
                { bytes: joinedData.length },
                "Ignored malformed SSE event frame."
            );
        }
        return envelope;
    } catch {
        reportDiagnostic(
            "warn",
            "transport.sse.malformed_frame",
            { bytes: joinedData.length },
            "Ignored malformed SSE event frame."
        );
        return null;
    }
}

/**
 * Reads an SSE response stream while enforcing `MAX_SSE_BUFFER_BYTES` on pending unparsed bytes.
 * Returns `false` if the stream was closed due to buffer overflow.
 * @param {ReadableStreamDefaultReader<Uint8Array>} reader Active response body reader.
 * @param {AbortController} controller Fetch abort controller for the active connection.
 * @param {() => boolean} isActive Predicate indicating whether the subscription is still active.
 * @param {(envelope: CoreEventEnvelope) => void} deliverEnvelope Callback invoked per valid envelope.
 * @param {(level: "debug" | "error" | "info" | "warn", eventName: string, fields: Record<string, boolean | number | string>, message: string | null) => void} reportDiagnostic Diagnostic reporter.
 * @returns {Promise<boolean>}
 */
async function readBoundedSseStream(
    reader,
    controller,
    isActive,
    deliverEnvelope,
    reportDiagnostic
) {
    const decoder = new TextDecoder();
    let buffer = "";
    let bufferedBytes = 0;

    while (isActive()) {
        const { done, value } = await reader.read();
        if (done || !isActive()) {
            break;
        }
        const chunkBytes = value?.byteLength ?? 0;
        if (bufferedBytes + chunkBytes > MAX_SSE_BUFFER_BYTES) {
            reportDiagnostic(
                "error",
                "transport.sse.buffer_overflow",
                { limitBytes: MAX_SSE_BUFFER_BYTES },
                "SSE frame buffer exceeded maximum size; reconnecting."
            );
            abortOverflowingSseStream(reader, controller);
            return false;
        }
        const chunkText = decoder.decode(value, { stream: true });
        const previousLength = buffer.length;
        const appended = appendNormalizedSseChunk(buffer, chunkText);
        bufferedBytes = Math.max(0, bufferedBytes + appended.deltaBytes);
        const searchStartIndex = Math.max(0, previousLength - 2);
        const dispatched = dispatchBufferedSseFrames(
            appended.buffer,
            searchStartIndex,
            isActive,
            deliverEnvelope,
            reportDiagnostic
        );
        buffer = dispatched.remainder;
        if (!isActive()) {
            break;
        }
        bufferedBytes =
            buffer.length === 0 ? 0 : Math.max(0, bufferedBytes - dispatched.consumedBytes);
        if (bufferedBytes > MAX_SSE_BUFFER_BYTES) {
            reportDiagnostic(
                "error",
                "transport.sse.buffer_overflow",
                { limitBytes: MAX_SSE_BUFFER_BYTES },
                "SSE frame buffer exceeded maximum size; reconnecting."
            );
            abortOverflowingSseStream(reader, controller);
            return false;
        }
    }
    return true;
}
