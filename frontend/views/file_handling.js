// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM File handling settings view mapping external links/local paths and known non-`.nom`
 * vault extensions to active plugins, OS handlers, or None while preserving search focus across
 * re-renders.
 */

import {
    createBadge,
    createCard,
    createEmptyState,
    createSearchInput,
    createSelect,
} from "../stratomicon-ui/components.js";
import { preserveScrollPosition } from "../stratomicon-ui/dom_helpers.js";
import { createCacheSettingsSection } from "./cache_settings.js";
import {
    createImageTagStorageSettingsSection,
    normalizeImageTagStorageMode,
} from "./image_tag_storage_settings.js";
import { createThumbnailSettingsSection } from "./thumbnail_settings.js";
import {
    createVaultExclusionsSection,
    normalizeVaultExclusionList,
} from "./vault_exclusions.js";
import { createVaultWatcherSettingsSection } from "./vault_watcher_settings.js";

const HANDLER_EXTERNAL = "external";
const HANDLER_NONE = "none";
const HANDLER_SELECT_SELECTOR = '[data-action="select-file-handler"]';
const LINK_HANDLER_SELECT_SELECTOR = '[data-action="select-link-handler"]';
const LINK_TARGET_ORDER = Object.freeze(["url", "local_path"]);
const MOUNT_STATE_BY_CONTAINER = new WeakMap();

/**
 * Creates the Settings File handling pane controller with transport mutations and disposal guards.
 * @param {{
 *   elements: Record<string, any>,
 *   formatError: (error: unknown) => string,
 *   getVaultEpoch?: (() => number | null) | null,
 *   onFileHandlersChanged?: (handlers: Array<FileHandlerPreference>) => void,
 *   onLinkHandlersChanged?: (handlers: Array<LinkHandlerPreference>) => void,
 *   onLinkHandlersSync?: (handlers: Array<LinkHandlerPreference>) => void,
 *   onNotify: (message: string, tone?: string) => void,
 *   onVaultExcludedPathsChanged?: (patterns: Array<string>) => void,
 *   state: Record<string, any>,
 * }} context Pane dependencies.
 * @returns {{ invalidateRefresh: () => void, refreshFileHandlers: () => Promise<Array<FileHandlerPreference>>, refreshLinkHandlers: () => Promise<Array<LinkHandlerPreference>>, renderFileHandlers: () => void }}
 */
