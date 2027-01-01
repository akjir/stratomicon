// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Leak-safe Tauri v2 IPC event-channel subscriptions with atomic listener teardown
 * and per-callback error isolation.
 */

import { normalizeCoreEventEnvelope, normalizeWindowState } from "./norm_platform.js";
import { normalizeSystemFsJobProgress } from "./system_fs.js";

const CORE_EVENT_CHANNEL = "stratomicon://core-event";
const MEDIA_SESSION_COMMAND_CHANNEL = "stratomicon://media-session-command";
const SYSTEM_FS_JOB_PROGRESS_CHANNEL = "stratomicon://system-fs-job-progress";
const TAURI_DRAG_CHANNELS = Object.freeze([
    ["tauri://drag-enter", "enter"],
    ["tauri://drag-over", "over"],
    ["tauri://drag-drop", "drop"],
    ["tauri://drag-leave", "leave"],
]);
const WINDOW_CLOSE_REQUESTED_CHANNEL = "stratomicon://window-close-requested";
const WINDOW_STATE_CHANGED_CHANNEL = "stratomicon://window-state-changed";

/**
 * @typedef {{
 *   eventName: string,
 *   fields: Record<string, boolean | number | string>,
 *   level: "debug" | "error" | "info" | "warn",
 *   message: string | null,
 * }} TauriEventDiagnostic
 */

/**
 * @typedef {{
 *   onDiagnostic?: (diagnostic: TauriEventDiagnostic) => void,
 * }} TauriEventSubscriptionOptions
 */

/**
 * Subscribes to Tauri IPC `stratomicon://core-event` notifications and normalizes envelopes.
 * @param {unknown} tauriGlobal Global Tauri bridge object.
 * @param {(envelope: CoreEventEnvelope) => void} handler Reactive event callback.
 * @param {TauriEventSubscriptionOptions} [options] Optional diagnostic callback options.
 * @returns {() => void}
 */
export function subscribeTauriCoreEvents(tauriGlobal, handler, options = {}) {
    if (typeof handler !== "function") {
        return () => {};
    }
    return subscribeTauriChannel(
        tauriGlobal,
        [
            {
                channel: CORE_EVENT_CHANNEL,
                normalize: (tauriEvent) =>
                    normalizeCoreEventEnvelope(extractTauriEventPayload(tauriEvent), "tauri"),
                onEvent: (envelope) => {
                    handler(/** @type {CoreEventEnvelope} */ (envelope));
                },
            },
        ],
        options
    );
}

/**
 * Subscribes to Tauri v2 desktop drag-and-drop channels (`tauri://drag-*`) and forwards normalized events.
 * @param {unknown} tauriGlobal Global Tauri bridge object.
 * @param {(event: ExternalFileDropTransportEvent) => void} handler Drop event callback.
 * @param {TauriEventSubscriptionOptions} [options] Optional diagnostic callback options.
 * @returns {() => void}
 */
export function subscribeTauriExternalFileDrop(tauriGlobal, handler, options = {}) {
    if (typeof handler !== "function") {
        return () => {};
    }
    const registrations = TAURI_DRAG_CHANNELS.map(([channel, eventKind]) => ({
        channel,
        normalize: (tauriEvent) => normalizeTauriDragDropEvent(tauriEvent, eventKind),
        onEvent: (dropEvent) => {
            handler(/** @type {ExternalFileDropTransportEvent} */ (dropEvent));
        },
    }));
    return subscribeTauriChannel(tauriGlobal, registrations, options);
}

/**
 * Subscribes to desktop System-FS determinate job progress events (`stratomicon://system-fs-job-progress`).
 * @param {unknown} tauriGlobal Global Tauri bridge object.
 * @param {(event: SystemFsJobProgressTransportEvent) => void} handler Progress update callback.
 * @param {TauriEventSubscriptionOptions} [options] Optional diagnostic callback options.
 * @returns {() => void}
 */
export function subscribeTauriSystemFsJobProgress(tauriGlobal, handler, options = {}) {
    if (typeof handler !== "function") {
        return () => {};
    }
    return subscribeTauriChannel(
        tauriGlobal,
        [
            {
                channel: SYSTEM_FS_JOB_PROGRESS_CHANNEL,
                normalize: (tauriEvent) =>
                    normalizeSystemFsJobProgress(extractTauriEventPayload(tauriEvent), "tauri"),
                onEvent: (progressEvent) => {
                    handler(/** @type {SystemFsJobProgressTransportEvent} */ (progressEvent));
                },
            },
        ],
        options
    );
}

