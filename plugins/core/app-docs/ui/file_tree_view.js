// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Hierarchical vault file tree renderer with default-collapsed folders, in-place surgical
 * expand/collapse patching, incremental leaf pagination, delegated listeners, and O(1) active-row updates.
 */

import { resolveEntityDirectiveBadge } from "./block_ui_helpers.js";
import { encodeTreeSelectionKey } from "./file_tree_selection.js";
import { classifyVaultMediaPath } from "./hover_preview_model.js";
import { preservePanelScrollPosition } from "./panel_dom.js";
import { parentFolderPath } from "./workspace_helpers.js";

/**
 * @typedef {import("./workspace_types.js").VaultTreeFileEntry} VaultTreeFileEntry
 * @typedef {import("./workspace_types.js").VaultTreeFolder} VaultTreeFolder
 * @typedef {import("./workspace_types.js").VaultTreeRoot} VaultTreeRoot
 */

/**
 * @typedef {{
 *   chevron: HTMLElement,
 *   childrenContainer: HTMLElement | null,
 *   folder: VaultTreeFolder,
 *   toggleButton: HTMLButtonElement,
 *   wrapper: HTMLElement,
 * }} FolderGroupDomRecord
 */

/**
 * @typedef {{
 *   node: VaultTreeRoot | VaultTreeFolder,
 *   renderedCount: number,
 *   showMoreButton: HTMLButtonElement | null,
 *   targetContainer: HTMLElement,
 * }} TruncatedFolderRecord
 */

/**
 * @typedef {{
 *   activeEntityId: string | null,
 *   activeEntityPath?: string | null,
 *   activeInvalidNomPath?: string | null,
 *   activeVaultFilePath?: string | null,
 *   expandedFolders: Set<string>,
 *   maxVisibleFilesPerFolder?: number,
 *   renamingFilePath?: string | null,
 *   renamingFolderPath?: string | null,
 *   selectedKeys?: ReadonlySet<string> | null,
 * }} VaultFileTreeViewState
 */

/**
 * @typedef {{
 *   abortController: AbortController | null,
 *   activeElement: HTMLElement | null,
 *   callbacks: Record<string, any>,
 *   delegatedBound: boolean,
 *   entityRowsById: Map<string, HTMLElement>,
 *   expandedFoldersSnapshot: Set<string>,
 *   fileRowsByPath: Map<string, HTMLElement>,
 *   folderGroupsByPath: Map<string, FolderGroupDomRecord>,
 *   lastViewState: VaultFileTreeViewState | null,
 *   renamingFilePath: string | null,
 *   renamingFolderPath: string | null,
 *   rowsByKey: Map<string, HTMLElement>,
 *   selectedElements: Set<HTMLElement>,
 *   treeRef: VaultTreeRoot | null,
 *   truncatedFolderNodes: Map<string, TruncatedFolderRecord>,
 *   visibleFileLimits: Map<string, number>,
 * }} VaultFileTreeDomCache
 */

/** Default maximum leaf file buttons rendered per expanded folder before showing a "Show more" control. */
export const DEFAULT_TREE_FOLDER_FILE_PAGE_SIZE = 100;

/** @type {Set<string>} */
const EMPTY_EXPANDED_FOLDERS = new Set();

/** @type {WeakMap<HTMLElement, VaultFileTreeDomCache>} */
const VAULT_TREE_DOM_CACHE = new WeakMap();

/**
 * Collects currently rendered selectable row keys in exact visual top-to-bottom DOM order.
 * @param {HTMLElement | null | undefined} container File tree root container.
 * @returns {Array<string>}
 */
export function collectRenderedSelectableKeys(container) {
    if (!container || typeof container.querySelectorAll !== "function") {
        return [];
    }
    /** @type {Array<string>} */
    const keys = [];
    for (const button of container.querySelectorAll("button[data-tree-item-key]")) {
        const key = button.getAttribute("data-tree-item-key");
        if (typeof key === "string" && key.length > 0) {
            keys.push(key);
        }
    }
    return keys;
}

/**
 * Releases cached DOM maps, listeners, and view references associated with `container`.
 * @param {HTMLElement | null | undefined} container File tree container element.
 */
export function disposeVaultFileTreeCache(container) {
    if (!container) {
        return;
    }
    const cache = VAULT_TREE_DOM_CACHE.get(container);
    if (!cache) {
        return;
    }
    cache.abortController?.abort();
    cache.abortController = null;
    resetVaultTreeCacheStructure(cache);
    cache.callbacks = {};
    cache.delegatedBound = false;
    VAULT_TREE_DOM_CACHE.delete(container);
}

/**
 * Renders a hierarchical folder/file tree with default-collapsed folders, delegated listeners,
 * in-place surgical folder expand/collapse patching, incremental per-folder leaf pagination,
 * and an `O(1)` active-row update fast path when only the active selection changes.
 * @param {HTMLElement} container File tree container element.
 * @param {VaultTreeRoot} tree Root vault file tree.
 * @param {VaultFileTreeViewState} viewState Tree visual state.
 * @param {{ onCancelFolderRename?: () => void, onCancelRename?: () => void, onCommitFolderRename?: (folderPath: string, nextFolderName: string, options?: { fromBlur?: boolean }) => void, onCommitRename?: (relativePath: string, nextDisplayName: string, options?: { fromBlur?: boolean }) => void, onSelectEntity: (entityId: string, openInNewWindow: boolean) => void, onSelectVaultFile?: (relativePath: string, openInNewWindow: boolean) => void, onStartFileDrag?: (event: PointerEvent, itemElement: HTMLElement, fileDescriptor: { displayName: string, entityId?: string | null, relativePath: string }) => void, onStartFolderDrag?: (event: PointerEvent, itemElement: HTMLElement, folderDescriptor: { displayName: string, folderPath: string }) => void, onStartFolderRename?: (folderPath: string) => void, onStartRename?: (relativePath: string) => void, onToggleFolder: (folderPath: string) => void, shouldSuppressClick?: () => boolean }} callbacks Interaction callbacks.
 */
export function renderVaultFileTree(container, tree, viewState, callbacks) {
    const cache = acquireVaultTreeCache(container, callbacks);
    cache.lastViewState = viewState;
    const documentObject = container.ownerDocument;
    const hasEntries = (tree.folders?.length ?? 0) > 0 || (tree.files?.length ?? 0) > 0;
    if (!hasEntries) {
        resetVaultTreeCacheStructure(cache);
        const empty = documentObject.createElement("p");
        empty.className = "muted-note tree-empty-note";
        empty.textContent = "No files in this vault yet.";
        preservePanelScrollPosition(container, () => {
            container.replaceChildren(empty);
        });
        return;
    }

    const expandedFolders = viewState.expandedFolders ?? EMPTY_EXPANDED_FOLDERS;
    const renamingFilePath = viewState.renamingFilePath ?? null;
    const renamingFolderPath = viewState.renamingFolderPath ?? null;
    const sameTreeAndRename =
        cache.treeRef === tree &&
        cache.renamingFilePath === renamingFilePath &&
        cache.renamingFolderPath === renamingFolderPath &&
        container.childNodes.length > 0;

    if (sameTreeAndRename && areFolderSetsEqual(cache.expandedFoldersSnapshot, expandedFolders)) {
        const hiddenMatch = findHiddenActiveTruncatedFolder(cache, viewState);
        if (hiddenMatch !== null) {
            revealActiveTargetInTruncatedFolder(
                documentObject,
                cache,
                hiddenMatch,
                viewState,
                callbacks
            );
        }
        syncVaultTreeActiveRow(cache, viewState);
        syncVaultTreeSelectedRows(cache, viewState);
        return;
    }

    if (
        sameTreeAndRename &&
        tryPatchExpandedFoldersInPlace(
            documentObject,
            cache,
            expandedFolders,
            viewState,
            callbacks
        )
    ) {
        const hiddenMatch = findHiddenActiveTruncatedFolder(cache, viewState);
        if (hiddenMatch !== null) {
            revealActiveTargetInTruncatedFolder(
                documentObject,
                cache,
                hiddenMatch,
                viewState,
                callbacks
            );
        }
        syncVaultTreeActiveRow(cache, viewState);
        syncVaultTreeSelectedRows(cache, viewState);
        return;
    }

    if (cache.treeRef !== null && cache.treeRef !== tree && cache.visibleFileLimits.size > 0) {
        for (const cachedFolderPath of cache.visibleFileLimits.keys()) {
            if (cachedFolderPath.length > 0 && !expandedFolders.has(cachedFolderPath)) {
                cache.visibleFileLimits.delete(cachedFolderPath);
            }
        }
    }

    cache.entityRowsById.clear();
    cache.fileRowsByPath.clear();
    cache.folderGroupsByPath.clear();
    cache.rowsByKey.clear();
    cache.selectedElements.clear();
    cache.truncatedFolderNodes.clear();
    cache.activeElement = null;

    const fragment = documentObject.createDocumentFragment();
    appendTreeChildren(
        documentObject,
        fragment,
        container,
        tree,
        viewState,
        callbacks,
        cache,
        ""
    );
    preservePanelScrollPosition(container, () => {
        container.replaceChildren(fragment);
    });

    cache.treeRef = tree;
    syncExpandedFoldersSnapshot(cache.expandedFoldersSnapshot, expandedFolders);
    cache.renamingFilePath = renamingFilePath;
    cache.renamingFolderPath = renamingFolderPath;
    syncVaultTreeActiveRow(cache, viewState);
    syncVaultTreeSelectedRows(cache, viewState);
}

