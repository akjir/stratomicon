// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM section builder and grouped mention list renderer for the `app-docs` Backlinks
 * drawer `Unlinked mentions` section.
 */

import { buildIconButton, buildTextButton, preservePanelScrollPosition } from "./panel_dom.js";

/**
 * @typedef {import("./wiki_aids_model.js").UnlinkedMentionOccurrence} UnlinkedMentionOccurrence
 * @typedef {{
 *   bodyNode: HTMLDivElement,
 *   chevronNode: HTMLSpanElement,
 *   countNode: HTMLSpanElement,
 *   listNode: HTMLDivElement,
 *   refreshButton: HTMLButtonElement,
 *   sectionNode: HTMLElement,
 *   statusNode: HTMLParagraphElement,
 *   toggleButton: HTMLButtonElement,
 * }} UnlinkedMentionsDom
 */

/**
 * Builds the collapsible `Unlinked mentions` section DOM mounted inside the Backlinks drawer scroll area.
 * Starts expanded by default and uses safe DOM creation APIs with Tier 2 theme tokens.
 * @param {Document} documentObject DOM document factory.
 * @param {(iconName: string, extraClass?: string) => SVGElement} createIcon Safe icon factory.
 * @param {string} [idPrefix] Optional window-scoped element ID prefix.
 * @returns {UnlinkedMentionsDom}
 */
export function buildUnlinkedMentionsSectionDom(documentObject, createIcon, idPrefix = "") {
    const elementId = (baseId) => `${idPrefix}${baseId}`;

    const sectionNode = documentObject.createElement("section");
    sectionNode.className = "unlinked-mentions-section";
    sectionNode.id = elementId("unlinked-mentions-section");
    sectionNode.dataset.expanded = "true";

    const headerRow = documentObject.createElement("div");
    headerRow.className = "unlinked-mentions-header";

    const toggleButton = documentObject.createElement("button");
    toggleButton.type = "button";
    toggleButton.className = "unlinked-mentions-toggle";
    toggleButton.id = elementId("unlinked-mentions-toggle");
    toggleButton.setAttribute("aria-expanded", "true");
    toggleButton.setAttribute("aria-controls", elementId("unlinked-mentions-body"));

    const chevronNode = documentObject.createElement("span");
    chevronNode.className = "unlinked-mentions-chevron";
    chevronNode.setAttribute("aria-hidden", "true");
    chevronNode.appendChild(createIcon("chevron-down"));

    const headingLabel = documentObject.createElement("span");
    headingLabel.className = "section-heading";
    headingLabel.textContent = "Unlinked mentions";
    toggleButton.appendChild(chevronNode);
    toggleButton.appendChild(headingLabel);

    const headerActions = documentObject.createElement("div");
    headerActions.className = "unlinked-mentions-header-actions";

    const countNode = documentObject.createElement("span");
    countNode.className = "count-pill";
    countNode.id = elementId("unlinked-mentions-count");
    countNode.textContent = "0";

    const refreshButton = buildIconButton(documentObject, createIcon, {
        className: "icon-btn icon-btn-sm",
        icon: "refresh",
        id: elementId("unlinked-mentions-refresh"),
        label: "Refresh unlinked mentions",
    });

    headerActions.appendChild(countNode);
    headerActions.appendChild(refreshButton);
    headerRow.appendChild(toggleButton);
    headerRow.appendChild(headerActions);

    const bodyNode = documentObject.createElement("div");
    bodyNode.className = "unlinked-mentions-body";
    bodyNode.id = elementId("unlinked-mentions-body");

    const statusNode = documentObject.createElement("p");
    statusNode.className = "muted-note unlinked-mentions-status";
    statusNode.id = elementId("unlinked-mentions-status");
    statusNode.hidden = true;

    const listNode = documentObject.createElement("div");
    listNode.className = "unlinked-mentions-list";
    listNode.id = elementId("unlinked-mentions-list");

    bodyNode.appendChild(statusNode);
    bodyNode.appendChild(listNode);
    sectionNode.appendChild(headerRow);
    sectionNode.appendChild(bodyNode);

    return {
        bodyNode,
        chevronNode,
        countNode,
        listNode,
        refreshButton,
        sectionNode,
        statusNode,
        toggleButton,
    };
}

