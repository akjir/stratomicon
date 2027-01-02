// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Monomorphic multi-window runtime state creation and full lifecycle teardown for `app-docs`.
 */

import { createLinkAutocomplete } from "./autocomplete.js";
import { createEmptyBookmarksStore } from "./bookmarks_model.js";
import { createDocumentStore } from "./document_store.js";
import { DEFAULT_EDITOR_CONFIG } from "./raw_editor_editing.js";
import { createWorkspaceState } from "./workspace_model.js";

const ALLOWED_DIAGNOSTIC_META_KEYS = new Set([
    "action",
    "blockCount",
    "code",
    "durationMs",
    "duration_ms",
    "entityCount",
    "entityId",
    "failedCount",
    "folderPath",
    "kind",
    "mode",
    "movedCount",
    "newRelativePath",
    "oldRelativePath",
    "paneId",
    "phase",
    "relativePath",
    "rowCount",
    "sizeBytes",
    "source",
    "status",
    "templateId",
]);
const DEFAULT_AUTO_SAVE_DEBOUNCE_MS = 450;
export const DEFAULT_HISTORY_CONFIG = Object.freeze({
    enabled: true,
    maxAgeDays: 30,
    maxEntriesPerDocument: 50,
    maxTotalBytes: 64 * 1024 * 1024,
});
export const DEFAULT_WORD_COUNT_DEBOUNCE_MS = 150;
const DIAGNOSTIC_CONTROL_CHARS_PATTERN = /[\r\n\u0000-\u001f\u007f]+/g;
const DIAGNOSTIC_SECRET_PATTERN =
    /\b(?:authorization\s*[:=]\s*\S+(?:\s+\S+)?|bearer\s+\S+|password\s*[:=]\s*\S+|token\s*[:=]\s*\S+)/gi;
const MAX_DIAGNOSTIC_FIELD_CHARS = 240;
export const MAX_REMOTE_ENTITY_BLOCKS_CACHE = 64;
export const SLOW_DOCS_OP_WARN_MS = 1000;

/**
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_types.js").AppBasePaneRuntime} AppBasePaneRuntime
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 * @typedef {import("./workspace_types.js").AppBaseState} AppBaseState
 */

/**
 * Cancels a timer created via `scheduleRuntimeTimer` using `runtime.globalObject.clearTimeout` when present.
 * @param {AppBaseRuntime | null | undefined} runtime Shared workspace runtime.
 * @param {ReturnType<typeof setTimeout> | null | undefined} timerId Scheduled timer handle.
 */
export function cancelRuntimeTimer(runtime, timerId) {
    if (timerId === null || timerId === undefined) {
        return;
    }
    if (typeof runtime?.globalObject?.clearTimeout === "function") {
        runtime.globalObject.clearTimeout(timerId);
        return;
    }
    clearTimeout(timerId);
}

/**
 * Clears all cached remote entity block lists used for cross-entity autocomplete lookups.
 * @param {AppBaseRuntime | null | undefined} runtime Shared workspace runtime.
 */
export function clearRemoteEntityBlocksCache(runtime) {
    runtime?.remoteEntityBlocksCache?.clear();
}

/**
 * Initializes the monomorphic shared runtime object for one `app-base` activation.
 * @param {ShellPluginContext} context Host-supplied plugin activation context.
 * @returns {AppBaseRuntime}
 */
