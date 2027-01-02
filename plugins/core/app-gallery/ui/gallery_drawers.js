// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Persistent safe-DOM Left (`Folders & filters`) and Right (`Details`) `WindowShell` drawer
 * renderers for Stratomicon's unified image + video `app-gallery` plugin.
 */

import {
    collectImageFolders,
    extractParentFolder,
    formatByteSize,
    formatDimensionsSummary,
    getMediaFormatBadge,
    getMediaKind,
} from "./gallery_model.js";
import {
    createPersistentBatchTagSection,
    createPersistentSingleTagSection,
} from "./gallery_tag_editor.js";
import {
    buildTagTree,
    countUntaggedImages,
    filterTagTree,
} from "./gallery_tags_model.js";

const FORMAT_FILTER_ORDER = Object.freeze([
    "PNG",
    "JPG",
    "WEBP",
    "GIF",
    "SVG",
    "AVIF",
    "BMP",
    "ICO",
    "MP4",
    "WEBM",
    "MOV",
    "M4V",
    "OGV",
    "MKV",
    "WMV",
    "AVI",
    "MPG",
    "MPEG",
    "3GP",
    "RM",
]);

/**
 * @typedef {{
 *   batchActions: HTMLDivElement,
 *   batchSection: HTMLDivElement,
 *   batchTagHandle: ReturnType<typeof createPersistentBatchTagSection>,
 *   callbacks: DetailsDrawerCallbacks,
 *   emptyPasteWrap: HTMLDivElement,
 *   emptySection: HTMLDivElement,
 *   kvList: { root: HTMLElement, setItems: (items: ReadonlyArray<UiKeyValueItem>) => void },
 *   lastEntryPath: string | null,
 *   lastMode: "batch" | "empty" | "single" | null,
 *   root: HTMLDivElement,
 *   singleSection: HTMLDivElement,
 *   singleTagHandle: ReturnType<typeof createPersistentSingleTagSection>,
 *   singleTitle: HTMLDivElement,
 * }} DetailsDrawerHandle
 */

/**
 * @typedef {{
 *   onBatchCopy?: () => void,
 *   onBatchCut?: () => void,
 *   onBatchDelete?: () => void,
 *   onBatchMove?: () => void,
 *   onBatchUpdateTags?: (paths: Array<string>, addTags: Array<string>, removeTags: Array<string>) => void,
 *   onChangeTags?: (entry: VaultFileEntry, nextTags: Array<string>) => void,
 *   onClearMultiSelect?: () => void,
 *   onCopy?: (entry: VaultFileEntry) => void,
 *   onCopyNomBlock: (entry: VaultFileEntry) => void,
 *   onCopyPath: (entry: VaultFileEntry) => void,
 *   onCut?: (entry: VaultFileEntry) => void,
 *   onDelete: (entry: VaultFileEntry) => void,
 *   onMove: (entry: VaultFileEntry) => void,
 *   onOpenExternally: (entry: VaultFileEntry) => void,
 *   onOpenImage: (entry: VaultFileEntry, newWindow: boolean) => void,
 *   onPaste?: () => void,
 *   onRename: (entry: VaultFileEntry) => void,
 *   onRevealInExplorer: (entry: VaultFileEntry) => void,
 *   selectedEntry: VaultFileEntry | null,
 * }} DetailsDrawerCallbacks
 */

/**
 * @typedef {{
 *   clearTagsButton: HTMLButtonElement,
 *   expandedTagKeys: Set<string>,
 *   folderList: HTMLDivElement,
 *   formatChips: HTMLDivElement,
 *   lastAllImages: Array<VaultFileEntry> | null,
 *   lastFolder: string | null | undefined,
 *   lastFormat: string | null | undefined,
 *   lastSelectedTagsSignature: string | null,
 *   lastTagCounts: ReadonlyArray<VaultTagCount> | null,
 *   lastTagQuery: string,
 *   lastUntaggedCount: number,
 *   lastUntaggedOnly: boolean | null,
 *   onClearTags: () => void,
 *   onSearchChange: (nextQuery: string) => void,
 *   onSelectFolder: (folder: string | null) => void,
 *   onSelectFormat: (format: string | null) => void,
 *   onToggleTag: (tagKey: string) => void,
 *   onToggleUntagged: () => void,
 *   root: HTMLDivElement,
 *   searchInput: HTMLInputElement,
 *   tagFilterInput: HTMLInputElement,
 *   tagTreeContainer: HTMLDivElement,
 *   untaggedButton: HTMLButtonElement,
 * }} FoldersDrawerHandle
 */

/** @type {WeakMap<HTMLElement, DetailsDrawerHandle>} */
const DETAILS_DRAWER_HANDLES = new WeakMap();

/** @type {WeakMap<HTMLElement, FoldersDrawerHandle>} */
const FOLDERS_DRAWER_HANDLES = new WeakMap();

