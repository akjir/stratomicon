// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM Left (`Folders & filters`) and Right (`Details`) `WindowShell` drawer renderers
 * for Stratomicon's single-window `app-gallery` plugin.
 */

import {
    collectImageFolders,
    extractParentFolder,
    formatByteSize,
    formatDimensionsSummary,
    getImageFormatBadge,
} from "./gallery_model.js";
import { buildBatchTagSection, buildSingleImageTagSection } from "./gallery_tag_editor.js";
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
]);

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

/** @type {WeakMap<HTMLElement, FoldersDrawerHandle>} */
const FOLDERS_DRAWER_HANDLES = new WeakMap();

/**
 * Renders the Right `Details` drawer showing selected image metadata, interactive hierarchical tag
 * editor (or multi-select batch tagging panel), and file management actions.
 * @param {{
 *   allTagCounts?: ReadonlyArray<VaultTagCount>,
 *   canPaste?: boolean,
 *   container: HTMLElement,
 *   dimensionsByPath: Map<string, { naturalHeight: number, naturalWidth: number }>,
 *   documentObject: Document,
 *   isSavingTags?: boolean,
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
    const selectedPaths = Array.isArray(options.selectedPaths) ? options.selectedPaths : [];
    const tagsByPath = options.tagsByPath instanceof Map ? options.tagsByPath : new Map();
    const allTagCounts = Array.isArray(options.allTagCounts) ? options.allTagCounts : [];
    const root = documentObject.createElement("div");
    root.className = "app-gallery-drawer-body";

    if (selectedPaths.length > 1 && typeof options.onBatchUpdateTags === "function") {
        root.appendChild(
            buildBatchTagSection({
                allTagCounts,
                documentObject,
                isSaving: Boolean(options.isSavingTags),
                onBatchUpdate: (addTags, removeTags) =>
                    options.onBatchUpdateTags?.([...selectedPaths], addTags, removeTags),
                onClearSelection: () => options.onClearMultiSelect?.(),
                selectedPaths,
                tagsByPath,
            })
        );
        container.replaceChildren(root);
        return;
    }

    if (selectedEntry === null) {
        const empty = documentObject.createElement("p");
        empty.className = "app-gallery-drawer-empty";
        empty.textContent = "Select an image to inspect details and actions.";
        root.appendChild(empty);
        if (options.canPaste && typeof options.onPaste === "function") {
            const emptyActions = documentObject.createElement("div");
            emptyActions.className = "app-gallery-detail-actions";
            emptyActions.appendChild(
                makeDetailButton(documentObject, "Paste", "paste-image", () => options.onPaste?.())
            );
            root.appendChild(emptyActions);
        }
        container.replaceChildren(root);
        return;
    }

    const title = documentObject.createElement("div");
    title.className = "app-gallery-detail-title";
    title.textContent = selectedEntry.fileName;

    const metaList = documentObject.createElement("dl");
    metaList.className = "app-gallery-detail-list";
    appendMetaRow(documentObject, metaList, "Path", selectedEntry.relativePath);
    appendMetaRow(
        documentObject,
        metaList,
        "Folder",
        extractParentFolder(selectedEntry.relativePath) || "Vault root"
    );
    appendMetaRow(
        documentObject,
        metaList,
        "Format",
        `${getImageFormatBadge(selectedEntry.relativePath)} (${selectedEntry.mimeType})`
    );
    appendMetaRow(documentObject, metaList, "Size", formatByteSize(selectedEntry.sizeBytes));

    const dims = options.dimensionsByPath.get(selectedEntry.relativePath);
    if (dims && dims.naturalWidth > 0 && dims.naturalHeight > 0) {
        appendMetaRow(
            documentObject,
            metaList,
            "Dimensions",
            formatDimensionsSummary(dims.naturalWidth, dims.naturalHeight)
        );
    }
    const formattedModified = formatUtcTimestampMs(selectedEntry.modifiedAtMs);
    if (formattedModified !== null) {
        appendMetaRow(documentObject, metaList, "Modified", formattedModified);
    }

    const actions = documentObject.createElement("div");
    actions.className = "app-gallery-detail-actions";
    actions.append(
        makeDetailButton(documentObject, "Open", "open-image", () =>
            options.onOpenImage(selectedEntry, false)
        ),
        makeDetailButton(documentObject, "Open in new window", "open-image-new-window", () =>
            options.onOpenImage(selectedEntry, true)
        ),
        makeDetailButton(documentObject, "Copy path", "copy-path", () =>
            options.onCopyPath(selectedEntry)
        ),
        makeDetailButton(documentObject, "Copy .nom block", "copy-nom-block", () =>
            options.onCopyNomBlock(selectedEntry)
        ),
        makeDetailButton(documentObject, "Reveal in explorer", "reveal-explorer", () =>
            options.onRevealInExplorer(selectedEntry)
        ),
        makeDetailButton(documentObject, "Open externally", "open-external", () =>
            options.onOpenExternally(selectedEntry)
        ),
        makeDetailButton(documentObject, "Cut", "cut-image", () => options.onCut?.(selectedEntry)),
        makeDetailButton(documentObject, "Copy", "copy-image", () => options.onCopy?.(selectedEntry)),
        makeDetailButton(documentObject, "Paste", "paste-image", () => options.onPaste?.()),
        makeDetailButton(documentObject, "Rename", "rename-image", () =>
            options.onRename(selectedEntry)
        ),
        makeDetailButton(documentObject, "Move", "move-image", () => options.onMove(selectedEntry)),
        makeDetailButton(
            documentObject,
            "Delete",
            "delete-image",
            () => options.onDelete(selectedEntry),
            true
        )
    );

    const tagSection =
        typeof options.onChangeTags === "function"
            ? buildSingleImageTagSection({
                  allTagCounts,
                  detail: tagsByPath.get(selectedEntry.relativePath) ?? null,
                  documentObject,
                  isSaving: Boolean(options.isSavingTags),
                  onChangeTags: (nextTags) => options.onChangeTags?.(selectedEntry, nextTags),
              })
            : null;

    if (tagSection !== null) {
        root.append(title, metaList, tagSection, actions);
    } else {
        root.append(title, metaList, actions);
    }
    container.replaceChildren(root);
}

/**
 * Mounts or incrementally updates the Left `Folders & filters` drawer without recreating live
 * search `<input>` elements (preserving IME composition, cursor focus, and scroll).
 * @param {{
 *   activeFolder: string | null,
 *   activeFormat: string | null,
 *   allImages: Array<VaultFileEntry>,
 *   allTagCounts?: ReadonlyArray<VaultTagCount>,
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
    const allTagCounts = Array.isArray(options.allTagCounts) ? options.allTagCounts : [];
    const selectedTags = Array.isArray(options.selectedTags) ? options.selectedTags : [];
    const untaggedOnly = Boolean(options.untaggedOnly);
    const tagsByPath = options.tagsByPath instanceof Map ? options.tagsByPath : new Map();
    const onClearTags = options.onClearTags ?? (() => {});
    const onToggleTag = options.onToggleTag ?? (() => {});
    const onToggleUntagged = options.onToggleUntagged ?? (() => {});

    let handle = FOLDERS_DRAWER_HANDLES.get(container) ?? null;
    if (handle === null || !container.contains?.(handle.root)) {
        handle = mountFoldersDrawerShell(container, documentObject, {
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
 * Appends one `<dt>` / `<dd>` metadata row to a Details definition list.
 * @param {Document} documentObject DOM factory.
 * @param {HTMLDListElement} list Target `<dl>`.
 * @param {string} label Row heading.
 * @param {string} value Row value.
 */