/**
 * Reclaims memory held by inflated leaf-file pagination windows or hidden-drawer DOM nodes.
 * @param {HTMLElement | null | undefined} container File tree container element.
 * @param {{ releaseDom?: boolean }} [options] Optional release behavior (`releaseDom: true` for hidden drawers).
 * @returns {boolean}
 */
export function trimVaultFileTreeMemory(container, options = {}) {
    if (!container) {
        return false;
    }
    const cache = VAULT_TREE_DOM_CACHE.get(container);
    if (!cache) {
        return false;
    }
    if (options.releaseDom === true) {
        const hadDom = container.childNodes.length > 0 || cache.folderGroupsByPath.size > 0;
        resetVaultTreeCacheStructure(cache);
        if (container.childNodes.length > 0) {
            container.replaceChildren();
        }
        return hadDom;
    }
    if (cache.visibleFileLimits.size === 0) {
        return false;
    }
    const tree = cache.treeRef;
    const viewState = cache.lastViewState;
    const callbacks = cache.callbacks;
    cache.visibleFileLimits.clear();
    if (tree !== null && viewState !== null && container.childNodes.length > 0) {
        cache.treeRef = null;
        renderVaultFileTree(container, tree, viewState, /** @type {any} */ (callbacks));
    }
    return true;
}

/**
 * Returns or initializes the `WeakMap`-backed tree DOM cache and binds delegated listeners once per container.
 * @param {HTMLElement} container File tree root container.
 * @param {Record<string, any>} callbacks Latest tree interaction callbacks.
 * @returns {VaultFileTreeDomCache}
 */
function acquireVaultTreeCache(container, callbacks) {
    let cache = VAULT_TREE_DOM_CACHE.get(container);
    if (!cache) {
        cache = {
            abortController: null,
            activeElement: null,
            callbacks,
            delegatedBound: false,
            entityRowsById: new Map(),
            expandedFoldersSnapshot: new Set(),
            fileRowsByPath: new Map(),
            folderGroupsByPath: new Map(),
            lastViewState: null,
            renamingFilePath: null,
            renamingFolderPath: null,
            rowsByKey: new Map(),
            selectedElements: new Set(),
            treeRef: null,
            truncatedFolderNodes: new Map(),
            visibleFileLimits: new Map(),
        };
        VAULT_TREE_DOM_CACHE.set(container, cache);
    } else {
        cache.callbacks = callbacks;
    }
    if (!cache.delegatedBound) {
        cache.delegatedBound = true;
        bindDelegatedTreeListeners(container, cache);
    }
    return cache;
}

/**
 * Appends file elements `files[startIndex .. endIndex - 1]` into `targetFragment`.
 * @param {Document} documentObject DOM document factory.
 * @param {Node} targetFragment Destination fragment or element.
 * @param {Array<VaultTreeFileEntry>} files Sorted file entries.
 * @param {number} startIndex Inclusive start index.
 * @param {number} endIndex Exclusive end index.
 * @param {VaultFileTreeViewState} viewState Tree visual state.
 * @param {Record<string, any>} callbacks Interaction callbacks.
 * @param {VaultFileTreeDomCache} cache Tree DOM cache.
 */
function appendFileSlice(
    documentObject,
    targetFragment,
    files,
    startIndex,
    endIndex,
    viewState,
    callbacks,
    cache
) {
    for (let index = startIndex; index < endIndex; index += 1) {
        const entry = files[index];
        if ("isVaultFile" in entry && entry.isVaultFile) {
            targetFragment.appendChild(
                buildTreeVaultFileElement(documentObject, entry, viewState, callbacks, cache)
            );
            continue;
        }
        targetFragment.appendChild(
            buildTreeFileElement(
                documentObject,
                /** @type {EntitySummary} */ (entry),
                viewState,
                callbacks,
                cache
            )
        );
    }
}

/**
 * Appends folder branches and a bounded slice of file leaves for one tree node into `targetFragment`.
 * @param {Document} documentObject DOM document factory.
 * @param {Node} targetFragment Destination fragment or element receiving new children.
 * @param {HTMLElement} hostElement Live DOM element that owns these children for incremental appends.
 * @param {VaultTreeRoot | VaultTreeFolder} treeNode Current folder or root node.
 * @param {VaultFileTreeViewState} viewState Tree visual state.
 * @param {Record<string, any>} callbacks Interaction callbacks.
 * @param {VaultFileTreeDomCache} cache Tree DOM cache indexing rendered rows for O(1) updates.
 * @param {string} folderPath Relative folder path (`""` for vault root).
 */
function appendTreeChildren(
    documentObject,
    targetFragment,
    hostElement,
    treeNode,
    viewState,
    callbacks,
    cache,
    folderPath
) {
    for (const folder of treeNode.folders ?? []) {
        targetFragment.appendChild(
            buildTreeFolderElement(documentObject, folder, viewState, callbacks, cache)
        );
    }
    const files = treeNode.files ?? [];
    const pageSize = resolveTreeFolderFilePageSize(viewState);
    let visibleLimit = cache.visibleFileLimits.get(folderPath) ?? pageSize;
    if (files.length > visibleLimit) {
        const revealedIndex = findRevealedFileIndex(files, viewState);
        if (revealedIndex >= visibleLimit) {
            visibleLimit = Math.ceil((revealedIndex + 1) / pageSize) * pageSize;
            cache.visibleFileLimits.set(folderPath, visibleLimit);
        }
    }
    const renderCount = Math.min(files.length, visibleLimit);
    appendFileSlice(documentObject, targetFragment, files, 0, renderCount, viewState, callbacks, cache);

    if (files.length > renderCount) {
        const showMoreButton = buildShowMoreButton(
            documentObject,
            folderPath,
            pageSize,
            files.length - renderCount
        );
        targetFragment.appendChild(showMoreButton);
        cache.truncatedFolderNodes.set(folderPath, {
            node: treeNode,
            renderedCount: renderCount,
            showMoreButton,
            targetContainer: hostElement,
        });
    } else {
        cache.truncatedFolderNodes.delete(folderPath);
    }
}

/**
 * Returns true when two string sets contain the exact same entries without allocating arrays.
 * @param {Set<string>} left First set.
 * @param {Set<string>} right Second set.
 * @returns {boolean}
 */
function areFolderSetsEqual(left, right) {
    if (left.size !== right.size) {
        return false;
    }
    for (const entry of left) {
        if (!right.has(entry)) {
            return false;
        }
    }
    return true;
}