/**
 * Mounts or incrementally updates the Right `Details` drawer without destroying live tag inputs
 * while the user is typing (preserving cursor position, IME composition, and focus).
 * @param {{
 *   allTagCounts?: ReadonlyArray<VaultTagCount>,
 *   canPaste?: boolean,
 *   components?: Readonly<StratomiconUiComponentsApi> | null,
 *   container: HTMLElement,
 *   dimensionsByPath: Map<string, { naturalHeight: number, naturalWidth: number }>,
 *   documentObject: Document,
 *   isSavingTags?: boolean,
 *   onBatchCopy?: () => void,
 *   onBatchCut?: () => void,
 *   onBatchDelete?: () => void,
 *   onBatchMove?: () => void,
 *   onBatchUpdateTags?: (paths: Array<string>, addTags: Array<string>, removeTags: Array<string>) => void,
 *   onChangeTags?: (entry: VaultFileEntry, nextTags: Array<string>) => void,
 *   onClearMultiSelect?: () => void,
 *   onCopy?: (entry: VaultFileEntry) => void,
 *   onCopyNomBlock: (entry: VaultFileEntry) => void,
 *   onCopyPath: (entry: VaultFileEntry) => void,
 *   onCut?: (entry: VaultFileEntry) => void,
 *   onDelete: (entry: VaultFileEntry) => void,
 *   onMove: (entry: VaultFileEntry) => void,
 *   onOpenExternally: (entry: VaultFileEntry) => void,
 *   onOpenImage: (entry: VaultFileEntry, newWindow: boolean) => void,
 *   onPaste?: () => void,
 *   onRename: (entry: VaultFileEntry) => void,
 *   onRevealInExplorer: (entry: VaultFileEntry) => void,
 *   selectedEntry: VaultFileEntry | null,
 *   selectedPaths?: ReadonlyArray<string>,
 *   tagsByPath?: Map<string, VaultFileTagDetail> | null,
 * }} options Drawer render arguments.
 */
export function renderDetailsDrawer(options) {
    const { container, documentObject, selectedEntry } = options;
    const components = options.components ?? null;
    const selectedPaths = Array.isArray(options.selectedPaths) ? options.selectedPaths : [];
    const tagsByPath = options.tagsByPath instanceof Map ? options.tagsByPath : new Map();
    const allTagCounts = Array.isArray(options.allTagCounts) ? options.allTagCounts : [];

    let handle = DETAILS_DRAWER_HANDLES.get(container) ?? null;
    if (handle === null || !container.contains?.(handle.root)) {
        handle = mountDetailsDrawerShell(container, documentObject, components, options);
        DETAILS_DRAWER_HANDLES.set(container, handle);
    } else {
        handle.callbacks = {
            onBatchCopy: options.onBatchCopy,
            onBatchCut: options.onBatchCut,
            onBatchDelete: options.onBatchDelete,
            onBatchMove: options.onBatchMove,
            onBatchUpdateTags: options.onBatchUpdateTags,
            onChangeTags: options.onChangeTags,
            onClearMultiSelect: options.onClearMultiSelect,
            onCopy: options.onCopy,
            onCopyNomBlock: options.onCopyNomBlock,
            onCopyPath: options.onCopyPath,
            onCut: options.onCut,
            onDelete: options.onDelete,
            onMove: options.onMove,
            onOpenExternally: options.onOpenExternally,
            onOpenImage: options.onOpenImage,
            onPaste: options.onPaste,
            onRename: options.onRename,
            onRevealInExplorer: options.onRevealInExplorer,
            selectedEntry,
        };
    }

    const isBatchMode = selectedPaths.length > 1;
    const nextMode = isBatchMode ? "batch" : selectedEntry === null ? "empty" : "single";

    if (handle.lastMode !== nextMode) {
        handle.lastMode = nextMode;
        if (nextMode === "empty") {
            handle.root.replaceChildren(handle.emptySection);
        } else if (nextMode === "batch") {
            handle.root.replaceChildren(handle.batchSection);
        } else {
            handle.root.replaceChildren(handle.singleSection);
        }
    }
    handle.emptySection.hidden = nextMode !== "empty";
    handle.batchSection.hidden = nextMode !== "batch";
    handle.singleSection.hidden = nextMode !== "single";

    if (nextMode === "empty") {
        handle.lastEntryPath = null;
        handle.emptyPasteWrap.hidden = !(
            Boolean(options.canPaste) && typeof options.onPaste === "function"
        );
        return;
    }

    if (nextMode === "batch") {
        handle.lastEntryPath = null;
        const canBatchTag = typeof options.onBatchUpdateTags === "function";
        handle.batchTagHandle.root.hidden = !canBatchTag;
        if (canBatchTag) {
            handle.batchTagHandle.update({
                allTagCounts,
                isSaving: Boolean(options.isSavingTags),
                onBatchUpdate: (addTags, removeTags) =>
                    handle.callbacks.onBatchUpdateTags?.([...selectedPaths], addTags, removeTags),
                onClearSelection: () => handle.callbacks.onClearMultiSelect?.(),
                selectedPaths,
                tagsByPath,
            });
        }
        return;
    }

    const entry = /** @type {VaultFileEntry} */ (selectedEntry);
    handle.lastEntryPath = entry.relativePath;
    handle.singleTitle.textContent = entry.fileName;

    /** @type {Array<UiKeyValueItem>} */
    const metaItems = [
        { label: "Path", mono: true, value: entry.relativePath },
        {
            label: "Folder",
            mono: true,
            value: extractParentFolder(entry.relativePath) || "Vault root",
        },
        {
            label: "Type",
            mono: true,
            value: getMediaKind(entry.relativePath) === "video" ? "Video" : "Image",
        },
        {
            label: "Format",
            mono: true,
            value: `${getMediaFormatBadge(entry.relativePath)} (${entry.mimeType})`,
        },
        { label: "Size", mono: true, tabular: true, value: formatByteSize(entry.sizeBytes) },
    ];

    const dims = options.dimensionsByPath.get(entry.relativePath);
    if (dims && dims.naturalWidth > 0 && dims.naturalHeight > 0) {
        metaItems.push({
            label: "Dimensions",
            mono: true,
            tabular: true,
            value: formatDimensionsSummary(dims.naturalWidth, dims.naturalHeight),
        });
    }
    const formattedModified = formatUtcTimestampMs(entry.modifiedAtMs);
    if (formattedModified !== null) {
        metaItems.push({ label: "Modified", mono: true, tabular: true, value: formattedModified });
    }
    handle.kvList.setItems(metaItems);

    const canEditTags = typeof options.onChangeTags === "function";
    handle.singleTagHandle.root.hidden = !canEditTags;
    if (canEditTags) {
        handle.singleTagHandle.update({
            allTagCounts,
            detail: tagsByPath.get(entry.relativePath) ?? null,
            isSaving: Boolean(options.isSavingTags),
            onChangeTags: (nextTags) => {
                if (handle.callbacks.selectedEntry !== null) {
                    handle.callbacks.onChangeTags?.(handle.callbacks.selectedEntry, nextTags);
                }
            },
        });
    }
}