export function createSettingsFileHandlingController(context) {
    const {
        elements,
        formatError,
        getVaultEpoch = null,
        onFileHandlersChanged,
        onLinkHandlersChanged,
        onLinkHandlersSync,
        onNotify,
        onVaultExcludedPathsChanged,
        state,
    } = context;

    let refreshGeneration = 0;
    let cacheClearGeneration = 0;

    const invalidateRefresh = () => {
        refreshGeneration += 1;
    };

    const renderFileHandlers = () => {
        if (state.disposed || !elements.fileHandlingListContainer) {
            return;
        }
        renderFileHandlingOverview(elements.fileHandlingListContainer, state.fileHandlers, {
            cacheClearingScope: state.cacheClearingScope ?? null,
            cacheError: state.cacheError ?? null,
            cacheStats: state.cacheStats ?? null,
            hasActiveVault: Boolean(state.hasActiveVault),
            imageTagStorageError: state.imageTagStorageError ?? null,
            imageTagStorageMode: normalizeImageTagStorageMode(state.imageTagStorageMode),
            imageTagStorageSaving: Boolean(state.imageTagStorageSaving),
            linkHandlers: state.linkHandlers,
            onClearPersistentCache: () => {
                void handleClearApplicationCache("persistent");
            },
            onClearTempCache: () => {
                void handleClearApplicationCache("temp");
            },
            onClearThumbnailCache: () => {
                void handleClearThumbnailCache();
            },
            onSaveThumbnailLimits: (limits) => {
                void handleSaveThumbnailLimits(limits);
            },
            onSaveVaultExcludedPaths: (patterns) => {
                void handleSaveVaultExcludedPaths(patterns);
            },
            onSearchChange: (query) => {
                state.fileHandlingSearchQuery = query;
            },
            onSelectHandler: (extension, nextHandler) => {
                void handleSelectFileHandler(extension, nextHandler);
            },
            onSelectImageTagStorage: (nextMode) => {
                void handleSelectImageTagStorage(nextMode);
            },
            onSelectLinkHandler: (target, nextHandler) => {
                void handleSelectLinkHandler(target, nextHandler);
            },
            onToggleVaultWatch: (nextEnabled) => {
                void handleToggleVaultWatch(nextEnabled);
            },
            searchQuery: state.fileHandlingSearchQuery,
            thumbnailCacheClearing: Boolean(state.thumbnailCacheClearing),
            thumbnailLimitsError: state.thumbnailLimitsError ?? null,
            thumbnailLimitsSaving: Boolean(state.thumbnailLimitsSaving),
            thumbnailMaxCacheMb: state.thumbnailMaxCacheMb,
            thumbnailMaxSourceFileMb: state.thumbnailMaxSourceFileMb,
            thumbnailStats: state.thumbnailStats ?? null,
            vaultContextKey: state.vaultContextKey ?? null,
            vaultContextRevision:
                typeof state.vaultContextRevision === "number" ? state.vaultContextRevision : null,
            vaultExcludedPaths: Array.isArray(state.vaultExcludedPaths)
                ? state.vaultExcludedPaths
                : [],
            vaultExcludedPathsError: state.vaultExcludedPathsError ?? null,
            vaultExcludedPathsSaving: Boolean(state.vaultExcludedPathsSaving),
            vaultWatchEnabled: state.vaultWatchEnabled !== false,
            vaultWatchError: state.vaultWatchError ?? null,
            vaultWatchSaving: Boolean(state.vaultWatchSaving),
            vaultWatchSupported: Boolean(state.vaultWatchSupported),
        });
    };

    const refreshLinkHandlers = async () => {
        if (
            state.disposed ||
            !state.transport ||
            typeof state.transport.listLinkHandlers !== "function"
        ) {
            return state.linkHandlers;
        }
        try {
            const nextLinkHandlers = await state.transport.listLinkHandlers();
            if (state.disposed) {
                return state.linkHandlers;
            }
            state.linkHandlers = Array.isArray(nextLinkHandlers) ? nextLinkHandlers : [];
            onLinkHandlersSync?.(state.linkHandlers);
            renderFileHandlers();
        } catch (error) {
            if (!state.disposed) {
                onNotify(formatError(error), "error");
            }
        }
        return state.linkHandlers;
    };

    const refreshFileHandlers = async () => {
        if (state.disposed || !state.transport) {
            return state.fileHandlers;
        }
        const canListFiles = typeof state.transport.listFileHandlers === "function";
        const canListLinks = typeof state.transport.listLinkHandlers === "function";
        const canReadThumbStats = typeof state.transport.getThumbnailCacheStats === "function";
        const canReadCacheStats = typeof state.transport.getCacheStats === "function";
        if (!canListFiles && !canListLinks && !canReadThumbStats && !canReadCacheStats) {
            return state.fileHandlers;
        }
        refreshGeneration += 1;
        const generation = refreshGeneration;
        const savedVaultKey = state.vaultContextKey ?? null;
        const savedVaultRevision = state.vaultContextRevision ?? 0;
        const isStaleRefresh = () =>
            state.disposed ||
            generation !== refreshGeneration ||
            (state.vaultContextKey ?? null) !== savedVaultKey ||
            (state.vaultContextRevision ?? 0) !== savedVaultRevision;
        try {
            const [nextHandlers, nextLinkHandlers, nextThumbStats, nextCacheStats] =
                await Promise.all([
                    canListFiles ? state.transport.listFileHandlers() : Promise.resolve(null),
                    canListLinks ? state.transport.listLinkHandlers() : Promise.resolve(null),
                    canReadThumbStats
                        ? state.transport.getThumbnailCacheStats().catch(() => null)
                        : Promise.resolve(null),
                    canReadCacheStats
                        ? state.transport.getCacheStats().catch(() => null)
                        : Promise.resolve(null),
                ]);
            if (isStaleRefresh()) {
                return state.fileHandlers;
            }
            if (Array.isArray(nextHandlers)) {
                state.fileHandlers = nextHandlers;
            }
            if (Array.isArray(nextLinkHandlers)) {
                state.linkHandlers = nextLinkHandlers;
                onLinkHandlersSync?.(state.linkHandlers);
            }
            if (nextThumbStats !== null) {
                state.thumbnailStats = nextThumbStats;
            }
            if (nextCacheStats !== null) {
                state.cacheStats = nextCacheStats;
            }
            renderFileHandlers();
        } catch (error) {
            if (!isStaleRefresh()) {
                onNotify(formatError(error), "error");
            }
        }
        return state.fileHandlers;
    };

    /** @param {"persistent" | "temp"} scope */
    const handleClearApplicationCache = async (scope) => {
        if (
            state.disposed ||
            state.cacheClearingScope !== null ||
            !state.transport ||
            typeof state.transport.clearCache !== "function"
        ) {
            return;
        }
        refreshGeneration += 1;
        cacheClearGeneration += 1;
        const clearGeneration = cacheClearGeneration;
        const savedVaultKey = state.vaultContextKey ?? null;
        const savedVaultRevision = state.vaultContextRevision ?? 0;
        const isStaleClear = () =>
            state.disposed ||
            (state.vaultContextKey ?? null) !== savedVaultKey ||
            (state.vaultContextRevision ?? 0) !== savedVaultRevision;
        const releaseStaleClearingState = () => {
            if (clearGeneration === cacheClearGeneration) {
                state.cacheClearingScope = null;
            }
            if (!state.disposed) {
                renderFileHandlers();
            }
        };
        state.cacheClearingScope = scope;
        state.cacheError = null;
        renderFileHandlers();
        try {
            const report = await state.transport.clearCache(scope, false);
            if (isStaleClear()) {
                releaseStaleClearingState();
                return;
            }
            if (typeof state.transport.getCacheStats === "function") {
                const refreshedStats = await state.transport
                    .getCacheStats()
                    .catch(() => state.cacheStats);
                if (isStaleClear()) {
                    releaseStaleClearingState();
                    return;
                }
                state.cacheStats = refreshedStats;
            }
            state.cacheClearingScope = null;
            renderFileHandlers();
            const count = report?.removedEntries ?? 0;
            const scopeLabel = scope === "temp" ? "Session temp cache" : "Persistent cache";
            onNotify(
                count === 0
                    ? `${scopeLabel} is already empty.`
                    : `Cleared ${count} cached ${count === 1 ? "entry" : "entries"} from ${scopeLabel.toLowerCase()}.`,
                "info"
            );
        } catch (error) {
            if (isStaleClear()) {
                releaseStaleClearingState();
                return;
            }
            state.cacheClearingScope = null;
            state.cacheError = formatError(error);
            renderFileHandlers();
            onNotify(state.cacheError, "error");
        }
    };

    const handleClearThumbnailCache = async () => {
        if (
            state.disposed ||
            state.thumbnailCacheClearing ||
            state.thumbnailLimitsSaving ||
            !state.transport ||
            typeof state.transport.clearThumbnailCache !== "function"
        ) {
            return;
        }
        state.thumbnailCacheClearing = true;
        state.thumbnailLimitsError = null;
        renderFileHandlers();
        try {
            const report = await state.transport.clearThumbnailCache();
            if (state.disposed) {
                return;
            }
            if (typeof state.transport.getThumbnailCacheStats === "function") {
                state.thumbnailStats = await state.transport
                    .getThumbnailCacheStats()
                    .catch(() => state.thumbnailStats);
            }
            state.thumbnailCacheClearing = false;
            renderFileHandlers();
            const count = report?.removedEntries ?? 0;
            onNotify(
                count === 0
                    ? "Thumbnail cache is already empty."
                    : `Cleared ${count} cached ${count === 1 ? "thumbnail" : "thumbnails"}.`,
                "info"
            );
        } catch (error) {
            if (state.disposed) {
                return;
            }
            state.thumbnailCacheClearing = false;
            state.thumbnailLimitsError = formatError(error);
            renderFileHandlers();
            onNotify(state.thumbnailLimitsError, "error");
        }
    };

    const handleSaveThumbnailLimits = async ({ maxCacheMb, maxSourceFileMb }) => {
        if (
            state.disposed ||
            state.thumbnailLimitsSaving ||
            state.thumbnailCacheClearing ||
            !state.transport ||
            (typeof state.transport.settingsSetBatch !== "function" &&
                typeof state.transport.settingsSet !== "function")
        ) {
            return;
        }
        state.thumbnailLimitsSaving = true;
        state.thumbnailLimitsError = null;
        renderFileHandlers();
        try {
            /** @type {SettingsScope} */
            const scope = { kind: "global", name: "thumbnails" };
            if (typeof state.transport.settingsSetBatch === "function") {
                await state.transport.settingsSetBatch({
                    bucket: "device",
                    entries: [
                        { key: "max_cache_mb", value: maxCacheMb },
                        { key: "max_source_file_mb", value: maxSourceFileMb },
                    ],
                    scope,
                });
                if (state.disposed) {
                    return;
                }
                state.thumbnailMaxCacheMb = maxCacheMb;
                state.thumbnailMaxSourceFileMb = maxSourceFileMb;
            } else {
                await state.transport.settingsSet({
                    bucket: "device",
                    key: "max_cache_mb",
                    scope,
                    value: maxCacheMb,
                });
                if (state.disposed) {
                    return;
                }
                state.thumbnailMaxCacheMb = maxCacheMb;
                await state.transport.settingsSet({
                    bucket: "device",
                    key: "max_source_file_mb",
                    scope,
                    value: maxSourceFileMb,
                });
                if (state.disposed) {
                    return;
                }
                state.thumbnailMaxSourceFileMb = maxSourceFileMb;
            }
            if (typeof state.transport.getThumbnailCacheStats === "function") {
                state.thumbnailStats = await state.transport
                    .getThumbnailCacheStats()
                    .catch(() => state.thumbnailStats);
            }
            state.thumbnailLimitsSaving = false;
            renderFileHandlers();
            onNotify("Saved thumbnail cache limits.", "info");
        } catch (error) {
            if (state.disposed) {
                return;
            }
            state.thumbnailLimitsSaving = false;
            state.thumbnailLimitsError = formatError(error);
            renderFileHandlers();
            onNotify(state.thumbnailLimitsError, "error");
        }
    };

    const handleSaveVaultExcludedPaths = async (patterns) => {
        if (
            state.disposed ||
            state.vaultExcludedPathsSaving ||
            !state.hasActiveVault ||
            !state.transport ||
            typeof state.transport.settingsSet !== "function"
        ) {
            return;
        }
        const savedVaultKey = state.vaultContextKey ?? null;
        const savedVaultRevision = state.vaultContextRevision ?? 0;
        state.vaultExcludedPathsSaving = true;
        state.vaultExcludedPathsError = null;
        renderFileHandlers();
        try {
            const snapshot = await state.transport.settingsSet({
                bucket: "vault_shared",
                expectedVaultEpoch: typeof getVaultEpoch === "function" ? getVaultEpoch() : null,
                key: "excluded_paths",
                scope: { kind: "global", name: "core" },
                value: patterns,
            });
            if (
                state.disposed ||
                !state.hasActiveVault ||
                (state.vaultContextKey ?? null) !== savedVaultKey ||
                (state.vaultContextRevision ?? 0) !== savedVaultRevision
            ) {
                return;
            }
            const persisted = normalizeVaultExclusionList(
                snapshot?.effectiveEntries?.excluded_paths ??
                    snapshot?.bucketEntries?.excluded_paths ??
                    patterns
            );
            state.vaultExcludedPaths = persisted;
            state.vaultExcludedPathsError = null;
            state.vaultExcludedPathsSaving = false;
            renderFileHandlers();
            onVaultExcludedPathsChanged?.(persisted);
            onNotify(
                persisted.length === 0
                    ? "Cleared excluded vault paths."
                    : "Updated excluded vault paths.",
                "info"
            );
        } catch (error) {
            if (
                state.disposed ||
                !state.hasActiveVault ||
                (state.vaultContextKey ?? null) !== savedVaultKey ||
                (state.vaultContextRevision ?? 0) !== savedVaultRevision
            ) {
                return;
            }
            const formatted = formatError(error);
            state.vaultExcludedPathsSaving = false;
            state.vaultExcludedPathsError = formatted;
            renderFileHandlers();
            onNotify(formatted, "error");
        }
    };

    const handleSelectImageTagStorage = async (nextMode) => {
        if (
            state.disposed ||
            state.imageTagStorageSaving ||
            !state.hasActiveVault ||
            !state.transport ||
            typeof state.transport.settingsSet !== "function"
        ) {
            return;
        }
        const previousMode = normalizeImageTagStorageMode(state.imageTagStorageMode);
        const targetMode = normalizeImageTagStorageMode(nextMode);
        const savedVaultKey = state.vaultContextKey ?? null;
        const savedVaultRevision = state.vaultContextRevision ?? 0;
        state.imageTagStorageMode = targetMode;
        state.imageTagStorageSaving = true;
        state.imageTagStorageError = null;
        renderFileHandlers();
        try {
            const snapshot = await state.transport.settingsSet({
                bucket: "vault_shared",
                expectedVaultEpoch: typeof getVaultEpoch === "function" ? getVaultEpoch() : null,
                key: "image_tag_storage",
                scope: { kind: "global", name: "core" },
                value: targetMode,
            });
            if (
                state.disposed ||
                !state.hasActiveVault ||
                (state.vaultContextKey ?? null) !== savedVaultKey ||
                (state.vaultContextRevision ?? 0) !== savedVaultRevision
            ) {
                return;
            }
            const persisted = normalizeImageTagStorageMode(
                snapshot?.effectiveEntries?.image_tag_storage ??
                    snapshot?.bucketEntries?.image_tag_storage ??
                    targetMode
            );
            state.imageTagStorageMode = persisted;
            state.imageTagStorageSaving = false;
            state.imageTagStorageError = null;
            renderFileHandlers();
            onNotify(
                persisted === "embedded"
                    ? "Switched image tag storage to embedded XMP (with sidecar fallback)."
                    : "Switched image tag storage to .xmp sidecars.",
                "info"
            );
        } catch (error) {
            if (
                state.disposed ||
                !state.hasActiveVault ||
                (state.vaultContextKey ?? null) !== savedVaultKey ||
                (state.vaultContextRevision ?? 0) !== savedVaultRevision
            ) {
                return;
            }
            const formatted = formatError(error);
            state.imageTagStorageMode = previousMode;
            state.imageTagStorageSaving = false;
            state.imageTagStorageError = formatted;
            renderFileHandlers();
            onNotify(formatted, "error");
        }
    };

    const handleSelectFileHandler = async (extension, nextHandler) => {
        if (
            state.disposed ||
            !state.transport ||
            typeof state.transport.setFileHandler !== "function"
        ) {
            return;
        }
        try {
            const nextHandlers = await state.transport.setFileHandler(extension, nextHandler);
            if (state.disposed) {
                return;
            }
            state.fileHandlers = nextHandlers;
            renderFileHandlers();
            onFileHandlersChanged?.(state.fileHandlers);
            onNotify(
                formatFileHandlerSelectionNotice(extension, nextHandler, state.fileHandlers),
                "info"
            );
        } catch (error) {
            if (state.disposed) {
                return;
            }
            onNotify(formatError(error), "error");
            await refreshFileHandlers();
        }
    };

    const handleSelectLinkHandler = async (target, nextHandler) => {
        if (
            state.disposed ||
            !state.transport ||
            typeof state.transport.setLinkHandler !== "function"
        ) {
            return;
        }
        try {
            const nextLinkHandlers = await state.transport.setLinkHandler(target, nextHandler);
            if (state.disposed) {
                return;
            }
            state.linkHandlers = Array.isArray(nextLinkHandlers) ? nextLinkHandlers : [];
            renderFileHandlers();
            onLinkHandlersSync?.(state.linkHandlers);
            onLinkHandlersChanged?.(state.linkHandlers);
            onNotify(
                formatLinkHandlerSelectionNotice(target, nextHandler, state.linkHandlers),
                "info"
            );
        } catch (error) {
            if (state.disposed) {
                return;
            }
            onNotify(formatError(error), "error");
            await refreshLinkHandlers();
        }
    };

    const handleToggleVaultWatch = async (nextEnabled) => {
        if (
            state.disposed ||
            !state.vaultWatchSupported ||
            state.vaultWatchSaving ||
            !state.transport ||
            typeof state.transport.settingsSet !== "function"
        ) {
            return;
        }
        const previousEnabled = state.vaultWatchEnabled !== false;
        const targetEnabled = Boolean(nextEnabled);
        const savedVaultKey = state.vaultContextKey ?? null;
        const savedVaultRevision = state.vaultContextRevision ?? 0;
        const savedHasActiveVault = Boolean(state.hasActiveVault);
        state.vaultWatchEnabled = targetEnabled;
        state.vaultWatchSaving = true;
        state.vaultWatchError = null;
        renderFileHandlers();
        try {
            const snapshot = await state.transport.settingsSet({
                bucket: savedHasActiveVault ? "vault_local" : "device",
                expectedVaultEpoch:
                    savedHasActiveVault && typeof getVaultEpoch === "function"
                        ? getVaultEpoch()
                        : null,
                key: "vault_watch_enabled",
                scope: { kind: "global", name: "app" },
                value: targetEnabled,
            });
            if (
                state.disposed ||
                Boolean(state.hasActiveVault) !== savedHasActiveVault ||
                (state.vaultContextKey ?? null) !== savedVaultKey ||
                (state.vaultContextRevision ?? 0) !== savedVaultRevision
            ) {
                return;
            }
            const persistedValue =
                snapshot?.effectiveEntries?.vault_watch_enabled ??
                snapshot?.bucketEntries?.vault_watch_enabled;
            const persisted =
                typeof persistedValue === "boolean" ? persistedValue : targetEnabled;
            state.vaultWatchEnabled = persisted;
            state.vaultWatchError = null;
            state.vaultWatchSaving = false;
            renderFileHandlers();
            onNotify(
                persisted ? "Enabled live vault watcher." : "Disabled live vault watcher.",
                "info"
            );
        } catch (error) {
            if (
                state.disposed ||
                Boolean(state.hasActiveVault) !== savedHasActiveVault ||
                (state.vaultContextKey ?? null) !== savedVaultKey ||
                (state.vaultContextRevision ?? 0) !== savedVaultRevision
            ) {
                return;
            }
            const formatted = formatError(error);
            state.vaultWatchEnabled = previousEnabled;
            state.vaultWatchSaving = false;
            state.vaultWatchError = formatted;
            renderFileHandlers();
            onNotify(formatted, "error");
        }
    };

    return { invalidateRefresh, refreshFileHandlers, refreshLinkHandlers, renderFileHandlers };
}

