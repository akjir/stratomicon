// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Single-window `app-gallery:gallery` Tile Window workspace controller orchestrating unified vault
 * image and video indexing, memoized filtering/sorting, closed-window memory reclamation,
 * Left/Right persistent `WindowShell` drawers, multi-select XMP tagging & batch CRUD, full grid
 * keyboard navigation, binary & streaming import, and authoritative Shell file-handler routing.
 */

import {
    copyOrCutGalleryImage,
    handleExternalOsDrop,
    importBrowserImageFiles,
    importViaNativePickerIfAvailable,
    pasteIntoGallery,
    runBatchMediaMutationAction,
    runImageMutationAction,
} from "./gallery_actions.js";
import {
    buildGalleryMediaContextMenu,
    buildGallerySurfaceContextMenu,
    openGalleryContextMenu,
} from "./gallery_context_menu.js";
import { renderDetailsDrawer, renderFoldersAndFiltersDrawer } from "./gallery_drawers.js";
import { createGalleryGridSurface } from "./gallery_grid_surface.js";
import {
    GALLERY_GRID_SIZES,
    GALLERY_MEDIA_TYPE_FILTERS,
    IMAGE_SORT_MODES,
    buildNomMediaBlockSnippet,
    collectVaultMediaFiles,
    extractClipboardMediaFiles,
    filterAndSortMedia,
    getMediaKind,
    isEditableEventTarget,
    isMediaRelativePath,
    normalizeGalleryPreferences,
    splitStemExtension,
} from "./gallery_model.js";
import { clearGalleryThumbnailCache } from "./gallery_source_loader.js";
import { buildTagCountsFromMap, normalizeTagKey } from "./gallery_tags_model.js";

const EVENT_REFRESH_DEBOUNCE_MS = 120;
const GALLERY_GRID_SIZE_SET = new Set(GALLERY_GRID_SIZES);
const GALLERY_MEDIA_TYPE_SET = new Set(GALLERY_MEDIA_TYPE_FILTERS);
const HIDDEN_TILE_TRIM_DELAY_MS = 15_000;
const MEDIA_URL_POOL_MAX_ENTRIES = 32;
const POOL_MAX_CONCURRENT = 4;
const POOL_MAX_ENTRIES = 96;
const SEARCH_DEBOUNCE_MS = 120;

/**
 * @typedef {{
 *   allMediaRef: Array<VaultFileEntry>,
 *   folder: string | null,
 *   format: string | null,
 *   items: Array<VaultFileEntry>,
 *   mediaType: "all" | "images" | "videos",
 *   query: string,
 *   selectedTagsKey: string,
 *   sort: GalleryWindowRuntime["sortMode"],
 *   tagsRevision: number,
 *   untaggedOnly: boolean,
 * }} FilteredMediaCache
 */

/**
 * @typedef {{
 *   activeFolder: string | null,
 *   activeFormat: string | null,
 *   container: HTMLElement,
 *   detailsDrawerContainer: HTMLElement | null,
 *   fileInput: HTMLInputElement,
 *   filteredCache: FilteredMediaCache | null,
 *   foldersDrawerContainer: HTMLElement | null,
 *   gridSize: "small" | "medium" | "large",
 *   isSavingTags: boolean,
 *   isTileHidden: boolean,
 *   lastFilteredCount: number,
 *   lastFilteredPaths: Array<string>,
 *   lastRenderedHeaderToolbarState: boolean | null,
 *   mediaType: "all" | "images" | "videos",
 *   mediaUrlPool: Readonly<PluginMediaUrlPool> | null,
 *   scope: {
 *     add: (disposer: (() => void) | null | undefined) => () => void,
 *     dispose: () => void,
 *     on: (target: EventTarget | null | undefined, eventType: string, listener: (event: any) => void) => () => void,
 *     signal: AbortSignal | null,
 *   },
 *   searchDebounceTimerId: ReturnType<typeof setTimeout> | null,
 *   searchQuery: string,
 *   selectedPath: string | null,
 *   selectedPaths: Set<string>,
 *   selectedTags: Array<string>,
 *   selectionState: UiSelectionState,
 *   showCardInfo: boolean,
 *   showToolbar: boolean,
 *   sortMode: "name_asc" | "name_desc" | "modified_desc" | "size_desc",
 *   surface: ReturnType<typeof createGalleryGridSurface> | null,
 *   thumbnailPool: Readonly<PluginThumbnailPool> | null,
 *   toolbarToggleButton: HTMLButtonElement | null,
 *   untaggedOnly: boolean,
 *   userOverrodeGridSize: boolean,
 *   windowId: string,
 *   windowShell: WindowShellApi,
 * }} GalleryWindowRuntime
 */

/**
 * Creates the single-window unified Media Gallery workspace controller for `app-gallery:gallery`.
 * @param {{
 *   context: ShellPluginContext,
 *   documentObject: Document,
 *   eventRefreshDebounceMs?: number,
 *   getPreferences: () => import("./gallery_model.js").GalleryPreferences,
 *   globalObject: StratomiconGlobalObject,
 *   hiddenTileTrimDelayMs?: number,
 *   onStateChanged: () => void,
 *   onUpdatePreference?: (key: string, value: boolean | string) => Promise<void> | void,
 *   searchDebounceMs?: number,
 * }} options Controller dependencies.
 */
