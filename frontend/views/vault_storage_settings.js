// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM `Vault & storage` settings view coordinating live vault watcher, excluded vault paths,
 * image tag storage, thumbnail cache limits, and disposable application caches inside
 * `Settings -> Vault & storage`.
 */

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

const MOUNT_STATE_BY_CONTAINER = new WeakMap();

/**
 * Creates the Settings `Vault & storage` dynamic sub-panels controller with transport mutations,
 * monotonic refresh guards, vault transition guards, and disposal guards.
 * @param {{
 *   elements: Record<string, any>,
 *   formatError: (error: unknown) => string,
 *   getVaultEpoch?: (() => number | null) | null,
 *   onNotify: (message: string, tone?: string) => void,
 *   onVaultExcludedPathsChanged?: (patterns: Array<string>) => void,
 *   state: Record<string, any>,
 * }} context Pane dependencies.
 * @returns {{ invalidateRefresh: () => void, refreshVaultStorage: () => Promise<void>, renderVaultStorage: () => void }}
 */
export function createSettingsVaultStorageController(context) {
    const {
        elements,
        formatError,
        getVaultEpoch = null,
        onNotify,
        onVaultExcludedPathsChanged,
        state,
    } = context;

    let cacheClearGeneration = 0;
    let refreshGeneration = 0;

    const invalidateRefresh = () => {
        refreshGeneration += 1;
    };

    const renderVaultStorage = () => {
        const container = elements.vaultStorageSettingsContainer ?? null;
        if (state.disposed || !container) {
            return;
        }
        renderVaultStorageSettings(container, {
            cacheClearingScope: state.cacheClearingScope ?? null,
            cacheError: state.cacheError ?? null,
            cacheStats: state.cacheStats ?? null,
            hasActiveVault: Boolean(state.hasActiveVault),
            imageTagStorageError: state.imageTagStorageError ?? null,
            imageTagStorageMode: normalizeImageTagStorageMode(state.imageTagStorageMode),
            imageTagStorageSaving: Boolean(state.imageTagStorageSaving),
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
            onSelectImageTagStorage: (nextMode) => {
                void handleSelectImageTagStorage(nextMode);
            },
            onToggleVaultWatch: (nextEnabled) => {
                void handleToggleVaultWatch(nextEnabled);
            },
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

    const refreshVaultStorage = async () => {
        if (state.disposed || !state.transport) {
            renderVaultStorage();
            return;
        }
        const canReadThumbStats = typeof state.transport.getThumbnailCacheStats === "function";
        const canReadCacheStats = typeof state.transport.getCacheStats === "function";
        if (!canReadThumbStats && !canReadCacheStats) {
            renderVaultStorage();
            return;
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
            const [nextThumbStats, nextCacheStats] = await Promise.all([
                canReadThumbStats
                    ? state.transport.getThumbnailCacheStats().catch(() => null)
                    : Promise.resolve(null),
                canReadCacheStats
                    ? state.transport.getCacheStats().catch(() => null)
                    : Promise.resolve(null),
            ]);
            if (isStaleRefresh()) {
                return;
            }
            if (nextThumbStats !== null) {
                state.thumbnailStats = nextThumbStats;
            }
            if (nextCacheStats !== null) {
                state.cacheStats = nextCacheStats;
            }
            renderVaultStorage();
        } catch (error) {
            if (!isStaleRefresh()) {
                onNotify(formatError(error), "error");
            }
        }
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
                renderVaultStorage();
            }
        };
        state.cacheClearingScope = scope;
        state.cacheError = null;
        renderVaultStorage();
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
            renderVaultStorage();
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
            renderVaultStorage();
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
        renderVaultStorage();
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
            renderVaultStorage();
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
            renderVaultStorage();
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
        renderVaultStorage();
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
            renderVaultStorage();
            onNotify("Saved thumbnail cache limits.", "info");
        } catch (error) {
            if (state.disposed) {
                return;
            }
            state.thumbnailLimitsSaving = false;
            state.thumbnailLimitsError = formatError(error);
            renderVaultStorage();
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
        renderVaultStorage();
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
            renderVaultStorage();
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
            renderVaultStorage();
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
        renderVaultStorage();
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
            renderVaultStorage();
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
            renderVaultStorage();
            onNotify(formatted, "error");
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
        renderVaultStorage();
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
            renderVaultStorage();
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
            renderVaultStorage();
            onNotify(formatted, "error");
        }
    };

    return { invalidateRefresh, refreshVaultStorage, renderVaultStorage };
}

/**
 * Renders the dynamic `Vault & storage` sub-panels (`Live vault watcher`, `Excluded vault paths`,
 * `Image tag storage`, `Thumbnails`, and `Application cache`) in place while preserving focus
 * and scroll state across updates.
 * @param {HTMLElement} container Target container (`#vault-storage-settings-container`).
 * @param {{
 *   cacheClearingScope?: "persistent" | "temp" | null,
 *   cacheError?: string | null,
 *   cacheStats?: CacheStats | null,
 *   hasActiveVault?: boolean,
 *   imageTagStorageError?: string | null,
 *   imageTagStorageMode?: "sidecar" | "embedded",
 *   imageTagStorageSaving?: boolean,
 *   onClearPersistentCache?: () => void,
 *   onClearTempCache?: () => void,
 *   onClearThumbnailCache?: () => void,
 *   onSaveThumbnailLimits?: (limits: { maxCacheMb: number, maxSourceFileMb: number }) => void,
 *   onSaveVaultExcludedPaths?: (patterns: Array<string>) => void,
 *   onSelectImageTagStorage?: (mode: "sidecar" | "embedded") => void,
 *   onToggleVaultWatch?: (enabled: boolean) => void,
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
 * }} [options] Snapshot state and callbacks.
 */
