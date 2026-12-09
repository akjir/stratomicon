// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Shared safe-DOM view helpers for file trees, tab strips, quick switcher, inspector panels, and inline toolbars.
 */

import {
    MAX_HEADING_LEVEL,
    MIN_HEADING_LEVEL,
    computeHeadingNumbers,
} from "./editor_model.js";
import { inlineToPlainText } from "./inline.js";
import {
    formatDirectiveLabel,
    getBlockFieldInt,
    getBlockFieldString,
    getEntityTags,
} from "./nom_ast_helpers.js";

export const BLOCK_TYPE_LABELS = new Map([
    ["callout", "Callout"],
    ["checklist", "Checklist"],
    ["code", "Code"],
    ["heading", "Heading"],
    ["properties", "Properties"],
    ["text", "Text"],
]);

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
 * @property {string | null} renamingFilePath
 * @property {string | null} renamingFolderPath
 * @property {VaultTreeRoot | null} treeRef
 */

/** @type {WeakMap<HTMLElement, VaultFileTreeDomCache>} */
const VAULT_TREE_DOM_CACHE = new WeakMap();

const AUTO_TEXTAREA_SELECTOR = ".block-auto-textarea";
const CARET_BOTTOM_MARGIN_PX = 16;
const DEFAULT_TEXTAREA_BORDER_PX = 2;
const MIN_TEXTAREA_HEIGHT_PX = 72;
/** @type {Array<{ formatKind: "bold" | "code" | "italic" | "link", label: string, title: string }>} */
const TOOLBAR_ACTIONS = [
    { formatKind: "bold", label: "Bold", title: "Bold (Ctrl+B)" },
    { formatKind: "italic", label: "Italic", title: "Italic (Ctrl+I)" },
    { formatKind: "code", label: "Code", title: "Inline code (Ctrl+E)" },
    { formatKind: "link", label: "Link", title: "Insert interlink (Ctrl+L or [[)" },
];

/**
 * Adjusts a mounted textarea's height to fit its full content without internal scrolling while
 * preserving ancestor workspace scroll position.
 * @param {HTMLTextAreaElement | null | undefined} textarea Target textarea element.
 */
export function autoSizeTextarea(textarea) {
    if (textarea === null || textarea === undefined || !textarea.style) {
        return;
    }
    if (textarea.isConnected === false) {
        return;
    }

    const scrollContainer =
        typeof textarea.closest === "function"
            ? /** @type {HTMLElement | null} */ (textarea.closest(".workspace-scroll"))
            : null;
    const savedScrollTop =
        scrollContainer !== null && Number.isFinite(scrollContainer.scrollTop)
            ? scrollContainer.scrollTop
            : null;
    const previousHeight = parsePixelLength(textarea.style.height);
    const verticalBorderWidth = resolveVerticalBorderWidth(textarea);

    textarea.style.height = "auto";
    const measuredScrollHeight = textarea.scrollHeight;
    if (!Number.isFinite(measuredScrollHeight) || measuredScrollHeight <= 0) {
        restoreScrollTop(scrollContainer, savedScrollTop);
        return;
    }

    const horizontalScrollbarHeight =
        Number.isFinite(textarea.offsetHeight) &&
        textarea.offsetHeight > 0 &&
        Number.isFinite(textarea.clientHeight)
            ? Math.max(0, textarea.offsetHeight - textarea.clientHeight - verticalBorderWidth)
            : 0;
    const nextHeight = Math.max(
        Math.ceil(measuredScrollHeight + verticalBorderWidth + horizontalScrollbarHeight),
        MIN_TEXTAREA_HEIGHT_PX
    );
    textarea.style.height = `${nextHeight}px`;
    if (Number.isFinite(textarea.scrollTop) && textarea.scrollTop !== 0) {
        textarea.scrollTop = 0;
    }
    restoreScrollTop(scrollContainer, savedScrollTop);

    if (
        scrollContainer !== null &&
        previousHeight !== null &&
        nextHeight > previousHeight &&
        isCaretAtEnd(textarea)
    ) {
        keepGrowingTextareaBottomVisible(textarea, scrollContainer);
    }
}

