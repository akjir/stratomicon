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

export const BLOCK_TYPE_LABELS = new Map([
    ["callout", "Callout"],
    ["checklist", "Checklist"],
    ["custom", "Custom block"],
    ["heading", "Heading"],
    ["properties", "Properties"],
    ["query", "SQLite query"],
    ["text", "Text"],
]);

/**
 * @typedef {import("./workspace_model.js").VaultTreeFolder} VaultTreeFolder
 * @typedef {import("./workspace_model.js").VaultTreeRoot} VaultTreeRoot
 */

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

    const nextHeight = Math.max(
        Math.ceil(measuredScrollHeight + verticalBorderWidth),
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
 * Formats human-readable filter summary chips for a `query` building block.
 * @param {NomQueryBlock} block Query block DTO.
 * @returns {Array<string>}
 */
export function describeQueryFilterPills(block) {
    const parts = [];
    if (block.filterKind) {
        parts.push(`Kind: ${block.filterKind}`);
    }
    if (block.filterTemplate) {
        parts.push(`Template: ${block.filterTemplate}`);
    }
    if (block.filterTag) {
        parts.push(`Tag: #${block.filterTag}`);
    }
    if (block.filterPropertyKey && block.filterPropertyValue) {
        parts.push(`${block.filterPropertyKey} = ${block.filterPropertyValue}`);
    }
    const limit = Number.isFinite(block.limit) ? block.limit : 50;
    parts.push(`Limit: ${limit}`);
    return parts;
}

/**
 * Returns the Sentence-case display label for a building block type.
 * @param {NomBlock} block Building block DTO.
 * @returns {string}
 */
export function formatBlockTypeLabel(block) {
    if (block.type === "heading") {
        const level = Number(block.level);
        if (
            Number.isSafeInteger(level) &&
            level >= MIN_HEADING_LEVEL &&
            level <= MAX_HEADING_LEVEL
        ) {
            return `Heading (H${level})`;
        }
        return "Heading";
    }
    if (block.type === "custom") {
        return `Custom (${block.blockType})`;
    }
    return BLOCK_TYPE_LABELS.get(block.type) ?? block.type;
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
 * @param {Array<DocumentSummary>} documents Indexed document summaries.
 * @param {string | null} activeDocumentId Currently selected document ID.
 * @param {(documentId: string, openInNewTab: boolean) => void} onSelectDocument Click handler.
 */
export function renderDocumentList(container, documents, activeDocumentId, onSelectDocument) {
    const documentObject = container.ownerDocument;
    if (documents.length === 0) {
        const empty = documentObject.createElement("p");
        empty.className = "muted-note";
        empty.textContent = "No matching documents.";
        container.replaceChildren(empty);
        return;
    }

    const fragment = documentObject.createDocumentFragment();
    for (const summary of documents) {
        fragment.appendChild(
            buildDocumentListItem(documentObject, summary, activeDocumentId, onSelectDocument)
        );
    }
    container.replaceChildren(fragment);
}

/**
 * Renders matching documents inside the floating Quick Switcher dialog.
 * @param {HTMLElement} container Quick switcher results container.
 * @param {Array<DocumentSummary>} candidates Filtered document summaries.
 * @param {number} selectedIndex Highlighted candidate index.
 * @param {(documentId: string, openInNewTab: boolean) => void} onSelect Selection callback.
 */
export function renderQuickSwitcherList(container, candidates, selectedIndex, onSelect) {
    const documentObject = container.ownerDocument;
    if (!Array.isArray(candidates) || candidates.length === 0) {
        const empty = documentObject.createElement("p");
        empty.className = "muted-note quick-switcher-empty";
        empty.textContent = "No matching documents.";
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

        if (summary.kind === "template") {
            const badge = documentObject.createElement("span");
            badge.className = "tree-kind-badge";
            badge.textContent = "TPL";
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
 * Renders an Obsidian-style hierarchical folder/file tree with collapsible folders, drag targets, and inline rename.
 * @param {HTMLElement} container File tree container element.
 * @param {VaultTreeRoot} tree Root vault file tree.
 * @param {{ activeDocumentId: string | null, activeInvalidNomPath?: string | null, activeVaultFilePath?: string | null, collapsedFolders: Set<string>, renamingFilePath?: string | null, renamingFolderPath?: string | null }} viewState Tree visual state.
 * @param {{ onCancelFolderRename?: () => void, onCancelRename?: () => void, onCommitFolderRename?: (folderPath: string, nextFolderName: string, options?: { fromBlur?: boolean }) => void, onCommitRename?: (relativePath: string, nextDisplayName: string, options?: { fromBlur?: boolean }) => void, onSelectDocument: (documentId: string, openInNewTab: boolean) => void, onSelectVaultFile?: (relativePath: string, openInNewTab: boolean) => void, onStartFileDrag?: (event: PointerEvent, itemElement: HTMLElement, fileDescriptor: { displayName: string, relativePath: string }) => void, onStartFolderRename?: (folderPath: string) => void, onStartRename?: (relativePath: string) => void, onToggleFolder: (folderPath: string) => void, shouldSuppressClick?: () => boolean }} callbacks Interaction callbacks.
 */
export function renderVaultFileTree(container, tree, viewState, callbacks) {
    const documentObject = container.ownerDocument;
    const hasEntries = (tree.folders?.length ?? 0) > 0 || (tree.files?.length ?? 0) > 0;
    if (!hasEntries) {
        const empty = documentObject.createElement("p");
        empty.className = "muted-note tree-empty-note";
        empty.textContent = "No documents in this vault yet.";
        container.replaceChildren(empty);
        return;
    }

    const fragment = documentObject.createDocumentFragment();
    appendTreeChildren(documentObject, fragment, tree, viewState, callbacks);
    container.replaceChildren(fragment);
}

/**
 * Appends folder branches and file leaves for one tree node into `targetContainer`.
 * @param {Document} documentObject DOM document factory.
 * @param {Node} targetContainer Destination DOM node or fragment.
 * @param {VaultTreeRoot | VaultTreeFolder} treeNode Current folder or root node.
 * @param {{ activeDocumentId: string | null, activeVaultFilePath?: string | null, collapsedFolders: Set<string>, renamingFilePath?: string | null, renamingFolderPath?: string | null }} viewState Tree visual state.
 * @param {{ onCancelFolderRename?: () => void, onCancelRename?: () => void, onCommitFolderRename?: (folderPath: string, nextFolderName: string, options?: { fromBlur?: boolean }) => void, onCommitRename?: (relativePath: string, nextDisplayName: string, options?: { fromBlur?: boolean }) => void, onSelectDocument: (documentId: string, openInNewTab: boolean) => void, onSelectVaultFile?: (relativePath: string, openInNewTab: boolean) => void, onStartFileDrag?: (event: PointerEvent, itemElement: HTMLElement, fileDescriptor: { displayName: string, relativePath: string }) => void, onStartFolderRename?: (folderPath: string) => void, onStartRename?: (relativePath: string) => void, onToggleFolder: (folderPath: string) => void, shouldSuppressClick?: () => boolean }} callbacks Interaction callbacks.
 */
function appendTreeChildren(documentObject, targetContainer, treeNode, viewState, callbacks) {
    for (const folder of treeNode.folders ?? []) {
        targetContainer.appendChild(
            buildTreeFolderElement(documentObject, folder, viewState, callbacks)
        );
    }
    for (const entry of treeNode.files ?? []) {
        if ("isVaultFile" in entry && entry.isVaultFile) {
            targetContainer.appendChild(
                buildTreeVaultFileElement(documentObject, entry, viewState, callbacks)
            );
            continue;
        }
        targetContainer.appendChild(
            buildTreeFileElement(
                documentObject,
                /** @type {DocumentSummary} */ (entry),
                viewState,
                callbacks
            )
        );
    }
}

/**
 * Builds one flat search result button element.
 * @param {Document} documentObject DOM document factory.
 * @param {DocumentSummary} summary Indexed document summary.
 * @param {string | null} activeDocumentId Selected document ID.
 * @param {(documentId: string, openInNewTab: boolean) => void} onSelectDocument Click handler.
 * @returns {HTMLButtonElement}
 */
function buildDocumentListItem(documentObject, summary, activeDocumentId, onSelectDocument) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className =
        summary.id === activeDocumentId ? "doc-item doc-item-active" : "doc-item";
    button.setAttribute("data-doc-id", summary.id);

    const headerRow = documentObject.createElement("div");
    headerRow.className = "doc-item-header";

    const title = documentObject.createElement("span");
    title.className = "doc-item-title";
    title.textContent = summary.titlePlain || summary.id;
    headerRow.appendChild(title);

    if (summary.kind === "template") {
        const badge = documentObject.createElement("span");
        badge.className = "tree-kind-badge";
        badge.textContent = "TPL";
        headerRow.appendChild(badge);
    }
    button.appendChild(headerRow);

    const pathLine = documentObject.createElement("div");
    pathLine.className = "doc-item-path";
    pathLine.textContent = summary.relativePath;
    button.appendChild(pathLine);

    if (Array.isArray(summary.tags) && summary.tags.length > 0) {
        const tagLine = documentObject.createElement("div");
        tagLine.className = "doc-item-tags";
        tagLine.textContent = summary.tags.map((tag) => `#${tag}`).join(" ");
        button.appendChild(tagLine);
    }

    button.addEventListener("click", (event) =>
        onSelectDocument(summary.id, Boolean(event.ctrlKey || event.metaKey))
    );
    return button;
}

/**
 * Builds the primary label stack (level, optional number, and plain text) for a heading outline row.
 * @param {Document} documentObject DOM document factory.
 * @param {NomHeadingBlock} block Heading block DTO.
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
    const plainText = inlineToPlainText(block.text ?? "").trim();
    const labelSpan = documentObject.createElement("span");
    labelSpan.textContent = plainText.length > 0 ? plainText : "Untitled heading";
    textSpan.appendChild(labelSpan);
    content.appendChild(textSpan);
    return content;
}

/**
 * Builds one outline jump button for a building block, including level, optional number, and plain text for headings.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Building block DTO.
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
    if (block.type === "heading") {
        classNames.push("outline-item-heading");
    }
    button.className = classNames.join(" ");
    button.setAttribute("aria-pressed", String(isHighlighted));

    if (block.type === "heading") {
        button.appendChild(buildHeadingOutlineContent(documentObject, block, headingNumber));
    } else {
        const typeSpan = documentObject.createElement("span");
        typeSpan.className = "outline-item-type";
        typeSpan.textContent = formatBlockTypeLabel(block);
        button.appendChild(typeSpan);
    }

    const idSpan = documentObject.createElement("code");
    idSpan.className = "outline-item-id";
    idSpan.textContent = `#${block.id}`;
    button.appendChild(idSpan);

    button.addEventListener("click", () => onSelectBlock(block.id));
    return button;
}

/**
 * Builds one Obsidian-style file leaf button or inline rename input inside the hierarchical vault tree.
 * @param {Document} documentObject DOM document factory.
 * @param {DocumentSummary} summary Indexed document summary.
 * @param {{ activeDocumentId: string | null, renamingFilePath?: string | null }} viewState Tree visual state.
 * @param {{ onCancelRename?: () => void, onCommitRename?: (relativePath: string, nextDisplayName: string, options?: { fromBlur?: boolean }) => void, onSelectDocument: (documentId: string, openInNewTab: boolean) => void, onStartFileDrag?: (event: PointerEvent, itemElement: HTMLElement, fileDescriptor: { displayName: string, relativePath: string }) => void, onStartRename?: (relativePath: string) => void, shouldSuppressClick?: () => boolean }} callbacks Interaction callbacks.
 * @returns {HTMLButtonElement | HTMLDivElement}
 */
function buildTreeFileElement(documentObject, summary, viewState, callbacks) {
    const displayName = summary.titlePlain || summary.id;
    const isActive = summary.id === viewState.activeDocumentId;
    if (viewState.renamingFilePath === summary.relativePath) {
        return buildTreeInlineRenameRow(
            documentObject,
            {
                badgeClassName: summary.kind === "template" ? "tree-kind-badge" : null,
                badgeText: summary.kind === "template" ? "TPL" : null,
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
    button.setAttribute("data-doc-id", summary.id);
    button.setAttribute("data-relative-path", summary.relativePath);
    button.title = summary.relativePath;

    const label = documentObject.createElement("span");
    label.className = "tree-file-label";
    label.textContent = displayName;
    button.appendChild(label);

    if (summary.kind === "template") {
        const badge = documentObject.createElement("span");
        badge.className = "tree-kind-badge";
        badge.textContent = "TPL";
        button.appendChild(badge);
    }

    attachTreeFileDragAndKeyListeners(
        button,
        { displayName, relativePath: summary.relativePath },
        callbacks
    );
    button.addEventListener("click", (event) => {
        if (callbacks.shouldSuppressClick?.()) {
            return;
        }
        callbacks.onSelectDocument(summary.id, Boolean(event.ctrlKey || event.metaKey));
    });
    button.addEventListener("auxclick", (event) => {
        if (event.button === 1) {
            event.preventDefault();
            callbacks.onSelectDocument(summary.id, true);
        }
    });
    return button;
}

/**
 * Builds one collapsible folder branch containing its disclosure header (or inline rename input) and indented children.
 * @param {Document} documentObject DOM document factory.
 * @param {VaultTreeFolder} folder Folder tree node.
 * @param {{ activeDocumentId: string | null, activeVaultFilePath?: string | null, collapsedFolders: Set<string>, renamingFilePath?: string | null, renamingFolderPath?: string | null }} viewState Tree visual state.
 * @param {{ onCancelFolderRename?: () => void, onCancelRename?: () => void, onCommitFolderRename?: (folderPath: string, nextFolderName: string, options?: { fromBlur?: boolean }) => void, onCommitRename?: (relativePath: string, nextDisplayName: string, options?: { fromBlur?: boolean }) => void, onSelectDocument: (documentId: string, openInNewTab: boolean) => void, onSelectVaultFile?: (relativePath: string, openInNewTab: boolean) => void, onStartFileDrag?: (event: PointerEvent, itemElement: HTMLElement, fileDescriptor: { displayName: string, relativePath: string }) => void, onStartFolderRename?: (folderPath: string) => void, onStartRename?: (relativePath: string) => void, onToggleFolder: (folderPath: string) => void, shouldSuppressClick?: () => boolean }} callbacks Interaction callbacks.
 * @returns {HTMLDivElement}
 */
function buildTreeFolderElement(documentObject, folder, viewState, callbacks) {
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

        toggleButton.addEventListener("click", () => callbacks.onToggleFolder(folder.path));
        toggleButton.addEventListener("keydown", (event) => {
            if (event.key === "F2") {
                event.preventDefault();
                event.stopPropagation();
                callbacks.onStartFolderRename?.(folder.path);
            }
        });
        wrapper.appendChild(toggleButton);
    }

    if (!isCollapsed) {
        const childrenContainer = documentObject.createElement("div");
        childrenContainer.className = "tree-folder-children";
        childrenContainer.setAttribute("role", "group");
        appendTreeChildren(documentObject, childrenContainer, folder, viewState, callbacks);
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
 * @param {{ onCancelRename?: () => void, onCommitRename?: (relativePath: string, nextDisplayName: string, options?: { fromBlur?: boolean }) => void, onSelectVaultFile?: (relativePath: string, openInNewTab: boolean) => void, onStartFileDrag?: (event: PointerEvent, itemElement: HTMLElement, fileDescriptor: { displayName: string, relativePath: string }) => void, onStartRename?: (relativePath: string) => void, shouldSuppressClick?: () => boolean }} callbacks Interaction callbacks.
 * @returns {HTMLButtonElement | HTMLDivElement}
 */
function buildTreeVaultFileElement(documentObject, fileEntry, viewState, callbacks) {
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

    attachTreeFileDragAndKeyListeners(
        button,
        { displayName, relativePath: fileEntry.relativePath },
        callbacks
    );
    button.addEventListener("click", (event) => {
        if (callbacks.shouldSuppressClick?.()) {
            return;
        }
        if (typeof callbacks.onSelectVaultFile === "function") {
            callbacks.onSelectVaultFile(fileEntry.relativePath, Boolean(event.ctrlKey || event.metaKey));
        }
    });
    button.addEventListener("auxclick", (event) => {
        if (event.button === 1 && typeof callbacks.onSelectVaultFile === "function") {
            event.preventDefault();
            callbacks.onSelectVaultFile(fileEntry.relativePath, true);
        }
    });
    return button;
}

/**
 * Wires pointer drag initiation and `F2` rename shortcut listeners onto one file tree leaf button.
 * @param {HTMLButtonElement} button File tree leaf element.
 * @param {{ displayName: string, relativePath: string }} fileDescriptor Drag and rename metadata.
 * @param {{ onStartFileDrag?: (event: PointerEvent, itemElement: HTMLElement, fileDescriptor: { displayName: string, relativePath: string }) => void, onStartRename?: (relativePath: string) => void }} callbacks Interaction callbacks.
 */
function attachTreeFileDragAndKeyListeners(button, fileDescriptor, callbacks) {
    button.addEventListener("pointerdown", (event) => {
        if (Number.isFinite(event.button) && event.button !== 0) {
            return;
        }
        callbacks.onStartFileDrag?.(event, button, fileDescriptor);
    });
    button.addEventListener("keydown", (event) => {
        if (event.key === "F2") {
            event.preventDefault();
            event.stopPropagation();
            callbacks.onStartRename?.(fileDescriptor.relativePath);
        }
    });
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
        title.textContent = entry.sourceTitlePlain || entry.sourceDocumentId;
        button.appendChild(title);

        const meta = documentObject.createElement("div");
        meta.className = "link-card-meta";
        const location = entry.sourceBlockId
            ? `${entry.sourceBlockId} · ${entry.sourceField}`
            : entry.sourceField;
        meta.textContent = `${entry.sourceRelativePath} (${location})`;
        button.appendChild(meta);

        button.addEventListener("click", () =>
            onNavigateLink(entry.sourceDocumentId, entry.sourceBlockId ?? null)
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
        empty.textContent = "No outgoing interlinks in this document.";
        container.replaceChildren(empty);
        return;
    }

    const fragment = documentObject.createDocumentFragment();
    for (const entry of outgoingLinks) {
        const button = documentObject.createElement("button");
        button.type = "button";
        button.className = entry.resolved ? "link-card" : "link-card link-card-broken";

        const title = documentObject.createElement("div");
        title.className = "link-card-title";
        const primaryText = entry.resolved
            ? entry.targetTitlePlain || entry.targetDocumentId
            : `${entry.targetDocumentId} (missing)`;
        title.textContent = entry.targetBlockId
            ? `${primaryText} #${entry.targetBlockId}`
            : primaryText;
        button.appendChild(title);

        const meta = documentObject.createElement("div");
        meta.className = "link-card-meta";
        const sourceLocation = entry.sourceBlockId
            ? `${entry.sourceBlockId} · ${entry.sourceField}`
            : entry.sourceField;
        meta.textContent = `From ${sourceLocation}`;
        button.appendChild(meta);

        button.addEventListener("click", () =>
            onNavigateLink(entry.targetDocumentId, entry.targetBlockId ?? null)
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