export function createWorkspaceRuntime(context) {
    const documentObject = context.documentObject ?? globalThis.document;
    const globalObject = context.globalObject ?? globalThis;
    const autoSaveDebounceMs =
        Number.isFinite(context.autoSaveDebounceMs) && context.autoSaveDebounceMs >= 0
            ? context.autoSaveDebounceMs
            : DEFAULT_AUTO_SAVE_DEBOUNCE_MS;
    const rawWordCountDebounceMs = /** @type {{ wordCountDebounceMs?: number }} */ (context)
        .wordCountDebounceMs;
    const wordCountDebounceMs =
        Number.isFinite(rawWordCountDebounceMs) && rawWordCountDebounceMs >= 0
            ? rawWordCountDebounceMs
            : DEFAULT_WORD_COUNT_DEBOUNCE_MS;

    const state = /** @type {AppBaseState} */ (
        /** @type {unknown} */ ({
            activeSchema: null,
            allEntities: [],
            bookmarks: createEmptyBookmarksStore(),
            bookmarksCatalogVersion: 0,
            catalogResyncInFlight: null,
            catalogResyncQueued: false,
            catalogRevision: 0,
            collapsedBookmarkGroups: new Set(),
            collapsedTagKeys: new Set(),
            editorConfig: { ...DEFAULT_EDITOR_CONFIG },
            entityLookup: new Map(),
            entityPathLookup: new Map(),
            entityRevisions: new Map(),
            expandedFolders: new Set(),
            fileTree: { files: [], folders: [] },
            filterDirective: "all",
            historyConfig: { ...DEFAULT_HISTORY_CONFIG },
            inFlightSavePromise: null,
            indexRebuildSyncInFlight: null,
            isCommittingRename: false,
            lastHandledRebuildSeq: 0,
            lastIndexHealthStatus: null,
            lastObservedEventSeq: 0,
            pendingActiveEntityRefresh: false,
            pendingActiveFileRefresh: false,
            pendingActiveLinksRefresh: false,
            pendingDefaultOpen: false,
            pendingFullCatalogResync: false,
            pendingHydrateEntityIds: new Set(),
            quickSwitcherCandidates: [],
            quickSwitcherIndex: 0,
            quickSwitcherOpen: false,
            reactiveRefreshTimerId: null,
            saveQueueTail: Promise.resolve(),
            searchCacheEpoch: 0,
            searchHasMore: false,
            searchLoading: false,
            searchNextCursor: null,
            searchNextOffset: null,
            searchQuery: "",
            searchRequestSeq: 0,
            searchResults: [],
            searchTotalCount: 0,
            syncConflictCount: 0,
            tagSortBy: "name",
            tagsVersion: 0,
            unlinkedMentionsCatalogSeq: 0,
            vaultFileTags: [],
            vaultFiles: [],
            vaultFolders: [],
            vaultGeneration: 0,
            wordWrapToggleSeq: 0,
            workspace: createWorkspaceState(),
        })
    );

    /** @type {Map<string, AppBasePaneRuntime>} */
    const windows = new Map();
    /** @type {Map<string, unknown>} */
    const preloadedVaultFilesByPath = new Map();
    /** @type {Map<string, Array<{ description: string, directive: string, id: string }>>} */
    /** @type {Map<string, Array<NomBlock>>} */
    const remoteEntityBlocksCache = new Map();

    const documentStore = createDocumentStore({
        getVaultGeneration: () => state.vaultGeneration,
        onInvalidTransition: (result, event, instance) => {
            try {
                const pendingLog = context.log?.warn?.(
                    "document_invalid_transition",
                    {
                        eventType: event.type,
                        fromState: result.fromState,
                        key: instance?.key ?? "",
                        toState: result.toState,
                    },
                    `Ignored invalid document transition ${result.fromState} + ${event.type}.`
                );
                if (pendingLog && typeof pendingLog.catch === "function") {
                    pendingLog.catch(() => {});
                }
            } catch {
                // Diagnostic logging is best-effort and must never throw inside state transitions.
            }
        },
        timers: {
            clearTimeout: (timerId) => cancelRuntimeTimer(runtime, timerId),
            setTimeout: (callback, delayMs) => scheduleRuntimeTimer(runtime, callback, delayMs),
        },
    });

    const elements = {
        quickSwitcher: null,
    };

    const getFocusedPane = () => {
        const shellFocused = context.shell.getFocusedWindowId?.() ?? null;
        if (shellFocused !== null && windows.has(shellFocused)) {
            return windows.get(shellFocused) ?? null;
        }
        if (state.workspace.focusedPaneId !== null && windows.has(state.workspace.focusedPaneId)) {
            return windows.get(state.workspace.focusedPaneId) ?? null;
        }
        for (const pane of windows.values()) {
            return pane;
        }
        return null;
    };

    /**
     * Resolves a window runtime by explicit non-empty `paneId`, falling back to the focused
     * `app-base` window only when `paneId == null`.
     * @param {string | null} [paneId] Optional window ID.
     * @returns {AppBasePaneRuntime | null}
     */
    const getPane = (paneId = null) => {
        if (paneId === null || paneId === undefined) {
            return getFocusedPane();
        }
        if (typeof paneId === "string" && paneId.length > 0) {
            return windows.get(paneId) ?? null;
        }
        return null;
    };

    const getVisiblePanes = () => [...windows.values()];
    const getMountedPanes = () => {
        const mounted = [];
        for (const pane of windows.values()) {
            if (pane.viewport !== null) {
                mounted.push(pane);
            }
        }
        return mounted;
    };

    const resolvePaneForNode = (targetNode) => {
        if (targetNode) {
            for (const pane of windows.values()) {
                if (isNodeWithinElement(pane.container, targetNode)) {
                    return pane;
                }
                for (const drawerContainer of Object.values(pane.drawerContainers)) {
                    if (isNodeWithinElement(drawerContainer, targetNode)) {
                        return pane;
                    }
                }
            }
        }
        return getFocusedPane();
    };

    /** @type {((target: { relativePath: string, title: string }) => Promise<{ entityId: string } | null> | { entityId: string } | null) | null} */
    let createStubLinkHandler = null;
    const autocomplete = createLinkAutocomplete({
        documentObject,
        getContext: () => {
            const focusedPane = getFocusedPane();
            return {
                activeBlocks:
                    focusedPane?.draftFile?.entity.blocks ??
                    focusedPane?.activeDetail?.file.entity.blocks ??
                    [],
                activeEntityId: focusedPane?.activeDetail?.file.entity.id ?? null,
                entities: state.allEntities,
                getEntityBlocks: async (entityId) => {
                    const cachedBlocks = getCachedRemoteEntityBlocks(remoteEntityBlocksCache, entityId);
                    if (cachedBlocks !== null) {
                        return cachedBlocks;
                    }
                    if (typeof context.transport?.getEntity !== "function") {
                        return [];
                    }
                    const capturedGeneration = state.vaultGeneration;
                    try {
                        const detail = await context.transport.getEntity(entityId);
                        if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
                            return [];
                        }
                        const blocks = Array.isArray(detail?.file?.entity?.blocks)
                            ? detail.file.entity.blocks
                            : [];
                        setCachedRemoteEntityBlocks(remoteEntityBlocksCache, entityId, blocks);
                        return blocks;
                    } catch {
                        return [];
                    }
                },
                vaultFiles: state.vaultFiles,
            };
        },
        globalObject,
        onCreateStubEntity: (target) =>
            typeof createStubLinkHandler === "function" ? createStubLinkHandler(target) : null,
    });

    const runtime = {
        autoSaveDebounceMs,
        autocomplete,
        bookmarkDialogHandle: null,
        contextMenuActions: null,
        disposed: false,
        documentObject,
        documentStore,
        editorSettings: null,
        elements,
        filesApi: context.files ?? null,
        getFocusedPane,
        getMountedPanes,
        getPane,
        getVisiblePanes,
        globalObject,
        importPluginModule: context.importPluginModule,
        log: context.log ?? null,
        markSessionStateDirty: () => {
            context.state?.markDirty();
        },
        ownedContainers: new Set(),
        pluginId: context.plugin?.id ?? "app-docs",
        pointerState: {
            pointerDown: false,
            pointerDownTarget: null,
        },
        preloadedVaultFilesByPath,
        quickSwitcherDialogHandle: null,
        remoteEntityBlocksCache,
        resolvePaneForNode,
        setCreateStubLinkHandler: (handler) => {
            createStubLinkHandler = typeof handler === "function" ? handler : null;
        },
        settingsApi: context.settings ?? null,
        shell: context.shell,
        state,
        stateApi: context.state ?? null,
        templateDialogHandle: null,
        thumbnails: context.thumbnails ?? null,
        transport: context.transport,
        ui: context.ui ?? null,
        windows,
        wordCountDebounceMs,
    };
    return runtime;
}