/**
 * Subscribes to native desktop close requests (`stratomicon://window-close-requested`) so the
 * App Shell can flush pending workspace state before confirming window close.
 * @param {unknown} tauriGlobal Global Tauri bridge object.
 * @param {() => void} handler Close-request callback.
 * @param {TauriEventSubscriptionOptions} [options] Optional diagnostic callback options.
 * @returns {() => void}
 */
export function subscribeTauriWindowCloseRequested(tauriGlobal, handler, options = {}) {
    if (typeof handler !== "function") {
        return () => {};
    }
    return subscribeTauriChannel(
        tauriGlobal,
        [
            {
                channel: WINDOW_CLOSE_REQUESTED_CHANNEL,
                onEvent: () => {
                    handler();
                },
            },
        ],
        options
    );
}

/**
 * Subscribes to native external OS media session commands (for example Linux MPRIS2 D-Bus controls).
 * @param {unknown} tauriGlobal Global Tauri bridge object.
 * @param {(command: OsMediaSessionCommandEvent) => void} handler Command callback.
 * @param {TauriEventSubscriptionOptions} [options] Optional diagnostic callback options.
 * @returns {() => void}
 */
export function subscribeTauriOsMediaSessionCommand(tauriGlobal, handler, options = {}) {
    if (typeof handler !== "function") {
        return () => {};
    }
    return subscribeTauriChannel(
        tauriGlobal,
        [
            {
                channel: MEDIA_SESSION_COMMAND_CHANNEL,
                normalize: (tauriEvent) =>
                    normalizeOsMediaSessionCommand(extractTauriEventPayload(tauriEvent)),
                onEvent: (command) => {
                    if (command !== null) {
                        handler(/** @type {OsMediaSessionCommandEvent} */ (command));
                    }
                },
            },
        ],
        options
    );
}

/**
 * Subscribes to live desktop window state updates (`stratomicon://window-state-changed`) so
 * OS-driven maximize and restore transitions keep custom window chrome synchronized.
 * @param {unknown} tauriGlobal Global Tauri bridge object.
 * @param {(windowState: WindowState) => void} handler Window state update callback.
 * @param {TauriEventSubscriptionOptions} [options] Optional diagnostic callback options.
 * @returns {() => void}
 */
export function subscribeTauriWindowStateChanged(tauriGlobal, handler, options = {}) {
    if (typeof handler !== "function") {
        return () => {};
    }
    return subscribeTauriChannel(
        tauriGlobal,
        [
            {
                channel: WINDOW_STATE_CHANGED_CHANNEL,
                normalize: (tauriEvent) =>
                    normalizeWindowState(extractTauriEventPayload(tauriEvent), "tauri"),
                onEvent: (windowState) => {
                    handler(/** @type {WindowState} */ (windowState));
                },
            },
        ],
        options
    );
}

/**
 * Marks a subscription disposed and releases all registered unlisteners without throwing.
 * @param {{ disposed: boolean, unlisteners: Array<() => void> }} state Mutable listener state.
 */
function disposeTauriListeners(state) {
    state.disposed = true;
    const handles = state.unlisteners.splice(0, state.unlisteners.length);
    for (const unlisten of handles) {
        safeInvokeUnlisten(unlisten);
    }
}

/**
 * Unwraps the `.payload` property of a Tauri event envelope when present.
 * @param {unknown} tauriEvent Raw Tauri event object.
 * @returns {unknown}
 */
function extractTauriEventPayload(tauriEvent) {
    if (typeof tauriEvent === "object" && tauriEvent !== null && "payload" in tauriEvent) {
        return /** @type {Record<string, unknown>} */ (tauriEvent).payload;
    }
    return tauriEvent;
}

/**
 * Extracts a concise secret-free error message for Tauri event channel diagnostics.
 * @param {unknown} error Caught exception or rejection.
 * @param {string} fallback Fallback summary.
 * @returns {string}
 */
function formatTauriEventError(error, fallback) {
    if (error instanceof Error && error.message.trim().length > 0) {
        return error.message.trim().slice(0, 200);
    }
    if (typeof error === "string" && error.trim().length > 0) {
        return error.trim().slice(0, 200);
    }
    return fallback;
}