/**
 * Mounts or incrementally updates the Left `Folders & filters` drawer without recreating live
 * search `<input>` elements (preserving IME composition, cursor focus, and scroll).
 * @param {{
 *   activeFolder: string | null,
 *   activeFormat: string | null,
 *   allImages: Array<VaultFileEntry>,
 *   allTagCounts?: ReadonlyArray<VaultTagCount>,
 *   components?: Readonly<StratomiconUiComponentsApi> | null,
 *   container: HTMLElement,
 *   documentObject: Document,
 *   onClearTags?: () => void,
 *   onSearchChange: (nextQuery: string) => void,
 *   onSelectFolder: (folder: string | null) => void,
 *   onSelectFormat: (format: string | null) => void,
 *   onToggleTag?: (tagKey: string) => void,
 *   onToggleUntagged?: () => void,
 *   searchQuery: string,
 *   selectedTags?: ReadonlyArray<string>,
 *   tagsByPath?: Map<string, VaultFileTagDetail> | null,
 *   untaggedOnly?: boolean,
 * }} options Drawer render arguments.
 */
export function renderFoldersAndFiltersDrawer(options) {
    const {
        activeFolder,
        activeFormat,
        allImages,
        container,
        documentObject,
        onSearchChange,
        onSelectFolder,
        onSelectFormat,
        searchQuery,
    } = options;
    const components = options.components ?? null;
    const allTagCounts = Array.isArray(options.allTagCounts) ? options.allTagCounts : [];
    const selectedTags = Array.isArray(options.selectedTags) ? options.selectedTags : [];
    const untaggedOnly = Boolean(options.untaggedOnly);
    const tagsByPath = options.tagsByPath instanceof Map ? options.tagsByPath : new Map();
    const onClearTags = options.onClearTags ?? (() => {});
    const onToggleTag = options.onToggleTag ?? (() => {});
    const onToggleUntagged = options.onToggleUntagged ?? (() => {});

    let handle = FOLDERS_DRAWER_HANDLES.get(container) ?? null;
    if (handle === null || !container.contains?.(handle.root)) {
        handle = mountFoldersDrawerShell(container, documentObject, components, {
            onClearTags,
            onSearchChange,
            onSelectFolder,
            onSelectFormat,
            onToggleTag,
            onToggleUntagged,
        });
        FOLDERS_DRAWER_HANDLES.set(container, handle);
    } else {
        handle.onClearTags = onClearTags;
        handle.onSearchChange = onSearchChange;
        handle.onSelectFolder = onSelectFolder;
        handle.onSelectFormat = onSelectFormat;
        handle.onToggleTag = onToggleTag;
        handle.onToggleUntagged = onToggleUntagged;
    }

    if (
        handle.searchInput.value !== searchQuery &&
        documentObject.activeElement !== handle.searchInput
    ) {
        handle.searchInput.value = searchQuery;
    }

    const imagesChanged = handle.lastAllImages !== allImages;
    const folderChanged = handle.lastFolder !== activeFolder;
    const formatChanged = handle.lastFormat !== activeFormat;
    const selectedTagsSignature = selectedTags.join("\u0000");
    const untaggedCount = countUntaggedImages(allImages, tagsByPath);
    const tagsChanged =
        handle.lastTagCounts !== allTagCounts ||
        handle.lastSelectedTagsSignature !== selectedTagsSignature ||
        handle.lastUntaggedOnly !== untaggedOnly ||
        handle.lastUntaggedCount !== untaggedCount;

    if (imagesChanged || folderChanged) {
        updateFolderList(handle, documentObject, allImages, activeFolder);
        handle.lastFolder = activeFolder;
    }
    if (imagesChanged || formatChanged) {
        updateFormatChips(handle, documentObject, allImages, activeFormat);
        handle.lastFormat = activeFormat;
    }
    if (tagsChanged) {
        updateTagTreeSection(handle, documentObject, {
            allTagCounts,
            selectedTags,
            untaggedCount,
            untaggedOnly,
        });
        handle.lastTagCounts = allTagCounts;
        handle.lastSelectedTagsSignature = selectedTagsSignature;
        handle.lastUntaggedOnly = untaggedOnly;
        handle.lastUntaggedCount = untaggedCount;
    }
    handle.lastAllImages = allImages;
}