export function createGalleryWorkspaceController(options) {
    const {
        context,
        documentObject,
        getPreferences,
        globalObject,
        onStateChanged,
        onUpdatePreference,
    } = options;
    const eventRefreshDebounceMs =
        typeof options.eventRefreshDebounceMs === "number" &&
        Number.isFinite(options.eventRefreshDebounceMs) &&
        options.eventRefreshDebounceMs >= 0
            ? options.eventRefreshDebounceMs
            : EVENT_REFRESH_DEBOUNCE_MS;
    const searchDebounceMs =
        typeof options.searchDebounceMs === "number" &&
        Number.isFinite(options.searchDebounceMs) &&
        options.searchDebounceMs >= 0
            ? options.searchDebounceMs
            : SEARCH_DEBOUNCE_MS;
    const hiddenTileTrimDelayMs =
        typeof options.hiddenTileTrimDelayMs === "number" &&
        Number.isFinite(options.hiddenTileTrimDelayMs) &&
        options.hiddenTileTrimDelayMs >= 0
            ? options.hiddenTileTrimDelayMs
            : HIDDEN_TILE_TRIM_DELAY_MS;
    const shell = context.shell;
    const transport = context.transport;
    const filesApi = context.files;
    const selectionApi = context.ui?.selection ?? null;

    /** @type {Map<string, GalleryWindowRuntime>} */
    const openWindows = new Map();
    /** @type {Map<string, Record<string, unknown>>} */
    const savedWindowStates = new Map();
    /** @type {Map<string, { naturalHeight: number, naturalWidth: number }>} */
    const dimensionsByPath = new Map();
    /** @type {Map<string, number>} */
    const cacheBustByPath = new Map();
    /** @type {Array<VaultFileEntry>} */
    let allMedia = [];
    /** @type {Map<string, VaultFileEntry>} */
    const mediaByPath = new Map();
    /** @type {Array<VaultTagCount>} */
    let allTagCounts = [];
    let allVaultPaths = new Set();
    /** @type {Map<string, VaultFileTagDetail>} */
    const tagsByPath = new Map();
    let cacheBustSequence = 0;
    let disposed = false;
    let globalCacheBustToken = 0;
    let loadGeneration = 0;
    let needsCacheBustOnNextOpen = false;
    let tagsRevision = 0;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let eventRefreshTimerId = null;

    const getFilteredMedia = (pane) => {
        const selectedTagsKey = pane.selectedTags.join("\u0000");
        const cached = pane.filteredCache;
        if (
            cached !== null &&
            cached.allMediaRef === allMedia &&
            cached.tagsRevision === tagsRevision &&
            cached.folder === pane.activeFolder &&
            cached.format === pane.activeFormat &&
            cached.mediaType === pane.mediaType &&
            cached.query === pane.searchQuery &&
            cached.selectedTagsKey === selectedTagsKey &&
            cached.sort === pane.sortMode &&
            cached.untaggedOnly === pane.untaggedOnly
        ) {
            return cached.items;
        }
        const items = filterAndSortMedia(allMedia, {
            folder: pane.activeFolder,
            format: pane.activeFormat,
            mediaType: pane.mediaType,
            query: pane.searchQuery,
            selectedTags: pane.selectedTags,
            sort: pane.sortMode,
            tagsByPath,
            untaggedOnly: pane.untaggedOnly,
        });
        pane.filteredCache = {
            allMediaRef: allMedia,
            folder: pane.activeFolder,
            format: pane.activeFormat,
            items,
            mediaType: pane.mediaType,
            query: pane.searchQuery,
            selectedTagsKey,
            sort: pane.sortMode,
            tagsRevision,
            untaggedOnly: pane.untaggedOnly,
        };
        return items;
    };

    const getSelectedEntriesOrdered = (pane) => {
        /** @type {Array<VaultFileEntry>} */
        const ordered = [];
        const seen = new Set();
        for (const path of pane.lastFilteredPaths) {
            if (pane.selectedPaths.has(path)) {
                const entry = mediaByPath.get(path);
                if (entry) {
                    ordered.push(entry);
                    seen.add(path);
                }
            }
        }
        for (const path of pane.selectedPaths) {
            if (seen.has(path)) {
                continue;
            }
            const entry = mediaByPath.get(path);
            if (entry) {
                ordered.push(entry);
                seen.add(path);
            }
        }
        if (ordered.length === 0 && pane.selectedPath !== null) {
            const primary = mediaByPath.get(pane.selectedPath);
            if (primary) {
                ordered.push(primary);
            }
        }
        return ordered;
    };

    const syncSelectionStateMirror = (pane) => {
        pane.selectionState.selectedIds = pane.selectedPaths;
        pane.selectionState.cursorId = pane.selectedPath;
        if (
            pane.selectionState.anchorId !== null &&
            !allVaultPaths.has(pane.selectionState.anchorId) &&
            !pane.selectedPaths.has(pane.selectionState.anchorId)
        ) {
            pane.selectionState.anchorId = pane.selectedPath;
        } else if (pane.selectionState.anchorId === null && pane.selectedPath !== null) {
            pane.selectionState.anchorId = pane.selectedPath;
        }
    };

    const canPasteIntoGallery = () => {
        const clipInfo = shell.clipboard?.getInfo?.() ?? null;
        return Boolean(
            clipInfo?.hasContent &&
                Array.isArray(clipInfo.types) &&
                (clipInfo.types.includes("stratomicon/vault-files") ||
                    clipInfo.types.includes("stratomicon/system-fs-entries"))
        );
    };

    const copyEntryNomBlock = (entry) => {
        const isVideo = getMediaKind(entry.relativePath) === "video";
        void shell
            .copyText(
                buildNomMediaBlockSnippet(
                    entry.relativePath,
                    splitStemExtension(entry.fileName).stem
                )
            )
            .then((copied) => {
                if (copied && !disposed) {
                    shell.notify(
                        isVideo ? "Copied .nom video block." : "Copied .nom image block.",
                        "info"
                    );
                }
            });
    };

    const copyEntryPath = (entry) => {
        void shell.copyText(entry.relativePath).then((copied) => {
            if (copied && !disposed) {
                shell.notify("Copied file path.", "info");
            }
        });
    };

    const copyMultipleEntryPaths = (entries) => {
        const pathsText = entries.map((entry) => entry.relativePath).join("\n");
        if (pathsText.length === 0) {
            return;
        }
        void shell.copyText(pathsText).then((copied) => {
            if (copied && !disposed) {
                shell.notify(`Copied ${entries.length} file paths.`, "info");
            }
        });
    };

    const openEntryExternally = (entry) => {
        void transport?.openFileExternally?.(entry.relativePath).catch((error) => {
            void context.log?.warn?.("gallery.file_action_failed", {
                action: "open_external",
                code: String(error?.code ?? "unknown"),
            });
            shell.notify(
                typeof error?.message === "string"
                    ? error.message
                    : "Could not open file externally.",
                "warn"
            );
        });
    };

    const revealEntryInExplorer = (entry) => {
        void transport?.revealFileInExplorer?.(entry.relativePath).catch((error) => {
            void context.log?.warn?.("gallery.file_action_failed", {
                action: "reveal_explorer",
                code: String(error?.code ?? "unknown"),
            });
            shell.notify(
                typeof error?.message === "string"
                    ? error.message
                    : "Could not reveal file in explorer.",
                "warn"
            );
        });
    };

    const openDetailsDrawerForPane = (pane, focusSelector = null) => {
        pane.windowShell.setDrawerOpen?.("right", true);
        pane.windowShell.activateDrawerView?.("right", "details");
        syncDetailsDrawer(pane);
        if (focusSelector && pane.detailsDrawerContainer !== null) {
            const targetInput = /** @type {HTMLElement | null} */ (
                pane.detailsDrawerContainer.querySelector?.(focusSelector) ?? null
            );
            targetInput?.focus?.();
        }
    };

    const clearEventRefreshTimer = () => {
        if (eventRefreshTimerId !== null) {
            clearTimeout(eventRefreshTimerId);
            eventRefreshTimerId = null;
        }
    };

    const clearPaneSearchTimer = (pane) => {
        if (pane.searchDebounceTimerId !== null) {
            clearTimeout(pane.searchDebounceTimerId);
            pane.searchDebounceTimerId = null;
        }
    };

    const reclaimClosedWorkspaceData = () => {
        loadGeneration += 1;
        clearEventRefreshTimer();
        allMedia = [];
        mediaByPath.clear();
        allTagCounts = [];
        allVaultPaths = new Set();
        tagsByPath.clear();
        tagsRevision += 1;
        dimensionsByPath.clear();
        cacheBustByPath.clear();
    };

    const openMediaViaShell = (pane, relativePath, newWindow = false) => {
        if (typeof relativePath !== "string" || relativePath.length === 0) {
            return;
        }
        const filteredPaths = getFilteredMedia(pane).map((entry) => entry.relativePath);
        void shell.openVaultFile(relativePath, {
            newWindow: Boolean(newWindow),
            siblings: filteredPaths.includes(relativePath)
                ? filteredPaths
                : allMedia.map((entry) => entry.relativePath),
        });
    };

    const resolveCacheBustToken = (relativePath) => {
        const perPath = cacheBustByPath.get(relativePath) ?? 0;
        const effective = Math.max(perPath, globalCacheBustToken);
        return effective > 0 ? effective : null;
    };

    const refreshVaultImages = async (refreshOptions = {}) => {
        if (disposed || typeof transport?.listVaultFiles !== "function") {
            return;
        }
        if (openWindows.size === 0) {
            if (refreshOptions?.bustCache) {
                needsCacheBustOnNextOpen = true;
            }
            return;
        }
        clearEventRefreshTimer();
        if (refreshOptions?.bustCache || needsCacheBustOnNextOpen) {
            needsCacheBustOnNextOpen = false;
            cacheBustSequence += 1;
            globalCacheBustToken = cacheBustSequence;
            dimensionsByPath.clear();
            clearGalleryThumbnailCache();
            for (const pane of openWindows.values()) {
                pane.mediaUrlPool?.trimMemory();
                pane.thumbnailPool?.trimMemory();
            }
        }
        loadGeneration += 1;
        const currentGeneration = loadGeneration;
        const capturedEpoch = shell.getVaultEpoch?.() ?? null;
        const startedAtMs = readMonotonicMs(globalObject);
        try {
            const [vaultFiles, tagsListing] = await Promise.all([
                transport.listVaultFiles(),
                typeof filesApi?.listVaultFileTags === "function"
                    ? filesApi.listVaultFileTags({ includeUntagged: true }).catch(() => null)
                    : Promise.resolve(null),
            ]);
            if (
                disposed ||
                openWindows.size === 0 ||
                currentGeneration !== loadGeneration ||
                (capturedEpoch !== null && (shell.getVaultEpoch?.() ?? null) !== capturedEpoch)
            ) {
                return;
            }
            allVaultPaths = new Set(vaultFiles.map((entry) => entry.relativePath));
            allMedia = collectVaultMediaFiles(vaultFiles);
            mediaByPath.clear();
            const liveMediaPaths = new Set();
            for (const entry of allMedia) {
                mediaByPath.set(entry.relativePath, entry);
                liveMediaPaths.add(entry.relativePath);
            }
            pruneMapKeysNotInSet(dimensionsByPath, liveMediaPaths);
            pruneMapKeysNotInSet(cacheBustByPath, liveMediaPaths);

            if (tagsListing && Array.isArray(tagsListing.files)) {
                tagsByPath.clear();
                for (const item of tagsListing.files) {
                    if (
                        item &&
                        typeof item.relativePath === "string" &&
                        liveMediaPaths.has(item.relativePath)
                    ) {
                        tagsByPath.set(item.relativePath, {
                            relativePath: item.relativePath,
                            sidecarPath: item.sidecarPath ?? null,
                            source: item.source ?? "none",
                            tags: Array.isArray(item.tags) ? [...item.tags] : [],
                        });
                    }
                }
                allTagCounts = buildTagCountsFromMap(tagsByPath);
                tagsRevision += 1;
            } else if (pruneMapKeysNotInSet(tagsByPath, liveMediaPaths)) {
                allTagCounts = buildTagCountsFromMap(tagsByPath);
                tagsRevision += 1;
            }
            for (const pane of openWindows.values()) {
                for (const selected of [...pane.selectedPaths]) {
                    if (!allVaultPaths.has(selected)) {
                        pane.selectedPaths.delete(selected);
                    }
                }
                if (pane.selectedPath !== null && !allVaultPaths.has(pane.selectedPath)) {
                    pane.selectedPath = null;
                }
                syncSelectionStateMirror(pane);
                syncWindowView(pane, { preserveScrollTop: true });
            }
            emitGalleryTrace(context.log, "gallery.refresh", {
                duration_ms: Math.max(0, Math.round(readMonotonicMs(globalObject) - startedAtMs)),
                item_count: allMedia.length,
                tag_count: allTagCounts.length,
            });
        } catch (error) {
            if (!disposed) {
                void Promise.resolve(
                    context.log?.warn?.(
                        "gallery.list_failed",
                        { code: extractSafeErrorCode(error) },
                        "Could not refresh gallery vault media list."
                    )
                ).catch(() => {});
            }
        }
    };

    const scheduleVaultRefresh = () => {
        if (disposed || openWindows.size === 0) {
            return;
        }
        clearEventRefreshTimer();
        eventRefreshTimerId = setTimeout(() => {
            eventRefreshTimerId = null;
            if (!disposed && openWindows.size > 0) {
                void refreshVaultImages();
            }
        }, eventRefreshDebounceMs);
    };

    const actionDeps = {
        dimensionsByPath,
        filesApi,
        getAllVaultPaths: () => allVaultPaths,
        getPreferences,
        isDisposed: () => disposed,
        isPaneOpen: (windowId) => openWindows.has(windowId),
        log: context.log ?? null,
        onOpenVaultImage: openMediaViaShell,
        onStateChanged,
        refreshVaultImages,
        shell,
        syncWindowView: (pane) => syncWindowView(pane, { preserveScrollTop: true }),
        transport,
    };

    const updateSingleMediaTags = async (pane, entry, nextTags) => {
        if (
            disposed ||
            pane.isSavingTags ||
            !filesApi ||
            typeof filesApi.setVaultFileTags !== "function"
        ) {
            return;
        }
        const capturedEpoch = shell.getVaultEpoch?.() ?? null;
        pane.isSavingTags = true;
        syncDetailsDrawer(pane);
        try {
            const updated = await filesApi.setVaultFileTags(entry.relativePath, nextTags);
            if (
                disposed ||
                !openWindows.has(pane.windowId) ||
                (capturedEpoch !== null && (shell.getVaultEpoch?.() ?? null) !== capturedEpoch)
            ) {
                return;
            }
            pane.isSavingTags = false;
            applyTagDetailUpdate(updated);
        } catch (error) {
            if (
                disposed ||
                !openWindows.has(pane.windowId) ||
                (capturedEpoch !== null && (shell.getVaultEpoch?.() ?? null) !== capturedEpoch)
            ) {
                return;
            }
            pane.isSavingTags = false;
            syncDetailsDrawer(pane);
            void context.log?.warn?.("gallery.tag_save_failed", {
                code: String(error?.code ?? "unknown"),
                mode: "single",
            });
            shell.notify(
                typeof error?.message === "string" && error.message.length > 0
                    ? error.message
                    : "Could not save media tags.",
                "error"
            );
        }
    };

    const batchUpdateSelectedMediaTags = async (pane, paths, addTags, removeTags) => {
        if (
            disposed ||
            pane.isSavingTags ||
            paths.length === 0 ||
            !filesApi ||
            typeof filesApi.batchUpdateVaultFileTags !== "function"
        ) {
            return;
        }
        const capturedEpoch = shell.getVaultEpoch?.() ?? null;
        const startedAtMs = readMonotonicMs(globalObject);
        pane.isSavingTags = true;
        syncDetailsDrawer(pane);
        try {
            const result = await filesApi.batchUpdateVaultFileTags(paths, addTags, removeTags);
            if (
                disposed ||
                !openWindows.has(pane.windowId) ||
                (capturedEpoch !== null && (shell.getVaultEpoch?.() ?? null) !== capturedEpoch)
            ) {
                return;
            }
            pane.isSavingTags = false;
            const updatedPaths = [];
            for (const item of result?.updated ?? []) {
                if (item && typeof item.relativePath === "string") {
                    tagsByPath.set(item.relativePath, {
                        relativePath: item.relativePath,
                        sidecarPath: item.sidecarPath ?? null,
                        source: item.source ?? "none",
                        tags: Array.isArray(item.tags) ? [...item.tags] : [],
                    });
                    updatedPaths.push(item.relativePath);
                }
            }
            tagsRevision += 1;
            allTagCounts = buildTagCountsFromMap(tagsByPath);
            for (const openPane of openWindows.values()) {
                syncTagsAcrossPane(openPane, updatedPaths);
            }
            const failedCount = Array.isArray(result?.failed) ? result.failed.length : 0;
            const updatedCount = Array.isArray(result?.updated) ? result.updated.length : 0;
            emitGalleryTrace(context.log, "gallery.batch_tag", {
                duration_ms: Math.max(0, Math.round(readMonotonicMs(globalObject) - startedAtMs)),
                failed_count: failedCount,
                item_count: paths.length,
                updated_count: updatedCount,
            });
            if (failedCount > 0) {
                shell.notify(
                    `Updated tags on ${updatedCount} item(s); ${failedCount} failed.`,
                    "warn"
                );
            } else if (updatedCount > 0) {
                shell.notify(`Updated tags on ${updatedCount} item(s).`, "success");
            }
        } catch (error) {
            if (
                disposed ||
                !openWindows.has(pane.windowId) ||
                (capturedEpoch !== null && (shell.getVaultEpoch?.() ?? null) !== capturedEpoch)
            ) {
                return;
            }
            pane.isSavingTags = false;
            syncDetailsDrawer(pane);
            void context.log?.warn?.("gallery.tag_save_failed", {
                code: String(error?.code ?? "unknown"),
                mode: "batch",
            });
            shell.notify(
                typeof error?.message === "string" && error.message.length > 0
                    ? error.message
                    : "Could not batch-update media tags.",
                "error"
            );
        }
    };

    const syncTagsAcrossPane = (pane, changedPaths = null) => {
        if (disposed || !openWindows.has(pane.windowId)) {
            return;
        }
        const nextFiltered = getFilteredMedia(pane);
        const nextPaths = nextFiltered.map((item) => item.relativePath);
        const visibilityChanged =
            nextPaths.length !== pane.lastFilteredPaths.length ||
            nextPaths.some((path, index) => path !== pane.lastFilteredPaths[index]);
        if (visibilityChanged) {
            syncWindowView(pane, { preserveScrollTop: true });
            return;
        }
        syncFoldersDrawer(pane);
        syncDetailsDrawer(pane);
        pane.surface?.syncTagPills(changedPaths);
    };

    const applyTagDetailUpdate = (detail) => {
        if (
            !detail ||
            typeof detail.relativePath !== "string" ||
            !isMediaRelativePath(detail.relativePath)
        ) {
            return;
        }
        tagsByPath.set(detail.relativePath, {
            relativePath: detail.relativePath,
            sidecarPath: detail.sidecarPath ?? null,
            source: detail.source ?? "none",
            tags: Array.isArray(detail.tags) ? [...detail.tags] : [],
        });
        tagsRevision += 1;
        allTagCounts = buildTagCountsFromMap(tagsByPath);
        for (const pane of openWindows.values()) {
            syncTagsAcrossPane(pane, [detail.relativePath]);
        }
    };

    const syncDetailsDrawer = (pane) => {
        if (pane.detailsDrawerContainer === null) {
            return;
        }
        const selectedEntry =
            pane.selectedPath !== null ? (mediaByPath.get(pane.selectedPath) ?? null) : null;
        const selectedList = [...pane.selectedPaths];
        const canPaste = canPasteIntoGallery();
        renderDetailsDrawer({
            allTagCounts,
            canPaste,
            components: context.ui?.components ?? null,
            container: pane.detailsDrawerContainer,
            dimensionsByPath,
            documentObject,
            isSavingTags: pane.isSavingTags,
            onBatchCopy: () => {
                void copyOrCutGalleryImage(actionDeps, getSelectedEntriesOrdered(pane), "copy");
            },
            onBatchCut: () => {
                void copyOrCutGalleryImage(actionDeps, getSelectedEntriesOrdered(pane), "cut");
            },
            onBatchDelete: () => {
                void runBatchMediaMutationAction(
                    actionDeps,
                    pane,
                    "delete",
                    getSelectedEntriesOrdered(pane)
                );
            },
            onBatchMove: () => {
                void runBatchMediaMutationAction(
                    actionDeps,
                    pane,
                    "move",
                    getSelectedEntriesOrdered(pane)
                );
            },
            onBatchUpdateTags:
                typeof filesApi?.batchUpdateVaultFileTags === "function"
                    ? (paths, addTags, removeTags) => {
                          void batchUpdateSelectedMediaTags(pane, paths, addTags, removeTags);
                      }
                    : undefined,
            onChangeTags:
                typeof filesApi?.setVaultFileTags === "function"
                    ? (entry, nextTags) => {
                          void updateSingleMediaTags(pane, entry, nextTags);
                      }
                    : undefined,
            onClearMultiSelect: () => clearMultiSelect(pane),
            onCopy: (entry) => void copyOrCutGalleryImage(actionDeps, entry, "copy"),
            onCopyNomBlock: copyEntryNomBlock,
            onCopyPath: copyEntryPath,
            onCut: (entry) => void copyOrCutGalleryImage(actionDeps, entry, "cut"),
            onDelete: (entry) => void runImageMutationAction(actionDeps, pane, "delete", entry),
            onMove: (entry) => void runImageMutationAction(actionDeps, pane, "move", entry),
            onOpenExternally: openEntryExternally,
            onOpenImage: (entry, newWindow) => {
                openMediaViaShell(pane, entry.relativePath, newWindow);
            },
            onPaste: () => void pasteIntoGallery(actionDeps, pane),
            onRename: (entry) => void runImageMutationAction(actionDeps, pane, "rename", entry),
            onRevealInExplorer: revealEntryInExplorer,
            selectedEntry,
            selectedPaths: selectedList,
            tagsByPath,
        });
    };

    const syncFoldersDrawer = (pane) => {
        if (pane.foldersDrawerContainer === null) {
            return;
        }
        renderFoldersAndFiltersDrawer({
            activeFolder: pane.activeFolder,
            activeFormat: pane.activeFormat,
            allImages: allMedia,
            allTagCounts,
            components: context.ui?.components ?? null,
            container: pane.foldersDrawerContainer,
            documentObject,
            onClearTags: () => {
                pane.selectedTags = [];
                pane.untaggedOnly = false;
                syncWindowView(pane, { preserveScrollTop: false });
                onStateChanged();
            },
            onSearchChange: (nextQuery) => {
                pane.searchQuery = nextQuery;
                clearPaneSearchTimer(pane);
                pane.searchDebounceTimerId = setTimeout(() => {
                    pane.searchDebounceTimerId = null;
                    if (!disposed && openWindows.has(pane.windowId)) {
                        syncWindowView(pane, { preserveScrollTop: false });
                        onStateChanged();
                    }
                }, searchDebounceMs);
            },
            onSelectFolder: (folder) => {
                pane.activeFolder = folder;
                syncWindowView(pane, { preserveScrollTop: false });
                onStateChanged();
            },
            onSelectFormat: (format) => {
                pane.activeFormat = format;
                syncWindowView(pane, { preserveScrollTop: false });
                onStateChanged();
            },
            onToggleTag: (tagKey) => {
                const normalizedKey = normalizeTagKey(tagKey);
                if (normalizedKey.length === 0) {
                    return;
                }
                pane.untaggedOnly = false;
                if (pane.selectedTags.includes(normalizedKey)) {
                    pane.selectedTags = pane.selectedTags.filter((item) => item !== normalizedKey);
                } else {
                    pane.selectedTags = [...pane.selectedTags, normalizedKey];
                }
                syncWindowView(pane, { preserveScrollTop: false });
                onStateChanged();
            },
            onToggleUntagged: () => {
                pane.untaggedOnly = !pane.untaggedOnly;
                if (pane.untaggedOnly) {
                    pane.selectedTags = [];
                }
                syncWindowView(pane, { preserveScrollTop: false });
                onStateChanged();
            },
            searchQuery: pane.searchQuery,
            selectedTags: pane.selectedTags,
            tagsByPath,
            untaggedOnly: pane.untaggedOnly,
        });
    };

    const syncWindowHeader = (pane, filteredItems) => {
        const filteredCount = filteredItems.length;
        pane.lastFilteredCount = filteredCount;
        pane.windowShell.setTitle("Gallery");
        pane.windowShell.setSubtitle(
            pane.activeFolder === null
                ? null
                : pane.activeFolder.length > 0
                  ? pane.activeFolder
                  : "Vault root"
        );
        pane.windowShell.setHeaderBadge(
            pane.showToolbar ? formatHeaderMediaCount(filteredItems, pane.mediaType) : null,
            "neutral"
        );
        if (
            pane.toolbarToggleButton !== null &&
            pane.lastRenderedHeaderToolbarState !== pane.showToolbar
        ) {
            syncToolbarHeaderActionButton(pane.toolbarToggleButton, shell, pane.showToolbar);
            pane.lastRenderedHeaderToolbarState = pane.showToolbar;
        }
    };

    const persistPanePreference = (key, value) => {
        if (typeof onUpdatePreference !== "function") {
            return;
        }
        void Promise.resolve(onUpdatePreference(key, value)).catch((error) => {
            if (!disposed) {
                void Promise.resolve(
                    context.log?.warn?.(
                        "gallery.preference_save_failed",
                        { code: extractSafeErrorCode(error), key },
                        "Could not save gallery preference."
                    )
                ).catch(() => {});
            }
        });
    };

    const applyPaneDisplayState = (pane) => {
        pane.surface?.syncDisplayState({
            gridSize: pane.gridSize,
            mediaType: pane.mediaType,
            showCardInfo: pane.showCardInfo,
            showToolbar: pane.showToolbar,
            sortMode: pane.sortMode,
        });
        syncWindowHeader(pane, getFilteredMedia(pane));
    };

    const togglePaneCardInfo = (pane) => {
        pane.showCardInfo = !pane.showCardInfo;
        applyPaneDisplayState(pane);
        onStateChanged();
        persistPanePreference("show_card_info", pane.showCardInfo);
    };

    const togglePaneToolbar = (pane) => {
        pane.showToolbar = !pane.showToolbar;
        applyPaneDisplayState(pane);
        onStateChanged();
        persistPanePreference("show_toolbar", pane.showToolbar);
    };

    const clearAllSelection = (pane) => {
        if (selectionApi !== null) {
            selectionApi.clearSelection(pane.selectionState, { keepCursor: false });
        } else {
            pane.selectedPaths.clear();
            pane.selectionState.anchorId = null;
            pane.selectionState.cursorId = null;
        }
        pane.selectedPath = null;
        pane.surface?.syncSelectionUi();
        syncDetailsDrawer(pane);
        onStateChanged();
    };

    const clearMultiSelect = (pane) => {
        if (selectionApi !== null) {
            selectionApi.clearSelection(pane.selectionState, { keepCursor: true });
        } else {
            pane.selectedPaths.clear();
        }
        if (pane.selectedPath !== null) {
            pane.selectedPaths.add(pane.selectedPath);
            pane.selectionState.anchorId = pane.selectedPath;
            pane.selectionState.cursorId = pane.selectedPath;
        }
        pane.surface?.syncSelectionUi();
        syncDetailsDrawer(pane);
    };

    const selectCardForContextMenu = (pane, cardElement, relativePath) => {
        if (pane.selectedPaths.size > 1 && pane.selectedPaths.has(relativePath)) {
            pane.selectedPath = relativePath;
            pane.selectionState.cursorId = relativePath;
            pane.surface?.syncSelectionUi();
            syncDetailsDrawer(pane);
            return getSelectedEntriesOrdered(pane);
        }
        selectGalleryCard(pane, cardElement, relativePath, { range: false, toggle: false });
        return getSelectedEntriesOrdered(pane);
    };

    const triggerPaneImport = (pane) => {
        void importViaNativePickerIfAvailable(actionDeps, pane).then((handled) => {
            if (!handled && !disposed && openWindows.has(pane.windowId)) {
                pane.fileInput.value = "";
                pane.fileInput.click();
            }
        });
    };

    const handleSurfaceContextMenu = (pane, details) => {
        if (
            disposed ||
            !openWindows.has(pane.windowId) ||
            shell.isModalOpen?.() ||
            isEditableEventTarget(details.event?.target ?? null)
        ) {
            return;
        }
        details.event?.preventDefault?.();

        const capturedEpoch = shell.getVaultEpoch?.() ?? null;
        const guardMenuAction = (handler) => (...args) => {
            if (
                disposed ||
                !openWindows.has(pane.windowId) ||
                (capturedEpoch !== null && (shell.getVaultEpoch?.() ?? null) !== capturedEpoch)
            ) {
                return;
            }
            handler(...args);
        };

        const canPaste = canPasteIntoGallery();
        const visibleCount = pane.lastFilteredPaths.length;

        if (typeof details.relativePath === "string" && details.relativePath.length > 0) {
            const targetEntry = mediaByPath.get(details.relativePath) ?? null;
            if (targetEntry !== null) {
                const selectedEntries = selectCardForContextMenu(
                    pane,
                    details.card,
                    details.relativePath
                );
                pane.surface?.focusCard(details.relativePath, { preventScroll: true });
                const primaryEntry =
                    mediaByPath.get(details.relativePath) ?? selectedEntries[0] ?? targetEntry;
                const platformCaps = shell.getPlatformCapabilities?.() ?? null;
                const canRevealInExplorer =
                    (platformCaps === null || platformCaps.revealInExplorerSupported !== false) &&
                    typeof transport?.revealFileInExplorer === "function";
                const canOpenExternally = typeof transport?.openFileExternally === "function";
                const descriptor = buildGalleryMediaContextMenu({
                    actions: {
                        onBatchCopy: guardMenuAction((entries) => {
                            void copyOrCutGalleryImage(actionDeps, entries, "copy");
                        }),
                        onBatchCopyPaths: guardMenuAction(copyMultipleEntryPaths),
                        onBatchCut: guardMenuAction((entries) => {
                            void copyOrCutGalleryImage(actionDeps, entries, "cut");
                        }),
                        onBatchDelete: guardMenuAction((entries) => {
                            void runBatchMediaMutationAction(actionDeps, pane, "delete", entries);
                        }),
                        onBatchMove: guardMenuAction((entries) => {
                            void runBatchMediaMutationAction(actionDeps, pane, "move", entries);
                        }),
                        onBatchTags: guardMenuAction(() =>
                            openDetailsDrawerForPane(pane, '[data-action="batch-tag-input"]')
                        ),
                        onClearSelection: guardMenuAction(() => clearAllSelection(pane)),
                        onCopy: guardMenuAction((entry) => {
                            void copyOrCutGalleryImage(actionDeps, entry, "copy");
                        }),
                        onCopyNomBlock: guardMenuAction(copyEntryNomBlock),
                        onCopyPath: guardMenuAction(copyEntryPath),
                        onCut: guardMenuAction((entry) => {
                            void copyOrCutGalleryImage(actionDeps, entry, "cut");
                        }),
                        onDelete: guardMenuAction((entry) => {
                            void runImageMutationAction(actionDeps, pane, "delete", entry);
                        }),
                        onEditTags: guardMenuAction(() =>
                            openDetailsDrawerForPane(pane, '[data-action="image-tag-input"]')
                        ),
                        onInspect: guardMenuAction(() => openDetailsDrawerForPane(pane)),
                        onMove: guardMenuAction((entry) => {
                            void runImageMutationAction(actionDeps, pane, "move", entry);
                        }),
                        onOpen: guardMenuAction((entry, newWindow) =>
                            openMediaViaShell(pane, entry.relativePath, newWindow)
                        ),
                        onOpenExternally: guardMenuAction(openEntryExternally),
                        onPaste: guardMenuAction(() => {
                            void pasteIntoGallery(actionDeps, pane);
                        }),
                        onRename: guardMenuAction((entry) => {
                            void runImageMutationAction(actionDeps, pane, "rename", entry);
                        }),
                        onRevealInExplorer: guardMenuAction(revealEntryInExplorer),
                        onSelectAll: guardMenuAction(() => selectAllVisible(pane)),
                    },
                    canBatchEditTags: typeof filesApi?.batchUpdateVaultFileTags === "function",
                    canEditTags: typeof filesApi?.setVaultFileTags === "function",
                    canOpenExternally,
                    canPaste,
                    canRevealInExplorer,
                    primaryEntry,
                    selectedEntries:
                        selectedEntries.length > 0 ? selectedEntries : [primaryEntry],
                    visibleCount,
                    windowId: pane.windowId,
                });
                openGalleryContextMenu(shell, {
                    clientX: details.clientX,
                    clientY: details.clientY,
                    context: descriptor.context,
                    items: descriptor.items,
                    trigger: details.event,
                });
                return;
            }
        }

        const selectedCount =
            pane.selectedPaths.size > 0
                ? pane.selectedPaths.size
                : pane.selectedPath !== null
                  ? 1
                  : 0;
        const descriptor = buildGallerySurfaceContextMenu({
            actions: {
                onClearSelection: guardMenuAction(() => clearAllSelection(pane)),
                onImport: guardMenuAction(() => triggerPaneImport(pane)),
                onPaste: guardMenuAction(() => {
                    void pasteIntoGallery(actionDeps, pane);
                }),
                onRefresh: guardMenuAction(() => {
                    void refreshVaultImages({ bustCache: true });
                }),
                onSelectAll: guardMenuAction(() => selectAllVisible(pane)),
                onSelectGridSize: guardMenuAction((nextSize) => {
                    pane.userOverrodeGridSize = true;
                    pane.gridSize = nextSize;
                    applyPaneDisplayState(pane);
                    onStateChanged();
                }),
                onSelectSortMode: guardMenuAction((nextSort) => {
                    pane.sortMode = nextSort;
                    syncWindowView(pane, { preserveScrollTop: false });
                    onStateChanged();
                }),
                onToggleCardInfo: guardMenuAction(() => togglePaneCardInfo(pane)),
                onToggleToolbar: guardMenuAction(() => togglePaneToolbar(pane)),
            },
            canPaste,
            gridSize: pane.gridSize,
            selectedCount,
            showCardInfo: pane.showCardInfo,
            showToolbar: pane.showToolbar,
            sortMode: pane.sortMode,
            visibleCount,
            windowId: pane.windowId,
        });
        openGalleryContextMenu(shell, {
            clientX: details.clientX,
            clientY: details.clientY,
            context: descriptor.context,
            items: descriptor.items,
            trigger: details.event,
        });
    };

    const selectAllVisible = (pane) => {
        const visible = getFilteredMedia(pane);
        const visibleIds = visible.map((item) => item.relativePath);
        if (selectionApi !== null) {
            selectionApi.selectAll(pane.selectionState, visibleIds);
            pane.selectedPath = pane.selectionState.cursorId ?? visibleIds[0] ?? null;
        } else {
            pane.selectedPaths.clear();
            for (const id of visibleIds) {
                pane.selectedPaths.add(id);
            }
            if (pane.selectedPath === null && visibleIds.length > 0) {
                pane.selectedPath = visibleIds[0];
            }
        }
        pane.surface?.syncSelectionUi();
        syncDetailsDrawer(pane);
    };

    const selectGalleryCard = (pane, _cardElement, relativePath, modifiers = {}) => {
        const isToggle = Boolean(modifiers.toggle);
        const isRange = Boolean(modifiers.range);
        syncSelectionStateMirror(pane);
        if (selectionApi !== null) {
            if (isRange && pane.lastFilteredPaths.length > 0) {
                selectionApi.selectRange(
                    pane.selectionState,
                    pane.lastFilteredPaths,
                    relativePath,
                    isToggle
                );
                pane.selectedPath = pane.selectionState.cursorId ?? relativePath;
            } else if (isToggle) {
                if (pane.selectedPaths.size === 0 && pane.selectedPath !== null) {
                    pane.selectedPaths.add(pane.selectedPath);
                }
                selectionApi.toggleItem(pane.selectionState, relativePath);
                pane.selectedPath = pane.selectedPaths.has(relativePath)
                    ? relativePath
                    : ([...pane.selectedPaths][0] ?? null);
                pane.selectionState.cursorId = pane.selectedPath;
            } else {
                selectionApi.selectSingle(pane.selectionState, relativePath);
                pane.selectedPath = relativePath;
            }
            pane.surface?.syncSelectionUi();
            syncDetailsDrawer(pane);
            onStateChanged();
            return;
        }

        if (isRange && pane.selectedPath !== null && pane.lastFilteredPaths.length > 0) {
            const anchorIndex = pane.lastFilteredPaths.indexOf(pane.selectedPath);
            const targetIndex = pane.lastFilteredPaths.indexOf(relativePath);
            if (anchorIndex >= 0 && targetIndex >= 0) {
                const start = Math.min(anchorIndex, targetIndex);
                const end = Math.max(anchorIndex, targetIndex);
                if (!isToggle) {
                    pane.selectedPaths.clear();
                }
                for (let idx = start; idx <= end; idx += 1) {
                    pane.selectedPaths.add(pane.lastFilteredPaths[idx]);
                }
                pane.surface?.syncSelectionUi();
                syncDetailsDrawer(pane);
                onStateChanged();
                return;
            }
        }
        if (isToggle) {
            if (pane.selectedPaths.size === 0 && pane.selectedPath !== null) {
                pane.selectedPaths.add(pane.selectedPath);
            }
            if (pane.selectedPaths.has(relativePath)) {
                pane.selectedPaths.delete(relativePath);
                if (pane.selectedPath === relativePath) {
                    pane.selectedPath = [...pane.selectedPaths][0] ?? null;
                }
            } else {
                pane.selectedPaths.add(relativePath);
                pane.selectedPath = relativePath;
            }
            pane.surface?.syncSelectionUi();
            syncDetailsDrawer(pane);
            onStateChanged();
            return;
        }
        pane.selectedPaths.clear();
        pane.selectedPaths.add(relativePath);
        pane.selectedPath = relativePath;
        pane.selectionState.anchorId = relativePath;
        pane.selectionState.cursorId = relativePath;
        pane.surface?.syncSelectionUi();
        syncDetailsDrawer(pane);
        onStateChanged();
    };

    const navigateSelectionByDelta = (pane, delta, extend) => {
        const visibleIds = pane.lastFilteredPaths;
        if (visibleIds.length === 0) {
            return;
        }
        syncSelectionStateMirror(pane);
        /** @type {string | null} */
        let nextId = null;
        if (selectionApi !== null) {
            nextId = selectionApi.moveCursor(pane.selectionState, visibleIds, delta, { extend });
        } else {
            const currentIndex =
                pane.selectedPath !== null ? visibleIds.indexOf(pane.selectedPath) : -1;
            const targetIndex =
                currentIndex < 0
                    ? delta >= 0
                        ? 0
                        : visibleIds.length - 1
                    : Math.max(0, Math.min(visibleIds.length - 1, currentIndex + delta));
            nextId = visibleIds[targetIndex] ?? null;
            if (nextId !== null) {
                if (extend) {
                    const anchorIndex = Math.max(
                        0,
                        visibleIds.indexOf(pane.selectionState.anchorId ?? nextId)
                    );
                    const start = Math.min(anchorIndex, targetIndex);
                    const end = Math.max(anchorIndex, targetIndex);
                    pane.selectedPaths.clear();
                    for (let idx = start; idx <= end; idx += 1) {
                        pane.selectedPaths.add(visibleIds[idx]);
                    }
                } else {
                    pane.selectedPaths.clear();
                    pane.selectedPaths.add(nextId);
                    pane.selectionState.anchorId = nextId;
                }
            }
        }
        if (nextId === null) {
            return;
        }
        pane.selectedPath = nextId;
        pane.selectionState.cursorId = nextId;
        const nextIndex = visibleIds.indexOf(nextId);
        if (nextIndex >= 0) {
            pane.surface?.scrollToIndex(nextIndex);
        }
        pane.surface?.syncSelectionUi();
        pane.surface?.focusCard(nextId);
        syncDetailsDrawer(pane);
        onStateChanged();
    };

    const navigateSelectionToIndex = (pane, targetIndex, extend) => {
        const visibleIds = pane.lastFilteredPaths;
        if (visibleIds.length === 0) {
            return;
        }
        const clamped = Math.max(0, Math.min(visibleIds.length - 1, targetIndex));
        const targetId = visibleIds[clamped];
        if (!targetId) {
            return;
        }
        syncSelectionStateMirror(pane);
        if (extend && selectionApi !== null) {
            selectionApi.selectRange(pane.selectionState, visibleIds, targetId, false);
        } else if (extend) {
            const anchorIndex = Math.max(
                0,
                visibleIds.indexOf(pane.selectionState.anchorId ?? targetId)
            );
            const start = Math.min(anchorIndex, clamped);
            const end = Math.max(anchorIndex, clamped);
            pane.selectedPaths.clear();
            for (let idx = start; idx <= end; idx += 1) {
                pane.selectedPaths.add(visibleIds[idx]);
            }
        } else if (selectionApi !== null) {
            selectionApi.selectSingle(pane.selectionState, targetId);
        } else {
            pane.selectedPaths.clear();
            pane.selectedPaths.add(targetId);
            pane.selectionState.anchorId = targetId;
        }
        pane.selectedPath = targetId;
        pane.selectionState.cursorId = targetId;
        pane.surface?.scrollToIndex(clamped);
        pane.surface?.syncSelectionUi();
        pane.surface?.focusCard(targetId);
        syncDetailsDrawer(pane);
        onStateChanged();
    };

    const syncWindowView = (pane, viewOptions = {}) => {
        if (disposed || !openWindows.has(pane.windowId)) {
            return;
        }
        const filteredMedia = getFilteredMedia(pane);
        pane.lastFilteredPaths = filteredMedia.map((entry) => entry.relativePath);
        syncWindowHeader(pane, filteredMedia);
        syncFoldersDrawer(pane);
        syncDetailsDrawer(pane);
        pane.surface?.syncDisplayState({
            gridSize: pane.gridSize,
            mediaType: pane.mediaType,
            showCardInfo: pane.showCardInfo,
            showToolbar: pane.showToolbar,
            sortMode: pane.sortMode,
        });
        pane.surface?.updateItems(filteredMedia, allMedia.length, {
            preserveScrollTop: viewOptions.preserveScrollTop !== false,
        });
    };

    const hydratePaneFromSavedState = (pane, saved) => {
        const preferences = normalizeGalleryPreferences(getPreferences());
        pane.activeFolder = typeof saved?.activeFolder === "string" ? saved.activeFolder : null;
        pane.activeFormat = typeof saved?.activeFormat === "string" ? saved.activeFormat : null;
        pane.mediaType = GALLERY_MEDIA_TYPE_SET.has(/** @type {any} */ (saved?.mediaType))
            ? /** @type {"all" | "images" | "videos"} */ (saved.mediaType)
            : "all";
        pane.gridSize = GALLERY_GRID_SIZES.includes(/** @type {any} */ (saved?.gridSize))
            ? /** @type {GalleryWindowRuntime["gridSize"]} */ (saved.gridSize)
            : preferences.galleryGridSize;
        pane.searchQuery = typeof saved?.searchQuery === "string" ? saved.searchQuery : "";
        pane.selectedPath =
            typeof saved?.selectedPath === "string" && saved.selectedPath.length > 0
                ? saved.selectedPath
                : null;
        pane.selectedPaths.clear();
        if (pane.selectedPath !== null) {
            pane.selectedPaths.add(pane.selectedPath);
        }
        syncSelectionStateMirror(pane);
        pane.selectedTags = Array.isArray(saved?.selectedTags)
            ? saved.selectedTags
                  .filter((tag) => typeof tag === "string" && tag.trim().length > 0)
                  .map((tag) => normalizeTagKey(tag))
            : [];
        pane.untaggedOnly = Boolean(saved?.untaggedOnly);
        pane.showCardInfo =
            typeof saved?.showCardInfo === "boolean"
                ? saved.showCardInfo
                : preferences.showCardInfo;
        pane.showToolbar =
            typeof saved?.showToolbar === "boolean" ? saved.showToolbar : preferences.showToolbar;
        pane.sortMode = IMAGE_SORT_MODES.includes(/** @type {any} */ (saved?.sortMode))
            ? /** @type {GalleryWindowRuntime["sortMode"]} */ (saved.sortMode)
            : "name_asc";
        pane.filteredCache = null;
    };

    const cleanupPane = (pane) => {
        clearPaneSearchTimer(pane);
        pane.surface?.dispose();
        pane.surface = null;
        pane.filteredCache = null;
        if (typeof pane.windowShell.setHeaderActions === "function") {
            pane.windowShell.setHeaderActions([]);
        }
        pane.lastRenderedHeaderToolbarState = null;
        pane.toolbarToggleButton = null;
        pane.mediaUrlPool?.dispose();
        pane.mediaUrlPool = null;
        pane.thumbnailPool?.dispose();
        pane.thumbnailPool = null;
        pane.container.classList?.remove("app-gallery-drop-active");
        pane.scope.dispose();
    };

    const mount = (windowContext) => {
        const { container, restoredState, signal, windowId, windowShell } = windowContext;
        const preferences = normalizeGalleryPreferences(getPreferences());
        const saved =
            (restoredState && typeof restoredState === "object" ? restoredState : null) ??
            savedWindowStates.get(windowId) ??
            null;

        const fileInput = documentObject.createElement("input");
        fileInput.type = "file";
        fileInput.accept = "image/*,video/*";
        fileInput.multiple = true;
        fileInput.hidden = true;

        const initialSelectedPath =
            typeof saved?.selectedPath === "string" && saved.selectedPath.length > 0
                ? saved.selectedPath
                : null;
        const initialSelectedSet = new Set(initialSelectedPath ? [initialSelectedPath] : []);
        const selectionState =
            selectionApi !== null
                ? selectionApi.createSelectionState()
                : { anchorId: null, cursorId: null, selectedIds: initialSelectedSet };
        selectionState.selectedIds = initialSelectedSet;
        selectionState.anchorId = initialSelectedPath;
        selectionState.cursorId = initialSelectedPath;

        /** @type {GalleryWindowRuntime} */
        const pane = {
            activeFolder: typeof saved?.activeFolder === "string" ? saved.activeFolder : null,
            activeFormat: typeof saved?.activeFormat === "string" ? saved.activeFormat : null,
            container,
            detailsDrawerContainer: null,
            fileInput,
            filteredCache: null,
            foldersDrawerContainer: null,
            gridSize: GALLERY_GRID_SIZES.includes(/** @type {any} */ (saved?.gridSize))
                ? /** @type {GalleryWindowRuntime["gridSize"]} */ (saved.gridSize)
                : preferences.galleryGridSize,
            isSavingTags: false,
            isTileHidden: false,
            lastFilteredCount: 0,
            lastFilteredPaths: [],
            lastRenderedHeaderToolbarState: null,
            mediaType: GALLERY_MEDIA_TYPE_SET.has(/** @type {any} */ (saved?.mediaType))
                ? /** @type {"all" | "images" | "videos"} */ (saved.mediaType)
                : "all",
            mediaUrlPool: null,
            scope: createPaneScope(context.ui, signal ?? context.signal ?? null),
            searchDebounceTimerId: null,
            searchQuery: typeof saved?.searchQuery === "string" ? saved.searchQuery : "",
            selectedPath: initialSelectedPath,
            selectedPaths: initialSelectedSet,
            selectedTags: Array.isArray(saved?.selectedTags)
                ? saved.selectedTags
                      .filter((tag) => typeof tag === "string" && tag.trim().length > 0)
                      .map((tag) => normalizeTagKey(tag))
                : [],
            selectionState,
            showCardInfo:
                typeof saved?.showCardInfo === "boolean"
                    ? saved.showCardInfo
                    : preferences.showCardInfo,
            showToolbar:
                typeof saved?.showToolbar === "boolean"
                    ? saved.showToolbar
                    : preferences.showToolbar,
            sortMode: IMAGE_SORT_MODES.includes(/** @type {any} */ (saved?.sortMode))
                ? /** @type {GalleryWindowRuntime["sortMode"]} */ (saved.sortMode)
                : "name_asc",
            surface: null,
            thumbnailPool:
                typeof context.thumbnails?.createPool === "function"
                    ? context.thumbnails.createPool({
                          maxConcurrent: POOL_MAX_CONCURRENT,
                          maxEntries: POOL_MAX_ENTRIES,
                      })
                    : null,
            toolbarToggleButton: null,
            untaggedOnly: Boolean(saved?.untaggedOnly),
            userOverrodeGridSize: GALLERY_GRID_SIZES.includes(/** @type {any} */ (saved?.gridSize)),
            windowId,
            windowShell,
        };
        const existingPane = openWindows.get(windowId);
        if (existingPane !== undefined) {
            openWindows.delete(windowId);
            cleanupPane(existingPane);
        }
        openWindows.set(windowId, pane);
        pane.mediaUrlPool =
            typeof filesApi?.createMediaUrlPool === "function"
                ? filesApi.createMediaUrlPool({
                      maxEntries: MEDIA_URL_POOL_MAX_ENTRIES,
                      signal: pane.scope.signal,
                  })
                : null;

        pane.surface = createGalleryGridSurface({
            container,
            context,
            documentObject,
            fileInput,
            getCacheBustToken: resolveCacheBustToken,
            getSelectedPaths: () => pane.selectedPaths,
            getSelectedPrimaryPath: () => pane.selectedPath,
            getTagsForPath: (relativePath) => tagsByPath.get(relativePath)?.tags ?? [],
            globalObject,
            gridSize: pane.gridSize,
            isTileHidden: () => pane.isTileHidden,
            mediaType: pane.mediaType,
            mediaUrlPool: pane.mediaUrlPool,
            onBatchCopy: () => {
                void copyOrCutGalleryImage(actionDeps, getSelectedEntriesOrdered(pane), "copy");
            },
            onBatchCut: () => {
                void copyOrCutGalleryImage(actionDeps, getSelectedEntriesOrdered(pane), "cut");
            },
            onBatchDelete: () => {
                void runBatchMediaMutationAction(
                    actionDeps,
                    pane,
                    "delete",
                    getSelectedEntriesOrdered(pane)
                );
            },
            onBatchMove: () => {
                void runBatchMediaMutationAction(
                    actionDeps,
                    pane,
                    "move",
                    getSelectedEntriesOrdered(pane)
                );
            },
            onCardClick: (cardElement, relativePath, modifiers) => {
                selectGalleryCard(pane, cardElement, relativePath, modifiers);
            },
            onCardOpen: (relativePath, newWindow) => {
                openMediaViaShell(pane, relativePath, newWindow);
            },
            onClearMultiSelect: () => clearMultiSelect(pane),
            onContextMenu: (details) => handleSurfaceContextMenu(pane, details),
            onDeleteSelected: () => {
                const selectedEntries = getSelectedEntriesOrdered(pane);
                if (selectedEntries.length > 0) {
                    void runBatchMediaMutationAction(actionDeps, pane, "delete", selectedEntries);
                }
            },
            onDimensionsLoaded: (relativePath, dims) => {
                dimensionsByPath.set(relativePath, dims);
                if (pane.selectedPath === relativePath) {
                    syncDetailsDrawer(pane);
                }
            },
            onGridSizeChange: (nextSize) => {
                pane.userOverrodeGridSize = true;
                pane.gridSize = nextSize;
                applyPaneDisplayState(pane);
                onStateChanged();
            },
            onImportClick: () => triggerPaneImport(pane),
            onMediaTypeChange: (nextType) => {
                pane.mediaType = nextType;
                syncWindowView(pane, { preserveScrollTop: false });
                onStateChanged();
            },
            onOpenBatchTags: () => openDetailsDrawerForPane(pane, '[data-action="batch-tag-input"]'),
            onRefreshClick: () => {
                void refreshVaultImages({ bustCache: true });
            },
            onSelectAllVisible: () => selectAllVisible(pane),
            onSortModeChange: (nextSort) => {
                pane.sortMode = nextSort;
                syncWindowView(pane, { preserveScrollTop: false });
                onStateChanged();
            },
            onToggleCardInfo: () => togglePaneCardInfo(pane),
            showCardInfo: pane.showCardInfo,
            showToolbar: pane.showToolbar,
            sortMode: pane.sortMode,
            thumbnailPool: pane.thumbnailPool,
            transport,
        });

        if (typeof windowShell.setHeaderActions === "function") {
            const toolbarToggleButton = buildToolbarHeaderActionButton(
                documentObject,
                shell,
                pane.showToolbar
            );
            pane.toolbarToggleButton = toolbarToggleButton;
            pane.lastRenderedHeaderToolbarState = pane.showToolbar;
            pane.scope.on(toolbarToggleButton, "click", () => {
                togglePaneToolbar(pane);
            });
            windowShell.setHeaderActions([toolbarToggleButton]);
        }

        if (typeof windowShell.registerDrawerView === "function") {
            pane.scope.add(
                windowShell.registerDrawerView("left", {
                    default: true,
                    icon: "folder",
                    id: "folders",
                    mount: (drawerContainer) => {
                        pane.foldersDrawerContainer = drawerContainer;
                        syncFoldersDrawer(pane);
                        return () => {
                            pane.foldersDrawerContainer = null;
                        };
                    },
                    order: 10,
                    title: "Folders & filters",
                })
            );
            pane.scope.add(
                windowShell.registerDrawerView("right", {
                    default: true,
                    icon: "info",
                    id: "details",
                    mount: (drawerContainer) => {
                        pane.detailsDrawerContainer = drawerContainer;
                        syncDetailsDrawer(pane);
                        return () => {
                            pane.detailsDrawerContainer = null;
                        };
                    },
                    order: 10,
                    title: "Details",
                })
            );
        }

        if (typeof windowShell.onCaptureCloseState === "function") {
            pane.scope.add(windowShell.onCaptureCloseState(() => serializePaneState(pane)));
        }
        if (typeof windowShell.onExternalFileDrop === "function") {
            pane.scope.add(
                windowShell.onExternalFileDrop((dropEvent) => {
                    void handleExternalOsDrop(actionDeps, pane, dropEvent);
                })
            );
        }
        if (typeof windowShell.registerClipboardTarget === "function") {
            const buildClipboardPayload = (effect) => {
                const selectedEntries = getSelectedEntriesOrdered(pane);
                if (selectedEntries.length === 0) {
                    return null;
                }
                return {
                    dataByType: {
                        "stratomicon/vault-files": {
                            entries: selectedEntries.map((entry) => ({
                                isDir: false,
                                mimeType: entry.mimeType ?? null,
                                relativePath: entry.relativePath,
                            })),
                        },
                        "text/plain": selectedEntries.map((entry) => entry.relativePath).join("\n"),
                    },
                    effect,
                    types: ["stratomicon/vault-files", "text/plain"],
                };
            };
            pane.scope.add(
                windowShell.registerClipboardTarget({
                    accepts: ["stratomicon/vault-files", "stratomicon/system-fs-entries"],
                    onCopy: () => buildClipboardPayload("copy"),
                    onCut: () => buildClipboardPayload("cut"),
                    onPaste: (payload) => pasteIntoGallery(actionDeps, pane, payload),
                    onProbe: (info) =>
                        Boolean(
                            info?.hasContent &&
                                Array.isArray(info.types) &&
                                (info.types.includes("stratomicon/vault-files") ||
                                    info.types.includes("stratomicon/system-fs-entries"))
                        ),
                })
            );
        }
        if (typeof shell.on === "function") {
            pane.scope.add(
                shell.on("clipboard:changed", () => {
                    if (!disposed && openWindows.has(pane.windowId)) {
                        syncDetailsDrawer(pane);
                    }
                })
            );
        }

        const onKeyDown = (event) => {
            const keyboardEvent = /** @type {KeyboardEvent} */ (event);
            if (isEditableEventTarget(keyboardEvent.target)) {
                return;
            }
            if (shell.isModalOpen?.() || shell.isContextMenuOpen?.()) {
                return;
            }
            const key = keyboardEvent.key;
            const mod = Boolean(keyboardEvent.ctrlKey || keyboardEvent.metaKey);
            if (mod && (key === "a" || key === "A")) {
                keyboardEvent.preventDefault();
                selectAllVisible(pane);
                return;
            }
            if (key === "Escape") {
                if (pane.selectedPaths.size > 1) {
                    keyboardEvent.preventDefault();
                    clearMultiSelect(pane);
                } else if (pane.selectedPaths.size === 1 || pane.selectedPath !== null) {
                    keyboardEvent.preventDefault();
                    clearAllSelection(pane);
                }
                return;
            }
            if (key === "Delete" || key === "Backspace") {
                const selectedEntries = getSelectedEntriesOrdered(pane);
                if (selectedEntries.length > 0) {
                    keyboardEvent.preventDefault();
                    void runBatchMediaMutationAction(actionDeps, pane, "delete", selectedEntries);
                }
                return;
            }
            if (key === "F2") {
                const primary =
                    pane.selectedPath !== null ? (mediaByPath.get(pane.selectedPath) ?? null) : null;
                if (primary !== null) {
                    keyboardEvent.preventDefault();
                    void runImageMutationAction(actionDeps, pane, "rename", primary);
                }
                return;
            }
            if (key === "ArrowRight") {
                keyboardEvent.preventDefault();
                navigateSelectionByDelta(pane, 1, Boolean(keyboardEvent.shiftKey));
                return;
            }
            if (key === "ArrowLeft") {
                keyboardEvent.preventDefault();
                navigateSelectionByDelta(pane, -1, Boolean(keyboardEvent.shiftKey));
                return;
            }
            if (key === "ArrowDown") {
                keyboardEvent.preventDefault();
                const cols = pane.surface?.getColumnCount() ?? 1;
                navigateSelectionByDelta(pane, cols, Boolean(keyboardEvent.shiftKey));
                return;
            }
            if (key === "ArrowUp") {
                keyboardEvent.preventDefault();
                const cols = pane.surface?.getColumnCount() ?? 1;
                navigateSelectionByDelta(pane, -cols, Boolean(keyboardEvent.shiftKey));
                return;
            }
            if (key === "Home") {
                keyboardEvent.preventDefault();
                navigateSelectionToIndex(pane, 0, Boolean(keyboardEvent.shiftKey));
                return;
            }
            if (key === "End") {
                keyboardEvent.preventDefault();
                navigateSelectionToIndex(
                    pane,
                    pane.lastFilteredPaths.length - 1,
                    Boolean(keyboardEvent.shiftKey)
                );
            }
        };

        const onPaste = (event) => {
            const clipboardEvent = /** @type {ClipboardEvent} */ (event);
            if (isEditableEventTarget(clipboardEvent.target)) {
                return;
            }
            const files = extractClipboardMediaFiles(clipboardEvent);
            if (files.length === 0) {
                return;
            }
            clipboardEvent.preventDefault();
            void importBrowserImageFiles(actionDeps, pane, files);
        };
        const onDragOver = (event) => {
            const dragEvent = /** @type {DragEvent} */ (event);
            const types = Array.from(dragEvent.dataTransfer?.types ?? []);
            const hasFiles =
                types.length === 0
                    ? (dragEvent.dataTransfer?.files?.length ?? 0) > 0
                    : types.includes("Files");
            if (!hasFiles) {
                return;
            }
            dragEvent.preventDefault();
            container.classList?.add("app-gallery-drop-active");
        };
        const onDragLeave = (event) => {
            const dragEvent = /** @type {DragEvent} */ (event);
            const related = /** @type {Node | null} */ (dragEvent.relatedTarget ?? null);
            if (related && typeof container.contains === "function" && container.contains(related)) {
                return;
            }
            container.classList?.remove("app-gallery-drop-active");
        };
        const onDrop = (event) => {
            const dragEvent = /** @type {DragEvent} */ (event);
            const droppedFiles = Array.from(dragEvent.dataTransfer?.files ?? []);
            container.classList?.remove("app-gallery-drop-active");
            if (droppedFiles.length === 0) {
                return;
            }
            dragEvent.preventDefault();
            void importBrowserImageFiles(actionDeps, pane, droppedFiles);
        };

        const onFileInputChange = () => {
            const picked = Array.from(fileInput.files ?? []);
            fileInput.value = "";
            if (picked.length > 0) {
                void importBrowserImageFiles(actionDeps, pane, picked);
            }
        };
        pane.scope.on(fileInput, "change", onFileInputChange);
        pane.scope.add(() => {
            fileInput.value = "";
        });

        const restoreVisibleThumbnails = () => {
            if (disposed || !openWindows.has(pane.windowId)) {
                return;
            }
            pane.surface?.restoreVisibleThumbnails();
        };

        pane.scope.on(container, "keydown", onKeyDown);
        pane.scope.on(container, "paste", onPaste);
        pane.scope.on(container, "dragover", onDragOver);
        pane.scope.on(container, "dragleave", onDragLeave);
        pane.scope.on(container, "drop", onDrop);
        pane.scope.add(
            attachTileVisibilityObserver(context.ui, container, {
                onRestore: restoreVisibleThumbnails,
                onTrim: () => {
                    if (!disposed && pane.isTileHidden && openWindows.has(pane.windowId)) {
                        pane.filteredCache = null;
                        pane.surface?.trimMemory();
                    }
                },
                onVisibilityChange: (visible, wasTrimmedByObserver) => {
                    pane.isTileHidden = !visible;
                    if (visible && !wasTrimmedByObserver) {
                        restoreVisibleThumbnails();
                    }
                },
                signal: pane.scope.signal,
                trimDelayMs: hiddenTileTrimDelayMs,
            })
        );

        syncWindowView(pane, { preserveScrollTop: false });
        void refreshVaultImages();

        return () => {
            if (openWindows.get(windowId) === pane) {
                openWindows.delete(windowId);
            }
            cleanupPane(pane);
            if (openWindows.size === 0) {
                reclaimClosedWorkspaceData();
            }
        };
    };

    return {
        applyPreferences(nextPreferences) {
            for (const pane of openWindows.values()) {
                let changed = false;
                if (
                    typeof nextPreferences?.showCardInfo === "boolean" &&
                    pane.showCardInfo !== nextPreferences.showCardInfo
                ) {
                    pane.showCardInfo = nextPreferences.showCardInfo;
                    changed = true;
                }
                if (
                    typeof nextPreferences?.showToolbar === "boolean" &&
                    pane.showToolbar !== nextPreferences.showToolbar
                ) {
                    pane.showToolbar = nextPreferences.showToolbar;
                    changed = true;
                }
                if (
                    !pane.userOverrodeGridSize &&
                    GALLERY_GRID_SIZE_SET.has(/** @type {any} */ (nextPreferences?.galleryGridSize)) &&
                    pane.gridSize !== nextPreferences.galleryGridSize
                ) {
                    pane.gridSize = nextPreferences.galleryGridSize;
                    changed = true;
                }
                if (changed) {
                    applyPaneDisplayState(pane);
                }
            }
        },
        applySavedState(saved) {
            savedWindowStates.clear();
            const rawWindows = saved?.data?.windows;
            if (!rawWindows || typeof rawWindows !== "object") {
                return false;
            }
            for (const [windowId, stateEntry] of Object.entries(rawWindows)) {
                if (stateEntry && typeof stateEntry === "object") {
                    const record = /** @type {Record<string, unknown>} */ (stateEntry);
                    savedWindowStates.set(windowId, record);
                    const mountedPane = openWindows.get(windowId);
                    if (mountedPane) {
                        hydratePaneFromSavedState(mountedPane, record);
                        syncWindowView(mountedPane, { preserveScrollTop: false });
                    }
                }
            }
            return true;
        },
        captureState() {
            /** @type {Record<string, Record<string, unknown>>} */
            const windows = {};
            for (const [windowId, pane] of openWindows.entries()) {
                windows[windowId] = serializePaneState(pane);
            }
            return { windows };
        },
        dispose() {
            disposed = true;
            for (const pane of openWindows.values()) {
                cleanupPane(pane);
            }
            openWindows.clear();
            savedWindowStates.clear();
            reclaimClosedWorkspaceData();
        },
        handleVaultClosed() {
            reclaimClosedWorkspaceData();
            savedWindowStates.clear();
            needsCacheBustOnNextOpen = false;
            for (const pane of openWindows.values()) {
                clearPaneSearchTimer(pane);
                pane.mediaUrlPool?.trimMemory();
                pane.thumbnailPool?.trimMemory();
                pane.activeFolder = null;
                pane.activeFormat = null;
                pane.mediaType = "all";
                pane.searchQuery = "";
                pane.selectedPath = null;
                pane.selectedPaths.clear();
                syncSelectionStateMirror(pane);
                pane.selectedTags = [];
                pane.untaggedOnly = false;
                pane.filteredCache = null;
                syncWindowView(pane, { preserveScrollTop: false });
            }
        },
        handleVaultFileTagsUpdated(envelopeOrEvent) {
            if (disposed || openWindows.size === 0) {
                return;
            }
            const payload =
                envelopeOrEvent && typeof envelopeOrEvent === "object" && envelopeOrEvent.event
                    ? envelopeOrEvent.event
                    : envelopeOrEvent;
            if (!payload || typeof payload.relativePath !== "string") {
                return;
            }
            applyTagDetailUpdate({
                relativePath: payload.relativePath,
                sidecarPath: typeof payload.sidecarPath === "string" ? payload.sidecarPath : null,
                source:
                    payload.source === "sidecar" || payload.source === "embedded"
                        ? payload.source
                        : "none",
                tags: Array.isArray(payload.tags) ? [...payload.tags] : [],
            });
        },
        handleVaultFileEvent(envelopeOrEvent) {
            if (disposed) {
                return;
            }
            const payload =
                envelopeOrEvent && typeof envelopeOrEvent === "object" && envelopeOrEvent.event
                    ? envelopeOrEvent.event
                    : envelopeOrEvent;
            const eventType = payload?.type ?? null;
            const oldPath =
                typeof payload?.oldRelativePath === "string" ? payload.oldRelativePath : null;
            const newPath =
                typeof payload?.newRelativePath === "string" ? payload.newRelativePath : null;
            const singlePath =
                typeof payload?.relativePath === "string" ? payload.relativePath : null;

            if (openWindows.size === 0) {
                if (
                    eventType === "folder_renamed" ||
                    eventType === "folder_deleted" ||
                    [singlePath, oldPath, newPath].some(
                        (path) => typeof path === "string" && isMediaRelativePath(path)
                    )
                ) {
                    needsCacheBustOnNextOpen = true;
                }
                return;
            }

            if (eventType === "folder_renamed" && oldPath !== null && newPath !== null) {
                let anyStateChanged = false;
                for (const [trackedPath, dims] of [...dimensionsByPath.entries()]) {
                    const rewritten = rewriteFolderPathPrefix(trackedPath, oldPath, newPath);
                    if (rewritten !== null && rewritten !== trackedPath) {
                        dimensionsByPath.delete(trackedPath);
                        dimensionsByPath.set(rewritten, dims);
                    }
                }
                for (const [trackedPath, token] of [...cacheBustByPath.entries()]) {
                    const rewritten = rewriteFolderPathPrefix(trackedPath, oldPath, newPath);
                    if (rewritten !== null && rewritten !== trackedPath) {
                        cacheBustByPath.delete(trackedPath);
                        cacheBustByPath.set(rewritten, token);
                    }
                }
                let tagsRewritten = false;
                for (const [trackedPath, detail] of [...tagsByPath.entries()]) {
                    const rewritten = rewriteFolderPathPrefix(trackedPath, oldPath, newPath);
                    if (rewritten !== null && rewritten !== trackedPath) {
                        tagsByPath.delete(trackedPath);
                        tagsByPath.set(rewritten, {
                            ...detail,
                            relativePath: rewritten,
                            sidecarPath:
                                detail.sidecarPath !== null
                                    ? rewriteFolderPathPrefix(
                                          detail.sidecarPath,
                                          oldPath,
                                          newPath
                                      ) ?? detail.sidecarPath
                                    : null,
                        });
                        tagsRewritten = true;
                    }
                }
                if (tagsRewritten) {
                    tagsRevision += 1;
                    allTagCounts = buildTagCountsFromMap(tagsByPath);
                }
                for (const pane of openWindows.values()) {
                    if (pane.activeFolder !== null) {
                        const rewrittenFolder = rewriteFolderPathPrefix(
                            pane.activeFolder,
                            oldPath,
                            newPath
                        );
                        if (rewrittenFolder !== null && rewrittenFolder !== pane.activeFolder) {
                            pane.activeFolder = rewrittenFolder;
                            anyStateChanged = true;
                        }
                    }
                    if (pane.selectedPath !== null) {
                        const rewrittenSelected = rewriteFolderPathPrefix(
                            pane.selectedPath,
                            oldPath,
                            newPath
                        );
                        if (rewrittenSelected !== null && rewrittenSelected !== pane.selectedPath) {
                            pane.selectedPath = rewrittenSelected;
                            anyStateChanged = true;
                        }
                    }
                    for (const selected of [...pane.selectedPaths]) {
                        const rewritten = rewriteFolderPathPrefix(selected, oldPath, newPath);
                        if (rewritten !== null && rewritten !== selected) {
                            pane.selectedPaths.delete(selected);
                            pane.selectedPaths.add(rewritten);
                            anyStateChanged = true;
                        }
                    }
                    syncSelectionStateMirror(pane);
                }
                if (anyStateChanged) {
                    onStateChanged();
                }
                scheduleVaultRefresh();
                return;
            }
            if (eventType === "folder_deleted" && singlePath !== null) {
                let anyStateChanged = false;
                const folderPrefix = `${singlePath}/`;
                for (const trackedPath of [...dimensionsByPath.keys()]) {
                    if (trackedPath === singlePath || trackedPath.startsWith(folderPrefix)) {
                        dimensionsByPath.delete(trackedPath);
                    }
                }
                for (const trackedPath of [...cacheBustByPath.keys()]) {
                    if (trackedPath === singlePath || trackedPath.startsWith(folderPrefix)) {
                        cacheBustByPath.delete(trackedPath);
                    }
                }
                let tagsDeleted = false;
                for (const trackedPath of [...tagsByPath.keys()]) {
                    if (trackedPath === singlePath || trackedPath.startsWith(folderPrefix)) {
                        tagsByPath.delete(trackedPath);
                        tagsDeleted = true;
                    }
                }
                if (tagsDeleted) {
                    tagsRevision += 1;
                    allTagCounts = buildTagCountsFromMap(tagsByPath);
                }
                for (const pane of openWindows.values()) {
                    if (
                        pane.activeFolder !== null &&
                        (pane.activeFolder === singlePath ||
                            pane.activeFolder.startsWith(folderPrefix))
                    ) {
                        pane.activeFolder = null;
                        anyStateChanged = true;
                    }
                    if (
                        pane.selectedPath !== null &&
                        (pane.selectedPath === singlePath ||
                            pane.selectedPath.startsWith(folderPrefix))
                    ) {
                        pane.selectedPath = null;
                        anyStateChanged = true;
                    }
                    for (const selected of [...pane.selectedPaths]) {
                        if (selected === singlePath || selected.startsWith(folderPrefix)) {
                            pane.selectedPaths.delete(selected);
                            anyStateChanged = true;
                        }
                    }
                    syncSelectionStateMirror(pane);
                }
                if (anyStateChanged) {
                    onStateChanged();
                }
                scheduleVaultRefresh();
                return;
            }

            const relevantPaths = [singlePath, oldPath, newPath].filter(
                (path) =>
                    typeof path === "string" &&
                    (isMediaRelativePath(path) ||
                        dimensionsByPath.has(path) ||
                        mediaByPath.has(path))
            );
            if (relevantPaths.length === 0) {
                return;
            }

            if (eventType === "vault_file_moved" && oldPath !== null && newPath !== null) {
                const previousDims = dimensionsByPath.get(oldPath);
                dimensionsByPath.delete(oldPath);
                if (previousDims) {
                    dimensionsByPath.set(newPath, previousDims);
                }
                const previousToken = cacheBustByPath.get(oldPath);
                cacheBustByPath.delete(oldPath);
                if (previousToken !== undefined) {
                    cacheBustByPath.set(newPath, previousToken);
                }
                const previousTagDetail = tagsByPath.get(oldPath);
                if (previousTagDetail) {
                    tagsByPath.delete(oldPath);
                    tagsByPath.set(newPath, {
                        ...previousTagDetail,
                        relativePath: newPath,
                    });
                    tagsRevision += 1;
                    allTagCounts = buildTagCountsFromMap(tagsByPath);
                }
                let anyStateChanged = false;
                for (const pane of openWindows.values()) {
                    if (pane.selectedPath === oldPath) {
                        pane.selectedPath = newPath;
                        anyStateChanged = true;
                    }
                    if (pane.selectedPaths.delete(oldPath)) {
                        pane.selectedPaths.add(newPath);
                        anyStateChanged = true;
                    }
                    syncSelectionStateMirror(pane);
                }
                if (anyStateChanged) {
                    onStateChanged();
                }
            } else {
                cacheBustSequence += 1;
                for (const path of relevantPaths) {
                    dimensionsByPath.delete(path);
                    cacheBustByPath.set(path, cacheBustSequence);
                }
            }
            scheduleVaultRefresh();
        },
        mount,
        refreshVaultImages,
        trimMemory() {
            for (const pane of openWindows.values()) {
                pane.filteredCache = null;
                pane.mediaUrlPool?.trimMemory();
                pane.thumbnailPool?.trimMemory();
                if (pane.isTileHidden) {
                    pane.surface?.trimMemory();
                }
            }
        },
        resetState() {
            savedWindowStates.clear();
            const preferences = normalizeGalleryPreferences(getPreferences());
            for (const pane of openWindows.values()) {
                clearPaneSearchTimer(pane);
                pane.activeFolder = null;
                pane.activeFormat = null;
                pane.mediaType = "all";
                pane.gridSize = preferences.galleryGridSize;
                pane.userOverrodeGridSize = false;
                pane.searchQuery = "";
                pane.selectedPath = null;
                pane.selectedPaths.clear();
                syncSelectionStateMirror(pane);
                pane.selectedTags = [];
                pane.untaggedOnly = false;
                pane.showCardInfo = preferences.showCardInfo;
                pane.showToolbar = preferences.showToolbar;
                pane.sortMode = "name_asc";
                pane.filteredCache = null;
                syncWindowView(pane, { preserveScrollTop: false });
            }
        },
    };
}

