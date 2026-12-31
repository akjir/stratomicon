// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Hierarchical vault file tree renderer with delegated listeners and O(1) active-row updates.
 */

import { resolveEntityDirectiveBadge } from "./block_ui_helpers.js";
import { classifyVaultMediaPath } from "./hover_preview_model.js";
import { preservePanelScrollPosition } from "./panel_dom.js";

/**
 * @typedef {import("./workspace_model.js").VaultTreeFolder} VaultTreeFolder
 * @typedef {import("./workspace_model.js").VaultTreeRoot} VaultTreeRoot
 */

/**
 * @typedef {object} VaultFileTreeDomCache
 * @property {HTMLElement | null} activeElement
 * @property {Record<string, any>} callbacks
 * @property {string} collapsedKey
 * @property {boolean} delegatedBound
 * @property {Map<string, HTMLElement>} entityRowsById
 * @property {Map<string, HTMLElement>} fileRowsByPath
 * @property {Record<string, any> | null} lastViewState
 * @property {number} renderedLimitsVersion
 * @property {string | null} renamingFilePath
 * @property {string | null} renamingFolderPath
 * @property {VaultTreeRoot | null} treeRef
 * @property {Set<string>} truncatedEntityIds
 * @property {Set<string>} truncatedFilePaths
 * @property {Set<string>} truncatedFolderPaths
 * @property {Map<string, number>} visibleFileLimits
 * @property {number} visibleLimitsVersion
 */

/** Default maximum leaf file buttons rendered per expanded folder before showing a "Show more" control. */
export const DEFAULT_TREE_FOLDER_FILE_PAGE_SIZE = 100;

/** @type {WeakMap<HTMLElement, VaultFileTreeDomCache>} */
const VAULT_TREE_DOM_CACHE = new WeakMap();

/**
 * Renders a hierarchical folder/file tree with delegated interaction listeners,
 * windowed per-folder leaf rendering for large vaults, and an `O(1)` active-row update fast path
 * when only the active selection changes.
 * @param {HTMLElement} container File tree container element.
 * @param {VaultTreeRoot} tree Root vault file tree.
 * @param {{ activeEntityId: string | null, activeInvalidNomPath?: string | null, activeVaultFilePath?: string | null, collapsedFolders: Set<string>, maxVisibleFilesPerFolder?: number, renamingFilePath?: string | null, renamingFolderPath?: string | null }} viewState Tree visual state.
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

    const collapsedKey = serializeCollapsedFoldersKey(viewState.collapsedFolders);
    const renamingFilePath = viewState.renamingFilePath ?? null;
    const renamingFolderPath = viewState.renamingFolderPath ?? null;
    const structureUnchanged =
        cache.treeRef === tree &&
        cache.collapsedKey === collapsedKey &&
        cache.renamingFilePath === renamingFilePath &&
        cache.renamingFolderPath === renamingFolderPath &&
        cache.renderedLimitsVersion === cache.visibleLimitsVersion &&
        container.childNodes.length > 0 &&
        !isActiveTargetHiddenInTruncatedFolder(cache, viewState);
    if (structureUnchanged) {
        syncVaultTreeActiveRow(cache, viewState);
        return;
    }

    cache.entityRowsById.clear();
    cache.fileRowsByPath.clear();
    cache.activeElement = null;
    cache.truncatedEntityIds.clear();
    cache.truncatedFilePaths.clear();
    cache.truncatedFolderPaths.clear();
    const fragment = documentObject.createDocumentFragment();
    appendTreeChildren(documentObject, fragment, tree, viewState, callbacks, cache, "");
    preservePanelScrollPosition(container, () => {
        container.replaceChildren(fragment);
    });

    cache.treeRef = tree;
    cache.collapsedKey = collapsedKey;
    cache.renamingFilePath = renamingFilePath;
    cache.renamingFolderPath = renamingFolderPath;
    cache.renderedLimitsVersion = cache.visibleLimitsVersion;
    syncVaultTreeActiveRow(cache, viewState);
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
            activeElement: null,
            callbacks,
            collapsedKey: "",
            delegatedBound: false,
            entityRowsById: new Map(),
            fileRowsByPath: new Map(),
            lastViewState: null,
            renderedLimitsVersion: 0,
            renamingFilePath: null,
            renamingFolderPath: null,
            treeRef: null,
            truncatedEntityIds: new Set(),
            truncatedFilePaths: new Set(),
            truncatedFolderPaths: new Set(),
            visibleFileLimits: new Map(),
            visibleLimitsVersion: 0,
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
 * Appends folder branches and a bounded slice of file leaves for one tree node into `targetContainer`.
 * @param {Document} documentObject DOM document factory.
 * @param {Node} targetContainer Destination DOM node or fragment.
 * @param {VaultTreeRoot | VaultTreeFolder} treeNode Current folder or root node.
 * @param {{ activeEntityId: string | null, activeInvalidNomPath?: string | null, activeVaultFilePath?: string | null, collapsedFolders: Set<string>, maxVisibleFilesPerFolder?: number, renamingFilePath?: string | null, renamingFolderPath?: string | null }} viewState Tree visual state.
 * @param {{ onCancelFolderRename?: () => void, onCancelRename?: () => void, onCommitFolderRename?: (folderPath: string, nextFolderName: string, options?: { fromBlur?: boolean }) => void, onCommitRename?: (relativePath: string, nextDisplayName: string, options?: { fromBlur?: boolean }) => void, onSelectEntity: (entityId: string, openInNewWindow: boolean) => void, onSelectVaultFile?: (relativePath: string, openInNewWindow: boolean) => void, onStartFileDrag?: (event: PointerEvent, itemElement: HTMLElement, fileDescriptor: { displayName: string, relativePath: string }) => void, onStartFolderRename?: (folderPath: string) => void, onStartRename?: (relativePath: string) => void, onToggleFolder: (folderPath: string) => void, shouldSuppressClick?: () => boolean }} callbacks Interaction callbacks.
 * @param {VaultFileTreeDomCache} cache Tree DOM cache indexing rendered leaf rows for O(1) active updates.
 * @param {string} folderPath Relative folder path (`""` for vault root).
 */
