// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Bounded HTTP Server-Sent Events (SSE) frame parser and auto-reconnecting stream subscriber
 * for `/api/events` reactive core event delivery.
 */

import { normalizeCoreEventEnvelope } from "./transport_norm_platform.js";

const CARRIAGE_RETURN_PATTERN = /\r/g;
const CRLF_PATTERN = /\r\n/g;
const DEFAULT_SSE_MAX_RETRY_DELAY_MS = 10000;
const DEFAULT_SSE_RETRY_DELAY_MS = 500;
export const MAX_SSE_BUFFER_BYTES = 1_048_576;
const UTF8_ENCODER = new TextEncoder();

/**
 * Appends a decoded UTF-8 chunk to the pending SSE buffer while normalizing `\r\n` and bare `\r`
 * across chunk boundaries without splitting trailing `\r` from a subsequent chunk's `\n`.
 * @param {string} pendingBuffer Unconsumed remainder from previous chunks.
 * @param {string} chunkText Newly decoded UTF-8 chunk text.
 * @returns {string}
 */
export function appendNormalizedSseChunk(pendingBuffer, chunkText) {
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
 * Parses one complete SSE frame into a normalized core event envelope, ignoring comments and invalid payloads.
 * @param {string} rawFrame Single SSE event frame separated by blank lines.
 * @returns {CoreEventEnvelope | null}
 */
export function parseSseFrame(rawFrame) {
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
 * Subscribes to the HTTP SSE `/api/events` stream with sequence resume, bounded frame buffering,
 * and exponential backoff reconnection.
 * @param {{ baseUrl: string, fetchFunction: typeof fetch, handler: (envelope: CoreEventEnvelope) => void, options?: { retryDelayMs?: number, since?: number } }} parameters Stream configuration.
 * @returns {() => void}
 */
export function subscribeHttpCoreEvents(parameters) {
    const { baseUrl, fetchFunction, handler, options } = parameters;
    if (typeof handler !== "function") {
        return () => {};
    }

    const state = {
        abortController: /** @type {AbortController | null} */ (null),
        active: true,
        activeReader: /** @type {ReadableStreamDefaultReader<Uint8Array> | null} */ (null),
        baseRetryDelayMs:
            Number.isFinite(options?.retryDelayMs) && options.retryDelayMs > 0
                ? Math.floor(options.retryDelayMs)
                : DEFAULT_SSE_RETRY_DELAY_MS,
        hasConnectedOnce: false,
        lastSeq:
            Number.isFinite(options?.since) && options.since >= 0 ? Math.floor(options.since) : 0,
        lastVaultEpoch: 0,
        maxRetryDelayMs: DEFAULT_SSE_MAX_RETRY_DELAY_MS,
        retryAttempt: 0,
        retryTimerId: /** @type {ReturnType<typeof setTimeout> | null} */ (null),
    };
    state.maxRetryDelayMs = Math.max(state.baseRetryDelayMs, DEFAULT_SSE_MAX_RETRY_DELAY_MS);

    const deliverEnvelope = (envelope) => {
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
            if (!state.active) {
                return;
            }
            if (!response?.ok || !response.body || typeof response.body.getReader !== "function") {
                scheduleReconnect();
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

            const reader = response.body.getReader();
            state.activeReader = reader;
            const stayedBounded = await readBoundedSseStream(
                reader,
                controller,
                () => state.active,
                deliverEnvelope
            );
            if (!stayedBounded) {
                state.retryAttempt = Math.min(state.retryAttempt + 1, 10);
            }
        } catch {
            // Reconnect cleanly after transient stream or abort errors unless disposed.
        } finally {
            state.activeReader = null;
            state.abortController = null;
            if (state.active) {
                scheduleReconnect();
            }
        }
    };

    void connect();

    return () => {
        disposeSseSubscription(state);
    };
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
 * Extracts and delivers all complete `\n\n`-delimited frames from `buffer`, returning any trailing remainder.
 * @param {string} buffer Normalized SSE text buffer.
 * @param {(envelope: CoreEventEnvelope) => void} deliverEnvelope Callback for each valid envelope.
 * @returns {string}
 */
function dispatchBufferedSseFrames(buffer, deliverEnvelope) {
    let remainder = buffer;
    let separatorIndex = remainder.indexOf("\n\n");
    while (separatorIndex !== -1) {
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
            deliverEnvelope
        );
        bufferedBytes = buffer.length === 0 ? 0 : UTF8_ENCODER.encode(buffer).byteLength;
        if (bufferedBytes > MAX_SSE_BUFFER_BYTES) {
            abortOverflowingSseStream(reader, controller);
            return false;
        }
    }
    return true;
}
