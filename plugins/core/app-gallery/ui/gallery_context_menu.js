// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Context-menu descriptors (single media card, multi-selection batch, and empty gallery surface)
 * and Shell Action Registry registrations for Stratomicon's optional Core `app-gallery` plugin.
 */

import { extractLowercaseExtension, getMediaKind } from "./gallery_model.js";

export const APP_GALLERY_MEDIA_CONTEXT_KIND = "app-gallery:media";
export const APP_GALLERY_SURFACE_CONTEXT_KIND = "app-gallery:surface";

const MEDIA_CONTEXTS = Object.freeze([APP_GALLERY_MEDIA_CONTEXT_KIND]);
const MEDIA_AND_SURFACE_CONTEXTS = Object.freeze([
    APP_GALLERY_MEDIA_CONTEXT_KIND,
    APP_GALLERY_SURFACE_CONTEXT_KIND,
]);
const SURFACE_CONTEXTS = Object.freeze([APP_GALLERY_SURFACE_CONTEXT_KIND]);

/** @type {ReadonlyArray<Readonly<{ contexts: ReadonlyArray<string>, danger?: boolean, icon: string, id: string, menuGroup: string, menuOrder: number, ownerKey: string, shortLabel: string, shortcut?: string, title: string }>>} */
const GALLERY_OWNER_ACTION_DEFS = Object.freeze([
    { contexts: MEDIA_CONTEXTS, icon: "eye", id: "app-gallery:media-open", menuGroup: "open", menuOrder: 10, ownerKey: "open", shortLabel: "Open", shortcut: "Enter", title: "Open media" },
    { contexts: MEDIA_CONTEXTS, icon: "external-link", id: "app-gallery:media-open-new-window", menuGroup: "open", menuOrder: 20, ownerKey: "openNewWindow", shortLabel: "New window", title: "Open media in new window" },
    { contexts: MEDIA_CONTEXTS, icon: "tag", id: "app-gallery:media-edit-tags", menuGroup: "edit", menuOrder: 10, ownerKey: "editTags", shortLabel: "Tags", title: "Edit media tags" },
    { contexts: MEDIA_CONTEXTS, icon: "info", id: "app-gallery:media-inspect", menuGroup: "view", menuOrder: 10, ownerKey: "inspect", shortLabel: "Details", title: "Inspect media details" },
    { contexts: MEDIA_CONTEXTS, icon: "cut", id: "app-gallery:media-cut", menuGroup: "clipboard", menuOrder: 10, ownerKey: "cut", shortLabel: "Cut", shortcut: "Ctrl+X", title: "Cut media file" },
    { contexts: MEDIA_CONTEXTS, icon: "copy", id: "app-gallery:media-copy", menuGroup: "clipboard", menuOrder: 20, ownerKey: "copy", shortLabel: "Copy", shortcut: "Ctrl+C", title: "Copy media file" },
    { contexts: MEDIA_CONTEXTS, icon: "copy", id: "app-gallery:media-copy-path", menuGroup: "clipboard", menuOrder: 30, ownerKey: "copyPath", shortLabel: "Copy path", title: "Copy media path" },
    { contexts: MEDIA_CONTEXTS, icon: "code", id: "app-gallery:media-copy-nom-block", menuGroup: "clipboard", menuOrder: 40, ownerKey: "copyNomBlock", shortLabel: "Copy .nom", title: "Copy .nom media block" },
    { contexts: MEDIA_CONTEXTS, icon: "edit", id: "app-gallery:media-rename", menuGroup: "edit", menuOrder: 20, ownerKey: "rename", shortLabel: "Rename", shortcut: "F2", title: "Rename media file" },
    { contexts: MEDIA_CONTEXTS, icon: "folder-move", id: "app-gallery:media-move", menuGroup: "edit", menuOrder: 30, ownerKey: "move", shortLabel: "Move", title: "Move media file" },
    { contexts: MEDIA_CONTEXTS, icon: "folder-open", id: "app-gallery:media-reveal-explorer", menuGroup: "tools", menuOrder: 20, ownerKey: "revealInExplorer", shortLabel: "Reveal", title: "Reveal in system explorer" },
    { contexts: MEDIA_CONTEXTS, icon: "external-link", id: "app-gallery:media-open-external", menuGroup: "tools", menuOrder: 30, ownerKey: "openExternally", shortLabel: "External", title: "Open media externally" },
    { contexts: MEDIA_CONTEXTS, danger: true, icon: "trash", id: "app-gallery:media-delete", menuGroup: "danger", menuOrder: 10, ownerKey: "deleteItem", shortLabel: "Delete", shortcut: "Del", title: "Delete media file" },
    { contexts: MEDIA_CONTEXTS, icon: "tag", id: "app-gallery:batch-tags", menuGroup: "edit", menuOrder: 15, ownerKey: "batchTags", shortLabel: "Tag all", title: "Tag selected media" },
    { contexts: MEDIA_CONTEXTS, icon: "cut", id: "app-gallery:batch-cut", menuGroup: "clipboard", menuOrder: 15, ownerKey: "batchCut", shortLabel: "Cut", shortcut: "Ctrl+X", title: "Cut selected media" },
    { contexts: MEDIA_CONTEXTS, icon: "copy", id: "app-gallery:batch-copy", menuGroup: "clipboard", menuOrder: 25, ownerKey: "batchCopy", shortLabel: "Copy", shortcut: "Ctrl+C", title: "Copy selected media" },
    { contexts: MEDIA_CONTEXTS, icon: "link", id: "app-gallery:batch-copy-paths", menuGroup: "clipboard", menuOrder: 35, ownerKey: "batchCopyPaths", shortLabel: "Copy paths", title: "Copy selected media paths" },
    { contexts: MEDIA_CONTEXTS, icon: "folder-move", id: "app-gallery:batch-move", menuGroup: "edit", menuOrder: 35, ownerKey: "batchMove", shortLabel: "Move", title: "Move selected media" },
    { contexts: MEDIA_CONTEXTS, danger: true, icon: "trash", id: "app-gallery:batch-delete", menuGroup: "danger", menuOrder: 20, ownerKey: "batchDelete", shortLabel: "Delete", shortcut: "Del", title: "Delete selected media" },
    { contexts: SURFACE_CONTEXTS, icon: "plus", id: "app-gallery:surface-import", menuGroup: "create", menuOrder: 10, ownerKey: "importMedia", shortLabel: "Import", title: "Import media" },
    { contexts: MEDIA_AND_SURFACE_CONTEXTS, icon: "paste", id: "app-gallery:surface-paste", menuGroup: "clipboard", menuOrder: 50, ownerKey: "paste", shortLabel: "Paste", shortcut: "Ctrl+V", title: "Paste into gallery" },
    { contexts: MEDIA_AND_SURFACE_CONTEXTS, icon: "check", id: "app-gallery:select-all", menuGroup: "view", menuOrder: 20, ownerKey: "selectAll", shortLabel: "Select all", shortcut: "Ctrl+A", title: "Select all visible media" },
    { contexts: MEDIA_AND_SURFACE_CONTEXTS, icon: "close", id: "app-gallery:clear-selection", menuGroup: "view", menuOrder: 25, ownerKey: "clearSelection", shortLabel: "Clear", shortcut: "Esc", title: "Clear gallery selection" },
    { contexts: SURFACE_CONTEXTS, icon: "info", id: "app-gallery:toggle-card-info", menuGroup: "view", menuOrder: 30, ownerKey: "toggleCardInfo", shortLabel: "Card info", title: "Toggle card info" },
    { contexts: SURFACE_CONTEXTS, icon: "eye", id: "app-gallery:toggle-toolbar", menuGroup: "view", menuOrder: 35, ownerKey: "toggleToolbar", shortLabel: "Toolbar", title: "Toggle gallery toolbar" },
    { contexts: SURFACE_CONTEXTS, icon: "refresh", id: "app-gallery:refresh", menuGroup: "tools", menuOrder: 10, ownerKey: "refresh", shortLabel: "Refresh", title: "Refresh gallery" },
]);

