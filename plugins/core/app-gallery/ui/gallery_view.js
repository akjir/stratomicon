// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Single-window `app-gallery:gallery` Tile Window workspace controller providing a responsive
 * vault image overview grid, Left/Right `WindowShell` drawers, lazy thumbnail loading,
 * drag-and-drop / paste / OS-drop binary import, and authoritative Shell file-handler routing
 * (`shell.openVaultFile`) to open images in `app-images:viewer` or user-configured handlers.
 */

import {
    copyOrCutGalleryImage,
    handleExternalOsDrop,
    importBrowserImageFiles,
    pasteIntoGallery,
    runImageMutationAction,
} from "./gallery_actions.js";
import { renderDetailsDrawer, renderFoldersAndFiltersDrawer } from "./gallery_drawers.js";
import {
    GALLERY_GRID_SIZES,
    IMAGE_SORT_MODES,
    buildNomImageBlockSnippet,
    collectVaultImageFiles,
    extractClipboardImageFiles,
    filterAndSortImages,
    formatByteSize,
    getImageFormatBadge,
    isEditableEventTarget,
    isImageRelativePath,
    normalizeGalleryPreferences,
    splitStemExtension,
} from "./gallery_model.js";
import {
    clearGalleryThumbnailCache,
    createManagedGalleryLoader,
} from "./gallery_source_loader.js";
import { buildTagCountsFromMap, normalizeTagKey } from "./gallery_tags_model.js";

const EAGER_THUMBNAIL_FALLBACK_CAP = 60;
const EVENT_REFRESH_DEBOUNCE_MS = 120;
const HIDDEN_TILE_TRIM_DELAY_MS = 15_000;
const SEARCH_DEBOUNCE_MS = 120;
const SORT_LABELS = Object.freeze([
    ["name_asc", "Name A-Z"],
    ["name_desc", "Name Z-A"],
    ["modified_desc", "Newest"],
    ["size_desc", "Largest"],
]);