function appendMetaRow(documentObject, list, label, value) {
    const dt = documentObject.createElement("dt");
    dt.className = "app-gallery-detail-key";
    dt.textContent = label;
    const dd = documentObject.createElement("dd");
    dd.className = "app-gallery-detail-value";
    dd.textContent = value;
    list.append(dt, dd);
}

/**
 * Counts vault images grouped by uppercase format badge.
 * @param {Array<VaultFileEntry>} allImages Vault image list.
 * @returns {Map<string, number>}
 */
function collectFormatCounts(allImages) {
    /** @type {Map<string, number>} */
    const counts = new Map();
    for (const entry of allImages) {
        const badge = getImageFormatBadge(entry.relativePath);
        counts.set(badge, (counts.get(badge) ?? 0) + 1);
    }
    return counts;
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
 * @param {string} label Visible label.
 * @param {string} actionName `data-action` identifier.
 * @param {() => void} onClick Click handler.
 * @param {boolean} [isDanger] True for destructive styling.
 * @returns {HTMLButtonElement}
 */
function makeDetailButton(documentObject, label, actionName, onClick, isDanger = false) {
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
 * @param {number} count Image count in folder.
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
 * Mounts the persistent Left drawer shell once per drawer container.
 * @param {HTMLElement} container Drawer host element.
 * @param {Document} documentObject DOM factory.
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
function mountFoldersDrawerShell(container, documentObject, callbacks) {
    const root = documentObject.createElement("div");
    root.className = "app-gallery-drawer-body";

    const searchInput = documentObject.createElement("input");
    searchInput.type = "search";
    searchInput.className = "text-input app-gallery-drawer-search";
    searchInput.placeholder = "Filter images...";
    searchInput.setAttribute("aria-label", "Filter images");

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

    const tagFilterInput = documentObject.createElement("input");
    tagFilterInput.type = "search";
    tagFilterInput.className = "text-input app-gallery-drawer-search";
    tagFilterInput.placeholder = "Filter tags...";
    tagFilterInput.setAttribute("data-action", "tag-filter-search");
    tagFilterInput.setAttribute("aria-label", "Filter tags");
    tagFilterRow.append(untaggedButton, tagFilterInput);

    const tagTreeContainer = documentObject.createElement("div");
    tagTreeContainer.className = "app-gallery-tag-tree";

    tagsSection.append(tagsHeader, tagFilterRow, tagTreeContainer);
    root.append(searchInput, foldersSection, formatsSection, tagsSection);
    container.replaceChildren(root);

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
        searchInput,
        tagFilterInput,
        tagTreeContainer,
        untaggedButton,
    };

    searchInput.addEventListener("input", () => {
        handle.onSearchChange(searchInput.value);
    });
    clearTagsButton.addEventListener("click", () => {
        handle.onClearTags();
    });
    untaggedButton.addEventListener("click", () => {
        handle.onToggleUntagged();
    });
    tagFilterInput.addEventListener("input", () => {
        handle.lastTagQuery = tagFilterInput.value;
        updateTagTreeSection(handle, documentObject, {
            allTagCounts: handle.lastTagCounts ?? [],
            selectedTags:
                handle.lastSelectedTagsSignature && handle.lastSelectedTagsSignature.length > 0
                    ? handle.lastSelectedTagsSignature.split("\u0000")
                    : [],
            untaggedCount: Math.max(0, handle.lastUntaggedCount),
            untaggedOnly: Boolean(handle.lastUntaggedOnly),
        });
    });
    return handle;
}

/**
 * Re-renders only the folder button list inside an already-mounted Left drawer.
 * @param {FoldersDrawerHandle} handle Mounted drawer handle.
 * @param {Document} documentObject DOM factory.
 * @param {Array<VaultFileEntry>} allImages Vault images.
 * @param {string | null} activeFolder Active folder filter.
 */
function updateFolderList(handle, documentObject, allImages, activeFolder) {
    const fragment = documentObject.createDocumentFragment();
    fragment.appendChild(
        makeFolderItem(
            documentObject,
            "All images",
            allImages.length,
            activeFolder === null,
            () => handle.onSelectFolder(null)
        )
    );
    const folders = collectImageFolders(allImages);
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
 * @param {Array<VaultFileEntry>} allImages Vault images.
 * @param {string | null} activeFormat Active format filter.
 */
function updateFormatChips(handle, documentObject, allImages, activeFormat) {
    const formatCounts = collectFormatCounts(allImages);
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
            tree.length === 0 ? "No image tags in this vault." : "No matching tags.";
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
                expandBtn.setAttribute("aria-label", `${isExpanded ? "Collapse" : "Expand"} ${node.fullTag}`);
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