/**
 * Renders the local File handling settings view with optional external link handlers above
 * searchable vault file extension dropdowns.
 * @param {HTMLElement} container Target pane container.
 * @param {Array<FileHandlerPreference>} entries File handler preference DTOs returned by `listFileHandlers`.
 * @param {{
 *   cacheClearingScope?: "persistent" | "temp" | null,
 *   cacheError?: string | null,
 *   cacheStats?: CacheStats | null,
 *   hasActiveVault?: boolean,
 *   imageTagStorageError?: string | null,
 *   imageTagStorageMode?: "sidecar" | "embedded",
 *   imageTagStorageSaving?: boolean,
 *   linkHandlers?: Array<LinkHandlerPreference>,
 *   onClearPersistentCache?: () => void,
 *   onClearTempCache?: () => void,
 *   onClearThumbnailCache?: () => void,
 *   onSaveThumbnailLimits?: (limits: { maxCacheMb: number, maxSourceFileMb: number }) => void,
 *   onSaveVaultExcludedPaths?: (patterns: Array<string>) => void,
 *   onSearchChange?: (query: string) => void,
 *   onSelectHandler?: (extension: string, handler: string) => void,
 *   onSelectImageTagStorage?: (mode: "sidecar" | "embedded") => void,
 *   onSelectLinkHandler?: (target: LinkTargetKind, handler: string) => void,
 *   onToggleVaultWatch?: (enabled: boolean) => void,
 *   searchQuery?: string,
 *   thumbnailCacheClearing?: boolean,
 *   thumbnailLimitsError?: string | null,
 *   thumbnailLimitsSaving?: boolean,
 *   thumbnailMaxCacheMb?: number,
 *   thumbnailMaxSourceFileMb?: number,
 *   thumbnailStats?: ThumbnailCacheStats | null,
 *   vaultContextKey?: string | null,
 *   vaultContextRevision?: number | null,
 *   vaultExcludedPaths?: Array<string>,
 *   vaultExcludedPathsError?: string | null,
 *   vaultExcludedPathsSaving?: boolean,
 *   vaultWatchEnabled?: boolean,
 *   vaultWatchError?: string | null,
 *   vaultWatchSaving?: boolean,
 *   vaultWatchSupported?: boolean,
 * }} [options] Interaction callbacks, link preferences, thumbnail controls, exclusion rules, and query state.
 */