const GRID_SIZE_OPTIONS = Object.freeze([
    Object.freeze({ label: "Small", value: /** @type {"small"} */ ("small") }),
    Object.freeze({ label: "Medium", value: /** @type {"medium"} */ ("medium") }),
    Object.freeze({ label: "Large", value: /** @type {"large"} */ ("large") }),
]);

const SORT_MODE_OPTIONS = Object.freeze([
    Object.freeze({ label: "Name A-Z", value: /** @type {"name_asc"} */ ("name_asc") }),
    Object.freeze({ label: "Name Z-A", value: /** @type {"name_desc"} */ ("name_desc") }),
    Object.freeze({ label: "Newest", value: /** @type {"modified_desc"} */ ("modified_desc") }),
    Object.freeze({ label: "Largest", value: /** @type {"size_desc"} */ ("size_desc") }),
]);

/**
 * @typedef {{
 *   onBatchCopy: (entries: ReadonlyArray<VaultFileEntry>) => void,
 *   onBatchCopyPaths: (entries: ReadonlyArray<VaultFileEntry>) => void,
 *   onBatchCut: (entries: ReadonlyArray<VaultFileEntry>) => void,
 *   onBatchDelete: (entries: ReadonlyArray<VaultFileEntry>) => void,
 *   onBatchMove: (entries: ReadonlyArray<VaultFileEntry>) => void,
 *   onBatchTags: () => void,
 *   onClearSelection: () => void,
 *   onCopy: (entry: VaultFileEntry) => void,
 *   onCopyNomBlock: (entry: VaultFileEntry) => void,
 *   onCopyPath: (entry: VaultFileEntry) => void,
 *   onCut: (entry: VaultFileEntry) => void,
 *   onDelete: (entry: VaultFileEntry) => void,
 *   onEditTags: (entry: VaultFileEntry) => void,
 *   onInspect: (entry: VaultFileEntry) => void,
 *   onMove: (entry: VaultFileEntry) => void,
 *   onOpen: (entry: VaultFileEntry, newWindow: boolean) => void,
 *   onOpenExternally: (entry: VaultFileEntry) => void,
 *   onPaste: () => void,
 *   onRename: (entry: VaultFileEntry) => void,
 *   onRevealInExplorer: (entry: VaultFileEntry) => void,
 *   onSelectAll: () => void,
 * }} GalleryMediaContextMenuActions
 */