/**
 * Releases all timers, mounted plugin hosts, drag controllers, DOM overlays, listeners, and
 * shell registrations owned by one `app-docs` activation.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {Array<() => void>} disposers Plugin-level disposer bucket.
 */
export function disposeWorkspaceRuntime(runtime, controllers, disposers) {
    runtime.disposed = true;
    controllers.bookmarksTags?.dispose?.();
    controllers.conflict?.dispose();
    controllers.hoverPreview?.dispose?.();
    controllers.undo?.clearAll?.();
    if (runtime.quickSwitcherDialogHandle !== null) {
        runtime.quickSwitcherDialogHandle.close();
        runtime.quickSwitcherDialogHandle = null;
    }
    if (runtime.templateDialogHandle !== null && runtime.templateDialogHandle !== undefined) {
        runtime.templateDialogHandle.close();
        runtime.templateDialogHandle = null;
    }
    controllers.save?.clearAutoSaveTimer("all");
    controllers.save?.clearRawValidationTimer("all");
    controllers.inline?.clearPendingInlineBlur("all");
    controllers.reactive?.clearReactiveRefreshTimer();
    controllers.renderer?.disposeActiveDisplayView("all");
    controllers.renderer?.disposeActivePluginHost("all");
    for (const pane of runtime.windows.values()) {
        if (pane.searchTimerId !== null && pane.searchTimerId !== undefined) {
            cancelRuntimeTimer(runtime, pane.searchTimerId);
            pane.searchTimerId = null;
        }
        if (pane.wordCountTimerId !== null && pane.wordCountTimerId !== undefined) {
            cancelRuntimeTimer(runtime, pane.wordCountTimerId);
            pane.wordCountTimerId = null;
        }
        pane.wordCountPending = false;
        if (pane.documentUnsubscribe !== null) {
            pane.documentUnsubscribe();
            pane.documentUnsubscribe = null;
        }
        pane.document = null;
        pane.documentKey = null;
        pane.blockDragController?.dispose();
        pane.blockDragController = null;
        pane.fileDragController?.dispose();
        pane.fileDragController = null;
        pane.rawWrapResizeObserver?.disconnect?.();
        pane.rawWrapResizeObserver = null;
        for (const disposeListener of pane.disposers) {
            disposeListener();
        }
        pane.disposers.length = 0;
        pane.viewport = null;
        pane.container = null;
    }
    runtime.windows.clear();
    runtime.preloadedVaultFilesByPath?.clear();
    runtime.remoteEntityBlocksCache?.clear();
    runtime.documentStore?.closeAll();
    runtime.setCreateStubLinkHandler?.(null);
    runtime.autocomplete.dispose();
    if (runtime.state.searchTimerId !== null && runtime.state.searchTimerId !== undefined) {
        cancelRuntimeTimer(runtime, runtime.state.searchTimerId);
        runtime.state.searchTimerId = null;
    }
    for (const disposeItem of disposers) {
        disposeItem();
    }
    disposers.length = 0;
}