/**
 * Builds a compact inline formatting bar (`Bold`, `Italic`, `Code`, `Link`) without stealing focus.
 * @param {Document} documentObject DOM document factory.
 * @param {(formatKind: "bold" | "code" | "italic" | "link") => void} onFormat Action handler.
 * @returns {HTMLDivElement}
 */
export function createFormattingToolbar(documentObject, onFormat) {
    const bar = documentObject.createElement("div");
    bar.className = "format-toolbar";
    bar.setAttribute("role", "toolbar");
    bar.setAttribute("aria-label", "Inline formatting");

    for (const action of TOOLBAR_ACTIONS) {
        const button = documentObject.createElement("button");
        button.type = "button";
        button.className = "btn btn-xs btn-subtle";
        button.textContent = action.label;
        button.title = action.title;
        button.addEventListener("mousedown", (event) => {
            event.preventDefault();
        });
        button.addEventListener("click", () => {
            onFormat(action.formatKind);
        });
        bar.appendChild(button);
    }
    return bar;
}

/**
 * Returns the Sentence-case display label for a building block directive.
 * @param {NomBlock} block Building block AST node.
 * @returns {string}
 */
export function formatBlockTypeLabel(block) {
    if (block.directive === "code") {
        const language = getBlockFieldString(block, "language", "").trim();
        return language.length > 0 ? `Code (${language})` : "Code";
    }
    if (block.directive === "heading") {
        const level = getBlockFieldInt(block, "level", 2);
        if (
            Number.isSafeInteger(level) &&
            level >= MIN_HEADING_LEVEL &&
            level <= MAX_HEADING_LEVEL
        ) {
            return `Heading (H${level})`;
        }
        return "Heading";
    }
    return BLOCK_TYPE_LABELS.get(block.directive) ?? formatDirectiveLabel(block.directive);
}

/**
 * Renders the right-hand block outline list allowing quick jump-to-block navigation.
 * @param {HTMLElement} container Outline list container.
 * @param {Array<NomBlock>} blocks Active document blocks.
 * @param {string | null} highlightedBlockId Active or highlighted block ID.
 * @param {(blockId: string) => void} onSelectBlock Selection callback.
 * @param {Map<string, string | null> | null} [headingNumbers] Optional precomputed document-order heading labels.
 */
export function renderBlockOutline(
    container,
    blocks,
    highlightedBlockId,
    onSelectBlock,
    headingNumbers = null
) {
    const documentObject = container.ownerDocument;
    if (!Array.isArray(blocks) || blocks.length === 0) {
        const empty = documentObject.createElement("p");
        empty.className = "muted-note";
        empty.textContent = "No building blocks yet.";
        container.replaceChildren(empty);
        return;
    }

    const resolvedHeadingNumbers =
        headingNumbers instanceof Map ? headingNumbers : computeHeadingNumbers(blocks);
    const fragment = documentObject.createDocumentFragment();
    for (const block of blocks) {
        fragment.appendChild(
            buildOutlineItem(
                documentObject,
                block,
                highlightedBlockId,
                resolvedHeadingNumbers.get(block.id) ?? null,
                onSelectBlock
            )
        );
    }
    container.replaceChildren(fragment);
}

/**
 * Renders flat search results into `container` for the Search sidebar tab.
 * @param {HTMLElement} container List container element.
 * @param {Array<EntitySummary>} entities Indexed entity summaries.
 * @param {string | null} activeEntityId Currently selected entity ID.
 * @param {(entityId: string, openInNewTab: boolean) => void} onSelectEntity Click handler.
 */
