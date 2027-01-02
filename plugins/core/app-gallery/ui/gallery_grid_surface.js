// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Persistent unified Media Gallery surface (images + videos) and virtualized card grid
 * (`context.ui.components.createVirtualGrid` with a leak-free `IntersectionObserver` fallback),
 * enforcing `O(visible)` DOM nodes and thumbnail loaders, DPR/width-aware thumbnail buckets,
 * monochrome video poster fallbacks without error boxes, and zero-rebuild toolbar preservation.
 */

import {
    GALLERY_GRID_SIZES,
    GALLERY_MEDIA_TYPE_FILTERS,
    formatByteSize,
    getMediaFormatBadge,
    getMediaKind,
    isEditableEventTarget,
} from "./gallery_model.js";
import { createManagedGalleryLoader } from "./gallery_source_loader.js";

const COMPACT_SURFACE_MAX_HEIGHT_PX = 340;
const COMPACT_SURFACE_MAX_WIDTH_PX = 440;
const EAGER_THUMBNAIL_FALLBACK_CAP = 60;
const MEDIA_TYPE_TAB_ITEMS = Object.freeze([
    { id: "all", label: "All" },
    { id: "images", label: "Images" },
    { id: "videos", label: "Videos" },
]);
const MEDIUM_SURFACE_MAX_HEIGHT_PX = 460;
const MEDIUM_SURFACE_MAX_WIDTH_PX = 640;
const MIN_VIRTUAL_THUMB_HEIGHT_PX = 76;
const SORT_LABELS = Object.freeze([
    ["name_asc", "Name A-Z"],
    ["name_desc", "Name Z-A"],
    ["modified_desc", "Newest"],
    ["size_desc", "Largest"],
]);
const SVG_NS = "http://www.w3.org/2000/svg";
const THUMB_MD_MAX_EDGE_PX = 256;
const VIRTUAL_OVERSCAN_ROWS = 1;

/**
 * @typedef {{
 *   card: HTMLElement,
 *   entry: VaultFileEntry,
 *   image: HTMLImageElement,
 *   loader: ReturnType<typeof createManagedGalleryLoader> | null,
 *   posterFallback: HTMLDivElement | null,
 * }} MountedGalleryCard
 */

/**
 * Creates a persistent Gallery surface hosting the media-type tabs, toolbar, multi-select batch
 * bar, empty state, and virtualized thumbnail grid for one mounted `app-gallery:gallery` window.
 * @param {{
 *   container: HTMLElement,
 *   context: ShellPluginContext,
 *   documentObject: Document,
 *   fileInput: HTMLInputElement,
 *   getCacheBustToken: (relativePath: string) => string | number | null,
 *   getSelectedPaths: () => ReadonlySet<string>,
 *   getSelectedPrimaryPath: () => string | null,
 *   getTagsForPath: (relativePath: string) => ReadonlyArray<string>,
 *   globalObject: StratomiconGlobalObject,
 *   gridSize: "small" | "medium" | "large",
 *   isTileHidden: () => boolean,
 *   mediaType?: "all" | "images" | "videos",
 *   mediaUrlPool?: Readonly<PluginMediaUrlPool> | null,
 *   onBatchCopy?: () => void,
 *   onBatchCut?: () => void,
 *   onBatchDelete?: () => void,
 *   onBatchMove?: () => void,
 *   onCardClick: (cardElement: HTMLElement, relativePath: string, modifiers: { range: boolean, toggle: boolean }) => void,
 *   onCardOpen: (relativePath: string, newWindow: boolean) => void,
 *   onClearMultiSelect: () => void,
 *   onContextMenu?: (details: {
 *     card: HTMLElement | null,
 *     clientX: number,
 *     clientY: number,
 *     event: MouseEvent,
 *     relativePath: string | null,
 *   }) => void,
 *   onDeleteSelected?: () => void,
 *   onDimensionsLoaded: (relativePath: string, dims: { naturalHeight: number, naturalWidth: number }) => void,
 *   onGridSizeChange: (nextSize: "small" | "medium" | "large") => void,
 *   onImportClick?: () => void,
 *   onMediaTypeChange?: (nextType: "all" | "images" | "videos") => void,
 *   onOpenBatchTags: () => void,
 *   onRefreshClick: () => void,
 *   onSelectAllVisible: () => void,
 *   onSortModeChange: (nextSort: "name_asc" | "name_desc" | "modified_desc" | "size_desc") => void,
 *   onToggleCardInfo: () => void,
 *   showCardInfo: boolean,
 *   showToolbar: boolean,
 *   sortMode: "name_asc" | "name_desc" | "modified_desc" | "size_desc",
 *   thumbnailPool: Readonly<PluginThumbnailPool> | null,
 *   transport: Readonly<ScopedPluginTransport> | StratomiconTransport | null | undefined,
 * }} options Surface dependencies and initial display state.
 */