/**
 * Invokes one channel normalizer and callback only while active, isolating exceptions and
 * reporting payload normalization or listener diagnostics without breaking IPC dispatch.
 * @param {{ disposed: boolean }} state Subscription lifecycle state.
 * @param {{ channel: string, normalize?: (tauriEvent: unknown) => unknown, onEvent: (payload: unknown) => void }} registration Channel descriptor.
 * @param {unknown} tauriEvent Incoming Tauri event object.
 * @param {(diagnostic: TauriEventDiagnostic) => void} reportDiagnostic Diagnostic emitter.
 */
function invokeIsolatedTauriCallback(state, registration, tauriEvent, reportDiagnostic) {
    if (state.disposed) {
        return;
    }
    /** @type {unknown} */
    let payload = tauriEvent;
    if (typeof registration.normalize === "function") {
        try {
            payload = registration.normalize(tauriEvent);
        } catch (error) {
            reportDiagnostic({
                eventName: "transport.tauri.payload_invalid",
                fields: {
                    channel: registration.channel,
                    error: formatTauriEventError(error, "Invalid Tauri event payload."),
                },
                level: "warn",
                message: "Failed to normalize Tauri event payload.",
            });
            return;
        }
    }
    if (state.disposed) {
        return;
    }
    try {
        registration.onEvent(payload);
    } catch (error) {
        reportDiagnostic({
            eventName: "transport.tauri.listener_error",
            fields: {
                channel: registration.channel,
                error: formatTauriEventError(error, "Tauri event listener failed."),
            },
            level: "warn",
            message: "Tauri event subscriber threw an error.",
        });
    }
}

function normalizeOsMediaSessionCommand(rawPayload) {
    if (!rawPayload || typeof rawPayload !== "object") {
        return null;
    }
    const record = /** @type {Record<string, unknown>} */ (rawPayload);
    const action = typeof record.action === "string" ? record.action : "";
    if (
        action !== "play" &&
        action !== "pause" &&
        action !== "play_pause" &&
        action !== "stop" &&
        action !== "next" &&
        action !== "previous" &&
        action !== "seek_by" &&
        action !== "seek_to" &&
        action !== "raise"
    ) {
        return null;
    }
    const seconds =
        typeof record.seconds === "number" && Number.isFinite(record.seconds)
            ? record.seconds
            : undefined;
    return seconds === undefined ? { action } : { action, seconds };
}

/**
 * Normalizes a Tauri drag-and-drop payload into `ExternalFileDropTransportEvent`.
 * @param {unknown} tauriEvent Raw Tauri drag event object.
 * @param {string} eventKind Canonical drag lifecycle kind (`enter`, `over`, `drop`, or `leave`).
 * @returns {ExternalFileDropTransportEvent}
 */
function normalizeTauriDragDropEvent(tauriEvent, eventKind) {
    const rawPayload = extractTauriEventPayload(tauriEvent);
    const record =
        typeof rawPayload === "object" && rawPayload !== null
            ? /** @type {Record<string, unknown>} */ (rawPayload)
            : {};
    const position =
        typeof record.position === "object" && record.position !== null
            ? /** @type {Record<string, unknown>} */ (record.position)
            : {};
    const rawPaths = Array.isArray(record.paths) ? record.paths : [];
    return {
        clientX: Number.isFinite(position.x) ? /** @type {number} */ (position.x) : 0,
        clientY: Number.isFinite(position.y) ? /** @type {number} */ (position.y) : 0,
        paths: rawPaths.filter((entry) => typeof entry === "string" && entry.length > 0),
        type: /** @type {"enter" | "over" | "drop" | "leave"} */ (eventKind),
    };
}

/**
 * Tracks a synchronous or asynchronous unlisten handle, releasing it immediately if already disposed.
 * @param {{ disposed: boolean, unlisteners: Array<() => void> }} state Subscription lifecycle state.
 * @param {Promise<() => void> | (() => void) | unknown} pendingHandle Return value from `event.listen`.
 * @param {(error: unknown) => void} onFailure Cleanup callback invoked if async listener registration rejects.
 */