/**
 * Binds four container-level delegated listeners replacing per-row click/drag/keydown closures.
 * @param {HTMLElement} container File tree root container.
 * @param {VaultFileTreeDomCache} cache Shared container cache holding live callbacks.
 */
function bindDelegatedTreeListeners(container, cache) {
    const abortController = typeof AbortController === "function" ? new AbortController() : null;
    cache.abortController = abortController;
    const listenerOptions = abortController !== null ? { signal: abortController.signal } : undefined;

    container.addEventListener(
        "click",
        (event) => {
            const targetButton = findTreeActionButton(event.target, container);
            if (targetButton === null) {
                return;
            }
            const showMoreFolder = targetButton.getAttribute("data-show-more-folder");
            if (showMoreFolder !== null) {
                expandFolderFileWindow(container, cache, showMoreFolder);
                return;
            }
            const folderPath = targetButton.getAttribute("data-folder-path");
            const hasShift = Boolean(event.shiftKey);
            const hasToggle = Boolean(event.ctrlKey || event.metaKey);
            if (folderPath !== null) {
                if (cache.callbacks.shouldSuppressClick?.()) {
                    return;
                }
                if (
                    (hasShift || hasToggle) &&
                    typeof cache.callbacks.onModifyTreeSelection === "function"
                ) {
                    const folderKey =
                        targetButton.getAttribute("data-tree-item-key") ??
                        encodeTreeSelectionKey("folder", folderPath);
                    if (folderKey !== null) {
                        cache.callbacks.onModifyTreeSelection(folderKey, {
                            range: hasShift,
                            toggle: hasToggle,
                        });
                        return;
                    }
                }
                if (typeof cache.callbacks.onPlainFolderClick === "function") {
                    cache.callbacks.onPlainFolderClick(folderPath);
                } else {
                    cache.callbacks.onToggleFolder?.(folderPath);
                }
                return;
            }
            if (cache.callbacks.shouldSuppressClick?.()) {
                return;
            }
            const relativePath = targetButton.getAttribute("data-relative-path");
            if (
                (hasShift || hasToggle) &&
                relativePath !== null &&
                typeof cache.callbacks.onModifyTreeSelection === "function"
            ) {
                const fileKey =
                    targetButton.getAttribute("data-tree-item-key") ??
                    encodeTreeSelectionKey("file", relativePath);
                if (fileKey !== null) {
                    cache.callbacks.onModifyTreeSelection(fileKey, {
                        range: hasShift,
                        toggle: hasToggle,
                    });
                    return;
                }
            }
            if (relativePath !== null) {
                const fileKey =
                    targetButton.getAttribute("data-tree-item-key") ??
                    encodeTreeSelectionKey("file", relativePath);
                if (fileKey !== null) {
                    cache.callbacks.onPlainFileClick?.(fileKey);
                }
            }
            const openInNewWindow = Boolean(event.ctrlKey || event.metaKey);
            const entityId = targetButton.getAttribute("data-entity-id");
            if (entityId !== null) {
                cache.callbacks.onSelectEntity?.(entityId, openInNewWindow);
                return;
            }
            const vaultFilePath = targetButton.getAttribute("data-vault-file-path");
            if (vaultFilePath !== null) {
                cache.callbacks.onSelectVaultFile?.(vaultFilePath, openInNewWindow);
            }
        },
        listenerOptions
    );

    container.addEventListener(
        "auxclick",
        (event) => {
            if (event.button !== 1) {
                return;
            }
            const targetButton = findTreeActionButton(event.target, container);
            if (targetButton === null) {
                return;
            }
            const entityId = targetButton.getAttribute("data-entity-id");
            if (entityId !== null) {
                event.preventDefault();
                cache.callbacks.onSelectEntity?.(entityId, true);
                return;
            }
            const vaultFilePath = targetButton.getAttribute("data-vault-file-path");
            if (vaultFilePath !== null && typeof cache.callbacks.onSelectVaultFile === "function") {
                event.preventDefault();
                cache.callbacks.onSelectVaultFile(vaultFilePath, true);
            }
        },
        listenerOptions
    );

    container.addEventListener(
        "pointerdown",
        (event) => {
            if (Number.isFinite(event.button) && event.button !== 0) {
                return;
            }
            if (event.shiftKey) {
                return;
            }
            const targetButton = findTreeActionButton(event.target, container);
            if (targetButton === null) {
                return;
            }
            const folderPath = targetButton.getAttribute("data-folder-path");
            if (folderPath !== null) {
                const nameNode = targetButton.querySelector?.(".tree-folder-name");
                const displayName = nameNode?.textContent || folderPath;
                cache.callbacks.onStartFolderDrag?.(event, targetButton, { displayName, folderPath });
                return;
            }
            const relativePath = targetButton.getAttribute("data-relative-path");
            if (relativePath === null) {
                return;
            }
            const displayName = targetButton.getAttribute("data-display-name") ?? relativePath;
            const entityId = targetButton.getAttribute("data-entity-id");
            cache.callbacks.onStartFileDrag?.(event, targetButton, {
                displayName,
                entityId: entityId && entityId.length > 0 ? entityId : null,
                relativePath,
            });
        },
        listenerOptions
    );

    container.addEventListener(
        "keydown",
        (event) => {
            const targetButton = findTreeActionButton(event.target, container);
            if (targetButton === null) {
                return;
            }
            const itemKey = targetButton.getAttribute("data-tree-item-key");
            if (event.key === "Escape") {
                if (cache.callbacks.onClearTreeSelection?.()) {
                    event.preventDefault();
                    event.stopPropagation();
                }
                return;
            }
            if ((event.ctrlKey || event.metaKey) && !event.altKey) {
                const lowerKey = String(event.key ?? "").toLowerCase();
                if (lowerKey === "a" && typeof cache.callbacks.onSelectAllTreeItems === "function") {
                    event.preventDefault();
                    event.stopPropagation();
                    cache.callbacks.onSelectAllTreeItems();
                    return;
                }
                if (lowerKey === "c" && typeof cache.callbacks.onCopyTreeSelection === "function") {
                    if (cache.callbacks.onCopyTreeSelection(itemKey)) {
                        event.preventDefault();
                        event.stopPropagation();
                    }
                    return;
                }
                if (lowerKey === "x" && typeof cache.callbacks.onCutTreeSelection === "function") {
                    if (cache.callbacks.onCutTreeSelection(itemKey)) {
                        event.preventDefault();
                        event.stopPropagation();
                    }
                    return;
                }
                if (lowerKey === "v" && typeof cache.callbacks.onPasteTreeSelection === "function") {
                    if (cache.callbacks.onPasteTreeSelection(itemKey)) {
                        event.preventDefault();
                        event.stopPropagation();
                    }
                    return;
                }
            }
            if (event.key === "Delete" && typeof cache.callbacks.onDeleteTreeSelection === "function") {
                if (cache.callbacks.onDeleteTreeSelection(itemKey)) {
                    event.preventDefault();
                    event.stopPropagation();
                }
                return;
            }
            if (event.key === "F2") {
                const folderPath = targetButton.getAttribute("data-folder-path");
                if (folderPath !== null) {
                    event.preventDefault();
                    event.stopPropagation();
                    cache.callbacks.onStartFolderRename?.(folderPath);
                    return;
                }
                const relativePath = targetButton.getAttribute("data-relative-path");
                if (relativePath !== null) {
                    event.preventDefault();
                    event.stopPropagation();
                    cache.callbacks.onStartRename?.(relativePath);
                }
                return;
            }
            handleTreeArrowKeyNavigation(event, container, targetButton, cache);
        },
        listenerOptions
    );
}

/**
 * Builds the `.tree-folder-children` container for an expanded folder node.
 * @param {Document} documentObject DOM document factory.
 * @param {VaultTreeFolder} folder Folder tree node.
 * @param {VaultFileTreeViewState} viewState Tree visual state.
 * @param {Record<string, any>} callbacks Interaction callbacks.
 * @param {VaultFileTreeDomCache} cache Tree DOM cache.
 * @returns {HTMLDivElement}
 */