/**
 * Counts vault media entries grouped by uppercase format badge.
 * @param {Array<VaultFileEntry>} allMedia Vault media list.
 * @returns {Map<string, number>}
 */
function collectFormatCounts(allMedia) {
    /** @type {Map<string, number>} */
    const counts = new Map();
    for (const entry of allMedia) {
        const badge = getMediaFormatBadge(entry.relativePath);
        counts.set(badge, (counts.get(badge) ?? 0) + 1);
    }
    return counts;
}

/**
 * Creates a key-value metadata list handle backed by `createKeyValueList` or a `<dl>` fallback.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiComponentsApi> | null} components Optional UI kit components.
 * @returns {{ root: HTMLElement, setItems: (items: ReadonlyArray<UiKeyValueItem>) => void }}
 */
function createMetadataListHandle(documentObject, components) {
    if (typeof components?.createKeyValueList === "function") {
        return components.createKeyValueList(documentObject, {
            className: "app-gallery-detail-list",
            compact: true,
            items: [],
        });
    }
    const list = documentObject.createElement("dl");
    list.className = "app-gallery-detail-list";
    return {
        root: list,
        setItems(items) {
            const fragment = documentObject.createDocumentFragment();
            for (const item of items) {
                const dt = documentObject.createElement("dt");
                dt.className = "app-gallery-detail-key";
                dt.textContent = item.label;
                const dd = documentObject.createElement("dd");
                dd.className = "app-gallery-detail-value";
                dd.textContent = String(item.value ?? "");
                fragment.append(dt, dd);
            }
            list.replaceChildren(fragment);
        },
    };
}

/**
 * Creates a drawer search field via `createSearchInput` or a plain `<input type="search">`.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiComponentsApi> | null} components Optional UI kit components.
 * @param {{
 *   action?: string,
 *   ariaLabel: string,
 *   onInput: (value: string) => void,
 *   placeholder: string,
 * }} spec Search input configuration.
 * @returns {{ input: HTMLInputElement, root: HTMLElement }}
 */
function createDrawerSearchField(documentObject, components, spec) {
    if (typeof components?.createSearchInput === "function") {
        const handle = components.createSearchInput(documentObject, {
            ariaLabel: spec.ariaLabel,
            attrs: spec.action ? { "data-action": spec.action } : undefined,
            className: "app-gallery-drawer-search",
            debounceMs: 0,
            onClear: () => spec.onInput(""),
            onInput: (value) => spec.onInput(value),
            placeholder: spec.placeholder,
            size: "sm",
        });
        if (spec.action) {
            handle.input.setAttribute("data-action", spec.action);
        }
        handle.input.setAttribute("aria-label", spec.ariaLabel);
        return { input: handle.input, root: handle.root };
    }
    const input = documentObject.createElement("input");
    input.type = "search";
    input.className = "text-input app-gallery-drawer-search";
    input.placeholder = spec.placeholder;
    input.setAttribute("aria-label", spec.ariaLabel);
    if (spec.action) {
        input.setAttribute("data-action", spec.action);
    }
    input.addEventListener("input", () => spec.onInput(input.value));
    return { input, root: input };
}

/**
 * Formats a finite positive epoch millisecond timestamp into UTC display text, or `null` if invalid.
 * @param {unknown} modifiedAtMs Candidate timestamp in milliseconds.
 * @returns {string | null}
 */
function formatUtcTimestampMs(modifiedAtMs) {
    if (typeof modifiedAtMs !== "number" || !Number.isFinite(modifiedAtMs) || modifiedAtMs <= 0) {
        return null;
    }
    const date = new Date(modifiedAtMs);
    if (Number.isNaN(date.getTime())) {
        return null;
    }
    return `${date.toISOString().replace("T", " ").slice(0, 19)} UTC`;
}

/**
 * Creates one action button inside the Details drawer.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiComponentsApi> | null} components Optional UI kit components.
 * @param {string} label Visible label.
 * @param {string} actionName `data-action` identifier.
 * @param {() => void} onClick Click handler.
 * @param {boolean} [isDanger] True for destructive styling.
 * @returns {HTMLButtonElement}
 */
function makeDetailButton(documentObject, components, label, actionName, onClick, isDanger = false) {
    if (typeof components?.createButton === "function") {
        return components.createButton(documentObject, {
            attrs: { "data-action": actionName },
            label,
            onClick,
            size: "xs",
            variant: isDanger ? "danger" : "default",
        });
    }
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = isDanger ? "btn btn-xs btn-danger" : "btn btn-xs";
    button.setAttribute("data-action", actionName);
    button.textContent = label;
    button.addEventListener("click", onClick);
    return button;
}

