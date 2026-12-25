// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Multi-window `app-images:images` Tile Window workspace controller providing a responsive
 * gallery grid, Lightbox viewer, Left/Right `WindowShell` drawers, lazy thumbnail loading,
 * drag-and-drop & clipboard paste binary import, reactive vault refresh, and per-window
 * session-state persistence.
 */

import {
    handleExternalOsDrop,
    importBrowserImageFiles,
    runImageMutationAction,
} from "./image_gallery_actions.js";
import { renderDetailsDrawer, renderFoldersAndFiltersDrawer } from "./image_gallery_drawers.js";
import {
    GALLERY_DENSITIES,
    IMAGE_SORT_MODES,
    buildNomImageBlockSnippet,
    collectVaultImageFiles,
    extractClipboardImageFiles,
    filterAndSortImages,
    formatByteSize,
    getImageFormatBadge,
    isEditableEventTarget,
    isImageRelativePath,
    splitStemExtension,
} from "./image_model.js";
import { createManagedImageLoader } from "./image_source_loader.js";
import { createImageViewportController } from "./image_viewport.js";

const EAGER_THUMBNAIL_FALLBACK_CAP = 60;
const EVENT_REFRESH_DEBOUNCE_MS = 120;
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
 *   container: HTMLElement,
 *   density: "compact" | "medium" | "large",
 *   detailsDrawerContainer: HTMLElement | null,
 *   disposers: Array<() => void>,
 *   fileInput: HTMLInputElement,
 *   foldersDrawerContainer: HTMLElement | null,
 *   lightboxController: ReturnType<typeof createImageViewportController> | null,
 *   mode: "gallery" | "lightbox",
 *   searchDebounceTimerId: ReturnType<typeof setTimeout> | null,
 *   searchQuery: string,
 *   selectedPath: string | null,
 *   sortMode: "name_asc" | "name_desc" | "modified_desc" | "size_desc",
 *   thumbnailLoaders: Array<ReturnType<typeof createManagedImageLoader>>,
 *   thumbnailObserver: IntersectionObserver | null,
 *   windowId: string,
 *   windowShell: WindowShellApi,
 * }} ImagesWindowRuntime
 */

/**
 * Creates the multi-window Images workspace controller shared by all open `app-images:images` panes.
 * @param {{
 *   context: ShellPluginContext,
 *   documentObject: Document,
 *   getPreferences: () => import("./image_model.js").ImagePreferences,
 *   globalObject: StratomiconGlobalObject,
 *   onStateChanged: () => void,
 * }} options Controller dependencies.
 */