/**
 * @typedef {{
 *   activeCardElement: HTMLElement | null,
 *   activeFolder: string | null,
 *   activeFormat: string | null,
 *   barElement: HTMLDivElement | null,
 *   batchBarElement: HTMLDivElement | null,
 *   cardElementsByPath: Map<string, HTMLElement>,
 *   cardInfoButtonElement: HTMLButtonElement | null,
 *   container: HTMLElement,
 *   detailsDrawerContainer: HTMLElement | null,
 *   fileInput: HTMLInputElement,
 *   foldersDrawerContainer: HTMLElement | null,
 *   gridElement: HTMLElement | null,
 *   gridSize: "small" | "medium" | "large",
 *   gridSizeSelectElement: HTMLSelectElement | null,
 *   intersectingLoaders: Set<ReturnType<typeof createManagedGalleryLoader>>,
 *   isSavingTags: boolean,
 *   isTileHidden: boolean,
 *   lastFilteredCount: number,
 *   lastFilteredPaths: Array<string>,
 *   lastRenderedHeaderToolbarState: boolean | null,
 *   rootElement: HTMLDivElement | null,
 *   scope: {
 *     add: (disposer: (() => void) | null | undefined) => () => void,
 *     dispose: () => void,
 *     on: (target: EventTarget | null | undefined, eventType: string, listener: (event: any) => void) => () => void,
 *     signal: AbortSignal | null,
 *   },
 *   scrollElement: HTMLElement | null,
 *   searchDebounceTimerId: ReturnType<typeof setTimeout> | null,
 *   searchQuery: string,
 *   selectedPath: string | null,
 *   selectedPaths: Set<string>,
 *   selectedTags: Array<string>,
 *   showCardInfo: boolean,
 *   showToolbar: boolean,
 *   sortMode: "name_asc" | "name_desc" | "modified_desc" | "size_desc",
 *   thumbnailLoaders: Array<ReturnType<typeof createManagedGalleryLoader>>,
 *   thumbnailObserver: IntersectionObserver | null,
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
    /** @type {Array<VaultTagCount>} */
    let allTagCounts = [];
    let allVaultPaths = new Set();
    /** @type {Map<string, VaultFileTagDetail>} */
    const tagsByPath = new Map();
    let cacheBustSequence = 0;
    let disposed = false;
    let globalCacheBustToken = 0;
    let loadGeneration = 0;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let eventRefreshTimerId = null;

    const getFilteredImages = (pane) =>
        filterAndSortImages(allImages, {
            folder: pane.activeFolder,
            format: pane.activeFormat,
            query: pane.searchQuery,
            selectedTags: pane.selectedTags,
            sort: pane.sortMode,
            tagsByPath,
            untaggedOnly: pane.untaggedOnly,
        });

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

    const disposeThumbnailResources = (pane) => {
        if (pane.thumbnailObserver !== null) {
            pane.thumbnailObserver.disconnect();
            pane.thumbnailObserver = null;
        }
        pane.activeCardElement = null;
        pane.barElement = null;
        pane.batchBarElement = null;
        pane.cardElementsByPath.clear();
        pane.cardInfoButtonElement = null;
        pane.gridElement = null;
        pane.gridSizeSelectElement = null;
        pane.rootElement = null;
        pane.scrollElement = null;
        pane.intersectingLoaders.clear();
        for (const loader of pane.thumbnailLoaders) {
            loader.dispose();
        }
        pane.thumbnailLoaders.length = 0;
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
        clearEventRefreshTimer();
        if (refreshOptions?.bustCache) {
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
                currentGeneration !== loadGeneration ||
                (capturedEpoch !== null && (shell.getVaultEpoch?.() ?? null) !== capturedEpoch)
            ) {
                return;
            }
            allVaultPaths = new Set(vaultFiles.map((entry) => entry.relativePath));
            allImages = collectVaultImageFiles(vaultFiles);
            if (tagsListing && Array.isArray(tagsListing.files)) {
                tagsByPath.clear();
                for (const item of tagsListing.files) {
                    if (item && typeof item.relativePath === "string") {
                        tagsByPath.set(item.relativePath, {
                            relativePath: item.relativePath,
                            sidecarPath: item.sidecarPath ?? null,
                            source: item.source ?? "none",
                            tags: Array.isArray(item.tags) ? [...item.tags] : [],
                        });
                    }
                }
                allTagCounts = Array.isArray(tagsListing.tagCounts)
                    ? tagsListing.tagCounts
                    : buildTagCountsFromMap(tagsByPath);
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
                syncWindowView(pane);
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
        clearEventRefreshTimer();
        eventRefreshTimerId = setTimeout(() => {
            eventRefreshTimerId = null;
            if (!disposed) {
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
        syncWindowView: (pane) => syncWindowView(pane),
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
            syncWindowView(pane);
            return;
        }
        syncFoldersDrawer(pane);
        syncDetailsDrawer(pane);
        if (Array.isArray(changedPaths) && changedPaths.length > 0) {
            for (const relativePath of changedPaths) {
                const cardElement = pane.cardElementsByPath.get(relativePath);
                if (cardElement) {
                    updateCardTagPill(
                        documentObject,
                        cardElement,
                        tagsByPath.get(relativePath)?.tags ?? []
                    );
                }
            }
            return;
        }
        for (const [relativePath, cardElement] of pane.cardElementsByPath.entries()) {
            updateCardTagPill(
                documentObject,
                cardElement,
                tagsByPath.get(relativePath)?.tags ?? []
            );
        }
    };

    const applyTagDetailUpdate = (detail) => {
        if (!detail || typeof detail.relativePath !== "string") {
            return;
        }
        tagsByPath.set(detail.relativePath, {
            relativePath: detail.relativePath,
            sidecarPath: detail.sidecarPath ?? null,
            source: detail.source ?? "none",
            tags: Array.isArray(detail.tags) ? [...detail.tags] : [],
        });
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
            allImages.find((entry) => entry.relativePath === pane.selectedPath) ?? null;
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
                syncWindowView(pane);
                onStateChanged();
            },
            onSearchChange: (nextQuery) => {
                pane.searchQuery = nextQuery;
                clearPaneSearchTimer(pane);
                pane.searchDebounceTimerId = setTimeout(() => {
                    pane.searchDebounceTimerId = null;
                    if (!disposed && openWindows.has(pane.windowId)) {
                        syncWindowView(pane);
                        onStateChanged();
                    }
                }, SEARCH_DEBOUNCE_MS);
            },
            onSelectFolder: (folder) => {
                pane.activeFolder = folder;
                syncWindowView(pane);
                onStateChanged();
            },
            onSelectFormat: (format) => {
                pane.activeFormat = format;
                syncWindowView(pane);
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
                syncWindowView(pane);
                onStateChanged();
            },
            onToggleUntagged: () => {
                pane.untaggedOnly = !pane.untaggedOnly;
                if (pane.untaggedOnly) {
                    pane.selectedTags = [];
                }
                syncWindowView(pane);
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
        if (pane.rootElement !== null) {
            pane.rootElement.setAttribute("data-show-info", String(pane.showCardInfo));
            pane.rootElement.setAttribute("data-show-toolbar", String(pane.showToolbar));
        }
        if (pane.gridElement !== null) {
            pane.gridElement.setAttribute("data-show-info", String(pane.showCardInfo));
        }
        if (pane.barElement !== null) {
            pane.barElement.hidden = !pane.showToolbar;
        }
        if (pane.cardInfoButtonElement !== null) {
            pane.cardInfoButtonElement.setAttribute("aria-pressed", String(pane.showCardInfo));
            pane.cardInfoButtonElement.title = pane.showCardInfo
                ? "Hide image filename, format, and size on cards"
                : "Show image filename, format, and size on cards";
        }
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

    const syncBatchSelectionUi = (pane) => {
        const multiCount = pane.selectedPaths.size;
        if (pane.gridElement !== null) {
            pane.gridElement.setAttribute("data-multi-select", String(multiCount > 1));
        }
        for (const [path, card] of pane.cardElementsByPath.entries()) {
            const isSelected = pane.selectedPaths.has(path) || pane.selectedPath === path;
            if (isSelected) {
                card.classList?.add("is-selected");
            } else {
                card.classList?.remove("is-selected");
            }
            const badge = card.querySelector?.('[data-action="toggle-select-card"]');
            if (badge) {
                badge.textContent = isSelected ? "✓" : "";
                badge.setAttribute("aria-pressed", isSelected ? "true" : "false");
            }
        }
        if (pane.batchBarElement !== null) {
            pane.batchBarElement.hidden = multiCount < 2;
            const countSpan = pane.batchBarElement.querySelector?.("[data-batch-count]");
            if (countSpan) {
                countSpan.textContent = `${multiCount} images selected`;
            }
        }
    };

    const clearMultiSelect = (pane) => {
        pane.selectedPaths.clear();
        if (pane.selectedPath !== null) {
            pane.selectedPaths.add(pane.selectedPath);
        }
        syncBatchSelectionUi(pane);
        syncDetailsDrawer(pane);
    };

    const selectGalleryCard = (pane, cardElement, relativePath, modifiers = {}) => {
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
                pane.activeCardElement = cardElement;
                syncBatchSelectionUi(pane);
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
            pane.activeCardElement = cardElement;
            syncBatchSelectionUi(pane);
            syncDetailsDrawer(pane);
            onStateChanged();
            return;
        }
        pane.selectedPaths.clear();
        pane.selectedPaths.add(relativePath);
        pane.selectedPath = relativePath;
        pane.activeCardElement = cardElement;
        syncBatchSelectionUi(pane);
        syncDetailsDrawer(pane);
        onStateChanged();
    };

    const renderGallerySurface = (pane, filteredImages, renderOptions = {}) => {
        const savedScrollTop =
            renderOptions.preserveScrollTop && pane.scrollElement !== null
                ? pane.scrollElement.scrollTop
                : 0;
        disposeThumbnailResources(pane);

        const root = documentObject.createElement("div");
        root.className = "app-gallery-root";
        root.tabIndex = 0;
        root.setAttribute("data-show-info", String(pane.showCardInfo));
        root.setAttribute("data-show-toolbar", String(pane.showToolbar));
        pane.rootElement = root;

        const layout = documentObject.createElement("div");
        layout.className = "app-gallery-layout";

        const bar = documentObject.createElement("div");
        bar.className = "app-gallery-bar";
        bar.hidden = !pane.showToolbar;
        pane.barElement = bar;

        const importButton = documentObject.createElement("button");
        importButton.type = "button";
        importButton.className = "btn btn-xs btn-primary";
        importButton.setAttribute("data-action", "import-images");
        importButton.textContent = "Import";
        importButton.addEventListener("click", () => {
            pane.fileInput.value = "";
            pane.fileInput.click();
        });

        const gridSizeSelect = documentObject.createElement("select");
        gridSizeSelect.className = "select-input app-gallery-bar-select";
        gridSizeSelect.setAttribute("aria-label", "Thumbnail size");
        for (const gridSize of GALLERY_GRID_SIZES) {
            const optionElement = documentObject.createElement("option");
            optionElement.value = gridSize;
            optionElement.textContent = gridSize.charAt(0).toUpperCase() + gridSize.slice(1);
            gridSizeSelect.appendChild(optionElement);
        }
        gridSizeSelect.value = pane.gridSize;
        pane.gridSizeSelectElement = gridSizeSelect;
        gridSizeSelect.addEventListener("change", () => {
            const previousBucket = resolveThumbnailBucketForGridSize(pane.gridSize);
            const restoreGridSizeFocus = documentObject.activeElement === gridSizeSelect;
            pane.userOverrodeGridSize = true;
            pane.gridSize = /** @type {GalleryWindowRuntime["gridSize"]} */ (gridSizeSelect.value);
            const nextBucket = resolveThumbnailBucketForGridSize(pane.gridSize);
            if (previousBucket !== nextBucket && pane.gridElement !== null) {
                renderGallerySurface(pane, getFilteredImages(pane), {
                    preserveScrollTop: true,
                    restoreGridSizeFocus,
                });
            } else {
                pane.gridElement?.setAttribute("data-grid-size", pane.gridSize);
            }
            onStateChanged();
        });

        const sortSelect = documentObject.createElement("select");
        sortSelect.className = "select-input app-gallery-bar-select";
        sortSelect.setAttribute("aria-label", "Sort images");
        for (const [value, label] of SORT_LABELS) {
            const optionElement = documentObject.createElement("option");
            optionElement.value = value;
            optionElement.textContent = label;
            sortSelect.appendChild(optionElement);
        }
        sortSelect.value = pane.sortMode;
        sortSelect.addEventListener("change", () => {
            pane.sortMode = /** @type {GalleryWindowRuntime["sortMode"]} */ (sortSelect.value);
            syncWindowView(pane);
            onStateChanged();
        });

        const cardInfoButton = documentObject.createElement("button");
        cardInfoButton.type = "button";
        cardInfoButton.className = "btn btn-xs app-gallery-toggle-btn";
        cardInfoButton.setAttribute("data-action", "toggle-card-info");
        cardInfoButton.setAttribute("aria-pressed", String(pane.showCardInfo));
        cardInfoButton.title = pane.showCardInfo
            ? "Hide image filename, format, and size on cards"
            : "Show image filename, format, and size on cards";
        cardInfoButton.textContent = "Card info";
        pane.cardInfoButtonElement = cardInfoButton;
        cardInfoButton.addEventListener("click", () => {
            togglePaneCardInfo(pane);
        });

        const refreshButton = documentObject.createElement("button");
        refreshButton.type = "button";
        refreshButton.className = "btn btn-xs";
        refreshButton.setAttribute("data-action", "refresh-gallery");
        refreshButton.textContent = "Refresh";
        refreshButton.addEventListener("click", () =>
            void refreshVaultImages({ bustCache: true })
        );

        const countLabel = documentObject.createElement("span");
        countLabel.className = "app-gallery-meta app-gallery-bar-count";
        countLabel.textContent = `${filteredImages.length} of ${allImages.length}`;

        bar.append(
            importButton,
            pane.fileInput,
            gridSizeSelect,
            sortSelect,
            cardInfoButton,
            refreshButton,
            countLabel
        );
        layout.appendChild(bar);

        const batchBar = documentObject.createElement("div");
        batchBar.className = "app-gallery-batch-bar";
        batchBar.setAttribute("data-batch-bar", "");
        batchBar.hidden = pane.selectedPaths.size < 2;
        const batchCount = documentObject.createElement("span");
        batchCount.className = "app-gallery-batch-count";
        batchCount.setAttribute("data-batch-count", "");
        batchCount.textContent = `${pane.selectedPaths.size} images selected`;
        const batchTagBtn = documentObject.createElement("button");
        batchTagBtn.type = "button";
        batchTagBtn.className = "btn btn-xs btn-primary";
        batchTagBtn.setAttribute("data-action", "open-batch-tags");
        batchTagBtn.textContent = "Tag selected";
        batchTagBtn.addEventListener("click", () => {
            pane.windowShell.setDrawerOpen?.("right", true);
            pane.windowShell.activateDrawerView?.("right", "details");
            syncDetailsDrawer(pane);
        });
        const selectAllBtn = documentObject.createElement("button");
        selectAllBtn.type = "button";
        selectAllBtn.className = "btn btn-xs";
        selectAllBtn.setAttribute("data-action", "select-all-visible");
        selectAllBtn.textContent = "Select all";
        selectAllBtn.addEventListener("click", () => {
            pane.selectedPaths.clear();
            for (const item of filteredImages) {
                pane.selectedPaths.add(item.relativePath);
            }
            if (pane.selectedPath === null && filteredImages.length > 0) {
                pane.selectedPath = filteredImages[0].relativePath;
            }
            syncBatchSelectionUi(pane);
            syncDetailsDrawer(pane);
        });
        const clearSelectBtn = documentObject.createElement("button");
        clearSelectBtn.type = "button";
        clearSelectBtn.className = "btn btn-xs";
        clearSelectBtn.setAttribute("data-action", "clear-selection-bar");
        clearSelectBtn.textContent = "Clear";
        clearSelectBtn.addEventListener("click", () => clearMultiSelect(pane));
        batchBar.append(batchCount, batchTagBtn, selectAllBtn, clearSelectBtn);
        pane.batchBarElement = batchBar;
        layout.appendChild(batchBar);

        pane.lastFilteredPaths = filteredImages.map((entry) => entry.relativePath);

        /** @type {HTMLDivElement | null} */
        let mountedScrollContainer = null;

        if (filteredImages.length === 0) {
            const empty = documentObject.createElement("div");
            empty.className = "app-gallery-empty-state";
            const emptyHeading = documentObject.createElement("div");
            emptyHeading.className = "app-gallery-empty-title";
            emptyHeading.textContent =
                allImages.length === 0 ? "No images in this vault" : "No matching images";
            const emptyCopy = documentObject.createElement("p");
            emptyCopy.className = "app-gallery-empty-copy";
            emptyCopy.textContent =
                allImages.length === 0
                    ? "Import images, drag image files onto this window, or paste from your clipboard (Ctrl+V)."
                    : "Clear or adjust your folder, format, or search filter.";
            empty.append(emptyHeading, emptyCopy);
            layout.appendChild(empty);
        } else {
            const grid = documentObject.createElement("div");
            grid.className = "app-gallery-grid";
            grid.setAttribute("data-grid-size", pane.gridSize);
            grid.setAttribute("data-show-info", String(pane.showCardInfo));
            grid.setAttribute("data-multi-select", String(pane.selectedPaths.size > 1));
            pane.gridElement = grid;

            const scrollContainer = documentObject.createElement("div");
            scrollContainer.className = "app-gallery-scroll";
            pane.scrollElement = scrollContainer;
            mountedScrollContainer = scrollContainer;

            /** @type {WeakMap<Element, { enter: () => void, leave: () => void }>} */
            const cardLoaderBindings = new WeakMap();
            const IntersectionObserverCtor = /** @type {typeof IntersectionObserver | undefined} */ (
                globalObject?.IntersectionObserver
            );
            const observer =
                typeof IntersectionObserverCtor === "function"
                    ? new IntersectionObserverCtor(
                          (entries) => {
                              for (const entry of entries) {
                                  const binding = cardLoaderBindings.get(entry.target);
                                  if (!binding) {
                                      continue;
                                  }
                                  if (entry.isIntersecting) {
                                      binding.enter();
                                  } else {
                                      binding.leave();
                                  }
                              }
                          },
                          { root: scrollContainer, rootMargin: "240px 0px" }
                      )
                    : null;
            pane.thumbnailObserver = observer;

            const fragment = documentObject.createDocumentFragment();
            let eagerLoadedCount = 0;
            const thumbnailSize = resolveThumbnailBucketForGridSize(pane.gridSize);
            for (const entry of filteredImages) {
                const isSelected =
                    pane.selectedPaths.has(entry.relativePath) ||
                    pane.selectedPath === entry.relativePath;
                const built = buildGalleryCardElement({
                    documentObject,
                    entry,
                    isSelected,
                    tags: tagsByPath.get(entry.relativePath)?.tags ?? [],
                });
                pane.cardElementsByPath.set(entry.relativePath, built.card);
                /** @type {ReturnType<typeof createManagedGalleryLoader> | null} */
                let cardLoader = null;
                let isLoaded = false;
                const ensureCardLoader = () => {
                    if (cardLoader !== null) {
                        return cardLoader;
                    }
                    cardLoader = createManagedGalleryLoader({
                        canRestore: () =>
                            !pane.isTileHidden &&
                            (pane.thumbnailObserver === null ||
                                (cardLoader !== null && pane.intersectingLoaders.has(cardLoader))),
                        globalObject,
                        imageElement: built.image,
                        onError: (message, code) => {
                            built.card.setAttribute("data-thumbnail-error", code || "failed");
                            built.card.title = message;
                        },
                        onLoaded: ({ animated, naturalHeight, naturalWidth }) => {
                            built.card.removeAttribute("data-thumbnail-error");
                            if (animated) {
                                built.card.setAttribute("data-thumbnail-animated", "true");
                            }
                            if (naturalWidth > 0 && naturalHeight > 0) {
                                dimensionsByPath.set(entry.relativePath, {
                                    naturalHeight,
                                    naturalWidth,
                                });
                                if (pane.selectedPath === entry.relativePath) {
                                    syncDetailsDrawer(pane);
                                }
                            }
                        },
                        size: thumbnailSize,
                        thumbnailPool: pane.thumbnailPool,
                        thumbnails: context.thumbnails ?? null,
                        transport,
                    });
                    pane.thumbnailLoaders.push(cardLoader);
                    return cardLoader;
                };
                if (isSelected) {
                    pane.activeCardElement = built.card;
                }
                const cacheBustToken = resolveCacheBustToken(entry.relativePath);
                if (observer !== null) {
                    cardLoaderBindings.set(built.card, {
                        enter: () => {
                            const loader = ensureCardLoader();
                            pane.intersectingLoaders.add(loader);
                            if (!isLoaded) {
                                isLoaded = true;
                                loader.load(entry.relativePath, { cacheBustToken });
                            }
                        },
                        leave: () => {
                            if (cardLoader !== null) {
                                pane.intersectingLoaders.delete(cardLoader);
                            }
                            if (isLoaded) {
                                isLoaded = false;
                                cardLoader?.unload();
                            }
                        },
                    });
                    observer.observe(built.card);
                } else if (eagerLoadedCount < EAGER_THUMBNAIL_FALLBACK_CAP) {
                    ensureCardLoader().load(entry.relativePath, { cacheBustToken });
                    eagerLoadedCount += 1;
                }
                fragment.appendChild(built.card);
            }
            grid.appendChild(fragment);

            const resolveCardFromEvent = (event) => {
                const target = /** @type {HTMLElement | null} */ (event.target);
                return target ? findAncestorCard(target, grid) : null;
            };
            grid.addEventListener("click", (event) => {
                const mouseEvent = /** @type {MouseEvent} */ (event);
                const target = /** @type {HTMLElement | null} */ (event.target);
                const card = resolveCardFromEvent(event);
                const relativePath = card?.getAttribute("data-relative-path");
                if (card && relativePath) {
                    const clickedSelectBadge = Boolean(
                        target?.getAttribute?.("data-action") === "toggle-select-card" ||
                            target?.closest?.('[data-action="toggle-select-card"]')
                    );
                    selectGalleryCard(pane, card, relativePath, {
                        range: Boolean(mouseEvent.shiftKey),
                        toggle: Boolean(
                            clickedSelectBadge || mouseEvent.ctrlKey || mouseEvent.metaKey
                        ),
                    });
                }
            });
            grid.addEventListener("dblclick", (event) => {
                const mouseEvent = /** @type {MouseEvent} */ (event);
                const card = resolveCardFromEvent(event);
                const relativePath = card?.getAttribute("data-relative-path");
                if (card && relativePath) {
                    selectGalleryCard(pane, card, relativePath);
                    openImageViaShell(
                        pane,
                        relativePath,
                        Boolean(mouseEvent.ctrlKey || mouseEvent.metaKey)
                    );
                }
            });
            grid.addEventListener("keydown", (event) => {
                const keyboardEvent = /** @type {KeyboardEvent} */ (event);
                const card = resolveCardFromEvent(event);
                const relativePath = card?.getAttribute("data-relative-path");
                if (!card || !relativePath) {
                    return;
                }
                if (keyboardEvent.key === "Enter") {
                    keyboardEvent.preventDefault();
                    selectGalleryCard(pane, card, relativePath);
                    openImageViaShell(
                        pane,
                        relativePath,
                        Boolean(keyboardEvent.ctrlKey || keyboardEvent.metaKey)
                    );
                } else if (keyboardEvent.key === " ") {
                    keyboardEvent.preventDefault();
                    selectGalleryCard(pane, card, relativePath);
                }
            });

            scrollContainer.appendChild(grid);
            layout.appendChild(scrollContainer);
        }

        root.appendChild(layout);
        pane.container.replaceChildren(root);
        if (mountedScrollContainer !== null && savedScrollTop > 0) {
            mountedScrollContainer.scrollTop = savedScrollTop;
        }
        if (renderOptions.restoreGridSizeFocus && typeof gridSizeSelect.focus === "function") {
            gridSizeSelect.focus({ preventScroll: true });
        }
    };

    const syncWindowView = (pane) => {
        if (disposed || !openWindows.has(pane.windowId)) {
            return;
        }
        const filteredImages = getFilteredImages(pane);
        syncWindowHeader(pane, filteredImages.length);
        syncFoldersDrawer(pane);
        syncDetailsDrawer(pane);
        renderGallerySurface(pane, filteredImages);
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
    };

    const cleanupPane = (pane) => {
        clearPaneSearchTimer(pane);
        disposeThumbnailResources(pane);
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
            activeCardElement: null,
            activeFolder: typeof saved?.activeFolder === "string" ? saved.activeFolder : null,
            activeFormat: typeof saved?.activeFormat === "string" ? saved.activeFormat : null,
            barElement: null,
            batchBarElement: null,
            cardElementsByPath: new Map(),
            cardInfoButtonElement: null,
            container,
            detailsDrawerContainer: null,
            fileInput,
            foldersDrawerContainer: null,
            gridElement: null,
            gridSize: GALLERY_GRID_SIZES.includes(/** @type {any} */ (saved?.gridSize))
                ? /** @type {GalleryWindowRuntime["gridSize"]} */ (saved.gridSize)
                : preferences.galleryGridSize,
            gridSizeSelectElement: null,
            intersectingLoaders: new Set(),
            isSavingTags: false,
            isTileHidden: false,
            lastFilteredCount: 0,
            lastFilteredPaths: [],
            lastRenderedHeaderToolbarState: null,
            rootElement: null,
            scope: createPaneScope(context.ui, signal ?? context.signal ?? null),
            scrollElement: null,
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
            thumbnailLoaders: [],
            thumbnailObserver: null,
            thumbnailPool:
                typeof context.thumbnails?.createPool === "function"
                    ? context.thumbnails.createPool({ maxConcurrent: 4, maxEntries: 192 })
                    : null,
            toolbarToggleButton: null,
            untaggedOnly: Boolean(saved?.untaggedOnly),
            userOverrodeGridSize: GALLERY_GRID_SIZES.includes(/** @type {any} */ (saved?.gridSize)),
            windowId,
            windowShell,
        };
        openWindows.set(windowId, pane);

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
                            allImages.find((entry) => entry.relativePath === pane.selectedPath) ??
                            null;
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
                            allImages.find((entry) => entry.relativePath === pane.selectedPath) ??
                            null;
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
            const restoreTargets =
                pane.thumbnailObserver !== null ? pane.intersectingLoaders : pane.thumbnailLoaders;
            for (const loader of restoreTargets) {
                loader.restoreIfTrimmed();
            }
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
                        for (const loader of pane.thumbnailLoaders) {
                            loader.trimMemory();
                        }
                        pane.thumbnailPool?.trimMemory();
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

        syncWindowView(pane);
        void refreshVaultImages();

        return () => {
            openWindows.delete(windowId);
            cleanupPane(pane);
        };
    };

    return {
        applyPreferences(nextPreferences) {
            for (const pane of openWindows.values()) {
                let displayChanged = false;
                if (
                    typeof nextPreferences?.showCardInfo === "boolean" &&
                    pane.showCardInfo !== nextPreferences.showCardInfo
                ) {
                    pane.showCardInfo = nextPreferences.showCardInfo;
                    displayChanged = true;
                }
                if (
                    typeof nextPreferences?.showToolbar === "boolean" &&
                    pane.showToolbar !== nextPreferences.showToolbar
                ) {
                    pane.showToolbar = nextPreferences.showToolbar;
                    displayChanged = true;
                }
                if (!pane.userOverrodeGridSize) {
                    const previousBucket = resolveThumbnailBucketForGridSize(pane.gridSize);
                    pane.gridSize = nextPreferences.galleryGridSize;
                    const nextBucket = resolveThumbnailBucketForGridSize(pane.gridSize);
                    if (previousBucket !== nextBucket && pane.gridElement !== null) {
                        const filteredImages = getFilteredImages(pane);
                        renderGallerySurface(pane, filteredImages, {
                            preserveScrollTop: true,
                        });
                        if (displayChanged) {
                            syncWindowHeader(pane, filteredImages.length);
                        } else {
                            pane.lastFilteredCount = filteredImages.length;
                        }
                        continue;
                    }
                    pane.gridElement?.setAttribute("data-grid-size", pane.gridSize);
                    if (pane.gridSizeSelectElement !== null) {
                        pane.gridSizeSelectElement.value = pane.gridSize;
                    }
                }
                if (displayChanged) {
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
                        syncWindowView(mountedPane);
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
            clearEventRefreshTimer();
            for (const pane of openWindows.values()) {
                cleanupPane(pane);
            }
            openWindows.clear();
            savedWindowStates.clear();
            dimensionsByPath.clear();
            tagsByPath.clear();
            allTagCounts = [];
        },
        handleVaultClosed() {
            loadGeneration += 1;
            clearEventRefreshTimer();
            allImages = [];
            allTagCounts = [];
            allVaultPaths = new Set();
            savedWindowStates.clear();
            dimensionsByPath.clear();
            tagsByPath.clear();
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
                syncWindowView(pane);
            }
        },
        handleVaultFileTagsUpdated(envelopeOrEvent) {
            if (disposed) {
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
                                    ? rewriteFolderPathPrefix(detail.sidecarPath, oldPath, newPath) ??
                                      detail.sidecarPath
                                    : null,
                        });
                        tagsRewritten = true;
                    }
                }
                if (tagsRewritten) {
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
                let tagsDeleted = false;
                for (const trackedPath of [...tagsByPath.keys()]) {
                    if (trackedPath === singlePath || trackedPath.startsWith(folderPrefix)) {
                        tagsByPath.delete(trackedPath);
                        tagsDeleted = true;
                    }
                }
                if (tagsDeleted) {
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
                        allImages.some((entry) => entry.relativePath === path))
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
                syncWindowView(pane);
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
 * Builds one lightweight gallery card DOM node and its `<img>` element; the managed thumbnail
 * loader is instantiated lazily on first intersection to avoid O(N) eager loader overhead.
 * @param {{
 *   documentObject: Document,
 *   entry: VaultFileEntry,
 *   isSelected: boolean,
 *   tags?: ReadonlyArray<string>,
 * }} options Card options.
 * @returns {{ card: HTMLDivElement, image: HTMLImageElement }}
 */
function buildGalleryCardElement(options) {
    const { documentObject, entry, isSelected, tags = [] } = options;

    const card = documentObject.createElement("div");
    card.className = isSelected ? "app-gallery-card is-selected" : "app-gallery-card";
    card.setAttribute("role", "button");
    card.tabIndex = 0;
    card.setAttribute("aria-label", entry.fileName);
    card.setAttribute("data-relative-path", entry.relativePath);
    card.title = entry.relativePath;

    const thumbBox = documentObject.createElement("div");
    thumbBox.className = "app-gallery-card-thumb";
    const selectBadge = documentObject.createElement("button");
    selectBadge.type = "button";
    selectBadge.className = "app-gallery-card-select-badge";
    selectBadge.setAttribute("data-action", "toggle-select-card");
    selectBadge.setAttribute("aria-label", `Select ${entry.fileName}`);
    selectBadge.setAttribute("aria-pressed", isSelected ? "true" : "false");
    selectBadge.textContent = isSelected ? "✓" : "";
    const image = documentObject.createElement("img");
    image.className = "app-gallery-card-img";
    image.alt = entry.fileName;
    image.loading = "lazy";
    image.decoding = "async";
    image.draggable = false;
    thumbBox.append(selectBadge, image);

    const footer = documentObject.createElement("div");
    footer.className = "app-gallery-card-footer";
    const nameLabel = documentObject.createElement("div");
    nameLabel.className = "app-gallery-card-name";
    nameLabel.textContent = entry.fileName;

    const metaRow = documentObject.createElement("div");
    metaRow.className = "app-gallery-card-meta";
    const formatBadge = documentObject.createElement("span");
    formatBadge.className = "app-gallery-format-pill";
    formatBadge.textContent = getImageFormatBadge(entry.relativePath);
    const sizeSpan = documentObject.createElement("span");
    sizeSpan.textContent = formatByteSize(entry.sizeBytes);
    metaRow.append(formatBadge, sizeSpan);

    footer.append(nameLabel, metaRow);
    card.append(thumbBox, footer);
    updateCardTagPill(documentObject, card, tags);

    return { card, image };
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
 * Walks up from an event target to find the enclosing `.app-gallery-card` inside `grid`.
 * @param {HTMLElement} target Event target.
 * @param {HTMLElement} grid Enclosing grid root.
 * @returns {HTMLElement | null}
 */
function findAncestorCard(target, grid) {
    /** @type {HTMLElement | null} */
    let current = target;
    while (current && current !== grid) {
        if (current.getAttribute?.("data-relative-path")) {
            return current;
        }
        current = /** @type {HTMLElement | null} */ (current.parentNode ?? null);
    }
    return null;
}

/**
 * Maps gallery card grid size to the corresponding central thumbnail size bucket.
 * @param {GalleryWindowRuntime["gridSize"]} gridSize Selected card grid size.
 * @returns {"lg" | "md"}
 */
function resolveThumbnailBucketForGridSize(gridSize) {
    return gridSize === "large" ? "lg" : "md";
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

/**
 * Updates or removes the subtle tag pill indicator inside a Gallery card metadata row.
 * @param {Document} documentObject DOM factory.
 * @param {HTMLElement} card Gallery card element.
 * @param {ReadonlyArray<string>} tags Current tags on the image.
 */
function updateCardTagPill(documentObject, card, tags) {
    const metaRow = card.querySelector?.(".app-gallery-card-meta");
    if (!metaRow) {
        return;
    }
    const existing = metaRow.querySelector?.("[data-card-tag-pill]") ?? null;
    if (!Array.isArray(tags) || tags.length === 0) {
        existing?.remove?.();
        card.removeAttribute?.("data-tag-count");
        return;
    }
    card.setAttribute("data-tag-count", String(tags.length));
    const pill = /** @type {HTMLElement} */ (existing ?? documentObject.createElement("span"));
    pill.className = "app-gallery-tag-pill";
    pill.setAttribute("data-card-tag-pill", "");
    pill.textContent = tags.length === 1 ? `#${tags[0]}` : `#${tags[0]} +${tags.length - 1}`;
    pill.title = tags.map((tag) => `#${tag}`).join(", ");
    if (!existing) {
        metaRow.appendChild(pill);
    }
}
