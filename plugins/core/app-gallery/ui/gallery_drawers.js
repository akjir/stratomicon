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
 *   folderList: HTMLDivElement,
 *   formatChips: HTMLDivElement,
 *   lastAllImages: Array<VaultFileEntry> | null,
 *   lastFolder: string | null | undefined,
 *   lastFormat: string | null | undefined,
 *   onSearchChange: (nextQuery: string) => void,
 *   onSelectFolder: (folder: string | null) => void,
 *   onSelectFormat: (format: string | null) => void,
 *   root: HTMLDivElement,
 *   searchInput: HTMLInputElement,
 * }} FoldersDrawerHandle
 */

/** @type {WeakMap<HTMLElement, FoldersDrawerHandle>} */
const FOLDERS_DRAWER_HANDLES = new WeakMap();

/**
 * Renders the Right `Details` drawer showing selected image metadata and file management actions.
 * @param {{
 *   canPaste?: boolean,
 *   container: HTMLElement,
 *   dimensionsByPath: Map<string, { naturalHeight: number, naturalWidth: number }>,
 *   documentObject: Document,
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
 * }} options Drawer render arguments.
 */
export function renderDetailsDrawer(options) {
    const { container, documentObject, selectedEntry } = options;
    const root = documentObject.createElement("div");
    root.className = "app-gallery-drawer-body";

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

    root.append(title, metaList, actions);
    container.replaceChildren(root);
}

/**
 * Mounts or incrementally updates the Left `Folders & filters` drawer without recreating the
 * live `<input type="search">` element (preserving IME composition, cursor focus, and scroll).
 * @param {{
 *   activeFolder: string | null,
 *   activeFormat: string | null,
 *   allImages: Array<VaultFileEntry>,
 *   container: HTMLElement,
 *   documentObject: Document,
 *   onSearchChange: (nextQuery: string) => void,
 *   onSelectFolder: (folder: string | null) => void,
 *   onSelectFormat: (format: string | null) => void,
 *   searchQuery: string,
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

    let handle = FOLDERS_DRAWER_HANDLES.get(container) ?? null;
    if (handle === null || !container.contains?.(handle.root)) {
        handle = mountFoldersDrawerShell(container, documentObject, {
            onSearchChange,
            onSelectFolder,
            onSelectFormat,
        });
        FOLDERS_DRAWER_HANDLES.set(container, handle);
    } else {
        handle.onSearchChange = onSearchChange;
        handle.onSelectFolder = onSelectFolder;
        handle.onSelectFormat = onSelectFormat;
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

    if (imagesChanged || folderChanged) {
        updateFolderList(handle, documentObject, allImages, activeFolder);
        handle.lastFolder = activeFolder;
    }
    if (imagesChanged || formatChanged) {
        updateFormatChips(handle, documentObject, allImages, activeFormat);
        handle.lastFormat = activeFormat;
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
 * @param {{ onSearchChange: (nextQuery: string) => void, onSelectFolder: (folder: string | null) => void, onSelectFormat: (format: string | null) => void }} callbacks Initial callbacks.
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

    root.append(searchInput, foldersSection, formatsSection);
    container.replaceChildren(root);

    /** @type {FoldersDrawerHandle} */
    const handle = {
        folderList,
        formatChips,
        lastAllImages: null,
        lastFolder: undefined,
        lastFormat: undefined,
        onSearchChange: callbacks.onSearchChange,
        onSelectFolder: callbacks.onSelectFolder,
        onSelectFormat: callbacks.onSelectFormat,
        root,
        searchInput,
    };

    searchInput.addEventListener("input", () => {
        handle.onSearchChange(searchInput.value);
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