export function createImagesWorkspaceController(options) {
    const { context, documentObject, getPreferences, globalObject, onStateChanged } = options;
    const shell = context.shell;
    const transport = context.transport;
    const filesApi = context.files;

    /** @type {Map<string, ImagesWindowRuntime>} */
    const openWindows = new Map();
    /** @type {Map<string, Record<string, unknown>>} */
    const savedWindowStates = new Map();
    /** @type {Map<string, { naturalHeight: number, naturalWidth: number }>} */
    const dimensionsByPath = new Map();
    /** @type {Array<VaultFileEntry>} */
    let allImages = [];
    let allVaultPaths = new Set();
    let disposed = false;
    let hasLoadedVaultImages = false;
    let loadGeneration = 0;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let eventRefreshTimerId = null;
    /** @type {Set<string>} */
    const pendingReloadPaths = new Set();

    const getFilteredImages = (pane) =>
        filterAndSortImages(allImages, {
            folder: pane.activeFolder,
            format: pane.activeFormat,
            query: pane.searchQuery,
            sort: pane.sortMode,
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
        for (const loader of pane.thumbnailLoaders) {
            loader.dispose();
        }
        pane.thumbnailLoaders.length = 0;
    };

    const disposeLightbox = (pane) => {
        if (pane.lightboxController !== null) {
            pane.lightboxController.dispose();
            pane.lightboxController = null;
        }
    };

    const refreshVaultImages = async () => {
        if (disposed || typeof transport?.listVaultFiles !== "function") {
            return;
        }
        loadGeneration += 1;
        const currentGeneration = loadGeneration;
        const capturedEpoch = shell.getVaultEpoch?.() ?? null;
        try {
            const vaultFiles = await transport.listVaultFiles();
            if (
                disposed ||
                currentGeneration !== loadGeneration ||
                (capturedEpoch !== null && (shell.getVaultEpoch?.() ?? null) !== capturedEpoch)
            ) {
                return;
            }
            allVaultPaths = new Set(vaultFiles.map((entry) => entry.relativePath));
            allImages = collectVaultImageFiles(vaultFiles);
            hasLoadedVaultImages = true;
            const changedPaths = [...pendingReloadPaths];
            pendingReloadPaths.clear();
            const cacheBustToken = changedPaths.length > 0 ? Date.now() : null;
            for (const pane of openWindows.values()) {
                syncWindowView(pane, { changedPaths, cacheBustToken });
            }
        } catch (error) {
            if (!disposed) {
                void context.log?.warn?.("images.list_failed", {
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
        onStateChanged,
        refreshVaultImages,
        shell,
        syncWindowView: (pane) => syncWindowView(pane),
    };

    const syncDetailsDrawer = (pane) => {
        if (pane.detailsDrawerContainer === null) {
            return;
        }
        const selectedEntry =
            allImages.find((entry) => entry.relativePath === pane.selectedPath) ?? null;
        renderDetailsDrawer({
            container: pane.detailsDrawerContainer,
            dimensionsByPath,
            documentObject,
            isLightbox: pane.mode === "lightbox",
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
            onDelete: (entry) => void runImageMutationAction(actionDeps, pane, "delete", entry),
            onDuplicate: (entry) =>
                void runImageMutationAction(actionDeps, pane, "duplicate", entry),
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
            onOpenInDocuments: (entry) => {
                shell.openVaultFile(entry.relativePath);
            },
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
            onToggleLightbox: (entry) => {
                pane.selectedPath = entry.relativePath;
                pane.mode = pane.mode === "lightbox" ? "gallery" : "lightbox";
                syncWindowView(pane);
                onStateChanged();
            },
            selectedEntry,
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
            container: pane.foldersDrawerContainer,
            documentObject,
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
            searchQuery: pane.searchQuery,
        });
    };

    const syncWindowHeader = (pane, filteredCount) => {
        const selectedEntry =
            allImages.find((entry) => entry.relativePath === pane.selectedPath) ?? null;
        if (pane.mode === "lightbox" && selectedEntry !== null) {
            pane.windowShell.setTitle(selectedEntry.fileName);
            pane.windowShell.setSubtitle(selectedEntry.relativePath);
            pane.windowShell.setHeaderBadge(
                getImageFormatBadge(selectedEntry.relativePath),
                "neutral"
            );
        } else {
            pane.windowShell.setTitle("Images");
            pane.windowShell.setSubtitle(
                pane.activeFolder === null
                    ? null
                    : pane.activeFolder.length > 0
                      ? pane.activeFolder
                      : "Vault root"
            );
            pane.windowShell.setHeaderBadge(
                `${filteredCount} ${filteredCount === 1 ? "image" : "images"}`,
                "neutral"
            );
        }
    };

    const selectGalleryCard = (pane, cardElement, relativePath) => {
        if (pane.activeCardElement !== null && pane.activeCardElement !== cardElement) {
            pane.activeCardElement.classList?.remove("is-selected");
        }
        pane.selectedPath = relativePath;
        pane.activeCardElement = cardElement;
        cardElement.classList?.add("is-selected");
        syncDetailsDrawer(pane);
        onStateChanged();
    };

    const renderGallerySurface = (pane, filteredImages) => {
        disposeLightbox(pane);
        disposeThumbnailResources(pane);

        const root = documentObject.createElement("div");
        root.className = "app-images-gallery-root";
        root.tabIndex = 0;

        const bar = documentObject.createElement("div");
        bar.className = "app-images-gallery-bar";

        const importButton = documentObject.createElement("button");
        importButton.type = "button";
        importButton.className = "btn btn-xs btn-primary";
        importButton.setAttribute("data-action", "import-images");
        importButton.textContent = "Import";
        importButton.addEventListener("click", () => {
            pane.fileInput.value = "";
            pane.fileInput.click();
        });

        const densitySelect = documentObject.createElement("select");
        densitySelect.className = "select-input app-images-bar-select";
        densitySelect.setAttribute("aria-label", "Thumbnail density");
        for (const density of GALLERY_DENSITIES) {
            const optionElement = documentObject.createElement("option");
            optionElement.value = density;
            optionElement.textContent = density.charAt(0).toUpperCase() + density.slice(1);
            densitySelect.appendChild(optionElement);
        }
        densitySelect.value = pane.density;
        densitySelect.addEventListener("change", () => {
            pane.density = /** @type {ImagesWindowRuntime["density"]} */ (densitySelect.value);
            grid.setAttribute("data-density", pane.density);
            onStateChanged();
        });

        const sortSelect = documentObject.createElement("select");
        sortSelect.className = "select-input app-images-bar-select";
        sortSelect.setAttribute("aria-label", "Sort images");
        for (const [value, label] of SORT_LABELS) {
            const optionElement = documentObject.createElement("option");
            optionElement.value = value;
            optionElement.textContent = label;
            sortSelect.appendChild(optionElement);
        }
        sortSelect.value = pane.sortMode;
        sortSelect.addEventListener("change", () => {
            pane.sortMode = /** @type {ImagesWindowRuntime["sortMode"]} */ (sortSelect.value);
            syncWindowView(pane);
            onStateChanged();
        });

        const refreshButton = documentObject.createElement("button");
        refreshButton.type = "button";
        refreshButton.className = "btn btn-xs";
        refreshButton.setAttribute("data-action", "refresh-gallery");
        refreshButton.textContent = "Refresh";
        refreshButton.addEventListener("click", () => void refreshVaultImages());

        const countLabel = documentObject.createElement("span");
        countLabel.className = "image-viewer-meta app-images-bar-count";
        countLabel.textContent = `${filteredImages.length} of ${allImages.length}`;

        bar.append(importButton, pane.fileInput, densitySelect, sortSelect, refreshButton, countLabel);
        root.appendChild(bar);

        const grid = documentObject.createElement("div");
        grid.className = "app-images-grid";
        grid.setAttribute("data-density", pane.density);

        if (filteredImages.length === 0) {
            const empty = documentObject.createElement("div");
            empty.className = "app-images-empty-state";
            const emptyHeading = documentObject.createElement("div");
            emptyHeading.className = "app-images-empty-title";
            emptyHeading.textContent =
                allImages.length === 0 ? "No images in this vault" : "No matching images";
            const emptyCopy = documentObject.createElement("p");
            emptyCopy.className = "app-images-empty-copy";
            emptyCopy.textContent =
                allImages.length === 0
                    ? "Import images, drag image files onto this window, or paste from your clipboard (Ctrl+V)."
                    : "Clear or adjust your folder, format, or search filter.";
            empty.append(emptyHeading, emptyCopy);
            root.appendChild(empty);
        } else {
            /** @type {WeakMap<Element, { load: () => void, loaded: boolean, trim: () => void }>} */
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
                                      if (!binding.loaded) {
                                          binding.loaded = true;
                                          binding.load();
                                      }
                                  } else if (binding.loaded) {
                                      binding.loaded = false;
                                      binding.trim();
                                  }
                              }
                          },
                          { root: grid, rootMargin: "240px 0px" }
                      )
                    : null;
            pane.thumbnailObserver = observer;

            const fragment = documentObject.createDocumentFragment();
            let eagerLoadedCount = 0;
            for (const entry of filteredImages) {
                const isSelected = pane.selectedPath === entry.relativePath;
                const built = buildGalleryCardElement({
                    documentObject,
                    entry,
                    globalObject,
                    isSelected,
                    onDimensionsLoaded: ({ naturalHeight, naturalWidth }) => {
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
                    transport,
                });
                pane.thumbnailLoaders.push(built.loader);
                if (isSelected) {
                    pane.activeCardElement = built.card;
                }
                if (observer !== null) {
                    cardLoaderBindings.set(built.card, {
                        load: () => built.loader.load(entry.relativePath),
                        loaded: false,
                        trim: () => built.loader.unload(),
                    });
                    observer.observe(built.card);
                } else if (eagerLoadedCount < EAGER_THUMBNAIL_FALLBACK_CAP) {
                    built.loader.load(entry.relativePath);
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
                const card = resolveCardFromEvent(event);
                const relativePath = card?.getAttribute("data-relative-path");
                if (card && relativePath) {
                    selectGalleryCard(pane, card, relativePath);
                }
            });
            grid.addEventListener("dblclick", (event) => {
                const card = resolveCardFromEvent(event);
                const relativePath = card?.getAttribute("data-relative-path");
                if (relativePath) {
                    pane.selectedPath = relativePath;
                    pane.mode = "lightbox";
                    syncWindowView(pane);
                    onStateChanged();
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
                    pane.selectedPath = relativePath;
                    pane.mode = "lightbox";
                    syncWindowView(pane);
                    onStateChanged();
                } else if (keyboardEvent.key === " ") {
                    keyboardEvent.preventDefault();
                    selectGalleryCard(pane, card, relativePath);
                }
            });

            root.appendChild(grid);
        }

        pane.container.replaceChildren(root);
    };

    const renderLightboxSurface = (pane, filteredImages, targetEntry, syncOptions = {}) => {
        disposeThumbnailResources(pane);

        const siblingPool = filteredImages.some(
            (entry) => entry.relativePath === targetEntry.relativePath
        )
            ? filteredImages
            : allImages;

        if (pane.lightboxController !== null) {
            pane.lightboxController.setSiblings(siblingPool);
            const currentPath = pane.lightboxController.getCurrentRelativePath();
            if (currentPath !== targetEntry.relativePath) {
                pane.lightboxController.loadFile(targetEntry);
            } else if (
                syncOptions.cacheBustToken &&
                Array.isArray(syncOptions.changedPaths) &&
                syncOptions.changedPaths.includes(targetEntry.relativePath)
            ) {
                pane.lightboxController.reload(syncOptions.cacheBustToken);
            }
            return;
        }

        const lightboxHost = documentObject.createElement("div");
        lightboxHost.className = "app-images-lightbox-root";
        pane.container.replaceChildren(lightboxHost);

        pane.lightboxController = createImageViewportController({
            container: lightboxHost,
            documentObject,
            file: targetEntry,
            globalObject,
            isInteractionBlocked: () =>
                Boolean(shell.isModalOpen?.() || shell.isContextMenuOpen?.()),
            loaderScope: "workspace",
            onBackToGallery: () => {
                pane.mode = "gallery";
                syncWindowView(pane);
                onStateChanged();
            },
            onDimensionsLoaded: ({ naturalHeight, naturalWidth, relativePath }) => {
                if (naturalWidth > 0 && naturalHeight > 0) {
                    dimensionsByPath.set(relativePath, { naturalHeight, naturalWidth });
                    if (pane.selectedPath === relativePath) {
                        syncDetailsDrawer(pane);
                    }
                }
            },
            onNavigateSibling: (nextRelativePath) => {
                pane.selectedPath = nextRelativePath;
                syncWindowView(pane);
                onStateChanged();
            },
            preferences: getPreferences(),
            siblings: siblingPool,
            transport,
        });
    };

    const syncWindowView = (pane, syncOptions = {}) => {
        if (disposed || !openWindows.has(pane.windowId)) {
            return;
        }
        const filteredImages = getFilteredImages(pane);
        const selectedEntry =
            allImages.find((entry) => entry.relativePath === pane.selectedPath) ?? null;

        if (pane.mode === "lightbox" && selectedEntry === null) {
            if (pane.selectedPath !== null && !hasLoadedVaultImages) {
                syncWindowHeader(pane, 0);
                syncFoldersDrawer(pane);
                syncDetailsDrawer(pane);
                return;
            }
            pane.mode = "gallery";
            pane.selectedPath = null;
        }

        syncWindowHeader(pane, filteredImages.length);
        syncFoldersDrawer(pane);
        syncDetailsDrawer(pane);

        if (pane.mode === "lightbox" && selectedEntry !== null) {
            renderLightboxSurface(pane, filteredImages, selectedEntry, syncOptions);
            return;
        }
        renderGallerySurface(pane, filteredImages);
    };

    const hydratePaneFromSavedState = (pane, saved) => {
        const preferences = getPreferences();
        pane.activeFolder = typeof saved?.activeFolder === "string" ? saved.activeFolder : null;
        pane.activeFormat = typeof saved?.activeFormat === "string" ? saved.activeFormat : null;
        pane.density = GALLERY_DENSITIES.includes(/** @type {any} */ (saved?.density))
            ? /** @type {ImagesWindowRuntime["density"]} */ (saved.density)
            : preferences.galleryDensity;
        pane.searchQuery = typeof saved?.searchQuery === "string" ? saved.searchQuery : "";
        pane.selectedPath =
            typeof saved?.selectedPath === "string" && saved.selectedPath.length > 0
                ? saved.selectedPath
                : null;
        pane.mode =
            saved?.mode === "lightbox" && pane.selectedPath !== null ? "lightbox" : "gallery";
        pane.sortMode = IMAGE_SORT_MODES.includes(/** @type {any} */ (saved?.sortMode))
            ? /** @type {ImagesWindowRuntime["sortMode"]} */ (saved.sortMode)
            : "name_asc";
    };

    const cleanupPane = (pane) => {
        clearPaneSearchTimer(pane);
        disposeLightbox(pane);
        disposeThumbnailResources(pane);
        pane.container.classList?.remove("app-images-drop-active");
        for (const dispose of pane.disposers) {
            if (typeof dispose === "function") {
                dispose();
            }
        }
        pane.disposers.length = 0;
    };

    const mount = (windowContext) => {
        const { container, launchParams, restoredState, windowId, windowShell } = windowContext;
        const preferences = getPreferences();
        const saved =
            (restoredState && typeof restoredState === "object" ? restoredState : null) ??
            savedWindowStates.get(windowId) ??
            null;
        const launch = launchParams && typeof launchParams === "object" ? launchParams : null;
        const seededPath =
            typeof launch?.relativePath === "string" && launch.relativePath.length > 0
                ? launch.relativePath
                : typeof saved?.selectedPath === "string" && saved.selectedPath.length > 0
                  ? saved.selectedPath
                  : null;
        const seededMode =
            launch?.mode === "lightbox" || (seededPath !== null && launch?.relativePath)
                ? "lightbox"
                : saved?.mode === "lightbox" && seededPath !== null
                  ? "lightbox"
                  : "gallery";

        const fileInput = documentObject.createElement("input");
        fileInput.type = "file";
        fileInput.accept = "image/*";
        fileInput.multiple = true;
        fileInput.hidden = true;

        /** @type {ImagesWindowRuntime} */
        const pane = {
            activeCardElement: null,
            activeFolder: typeof saved?.activeFolder === "string" ? saved.activeFolder : null,
            activeFormat: typeof saved?.activeFormat === "string" ? saved.activeFormat : null,
            container,
            density: GALLERY_DENSITIES.includes(/** @type {any} */ (saved?.density))
                ? /** @type {ImagesWindowRuntime["density"]} */ (saved.density)
                : preferences.galleryDensity,
            detailsDrawerContainer: null,
            disposers: [],
            fileInput,
            foldersDrawerContainer: null,
            lightboxController: null,
            mode: seededMode,
            searchDebounceTimerId: null,
            searchQuery: typeof saved?.searchQuery === "string" ? saved.searchQuery : "",
            selectedPath: seededPath,
            sortMode: IMAGE_SORT_MODES.includes(/** @type {any} */ (saved?.sortMode))
                ? /** @type {ImagesWindowRuntime["sortMode"]} */ (saved.sortMode)
                : "name_asc",
            thumbnailLoaders: [],
            thumbnailObserver: null,
            windowId,
            windowShell,
        };
        openWindows.set(windowId, pane);

        if (typeof windowShell.registerDrawerView === "function") {
            pane.disposers.push(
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
            pane.disposers.push(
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
            pane.disposers.push(
                windowShell.onCaptureCloseState(() => serializePaneState(pane))
            );
        }
        if (typeof windowShell.onExternalFileDrop === "function") {
            pane.disposers.push(
                windowShell.onExternalFileDrop((dropEvent) => {
                    void handleExternalOsDrop(actionDeps, pane, dropEvent);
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
            container.classList?.add("app-images-drop-active");
        };
        const onDragLeave = (event) => {
            const dragEvent = /** @type {DragEvent} */ (event);
            const related = /** @type {Node | null} */ (dragEvent.relatedTarget ?? null);
            if (related && typeof container.contains === "function" && container.contains(related)) {
                return;
            }
            container.classList?.remove("app-images-drop-active");
        };
        const onDrop = (event) => {
            const dragEvent = /** @type {DragEvent} */ (event);
            const droppedFiles = Array.from(dragEvent.dataTransfer?.files ?? []);
            container.classList?.remove("app-images-drop-active");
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
        fileInput.addEventListener("change", onFileInputChange);
        pane.disposers.push(() => {
            fileInput.removeEventListener("change", onFileInputChange);
            fileInput.value = "";
        });

        container.addEventListener("paste", onPaste);
        container.addEventListener("dragover", onDragOver);
        container.addEventListener("dragleave", onDragLeave);
        container.addEventListener("drop", onDrop);
        pane.disposers.push(
            () => container.removeEventListener("paste", onPaste),
            () => container.removeEventListener("dragover", onDragOver),
            () => container.removeEventListener("dragleave", onDragLeave),
            () => container.removeEventListener("drop", onDrop)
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
                pane.lightboxController?.applyPreferences(nextPreferences);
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
            pendingReloadPaths.clear();
            for (const pane of openWindows.values()) {
                cleanupPane(pane);
            }
            openWindows.clear();
            savedWindowStates.clear();
            dimensionsByPath.clear();
        },
        handleVaultClosed() {
            loadGeneration += 1;
            clearEventRefreshTimer();
            pendingReloadPaths.clear();
            allImages = [];
            allVaultPaths = new Set();
            hasLoadedVaultImages = false;
            savedWindowStates.clear();
            dimensionsByPath.clear();
            for (const pane of openWindows.values()) {
                clearPaneSearchTimer(pane);
                pane.activeFolder = null;
                pane.activeFormat = null;
                pane.searchQuery = "";
                pane.selectedPath = null;
                pane.mode = "gallery";
                syncWindowView(pane);
            }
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
                for (const pane of openWindows.values()) {
                    if (pane.selectedPath === oldPath) {
                        pane.selectedPath = newPath;
                    }
                }
                pendingReloadPaths.add(newPath);
            } else {
                for (const path of relevantPaths) {
                    dimensionsByPath.delete(path);
                    pendingReloadPaths.add(path);
                }
            }
            scheduleVaultRefresh();
        },
        mount,
        refreshVaultImages,
        resetState() {
            savedWindowStates.clear();
            const defaultDensity = getPreferences().galleryDensity;
            for (const pane of openWindows.values()) {
                clearPaneSearchTimer(pane);
                pane.activeFolder = null;
                pane.activeFormat = null;
                pane.density = defaultDensity;
                pane.searchQuery = "";
                pane.sortMode = "name_asc";
                pane.mode = "gallery";
                pane.selectedPath = null;
                syncWindowView(pane);
            }
        },
    };
}

/**
 * Builds one lightweight gallery card DOM node and its lazy `ManagedImageLoader` (without calling
 * `load()` immediately so an `IntersectionObserver` can stream cards near the viewport).
 * @param {{
 *   documentObject: Document,
 *   entry: VaultFileEntry,
 *   globalObject: StratomiconGlobalObject,
 *   isSelected: boolean,
 *   onDimensionsLoaded: (metrics: { naturalHeight: number, naturalWidth: number }) => void,
 *   transport: Readonly<ScopedPluginTransport> | StratomiconTransport | null,
 * }} options Card options.
 * @returns {{ card: HTMLDivElement, loader: ReturnType<typeof createManagedImageLoader> }}
 */
function buildGalleryCardElement(options) {
    const { documentObject, entry, globalObject, isSelected, onDimensionsLoaded, transport } =
        options;

    const card = documentObject.createElement("div");
    card.className = isSelected ? "app-images-card is-selected" : "app-images-card";
    card.setAttribute("role", "button");
    card.tabIndex = 0;
    card.setAttribute("data-relative-path", entry.relativePath);
    card.title = entry.relativePath;

    const thumbBox = documentObject.createElement("div");
    thumbBox.className = "app-images-card-thumb";
    const image = documentObject.createElement("img");
    image.className = "app-images-card-img";
    image.alt = entry.fileName;
    image.loading = "lazy";
    image.decoding = "async";
    image.draggable = false;
    thumbBox.appendChild(image);

    const loader = createManagedImageLoader({
        globalObject,
        imageElement: image,
        onLoaded: onDimensionsLoaded,
        scope: "workspace",
        transport,
    });

    const footer = documentObject.createElement("div");
    footer.className = "app-images-card-footer";
    const nameLabel = documentObject.createElement("div");
    nameLabel.className = "app-images-card-name";
    nameLabel.textContent = entry.fileName;

    const metaRow = documentObject.createElement("div");
    metaRow.className = "app-images-card-meta";
    const formatBadge = documentObject.createElement("span");
    formatBadge.className = "app-images-format-pill";
    formatBadge.textContent = getImageFormatBadge(entry.relativePath);
    const sizeSpan = documentObject.createElement("span");
    sizeSpan.textContent = formatByteSize(entry.sizeBytes);
    metaRow.append(formatBadge, sizeSpan);

    footer.append(nameLabel, metaRow);
    card.append(thumbBox, footer);

    return { card, loader };
}

/**
 * Walks up from an event target to find the enclosing `.app-images-card` inside `grid`.
 * Works identically in browser DOM and lightweight `MockElement` tests without `Element.closest`.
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
 * Serializes one window's durable gallery/lightbox state for `workspace_state.json`.
 * @param {ImagesWindowRuntime} pane Active window runtime.
 * @returns {Record<string, unknown>}
 */
function serializePaneState(pane) {
    return {
        activeFolder: pane.activeFolder,
        activeFormat: pane.activeFormat,
        density: pane.density,
        mode: pane.mode,
        searchQuery: pane.searchQuery,
        selectedPath: pane.selectedPath,
        sortMode: pane.sortMode,
    };
}