/**
 * @typedef {{
 *   onClearSelection: () => void,
 *   onImport: () => void,
 *   onPaste: () => void,
 *   onRefresh: () => void,
 *   onSelectAll: () => void,
 *   onSelectGridSize: (size: "small" | "medium" | "large") => void,
 *   onSelectSortMode: (sort: "name_asc" | "name_desc" | "modified_desc" | "size_desc") => void,
 *   onToggleCardInfo: () => void,
 *   onToggleToolbar: () => void,
 * }} GallerySurfaceContextMenuActions
 */

/**
 * Builds the single-item or multi-selection right-click menu descriptor for Gallery media cards.
 * Every branch fits within the 16-item top-level Shell menu budget without forced overflow.
 * @param {{
 *   actions: GalleryMediaContextMenuActions,
 *   canBatchEditTags: boolean,
 *   canEditTags: boolean,
 *   canOpenExternally: boolean,
 *   canPaste: boolean,
 *   canRevealInExplorer: boolean,
 *   primaryEntry: VaultFileEntry,
 *   selectedEntries: ReadonlyArray<VaultFileEntry>,
 *   visibleCount: number,
 *   windowId: string,
 * }} options Menu state and callbacks.
 * @returns {{ context: ShellActionContext, items: Array<ContextMenuItem> }}
 */
