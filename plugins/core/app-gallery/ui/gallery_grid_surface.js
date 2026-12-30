// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Persistent Gallery surface and virtualized card grid (`context.ui.components.createVirtualGrid`
 * with a leak-free `IntersectionObserver` fallback for minimal test harnesses), enforcing
 * `O(visible)` DOM nodes and active thumbnail loaders, DPR/width-aware thumbnail bucket selection,
 * and zero-rebuild toolbar and scroll preservation across vault updates.
 */

import {
    GALLERY_GRID_SIZES,
    formatByteSize,
    getImageFormatBadge,
} from "./gallery_model.js";
import { createManagedGalleryLoader } from "./gallery_source_loader.js";

const COMPACT_SURFACE_MAX_HEIGHT_PX = 340;
const COMPACT_SURFACE_MAX_WIDTH_PX = 440;
const EAGER_THUMBNAIL_FALLBACK_CAP = 60;
const MEDIUM_SURFACE_MAX_HEIGHT_PX = 460;
const MEDIUM_SURFACE_MAX_WIDTH_PX = 640;
const MIN_VIRTUAL_THUMB_HEIGHT_PX = 76;
const SORT_LABELS = Object.freeze([
    ["name_asc", "Name A-Z"],
    ["name_desc", "Name Z-A"],
    ["modified_desc", "Newest"],
    ["size_desc", "Largest"],
]);
const THUMB_MD_MAX_EDGE_PX = 256;
const VIRTUAL_OVERSCAN_ROWS = 1;

/**
 * @typedef {{
 *   card: HTMLElement,
 *   entry: VaultFileEntry,
 *   image: HTMLImageElement,
 *   loader: ReturnType<typeof createManagedGalleryLoader> | null,
 * }} MountedGalleryCard
 */