function buildFolderChildrenContainer(documentObject, folder, viewState, callbacks, cache) {
    const childrenContainer = documentObject.createElement("div");
    childrenContainer.className = "tree-folder-children";
    childrenContainer.setAttribute("role", "group");
    appendTreeChildren(
        documentObject,
        childrenContainer,
        childrenContainer,
        folder,
        viewState,
        callbacks,
        cache,
        folder.path
    );
    return childrenContainer;
}

/**
 * Builds a pagination button revealing the next bounded leaf-file slice inside `folderPath`.
 * @param {Document} documentObject DOM document factory.
 * @param {string} folderPath Relative folder path (`""` for vault root).
 * @param {number} pageSize Leaf page size.
 * @param {number} remaining Count of unrendered files remaining.
 * @returns {HTMLButtonElement}
 */
function buildShowMoreButton(documentObject, folderPath, pageSize, remaining) {
    const nextChunk = Math.min(pageSize, remaining);
    const showMoreButton = documentObject.createElement("button");
    showMoreButton.type = "button";
    showMoreButton.className = "tree-show-more-btn";
    showMoreButton.setAttribute("data-show-more-folder", folderPath);
    showMoreButton.textContent = `Show ${nextChunk} more (${remaining} remaining)`;
    return showMoreButton;
}

/**
 * Builds one hierarchical file leaf button or inline rename input inside the vault file tree.
 * @param {Document} documentObject DOM document factory.
 * @param {EntitySummary} summary Indexed entity summary.
 * @param {VaultFileTreeViewState} viewState Tree visual state.
 * @param {Record<string, any>} callbacks Rename callbacks.
 * @param {VaultFileTreeDomCache} cache Tree DOM cache recording rendered rows.
 * @returns {HTMLButtonElement | HTMLDivElement}
 */
function buildTreeFileElement(documentObject, summary, viewState, callbacks, cache) {
    const displayName = summary.titlePlain || summary.id;
    const isActive = summary.id === viewState.activeEntityId;
    const badgeText = resolveEntityDirectiveBadge(summary.directive);
    if (viewState.renamingFilePath === summary.relativePath) {
        return buildTreeInlineRenameRow(
            documentObject,
            {
                badgeClassName: badgeText !== null ? "tree-kind-badge" : null,
                badgeText,
                initialName: displayName,
                isActive,
                relativePath: summary.relativePath,
            },
            callbacks
        );
    }

    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = isActive ? "tree-file-item tree-file-item-active" : "tree-file-item";
    button.setAttribute("role", "treeitem");
    button.setAttribute("aria-selected", "false");
    button.setAttribute("data-entity-id", summary.id);
    button.setAttribute("data-relative-path", summary.relativePath);
    button.setAttribute("data-display-name", displayName);
    const itemKey = encodeTreeSelectionKey("file", summary.relativePath);
    if (itemKey !== null) {
        button.setAttribute("data-tree-item-key", itemKey);
        cache.rowsByKey.set(itemKey, button);
    }
    button.title = summary.relativePath;

    const label = documentObject.createElement("span");
    label.className = "tree-file-label";
    label.textContent = displayName;
    button.appendChild(label);

    if (badgeText !== null) {
        const badge = documentObject.createElement("span");
        badge.className = "tree-kind-badge";
        badge.textContent = badgeText;
        button.appendChild(badge);
    }

    cache.entityRowsById.set(summary.id, button);
    if (isActive) {
        cache.activeElement = button;
    }
    return button;
}

/**
 * Builds one collapsible folder branch containing its disclosure header (or inline rename input) and indented children.
 * @param {Document} documentObject DOM document factory.
 * @param {VaultTreeFolder} folder Folder tree node.
 * @param {VaultFileTreeViewState} viewState Tree visual state.
 * @param {Record<string, any>} callbacks Interaction callbacks.
 * @param {VaultFileTreeDomCache} cache Tree DOM cache recording rendered rows.
 * @returns {HTMLDivElement}
 */
function buildTreeFolderElement(documentObject, folder, viewState, callbacks, cache) {
    const isExpanded = Boolean(viewState.expandedFolders?.has(folder.path));
    const isCollapsed = !isExpanded;
    const wrapper = documentObject.createElement("div");
    wrapper.className = "tree-folder-group";
    wrapper.setAttribute("role", "treeitem");
    wrapper.setAttribute("aria-expanded", String(isExpanded));
    wrapper.setAttribute("data-folder-group-path", folder.path);

    /** @type {HTMLButtonElement | null} */
    let toggleButton = null;
    /** @type {HTMLElement | null} */
    let chevron = null;
    if (viewState.renamingFolderPath === folder.path) {
        wrapper.appendChild(
            buildTreeInlineFolderRenameRow(documentObject, folder, isCollapsed, callbacks)
        );
    } else {
        toggleButton = documentObject.createElement("button");
        toggleButton.type = "button";
        toggleButton.className = isCollapsed
            ? "tree-folder-row tree-folder-collapsed"
            : "tree-folder-row";
        toggleButton.setAttribute("data-folder-path", folder.path);
        toggleButton.setAttribute("aria-selected", "false");
        const folderKey = encodeTreeSelectionKey("folder", folder.path);
        if (folderKey !== null) {
            toggleButton.setAttribute("data-tree-item-key", folderKey);
            cache.rowsByKey.set(folderKey, toggleButton);
        }

        chevron = documentObject.createElement("span");
        chevron.className = "tree-folder-chevron";
        chevron.textContent = isCollapsed ? "▸" : "▾";
        chevron.setAttribute("aria-hidden", "true");
        toggleButton.appendChild(chevron);

        const nameSpan = documentObject.createElement("span");
        nameSpan.className = "tree-folder-name";
        nameSpan.textContent = folder.name;
        toggleButton.appendChild(nameSpan);

        wrapper.appendChild(toggleButton);
    }

    /** @type {HTMLElement | null} */
    let childrenContainer = null;
    if (isExpanded) {
        childrenContainer = buildFolderChildrenContainer(
            documentObject,
            folder,
            viewState,
            callbacks,
            cache
        );
        wrapper.appendChild(childrenContainer);
    }

    if (toggleButton !== null && chevron !== null) {
        cache.folderGroupsByPath.set(folder.path, {
            chevron,
            childrenContainer,
            folder,
            toggleButton,
            wrapper,
        });
    }

    return wrapper;
}

/**
 * Builds an inline rename row replacing a sidepanel folder header button during renaming.
 * @param {Document} documentObject DOM document factory.
 * @param {VaultTreeFolder} folder Target folder tree node.
 * @param {boolean} isCollapsed Whether the folder is currently collapsed.
 * @param {Record<string, any>} callbacks Rename commit and cancel handlers.
 * @returns {HTMLDivElement}
 */
function buildTreeInlineFolderRenameRow(documentObject, folder, isCollapsed, callbacks) {
    const row = documentObject.createElement("div");
    row.className = isCollapsed
        ? "tree-folder-row tree-folder-collapsed tree-folder-row-renaming"
        : "tree-folder-row tree-folder-row-renaming";
    row.setAttribute("data-renaming-folder-path", folder.path);

    const chevron = documentObject.createElement("span");
    chevron.className = "tree-folder-chevron";
    chevron.textContent = isCollapsed ? "▸" : "▾";
    chevron.setAttribute("aria-hidden", "true");
    row.appendChild(chevron);

    const input = documentObject.createElement("input");
    input.type = "text";
    input.className = "tree-rename-input";
    input.value = folder.name;
    input.setAttribute("aria-label", "Rename folder");

    const stopPropagation = (event) => {
        event.stopPropagation();
    };
    input.addEventListener("pointerdown", stopPropagation);
    input.addEventListener("mousedown", stopPropagation);
    input.addEventListener("click", stopPropagation);
    input.addEventListener("keydown", (event) => {
        event.stopPropagation();
        if (event.key === "Enter") {
            event.preventDefault();
            callbacks.onCommitFolderRename?.(folder.path, input.value, { fromBlur: false });
        } else if (event.key === "Escape") {
            event.preventDefault();
            callbacks.onCancelFolderRename?.();
        }
    });
    input.addEventListener("blur", () => {
        callbacks.onCommitFolderRename?.(folder.path, input.value, { fromBlur: true });
    });
    row.appendChild(input);

    return row;
}