export function renderFileHandlingOverview(container, entries, options = {}) {
    const documentObject = container.ownerDocument;
    const sortedEntries = sortFileHandlingEntries(Array.isArray(entries) ? entries : []);
    const sortedLinkEntries = sortLinkHandlingEntries(
        Array.isArray(options.linkHandlers) ? options.linkHandlers : []
    );
    const exclusionSnapshot = {
        errorMessage: options.vaultExcludedPathsError ?? null,
        hasActiveVault: Boolean(options.hasActiveVault),
        isSaving: Boolean(options.vaultExcludedPathsSaving),
        patterns: normalizeVaultExclusionList(options.vaultExcludedPaths),
        vaultContextRevision:
            typeof options.vaultContextRevision === "number" ? options.vaultContextRevision : null,
        vaultKey: options.vaultContextKey ?? null,
    };
    const showExclusionsSection =
        typeof options.onSaveVaultExcludedPaths === "function" ||
        Array.isArray(options.vaultExcludedPaths) ||
        typeof options.hasActiveVault === "boolean";
    const imageTagStorageSnapshot = {
        errorMessage: options.imageTagStorageError ?? null,
        hasActiveVault: Boolean(options.hasActiveVault),
        mode: normalizeImageTagStorageMode(options.imageTagStorageMode),
        saving: Boolean(options.imageTagStorageSaving),
    };
    const showImageTagStorageSection =
        typeof options.onSelectImageTagStorage === "function" ||
        typeof options.imageTagStorageMode === "string";
    const vaultWatcherSnapshot = {
        enabled: options.vaultWatchEnabled !== false,
        errorMessage: options.vaultWatchError ?? null,
        hasActiveVault: Boolean(options.hasActiveVault),
        saving: Boolean(options.vaultWatchSaving),
    };
    const showVaultWatcherSection = options.vaultWatchSupported === true;
    const thumbnailSnapshot = {
        clearing: Boolean(options.thumbnailCacheClearing),
        errorMessage: options.thumbnailLimitsError ?? null,
        maxCacheMb: options.thumbnailMaxCacheMb,
        maxSourceFileMb: options.thumbnailMaxSourceFileMb,
        saving: Boolean(options.thumbnailLimitsSaving),
        stats: options.thumbnailStats ?? null,
    };
    const showThumbnailsSection =
        typeof options.onClearThumbnailCache === "function" ||
        typeof options.onSaveThumbnailLimits === "function" ||
        options.thumbnailStats !== undefined;
    const cacheSnapshot = {
        clearingScope: options.cacheClearingScope ?? null,
        errorMessage: options.cacheError ?? null,
        stats: options.cacheStats ?? null,
    };
    const showCacheSection =
        typeof options.onClearPersistentCache === "function" ||
        typeof options.onClearTempCache === "function" ||
        options.cacheStats !== undefined;
    const existing = MOUNT_STATE_BY_CONTAINER.get(container) ?? null;

    if (existing !== null && existing.fileSection.parentNode === container) {
        preserveScrollPosition(container, () => {
            const capturedFocus = captureFocusedFileHandlingControl(
                existing.linkRowList,
                existing.rowList,
                documentObject
            );
            existing.currentEntries = sortedEntries;
            existing.currentLinkEntries = sortedLinkEntries;
            existing.currentOptions = options;
            if (documentObject.activeElement === existing.searchInput) {
                existing.currentQuery = String(existing.searchInput.value ?? "");
            } else {
                existing.currentQuery =
                    typeof options.searchQuery === "string" ? options.searchQuery : "";
                existing.searchControl.setValue(existing.currentQuery);
            }
            syncLinkHandlingSection(
                existing.linkSection,
                existing.linkRowList,
                existing.currentLinkEntries
            );
            existing.exclusionsSection.element.hidden = !showExclusionsSection;
            if (showExclusionsSection) {
                existing.exclusionsSection.sync(exclusionSnapshot);
            }
            existing.imageTagStorageSection.element.hidden = !showImageTagStorageSection;
            if (showImageTagStorageSection) {
                existing.imageTagStorageSection.sync(imageTagStorageSnapshot);
            }
            existing.vaultWatcherSection.element.hidden = !showVaultWatcherSection;
            if (showVaultWatcherSection) {
                existing.vaultWatcherSection.sync(vaultWatcherSnapshot);
            }
            existing.thumbnailsSection.element.hidden = !showThumbnailsSection;
            if (showThumbnailsSection) {
                existing.thumbnailsSection.sync(thumbnailSnapshot);
            }
            existing.cacheSection.element.hidden = !showCacheSection;
            if (showCacheSection) {
                existing.cacheSection.sync(cacheSnapshot);
            }
            renderFileHandlingRows(
                existing.rowList,
                existing.currentEntries,
                existing.currentQuery
            );
            restoreFocusedFileHandlingControl(
                existing.linkRowList,
                existing.rowList,
                capturedFocus
            );
        });
        return;
    }

    const fragment = documentObject.createDocumentFragment();
    const initialQuery = typeof options.searchQuery === "string" ? options.searchQuery : "";

    const linkSection = documentObject.createElement("section");
    linkSection.className = "file-handling-section link-handling-section";
    linkSection.setAttribute("data-section", "link-handling");

    const linkHeaderRow = documentObject.createElement("div");
    linkHeaderRow.className = "settings-label-row";
    const linkHeading = documentObject.createElement("h4");
    linkHeading.className = "file-handling-section-title";
    linkHeading.textContent = "External links and local paths";
    const linkScopeBadge = createBadge(documentObject, {
        attrs: { "data-settings-scope-badge": "device" },
        className: "settings-scope-badge",
        label: "This device",
    });
    linkHeaderRow.append(linkHeading, linkScopeBadge);
    linkSection.appendChild(linkHeaderRow);

    const linkIntro = documentObject.createElement("p");
    linkIntro.className = "muted-note file-handling-intro";
    linkIntro.textContent =
        "Choose how Stratomicon opens web URLs and local paths clicked in documents. Local paths reveal items in your OS file manager without executing files.";
    linkSection.appendChild(linkIntro);

    const linkRowList = documentObject.createElement("div");
    linkRowList.className = "file-handling-row-list";
    const linkPanel = createCard(documentObject, {
        children: linkRowList,
        className: "file-handling-panel",
        padding: "none",
    });
    linkSection.appendChild(linkPanel);
    fragment.appendChild(linkSection);

    const exclusionsSection = createVaultExclusionsSection(documentObject, {
        onSave: (patterns) => {
            const onSave = mountState.currentOptions?.onSaveVaultExcludedPaths;
            if (typeof onSave === "function") {
                onSave(patterns);
            }
        },
    });
    exclusionsSection.element.hidden = !showExclusionsSection;
    fragment.appendChild(exclusionsSection.element);

    const imageTagStorageSection = createImageTagStorageSettingsSection(documentObject, {
        onSelectMode: (mode) => {
            mountState.currentOptions?.onSelectImageTagStorage?.(mode);
        },
    });
    imageTagStorageSection.element.hidden = !showImageTagStorageSection;
    fragment.appendChild(imageTagStorageSection.element);

    const vaultWatcherSection = createVaultWatcherSettingsSection(documentObject, {
        onToggle: (enabled) => {
            mountState.currentOptions?.onToggleVaultWatch?.(enabled);
        },
    });
    vaultWatcherSection.element.hidden = !showVaultWatcherSection;
    fragment.appendChild(vaultWatcherSection.element);

    const thumbnailsSection = createThumbnailSettingsSection(documentObject, {
        onClearCache: () => {
            mountState.currentOptions?.onClearThumbnailCache?.();
        },
        onSaveLimits: (limits) => {
            mountState.currentOptions?.onSaveThumbnailLimits?.(limits);
        },
    });
    thumbnailsSection.element.hidden = !showThumbnailsSection;
    fragment.appendChild(thumbnailsSection.element);

    const cacheSection = createCacheSettingsSection(documentObject, {
        onClearPersistentCache: () => {
            mountState.currentOptions?.onClearPersistentCache?.();
        },
        onClearTempCache: () => {
            mountState.currentOptions?.onClearTempCache?.();
        },
    });
    cacheSection.element.hidden = !showCacheSection;
    fragment.appendChild(cacheSection.element);

    const fileSection = documentObject.createElement("section");
    fileSection.className = "file-handling-section";
    fileSection.setAttribute("data-section", "file-handling");

    const fileHeaderRow = documentObject.createElement("div");
    fileHeaderRow.className = "settings-label-row";
    const fileHeading = documentObject.createElement("h4");
    fileHeading.className = "file-handling-section-title";
    fileHeading.textContent = "Vault file extensions";
    const fileScopeBadge = createBadge(documentObject, {
        attrs: { "data-settings-scope-badge": "device" },
        className: "settings-scope-badge",
        label: "This device",
    });
    fileHeaderRow.append(fileHeading, fileScopeBadge);
    fileSection.appendChild(fileHeaderRow);

    const intro = documentObject.createElement("p");
    intro.className = "muted-note file-handling-intro";
    intro.textContent =
        "Choose how Stratomicon opens known non-.nom file types locally. Registered plugins are selected automatically unless set to Open externally or None.";
    fileSection.appendChild(intro);

    const searchRow = documentObject.createElement("div");
    searchRow.className = "settings-search-row file-handling-search-row";
    const rowList = documentObject.createElement("div");
    rowList.className = "file-handling-row-list";
    const searchControl = createSearchInput(documentObject, {
        ariaLabel: "Search file extensions",
        className: "settings-search-control file-handling-search-control",
        onInput: (nextQuery) => {
            mountState.currentQuery = String(nextQuery ?? "");
            const onSearchChange = mountState.currentOptions?.onSearchChange;
            if (typeof onSearchChange === "function") {
                onSearchChange(mountState.currentQuery);
            }
            preserveScrollPosition(container, () => {
                renderFileHandlingRows(rowList, mountState.currentEntries, mountState.currentQuery);
            });
        },
        placeholder: "Search file extensions...",
        size: "sm",
        value: initialQuery,
    });
    const searchInput = searchControl.input;
    searchInput.setAttribute("data-action", "search-file-handlers");
    searchInput.classList.add("settings-search-input", "file-handling-search-input");
    searchRow.appendChild(searchControl.root);

    const panel = createCard(documentObject, {
        children: [searchRow, rowList],
        className: "file-handling-panel",
        padding: "none",
    });
    fileSection.appendChild(panel);
    fragment.appendChild(fileSection);

    const mountState = {
        cacheSection,
        currentEntries: sortedEntries,
        currentLinkEntries: sortedLinkEntries,
        currentOptions: options,
        currentQuery: initialQuery,
        exclusionsSection,
        fileSection,
        imageTagStorageSection,
        linkRowList,
        linkSection,
        panel,
        rowList,
        searchControl,
        searchInput,
        thumbnailsSection,
        vaultWatcherSection,
    };

    linkRowList.addEventListener("change", (event) => {
        const targetElement = /** @type {HTMLElement | null} */ (event.target);
        const selectElement = /** @type {HTMLSelectElement | null} */ (
            targetElement?.closest?.(LINK_HANDLER_SELECT_SELECTOR) ?? null
        );
        if (selectElement === null || selectElement.tagName !== "SELECT") {
            return;
        }
        const targetKind = selectElement.getAttribute("data-target");
        const onSelectLinkHandler = mountState.currentOptions?.onSelectLinkHandler;
        if (
            (targetKind === "url" || targetKind === "local_path") &&
            typeof onSelectLinkHandler === "function"
        ) {
            onSelectLinkHandler(targetKind, String(selectElement.value ?? HANDLER_EXTERNAL));
        }
    });

    rowList.addEventListener("change", (event) => {
        const targetElement = /** @type {HTMLElement | null} */ (event.target);
        const selectElement = /** @type {HTMLSelectElement | null} */ (
            targetElement?.closest?.(HANDLER_SELECT_SELECTOR) ?? null
        );
        if (selectElement === null || selectElement.tagName !== "SELECT") {
            return;
        }
        const extension = selectElement.getAttribute("data-extension");
        const onSelectHandler = mountState.currentOptions?.onSelectHandler;
        if (
            typeof extension === "string" &&
            extension.length > 0 &&
            typeof onSelectHandler === "function"
        ) {
            onSelectHandler(extension, String(selectElement.value ?? HANDLER_NONE));
        }
    });

    syncLinkHandlingSection(linkSection, linkRowList, mountState.currentLinkEntries);
    if (showExclusionsSection) {
        exclusionsSection.sync(exclusionSnapshot);
    }
    if (showImageTagStorageSection) {
        imageTagStorageSection.sync(imageTagStorageSnapshot);
    }
    if (showVaultWatcherSection) {
        vaultWatcherSection.sync(vaultWatcherSnapshot);
    }
    if (showThumbnailsSection) {
        thumbnailsSection.sync(thumbnailSnapshot);
    }
    if (showCacheSection) {
        cacheSection.sync(cacheSnapshot);
    }
    renderFileHandlingRows(rowList, mountState.currentEntries, mountState.currentQuery);
    preserveScrollPosition(container, () => {
        container.replaceChildren(fragment);
    });
    MOUNT_STATE_BY_CONTAINER.set(container, mountState);
}