export function renderEntityList(container, entities, activeEntityId, onSelectEntity) {
    const documentObject = container.ownerDocument;
    if (entities.length === 0) {
        const empty = documentObject.createElement("p");
        empty.className = "muted-note";
        empty.textContent = "No matching entities.";
        container.replaceChildren(empty);
        return;
    }

    const fragment = documentObject.createDocumentFragment();
    for (const summary of entities) {
        fragment.appendChild(
            buildEntityListItem(documentObject, summary, activeEntityId, onSelectEntity)
        );
    }
    container.replaceChildren(fragment);
}

/**
 * Renders matching entities inside the floating Quick Switcher dialog.
 * @param {HTMLElement} container Quick switcher results container.
 * @param {Array<EntitySummary>} candidates Filtered entity summaries.
 * @param {number} selectedIndex Highlighted candidate index.
 * @param {(entityId: string, openInNewTab: boolean) => void} onSelect Selection callback.
 */
export function renderQuickSwitcherList(container, candidates, selectedIndex, onSelect) {
    const documentObject = container.ownerDocument;
    if (!Array.isArray(candidates) || candidates.length === 0) {
        const empty = documentObject.createElement("p");
        empty.className = "muted-note quick-switcher-empty";
        empty.textContent = "No matching files.";
        container.replaceChildren(empty);
        return;
    }

    const fragment = documentObject.createDocumentFragment();
    candidates.forEach((summary, index) => {
        const button = documentObject.createElement("button");
        button.type = "button";
        button.className =
            index === selectedIndex
                ? "quick-switcher-item quick-switcher-item-active"
                : "quick-switcher-item";
        button.setAttribute("role", "option");
        button.setAttribute("aria-selected", String(index === selectedIndex));

        const topRow = documentObject.createElement("div");
        topRow.className = "quick-switcher-item-top";

        const titleSpan = documentObject.createElement("span");
        titleSpan.className = "quick-switcher-title";
        titleSpan.textContent = summary.titlePlain || summary.id;
        topRow.appendChild(titleSpan);

        const badgeText = resolveEntityDirectiveBadge(summary.directive);
        if (badgeText !== null) {
            const badge = documentObject.createElement("span");
            badge.className = "tree-kind-badge";
            badge.textContent = badgeText;
            topRow.appendChild(badge);
        }
        button.appendChild(topRow);

        const pathSpan = documentObject.createElement("span");
        pathSpan.className = "quick-switcher-path";
        pathSpan.textContent = summary.relativePath;
        button.appendChild(pathSpan);

        button.addEventListener("click", (event) => {
            onSelect(summary.id, Boolean(event.ctrlKey || event.metaKey));
        });
        fragment.appendChild(button);
    });
    container.replaceChildren(fragment);
}

/**
 * Renders an Obsidian-style hierarchical folder/file tree with delegated interaction listeners and
 * an `O(1)` active-row update fast path when only the active selection changes.
 * @param {HTMLElement} container File tree container element.
 * @param {VaultTreeRoot} tree Root vault file tree.
 * @param {{ activeEntityId: string | null, activeInvalidNomPath?: string | null, activeVaultFilePath?: string | null, collapsedFolders: Set<string>, renamingFilePath?: string | null, renamingFolderPath?: string | null }} viewState Tree visual state.
 * @param {{ onCancelFolderRename?: () => void, onCancelRename?: () => void, onCommitFolderRename?: (folderPath: string, nextFolderName: string, options?: { fromBlur?: boolean }) => void, onCommitRename?: (relativePath: string, nextDisplayName: string, options?: { fromBlur?: boolean }) => void, onSelectEntity: (entityId: string, openInNewTab: boolean) => void, onSelectVaultFile?: (relativePath: string, openInNewTab: boolean) => void, onStartFileDrag?: (event: PointerEvent, itemElement: HTMLElement, fileDescriptor: { displayName: string, relativePath: string }) => void, onStartFolderRename?: (folderPath: string) => void, onStartRename?: (relativePath: string) => void, onToggleFolder: (folderPath: string) => void, shouldSuppressClick?: () => boolean }} callbacks Interaction callbacks.
 */