/**
 * Observes `stratomicon:tile-visibility` using `ui.dom.observeTileVisibility` when available,
 * falling back to a minimal local timer listener for bare unit-test mocks.
 * @param {Readonly<StratomiconUiApi> | null | undefined} ui Optional host UI kit.
 * @param {HTMLElement} container Tile window container.
 * @param {{
 *   onRestore: () => void,
 *   onTrim: () => void,
 *   onVisibilityChange: (visible: boolean, wasTrimmedByObserver: boolean) => void,
 *   signal?: AbortSignal | null,
 *   trimDelayMs: number,
 * }} options Observer callbacks and trim delay.
 * @returns {() => void}
 */
function attachTileVisibilityObserver(ui, container, options) {
    if (typeof ui?.dom?.observeTileVisibility === "function") {
        /** @type {UiTileVisibilityHandle | null} */
        let handle = null;
        handle = ui.dom.observeTileVisibility(container, {
            onRestore: options.onRestore,
            onTrim: options.onTrim,
            onVisibilityChange: (visible) => {
                options.onVisibilityChange(visible, Boolean(handle?.isTrimmed()));
            },
            signal: options.signal ?? null,
            trimDelayMs: options.trimDelayMs,
        });
        return () => handle?.dispose();
    }

    /** @type {ReturnType<typeof setTimeout> | null} */
    let trimTimerId = null;
    const clearTrimTimer = () => {
        if (trimTimerId !== null) {
            clearTimeout(trimTimerId);
            trimTimerId = null;
        }
    };
    const handleTileVisibility = (event) => {
        const visible = Boolean(
            /** @type {CustomEvent<{ visible?: boolean }>} */ (event)?.detail?.visible
        );
        clearTrimTimer();
        options.onVisibilityChange(visible, false);
        if (!visible) {
            trimTimerId = setTimeout(() => {
                trimTimerId = null;
                options.onTrim();
            }, options.trimDelayMs);
        }
    };
    container.addEventListener("stratomicon:tile-visibility", handleTileVisibility);
    return () => {
        clearTrimTimer();
        container.removeEventListener("stratomicon:tile-visibility", handleTileVisibility);
    };
}