/**
 * Evicts a single entity ID from `runtime.remoteEntityBlocksCache`.
 * @param {AppBaseRuntime | null | undefined} runtime Shared workspace runtime.
 * @param {string | null | undefined} entityId Entity ID whose cached blocks became stale.
 */
export function evictRemoteEntityBlocksCache(runtime, entityId) {
    if (typeof entityId !== "string" || entityId.length === 0) {
        return;
    }
    runtime?.remoteEntityBlocksCache?.delete(entityId);
}

/**
 * Reads a cached remote entity block list and promotes the entry to most-recently-used.
 * @param {Map<string, Array<NomBlock>> | null | undefined} cache Remote blocks LRU map.
 * @param {string} entityId Target entity ID.
 * @returns {Array<NomBlock> | null}
 */
export function getCachedRemoteEntityBlocks(cache, entityId) {
    if (!(cache instanceof Map) || typeof entityId !== "string" || entityId.length === 0) {
        return null;
    }
    if (!cache.has(entityId)) {
        return null;
    }
    const blocks = cache.get(entityId) ?? [];
    cache.delete(entityId);
    cache.set(entityId, blocks);
    return blocks;
}

/**
 * Emits a bounded, secret-free structured diagnostic entry through `runtime.log`.
 * Strictly filters metadata keys via an allowlist and never logs raw document body content or secrets.
 * @param {AppBaseRuntime | null | undefined} runtime Shared workspace runtime.
 * @param {"debug" | "error" | "info" | "trace" | "warn"} level Log severity level.
 * @param {string} event Canonical `docs.*` event name.
 * @param {unknown} [error] Optional caught error whose sanitized code/message is recorded.
 * @param {Record<string, unknown> | null} [meta] Optional allowlisted non-sensitive metadata fields.
 */
