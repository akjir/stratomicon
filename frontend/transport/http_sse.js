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
const UTF8_ENCODER = new TextEncoder();

/**
 * Subscribes to the HTTP SSE `/api/events` stream with sequence resume, bounded frame buffering,
 * live connection state transitions, immediate reconnect support, and exponential backoff.
 * @param {{ baseUrl: string, fetchFunction: typeof fetch, handler: (envelope: CoreEventEnvelope) => void, options?: SubscribeCoreEventsOptions }} parameters Stream configuration.
 * @returns {CoreEventSubscriptionDispose & { reconnectNow: () => void }}
 */
export function subscribeHttpCoreEvents(parameters) {
    const { baseUrl, fetchFunction, handler, options } = parameters;
    if (typeof handler !== "function") {
        /** @type {CoreEventSubscriptionDispose & { reconnectNow: () => void }} */
        const noopDispose = () => {};
        noopDispose.reconnectNow = () => {};
        return noopDispose;
    }

    const onConnectionStateChange =
        typeof options?.onConnectionStateChange === "function"
            ? options.onConnectionStateChange
            : null;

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
        lastVaultEpoch: 0,
        maxRetryDelayMs: DEFAULT_SSE_MAX_RETRY_DELAY_MS,
        retryAttempt: 0,
        retryTimerId: /** @type {ReturnType<typeof setTimeout> | null} */ (null),
    };
    state.maxRetryDelayMs = Math.max(state.baseRetryDelayMs, DEFAULT_SSE_MAX_RETRY_DELAY_MS);

    /**
     * Reports connection state changes strictly on transitions while isolating listener errors.
     * @param {CoreEventConnectionState} nextState Next stream connection state.
     */
    const reportConnectionState = (nextState) => {
        if (state.connectionState === nextState) {
            return;
        }
        state.connectionState = nextState;
        if (onConnectionStateChange === null) {
            return;
        }
        try {
            onConnectionStateChange(nextState);
        } catch {
            // Isolate connection state listener failures so SSE recovery stays healthy.
        }
    };

    const deliverEnvelope = (envelope) => {
        if (!state.active) {
            return;
        }
        if (envelope.seq > state.lastSeq) {
            state.lastSeq = envelope.seq;
        }
        if (Number.isFinite(envelope.vaultEpoch) && envelope.vaultEpoch > state.lastVaultEpoch) {
            state.lastVaultEpoch = envelope.vaultEpoch;
        }
        state.retryAttempt = 0;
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
                cancelReadableBody(response?.body);
                return;
            }

            const reader = response.body.getReader();
            state.activeReader = reader;
            state.retryAttempt = 0;
            reportConnectionState("connected");
            if (!state.active || state.abortController !== controller) {
                return;
            }

            const isReconnect = state.hasConnectedOnce;
            state.hasConnectedOnce = true;
            if (isReconnect) {
                deliverEnvelope({
                    event: { reason: "sse_reconnected", type: "resync_required" },
                    seq: state.lastSeq,
                    source: "core",
                    vaultEpoch: state.lastVaultEpoch,
                });
            }

            const stayedBounded = await readBoundedSseStream(
                reader,
                controller,
                () => state.active && state.abortController === controller,
                deliverEnvelope
            );
            if (!stayedBounded && state.abortController === controller) {
                state.retryAttempt = Math.min(state.retryAttempt + 1, 10);
            }
        } catch {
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

    /** @type {CoreEventSubscriptionDispose & { reconnectNow: () => void }} */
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
 * across chunk boundaries without splitting trailing `\r` from a subsequent chunk's `\n`.
 * @param {string} pendingBuffer Unconsumed remainder from previous chunks.
 * @param {string} chunkText Newly decoded UTF-8 chunk text.
 * @returns {string}
 */
function appendNormalizedSseChunk(pendingBuffer, chunkText) {
    if (chunkText.length === 0) {
        return pendingBuffer;
    }
    let prefix = pendingBuffer;
    let incoming = chunkText;
    if (prefix.endsWith("\r")) {
        prefix = prefix.slice(0, -1);
        incoming = `\r${incoming}`;
    }
    const crlfNormalized = incoming.replace(CRLF_PATTERN, "\n");
    const hasTrailingCr = crlfNormalized.endsWith("\r");
    const body = hasTrailingCr ? crlfNormalized.slice(0, -1) : crlfNormalized;
    const normalized = body.replace(CARRIAGE_RETURN_PATTERN, "\n");
    return hasTrailingCr ? `${prefix}${normalized}\r` : `${prefix}${normalized}`;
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
 * remains active, returning any trailing remainder.
 * @param {string} buffer Normalized SSE text buffer.
 * @param {() => boolean} isActive Predicate indicating whether the subscription is still active.
 * @param {(envelope: CoreEventEnvelope) => void} deliverEnvelope Callback for each valid envelope.
 * @returns {string}
 */
function dispatchBufferedSseFrames(buffer, isActive, deliverEnvelope) {
    let remainder = buffer;
    let separatorIndex = remainder.indexOf("\n\n");
    while (isActive() && separatorIndex !== -1) {
        const frame = remainder.slice(0, separatorIndex);
        remainder = remainder.slice(separatorIndex + 2);
        const envelope = parseSseFrame(frame);
        if (envelope !== null) {
            deliverEnvelope(envelope);
        }
        separatorIndex = remainder.indexOf("\n\n");
    }
    return remainder;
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
 * Reads an SSE response stream while enforcing `MAX_SSE_BUFFER_BYTES` on pending unparsed bytes.
 * Returns `false` if the stream was closed due to buffer overflow.
 * @param {ReadableStreamDefaultReader<Uint8Array>} reader Active response body reader.
 * @param {AbortController} controller Fetch abort controller for the active connection.
 * @param {() => boolean} isActive Predicate indicating whether the subscription is still active.
 * @param {(envelope: CoreEventEnvelope) => void} deliverEnvelope Callback invoked per valid envelope.
 * @returns {Promise<boolean>}
 */
async function readBoundedSseStream(reader, controller, isActive, deliverEnvelope) {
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
            abortOverflowingSseStream(reader, controller);
            return false;
        }
        const chunkText = decoder.decode(value, { stream: true });
        buffer = dispatchBufferedSseFrames(
            appendNormalizedSseChunk(buffer, chunkText),
            isActive,
            deliverEnvelope
        );
        if (!isActive()) {
            break;
        }
        bufferedBytes = buffer.length === 0 ? 0 : UTF8_ENCODER.encode(buffer).byteLength;
        if (bufferedBytes > MAX_SSE_BUFFER_BYTES) {
            abortOverflowingSseStream(reader, controller);
            return false;
        }
    }
    return true;
}