/**
 * Builds an inline extension-free rename row replacing a sidepanel file button during renaming.
 * @param {Document} documentObject DOM document factory.
 * @param {{ badgeClassName: string | null, badgeText: string | null, initialName: string, isActive: boolean, relativePath: string }} rowSpec Rename row descriptor.
 * @param {Record<string, any>} callbacks Rename commit and cancel handlers.
 * @returns {HTMLDivElement}
 */
function buildTreeInlineRenameRow(documentObject, rowSpec, callbacks) {
    const row = documentObject.createElement("div");
    row.className = rowSpec.isActive
        ? "tree-file-item tree-file-item-active tree-file-item-renaming"
        : "tree-file-item tree-file-item-renaming";
    row.setAttribute("role", "treeitem");
    row.setAttribute("data-renaming-path", rowSpec.relativePath);

    const input = documentObject.createElement("input");
    input.type = "text";
    input.className = "tree-rename-input";
    input.value = rowSpec.initialName;
    input.setAttribute("aria-label", "Rename file");

    const stopPropagation = (event) => {
        event.stopPropagation();
    };
    input.addEventListener("pointerdown", stopPropagation);
    input.addEventListener("mousedown", stopPropagation);
    input.addEventListener("click", stopPropagation);
    input.addEventListener("keydown", (event) => {
        event.stopPropagation();
        if (event.key === "Enter") {
            event.preventDefault();
            callbacks.onCommitRename?.(rowSpec.relativePath, input.value, { fromBlur: false });
        } else if (event.key === "Escape") {
            event.preventDefault();
            callbacks.onCancelRename?.();
        }
    });
    input.addEventListener("blur", () => {
        callbacks.onCommitRename?.(rowSpec.relativePath, input.value, { fromBlur: true });
    });
    row.appendChild(input);

    if (rowSpec.badgeClassName && rowSpec.badgeText) {
        const badge = documentObject.createElement("span");
        badge.className = rowSpec.badgeClassName;
        badge.textContent = rowSpec.badgeText;
        row.appendChild(badge);
    }

    return row;
}

/**
 * Builds one non-`.nom` or invalid `.nom` vault file leaf button or inline rename row with hidden extension display.
 * @param {Document} documentObject DOM document factory.
 * @param {{ displayName?: string, extension: string, fileName: string, isInvalidNom?: boolean, relativePath: string }} fileEntry Vault file tree item.
 * @param {VaultFileTreeViewState} viewState Tree visual state.
 * @param {Record<string, any>} callbacks Rename callbacks.
 * @param {VaultFileTreeDomCache} cache Tree DOM cache recording rendered rows.
 * @returns {HTMLButtonElement | HTMLDivElement}
 */
function buildTreeVaultFileElement(documentObject, fileEntry, viewState, callbacks, cache) {
    const displayName = fileEntry.displayName || fileEntry.fileName;
    const isInvalidNom = Boolean(fileEntry.isInvalidNom);
    const isActive =
        fileEntry.relativePath === (viewState.activeVaultFilePath ?? null) ||
        fileEntry.relativePath === (viewState.activeInvalidNomPath ?? null);
    const badgeClassName = isInvalidNom ? "tree-ext-badge tree-error-badge" : "tree-ext-badge";
    const badgeText = isInvalidNom ? "ERR" : fileEntry.extension || "FILE";
    if (viewState.renamingFilePath === fileEntry.relativePath) {
        return buildTreeInlineRenameRow(
            documentObject,
            {
                badgeClassName,
                badgeText,
                initialName: displayName,
                isActive,
                relativePath: fileEntry.relativePath,
            },
            callbacks
        );
    }

    const button = documentObject.createElement("button");
    button.type = "button";
    const classes = ["tree-file-item"];
    if (isActive) {
        classes.push("tree-file-item-active");
    }
    if (isInvalidNom) {
        classes.push("tree-file-item-invalid-nom");
    }
    button.className = classes.join(" ");
    button.setAttribute("role", "treeitem");
    button.setAttribute("aria-selected", "false");
    button.setAttribute("data-vault-file-path", fileEntry.relativePath);
    button.setAttribute("data-relative-path", fileEntry.relativePath);
    button.setAttribute("data-display-name", displayName);
    const itemKey = encodeTreeSelectionKey("file", fileEntry.relativePath);
    if (itemKey !== null) {
        button.setAttribute("data-tree-item-key", itemKey);
        cache.rowsByKey.set(itemKey, button);
    }
    if (isInvalidNom) {
        button.setAttribute("data-invalid-nom", "true");
    } else {
        const mediaKind = classifyVaultMediaPath(fileEntry.relativePath);
        if (mediaKind !== null) {
            button.dataset.vaultMediaKind = mediaKind;
        }
    }
    button.title = isInvalidNom
        ? `${fileEntry.relativePath} (invalid .nom syntax)`
        : fileEntry.relativePath;

    const label = documentObject.createElement("span");
    label.className = "tree-file-label";
    label.textContent = displayName;
    button.appendChild(label);

    const badge = documentObject.createElement("span");
    badge.className = badgeClassName;
    badge.textContent = badgeText;
    button.appendChild(badge);

    cache.fileRowsByPath.set(fileEntry.relativePath, button);
    if (isActive) {
        cache.activeElement = button;
    }
    return button;
}

/**
 * Deletes cached leaf-file page limits for `folderPath` and every nested `folderPath/*` descendant.
 * @param {Map<string, number>} visibleFileLimits Per-folder leaf limit map.
 * @param {string} folderPath Collapsed folder path.
 */
function clearSubtreeVisibleFileLimits(visibleFileLimits, folderPath) {
    if (visibleFileLimits.size === 0) {
        return;
    }
    visibleFileLimits.delete(folderPath);
    const descendantPrefix = `${folderPath}/`;
    for (const key of visibleFileLimits.keys()) {
        if (key.startsWith(descendantPrefix)) {
            visibleFileLimits.delete(key);
        }
    }
}

/**
 * Collects all visible interactive row buttons inside the file tree in visual DOM order.
 * @param {HTMLElement} container File tree root container.
 * @returns {Array<HTMLButtonElement>}
 */
function collectVisibleTreeButtons(container) {
    if (typeof container.querySelectorAll !== "function") {
        return [];
    }
    return /** @type {Array<HTMLButtonElement>} */ (
        Array.from(
            container.querySelectorAll(
                "button[data-folder-path], button[data-entity-id], button[data-vault-file-path], button[data-show-more-folder]"
            )
        )
    );
}

/**
 * Expands the visible leaf-file window for `folderPath` in place by appending only the next chunk.
 * @param {HTMLElement} container File tree root container.
 * @param {VaultFileTreeDomCache} cache Container tree DOM cache.
 * @param {string} folderPath Relative folder path (`""` for vault root).
 */
function expandFolderFileWindow(container, cache, folderPath) {
    if (!cache.treeRef || !cache.lastViewState) {
        return;
    }
    const truncated = cache.truncatedFolderNodes.get(folderPath) ?? null;
    if (truncated === null) {
        return;
    }
    const pageSize = resolveTreeFolderFilePageSize(cache.lastViewState);
    const files = truncated.node.files ?? [];
    const nextLimit = Math.min(files.length, truncated.renderedCount + pageSize);
    growTruncatedFolderSlice(
        container.ownerDocument,
        cache,
        folderPath,
        truncated,
        nextLimit,
        pageSize,
        cache.lastViewState,
        cache.callbacks
    );
    syncVaultTreeActiveRow(cache, cache.lastViewState);
    syncVaultTreeSelectedRows(cache, cache.lastViewState);
}