export function createGalleryGridSurface(options) {
    const {
        container,
        context,
        documentObject,
        fileInput,
        getCacheBustToken,
        getSelectedPaths,
        getSelectedPrimaryPath,
        getTagsForPath,
        globalObject,
        isTileHidden,
        mediaUrlPool = null,
        onBatchCopy,
        onBatchCut,
        onBatchDelete,
        onBatchMove,
        onCardClick,
        onCardOpen,
        onClearMultiSelect,
        onContextMenu,
        onDeleteSelected,
        onDimensionsLoaded,
        onGridSizeChange,
        onImportClick,
        onMediaTypeChange,
        onOpenBatchTags,
        onRefreshClick,
        onSelectAllVisible,
        onSortModeChange,
        onToggleCardInfo,
        thumbnailPool,
        transport,
    } = options;

    const components = context.ui?.components ?? null;
    const uiDom = context.ui?.dom ?? null;
    const surfaceController = new AbortController();
    const createVirtualGrid =
        typeof components?.createVirtualGrid === "function"
            ? components.createVirtualGrid
            : null;

    let currentGridSize = options.gridSize;
    /** @type {"all" | "images" | "videos"} */
    let currentMediaType = GALLERY_MEDIA_TYPE_FILTERS.includes(
        /** @type {any} */ (options.mediaType)
    )
        ? /** @type {"all" | "images" | "videos"} */ (options.mediaType)
        : "all";
    let currentShowCardInfo = options.showCardInfo;
    let currentShowToolbar = options.showToolbar;
    let currentSortMode = options.sortMode;
    /** @type {Array<VaultFileEntry>} */
    let currentItems = [];
    let currentTotalCount = 0;
    let disposed = false;
    /** @type {number | null} */
    let lastMeasuredColumnWidth = null;
    /** @type {"lg" | "md"} */
    let activeBucket = resolveThumbnailBucket(
        currentGridSize,
        null,
        readDevicePixelRatio(globalObject)
    );

    /** @type {Set<ReturnType<typeof createManagedGalleryLoader>>} */
    const activeLoaders = new Set();
    /** @type {Set<ReturnType<typeof createManagedGalleryLoader>>} */
    const intersectingLoaders = new Set();
    /** @type {Map<string, MountedGalleryCard>} */
    const mountedCardsByPath = new Map();
    /** @type {WeakMap<Node, { loader: ReturnType<typeof createManagedGalleryLoader> | null, relativePath: string }>} */
    const mountedRecordByNode = new WeakMap();
    let appliedLayoutGap = -1;
    let appliedLayoutMinWidth = -1;
    /** @type {IntersectionObserver | null} */
    let fallbackObserver = null;
    let syncingVirtualLayout = false;
    let updateRevision = 0;
    /** @type {UiVirtualGridHandle<VaultFileEntry> | null} */
    let virtualGrid = null;

    const root = documentObject.createElement("div");
    root.className = "app-gallery-root";
    root.tabIndex = 0;
    root.setAttribute("data-show-info", String(currentShowCardInfo));
    root.setAttribute("data-show-toolbar", String(currentShowToolbar));
    root.setAttribute("data-update-revision", "0");

    const layout = documentObject.createElement("div");
    layout.className = "app-gallery-layout";

    const mediaTypeTabs = createMediaTypeSegmentedControl(documentObject, components, {
        activeId: currentMediaType,
        onChange: (nextType) => {
            currentMediaType = nextType;
            onMediaTypeChange?.(nextType);
        },
        signal: surfaceController.signal,
    });

    const importButton = buildToolbarButton(documentObject, components, {
        action: "import-images",
        label: "Import",
        onClick: () => {
            if (typeof onImportClick === "function") {
                onImportClick();
                return;
            }
            fileInput.value = "";
            fileInput.click();
        },
        signal: surfaceController.signal,
        variant: "primary",
    });

    const gridSizeSelect = buildToolbarSelect(documentObject, components, {
        ariaLabel: "Thumbnail size",
        onChange: (nextValue) => {
            onGridSizeChange(/** @type {"small" | "medium" | "large"} */ (nextValue));
        },
        options: GALLERY_GRID_SIZES.map((size) => ({
            label: size.charAt(0).toUpperCase() + size.slice(1),
            value: size,
        })),
        signal: surfaceController.signal,
        value: currentGridSize,
    });

    const sortSelect = buildToolbarSelect(documentObject, components, {
        ariaLabel: "Sort media",
        onChange: (nextValue) => {
            onSortModeChange(
                /** @type {"name_asc" | "name_desc" | "modified_desc" | "size_desc"} */ (nextValue)
            );
        },
        options: SORT_LABELS.map(([value, label]) => ({ label, value })),
        signal: surfaceController.signal,
        value: currentSortMode,
    });

    const cardInfoButton = buildToolbarButton(documentObject, components, {
        action: "toggle-card-info",
        className: "app-gallery-toggle-btn",
        label: "Card info",
        onClick: () => onToggleCardInfo(),
        pressed: currentShowCardInfo,
        signal: surfaceController.signal,
        title: currentShowCardInfo
            ? "Hide media filename, format, and size on cards"
            : "Show media filename, format, and size on cards",
    });

    const refreshButton = buildToolbarButton(documentObject, components, {
        action: "refresh-gallery",
        label: "Refresh",
        onClick: () => onRefreshClick(),
        signal: surfaceController.signal,
    });

    const deleteSelectedButton = buildToolbarButton(documentObject, components, {
        action: "delete-selected",
        label: "Delete",
        onClick: () => onDeleteSelected?.(),
        signal: surfaceController.signal,
        title: "Select one or more items to delete (Del)",
        variant: "danger",
    });
    deleteSelectedButton.disabled = true;

    const countLabel =
        typeof components?.createBadge === "function"
            ? components.createBadge(documentObject, {
                  className: "app-gallery-meta app-gallery-bar-count",
                  label: "0 of 0",
                  mono: true,
                  tabular: true,
                  tone: "neutral",
              })
            : createFallbackSpan(documentObject, "app-gallery-meta app-gallery-bar-count", "0 of 0");

    const bar =
        typeof components?.createToolbar === "function"
            ? components.createToolbar(documentObject, {
                  className: "app-gallery-bar",
                  compact: true,
                  left: [
                      importButton,
                      fileInput,
                      mediaTypeTabs.root,
                      gridSizeSelect,
                      sortSelect,
                      cardInfoButton,
                      refreshButton,
                      deleteSelectedButton,
                  ],
                  right: [countLabel],
              })
            : buildFallbackToolbar(documentObject, [
                  importButton,
                  fileInput,
                  mediaTypeTabs.root,
                  gridSizeSelect,
                  sortSelect,
                  cardInfoButton,
                  refreshButton,
                  deleteSelectedButton,
                  countLabel,
              ]);
    bar.hidden = !currentShowToolbar;
    layout.appendChild(bar);

    const batchBar = documentObject.createElement("div");
    batchBar.className = "app-gallery-batch-bar";
    batchBar.setAttribute("data-batch-bar", "");
    batchBar.hidden = true;
    const batchCount = documentObject.createElement("span");
    batchCount.className = "app-gallery-batch-count";
    batchCount.setAttribute("data-batch-count", "");
    batchCount.textContent = "0 items selected";
    const batchTagBtn = buildToolbarButton(documentObject, components, {
        action: "open-batch-tags",
        label: "Tag selected",
        onClick: () => onOpenBatchTags(),
        signal: surfaceController.signal,
        variant: "default",
    });
    const batchCopyBtn = buildToolbarButton(documentObject, components, {
        action: "batch-copy-selected",
        label: "Copy",
        onClick: () => onBatchCopy?.(),
        signal: surfaceController.signal,
    });
    const batchCutBtn = buildToolbarButton(documentObject, components, {
        action: "batch-cut-selected",
        label: "Cut",
        onClick: () => onBatchCut?.(),
        signal: surfaceController.signal,
    });
    const batchMoveBtn = buildToolbarButton(documentObject, components, {
        action: "batch-move-selected",
        label: "Move",
        onClick: () => onBatchMove?.(),
        signal: surfaceController.signal,
    });
    const batchDeleteBtn = buildToolbarButton(documentObject, components, {
        action: "batch-delete-selected",
        label: "Delete",
        onClick: () => onBatchDelete?.(),
        signal: surfaceController.signal,
        variant: "danger",
    });
    const selectAllBtn = buildToolbarButton(documentObject, components, {
        action: "select-all-visible",
        label: "Select all",
        onClick: () => onSelectAllVisible(),
        signal: surfaceController.signal,
    });
    const clearSelectBtn = buildToolbarButton(documentObject, components, {
        action: "clear-selection-bar",
        label: "Clear",
        onClick: () => onClearMultiSelect(),
        signal: surfaceController.signal,
    });
    batchBar.append(
        batchCount,
        batchTagBtn,
        batchCopyBtn,
        batchCutBtn,
        batchMoveBtn,
        batchDeleteBtn,
        selectAllBtn,
        clearSelectBtn
    );
    layout.appendChild(batchBar);

    const emptyStateHost = documentObject.createElement("div");
    emptyStateHost.className = "app-gallery-empty-state";
    const emptyHeading = documentObject.createElement("div");
    emptyHeading.className = "app-gallery-empty-title";
    const emptyCopy = documentObject.createElement("p");
    emptyCopy.className = "app-gallery-empty-copy";
    let emptyStateBuiltWithKit = false;
    if (typeof components?.createEmptyState === "function") {
        emptyStateBuiltWithKit = true;
        emptyStateHost.appendChild(
            components.createEmptyState(documentObject, {
                compact: true,
                description:
                    "Import images or videos, drag files onto this window, or paste from your clipboard (Ctrl+V).",
                title: "No media in this vault",
            })
        );
    } else {
        emptyHeading.textContent = "No media in this vault";
        emptyCopy.textContent =
            "Import images or videos, drag files onto this window, or paste from your clipboard (Ctrl+V).";
        emptyStateHost.append(emptyHeading, emptyCopy);
    }
    layout.appendChild(emptyStateHost);

    /** @type {HTMLElement} */
    let scrollElement;
    /** @type {HTMLElement} */
    let gridElement;

    const showVideoPosterFallback = (card, image, posterFallback, reasonTitle) => {
        card.removeAttribute("data-thumbnail-error");
        card.setAttribute("data-video-poster-fallback", "true");
        image.hidden = true;
        if (posterFallback !== null) {
            posterFallback.hidden = false;
        }
        if (reasonTitle) {
            card.title = `${card.getAttribute("data-relative-path") ?? ""} (${reasonTitle})`;
        }
    };

    const hideVideoPosterFallback = (card, image, posterFallback) => {
        card.removeAttribute("data-video-poster-fallback");
        image.hidden = false;
        if (posterFallback !== null) {
            posterFallback.hidden = true;
        }
    };

    const createCardLoader = (
        entry,
        card,
        thumbBox,
        image,
        posterFallback,
        useIntersectionRestoreGate
    ) => {
        const isVideo = getMediaKind(entry.relativePath) === "video";
        const formatBadgeText = getMediaFormatBadge(entry.relativePath);
        /** @type {HTMLElement | null} */
        let unsupportedFallback = null;

        const showUnsupportedFallback = () => {
            card.removeAttribute("data-thumbnail-error");
            card.setAttribute("data-thumbnail-unsupported", "true");
            image.hidden = true;
            if (unsupportedFallback === null) {
                unsupportedFallback = documentObject.createElement("div");
                unsupportedFallback.className = "app-gallery-unsupported-poster";
                unsupportedFallback.setAttribute("data-unsupported-poster", "");
                const icon = createUnsupportedImageIcon(documentObject, uiDom);
                const formatLabel = documentObject.createElement("span");
                formatLabel.className = "app-gallery-unsupported-poster-format";
                formatLabel.textContent = formatBadgeText;
                unsupportedFallback.append(icon, formatLabel);
                thumbBox.appendChild(unsupportedFallback);
            }
            unsupportedFallback.hidden = false;
        };

        const hideUnsupportedFallback = () => {
            if (unsupportedFallback === null) {
                return;
            }
            card.removeAttribute("data-thumbnail-unsupported");
            unsupportedFallback.hidden = true;
            image.hidden = false;
        };

        /** @type {ReturnType<typeof createManagedGalleryLoader>} */
        let loader;
        loader = createManagedGalleryLoader({
            canRestore: () =>
                !disposed &&
                !isTileHidden() &&
                activeLoaders.has(loader) &&
                (!useIntersectionRestoreGate || intersectingLoaders.has(loader)),
            files: context.files ?? null,
            globalObject,
            imageElement: image,
            log: context.log ?? null,
            mediaUrlPool,
            onError: (message, code) => {
                if (isVideo) {
                    showVideoPosterFallback(card, image, posterFallback, "");
                    return;
                }
                hideUnsupportedFallback();
                card.setAttribute("data-thumbnail-error", code || "failed");
                card.title = message;
            },
            onLoaded: ({ animated, naturalHeight, naturalWidth }) => {
                card.removeAttribute("data-thumbnail-error");
                if (isVideo) {
                    hideVideoPosterFallback(card, image, posterFallback);
                } else {
                    hideUnsupportedFallback();
                }
                if (animated) {
                    card.setAttribute("data-thumbnail-animated", "true");
                }
                if (naturalWidth > 0 && naturalHeight > 0) {
                    onDimensionsLoaded(entry.relativePath, { naturalHeight, naturalWidth });
                }
            },
            onUnsupported: () => {
                if (isVideo) {
                    showVideoPosterFallback(card, image, posterFallback, "");
                } else {
                    showUnsupportedFallback();
                }
            },
            size: activeBucket,
            thumbnailPool,
            thumbnails: context.thumbnails ?? null,
            transport,
        });
        activeLoaders.add(loader);
        return loader;
    };

    const disposeCardLoader = (loader) => {
        if (loader === null) {
            return;
        }
        intersectingLoaders.delete(loader);
        activeLoaders.delete(loader);
        loader.dispose();
    };

    const disposeFallbackGridResources = () => {
        if (fallbackObserver !== null) {
            fallbackObserver.disconnect();
            fallbackObserver = null;
        }
        intersectingLoaders.clear();
        for (const loader of [...activeLoaders]) {
            loader.dispose();
        }
        activeLoaders.clear();
        mountedCardsByPath.clear();
    };

    const resolveCurrentVirtualLayout = () => {
        const width =
            scrollElement && Number.isFinite(scrollElement.clientWidth)
                ? scrollElement.clientWidth
                : 0;
        const height =
            scrollElement && Number.isFinite(scrollElement.clientHeight)
                ? scrollElement.clientHeight
                : 0;
        return buildVirtualGridLayoutSpec(currentGridSize, currentShowCardInfo, width, height);
    };

    const refreshActiveBucketForMetrics = (measuredColumnWidth, allowRefresh) => {
        lastMeasuredColumnWidth =
            typeof measuredColumnWidth === "number" &&
            Number.isFinite(measuredColumnWidth) &&
            measuredColumnWidth > 0
                ? measuredColumnWidth
                : null;
        const nextBucket = resolveThumbnailBucket(
            currentGridSize,
            lastMeasuredColumnWidth,
            readDevicePixelRatio(globalObject)
        );
        if (nextBucket === activeBucket) {
            return false;
        }
        activeBucket = nextBucket;
        if (allowRefresh && currentItems.length > 0) {
            if (virtualGrid !== null) {
                virtualGrid.refresh();
            } else {
                renderFallbackCards(true);
            }
        }
        return true;
    };

    if (createVirtualGrid !== null) {
        const initialLayout = buildVirtualGridLayoutSpec(
            currentGridSize,
            currentShowCardInfo,
            0,
            0
        );
        appliedLayoutGap = initialLayout.gap;
        appliedLayoutMinWidth = initialLayout.minColumnWidth;
        virtualGrid = createVirtualGrid(documentObject, {
            ariaLabel: "Vault media",
            className: "app-gallery-scroll",
            gap: initialLayout.gap,
            itemHeight: initialLayout.itemHeight,
            items: [],
            minColumnWidth: initialLayout.minColumnWidth,
            onEvictItem: (_entry, _index, cardNode) => {
                const record = mountedRecordByNode.get(cardNode);
                if (!record) {
                    return;
                }
                mountedRecordByNode.delete(cardNode);
                const mapped = mountedCardsByPath.get(record.relativePath);
                if (mapped && mapped.card === cardNode) {
                    mountedCardsByPath.delete(record.relativePath);
                }
                disposeCardLoader(record.loader);
            },
            onMetricsChange: (metrics) => {
                if (disposed || !scrollElement) {
                    return;
                }
                if (!syncingVirtualLayout && virtualGrid !== null) {
                    const desiredLayout = resolveCurrentVirtualLayout();
                    if (
                        desiredLayout.gap !== appliedLayoutGap ||
                        desiredLayout.minColumnWidth !== appliedLayoutMinWidth
                    ) {
                        appliedLayoutGap = desiredLayout.gap;
                        appliedLayoutMinWidth = desiredLayout.minColumnWidth;
                        syncingVirtualLayout = true;
                        try {
                            virtualGrid.setLayout(desiredLayout);
                        } finally {
                            syncingVirtualLayout = false;
                        }
                        return;
                    }
                }
                const measuredWidth =
                    Number.isFinite(scrollElement.clientWidth) && scrollElement.clientWidth > 0
                        ? metrics.columnWidth
                        : null;
                refreshActiveBucketForMetrics(measuredWidth, true);
            },
            overscanRows: VIRTUAL_OVERSCAN_ROWS,
            renderItem: (entry) => {
                const selectedPaths = getSelectedPaths();
                const isSelected =
                    selectedPaths.has(entry.relativePath) ||
                    getSelectedPrimaryPath() === entry.relativePath;
                const built = buildGalleryCardElement({
                    documentObject,
                    entry,
                    isSelected,
                    tags: getTagsForPath(entry.relativePath),
                    uiDom,
                });
                const loader = createCardLoader(
                    entry,
                    built.card,
                    built.thumbBox,
                    built.image,
                    built.posterFallback,
                    false
                );
                mountedCardsByPath.set(entry.relativePath, {
                    card: built.card,
                    entry,
                    image: built.image,
                    loader,
                    posterFallback: built.posterFallback,
                });
                mountedRecordByNode.set(built.card, {
                    loader,
                    relativePath: entry.relativePath,
                });
                loader.load(entry.relativePath, {
                    cacheBustToken: getCacheBustToken(entry.relativePath),
                    sizeBytes: entry.sizeBytes,
                });
                return built.card;
            },
            signal: surfaceController.signal,
        });
        scrollElement = virtualGrid.root;
        gridElement =
            /** @type {HTMLElement | null} */ (
                virtualGrid.root.querySelector(".skit-virtual-grid-items")
            ) ?? virtualGrid.root;
        gridElement.classList.add("app-gallery-grid");
    } else {
        scrollElement = documentObject.createElement("div");
        scrollElement.className = "app-gallery-scroll";
        gridElement = documentObject.createElement("div");
        gridElement.className = "app-gallery-grid";
        scrollElement.appendChild(gridElement);
    }

    scrollElement.hidden = true;
    gridElement.setAttribute("data-grid-size", currentGridSize);
    gridElement.setAttribute("data-show-info", String(currentShowCardInfo));
    gridElement.setAttribute("data-multi-select", "false");
    layout.appendChild(scrollElement);

    const resolveCardFromEvent = (event) => {
        const target = /** @type {HTMLElement | null} */ (event.target);
        return target ? findAncestorCard(target, gridElement) : null;
    };

    gridElement.addEventListener(
        "click",
        (event) => {
            const mouseEvent = /** @type {MouseEvent} */ (event);
            const target = /** @type {HTMLElement | null} */ (event.target);
            const card = resolveCardFromEvent(event);
            const relativePath = card?.getAttribute("data-relative-path");
            if (card && relativePath) {
                const clickedSelectBadge = Boolean(
                    target?.getAttribute?.("data-action") === "toggle-select-card" ||
                        target?.closest?.('[data-action="toggle-select-card"]')
                );
                onCardClick(card, relativePath, {
                    range: Boolean(mouseEvent.shiftKey),
                    toggle: Boolean(
                        clickedSelectBadge || mouseEvent.ctrlKey || mouseEvent.metaKey
                    ),
                });
            }
        },
        { signal: surfaceController.signal }
    );

    gridElement.addEventListener(
        "dblclick",
        (event) => {
            const mouseEvent = /** @type {MouseEvent} */ (event);
            const card = resolveCardFromEvent(event);
            const relativePath = card?.getAttribute("data-relative-path");
            if (card && relativePath) {
                onCardClick(card, relativePath, { range: false, toggle: false });
                onCardOpen(relativePath, Boolean(mouseEvent.ctrlKey || mouseEvent.metaKey));
            }
        },
        { signal: surfaceController.signal }
    );

    gridElement.addEventListener(
        "keydown",
        (event) => {
            const keyboardEvent = /** @type {KeyboardEvent} */ (event);
            const card = resolveCardFromEvent(event);
            const relativePath = card?.getAttribute("data-relative-path");
            if (!card || !relativePath) {
                return;
            }
            if (keyboardEvent.key === "Enter") {
                keyboardEvent.preventDefault();
                onCardClick(card, relativePath, { range: false, toggle: false });
                onCardOpen(relativePath, Boolean(keyboardEvent.ctrlKey || keyboardEvent.metaKey));
            } else if (keyboardEvent.key === " ") {
                keyboardEvent.preventDefault();
                onCardClick(card, relativePath, { range: false, toggle: false });
            }
        },
        { signal: surfaceController.signal }
    );

    layout.addEventListener(
        "contextmenu",
        (event) => {
            if (typeof onContextMenu !== "function") {
                return;
            }
            const mouseEvent = /** @type {MouseEvent} */ (event);
            const target = /** @type {HTMLElement | null} */ (event.target ?? null);
            if (!target || isEditableEventTarget(target)) {
                return;
            }
            if (isNodeInsideContainer(target, bar) || isNodeInsideContainer(target, batchBar)) {
                return;
            }
            const card = findAncestorCard(target, gridElement);
            const relativePath = card?.getAttribute("data-relative-path") ?? null;
            if (
                card === null &&
                target !== layout &&
                !isNodeInsideContainer(target, scrollElement) &&
                !isNodeInsideContainer(target, emptyStateHost)
            ) {
                return;
            }
            onContextMenu({
                card,
                clientX: Number.isFinite(mouseEvent.clientX) ? mouseEvent.clientX : 0,
                clientY: Number.isFinite(mouseEvent.clientY) ? mouseEvent.clientY : 0,
                event: mouseEvent,
                relativePath,
            });
        },
        { signal: surfaceController.signal }
    );

    root.appendChild(layout);
    container.replaceChildren(root);

    const renderFallbackCards = (preserveScrollTop) => {
        const savedScrollTop = preserveScrollTop ? scrollElement.scrollTop : 0;
        disposeFallbackGridResources();
        if (currentItems.length === 0) {
            gridElement.replaceChildren();
            return;
        }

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
                      { root: scrollElement, rootMargin: "240px 0px" }
                  )
                : null;
        fallbackObserver = observer;

        const selectedPaths = getSelectedPaths();
        const primarySelected = getSelectedPrimaryPath();
        const fragment = documentObject.createDocumentFragment();
        let eagerLoadedCount = 0;

        for (const entry of currentItems) {
            const isSelected =
                selectedPaths.has(entry.relativePath) || primarySelected === entry.relativePath;
            const built = buildGalleryCardElement({
                documentObject,
                entry,
                isSelected,
                tags: getTagsForPath(entry.relativePath),
                uiDom,
            });
            /** @type {MountedGalleryCard} */
            const mountedRecord = {
                card: built.card,
                entry,
                image: built.image,
                loader: null,
                posterFallback: built.posterFallback,
            };
            mountedCardsByPath.set(entry.relativePath, mountedRecord);
            const cacheBustToken = getCacheBustToken(entry.relativePath);

            if (observer !== null) {
                cardLoaderBindings.set(built.card, {
                    enter: () => {
                        if (disposed) {
                            return;
                        }
                        if (mountedRecord.loader === null) {
                            mountedRecord.loader = createCardLoader(
                                entry,
                                built.card,
                                built.thumbBox,
                                built.image,
                                built.posterFallback,
                                true
                            );
                        }
                        intersectingLoaders.add(mountedRecord.loader);
                        mountedRecord.loader.load(entry.relativePath, {
                            cacheBustToken,
                            sizeBytes: entry.sizeBytes,
                        });
                    },
                    leave: () => {
                        if (mountedRecord.loader !== null) {
                            const loaderToDispose = mountedRecord.loader;
                            mountedRecord.loader = null;
                            disposeCardLoader(loaderToDispose);
                        }
                    },
                });
                observer.observe(built.card);
            } else if (eagerLoadedCount < EAGER_THUMBNAIL_FALLBACK_CAP) {
                mountedRecord.loader = createCardLoader(
                    entry,
                    built.card,
                    built.thumbBox,
                    built.image,
                    built.posterFallback,
                    false
                );
                mountedRecord.loader.load(entry.relativePath, {
                    cacheBustToken,
                    sizeBytes: entry.sizeBytes,
                });
                eagerLoadedCount += 1;
            }
            fragment.appendChild(built.card);
        }

        gridElement.replaceChildren(fragment);
        if (preserveScrollTop && savedScrollTop > 0) {
            scrollElement.scrollTop = savedScrollTop;
        }
    };

    const syncEmptyAndCountUi = () => {
        countLabel.textContent = `${currentItems.length} of ${currentTotalCount}`;
        const isEmpty = currentItems.length === 0;
        emptyStateHost.hidden = !isEmpty;
        scrollElement.hidden = isEmpty;
        if (isEmpty) {
            const titleText =
                currentTotalCount === 0
                    ? "No media in this vault"
                    : currentMediaType === "videos"
                      ? "No matching videos"
                      : currentMediaType === "images"
                        ? "No matching images"
                        : "No matching media";
            const copyText =
                currentTotalCount === 0
                    ? "Import images or videos, drag files onto this window, or paste from your clipboard (Ctrl+V)."
                    : "Clear or adjust your media type, folder, format, tag, or search filter.";
            if (emptyStateBuiltWithKit && typeof components?.createEmptyState === "function") {
                emptyStateHost.replaceChildren(
                    components.createEmptyState(documentObject, {
                        compact: true,
                        description: copyText,
                        title: titleText,
                    })
                );
            } else {
                emptyHeading.textContent = titleText;
                emptyCopy.textContent = copyText;
            }
        }
    };

    const syncSelectionUi = () => {
        const selectedPaths = getSelectedPaths();
        const primarySelected = getSelectedPrimaryPath();
        const multiCount = selectedPaths.size;
        const selectedCount = multiCount > 0 ? multiCount : primarySelected !== null ? 1 : 0;
        gridElement.setAttribute("data-multi-select", String(multiCount > 1));
        for (const [relativePath, mounted] of mountedCardsByPath.entries()) {
            const isSelected =
                selectedPaths.has(relativePath) || primarySelected === relativePath;
            if (isSelected) {
                mounted.card.classList?.add("is-selected");
            } else {
                mounted.card.classList?.remove("is-selected");
            }
            const badge = mounted.card.querySelector?.('[data-action="toggle-select-card"]');
            if (badge) {
                badge.textContent = isSelected ? "✓" : "";
                badge.setAttribute("aria-pressed", isSelected ? "true" : "false");
            }
        }
        deleteSelectedButton.disabled = selectedCount === 0;
        deleteSelectedButton.textContent =
            selectedCount > 1 ? `Delete (${selectedCount})` : "Delete";
        deleteSelectedButton.title =
            selectedCount === 0
                ? "Select one or more items to delete (Del)"
                : selectedCount === 1
                  ? "Delete selected item (Del)"
                  : `Delete ${selectedCount} selected items (Del)`;
        batchBar.hidden = multiCount < 2;
        batchCount.textContent = `${multiCount} items selected`;
    };

    return {
        dispose() {
            if (disposed) {
                return;
            }
            disposed = true;
            surfaceController.abort();
            mediaTypeTabs.dispose();
            if (virtualGrid !== null) {
                virtualGrid.dispose();
                virtualGrid = null;
            }
            disposeFallbackGridResources();
            mountedCardsByPath.clear();
        },
        focusCard(relativePath, focusOptions = null) {
            if (disposed || typeof relativePath !== "string" || relativePath.length === 0) {
                return;
            }
            const mounted = mountedCardsByPath.get(relativePath);
            if (mounted && typeof mounted.card.focus === "function") {
                if (focusOptions?.preventScroll) {
                    try {
                        mounted.card.focus({ preventScroll: true });
                    } catch {
                        mounted.card.focus();
                    }
                } else {
                    mounted.card.focus();
                }
            }
        },
        getColumnCount() {
            if (virtualGrid !== null) {
                const cols = virtualGrid.getGridMetrics().columnCount;
                return Number.isFinite(cols) && cols > 0 ? cols : 1;
            }
            const viewportWidth =
                Number.isFinite(scrollElement.clientWidth) && scrollElement.clientWidth > 0
                    ? scrollElement.clientWidth
                    : 0;
            if (viewportWidth <= 0) {
                return 1;
            }
            const spec = buildVirtualGridLayoutSpec(
                currentGridSize,
                currentShowCardInfo,
                viewportWidth,
                scrollElement.clientHeight || 0
            );
            return Math.max(
                1,
                Math.floor((viewportWidth + spec.gap) / (spec.minColumnWidth + spec.gap))
            );
        },
        restoreVisibleThumbnails() {
            if (disposed) {
                return;
            }
            const targets =
                virtualGrid === null && fallbackObserver !== null
                    ? intersectingLoaders
                    : activeLoaders;
            for (const loader of [...targets]) {
                loader.restoreIfTrimmed();
            }
        },
        scrollToIndex(index) {
            if (disposed || !Number.isInteger(index) || index < 0 || index >= currentItems.length) {
                return;
            }
            if (virtualGrid !== null) {
                virtualGrid.scrollToIndex(index, "auto");
                return;
            }
            const item = currentItems[index];
            const mounted = item ? mountedCardsByPath.get(item.relativePath) : null;
            if (mounted && typeof mounted.card.scrollIntoView === "function") {
                mounted.card.scrollIntoView({ block: "nearest" });
            }
        },
        syncDisplayState(nextState) {
            if (disposed) {
                return;
            }
            const previousGridSize = currentGridSize;
            const previousShowCardInfo = currentShowCardInfo;
            currentGridSize = nextState.gridSize;
            if (
                nextState.mediaType &&
                GALLERY_MEDIA_TYPE_FILTERS.includes(/** @type {any} */ (nextState.mediaType))
            ) {
                currentMediaType = nextState.mediaType;
                mediaTypeTabs.setActiveId(currentMediaType);
            }
            currentShowCardInfo = nextState.showCardInfo;
            currentShowToolbar = nextState.showToolbar;
            currentSortMode = nextState.sortMode;

            root.setAttribute("data-show-info", String(currentShowCardInfo));
            root.setAttribute("data-show-toolbar", String(currentShowToolbar));
            gridElement.setAttribute("data-grid-size", currentGridSize);
            gridElement.setAttribute("data-show-info", String(currentShowCardInfo));
            bar.hidden = !currentShowToolbar;
            cardInfoButton.setAttribute("aria-pressed", String(currentShowCardInfo));
            cardInfoButton.title = currentShowCardInfo
                ? "Hide media filename, format, and size on cards"
                : "Show media filename, format, and size on cards";
            gridSizeSelect.value = currentGridSize;
            sortSelect.value = currentSortMode;

            if (virtualGrid !== null) {
                if (
                    previousGridSize !== currentGridSize ||
                    previousShowCardInfo !== currentShowCardInfo
                ) {
                    const nextLayout = resolveCurrentVirtualLayout();
                    appliedLayoutGap = nextLayout.gap;
                    appliedLayoutMinWidth = nextLayout.minColumnWidth;
                    virtualGrid.setLayout(nextLayout);
                    const metrics = virtualGrid.getGridMetrics();
                    const measuredWidth =
                        Number.isFinite(scrollElement.clientWidth) &&
                        scrollElement.clientWidth > 0
                            ? metrics.columnWidth
                            : null;
                    refreshActiveBucketForMetrics(measuredWidth, true);
                }
            } else if (previousGridSize !== currentGridSize) {
                const measuredWidth = resolveMeasuredFallbackCardWidth(
                    scrollElement,
                    currentGridSize,
                    currentShowCardInfo
                );
                refreshActiveBucketForMetrics(measuredWidth, true);
            }
        },
        syncSelectionUi,
        syncTagPills(changedPaths = null) {
            if (disposed) {
                return;
            }
            if (Array.isArray(changedPaths) && changedPaths.length > 0) {
                for (const relativePath of changedPaths) {
                    const mounted = mountedCardsByPath.get(relativePath);
                    if (mounted) {
                        updateCardTagPill(
                            documentObject,
                            mounted.card,
                            getTagsForPath(relativePath)
                        );
                    }
                }
                return;
            }
            for (const [relativePath, mounted] of mountedCardsByPath.entries()) {
                updateCardTagPill(documentObject, mounted.card, getTagsForPath(relativePath));
            }
        },
        trimMemory() {
            if (disposed) {
                return;
            }
            for (const loader of [...activeLoaders]) {
                loader.trimMemory();
            }
            mediaUrlPool?.trimMemory();
            thumbnailPool?.trimMemory();
        },
        updateItems(filteredMedia, totalMediaCount, updateOptions = {}) {
            if (disposed) {
                return;
            }
            updateRevision += 1;
            root.setAttribute("data-update-revision", String(updateRevision));
            currentItems = filteredMedia;
            currentTotalCount = totalMediaCount;
            syncEmptyAndCountUi();
            const preserveScrollTop = updateOptions.preserveScrollTop !== false;

            if (virtualGrid !== null) {
                if (!preserveScrollTop) {
                    scrollElement.scrollTop = 0;
                }
                const nextLayout = resolveCurrentVirtualLayout();
                appliedLayoutGap = nextLayout.gap;
                appliedLayoutMinWidth = nextLayout.minColumnWidth;
                virtualGrid.setLayout(nextLayout);
                const metrics = virtualGrid.getGridMetrics();
                const measuredWidth =
                    Number.isFinite(scrollElement.clientWidth) && scrollElement.clientWidth > 0
                        ? metrics.columnWidth
                        : null;
                refreshActiveBucketForMetrics(measuredWidth, false);
                virtualGrid.setItems(filteredMedia);
            } else {
                const measuredWidth = resolveMeasuredFallbackCardWidth(
                    scrollElement,
                    currentGridSize,
                    currentShowCardInfo
                );
                refreshActiveBucketForMetrics(measuredWidth, false);
                renderFallbackCards(preserveScrollTop);
            }
            syncSelectionUi();
        },
    };
}