/**
 * Creates one folder navigation button inside the Folders drawer.
 * @param {Document} documentObject DOM factory.
 * @param {string} label Folder display label.
 * @param {number} count Media count in folder.
 * @param {boolean} active True when selected.
 * @param {() => void} onClick Click handler.
 * @returns {HTMLButtonElement}
 */
function makeFolderItem(documentObject, label, count, active, onClick) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = active ? "app-gallery-folder-item is-active" : "app-gallery-folder-item";
    button.setAttribute("aria-pressed", active ? "true" : "false");
    const nameSpan = documentObject.createElement("span");
    nameSpan.className = "app-gallery-folder-name";
    nameSpan.textContent = label;
    const countSpan = documentObject.createElement("span");
    countSpan.className = "app-gallery-folder-count";
    countSpan.textContent = String(count);
    button.append(nameSpan, countSpan);
    button.addEventListener("click", onClick);
    return button;
}

/**
 * Creates one format filter chip button with accessible `aria-pressed` state.
 * @param {Document} documentObject DOM factory.
 * @param {string} label Visible chip label.
 * @param {boolean} active True when active.
 * @param {() => void} onClick Click handler.
 * @returns {HTMLButtonElement}
 */
function makeFormatChip(documentObject, label, active, onClick) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = active ? "btn btn-xs is-active" : "btn btn-xs";
    button.setAttribute("aria-pressed", active ? "true" : "false");
    button.textContent = label;
    button.addEventListener("click", onClick);
    return button;
}

/**
 * Mounts the persistent Right `Details` drawer shell once per drawer container.
 * @param {HTMLElement} container Drawer host element.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiComponentsApi> | null} components Optional UI kit components.
 * @param {DetailsDrawerCallbacks} initialCallbacks Initial action callbacks.
 * @returns {DetailsDrawerHandle}
 */
function mountDetailsDrawerShell(container, documentObject, components, initialCallbacks) {
    const root = documentObject.createElement("div");
    root.className = "app-gallery-drawer-body";

    const emptySection = documentObject.createElement("div");
    emptySection.className = "app-gallery-drawer-section";
    if (typeof components?.createEmptyState === "function") {
        emptySection.appendChild(
            components.createEmptyState(documentObject, {
                compact: true,
                description: "Select an image or video to inspect details and actions.",
                title: "No item selected",
            })
        );
    } else {
        const empty = documentObject.createElement("p");
        empty.className = "app-gallery-drawer-empty";
        empty.textContent = "Select an image or video to inspect details and actions.";
        emptySection.appendChild(empty);
    }
    const emptyPasteWrap = documentObject.createElement("div");
    emptyPasteWrap.className = "app-gallery-detail-actions";
    emptyPasteWrap.hidden = true;
    emptySection.appendChild(emptyPasteWrap);

    const batchSection = documentObject.createElement("div");
    batchSection.className = "app-gallery-drawer-section";
    batchSection.hidden = true;
    const batchTagHandle = createPersistentBatchTagSection(documentObject, components);
    const batchActions = documentObject.createElement("div");
    batchActions.className = "app-gallery-detail-actions app-gallery-batch-actions";
    batchSection.append(batchTagHandle.root, batchActions);

    const singleSection = documentObject.createElement("div");
    singleSection.className = "app-gallery-drawer-section";
    singleSection.hidden = true;

    const singleTitle = documentObject.createElement("div");
    singleTitle.className = "app-gallery-detail-title";

    const kvList = createMetadataListHandle(documentObject, components);
    const singleTagHandle = createPersistentSingleTagSection(documentObject, components);

    const singleActions = documentObject.createElement("div");
    singleActions.className = "app-gallery-detail-actions";

    /** @type {DetailsDrawerHandle} */
    const handle = {
        batchActions,
        batchSection,
        batchTagHandle,
        callbacks: { ...initialCallbacks },
        emptyPasteWrap,
        emptySection,
        kvList,
        lastEntryPath: null,
        lastMode: null,
        root,
        singleSection,
        singleTagHandle,
        singleTitle,
    };

    const withSelectedEntry = (fn) => () => {
        if (handle.callbacks.selectedEntry !== null) {
            fn(handle.callbacks.selectedEntry);
        }
    };

    emptyPasteWrap.appendChild(
        makeDetailButton(documentObject, components, "Paste", "paste-image", () =>
            handle.callbacks.onPaste?.()
        )
    );

    batchActions.append(
        makeDetailButton(documentObject, components, "Copy selected", "batch-copy", () =>
            handle.callbacks.onBatchCopy?.()
        ),
        makeDetailButton(documentObject, components, "Cut selected", "batch-cut", () =>
            handle.callbacks.onBatchCut?.()
        ),
        makeDetailButton(documentObject, components, "Move selected", "batch-move", () =>
            handle.callbacks.onBatchMove?.()
        ),
        makeDetailButton(
            documentObject,
            components,
            "Delete selected",
            "batch-delete",
            () => handle.callbacks.onBatchDelete?.(),
            true
        )
    );

    singleActions.append(
        makeDetailButton(
            documentObject,
            components,
            "Open",
            "open-image",
            withSelectedEntry((entry) => handle.callbacks.onOpenImage(entry, false))
        ),
        makeDetailButton(
            documentObject,
            components,
            "Open in new window",
            "open-image-new-window",
            withSelectedEntry((entry) => handle.callbacks.onOpenImage(entry, true))
        ),
        makeDetailButton(
            documentObject,
            components,
            "Copy path",
            "copy-path",
            withSelectedEntry((entry) => handle.callbacks.onCopyPath(entry))
        ),
        makeDetailButton(
            documentObject,
            components,
            "Copy .nom block",
            "copy-nom-block",
            withSelectedEntry((entry) => handle.callbacks.onCopyNomBlock(entry))
        ),
        makeDetailButton(
            documentObject,
            components,
            "Reveal in explorer",
            "reveal-explorer",
            withSelectedEntry((entry) => handle.callbacks.onRevealInExplorer(entry))
        ),
        makeDetailButton(
            documentObject,
            components,
            "Open externally",
            "open-external",
            withSelectedEntry((entry) => handle.callbacks.onOpenExternally(entry))
        ),
        makeDetailButton(
            documentObject,
            components,
            "Cut",
            "cut-image",
            withSelectedEntry((entry) => handle.callbacks.onCut?.(entry))
        ),
        makeDetailButton(
            documentObject,
            components,
            "Copy",
            "copy-image",
            withSelectedEntry((entry) => handle.callbacks.onCopy?.(entry))
        ),
        makeDetailButton(documentObject, components, "Paste", "paste-image", () =>
            handle.callbacks.onPaste?.()
        ),
        makeDetailButton(
            documentObject,
            components,
            "Rename",
            "rename-image",
            withSelectedEntry((entry) => handle.callbacks.onRename(entry))
        ),
        makeDetailButton(
            documentObject,
            components,
            "Move",
            "move-image",
            withSelectedEntry((entry) => handle.callbacks.onMove(entry))
        ),
        makeDetailButton(
            documentObject,
            components,
            "Delete",
            "delete-image",
            withSelectedEntry((entry) => handle.callbacks.onDelete(entry)),
            true
        )
    );

    singleSection.append(singleTitle, kvList.root, singleTagHandle.root, singleActions);
    root.appendChild(emptySection);
    container.replaceChildren(root);
    return handle;
}