/**
 * Filters a set of changed folder paths down to top-most roots whose parent is not also in `changedSet`.
 * @param {Set<string>} changedSet Set of added or removed folder paths.
 * @returns {Array<string>}
 */
function extractTopMostPaths(changedSet) {
    /** @type {Array<string>} */
    const roots = [];
    for (const folderPath of changedSet) {
        const parent = parentFolderPath(folderPath);
        if (parent.length === 0 || !changedSet.has(parent)) {
            roots.push(folderPath);
        }
    }
    return roots;
}

/**
 * Returns the truncated folder match when the active selection is an unrendered direct child
 * of an expanded truncated folder, or `null` otherwise (preserving O(1) active updates).
 * @param {VaultFileTreeDomCache} cache Container tree DOM cache.
 * @param {VaultFileTreeViewState} viewState Active selection state.
 * @returns {{ folderPath: string, index: number, record: TruncatedFolderRecord } | null}
 */
function findHiddenActiveTruncatedFolder(cache, viewState) {
    if (cache.truncatedFolderNodes.size === 0) {
        return null;
    }
    const activeEntityId = viewState.activeEntityId ?? null;
    if (activeEntityId !== null && !cache.entityRowsById.has(activeEntityId)) {
        const activeEntityPath = viewState.activeEntityPath ?? null;
        if (typeof activeEntityPath === "string" && activeEntityPath.length > 0) {
            const folderPath = parentFolderPath(activeEntityPath);
            const record = cache.truncatedFolderNodes.get(folderPath) ?? null;
            if (record !== null) {
                const index = findEntityIndexFrom(
                    record.node.files ?? [],
                    record.renderedCount,
                    activeEntityId
                );
                if (index !== -1) {
                    return { folderPath, index, record };
                }
            }
            return null;
        }
        for (const [folderPath, record] of cache.truncatedFolderNodes) {
            const index = findEntityIndexFrom(
                record.node.files ?? [],
                record.renderedCount,
                activeEntityId
            );
            if (index !== -1) {
                return { folderPath, index, record };
            }
        }
        return null;
    }

    const activeFilePath = viewState.activeVaultFilePath ?? viewState.activeInvalidNomPath ?? null;
    if (activeFilePath !== null && !cache.fileRowsByPath.has(activeFilePath)) {
        const folderPath = parentFolderPath(activeFilePath);
        const record = cache.truncatedFolderNodes.get(folderPath) ?? null;
        if (record === null) {
            return null;
        }
        const files = record.node.files ?? [];
        for (let index = record.renderedCount; index < files.length; index += 1) {
            const entry = files[index];
            if ("isVaultFile" in entry && entry.isVaultFile && entry.relativePath === activeFilePath) {
                return { folderPath, index, record };
            }
        }
    }
    return null;
}

/**
 * Finds `entityId` inside `files` starting at `startIndex`, returning `-1` when absent.
 * @param {Array<VaultTreeFileEntry>} files Folder leaf file entries.
 * @param {number} startIndex First index to inspect.
 * @param {string} entityId Target entity ID.
 * @returns {number}
 */
function findEntityIndexFrom(files, startIndex, entityId) {
    for (let index = startIndex; index < files.length; index += 1) {
        const entry = files[index];
        if (!("isVaultFile" in entry && entry.isVaultFile) && /** @type {EntitySummary} */ (entry).id === entityId) {
            return index;
        }
    }
    return -1;
}

/**
 * Finds the nearest enclosing `.tree-folder-group` ancestor above `element`.
 * @param {HTMLElement} element Focused tree button.
 * @param {HTMLElement} boundary Tree root container.
 * @returns {HTMLElement | null}
 */
function findParentFolderGroup(element, boundary) {
    let current = element.parentNode ?? null;
    if (
        current &&
        current.nodeType === 1 &&
        /** @type {HTMLElement} */ (current).classList?.contains("tree-folder-group") &&
        element.getAttribute("data-folder-path") !== null
    ) {
        current = current.parentNode ?? null;
    }
    while (current !== null && current !== undefined && current !== boundary) {
        if (
            current.nodeType === 1 &&
            /** @type {HTMLElement} */ (current).classList?.contains("tree-folder-group")
        ) {
            return /** @type {HTMLElement} */ (current);
        }
        current = current.parentNode ?? null;
    }
    return null;
}

/**
 * Returns the index of the active or inline-renaming file inside `files`, or `-1` when absent.
 * @param {Array<VaultTreeFileEntry>} files Folder leaf file entries.
 * @param {VaultFileTreeViewState} viewState Tree visual state.
 * @returns {number}
 */
function findRevealedFileIndex(files, viewState) {
    const activeEntityId = viewState.activeEntityId ?? null;
    const activeVaultFilePath = viewState.activeVaultFilePath ?? null;
    const activeInvalidNomPath = viewState.activeInvalidNomPath ?? null;
    const renamingFilePath = viewState.renamingFilePath ?? null;
    if (
        activeEntityId === null &&
        activeVaultFilePath === null &&
        activeInvalidNomPath === null &&
        renamingFilePath === null
    ) {
        return -1;
    }
    for (let index = 0; index < files.length; index += 1) {
        const entry = files[index];
        if (renamingFilePath !== null && entry.relativePath === renamingFilePath) {
            return index;
        }
        if ("isVaultFile" in entry && entry.isVaultFile) {
            if (
                entry.relativePath === activeVaultFilePath ||
                entry.relativePath === activeInvalidNomPath
            ) {
                return index;
            }
            continue;
        }
        if (activeEntityId !== null && /** @type {EntitySummary} */ (entry).id === activeEntityId) {
            return index;
        }
    }
    return -1;
}

/**
 * Walks ancestors from `rawTarget` up to `boundary` returning the nearest tree action `<button>`.
 * @param {EventTarget | Node | null | undefined} rawTarget Event target node.
 * @param {HTMLElement} boundary Tree root container boundary.
 * @returns {HTMLButtonElement | null}
 */
function findTreeActionButton(rawTarget, boundary) {
    let current = /** @type {Node | null} */ (rawTarget ?? null);
    while (current !== null && current !== undefined && current !== boundary) {
        if (current.nodeType === 1) {
            const element = /** @type {HTMLElement} */ (current);
            if (
                element.tagName === "BUTTON" &&
                (element.getAttribute("data-show-more-folder") !== null ||
                    element.getAttribute("data-folder-path") !== null ||
                    element.getAttribute("data-entity-id") !== null ||
                    element.getAttribute("data-vault-file-path") !== null)
            ) {
                return /** @type {HTMLButtonElement} */ (element);
            }
        }
        current = current.parentNode ?? null;
    }
    return null;
}

/**
 * Appends `files[record.renderedCount .. nextLimit - 1]` into a live truncated folder container
 * in place without rebuilding existing rendered rows.
 * @param {Document} documentObject DOM document factory.
 * @param {VaultFileTreeDomCache} cache Container tree DOM cache.
 * @param {string} folderPath Relative folder path (`""` for vault root).
 * @param {TruncatedFolderRecord} record Truncated folder DOM record.
 * @param {number} nextLimit Next bounded rendered leaf count.
 * @param {number} pageSize Leaf page size.
 * @param {VaultFileTreeViewState} viewState Tree visual state.
 * @param {Record<string, any>} callbacks Interaction callbacks.
 */
function growTruncatedFolderSlice(
    documentObject,
    cache,
    folderPath,
    record,
    nextLimit,
    pageSize,
    viewState,
    callbacks
) {
    const files = record.node.files ?? [];
    const boundedNext = Math.min(files.length, nextLimit);
    cache.visibleFileLimits.set(folderPath, boundedNext);
    if (boundedNext <= record.renderedCount) {
        return;
    }
    const fragment = documentObject.createDocumentFragment();
    appendFileSlice(
        documentObject,
        fragment,
        files,
        record.renderedCount,
        boundedNext,
        viewState,
        callbacks,
        cache
    );
    const showMoreButton = record.showMoreButton;
    if (showMoreButton !== null) {
        showMoreButton.remove();
    }
    if (boundedNext < files.length) {
        const remaining = files.length - boundedNext;
        const nextChunk = Math.min(pageSize, remaining);
        const updatedButton =
            showMoreButton ?? buildShowMoreButton(documentObject, folderPath, pageSize, remaining);
        updatedButton.textContent = `Show ${nextChunk} more (${remaining} remaining)`;
        fragment.appendChild(updatedButton);
        record.renderedCount = boundedNext;
        record.showMoreButton = updatedButton;
    } else {
        record.renderedCount = boundedNext;
        record.showMoreButton = null;
        cache.truncatedFolderNodes.delete(folderPath);
    }
    record.targetContainer.appendChild(fragment);
}

