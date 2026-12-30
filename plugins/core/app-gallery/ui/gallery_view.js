// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Single-window `app-gallery:gallery` Tile Window workspace controller orchestrating vault image
 * indexing, memoized filtering/sorting, closed-window memory reclamation, Left/Right `WindowShell`
 * drawers, multi-select XMP tagging, binary import, and authoritative Shell file-handler routing
 * (`shell.openVaultFile`) over the persistent virtualized surface (`gallery_grid_surface.js`).
 */

import {
    copyOrCutGalleryImage,
    handleExternalOsDrop,
    importBrowserImageFiles,
    pasteIntoGallery,
    runImageMutationAction,
} from "./gallery_actions.js";
import { renderDetailsDrawer, renderFoldersAndFiltersDrawer } from "./gallery_drawers.js";
import { createGalleryGridSurface } from "./gallery_grid_surface.js";
import {
    GALLERY_GRID_SIZES,
    IMAGE_SORT_MODES,
    buildNomImageBlockSnippet,
    collectVaultImageFiles,
    extractClipboardImageFiles,
    filterAndSortImages,
    isEditableEventTarget,
    isImageRelativePath,
    normalizeGalleryPreferences,
    splitStemExtension,
} from "./gallery_model.js";
import { clearGalleryThumbnailCache } from "./gallery_source_loader.js";
import { buildTagCountsFromMap, normalizeTagKey } from "./gallery_tags_model.js";

const EVENT_REFRESH_DEBOUNCE_MS = 120;
const GALLERY_GRID_SIZE_SET = new Set(GALLERY_GRID_SIZES);
const HIDDEN_TILE_TRIM_DELAY_MS = 15_000;
const POOL_MAX_CONCURRENT = 4;
const POOL_MAX_ENTRIES = 96;
const SEARCH_DEBOUNCE_MS = 120;

/**
 * @typedef {{
 *   allImagesRef: Array<VaultFileEntry>,
 *   folder: string | null,
 *   format: string | null,
 *   items: Array<VaultFileEntry>,
 *   query: string,
 *   selectedTagsKey: string,
 *   sort: GalleryWindowRuntime["sortMode"],
 *   tagsRevision: number,
 *   untaggedOnly: boolean,
 * }} FilteredImagesCache
 */