/**
 * Builds the `WindowShell` header icon button toggling Gallery toolbar visibility.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<ShellPluginApi>} shell Host plugin shell API.
 * @param {boolean} showToolbar Initial toolbar visibility.
 * @returns {HTMLButtonElement}
 */
function buildToolbarHeaderActionButton(documentObject, shell, showToolbar) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = "tile-win-btn";
    button.setAttribute("data-action", "toggle-gallery-toolbar");
    button.setAttribute("aria-label", "Show gallery toolbar");
    syncToolbarHeaderActionButton(button, shell, showToolbar);
    return button;
}

/**
 * Creates a pane-scoped disposer registry backed by `ui.dom.createDisposableScope` when available.
 * @param {Readonly<StratomiconUiApi> | null | undefined} ui Optional host UI kit.
 * @param {AbortSignal | null} parentSignal Optional parent abort signal.
 */
function createPaneScope(ui, parentSignal) {
    if (typeof ui?.dom?.createDisposableScope === "function") {
        return ui.dom.createDisposableScope(parentSignal);
    }
    /** @type {Array<() => void>} */
    const disposers = [];
    const add = (disposer) => {
        if (typeof disposer === "function") {
            disposers.push(disposer);
        }
        return () => {};
    };
    return {
        add,
        dispose() {
            for (const runDisposer of [...disposers].reverse()) {
                runDisposer();
            }
            disposers.length = 0;
        },
        on(target, eventType, listener) {
            target?.addEventListener?.(eventType, listener);
            return add(() => target?.removeEventListener?.(eventType, listener));
        },
        signal: parentSignal,
    };
}