export function renderVaultFileTree(container, tree, viewState, callbacks) {
    const cache = acquireVaultTreeCache(container, callbacks);
    const documentObject = container.ownerDocument;
    const hasEntries = (tree.folders?.length ?? 0) > 0 || (tree.files?.length ?? 0) > 0;
    if (!hasEntries) {
        resetVaultTreeCacheStructure(cache);
        const empty = documentObject.createElement("p");
        empty.className = "muted-note tree-empty-note";
        empty.textContent = "No files in this vault yet.";
        container.replaceChildren(empty);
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
        container.childNodes.length > 0;
    if (structureUnchanged) {
        syncVaultTreeActiveRow(cache, viewState);
        return;
    }

    cache.entityRowsById.clear();
    cache.fileRowsByPath.clear();
    cache.activeElement = null;
    const fragment = documentObject.createDocumentFragment();
    appendTreeChildren(documentObject, fragment, tree, viewState, callbacks, cache);
    container.replaceChildren(fragment);

    cache.treeRef = tree;
    cache.collapsedKey = collapsedKey;
    cache.renamingFilePath = renamingFilePath;
    cache.renamingFolderPath = renamingFolderPath;
    syncVaultTreeActiveRow(cache, viewState);
}

/**
 * Appends folder branches and file leaves for one tree node into `targetContainer`.
 * @param {Document} documentObject DOM document factory.
 * @param {Node} targetContainer Destination DOM node or fragment.
 * @param {VaultTreeRoot | VaultTreeFolder} treeNode Current folder or root node.
 * @param {{ activeEntityId: string | null, activeInvalidNomPath?: string | null, activeVaultFilePath?: string | null, collapsedFolders: Set<string>, renamingFilePath?: string | null, renamingFolderPath?: string | null }} viewState Tree visual state.
 * @param {{ onCancelFolderRename?: () => void, onCancelRename?: () => void, onCommitFolderRename?: (folderPath: string, nextFolderName: string, options?: { fromBlur?: boolean }) => void, onCommitRename?: (relativePath: string, nextDisplayName: string, options?: { fromBlur?: boolean }) => void, onSelectEntity: (entityId: string, openInNewTab: boolean) => void, onSelectVaultFile?: (relativePath: string, openInNewTab: boolean) => void, onStartFileDrag?: (event: PointerEvent, itemElement: HTMLElement, fileDescriptor: { displayName: string, relativePath: string }) => void, onStartFolderRename?: (folderPath: string) => void, onStartRename?: (relativePath: string) => void, onToggleFolder: (folderPath: string) => void, shouldSuppressClick?: () => boolean }} callbacks Interaction callbacks.
 * @param {VaultFileTreeDomCache} cache Tree DOM cache indexing rendered leaf rows for O(1) active updates.
 */
function appendTreeChildren(
    documentObject,
    targetContainer,
    treeNode,
    viewState,
    callbacks,
    cache
) {
    for (const folder of treeNode.folders ?? []) {
        targetContainer.appendChild(
            buildTreeFolderElement(documentObject, folder, viewState, callbacks, cache)
        );
    }
    for (const entry of treeNode.files ?? []) {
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
}

/**
 * Builds one flat search result button element.
 * @param {Document} documentObject DOM document factory.
 * @param {EntitySummary} summary Indexed entity summary.
 * @param {string | null} activeEntityId Selected entity ID.
 * @param {(entityId: string, openInNewTab: boolean) => void} onSelectEntity Click handler.
 * @returns {HTMLButtonElement}
 */
function buildEntityListItem(documentObject, summary, activeEntityId, onSelectEntity) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = summary.id === activeEntityId ? "doc-item doc-item-active" : "doc-item";
    button.setAttribute("data-entity-id", summary.id);

    const headerRow = documentObject.createElement("div");
    headerRow.className = "doc-item-header";

    const title = documentObject.createElement("span");
    title.className = "doc-item-title";
    title.textContent = summary.titlePlain || summary.id;
    headerRow.appendChild(title);

    const badgeText = resolveEntityDirectiveBadge(summary.directive);
    if (badgeText !== null) {
        const badge = documentObject.createElement("span");
        badge.className = "tree-kind-badge";
        badge.textContent = badgeText;
        headerRow.appendChild(badge);
    }
    button.appendChild(headerRow);

    const pathLine = documentObject.createElement("div");
    pathLine.className = "doc-item-path";
    pathLine.textContent = summary.relativePath;
    button.appendChild(pathLine);

    const tags = getEntityTags(summary.fields);
    if (tags.length > 0) {
        const tagLine = documentObject.createElement("div");
        tagLine.className = "doc-item-tags";
        tagLine.textContent = tags.map((tag) => `#${tag}`).join(" ");
        button.appendChild(tagLine);
    }

    button.addEventListener("click", (event) =>
        onSelectEntity(summary.id, Boolean(event.ctrlKey || event.metaKey))
    );
    return button;
}

/**
 * Builds the primary label stack (level, optional number, and plain text) for a heading outline row.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Heading block AST node.
 * @param {string | null} headingNumber Computed hierarchical heading label or `null`.
 * @returns {HTMLSpanElement}
 */
function buildHeadingOutlineContent(documentObject, block, headingNumber) {
    const content = documentObject.createElement("span");
    content.className = "outline-item-heading-content";

    const typeSpan = documentObject.createElement("span");
    typeSpan.className = "outline-item-type";
    typeSpan.textContent = formatBlockTypeLabel(block);
    content.appendChild(typeSpan);

    const textSpan = documentObject.createElement("span");
    textSpan.className = "outline-item-heading-text";
    if (headingNumber !== null) {
        const numberSpan = documentObject.createElement("span");
        numberSpan.className = "outline-item-number";
        numberSpan.textContent = headingNumber;
        textSpan.appendChild(numberSpan);
    }
    const plainText = inlineToPlainText(getBlockFieldString(block, "text", "")).trim();
    const labelSpan = documentObject.createElement("span");
    labelSpan.textContent = plainText.length > 0 ? plainText : "Untitled heading";
    textSpan.appendChild(labelSpan);
    content.appendChild(textSpan);
    return content;
}

/**
 * Builds one outline jump button for a building block, including level, optional number, and plain text for headings.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Building block AST node.
 * @param {string | null} highlightedBlockId Active or highlighted block ID.
 * @param {string | null} headingNumber Computed hierarchical heading label or `null`.
 * @param {(blockId: string) => void} onSelectBlock Selection callback.
 * @returns {HTMLButtonElement}
 */
function buildOutlineItem(
    documentObject,
    block,
    highlightedBlockId,
    headingNumber,
    onSelectBlock
) {
    const button = documentObject.createElement("button");
    button.type = "button";
    const isHighlighted = block.id === highlightedBlockId;
    const classNames = ["outline-item"];
    if (isHighlighted) {
        classNames.push("outline-item-active");
    }
    if (block.directive === "heading") {
        classNames.push("outline-item-heading");
    }
    button.className = classNames.join(" ");
    button.setAttribute("aria-pressed", String(isHighlighted));

    if (block.directive === "heading") {
        button.appendChild(buildHeadingOutlineContent(documentObject, block, headingNumber));
    } else {
        const typeSpan = documentObject.createElement("span");
        typeSpan.className = "outline-item-type";
        typeSpan.textContent = formatBlockTypeLabel(block);
        button.appendChild(typeSpan);
    }

    const idSpan = documentObject.createElement("code");
    idSpan.className = "outline-item-id";
    idSpan.textContent = `:${block.id}`;
    button.appendChild(idSpan);

    button.addEventListener("click", () => onSelectBlock(block.id));
    return button;
}

/**
 * Builds one Obsidian-style file leaf button or inline rename input inside the hierarchical vault tree.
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
 * @param {{ onCancelFolderRename?: () => void, onCancelRename?: () => void, onCommitFolderRename?: (folderPath: string, nextFolderName: string, options?: { fromBlur?: boolean }) => void, onCommitRename?: (relativePath: string, nextDisplayName: string, options?: { fromBlur?: boolean }) => void, onSelectEntity: (entityId: string, openInNewTab: boolean) => void, onSelectVaultFile?: (relativePath: string, openInNewTab: boolean) => void, onStartFileDrag?: (event: PointerEvent, itemElement: HTMLElement, fileDescriptor: { displayName: string, relativePath: string }) => void, onStartFolderRename?: (folderPath: string) => void, onStartRename?: (relativePath: string) => void, onToggleFolder: (folderPath: string) => void, shouldSuppressClick?: () => boolean }} callbacks Interaction callbacks.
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
        appendTreeChildren(documentObject, childrenContainer, folder, viewState, callbacks, cache);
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
            renamingFilePath: null,
            renamingFolderPath: null,
            treeRef: null,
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
        const folderPath = targetButton.getAttribute("data-folder-path");
        if (folderPath !== null) {
            cache.callbacks.onToggleFolder?.(folderPath);
            return;
        }
        if (cache.callbacks.shouldSuppressClick?.()) {
            return;
        }
        const openInNewTab = Boolean(event.ctrlKey || event.metaKey);
        const entityId = targetButton.getAttribute("data-entity-id");
        if (entityId !== null) {
            cache.callbacks.onSelectEntity?.(entityId, openInNewTab);
            return;
        }
        const vaultFilePath = targetButton.getAttribute("data-vault-file-path");
        if (vaultFilePath !== null) {
            cache.callbacks.onSelectVaultFile?.(vaultFilePath, openInNewTab);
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
        const relativePath = targetButton.getAttribute("data-relative-path");
        if (relativePath === null) {
            return;
        }
        const displayName = targetButton.getAttribute("data-display-name") ?? relativePath;
        cache.callbacks.onStartFileDrag?.(event, targetButton, { displayName, relativePath });
    });

    container.addEventListener("keydown", (event) => {
        if (event.key !== "F2") {
            return;
        }
        const targetButton = findTreeActionButton(event.target, container);
        if (targetButton === null) {
            return;
        }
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
    });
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
                (element.getAttribute("data-folder-path") !== null ||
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
    cache.renamingFilePath = null;
    cache.renamingFolderPath = null;
    cache.treeRef = null;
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
 * Renders incoming backlinks into the Backlinks right-panel view.
 * @param {HTMLElement} container List container.
 * @param {Array<BacklinkEntry>} backlinks Incoming backlink DTOs.
 * @param {(targetId: string, blockId: string | null) => void} onNavigateLink Navigation callback.
 */
export function renderBacklinks(container, backlinks, onNavigateLink) {
    const documentObject = container.ownerDocument;
    if (!Array.isArray(backlinks) || backlinks.length === 0) {
        const empty = documentObject.createElement("p");
        empty.className = "muted-note";
        empty.textContent = "No incoming backlinks yet.";
        container.replaceChildren(empty);
        return;
    }

    const fragment = documentObject.createDocumentFragment();
    for (const entry of backlinks) {
        const button = documentObject.createElement("button");
        button.type = "button";
        button.className = "link-card";

        const title = documentObject.createElement("div");
        title.className = "link-card-title";
        title.textContent = entry.sourceTitlePlain || entry.sourceEntityId;
        button.appendChild(title);

        const meta = documentObject.createElement("div");
        meta.className = "link-card-meta";
        const location = entry.sourceBlockPath
            ? `:${entry.sourceBlockPath} · ${entry.sourceField}`
            : entry.sourceField;
        meta.textContent = `${entry.sourceRelativePath} (${location})`;
        button.appendChild(meta);

        const targetBlockId = entry.sourceBlockPath
            ? entry.sourceBlockPath.split(":")[0]
            : null;
        button.addEventListener("click", () =>
            onNavigateLink(entry.sourceEntityId, targetBlockId)
        );
        fragment.appendChild(button);
    }
    container.replaceChildren(fragment);
}

/**
 * Renders outgoing interlinks into the Outgoing links right-panel view.
 * @param {HTMLElement} container List container.
 * @param {Array<OutgoingLinkEntry>} outgoingLinks Outgoing link DTOs.
 * @param {(targetId: string, blockId: string | null) => void} onNavigateLink Navigation callback.
 */
export function renderOutgoingLinks(container, outgoingLinks, onNavigateLink) {
    const documentObject = container.ownerDocument;
    if (!Array.isArray(outgoingLinks) || outgoingLinks.length === 0) {
        const empty = documentObject.createElement("p");
        empty.className = "muted-note";
        empty.textContent = "No outgoing interlinks in this entity.";
        container.replaceChildren(empty);
        return;
    }

    const fragment = documentObject.createDocumentFragment();
    for (const entry of outgoingLinks) {
        const isResolved =
            typeof entry.targetRelativePath === "string" && entry.targetRelativePath.length > 0;
        const button = documentObject.createElement("button");
        button.type = "button";
        button.className = isResolved ? "link-card" : "link-card link-card-broken";

        const title = documentObject.createElement("div");
        title.className = "link-card-title";
        const primaryText = isResolved
            ? entry.targetTitlePlain || entry.targetEntityId
            : `${entry.targetEntityId} (missing)`;
        title.textContent = entry.targetBlockPath
            ? `${primaryText} :${entry.targetBlockPath}`
            : primaryText;
        button.appendChild(title);

        const meta = documentObject.createElement("div");
        meta.className = "link-card-meta";
        const sourceLocation = entry.sourceBlockPath
            ? `:${entry.sourceBlockPath} · ${entry.sourceField}`
            : entry.sourceField;
        meta.textContent = `From ${sourceLocation}`;
        button.appendChild(meta);

        const targetBlockId = entry.targetBlockPath
            ? entry.targetBlockPath.split(":")[0]
            : null;
        button.addEventListener("click", () =>
            onNavigateLink(entry.targetEntityId, targetBlockId)
        );
        fragment.appendChild(button);
    }
    container.replaceChildren(fragment);
}

/**
 * Synchronizes heights for all mounted auto-sizing block textareas inside `container`.
 * @param {HTMLElement | null | undefined} container Ancestor container element.
 */
export function syncAutoSizeTextareas(container) {
    if (
        container === null ||
        container === undefined ||
        typeof container.querySelectorAll !== "function"
    ) {
        return;
    }
    const textareas = container.querySelectorAll(AUTO_TEXTAREA_SELECTOR);
    for (const candidate of textareas) {
        autoSizeTextarea(/** @type {HTMLTextAreaElement} */ (candidate));
    }
}

/**
 * Returns true when `textarea` is focused with a collapsed caret at the end of its value.
 * @param {HTMLTextAreaElement} textarea Target textarea element.
 * @returns {boolean}
 */
function isCaretAtEnd(textarea) {
    if (textarea.ownerDocument?.activeElement !== textarea) {
        return false;
    }
    const value = typeof textarea.value === "string" ? textarea.value : "";
    const selectionStart = textarea.selectionStart;
    const selectionEnd = textarea.selectionEnd;
    return (
        Number.isSafeInteger(selectionStart) &&
        Number.isSafeInteger(selectionEnd) &&
        selectionStart === value.length &&
        selectionEnd === value.length
    );
}

/**
 * Scrolls `scrollContainer` downward by just enough to keep the bottom of a growing textarea in view.
 * @param {HTMLTextAreaElement} textarea Growing textarea element.
 * @param {HTMLElement} scrollContainer Ancestor workspace scroll container.
 */
function keepGrowingTextareaBottomVisible(textarea, scrollContainer) {
    if (
        typeof textarea.getBoundingClientRect !== "function" ||
        typeof scrollContainer.getBoundingClientRect !== "function"
    ) {
        return;
    }
    const textareaRect = textarea.getBoundingClientRect();
    const containerRect = scrollContainer.getBoundingClientRect();
    if (
        !Number.isFinite(textareaRect?.bottom) ||
        !Number.isFinite(textareaRect?.height) ||
        textareaRect.height <= 0 ||
        !Number.isFinite(containerRect?.bottom) ||
        !Number.isFinite(containerRect?.height) ||
        containerRect.height <= 0
    ) {
        return;
    }
    const overflowBottom =
        textareaRect.bottom - (containerRect.bottom - CARET_BOTTOM_MARGIN_PX);
    if (overflowBottom > 0 && Number.isFinite(scrollContainer.scrollTop)) {
        scrollContainer.scrollTop += Math.ceil(overflowBottom);
    }
}

/**
 * Parses a positive CSS pixel length string (for example `"302px"`) into a finite number.
 * @param {unknown} rawLength Candidate inline CSS length value.
 * @returns {number | null}
 */
function parsePixelLength(rawLength) {
    if (typeof rawLength !== "string" || !rawLength.endsWith("px")) {
        return null;
    }
    const parsed = Number.parseFloat(rawLength);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Resolves a short uppercase tree/list badge for non-default entity directives.
 * @param {string} directive Entity directive name.
 * @returns {string | null}
 */
function resolveEntityDirectiveBadge(directive) {
    if (directive === "document") {
        return null;
    }
    if (directive === "template") {
        return "TPL";
    }
    const normalized = String(directive ?? "").trim();
    return normalized.length > 0 ? normalized.toUpperCase().slice(0, 10) : null;
}

/**
 * Computes the combined top and bottom border pixels included in a border-box textarea height.
 * @param {HTMLTextAreaElement} textarea Target textarea element.
 * @returns {number}
 */
function resolveVerticalBorderWidth(textarea) {
    const defaultView = textarea.ownerDocument?.defaultView;
    if (typeof defaultView?.getComputedStyle !== "function") {
        return DEFAULT_TEXTAREA_BORDER_PX;
    }
    const computedStyle = defaultView.getComputedStyle(textarea);
    if (computedStyle === null || computedStyle === undefined) {
        return DEFAULT_TEXTAREA_BORDER_PX;
    }
    if (computedStyle.boxSizing && computedStyle.boxSizing !== "border-box") {
        return 0;
    }
    const borderTop = Number.parseFloat(computedStyle.borderTopWidth);
    const borderBottom = Number.parseFloat(computedStyle.borderBottomWidth);
    if (!Number.isFinite(borderTop) || !Number.isFinite(borderBottom)) {
        return DEFAULT_TEXTAREA_BORDER_PX;
    }
    return Math.ceil(borderTop + borderBottom);
}

/**
 * Restores a previously recorded `scrollTop` offset when collapsing height shifted the scroll container.
 * @param {HTMLElement | null} scrollContainer Ancestor scroll container.
 * @param {number | null} savedScrollTop Previously recorded vertical scroll offset.
 */
function restoreScrollTop(scrollContainer, savedScrollTop) {
    if (
        scrollContainer !== null &&
        savedScrollTop !== null &&
        scrollContainer.scrollTop !== savedScrollTop
    ) {
        scrollContainer.scrollTop = savedScrollTop;
    }
}
