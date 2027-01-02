// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Managed streaming `<video>` source loader and `trimPluginMemory` lifecycle facade for
 * `app-media` (multi-window viewer, embedded fallback, and `.nom` `app-media::video` blocks).
 */

import {
    createManagedMediaStreamLoader,
    disposeAllMediaStreamLoaders,
    trimAllMediaStreamMemory,
} from "./media_stream_loader.js";

/**
 * @typedef {import("./media_stream_loader.js").MediaStreamLoaderScope} VideoLoaderScope
 * @typedef {import("./media_stream_loader.js").SystemMediaStreamSource} SystemVideoLoaderSource
 * @typedef {import("./media_stream_loader.js").ManagedMediaStreamSource} ManagedVideoSource
 */

/**
 * Creates a leak-safe streaming video loader bound to one `<video>` element and transport scope.
 * @param {{
 *   canRestore?: (() => boolean) | null,
 *   files?: Readonly<PluginFilesApi> | null,
 *   globalObject?: StratomiconGlobalObject,
 *   loadStallTimeoutMs?: number | null,
 *   log?: Readonly<PluginLogApi> | null,
 *   mediaUrlPool?: Readonly<PluginMediaUrlPool> | null,
 *   onError?: (message: string) => void,
 *   onLoaded?: (metrics: { durationSeconds: number, naturalHeight: number, naturalWidth: number }) => void,
 *   onProbeReport?: (state: import("./media_playback_diagnostics.js").MediaProbeDiagnosticState) => void,
 *   playbackStallTimeoutMs?: number | null,
 *   scope?: VideoLoaderScope,
 *   signal?: AbortSignal | null,
 *   transport?: Readonly<ScopedPluginTransport> | StratomiconTransport | null,
 *   videoElement: HTMLVideoElement,
 * }} options Controller dependencies.
 */
export function createManagedVideoLoader(options) {
    return createManagedMediaStreamLoader({
        canRestore: options.canRestore,
        files: options.files,
        globalObject: options.globalObject,
        loadStallTimeoutMs: options.loadStallTimeoutMs,
        log: options.log,
        mediaElement: options.videoElement,
        mediaKind: "video",
        mediaUrlPool: options.mediaUrlPool,
        onError: options.onError,
        onLoaded: options.onLoaded,
        onProbeReport: options.onProbeReport,
        playbackStallTimeoutMs: options.playbackStallTimeoutMs,
        scope: options.scope,
        signal: options.signal,
        transport: options.transport,
    });
}

/**
 * Releases live managed video loaders (all scopes when `scope` is omitted or `null`).
 * @param {VideoLoaderScope | null} [scope] Optional scope filter (`"lazy"` or `"workspace"`).
 */
export function disposeAllVideoLoaders(scope = null) {
    disposeAllMediaStreamLoaders("video", scope);
}

/**
 * Pauses, unloads decoder buffers, and revokes active Blob URLs across live video views.
 * @param {VideoLoaderScope | null} [scope] Optional scope filter (`"lazy"` or `"workspace"`).
 */
export function trimAllVideoMemory(scope = null) {
    trimAllMediaStreamMemory("video", scope);
}
