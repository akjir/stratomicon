// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Leak-safe Tauri v2 IPC event-channel subscriptions with atomic listener teardown
 * and per-callback error isolation.
 */

import { normalizeCoreEventEnvelope, normalizeWindowState } from "./norm_platform.js";
import { normalizeSystemFsJobProgress } from "./system_fs.js";

const CORE_EVENT_CHANNEL = "stratomicon://core-event";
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
 * Subscribes to Tauri IPC `stratomicon://core-event` notifications and normalizes envelopes.
 * @param {unknown} tauriGlobal Global Tauri bridge object.
 * @param {(envelope: CoreEventEnvelope) => void} handler Reactive event callback.
 * @returns {() => void}
 */
export function subscribeTauriCoreEvents(tauriGlobal, handler) {
    if (typeof handler !== "function") {
        return () => {};
    }
    return subscribeTauriChannel(tauriGlobal, [
        {
            channel: CORE_EVENT_CHANNEL,
            onEvent: (tauriEvent) => {
                const rawPayload = extractTauriEventPayload(tauriEvent);
                const envelope = normalizeCoreEventEnvelope(rawPayload, "tauri");
                handler(envelope);
            },
        },
    ]);
}

/**
 * Subscribes to Tauri v2 desktop drag-and-drop channels (`tauri://drag-*`) and forwards normalized events.
 * @param {unknown} tauriGlobal Global Tauri bridge object.
 * @param {(event: ExternalFileDropTransportEvent) => void} handler Drop event callback.
 * @returns {() => void}
 */
export function subscribeTauriExternalFileDrop(tauriGlobal, handler) {
    if (typeof handler !== "function") {
        return () => {};
    }
    const registrations = TAURI_DRAG_CHANNELS.map(([channel, eventKind]) => ({
        channel,
        onEvent: (tauriEvent) => {
            handler(normalizeTauriDragDropEvent(tauriEvent, eventKind));
        },
    }));
    return subscribeTauriChannel(tauriGlobal, registrations);
}

/**
 * Subscribes to desktop System-FS determinate job progress events (`stratomicon://system-fs-job-progress`).
 * @param {unknown} tauriGlobal Global Tauri bridge object.
 * @param {(event: SystemFsJobProgressTransportEvent) => void} handler Progress update callback.
 * @returns {() => void}
 */
export function subscribeTauriSystemFsJobProgress(tauriGlobal, handler) {
    if (typeof handler !== "function") {
        return () => {};
    }
    return subscribeTauriChannel(tauriGlobal, [
        {
            channel: SYSTEM_FS_JOB_PROGRESS_CHANNEL,
            onEvent: (tauriEvent) => {
                const rawPayload = extractTauriEventPayload(tauriEvent);
                handler(normalizeSystemFsJobProgress(rawPayload, "tauri"));
            },
        },
    ]);
}

/**
 * Subscribes to native desktop close requests (`stratomicon://window-close-requested`) so the
 * App Shell can flush pending workspace state before confirming window close.
 * @param {unknown} tauriGlobal Global Tauri bridge object.
 * @param {() => void} handler Close-request callback.
 * @returns {() => void}
 */
export function subscribeTauriWindowCloseRequested(tauriGlobal, handler) {
    if (typeof handler !== "function") {
        return () => {};
    }
    return subscribeTauriChannel(tauriGlobal, [
        {
            channel: WINDOW_CLOSE_REQUESTED_CHANNEL,
            onEvent: () => {
                handler();
            },
        },
    ]);
}

/**
 * Subscribes to live desktop window state updates (`stratomicon://window-state-changed`) so
 * OS-driven maximize and restore transitions keep custom window chrome synchronized.
 * @param {unknown} tauriGlobal Global Tauri bridge object.
 * @param {(windowState: WindowState) => void} handler Window state update callback.
 * @returns {() => void}
 */
export function subscribeTauriWindowStateChanged(tauriGlobal, handler) {
    if (typeof handler !== "function") {
        return () => {};
    }
    return subscribeTauriChannel(tauriGlobal, [
        {
            channel: WINDOW_STATE_CHANGED_CHANNEL,
            onEvent: (tauriEvent) => {
                const rawPayload = extractTauriEventPayload(tauriEvent);
                handler(normalizeWindowState(rawPayload, "tauri"));
            },
        },
    ]);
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
 * Invokes one channel callback only while active, isolating subscriber exceptions.
 * @param {{ disposed: boolean }} state Subscription lifecycle state.
 * @param {(tauriEvent: unknown) => void} callback Channel event handler.
 * @param {unknown} tauriEvent Incoming Tauri event object.
 */
function invokeIsolatedTauriCallback(state, callback, tauriEvent) {
    if (state.disposed) {
        return;
    }
    try {
        callback(tauriEvent);
    } catch {
        // Isolate malformed payloads and subscriber exceptions so IPC dispatch remains healthy.
    }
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
 * @param {() => void} onFailure Cleanup callback invoked if async listener registration rejects.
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
        .catch(() => {
            onFailure();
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
 * @param {Array<{ channel: string, onEvent: (tauriEvent: unknown) => void }>} registrations Channel descriptors.
 * @returns {() => void}
 */
function subscribeTauriChannel(tauriGlobal, registrations) {
    const listenFunction = resolveTauriEventListener(tauriGlobal);
    if (listenFunction === null || registrations.length === 0) {
        return () => {};
    }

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
                invokeIsolatedTauriCallback(state, registration.onEvent, tauriEvent);
            });
        } catch {
            disposeAll();
            return () => {};
        }
        registerPendingUnlistener(state, pendingHandle, disposeAll);
    }

    return disposeAll;
}