/**
 * Resolves the discrete central thumbnail bucket (`md` `256px` vs `lg` `512px`) from grid density,
 * measured CSS card width, and display pixel ratio so `1x` and narrow tiles avoid 4x bitmap waste.
 * @param {"small" | "medium" | "large"} gridSize Selected card grid size.
 * @param {number | null} measuredColumnWidth Measured card width in CSS pixels, or `null` if unmeasured.
 * @param {number} devicePixelRatio Effective display pixel ratio (`>= 1`).
 * @returns {"lg" | "md"}
 */
export function resolveThumbnailBucket(gridSize, measuredColumnWidth, devicePixelRatio = 1) {
    if (gridSize !== "large") {
        return "md";
    }
    if (
        typeof measuredColumnWidth !== "number" ||
        !Number.isFinite(measuredColumnWidth) ||
        measuredColumnWidth <= 0
    ) {
        return "lg";
    }
    const safeDpr =
        typeof devicePixelRatio === "number" &&
        Number.isFinite(devicePixelRatio) &&
        devicePixelRatio >= 1
            ? devicePixelRatio
            : 1;
    return measuredColumnWidth * safeDpr > THUMB_MD_MAX_EDGE_PX ? "lg" : "md";
}

/**
 * Updates or removes the subtle tag pill indicator inside a Gallery card metadata row.
 * @param {Document} documentObject DOM factory.
 * @param {HTMLElement} card Gallery card element.
 * @param {ReadonlyArray<string>} tags Current tags on the media item.
 */