/**
 * Mounts the persistent Left drawer shell once per drawer container.
 * @param {HTMLElement} container Drawer host element.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiComponentsApi> | null} components Optional UI kit components.
 * @param {{
 *   onClearTags: () => void,
 *   onSearchChange: (nextQuery: string) => void,
 *   onSelectFolder: (folder: string | null) => void,
 *   onSelectFormat: (format: string | null) => void,
 *   onToggleTag: (tagKey: string) => void,
 *   onToggleUntagged: () => void,
 * }} callbacks Initial callbacks.
 * @returns {FoldersDrawerHandle}
 */
function mountFoldersDrawerShell(container, documentObject, components, callbacks) {
    const root = documentObject.createElement("div");
    root.className = "app-gallery-drawer-body";

    const foldersSection = documentObject.createElement("div");
    foldersSection.className = "app-gallery-drawer-section";
    const foldersHeading = documentObject.createElement("div");
    foldersHeading.className = "app-gallery-drawer-heading";
    foldersHeading.textContent = "Folders";
    const folderList = documentObject.createElement("div");
    folderList.className = "app-gallery-folder-list";
    foldersSection.append(foldersHeading, folderList);

    const formatsSection = documentObject.createElement("div");
    formatsSection.className = "app-gallery-drawer-section";
    const formatsHeading = documentObject.createElement("div");
    formatsHeading.className = "app-gallery-drawer-heading";
    formatsHeading.textContent = "Formats";
    const formatChips = documentObject.createElement("div");
    formatChips.className = "app-gallery-format-chips";
    formatsSection.append(formatsHeading, formatChips);

    const tagsSection = documentObject.createElement("div");
    tagsSection.className = "app-gallery-drawer-section";
    tagsSection.setAttribute("data-section", "tag-filters");

    const tagsHeader = documentObject.createElement("div");
    tagsHeader.className = "app-gallery-tag-tree-header";
    const tagsHeading = documentObject.createElement("div");
    tagsHeading.className = "app-gallery-drawer-heading";
    tagsHeading.textContent = "Tags";
    const clearTagsButton = documentObject.createElement("button");
    clearTagsButton.type = "button";
    clearTagsButton.className = "btn btn-xs";
    clearTagsButton.setAttribute("data-action", "clear-tag-filters");
    clearTagsButton.textContent = "Clear";
    clearTagsButton.hidden = true;
    tagsHeader.append(tagsHeading, clearTagsButton);

    const tagFilterRow = documentObject.createElement("div");
    tagFilterRow.className = "app-gallery-tag-filter-row";
    const untaggedButton = documentObject.createElement("button");
    untaggedButton.type = "button";
    untaggedButton.className = "app-gallery-folder-item";
    untaggedButton.setAttribute("data-action", "filter-untagged");
    untaggedButton.setAttribute("aria-pressed", "false");

    const tagTreeContainer = documentObject.createElement("div");
    tagTreeContainer.className = "app-gallery-tag-tree";

    /** @type {FoldersDrawerHandle} */
    const handle = {
        clearTagsButton,
        expandedTagKeys: new Set(),
        folderList,
        formatChips,
        lastAllImages: null,
        lastFolder: undefined,
        lastFormat: undefined,
        lastSelectedTagsSignature: null,
        lastTagCounts: null,
        lastTagQuery: "",
        lastUntaggedCount: -1,
        lastUntaggedOnly: null,
        onClearTags: callbacks.onClearTags,
        onSearchChange: callbacks.onSearchChange,
        onSelectFolder: callbacks.onSelectFolder,
        onSelectFormat: callbacks.onSelectFormat,
        onToggleTag: callbacks.onToggleTag,
        onToggleUntagged: callbacks.onToggleUntagged,
        root,
        searchInput: /** @type {HTMLInputElement} */ (/** @type {unknown} */ (null)),
        tagFilterInput: /** @type {HTMLInputElement} */ (/** @type {unknown} */ (null)),
        tagTreeContainer,
        untaggedButton,
    };

    const mediaSearch = createDrawerSearchField(documentObject, components, {
        ariaLabel: "Filter media",
        onInput: (value) => handle.onSearchChange(value),
        placeholder: "Filter media...",
    });
    handle.searchInput = mediaSearch.input;

    const tagSearch = createDrawerSearchField(documentObject, components, {
        action: "tag-filter-search",
        ariaLabel: "Filter tags",
        onInput: (value) => {
            handle.lastTagQuery = value;
            updateTagTreeSection(handle, documentObject, {
                allTagCounts: handle.lastTagCounts ?? [],
                selectedTags:
                    handle.lastSelectedTagsSignature && handle.lastSelectedTagsSignature.length > 0
                        ? handle.lastSelectedTagsSignature.split("\u0000")
                        : [],
                untaggedCount: Math.max(0, handle.lastUntaggedCount),
                untaggedOnly: Boolean(handle.lastUntaggedOnly),
            });
        },
        placeholder: "Filter tags...",
    });
    handle.tagFilterInput = tagSearch.input;

    tagFilterRow.append(untaggedButton, tagSearch.root);
    tagsSection.append(tagsHeader, tagFilterRow, tagTreeContainer);
    root.append(mediaSearch.root, foldersSection, formatsSection, tagsSection);
    container.replaceChildren(root);

    clearTagsButton.addEventListener("click", () => {
        handle.onClearTags();
    });
    untaggedButton.addEventListener("click", () => {
        handle.onToggleUntagged();
    });
    return handle;
}