export function buildGalleryMediaContextMenu(options) {
    const {
        actions,
        canBatchEditTags,
        canEditTags,
        canOpenExternally,
        canPaste,
        canRevealInExplorer,
        primaryEntry,
        selectedEntries,
        visibleCount,
        windowId,
    } = options;

    if (selectedEntries.length > 1) {
        return buildMultiSelectionMenu({
            actions,
            canBatchEditTags,
            canPaste,
            primaryEntry,
            selectedEntries,
            visibleCount,
            windowId,
        });
    }

    const mediaKind = getMediaKind(primaryEntry.relativePath, primaryEntry.mimeType);
    const nomBlockLabel =
        mediaKind === "video" ? "Copy .nom video block" : "Copy .nom image block";

    /** @type {Array<ContextMenuItem>} */
    const items = [
        {
            actionId: "app-gallery:media-open",
            icon: "eye",
            label: "Open",
            onSelect: () => actions.onOpen(primaryEntry, false),
            shortLabel: "Open",
            shortcut: "Enter",
        },
        {
            actionId: "app-gallery:media-open-new-window",
            icon: "external-link",
            label: "Open in new window",
            onSelect: () => actions.onOpen(primaryEntry, true),
            shortLabel: "New window",
        },
        { type: "separator" },
    ];

    if (canEditTags) {
        items.push({
            actionId: "app-gallery:media-edit-tags",
            icon: "tag",
            label: "Edit tags...",
            onSelect: () => actions.onEditTags(primaryEntry),
            shortLabel: "Tags",
        });
    }
    items.push(
        {
            actionId: "app-gallery:media-inspect",
            icon: "info",
            label: "Inspect details",
            onSelect: () => actions.onInspect(primaryEntry),
            shortLabel: "Details",
        },
        { type: "separator" },
        {
            actionId: "app-gallery:media-cut",
            icon: "cut",
            label: "Cut",
            onSelect: () => actions.onCut(primaryEntry),
            shortLabel: "Cut",
            shortcut: "Ctrl+X",
        },
        {
            actionId: "app-gallery:media-copy",
            icon: "copy",
            label: "Copy",
            onSelect: () => actions.onCopy(primaryEntry),
            shortLabel: "Copy",
            shortcut: "Ctrl+C",
        },
        {
            children: [
                {
                    actionId: "app-gallery:media-copy-path",
                    icon: "copy",
                    label: "Copy path",
                    onSelect: () => actions.onCopyPath(primaryEntry),
                    shortLabel: "Copy path",
                },
                {
                    actionId: "app-gallery:media-copy-nom-block",
                    icon: "code",
                    label: nomBlockLabel,
                    onSelect: () => actions.onCopyNomBlock(primaryEntry),
                    shortLabel: "Copy .nom",
                },
            ],
            icon: "code",
            label: "Copy as",
            shortLabel: "Copy as",
        },
        {
            actionId: "app-gallery:surface-paste",
            disabled: !canPaste,
            icon: "paste",
            label: "Paste",
            onSelect: () => actions.onPaste(),
            shortLabel: "Paste",
            shortcut: "Ctrl+V",
        },
        { type: "separator" },
        {
            actionId: "app-gallery:media-rename",
            icon: "edit",
            label: "Rename",
            onSelect: () => actions.onRename(primaryEntry),
            shortLabel: "Rename",
            shortcut: "F2",
        },
        {
            actionId: "app-gallery:media-move",
            icon: "folder-move",
            label: "Move...",
            onSelect: () => actions.onMove(primaryEntry),
            shortLabel: "Move",
        }
    );

    const systemChildren = buildSystemMenuItems(
        primaryEntry,
        canRevealInExplorer,
        canOpenExternally,
        actions
    );
    if (systemChildren.length > 1) {
        items.push({
            children: systemChildren,
            icon: "folder-open",
            label: "System",
            shortLabel: "System",
        });
    } else if (systemChildren.length === 1) {
        items.push(systemChildren[0]);
    }

    items.push(
        { type: "separator" },
        {
            actionId: "app-gallery:media-delete",
            danger: true,
            icon: "trash",
            label: "Delete",
            onSelect: () => actions.onDelete(primaryEntry),
            shortLabel: "Delete",
            shortcut: "Del",
        }
    );

    return {
        context: {
            data: {
                extension: extractLowercaseExtension(primaryEntry.relativePath),
                mediaKind,
                relativePath: primaryEntry.relativePath,
                selectionCount: 1,
                windowId,
            },
            kind: APP_GALLERY_MEDIA_CONTEXT_KIND,
            ownerData: {
                copy: () => actions.onCopy(primaryEntry),
                copyNomBlock: () => actions.onCopyNomBlock(primaryEntry),
                copyPath: () => actions.onCopyPath(primaryEntry),
                cut: () => actions.onCut(primaryEntry),
                deleteItem: () => actions.onDelete(primaryEntry),
                editTags: canEditTags ? () => actions.onEditTags(primaryEntry) : null,
                inspect: () => actions.onInspect(primaryEntry),
                move: () => actions.onMove(primaryEntry),
                open: () => actions.onOpen(primaryEntry, false),
                openExternally: canOpenExternally
                    ? () => actions.onOpenExternally(primaryEntry)
                    : null,
                openNewWindow: () => actions.onOpen(primaryEntry, true),
                paste: () => actions.onPaste(),
                rename: () => actions.onRename(primaryEntry),
                revealInExplorer: canRevealInExplorer
                    ? () => actions.onRevealInExplorer(primaryEntry)
                    : null,
            },
        },
        items,
    };
}