/**
 * Builds one compact extension row with its themed handler dropdown.
 * @param {Document} documentObject DOM document factory.
 * @param {FileHandlerPreference} entry Normalized `FileHandlerPreferenceDto`.
 * @returns {HTMLElement}
 */
function buildFileHandlingRow(documentObject, entry) {
    const row = documentObject.createElement("div");
    row.className = "settings-panel-row file-handling-row";
    row.setAttribute("data-extension", entry.extension);

    const extensionLabel = documentObject.createElement("span");
    extensionLabel.className = "file-handling-extension";
    extensionLabel.textContent = entry.extension;
    row.appendChild(extensionLabel);

    const effectiveValue = resolveEffectiveOptionValue(entry, HANDLER_NONE);
    const availablePlugins = Array.isArray(entry.availablePlugins) ? entry.availablePlugins : [];
    const options = [
        ...availablePlugins.map((pluginOption) => ({
            label: pluginOption.pluginName || pluginOption.pluginId,
            value: pluginOption.handlerId,
        })),
        { label: "Open externally", value: HANDLER_EXTERNAL },
        { label: "None", value: HANDLER_NONE },
    ];
    const selectElement = createSelect(documentObject, {
        ariaLabel: `Handler for ${entry.extension} files`,
        attrs: {
            "data-action": "select-file-handler",
            "data-extension": entry.extension,
        },
        className: "select-input file-handling-select",
        options,
        value: effectiveValue,
    });

    row.appendChild(selectElement);
    return row;
}