/**
 * Renders the Unlinked Mentions section DOM (count badge, status note, grouped mention cards,
 * and disclosure state) using safe DOM element creation APIs.
 * @param {Document} documentObject DOM document factory.
 * @param {UnlinkedMentionsDom} dom Mounted section DOM bundle.
 * @param {{
 *   createIcon?: ((iconName: string, extraClass?: string) => SVGElement) | null,
 *   expanded: boolean,
 *   filterText: string,
 *   hasActiveDetail: boolean,
 *   items: Array<UnlinkedMentionOccurrence>,
 *   linkingEntityIds: Set<string> | null | undefined,
 *   loading: boolean,
 *   maxDisplayCount: number,
 *   truncated: boolean,
 * }} viewState Current section view state.
 * @param {{
 *   onLinkMentions: (sourceEntityId: string, mentions: Array<UnlinkedMentionOccurrence>) => void,
 *   onNavigateMention: (sourceEntityId: string, blockId: string | null, openInNewWindow: boolean) => void,
 * }} callbacks Interaction callbacks.
 */
export function renderUnlinkedMentionsSection(documentObject, dom, viewState, callbacks) {
    syncUnlinkedMentionsDisclosureUi(dom, viewState.expanded, viewState.createIcon ?? null);

    if (!viewState.hasActiveDetail) {
        dom.countNode.textContent = "0";
        dom.statusNode.hidden = true;
        preservePanelScrollPosition(dom.listNode, () => {
            dom.listNode.replaceChildren();
        });
        return;
    }

    const allItems = Array.isArray(viewState.items) ? viewState.items : [];
    dom.countNode.textContent = String(allItems.length);

    if (viewState.loading && allItems.length === 0) {
        dom.statusNode.hidden = false;
        dom.statusNode.textContent = "Scanning unlinked mentions...";
        preservePanelScrollPosition(dom.listNode, () => {
            dom.listNode.replaceChildren();
        });
        return;
    }

    if (viewState.truncated) {
        dom.statusNode.hidden = false;
        dom.statusNode.textContent = `Showing first ${viewState.maxDisplayCount} unlinked mentions.`;
    } else {
        dom.statusNode.hidden = true;
    }

    const filtered = filterMentionOccurrences(allItems, viewState.filterText);
    if (filtered.length === 0) {
        const empty = documentObject.createElement("p");
        empty.className = "muted-note";
        empty.textContent =
            viewState.filterText.trim().length > 0 && allItems.length > 0
                ? "No matching unlinked mentions."
                : "No unlinked mentions found.";
        preservePanelScrollPosition(dom.listNode, () => {
            dom.listNode.replaceChildren(empty);
        });
        return;
    }

    /** @type {Map<string, Array<UnlinkedMentionOccurrence>>} */
    const groupedBySource = new Map();
    for (const item of filtered) {
        let group = groupedBySource.get(item.sourceEntityId);
        if (group === undefined) {
            group = [];
            groupedBySource.set(item.sourceEntityId, group);
        }
        group.push(item);
    }

    const fragment = documentObject.createDocumentFragment();
    for (const [sourceEntityId, groupItems] of groupedBySource.entries()) {
        const isLinking = Boolean(viewState.linkingEntityIds?.has(sourceEntityId));
        fragment.appendChild(
            buildMentionGroupCard(documentObject, sourceEntityId, groupItems, isLinking, callbacks)
        );
    }
    preservePanelScrollPosition(dom.listNode, () => {
        dom.listNode.replaceChildren(fragment);
    });
}