/**
 * Builds the empty-surface right-click menu descriptor for the Gallery grid background.
 * @param {{
 *   actions: GallerySurfaceContextMenuActions,
 *   canPaste: boolean,
 *   gridSize: "small" | "medium" | "large",
 *   selectedCount: number,
 *   showCardInfo: boolean,
 *   showToolbar: boolean,
 *   sortMode: "name_asc" | "name_desc" | "modified_desc" | "size_desc",
 *   visibleCount: number,
 *   windowId: string,
 * }} options Surface state and callbacks.
 * @returns {{ context: ShellActionContext, items: Array<ContextMenuItem> }}
 */
export function buildGallerySurfaceContextMenu(options) {
    const {
        actions,
        canPaste,
        gridSize,
        selectedCount,
        showCardInfo,
        showToolbar,
        sortMode,
        visibleCount,
        windowId,
    } = options;

    /** @type {Array<ContextMenuItem>} */
    const items = [
        {
            actionId: "app-gallery:surface-import",
            icon: "plus",
            label: "Import media...",
            onSelect: () => actions.onImport(),
            shortLabel: "Import",
        },
        {
            actionId: "app-gallery:surface-paste",
            disabled: !canPaste,
            icon: "paste",
            label: "Paste",
            onSelect: () => actions.onPaste(),
            shortLabel: "Paste",
            shortcut: "Ctrl+V",
        },
        { type: "separator" },
        {
            actionId: "app-gallery:select-all",
            disabled: visibleCount === 0,
            icon: "check",
            label: "Select all",
            onSelect: () => actions.onSelectAll(),
            shortLabel: "Select all",
            shortcut: "Ctrl+A",
        },
        {
            actionId: "app-gallery:clear-selection",
            disabled: selectedCount === 0,
            icon: "close",
            label: "Clear selection",
            onSelect: () => actions.onClearSelection(),
            shortLabel: "Clear",
            shortcut: "Esc",
        },
        { type: "separator" },
        {
            children: SORT_MODE_OPTIONS.map((entry) => ({
                checked: sortMode === entry.value,
                label: entry.label,
                onSelect: () => actions.onSelectSortMode(entry.value),
                shortLabel: entry.label,
            })),
            icon: "sort",
            label: "Sort by",
            shortLabel: "Sort",
        },
        {
            children: GRID_SIZE_OPTIONS.map((entry) => ({
                checked: gridSize === entry.value,
                label: entry.label,
                onSelect: () => actions.onSelectGridSize(entry.value),
                shortLabel: entry.label,
            })),
            icon: "grid",
            label: "Thumbnail size",
            shortLabel: "Size",
        },
        {
            actionId: "app-gallery:toggle-card-info",
            checked: showCardInfo,
            icon: "info",
            label: "Show card info",
            onSelect: () => actions.onToggleCardInfo(),
            shortLabel: "Card info",
        },
        {
            actionId: "app-gallery:toggle-toolbar",
            checked: showToolbar,
            icon: "eye",
            label: "Show toolbar",
            onSelect: () => actions.onToggleToolbar(),
            shortLabel: "Toolbar",
        },
        { type: "separator" },
        {
            actionId: "app-gallery:refresh",
            icon: "refresh",
            label: "Refresh gallery",
            onSelect: () => actions.onRefresh(),
            shortLabel: "Refresh",
        },
    ];

    return {
        context: {
            data: {
                gridSize,
                selectedCount,
                sortMode,
                visibleCount,
                windowId,
            },
            kind: APP_GALLERY_SURFACE_CONTEXT_KIND,
            ownerData: {
                clearSelection: () => actions.onClearSelection(),
                importMedia: () => actions.onImport(),
                paste: () => actions.onPaste(),
                refresh: () => actions.onRefresh(),
                selectAll: () => actions.onSelectAll(),
                toggleCardInfo: () => actions.onToggleCardInfo(),
                toggleToolbar: () => actions.onToggleToolbar(),
            },
        },
        items,
    };
}