export function updateCardTagPill(documentObject, card, tags) {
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

/**
 * Builds a fallback horizontal toolbar when `context.ui.components.createToolbar` is unavailable.
 * @param {Document} documentObject DOM factory.
 * @param {ReadonlyArray<Node>} children Toolbar child nodes.
 * @returns {HTMLDivElement}
 */
function buildFallbackToolbar(documentObject, children) {
    const bar = documentObject.createElement("div");
    bar.className = "app-gallery-bar";
    bar.append(...children);
    return bar;
}

/**
 * Builds one lightweight gallery card DOM node, its `<img>` element, and optional video play badge
 * and monochrome poster fallback.
 * @param {{
 *   documentObject: Document,
 *   entry: VaultFileEntry,
 *   isSelected: boolean,
 *   tags?: ReadonlyArray<string>,
 *   uiDom?: Readonly<StratomiconUiDomApi> | null,
 * }} options Card options.
 * @returns {{ card: HTMLDivElement, image: HTMLImageElement, posterFallback: HTMLDivElement | null, thumbBox: HTMLDivElement }}
 */
function buildGalleryCardElement(options) {
    const { documentObject, entry, isSelected, tags = [], uiDom = null } = options;
    const mediaKind = getMediaKind(entry.relativePath);
    const formatBadgeText = getMediaFormatBadge(entry.relativePath);

    const card = documentObject.createElement("div");
    card.className = isSelected ? "app-gallery-card is-selected" : "app-gallery-card";
    card.setAttribute("role", "button");
    card.tabIndex = 0;
    card.setAttribute("aria-label", entry.fileName);
    card.setAttribute("data-relative-path", entry.relativePath);
    card.setAttribute("data-media-kind", mediaKind);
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

    /** @type {HTMLDivElement | null} */
    let posterFallback = null;
    if (mediaKind === "video") {
        const videoBadge = documentObject.createElement("span");
        videoBadge.className = "app-gallery-video-badge";
        videoBadge.setAttribute("data-video-badge", "");
        videoBadge.setAttribute("aria-hidden", "true");
        videoBadge.appendChild(createPlayTriangleIcon(documentObject, uiDom));

        posterFallback = documentObject.createElement("div");
        posterFallback.className = "app-gallery-video-poster";
        posterFallback.setAttribute("data-video-poster", "");
        posterFallback.hidden = true;
        const posterIcon = createFilmIcon(documentObject, uiDom);
        const posterFormat = documentObject.createElement("span");
        posterFormat.className = "app-gallery-video-poster-format";
        posterFormat.textContent = formatBadgeText;
        posterFallback.append(posterIcon, posterFormat);

        thumbBox.append(selectBadge, videoBadge, posterFallback, image);
    } else {
        thumbBox.append(selectBadge, image);
    }

    const footer = documentObject.createElement("div");
    footer.className = "app-gallery-card-footer";
    const nameLabel = documentObject.createElement("div");
    nameLabel.className = "app-gallery-card-name";
    nameLabel.textContent = entry.fileName;

    const metaRow = documentObject.createElement("div");
    metaRow.className = "app-gallery-card-meta";
    const formatBadge = documentObject.createElement("span");
    formatBadge.className = "app-gallery-format-pill";
    formatBadge.textContent = formatBadgeText;
    const sizeSpan = documentObject.createElement("span");
    sizeSpan.textContent = formatByteSize(entry.sizeBytes);
    metaRow.append(formatBadge, sizeSpan);

    footer.append(nameLabel, metaRow);
    card.append(thumbBox, footer);
    updateCardTagPill(documentObject, card, tags);

    return { card, image, posterFallback, thumbBox };
}

/**
 * Creates a toolbar button via `context.ui.components.createButton` with a safe DOM fallback.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiComponentsApi> | null} components Optional UI kit components.
 * @param {{
 *   action: string,
 *   className?: string,
 *   label: string,
 *   onClick: () => void,
 *   pressed?: boolean,
 *   signal: AbortSignal,
 *   title?: string,
 *   variant?: "danger" | "default" | "primary",
 * }} spec Button specification.
 * @returns {HTMLButtonElement}
 */
function buildToolbarButton(documentObject, components, spec) {
    if (typeof components?.createButton === "function") {
        return components.createButton(documentObject, {
            attrs: { "data-action": spec.action },
            className: spec.className,
            label: spec.label,
            onClick: spec.onClick,
            pressed: spec.pressed,
            signal: spec.signal,
            size: "xs",
            title: spec.title,
            variant: spec.variant ?? "default",
        });
    }
    const button = documentObject.createElement("button");
    button.type = "button";
    const variantClass =
        spec.variant === "primary"
            ? " btn-primary"
            : spec.variant === "danger"
              ? " btn-danger"
              : "";
    button.className = `btn btn-xs${variantClass}${spec.className ? ` ${spec.className}` : ""}`;
    button.setAttribute("data-action", spec.action);
    if (typeof spec.pressed === "boolean") {
        button.setAttribute("aria-pressed", String(spec.pressed));
    }
    if (spec.title) {
        button.title = spec.title;
    }
    button.textContent = spec.label;
    button.addEventListener("click", spec.onClick, { signal: spec.signal });
    return button;
}

/**
 * Creates a compact toolbar `<select>` via `context.ui.components.createSelect` with a safe fallback.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiComponentsApi> | null} components Optional UI kit components.
 * @param {{
 *   ariaLabel: string,
 *   onChange: (value: string) => void,
 *   options: ReadonlyArray<{ label: string, value: string }>,
 *   signal: AbortSignal,
 *   value: string,
 * }} spec Select specification.
 * @returns {HTMLSelectElement}
 */
function buildToolbarSelect(documentObject, components, spec) {
    if (typeof components?.createSelect === "function") {
        return components.createSelect(documentObject, {
            ariaLabel: spec.ariaLabel,
            className: "app-gallery-bar-select",
            onChange: spec.onChange,
            options: spec.options,
            signal: spec.signal,
            size: "sm",
            value: spec.value,
        });
    }
    const select = documentObject.createElement("select");
    select.className = "select-input app-gallery-bar-select";
    select.setAttribute("aria-label", spec.ariaLabel);
    for (const item of spec.options) {
        const optionElement = documentObject.createElement("option");
        optionElement.value = item.value;
        optionElement.textContent = item.label;
        select.appendChild(optionElement);
    }
    select.value = spec.value;
    select.addEventListener("change", () => spec.onChange(select.value), { signal: spec.signal });
    return select;
}

/**
 * Computes responsive `createVirtualGrid` layout metrics matching `app-gallery.css` breakpoints.
 * @param {"small" | "medium" | "large"} gridSize Selected grid density.
 * @param {boolean} showCardInfo True when card footer metadata is shown.
 * @param {number} surfaceWidth Measured viewport width (`0` if unmeasured).
 * @param {number} surfaceHeight Measured viewport height (`0` if unmeasured).
 * @returns {{ gap: number, itemHeight: (columnWidth: number) => number, minColumnWidth: number }}
 */
function buildVirtualGridLayoutSpec(gridSize, showCardInfo, surfaceWidth, surfaceHeight) {
    const isCompact =
        (surfaceWidth > 0 && surfaceWidth <= COMPACT_SURFACE_MAX_WIDTH_PX) ||
        (surfaceHeight > 0 && surfaceHeight <= COMPACT_SURFACE_MAX_HEIGHT_PX);
    const isMedium =
        !isCompact &&
        ((surfaceWidth > 0 && surfaceWidth <= MEDIUM_SURFACE_MAX_WIDTH_PX) ||
            (surfaceHeight > 0 && surfaceHeight <= MEDIUM_SURFACE_MAX_HEIGHT_PX));

    let minColumnWidth = 172;
    let gap = 10;
    let footerHeight = 48;
    if (isCompact) {
        minColumnWidth = gridSize === "small" ? 92 : gridSize === "large" ? 146 : 114;
        gap = gridSize === "small" ? 5 : gridSize === "large" ? 8 : 6;
        footerHeight = 38;
    } else if (isMedium) {
        minColumnWidth = gridSize === "small" ? 108 : gridSize === "large" ? 184 : 140;
        gap = gridSize === "small" ? 7 : gridSize === "large" ? 10 : 8;
        footerHeight = 42;
    } else {
        minColumnWidth = gridSize === "small" ? 128 : gridSize === "large" ? 236 : 172;
        gap = gridSize === "small" ? 8 : gridSize === "large" ? 14 : 10;
        footerHeight = 48;
    }

    if (!showCardInfo) {
        gap = gridSize === "small" ? 3 : gridSize === "large" ? 6 : 4;
        footerHeight = 0;
    }

    const maxThumbHeight =
        surfaceHeight > 0
            ? Math.max(MIN_VIRTUAL_THUMB_HEIGHT_PX, surfaceHeight - (showCardInfo ? 64 : 16))
            : Number.POSITIVE_INFINITY;

    return {
        gap,
        itemHeight: (columnWidth) => {
            const rawThumbHeight = Math.round(columnWidth * 0.75);
            const clampedThumbHeight = Math.max(
                MIN_VIRTUAL_THUMB_HEIGHT_PX,
                Math.min(rawThumbHeight, maxThumbHeight)
            );
            return clampedThumbHeight + footerHeight;
        },
        minColumnWidth,
    };
}

/**
 * Creates a simple `<span>` fallback for badge labels.
 * @param {Document} documentObject DOM factory.
 * @param {string} className CSS class names.
 * @param {string} textContent Initial text.
 * @returns {HTMLSpanElement}
 */
function createFallbackSpan(documentObject, className, textContent) {
    const span = documentObject.createElement("span");
    span.className = className;
    span.textContent = textContent;
    return span;
}

/**
 * Creates a monochrome SVG film/video poster icon via safe DOM nodes.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiDomApi> | null} uiDom Optional UI DOM helpers.
 * @returns {Element}
 */
function createFilmIcon(documentObject, uiDom) {
    /** @type {ReadonlyArray<readonly [string, Readonly<Record<string, string>>]>} */
    const shapes = [
        ["rect", { height: "16", rx: "2", width: "20", x: "2", y: "4" }],
        ["polygon", { fill: "currentColor", points: "10,9 16,12 10,15", stroke: "none" }],
    ];
    if (typeof uiDom?.createSvgIcon === "function") {
        return uiDom.createSvgIcon(documentObject, shapes, {
            className: "app-gallery-video-poster-icon",
            size: "md",
        });
    }
    return createSafeSvgFallback(documentObject, shapes, "app-gallery-video-poster-icon");
}

/**
 * Builds the `All | Images | Videos` segmented filter control via `createTabs` with a safe fallback.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiComponentsApi> | null} components Optional UI kit components.
 * @param {{
 *   activeId: "all" | "images" | "videos",
 *   onChange: (nextType: "all" | "images" | "videos") => void,
 *   signal: AbortSignal,
 * }} spec Control options.
 * @returns {{ dispose: () => void, root: HTMLElement, setActiveId: (nextId: "all" | "images" | "videos") => void }}
 */
function createMediaTypeSegmentedControl(documentObject, components, spec) {
    if (typeof components?.createTabs === "function") {
        const handle = components.createTabs(documentObject, {
            activeId: spec.activeId,
            ariaLabel: "Media type filter",
            attrs: { "data-action": "media-type-filter" },
            className: "app-gallery-type-tabs",
            onChange: (id) => {
                if (GALLERY_MEDIA_TYPE_FILTERS.includes(/** @type {any} */ (id))) {
                    spec.onChange(/** @type {"all" | "images" | "videos"} */ (id));
                }
            },
            signal: spec.signal,
            tabs: MEDIA_TYPE_TAB_ITEMS,
            variant: "segmented",
        });
        return {
            dispose: () => handle.dispose(),
            root: handle.root,
            setActiveId: (nextId) => handle.setActiveId(nextId),
        };
    }

    const root = documentObject.createElement("div");
    root.className = "app-gallery-type-tabs";
    root.setAttribute("role", "tablist");
    root.setAttribute("aria-label", "Media type filter");
    root.setAttribute("data-action", "media-type-filter");
    /** @type {Map<string, HTMLButtonElement>} */
    const buttonsById = new Map();
    const syncActive = (activeId) => {
        for (const [id, button] of buttonsById.entries()) {
            const isSelected = id === activeId;
            button.setAttribute("aria-selected", String(isSelected));
            button.className = isSelected
                ? "btn btn-xs app-gallery-type-tab is-active"
                : "btn btn-xs app-gallery-type-tab";
        }
    };
    for (const tab of MEDIA_TYPE_TAB_ITEMS) {
        const button = documentObject.createElement("button");
        button.type = "button";
        button.setAttribute("role", "tab");
        button.setAttribute("data-tab-id", tab.id);
        button.textContent = tab.label;
        button.addEventListener(
            "click",
            () => {
                syncActive(tab.id);
                spec.onChange(/** @type {"all" | "images" | "videos"} */ (tab.id));
            },
            { signal: spec.signal }
        );
        buttonsById.set(tab.id, button);
        root.appendChild(button);
    }
    syncActive(spec.activeId);
    return {
        dispose: () => {},
        root,
        setActiveId: syncActive,
    };
}

/**
 * Creates a small monochrome play-triangle SVG icon for the top-right video badge.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiDomApi> | null} uiDom Optional UI DOM helpers.
 * @returns {Element}
 */
function createPlayTriangleIcon(documentObject, uiDom) {
    /** @type {ReadonlyArray<readonly [string, Readonly<Record<string, string>>]>} */
    const shapes = [["polygon", { fill: "currentColor", points: "7,5 19,12 7,19", stroke: "none" }]];
    if (typeof uiDom?.createSvgIcon === "function") {
        return uiDom.createSvgIcon(documentObject, shapes, {
            className: "app-gallery-video-badge-icon",
            size: "xs",
        });
    }
    return createSafeSvgFallback(documentObject, shapes, "app-gallery-video-badge-icon");
}

/**
 * Creates a monochrome SVG image placeholder icon for unsupported non-video formats.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiDomApi> | null} uiDom Optional UI DOM helpers.
 * @returns {Element}
 */
function createUnsupportedImageIcon(documentObject, uiDom) {
    /** @type {ReadonlyArray<readonly [string, Readonly<Record<string, string>>]>} */
    const shapes = [
        ["rect", { height: "18", rx: "2", width: "18", x: "3", y: "3" }],
        ["circle", { cx: "8.5", cy: "8.5", r: "1.5" }],
        ["polyline", { points: "21 15 16 10 5 21" }],
    ];
    if (typeof uiDom?.createSvgIcon === "function") {
        return uiDom.createSvgIcon(documentObject, shapes, {
            className: "app-gallery-unsupported-poster-icon",
            size: "md",
        });
    }
    return createSafeSvgFallback(documentObject, shapes, "app-gallery-unsupported-poster-icon");
}

/**
 * Builds an inline SVG element via `createElementNS` for minimal test mocks lacking `context.ui`.
 * @param {Document} documentObject DOM factory.
 * @param {ReadonlyArray<readonly [string, Readonly<Record<string, string>>]>} shapes SVG shapes.
 * @param {string} className CSS class name.
 * @returns {Element}
 */
function createSafeSvgFallback(documentObject, shapes, className) {
    const createSvg =
        typeof documentObject.createElementNS === "function"
            ? (tag) => documentObject.createElementNS(SVG_NS, tag)
            : (tag) => documentObject.createElement(tag);
    const svg = createSvg("svg");
    svg.setAttribute("class", className);
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.75");
    svg.setAttribute("aria-hidden", "true");
    for (const [tag, attrs] of shapes) {
        const node = createSvg(tag);
        for (const [key, value] of Object.entries(attrs)) {
            node.setAttribute(key, value);
        }
        svg.appendChild(node);
    }
    return svg;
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
 * Returns true when `node` equals `ancestor` or descends from `ancestor`.
 * @param {Node | null} node Candidate descendant.
 * @param {Node | null} ancestor Candidate container.
 * @returns {boolean}
 */
function isNodeInsideContainer(node, ancestor) {
    if (!node || !ancestor) {
        return false;
    }
    if (node === ancestor) {
        return true;
    }
    if (typeof ancestor.contains === "function") {
        return ancestor.contains(node);
    }
    let current = node.parentNode ?? null;
    while (current) {
        if (current === ancestor) {
            return true;
        }
        current = current.parentNode ?? null;
    }
    return false;
}

/**
 * Reads a finite `devicePixelRatio >= 1` from `globalObject`, defaulting to `1`.
 * @param {StratomiconGlobalObject} globalObject Host global object.
 * @returns {number}
 */
function readDevicePixelRatio(globalObject) {
    const raw = /** @type {{ devicePixelRatio?: unknown } | null | undefined} */ (globalObject)
        ?.devicePixelRatio;
    return typeof raw === "number" && Number.isFinite(raw) && raw >= 1 ? raw : 1;
}

/**
 * Estimates the measured card width for the non-virtual fallback viewport, or `null` when unmeasured.
 * @param {HTMLElement} scrollElement Scroll viewport container.
 * @param {"small" | "medium" | "large"} gridSize Active grid density.
 * @param {boolean} showCardInfo Active card info flag.
 * @returns {number | null}
 */
function resolveMeasuredFallbackCardWidth(scrollElement, gridSize, showCardInfo) {
    const viewportWidth =
        Number.isFinite(scrollElement.clientWidth) && scrollElement.clientWidth > 0
            ? scrollElement.clientWidth
            : 0;
    if (viewportWidth <= 0) {
        return null;
    }
    const viewportHeight =
        Number.isFinite(scrollElement.clientHeight) && scrollElement.clientHeight > 0
            ? scrollElement.clientHeight
            : 0;
    const spec = buildVirtualGridLayoutSpec(gridSize, showCardInfo, viewportWidth, viewportHeight);
    const columnCount = Math.max(
        1,
        Math.floor((viewportWidth + spec.gap) / (spec.minColumnWidth + spec.gap))
    );
    return Math.max(1, (viewportWidth - spec.gap * (columnCount - 1)) / columnCount);
}