/**
 * Re-renders only the folder button list inside an already-mounted Left drawer.
 * @param {FoldersDrawerHandle} handle Mounted drawer handle.
 * @param {Document} documentObject DOM factory.
 * @param {Array<VaultFileEntry>} allMedia Vault media list.
 * @param {string | null} activeFolder Active folder filter.
 */
function updateFolderList(handle, documentObject, allMedia, activeFolder) {
    const fragment = documentObject.createDocumentFragment();
    fragment.appendChild(
        makeFolderItem(
            documentObject,
            "All media",
            allMedia.length,
            activeFolder === null,
            () => handle.onSelectFolder(null)
        )
    );
    const folders = collectImageFolders(allMedia);
    let sawActiveFolder = activeFolder === null;
    for (const entry of folders) {
        if (entry.folder === activeFolder) {
            sawActiveFolder = true;
        }
        fragment.appendChild(
            makeFolderItem(
                documentObject,
                entry.folder.length > 0 ? entry.folder : "Vault root",
                entry.count,
                activeFolder === entry.folder,
                () => handle.onSelectFolder(entry.folder)
            )
        );
    }
    if (!sawActiveFolder && activeFolder !== null) {
        fragment.appendChild(
            makeFolderItem(
                documentObject,
                activeFolder.length > 0 ? activeFolder : "Vault root",
                0,
                true,
                () => handle.onSelectFolder(activeFolder)
            )
        );
    }
    handle.folderList.replaceChildren(fragment);
}

/**
 * Re-renders only the format chip buttons inside an already-mounted Left drawer.
 * @param {FoldersDrawerHandle} handle Mounted drawer handle.
 * @param {Document} documentObject DOM factory.
 * @param {Array<VaultFileEntry>} allMedia Vault media list.
 * @param {string | null} activeFormat Active format filter.
 */
function updateFormatChips(handle, documentObject, allMedia, activeFormat) {
    const formatCounts = collectFormatCounts(allMedia);
    const fragment = documentObject.createDocumentFragment();
    fragment.appendChild(
        makeFormatChip(documentObject, "All", activeFormat === null, () =>
            handle.onSelectFormat(null)
        )
    );
    for (const format of FORMAT_FILTER_ORDER) {
        const count = formatCounts.get(format) ?? 0;
        if (count === 0 && activeFormat !== format) {
            continue;
        }
        fragment.appendChild(
            makeFormatChip(
                documentObject,
                `${format} (${count})`,
                activeFormat === format,
                () => handle.onSelectFormat(activeFormat === format ? null : format)
            )
        );
    }
    handle.formatChips.replaceChildren(fragment);
}