/**
 * Opens a Gallery context menu via `shell.openContextMenu` (supporting classic and radial modes)
 * with a fallback to `shell.showContextMenu` for minimal harnesses.
 * @param {Readonly<ShellPluginApi>} shell Host plugin shell API.
 * @param {{
 *   clientX: number,
 *   clientY: number,
 *   context: ShellActionContext,
 *   items: Array<ContextMenuItem>,
 *   trigger?: Event | null,
 * }} spec Menu presentation payload.
 */
export function openGalleryContextMenu(shell, spec) {
    if (!shell || !Array.isArray(spec.items) || spec.items.length === 0) {
        return;
    }
    const clientX = Number.isFinite(spec.clientX) ? spec.clientX : 0;
    const clientY = Number.isFinite(spec.clientY) ? spec.clientY : 0;
    if (typeof shell.openContextMenu === "function") {
        shell.openContextMenu({
            clientX,
            clientY,
            context: spec.context,
            items: spec.items,
            trigger: spec.trigger ?? null,
        });
        return;
    }
    shell.showContextMenu?.(clientX, clientY, spec.items);
}

/**
 * Registers canonical `app-gallery:*` contextual actions in the Shell Action Registry so classic
 * menus, radial pie profiles, and keyboard triggers share stable action IDs.
 * @param {Readonly<ShellPluginApi>} shell Host plugin shell API.
 * @returns {() => void} Disposer removing all registered Gallery actions.
 */
export function registerGalleryContextActions(shell) {
    if (typeof shell?.registerAction !== "function") {
        return () => {};
    }
    /** @type {Array<() => void>} */
    const disposers = GALLERY_OWNER_ACTION_DEFS.map((definition) =>
        shell.registerAction(makeOwnerActionSpec(definition))
    );
    return () => {
        for (const disposeAction of disposers.reverse()) {
            disposeAction();
        }
        disposers.length = 0;
    };
}

/**
 * Builds the multi-selection context menu descriptor (`selectedEntries.length > 1`).
 * @param {{
 *   actions: GalleryMediaContextMenuActions,
 *   canBatchEditTags: boolean,
 *   canPaste: boolean,
 *   primaryEntry: VaultFileEntry,
 *   selectedEntries: ReadonlyArray<VaultFileEntry>,
 *   visibleCount: number,
 *   windowId: string,
 * }} options Multi-selection options.
 * @returns {{ context: ShellActionContext, items: Array<ContextMenuItem> }}
 */
