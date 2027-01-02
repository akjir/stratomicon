// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Managed streaming `<audio>` source loader and `trimPluginMemory` lifecycle facade for
 * `app-media` (multi-window viewer, embedded fallback, and `.nom` `app-media::audio` blocks).
 */

import {
    createManagedMediaStreamLoader,
    disposeAllMediaStreamLoaders,
    trimAllMediaStreamMemory,
} from "./media_stream_loader.js";

/**
 * @typedef {import("./media_stream_loader.js").MediaStreamLoaderScope} AudioLoaderScope
 * @typedef {import("./media_stream_loader.js").SystemMediaStreamSource} SystemAudioLoaderSource
 * @typedef {import("./media_stream_loader.js").ManagedMediaStreamSource} ManagedAudioSource
 */

/**
 * Creates a leak-safe streaming audio loader bound to one `<audio>` element and transport scope.
 * @param {{
 *   audioElement: HTMLAudioElement,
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
 *   scope?: AudioLoaderScope,
 *   signal?: AbortSignal | null,
 *   transport?: Readonly<ScopedPluginTransport> | StratomiconTransport | null,
 * }} options Controller dependencies.
 */
export function createManagedAudioLoader(options) {
    return createManagedMediaStreamLoader({
        canRestore: options.canRestore,
        files: options.files,
        globalObject: options.globalObject,
        loadStallTimeoutMs: options.loadStallTimeoutMs,
        log: options.log,
        mediaElement: options.audioElement,
        mediaKind: "audio",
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
 * Releases live managed audio loaders (all scopes when `scope` is omitted or `null`).
 * @param {AudioLoaderScope | null} [scope] Optional scope filter (`"lazy"` or `"workspace"`).
 */
export function disposeAllAudioLoaders(scope = null) {
    disposeAllMediaStreamLoaders("audio", scope);
}

/**
 * Pauses, unloads decoder buffers, and revokes active Blob URLs across live audio views.
 * @param {AudioLoaderScope | null} [scope] Optional scope filter (`"lazy"` or `"workspace"`).
 */
export function trimAllAudioMemory(scope = null) {
    trimAllMediaStreamMemory("audio", scope);
}