/**
 * Creates a persistent Gallery surface hosting the toolbar, batch bar, empty state, and virtualized
 * thumbnail grid for one mounted `app-gallery:gallery` Tile Window.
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
 *   onCardClick: (cardElement: HTMLElement, relativePath: string, modifiers: { range: boolean, toggle: boolean }) => void,
 *   onCardOpen: (relativePath: string, newWindow: boolean) => void,
 *   onClearMultiSelect: () => void,
 *   onDimensionsLoaded: (relativePath: string, dims: { naturalHeight: number, naturalWidth: number }) => void,
 *   onGridSizeChange: (nextSize: "small" | "medium" | "large") => void,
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
        onCardClick,
        onCardOpen,
        onClearMultiSelect,
        onDimensionsLoaded,
        onGridSizeChange,
        onOpenBatchTags,
        onRefreshClick,
        onSelectAllVisible,
        onSortModeChange,
        onToggleCardInfo,
        thumbnailPool,
        transport,
    } = options;

    const surfaceController = new AbortController();
    const createVirtualGrid =
        typeof context.ui?.components?.createVirtualGrid === "function"
            ? context.ui.components.createVirtualGrid
            : null;

    let currentGridSize = options.gridSize;
    let currentShowCardInfo = options.showCardInfo;
    let currentShowToolbar = options.showToolbar;
    let currentSortMode = options.sortMode;
    /** @type {Array<VaultFileEntry>} */
    let currentItems = [];
    let currentTotalImageCount = 0;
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
    /** @type {UiVirtualGridHandle<VaultFileEntry> | null} */
    let virtualGrid = null;

    const root = documentObject.createElement("div");
    root.className = "app-gallery-root";
    root.tabIndex = 0;
    root.setAttribute("data-show-info", String(currentShowCardInfo));
    root.setAttribute("data-show-toolbar", String(currentShowToolbar));

    const layout = documentObject.createElement("div");
    layout.className = "app-gallery-layout";

    const bar = documentObject.createElement("div");
    bar.className = "app-gallery-bar";
    bar.hidden = !currentShowToolbar;

    const importButton = documentObject.createElement("button");
    importButton.type = "button";
    importButton.className = "btn btn-xs btn-primary";
    importButton.setAttribute("data-action", "import-images");
    importButton.textContent = "Import";
    importButton.addEventListener(
        "click",
        () => {
            fileInput.value = "";
            fileInput.click();
        },
        { signal: surfaceController.signal }
    );

    const gridSizeSelect = documentObject.createElement("select");
    gridSizeSelect.className = "select-input app-gallery-bar-select";
    gridSizeSelect.setAttribute("aria-label", "Thumbnail size");
    for (const gridSize of GALLERY_GRID_SIZES) {
        const optionElement = documentObject.createElement("option");
        optionElement.value = gridSize;
        optionElement.textContent = gridSize.charAt(0).toUpperCase() + gridSize.slice(1);
        gridSizeSelect.appendChild(optionElement);
    }
    gridSizeSelect.value = currentGridSize;
    gridSizeSelect.addEventListener(
        "change",
        () => {
            onGridSizeChange(
                /** @type {"small" | "medium" | "large"} */ (gridSizeSelect.value)
            );
        },
        { signal: surfaceController.signal }
    );

    const sortSelect = documentObject.createElement("select");
    sortSelect.className = "select-input app-gallery-bar-select";
    sortSelect.setAttribute("aria-label", "Sort images");
    for (const [value, label] of SORT_LABELS) {
        const optionElement = documentObject.createElement("option");
        optionElement.value = value;
        optionElement.textContent = label;
        sortSelect.appendChild(optionElement);
    }
    sortSelect.value = currentSortMode;
    sortSelect.addEventListener(
        "change",
        () => {
            onSortModeChange(
                /** @type {"name_asc" | "name_desc" | "modified_desc" | "size_desc"} */ (
                    sortSelect.value
                )
            );
        },
        { signal: surfaceController.signal }
    );

    const cardInfoButton = documentObject.createElement("button");
    cardInfoButton.type = "button";
    cardInfoButton.className = "btn btn-xs app-gallery-toggle-btn";
    cardInfoButton.setAttribute("data-action", "toggle-card-info");
    cardInfoButton.setAttribute("aria-pressed", String(currentShowCardInfo));
    cardInfoButton.title = currentShowCardInfo
        ? "Hide image filename, format, and size on cards"
        : "Show image filename, format, and size on cards";
    cardInfoButton.textContent = "Card info";
    cardInfoButton.addEventListener("click", () => onToggleCardInfo(), {
        signal: surfaceController.signal,
    });

    const refreshButton = documentObject.createElement("button");
    refreshButton.type = "button";
    refreshButton.className = "btn btn-xs";
    refreshButton.setAttribute("data-action", "refresh-gallery");
    refreshButton.textContent = "Refresh";
    refreshButton.addEventListener("click", () => onRefreshClick(), {
        signal: surfaceController.signal,
    });

    const countLabel = documentObject.createElement("span");
    countLabel.className = "app-gallery-meta app-gallery-bar-count";
    countLabel.textContent = "0 of 0";

    bar.append(
        importButton,
        fileInput,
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
    batchBar.hidden = true;
    const batchCount = documentObject.createElement("span");
    batchCount.className = "app-gallery-batch-count";
    batchCount.setAttribute("data-batch-count", "");
    batchCount.textContent = "0 images selected";
    const batchTagBtn = documentObject.createElement("button");
    batchTagBtn.type = "button";
    batchTagBtn.className = "btn btn-xs btn-primary";
    batchTagBtn.setAttribute("data-action", "open-batch-tags");
    batchTagBtn.textContent = "Tag selected";
    batchTagBtn.addEventListener("click", () => onOpenBatchTags(), {
        signal: surfaceController.signal,
    });
    const selectAllBtn = documentObject.createElement("button");
    selectAllBtn.type = "button";
    selectAllBtn.className = "btn btn-xs";
    selectAllBtn.setAttribute("data-action", "select-all-visible");
    selectAllBtn.textContent = "Select all";
    selectAllBtn.addEventListener("click", () => onSelectAllVisible(), {
        signal: surfaceController.signal,
    });
    const clearSelectBtn = documentObject.createElement("button");
    clearSelectBtn.type = "button";
    clearSelectBtn.className = "btn btn-xs";
    clearSelectBtn.setAttribute("data-action", "clear-selection-bar");
    clearSelectBtn.textContent = "Clear";
    clearSelectBtn.addEventListener("click", () => onClearMultiSelect(), {
        signal: surfaceController.signal,
    });
    batchBar.append(batchCount, batchTagBtn, selectAllBtn, clearSelectBtn);
    layout.appendChild(batchBar);

    const emptyState = documentObject.createElement("div");
    emptyState.className = "app-gallery-empty-state";
    const emptyHeading = documentObject.createElement("div");
    emptyHeading.className = "app-gallery-empty-title";
    emptyHeading.textContent = "No images in this vault";
    const emptyCopy = documentObject.createElement("p");
    emptyCopy.className = "app-gallery-empty-copy";
    emptyCopy.textContent =
        "Import images, drag image files onto this window, or paste from your clipboard (Ctrl+V).";
    emptyState.append(emptyHeading, emptyCopy);
    layout.appendChild(emptyState);

    /** @type {HTMLElement} */
    let scrollElement;
    /** @type {HTMLElement} */
    let gridElement;

    const createCardLoader = (entry, card, image, useIntersectionRestoreGate) => {
        /** @type {ReturnType<typeof createManagedGalleryLoader>} */
        let loader;
        loader = createManagedGalleryLoader({
            canRestore: () =>
                !disposed &&
                !isTileHidden() &&
                activeLoaders.has(loader) &&
                (!useIntersectionRestoreGate || intersectingLoaders.has(loader)),
            globalObject,
            imageElement: image,
            onError: (message, code) => {
                card.setAttribute("data-thumbnail-error", code || "failed");
                card.title = message;
            },
            onLoaded: ({ animated, naturalHeight, naturalWidth }) => {
                card.removeAttribute("data-thumbnail-error");
                if (animated) {
                    card.setAttribute("data-thumbnail-animated", "true");
                }
                if (naturalWidth > 0 && naturalHeight > 0) {
                    onDimensionsLoaded(entry.relativePath, { naturalHeight, naturalWidth });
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
            ariaLabel: "Vault images",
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
                });
                const loader = createCardLoader(entry, built.card, built.image, false);
                mountedCardsByPath.set(entry.relativePath, {
                    card: built.card,
                    entry,
                    image: built.image,
                    loader,
                });
                mountedRecordByNode.set(built.card, {
                    loader,
                    relativePath: entry.relativePath,
                });
                loader.load(entry.relativePath, {
                    cacheBustToken: getCacheBustToken(entry.relativePath),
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
            });
            /** @type {MountedGalleryCard} */
            const mountedRecord = {
                card: built.card,
                entry,
                image: built.image,
                loader: null,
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
                                built.image,
                                true
                            );
                        }
                        intersectingLoaders.add(mountedRecord.loader);
                        mountedRecord.loader.load(entry.relativePath, { cacheBustToken });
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
                mountedRecord.loader = createCardLoader(entry, built.card, built.image, false);
                mountedRecord.loader.load(entry.relativePath, { cacheBustToken });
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
        countLabel.textContent = `${currentItems.length} of ${currentTotalImageCount}`;
        const isEmpty = currentItems.length === 0;
        emptyState.hidden = !isEmpty;
        scrollElement.hidden = isEmpty;
        if (isEmpty) {
            emptyHeading.textContent =
                currentTotalImageCount === 0 ? "No images in this vault" : "No matching images";
            emptyCopy.textContent =
                currentTotalImageCount === 0
                    ? "Import images, drag image files onto this window, or paste from your clipboard (Ctrl+V)."
                    : "Clear or adjust your folder, format, or search filter.";
        }
    };

    const syncSelectionUi = () => {
        const selectedPaths = getSelectedPaths();
        const primarySelected = getSelectedPrimaryPath();
        const multiCount = selectedPaths.size;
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
        batchBar.hidden = multiCount < 2;
        batchCount.textContent = `${multiCount} images selected`;
    };

    return {
        dispose() {
            if (disposed) {
                return;
            }
            disposed = true;
            surfaceController.abort();
            if (virtualGrid !== null) {
                virtualGrid.dispose();
                virtualGrid = null;
            }
            disposeFallbackGridResources();
            mountedCardsByPath.clear();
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
        syncDisplayState(nextState) {
            if (disposed) {
                return;
            }
            const previousGridSize = currentGridSize;
            const previousShowCardInfo = currentShowCardInfo;
            currentGridSize = nextState.gridSize;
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
                ? "Hide image filename, format, and size on cards"
                : "Show image filename, format, and size on cards";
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
            thumbnailPool?.trimMemory();
        },
        updateItems(filteredImages, totalImageCount, updateOptions = {}) {
            if (disposed) {
                return;
            }
            currentItems = filteredImages;
            currentTotalImageCount = totalImageCount;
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
                virtualGrid.setItems(filteredImages);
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
 * @param {ReadonlyArray<string>} tags Current tags on the image.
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
 * Builds one lightweight gallery card DOM node and its `<img>` element.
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