export function renderVaultStorageSettings(container, options = {}) {
    const documentObject = container.ownerDocument;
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
    const showMetadataGroup =
        showImageTagStorageSection || showThumbnailsSection || showCacheSection;

    const existing = MOUNT_STATE_BY_CONTAINER.get(container) ?? null;
    if (existing !== null && existing.exclusionsSection.element.parentNode === container) {
        preserveScrollPosition(container, () => {
            existing.currentOptions = options;
            existing.vaultWatcherSection.element.hidden = !showVaultWatcherSection;
            if (showVaultWatcherSection) {
                existing.vaultWatcherSection.sync(vaultWatcherSnapshot);
            }
            existing.exclusionsSection.element.hidden = !showExclusionsSection;
            if (showExclusionsSection) {
                existing.exclusionsSection.sync(exclusionSnapshot);
            }
            existing.metadataGroup.hidden = !showMetadataGroup;
            existing.imageTagStorageSection.element.hidden = !showImageTagStorageSection;
            if (showImageTagStorageSection) {
                existing.imageTagStorageSection.sync(imageTagStorageSnapshot);
            }
            existing.thumbnailsSection.element.hidden = !showThumbnailsSection;
            if (showThumbnailsSection) {
                existing.thumbnailsSection.sync(thumbnailSnapshot);
            }
            existing.cacheSection.element.hidden = !showCacheSection;
            if (showCacheSection) {
                existing.cacheSection.sync(cacheSnapshot);
            }
        });
        return;
    }

    const fragment = documentObject.createDocumentFragment();
    const mountState = {
        /** @type {ReturnType<typeof createCacheSettingsSection> | null} */
        cacheSection: null,
        currentOptions: options,
        /** @type {ReturnType<typeof createVaultExclusionsSection> | null} */
        exclusionsSection: null,
        /** @type {ReturnType<typeof createImageTagStorageSettingsSection> | null} */
        imageTagStorageSection: null,
        /** @type {HTMLElement | null} */
        metadataGroup: null,
        /** @type {ReturnType<typeof createThumbnailSettingsSection> | null} */
        thumbnailsSection: null,
        /** @type {ReturnType<typeof createVaultWatcherSettingsSection> | null} */
        vaultWatcherSection: null,
    };

    const vaultWatcherSection = createVaultWatcherSettingsSection(documentObject, {
        onToggle: (enabled) => {
            mountState.currentOptions?.onToggleVaultWatch?.(enabled);
        },
    });
    vaultWatcherSection.element.hidden = !showVaultWatcherSection;
    fragment.appendChild(vaultWatcherSection.element);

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

    const metadataGroup = documentObject.createElement("div");
    metadataGroup.className = "vault-storage-group-block";
    metadataGroup.setAttribute("data-section", "metadata-and-caches");
    metadataGroup.hidden = !showMetadataGroup;

    const metadataHeading = documentObject.createElement("h3");
    metadataHeading.className = "vault-storage-group-heading";
    metadataHeading.textContent = "Metadata & caches";
    metadataGroup.appendChild(metadataHeading);

    const imageTagStorageSection = createImageTagStorageSettingsSection(documentObject, {
        onSelectMode: (mode) => {
            mountState.currentOptions?.onSelectImageTagStorage?.(mode);
        },
    });
    imageTagStorageSection.element.hidden = !showImageTagStorageSection;
    metadataGroup.appendChild(imageTagStorageSection.element);

    const thumbnailsSection = createThumbnailSettingsSection(documentObject, {
        onClearCache: () => {
            mountState.currentOptions?.onClearThumbnailCache?.();
        },
        onSaveLimits: (limits) => {
            mountState.currentOptions?.onSaveThumbnailLimits?.(limits);
        },
    });
    thumbnailsSection.element.hidden = !showThumbnailsSection;
    metadataGroup.appendChild(thumbnailsSection.element);

    const cacheSection = createCacheSettingsSection(documentObject, {
        onClearPersistentCache: () => {
            mountState.currentOptions?.onClearPersistentCache?.();
        },
        onClearTempCache: () => {
            mountState.currentOptions?.onClearTempCache?.();
        },
    });
    cacheSection.element.hidden = !showCacheSection;
    metadataGroup.appendChild(cacheSection.element);

    fragment.appendChild(metadataGroup);

    mountState.cacheSection = cacheSection;
    mountState.exclusionsSection = exclusionsSection;
    mountState.imageTagStorageSection = imageTagStorageSection;
    mountState.metadataGroup = metadataGroup;
    mountState.thumbnailsSection = thumbnailsSection;
    mountState.vaultWatcherSection = vaultWatcherSection;

    if (showVaultWatcherSection) {
        vaultWatcherSection.sync(vaultWatcherSnapshot);
    }
    if (showExclusionsSection) {
        exclusionsSection.sync(exclusionSnapshot);
    }
    if (showImageTagStorageSection) {
        imageTagStorageSection.sync(imageTagStorageSnapshot);
    }
    if (showThumbnailsSection) {
        thumbnailsSection.sync(thumbnailSnapshot);
    }
    if (showCacheSection) {
        cacheSection.sync(cacheSnapshot);
    }

    preserveScrollPosition(container, () => {
        container.replaceChildren(fragment);
    });
    MOUNT_STATE_BY_CONTAINER.set(container, mountState);
}
