// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM inspector panel renderers (outline, backlinks, outgoing links, search results),
 * inline formatting toolbar builder, and auto-sizing textarea helpers for `app-docs`.
 */

import { resolveEntityDirectiveBadge } from "./block_ui_helpers.js";
import {
    MAX_HEADING_LEVEL,
    MIN_HEADING_LEVEL,
    computeHeadingNumbers,
} from "./editor_model.js";
import { inlineToPlainText } from "./inline.js";
import {
    formatNamespacedDirectiveLabel,
    getBlockFieldInt,
    getBlockFieldString,
    getEntityAliases,
    getEntityTags,
} from "./nom_ast_helpers.js";
import { preservePanelScrollPosition } from "./panel_dom.js";

export const BLOCK_TYPE_LABELS = new Map([
    ["callout", "Callout"],
    ["code", "Code"],
    ["divider", "Divider"],
    ["heading", "Heading"],
    ["list", "List"],
    ["properties", "Properties"],
    ["text", "Text"],
]);

const AUTO_TEXTAREA_SELECTOR = ".block-auto-textarea";
const CARET_BOTTOM_MARGIN_PX = 16;
const DEFAULT_TEXTAREA_BORDER_PX = 2;
const MIN_TEXTAREA_HEIGHT_PX = 72;
/**
 * @type {WeakMap<HTMLElement, {
 *   callbackRef: { current: (blockId: string) => void },
 *   highlightedBlockId: string | null,
 *   itemByBlockId: Map<string, HTMLButtonElement>,
 *   signature: string,
 * }>}
 */