export function logDocsDiagnostic(runtime, level, event, error = null, meta = null) {
    const logger = runtime?.log ?? null;
    if (!logger || typeof event !== "string" || event.length === 0) {
        return;
    }
    const methodName =
        level === "error" ||
        level === "warn" ||
        level === "info" ||
        level === "debug" ||
        level === "trace"
            ? level
            : "warn";
    const logFn = logger[methodName];
    if (typeof logFn !== "function") {
        return;
    }
    /** @type {Record<string, unknown>} */
    const fields = Object.create(null);
    if (meta && typeof meta === "object" && !Array.isArray(meta)) {
        for (const [key, value] of Object.entries(meta)) {
            if (!ALLOWED_DIAGNOSTIC_META_KEYS.has(key)) {
                continue;
            }
            if (typeof value === "string" && value.length > 0) {
                fields[key] = sanitizeDiagnosticScalar(value);
            } else if (typeof value === "number" && Number.isFinite(value)) {
                fields[key] = value;
            } else if (typeof value === "boolean") {
                fields[key] = value;
            }
        }
    }
    const errorCode =
        error &&
        typeof error === "object" &&
        typeof /** @type {{ code?: unknown }} */ (error).code === "string"
            ? sanitizeDiagnosticScalar(/** @type {{ code: string }} */ (error).code)
            : "";
    if (errorCode.length > 0 && fields.code === undefined) {
        fields.code = errorCode;
    }
    const rawReason =
        error instanceof Error
            ? error.message
            : error &&
                typeof error === "object" &&
                typeof /** @type {{ message?: unknown }} */ (error).message === "string"
              ? /** @type {{ message: string }} */ (error).message
              : typeof error === "string"
                ? error
                : "";
    const reason = sanitizeDiagnosticScalar(rawReason);
    if (reason.length > 0) {
        fields.reason = reason;
    }
    try {
        const pending = logFn.call(logger, event, fields, reason.length > 0 ? reason : null);
        if (pending && typeof pending.catch === "function") {
            pending.catch(() => {});
        }
    } catch {
        // Diagnostic logging is best-effort and must never interrupt user flows.
    }
}

/**
 * Computes elapsed milliseconds rounded to 1 decimal place from a `nowPerformanceMs` baseline.
 * @param {AppBaseRuntime | null | undefined} runtime Shared workspace runtime.
 * @param {number} startMs Monotonic start timestamp returned by `nowPerformanceMs`.
 * @returns {number}
 */