/**
 * Updates the section toggle button `aria-expanded`, body visibility, and chevron icon,
 * recreating the chevron SVG only when `expanded` actually changes.
 * @param {UnlinkedMentionsDom} dom Mounted section DOM bundle.
 * @param {boolean} expanded Whether the section is expanded.
 * @param {((iconName: string, extraClass?: string) => SVGElement) | null} [createIcon] Optional safe icon factory.
 */
export function syncUnlinkedMentionsDisclosureUi(dom, expanded, createIcon = null) {
    const nextExpanded = String(Boolean(expanded));
    const stateChanged = dom.sectionNode.dataset.expanded !== nextExpanded;
    dom.sectionNode.dataset.expanded = nextExpanded;
    dom.toggleButton.setAttribute("aria-expanded", nextExpanded);
    dom.bodyNode.hidden = !expanded;
    if (stateChanged && typeof createIcon === "function") {
        dom.chevronNode.replaceChildren(createIcon(expanded ? "chevron-down" : "chevron-right"));
    }
}

/**
 * Builds one source-document card grouping its unlinked mention snippet rows and Link actions.
 * @param {Document} documentObject DOM document factory.
 * @param {string} sourceEntityId Source entity ID.
 * @param {Array<UnlinkedMentionOccurrence>} groupItems Occurrences inside `sourceEntityId`.
 * @param {boolean} isLinking Whether a link save is currently in flight for `sourceEntityId`.
 * @param {{ onLinkMentions: (sourceEntityId: string, mentions: Array<UnlinkedMentionOccurrence>) => void, onNavigateMention: (sourceEntityId: string, blockId: string | null, openInNewWindow: boolean) => void }} callbacks Interaction callbacks.
 * @returns {HTMLDivElement}
 */
function buildMentionGroupCard(documentObject, sourceEntityId, groupItems, isLinking, callbacks) {
    const sample = groupItems[0];
    const groupCard = documentObject.createElement("div");
    groupCard.className = "unlinked-mention-group";
    groupCard.dataset.entityId = sourceEntityId;

    const groupHeader = documentObject.createElement("div");
    groupHeader.className = "unlinked-mention-group-header";

    const sourceButton = documentObject.createElement("button");
    sourceButton.type = "button";
    sourceButton.className = "unlinked-mention-source-btn";
    sourceButton.title = sample.sourceRelativePath;

    const titleSpan = documentObject.createElement("span");
    titleSpan.className = "link-card-title";
    titleSpan.textContent = sample.sourceTitlePlain;
    sourceButton.appendChild(titleSpan);

    const pathSpan = documentObject.createElement("span");
    pathSpan.className = "link-card-meta";
    pathSpan.textContent = sample.sourceRelativePath;
    sourceButton.appendChild(pathSpan);

    sourceButton.addEventListener("click", (event) => {
        callbacks.onNavigateMention(
            sourceEntityId,
            groupItems[0]?.blockId ?? null,
            Boolean(event.ctrlKey || event.metaKey)
        );
    });
    sourceButton.addEventListener("auxclick", (event) => {
        if (event.button === 1) {
            event.preventDefault();
            callbacks.onNavigateMention(sourceEntityId, groupItems[0]?.blockId ?? null, true);
        }
    });
    groupHeader.appendChild(sourceButton);

    if (groupItems.length > 1) {
        const linkAllButton = buildTextButton(
            documentObject,
            "Link all",
            "btn btn-xs unlinked-mention-link-btn"
        );
        linkAllButton.dataset.action = "link-all";
        linkAllButton.dataset.entityId = sourceEntityId;
        linkAllButton.disabled = isLinking;
        linkAllButton.addEventListener("click", (event) => {
            event.stopPropagation();
            callbacks.onLinkMentions(sourceEntityId, groupItems);
        });
        groupHeader.appendChild(linkAllButton);
    }
    groupCard.appendChild(groupHeader);

    const rowsWrap = documentObject.createElement("div");
    rowsWrap.className = "unlinked-mention-rows";
    for (const occurrence of groupItems) {
        rowsWrap.appendChild(
            buildMentionOccurrenceRow(
                documentObject,
                sourceEntityId,
                sample.sourceRelativePath,
                occurrence,
                isLinking,
                callbacks
            )
        );
    }
    groupCard.appendChild(rowsWrap);
    return groupCard;
}