/**
 * Emits a best-effort `context.log.trace` performance span without throwing or recursing.
 * @param {Readonly<PluginLogApi> | null | undefined} logApi Optional plugin log API.
 * @param {string} event Event identifier.
 * @param {Record<string, unknown>} fields Structured span fields.
 */
function emitGalleryTrace(logApi, event, fields) {
    if (typeof logApi?.trace !== "function") {
        return;
    }
    try {
        void Promise.resolve(logApi.trace(event, fields, null)).catch(() => {});
    } catch {
        // Isolate diagnostic trace logging from UI execution.
    }
}

/**
 * Extracts a safe sanitized error code token without exposing raw OS paths or error messages.
 * @param {unknown} error Caught error object.
 * @returns {string}
 */
function extractSafeErrorCode(error) {
    if (error && typeof error === "object") {
        const candidate = /** @type {{ code?: unknown, name?: unknown }} */ (error);
        if (typeof candidate.code === "string" && candidate.code.trim().length > 0) {
            return candidate.code.trim().slice(0, 64);
        }
        if (typeof candidate.name === "string" && candidate.name.trim().length > 0) {
            return candidate.name.trim().slice(0, 64);
        }
    }
    return "unknown";
}

/**
 * Reads a monotonic millisecond timestamp for performance span measurements.
 * @param {StratomiconGlobalObject | null | undefined} globalObject Host global scope.
 * @returns {number}
 */