const OUTLINE_CACHE = new WeakMap();
/** @type {Array<{ formatKind: "bold" | "code" | "highlight" | "italic" | "link" | "strikethrough", label: string, title: string }>} */
const TOOLBAR_ACTIONS = [
    { formatKind: "bold", label: "Bold", title: "Bold (Ctrl+B)" },
    { formatKind: "italic", label: "Italic", title: "Italic (Ctrl+I)" },
    { formatKind: "strikethrough", label: "Strikethrough", title: "Strikethrough (Ctrl+Shift+X)" },
    { formatKind: "highlight", label: "Highlight", title: "Highlight (Ctrl+Shift+H)" },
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
 * Builds a compact inline formatting bar (`Bold`, `Italic`, `Strikethrough`, `Highlight`, `Code`, `Link`) without stealing focus.
 * @param {Document} documentObject DOM document factory.
 * @param {(formatKind: "bold" | "code" | "highlight" | "italic" | "link" | "strikethrough") => void} onFormat Action handler.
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
        button.className = "btn btn-xs";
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
export function formatBlockTypeLabel(block, blockRule = null) {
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
    return (
        BLOCK_TYPE_LABELS.get(block.directive) ??
        formatNamespacedDirectiveLabel(block.directive, blockRule?.namespace ?? null, false)
    );
}

/**
 * Renders incoming backlinks into the Backlinks right-panel view.
 * @param {HTMLElement} container List container.
 * @param {Array<BacklinkEntry>} backlinks Incoming backlink DTOs.
 * @param {(targetId: string, blockId: string | null, openInNewWindow?: boolean) => void} onNavigateLink Navigation callback.
 */
export function renderBacklinks(container, backlinks, onNavigateLink) {
    const documentObject = container.ownerDocument;
    if (!Array.isArray(backlinks) || backlinks.length === 0) {
        const empty = documentObject.createElement("p");
        empty.className = "muted-note";
        empty.textContent = "No incoming backlinks yet.";
        preservePanelScrollPosition(container, () => {
            container.replaceChildren(empty);
        });
        return;
    }

    const fragment = documentObject.createDocumentFragment();
    for (const entry of backlinks) {
        const button = documentObject.createElement("button");
        button.type = "button";
        button.className = "link-card";
        button.setAttribute("data-entity-id", entry.sourceEntityId);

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
        button.addEventListener("click", (event) =>
            onNavigateLink(
                entry.sourceEntityId,
                targetBlockId,
                Boolean(event.ctrlKey || event.metaKey)
            )
        );
        button.addEventListener("auxclick", (event) => {
            if (event.button === 1) {
                event.preventDefault();
                onNavigateLink(entry.sourceEntityId, targetBlockId, true);
            }
        });
        fragment.appendChild(button);
    }
    preservePanelScrollPosition(container, () => {
        container.replaceChildren(fragment);
    });
}

/**
 * Renders the right-hand block outline list allowing quick jump-to-block navigation.
 * Memoizes DOM nodes per container by block ID/type/heading/mode signature so unchanged outlines update
 * highlight state in `O(1)` without rebuilding button elements.
 * @param {HTMLElement} container Outline list container.
 * @param {Array<NomBlock>} blocks Active document blocks.
 * @param {string | null} highlightedBlockId Active or highlighted block ID.
 * @param {(blockId: string) => void} onSelectBlock Selection callback.
 * @param {Map<string, string | null> | null} [headingNumbers] Optional precomputed document-order heading labels.
 * @param {{ emptyMessage?: string, headingsOnly?: boolean } | null} [options] Optional outline rendering mode and empty state text.
 */
export function renderBlockOutline(
    container,
    blocks,
    highlightedBlockId,
    onSelectBlock,
    headingNumbers = null,
    options = null
) {
    const documentObject = container.ownerDocument;
    const headingsOnly = Boolean(options?.headingsOnly);
    container.classList?.toggle("outline-list-toc", headingsOnly);
    if (container.dataset) {
        container.dataset.outlineMode = headingsOnly ? "headings" : "all";
    }
    if (!Array.isArray(blocks) || blocks.length === 0) {
        OUTLINE_CACHE.delete(container);
        const empty = documentObject.createElement("p");
        empty.className = "muted-note";
        empty.textContent =
            typeof options?.emptyMessage === "string" && options.emptyMessage.length > 0
                ? options.emptyMessage
                : "No building blocks yet.";
        preservePanelScrollPosition(container, () => {
            container.replaceChildren(empty);
        });
        return;
    }

    const resolvedHeadingNumbers =
        headingNumbers instanceof Map ? headingNumbers : computeHeadingNumbers(blocks);
    const nextSignature = buildOutlineSignature(blocks, resolvedHeadingNumbers, headingsOnly);
    const cached = OUTLINE_CACHE.get(container);
    if (
        cached !== undefined &&
        cached.signature === nextSignature &&
        (container.childNodes?.length ?? 0) === blocks.length
    ) {
        cached.callbackRef.current = onSelectBlock;
        syncBlockOutlineHighlight(container, highlightedBlockId);
        return;
    }

    const callbackRef = { current: onSelectBlock };
    /** @type {Map<string, HTMLButtonElement>} */
    const itemByBlockId = new Map();
    const fragment = documentObject.createDocumentFragment();
    for (const block of blocks) {
        const item = buildOutlineItem(
            documentObject,
            block,
            highlightedBlockId,
            resolvedHeadingNumbers.get(block.id) ?? null,
            callbackRef
        );
        itemByBlockId.set(block.id, item);
        fragment.appendChild(item);
    }
    OUTLINE_CACHE.set(container, {
        callbackRef,
        highlightedBlockId,
        itemByBlockId,
        signature: nextSignature,
    });
    preservePanelScrollPosition(container, () => {
        container.replaceChildren(fragment);
    });
}

/**
 * Appends a subsequent page of search results to `container`, replacing only the pagination footer.
 * @param {HTMLElement} container List container element.
 * @param {Array<EntitySummary>} entities Newly loaded entity summaries.
 * @param {string | null} activeEntityId Currently selected entity ID.
 * @param {(entityId: string, openInNewWindow: boolean) => void} onSelectEntity Click handler.
 * @param {{ hasMore?: boolean, highlightQuery?: string, loadedCount?: number, loadingMore?: boolean, onLoadMore?: () => void, totalCount?: number } | null} [pagination] Optional pagination footer state.
 */
export function appendEntityListPage(
    container,
    entities,
    activeEntityId,
    onSelectEntity,
    pagination = null
) {
    const documentObject = container.ownerDocument;
    const highlightQuery =
        typeof pagination?.highlightQuery === "string" ? pagination.highlightQuery.trim() : "";
    removeSearchPaginationFooter(container);
    const fragment = documentObject.createDocumentFragment();
    for (const summary of entities) {
        fragment.appendChild(
            buildEntityListItem(
                documentObject,
                summary,
                activeEntityId,
                onSelectEntity,
                highlightQuery
            )
        );
    }
    const footer = buildSearchPaginationFooter(documentObject, entities.length, pagination);
    if (footer !== null) {
        fragment.appendChild(footer);
    }
    container.appendChild(fragment);
}

/**
 * Renders flat search results into `container` for the Search drawer view.
 * @param {HTMLElement} container List container element.
 * @param {Array<EntitySummary>} entities Indexed entity summaries.
 * @param {string | null} activeEntityId Currently selected entity ID.
 * @param {(entityId: string, openInNewWindow: boolean) => void} onSelectEntity Click handler.
 * @param {{ hasMore?: boolean, highlightQuery?: string, loadedCount?: number, loadingMore?: boolean, onLoadMore?: () => void, totalCount?: number } | null} [pagination] Optional pagination footer state.
 */
export function renderEntityList(
    container,
    entities,
    activeEntityId,
    onSelectEntity,
    pagination = null
) {
    const documentObject = container.ownerDocument;
    if (entities.length === 0) {
        const empty = documentObject.createElement("p");
        empty.className = "muted-note";
        empty.textContent = "No matching entities.";
        preservePanelScrollPosition(container, () => {
            container.replaceChildren(empty);
        });
        return;
    }

    const highlightQuery =
        typeof pagination?.highlightQuery === "string" ? pagination.highlightQuery.trim() : "";
    const fragment = documentObject.createDocumentFragment();
    for (const summary of entities) {
        fragment.appendChild(
            buildEntityListItem(
                documentObject,
                summary,
                activeEntityId,
                onSelectEntity,
                highlightQuery
            )
        );
    }
    const footer = buildSearchPaginationFooter(documentObject, entities.length, pagination);
    if (footer !== null) {
        fragment.appendChild(footer);
    }
    preservePanelScrollPosition(container, () => {
        container.replaceChildren(fragment);
    });
}

/**
 * Renders outgoing interlinks into the Outgoing links right-panel view.
 * @param {HTMLElement} container List container.
 * @param {Array<OutgoingLinkEntry>} outgoingLinks Outgoing link DTOs.
 * @param {(targetId: string, blockId: string | null, openInNewWindow?: boolean) => void} onNavigateLink Navigation callback.
 */
export function renderOutgoingLinks(container, outgoingLinks, onNavigateLink) {
    const documentObject = container.ownerDocument;
    if (!Array.isArray(outgoingLinks) || outgoingLinks.length === 0) {
        const empty = documentObject.createElement("p");
        empty.className = "muted-note";
        empty.textContent = "No outgoing interlinks in this entity.";
        preservePanelScrollPosition(container, () => {
            container.replaceChildren(empty);
        });
        return;
    }

    const fragment = documentObject.createDocumentFragment();
    for (const entry of outgoingLinks) {
        const isResolved =
            typeof entry.targetRelativePath === "string" && entry.targetRelativePath.length > 0;
        const button = documentObject.createElement("button");
        button.type = "button";
        button.className = isResolved ? "link-card" : "link-card link-card-broken";
        button.setAttribute("data-entity-id", entry.targetEntityId);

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
        button.addEventListener("click", (event) =>
            onNavigateLink(
                entry.targetEntityId,
                targetBlockId,
                Boolean(event.ctrlKey || event.metaKey)
            )
        );
        button.addEventListener("auxclick", (event) => {
            if (event.button === 1) {
                event.preventDefault();
                onNavigateLink(entry.targetEntityId, targetBlockId, true);
            }
        });
        fragment.appendChild(button);
    }
    preservePanelScrollPosition(container, () => {
        container.replaceChildren(fragment);
    });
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
 * Updates the active highlight state inside a memoized block outline container in `O(1)`.
 * Falls back to scanning `.outline-item` nodes when `container` has no cached item map.
 * @param {HTMLElement | null | undefined} container Outline list container.
 * @param {string | null} nextHighlightedBlockId Next highlighted block ID or `null`.
 */
export function syncBlockOutlineHighlight(container, nextHighlightedBlockId) {
    if (!container) {
        return;
    }
    const cached = OUTLINE_CACHE.get(container);
    if (cached !== undefined) {
        if (cached.highlightedBlockId === nextHighlightedBlockId) {
            return;
        }
        if (cached.highlightedBlockId !== null) {
            const previousItem = cached.itemByBlockId.get(cached.highlightedBlockId);
            if (previousItem) {
                previousItem.classList?.remove("outline-item-active");
                previousItem.setAttribute?.("aria-pressed", "false");
            }
        }
        if (nextHighlightedBlockId !== null) {
            const nextItem = cached.itemByBlockId.get(nextHighlightedBlockId);
            if (nextItem) {
                nextItem.classList?.add("outline-item-active");
                nextItem.setAttribute?.("aria-pressed", "true");
            }
        }
        cached.highlightedBlockId = nextHighlightedBlockId;
        return;
    }
    if (typeof container.querySelectorAll !== "function") {
        return;
    }
    const expectedSuffix = nextHighlightedBlockId !== null ? `:${nextHighlightedBlockId}` : null;
    for (const item of container.querySelectorAll(".outline-item")) {
        const idNode = item.querySelector?.(".outline-item-id") ?? null;
        const isActive = expectedSuffix !== null && idNode?.textContent === expectedSuffix;
        item.classList?.toggle("outline-item-active", isActive);
        item.setAttribute?.("aria-pressed", String(isActive));
    }
}

/**
 * Appends `text` into `container`, wrapping case-insensitive matches of `query` in `<mark>` nodes.
 * Uses linear `indexOf` scanning without regular expressions.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} container Target parent element.
 * @param {string} text Source text string.
 * @param {string} query Trimmed search query string.
 */
function appendHighlightedText(documentObject, container, text, query) {
    if (!query) {
        container.textContent = text;
        return;
    }
    const lowerText = text.toLowerCase();
    const lowerQuery = query.toLowerCase();
    const queryLength = lowerQuery.length;
    let cursor = 0;
    let matchIndex = lowerText.indexOf(lowerQuery, cursor);
    if (matchIndex === -1) {
        container.textContent = text;
        return;
    }
    while (matchIndex !== -1) {
        if (matchIndex > cursor) {
            container.appendChild(documentObject.createTextNode(text.slice(cursor, matchIndex)));
        }
        const mark = documentObject.createElement("mark");
        mark.className = "search-match-highlight";
        mark.textContent = text.slice(matchIndex, matchIndex + queryLength);
        container.appendChild(mark);
        cursor = matchIndex + queryLength;
        matchIndex = lowerText.indexOf(lowerQuery, cursor);
    }
    if (cursor < text.length) {
        container.appendChild(documentObject.createTextNode(text.slice(cursor)));
    }
}

/**
 * Builds one flat search result button element.
 * @param {Document} documentObject DOM document factory.
 * @param {EntitySummary} summary Indexed entity summary.
 * @param {string | null} activeEntityId Selected entity ID.
 * @param {(entityId: string, openInNewWindow: boolean) => void} onSelectEntity Click handler.
 * @param {string} [highlightQuery] Optional trimmed search query for match highlighting.
 * @returns {HTMLButtonElement}
 */
function buildEntityListItem(
    documentObject,
    summary,
    activeEntityId,
    onSelectEntity,
    highlightQuery = ""
) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = summary.id === activeEntityId ? "doc-item doc-item-active" : "doc-item";
    button.setAttribute("data-entity-id", summary.id);

    const headerRow = documentObject.createElement("div");
    headerRow.className = "doc-item-header";

    const title = documentObject.createElement("span");
    title.className = "doc-item-title";
    appendHighlightedText(documentObject, title, summary.titlePlain || summary.id, highlightQuery);
    headerRow.appendChild(title);

    const badgeText = resolveEntityDirectiveBadge(summary.directive);
    if (badgeText !== null) {
        const badge = documentObject.createElement("span");
        badge.className = "tree-kind-badge";
        badge.textContent = badgeText;
        headerRow.appendChild(badge);
    }
    button.appendChild(headerRow);

    const aliases = getEntityAliases(summary.fields);
    if (aliases.length > 0) {
        const aliasLine = documentObject.createElement("div");
        aliasLine.className = "doc-item-aliases";
        appendHighlightedText(
            documentObject,
            aliasLine,
            `aka ${aliases.join(" · ")}`,
            highlightQuery
        );
        button.appendChild(aliasLine);
    }

    const pathLine = documentObject.createElement("div");
    pathLine.className = "doc-item-path";
    appendHighlightedText(documentObject, pathLine, summary.relativePath, highlightQuery);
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
    button.addEventListener("auxclick", (event) => {
        if (event.button === 1) {
            event.preventDefault();
            onSelectEntity(summary.id, true);
        }
    });
    return button;
}

/**
 * Builds an optional pagination summary and Load more footer for the Search sidebar list.
 * @param {Document} documentObject DOM document factory.
 * @param {number} fallbackLoadedCount Number of rows in the current batch when `loadedCount` is omitted.
 * @param {{ hasMore?: boolean, loadedCount?: number, loadingMore?: boolean, onLoadMore?: () => void, totalCount?: number } | null} pagination Optional pagination state.
 * @returns {HTMLDivElement | null}
 */
function buildSearchPaginationFooter(documentObject, fallbackLoadedCount, pagination) {
    if (!pagination) {
        return null;
    }
    const loadedCount = Number.isSafeInteger(pagination.loadedCount)
        ? pagination.loadedCount
        : fallbackLoadedCount;
    const totalCount = Number.isSafeInteger(pagination.totalCount)
        ? pagination.totalCount
        : loadedCount;
    const hasMore = Boolean(pagination.hasMore);
    if (!hasMore && totalCount <= loadedCount) {
        return null;
    }

    const footer = documentObject.createElement("div");
    footer.className = "search-pagination-footer";
    footer.setAttribute("data-search-pagination-footer", "true");

    const status = documentObject.createElement("span");
    status.className = "muted-note";
    status.textContent = `Showing ${loadedCount} of ${totalCount}`;
    footer.appendChild(status);

    if (hasMore && typeof pagination.onLoadMore === "function") {
        const remaining = Math.max(0, totalCount - loadedCount);
        const loadMoreButton = documentObject.createElement("button");
        loadMoreButton.type = "button";
        loadMoreButton.className = "btn btn-xs search-load-more-btn";
        loadMoreButton.setAttribute("data-search-load-more", "true");
        loadMoreButton.disabled = Boolean(pagination.loadingMore);
        loadMoreButton.textContent = pagination.loadingMore
            ? "Loading..."
            : remaining > 0
              ? `Load more (${remaining} remaining)`
              : "Load more";
        loadMoreButton.addEventListener("click", () => {
            pagination.onLoadMore?.();
        });
        footer.appendChild(loadMoreButton);
    }
    return footer;
}

/**
 * Removes any existing pagination footer from a Search results container before appending a page.
 * @param {HTMLElement} container List container element.
 */
function removeSearchPaginationFooter(container) {
    const existing =
        typeof container.querySelector === "function"
            ? container.querySelector('[data-search-pagination-footer="true"]')
            : null;
    if (existing && existing.parentNode === container) {
        container.removeChild(existing);
    }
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
 * @param {{ current: (blockId: string) => void }} callbackRef Mutable ref holding the latest selection handler.
 * @returns {HTMLButtonElement}
 */
function buildOutlineItem(
    documentObject,
    block,
    highlightedBlockId,
    headingNumber,
    callbackRef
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
    button.dataset.blockId = block.id;

    if (block.directive === "heading") {
        const rawLevel = getBlockFieldInt(block, "level", 2);
        const clampedLevel = Number.isSafeInteger(rawLevel)
            ? Math.min(MAX_HEADING_LEVEL, Math.max(MIN_HEADING_LEVEL, rawLevel))
            : 2;
        button.dataset.headingLevel = String(clampedLevel);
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

    const blockId = block.id;
    button.addEventListener("click", () => callbackRef.current(blockId));
    return button;
}

/**
 * Computes a compact structural signature for `renderBlockOutline` memoization.
 * @param {Array<NomBlock>} blocks Ordered block slice to render.
 * @param {Map<string, string | null>} headingNumbers Precomputed document-order heading labels.
 * @param {boolean} headingsOnly Whether TOC headings-only mode is active.
 * @returns {string}
 */
function buildOutlineSignature(blocks, headingNumbers, headingsOnly) {
    const parts = new Array(blocks.length + 1);
    parts[0] = headingsOnly ? "headings" : "all";
    for (let index = 0; index < blocks.length; index += 1) {
        const block = blocks[index];
        const label = formatBlockTypeLabel(block);
        const headingNumber = headingNumbers.get(block.id) ?? "";
        const headingText =
            block.directive === "heading" ? getBlockFieldString(block, "text", "") : "";
        parts[index + 1] = `${block.id}\x1f${block.directive}\x1f${label}\x1f${headingNumber}\x1f${headingText}`;
    }
    return parts.join("\x1e");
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