/**
 * Builds one link target row (`url` or `local_path`) with its themed handler dropdown.
 * @param {Document} documentObject DOM document factory.
 * @param {LinkHandlerPreference} entry Normalized `LinkHandlerPreferenceDto`.
 * @returns {HTMLElement}
 */
function buildLinkHandlingRow(documentObject, entry) {
    const row = documentObject.createElement("div");
    row.className = "settings-panel-row link-handling-row";
    row.setAttribute("data-target", entry.target);

    const isUrl = entry.target === "url";
    const targetLabel = documentObject.createElement("span");
    targetLabel.className = "link-handling-target";
    targetLabel.textContent = isUrl ? "Web URLs (http, https)" : "Local paths";
    row.appendChild(targetLabel);

    const effectiveValue = resolveEffectiveOptionValue(entry, HANDLER_EXTERNAL);
    const availablePlugins = Array.isArray(entry.availablePlugins) ? entry.availablePlugins : [];
    const options = [
        ...availablePlugins.map((pluginOption) => ({
            label: pluginOption.pluginName || pluginOption.pluginId,
            value: pluginOption.handlerId,
        })),
        { label: isUrl ? "OS browser" : "OS file manager", value: HANDLER_EXTERNAL },
        { label: "None", value: HANDLER_NONE },
    ];
    const selectElement = createSelect(documentObject, {
        ariaLabel: isUrl ? "Handler for web URLs" : "Handler for local paths",
        attrs: {
            "data-action": "select-link-handler",
            "data-target": entry.target,
        },
        className: "select-input file-handling-select link-handling-select",
        options,
        value: effectiveValue,
    });

    row.appendChild(selectElement);
    return row;
}