function readMonotonicMs(globalObject) {
    const perf = /** @type {{ now?: () => number } | null | undefined} */ (
        globalObject?.performance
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
 * Formats the window header badge count using image/video/item labels depending on visible media.
 * @param {ReadonlyArray<VaultFileEntry>} items Filtered media items.
 * @param {"all" | "images" | "videos"} mediaType Active media type filter.
 * @returns {string}
 */
function formatHeaderMediaCount(items, mediaType) {
    const count = items.length;
    if (mediaType === "videos") {
        return `${count} ${count === 1 ? "video" : "videos"}`;
    }
    if (mediaType === "images") {
        return `${count} ${count === 1 ? "image" : "images"}`;
    }
    let hasImage = false;
    let hasVideo = false;
    for (const item of items) {
        if (getMediaKind(item.relativePath) === "video") {
            hasVideo = true;
        } else {
            hasImage = true;
        }
        if (hasImage && hasVideo) {
            return `${count} ${count === 1 ? "item" : "items"}`;
        }
    }
    if (hasVideo && !hasImage) {
        return `${count} ${count === 1 ? "video" : "videos"}`;
    }
    return `${count} ${count === 1 ? "image" : "images"}`;
}

/**
 * Removes every entry from `map` whose key is not present in `liveKeys`, returning true if any key was deleted.
 * @template V
 * @param {Map<string, V>} map Target cache map.
 * @param {ReadonlySet<string>} liveKeys Current live vault media paths.
 * @returns {boolean}
 */
function pruneMapKeysNotInSet(map, liveKeys) {
    let removedAny = false;
    for (const key of [...map.keys()]) {
        if (!liveKeys.has(key)) {
            map.delete(key);
            removedAny = true;
        }
    }
    return removedAny;
}

/**
 * Rewrites `candidatePath` when it matches `oldFolder` or resides inside `oldFolder/`.
 * @param {string} candidatePath Vault-relative path.
 * @param {string} oldFolder Previous folder path.
 * @param {string} newFolder Updated folder path.
 * @returns {string | null}
 */
function rewriteFolderPathPrefix(candidatePath, oldFolder, newFolder) {
    if (candidatePath === oldFolder) {
        return newFolder;
    }
    const prefix = `${oldFolder}/`;
    if (candidatePath.startsWith(prefix)) {
        return `${newFolder}${candidatePath.slice(oldFolder.length)}`;
    }
    return null;
}

/**
 * Serializes the Gallery window's durable filter/selection state for `workspace_state.json`.
 * @param {GalleryWindowRuntime} pane Active window runtime.
 * @returns {Record<string, unknown>}
 */
function serializePaneState(pane) {
    return {
        activeFolder: pane.activeFolder,
        activeFormat: pane.activeFormat,
        gridSize: pane.gridSize,
        mediaType: pane.mediaType,
        searchQuery: pane.searchQuery,
        selectedPath: pane.selectedPath,
        selectedTags: [...pane.selectedTags],
        showCardInfo: pane.showCardInfo,
        showToolbar: pane.showToolbar,
        sortMode: pane.sortMode,
        untaggedOnly: pane.untaggedOnly,
    };
}

/**
 * Synchronizes pressed state, tooltip, and icon on the header toolbar toggle button.
 * @param {HTMLButtonElement} button Header action button.
 * @param {Readonly<ShellPluginApi>} shell Host plugin shell API.
 * @param {boolean} showToolbar Whether the gallery toolbar is visible.
 */
function syncToolbarHeaderActionButton(button, shell, showToolbar) {
    button.setAttribute("aria-pressed", String(showToolbar));
    button.title = showToolbar ? "Hide gallery toolbar" : "Show gallery toolbar";
    if (shell && typeof shell.createIcon === "function") {
        button.replaceChildren(shell.createIcon(showToolbar ? "eye" : "eye-off", "ui-icon-xs"));
    } else {
        button.textContent = "Toolbar";
    }
}