function registerPendingUnlistener(state, pendingHandle, onFailure) {
    if (typeof pendingHandle === "function") {
        if (state.disposed) {
            safeInvokeUnlisten(/** @type {() => void} */ (pendingHandle));
        } else {
            state.unlisteners.push(/** @type {() => void} */ (pendingHandle));
        }
        return;
    }
    Promise.resolve(pendingHandle)
        .then((unlisten) => {
            if (typeof unlisten !== "function") {
                return;
            }
            const unlistenFunction = /** @type {() => void} */ (unlisten);
            if (state.disposed) {
                safeInvokeUnlisten(unlistenFunction);
                return;
            }
            state.unlisteners.push(unlistenFunction);
        })
        .catch((error) => {
            onFailure(error);
        });
}

/**
 * Extracts a callable Tauri IPC `event.listen` function when available.
 * @param {unknown} tauriGlobal Candidate Tauri runtime object.
 * @returns {((channel: string, handler: (event: unknown) => void) => Promise<() => void> | (() => void)) | null}
 */
function resolveTauriEventListener(tauriGlobal) {
    if (typeof tauriGlobal !== "object" || tauriGlobal === null) {
        return null;
    }
    const eventBridge = /** @type {Record<string, unknown>} */ (tauriGlobal).event;
    if (typeof eventBridge !== "object" || eventBridge === null) {
        return null;
    }
    const listen = /** @type {Record<string, unknown>} */ (eventBridge).listen;
    return typeof listen === "function" ? listen.bind(eventBridge) : null;
}

/**
 * Invokes a single Tauri unlistener while isolating any teardown error.
 * @param {() => void} unlisten Tauri unlisten callback.
 */
function safeInvokeUnlisten(unlisten) {
    try {
        unlisten();
    } catch {
        // Ignore teardown failures so remaining listeners still release cleanly.
    }
}

/**
 * Subscribes atomically to one or more Tauri event channels.
 * If any channel setup throws synchronously or rejects asynchronously, all acquired unlisteners
 * are immediately invoked so no listener handle leaks, and subscriber errors are isolated.
 * @param {unknown} tauriGlobal Global Tauri bridge object.
 * @param {Array<{ channel: string, normalize?: (tauriEvent: unknown) => unknown, onEvent: (payload: unknown) => void }>} registrations Channel descriptors.
 * @param {TauriEventSubscriptionOptions} [options] Optional diagnostic callback options.
 * @returns {() => void}
 */
function subscribeTauriChannel(tauriGlobal, registrations, options = {}) {
    const listenFunction = resolveTauriEventListener(tauriGlobal);
    if (listenFunction === null || registrations.length === 0) {
        return () => {};
    }

    const onDiagnostic =
        typeof options?.onDiagnostic === "function" ? options.onDiagnostic : null;
    /**
     * @param {TauriEventDiagnostic} diagnostic
     */
    const reportDiagnostic = (diagnostic) => {
        if (onDiagnostic === null) {
            return;
        }
        try {
            onDiagnostic(diagnostic);
        } catch {
            // Isolate diagnostic listener errors so IPC subscription remains healthy.
        }
    };

    const state = {
        disposed: false,
        /** @type {Array<() => void>} */
        unlisteners: [],
    };
    const disposeAll = () => {
        disposeTauriListeners(state);
    };

    for (const registration of registrations) {
        /** @type {Promise<() => void> | (() => void) | null} */
        let pendingHandle = null;
        try {
            pendingHandle = listenFunction(registration.channel, (tauriEvent) => {
                invokeIsolatedTauriCallback(state, registration, tauriEvent, reportDiagnostic);
            });
        } catch (error) {
            reportDiagnostic({
                eventName: "transport.tauri.listen_failed",
                fields: {
                    channel: registration.channel,
                    error: formatTauriEventError(error, "Tauri event.listen threw synchronously."),
                },
                level: "error",
                message: "Failed to subscribe to Tauri event channel.",
            });
            disposeAll();
            return () => {};
        }
        registerPendingUnlistener(state, pendingHandle, (error) => {
            if (!state.disposed) {
                reportDiagnostic({
                    eventName: "transport.tauri.listen_failed",
                    fields: {
                        channel: registration.channel,
                        error: formatTauriEventError(error, "Tauri event.listen rejected."),
                    },
                    level: "error",
                    message: "Failed to subscribe to Tauri event channel.",
                });
            }
            disposeAll();
        });
    }

    return disposeAll;
}