/**
 * Captures identity metadata for a focused handler `<select>` inside File or Link handling rows.
 * @param {HTMLElement} linkRowList Link handler rows container.
 * @param {HTMLElement} rowList Extension handler rows container.
 * @param {Document} documentObject Owning document.
 * @returns {{ action: string, keyAttr: "data-extension" | "data-target", keyValue: string } | null}
 */
function captureFocusedFileHandlingControl(linkRowList, rowList, documentObject) {
    const activeElement = /** @type {HTMLElement | null} */ (documentObject?.activeElement ?? null);
    if (!activeElement) {
        return null;
    }
    const inFileRows = typeof rowList.contains === "function" && rowList.contains(activeElement);
    const inLinkRows =
        !inFileRows && typeof linkRowList.contains === "function" && linkRowList.contains(activeElement);
    if (!inFileRows && !inLinkRows) {
        return null;
    }
    const action = activeElement.getAttribute?.("data-action") ?? "";
    if (action === "select-file-handler") {
        const extension = activeElement.getAttribute?.("data-extension") ?? "";
        return extension.length > 0 ? { action, keyAttr: "data-extension", keyValue: extension } : null;
    }
    if (action === "select-link-handler") {
        const target = activeElement.getAttribute?.("data-target") ?? "";
        return target.length > 0 ? { action, keyAttr: "data-target", keyValue: target } : null;
    }
    return null;
}

/**
 * Formats a concise Sentence-case notice after updating a file extension handler.
 * @param {string} extension Normalized lowercase extension.
 * @param {string} nextHandler Selected handler value.
 * @param {Array<FileHandlerPreference>} entries Refreshed preference entries.
 * @returns {string}
 */
function formatFileHandlerSelectionNotice(extension, nextHandler, entries) {
    if (nextHandler === HANDLER_EXTERNAL) {
        return `Set ${extension} files to open externally.`;
    }
    if (nextHandler === HANDLER_NONE) {
        return `Set ${extension} files to use built-in fallback.`;
    }
    const matchingEntry = entries.find((entry) => entry.extension === extension) ?? null;
    const pluginOption =
        matchingEntry?.availablePlugins?.find((option) => option.handlerId === nextHandler) ?? null;
    if (pluginOption) {
        return `Set ${extension} files to open with ${pluginOption.pluginName || pluginOption.pluginId}.`;
    }
    return `Updated file handler for ${extension}.`;
}

/**
 * Formats a concise Sentence-case notice after updating an external link handler.
 * @param {LinkTargetKind} target Link target identifier (`"url"` or `"local_path"`).
 * @param {string} nextHandler Selected handler value.
 * @param {Array<LinkHandlerPreference>} entries Refreshed link preference entries.
 * @returns {string}
 */
function formatLinkHandlerSelectionNotice(target, nextHandler, entries) {
    const isUrl = target === "url";
    const subject = isUrl ? "web URLs" : "local paths";
    if (nextHandler === HANDLER_EXTERNAL) {
        return isUrl
            ? "Set web URLs to open in the OS browser."
            : "Set local paths to reveal in the OS file manager.";
    }
    if (nextHandler === HANDLER_NONE) {
        return `Disabled opening ${subject}.`;
    }
    const matchingEntry = entries.find((entry) => entry.target === target) ?? null;
    const pluginOption =
        matchingEntry?.availablePlugins?.find((option) => option.handlerId === nextHandler) ?? null;
    if (pluginOption) {
        return `Set ${subject} to open with ${pluginOption.pluginName || pluginOption.pluginId}.`;
    }
    return `Updated handler for ${subject}.`;
}