/**
 * Implements WAI-ARIA tree arrow-key keyboard navigation across visible tree rows.
 * @param {KeyboardEvent} event Keydown event fired inside the tree.
 * @param {HTMLElement} container File tree root container.
 * @param {HTMLButtonElement} targetButton Currently focused tree row button.
 * @param {VaultFileTreeDomCache} cache Container tree DOM cache.
 */
function handleTreeArrowKeyNavigation(event, container, targetButton, cache) {
    const key = event.key;
    if (
        key !== "ArrowDown" &&
        key !== "ArrowUp" &&
        key !== "ArrowLeft" &&
        key !== "ArrowRight" &&
        key !== "Home" &&
        key !== "End"
    ) {
        return;
    }
    if (
        event.shiftKey &&
        (key === "ArrowDown" || key === "ArrowUp" || key === "Home" || key === "End") &&
        typeof cache.callbacks.onExtendTreeSelectionByKey === "function"
    ) {
        const currentKey = targetButton.getAttribute("data-tree-item-key");
        if (currentKey !== null) {
            event.preventDefault();
            const nextKey = cache.callbacks.onExtendTreeSelectionByKey(key, currentKey);
            if (typeof nextKey === "string" && nextKey.length > 0) {
                cache.rowsByKey.get(nextKey)?.focus?.();
            }
            return;
        }
    }
    const items = collectVisibleTreeButtons(container);
    const currentIndex = items.indexOf(targetButton);
    if (currentIndex === -1) {
        return;
    }
    if (key === "ArrowDown") {
        event.preventDefault();
        items[Math.min(items.length - 1, currentIndex + 1)]?.focus?.();
        return;
    }
    if (key === "ArrowUp") {
        event.preventDefault();
        items[Math.max(0, currentIndex - 1)]?.focus?.();
        return;
    }
    if (key === "Home") {
        event.preventDefault();
        items[0]?.focus?.();
        return;
    }
    if (key === "End") {
        event.preventDefault();
        items[items.length - 1]?.focus?.();
        return;
    }
    const folderPath = targetButton.getAttribute("data-folder-path");
    if (key === "ArrowRight" && folderPath !== null) {
        event.preventDefault();
        const isExpanded = Boolean(cache.lastViewState?.expandedFolders?.has(folderPath));
        if (!isExpanded) {
            cache.callbacks.onToggleFolder?.(folderPath);
        } else {
            items[Math.min(items.length - 1, currentIndex + 1)]?.focus?.();
        }
        return;
    }
    if (key === "ArrowLeft") {
        event.preventDefault();
        if (folderPath !== null && Boolean(cache.lastViewState?.expandedFolders?.has(folderPath))) {
            cache.callbacks.onToggleFolder?.(folderPath);
            return;
        }
        const parentGroup = findParentFolderGroup(targetButton, container);
        const parentRow = parentGroup?.querySelector?.(":scope > .tree-folder-row") ?? null;
        if (parentRow && parentRow !== targetButton) {
            /** @type {HTMLElement} */ (parentRow).focus?.();
        }
    }
}

/**
 * Collapses one mounted folder group in place, unregistering only its rendered subtree and releasing DOM nodes.
 * @param {FolderGroupDomRecord} groupRecord Cached DOM record for the collapsed folder.
 * @param {VaultFileTreeDomCache} cache Container tree DOM cache.
 */
function patchFolderGroupCollapsed(groupRecord, cache) {
    groupRecord.wrapper.setAttribute("aria-expanded", "false");
    groupRecord.toggleButton.classList.add("tree-folder-collapsed");
    groupRecord.chevron.textContent = "▸";
    if (groupRecord.childrenContainer !== null) {
        unregisterFolderSubtreeCache(cache, groupRecord.folder);
        groupRecord.childrenContainer.remove();
        groupRecord.childrenContainer = null;
    }
}

/**
 * Expands one mounted folder group in place without touching sibling DOM nodes.
 * @param {Document} documentObject DOM document factory.
 * @param {FolderGroupDomRecord} groupRecord Cached DOM record for the expanded folder.
 * @param {VaultFileTreeViewState} viewState Tree visual state.
 * @param {Record<string, any>} callbacks Interaction callbacks.
 * @param {VaultFileTreeDomCache} cache Container tree DOM cache.
 */
function patchFolderGroupExpanded(documentObject, groupRecord, viewState, callbacks, cache) {
    groupRecord.wrapper.setAttribute("aria-expanded", "true");
    groupRecord.toggleButton.classList.remove("tree-folder-collapsed");
    groupRecord.chevron.textContent = "▾";
    if (groupRecord.childrenContainer === null) {
        const childrenContainer = buildFolderChildrenContainer(
            documentObject,
            groupRecord.folder,
            viewState,
            callbacks,
            cache
        );
        groupRecord.wrapper.appendChild(childrenContainer);
        groupRecord.childrenContainer = childrenContainer;
    }
}

/**
 * Clears cached structural references when the file tree becomes empty or is trimmed/disposed.
 * @param {VaultFileTreeDomCache} cache Container tree cache.
 */
function resetVaultTreeCacheStructure(cache) {
    cache.activeElement = null;
    cache.entityRowsById.clear();
    cache.expandedFoldersSnapshot.clear();
    cache.fileRowsByPath.clear();
    cache.folderGroupsByPath.clear();
    cache.lastViewState = null;
    cache.renamingFilePath = null;
    cache.renamingFolderPath = null;
    cache.rowsByKey.clear();
    cache.selectedElements.clear();
    cache.treeRef = null;
    cache.truncatedFolderNodes.clear();
    cache.visibleFileLimits.clear();
}

/**
 * Resolves the effective leaf-file page size per expanded folder.
 * @param {{ maxVisibleFilesPerFolder?: number } | null | undefined} viewState Tree visual state.
 * @returns {number}
 */
function resolveTreeFolderFilePageSize(viewState) {
    const requested = viewState?.maxVisibleFilesPerFolder;
    return Number.isSafeInteger(requested) && requested > 0
        ? requested
        : DEFAULT_TREE_FOLDER_FILE_PAGE_SIZE;
}

/**
 * Expands a truncated folder slice in place to reveal an active target located past the current cutoff.
 * @param {Document} documentObject DOM document factory.
 * @param {VaultFileTreeDomCache} cache Container tree DOM cache.
 * @param {{ folderPath: string, index: number, record: TruncatedFolderRecord }} hiddenMatch Matched hidden target.
 * @param {VaultFileTreeViewState} viewState Tree visual state.
 * @param {Record<string, any>} callbacks Interaction callbacks.
 */
function revealActiveTargetInTruncatedFolder(
    documentObject,
    cache,
    hiddenMatch,
    viewState,
    callbacks
) {
    const pageSize = resolveTreeFolderFilePageSize(viewState);
    const nextLimit = Math.ceil((hiddenMatch.index + 1) / pageSize) * pageSize;
    growTruncatedFolderSlice(
        documentObject,
        cache,
        hiddenMatch.folderPath,
        hiddenMatch.record,
        nextLimit,
        pageSize,
        viewState,
        callbacks
    );
}

/**
 * Copies `source` entries into `snapshot` in place without allocating a new `Set`.
 * @param {Set<string>} snapshot Mutable destination snapshot set.
 * @param {Set<string>} source Latest expanded folders set.
 */