/**
 * @typedef {{
 *   activeFolder: string | null,
 *   activeFormat: string | null,
 *   container: HTMLElement,
 *   detailsDrawerContainer: HTMLElement | null,
 *   fileInput: HTMLInputElement,
 *   filteredCache: FilteredImagesCache | null,
 *   foldersDrawerContainer: HTMLElement | null,
 *   gridSize: "small" | "medium" | "large",
 *   isSavingTags: boolean,
 *   isTileHidden: boolean,
 *   lastFilteredCount: number,
 *   lastFilteredPaths: Array<string>,
 *   lastRenderedHeaderToolbarState: boolean | null,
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
 * Creates the single-window Gallery workspace controller for `app-gallery:gallery`.
 * @param {{
 *   context: ShellPluginContext,
 *   documentObject: Document,
 *   getPreferences: () => import("./gallery_model.js").GalleryPreferences,
 *   globalObject: StratomiconGlobalObject,
 *   hiddenTileTrimDelayMs?: number,
 *   onStateChanged: () => void,
 *   onUpdatePreference?: (key: string, value: boolean | string) => Promise<void> | void,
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
    const hiddenTileTrimDelayMs =
        typeof options.hiddenTileTrimDelayMs === "number" &&
        Number.isFinite(options.hiddenTileTrimDelayMs) &&
        options.hiddenTileTrimDelayMs >= 0
            ? options.hiddenTileTrimDelayMs
            : HIDDEN_TILE_TRIM_DELAY_MS;
    const shell = context.shell;
    const transport = context.transport;
    const filesApi = context.files;

    /** @type {Map<string, GalleryWindowRuntime>} */
    const openWindows = new Map();
    /** @type {Map<string, Record<string, unknown>>} */
    const savedWindowStates = new Map();
    /** @type {Map<string, { naturalHeight: number, naturalWidth: number }>} */
    const dimensionsByPath = new Map();
    /** @type {Map<string, number>} */
    const cacheBustByPath = new Map();
    /** @type {Array<VaultFileEntry>} */
    let allImages = [];
    /** @type {Map<string, VaultFileEntry>} */
    const imagesByPath = new Map();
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

    const getFilteredImages = (pane) => {
        const selectedTagsKey = pane.selectedTags.join("\u0000");
        const cached = pane.filteredCache;
        if (
            cached !== null &&
            cached.allImagesRef === allImages &&
            cached.tagsRevision === tagsRevision &&
            cached.folder === pane.activeFolder &&
            cached.format === pane.activeFormat &&
            cached.query === pane.searchQuery &&
            cached.selectedTagsKey === selectedTagsKey &&
            cached.sort === pane.sortMode &&
            cached.untaggedOnly === pane.untaggedOnly
        ) {
            return cached.items;
        }
        const items = filterAndSortImages(allImages, {
            folder: pane.activeFolder,
            format: pane.activeFormat,
            query: pane.searchQuery,
            selectedTags: pane.selectedTags,
            sort: pane.sortMode,
            tagsByPath,
            untaggedOnly: pane.untaggedOnly,
        });
        pane.filteredCache = {
            allImagesRef: allImages,
            folder: pane.activeFolder,
            format: pane.activeFormat,
            items,
            query: pane.searchQuery,
            selectedTagsKey,
            sort: pane.sortMode,
            tagsRevision,
            untaggedOnly: pane.untaggedOnly,
        };
        return items;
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
        allImages = [];
        imagesByPath.clear();
        allTagCounts = [];
        allVaultPaths = new Set();
        tagsByPath.clear();
        tagsRevision += 1;
        dimensionsByPath.clear();
        cacheBustByPath.clear();
    };

    const openImageViaShell = (pane, relativePath, newWindow = false) => {
        if (typeof relativePath !== "string" || relativePath.length === 0) {
            return;
        }
        const filteredPaths = getFilteredImages(pane).map((entry) => entry.relativePath);
        void shell.openVaultFile(relativePath, {
            newWindow: Boolean(newWindow),
            siblings: filteredPaths.includes(relativePath)
                ? filteredPaths
                : allImages.map((entry) => entry.relativePath),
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
                pane.thumbnailPool?.trimMemory();
            }
        }
        loadGeneration += 1;
        const currentGeneration = loadGeneration;
        const capturedEpoch = shell.getVaultEpoch?.() ?? null;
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
            allImages = collectVaultImageFiles(vaultFiles);
            imagesByPath.clear();
            const liveImagePaths = new Set();
            for (const entry of allImages) {
                imagesByPath.set(entry.relativePath, entry);
                liveImagePaths.add(entry.relativePath);
            }
            pruneMapKeysNotInSet(dimensionsByPath, liveImagePaths);
            pruneMapKeysNotInSet(cacheBustByPath, liveImagePaths);

            if (tagsListing && Array.isArray(tagsListing.files)) {
                tagsByPath.clear();
                for (const item of tagsListing.files) {
                    if (
                        item &&
                        typeof item.relativePath === "string" &&
                        liveImagePaths.has(item.relativePath)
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
            } else if (pruneMapKeysNotInSet(tagsByPath, liveImagePaths)) {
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
                syncWindowView(pane, { preserveScrollTop: true });
            }
        } catch (error) {
            if (!disposed) {
                void context.log?.warn?.("gallery.list_failed", {
                    code: String(error?.code ?? "unknown"),
                });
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
        }, EVENT_REFRESH_DEBOUNCE_MS);
    };

    const actionDeps = {
        dimensionsByPath,
        filesApi,
        getAllVaultPaths: () => allVaultPaths,
        getPreferences,
        isDisposed: () => disposed,
        isPaneOpen: (windowId) => openWindows.has(windowId),
        onOpenVaultImage: openImageViaShell,
        onStateChanged,
        refreshVaultImages,
        shell,
        syncWindowView: (pane) => syncWindowView(pane, { preserveScrollTop: true }),
    };

    const updateSingleImageTags = async (pane, entry, nextTags) => {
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
            shell.notify(
                typeof error?.message === "string" && error.message.length > 0
                    ? error.message
                    : "Could not save image tags.",
                "error"
            );
        }
    };

    const batchUpdateSelectedImageTags = async (pane, paths, addTags, removeTags) => {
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
            if (failedCount > 0) {
                shell.notify(
                    `Updated tags on ${updatedCount} image(s); ${failedCount} failed.`,
                    "warn"
                );
            } else if (updatedCount > 0) {
                shell.notify(`Updated tags on ${updatedCount} image(s).`, "success");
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
            shell.notify(
                typeof error?.message === "string" && error.message.length > 0
                    ? error.message
                    : "Could not batch-update image tags.",
                "error"
            );
        }
    };

    const syncTagsAcrossPane = (pane, changedPaths = null) => {
        if (disposed || !openWindows.has(pane.windowId)) {
            return;
        }
        const nextFiltered = getFilteredImages(pane);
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
            !isImageRelativePath(detail.relativePath)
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
            pane.selectedPath !== null ? (imagesByPath.get(pane.selectedPath) ?? null) : null;
        const selectedList = [...pane.selectedPaths];
        const clipInfo = shell.clipboard?.getInfo?.() ?? null;
        const canPaste = Boolean(
            clipInfo?.hasContent &&
                Array.isArray(clipInfo.types) &&
                (clipInfo.types.includes("stratomicon/vault-files") ||
                    clipInfo.types.includes("stratomicon/system-fs-entries"))
        );
        renderDetailsDrawer({
            allTagCounts,
            canPaste,
            container: pane.detailsDrawerContainer,
            dimensionsByPath,
            documentObject,
            isSavingTags: pane.isSavingTags,
            onBatchUpdateTags:
                typeof filesApi?.batchUpdateVaultFileTags === "function"
                    ? (paths, addTags, removeTags) => {
                          void batchUpdateSelectedImageTags(pane, paths, addTags, removeTags);
                      }
                    : undefined,
            onChangeTags:
                typeof filesApi?.setVaultFileTags === "function"
                    ? (entry, nextTags) => {
                          void updateSingleImageTags(pane, entry, nextTags);
                      }
                    : undefined,
            onClearMultiSelect: () => clearMultiSelect(pane),
            onCopy: (entry) => void copyOrCutGalleryImage(actionDeps, entry, "copy"),
            onCopyNomBlock: (entry) => {
                void shell
                    .copyText(
                        buildNomImageBlockSnippet(
                            entry.relativePath,
                            splitStemExtension(entry.fileName).stem
                        )
                    )
                    .then((copied) => {
                        if (copied) {
                            shell.notify("Copied .nom image block.", "info");
                        }
                    });
            },
            onCopyPath: (entry) => {
                void shell.copyText(entry.relativePath).then((copied) => {
                    if (copied) {
                        shell.notify("Copied image path.", "info");
                    }
                });
            },
            onCut: (entry) => void copyOrCutGalleryImage(actionDeps, entry, "cut"),
            onDelete: (entry) => void runImageMutationAction(actionDeps, pane, "delete", entry),
            onMove: (entry) => void runImageMutationAction(actionDeps, pane, "move", entry),
            onOpenExternally: (entry) => {
                void transport?.openFileExternally?.(entry.relativePath).catch((error) => {
                    shell.notify(
                        typeof error?.message === "string"
                            ? error.message
                            : "Could not open image externally.",
                        "warn"
                    );
                });
            },
            onOpenImage: (entry, newWindow) => {
                openImageViaShell(pane, entry.relativePath, newWindow);
            },
            onPaste: () => void pasteIntoGallery(actionDeps, pane),
            onRename: (entry) => void runImageMutationAction(actionDeps, pane, "rename", entry),
            onRevealInExplorer: (entry) => {
                void transport?.revealFileInExplorer?.(entry.relativePath).catch((error) => {
                    shell.notify(
                        typeof error?.message === "string"
                            ? error.message
                            : "Could not reveal image in explorer.",
                        "warn"
                    );
                });
            },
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
            allImages,
            allTagCounts,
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
                }, SEARCH_DEBOUNCE_MS);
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

    const syncWindowHeader = (pane, filteredCount) => {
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
            pane.showToolbar
                ? `${filteredCount} ${filteredCount === 1 ? "image" : "images"}`
                : null,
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
                void context.log?.warn?.("gallery.preference_save_failed", {
                    key,
                    reason:
                        typeof error?.message === "string" && error.message.length > 0
                            ? error.message
                            : "Could not save gallery preference.",
                });
            }
        });
    };

    const applyPaneDisplayState = (pane) => {
        pane.surface?.syncDisplayState({
            gridSize: pane.gridSize,
            showCardInfo: pane.showCardInfo,
            showToolbar: pane.showToolbar,
            sortMode: pane.sortMode,
        });
        syncWindowHeader(pane, pane.lastFilteredCount);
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

    const clearMultiSelect = (pane) => {
        pane.selectedPaths.clear();
        if (pane.selectedPath !== null) {
            pane.selectedPaths.add(pane.selectedPath);
        }
        pane.surface?.syncSelectionUi();
        syncDetailsDrawer(pane);
    };

    const selectGalleryCard = (pane, _cardElement, relativePath, modifiers = {}) => {
        const isToggle = Boolean(modifiers.toggle);
        const isRange = Boolean(modifiers.range);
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
        pane.surface?.syncSelectionUi();
        syncDetailsDrawer(pane);
        onStateChanged();
    };

    const syncWindowView = (pane, viewOptions = {}) => {
        if (disposed || !openWindows.has(pane.windowId)) {
            return;
        }
        const filteredImages = getFilteredImages(pane);
        pane.lastFilteredPaths = filteredImages.map((entry) => entry.relativePath);
        syncWindowHeader(pane, filteredImages.length);
        syncFoldersDrawer(pane);
        syncDetailsDrawer(pane);
        pane.surface?.syncDisplayState({
            gridSize: pane.gridSize,
            showCardInfo: pane.showCardInfo,
            showToolbar: pane.showToolbar,
            sortMode: pane.sortMode,
        });
        pane.surface?.updateItems(filteredImages, allImages.length, {
            preserveScrollTop: viewOptions.preserveScrollTop !== false,
        });
    };

    const hydratePaneFromSavedState = (pane, saved) => {
        const preferences = normalizeGalleryPreferences(getPreferences());
        pane.activeFolder = typeof saved?.activeFolder === "string" ? saved.activeFolder : null;
        pane.activeFormat = typeof saved?.activeFormat === "string" ? saved.activeFormat : null;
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
        fileInput.accept = "image/*";
        fileInput.multiple = true;
        fileInput.hidden = true;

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
            scope: createPaneScope(context.ui, signal ?? context.signal ?? null),
            searchDebounceTimerId: null,
            searchQuery: typeof saved?.searchQuery === "string" ? saved.searchQuery : "",
            selectedPath:
                typeof saved?.selectedPath === "string" && saved.selectedPath.length > 0
                    ? saved.selectedPath
                    : null,
            selectedPaths: new Set(
                typeof saved?.selectedPath === "string" && saved.selectedPath.length > 0
                    ? [saved.selectedPath]
                    : []
            ),
            selectedTags: Array.isArray(saved?.selectedTags)
                ? saved.selectedTags
                      .filter((tag) => typeof tag === "string" && tag.trim().length > 0)
                      .map((tag) => normalizeTagKey(tag))
                : [],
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
        openWindows.set(windowId, pane);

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
            onCardClick: (cardElement, relativePath, modifiers) => {
                selectGalleryCard(pane, cardElement, relativePath, modifiers);
            },
            onCardOpen: (relativePath, newWindow) => {
                openImageViaShell(pane, relativePath, newWindow);
            },
            onClearMultiSelect: () => clearMultiSelect(pane),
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
            onOpenBatchTags: () => {
                pane.windowShell.setDrawerOpen?.("right", true);
                pane.windowShell.activateDrawerView?.("right", "details");
                syncDetailsDrawer(pane);
            },
            onRefreshClick: () => {
                void refreshVaultImages({ bustCache: true });
            },
            onSelectAllVisible: () => {
                const visible = getFilteredImages(pane);
                pane.selectedPaths.clear();
                for (const item of visible) {
                    pane.selectedPaths.add(item.relativePath);
                }
                if (pane.selectedPath === null && visible.length > 0) {
                    pane.selectedPath = visible[0].relativePath;
                }
                pane.surface?.syncSelectionUi();
                syncDetailsDrawer(pane);
            },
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
            pane.scope.add(
                windowShell.registerClipboardTarget({
                    accepts: ["stratomicon/vault-files", "stratomicon/system-fs-entries"],
                    onCopy: () => {
                        const selected =
                            pane.selectedPath !== null
                                ? (imagesByPath.get(pane.selectedPath) ?? null)
                                : null;
                        if (selected === null) {
                            return null;
                        }
                        return {
                            dataByType: {
                                "stratomicon/vault-files": {
                                    entries: [
                                        {
                                            isDir: false,
                                            mimeType: selected.mimeType ?? null,
                                            relativePath: selected.relativePath,
                                        },
                                    ],
                                },
                                "text/plain": selected.relativePath,
                            },
                            effect: "copy",
                            types: ["stratomicon/vault-files", "text/plain"],
                        };
                    },
                    onCut: () => {
                        const selected =
                            pane.selectedPath !== null
                                ? (imagesByPath.get(pane.selectedPath) ?? null)
                                : null;
                        if (selected === null) {
                            return null;
                        }
                        return {
                            dataByType: {
                                "stratomicon/vault-files": {
                                    entries: [
                                        {
                                            isDir: false,
                                            mimeType: selected.mimeType ?? null,
                                            relativePath: selected.relativePath,
                                        },
                                    ],
                                },
                                "text/plain": selected.relativePath,
                            },
                            effect: "cut",
                            types: ["stratomicon/vault-files", "text/plain"],
                        };
                    },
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

        const onPaste = (event) => {
            const clipboardEvent = /** @type {ClipboardEvent} */ (event);
            if (isEditableEventTarget(clipboardEvent.target)) {
                return;
            }
            const files = extractClipboardImageFiles(clipboardEvent);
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

        pane.scope.on(container, "paste", onPaste);
        pane.scope.on(container, "dragover", onDragOver);
        pane.scope.on(container, "dragleave", onDragLeave);
        pane.scope.on(container, "drop", onDrop);
        pane.scope.add(
            attachTileVisibilityObserver(context.ui, container, {
                onRestore: restoreVisibleThumbnails,
                onTrim: () => {
                    if (!disposed && pane.isTileHidden && openWindows.has(pane.windowId)) {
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
            openWindows.delete(windowId);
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
                pane.thumbnailPool?.trimMemory();
                pane.activeFolder = null;
                pane.activeFormat = null;
                pane.searchQuery = "";
                pane.selectedPath = null;
                pane.selectedPaths.clear();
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
                        (path) => typeof path === "string" && isImageRelativePath(path)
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
                    (isImageRelativePath(path) ||
                        dimensionsByPath.has(path) ||
                        imagesByPath.has(path))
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
        resetState() {
            savedWindowStates.clear();
            const preferences = normalizeGalleryPreferences(getPreferences());
            for (const pane of openWindows.values()) {
                clearPaneSearchTimer(pane);
                pane.activeFolder = null;
                pane.activeFormat = null;
                pane.gridSize = preferences.galleryGridSize;
                pane.userOverrodeGridSize = false;
                pane.searchQuery = "";
                pane.selectedPath = null;
                pane.selectedPaths.clear();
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
 * Removes every entry from `map` whose key is not present in `liveKeys`, returning true if any key was deleted.
 * @template V
 * @param {Map<string, V>} map Target cache map.
 * @param {ReadonlySet<string>} liveKeys Current live vault image paths.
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