export function measureDurationMs(runtime, startMs) {
    const elapsed = Math.max(0, nowPerformanceMs(runtime) - startMs);
    return Math.round(elapsed * 10) / 10;
}

/**
 * Reads a monotonic high-resolution timestamp in milliseconds for performance trace spans.
 * @param {AppBaseRuntime | null | undefined} runtime Shared workspace runtime.
 * @returns {number}
 */
export function nowPerformanceMs(runtime) {
    const perf = /** @type {{ now?: () => number } | null | undefined} */ (
        runtime?.globalObject?.performance
    );
    if (typeof perf?.now === "function") {
        return perf.now();
    }
    if (typeof globalThis.performance?.now === "function") {
        return globalThis.performance.now();
    }
    return Date.now();
}

/**
 * Schedules a timeout using `runtime.globalObject.setTimeout` when provided, falling back to `globalThis.setTimeout`.
 * @param {AppBaseRuntime | null | undefined} runtime Shared workspace runtime.
 * @param {() => void} callback Timer callback.
 * @param {number} delayMs Delay in milliseconds.
 * @returns {ReturnType<typeof setTimeout>}
 */
export function scheduleRuntimeTimer(runtime, callback, delayMs) {
    if (typeof runtime?.globalObject?.setTimeout === "function") {
        return runtime.globalObject.setTimeout(callback, delayMs);
    }
    return setTimeout(callback, delayMs);
}

/**
 * Inserts or updates a remote entity block list in the bounded LRU cache (`MAX_REMOTE_ENTITY_BLOCKS_CACHE`).
 * @param {Map<string, Array<NomBlock>> | null | undefined} cache Remote blocks LRU map.
 * @param {string} entityId Target entity ID.
 * @param {Array<NomBlock>} blocks Entity block list.
 * @param {number} [maxEntries] Optional capacity override (defaults to `MAX_REMOTE_ENTITY_BLOCKS_CACHE`).
 */
export function setCachedRemoteEntityBlocks(
    cache,
    entityId,
    blocks,
    maxEntries = MAX_REMOTE_ENTITY_BLOCKS_CACHE
) {
    if (!(cache instanceof Map) || typeof entityId !== "string" || entityId.length === 0) {
        return;
    }
    const capacity =
        Number.isSafeInteger(maxEntries) && maxEntries > 0
            ? maxEntries
            : MAX_REMOTE_ENTITY_BLOCKS_CACHE;
    cache.delete(entityId);
    cache.set(entityId, Array.isArray(blocks) ? blocks : []);
    while (cache.size > capacity) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey === undefined) {
            break;
        }
        cache.delete(oldestKey);
    }
}

/**
 * Returns true when `targetNode` equals or descends from `container`.
 * @param {HTMLElement | null | undefined} container Candidate ancestor element.
 * @param {EventTarget | Node | null} targetNode Candidate descendant node.
 * @returns {boolean}
 */
function isNodeWithinElement(container, targetNode) {
    if (!container || !targetNode) {
        return false;
    }
    return (
        container === targetNode ||
        (typeof container.contains === "function" &&
            container.contains(/** @type {Node} */ (targetNode)))
    );
}

/**
 * Strips control characters, redacts accidental credential fragments, and bounds diagnostic strings.
 * @param {string} rawValue Candidate diagnostic string.
 * @returns {string}
 */
function sanitizeDiagnosticScalar(rawValue) {
    const flattened = String(rawValue ?? "")
        .replace(DIAGNOSTIC_CONTROL_CHARS_PATTERN, " ")
        .replace(DIAGNOSTIC_SECRET_PATTERN, "[redacted]")
        .trim();
    if (flattened.length <= MAX_DIAGNOSTIC_FIELD_CHARS) {
        return flattened;
    }
    return `${flattened.slice(0, MAX_DIAGNOSTIC_FIELD_CHARS - 3).trimEnd()}...`;
}