function syncExpandedFoldersSnapshot(snapshot, source) {
    snapshot.clear();
    for (const folderPath of source) {
        snapshot.add(folderPath);
    }
}

/**
 * Updates `.tree-file-item-active` in `O(1)` time without rebuilding the vault file tree DOM.
 * @param {VaultFileTreeDomCache} cache Container tree DOM cache.
 * @param {VaultFileTreeViewState} viewState Active selection state.
 */
function syncVaultTreeActiveRow(cache, viewState) {
    /** @type {HTMLElement | null} */
    let nextActive = null;
    if (viewState.activeEntityId) {
        nextActive = cache.entityRowsById.get(viewState.activeEntityId) ?? null;
    }
    if (nextActive === null && viewState.activeVaultFilePath) {
        nextActive = cache.fileRowsByPath.get(viewState.activeVaultFilePath) ?? null;
    }
    if (nextActive === null && viewState.activeInvalidNomPath) {
        nextActive = cache.fileRowsByPath.get(viewState.activeInvalidNomPath) ?? null;
    }

    if (cache.activeElement === nextActive) {
        return;
    }
    cache.activeElement?.classList?.remove("tree-file-item-active");
    nextActive?.classList?.add("tree-file-item-active");
    cache.activeElement = nextActive;
}

/**
 * Updates `.tree-item-selected` and `aria-selected` in `O(|old| + |new|)` time without rebuilding DOM.
 * @param {VaultFileTreeDomCache} cache Container tree DOM cache.
 * @param {VaultFileTreeViewState} viewState Tree visual state.
 */
function syncVaultTreeSelectedRows(cache, viewState) {
    const selectedKeys = viewState.selectedKeys ?? null;
    /** @type {Set<HTMLElement>} */
    const nextSelected = new Set();
    /** @type {Set<HTMLElement>} */
    const nextAriaSelected = new Set();

    if (selectedKeys && selectedKeys.size > 0) {
        const isMulti = selectedKeys.size >= 2;
        for (const key of selectedKeys) {
            const row = cache.rowsByKey.get(key) ?? null;
            if (row === null) {
                continue;
            }
            nextAriaSelected.add(row);
            if (isMulti || row !== cache.activeElement) {
                nextSelected.add(row);
            }
        }
    }

    for (const previousRow of [...cache.selectedElements]) {
        if (!nextSelected.has(previousRow)) {
            previousRow.classList?.remove("tree-item-selected");
        }
        if (!nextAriaSelected.has(previousRow)) {
            previousRow.setAttribute?.("aria-selected", "false");
        }
        if (!nextSelected.has(previousRow) && !nextAriaSelected.has(previousRow)) {
            cache.selectedElements.delete(previousRow);
        }
    }
    for (const row of nextAriaSelected) {
        row.setAttribute?.("aria-selected", "true");
        if (nextSelected.has(row)) {
            row.classList?.add("tree-item-selected");
        } else {
            row.classList?.remove("tree-item-selected");
        }
        cache.selectedElements.add(row);
    }
}

/**
 * Attempts to apply all folder expand/collapse changes surgically in place without rebuilding the tree.
 * Returns `false` only when an inline-renaming folder row itself changed expansion state.
 * @param {Document} documentObject DOM document factory.
 * @param {VaultFileTreeDomCache} cache Container tree DOM cache.
 * @param {Set<string>} expandedFolders Latest expanded folder path set.
 * @param {VaultFileTreeViewState} viewState Tree visual state.
 * @param {Record<string, any>} callbacks Interaction callbacks.
 * @returns {boolean}
 */
function tryPatchExpandedFoldersInPlace(
    documentObject,
    cache,
    expandedFolders,
    viewState,
    callbacks
) {
    /** @type {Set<string> | null} */
    let removedSet = null;
    for (const previousPath of cache.expandedFoldersSnapshot) {
        if (!expandedFolders.has(previousPath)) {
            if (removedSet === null) {
                removedSet = new Set();
            }
            removedSet.add(previousPath);
        }
    }
    /** @type {Set<string> | null} */
    let addedSet = null;
    for (const nextPath of expandedFolders) {
        if (!cache.expandedFoldersSnapshot.has(nextPath)) {
            if (addedSet === null) {
                addedSet = new Set();
            }
            addedSet.add(nextPath);
        }
    }

    const renamingFolderPath = viewState.renamingFolderPath ?? null;
    if (
        renamingFolderPath !== null &&
        (removedSet?.has(renamingFolderPath) || addedSet?.has(renamingFolderPath))
    ) {
        return false;
    }

    if (removedSet !== null) {
        const topRemoved = extractTopMostPaths(removedSet);
        for (const folderPath of topRemoved) {
            clearSubtreeVisibleFileLimits(cache.visibleFileLimits, folderPath);
            const groupRecord = cache.folderGroupsByPath.get(folderPath) ?? null;
            if (groupRecord !== null) {
                patchFolderGroupCollapsed(groupRecord, cache);
            }
        }
    }

    if (addedSet !== null) {
        const topAdded = extractTopMostPaths(addedSet);
        for (const folderPath of topAdded) {
            const groupRecord = cache.folderGroupsByPath.get(folderPath) ?? null;
            if (groupRecord !== null && groupRecord.childrenContainer === null) {
                patchFolderGroupExpanded(documentObject, groupRecord, viewState, callbacks, cache);
            }
        }
    }

    syncExpandedFoldersSnapshot(cache.expandedFoldersSnapshot, expandedFolders);
    return true;
}

/**
 * Removes cached row, group, and truncated-folder references for `rootFolder`'s rendered descendants.
 * Walks only actually expanded branches and rendered leaf slices for strict `O(rendered subtree)` cost.
 * @param {VaultFileTreeDomCache} cache Container tree DOM cache.
 * @param {VaultTreeFolder} rootFolder Collapsed folder whose children container is being removed.
 */
function unregisterFolderSubtreeCache(cache, rootFolder) {
    /** @type {Array<VaultTreeFolder>} */
    const stack = [rootFolder];
    while (stack.length > 0) {
        const currentFolder = stack.pop();
        const truncated = cache.truncatedFolderNodes.get(currentFolder.path) ?? null;
        const files = currentFolder.files ?? [];
        const renderedCount =
            truncated !== null ? Math.min(files.length, truncated.renderedCount) : files.length;
        cache.truncatedFolderNodes.delete(currentFolder.path);

        for (let index = 0; index < renderedCount; index += 1) {
            const entry = files[index];
            if ("isVaultFile" in entry && entry.isVaultFile) {
                const row = cache.fileRowsByPath.get(entry.relativePath);
                if (row !== undefined) {
                    if (cache.activeElement === row) {
                        cache.activeElement = null;
                    }
                    cache.selectedElements.delete(row);
                    cache.fileRowsByPath.delete(entry.relativePath);
                }
                const fileKey = encodeTreeSelectionKey("file", entry.relativePath);
                if (fileKey !== null) {
                    cache.rowsByKey.delete(fileKey);
                }
            } else {
                const entityId = /** @type {EntitySummary} */ (entry).id;
                const row = cache.entityRowsById.get(entityId);
                if (row !== undefined) {
                    if (cache.activeElement === row) {
                        cache.activeElement = null;
                    }
                    cache.selectedElements.delete(row);
                    cache.entityRowsById.delete(entityId);
                }
                const fileKey = encodeTreeSelectionKey("file", entry.relativePath);
                if (fileKey !== null) {
                    cache.rowsByKey.delete(fileKey);
                }
            }
        }

        for (const childFolder of currentFolder.folders ?? []) {
            const childRecord = cache.folderGroupsByPath.get(childFolder.path);
            if (childRecord !== undefined) {
                cache.selectedElements.delete(childRecord.toggleButton);
                const folderKey = encodeTreeSelectionKey("folder", childFolder.path);
                if (folderKey !== null) {
                    cache.rowsByKey.delete(folderKey);
                }
                cache.folderGroupsByPath.delete(childFolder.path);
                if (childRecord.childrenContainer !== null) {
                    stack.push(childFolder);
                }
            }
        }
    }
}