function appendTreeChildren(
    documentObject,
    targetContainer,
    treeNode,
    viewState,
    callbacks,
    cache,
    folderPath
) {
    for (const folder of treeNode.folders ?? []) {
        targetContainer.appendChild(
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
    for (let index = 0; index < renderCount; index += 1) {
        const entry = files[index];
        if ("isVaultFile" in entry && entry.isVaultFile) {
            targetContainer.appendChild(
                buildTreeVaultFileElement(documentObject, entry, viewState, callbacks, cache)
            );
            continue;
        }
        targetContainer.appendChild(
            buildTreeFileElement(
                documentObject,
                /** @type {EntitySummary} */ (entry),
                viewState,
                callbacks,
                cache
            )
        );
    }
    if (files.length > renderCount) {
        cache.truncatedFolderPaths.add(folderPath);
        for (let index = renderCount; index < files.length; index += 1) {
            const hiddenEntry = files[index];
            if ("isVaultFile" in hiddenEntry && hiddenEntry.isVaultFile) {
                cache.truncatedFilePaths.add(hiddenEntry.relativePath);
            } else {
                cache.truncatedEntityIds.add(/** @type {EntitySummary} */ (hiddenEntry).id);
            }
        }
        const remaining = files.length - renderCount;
        const nextChunk = Math.min(pageSize, remaining);
        const showMoreButton = documentObject.createElement("button");
        showMoreButton.type = "button";
        showMoreButton.className = "tree-show-more-btn";
        showMoreButton.setAttribute("data-show-more-folder", folderPath);
        showMoreButton.textContent = `Show ${nextChunk} more (${remaining} remaining)`;
        targetContainer.appendChild(showMoreButton);
    }
}

/**
 * Binds four container-level delegated listeners replacing per-row click/drag/keydown closures.
 * @param {HTMLElement} container File tree root container.
 * @param {VaultFileTreeDomCache} cache Shared container cache holding live callbacks.
 */
function bindDelegatedTreeListeners(container, cache) {
    container.addEventListener("click", (event) => {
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
        if (folderPath !== null) {
            if (cache.callbacks.shouldSuppressClick?.()) {
                return;
            }
            cache.callbacks.onToggleFolder?.(folderPath);
            return;
        }
        if (cache.callbacks.shouldSuppressClick?.()) {
            return;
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
    });

    container.addEventListener("auxclick", (event) => {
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
    });

    container.addEventListener("pointerdown", (event) => {
        if (Number.isFinite(event.button) && event.button !== 0) {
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
    });

    container.addEventListener("keydown", (event) => {
        const targetButton = findTreeActionButton(event.target, container);
        if (targetButton === null) {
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
    });
}

/**
 * Builds one hierarchical file leaf button or inline rename input inside the vault file tree.
 * @param {Document} documentObject DOM document factory.
 * @param {EntitySummary} summary Indexed entity summary.
 * @param {{ activeEntityId: string | null, renamingFilePath?: string | null }} viewState Tree visual state.
 * @param {{ onCancelRename?: () => void, onCommitRename?: (relativePath: string, nextDisplayName: string, options?: { fromBlur?: boolean }) => void }} callbacks Rename callbacks.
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
    button.setAttribute("data-entity-id", summary.id);
    button.setAttribute("data-relative-path", summary.relativePath);
    button.setAttribute("data-display-name", displayName);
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
 * @param {{ activeEntityId: string | null, activeInvalidNomPath?: string | null, activeVaultFilePath?: string | null, collapsedFolders: Set<string>, renamingFilePath?: string | null, renamingFolderPath?: string | null }} viewState Tree visual state.
 * @param {{ onCancelFolderRename?: () => void, onCancelRename?: () => void, onCommitFolderRename?: (folderPath: string, nextFolderName: string, options?: { fromBlur?: boolean }) => void, onCommitRename?: (relativePath: string, nextDisplayName: string, options?: { fromBlur?: boolean }) => void, onSelectEntity: (entityId: string, openInNewWindow: boolean) => void, onSelectVaultFile?: (relativePath: string, openInNewWindow: boolean) => void, onStartFileDrag?: (event: PointerEvent, itemElement: HTMLElement, fileDescriptor: { displayName: string, relativePath: string }) => void, onStartFolderRename?: (folderPath: string) => void, onStartRename?: (relativePath: string) => void, onToggleFolder: (folderPath: string) => void, shouldSuppressClick?: () => boolean }} callbacks Interaction callbacks.
 * @param {VaultFileTreeDomCache} cache Tree DOM cache recording rendered rows.
 * @returns {HTMLDivElement}
 */
function buildTreeFolderElement(documentObject, folder, viewState, callbacks, cache) {
    const isCollapsed = viewState.collapsedFolders.has(folder.path);
    const wrapper = documentObject.createElement("div");
    wrapper.className = "tree-folder-group";
    wrapper.setAttribute("role", "treeitem");
    wrapper.setAttribute("aria-expanded", String(!isCollapsed));
    wrapper.setAttribute("data-folder-group-path", folder.path);

    if (viewState.renamingFolderPath === folder.path) {
        wrapper.appendChild(
            buildTreeInlineFolderRenameRow(documentObject, folder, isCollapsed, callbacks)
        );
    } else {
        const toggleButton = documentObject.createElement("button");
        toggleButton.type = "button";
        toggleButton.className = isCollapsed
            ? "tree-folder-row tree-folder-collapsed"
            : "tree-folder-row";
        toggleButton.setAttribute("data-folder-path", folder.path);

        const chevron = documentObject.createElement("span");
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

    if (!isCollapsed) {
        const childrenContainer = documentObject.createElement("div");
        childrenContainer.className = "tree-folder-children";
        childrenContainer.setAttribute("role", "group");
        appendTreeChildren(
            documentObject,
            childrenContainer,
            folder,
            viewState,
            callbacks,
            cache,
            folder.path
        );
        wrapper.appendChild(childrenContainer);
    }

    return wrapper;
}

/**
 * Builds an inline rename row replacing a sidepanel folder header button during renaming.
 * @param {Document} documentObject DOM document factory.
 * @param {VaultTreeFolder} folder Target folder tree node.
 * @param {boolean} isCollapsed Whether the folder is currently collapsed.
 * @param {{ onCancelFolderRename?: () => void, onCommitFolderRename?: (folderPath: string, nextFolderName: string, options?: { fromBlur?: boolean }) => void }} callbacks Rename commit and cancel handlers.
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
 * @param {{ onCancelRename?: () => void, onCommitRename?: (relativePath: string, nextDisplayName: string, options?: { fromBlur?: boolean }) => void }} callbacks Rename commit and cancel handlers.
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
 * @param {{ activeInvalidNomPath?: string | null, activeVaultFilePath?: string | null, renamingFilePath?: string | null }} viewState Tree visual state.
 * @param {{ onCancelRename?: () => void, onCommitRename?: (relativePath: string, nextDisplayName: string, options?: { fromBlur?: boolean }) => void }} callbacks Rename callbacks.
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
    button.setAttribute("data-vault-file-path", fileEntry.relativePath);
    button.setAttribute("data-relative-path", fileEntry.relativePath);
    button.setAttribute("data-display-name", displayName);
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
 * Clears cached structural references when the file tree becomes empty.
 * @param {VaultFileTreeDomCache} cache Container tree cache.
 */
function resetVaultTreeCacheStructure(cache) {
    cache.activeElement = null;
    cache.collapsedKey = "";
    cache.entityRowsById.clear();
    cache.fileRowsByPath.clear();
    cache.lastViewState = null;
    cache.renderedLimitsVersion = 0;
    cache.renamingFilePath = null;
    cache.renamingFolderPath = null;
    cache.treeRef = null;
    cache.truncatedEntityIds.clear();
    cache.truncatedFilePaths.clear();
    cache.truncatedFolderPaths.clear();
    cache.visibleFileLimits.clear();
    cache.visibleLimitsVersion = 0;
}

/**
 * Expands the visible leaf-file window for `folderPath` by one chunk and re-renders the tree.
 * @param {HTMLElement} container File tree root container.
 * @param {VaultFileTreeDomCache} cache Container tree DOM cache.
 * @param {string} folderPath Relative folder path (`""` for vault root).
 */
function expandFolderFileWindow(container, cache, folderPath) {
    if (!cache.treeRef || !cache.lastViewState) {
        return;
    }
    const pageSize = resolveTreeFolderFilePageSize(cache.lastViewState);
    const currentLimit = cache.visibleFileLimits.get(folderPath) ?? pageSize;
    cache.visibleFileLimits.set(folderPath, currentLimit + pageSize);
    cache.visibleLimitsVersion += 1;
    renderVaultFileTree(
        container,
        cache.treeRef,
        /** @type {any} */ (cache.lastViewState),
        /** @type {any} */ (cache.callbacks)
    );
}

/**
 * Returns the index of the active or inline-renaming file inside `files`, or `-1` when absent.
 * @param {Array<import("./workspace_types.js").VaultTreeFileEntry>} files Folder leaf file entries.
 * @param {{ activeEntityId?: string | null, activeInvalidNomPath?: string | null, activeVaultFilePath?: string | null, renamingFilePath?: string | null }} viewState Tree visual state.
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
 * Returns true only when the active selection is an unrendered direct child of an expanded truncated folder.
 * Active targets inside collapsed folders return false so O(1) tree selection updates avoid full DOM rebuilds.
 * @param {VaultFileTreeDomCache} cache Container tree DOM cache.
 * @param {{ activeEntityId?: string | null, activeInvalidNomPath?: string | null, activeVaultFilePath?: string | null }} viewState Active selection state.
 * @returns {boolean}
 */
function isActiveTargetHiddenInTruncatedFolder(cache, viewState) {
    if (cache.truncatedFolderPaths.size === 0) {
        return false;
    }
    if (viewState.activeEntityId && cache.truncatedEntityIds.has(viewState.activeEntityId)) {
        return true;
    }
    if (
        viewState.activeVaultFilePath &&
        cache.truncatedFilePaths.has(viewState.activeVaultFilePath)
    ) {
        return true;
    }
    if (
        viewState.activeInvalidNomPath &&
        cache.truncatedFilePaths.has(viewState.activeInvalidNomPath)
    ) {
        return true;
    }
    return false;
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
 * Computes a deterministic string signature for the collapsed folder set.
 * @param {Set<string>} collapsedFolders Collapsed folder path set.
 * @returns {string}
 */
function serializeCollapsedFoldersKey(collapsedFolders) {
    if (!collapsedFolders || collapsedFolders.size === 0) {
        return "";
    }
    return [...collapsedFolders].sort().join("\0");
}

/**
 * Updates `.tree-file-item-active` in `O(1)` time without rebuilding the vault file tree DOM.
 * @param {VaultFileTreeDomCache} cache Container tree DOM cache.
 * @param {{ activeEntityId: string | null, activeInvalidNomPath?: string | null, activeVaultFilePath?: string | null }} viewState Active selection state.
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
        const isCollapsed = Boolean(cache.lastViewState?.collapsedFolders?.has(folderPath));
        if (isCollapsed) {
            cache.callbacks.onToggleFolder?.(folderPath);
        } else {
            items[Math.min(items.length - 1, currentIndex + 1)]?.focus?.();
        }
        return;
    }
    if (key === "ArrowLeft") {
        event.preventDefault();
        if (folderPath !== null && !cache.lastViewState?.collapsedFolders?.has(folderPath)) {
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