/**
 * Builds one clickable snippet row paired with its per-occurrence `Link` button.
 * @param {Document} documentObject DOM document factory.
 * @param {string} sourceEntityId Source entity ID.
 * @param {string} sourceRelativePath Source document relative path.
 * @param {UnlinkedMentionOccurrence} occurrence Mention occurrence descriptor.
 * @param {boolean} isLinking Whether a link save is currently in flight for `sourceEntityId`.
 * @param {{ onLinkMentions: (sourceEntityId: string, mentions: Array<UnlinkedMentionOccurrence>) => void, onNavigateMention: (sourceEntityId: string, blockId: string | null, openInNewWindow: boolean) => void }} callbacks Interaction callbacks.
 * @returns {HTMLDivElement}
 */
function buildMentionOccurrenceRow(
    documentObject,
    sourceEntityId,
    sourceRelativePath,
    occurrence,
    isLinking,
    callbacks
) {
    const row = documentObject.createElement("div");
    row.className = "unlinked-mention-row";
    row.dataset.mentionKey = occurrence.key;

    const snippetButton = documentObject.createElement("button");
    snippetButton.type = "button";
    snippetButton.className = "unlinked-mention-snippet";
    snippetButton.title = `${sourceRelativePath} (:${occurrence.blockId} · ${occurrence.fieldName})`;
    if (occurrence.snippetBefore.length > 0) {
        snippetButton.appendChild(documentObject.createTextNode(occurrence.snippetBefore));
    }
    const highlightMark = documentObject.createElement("mark");
    highlightMark.className = "search-match-highlight";
    highlightMark.textContent = occurrence.snippetMatch;
    snippetButton.appendChild(highlightMark);
    if (occurrence.snippetAfter.length > 0) {
        snippetButton.appendChild(documentObject.createTextNode(occurrence.snippetAfter));
    }
    snippetButton.addEventListener("click", (event) => {
        callbacks.onNavigateMention(
            sourceEntityId,
            occurrence.blockId,
            Boolean(event.ctrlKey || event.metaKey)
        );
    });
    snippetButton.addEventListener("auxclick", (event) => {
        if (event.button === 1) {
            event.preventDefault();
            callbacks.onNavigateMention(sourceEntityId, occurrence.blockId, true);
        }
    });

    const linkButton = buildTextButton(
        documentObject,
        "Link",
        "btn btn-xs unlinked-mention-link-btn"
    );
    linkButton.dataset.action = "link-one";
    linkButton.dataset.mentionKey = occurrence.key;
    linkButton.disabled = isLinking;
    linkButton.addEventListener("click", (event) => {
        event.stopPropagation();
        callbacks.onLinkMentions(sourceEntityId, [occurrence]);
    });

    row.appendChild(snippetButton);
    row.appendChild(linkButton);
    return row;
}

/**
 * Filters cached unlinked mention occurrences by the Backlinks drawer's live filter text.
 * @param {Array<UnlinkedMentionOccurrence>} items Cached occurrences.
 * @param {string} rawFilter Raw filter query string.
 * @returns {Array<UnlinkedMentionOccurrence>}
 */
function filterMentionOccurrences(items, rawFilter) {
    const needle = String(rawFilter ?? "").trim().toLowerCase();
    if (needle.length === 0) {
        return items;
    }
    return items.filter(
        (item) =>
            item.sourceTitlePlain.toLowerCase().includes(needle) ||
            item.sourceRelativePath.toLowerCase().includes(needle) ||
            item.matchedText.toLowerCase().includes(needle) ||
            item.snippetBefore.toLowerCase().includes(needle) ||
            item.snippetAfter.toLowerCase().includes(needle)
    );
}