/**
 * Returns true when `entry` matches the case-insensitive extension or plugin-name search query.
 * @param {FileHandlerPreference} entry Normalized `FileHandlerPreferenceDto`.
 * @param {string} normalizedQuery Trimmed lowercase search query.
 * @returns {boolean}
 */
function matchesFileHandlingQuery(entry, normalizedQuery) {
    if (normalizedQuery.length === 0) {
        return true;
    }
    if (String(entry.extension ?? "").toLowerCase().includes(normalizedQuery)) {
        return true;
    }
    const availablePlugins = Array.isArray(entry.availablePlugins) ? entry.availablePlugins : [];
    for (const pluginOption of availablePlugins) {
        const pluginName = String(pluginOption.pluginName ?? "").toLowerCase();
        const pluginId = String(pluginOption.pluginId ?? "").toLowerCase();
        if (pluginName.includes(normalizedQuery) || pluginId.includes(normalizedQuery)) {
            return true;
        }
    }
    return false;
}

/**
 * Renders filtered extension rows or a concise empty state inside `rowList`.
 * @param {HTMLElement} rowList Row container element.
 * @param {Array<FileHandlerPreference>} entries Alphabetically sorted file handler preference entries.
 * @param {string} query Current search input text.
 */
function renderFileHandlingRows(rowList, entries, query) {
    const documentObject = rowList.ownerDocument;
    const normalizedQuery = String(query ?? "").trim().toLowerCase();
    const fragment = documentObject.createDocumentFragment();
    let matchCount = 0;

    for (const entry of entries) {
        if (!matchesFileHandlingQuery(entry, normalizedQuery)) {
            continue;
        }
        fragment.appendChild(buildFileHandlingRow(documentObject, entry));
        matchCount += 1;
    }

    if (matchCount === 0) {
        rowList.replaceChildren(
            createEmptyState(documentObject, {
                className: "skit-empty-state-compact file-handling-empty",
                description:
                    entries.length === 0
                        ? "No configurable file extensions available."
                        : "No matching file extensions.",
                title: "",
            })
        );
        return;
    }

    rowList.replaceChildren(fragment);
}

/**
 * Resolves the active `<select>` value matching an entry's effective handler.
 * @param {{ availablePlugins?: Array<{ handlerId: string }>, effectiveHandler?: string }} entry Normalized handler preference entry.
 * @param {string} fallbackHandler Default handler token when no plugin matches.
 * @returns {string}
 */
function resolveEffectiveOptionValue(entry, fallbackHandler) {
    const candidate = String(entry.effectiveHandler ?? fallbackHandler);
    if (candidate === HANDLER_EXTERNAL || candidate === HANDLER_NONE) {
        return candidate;
    }
    const availablePlugins = Array.isArray(entry.availablePlugins) ? entry.availablePlugins : [];
    for (const pluginOption of availablePlugins) {
        if (pluginOption.handlerId === candidate) {
            return candidate;
        }
    }
    return fallbackHandler;
}

/**
 * Restores focus to a replaced File or Link handler `<select>` using `{ preventScroll: true }`.
 * @param {HTMLElement} linkRowList Link handler rows container.
 * @param {HTMLElement} rowList Extension handler rows container.
 * @param {{ action: string, keyAttr: "data-extension" | "data-target", keyValue: string } | null} capturedFocus Captured select descriptor.
 */
function restoreFocusedFileHandlingControl(linkRowList, rowList, capturedFocus) {
    if (capturedFocus === null) {
        return;
    }
    const host = capturedFocus.keyAttr === "data-target" ? linkRowList : rowList;
    const selector =
        capturedFocus.keyAttr === "data-target"
            ? LINK_HANDLER_SELECT_SELECTOR
            : HANDLER_SELECT_SELECTOR;
    if (typeof host.querySelectorAll !== "function") {
        return;
    }
    for (const candidate of host.querySelectorAll(selector)) {
        const element = /** @type {HTMLElement & { disabled?: boolean }} */ (candidate);
        if (
            !element.disabled &&
            element.getAttribute(capturedFocus.keyAttr) === capturedFocus.keyValue &&
            typeof element.focus === "function"
        ) {
            element.focus({ preventScroll: true });
            return;
        }
    }
}

/**
 * Sorts file handler preference entries alphabetically by extension.
 * @param {Array<FileHandlerPreference>} entries Raw preference list.
 * @returns {Array<FileHandlerPreference>}
 */
function sortFileHandlingEntries(entries) {
    return [...entries].sort((left, right) =>
        String(left.extension ?? "").localeCompare(String(right.extension ?? ""), undefined, {
            sensitivity: "base",
        })
    );
}

/**
 * Sorts link handler preference entries in canonical UI order (`url`, then `local_path`).
 * @param {Array<LinkHandlerPreference>} entries Raw link preference list.
 * @returns {Array<LinkHandlerPreference>}
 */
function sortLinkHandlingEntries(entries) {
    return [...entries]
        .filter((entry) => entry && (entry.target === "url" || entry.target === "local_path"))
        .sort((left, right) => {
            const leftIndex = LINK_TARGET_ORDER.indexOf(left.target);
            const rightIndex = LINK_TARGET_ORDER.indexOf(right.target);
            return leftIndex - rightIndex;
        });
}

/**
 * Shows or hides the external link handling section and renders its rows.
 * @param {HTMLElement} linkSection Outer link-handling section container.
 * @param {HTMLElement} linkRowList Row list element inside `linkSection`.
 * @param {Array<LinkHandlerPreference>} linkEntries Sorted link preference entries.
 */
function syncLinkHandlingSection(linkSection, linkRowList, linkEntries) {
    if (linkEntries.length === 0) {
        linkSection.hidden = true;
        linkRowList.replaceChildren();
        return;
    }
    linkSection.hidden = false;
    const documentObject = linkRowList.ownerDocument;
    const fragment = documentObject.createDocumentFragment();
    for (const entry of linkEntries) {
        fragment.appendChild(buildLinkHandlingRow(documentObject, entry));
    }
    linkRowList.replaceChildren(fragment);
}