/**
 * Re-renders the collapsible hierarchical `#tag/subtag` tree and Untagged filter pill.
 * @param {FoldersDrawerHandle} handle Mounted drawer handle.
 * @param {Document} documentObject DOM factory.
 * @param {{
 *   allTagCounts: ReadonlyArray<VaultTagCount>,
 *   selectedTags: ReadonlyArray<string>,
 *   untaggedCount: number,
 *   untaggedOnly: boolean,
 * }} state Tag filter state.
 */
function updateTagTreeSection(handle, documentObject, state) {
    const selectedSet = new Set(state.selectedTags);
    handle.clearTagsButton.hidden = selectedSet.size === 0 && !state.untaggedOnly;

    handle.untaggedButton.className = state.untaggedOnly
        ? "app-gallery-folder-item is-active"
        : "app-gallery-folder-item";
    handle.untaggedButton.setAttribute("aria-pressed", state.untaggedOnly ? "true" : "false");
    const untaggedName = documentObject.createElement("span");
    untaggedName.className = "app-gallery-folder-name";
    untaggedName.textContent = "Untagged";
    const untaggedBadge = documentObject.createElement("span");
    untaggedBadge.className = "app-gallery-folder-count";
    untaggedBadge.textContent = String(state.untaggedCount);
    handle.untaggedButton.replaceChildren(untaggedName, untaggedBadge);

    const tree = buildTagTree(state.allTagCounts);
    const trimmedQuery = handle.lastTagQuery.trim();
    const visibleTree = trimmedQuery.length > 0 ? filterTagTree(tree, trimmedQuery) : tree;
    const forceExpand = trimmedQuery.length > 0;

    const fragment = documentObject.createDocumentFragment();
    if (visibleTree.length === 0) {
        const empty = documentObject.createElement("span");
        empty.className = "app-gallery-drawer-empty";
        empty.textContent =
            tree.length === 0 ? "No media tags in this vault." : "No matching tags.";
        fragment.appendChild(empty);
        handle.tagTreeContainer.replaceChildren(fragment);
        return;
    }

    const appendNodes = (nodes, depth) => {
        for (const node of nodes) {
            const hasChildren = node.children.length > 0;
            const isExpanded = forceExpand || handle.expandedTagKeys.has(node.fullKey);
            const isActive = selectedSet.has(node.fullKey);

            const row = documentObject.createElement("div");
            row.className = "app-gallery-tag-tree-row";
            if (depth > 0) {
                row.style.paddingLeft = `${Math.min(depth, 8) * 12}px`;
            }

            if (hasChildren) {
                const expandBtn = documentObject.createElement("button");
                expandBtn.type = "button";
                expandBtn.className = "app-gallery-tag-expand-btn";
                expandBtn.setAttribute("data-action", "toggle-tag-expand");
                expandBtn.setAttribute("data-tag-key", node.fullKey);
                expandBtn.setAttribute("aria-expanded", isExpanded ? "true" : "false");
                expandBtn.setAttribute(
                    "aria-label",
                    `${isExpanded ? "Collapse" : "Expand"} ${node.fullTag}`
                );
                expandBtn.textContent = isExpanded ? "▾" : "▸";
                expandBtn.addEventListener("click", () => {
                    if (handle.expandedTagKeys.has(node.fullKey)) {
                        handle.expandedTagKeys.delete(node.fullKey);
                    } else {
                        handle.expandedTagKeys.add(node.fullKey);
                    }
                    updateTagTreeSection(handle, documentObject, state);
                });
                row.appendChild(expandBtn);
            } else {
                const spacer = documentObject.createElement("span");
                spacer.className = "app-gallery-tag-expand-spacer";
                row.appendChild(spacer);
            }

            const tagButton = documentObject.createElement("button");
            tagButton.type = "button";
            tagButton.className = isActive
                ? "app-gallery-folder-item is-active"
                : "app-gallery-folder-item";
            tagButton.setAttribute("data-action", "toggle-tag-filter");
            tagButton.setAttribute("data-tag-key", node.fullKey);
            tagButton.setAttribute("aria-pressed", isActive ? "true" : "false");
            tagButton.title = `#${node.fullTag}`;

            const nameSpan = documentObject.createElement("span");
            nameSpan.className = "app-gallery-folder-name";
            nameSpan.textContent = `#${node.name}`;

            const countSpan = documentObject.createElement("span");
            countSpan.className = "app-gallery-folder-count";
            countSpan.textContent = String(node.count);

            tagButton.append(nameSpan, countSpan);
            tagButton.addEventListener("click", () => {
                handle.onToggleTag(node.fullKey);
            });
            row.appendChild(tagButton);
            fragment.appendChild(row);

            if (hasChildren && isExpanded) {
                appendNodes(node.children, depth + 1);
            }
        }
    };

    appendNodes(visibleTree, 0);
    handle.tagTreeContainer.replaceChildren(fragment);
}