function buildMultiSelectionMenu(options) {
    const {
        actions,
        canBatchEditTags,
        canPaste,
        primaryEntry,
        selectedEntries,
        visibleCount,
        windowId,
    } = options;
    const count = selectedEntries.length;

    /** @type {Array<ContextMenuItem>} */
    const items = [];
    if (canBatchEditTags) {
        items.push(
            {
                actionId: "app-gallery:batch-tags",
                icon: "tag",
                label: `Tag ${count} selected...`,
                onSelect: () => actions.onBatchTags(),
                shortLabel: "Tag all",
            },
            { type: "separator" }
        );
    }

    items.push(
        {
            actionId: "app-gallery:batch-cut",
            icon: "cut",
            label: `Cut ${count} items`,
            onSelect: () => actions.onBatchCut(selectedEntries),
            shortLabel: "Cut",
            shortcut: "Ctrl+X",
        },
        {
            actionId: "app-gallery:batch-copy",
            icon: "copy",
            label: `Copy ${count} items`,
            onSelect: () => actions.onBatchCopy(selectedEntries),
            shortLabel: "Copy",
            shortcut: "Ctrl+C",
        },
        {
            actionId: "app-gallery:batch-copy-paths",
            icon: "link",
            label: `Copy ${count} paths`,
            onSelect: () => actions.onBatchCopyPaths(selectedEntries),
            shortLabel: "Copy paths",
        },
        {
            actionId: "app-gallery:surface-paste",
            disabled: !canPaste,
            icon: "paste",
            label: "Paste",
            onSelect: () => actions.onPaste(),
            shortLabel: "Paste",
            shortcut: "Ctrl+V",
        },
        { type: "separator" },
        {
            actionId: "app-gallery:batch-move",
            icon: "folder-move",
            label: `Move ${count} items...`,
            onSelect: () => actions.onBatchMove(selectedEntries),
            shortLabel: "Move",
        },
        {
            actionId: "app-gallery:select-all",
            disabled: visibleCount === 0,
            icon: "check",
            label: "Select all",
            onSelect: () => actions.onSelectAll(),
            shortLabel: "Select all",
            shortcut: "Ctrl+A",
        },
        {
            actionId: "app-gallery:clear-selection",
            icon: "close",
            label: "Clear selection",
            onSelect: () => actions.onClearSelection(),
            shortLabel: "Clear",
            shortcut: "Esc",
        },
        { type: "separator" },
        {
            actionId: "app-gallery:batch-delete",
            danger: true,
            icon: "trash",
            label: `Delete ${count} items`,
            onSelect: () => actions.onBatchDelete(selectedEntries),
            shortLabel: "Delete",
            shortcut: "Del",
        }
    );

    return {
        context: {
            data: {
                relativePath: primaryEntry.relativePath,
                selectionCount: count,
                windowId,
            },
            kind: APP_GALLERY_MEDIA_CONTEXT_KIND,
            ownerData: {
                batchCopy: () => actions.onBatchCopy(selectedEntries),
                batchCopyPaths: () => actions.onBatchCopyPaths(selectedEntries),
                batchCut: () => actions.onBatchCut(selectedEntries),
                batchDelete: () => actions.onBatchDelete(selectedEntries),
                batchMove: () => actions.onBatchMove(selectedEntries),
                batchTags: canBatchEditTags ? () => actions.onBatchTags() : null,
                clearSelection: () => actions.onClearSelection(),
                paste: () => actions.onPaste(),
                selectAll: () => actions.onSelectAll(),
            },
        },
        items,
    };
}

/**
 * Builds desktop system integration items (`Reveal in system explorer`, `Open externally`).
 * @param {VaultFileEntry} entry Selected media entry.
 * @param {boolean} canRevealInExplorer True when explorer reveal is supported.
 * @param {boolean} canOpenExternally True when external OS launch is supported.
 * @param {GalleryMediaContextMenuActions} actions Media action callbacks.
 * @returns {Array<ContextMenuItem>}
 */
function buildSystemMenuItems(entry, canRevealInExplorer, canOpenExternally, actions) {
    /** @type {Array<ContextMenuItem>} */
    const systemItems = [];
    if (canRevealInExplorer) {
        systemItems.push({
            actionId: "app-gallery:media-reveal-explorer",
            icon: "folder-open",
            label: "Reveal in system explorer",
            onSelect: () => actions.onRevealInExplorer(entry),
            shortLabel: "Reveal",
        });
    }
    if (canOpenExternally) {
        systemItems.push({
            actionId: "app-gallery:media-open-external",
            icon: "external-link",
            label: "Open externally",
            onSelect: () => actions.onOpenExternally(entry),
            shortLabel: "External",
        });
    }
    return systemItems;
}

/**
 * Builds one `ShellActionSpec` bound to an `ownerData[ownerKey]` callback.
 * @param {{
 *   contexts: ReadonlyArray<string>,
 *   danger?: boolean,
 *   icon: string,
 *   id: string,
 *   menuGroup: string,
 *   menuOrder: number,
 *   ownerKey: string,
 *   shortLabel: string,
 *   shortcut?: string,
 *   title: string,
 * }} spec Action descriptor.
 * @returns {ShellActionSpec}
 */
function makeOwnerActionSpec(spec) {
    return {
        category: "Gallery",
        contexts: [...spec.contexts],
        danger: spec.danger,
        icon: spec.icon,
        id: spec.id,
        menuGroup: spec.menuGroup,
        menuOrder: spec.menuOrder,
        run: (actionContext) => actionContext?.ownerData?.[spec.ownerKey]?.(),
        shortLabel: spec.shortLabel,
        shortcut: spec.shortcut,
        title: spec.title,
        when: (actionContext) => typeof actionContext?.ownerData?.[spec.ownerKey] === "function",
    };
}
